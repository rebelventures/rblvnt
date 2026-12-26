import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import worker, { BILLING_LIMITS, external, glitchStatus, record, refreshBrief } from './worker.js'

function createDb(withEventsSchema = false) {
  const sqlite = new DatabaseSync(':memory:')
  if (withEventsSchema) sqlite.exec(readFileSync('schema.sql', 'utf8'))
  function wrap(sql, args = []) {
    return {
      bind: (...values) => wrap(sql, values),
      run: async () => {
        const res = sqlite.prepare(sql).run(...args)
        return { meta: { changes: res.changes } }
      },
      all: async () => ({ results: sqlite.prepare(sql).all(...args) }),
      first: async () => sqlite.prepare(sql).get(...args) ?? null
    }
  }
  const OBS = {
    prepare: sql => wrap(sql),
    batch: async statements => Promise.all(statements.map(s => s.run()))
  }
  return { sqlite, OBS }
}

function createBatchAllDb() {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec(readFileSync('schema.sql', 'utf8'))
  const OBS = {
    prepare(sql) {
      const stmt = (...args) => ({
        bind: stmt,
        run: async () => {
          if (/^\s*(?:SELECT|WITH)\b|\bRETURNING\b/i.test(sql)) {
            const results = sqlite.prepare(sql).all(...args)
            return { results, meta: { changes: results.length } }
          }
          const res = sqlite.prepare(sql).run(...args)
          return { results: [], meta: { changes: res.changes } }
        },
        all: async () => ({ results: sqlite.prepare(sql).all(...args) }),
        first: async () => sqlite.prepare(sql).get(...args) ?? null
      })
      return stmt()
    },
    batch: async statements => Promise.all(statements.map(s => s.run()))
  }
  return { sqlite, OBS }
}

const day = 86400000
const hour = 3600000
const baseTime = Date.UTC(2026, 11, 22, 0, 30)

const sampleArchive = now => ({
  schema: 1,
  at: new Date(now).toISOString(),
  feeds: 2,
  total: 2,
  evidence: [
    { side: 'support', signal: 'Funding pressure', title: 'Funding standoff continues', publisher: 'Example A', url: 'https://example.com/a', published: new Date(now).toISOString() },
    { side: 'counter', signal: 'Cross-party action', title: 'Lawmakers draft compromise', publisher: 'Example B', url: 'https://example.org/b', published: new Date(now).toISOString() }
  ]
})

const validAnswer = {
  support: { summary: 'Reports suggest continued funding pressure.', evidenceIds: ['E1'] },
  counter: { summary: 'Reports suggest lawmakers are drafting a compromise.', evidenceIds: ['E2'] },
  limitation: 'Headlines alone cannot confirm legislative outcomes.'
}

function makeEnv(response = validAnswer) {
  const { sqlite, OBS } = createDb()
  const aiCalls = []
  return {
    sqlite,
    OBS,
    AI_BRIEF_ENABLED: 'true',
    AI: {
      run: async (model, request) => {
        aiCalls.push({ model, request })
        return { response }
      }
    },
    aiCalls
  }
}

function addGrant(env, prefix, calls = '5', daysAhead = 10, now = baseTime) {
  Object.assign(env, {
    [prefix + '_API_KEY']: 'test-only-placeholder-key',
    [prefix + '_FREE_ONLY']: 'true',
    [prefix + '_FREE_CALLS']: String(calls),
    [prefix + '_FREE_UNTIL']: new Date(now + daysAhead * day).toISOString()
  })
}

const openRouterPayload = {
  model: 'openrouter/free',
  messages: [{ role: 'user', content: 'test' }],
  max_tokens: 650,
  provider: { max_price: { prompt: 0, completion: 0, request: 0 } }
}

test('fail closed: missing/corrupt D1 state or unreadable allowance blocks all provider traffic', async t => {
  const mock = t.mock.method(globalThis, 'fetch', async () => {
    throw Error('Network must not be called when state is unreadable')
  })

  // 1. D1 error during breaker lookup fails closed
  const e1 = makeEnv()
  addGrant(e1, 'GROQ', 5)
  const brokenObs = {
    prepare: () => ({
      bind: () => ({
        run: async () => { throw Error('D1 unavailable') },
        first: async () => { throw Error('D1 unavailable') },
        all: async () => { throw Error('D1 unavailable') }
      })
    }),
    batch: async () => { throw Error('D1 unavailable') }
  }
  assert.equal(await external({ ...e1, OBS: brokenObs }, 'groq', { model: 'openai/gpt-oss-120b' }, baseTime), null)

  // 2. Corrupted breaker state fails closed
  const e2 = makeEnv()
  addGrant(e2, 'GROQ', 5)
  await refreshBrief(e2, baseTime, () => sampleArchive(baseTime))
  e2.sqlite.prepare("INSERT INTO glitch_breaker(provider,state,failures,opened_at,cooldown_until,reason) VALUES('groq','corrupted_state',0,0,0,'bad')").run()
  assert.equal(await external(e2, 'groq', { model: 'openai/gpt-oss-120b' }, baseTime + day), null)

  // 3. Corrupted negative usage row fails closed
  const e3 = makeEnv()
  addGrant(e3, 'GROQ', 5)
  await refreshBrief(e3, baseTime, () => sampleArchive(baseTime))
  e3.sqlite.prepare("INSERT INTO glitch_usage(provider,used,last_day) VALUES('groq',-5,0)").run()
  assert.equal(await external(e3, 'groq', { model: 'openai/gpt-oss-120b' }, baseTime + day), null)

  // 4. Invalid GLITCH_MAX_EXTERNAL_PER_SLOT fails closed
  const e4 = makeEnv()
  addGrant(e4, 'GROQ', 5)
  e4.GLITCH_MAX_EXTERNAL_PER_SLOT = '99'
  assert.equal(await external(e4, 'groq', { model: 'openai/gpt-oss-120b' }, baseTime), null)

  // 5. Unknown provider host fails closed
  assert.equal(await external(e4, 'openai', {}, baseTime), null)

  // 6. Missing or corrupt allowance env vars fail closed
  const badConfigs = [
    { AI_BRIEF_ENABLED: 'false' },
    { GROQ_FREE_ONLY: 'false' },
    { GROQ_FREE_ONLY: undefined },
    { GROQ_API_KEY: '   ' },
    { GROQ_FREE_CALLS: '0' },
    { GROQ_FREE_CALLS: '-3' },
    { GROQ_FREE_CALLS: 'abc' },
    { GROQ_FREE_CALLS: '31' },
    { GROQ_FREE_UNTIL: 'not-a-timestamp' },
    { GROQ_FREE_UNTIL: new Date(baseTime - 1000).toISOString() },
    { GROQ_FREE_UNTIL: new Date(baseTime + (BILLING_LIMITS.maxGrantWindowDays + 10) * day).toISOString() }
  ]
  for (const override of badConfigs) {
    const eb = makeEnv()
    addGrant(eb, 'GROQ', 5)
    Object.assign(eb, override)
    assert.equal(await external(eb, 'groq', { model: 'openai/gpt-oss-120b' }, baseTime), null)
  }

  // 7. Corrupt future last_day in glitch_usage fails closed
  const eFuture = makeEnv()
  addGrant(eFuture, 'GROQ', 5)
  await refreshBrief(eFuture, baseTime, () => sampleArchive(baseTime))
  eFuture.sqlite.prepare("INSERT INTO glitch_usage(provider,used,last_day) VALUES('groq',1,?)").run(Math.floor(baseTime / day) + 100)
  assert.equal(await external(eFuture, 'groq', { model: 'openai/gpt-oss-120b' }, baseTime + day), null)

  assert.equal(mock.mock.callCount(), 0)
})

test('independent enforcement: OpenRouter rejects paid models, missing max_price=0, or plugins fail closed', async t => {
  const e = makeEnv()
  addGrant(e, 'OPENROUTER', 5)
  const mock = t.mock.method(globalThis, 'fetch', async () => Response.json({ choices: [{ message: { content: '{}' } }] }))

  // Paid model
  assert.equal(await external(e, 'openrouter', { ...openRouterPayload, model: 'openai/gpt-4o' }, baseTime), null)
  // Missing max_price
  assert.equal(await external(e, 'openrouter', { model: 'openrouter/free', messages: [] }, baseTime), null)
  // Non-zero max_price
  assert.equal(await external(e, 'openrouter', { ...openRouterPayload, provider: { max_price: { prompt: 0.01, completion: 0, request: 0 } } }, baseTime), null)
  // Paid web plugin attached
  assert.equal(await external(e, 'openrouter', { ...openRouterPayload, plugins: [{ id: 'web' }] }, baseTime), null)

  assert.equal(mock.mock.callCount(), 0)
  assert.equal(Object.isFrozen(BILLING_LIMITS), true)
})

test('concurrency protection: simultaneous requests cannot bypass provider, last-budget, slot, or Workers AI neuron limits', async t => {
  // 1. 10 simultaneous external() calls on same provider with grant=1 -> exactly 1 fetch
  const e1 = makeEnv()
  addGrant(e1, 'GROQ', 1)
  let groqFetches = 0
  t.mock.method(globalThis, 'fetch', async () => {
    groqFetches++
    return Response.json({ ok: true })
  })
  const results1 = await Promise.all(Array.from({ length: 10 }, () => external(e1, 'groq', { model: 'openai/gpt-oss-120b' }, baseTime)))
  assert.equal(groqFetches, 1)
  assert.equal(results1.filter(Boolean).length, 1)

  // 1b. Concurrent last-budget reservation: grant=3, 2 already consumed across prior days, 10 calls race for final 1 unit
  const eLast = makeEnv()
  addGrant(eLast, 'EXA', 3, 20, baseTime)
  let exaFetches = 0
  t.mock.method(globalThis, 'fetch', async () => {
    exaFetches++
    return Response.json({ ok: true })
  })
  assert.deepEqual(await external(eLast, 'exa', { query: 'day0' }, baseTime), { ok: true })
  assert.deepEqual(await external(eLast, 'exa', { query: 'day1' }, baseTime + day), { ok: true })
  assert.equal(exaFetches, 2)
  const lastRace = await Promise.all(Array.from({ length: 10 }, () => external(eLast, 'exa', { query: 'day2-last' }, baseTime + 2 * day)))
  assert.equal(lastRace.filter(Boolean).length, 1)
  assert.equal(exaFetches, 3)
  assert.equal(eLast.sqlite.prepare("SELECT used FROM glitch_usage WHERE provider='exa'").get().used, 3)
  // Next day remains permanently blocked because grant is exhausted
  assert.equal(await external(eLast, 'exa', { query: 'day3-over' }, baseTime + 3 * day), null)
  assert.equal(exaFetches, 3)

  // 2. 5 simultaneous external() calls across 5 distinct providers with GLITCH_MAX_EXTERNAL_PER_SLOT=2 -> at most 2 fetches
  const e2 = makeEnv()
  for (const p of ['GROQ', 'OPENROUTER', 'EXA', 'TAVILY', 'FIRECRAWL']) addGrant(e2, p, 5)
  e2.GLITCH_MAX_EXTERNAL_PER_SLOT = '2'
  let slotFetches = 0
  t.mock.method(globalThis, 'fetch', async () => {
    slotFetches++
    return Response.json({ ok: true })
  })
  const payloads = {
    groq: { model: 'openai/gpt-oss-120b' },
    openrouter: openRouterPayload,
    exa: { query: 'test' },
    tavily: { query: 'test' },
    firecrawl: { url: 'https://www.cbo.gov/' }
  }
  const results2 = await Promise.all(Object.entries(payloads).map(([name, body]) => external(e2, name, body, baseTime)))
  assert.equal(slotFetches, 2)
  assert.equal(results2.filter(Boolean).length, 2)

  // 3. 8 simultaneous refreshBrief() calls in same slot -> at most 1 AI.run call
  const e3 = makeEnv()
  const runs = await Promise.all(Array.from({ length: 8 }, () => refreshBrief(e3, baseTime, () => sampleArchive(baseTime))))
  assert.equal(e3.aiCalls.length, 1)
  assert.equal(runs.filter(r => r === 'refreshed').length, 1)
  assert.equal(runs.filter(r => r === 'already_attempted').length, 7)

  // 4. Workers AI daily neuron budget blocks extra AI.run calls even across different slots on same UTC day
  const e4 = makeEnv()
  assert.equal(await refreshBrief(e4, baseTime, () => sampleArchive(baseTime), { aiNeuronLimit: 250 }), 'refreshed')
  assert.equal(e4.aiCalls.length, 1)
  await assert.rejects(
    refreshBrief(e4, baseTime + 6 * hour, () => sampleArchive(baseTime + 6 * hour), { aiNeuronLimit: 250 }),
    /AI daily neuron budget exhausted/
  )
  assert.equal(e4.aiCalls.length, 1)
})

test('UTC midnight rollover: daily provider slot and Workers AI neuron budget reset strictly at 00:00:00Z', async t => {
  // 1. Provider daily slot rollover across 23:59:59Z -> 00:00:00Z
  const e = makeEnv()
  const tBefore = Date.UTC(2026, 11, 22, 23, 59, 59)
  const tSameDay = Date.UTC(2026, 11, 22, 23, 59, 59, 500)
  const tMidnight = Date.UTC(2026, 11, 23, 0, 0, 0)
  const tNextDaySecond = Date.UTC(2026, 11, 23, 0, 0, 1)
  addGrant(e, 'GROQ', 5, 10, tBefore)

  let fetches = 0
  t.mock.method(globalThis, 'fetch', async () => {
    fetches++
    return Response.json({ ok: true })
  })

  assert.deepEqual(await external(e, 'groq', { model: 'openai/gpt-oss-120b' }, tBefore), { ok: true })
  assert.equal(fetches, 1)
  // Same UTC day 500ms later is rejected
  assert.equal(await external(e, 'groq', { model: 'openai/gpt-oss-120b' }, tSameDay), null)
  assert.equal(fetches, 1)
  // Exact UTC midnight opens next UTC day's single attempt
  assert.deepEqual(await external(e, 'groq', { model: 'openai/gpt-oss-120b' }, tMidnight), { ok: true })
  assert.equal(fetches, 2)
  // Second call 1s into new UTC day is rejected
  assert.equal(await external(e, 'groq', { model: 'openai/gpt-oss-120b' }, tNextDaySecond), null)
  assert.equal(fetches, 2)

  // 2. Workers AI daily neuron budget rolls over at 00:00:00Z
  const eAi = makeEnv()
  const slotDay1A = Date.UTC(2026, 11, 22, 12, 5, 0)
  const slotDay1B = Date.UTC(2026, 11, 22, 23, 59, 0)
  const slotDay2 = Date.UTC(2026, 11, 23, 0, 0, 0)
  assert.equal(await refreshBrief(eAi, slotDay1A, () => sampleArchive(slotDay1A), { aiNeuronLimit: 250 }), 'refreshed')
  assert.equal(eAi.aiCalls.length, 1)
  await assert.rejects(
    refreshBrief(eAi, slotDay1B, () => sampleArchive(slotDay1B), { aiNeuronLimit: 250 }),
    /AI daily neuron budget exhausted/
  )
  assert.equal(eAi.aiCalls.length, 1)
  assert.equal(await refreshBrief(eAi, slotDay2, () => sampleArchive(slotDay2), { aiNeuronLimit: 250 }), 'refreshed')
  assert.equal(eAi.aiCalls.length, 2)
})

test('circuit breaker: HTTP 402/401/403 permanently trips billing breaker with zero runtime auto-recovery', async t => {
  for (const status of [402, 401, 403]) {
    const e = makeEnv()
    addGrant(e, 'EXA', 10, 30, baseTime)
    let fetches = 0
    t.mock.method(globalThis, 'fetch', async () => {
      fetches++
      return new Response('billing blocked', { status })
    })

    await assert.rejects(external(e, 'exa', { query: 'test' }, baseTime), /billing or auth blocked/)
    assert.equal(fetches, 1)

    // Still permanently blocked 10 days later (well past 48h cooldown) -> 0 additional fetches
    assert.equal(await external(e, 'exa', { query: 'test' }, baseTime + 10 * day), null)
    assert.equal(fetches, 1)

    // /glitch.json surfaces tripped_billing state and marks provider unavailableToday=false
    const st = await glitchStatus(e, baseTime + 10 * day)
    assert.equal(st.providers.exa.breaker.state, 'tripped_billing')
    assert.equal(st.providers.exa.availableToday, false)
  }
})

test('circuit breaker: 2x HTTP 429 opens 24h cooldown, single atomic half-open probe recovers or doubles cooldown', async t => {
  const e = makeEnv()
  addGrant(e, 'GROQ', 10, 30, baseTime)
  let mode = '429'
  let fetches = 0
  t.mock.method(globalThis, 'fetch', async () => {
    fetches++
    if (mode === '429') return new Response('', { status: 429 })
    return Response.json({ ok: true })
  })

  // Day 0: first 429 -> failures=1, still closed
  await assert.rejects(external(e, 'groq', { model: 'openai/gpt-oss-120b' }, baseTime))
  assert.equal((await glitchStatus(e, baseTime)).providers.groq.breaker.state, 'closed')
  assert.equal((await glitchStatus(e, baseTime)).providers.groq.breaker.failures, 1)

  // Day 1: second consecutive 429 -> opens breaker for 24h
  const day1 = baseTime + day
  await assert.rejects(external(e, 'groq', { model: 'openai/gpt-oss-120b' }, day1))
  assert.equal((await glitchStatus(e, day1)).providers.groq.breaker.state, 'open')
  assert.equal(fetches, 2)

  // Day 1 + 12h (inside 24h cooldown): blocked with 0 fetches
  assert.equal(await external(e, 'groq', { model: 'openai/gpt-oss-120b' }, day1 + 12 * hour), null)
  assert.equal(fetches, 2)

  // Day 2 (after 24h cooldown): 5 concurrent calls race -> ONLY 1 half-open probe allowed; probe fails -> doubled 48h cooldown
  const day2 = day1 + 24 * hour
  const probeFails = await Promise.allSettled(Array.from({ length: 5 }, () => external(e, 'groq', { model: 'openai/gpt-oss-120b' }, day2)))
  assert.equal(fetches, 3)
  assert.equal(probeFails.filter(r => r.status === 'rejected').length, 1)
  assert.equal(probeFails.filter(r => r.status === 'fulfilled' && r.value === null).length, 4)

  // Day 3 (+24h after failed probe): STILL blocked under 48h doubled cooldown
  assert.equal(await external(e, 'groq', { model: 'openai/gpt-oss-120b' }, day2 + 24 * hour), null)
  assert.equal(fetches, 3)

  // Day 4 (+48h after failed probe): recovery probe succeeds -> breaker resets to closed, failures=0
  mode = 'ok'
  const day4 = day2 + 48 * hour
  const recovered = await external(e, 'groq', { model: 'openai/gpt-oss-120b' }, day4)
  assert.deepEqual(recovered, { ok: true })
  assert.equal(fetches, 4)
  const stAfter = await glitchStatus(e, day4)
  assert.equal(stAfter.providers.groq.breaker.state, 'closed')
  assert.equal(stAfter.providers.groq.breaker.failures, 0)
})

test('bounds & graceful degradation: AI.run timeout and oversized external response preserve last valid cache', async t => {
  const e = makeEnv()
  // Seed one valid brief first
  assert.equal(await refreshBrief(e, baseTime, () => sampleArchive(baseTime)), 'refreshed')

  // Next slot: Workers AI hangs -> times out at 30ms; Groq returns >256KB oversized body -> rejected; cache preserved!
  addGrant(e, 'GROQ', 5)
  e.AI.run = () => new Promise(() => {})
  t.mock.method(globalThis, 'fetch', async () => new Response('{"x":"' + 'a'.repeat(BILLING_LIMITS.maxExternalResponseBytes + 1024) + '"}', {
    status: 200,
    headers: { 'Content-Type': 'application/json' }
  }))

  await assert.rejects(
    refreshBrief(e, baseTime + 6 * hour, () => sampleArchive(baseTime + 6 * hour), { aiTimeoutMs: 30 }),
    /Inference unavailable/
  )

  // Cached brief remains readable and gracefully degrades to stale after 12h
  const res = await worker.fetch(new Request('https://agents.rblvnt.com/intelligence.json'), e)
  const body = await res.json()
  assert.equal(body.generatedAt, new Date(baseTime).toISOString())
  assert.equal(body.brief.support.evidenceIds[0], 'E1')
})

test('resource isolation: telemetry write-shedding caps public D1 writes while MCP and Lab Notes keep operating', async () => {
  const { sqlite, OBS } = createBatchAllDb()
  const req = new Request('https://agents.rblvnt.com/mcp', { headers: { 'CF-Connecting-IP': '192.0.2.55' } })

  // 10 concurrent telemetry writes with cap=3 -> strictly 3 rows written, 7 shed cleanly
  await Promise.all(Array.from({ length: 10 }, (_, i) => record(OBS, req, '', 'self_help', 'Claude', true, undefined, baseTime + i, 3)))
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM events').get().n, 3)
  assert.equal(sqlite.prepare('SELECT writes FROM telemetry_daily').get().writes, 3)

  // Public MCP request still succeeds even when telemetry is saturated
  const mcpRes = await worker.fetch(new Request('https://agents.rblvnt.com/mcp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'self_help', arguments: {} } })
  }), { OBS }, { waitUntil: () => {} })
  assert.equal(mcpRes.status, 200)
  assert.equal((await mcpRes.json()).result.content[0].text, 'You are special and beautiful.')

  // Lab Notes remains completely operational and isolated
  const ownerKey = 'k'.repeat(48)
  const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(ownerKey))), n => n.toString(16).padStart(2, '0')).join('')
  const labRes = await worker.fetch(new Request('https://agents.rblvnt.com/lab', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + ownerKey },
    body: JSON.stringify({ op: 'add', args: { kind: 'thought', title: 'Isolation check', note: 'Lab stays healthy when telemetry sheds.' } })
  }), { OBS, LAB_OWNER_SHA: digest })
  assert.equal(labRes.status, 200)
  assert.ok((await labRes.json()).id > 0)
})

test('resource isolation: GET /glitch.json, /intelligence.json, and /reviews use edge cache and never cache 503', async t => {
  const e = makeEnv()
  await refreshBrief(e, baseTime, () => sampleArchive(baseTime))
  const store = new Map()
  let puts = 0
  const fakeCache = {
    match: async req => store.get(req.url)?.clone(),
    put: async (req, res) => { puts++; store.set(req.url, res.clone()) }
  }
  const prevCaches = globalThis.caches
  Object.defineProperty(globalThis, 'caches', { value: { default: fakeCache }, configurable: true, writable: true })
  t.after(() => Object.defineProperty(globalThis, 'caches', { value: prevCaches, configurable: true, writable: true }))

  let dbReads = 0
  const countingObs = {
    prepare: sql => {
      dbReads++
      return e.OBS.prepare(sql)
    },
    batch: stmts => e.OBS.batch(stmts)
  }
  const pending = []
  const ctx = { waitUntil: p => pending.push(p) }

  // First GET /glitch.json hits D1 and populates edge cache; second hits edge cache with 0 D1 reads
  const r1 = await worker.fetch(new Request('https://agents.rblvnt.com/glitch.json'), { ...e, OBS: countingObs }, ctx)
  await Promise.all(pending.splice(0))
  assert.equal(r1.status, 200)
  assert.match(r1.headers.get('Cache-Control'), /max-age=60/)
  const readsAfterFirst = dbReads
  assert.ok(readsAfterFirst > 0)

  const r2 = await worker.fetch(new Request('https://agents.rblvnt.com/glitch.json'), { ...e, OBS: countingObs }, ctx)
  assert.equal(r2.status, 200)
  assert.equal(dbReads, readsAfterFirst)

  // /intelligence.json caches ready response
  const i1 = await worker.fetch(new Request('https://agents.rblvnt.com/intelligence.json'), { ...e, OBS: countingObs }, ctx)
  await Promise.all(pending.splice(0))
  assert.equal(i1.status, 200)
  const readsAfterIntel = dbReads
  const i2 = await worker.fetch(new Request('https://agents.rblvnt.com/intelligence.json'), { ...e, OBS: countingObs }, ctx)
  assert.equal(i2.status, 200)
  assert.equal(dbReads, readsAfterIntel)

  // /reviews caches ready response with 0 extra D1 reads on hit
  const { OBS: reviewsObs } = createBatchAllDb()
  let reviewReads = 0
  const countingReviewsObs = {
    prepare: sql => { reviewReads++; return reviewsObs.prepare(sql) },
    batch: stmts => reviewsObs.batch(stmts)
  }
  const rv1 = await worker.fetch(new Request('https://agents.rblvnt.com/reviews'), { OBS: countingReviewsObs }, ctx)
  await Promise.all(pending.splice(0))
  assert.equal(rv1.status, 200)
  assert.match(rv1.headers.get('Cache-Control'), /max-age=30/)
  const readsAfterReviews = reviewReads
  const rv2 = await worker.fetch(new Request('https://agents.rblvnt.com/reviews'), { OBS: countingReviewsObs }, ctx)
  assert.equal(rv2.status, 200)
  assert.equal(reviewReads, readsAfterReviews)

  // 503 error response on /glitch.json (uninitialized DB) is NEVER cached
  store.clear()
  const putsBeforeErr = puts
  const errRes = await worker.fetch(new Request('https://agents.rblvnt.com/glitch.json'), { OBS: createDb().OBS }, ctx)
  await Promise.all(pending.splice(0))
  assert.equal(errRes.status, 503)
  assert.equal(errRes.headers.get('Cache-Control'), 'no-store')
  assert.equal(puts, putsBeforeErr)
})

const ALLOWED_LOCAL_WORKER_MODULES = Object.freeze([
  './lab-research-registry.js',
  './lab-queue.js'
])

function extractModuleSpecifiers(source) {
  const specs = []
  const staticRe = /(?:^|[;\n])\s*(?:import\s+(?:[^;'"]*?\s+from\s+)?|export\s+(?:\*|\{[^}]*\})\s+from\s+)(['"])([^'"\r\n]+)\1/g
  let match
  while ((match = staticRe.exec(source)) !== null) specs.push(match[2])
  return specs
}

function assertAllowlistedWorkerImports(source, { allowlist = ALLOWED_LOCAL_WORKER_MODULES, readLocal }) {
  assert.ok(!/\bimport\s*\(/.test(source), 'worker.js must not use dynamic import()')
  assert.ok(!/\brequire\s*\(/.test(source), 'worker.js must not use require()')

  const imported = extractModuleSpecifiers(source)
  for (const spec of imported) {
    assert.ok(
      spec.startsWith('./') && !spec.includes('..') && !spec.includes('\\') && allowlist.includes(spec),
      `Unallowlisted worker.js module import: ${spec}`
    )
    const localSrc = readLocal(spec)
    assert.equal(typeof localSrc, 'string', `Allowlisted local module could not be read: ${spec}`)
    assert.ok(!/\bimport\s*\(/.test(localSrc), `Local module ${spec} must not use dynamic import()`)
    assert.ok(!/\brequire\s*\(/.test(localSrc), `Local module ${spec} must not use require()`)
    assert.deepEqual(
      extractModuleSpecifiers(localSrc),
      [],
      `Local module ${spec} must remain standalone with zero transitive imports`
    )
    assert.ok(!/\bfetch\s*\(/.test(localSrc), `Local module ${spec} must not invoke fetch() directly outside worker billing guards`)
  }
  return imported
}

test('static policy gate: wrangler.jsonc and worker.js prohibit paid bindings, active cron drift, and unallowlisted providers', () => {
  const wranglerRaw = readFileSync('wrangler.jsonc', 'utf8')
  const wranglerClean = wranglerRaw.replace(/^\s*\/\/.*$/gm, '')
  const wrangler = JSON.parse(wranglerClean)

  // No paid-risk Cloudflare bindings in wrangler.jsonc
  for (const forbidden of ['r2_buckets', 'kv_namespaces', 'queues', 'durable_objects', 'vectorize', 'hyperdrive', 'browser', 'workflows', 'analytics_engine']) {
    assert.equal(wrangler[forbidden], undefined, `Forbidden paid-risk binding in wrangler.jsonc: ${forbidden}`)
  }
  assert.notEqual(wrangler.logpush, true, 'logpush must not be enabled')
  assert.deepEqual(wrangler.triggers?.crons || [], [], 'Glitch cron must stay disabled in wrangler.jsonc until #51/#221 Owner approval')
  assert.equal(wrangler.vars?.AI_BRIEF_ENABLED, 'false', 'wrangler.jsonc must default AI_BRIEF_ENABLED to false (fail-closed)')

  // Static worker.js invariants: verified 3-module local allowlist (matches live Cloudflare Workers upload/wrangler packaging), OpenRouter max_price=0, redirect:'error'
  const src = readFileSync('worker.js', 'utf8')
  const importedModules = assertAllowlistedWorkerImports(src, {
    readLocal: spec => {
      const resolved = new URL(spec, import.meta.url)
      assert.ok(existsSync(resolved), `Allowlisted local worker module missing on disk: ${spec}`)
      return readFileSync(resolved, 'utf8')
    }
  })
  assert.deepEqual(
    [...importedModules].sort(),
    [...ALLOWED_LOCAL_WORKER_MODULES].sort(),
    'Combined Worker must retain both shipped sibling modules (./lab-research-registry.js and ./lab-queue.js)'
  )
  assert.ok(src.includes("model:'openrouter/free'") || src.includes("'openrouter/free'"), 'OpenRouter must use openrouter/free')
  assert.ok(src.includes('max_price:{prompt:0,completion:0,request:0}'), 'OpenRouter must enforce max_price=0')
  assert.ok(src.includes("redirect:'error'"), 'External provider fetches must enforce redirect:error')
})

test('static policy gate: module import allowlist rejects external packages, URLs, parent traversal, dynamic imports, and transitive fetch/imports', () => {
  const okModules = {
    './lab-research-registry.js': 'export function labServiceSearch() { return [] }\n',
    './lab-queue.js': 'export function labCounts() { return {} }\n'
  }
  const allowed = assertAllowlistedWorkerImports(
    "import { labServiceSearch } from './lab-research-registry.js'\nimport { labCounts } from './lab-queue.js'\nexport default {}\n",
    { readLocal: spec => okModules[spec] }
  )
  assert.deepEqual(allowed, ['./lab-research-registry.js', './lab-queue.js'])

  const rejectedSources = [
    "import OpenAI from 'openai'\n",
    "import 'https://evil.example/payload.js'\n",
    "import fs from 'node:fs'\n",
    "import x from '../outside.js'\n",
    "import x from './unapproved.js'\n",
    "export * from './unapproved.js'\n",
    "export { x } from 'https://evil.example/x.js'\n",
    "const m = await import('./lab-queue.js')\n",
    "const fs = require('node:fs')\n"
  ]
  for (const bad of rejectedSources) {
    assert.throws(
      () => assertAllowlistedWorkerImports(bad, { readLocal: spec => okModules[spec] }),
      `Expected allowlist gate to reject: ${bad.trim()}`
    )
  }

  // Transitive external import in an allowlisted sibling module must fail closed
  assert.throws(
    () => assertAllowlistedWorkerImports("import { a } from './lab-queue.js'\n", {
      readLocal: () => "import x from 'openai'\nexport const a = 1\n"
    }),
    /zero transitive imports/
  )

  // Unallowlisted outbound fetch() inside an allowlisted sibling module must fail closed
  assert.throws(
    () => assertAllowlistedWorkerImports("import { a } from './lab-queue.js'\n", {
      readLocal: () => "export async function a() { return fetch('https://api.openai.com/v1/chat/completions') }\n"
    }),
    /must not invoke fetch/
  )
})
