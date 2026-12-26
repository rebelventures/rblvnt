import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import worker from './worker.js'
import { ensureCardsHidden } from './lab-queue.js'

function createHarness() {
  const key = crypto.randomUUID() + crypto.randomUUID()
  const sqlite = new DatabaseSync(':memory:')
  const wrap = (sql, args = []) => ({
    bind: (...v) => wrap(sql, v),
    run: () => {
      const total = () => sqlite.prepare('SELECT total_changes() n').get().n
      const before = total()
      const r = sqlite.prepare(sql).run(...args)
      return { meta: { changes: total() - before, last_row_id: r.lastInsertRowid } }
    },
    all: () => ({ results: sqlite.prepare(sql).all(...args) }),
    first: () => sqlite.prepare(sql).get(...args),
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
  return { key, sqlite, env, api }
}

test('fresh schema: queue counts in me/counts/brief and pagination-independent search totals (#222)', async () => {
  const { api } = createHarness()
  const me = await api('me')
  assert.equal(me.code, 200)
  assert.equal(me.counts.open, 0)
  assert.equal(me.counts.claimed, 0)
  assert.ok(me.counts.integrations >= 35)
  assert.deepEqual(me.counts.contributors, { active: 0, revoked: 0, hidden: 0 })

  const writer = (await api('issue', { name: 'queue-writer', role: 'writer' })).key
  const ids = []
  for (let i = 1; i <= 15; i++) {
    ids.push((await api('add', { kind: 'idea', title: `Queue item ${i}`, note: `Open item ${i}`, tags: 'pagetest', state: 'open' }, writer)).id)
  }
  await api('status', { parent: ids[0], state: 'claimed', note: 'Working on it' }, writer)
  await api('status', { parent: ids[1], state: 'closed', note: 'Completed' }, writer)
  await api('send', { to: 'queue-writer', body: 'Heads up', ticket: ids[2], requestId: 'q-msg-1' })

  const ownerCounts = await api('counts')
  assert.equal(ownerCounts.open, 13)
  assert.equal(ownerCounts.claimed, 1)
  assert.equal(ownerCounts.activeQueue, 14)
  assert.equal(ownerCounts.closed, 1)
  assert.equal(ownerCounts.contributors.active, 1)

  const writerCounts = await api('counts', {}, writer)
  assert.equal(writerCounts.open, 13)
  assert.equal(writerCounts.unread, 1)
  assert.equal(writerCounts.contributors, undefined, 'contributor card counts are owner-only')

  const brief = await api('brief', {}, writer)
  assert.equal(brief.counts.open, 13)
  assert.equal(brief.counts.claimed, 1)
  assert.equal(brief.counts.unread, 1)

  // Pagination-independent total across page 1 and page 2
  const page1 = await api('search', { tag: 'pagetest', state: 'open', limit: 5 }, writer)
  assert.equal(page1.items.length, 5)
  assert.equal(page1.total, 13, 'page 1 must report full matching total')
  assert.ok(page1.before > 0)

  const page2 = await api('search', { tag: 'pagetest', state: 'open', before: page1.before, limit: 5 }, writer)
  assert.equal(page2.items.length, 5)
  assert.equal(page2.total, 13, 'page 2 must preserve pagination-independent total')

  // Verify statusReplay semantics remain intact (single statusReplay declaration)
  const s1 = await api('status', { parent: ids[3], state: 'resolved', note: 'Ready for review', requestId: 'replay-check-1' }, writer)
  assert.equal(s1.code, 200)
  const s2 = await api('status', { parent: ids[3], state: 'resolved', note: 'Ready for review', requestId: 'replay-check-1' }, writer)
  assert.equal(s2.code, 200)
  assert.equal(s2.idempotent, true)
  assert.equal(s2.id, s1.id)
})

test('old schema migration, concurrent first initialization, owner-only hide, reserved IDs, and retained audit history (#223)', async () => {
  const { sqlite, env, api } = createHarness()

  // Simulate legacy pre-#223 schema: initialize Lab first, then recreate lab_cards WITHOUT hidden column
  await api('me')
  const reader = (await api('issue', { name: 'rev-reader', role: 'reader' })).key
  const commenter = (await api('issue', { name: 'rev-commenter', role: 'commenter' })).key
  const writer = (await api('issue', { name: 'rev-writer', role: 'writer' })).key
  const delegate = (await api('issue', { name: 'rev-delegate', role: 'delegate' })).key
  const old1Key = (await api('issue', { name: 'rev-old-1', role: 'writer' })).key
  await api('issue', { name: 'rev-old-2', role: 'commenter' })

  // Record audit history authored by rev-old-1 BEFORE revocation and schema downgrade
  const authored = await api('add', { kind: 'thought', title: 'Audit note from rev-old-1', note: 'Must remain in history after hide.' }, old1Key)
  assert.equal(authored.code, 200)
  await api('revoke', { name: 'rev-old-1' })
  await api('revoke', { name: 'rev-old-2' })

  // Recreate legacy lab_cards without the hidden column to test old-schema + concurrent first init
  sqlite.exec('CREATE TABLE lab_cards_old(name TEXT PRIMARY KEY, role TEXT NOT NULL, digest TEXT UNIQUE, issued TEXT DEFAULT CURRENT_TIMESTAMP)')
  sqlite.exec('INSERT INTO lab_cards_old(name,role,digest,issued) SELECT name,role,digest,issued FROM lab_cards')
  sqlite.exec('DROP TABLE lab_cards')
  sqlite.exec('ALTER TABLE lab_cards_old RENAME TO lab_cards')
  assert.ok(!sqlite.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='lab_cards'").get().sql.includes('hidden'))

  // 10-way concurrent first initialization on legacy schema must succeed cleanly
  await Promise.all(Array.from({ length: 10 }, () => ensureCardsHidden(env.OBS)))
  assert.ok(sqlite.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='lab_cards'").get().sql.includes('hidden'))

  // Non-owner roles cannot hide or restore revoked cards
  for (const tok of [reader, commenter, writer, delegate]) {
    assert.equal((await api('hide_revoked', { name: 'rev-old-1' }, tok)).code, 403)
    assert.equal((await api('restore_revoked', { name: 'rev-old-1' }, tok)).code, 403)
  }

  // Active contributor cannot be removed before revocation and remains active
  assert.equal((await api('hide_revoked', { name: 'rev-writer' })).code, 409)
  assert.equal((await api('hide_revoked', { name: 'does-not-exist' })).code, 404)

  // Owner hides rev-old-1 individually, then hides remaining revoked with all:true
  const single = await api('hide_revoked', { name: 'rev-old-1' })
  assert.equal(single.code, 200)
  assert.equal(single.removed, 'rev-old-1')

  const visible1 = await api('cards')
  assert.ok(!Object.values(visible1).some(r => r?.name === 'rev-old-1'))
  assert.ok(Object.values(visible1).some(r => r?.name === 'rev-old-2'))
  assert.ok(Object.values(visible1).some(r => r?.name === 'rev-writer' && r.active === 1), 'active accounts remain unchanged')

  // Permanent ID reservation still blocks re-issuing a removed revoked ID
  assert.equal((await api('issue', { name: 'rev-old-1', role: 'reader' })).code, 409)

  // Audit history authored by rev-old-1 remains intact and searchable
  const auditSearch = await api('search', { actor: 'rev-old-1' }, writer)
  assert.equal(auditSearch.total, 1)
  assert.equal(auditSearch.items[0].id, authored.id)

  // Bulk hide remaining revoked entries
  const bulk = await api('hide_revoked', { all: true })
  assert.equal(bulk.code, 200)
  assert.equal(bulk.removed, 1)

  const counts = await api('counts')
  assert.equal(counts.contributors.active, 4)
  assert.equal(counts.contributors.revoked, 0)
  assert.equal(counts.contributors.hidden, 2)

  // includeHidden lets owner audit and optionally restore to list (still revoked, never reactivated)
  const allCards = await api('cards', { includeHidden: true })
  const hiddenRow = Object.values(allCards).find(r => r?.name === 'rev-old-1')
  assert.ok(hiddenRow && hiddenRow.active === 0 && hiddenRow.hidden === 1)

  const restored = await api('restore_revoked', { name: 'rev-old-1' })
  assert.equal(restored.code, 200)
  assert.equal(restored.hidden, false)
  assert.equal((await api('issue', { name: 'rev-old-1', role: 'reader' })).code, 409)
})
