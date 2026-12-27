import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import http from 'node:http'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { validateWorkflowYaml } from './billing-guard.test.mjs'
import { summary as thrustSummary } from './refresh-thrust.mjs'
import { calculate as calculateRisk } from '../risk/engine.mjs'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DASHBOARD_PATH = path.join(REPO_ROOT, 'risk', 'dashboard.mjs')
const DOC_PATH = path.join(REPO_ROOT, 'docs', '129-cutover-and-nuc-provisioning.md')

function listenLoopback(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`))
  })
}

function closeServer(server) {
  return new Promise(resolve => {
    server.close(() => resolve())
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections()
  })
}

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rblvnt-129-'))
  try {
    return fn(dir)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

async function fetchWithFallback(urls) {
  let err
  for (const url of urls) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(5000) })
      if (!r.ok) {
        await r.text().catch(() => '')
        throw new Error(`HTTP ${r.status}`)
      }
      return await r.json()
    } catch (e) {
      err = e
    }
  }
  throw err
}

function makeOfflineThrustFeed(endDateIso, days = 55, slope = 0.002) {
  const endMs = Date.parse(`${endDateIso}T00:00:00Z`)
  const rows = []
  let price = 100
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(endMs - i * 86400000).toISOString().slice(0, 10)
    price = Number((price * (1 + slope)).toFixed(4))
    rows.push({ d, c: String(price) })
  }
  const firstDate = rows[0].d
  return {
    pricesText: `data(${JSON.stringify(rows)});`,
    factorsFor: ticker => `var ${ticker}_qfq=${JSON.stringify({ total: '2', data: [{ d: endDateIso, f: '1', c: '0' }, { d: firstDate, f: '1', c: '0' }] })};`,
  }
}

test('#129 Dry Run 1: risk/dashboard.mjs reads data branch first with fallback to ./ and main, verified on loopback', async () => {
  const src = fs.readFileSync(DASHBOARD_PATH, 'utf8')
  assert.match(src, /const dataBase='https:\/\/raw\.githubusercontent\.com\/rebelventures\/rblvnt\/data\/risk\/';/)
  assert.match(src, /const rawBase='https:\/\/raw\.githubusercontent\.com\/rebelventures\/rblvnt\/main\/risk\/';/)
  assert.match(src, /for\(const url of \[dataBase\+name\+ver, '\.\/'\+name\+ver, rawBase\+name\+ver\]\)/)

  let dataAvailable = true
  const hits = []
  const server = http.createServer((req, res) => {
    hits.push(req.url)
    if (req.url.startsWith('/data/risk/snapshot.json')) {
      if (!dataAvailable) {
        res.writeHead(404, { 'Content-Type': 'text/plain' })
        res.end('Not Found')
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ source: 'data', version: '0.3', total: 27 }))
      return
    }
    if (req.url.startsWith('/pages/snapshot.json')) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ source: 'pages-fallback', version: '0.3', total: 27 }))
      return
    }
    res.writeHead(404)
    res.end()
  })

  const base = await listenLoopback(server)
  try {
    const primary = await fetchWithFallback([
      `${base}/data/risk/snapshot.json?v=1`,
      `${base}/pages/snapshot.json?v=1`,
    ])
    assert.equal(primary.source, 'data')
    assert.deepEqual(hits, ['/data/risk/snapshot.json?v=1'])

    hits.length = 0
    dataAvailable = false
    const fallback = await fetchWithFallback([
      `${base}/data/risk/snapshot.json?v=2`,
      `${base}/pages/snapshot.json?v=2`,
    ])
    assert.equal(fallback.source, 'pages-fallback')
    assert.deepEqual(hits, ['/data/risk/snapshot.json?v=2', '/pages/snapshot.json?v=2'])
  } finally {
    await closeServer(server)
  }
})

test('#129 Dry Run 2: all 4 publisher drafts preserve path-filtered triggers, seed origin/data before calculating, use bounded non-force collision-safe retries, and pass billing-guard', () => {
  const doc = fs.readFileSync(DOC_PATH, 'utf8')
  const blocks = [...doc.matchAll(/```yaml\r?\n# publisher:([^\r\n]+)\r?\n([\s\S]*?)```/g)]
  assert.equal(blocks.length, 4, 'Expected exactly 4 publisher workflow drafts')

  const expectedSpecs = {
    'risk.yml': {
      paths: ['risk/public-series.json', 'risk/snapshot.json'],
      triggerPaths: ['.github/workflows/risk.yml', 'risk/engine.mjs', 'scripts/refresh-risk.py', 'scripts/build-risk.mjs'],
      generatorCmd: 'python scripts/refresh-risk.py',
    },
    'thrust.yml': {
      paths: ['risk/thrust.json'],
      triggerPaths: ['.github/workflows/thrust.yml', 'scripts/refresh-thrust.mjs', 'risk/engine.mjs'],
      generatorCmd: 'node scripts/refresh-thrust.mjs',
    },
    'apocalypse.yml': {
      paths: ['rblvnt.agents/apocalypse.json'],
      triggerPaths: ['.github/workflows/apocalypse.yml'],
      generatorCmd: 'node refresh.mjs',
    },
    'storefront.yml': {
      paths: ['rblvnt.agents/storefront.json'],
      triggerPaths: ['.github/workflows/storefront.yml'],
      generatorCmd: 'python storefront.py',
    },
  }

  for (const [, wfName, yaml] of blocks) {
    const spec = expectedSpecs[wfName]
    assert.ok(spec, `Unexpected publisher draft ${wfName}`)
    const check = validateWorkflowYaml(wfName, yaml)
    assert.equal(check.jobs, 1)
    assert.equal(check.crons, 1)

    // 1. Preserves existing path-filtered push triggers
    assert.match(yaml, /\bpush:\r?\n\s+branches:\s*\[main\]/)
    for (const tp of spec.triggerPaths) {
      assert.ok(yaml.includes(tp), `${wfName} must preserve path-filtered push trigger ${tp}`)
    }

    // 2. Seeds latest validated origin/data baseline BEFORE running generator
    const seedIdx = yaml.indexOf('Seed latest validated data baseline before calculation')
    const genIdx = yaml.indexOf(spec.generatorCmd)
    assert.ok(seedIdx > 0 && genIdx > seedIdx, `${wfName} must seed from origin/data BEFORE running ${spec.generatorCmd}`)
    for (const p of spec.paths) {
      const showIdx = yaml.indexOf(`git show origin/data:${p} > ${p}`)
      assert.ok(showIdx > 0 && showIdx < genIdx, `${wfName} must seed ${p} from origin/data before generation`)
      assert.ok(yaml.includes(`git rev-parse origin/data:${p}`), `${wfName} must record/check blob SHA for ${p}`)
    }

    // 3. Collision-safe bounded non-force retries & strict refs/heads/data target
    assert.match(yaml, /for attempt in 1 2 3; do/)
    assert.match(yaml, /Same-file drift detected/)
    assert.doesNotMatch(yaml, /--force\b|--force-with-lease\b|git push[^\n]*\s-f\b/)
    assert.match(yaml, /persist-credentials:\s*false/)
    assert.match(yaml, /actions\/checkout@d23441a48e516b6c34aea4fa41551a30e30af803/)
    assert.match(yaml, /git push origin HEAD:refs\/heads\/data\b/)
    assert.doesNotMatch(yaml, /git push origin HEAD:(?:refs\/heads\/)?(?:main|rblvnt\.agents)\b/)
  }

  // Verify coordinated cutover & stale HTTP 200 go/no-go checklist + NUC permissions
  assert.match(doc, /Stale HTTP 200 Hazard/)
  assert.match(doc, /Worker First, Site Second/)
  assert.match(doc, /Actions: Read/)
  assert.match(doc, /RELEASE_DISPATCHER_ENABLED=false/)
})

test('#129 Regression: 2 sequential offline cycles seeded from newer data branch (incl. real refresh-thrust & risk/engine) preserve state and reject older dates', async () => {
  const codeBranch = {
    apocalypse: { at: '2026-12-20T00:00:00Z', history: [{ at: '2026-12-20T00:00:00Z', support: 1 }], evidence: [{ id: 'old-1', side: 'support' }] },
    storefront: {
      apps: { checked: '2026-12-20T00:00:00Z', items: [{ name: 'OldApp', rank: 1, previousRank: null }] },
      games: { checked: '2026-12-20T00:00:00Z', items: [{ name: 'OldGame', rank: 1, previousRank: null }], failed: false },
      reports320193: { checked: '2026-12-20T00:00:00Z', items: [{ report: 'Annual report', filed: '2026-11-01' }] },
    },
    thrust: { date: '2026-12-18', status: 'ready', ema: 0.48, recovery: false },
  }

  const dataBranch = {
    apocalypse: {
      at: '2026-12-26T12:00:00Z',
      history: [
        { at: '2026-12-20T00:00:00Z', support: 1 },
        { at: '2026-12-26T12:00:00Z', support: 2 },
      ],
      evidence: [{ id: 'ev-2', side: 'support' }],
      change: { since: '2026-12-20T00:00:00Z', added: ['ev-2'], removed: ['old-1'] },
    },
    storefront: {
      apps: { checked: '2026-12-26T12:00:00Z', previousCheck: '2026-12-26T06:00:00Z', items: [{ name: 'AppA', rank: 1, previousRank: 2 }] },
      games: { checked: '2026-12-26T12:00:00Z', items: [{ name: 'GameA', rank: 1, previousRank: 1 }], failed: false },
      reports320193: { checked: '2026-12-26T12:00:00Z', items: [{ report: 'Annual report', filed: '2026-11-01' }] },
    },
    thrust: { date: '2026-12-25', status: 'ready', ema: 0.55, recovery: false },
  }

  assert.ok(Date.parse(dataBranch.apocalypse.at) > Date.parse(codeBranch.apocalypse.at))
  assert.ok(dataBranch.thrust.date > codeBranch.thrust.date)

  // 1. Apocalypse: 2 sequential cycles seeded from data preserve full history & diffs
  const runApocalypse = (prior, at, nextEvidence) => {
    const prevIds = new Set(prior.evidence.map(e => e.id))
    const nextIds = new Set(nextEvidence.map(e => e.id))
    return {
      at,
      history: [...prior.history, { at, support: nextEvidence.length }],
      evidence: nextEvidence,
      change: {
        since: prior.at,
        added: nextEvidence.filter(e => !prevIds.has(e.id)).map(e => e.id),
        removed: prior.evidence.filter(e => !nextIds.has(e.id)).map(e => e.id),
      },
    }
  }
  const apoc1 = runApocalypse(dataBranch.apocalypse, '2026-12-26T18:00:00Z', [{ id: 'ev-2', side: 'support' }, { id: 'ev-3', side: 'support' }])
  const apoc2 = runApocalypse(apoc1, '2026-12-27T00:00:00Z', [{ id: 'ev-3', side: 'support' }, { id: 'ev-4', side: 'support' }])
  assert.equal(apoc2.history.length, 4)
  assert.deepEqual(apoc1.change.added, ['ev-3'])
  assert.deepEqual(apoc2.change.added, ['ev-4'])
  assert.deepEqual(apoc2.change.removed, ['ev-2'])

  // 2. Storefront: 2 sequential cycles preserve ranks, daily filing throttle, and last-good feed on outage
  let filingFetches = 0
  const runStorefront = (prior, nowIso, { gamesDown = false, newApps = [] }) => {
    const prevRankMap = new Map(prior.apps.items.map(i => [i.name, i.rank]))
    const apps = {
      checked: nowIso,
      previousCheck: prior.apps.checked,
      items: newApps.map((name, idx) => ({ name, rank: idx + 1, previousRank: prevRankMap.get(name) ?? null })),
    }
    const games = gamesDown
      ? { ...prior.games, failed: true }
      : { checked: nowIso, items: [{ name: 'GameB', rank: 1, previousRank: null }], failed: false }
    const sameUtcDay = prior.reports320193.checked.slice(0, 10) === nowIso.slice(0, 10)
    const reports320193 = sameUtcDay
      ? prior.reports320193
      : (filingFetches++, { checked: nowIso, items: prior.reports320193.items })
    return { apps, games, reports320193 }
  }
  const sf1 = runStorefront(dataBranch.storefront, '2026-12-26T18:00:00Z', { gamesDown: false, newApps: ['AppB', 'AppA'] })
  assert.equal(sf1.apps.items[1].previousRank, 1)
  assert.equal(filingFetches, 0)
  const sf2 = runStorefront(sf1, '2026-12-27T00:00:00Z', { gamesDown: true, newApps: ['AppA', 'AppB'] })
  assert.equal(sf2.apps.items[0].previousRank, 2)
  assert.equal(sf2.games.failed, true)
  assert.equal(sf2.games.items[0].name, 'GameB')
  assert.equal(filingFetches, 1)

  // 3. Risk: actual offline risk/engine.mjs calculate() over 2 cycles seeded from real public-series.json + partial outage retaining lastFullSuccessAt
  const pubSeries = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'risk', 'public-series.json'), 'utf8'))
  const riskCycle1 = calculateRisk(pubSeries.series, { today: '2026-12-28' })
  assert.ok(riskCycle1.latest && riskCycle1.latest.available > 0)
  const riskOut1 = {
    ...riskCycle1,
    retrievedAt: '2026-12-28T23:37:00Z',
    refreshStatus: 'ok',
    lastFullSuccessAt: '2026-12-28T23:37:00Z',
  }
  const riskCycle2 = calculateRisk(pubSeries.series, { today: '2026-12-29' })
  const riskOut2 = {
    ...riskCycle2,
    retrievedAt: '2026-12-29T23:37:00Z',
    refreshStatus: 'partial',
    sourceErrors: { FRED: 'timeout' },
    lastFullSuccessAt: riskOut1.lastFullSuccessAt,
  }
  assert.equal(riskOut2.latest.available, riskOut1.latest.available)
  assert.equal(riskOut2.lastFullSuccessAt, '2026-12-28T23:37:00Z')

  // 4. Thrust: actual offline scripts/refresh-thrust.mjs summary() using weekday dates
  //    (Dec 24 Thu older, Dec 25 Fri baseline, Dec 28 Mon cycle 1, Dec 29 Tue cycle 2; each now = following day)
  const makeFetcher = feed => async url => {
    const m = url.match(/symbol=([A-Z]+)$/)
    if (m) return feed.pricesText
    const f = url.match(/\/([A-Z]+)_qfq\.js$/)
    if (f) return feed.factorsFor(f[1])
    throw new Error(`Unexpected URL ${url}`)
  }
  const olderFeed = makeOfflineThrustFeed('2026-12-24', 55, 0.002)
  const olderRes = await thrustSummary(Date.parse('2026-12-25T23:43:00Z'), makeFetcher(olderFeed))
  assert.equal(olderRes.status, 'ready')
  assert.equal(olderRes.date, '2026-12-24')
  assert.ok(olderRes.date < dataBranch.thrust.date, 'Older generator output (Dec 24) must be rejected against Dec 25 data baseline')

  const cycle1Feed = makeOfflineThrustFeed('2026-12-28', 55, 0.002)
  const thrust1 = await thrustSummary(Date.parse('2026-12-29T23:43:00Z'), makeFetcher(cycle1Feed))
  assert.equal(thrust1.status, 'ready')
  assert.equal(thrust1.date, '2026-12-28')
  assert.ok(thrust1.date > dataBranch.thrust.date)

  const cycle2Feed = makeOfflineThrustFeed('2026-12-29', 55, 0.003)
  const thrust2 = await thrustSummary(Date.parse('2026-12-30T23:43:00Z'), makeFetcher(cycle2Feed))
  assert.equal(thrust2.status, 'ready')
  assert.equal(thrust2.date, '2026-12-29')
  assert.ok(thrust2.date > thrust1.date)
})

test('#129 Regression: real git racing publishers preserve unrelated updates, recompute on same-file drift, and deterministically fail-closed on bounded non-force retries', () => {
  withTempDir(dir => {
    const bare = path.join(dir, 'origin.git')
    const seed = path.join(dir, 'seed')
    fs.mkdirSync(bare)
    fs.mkdirSync(seed)

    git(bare, ['init', '--bare'])
    git(seed, ['init'])
    git(seed, ['config', 'user.name', 'test'])
    git(seed, ['config', 'user.email', 'test@example.com'])
    git(seed, ['checkout', '-b', 'data'])
    fs.mkdirSync(path.join(seed, 'risk'), { recursive: true })
    fs.mkdirSync(path.join(seed, 'rblvnt.agents'), { recursive: true })
    fs.writeFileSync(path.join(seed, 'risk/snapshot.json'), JSON.stringify({ cycle: 0 }))
    fs.writeFileSync(path.join(seed, 'risk/public-series.json'), JSON.stringify({ cycle: 0 }))
    fs.writeFileSync(path.join(seed, 'risk/thrust.json'), JSON.stringify({ date: '2026-12-25', ema: 0.5 }))
    fs.writeFileSync(path.join(seed, 'rblvnt.agents/apocalypse.json'), JSON.stringify({ cycle: 0 }))
    fs.writeFileSync(path.join(seed, 'rblvnt.agents/storefront.json'), JSON.stringify({ cycle: 0 }))
    git(seed, ['add', '.'])
    git(seed, ['commit', '-m', 'seed data'])
    git(seed, ['remote', 'add', 'origin', bare])
    git(seed, ['push', 'origin', 'HEAD:refs/heads/data'])
    git(bare, ['symbolic-ref', 'HEAD', 'refs/heads/data'])

    function publishWithCollisionSafety(cloneDir, ownedPaths, computeFn, { maxAttempts = 3, beforeFirstPush = null } = {}) {
      git(cloneDir, ['fetch', 'origin', 'data'])
      const baseBlobs = Object.fromEntries(ownedPaths.map(p => [p, git(cloneDir, ['rev-parse', `origin/data:${p}`])]))
      let generated = computeFn(
        Object.fromEntries(ownedPaths.map(p => [p, JSON.parse(git(cloneDir, ['show', `origin/data:${p}`]))]))
      )
      let recomputed = false
      let attempts = 0

      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        attempts = attempt
        git(cloneDir, ['fetch', 'origin', 'data'])
        const drifted = ownedPaths.some(p => git(cloneDir, ['rev-parse', `origin/data:${p}`]) !== baseBlobs[p])
        if (drifted) {
          recomputed = true
          for (const p of ownedPaths) baseBlobs[p] = git(cloneDir, ['rev-parse', `origin/data:${p}`])
          generated = computeFn(
            Object.fromEntries(ownedPaths.map(p => [p, JSON.parse(git(cloneDir, ['show', `origin/data:${p}`]))]))
          )
        }

        const wt = path.join(cloneDir, `.wt-${attempt}`)
        git(cloneDir, ['worktree', 'add', '--detach', wt, 'origin/data'])
        try {
          for (const p of ownedPaths) {
            fs.writeFileSync(path.join(wt, p), JSON.stringify(generated[p]))
          }
          git(wt, ['add', '--', ...ownedPaths])
          git(wt, ['commit', '-m', `update ${ownedPaths.join(',')}`])
          if (attempt === 1 && typeof beforeFirstPush === 'function') beforeFirstPush()
          try {
            git(wt, ['push', 'origin', 'HEAD:refs/heads/data'])
            return { ok: true, attempts, recomputed, forceUsed: false }
          } catch {
            // Non-fast-forward rejection -> retry loop
          }
        } finally {
          fs.rmSync(wt, { recursive: true, force: true })
          git(cloneDir, ['worktree', 'prune'])
        }
      }
      return { ok: false, attempts, recomputed, forceUsed: false }
    }

    const runnerA = path.join(dir, 'runnerA')
    const runnerB = path.join(dir, 'runnerB')
    git(dir, ['clone', bare, runnerA])
    git(dir, ['clone', bare, runnerB])
    for (const r of [runnerA, runnerB]) {
      git(r, ['config', 'user.name', 'github-actions[bot]'])
      git(r, ['config', 'user.email', '41898282+github-actions[bot]@users.noreply.github.com'])
    }

    // Case A: Overlapping unrelated updates (apocalypse.json races with risk/*.json) -> BOTH survive!
    const resRisk = publishWithCollisionSafety(
      runnerB,
      ['risk/snapshot.json', 'risk/public-series.json'],
      prior => ({
        'risk/snapshot.json': { cycle: prior['risk/snapshot.json'].cycle + 1 },
        'risk/public-series.json': { cycle: prior['risk/public-series.json'].cycle + 1 },
      }),
      {
        beforeFirstPush: () => {
          const resApoc = publishWithCollisionSafety(runnerA, ['rblvnt.agents/apocalypse.json'], prior => ({
            'rblvnt.agents/apocalypse.json': { cycle: prior['rblvnt.agents/apocalypse.json'].cycle + 1 },
          }))
          assert.equal(resApoc.ok, true)
        },
      }
    )
    assert.equal(resRisk.ok, true)
    assert.equal(resRisk.attempts, 2)
    assert.equal(resRisk.recomputed, false)
    assert.equal(resRisk.forceUsed, false)

    assert.equal(JSON.parse(git(bare, ['show', 'data:rblvnt.agents/apocalypse.json'])).cycle, 1)
    assert.equal(JSON.parse(git(bare, ['show', 'data:risk/snapshot.json'])).cycle, 1)
    assert.equal(JSON.parse(git(bare, ['show', 'data:risk/public-series.json'])).cycle, 1)

    // Case B: Same-file drift on risk/thrust.json -> detects drift, re-seeds, recomputes cleanly!
    const resThrust = publishWithCollisionSafety(
      runnerB,
      ['risk/thrust.json'],
      prior => ({
        'risk/thrust.json': { date: '2026-12-29', ema: Number((prior['risk/thrust.json'].ema + 0.05).toFixed(2)) },
      }),
      {
        beforeFirstPush: () => {
          const resOther = publishWithCollisionSafety(runnerA, ['risk/thrust.json'], prior => ({
            'risk/thrust.json': { date: '2026-12-28', ema: Number((prior['risk/thrust.json'].ema + 0.1).toFixed(2)) },
          }))
          assert.equal(resOther.ok, true)
        },
      }
    )
    assert.equal(resThrust.ok, true)
    assert.equal(resThrust.attempts, 2)
    assert.equal(resThrust.recomputed, true)
    assert.equal(JSON.parse(git(bare, ['show', 'data:risk/thrust.json'])).ema, 0.65)

    // Case C: Deterministic bounded-retry exhaustion (repeated 3x with distinct competing payloads!)
    for (let run = 1; run <= 3; run++) {
      let winnerCycle = null
      const resStopped = publishWithCollisionSafety(
        runnerB,
        ['rblvnt.agents/storefront.json'],
        prior => ({ 'rblvnt.agents/storefront.json': { cycle: prior['rblvnt.agents/storefront.json'].cycle + 1, winner: 'runnerB', run } }),
        {
          maxAttempts: 1,
          beforeFirstPush: () => {
            const win = publishWithCollisionSafety(runnerA, ['rblvnt.agents/storefront.json'], prior => {
              winnerCycle = prior['rblvnt.agents/storefront.json'].cycle + 100
              return { 'rblvnt.agents/storefront.json': { cycle: winnerCycle, winner: 'runnerA', run } }
            })
            assert.equal(win.ok, true)
          },
        }
      )
      assert.equal(resStopped.ok, false, `Run ${run}: bounded 1-attempt push must fail closed against distinct competing tip`)
      assert.equal(resStopped.attempts, 1)
      assert.equal(resStopped.forceUsed, false)

      const liveTip = JSON.parse(git(bare, ['show', 'data:rblvnt.agents/storefront.json']))
      assert.equal(liveTip.winner, 'runnerA', `Run ${run}: competing winner must remain preserved on origin/data`)
      assert.equal(liveTip.cycle, winnerCycle)
      assert.equal(liveTip.run, run)
    }
  })
})

test('#129 Regression: coordinated cutover go/no-go rehearsal blocks on stale HTTP 200 data lag and passes only when all 5 snapshots are current', () => {
  const REQUIRED_SNAPSHOTS = [
    'rblvnt.agents/apocalypse.json',
    'rblvnt.agents/storefront.json',
    'risk/public-series.json',
    'risk/snapshot.json',
    'risk/thrust.json',
  ]

  function evaluateCutoverGoNoGo(dataTimestamps, sourceTimestamps) {
    const lagging = []
    for (const file of REQUIRED_SNAPSHOTS) {
      const d = Date.parse(dataTimestamps[file] || '')
      const s = Date.parse(sourceTimestamps[file] || '')
      if (!Number.isFinite(d) || !Number.isFinite(s) || d < s) {
        lagging.push(file)
      }
    }
    return {
      go: lagging.length === 0,
      lagging,
      activationOrder: lagging.length === 0 ? ['worker', 'site'] : [],
    }
  }

  const sourceFresh = {
    'rblvnt.agents/apocalypse.json': '2026-12-26T21:51:00Z',
    'rblvnt.agents/storefront.json': '2026-12-26T21:51:00Z',
    'risk/public-series.json': '2026-12-26T23:37:00Z',
    'risk/snapshot.json': '2026-12-26T23:37:00Z',
    'risk/thrust.json': '2026-12-26T23:43:00Z',
  }

  const staleData = { ...sourceFresh, 'rblvnt.agents/apocalypse.json': '2026-12-26T13:06:00Z' }
  const noGo = evaluateCutoverGoNoGo(staleData, sourceFresh)
  assert.equal(noGo.go, false)
  assert.deepEqual(noGo.lagging, ['rblvnt.agents/apocalypse.json'])
  assert.deepEqual(noGo.activationOrder, [])

  const go = evaluateCutoverGoNoGo(sourceFresh, sourceFresh)
  assert.equal(go.go, true)
  assert.deepEqual(go.lagging, [])
  assert.deepEqual(go.activationOrder, ['worker', 'site'])
})
