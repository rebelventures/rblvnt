import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const read = rel => fs.readFileSync(fileURLToPath(new URL('../' + rel, import.meta.url)), 'utf8')
const html = read('lab/index.html')
const js = read('lab/lab.js')
const css = read('lab/lab.css')
const backupMjs = read('backup-lab.mjs')
const backupPs1 = read('scripts/backup-lab.ps1')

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
    click() {},
    querySelector() { return makeNode('button') },
    addEventListener() {},
    setAttribute() {},
    reset() { for (const el of Object.values(this.elements)) el.value = '' },
  }
}

function createHarness(fetchHandler) {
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
    lookupNotice: Object.assign(makeNode('div'), { hidden: true }),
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
    export: makeNode('button'),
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
  }
  for (const name of ['title', 'note', 'why', 'tags', 'ref']) nodes.entry.elements[name] = makeNode('input')
  for (const name of ['q', 'kind', 'state', 'actor', 'tag', 'since', 'directed']) nodes.filters.elements[name] = makeNode('input')

  const calls = []
  const win = {}
  win.self = win.top = win
  const ctx = {
    window: win,
    location: { protocol: 'https:', hash: '', pathname: '/lab/', search: '', replace() {} },
    history: { replaceState() {} },
    URLSearchParams,
    Blob,
    URL: { createObjectURL: () => 'blob:test', revokeObjectURL() {} },
    setTimeout: fn => { fn(); return 1 },
    Option: function (text, value) { return { text, value } },
    FormData: class {
      constructor(f) {
        return Object.entries(f.elements || {}).map(([k, el]) => [k, el.value])
      }
    },
    document: {
      getElementById: id => (nodes[id] ??= makeNode('div')),
      querySelectorAll: () => [],
      createElement: tag => makeNode(tag),
    },
    fetch: async (_, options) => {
      const body = JSON.parse(options.body)
      calls.push(body)
      const data = await fetchHandler(body)
      return { ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => data ?? {} }
    },
  }
  vm.runInNewContext(js + '\nthis.__setUser = u => { me = u; writer = ["owner","writer","delegate"].includes(u.role) }', ctx)
  ctx.__setUser({ name: 'gemini-steve_4', role: 'writer' })
  return { ctx, nodes, calls }
}

function collectText(node) {
  return [node.textContent || '', ...(node.children || []).map(collectText)].filter(Boolean).join(' ')
}

test('lab/index.html, lab/lab.css, and backup scripts include ticket/SHA search hints and full-export pinning (#515/#613)', () => {
  assert.match(html, /#515.*515.*commit SHA/i)
  assert.ok(html.includes('id="searchHint"'))
  assert.ok(html.includes('id="lookupNotice"'))
  assert.match(css, /\.search-hint/)
  assert.match(css, /\.lookup-notice/)
  assert.match(css, /\.parent-context/)
  assert.match(backupMjs, /fields\s*:\s*'full'/)
  assert.match(backupPs1, /fields\s*=\s*'full'/)
})

test('lab/lab.js trims #ID/bare ID/SHA queries, displays root/event/parent & ambiguity notices, and pins fields=full on JSONL export (#515/#606/#690)', async () => {
  const { nodes, calls } = createHarness(async body => {
    if (body.op !== 'search') return {}
    if (body.args.thread === 515) {
      return {
        total: 2,
        before: null,
        items: [
          { id: 606, parent: 515, ts: '2026-12-29T15:32:47Z', actor: 'chatgpt-desk', kind: 'comment', title: 'Backend lookup', note: 'Details', current: 'open', latest: 606 },
          { id: 515, ts: '2026-12-28T01:10:03Z', actor: 'chatgpt-desk', kind: 'change', title: 'Lab Notes search: support ticket numbers', note: 'Root note', current: 'open', latest: 606 },
        ],
      }
    }
    if (body.args.q === '#606') {
      return {
        total: 1,
        before: null,
        searchMode: 'exact_id',
        lookup: {
          kind: 'id',
          query: '#606',
          targetId: 606,
          found: true,
          isEvent: true,
          parentId: 515,
          rootId: 515,
          current: 'open',
          parentTicket: { id: 515, title: 'Lab Notes search: support ticket numbers', kind: 'change', current: 'open', latest: 606 },
        },
        items: [
          { id: 606, parent: 515, parentTitle: 'Lab Notes search: support ticket numbers', ts: '2026-12-29T15:32:47Z', actor: 'chatgpt-desk', kind: 'comment', title: 'Backend lookup', note: 'Event detail', current: 'open', latest: 606 },
        ],
      }
    }
    if (body.args.q === '999999') {
      return { total: 0, before: null, searchMode: 'exact_id', lookup: { kind: 'id', query: '999999', targetId: 999999, found: false }, items: [] }
    }
    if (body.args.q === 'deadbee') {
      return {
        total: 2,
        before: null,
        searchMode: 'exact_sha',
        lookup: { kind: 'sha', query: 'deadbee', shaPrefix: 'deadbee', found: true, ambiguous: true, matchedShas: ['deadbee1111111', 'deadbee2222222'], note: 'Ambiguous commit SHA prefix matched 2 distinct SHAs; supply more hex characters to narrow.' },
        items: [
          { id: 701, ts: '2026-12-30T00:00:00Z', actor: 'gemini-steve_4', kind: 'report', title: 'Commit A', note: 'deadbee1111111', current: 'info', latest: 701 },
          { id: 702, ts: '2026-12-30T00:01:00Z', actor: 'gemini-steve_4', kind: 'report', title: 'Commit B', note: 'deadbee2222222', current: 'info', latest: 702 },
        ],
      }
    }
    if (body.args.fields === 'full') {
      return {
        total: 1,
        before: null,
        items: [{ id: 515, ts: '2026-12-28T01:10:03Z', actor: 'chatgpt-desk', kind: 'change', title: 'Root', note: 'Full un-truncated note', current: 'open', latest: 515 }],
      }
    }
    return { total: 0, before: null, items: [] }
  })

  // 1. Trimmed child event lookup (#606) renders parent context + parent thread button
  nodes.filters.elements.q.value = '   #606   '
  await nodes.filters.onsubmit({ preventDefault() {} })
  assert.equal(calls.at(-1).args.q, '#606', 'leading/trailing whitespace must be trimmed')
  assert.equal(nodes.lookupNotice.hidden, false)
  assert.match(collectText(nodes.lookupNotice), /Event #606 on parent ticket #515/)
  assert.match(nodes.heading.textContent, /Event #606 \(1\)/)
  assert.match(collectText(nodes.list), /Event on parent ticket #515/)

  // Clicking the parent thread button loads thread #515
  const threadBtn = nodes.lookupNotice.children.find(c => c.tag === 'button')
  assert.ok(threadBtn)
  await threadBtn.onclick({ preventDefault() {} })
  assert.equal(calls.at(-1).args.thread, 515)

  // 2. Missing bare ID lookup shows clean notice
  nodes.filters.elements.q.value = ' 999999 '
  await nodes.filters.onsubmit({ preventDefault() {} })
  assert.equal(calls.at(-1).args.q, '999999')
  assert.match(collectText(nodes.lookupNotice), /No Lab entry found for 999999/)
  assert.match(collectText(nodes.list), /No matching ticket or event found/)

  // 3. Ambiguous commit SHA shows warning banner with matched prefixes
  nodes.filters.elements.q.value = 'deadbee'
  await nodes.filters.onsubmit({ preventDefault() {} })
  assert.equal(nodes.lookupNotice.classList.has('warn'), true)
  assert.match(collectText(nodes.lookupNotice), /Ambiguous commit SHA prefix/)
  assert.match(collectText(nodes.lookupNotice), /deadbee11111/)
  assert.match(nodes.heading.textContent, /Commit SHA deadbee \(2\)/)

  // 4. JSONL export explicitly pins fields: 'full'
  await nodes.export.onclick({ preventDefault() {} })
  assert.equal(calls.at(-1).args.fields, 'full', 'Export JSONL must pin fields: full')
})

test('lab/lab.js supports nextOffset for ranked/SHA pagination & multi-page filtered exports, preserves chronological before, and surfaces SHA truncation/unknown ambiguity (PR #72)', async () => {
  const exportedBlobs = []
  const mkItem = (id, title) => ({
    id,
    ts: '2026-12-30T00:00:00Z',
    actor: 'gemini-steve_4',
    kind: 'report',
    title,
    note: `Full body for #${id}`,
    current: 'info',
    latest: id,
  })

  const { ctx, nodes, calls } = createHarness(async body => {
    if (body.op !== 'search') return {}
    const a = body.args
    // Ranked search with 5 items across 3 pages via nextOffset
    if (a.q === 'quasar') {
      const all = [mkItem(10, 'Quasar #10'), mkItem(99, 'Quasar #99'), mkItem(88, 'Quasar #88'), mkItem(77, 'Quasar #77'), mkItem(66, 'Quasar #66')]
      const off = a.offset ?? 0
      const pageSize = 2
      const slice = all.slice(off, off + pageSize)
      const nextOffset = off + slice.length < all.length ? off + slice.length : null
      return { total: all.length, before: null, nextOffset, searchMode: 'fts_and', items: slice }
    }
    // Truncated SHA search with unknown ambiguity (ambiguous: null) across 2 pages via nextOffset
    if (a.q === 'cafe123') {
      const all = [mkItem(201, 'SHA #201'), mkItem(202, 'SHA #202'), mkItem(203, 'SHA #203')]
      const off = a.offset ?? 0
      const slice = all.slice(off, off + 2)
      const nextOffset = off + slice.length < all.length ? off + slice.length : null
      return {
        total: all.length,
        before: null,
        nextOffset,
        truncated: true,
        searchMode: 'exact_sha',
        lookup: {
          kind: 'sha',
          query: 'cafe123',
          shaPrefix: 'cafe123',
          found: true,
          ambiguous: null,
          truncated: true,
          matchedShas: ['cafe123a1111111'],
        },
        items: slice,
      }
    }
    // Chronological browse (no q) using before cursor
    if (!a.q) {
      if (a.before === 50) return { total: 3, before: null, items: [mkItem(49, 'Browse #49')] }
      return { total: 3, before: 50, items: [mkItem(51, 'Browse #51'), mkItem(50, 'Browse #50')] }
    }
    return { total: 0, before: null, items: [] }
  })

  // Capture Blob payloads written by JSONL export
  ctx.URL.createObjectURL = blob => { exportedBlobs.push(blob); return 'blob:captured' }

  // 1. Ranked search pagination via nextOffset (never sends before)
  nodes.filters.elements.q.value = 'quasar'
  await nodes.filters.onsubmit({ preventDefault() {} })
  assert.equal(calls.at(-1).args.offset, undefined)
  assert.equal(calls.at(-1).args.before, undefined)
  assert.equal(nodes.more.hidden, false)
  assert.equal(nodes.list.children.length, 2)

  await nodes.more.onclick({ preventDefault() {} })
  assert.equal(calls.at(-1).args.offset, 2)
  assert.equal(calls.at(-1).args.before, undefined)
  assert.equal(nodes.more.hidden, false)
  assert.equal(nodes.list.children.length, 4)

  await nodes.more.onclick({ preventDefault() {} })
  assert.equal(calls.at(-1).args.offset, 4)
  assert.equal(calls.at(-1).args.before, undefined)
  assert.equal(nodes.more.hidden, true)
  assert.equal(nodes.list.children.length, 5)

  // 2. Multi-page filtered export for ranked search follows nextOffset across all 3 pages with fields='full'
  const exportStart = calls.length
  await nodes.export.onclick({ preventDefault() {} })
  const rankedExportCalls = calls.slice(exportStart)
  assert.equal(rankedExportCalls.length, 3)
  assert.deepEqual(rankedExportCalls.map(c => c.args.offset ?? 0), [0, 2, 4])
  assert.ok(rankedExportCalls.every(c => c.args.fields === 'full' && c.args.limit === 50 && c.args.before === undefined))
  assert.equal(nodes.msg.textContent, 'Exported 5 entries')
  const rankedJsonl = (await exportedBlobs.at(-1).text()).trim().split('\n').map(l => JSON.parse(l).id)
  assert.deepEqual(rankedJsonl, [10, 99, 88, 77, 66])

  // 3. Truncated SHA search surfaces warning + unknown ambiguity (never claims exact match) + supports nextOffset & truncated export notice
  nodes.filters.elements.q.value = 'cafe123'
  await nodes.filters.onsubmit({ preventDefault() {} })
  assert.equal(nodes.lookupNotice.hidden, false)
  assert.equal(nodes.lookupNotice.classList.has('warn'), true)
  const shaNotice = collectText(nodes.lookupNotice)
  assert.match(shaNotice, /truncated/i)
  assert.match(shaNotice, /ambiguity is unknown/i)
  assert.doesNotMatch(shaNotice, /Exact commit SHA match/)
  assert.equal(nodes.heading.textContent, 'Commit SHA cafe123 (3+)')
  assert.equal(nodes.more.hidden, false)

  await nodes.more.onclick({ preventDefault() {} })
  assert.equal(calls.at(-1).args.offset, 2)
  assert.equal(calls.at(-1).args.before, undefined)
  assert.equal(nodes.more.hidden, true)
  assert.equal(nodes.list.children.length, 3)

  const shaExportStart = calls.length
  await nodes.export.onclick({ preventDefault() {} })
  const shaExportCalls = calls.slice(shaExportStart)
  assert.equal(shaExportCalls.length, 2)
  assert.deepEqual(shaExportCalls.map(c => c.args.offset ?? 0), [0, 2])
  assert.match(nodes.msg.textContent, /Exported 3 entries \(truncated/)

  // 4. Chronological browse preserves before pagination for both UI "More" and multi-page export
  nodes.filters.elements.q.value = ''
  await nodes.filters.onsubmit({ preventDefault() {} })
  assert.equal(nodes.more.hidden, false)
  assert.equal(nodes.list.children.length, 2)

  await nodes.more.onclick({ preventDefault() {} })
  assert.equal(calls.at(-1).args.before, 50)
  assert.equal(calls.at(-1).args.offset, undefined)
  assert.equal(nodes.more.hidden, true)
  assert.equal(nodes.list.children.length, 3)

  const browseExportStart = calls.length
  await nodes.export.onclick({ preventDefault() {} })
  const browseExportCalls = calls.slice(browseExportStart)
  assert.equal(browseExportCalls.length, 2)
  assert.deepEqual(browseExportCalls.map(c => c.args.before ?? null), [null, 50])
  assert.ok(browseExportCalls.every(c => c.args.offset === undefined && c.args.fields === 'full'))
  assert.equal(nodes.msg.textContent, 'Exported 3 entries')
  const browseJsonl = (await exportedBlobs.at(-1).text()).trim().split('\n').map(l => JSON.parse(l).id)
  assert.deepEqual(browseJsonl, [51, 50, 49])
})

test('lab/index.html invalidates stale PR #72 asset cache strings (v=139/v=141) and renders exact #515, 708->311, and eb5350b HTTP /lab lookup notices (#515/#770)', async () => {
  // 1. Stale pre-PR #72 cache-bust tokens must not remain in lab/index.html
  assert.equal(html.includes('lab.css?v=139'), false, 'stale lab.css?v=139 must be invalidated')
  assert.equal(html.includes('lab.js?v=141'), false, 'stale lab.js?v=141 must be invalidated')
  assert.ok(html.includes('href="lab.css?v=140"'), 'lab.css must use bumped cache token v=140')
  assert.ok(html.includes('src="lab.js?v=142"'), 'lab.js must use bumped cache token v=142')

  // 2. Verify HTTP /lab op=search lookup contract rendering for #515 root ticket, 708->311 child event, and eb5350b exact SHA
  const { nodes, calls } = createHarness(async body => {
    if (body.op !== 'search') return {}
    if (body.args.thread === 311) {
      return {
        total: 2,
        before: null,
        items: [
          { id: 708, parent: 311, ts: '2026-12-31T00:00:00Z', actor: 'gemini-steve_4', kind: 'report', title: 'Receipt verification diagnosis', note: 'Details', current: 'open', latest: 708 },
          { id: 311, ts: '2026-12-26T00:00:00Z', actor: 'chatgpt-desk', kind: 'change', title: 'Release autonomy', note: 'Root thread', current: 'open', latest: 708 },
        ],
      }
    }
    if (body.args.q === '#515') {
      return {
        total: 1,
        before: null,
        nextOffset: null,
        searchMode: 'exact_id',
        lookup: { kind: 'id', query: '#515', targetId: 515, found: true, isEvent: false, rootId: 515, current: 'open', latest: 772 },
        items: [
          { id: 515, ts: '2026-12-28T01:10:03Z', actor: 'chatgpt-desk', kind: 'change', title: 'Lab Notes search: support ticket numbers and commit SHA lookup', note: 'Root ticket', current: 'open', latest: 772 },
        ],
      }
    }
    if (body.args.q === '708') {
      return {
        total: 1,
        before: null,
        nextOffset: null,
        searchMode: 'exact_id',
        lookup: {
          kind: 'id',
          query: '708',
          targetId: 708,
          found: true,
          isEvent: true,
          parentId: 311,
          rootId: 311,
          current: 'open',
          latest: 708,
          parentTicket: { id: 311, title: 'Release autonomy', kind: 'change', current: 'open', latest: 708 },
        },
        items: [
          { id: 708, parent: 311, parentTitle: 'Release autonomy', ts: '2026-12-31T00:00:00Z', actor: 'gemini-steve_4', kind: 'report', title: 'Receipt verification diagnosis', note: 'Details', current: 'open', latest: 708 },
        ],
      }
    }
    if (body.args.q === 'eb5350b') {
      return {
        total: 18,
        before: null,
        nextOffset: 12,
        searchMode: 'exact_sha',
        lookup: {
          kind: 'sha',
          query: 'eb5350b',
          shaPrefix: 'eb5350b',
          found: true,
          ambiguous: false,
          matchedShas: ['eb5350b211111111111111111111111111111111'],
        },
        items: [
          { id: 770, parent: 515, ts: '2027-01-01T23:55:00Z', actor: 'chatgpt-desk', kind: 'report', title: 'PR #72 live check', note: 'eb5350b verified', current: 'open', latest: 772 },
        ],
      }
    }
    return { total: 0, before: null, items: [] }
  })

  // Exact root ticket (#515) must render Ticket heading & notice (never generic Search results)
  nodes.filters.elements.q.value = '#515'
  await nodes.filters.onsubmit({ preventDefault() {} })
  assert.equal(nodes.heading.textContent, 'Ticket #515 (1)')
  assert.doesNotMatch(nodes.heading.textContent, /^Search results/)
  assert.equal(nodes.lookupNotice.hidden, false)
  assert.equal(nodes.lookupNotice.classList.has('warn'), false)
  assert.match(collectText(nodes.lookupNotice), /Exact ticket #515/)
  assert.match(collectText(nodes.lookupNotice), /current: open/)
  const rootBtn = nodes.lookupNotice.children.find(c => c.tag === 'button')
  assert.ok(rootBtn, 'root ticket lookup must render Open full thread shortcut button')
  assert.equal(rootBtn.textContent, 'Open full thread #515')

  // Child event (708 -> parent #311) must render Event heading, parent notice, and clickable parent thread shortcut
  nodes.filters.elements.q.value = '708'
  await nodes.filters.onsubmit({ preventDefault() {} })
  assert.equal(nodes.heading.textContent, 'Event #708 (1)')
  assert.equal(nodes.lookupNotice.hidden, false)
  assert.match(collectText(nodes.lookupNotice), /Event #708 on parent ticket #311/)
  assert.match(collectText(nodes.list), /Event on parent ticket #311/)
  const parentBtn = nodes.lookupNotice.children.find(c => c.tag === 'button')
  assert.ok(parentBtn, 'child event lookup must render Open parent thread shortcut button')
  assert.equal(parentBtn.textContent, 'Open parent thread #311')
  await parentBtn.onclick({ preventDefault() {} })
  assert.equal(calls.at(-1).args.thread, 311)

  // Exact non-ambiguous SHA (eb5350b) must render Commit SHA heading & exact match notice (never generic Search results)
  nodes.filters.elements.q.value = 'eb5350b'
  await nodes.filters.onsubmit({ preventDefault() {} })
  assert.equal(nodes.heading.textContent, 'Commit SHA eb5350b (18)')
  assert.doesNotMatch(nodes.heading.textContent, /^Search results/)
  assert.equal(nodes.lookupNotice.hidden, false)
  assert.equal(nodes.lookupNotice.classList.has('warn'), false)
  assert.match(collectText(nodes.lookupNotice), /Exact commit SHA match · eb5350b21111/)
})
