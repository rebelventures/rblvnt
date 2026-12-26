import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const read = p => fs.readFileSync(fileURLToPath(new URL('../' + p, import.meta.url)), 'utf8')
const html = read('lab/index.html')
const js = read('lab/lab.js')
const css = read('lab/lab.css')

function makeStubHarness(fetchHandler) {
  const makeNode = (tag = 'div', textContent = '') => {
    const classes = new Set()
    const node = {
      tag,
      textContent,
      className: '',
      value: '',
      hidden: false,
      disabled: false,
      readOnly: false,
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
      reset() { for (const el of Object.values(this.elements)) el.value = '' },
      showModal() { this.open = true },
      close() { this.open = false },
      scrollIntoView() {},
      querySelector(sel) {
        if (sel === '.audit-log') return this.children.find(c => c.className === 'audit-log') || null
        return makeNode('button')
      },
      addEventListener() {},
      setAttribute() {},
      remove() {},
    }
    return node
  }

  const nodes = {
    entry: makeNode('form'),
    filters: makeNode('form'),
    researchFilters: makeNode('form'),
    serviceFilters: makeNode('form'),
    reviewForm: makeNode('form'),
    serviceForm: makeNode('form'),
    editor: makeNode('dialog'),
    reviewDialog: makeNode('dialog'),
    serviceDialog: makeNode('dialog'),
    reviewAuthFields: makeNode('div'),
    researchAwaiting: makeNode('div'),
    researchDeferred: makeNode('div'),
    researchActive: makeNode('div'),
    researchSummary: makeNode('small'),
    serviceList: makeNode('div'),
    serviceSummary: makeNode('small'),
    list: makeNode('div'),
    msg: makeNode('p'),
    error: makeNode('p'),
    reviewError: makeNode('p'),
    serviceError: makeNode('p'),
  }
  for (const k of ['title', 'note', 'why', 'tags', 'ref']) nodes.entry.elements[k] = makeNode('input')
  for (const k of ['decision', 'linkedTickets', 'priority', 'revisitDate', 'ownerAuthId', 'rationale', 'ref']) {
    nodes.reviewForm.elements[k] = makeNode('input')
  }
  for (const k of ['id', 'name', 'url', 'category', 'capabilities', 'freeTierLimits', 'creditCardRequired', 'potentialValue', 'status', 'tickets', 'lastVerified', 'reverifyDays', 'inventoryRef', 'rejectionRationale', 'evidence']) {
    nodes.serviceForm.elements[k] = makeNode('input')
  }
  nodes.serviceFilters.elements.category = makeNode('select')
  nodes.serviceFilters.elements.category.options.push({ value: '', text: 'All categories' })

  const navButtons = ['all', 'tasks', 'research', 'channel', 'closed', 'skills', 'registry', 'services', 'glitch'].map(v => {
    const b = makeNode('button', v)
    b.dataset.view = v
    return b
  })
  const serviceTabButtons = ['unused_leads', 'active', 'overdue', 'adopted', 'dismissed', 'inactive', 'all'].map(v => {
    const b = makeNode('button', v)
    b.dataset.sview = v
    return b
  })

  const win = {}
  win.self = win.top = win
  let promptReply = ''
  let confirmReply = true
  const calls = []
  const ctx = {
    window: win,
    location: { protocol: 'https:', hash: '', pathname: '/lab/', search: '', replace() {} },
    history: { replaceState() {} },
    URLSearchParams,
    crypto: { randomUUID: () => 'uuid-' + Math.random().toString(16).slice(2) },
    Option: function (text, value) { return { text, value } },
    FormData: class {
      constructor(f) {
        return Object.entries(f.elements || {}).map(([k, el]) => [k, el.value])
      }
    },
    document: {
      getElementById: id => (nodes[id] ??= makeNode('div')),
      querySelectorAll: sel => (sel === 'nav button' ? navButtons : sel === '#serviceTabs button' ? serviceTabButtons : []),
      createElement: tag => makeNode(tag),
    },
    prompt: () => promptReply,
    confirm: () => confirmReply,
    fetch: async (_, options) => {
      const body = JSON.parse(options.body)
      calls.push(body)
      const data = await fetchHandler(body)
      return { ok: true, headers: { get: () => 'application/json' }, json: async () => data }
    },
  }
  vm.runInNewContext(
    js + '\nthis.__setUser = u => { me = u; writer = ["owner","writer","delegate"].includes(u.role); reviewer = ["owner","delegate"].includes(u.role) }; this.__view = view; this.__render = render; this.__loadResearch = loadResearch; this.__loadServices = loadServices',
    ctx
  )
  return {
    ctx,
    nodes,
    calls,
    serviceTabButtons,
    setPrompt: v => { promptReply = v },
    setConfirm: v => { confirmReply = v },
  }
}

const sampleResearchQueue = {
  asOf: '2026-12-25T15:00:00Z',
  today: '2026-12-25',
  counts: { total: 3, active: 1, awaitingReview: 1, deferred: 1, overdueRevisit: 1 },
  awaitingReview: [{ id: 281, ts: '2026-12-25T01:43:21Z', actor: 'chatgpt-desk', title: 'Slot engine audit', note: 'Completed PoC', current: 'resolved', latest: 285, bucket: 'awaiting_review' }],
  deferred: [{ id: 237, ts: '2026-12-23T14:13:00Z', actor: 'chatgpt-desk', title: 'Quant Trading Vault', note: 'Deferred', current: 'resolved', latest: 310, bucket: 'deferred', review: { decision: 'wait', rationale: 'Wait for core feeds', revisitDate: '2026-12-20', overdue: true, reviewer: 'owner', reviewedAt: '2026-12-24T00:00:00Z' } }],
  active: [{ id: 289, ts: '2026-12-25T13:05:17Z', actor: 'chatgpt-desk', title: 'Audit 30 market APIs', note: 'In progress', current: 'open', latest: 289, bucket: 'active' }],
}

test('lab/index.html preserves main cache tokens, exposes Open research, Service registry, and delegate ownerAuthId fields', () => {
  assert.ok(html.includes('href="lab.css?v=139"'))
  assert.ok(html.includes('src="lab.js?v=141"'))
  assert.ok(html.includes('data-view="research">Open research</button>'))
  assert.match(html, /data-view="registry">Integrations(?:\s*<span class="badge" id="cnt-registry"><\/span>)?<\/button><button data-view="services">Service registry<\/button>/)
  assert.ok(html.includes('id="researchView"'))
  assert.ok(html.includes('id="servicesView"'))
  assert.ok(html.includes('id="reviewDialog"'))
  assert.ok(html.includes('id="reviewAuthFields"'))
  assert.ok(html.includes('name="ownerAuthId"'))
  assert.ok(html.includes('id="serviceDialog"'))
  assert.ok(html.includes('data-sview="unused_leads"'))
  assert.ok(html.includes('data-sview="dismissed"'))
  assert.ok(html.includes('data-sview="inactive"'))
  assert.match(css, /\.queue-pill\.active/)
  assert.match(css, /\.badge\.danger/)
})

test('Role-specific UI parity with PR #42: reader/commenter/writer cannot trigger final research dispositions; open research cannot be reviewed', async () => {
  for (const role of ['reader', 'commenter', 'writer']) {
    const harness = makeStubHarness(async body => {
      if (body.op === 'research_queue') return sampleResearchQueue
      return { items: [], before: null }
    })
    harness.ctx.__setUser({ name: 'test-' + role, role })

    // Journal render on a resolved research card: never raw Close, and no Implementation review for reader/commenter/writer.
    harness.ctx.__render({ id: 281, ts: '2026-12-25T01:43:21Z', actor: 'chatgpt-desk', kind: 'research', title: 'Slot engine audit', note: 'Done', current: 'resolved', latest: 285 })
    const journalActions = harness.nodes.list.children[0].children.at(-1).children.map(b => b.textContent)
    assert.ok(!journalActions.includes('Close'), `${role} must not see raw Close on research`)
    assert.ok(!journalActions.includes('Implementation review'), `${role} must not see Implementation review`)

    await harness.ctx.__view('research')
    const awaitingActions = harness.nodes.researchAwaiting.children[0].children.at(-1).children.map(b => b.textContent)
    const activeActions = harness.nodes.researchActive.children[0].children.at(-1).children.map(b => b.textContent)
    assert.ok(!awaitingActions.includes('Review decision'), `${role} must not see Review decision`)
    assert.ok(!activeActions.includes('Review decision'), `${role} must not see Review decision on active research`)
    if (role === 'writer') {
      assert.ok(activeActions.includes('Claim'))
      assert.ok(activeActions.includes('Mark research complete'))
    } else {
      assert.ok(!activeActions.includes('Claim'))
    }
  }
})

test('Owner submits direct dispositions on resolved research only (blocked on open); deferred revisit overdue badge renders (#296)', async () => {
  const harness = makeStubHarness(async body => {
    if (body.op === 'research_queue') return sampleResearchQueue
    if (body.op === 'research_review') {
      return { id: 320, parent: body.args.parent, decision: body.args.decision, current: body.args.decision === 'wait' ? 'resolved' : 'closed', latest: 320 }
    }
    return { items: [], before: null }
  })
  harness.ctx.__setUser({ name: 'owner', role: 'owner' })

  // Even for owner, OPEN research in Journal or Open Research view must NOT offer Review decision.
  harness.ctx.__render({ id: 289, ts: '2026-12-25T13:05:17Z', actor: 'chatgpt-desk', kind: 'research', title: 'Audit 30 market APIs', note: 'Active', current: 'open', latest: 289 })
  const openJournalActions = harness.nodes.list.children[0].children.at(-1).children.map(b => b.textContent)
  assert.ok(!openJournalActions.includes('Implementation review'), 'open research cannot be reviewed before resolved')
  assert.ok(!openJournalActions.includes('Close'), 'research must not offer raw Close')

  await harness.ctx.__view('research')
  assert.match(harness.nodes.researchSummary.textContent, /1 awaiting review/)
  assert.match(harness.nodes.researchSummary.textContent, /1 overdue revisit/)
  const activeActions = harness.nodes.researchActive.children[0].children.at(-1).children.map(b => b.textContent)
  assert.ok(!activeActions.includes('Review decision'), 'active research must not show Review decision')

  // Deferred card surfaces revisit date and OVERDUE REVISIT badge.
  const deferredBadges = harness.nodes.researchDeferred.children[0].children[2].children.map(b => b.textContent)
  assert.ok(deferredBadges.some(t => t.includes('WAIT · REVISIT 2026-12-20')))
  assert.ok(deferredBadges.includes('OVERDUE REVISIT'))

  // Owner submits Move Forward directly without ownerAuthId.
  const reviewBtn = harness.nodes.researchAwaiting.children[0].children.at(-1).children.find(b => b.textContent === 'Review decision')
  assert.ok(reviewBtn)
  reviewBtn.onclick()
  assert.equal(harness.nodes.reviewDialog.open, true)
  assert.equal(harness.nodes.reviewAuthFields.hidden, true, 'owner does not need delegate ownerAuthId field')
  harness.nodes.reviewForm.elements.decision.value = 'move_forward'
  harness.nodes.reviewForm.elements.linkedTickets.value = '#305, 306'
  harness.nodes.reviewForm.elements.priority.value = 'high'
  harness.nodes.reviewForm.elements.rationale.value = 'Approved for V1 engine build.'
  await harness.nodes.reviewForm.onsubmit({ preventDefault() {} })
  const revCall = harness.calls.find(c => c.op === 'research_review')
  assert.ok(revCall)
  assert.deepEqual(revCall.args.linkedTickets, [305, 306])
  assert.equal(revCall.args.priority, 'high')
  assert.equal(revCall.args.decision, 'move_forward')
  assert.equal(revCall.args.ownerAuthId, undefined)
})

test('Delegate review UI requires verifiable ownerAuthId (rejects missing auth / directed-only) and sends ownerAuthId when provided', async () => {
  const harness = makeStubHarness(async body => {
    if (body.op === 'research_queue') return sampleResearchQueue
    if (body.op === 'research_review') {
      return { id: 325, parent: body.args.parent, decision: body.args.decision, ownerAuthId: body.args.ownerAuthId, current: 'resolved', latest: 325 }
    }
    return { items: [], before: null }
  })
  harness.ctx.__setUser({ name: 'oauth:chatgpt', role: 'delegate' })

  await harness.ctx.__view('research')
  const reviewBtn = harness.nodes.researchAwaiting.children[0].children.at(-1).children.find(b => b.textContent === 'Review decision')
  assert.ok(reviewBtn)
  reviewBtn.onclick()
  assert.equal(harness.nodes.reviewAuthFields.hidden, false, 'delegate must see ownerAuthId input')

  // Attempting submit without ownerAuthId fails client-side before sending.
  harness.nodes.reviewForm.elements.decision.value = 'wait'
  harness.nodes.reviewForm.elements.revisitDate.value = '2027-01-15'
  harness.nodes.reviewForm.elements.rationale.value = 'Owner directed wait until after Q1.'
  harness.nodes.reviewForm.elements.ownerAuthId.value = ''
  await harness.nodes.reviewForm.onsubmit({ preventDefault() {} })
  assert.equal(harness.calls.filter(c => c.op === 'research_review').length, 0)
  assert.match(harness.nodes.reviewError.textContent, /ownerAuthId/i)

  // Providing verifiable ownerAuthId sends exact payload to research_review.
  harness.nodes.reviewForm.elements.ownerAuthId.value = 'ra_verified_token_123'
  await harness.nodes.reviewForm.onsubmit({ preventDefault() {} })
  const revCall = harness.calls.find(c => c.op === 'research_review')
  assert.ok(revCall)
  assert.equal(revCall.args.decision, 'wait')
  assert.equal(revCall.args.revisitDate, '2027-01-15')
  assert.equal(revCall.args.ownerAuthId, 'ra_verified_token_123')
})

test('Service Registry UI enforces role parity (read-only for reader/commenter; dismiss, restore, retire, deterioration, and audit history for writers)', async () => {
  const sampleServices = {
    asOf: '2026-12-25T15:00:00Z',
    today: '2026-12-25',
    total: 3,
    next: null,
    counts: { all: 23, unusedLeads: 19, adopted: 1, overdue: 1, deteriorated: 0, dismissed: 1, inactive: 1 },
    categories: ['data-feed', 'inference'],
    items: [
      {
        id: 'freeai', name: 'FreeAI.com', url: 'https://www.freeai.com/', category: 'inference',
        capabilities: 'OpenAI-compatible inference', freeTierLimits: 'Unverified', creditCardRequired: 'unknown',
        potentialValue: 'Fallback LLM', status: 'candidate', rejectionRationale: null, inventoryRef: null,
        tickets: [239], lastVerified: '2026-12-23', reverifyDays: 60, ageDays: 2, reverifyBy: '2027-02-21',
        overdue: false, deteriorationFlag: false, dismissed: false, updatedBy: 'migration', updatedAt: '2026-12-23T21:17:21Z',
      },
      {
        id: 'val-town', name: 'Val Town', url: 'https://www.val.town/', category: 'compute-storage',
        capabilities: 'Hosted JS cron', freeTierLimits: 'Unverified', creditCardRequired: 'unknown',
        potentialValue: 'Prototyping', status: 'candidate', rejectionRationale: null, inventoryRef: null,
        tickets: [240], lastVerified: '2026-12-23', reverifyDays: 90, ageDays: 2, reverifyBy: '2027-03-23',
        overdue: false, deteriorationFlag: false, dismissed: true, dismissedBy: 'gemini-steve_4',
        dismissedAt: '2026-12-25T12:00:00Z', dismissReason: 'Redundant with Workers',
        updatedBy: 'gemini-steve_4', updatedAt: '2026-12-25T12:00:00Z',
      },
      {
        id: 'sec-edgar', name: 'SEC EDGAR API', url: 'https://www.sec.gov/edgar/sec-api-documentation', category: 'data-feed',
        capabilities: 'SEC filings', freeTierLimits: '10 req/sec', creditCardRequired: 'no',
        potentialValue: 'Company filings', status: 'adopted', rejectionRationale: null, inventoryRef: 'SEC EDGAR',
        tickets: [240], lastVerified: '2026-12-23', reverifyDays: 180, ageDays: 2, reverifyBy: '2027-06-21',
        overdue: false, deteriorationFlag: false, dismissed: false, updatedBy: 'migration', updatedAt: '2026-12-23T21:17:21Z',
      },
    ],
  }

  // Reader & commenter see Audit history only (no write/dismiss/retire/deterioration buttons).
  for (const role of ['reader', 'commenter']) {
    const roHarness = makeStubHarness(async body => {
      if (body.op === 'service_search' && body.args.id) {
        return { service: sampleServices.items[0], audit: [{ ts: '2026-12-25T12:00:00Z', actor: 'migration', action: 'seed', summary: 'Seeded from PR #36' }] }
      }
      return sampleServices
    })
    roHarness.ctx.__setUser({ name: 'test-' + role, role })
    await roHarness.ctx.__view('services')
    const labels = roHarness.nodes.serviceList.children[0].children.at(-1).children.map(b => b.textContent)
    assert.ok(labels.includes('Audit history'))
    for (const forbidden of ['Edit / Re-verify', 'Dismiss', 'Restore lead', 'Retire', 'Flag deterioration']) {
      assert.ok(!labels.includes(forbidden), `${role} must not see ${forbidden}`)
    }
  }

  // Writer supports dismiss, restore, retire, adopted deterioration flagging, and audit history inspection.
  const harness = makeStubHarness(async body => {
    if (body.op === 'service_search' && body.args.id) {
      return {
        service: sampleServices.items[1],
        audit: [
          { ts: '2026-12-23T21:17:21Z', actor: 'migration', action: 'seed', summary: 'Seeded from PR #36' },
          { ts: '2026-12-25T12:00:00Z', actor: 'gemini-steve_4', action: 'dismiss', summary: 'Redundant with Workers' },
        ],
      }
    }
    if (body.op === 'service_search') return sampleServices
    if (body.op === 'service_dismiss') {
      return { action: body.args.action, auditId: 10, service: { id: body.args.id, name: body.args.id, dismissed: body.args.action === 'dismiss' } }
    }
    if (body.op === 'service_upsert') {
      return { action: body.args.status === 'retired' ? 'retired' : 'flagged_deterioration', auditId: 11, service: { id: body.args.id, name: body.args.id, status: body.args.status || 'adopted', deteriorationFlag: !!body.args.deteriorationFlag } }
    }
    return {}
  })
  harness.ctx.__setUser({ name: 'gemini-steve_4', role: 'writer' })

  await harness.ctx.__view('services')
  assert.equal(harness.nodes.serviceList.children.length, 3)
  assert.equal(harness.serviceTabButtons.find(b => b.dataset.sview === 'unused_leads').textContent, 'Unused Leads (19)')

  // Dismiss candidate lead.
  const freeaiActions = harness.nodes.serviceList.children[0].children.at(-1).children
  harness.setPrompt('Out of scope for Q1')
  await freeaiActions.find(b => b.textContent === 'Dismiss').onclick()
  assert.ok(harness.calls.some(c => c.op === 'service_dismiss' && c.args.id === 'freeai' && c.args.action === 'dismiss'))

  // Retire candidate lead preserves record (calls service_upsert status:'retired').
  harness.setPrompt('Provider sunset free tier in Q1 verification')
  await freeaiActions.find(b => b.textContent === 'Retire').onclick()
  assert.ok(harness.calls.some(c => c.op === 'service_upsert' && c.args.id === 'freeai' && c.args.status === 'retired'))

  // Restore dismissed lead & verify audit trail loads.
  const valCard = harness.nodes.serviceList.children[1]
  const valActions = valCard.children.at(-1).children
  await valActions.find(b => b.textContent === 'Audit history').onclick()
  const auditBox = valCard.children.find(c => c.className === 'audit-log')
  assert.ok(auditBox, 'audit trail should render on click')
  assert.equal(auditBox.children.length, 3, 'header + 2 audit events retained')
  harness.setPrompt('Re-evaluating for scheduled prototyping')
  await valActions.find(b => b.textContent === 'Restore lead').onclick()
  assert.ok(harness.calls.some(c => c.op === 'service_dismiss' && c.args.id === 'val-town' && c.args.action === 'restore'))

  // Adopted service has NO Dismiss button, HAS Flag deterioration button.
  const secActions = harness.nodes.serviceList.children[2].children.at(-1).children
  assert.ok(!secActions.some(b => b.textContent === 'Dismiss'))
  harness.setPrompt('Frequent 429 rate limiting observed across filings endpoint')
  await secActions.find(b => b.textContent === 'Flag deterioration').onclick()
  assert.ok(harness.calls.some(c => c.op === 'service_upsert' && c.args.id === 'sec-edgar' && c.args.deteriorationFlag === true))
})

test('onboarding docs (AGENTS.md, LAB.md, lab/LAB.md, lab/guide.html) align with #42 MCP v1.2.0 contract, role counts, snapshot vs D1, and Worker-first order', () => {
  const agents = read('AGENTS.md')
  const labMd = read('LAB.md')
  const labCopy = read('lab/LAB.md')
  const guide = read('lab/guide.html')

  assert.equal(labMd, labCopy, 'lab/LAB.md must match LAB.md byte for byte')
  for (const term of ['lab_research_queue', 'lab_research_authorize', 'lab_research_review', 'ownerAuthId', 'lab_service_search', 'lab_service_upsert', 'lab_service_dismiss', 'move_forward', 'Worker-first']) {
    assert.ok(agents.includes(term), 'AGENTS.md missing ' + term)
    assert.ok(labMd.includes(term), 'LAB.md missing ' + term)
    assert.ok(guide.includes(term), 'lab/guide.html missing ' + term)
  }
  for (const contractTerm of ['serverInfo: {"name":"rblvnt-lab","version":"1.2.0"}', '15 owner, 14 delegate, 13 writer, 10 commenter, 7 reader']) {
    assert.ok(labMd.includes(contractTerm), 'LAB.md missing ' + contractTerm)
    assert.ok(guide.includes(contractTerm), 'lab/guide.html missing ' + contractTerm)
  }
  assert.doesNotMatch(guide, /<script\b|\s(?:on\w+|style)\s*=|javascript:/i)
})
