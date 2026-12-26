import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const read = name => fs.readFileSync(fileURLToPath(new URL('../lab/' + name, import.meta.url)), 'utf8')
const html = read('index.html')
const js = read('lab.js')
const css = read('lab.css')

function makeNode(tag = 'div', textContent = '') {
  const classes = new Set()
  return {
    tag,
    textContent,
    className: '',
    value: '',
    checked: false,
    hidden: false,
    disabled: false,
    open: false,
    dataset: {},
    children: [],
    elements: {},
    options: [],
    classList: {
      toggle: (k, yes) => (yes ? classes.add(k) : classes.delete(k)),
      has: k => classes.has(k),
    },
    append(...items) { this.children.push(...items) },
    replaceChildren(...items) { this.children = [...items] },
    add(opt) { this.options.push(opt) },
    scrollIntoView() {},
    querySelector() { return makeNode('button') },
    addEventListener() {},
    setAttribute() {},
    reset() { for (const el of Object.values(this.elements)) el.value = '' },
  }
}

function createHarness(fetchHandler, { confirmReply = true } = {}) {
  const nodes = {
    entry: makeNode('form'),
    filters: makeNode('form'),
    issue: makeNode('form'),
    login: makeNode('form'),
    discovery: makeNode('form'),
    mailFilters: makeNode('form'),
    dispatch: makeNode('form'),
    editor: Object.assign(makeNode('dialog'), { open: false }),
    queueSummary: Object.assign(makeNode('div'), { hidden: true }),
    heading: makeNode('h2', 'Recent entries'),
    list: makeNode('div'),
    msg: makeNode('p'),
    error: makeNode('p'),
    who: makeNode('small'),
    gate: makeNode('section'),
    desk: Object.assign(makeNode('section'), { hidden: true }),
    lock: Object.assign(makeNode('button'), { hidden: true }),
    people: Object.assign(makeNode('button'), { hidden: true }),
    delegate: Object.assign(makeNode('label'), { hidden: true }),
    new: Object.assign(makeNode('button'), { hidden: true }),
    import: Object.assign(makeNode('button'), { hidden: true }),
    once: makeNode('input'),
    issued: Object.assign(makeNode('label'), { hidden: true }),
    cards: Object.assign(makeNode('section'), { hidden: true }),
    channel: Object.assign(makeNode('section'), { hidden: true }),
    skills: Object.assign(makeNode('section'), { hidden: true }),
    journal: makeNode('section'),
    more: Object.assign(makeNode('button'), { hidden: true }),
    private: makeNode('input'),
    key: makeNode('input'),
    remember: makeNode('input'),
    roster: makeNode('div'),
    rosterSummary: makeNode('small'),
    removeAllRevoked: Object.assign(makeNode('button'), { hidden: true }),
    toggleHiddenRevoked: Object.assign(makeNode('button'), { hidden: true }),
    pairList: makeNode('div'),
    managePair: Object.assign(makeNode('details'), { hidden: true }),
    'cnt-all': makeNode('span'),
    'cnt-tasks': makeNode('span'),
    'cnt-channel': makeNode('span'),
    'cnt-closed': makeNode('span'),
    'cnt-registry': makeNode('span'),
    'cnt-glitch': makeNode('span'),
    'cnt-people': makeNode('span'),
  }
  for (const name of ['title', 'note', 'why', 'tags', 'ref']) nodes.entry.elements[name] = makeNode('input')
  for (const name of ['q', 'kind', 'state', 'actor', 'tag', 'since', 'directed']) nodes.filters.elements[name] = makeNode('input')

  const navButtons = ['all', 'tasks', 'channel', 'closed', 'skills', 'registry', 'glitch'].map(v => {
    const b = makeNode('button', v)
    b.dataset.view = v
    return b
  })
  navButtons.push(nodes.people)

  const win = {}
  win.self = win.top = win
  const calls = []
  const ctx = {
    window: win,
    location: { protocol: 'https:', hash: '', pathname: '/lab/', search: '', replace() {} },
    history: { replaceState() {} },
    URLSearchParams,
    Option: function (text, value) { return { text, value } },
    FormData: class {
      constructor(f) {
        return Object.entries(f.elements || {}).map(([k, el]) => [k, el.value])
      }
    },
    document: {
      getElementById: id => (nodes[id] ??= makeNode('div')),
      querySelectorAll: sel => (sel === 'nav button' ? navButtons : []),
      createElement: tag => makeNode(tag),
    },
    confirm: () => confirmReply,
    fetch: async (_, options) => {
      const body = JSON.parse(options.body)
      calls.push(body)
      const res = await fetchHandler(body)
      if (res && typeof res.ok === 'boolean') {
        return { ok: res.ok, status: res.status ?? (res.ok ? 200 : 400), headers: { get: () => 'application/json' }, json: async () => res.data }
      }
      return { ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => res ?? {} }
    },
  }
  vm.runInNewContext(
    js + '\nthis.__login = login; this.__view = view; this.__render = render; this.__renderCounts = renderCounts; this.__refreshCounts = refreshCounts; this.__load = load; this.__roster = roster; this.__setUser = u => { me = u; writer = ["owner","writer","delegate"].includes(u.role) }',
    ctx
  )
  return { ctx, nodes, calls }
}

test('lab/index.html and lab/lab.css define queue count badges and revoked-contributor queue controls (#222, #223)', () => {
  for (const id of ['cnt-all', 'cnt-tasks', 'cnt-channel', 'cnt-closed', 'cnt-registry', 'cnt-glitch', 'cnt-people', 'queueSummary', 'rosterSummary', 'removeAllRevoked', 'toggleHiddenRevoked']) {
    assert.ok(html.includes(`id="${id}"`), `missing #${id} in lab/index.html`)
  }
  assert.match(css, /\.badge/)
  assert.match(css, /\.queue-strip/)
  assert.match(css, /\.revoked-row/)
})

test('lab/lab.js renders live queue counts, role-gated card actions, and pagination-independent heading totals (#222)', async () => {
  let openSearchCalls = 0
  const { ctx, nodes } = createHarness(async body => {
    if (body.op === 'me') {
      return {
        name: 'owner',
        role: 'owner',
        types: ['idea', 'change', 'decision'],
        counts: {
          open: 21,
          claimed: 2,
          resolved: 3,
          closed: 18,
          entries: 247,
          integrations: 39,
          glitch: 6,
          unread: 4,
          contributors: { active: 5, revoked: 3, hidden: 1 },
        },
      }
    }
    if (body.op === 'team') return { members: [{ name: 'owner', role: 'owner' }], claims: [] }
    if (body.op === 'search') {
      if (body.args.state === 'open') {
        openSearchCalls++
        return openSearchCalls === 1
          ? { total: 21, before: 100, items: Array.from({ length: 12 }, (_, i) => ({ id: 200 - i, ts: '2026-12-25T00:00:00Z', actor: 'steve', kind: 'idea', title: 'Item ' + i, note: 'Body', current: 'open', latest: 200 - i })) }
          : { total: 21, before: null, items: Array.from({ length: 9 }, (_, i) => ({ id: 99 - i, ts: '2026-12-25T00:00:00Z', actor: 'steve', kind: 'idea', title: 'Item2 ' + i, note: 'Body', current: 'open', latest: 99 - i })) }
      }
      return { total: 247, before: null, items: [] }
    }
    return {}
  })

  // Defensive render before login must not throw on undefined me.role
  ctx.__render({ id: 1, ts: '2026-12-25T00:00:00Z', actor: 'steve', kind: 'idea', title: 'Pre-auth', note: 'Body', current: 'open' })
  assert.equal(nodes.list.children.length, 1)

  nodes.key.value = 'test-owner-key'
  await ctx.__login(false)
  assert.equal(nodes['cnt-all'].textContent, '247')
  assert.equal(nodes['cnt-tasks'].textContent, '21')
  assert.equal(nodes['cnt-channel'].textContent, '4')
  assert.equal(nodes['cnt-closed'].textContent, '18')
  assert.equal(nodes['cnt-people'].textContent, '5')
  assert.equal(nodes.queueSummary.hidden, false)
  assert.equal(nodes.queueSummary.children.length, 4)
  assert.equal(nodes.queueSummary.children[0].textContent, 'Open: 21')
  assert.equal(nodes.queueSummary.children[1].textContent, 'Claimed: 2')

  // Open work view renders page 1 (12 items) and page 2 (9 items) with full pagination-independent total=21
  await ctx.__view('tasks')
  assert.equal(nodes.heading.textContent, 'Open work (21)')
  assert.equal(nodes.list.children.length, 12)
  const cardActions = nodes.list.children[0].children.at(-1).children.map(b => b.textContent)
  assert.ok(cardActions.includes('Reply'))
  assert.ok(cardActions.includes('Claim'))
  assert.equal(nodes.more.hidden, false)

  await ctx.__load(true)
  assert.equal(nodes.list.children.length, 21)
  assert.equal(nodes.heading.textContent, 'Open work (21)', 'paginated second page must preserve full pagination-independent total')
  assert.equal(nodes.more.hidden, true)
})

test('mixed-version fallback: UI operates cleanly against pre-#40 Worker lacking counts/total/hide_revoked/hidden (#222, #223)', async () => {
  const { ctx, nodes } = createHarness(async body => {
    if (body.op === 'me') {
      // Legacy pre-#40 Worker omits counts from me
      return { name: 'owner', role: 'owner', types: ['idea', 'change'] }
    }
    if (body.op === 'team') return { members: [{ name: 'owner', role: 'owner' }], claims: [] }
    if (body.op === 'counts' || body.op === 'hide_revoked' || body.op === 'restore_revoked') {
      return { ok: false, status: 400, data: { error: 'Invalid request' } }
    }
    if (body.op === 'search') {
      // Legacy pre-#40 Worker omits total field and returns real entries
      return {
        before: null,
        items: [{ id: 55, ts: '2026-12-25T00:00:00Z', actor: 'steve', kind: 'idea', title: 'Legacy entry', note: 'Still renders', current: 'open', latest: 55 }],
      }
    }
    if (body.op === 'cards') {
      // Legacy pre-#40 Worker omits hidden property on contributor rows
      return [
        { name: 'gemini-steve', role: 'writer', active: 1 },
        { name: 'old-legacy', role: 'reader', active: 0 },
      ]
    }
    return {}
  })

  nodes.key.value = 'test-owner-key'
  await ctx.__login(false)

  // Should not throw when old Worker rejects op:'counts'
  await ctx.__refreshCounts()
  assert.equal(nodes.queueSummary.hidden, true, 'queue strip remains hidden on legacy Worker')
  assert.equal(nodes['cnt-tasks'].textContent, '')
  assert.equal(nodes['cnt-people'].textContent, '')

  // Heading omits "(undefined)" when legacy Worker search omits total, while real items still render
  await ctx.__view('tasks')
  assert.equal(nodes.heading.textContent, 'Open work')
  assert.equal(nodes.list.children.length, 1)

  // Contributors roster works cleanly without hidden column; attempting Remove surfaces server error cleanly
  await ctx.__view('cards')
  assert.equal(nodes.rosterSummary.textContent, '1 active · 1 revoked')
  assert.equal(nodes.toggleHiddenRevoked.hidden, true)
  const legacyRevokedRow = nodes.roster.children.find(r => r.textContent.includes('old-legacy'))
  const removeBtn = legacyRevokedRow.children.find(b => b.textContent === 'Remove')
  assert.ok(removeBtn)
  await removeBtn.onclick()
  assert.equal(nodes.msg.textContent, 'Invalid request')
})

test('lab/lab.js enforces owner-only contributor controls, removes/restores revoked contributors, and refreshes counts accurately (#223)', async () => {
  let cards = [
    { name: 'gemini-steve', role: 'writer', active: 1, hidden: 0 },
    { name: 'old-client-1', role: 'writer', active: 0, hidden: 0 },
    { name: 'old-client-2', role: 'reader', active: 0, hidden: 0 },
  ]
  const { ctx, nodes, calls } = createHarness(async body => {
    if (body.op === 'me') {
      return {
        name: 'owner',
        role: 'owner',
        types: ['idea'],
        counts: {
          open: 1, claimed: 0, resolved: 0, closed: 0, entries: 1, integrations: 0, glitch: 0, unread: 0,
          contributors: { active: 1, revoked: 2, hidden: 0 },
        },
      }
    }
    if (body.op === 'team') return { members: [{ name: 'owner', role: 'owner' }], claims: [] }
    if (body.op === 'search') return { total: 1, before: null, items: [] }
    if (body.op === 'cards') {
      return body.args.includeHidden ? cards : cards.filter(c => c.active || !c.hidden)
    }
    if (body.op === 'hide_revoked') {
      if (body.args.all) {
        let removed = 0
        for (const c of cards) if (!c.active && !c.hidden) { c.hidden = 1; removed++ }
        return { hiddenAll: true, removed }
      }
      const t = cards.find(c => c.name === body.args.name)
      if (t) t.hidden = 1
      return { removed: body.args.name, hidden: true }
    }
    if (body.op === 'restore_revoked') {
      const t = cards.find(c => c.name === body.args.name)
      if (t) t.hidden = 0
      return { restored: body.args.name, hidden: false }
    }
    if (body.op === 'counts') {
      return {
        open: 1, claimed: 0, resolved: 0, closed: 0, entries: 1, integrations: 0, glitch: 0, unread: 0,
        contributors: {
          active: cards.filter(c => c.active).length,
          revoked: cards.filter(c => !c.active && !c.hidden).length,
          hidden: cards.filter(c => !c.active && c.hidden).length,
        },
      }
    }
    return {}
  })

  // Non-owner counts payload omits contributors object -> contributor badge clears/remains empty
  nodes['cnt-people'].textContent = '99'
  ctx.__renderCounts({ open: 1, claimed: 0, resolved: 0, closed: 0, entries: 1, integrations: 0, glitch: 0, unread: 0 })
  assert.equal(nodes['cnt-people'].textContent, '')
  assert.equal(nodes.people.hidden, true, 'Contributors tab stays hidden for non-owners')

  // Owner signs in -> Contributors tab visible and counts loaded
  nodes.key.value = 'test-owner-key'
  await ctx.__login(false)
  assert.equal(nodes.people.hidden, false)
  assert.equal(nodes['cnt-people'].textContent, '1')

  await ctx.__view('cards')
  assert.equal(nodes.rosterSummary.textContent, '1 active · 2 revoked')
  assert.equal(nodes.removeAllRevoked.hidden, false)
  const oldRow = nodes.roster.children.find(r => r.textContent.includes('old-client-1'))
  const removeBtn = oldRow.children.find(b => b.textContent === 'Remove')
  assert.ok(removeBtn, 'revoked contributor must expose Remove button')

  // Single remove refreshes counts before re-rendering roster so hidden count & summary stay exact
  await removeBtn.onclick()
  assert.ok(calls.some(c => c.op === 'hide_revoked' && c.args.name === 'old-client-1'))
  assert.equal(nodes.roster.children.length, 2)
  assert.equal(nodes['cnt-people'].textContent, '1')
  assert.equal(nodes.rosterSummary.textContent, '1 active · 1 revoked · 1 removed from view')
  assert.equal(nodes.toggleHiddenRevoked.hidden, false)
  assert.equal(nodes.toggleHiddenRevoked.textContent, 'Show removed (1)')

  // Remove all remaining revoked
  await nodes.removeAllRevoked.onclick()
  assert.ok(calls.some(c => c.op === 'hide_revoked' && c.args.all === true))
  assert.equal(nodes.roster.children.length, 1)
  assert.equal(nodes.removeAllRevoked.hidden, true)
  assert.equal(nodes.rosterSummary.textContent, '1 active · 0 revoked · 2 removed from view')
  assert.equal(nodes.toggleHiddenRevoked.textContent, 'Show removed (2)')

  // Toggle Show removed -> displays hidden revoked rows with Restore to list
  await nodes.toggleHiddenRevoked.onclick()
  assert.ok(calls.some(c => c.op === 'cards' && c.args.includeHidden === true))
  assert.equal(nodes.roster.children.length, 3)
  const hiddenRow = nodes.roster.children.find(r => r.textContent.includes('old-client-1'))
  const restoreBtn = hiddenRow.children.find(b => b.textContent === 'Restore to list')
  assert.ok(restoreBtn, 'hidden revoked row must expose Restore to list button')
  await restoreBtn.onclick()
  assert.ok(calls.some(c => c.op === 'restore_revoked' && c.args.name === 'old-client-1'))
  assert.equal(nodes.rosterSummary.textContent, '1 active · 1 revoked · 1 removed from view')
})
