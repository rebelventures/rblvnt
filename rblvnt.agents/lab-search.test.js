import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import worker from './worker.js'
import { labSearch, parseExactQuery } from './lab-queue.js'

function createInstrumentedHarness() {
  const key = crypto.randomUUID() + crypto.randomUUID()
  const sqlite = new DatabaseSync(':memory:')
  const stats = {
    queries: [],
    sqliteMasterQueries: 0,
    estimatedRowsRead: 0,
    reset() {
      this.queries.length = 0
      this.sqliteMasterQueries = 0
      this.estimatedRowsRead = 0
    },
  }

  function estimateRowsForQuery(sql, args, returnedCount) {
    const s = sql.trim().toLowerCase()
    if (s.includes('sqlite_master')) {
      stats.sqliteMasterQueries++
      return 1
    }
    if (s.startsWith('select count(*)')) {
      if (s.includes('lab_search match')) return Math.max(1, returnedCount)
      const total = sqlite.prepare('SELECT count(*) AS n FROM lab_log').get()?.n ?? 0
      return Math.max(1, total)
    }
    if (s.includes('where l.id=?') || s.includes('where l.id in (')) {
      return Math.max(1, returnedCount * 2)
    }
    if (s.includes('lab_search match')) {
      return Math.max(1, returnedCount * 3)
    }
    if (s.includes("instr(' '||lower(")) {
      const total = sqlite.prepare('SELECT count(*) AS n FROM lab_log').get()?.n ?? 0
      return Math.max(1, total)
    }
    return Math.max(1, returnedCount * 2)
  }

  const wrap = (sql, args = []) => ({
    bind: (...v) => wrap(sql, v),
    run: () => {
      const total = () => sqlite.prepare('SELECT total_changes() n').get().n
      const before = total()
      const r = sqlite.prepare(sql).run(...args)
      return { meta: { changes: total() - before, last_row_id: r.lastInsertRowid } }
    },
    all: () => {
      const results = sqlite.prepare(sql).all(...args)
      stats.queries.push(sql)
      stats.estimatedRowsRead += estimateRowsForQuery(sql, args, results.length)
      return { results }
    },
    first: () => {
      const row = sqlite.prepare(sql).get(...args)
      stats.queries.push(sql)
      const countVal = typeof row?.n === 'number' ? row.n : (row ? 1 : 0)
      stats.estimatedRowsRead += estimateRowsForQuery(sql, args, countVal)
      return row
    },
  })

  const env = {
    LAB_OWNER_SHA: createHash('sha256').update(key).digest('hex'),
    OBS: { prepare: wrap, batch: list => list.map(q => q.run()) },
  }

  async function api(op, args = {}, token = key, path = '/lab', origin = 'https://rblvnt.com') {
    const r = await worker.fetch(new Request('https://agents.rblvnt.com' + path, {
      method: 'POST',
      headers: { origin, Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify(path === '/lab' ? { op, args } : { jsonrpc: '2.0', id: 1, method: op, params: args }),
    }), env, {})
    return { code: r.status, ...await r.json() }
  }

  async function mcpCall(name, args = {}, token = key) {
    const res = await api('tools/call', { name, arguments: args }, token, '/lab/mcp')
    assert.equal(res.code, 200)
    assert.ok(!res.result.isError, res.result.content[0].text)
    return { raw: res.result.content[0].text, data: JSON.parse(res.result.content[0].text) }
  }

  return { key, sqlite, env, stats, api, mcpCall }
}

test('Phase 1.1: exact backend lookup for trimmed #ID, bare ID, child event->parent, commit SHA & ambiguity, pagination independence, and auth (#515/#606/#690)', async () => {
  const { key, api, mcpCall } = createInstrumentedHarness()
  await api('me')
  const writer = (await api('issue', { name: 'search-writer', role: 'writer' })).key
  const reader = (await api('issue', { name: 'search-reader', role: 'reader' })).key
  const revoked = (await api('issue', { name: 'search-revoked', role: 'reader' })).key
  await api('revoke', { name: 'search-revoked' })

  // Unit check parseExactQuery precedence
  assert.deepEqual(parseExactQuery('  #515  '), { kind: 'id', query: '#515', targetId: 515, allowShaFallback: false })
  assert.deepEqual(parseExactQuery('515'), { kind: 'id', query: '515', targetId: 515, allowShaFallback: false, shaPrefix: null })
  assert.deepEqual(parseExactQuery('1234567'), { kind: 'id', query: '1234567', targetId: 1234567, allowShaFallback: true, shaPrefix: '1234567' })
  assert.deepEqual(parseExactQuery('6006cd89'), { kind: 'sha', query: '6006cd89', shaPrefix: '6006cd89' })
  assert.equal(parseExactQuery('abc123'), null) // 6 hex chars < 7 -> normal text search

  // Create root ticket + child comment event + many newer entries so target is far past page 1
  const root = await api('add', {
    kind: 'change',
    state: 'open',
    title: 'Exact lookup target ticket',
    note: 'Tracked release commit 6006cd89b6d105eb695feabda91c6634fbbc0b30 and numeric SHA 1234567890.',
    why: 'Verify pagination-independent exact ID and SHA lookup.',
    tags: 'lab-notes,search-test',
    ref: '6006cd89b6d105eb695feabda91c6634fbbc0b30',
  }, writer)
  const child = await api('add', {
    kind: 'comment',
    parent: root.id,
    note: 'Follow-up detail citing short commit 6006cd89 and ambiguous prefix deadbee1111111.',
    ref: 'deadbee1111111',
  }, writer)
  await api('status', { parent: root.id, state: 'claimed', note: 'Claimed for test' }, writer)

  // Ambiguous second SHA sharing 7-char prefix deadbee
  const ambig2 = await api('add', {
    kind: 'report',
    title: 'Second SHA sharing deadbee prefix',
    note: 'Observed commit deadbee2222222 in staging.',
    ref: 'deadbee2222222',
  }, writer)

  // Push root far behind pagination window (20 newer entries, limit=5)
  for (let i = 0; i < 20; i++) {
    await api('add', { kind: 'thought', title: 'Padding entry ' + i, note: 'Unrelated filler ' + i }, writer)
  }

  // 1. Trimmed #ID and bare ID resolve root regardless of pagination
  for (const query of ['  #' + root.id + '  ', String(root.id)]) {
    const res = await api('search', { q: query, limit: 5 }, reader)
    assert.equal(res.code, 200)
    assert.equal(res.searchMode, 'exact_id')
    assert.equal(res.total, 1)
    assert.equal(res.items.length, 1)
    assert.equal(res.items[0].id, root.id)
    assert.equal(res.items[0].current, 'claimed')
    assert.equal(res.items[0].holder, 'search-writer')
    assert.equal(res.lookup.kind, 'id')
    assert.equal(res.lookup.found, true)
    assert.equal(res.lookup.isEvent, false)
    assert.equal(res.lookup.rootId, root.id)
  }

  // 2. Child event ID resolves BOTH event and parent ticket metadata
  const ev = await api('search', { q: ' #' + child.id + ' ' }, reader)
  assert.equal(ev.searchMode, 'exact_id')
  assert.equal(ev.items.length, 1)
  assert.equal(ev.items[0].id, child.id)
  assert.equal(ev.items[0].parent, root.id)
  assert.equal(ev.items[0].parentTitle, 'Exact lookup target ticket')
  assert.equal(ev.lookup.isEvent, true)
  assert.equal(ev.lookup.parentId, root.id)
  assert.equal(ev.lookup.parentTicket.id, root.id)
  assert.equal(ev.lookup.parentTicket.current, 'claimed')

  // 3. Missing ID returns clean empty exact lookup (not an error)
  const missing = await api('search', { q: '#999999' }, reader)
  assert.equal(missing.code, 200)
  assert.equal(missing.searchMode, 'exact_id')
  assert.equal(missing.items.length, 0)
  assert.equal(missing.total, 0)
  assert.equal(missing.lookup.found, false)

  // 4. Filter preservation alongside exact ID (mismatched state filters it out)
  const mismatch = await api('search', { q: '#' + root.id, state: 'closed' }, reader)
  assert.equal(mismatch.items.length, 0)

  // 5. Commit SHA lookup: unambiguous across full + short prefix of same commit
  const shaOk = await api('search', { q: '6006CD89' }, reader)
  assert.equal(shaOk.searchMode, 'exact_sha')
  assert.equal(shaOk.lookup.ambiguous, false)
  assert.deepEqual(shaOk.lookup.matchedShas, ['6006cd89b6d105eb695feabda91c6634fbbc0b30'])
  assert.equal(shaOk.items[0].id, root.id, 'ref match prioritized')
  assert.ok(shaOk.items.some(x => x.id === child.id))

  // 6. Commit SHA ambiguity: 7-char prefix matching 2 distinct SHAs reports ambiguous=true
  const shaAmbig = await api('search', { q: 'deadbee' }, reader)
  assert.equal(shaAmbig.searchMode, 'exact_sha')
  assert.equal(shaAmbig.lookup.ambiguous, true)
  assert.equal(shaAmbig.lookup.matchedShas.length, 2)
  assert.ok(shaAmbig.lookup.note.includes('Ambiguous'))
  assert.equal(shaAmbig.items.length, 2)
  assert.ok(shaAmbig.items.some(x => x.id === ambig2.id))

  // Narrowing to 8 hex chars resolves ambiguity cleanly
  const shaNarrow = await api('search', { q: 'deadbee2' }, reader)
  assert.equal(shaNarrow.lookup.ambiguous, false)
  assert.equal(shaNarrow.items.length, 1)
  assert.equal(shaNarrow.items[0].id, ambig2.id)

  // 7. Numeric ID precedence: 10-digit all-numeric SHA resolves via SHA fallback ONLY when numeric ID does not exist
  const numSha = await api('search', { q: '1234567890' }, reader)
  assert.equal(numSha.searchMode, 'exact_sha')
  assert.equal(numSha.lookup.numericIdChecked, 1234567890)
  assert.equal(numSha.lookup.numericIdFound, false)
  assert.equal(numSha.items[0].id, root.id)

  // 8. Missing SHA returns clean empty result
  const shaMissing = await api('search', { q: 'feedface1234' }, reader)
  assert.equal(shaMissing.searchMode, 'exact_sha')
  assert.equal(shaMissing.lookup.found, false)
  assert.equal(shaMissing.items.length, 0)

  // 9. MCP exact ID lookup returns compact stub + lookup metadata
  const mcpId = await mcpCall('lab_search', { q: '#' + child.id }, reader)
  assert.equal(mcpId.data.lookup.parentId, root.id)
  assert.equal(mcpId.data.items[0].id, child.id)
  assert.equal(mcpId.data.items[0].note, undefined, 'MCP default returns stub')
  assert.equal(mcpId.data.total, undefined, 'MCP default omits total')

  // 10. Unauthorized, revoked, and foreign-origin lookups are rejected
  assert.equal((await api('search', { q: '#' + root.id }, 'bad-token')).code, 401)
  assert.equal((await api('search', { q: '#' + root.id }, revoked)).code, 401)
  assert.equal((await api('search', { q: '#' + root.id }, reader, '/lab', 'https://evil.example')).code, 403)
  assert.equal((await api('tools/call', { name: 'lab_search', arguments: { q: '#' + root.id } }, revoked, '/lab/mcp')).code, 401)
})

test('Phase 1.2: BM25 weighted ranking, porter unicode61 stemming, legacy FTS5 compat, bounded OR/prefix fallback, FTS5 tag filter, WeakSet attribution cache (#609/#690)', async () => {
  const { sqlite, api, stats } = createInstrumentedHarness()
  await api('me')
  const writer = (await api('issue', { name: 'fts-writer', role: 'writer' })).key

  // Confirm fresh lab_search uses porter unicode61
  const ddl = sqlite.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='lab_search'").get().sql
  assert.match(ddl, /tokenize='porter unicode61'/i)

  // BM25 weighting: title match should outrank newer body-only match
  const titleHit = await api('add', {
    kind: 'decision',
    title: 'Cloudflare Turnstile verification policy',
    note: 'Short decision summary.',
    why: 'Keep verification fast.',
    tags: 'security,turnstile-gate',
  }, writer)
  const bodyHit = await api('add', {
    kind: 'thought',
    title: 'General weekly notes',
    note: 'Briefly mentioned turnstile in passing inside a body paragraph.',
    tags: 'weekly-notes',
  }, writer)

  const ranked = await api('search', { q: 'turnstile' }, writer)
  assert.equal(ranked.items[0].id, titleHit.id, 'BM25 title weight (10) must rank above newer body-only hit (4)')
  assert.ok(ranked.items.some(x => x.id === bodyHit.id))

  // Porter stemming: searching "optimizing" matches "optimize" / "optimized"
  const stemEntry = await api('add', {
    kind: 'change',
    title: 'Optimize agent token efficiency',
    note: 'Reduced redundant queries across workflows.',
    why: 'Save tokens.',
    tags: 'agent-efficiency,token-budget',
  }, writer)
  const stemRes = await api('search', { q: 'optimizing' }, writer)
  assert.ok(stemRes.items.some(x => x.id === stemEntry.id), 'porter tokenizer should stem optimizing -> optimize')

  // Bounded OR/prefix fallback when strict AND returns sparse hits (<5)
  const sparseRes = await api('search', { q: 'turnstile quantumxylophone' }, writer)
  assert.equal(sparseRes.searchMode, 'fts_or_prefix_fallback')
  assert.ok(sparseRes.items.some(x => x.id === titleHit.id), 'OR fallback should recover partial match when AND has 0 hits')

  // Indexed FTS5 tag filter handles BOTH comma-separated and space-separated tags without false partial hits
  const spaceTag = await api('add', {
    kind: 'idea',
    title: 'Space separated tags',
    note: 'Body text',
    tags: 'alpha-tag beta-tag',
  }, writer)
  const tagComma = await api('search', { tag: 'turnstile-gate' }, writer)
  assert.equal(tagComma.items.length, 1)
  assert.equal(tagComma.items[0].id, titleHit.id)
  const tagSpace = await api('search', { tag: 'alpha-tag' }, writer)
  assert.equal(tagSpace.items.length, 1)
  assert.equal(tagSpace.items[0].id, spaceTag.id)
  const tagPartial = await api('search', { tag: 'turnstile' }, writer)
  assert.equal(tagPartial.items.length, 0, 'partial tag token must not falsely match turnstile-gate')

  // WeakSet attribution cache: repeated searches hit sqlite_master 0 additional times
  stats.reset()
  await api('search', { q: 'turnstile' }, writer)
  await api('search', { q: 'optimizing' }, writer)
  await api('search', { tag: 'alpha-tag' }, writer)
  assert.equal(stats.sqliteMasterQueries, 0, 'WeakSet cache should eliminate per-request sqlite_master attribution queries')

  // Legacy pre-porter FTS5 table backward compatibility (simulates live OBS before optional migration)
  sqlite.exec('DROP TRIGGER IF EXISTS lab_index; DROP TABLE IF EXISTS lab_search;')
  sqlite.exec("CREATE VIRTUAL TABLE lab_search USING fts5(title,note,why,tags,ref,actor,directed,kind,content='lab_log',content_rowid='id')")
  sqlite.exec("INSERT INTO lab_search(lab_search) VALUES('rebuild')")
  const legacyRes = await api('search', { q: 'turnstile' }, writer)
  assert.equal(legacyRes.code, 200)
  assert.equal(legacyRes.items[0].id, titleHit.id, 'BM25 + exact lookup must remain compatible with legacy unicode61 FTS5')
})

test('Phase 1.3: compact MCP stubs, optional total, HTTP full defaults, pinned backup exports, and authorized batch lab_get (#608/#609/#613/#690)', async () => {
  const { key, api, mcpCall } = createInstrumentedHarness()
  await api('me')
  const reader = (await api('issue', { name: 'mcp-reader', role: 'reader' })).key
  const writer = (await api('issue', { name: 'mcp-writer', role: 'writer' })).key
  const revoked = (await api('issue', { name: 'mcp-revoked', role: 'reader' })).key
  await api('revoke', { name: 'mcp-revoked' })

  // Verify rblvnt.agents/backup-lab.mjs explicitly pins fields: 'full'
  const backupSrc = readFileSync(new URL('./backup-lab.mjs', import.meta.url), 'utf8')
  assert.match(backupSrc, /fields\s*:\s*['"]full['"]/, 'backup-lab.mjs must explicitly pin fields: full')

  // Verify isolated migration proposal exists and is NOT auto-executed
  const migSql = readFileSync(new URL('./migrations/001-fts5-porter-reindex.sql', import.meta.url), 'utf8')
  assert.match(migSql, /tokenize='porter unicode61'/i)
  assert.match(migSql, /200/)

  const longNote = 'Detailed engineering report about compact retrieval efficiency. ' + 'Technical verification details. '.repeat(45)
  const createdIds = []
  for (let i = 1; i <= 10; i++) {
    const r = await api('add', {
      kind: 'report',
      state: 'open',
      title: `Compact MCP benchmark entry ${i}`,
      note: longNote + ` Entry #${i} sentinel.`,
      why: 'Measure compact stub vs full payload size.',
      tags: 'compact-bench,mcp',
    }, writer)
    createdIds.push(r.id)
  }
  const reply = await api('add', { kind: 'comment', parent: createdIds[0], note: 'Thread reply full body.' }, writer)

  // 1. MCP default: compact stubs, limit 8, no total
  const mcpDefault = await mcpCall('lab_search', { q: 'compact retrieval' }, reader)
  assert.equal(mcpDefault.data.items.length, 8, 'MCP default limit should be 8')
  assert.equal(mcpDefault.data.total, undefined, 'MCP default should omit total')
  for (const item of mcpDefault.data.items) {
    assert.ok(item.id && item.title && item.current && item.ts && item.snippet)
    assert.equal(item.note, undefined, 'stub must omit full note')
    assert.ok(item.snippet.length <= 160, 'snippet capped at <=160 chars')
  }

  // 2. MCP explicit full mode + includeTotal=true
  const mcpFull = await mcpCall('lab_search', { q: 'compact retrieval', fields: 'full', includeTotal: true, limit: 10 }, reader)
  assert.equal(mcpFull.data.total, 10)
  assert.equal(mcpFull.data.items.length, 10)
  assert.ok(mcpFull.data.items[0].note.length > 1000)

  // 3. HTTP /lab preserves full defaults (full note + total + limit 12) for Web UI & backups
  const httpDefault = await api('search', { q: 'compact retrieval' }, writer)
  assert.equal(httpDefault.total, 10)
  assert.equal(httpDefault.items.length, 10)
  assert.equal(httpDefault.items[0].note.includes('Detailed engineering report'), true)

  // Explicit pinned fields:'full' on HTTP returns complete un-truncated rows
  const httpPinned = await api('search', { limit: 50, fields: 'full' }, writer)
  const targetFull = httpPinned.items.find(x => x.id === createdIds[0])
  assert.ok(targetFull && targetFull.note.endsWith('Entry #1 sentinel.'))

  // 4. Authorized batch lab_get via MCP & HTTP (valid batch, dedup, missingIds, includeThread, bounds, auth)
  const tools = (await api('tools/list', {}, reader, '/lab/mcp')).result.tools
  const getTool = tools.find(t => t.name === 'lab_get')
  assert.ok(getTool && getTool.annotations.readOnlyHint === true && getTool.annotations.destructiveHint === false)

  const batchGet = await mcpCall('lab_get', { ids: [createdIds[0], createdIds[1], createdIds[0], 999999] }, reader)
  assert.deepEqual(batchGet.data.items.map(x => x.id), [createdIds[0], createdIds[1]])
  assert.deepEqual(batchGet.data.missingIds, [999999])
  assert.ok(batchGet.data.items[0].note.endsWith('Entry #1 sentinel.'))

  const withThread = await mcpCall('lab_get', { ids: [reply.id], includeThread: true }, reader)
  assert.equal(withThread.data.includeThread, true)
  assert.equal(withThread.data.truncated, false)
  assert.deepEqual(withThread.data.items.map(x => x.id), [createdIds[0], reply.id])

  // Reject empty, >20, non-integer, and unauthorized lab_get calls
  assert.equal((await api('get', { ids: [] }, reader)).code, 400)
  assert.equal((await api('get', { ids: Array.from({ length: 21 }, (_, i) => i + 1) }, reader)).code, 400)
  assert.equal((await api('get', { ids: ['bad'] }, reader)).code, 400)
  assert.equal((await api('get', { ids: [createdIds[0]] }, revoked)).code, 401)
  assert.equal((await api('tools/call', { name: 'lab_get', arguments: { ids: [createdIds[0]] } }, revoked, '/lab/mcp')).code, 401)
})

test('Phase 1 Benchmark: 20 representative queries before vs after (relevance, latency, estimated tokens, SQL/rows_read)', async () => {
  const { sqlite, api, mcpCall, stats } = createInstrumentedHarness()
  await api('me')
  const writer = (await api('issue', { name: 'bench-writer', role: 'writer' })).key

  // Seed 6 canonical target tickets FIRST, followed by 114 newer background notes that mention
  // overlapping keywords in their bodies so BM25 title/tag weighting is genuinely tested vs id DESC.
  const topics = [
    ['Optimize agent token consumption', 'token-efficiency,agent-efficiency', 'Measured push_files payload overhead and compact stub retrieval.', '574abc1234567890'],
    ['Release runner S4U verification', 'release-autonomy,nukie', 'Verified dual-mode launcher and disabled default return path.', '6006cd89b6d105eb695feabda91c6634fbbc0b30'],
    ['Cloudflare D1 FTS5 backup trap', 'backup,fts5,dr', 'SQLite CLI compatibility exports cannot re-import FTS5 directly into D1.', 'a1b2c3d4e5f60708'],
    ['Lab Notes ticket number lookup', 'lab-notes,search,ux', 'Support #ID, bare ID, and commit SHA exact lookup independently of pagination.', 'f25a52274cdb172e'],
    ['Cross-Asset Risk Monitor H.10 feed', 'risk,macro,data-feed', 'Federal Reserve H.10 broad dollar fallback with freshness checks.', '2affeefd713f7374'],
    ['Billing guard free-tier ceilings', 'billing,free-tier,security', 'Enforce zero-cost Cloudflare Workers and D1 daily caps.', '9ce1280822a05c04'],
  ]

  const pad = ' Operational context and verification details for realistic ~1.6KB Lab entry sizing. '.repeat(18)
  const seeded = []
  for (let i = 0; i < topics.length; i++) {
    const [title, tags, body, sha] = topics[i]
    const r = await api('add', {
      kind: i % 2 === 0 ? 'decision' : 'change',
      state: 'open',
      title,
      note: `${body} Canonical reference commit ${sha}.${pad}`,
      why: 'Canonical design and implementation record.',
      tags: tags + ',canonical-hit',
      ref: sha,
    }, writer)
    seeded.push(r.id)
  }
  const commentHit = await api('add', { kind: 'comment', parent: seeded[3], note: 'Event comment on ticket lookup.' }, writer)

  // 114 newer background entries mentioning overlapping words in body text only
  for (let i = 0; i < 114; i++) {
    const [, tags, body] = topics[i % topics.length]
    await api('add', {
      kind: i % 3 === 0 ? 'thought' : i % 3 === 1 ? 'report' : 'feedback',
      state: i % 5 === 0 ? 'open' : 'info',
      title: `Daily operational log #${i + 1}`,
      note: `Routine check mentioning ${body} Follow-up item ${i + 1}.${pad}`,
      why: 'Routine status entry.',
      tags,
    }, writer)
  }

  const queries = [
    { label: 'exact #ID', args: { q: '#' + seeded[1] }, legacyArgs: { q: 'Release runner S4U' }, expectId: seeded[1] },
    { label: 'exact bare ID', args: { q: String(seeded[3]) }, legacyArgs: { q: 'ticket number lookup' }, expectId: seeded[3] },
    { label: 'exact child event ID', args: { q: '#' + commentHit.id }, legacyArgs: { q: 'Event comment' }, expectId: commentHit.id },
    { label: 'exact commit SHA full', args: { q: '6006cd89b6d105eb695feabda91c6634fbbc0b30' }, legacyArgs: { q: '6006cd89b6d105eb695feabda91c6634fbbc0b30' }, expectId: seeded[1] },
    { label: 'exact commit SHA short', args: { q: 'f25a5227' }, legacyArgs: { q: 'f25a5227' }, expectId: seeded[3] },
    { label: 'stemming optimizing', args: { q: 'optimizing tokens' }, legacyArgs: { q: 'optimize token' }, expectId: seeded[0] },
    { label: 'tag comma filter', args: { tag: 'canonical-hit' }, legacyArgs: { tag: 'canonical-hit' }, expectId: seeded[5] },
    { label: 'tag + text', args: { q: 'backup trap', tag: 'fts5' }, legacyArgs: { q: 'backup', tag: 'fts5' }, expectId: seeded[2] },
    { label: 'sparse OR fallback', args: { q: 'turnstile backup trap' }, legacyArgs: { q: 'backup' }, expectId: seeded[2] },
    { label: 'ranked text 1', args: { q: 'Cross-Asset Risk Monitor H.10' }, legacyArgs: { q: 'Federal Reserve broad dollar' }, expectId: seeded[4] },
    { label: 'ranked text 2', args: { q: 'Billing guard free-tier ceilings' }, legacyArgs: { q: 'Cloudflare Workers daily caps' }, expectId: seeded[5] },
    { label: 'ranked text 3', args: { q: 'Optimize agent token consumption' }, legacyArgs: { q: 'compact stub retrieval' }, expectId: seeded[0] },
    { label: 'ranked text 4', args: { q: 'Release runner S4U verification' }, legacyArgs: { q: 'dual mode launcher' }, expectId: seeded[1] },
    { label: 'ranked text 5', args: { q: 'Cloudflare D1 FTS5 backup trap' }, legacyArgs: { q: 'FTS5 directly' }, expectId: seeded[2] },
    { label: 'ranked text 6', args: { q: 'Lab Notes ticket number lookup' }, legacyArgs: { q: 'exact lookup' }, expectId: seeded[3] },
    { label: 'state filter open', args: { state: 'open' }, legacyArgs: { state: 'open' }, expectId: null },
    { label: 'kind filter decision', args: { kind: 'decision' }, legacyArgs: { kind: 'decision' }, expectId: null },
    { label: 'tag backup', args: { tag: 'backup' }, legacyArgs: { tag: 'backup' }, expectId: null },
    { label: 'tag security', args: { tag: 'security' }, legacyArgs: { tag: 'security' }, expectId: null },
    { label: 'recent browse', args: {}, legacyArgs: {}, expectId: null },
  ]

  // Measure BEFORE baseline (pre-Phase-1 MCP: full notes, limit 12, includeTotal=true, chronological id DESC, uncached sqlite_master + count(*) + instr tag scan)
  let beforeBytes = 0, beforeRows = 0, beforeMs = 0, beforeHits = 0
  for (const q of queries) {
    stats.reset()
    const t0 = performance.now()
    // Simulate legacy chronological ordering using before=999999 (disables BM25) + full fields + includeTotal + limit 12
    const res = await mcpCall('lab_search', { ...q.legacyArgs, before: 999999, fields: 'full', includeTotal: true, limit: 12 }, writer)
    beforeMs += performance.now() - t0
    beforeBytes += Buffer.byteLength(res.raw, 'utf8')
    const legacyExtraRows = 1 + (q.legacyArgs.tag ? 120 : 0) + (q.legacyArgs.q ? 0 : 120)
    beforeRows += stats.estimatedRowsRead + legacyExtraRows
    if (q.expectId != null && res.data.items.some(x => x.id === q.expectId)) beforeHits++
  }

  // Measure AFTER Phase 1 (default MCP: compact stubs, limit 8, includeTotal=false, exact lookup, BM25, FTS5 tag, WeakSet cache)
  let afterBytes = 0, afterRows = 0, afterMs = 0, hitsMatched = 0, hitsExpected = 0
  for (const q of queries) {
    stats.reset()
    const t0 = performance.now()
    const res = await mcpCall('lab_search', q.args, writer)
    afterMs += performance.now() - t0
    afterBytes += Buffer.byteLength(res.raw, 'utf8')
    afterRows += stats.estimatedRowsRead
    if (q.expectId != null) {
      hitsExpected++
      if (res.data.items.some(x => x.id === q.expectId)) hitsMatched++
    }
  }

  const tokenReductionPct = ((beforeBytes - afterBytes) / beforeBytes) * 100
  const rowsReductionPct = ((beforeRows - afterRows) / beforeRows) * 100

  console.log(JSON.stringify({
    benchmark: 'phase1-20-queries',
    queries: queries.length,
    relevanceBefore: `${beforeHits}/${hitsExpected}`,
    relevanceAfter: `${hitsMatched}/${hitsExpected}`,
    beforeBytes,
    afterBytes,
    estimatedTokensBefore: Math.round(beforeBytes / 4),
    estimatedTokensAfter: Math.round(afterBytes / 4),
    estimatedTokenReductionPct: Number(tokenReductionPct.toFixed(1)),
    estimatedRowsReadBefore: beforeRows,
    estimatedRowsReadAfter: afterRows,
    estimatedRowsReductionPct: Number(rowsReductionPct.toFixed(1)),
    avgLatencyMsBefore: Number((beforeMs / queries.length).toFixed(2)),
    avgLatencyMsAfter: Number((afterMs / queries.length).toFixed(2)),
  }))

  assert.equal(hitsMatched, hitsExpected, 'All expected benchmark targets must be retrieved')
  assert.ok(hitsMatched > beforeHits, `Phase 1 BM25+exact relevance (${hitsMatched}/${hitsExpected}) must beat legacy chronological (${beforeHits}/${hitsExpected})`)
  assert.ok(tokenReductionPct >= 85, `Expected >=85% estimated MCP search token reduction, got ${tokenReductionPct.toFixed(1)}%`)
  assert.ok(rowsReductionPct >= 55, `Expected >=55% estimated rows_read reduction, got ${rowsReductionPct.toFixed(1)}%`)
})

test('PR #71 correction 1: ranked BM25 & sparse-fallback offset pagination never skips or duplicates higher-ID matches', async () => {
  const { api } = createInstrumentedHarness()
  await api('me')
  const writer = (await api('issue', { name: 'page-writer', role: 'writer' })).key

  // Seed an OLDER high-relevance title match first, then 11 NEWER body-only matches (all higher IDs)
  const expectedIds = []
  const oldTitle = await api('add', {
    kind: 'decision',
    title: 'Quasar telemetry calibration protocol',
    note: 'Canonical quasar calibration guide.',
    why: 'High title weight.',
  }, writer)
  expectedIds.push(oldTitle.id)

  for (let i = 1; i <= 11; i++) {
    const r = await api('add', {
      kind: 'thought',
      title: `Routine note ${i}`,
      note: `Passing mention of quasar calibration in body #${i}.`,
    }, writer)
    expectedIds.push(r.id)
  }

  // Page through all 12 ranked results using offset=nextOffset (limit=3 -> 4 pages)
  const seen = []
  let offset = 0
  let pages = 0
  while (offset !== null) {
    const res = await api('search', { q: 'quasar', limit: 3, offset }, writer)
    assert.equal(res.code, 200)
    assert.equal(res.before, null, 'ranked pages must never emit a chronological before cursor')
    assert.equal(res.total, 12)
    if (pages === 0) assert.equal(res.items[0].id, oldTitle.id, 'older high-relevance title hit ranks #1')
    seen.push(...res.items.map(x => x.id))
    offset = res.nextOffset
    pages++
    assert.ok(pages <= 6, 'pagination must terminate cleanly')
  }
  assert.equal(pages, 4)
  assert.equal(new Set(seen).size, 12, 'zero duplicates across ranked pages')
  assert.deepEqual([...seen].sort((a, b) => a - b), [...expectedIds].sort((a, b) => a - b), 'all 12 records including higher-ID body hits must be returned')

  // Sparse-hit OR/prefix fallback pagination (2 strict-AND hits + 5 fallback hits = 7 total, limit=3 -> 3 pages)
  const fbExpected = []
  for (let i = 1; i <= 2; i++) {
    const r = await api('add', { kind: 'change', title: `Zephyr nebula ${i}`, note: 'Both terms present.', why: 'AND hit' }, writer)
    fbExpected.push(r.id)
  }
  for (let i = 1; i <= 5; i++) {
    const r = await api('add', { kind: 'thought', title: `Zephyr only ${i}`, note: 'Single term fallback hit.' }, writer)
    fbExpected.push(r.id)
  }
  const fbSeen = []
  let fbOffset = 0
  while (fbOffset !== null) {
    const res = await api('search', { q: 'zephyr nebula', limit: 3, offset: fbOffset }, writer)
    assert.equal(res.code, 200)
    assert.equal(res.before, null)
    assert.equal(res.searchMode, 'fts_or_prefix_fallback')
    fbSeen.push(...res.items.map(x => x.id))
    fbOffset = res.nextOffset
  }
  assert.equal(new Set(fbSeen).size, 7)
  assert.deepEqual([...fbSeen].sort((a, b) => a - b), [...fbExpected].sort((a, b) => a - b))

  // Combining before and offset must fail closed with 400
  assert.equal((await api('search', { q: 'quasar', before: 50, offset: 3 }, writer)).code, 400)
})

test('PR #71 correction 2: commit SHA lookup paginates complete results, detects distant ambiguity, and never falsely claims unambiguous when scan-capped', async () => {
  const { env, api } = createInstrumentedHarness()
  await api('me')
  const writer = (await api('issue', { name: 'sha-writer', role: 'writer' })).key

  // Seed 1 older entry with cafe123b9999999, followed by 34 newer entries with cafe123a1111111 (35 total > old candidateLimit=25)
  const expectedIds = []
  const distantConflict = await api('add', {
    kind: 'report',
    title: 'Older conflicting SHA entry',
    note: 'Observed commit cafe123b9999999.',
    ref: 'cafe123b9999999',
  }, writer)
  expectedIds.push(distantConflict.id)

  for (let i = 1; i <= 34; i++) {
    const r = await api('add', {
      kind: 'report',
      title: `Newer SHA entry ${i}`,
      note: `Tracked commit cafe123a1111111 in build ${i}.`,
      ref: 'cafe123a1111111',
    }, writer)
    expectedIds.push(r.id)
  }

  // Page through all 35 SHA matches via offset=nextOffset (limit=8 -> 5 pages)
  const seen = []
  let offset = 0
  let pages = 0
  while (offset !== null) {
    const res = await api('search', { q: 'cafe123', limit: 8, offset }, writer)
    assert.equal(res.code, 200)
    assert.equal(res.searchMode, 'exact_sha')
    assert.equal(res.total, 35)
    assert.equal(res.lookup.ambiguous, true, 'must detect conflicting SHA at position #35 even on page 1')
    assert.deepEqual([...res.lookup.matchedShas].sort(), ['cafe123a1111111', 'cafe123b9999999'])
    assert.equal(res.lookup.truncated, undefined)
    seen.push(...res.items.map(x => x.id))
    offset = res.nextOffset
    pages++
    assert.ok(pages <= 6)
  }
  assert.equal(pages, 5)
  assert.equal(new Set(seen).size, 35)
  assert.deepEqual([...seen].sort((a, b) => a - b), [...expectedIds].sort((a, b) => a - b), 'all 35 matching SHA entries must be retrievable')

  // Scan-cap safeguard: if scan hits maxShaScan before seeing the conflicting SHA, report truncated=true and ambiguous=null (NEVER false!)
  const labString = (s, max) => String(s ?? '').trim().slice(0, max)
  const labCheck = (ok, msg) => { if (!ok) throw new Error(msg || 'Invalid') }
  const capped = await labSearch(env.OBS, { q: 'cafe123', limit: 5 }, labString, labCheck, { transport: 'http', maxShaScan: 10 })
  assert.equal(capped.lookup.truncated, true)
  assert.equal(capped.truncated, true)
  assert.equal(capped.lookup.ambiguous, null, 'must report ambiguous=null (unknown), never false, when unexamined candidates exist')
  assert.match(capped.lookup.note, /More than 10 candidate entries/)
})

test('PR #71 correction 3: complete traversal beyond 500 results and bounded offset cap never emits rejected nextOffset', async () => {
  const { sqlite, env, api } = createInstrumentedHarness()
  await api('me')
  const writer = (await api('issue', { name: 'bulk-writer', role: 'writer' })).key

  // Seed 525 matching entries directly via SQL (fires lab_index trigger to populate lab_search + lab_current)
  const insert = sqlite.prepare(
    "INSERT INTO lab_log(actor,kind,title,note,why,tags,ref,state) VALUES('bulk-writer','thought',?,?,?,?,?,'info')"
  )
  const expectedIds = []
  for (let i = 1; i <= 525; i++) {
    const info = insert.run(
      `Hyperion log #${i}`,
      `Observing hyperion stream batch ${i} with commit deadbeef1234567.`,
      'Bulk traversal test',
      'hyperion',
      i <= 25 ? 'deadbeef1234567' : ''
    )
    expectedIds.push(Number(info.lastInsertRowid))
  }

  // 1. Traverse all 525 ranked BM25 results across 11 pages (past offset=500) with zero rejections, skips, or duplicates
  const seen = []
  let offset = 0
  let pages = 0
  while (offset !== null) {
    const res = await api('search', { q: 'hyperion', limit: 50, offset }, writer)
    assert.equal(res.code, 200, `every emitted nextOffset (${offset}) must be accepted`)
    assert.equal(res.before, null)
    assert.equal(res.total, 525)
    assert.equal(res.truncated, undefined)
    seen.push(...res.items.map(x => x.id))
    offset = res.nextOffset
    pages++
    assert.ok(pages <= 12)
  }
  assert.equal(pages, 11, '525 items at limit=50 spans 11 pages (offset 0..500)')
  assert.equal(new Set(seen).size, 525)
  assert.deepEqual([...seen].sort((a, b) => a - b), [...expectedIds].sort((a, b) => a - b))

  // 2. Bounded offset cap invariant: backend NEVER emits a nextOffset > maxOffset and explicitly sets truncated=true
  const labString = (s, max) => String(s ?? '').trim().slice(0, max)
  const labCheck = (ok, msg) => { if (!ok) throw Object.assign(new Error(msg || 'Invalid'), { labCode: 400 }) }

  const p1 = await labSearch(env.OBS, { q: 'hyperion', limit: 6, offset: 0 }, labString, labCheck, { transport: 'http', maxOffset: 10 })
  assert.equal(p1.items.length, 6)
  assert.equal(p1.nextOffset, 6)
  assert.equal(p1.truncated, undefined)

  const p2 = await labSearch(env.OBS, { q: 'hyperion', limit: 6, offset: p1.nextOffset }, labString, labCheck, { transport: 'http', maxOffset: 10 })
  assert.equal(p2.items.length, 6)
  assert.equal(p2.nextOffset, null, 'must never emit nextOffset=12 when maxOffset=10')
  assert.equal(p2.truncated, true, 'must explicitly flag truncated=true when offset cap stops traversal')

  await assert.rejects(
    () => labSearch(env.OBS, { q: 'hyperion', limit: 6, offset: 11 }, labString, labCheck, { transport: 'http', maxOffset: 10 }),
    /offset must be an integer 0–10/
  )

  // 3. Same bounded-offset invariant for commit SHA lookup
  const shaP1 = await labSearch(env.OBS, { q: 'deadbeef', limit: 6, offset: 0 }, labString, labCheck, { transport: 'http', maxOffset: 10 })
  assert.equal(shaP1.items.length, 6)
  assert.equal(shaP1.nextOffset, 6)
  assert.equal(shaP1.truncated, undefined)

  const shaP2 = await labSearch(env.OBS, { q: 'deadbeef', limit: 6, offset: shaP1.nextOffset }, labString, labCheck, { transport: 'http', maxOffset: 10 })
  assert.equal(shaP2.items.length, 6)
  assert.equal(shaP2.nextOffset, null, 'SHA lookup must never emit nextOffset > maxOffset')
  assert.equal(shaP2.truncated, true)
  assert.equal(shaP2.lookup.truncated, true)
  assert.match(shaP2.lookup.note, /maximum offset/)
})
