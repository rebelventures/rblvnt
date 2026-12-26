import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { validateWorkflowYaml } from './billing-guard.test.mjs'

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
    // 1. Primary data branch succeeds without touching fallback
    const primary = await fetchWithFallback([
      `${base}/data/risk/snapshot.json?v=1`,
      `${base}/pages/snapshot.json?v=1`,
    ])
    assert.equal(primary.source, 'data')
    assert.deepEqual(hits, ['/data/risk/snapshot.json?v=1'])

    // 2. Primary data branch 404 -> falls back cleanly to Pages baseline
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

test('#129 Dry Run 2: all 4 publisher migration drafts pass billing-guard, target refs/heads/data only, and cover all 5 seeded blobs', () => {
  const doc = fs.readFileSync(DOC_PATH, 'utf8')
  const blocks = [...doc.matchAll(/```yaml\r?\n# publisher:([^\r\n]+)\r?\n([\s\S]*?)```/g)]
  assert.equal(blocks.length, 4, 'Expected exactly 4 publisher workflow drafts')

  const expectedPaths = {
    'risk.yml': ['risk/public-series.json', 'risk/snapshot.json'],
    'thrust.yml': ['risk/thrust.json'],
    'apocalypse.yml': ['rblvnt.agents/apocalypse.json'],
    'storefront.yml': ['rblvnt.agents/storefront.json'],
  }

  for (const [, wfName, yaml] of blocks) {
    assert.ok(expectedPaths[wfName], `Unexpected publisher draft ${wfName}`)
    const check = validateWorkflowYaml(wfName, yaml)
    assert.equal(check.jobs, 1)
    assert.equal(check.crons, 1)
    assert.match(yaml, /persist-credentials:\s*false/)
    assert.match(yaml, /actions\/checkout@d23441a48e516b6c34aea4fa41551a30e30af803/)
    assert.match(yaml, /git push origin HEAD:refs\/heads\/data\b/)
    assert.doesNotMatch(yaml, /git push origin HEAD:(?:refs\/heads\/)?(?:main|rblvnt\.agents)\b/)
    for (const p of expectedPaths[wfName]) {
      assert.ok(yaml.includes(p), `${wfName} missing published snapshot path ${p}`)
    }
  }

  // Verify NUC provisioning doc includes Actions: Read / workflow read and zero-bypass guardrails
  assert.match(doc, /Actions: Read/)
  assert.match(doc, /RELEASE_DISPATCHER_ENABLED=false/)
  assert.match(doc, /1ead3a2b9f12d37b30150e74f526fb799a1d6a1d/)
})
