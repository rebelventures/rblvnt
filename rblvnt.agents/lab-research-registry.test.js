import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import worker from './worker.js'
import { ensureServiceRegistry } from './lab-research-registry.js'

function createHarness() {
  const key = crypto.randomUUID() + crypto.randomUUID()
  const sqlite = new DatabaseSync(':memory:')
  let failOnceOnSql = null
  const wrap = (sql, args = []) => ({
    sql,
    bind: (...v) => wrap(sql, v),
    run: () => {
      if (failOnceOnSql && sql.includes(failOnceOnSql)) {
        failOnceOnSql = null
        throw new Error('Injected D1 write failure')
      }
      const total = () => sqlite.prepare('SELECT total_changes() n').get().n
      const before = total()
      const r = sqlite.prepare(sql).run(...args)
      return { meta: { changes: total() - before, last_row_id: r.lastInsertRowid } }
    },
    all: () => ({ results: sqlite.prepare(sql).all(...args) }),
    first: () => sqlite.prepare(sql).get(...args),
  })
  // Transactional batch matching Cloudflare D1 atomic batch semantics
  const batch = list => {
    sqlite.exec('BEGIN IMMEDIATE')
    try {
      const out = list.map(q => q.run())
      sqlite.exec('COMMIT')
      return out
    } catch (err) {
      sqlite.exec('ROLLBACK')
      throw err
    }
  }
  const env = {
    LAB_OWNER_SHA: createHash('sha256').update(key).digest('hex'),
    OBS: { prepare: wrap, batch },
  }
  async function api(op, args = {}, token = key, path = '/lab', origin = 'https://rblvnt.com') {
    const r = await worker.fetch(new Request('https://agents.rblvnt.com' + path, {
      method: 'POST',
      headers: { origin, Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify(path === '/lab' ? { op, args } : { jsonrpc: '2.0', id: 1, method: op, params: args }),
    }), env, {})
    return { code: r.status, ...await r.json() }
  }
  async function mcp(token, name, args = {}) {
    const res = await api('tools/call', { name, arguments: args }, token, '/lab/mcp')
    assert.equal(res.code, 200)
    return res.result
  }
  return { key, sqlite, env, api, mcp, injectFailOnce: fragment => { failOnceOnSql = fragment } }
}

test('private Lab MCP initialize reports aligned rblvnt-lab serverInfo version 1.2.0 across all roles', async () => {
  const { key, api } = createHarness()
  await api('me')
  const reader = (await api('issue', { name: 'init-reader', role: 'reader' })).key
  const commenter = (await api('issue', { name: 'init-commenter', role: 'commenter' })).key
  const writer = (await api('issue', { name: 'init-writer', role: 'writer' })).key
  const delegate = (await api('issue', { name: 'init-delegate', role: 'delegate' })).key

  for (const token of [reader, commenter, writer, delegate, key]) {
    const init = await api('initialize', { protocolVersion: '2025-06-18' }, token, '/lab/mcp')
    assert.equal(init.code, 200)
    assert.equal(init.result.protocolVersion, '2025-06-18')
    assert.deepEqual(init.result.serverInfo, { name: 'rblvnt-lab', version: '1.2.0' })
  }
})

test('MCP tools/list independently enforces exact role-scoped tool discovery and call boundaries for all five roles (#296, #298, #299)', async () => {
  const { key, api } = createHarness()
  await api('me')
  const reader = (await api('issue', { name: 'reg-reader', role: 'reader' })).key
  const commenter = (await api('issue', { name: 'reg-commenter', role: 'commenter' })).key
  const writer = (await api('issue', { name: 'vesper-desk', role: 'writer' })).key
  const delegate = (await api('issue', { name: 'sirena-del', role: 'delegate' })).key

  const expected = {
    reader: ['lab_capabilities', 'lab_search', 'lab_get', 'lab_brief', 'lab_inbox', 'lab_team', 'lab_research_queue', 'lab_service_search'],
    commenter: ['lab_capabilities', 'lab_search', 'lab_get', 'lab_add', 'lab_brief', 'lab_inbox', 'lab_team', 'lab_send', 'lab_ack', 'lab_research_queue', 'lab_service_search'],
    writer: ['lab_capabilities', 'lab_search', 'lab_get', 'lab_add', 'lab_status', 'lab_brief', 'lab_inbox', 'lab_team', 'lab_send', 'lab_ack', 'lab_research_queue', 'lab_service_search', 'lab_service_upsert', 'lab_service_dismiss'],
    delegate: ['lab_capabilities', 'lab_search', 'lab_get', 'lab_add', 'lab_status', 'lab_brief', 'lab_inbox', 'lab_team', 'lab_send', 'lab_ack', 'lab_research_queue', 'lab_service_search', 'lab_service_upsert', 'lab_service_dismiss', 'lab_research_review'],
    owner: ['lab_capabilities', 'lab_search', 'lab_get', 'lab_add', 'lab_status', 'lab_brief', 'lab_inbox', 'lab_team', 'lab_send', 'lab_ack', 'lab_research_queue', 'lab_service_search', 'lab_service_upsert', 'lab_service_dismiss', 'lab_research_authorize', 'lab_research_review'],
  }

  for (const [role, token] of [['reader', reader], ['commenter', commenter], ['writer', writer], ['delegate', delegate], ['owner', key]]) {
    const listed = (await api('tools/list', {}, token, '/lab/mcp')).result.tools.map(t => t.name)
    assert.deepEqual(listed, expected[role], `exact MCP tool list mismatch for role=${role}`)

    // All 5 roles can call read-only research & service registry tools via authenticated MCP
    const qCall = await api('tools/call', { name: 'lab_research_queue', arguments: {} }, token, '/lab/mcp')
    assert.equal(qCall.code, 200)
    assert.ok(!qCall.result.isError, `lab_research_queue should succeed for ${role}`)
    const sCall = await api('tools/call', { name: 'lab_service_search', arguments: {} }, token, '/lab/mcp')
    assert.equal(sCall.code, 200)
    assert.ok(!sCall.result.isError, `lab_service_search should succeed for ${role}`)
  }

  // Undiscovered tools are rejected at the MCP dispatch boundary (-32601)
  assert.equal((await api('tools/call', { name: 'lab_research_review', arguments: {} }, writer, '/lab/mcp')).error.code, -32601)
  assert.equal((await api('tools/call', { name: 'lab_research_authorize', arguments: {} }, writer, '/lab/mcp')).error.code, -32601)
  assert.equal((await api('tools/call', { name: 'lab_research_authorize', arguments: {} }, delegate, '/lab/mcp')).error.code, -32601)
  assert.equal((await api('tools/call', { name: 'lab_service_upsert', arguments: {} }, reader, '/lab/mcp')).error.code, -32601)
  assert.equal((await api('tools/call', { name: 'lab_service_dismiss', arguments: {} }, commenter, '/lab/mcp')).error.code, -32601)
})

test('Open Research authorization matrix, resolved-state gate, linked implementation validation, and direct-close denial (#296)', async () => {
  const { key, api, mcp } = createHarness()
  await api('me')
  const reader = (await api('issue', { name: 'rev-reader', role: 'reader' })).key
  const commenter = (await api('issue', { name: 'rev-commenter', role: 'commenter' })).key
  const writer = (await api('issue', { name: 'rev-writer', role: 'writer' })).key
  const delegate = (await api('issue', { name: 'rev-delegate', role: 'delegate' })).key
  const otherDelegate = (await api('issue', { name: 'rev-delegate-2', role: 'delegate' })).key

  // Create synthetic research tickets + valid & invalid linked roots
  const { id: rOpen } = await api('add', { kind: 'research', state: 'open', title: 'Open Research Alpha', note: 'Still active' }, writer)
  const { id: rForward } = await api('add', { kind: 'research', state: 'open', title: 'Research Beta API', note: 'Evaluate Beta' }, writer)
  const { id: rWait } = await api('add', { kind: 'research', state: 'open', title: 'Research Gamma Queue', note: 'Evaluate Gamma' }, writer)
  const { id: rStop } = await api('add', { kind: 'research', state: 'open', title: 'Research Delta Scraper', note: 'Evaluate Delta' }, writer)
  const { id: implTicket } = await api('add', { kind: 'roadmap', state: 'open', title: 'Implement Beta API', note: 'Build Beta' }, writer)
  const { id: closedImpl } = await api('add', { kind: 'change', state: 'open', title: 'Already closed impl', note: 'Done' }, writer)
  await api('status', { parent: closedImpl, state: 'closed', note: 'Already closed' }, writer)
  const { id: thoughtTicket } = await api('add', { kind: 'thought', state: 'open', title: 'Random thought', note: 'Not impl work' }, writer)

  // 1. Open (unresolved) research cannot receive a disposition — even from authenticated owner!
  assert.equal((await api('research_review', { parent: rOpen, decision: 'stop', rationale: 'Premature stop' }, key)).code, 409)
  assert.equal((await api('research_authorize', { parent: rOpen, decision: 'stop' }, key)).code, 409)

  // Claimed (still unresolved) research also cannot receive a disposition
  await api('status', { parent: rOpen, state: 'claimed', note: 'In progress' }, writer)
  assert.equal((await api('research_review', { parent: rOpen, decision: 'stop', rationale: 'Still claimed' }, key)).code, 409)

  // 2. Mark research tickets resolved -> move into Awaiting Implementation Review; direct lab_status close is BLOCKED!
  const resF = await api('status', { parent: rForward, state: 'resolved', note: 'Research complete' }, writer)
  assert.equal(resF.code, 200)
  const directClose = await api('status', { parent: rForward, state: 'closed', note: 'Bypass review', latest: resF.latest }, key)
  assert.equal(directClose.code, 409)
  assert.match(directClose.error, /implementation review/i)

  const resW = await api('status', { parent: rWait, state: 'resolved', note: 'Research complete' }, writer)
  const resS = await api('status', { parent: rStop, state: 'resolved', note: 'Research complete' }, writer)

  // 3. Synthetic role matrix on UNCLAIMED resolved research:
  //    reader, commenter, writer, AND delegate with directed='owner' alone MUST ALL BE DENIED (403)!
  assert.equal((await api('research_review', { parent: rStop, decision: 'stop', rationale: 'Reader denied' }, reader)).code, 403)
  assert.equal((await api('research_review', { parent: rStop, decision: 'stop', rationale: 'Commenter denied' }, commenter)).code, 403)
  assert.equal((await api('research_review', { parent: rStop, decision: 'stop', rationale: 'Writer denied even on unclaimed root' }, writer)).code, 403)
  assert.equal((await api('research_review', { parent: rStop, decision: 'stop', rationale: 'Directed alone insufficient', directed: 'owner' }, delegate)).code, 403)
  assert.equal((await api('research_authorize', { parent: rStop, decision: 'stop' }, delegate)).code, 403)
  assert.equal((await api('research_authorize', { parent: rStop, decision: 'stop' }, writer)).code, 403)

  // 4. Linked-work validation rejects non-implementation kinds (research, thought), closed tickets, self-links, missing IDs
  assert.equal((await api('research_review', { parent: rForward, decision: 'move_forward', rationale: 'No links', priority: 'high' }, key)).code, 400)
  assert.equal((await api('research_review', { parent: rForward, decision: 'move_forward', rationale: 'Links research', linkedTickets: [rWait], priority: 'high' }, key)).code, 400)
  assert.equal((await api('research_review', { parent: rForward, decision: 'move_forward', rationale: 'Links thought', linkedTickets: [thoughtTicket], priority: 'high' }, key)).code, 400)
  assert.equal((await api('research_review', { parent: rForward, decision: 'move_forward', rationale: 'Links closed', linkedTickets: [closedImpl], priority: 'high' }, key)).code, 400)
  assert.equal((await api('research_review', { parent: rForward, decision: 'move_forward', rationale: 'Self link', linkedTickets: [rForward], priority: 'high' }, key)).code, 400)
  assert.equal((await api('research_review', { parent: rForward, decision: 'move_forward', rationale: 'Missing ID', linkedTickets: [999999], priority: 'high' }, key)).code, 400)

  // 5. Verifiable owner authorization bound to exact decision allows bound delegate ONLY
  const auth = await api('research_authorize', {
    parent: rForward, decision: 'move_forward', linkedTickets: [implTicket], priority: 'high',
    delegateActor: 'rev-delegate', latest: resF.latest, ttlMinutes: 30
  }, key)
  assert.equal(auth.code, 200)
  assert.ok(auth.authId)

  // Wrong delegate rejected (403)
  assert.equal((await api('research_review', {
    parent: rForward, decision: 'move_forward', rationale: 'Wrong delegate',
    linkedTickets: [implTicket], priority: 'high', ownerAuthId: auth.authId
  }, otherDelegate)).code, 403)

  // Changed priority or changed decision rejected (403)
  assert.equal((await api('research_review', {
    parent: rForward, decision: 'move_forward', rationale: 'Changed priority',
    linkedTickets: [implTicket], priority: 'low', ownerAuthId: auth.authId
  }, delegate)).code, 403)
  assert.equal((await api('research_review', {
    parent: rForward, decision: 'stop', rationale: 'Changed decision', ownerAuthId: auth.authId
  }, delegate)).code, 403)

  // Exact bound payload succeeds via delegate MCP and consumes single-use ownerAuthId
  const mfArgs = {
    parent: rForward, decision: 'move_forward', rationale: 'Owner authorized for Q1.',
    linkedTickets: [implTicket], priority: 'high', ownerAuthId: auth.authId,
    latest: resF.latest, requestId: 'mf-del-1', reportedModel: 'Sirena'
  }
  const mfRpc = await mcp(delegate, 'lab_research_review', mfArgs)
  assert.ok(!mfRpc.isError, mfRpc.content[0].text)
  const mf = JSON.parse(mfRpc.content[0].text)
  assert.equal(mf.current, 'closed')
  assert.equal(mf.ownerAuthId, auth.authId)

  // Idempotent retry with same requestId succeeds; reusing consumed authId with a new requestId fails (409)
  const mfRetry = JSON.parse((await mcp(delegate, 'lab_research_review', mfArgs)).content[0].text)
  assert.equal(mfRetry.idempotent, true)
  assert.equal(mfRetry.id, mf.id)
  assert.equal((await api('research_review', { ...mfArgs, requestId: 'mf-del-2' }, delegate)).code, 409)

  // 6. Direct owner Wait (with overdue revisitDate) and Stop dispositions
  const waitRes = await api('research_review', { parent: rWait, decision: 'wait', rationale: 'Defer until foundation ready.', revisitDate: '2020-01-01', latest: resW.latest, requestId: 'wait-1' }, key)
  assert.equal(waitRes.code, 200)
  assert.equal(waitRes.current, 'resolved')

  const stopRes = await api('research_review', { parent: rStop, decision: 'stop', rationale: 'ToS prohibits scraping.', latest: resS.latest, requestId: 'stop-1' }, key)
  assert.equal(stopRes.code, 200)
  assert.equal(stopRes.current, 'closed')

  // Verify queue buckets, overdue revisit visibility, brief counts, and historical thread preservation on reopen
  const q = JSON.parse((await mcp(writer, 'lab_research_queue', {})).content[0].text)
  assert.equal(q.counts.active, 1) // rOpen
  assert.equal(q.counts.deferred, 1) // rWait
  assert.equal(q.counts.overdueRevisit, 1)
  assert.equal(q.deferred[0].id, rWait)
  assert.equal(q.deferred[0].review.overdue, true)

  const brief = JSON.parse((await mcp(writer, 'lab_brief', {})).content[0].text)
  assert.equal(brief.research.deferred, 1)
  assert.equal(brief.research.overdueRevisit, 1)

  const reopen = await api('status', { parent: rWait, state: 'open', note: 'Reopening deferred research' }, writer)
  assert.equal(reopen.code, 200)
  assert.ok((await api('search', { thread: rWait }, writer)).items.length >= 4, 'prior review history must remain preserved')
})

test('Open Research atomicity: injected second-write failure rolls back cleanly, retry succeeds, stale/concurrent requests reject drift (#296)', async () => {
  const { key, sqlite, api, injectFailOnce } = createHarness()
  await api('me')
  const writer = (await api('issue', { name: 'atom-writer', role: 'writer' })).key
  const { id: rAtom } = await api('add', { kind: 'research', state: 'open', title: 'Atomicity test research', note: 'Verify atomic batch' }, writer)
  const resolved = await api('status', { parent: rAtom, state: 'resolved', note: 'Done' }, writer)

  // 1. Inject failure on statement #2 (lab_research_review upsert) inside db.batch()
  injectFailOnce('INTO lab_research_review')
  const failed = await api('research_review', {
    parent: rAtom, decision: 'stop', rationale: 'Test injected failure rollback.',
    latest: resolved.latest, requestId: 'atomic-retry-1'
  }, key)
  assert.equal(failed.code, 503)

  // Verify FULL rollback: neither lab_log nonce nor lab_research_review row was committed, and root stays resolved!
  assert.equal(sqlite.prepare("SELECT count(*) AS n FROM lab_log WHERE nonce='review:owner:atomic-retry-1'").get().n, 0)
  assert.equal(sqlite.prepare('SELECT count(*) AS n FROM lab_research_review WHERE root=?').get(rAtom).n, 0)
  assert.equal(sqlite.prepare('SELECT state FROM lab_current WHERE root=?').get(rAtom).state, 'resolved')

  // 2. Retrying with the EXACT same requestId succeeds cleanly and commits BOTH lab_log and lab_research_review!
  const retried = await api('research_review', {
    parent: rAtom, decision: 'stop', rationale: 'Test injected failure rollback.',
    latest: resolved.latest, requestId: 'atomic-retry-1'
  }, key)
  assert.equal(retried.code, 200)
  assert.equal(retried.idempotent, undefined)
  assert.equal(retried.current, 'closed')
  assert.equal(sqlite.prepare('SELECT decision,log_id FROM lab_research_review WHERE root=?').get(rAtom).log_id, retried.id)

  // 3. Stale latest & concurrent race on a fresh resolved research ticket
  const { id: rRace } = await api('add', { kind: 'research', state: 'open', title: 'Concurrent race research', note: 'Race check' }, writer)
  const resR = await api('status', { parent: rRace, state: 'resolved', note: 'Ready' }, writer)
  assert.equal((await api('research_review', { parent: rRace, decision: 'stop', rationale: 'Stale latest', latest: rRace }, key)).code, 409)

  const [c1, c2] = await Promise.all([
    api('research_review', { parent: rRace, decision: 'stop', rationale: 'Winner A', latest: resR.latest, requestId: 'race-a' }, key),
    api('research_review', { parent: rRace, decision: 'stop', rationale: 'Winner B', latest: resR.latest, requestId: 'race-b' }, key),
  ])
  assert.deepEqual([c1.code, c2.code].sort(), [200, 409], 'concurrent distinct reviews must serialize with exactly one 200 and one 409')

  // 4. Incomplete-state guard: if lab_log somehow had a nonce without a matching lab_research_review row, replay fails closed (500), never returns idempotent:true!
  sqlite.prepare('DELETE FROM lab_research_review WHERE root=?').run(rAtom)
  const orphanReplay = await api('research_review', {
    parent: rAtom, decision: 'stop', rationale: 'Test injected failure rollback.',
    latest: resolved.latest, requestId: 'atomic-retry-1'
  }, key)
  assert.equal(orphanReplay.code, 500)
})

test('Service Research Registry idempotent migration, provenance, lifecycle, and Unused Leads dismiss/restore (#241, #297, #298, #299, #300)', async () => {
  const { env, api, mcp } = createHarness()
  await api('me')
  const vesper = (await api('issue', { name: 'vesper-reg', role: 'writer' })).key
  const steve = (await api('issue', { name: 'steve-reg', role: 'writer' })).key
  const reader = (await api('issue', { name: 'reader-reg', role: 'reader' })).key
  const commenter = (await api('issue', { name: 'commenter-reg', role: 'commenter' })).key

  // Idempotent migration/seeding: repeated ensureServiceRegistry preserves exact 23 PR #36 seeds & provenance
  await ensureServiceRegistry(env.OBS)
  await ensureServiceRegistry(env.OBS)
  const active = JSON.parse((await mcp(reader, 'lab_service_search', {})).content[0].text)
  assert.equal(active.counts.all, 23)
  assert.equal(active.counts.adopted, 1)
  assert.equal(active.counts.inactive, 1)
  assert.equal(active.counts.unusedLeads, 21)
  assert.ok(!active.items.some(s => s.id === 'rottentomatoes-scraping'))
  const seedCheck = active.items.find(s => s.id === 'freeai')
  assert.equal(seedCheck.createdBy, 'migration')
  assert.equal(seedCheck.createdAt, '2026-12-23T21:17:21.127Z')

  // Role enforcement: reader & commenter blocked on upsert & dismiss
  const newSvc = {
    id: 'fred-api', name: 'FRED API', url: 'https://fred.stlouisfed.org/docs/api/fred/', category: 'data-feed',
    capabilities: 'US macro time series and economic indicators', freeTierLimits: 'Free API key, 120 req/min',
    creditCardRequired: 'no', potentialValue: 'Macro series for Risk Monitor (#289)', status: 'evaluated',
    tickets: [289], lastVerified: '2026-12-25', reverifyDays: 180, requestId: 'add-fred-1', reportedModel: 'Vesper'
  }
  assert.equal((await api('service_upsert', newSvc, reader)).code, 403)
  assert.equal((await api('service_upsert', newSvc, commenter)).code, 403)
  assert.equal((await api('service_dismiss', { id: 'freeai', action: 'dismiss' }, reader)).code, 403)

  // Desk (vesper) round-trip via MCP + Steve read/update + idempotent retry + duplicate URL rejection
  const created = JSON.parse((await mcp(vesper, 'lab_service_upsert', newSvc)).content[0].text)
  assert.equal(created.action, 'created')
  assert.equal(created.service.createdBy, 'vesper-reg')
  const retryCreated = JSON.parse((await mcp(vesper, 'lab_service_upsert', newSvc)).content[0].text)
  assert.equal(retryCreated.idempotent, true)
  const dupRpc = await mcp(steve, 'lab_service_upsert', { ...newSvc, id: 'fred-duplicate', url: 'https://www.fred.stlouisfed.org/docs/api/fred?utm_source=test', requestId: 'dup-fred' })
  assert.equal(dupRpc.isError, true)
  assert.match(dupRpc.content[0].text, /Duplicate service detected.*"fred-api"/)

  // Unused Leads dismiss/restore + no-resurfacing + audit history
  const dism = JSON.parse((await mcp(vesper, 'lab_service_dismiss', { id: 'freeai', action: 'dismiss', reason: 'Duplicate lead', requestId: 'dism-freeai-1' })).content[0].text)
  assert.equal(dism.service.dismissed, true)
  assert.equal(dism.service.dismissedBy, 'vesper-reg')
  assert.ok(!JSON.parse((await mcp(steve, 'lab_service_search', { view: 'unused_leads' })).content[0].text).items.some(s => s.id === 'freeai'))
  const afterUpsert = JSON.parse((await mcp(steve, 'lab_service_upsert', { id: 'freeai', freeTierLimits: 'Updated note', requestId: 'upd-freeai-while-dismissed' })).content[0].text)
  assert.equal(afterUpsert.service.dismissed, true)
  assert.equal((await api('service_dismiss', { id: 'sec-edgar', action: 'dismiss' }, vesper)).code, 409)

  // Adopted deterioration flag, restore, retire/reactivate, and overdue reverification
  const flagged = JSON.parse((await mcp(vesper, 'lab_service_upsert', { id: 'sec-edgar', deteriorationFlag: true, deteriorationNote: 'Rate limits tightened with 429s.', requestId: 'flag-sec-1' })).content[0].text)
  assert.equal(flagged.service.deteriorationFlag, true)
  const restored = JSON.parse((await mcp(steve, 'lab_service_dismiss', { id: 'freeai', action: 'restore', reason: 'Re-evaluating', requestId: 'rest-freeai-1' })).content[0].text)
  assert.equal(restored.service.dismissed, false)
  const detail = JSON.parse((await mcp(reader, 'lab_service_search', { id: 'freeai' })).content[0].text)
  assert.ok(detail.audit.some(a => a.action === 'dismiss' && a.actor === 'vesper-reg'))
  assert.ok(detail.audit.some(a => a.action === 'restore' && a.actor === 'steve-reg'))

  const retired = JSON.parse((await mcp(vesper, 'lab_service_upsert', { id: 'streamguide', status: 'retired', rejectionRationale: 'Endpoint unavailable during audit.', requestId: 'retire-sg-1' })).content[0].text)
  assert.equal(retired.action, 'retired')
  assert.equal((await api('service_upsert', { id: 'streamguide', status: 'candidate' }, steve)).code, 400)
  const reactivated = JSON.parse((await mcp(steve, 'lab_service_upsert', { id: 'streamguide', status: 'evaluated', lastVerified: '2026-12-25', requestId: 'react-sg-1' })).content[0].text)
  assert.equal(reactivated.action, 'reactivated')

  await mcp(steve, 'lab_service_upsert', { id: 'val-town', lastVerified: '2020-01-01', reverifyDays: 30, requestId: 'stale-vt-1' })
  assert.ok(JSON.parse((await mcp(reader, 'lab_service_search', { view: 'overdue' })).content[0].text).items.some(s => s.id === 'val-town' && s.overdue === true))
})
