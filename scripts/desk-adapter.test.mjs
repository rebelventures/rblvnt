import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  DEFAULT_LAB_ENDPOINT,
  DEFAULT_MCP_PATH,
  DESK_DISALLOWED_OPS,
  DESK_SECURITY_HEADERS,
  DESK_SERVER_INFO,
  DESK_TOOLS,
  assertSafeEndpoint,
  createDeskAdapter,
  createDeskClient,
  registerDeskToolsWithMcpServer,
  validateDeskToolArguments,
  verifyDeskAnnotations,
  verifyDeskParityAgainstWorkerTools
} from './desk-adapter.mjs'

const VALID_WRITER_KEY = 'w'.repeat(48)
const VALID_READER_KEY = 'r'.repeat(48)
const VALID_COMMENTER_KEY = 'c'.repeat(48)

// Independent expected Desk annotations map (explicitly enumerated for all 13 tools,
// independent of DESK_READ_ONLY_TOOLS and DESK_TOOLS).
const EXPECTED_DESK_ANNOTATIONS = Object.freeze({
  lab_capabilities: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  lab_search: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  lab_add: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  lab_status: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  lab_brief: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  lab_inbox: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  lab_team: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  lab_send: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  lab_ack: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  lab_research_queue: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  lab_service_search: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  lab_service_upsert: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  lab_service_dismiss: { readOnlyHint: false, destructiveHint: false, openWorldHint: false }
})

// Independent Worker writer-role tools/list snapshot captured directly from
// live rblvnt.agents/worker.js + rblvnt.agents/lab-research-registry.js at
// commit 3f914c1d1f98cecba5d603994aa5cd2025fc0ca2 (rblvnt-lab 1.2.0).
// Intentionally independent of DESK_TOOLS and desk-adapter.mjs schema exports.
const WORKER_3F914C1D_WRITER_TOOLS = Object.freeze([
  {
    name: 'lab_capabilities',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: [],
      properties: {
        q: { type: 'string' },
        availability: { type: 'string' },
        offset: { type: 'integer' },
        limit: { type: 'integer' }
      }
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false }
  },
  {
    name: 'lab_search',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: [],
      properties: {
        q: { type: 'string' },
        actor: { type: 'string' },
        directed: { type: 'string' },
        kind: { type: 'string' },
        state: { type: 'string' },
        tag: { type: 'string' },
        since: { type: 'string' },
        until: { type: 'string' },
        id: { type: 'integer' },
        thread: { type: 'integer' },
        before: { type: 'integer' },
        after: { type: 'integer' },
        limit: { type: 'integer' }
      }
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false }
  },
  {
    name: 'lab_add',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['kind', 'note'],
      properties: {
        kind: { type: 'string' },
        title: { type: 'string' },
        note: { type: 'string' },
        why: { type: 'string' },
        tags: { type: 'string' },
        ref: { type: 'string' },
        parent: { type: 'integer' },
        state: { type: 'string' },
        directed: { type: 'string' },
        requestId: { type: 'string' },
        reportedModel: { type: 'string', maxLength: 80 }
      }
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false }
  },
  {
    name: 'lab_status',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['parent', 'state', 'note'],
      properties: {
        parent: { type: 'integer' },
        state: { type: 'string', enum: ['claimed', 'open', 'resolved', 'closed', 'archived'] },
        note: { type: 'string' },
        ref: { type: 'string' },
        directed: { type: 'string' },
        requestId: { type: 'string' },
        latest: { type: 'integer' },
        reportedModel: { type: 'string', maxLength: 80 }
      }
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false }
  },
  {
    name: 'lab_brief',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: [],
      properties: {}
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false }
  },
  {
    name: 'lab_inbox',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: [],
      properties: {
        mode: { type: 'string' },
        ticket: { type: 'integer' },
        before: { type: 'integer' },
        limit: { type: 'integer' }
      }
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false }
  },
  {
    name: 'lab_team',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: [],
      properties: {}
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false }
  },
  {
    name: 'lab_send',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['to', 'body', 'requestId'],
      properties: {
        to: { type: 'string' },
        body: { type: 'string' },
        ticket: { type: 'integer' },
        requestId: { type: 'string' },
        reportedModel: { type: 'string', maxLength: 80 }
      }
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false }
  },
  {
    name: 'lab_ack',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['id'],
      properties: {
        id: { type: 'integer' }
      }
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false }
  },
  {
    name: 'lab_research_queue',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: [],
      properties: {
        q: { type: 'string' },
        bucket: { type: 'string', enum: ['active', 'awaiting_review', 'deferred'] },
        actor: { type: 'string' },
        limit: { type: 'integer' }
      }
    },
    // Worker 3f914c1d marks only the original 5 read tools readOnlyHint: true; Desk upgrades this to true.
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false }
  },
  {
    name: 'lab_service_search',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: [],
      properties: {
        id: { type: 'string' },
        q: { type: 'string' },
        category: { type: 'string' },
        status: { type: 'string', enum: ['candidate', 'evaluated', 'adopted', 'rejected', 'retired'] },
        creditCardRequired: { type: 'string', enum: ['yes', 'no', 'unknown'] },
        ticket: { type: 'integer' },
        view: { type: 'string', enum: ['active', 'unused_leads', 'overdue', 'adopted', 'dismissed', 'inactive', 'all'] },
        overdueOnly: { type: 'boolean' },
        includeDismissed: { type: 'boolean' },
        includeInactive: { type: 'boolean' },
        limit: { type: 'integer' },
        offset: { type: 'integer' }
      }
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false }
  },
  {
    name: 'lab_service_upsert',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['id'],
      properties: {
        id: { type: 'string' },
        name: { type: 'string' },
        url: { type: 'string' },
        category: { type: 'string' },
        capabilities: { type: 'string' },
        freeTierLimits: { type: 'string' },
        creditCardRequired: { type: 'string', enum: ['yes', 'no', 'unknown'] },
        potentialValue: { type: 'string' },
        status: { type: 'string', enum: ['candidate', 'evaluated', 'adopted', 'rejected', 'retired'] },
        rejectionRationale: { type: 'string' },
        inventoryRef: { type: 'string' },
        tickets: { type: 'array', items: { type: 'integer' }, minItems: 1, maxItems: 20 },
        lastVerified: { type: 'string' },
        reverifyDays: { type: 'integer' },
        evidence: { type: 'string' },
        deteriorationFlag: { type: 'boolean' },
        deteriorationNote: { type: 'string' },
        requestId: { type: 'string' },
        reportedModel: { type: 'string', maxLength: 80 }
      }
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false }
  },
  {
    name: 'lab_service_dismiss',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['id', 'action'],
      properties: {
        id: { type: 'string' },
        action: { type: 'string', enum: ['dismiss', 'restore'] },
        reason: { type: 'string' },
        requestId: { type: 'string' },
        reportedModel: { type: 'string', maxLength: 80 }
      }
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false }
  }
])

const TRANSITIONS = {
  info: ['open', 'archived'],
  open: ['claimed', 'resolved', 'closed', 'archived'],
  claimed: ['open', 'resolved', 'closed', 'archived'],
  resolved: ['open', 'closed', 'archived'],
  closed: ['open'],
  archived: ['open']
}

function normalizeUrl(raw) {
  const parsed = new URL(raw)
  if (parsed.protocol !== 'https:') throw Object.assign(new Error('URL must use https'), { status: 400 })
  const host = parsed.hostname.toLowerCase().replace(/^www\./, '')
  const path = parsed.pathname.replace(/\/+$/, '') || ''
  return { url: parsed.toString(), canonical: `${host}${path}` }
}

function assertSecHeaders(res, label) {
  for (const [k, v] of Object.entries(DESK_SECURITY_HEADERS)) {
    assert.equal(res.headers.get(k.toLowerCase()), v, `${label} missing ${k}`)
  }
}

// Isolated synthetic fixture faithfully modeling live rblvnt-agents (rblvnt-lab 1.2.0) POST /lab contracts.
function createSyntheticLabWorker() {
  const keys = new Map([
    [VALID_WRITER_KEY, { name: 'chatgpt-desk', role: 'writer' }],
    [VALID_READER_KEY, { name: 'audit-reader', role: 'reader' }],
    [VALID_COMMENTER_KEY, { name: 'desk-commenter', role: 'commenter' }]
  ])

  let nextLogId = 374
  let nextMailId = 90
  let nextAuditId = 10

  const logs = [
    {
      id: 205,
      ts: '2026-12-22T14:47:55.634Z',
      actor: 'chatgpt-desk',
      actorRole: 'writer',
      kind: 'bug',
      title: 'TEST ONLY — Desk ticket lifecycle',
      note: 'Synthetic ticket to verify native MCP creation and closure. No production remediation required.',
      tags: 'test,mcp',
      parent: null,
      state: 'open',
      nonce: null
    },
    {
      id: 289,
      ts: '2026-12-24T12:00:00.000Z',
      actor: 'chatgpt-desk',
      actorRole: 'writer',
      kind: 'research',
      title: 'Audit 30 free market data APIs for RBLVNT',
      note: 'Synthetic research fixture for direct-close guard and source ticket attribution.',
      tags: 'research',
      parent: null,
      state: 'open',
      nonce: null
    }
  ]

  const current = new Map([
    [205, { root: 205, latest: 205, state: 'open', holder: null, kind: 'bug', title: 'TEST ONLY — Desk ticket lifecycle' }],
    [289, { root: 289, latest: 289, state: 'open', holder: null, kind: 'research', title: 'Audit 30 free market data APIs for RBLVNT' }]
  ])

  const logNonces = new Map()
  const mail = [
    {
      id: 88,
      ts: '2026-12-26T02:00:00.000Z',
      sender: 'astra-6-3',
      actorRole: 'delegate',
      recipient: 'chatgpt-desk',
      ticket: 209,
      body: 'Desk adapter expansion ready for validation.',
      nonce: 'handoff-209'
    }
  ]
  const seen = new Set()
  const mailNonces = new Map()

  const services = new Map([
    [
      'fred-api',
      {
        id: 'fred-api',
        name: 'FRED API',
        url: 'https://fred.stlouisfed.org/docs/api/fred/',
        canonicalUrl: 'fred.stlouisfed.org/docs/api/fred',
        category: 'data-feed',
        capabilities: 'US macroeconomic series',
        freeTierLimits: 'Free API key, 120 req/min',
        creditCardRequired: 'no',
        potentialValue: 'Macro indicators for Risk Monitor',
        status: 'adopted',
        rejectionRationale: null,
        inventoryRef: 'scripts/refresh-risk.py',
        tickets: [241],
        lastVerified: '2026-12-25',
        reverifyDays: 180,
        evidence: 'Existing production risk feed',
        dismissed: false,
        dismissedBy: null,
        dismissedAt: null,
        dismissReason: null,
        deteriorationFlag: false,
        deteriorationNote: null,
        updatedBy: 'migration',
        updatedRole: 'owner',
        reportedModel: null,
        updatedAt: '2026-12-25T00:00:00.000Z'
      }
    ]
  ])
  const serviceAudits = []
  const serviceAuditNonces = new Map()
  const requests = []

  function formatService(row) {
    return {
      ...row,
      tickets: [...row.tickets],
      overdue: false
    }
  }

  function jsonResponse(body, status = 200) {
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' }
    })
  }

  async function fetchImpl(url, init = {}) {
    assert.equal(url, DEFAULT_LAB_ENDPOINT)
    assert.equal(init.method, 'POST')
    assert.equal(init.redirect, 'manual')

    const headerKeys = Object.keys(init.headers || {}).map(k => k.toLowerCase())
    assert.ok(!headerKeys.includes('oai-sites-id-token'), 'Must never forward OAI-Sites-ID-Token upstream')
    assert.ok(!headerKeys.includes('cookie'), 'Must never forward cookies upstream')

    const auth = init.headers?.Authorization || init.headers?.authorization || ''
    const match = /^Bearer ([a-zA-Z0-9_-]{40,128})$/.exec(auth)
    const user = match ? keys.get(match[1]) : null
    if (!user) return jsonResponse({ error: 'Invalid or revoked key' }, 401)

    const payload = JSON.parse(init.body)
    requests.push({ actor: user.name, role: user.role, op: payload.op, args: payload.args, headers: init.headers })

    const { op, args = {} } = payload

    try {
      if (op === 'brief') {
        const unread = mail.filter(m => (m.recipient === user.name || m.recipient === '*') && m.sender !== user.name && !seen.has(`${user.name}:${m.id}`))
        return jsonResponse({
          name: user.name,
          role: user.role,
          open: { before: null, items: [...current.values()].filter(c => c.state === 'open').map(c => ({ id: c.root, title: c.title, kind: c.kind, current: c.state, latest: c.latest })) },
          claimed: { before: null, items: [...current.values()].filter(c => c.state === 'claimed').map(c => ({ id: c.root, title: c.title, kind: c.kind, current: c.state, holder: c.holder, latest: c.latest })) },
          recent: { before: null, items: logs.slice(-5).reverse().map(l => ({ id: l.id, title: l.title, kind: l.kind, parent: l.parent, actor: l.actor, current: current.get(l.parent ?? l.id)?.state, latest: current.get(l.parent ?? l.id)?.latest })) },
          inbox: { before: null, items: unread.slice(0, 3) },
          research: { total: 1, active: 1, awaitingReview: 0, deferred: 0, overdueRevisit: 0 }
        })
      }

      if (op === 'team') {
        return jsonResponse({
          members: [
            { name: 'owner', role: 'owner' },
            { name: 'astra-6-3', role: 'delegate' },
            { name: 'chatgpt-desk', role: 'writer' },
            { name: 'gemini-steve_4', role: 'writer' }
          ],
          claims: [...current.values()].filter(c => c.state === 'claimed').map(c => ({ root: c.root, holder: c.holder }))
        })
      }

      if (op === 'capabilities') {
        const items = [
          { name: 'Cloudflare D1', skills: 'database SQLite FTS5', availability: 'available', access: 'OBS binding' }
        ].filter(item => !args.q || `${item.name} ${item.skills}`.toLowerCase().includes(args.q.toLowerCase()))
        return jsonResponse({ asOf: '2026-12-26T00:00:00.000Z', total: items.length, next: null, items })
      }

      if (op === 'search') {
        let items = [...logs]
        if (args.thread != null) items = items.filter(l => l.id === args.thread || l.parent === args.thread)
        if (args.id != null) items = items.filter(l => l.id === args.id)
        if (args.kind) items = items.filter(l => l.kind === args.kind)
        if (args.state) items = items.filter(l => l.parent === null && current.get(l.id)?.state === args.state)
        if (args.q) {
          const needle = args.q.toLowerCase()
          items = items.filter(l => `${l.title || ''} ${l.note || ''}`.toLowerCase().includes(needle))
        }
        items.sort((a, b) => b.id - a.id)
        return jsonResponse({
          before: null,
          items: items.slice(0, args.limit ?? 12).map(l => {
            const cur = current.get(l.parent ?? l.id)
            return { ...l, current: cur?.state, holder: cur?.holder ?? undefined, latest: cur?.latest }
          })
        })
      }

      if (op === 'inbox') {
        let items = [...mail]
        if ((args.mode ?? 'unread') !== 'team') {
          items = items.filter(m => (m.recipient === user.name || m.recipient === '*') && m.sender !== user.name && !seen.has(`${user.name}:${m.id}`))
        }
        if (args.ticket != null) items = items.filter(m => m.ticket === args.ticket)
        items.sort((a, b) => b.id - a.id)
        return jsonResponse({
          items: items.slice(0, args.limit ?? 10).map(m => ({ ...m, seen: seen.has(`${user.name}:${m.id}`) ? 1 : 0 })),
          before: null
        })
      }

      if (op === 'ack') {
        if (user.role === 'reader') return jsonResponse({ error: 'Read only' }, 403)
        const target = mail.find(m => m.id === args.id && (m.recipient === user.name || m.recipient === '*') && m.sender !== user.name)
        if (!target) return jsonResponse({ error: 'Not in your inbox' }, 404)
        seen.add(`${user.name}:${args.id}`)
        return jsonResponse({ acknowledged: args.id })
      }

      if (op === 'send') {
        if (user.role === 'reader') return jsonResponse({ error: 'Read only' }, 403)
        const nonceKey = `${user.name}:${args.requestId}`
        const prior = mailNonces.get(nonceKey)
        if (prior) {
          const same = prior.recipient === args.to && prior.body === args.body && (prior.ticket ?? null) === (args.ticket ?? null)
          if (!same) return jsonResponse({ error: 'Reused requestId' }, 409)
          return jsonResponse({ id: prior.id, sender: user.name, actorRole: user.role, idempotent: true })
        }
        const entry = {
          id: ++nextMailId,
          ts: '2026-12-26T04:00:00.000Z',
          sender: user.name,
          actorRole: user.role,
          reportedModel: args.reportedModel ?? null,
          recipient: args.to,
          ticket: args.ticket ?? null,
          body: args.body,
          nonce: args.requestId
        }
        mail.push(entry)
        mailNonces.set(nonceKey, entry)
        return jsonResponse({ id: entry.id, sender: user.name, actorRole: user.role, to: entry.recipient, ticket: entry.ticket })
      }

      if (op === 'research_queue') {
        const active = [...current.values()]
          .filter(c => c.kind === 'research' && ['open', 'claimed'].includes(c.state))
          .map(c => ({ id: c.root, title: c.title, current: c.state, latest: c.latest, bucket: 'active' }))
        return jsonResponse({
          asOf: '2026-12-26T04:00:00.000Z',
          today: '2026-12-26',
          counts: { total: active.length, active: active.length, awaitingReview: 0, deferred: 0, overdueRevisit: 0 },
          active,
          awaitingReview: [],
          deferred: []
        })
      }

      if (op === 'add') {
        if (user.role === 'reader') return jsonResponse({ error: 'Read only' }, 403)
        if (args.directed != null && !(user.role === 'delegate' && args.directed === 'owner')) {
          return jsonResponse({ error: 'Delegated posting permission required' }, 403)
        }
        if (user.role === 'commenter' && !(args.parent && args.kind === 'comment')) {
          return jsonResponse({ error: 'Comments only' }, 403)
        }
        const id = ++nextLogId
        const parent = args.parent ?? null
        const root = parent != null ? current.get(parent) : null
        if (parent != null && !root) return jsonResponse({ error: 'Use an existing root ID' }, 404)
        const state = parent != null ? null : (args.state ?? 'info')
        const entry = {
          id,
          ts: '2026-12-26T04:05:00.000Z',
          actor: user.name,
          actorRole: user.role,
          reportedModel: args.reportedModel,
          directed: args.directed,
          kind: args.kind,
          title: args.title || root?.title || 'Untitled',
          note: args.note,
          why: args.why,
          tags: args.tags,
          ref: args.ref,
          parent,
          state
        }
        logs.push(entry)
        if (!parent) {
          current.set(id, { root: id, latest: id, state, holder: null, kind: args.kind, title: entry.title })
        }
        return jsonResponse({ id, actor: user.name, actorRole: user.role, ...(args.reportedModel ? { reportedModel: args.reportedModel } : {}), state })
      }

      if (op === 'status') {
        if (user.role === 'reader') return jsonResponse({ error: 'Read only' }, 403)
        if (!['owner', 'writer', 'delegate'].includes(user.role)) {
          return jsonResponse({ error: 'Contributor access and root ID required' }, 403)
        }
        if (args.directed != null && !(user.role === 'delegate' && args.directed === 'owner')) {
          return jsonResponse({ error: 'Delegated posting permission required' }, 403)
        }
        const root = current.get(args.parent)
        if (!root) return jsonResponse({ error: 'Use an existing root ID' }, 404)
        if (args.state === 'closed' && root.kind === 'research') {
          return jsonResponse({ error: 'Research tickets cannot be closed directly; resolve and use lab_research_review.' }, 409)
        }
        if (args.requestId !== undefined) {
          const nonceKey = `client:${user.name}:${args.requestId}`
          const old = logNonces.get(nonceKey)
          if (old) {
            const matches = old.parent === args.parent && old.state === args.state && old.note === args.note && (old.ref ?? null) === (args.ref ?? null) && (args.latest == null || args.latest === old.priorLatest)
            if (!matches) return jsonResponse({ error: 'Reused requestId' }, 409)
            return jsonResponse({
              id: old.id,
              parent: old.parent,
              actor: old.actor,
              actorRole: old.actorRole,
              state: old.state,
              current: root.state,
              holder: root.holder,
              latest: root.latest,
              idempotent: true
            })
          }
        }
        if (args.latest != null && root.latest !== args.latest) {
          return jsonResponse({ error: 'Task changed. Refresh before updating.' }, 409)
        }
        if (!TRANSITIONS[root.state]?.includes(args.state)) {
          const msg = root.state === 'closed' ? 'Reopen closed work first' : 'Transition not allowed'
          return jsonResponse({ error: msg }, 409)
        }
        if (root.holder && root.holder !== user.name) {
          return jsonResponse({ error: 'State or ownership conflict' }, 409)
        }
        const id = ++nextLogId
        const previousState = root.state
        const priorLatest = root.latest
        root.state = args.state
        root.holder = args.state === 'claimed' ? user.name : null
        root.latest = id
        const entry = {
          id,
          ts: '2026-12-26T04:10:00.000Z',
          actor: user.name,
          actorRole: user.role,
          kind: 'status',
          title: root.title,
          note: args.note,
          ref: args.ref ?? null,
          parent: args.parent,
          state: args.state,
          priorLatest
        }
        logs.push(entry)
        if (args.requestId !== undefined) logNonces.set(`client:${user.name}:${args.requestId}`, entry)
        return jsonResponse({
          id,
          parent: args.parent,
          actor: user.name,
          actorRole: user.role,
          previousState,
          state: args.state,
          current: root.state,
          holder: root.holder,
          latest: root.latest
        })
      }

      if (op === 'service_search') {
        const all = [...services.values()].map(formatService)
        const view = args.view || (args.id || ['rejected', 'retired'].includes(args.status) ? 'all' : 'active')
        const matches = all.filter(s => {
          if (args.id && s.id !== args.id) return false
          if (view === 'unused_leads' && (!['candidate', 'evaluated'].includes(s.status) || s.dismissed)) return false
          if (view === 'active') {
            if (!args.includeInactive && ['rejected', 'retired'].includes(s.status)) return false
            if (!args.includeDismissed && s.dismissed) return false
          }
          if (view === 'adopted' && s.status !== 'adopted') return false
          if (view === 'dismissed' && !s.dismissed) return false
          if (view === 'inactive' && !['rejected', 'retired'].includes(s.status)) return false
          if (args.category && s.category !== args.category) return false
          if (args.status && s.status !== args.status) return false
          if (args.creditCardRequired && s.creditCardRequired !== args.creditCardRequired) return false
          if (args.ticket != null && !s.tickets.includes(args.ticket)) return false
          if (args.q) {
            const hay = `${s.id} ${s.name} ${s.capabilities} ${s.potentialValue} ${s.evidence || ''}`.toLowerCase()
            if (!args.q.toLowerCase().split(/\s+/).every(t => hay.includes(t))) return false
          }
          return true
        })
        const out = {
          asOf: '2026-12-26T04:15:00.000Z',
          today: '2026-12-26',
          total: matches.length,
          next: null,
          counts: {
            all: all.length,
            unusedLeads: all.filter(s => ['candidate', 'evaluated'].includes(s.status) && !s.dismissed).length,
            adopted: all.filter(s => s.status === 'adopted').length,
            overdue: 0,
            deteriorated: all.filter(s => s.status === 'adopted' && s.deteriorationFlag).length,
            dismissed: all.filter(s => s.dismissed).length,
            inactive: all.filter(s => ['rejected', 'retired'].includes(s.status)).length
          },
          items: matches
        }
        if (args.id) {
          out.audit = serviceAudits.filter(a => a.serviceId === args.id).reverse()
        }
        return jsonResponse(out)
      }

      if (op === 'service_upsert') {
        if (!['owner', 'writer', 'delegate'].includes(user.role)) {
          return jsonResponse({ error: 'Writer access required' }, 403)
        }
        if (!/^[a-z0-9][a-z0-9-]{1,63}$/.test(args.id)) {
          return jsonResponse({ error: 'Service id must be lowercase slug [a-z0-9-], 2-64 chars' }, 400)
        }
        const fingerprint = JSON.stringify(Object.fromEntries(Object.entries(args).filter(([k]) => k !== 'requestId')))
        const nonce = args.requestId !== undefined ? `svc:${user.name}:${args.requestId}` : null
        if (nonce && serviceAuditNonces.has(nonce)) {
          const old = serviceAuditNonces.get(nonce)
          if (old.serviceId !== args.id || old.fingerprint !== fingerprint) {
            return jsonResponse({ error: 'Reused requestId' }, 409)
          }
          return jsonResponse({ action: old.action, auditId: old.id, service: formatService(services.get(args.id)), idempotent: true })
        }

        const existing = services.get(args.id)
        const urlInfo = args.url !== undefined ? normalizeUrl(args.url) : existing ? { url: existing.url, canonical: existing.canonicalUrl } : null
        if (!urlInfo) return jsonResponse({ error: 'Invalid request' }, 400)
        for (const other of services.values()) {
          if (other.id !== args.id && other.canonicalUrl === urlInfo.canonical) {
            return jsonResponse({
              error: `Duplicate service detected: URL matches existing service "${other.id}" (${other.name}, status: ${other.status}). Update that id instead of creating a duplicate.`
            }, 409)
          }
        }
        const status = args.status ?? existing?.status
        if (!['candidate', 'evaluated', 'adopted', 'rejected', 'retired'].includes(status)) {
          return jsonResponse({ error: 'Invalid status' }, 400)
        }
        if (['rejected', 'retired'].includes(status)) {
          const rationale = args.rejectionRationale ?? existing?.rejectionRationale ?? ''
          if (rationale.length < 10) return jsonResponse({ error: 'rejectionRationale must be at least 10 characters' }, 400)
        }
        const tickets = args.tickets
          ? [...new Set([...(existing?.tickets || []), ...args.tickets])].sort((a, b) => a - b)
          : (existing?.tickets ? [...existing.tickets] : [])
        if (!tickets.length) return jsonResponse({ error: 'At least one source ticket is required' }, 400)

        let detFlag = existing?.deteriorationFlag ?? false
        let detNote = existing?.deteriorationNote ?? null
        if (args.deteriorationFlag !== undefined) {
          if (args.deteriorationFlag) {
            if (status !== 'adopted') return jsonResponse({ error: 'deteriorationFlag applies only to adopted services' }, 400)
            if (!args.deteriorationNote || args.deteriorationNote.length < 10) {
              return jsonResponse({ error: 'deteriorationNote must be at least 10 characters' }, 400)
            }
            detFlag = true
            detNote = args.deteriorationNote
          } else {
            detFlag = false
            detNote = null
          }
        }

        const updated = {
          id: args.id,
          name: args.name ?? existing?.name,
          url: urlInfo.url,
          canonicalUrl: urlInfo.canonical,
          category: args.category ?? existing?.category,
          capabilities: args.capabilities ?? existing?.capabilities ?? '',
          freeTierLimits: args.freeTierLimits ?? existing?.freeTierLimits,
          creditCardRequired: args.creditCardRequired ?? existing?.creditCardRequired,
          potentialValue: args.potentialValue ?? existing?.potentialValue,
          status,
          rejectionRationale: args.rejectionRationale ?? existing?.rejectionRationale ?? null,
          inventoryRef: args.inventoryRef ?? existing?.inventoryRef ?? null,
          tickets,
          lastVerified: args.lastVerified ?? existing?.lastVerified ?? '2026-12-26',
          reverifyDays: args.reverifyDays ?? existing?.reverifyDays ?? 90,
          evidence: args.evidence ?? existing?.evidence ?? null,
          dismissed: existing?.dismissed ?? false,
          dismissedBy: existing?.dismissedBy ?? null,
          dismissedAt: existing?.dismissedAt ?? null,
          dismissReason: existing?.dismissReason ?? null,
          deteriorationFlag: detFlag,
          deteriorationNote: detNote,
          updatedBy: user.name,
          updatedRole: user.role,
          reportedModel: args.reportedModel ?? null,
          updatedAt: '2026-12-26T04:20:00.000Z'
        }
        services.set(args.id, updated)
        const action = !existing ? 'created' : status === 'retired' ? 'retired' : args.deteriorationFlag === true ? 'flagged_deterioration' : 'updated'
        const audit = { id: ++nextAuditId, serviceId: args.id, action, actor: user.name, actorRole: user.role, fingerprint }
        serviceAudits.push(audit)
        if (nonce) serviceAuditNonces.set(nonce, audit)
        return jsonResponse({ action, auditId: audit.id, service: formatService(updated) })
      }

      if (op === 'service_dismiss') {
        if (!['owner', 'writer', 'delegate'].includes(user.role)) {
          return jsonResponse({ error: 'Writer access required' }, 403)
        }
        const fingerprint = JSON.stringify({ id: args.id, action: args.action, reason: args.reason ?? null, reportedModel: args.reportedModel ?? null })
        const nonce = args.requestId !== undefined ? `svcdism:${user.name}:${args.requestId}` : null
        if (nonce && serviceAuditNonces.has(nonce)) {
          const old = serviceAuditNonces.get(nonce)
          if (old.serviceId !== args.id || old.fingerprint !== fingerprint) {
            return jsonResponse({ error: 'Reused requestId' }, 409)
          }
          return jsonResponse({ action: old.action, auditId: old.id, service: formatService(services.get(args.id)), idempotent: true })
        }
        const existing = services.get(args.id)
        if (!existing) return jsonResponse({ error: 'Service not found' }, 404)
        if (args.action === 'dismiss') {
          if (existing.status === 'adopted') {
            return jsonResponse({ error: 'Adopted services cannot be dismissed from Unused Leads; flag deterioration for implementation review instead.' }, 409)
          }
          if (existing.dismissed) return jsonResponse({ error: 'Lead is already dismissed' }, 409)
          existing.dismissed = true
          existing.dismissedBy = user.name
          existing.dismissedAt = '2026-12-26T04:25:00.000Z'
          existing.dismissReason = args.reason ?? null
        } else {
          if (!existing.dismissed) return jsonResponse({ error: 'Lead is not dismissed' }, 409)
          existing.dismissed = false
        }
        existing.updatedBy = user.name
        existing.updatedRole = user.role
        const audit = { id: ++nextAuditId, serviceId: args.id, action: args.action, actor: user.name, actorRole: user.role, reason: args.reason ?? null, fingerprint }
        serviceAudits.push(audit)
        if (nonce) serviceAuditNonces.set(nonce, audit)
        return jsonResponse({ action: args.action, auditId: audit.id, service: formatService(existing) })
      }

      return jsonResponse({ error: 'Invalid request' }, 400)
    } catch (err) {
      return jsonResponse({ error: err.message || 'Invalid request' }, err.status || 400)
    }
  }

  return { fetchImpl, requests, services, current }
}

async function callRpc(adapter, method, params = {}, id = 1, context = undefined) {
  const { status, body } = await adapter.handleRpcMessage({ jsonrpc: '2.0', id, method, params }, context)
  return { status, body }
}

async function callToolJson(adapter, name, args = {}, id = 1, context = undefined) {
  const { status, body } = await callRpc(adapter, 'tools/call', { name, arguments: args }, id, context)
  assert.equal(status, 200)
  assert.ok(body.result, `Expected MCP result for ${name}, got ${JSON.stringify(body)}`)
  const text = body.result.content[0].text
  return {
    isError: Boolean(body.result.isError),
    text,
    data: body.result.isError ? null : JSON.parse(text)
  }
}

test('Desk tool manifest matches independent live Worker 3f914c1d writer fixture and detects schema and annotation drift independently', () => {
  // 1. Strict parity without allowReadOnlyUpgrades catches the 2 documented Worker readOnlyHint differences
  const strictParity = verifyDeskParityAgainstWorkerTools(WORKER_3F914C1D_WRITER_TOOLS)
  assert.equal(strictParity.ok, false)
  assert.deepEqual(strictParity.missingInDesk, [])
  assert.deepEqual(strictParity.extraInDesk, [])
  assert.deepEqual(strictParity.schemaMismatches, [])
  assert.equal(strictParity.annotationMismatches.length, 2)
  assert.ok(strictParity.annotationMismatches.some(m => m.includes('lab_research_queue.annotations.readOnlyHint')))
  assert.ok(strictParity.annotationMismatches.some(m => m.includes('lab_service_search.annotations.readOnlyHint')))

  // 2. Parity with the 2 documented readOnlyHint upgrades passes cleanly
  const parity = verifyDeskParityAgainstWorkerTools(WORKER_3F914C1D_WRITER_TOOLS, {
    allowReadOnlyUpgrades: ['lab_research_queue', 'lab_service_search']
  })
  assert.equal(parity.ok, true, `Unexpected drift: ${JSON.stringify(parity)}`)
  assert.equal(parity.deskCount, 13)
  assert.equal(parity.workerCount, 13)
  assert.deepEqual(parity.missingInDesk, [])
  assert.deepEqual(parity.extraInDesk, [])
  assert.deepEqual(parity.schemaMismatches, [])
  assert.deepEqual(parity.annotationMismatches, [])

  // 3. Independent Desk annotation verification against explicit literal map
  const annCheck = verifyDeskAnnotations(DESK_TOOLS, EXPECTED_DESK_ANNOTATIONS)
  assert.equal(annCheck.ok, true, `Unexpected annotation drift: ${JSON.stringify(annCheck)}`)

  // Schema & tool drift checks
  const addedToolFixture = structuredClone(WORKER_3F914C1D_WRITER_TOOLS)
  addedToolFixture.push({
    name: 'lab_future_writer_tool',
    inputSchema: { type: 'object', additionalProperties: false, required: [], properties: {} },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false }
  })
  const addedDrift = verifyDeskParityAgainstWorkerTools(addedToolFixture, { allowReadOnlyUpgrades: ['lab_research_queue', 'lab_service_search'] })
  assert.equal(addedDrift.ok, false)
  assert.deepEqual(addedDrift.missingInDesk, ['lab_future_writer_tool'])

  const droppedToolFixture = structuredClone(WORKER_3F914C1D_WRITER_TOOLS).filter(t => t.name !== 'lab_service_dismiss')
  const droppedDrift = verifyDeskParityAgainstWorkerTools(droppedToolFixture, { allowReadOnlyUpgrades: ['lab_research_queue', 'lab_service_search'] })
  assert.equal(droppedDrift.ok, false)
  assert.deepEqual(droppedDrift.extraInDesk, ['lab_service_dismiss'])

  const reqDriftFixture = structuredClone(WORKER_3F914C1D_WRITER_TOOLS)
  reqDriftFixture.find(t => t.name === 'lab_status').inputSchema.required.push('requestId')
  const reqDrift = verifyDeskParityAgainstWorkerTools(reqDriftFixture, { allowReadOnlyUpgrades: ['lab_research_queue', 'lab_service_search'] })
  assert.equal(reqDrift.ok, false)
  assert.ok(reqDrift.schemaMismatches.some(m => m.includes('lab_status: required mismatch')))

  const propDriftFixture = structuredClone(WORKER_3F914C1D_WRITER_TOOLS)
  propDriftFixture.find(t => t.name === 'lab_service_upsert').inputSchema.properties.pricingTier = { type: 'string' }
  const propDrift = verifyDeskParityAgainstWorkerTools(propDriftFixture, { allowReadOnlyUpgrades: ['lab_research_queue', 'lab_service_search'] })
  assert.equal(propDrift.ok, false)
  assert.ok(propDrift.schemaMismatches.some(m => m.includes('lab_service_upsert: properties mismatch')))

  const typeDriftFixture = structuredClone(WORKER_3F914C1D_WRITER_TOOLS)
  typeDriftFixture.find(t => t.name === 'lab_ack').inputSchema.properties.id = { type: 'string' }
  const typeDrift = verifyDeskParityAgainstWorkerTools(typeDriftFixture, { allowReadOnlyUpgrades: ['lab_research_queue', 'lab_service_search'] })
  assert.equal(typeDrift.ok, false)
  assert.ok(typeDrift.schemaMismatches.some(m => m.includes('lab_ack.id: schema mismatch')))

  const enumDriftFixture = structuredClone(WORKER_3F914C1D_WRITER_TOOLS)
  enumDriftFixture.find(t => t.name === 'lab_service_upsert').inputSchema.properties.status.enum.push('archived')
  const enumDrift = verifyDeskParityAgainstWorkerTools(enumDriftFixture, { allowReadOnlyUpgrades: ['lab_research_queue', 'lab_service_search'] })
  assert.equal(enumDrift.ok, false)
  assert.ok(enumDrift.schemaMismatches.some(m => m.includes('lab_service_upsert.status: schema mismatch')))

  const arrDriftFixture = structuredClone(WORKER_3F914C1D_WRITER_TOOLS)
  arrDriftFixture.find(t => t.name === 'lab_service_upsert').inputSchema.properties.tickets.maxItems = 10
  const arrDrift = verifyDeskParityAgainstWorkerTools(arrDriftFixture, { allowReadOnlyUpgrades: ['lab_research_queue', 'lab_service_search'] })
  assert.equal(arrDrift.ok, false)
  assert.ok(arrDrift.schemaMismatches.some(m => m.includes('lab_service_upsert.tickets: schema mismatch')))

  const apDriftFixture = structuredClone(WORKER_3F914C1D_WRITER_TOOLS)
  apDriftFixture.find(t => t.name === 'lab_brief').inputSchema.additionalProperties = true
  const apDrift = verifyDeskParityAgainstWorkerTools(apDriftFixture, { allowReadOnlyUpgrades: ['lab_research_queue', 'lab_service_search'] })
  assert.equal(apDrift.ok, false)
  assert.ok(apDrift.schemaMismatches.some(m => m.includes('lab_brief: additionalProperties mismatch')))

  // Independent annotation drift checks (Worker parity + Desk annotation map)
  const destructiveDriftFixture = structuredClone(WORKER_3F914C1D_WRITER_TOOLS)
  destructiveDriftFixture.find(t => t.name === 'lab_status').annotations.destructiveHint = true
  const destructiveDrift = verifyDeskParityAgainstWorkerTools(destructiveDriftFixture, { allowReadOnlyUpgrades: ['lab_research_queue', 'lab_service_search'] })
  assert.equal(destructiveDrift.ok, false)
  assert.ok(destructiveDrift.annotationMismatches.some(m => m.includes('lab_status.annotations.destructiveHint')))

  const openWorldDriftFixture = structuredClone(WORKER_3F914C1D_WRITER_TOOLS)
  openWorldDriftFixture.find(t => t.name === 'lab_search').annotations.openWorldHint = true
  const openWorldDrift = verifyDeskParityAgainstWorkerTools(openWorldDriftFixture, { allowReadOnlyUpgrades: ['lab_research_queue', 'lab_service_search'] })
  assert.equal(openWorldDrift.ok, false)
  assert.ok(openWorldDrift.annotationMismatches.some(m => m.includes('lab_search.annotations.openWorldHint')))

  const staleUpgradeFixture = structuredClone(WORKER_3F914C1D_WRITER_TOOLS)
  staleUpgradeFixture.find(t => t.name === 'lab_service_search').annotations.readOnlyHint = true
  const staleUpgrade = verifyDeskParityAgainstWorkerTools(staleUpgradeFixture, { allowReadOnlyUpgrades: ['lab_research_queue', 'lab_service_search'] })
  assert.equal(staleUpgrade.ok, false)
  assert.ok(staleUpgrade.annotationMismatches.some(m => m.includes('lab_service_search.annotations.readOnlyHint')))

  const missingWorkerAnnFixture = structuredClone(WORKER_3F914C1D_WRITER_TOOLS)
  delete missingWorkerAnnFixture.find(t => t.name === 'lab_team').annotations
  const missingWorkerAnn = verifyDeskParityAgainstWorkerTools(missingWorkerAnnFixture, { allowReadOnlyUpgrades: ['lab_research_queue', 'lab_service_search'] })
  assert.equal(missingWorkerAnn.ok, false)
  assert.ok(missingWorkerAnn.annotationMismatches.some(m => m.includes('lab_team: worker tool missing annotations')))

  const mutatedDeskTools = structuredClone(DESK_TOOLS)
  mutatedDeskTools.find(t => t.name === 'lab_add').annotations.readOnlyHint = true
  mutatedDeskTools.find(t => t.name === 'lab_brief').annotations.idempotentHint = true
  const deskAnnDrift = verifyDeskAnnotations(mutatedDeskTools, EXPECTED_DESK_ANNOTATIONS)
  assert.equal(deskAnnDrift.ok, false)
  assert.ok(deskAnnDrift.mismatches.some(m => m.includes('lab_add.annotations.readOnlyHint')))
  assert.ok(deskAnnDrift.mismatches.some(m => m.includes('lab_brief.annotations.idempotentHint')))
})

test('desk-adapter.mjs never references unverified env bindings (DESK_WRAP_KEY, RBLVNT_DESK_KEY, LAB_KEY, process.env)', () => {
  const adapterSource = readFileSync(new URL('./desk-adapter.mjs', import.meta.url), 'utf8')
  for (const forbidden of ['DESK_WRAP_KEY', 'RBLVNT_DESK_KEY', 'LAB_KEY', 'process.env']) {
    assert.ok(!adapterSource.includes(forbidden), `desk-adapter.mjs must not reference ${forbidden}`)
  }
})

test('v2 Sites integration: client-boundary token injection, preserved owner auth, /mcp route, and synthetic success/failure', async () => {
  const worker = createSyntheticLabWorker()
  const resolvedCalls = []

  // Simulates existing v2 Sites owner authentication + credential resolution without
  // touching DESK_WRAP_KEY directly as a bearer token.
  const adapter = createDeskAdapter({
    authenticateRequest: async (request) => {
      const idToken = request.headers.get('oai-sites-id-token')
      if (!idToken) return { ok: false, status: 401, error: 'Owner session required' }
      if (idToken === 'non-owner-token') return { ok: false, status: 403, error: 'Owner access required' }
      if (idToken === 'throw-auth') throw new Error('internal verifier details')
      return { ok: true, context: { ownerVerified: true, subject: 'owner-v2', siteVersion: 'v2' } }
    },
    resolveToken: async (authCtx) => {
      resolvedCalls.push(authCtx)
      if (authCtx?.ownerVerified !== true) return ''
      return VALID_WRITER_KEY
    },
    fetchImpl: worker.fetchImpl
  })

  const ownerHeaders = {
    'Content-Type': 'application/json; charset=utf-8',
    Accept: 'application/json, text/event-stream',
    'MCP-Protocol-Version': '2025-11-25',
    'OAI-Sites-ID-Token': 'verified-v2-owner-token'
  }

  // 1. Preserved v2 owner auth failure (401, 403, thrown) fails closed before resolveToken or upstream
  const unauthRes = await adapter.handleRequest(new Request('https://rblvnt-desk.chatgpt.site/mcp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
  }))
  assert.equal(unauthRes.status, 401)
  assertSecHeaders(unauthRes, '401 unauthenticated')

  const nonOwnerRes = await adapter.handleRequest(new Request('https://rblvnt-desk.chatgpt.site/mcp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'OAI-Sites-ID-Token': 'non-owner-token' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
  }))
  assert.equal(nonOwnerRes.status, 403)
  assertSecHeaders(nonOwnerRes, '403 non-owner')

  const thrownAuthRes = await adapter.handleRequest(new Request('https://rblvnt-desk.chatgpt.site/mcp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'OAI-Sites-ID-Token': 'throw-auth' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list' })
  }))
  assert.equal(thrownAuthRes.status, 401)
  assertSecHeaders(thrownAuthRes, '401 auth throw')
  assert.equal((await thrownAuthRes.json()).error, 'Authentication failed')
  assert.equal(resolvedCalls.length, 0)
  assert.equal(worker.requests.length, 0)

  // 2. Authenticated v2 Sites discovery on exact /mcp: initialize -> notifications/initialized -> tools/list -> tools/call
  const initRes = await adapter.handleRequest(new Request('https://rblvnt-desk.chatgpt.site/mcp', {
    method: 'POST',
    headers: ownerHeaders,
    body: JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'initialize', params: { protocolVersion: '2025-11-25' } })
  }))
  assert.equal(initRes.status, 200)
  assertSecHeaders(initRes, 'Sites initialize')
  const initJson = await initRes.json()
  assert.equal(initJson.result.protocolVersion, '2025-11-25')
  assert.deepEqual(initJson.result.capabilities, { tools: {} })
  assert.deepEqual(initJson.result.serverInfo, { name: DESK_SERVER_INFO.name, version: DESK_SERVER_INFO.version })

  const notifRes = await adapter.handleRequest(new Request('https://rblvnt-desk.chatgpt.site/mcp', {
    method: 'POST',
    headers: ownerHeaders,
    body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })
  }))
  assert.equal(notifRes.status, 202)
  assertSecHeaders(notifRes, 'Sites notification')

  const listRes = await adapter.handleRequest(new Request('https://rblvnt-desk.chatgpt.site/mcp', {
    method: 'POST',
    headers: ownerHeaders,
    body: JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'tools/list', params: {} })
  }))
  assert.equal(listRes.status, 200)
  assertSecHeaders(listRes, 'Sites tools/list')
  const listJson = await listRes.json()
  assert.equal(listJson.result.tools.length, 13)
  const discoveredNames = listJson.result.tools.map(t => t.name)
  assert.deepEqual(discoveredNames, WORKER_3F914C1D_WRITER_TOOLS.map(t => t.name))
  for (const forbidden of DESK_DISALLOWED_OPS) {
    assert.ok(!discoveredNames.includes('lab_' + forbidden))
  }

  // 3. Authenticated tool calls inject the v2-resolved Desk token at the client boundary
  const briefRes = await adapter.handleRequest(new Request('https://rblvnt-desk.chatgpt.site/mcp', {
    method: 'POST',
    headers: ownerHeaders,
    body: JSON.stringify({ jsonrpc: '2.0', id: 12, method: 'tools/call', params: { name: 'lab_brief', arguments: {} } })
  }))
  assert.equal(briefRes.status, 200)
  assertSecHeaders(briefRes, 'Sites tools/call lab_brief')
  const briefPayload = JSON.parse((await briefRes.json()).result.content[0].text)
  assert.equal(briefPayload.name, 'chatgpt-desk')
  assert.equal(briefPayload.role, 'writer')
  assert.equal(resolvedCalls.length, 1)
  assert.equal(resolvedCalls[0].siteVersion, 'v2')

  const leadsRes = await adapter.handleRequest(new Request('https://rblvnt-desk.chatgpt.site/mcp', {
    method: 'POST',
    headers: ownerHeaders,
    body: JSON.stringify({ jsonrpc: '2.0', id: 13, method: 'tools/call', params: { name: 'lab_service_search', arguments: { view: 'unused_leads' } } })
  }))
  assert.equal(leadsRes.status, 200)
  assert.equal(JSON.parse((await leadsRes.json()).result.content[0].text).total, 0)

  // 4. Strict /mcp route enforcement: non-/mcp paths return 404 with security headers
  for (const badPath of ['/', '/lab', '/mcp/', '/mcp/extra', '/.well-known/oauth-protected-resource', '/healthz']) {
    const res = await adapter.handleRequest(new Request('https://rblvnt-desk.chatgpt.site' + badPath, {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
    }))
    assert.equal(res.status, 404, `Expected 404 for ${badPath}`)
    assertSecHeaders(res, `404 ${badPath}`)
  }

  // 5. Methods on /mcp: OPTIONS -> 204, GET/DELETE/PUT -> 405 with Allow header
  const optRes = await adapter.handleRequest(new Request('https://rblvnt-desk.chatgpt.site' + DEFAULT_MCP_PATH, { method: 'OPTIONS' }))
  assert.equal(optRes.status, 204)
  assert.equal(optRes.headers.get('allow'), 'POST, OPTIONS')
  assertSecHeaders(optRes, 'OPTIONS /mcp')

  for (const method of ['GET', 'DELETE', 'PUT']) {
    const res = await adapter.handleRequest(new Request('https://rblvnt-desk.chatgpt.site' + DEFAULT_MCP_PATH, { method }))
    assert.equal(res.status, 405, `Expected 405 for ${method} /mcp`)
    assert.equal(res.headers.get('allow'), 'POST, OPTIONS')
    assertSecHeaders(res, `${method} /mcp`)
  }

  // 6. Oversized incoming JSON-RPC request body (> 24KB) rejected with 413 before JSON.parse
  const hugeRes = await adapter.handleRequest(new Request('https://rblvnt-desk.chatgpt.site/mcp', {
    method: 'POST',
    headers: ownerHeaders,
    body: JSON.stringify({ jsonrpc: '2.0', id: 14, method: 'tools/call', params: { name: 'lab_add', arguments: { kind: 'thought', note: 'z'.repeat(26000) } } })
  }))
  assert.equal(hugeRes.status, 413)
  assertSecHeaders(hugeRes, '413 /mcp')
})

test('client-boundary token resolution failures and ambiguous configuration fail safely without leaking secrets', async () => {
  const worker = createSyntheticLabWorker()

  // Reject ambiguous configuration passing both token and resolveToken
  assert.throws(
    () => createDeskClient({ token: VALID_WRITER_KEY, resolveToken: () => VALID_WRITER_KEY, fetchImpl: worker.fetchImpl }),
    /Provide either token or resolveToken, not both/
  )
  assert.throws(
    () => createDeskClient({ resolveToken: 'not-a-function', fetchImpl: worker.fetchImpl }),
    /resolveToken must be a function/
  )

  // Missing / empty / malformed resolved token fails before upstream fetch
  for (const badResolved of [undefined, null, '', 'short-key', 'bad key with spaces ' + 'a'.repeat(30)]) {
    const badAdapter = createDeskAdapter({
      resolveToken: async () => badResolved,
      fetchImpl: worker.fetchImpl
    })
    const res = await callToolJson(badAdapter, 'lab_brief', {})
    assert.equal(res.isError, true)
    assert.match(res.text, /Access key required/)
  }

  // Resolver throwing an error containing sensitive wrap-key material never leaks details
  const leakSecret = 'wrap-secret-material-do-not-leak-99999'
  const throwingAdapter = createDeskAdapter({
    resolveToken: async () => {
      throw new Error(`unwrap failed for ${leakSecret}`)
    },
    fetchImpl: worker.fetchImpl
  })
  const throwRes = await callToolJson(throwingAdapter, 'lab_brief', {})
  assert.equal(throwRes.isError, true)
  assert.equal(throwRes.text, 'Desk credential resolution failed')
  assert.ok(!throwRes.text.includes(leakSecret), 'Resolver internal error must never leak')
  assert.equal(worker.requests.length, 0)
})

test('exact endpoint validation and strict no-redirect handling reject alternate URLs and 3xx responses', async () => {
  assert.equal(assertSafeEndpoint('https://agents.rblvnt.com/lab'), DEFAULT_LAB_ENDPOINT)

  for (const invalidEndpoint of [
    'http://agents.rblvnt.com/lab',
    'https://agents.rblvnt.com:8443/lab',
    'https://agents.rblvnt.com/lab/',
    'https://agents.rblvnt.com/lab/mcp',
    'https://agents.rblvnt.com/lab?x=1',
    'https://agents.rblvnt.com/lab#frag',
    'https://user:pass@agents.rblvnt.com/lab',
    'https://AGENTS.RBLVNT.COM/lab',
    ' https://agents.rblvnt.com/lab ',
    'https://evil.example.com/lab'
  ]) {
    assert.throws(
      () => assertSafeEndpoint(invalidEndpoint),
      /HTTPS required|Lab endpoint must/,
      `Expected endpoint rejection for ${invalidEndpoint}`
    )
  }

  for (const status of [301, 302, 307, 308]) {
    let seenRedirectOption = null
    const adapter = createDeskAdapter({
      token: VALID_WRITER_KEY,
      fetchImpl: async (_url, init) => {
        seenRedirectOption = init.redirect
        return new Response(null, { status, headers: { Location: 'https://evil.example.com/steal' } })
      }
    })
    const res = await callToolJson(adapter, 'lab_brief', {})
    assert.equal(seenRedirectOption, 'manual')
    assert.equal(res.isError, true)
    assert.match(res.text, /Upstream redirects are not allowed/)
  }

  const redirectedAdapter = createDeskAdapter({
    token: VALID_WRITER_KEY,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      redirected: true,
      type: 'basic',
      text: async () => JSON.stringify({ name: 'chatgpt-desk' })
    })
  })
  const redirectedRes = await callToolJson(redirectedAdapter, 'lab_brief', {})
  assert.equal(redirectedRes.isError, true)
  assert.match(redirectedRes.text, /Upstream redirects are not allowed/)

  const opaqueAdapter = createDeskAdapter({
    token: VALID_WRITER_KEY,
    fetchImpl: async () => ({
      ok: false,
      status: 0,
      redirected: false,
      type: 'opaqueredirect',
      text: async () => ''
    })
  })
  const opaqueRes = await callToolJson(opaqueAdapter, 'lab_brief', {})
  assert.equal(opaqueRes.isError, true)
  assert.match(opaqueRes.text, /Upstream redirects are not allowed/)
})

test('existing briefing, search, add, capabilities, team, inbox, send, ack, and research queue remain intact', async () => {
  const worker = createSyntheticLabWorker()
  const adapter = createDeskAdapter({ token: VALID_WRITER_KEY, fetchImpl: worker.fetchImpl })

  const brief = await callToolJson(adapter, 'lab_brief', {})
  assert.equal(brief.isError, false)
  assert.equal(brief.data.name, 'chatgpt-desk')
  assert.equal(brief.data.role, 'writer')
  assert.equal(brief.data.research.active, 1)
  assert.equal(brief.data.inbox.items.length, 1)

  const search = await callToolJson(adapter, 'lab_search', { thread: 205 })
  assert.equal(search.isError, false)
  assert.equal(search.data.items[0].id, 205)

  const added = await callToolJson(adapter, 'lab_add', {
    kind: 'comment',
    parent: 205,
    note: 'Synthetic regression check for lab_add.',
    reportedModel: 'gpt-5.4-desk'
  })
  assert.equal(added.isError, false)
  assert.equal(added.data.actor, 'chatgpt-desk')
  assert.equal(added.data.reportedModel, 'gpt-5.4-desk')

  const caps = await callToolJson(adapter, 'lab_capabilities', { q: 'database' })
  assert.equal(caps.isError, false)
  assert.equal(caps.data.items[0].name, 'Cloudflare D1')

  const team = await callToolJson(adapter, 'lab_team', {})
  assert.equal(team.isError, false)
  assert.ok(team.data.members.some(m => m.name === 'chatgpt-desk' && m.role === 'writer'))

  const inbox = await callToolJson(adapter, 'lab_inbox', { mode: 'unread', ticket: 209 })
  assert.equal(inbox.isError, false)
  assert.equal(inbox.data.items[0].id, 88)

  const ack = await callToolJson(adapter, 'lab_ack', { id: 88 })
  assert.equal(ack.isError, false)
  assert.equal(ack.data.acknowledged, 88)

  const sent = await callToolJson(adapter, 'lab_send', {
    to: 'astra-6-3',
    body: 'Desk adapter synthetic send check.',
    ticket: 209,
    requestId: 'desk-send-test-1'
  })
  assert.equal(sent.isError, false)
  assert.equal(sent.data.sender, 'chatgpt-desk')

  const sentReplay = await callToolJson(adapter, 'lab_send', {
    to: 'astra-6-3',
    body: 'Desk adapter synthetic send check.',
    ticket: 209,
    requestId: 'desk-send-test-1'
  })
  assert.equal(sentReplay.isError, false)
  assert.equal(sentReplay.data.idempotent, true)

  const queue = await callToolJson(adapter, 'lab_research_queue', { bucket: 'active' })
  assert.equal(queue.isError, false)
  assert.equal(queue.data.counts.active, 1)
  assert.equal(queue.data.active[0].id, 289)
})

test('ticket lifecycle operations on designated test ticket #205 verify transitions, concurrency, idempotency, and research-close guard', async () => {
  const worker = createSyntheticLabWorker()
  const adapter = createDeskAdapter({ token: VALID_WRITER_KEY, fetchImpl: worker.fetchImpl })

  const claim = await callToolJson(adapter, 'lab_status', {
    parent: 205,
    state: 'claimed',
    note: 'Claiming #205 synthetic lifecycle test',
    latest: 205,
    requestId: 'test-205-claim-1'
  })
  assert.equal(claim.isError, false)
  assert.equal(claim.data.previousState, 'open')
  assert.equal(claim.data.current, 'claimed')
  assert.equal(claim.data.holder, 'chatgpt-desk')

  const stale = await callToolJson(adapter, 'lab_status', {
    parent: 205,
    state: 'resolved',
    note: 'Stale latest test',
    latest: 205,
    requestId: 'test-205-stale-1'
  })
  assert.equal(stale.isError, true)
  assert.match(stale.text, /Task changed\. Refresh before updating\./)

  const resolve = await callToolJson(adapter, 'lab_status', {
    parent: 205,
    state: 'resolved',
    note: 'Resolving #205 synthetic lifecycle test',
    latest: claim.data.latest,
    requestId: 'test-205-resolve-1'
  })
  assert.equal(resolve.isError, false)
  assert.equal(resolve.data.current, 'resolved')
  assert.equal(resolve.data.holder, null)

  const close = await callToolJson(adapter, 'lab_status', {
    parent: 205,
    state: 'closed',
    note: 'Closing #205 synthetic lifecycle test',
    latest: resolve.data.latest,
    requestId: 'test-205-close-1'
  })
  assert.equal(close.isError, false)
  assert.equal(close.data.current, 'closed')

  const badTransition = await callToolJson(adapter, 'lab_status', {
    parent: 205,
    state: 'claimed',
    note: 'Invalid transition from closed',
    latest: close.data.latest,
    requestId: 'test-205-bad-1'
  })
  assert.equal(badTransition.isError, true)
  assert.match(badTransition.text, /Reopen closed work first/)

  const reopen = await callToolJson(adapter, 'lab_status', {
    parent: 205,
    state: 'open',
    note: 'Reopening #205 after lifecycle verification',
    latest: close.data.latest,
    requestId: 'test-205-reopen-1'
  })
  assert.equal(reopen.isError, false)
  assert.equal(reopen.data.current, 'open')

  const reopenReplay = await callToolJson(adapter, 'lab_status', {
    parent: 205,
    state: 'open',
    note: 'Reopening #205 after lifecycle verification',
    latest: close.data.latest,
    requestId: 'test-205-reopen-1'
  })
  assert.equal(reopenReplay.isError, false)
  assert.equal(reopenReplay.data.idempotent, true)
  assert.equal(reopenReplay.data.id, reopen.data.id)

  const reusedNonce = await callToolJson(adapter, 'lab_status', {
    parent: 205,
    state: 'open',
    note: 'Tampered note for reused requestId',
    latest: close.data.latest,
    requestId: 'test-205-reopen-1'
  })
  assert.equal(reusedNonce.isError, true)
  assert.match(reusedNonce.text, /Reused requestId/)

  const researchClose = await callToolJson(adapter, 'lab_status', {
    parent: 289,
    state: 'closed',
    note: 'Should fail direct research close',
    latest: 289,
    requestId: 'test-289-close-1'
  })
  assert.equal(researchClose.isError, true)
  assert.match(researchClose.text, /lab_research_review/)
})

test('Service Research Registry supports unadopted candidate registration, source-ticket preservation, idempotency, dismiss/restore, and readback', async () => {
  const worker = createSyntheticLabWorker()
  const adapter = createDeskAdapter({ token: VALID_WRITER_KEY, fetchImpl: worker.fetchImpl })

  const candidatePayload = {
    id: 'dexpaprika-mcp',
    name: 'DexPaprika MCP',
    url: 'https://docs.dexpaprika.com/mcp',
    category: 'market-data',
    capabilities: 'DEX liquidity pools, token pricing, and multi-chain market snapshots',
    freeTierLimits: 'Free public endpoint, no API key required for basic tier',
    creditCardRequired: 'no',
    potentialValue: 'Unadopted DEX market feed lead for future terminal and crypto analytics',
    status: 'candidate',
    tickets: [313, 289],
    lastVerified: '2026-12-26',
    reverifyDays: 90,
    evidence: 'Reviewed during #313/#289 free market data API audit',
    requestId: 'desk-svc-dexpaprika-v1',
    reportedModel: 'gpt-5.4-desk'
  }
  const created = await callToolJson(adapter, 'lab_service_upsert', candidatePayload)
  assert.equal(created.isError, false)
  assert.equal(created.data.action, 'created')
  assert.equal(created.data.service.id, 'dexpaprika-mcp')
  assert.equal(created.data.service.status, 'candidate')
  assert.deepEqual(created.data.service.tickets, [289, 313])
  assert.equal(created.data.service.updatedBy, 'chatgpt-desk')

  const replayed = await callToolJson(adapter, 'lab_service_upsert', candidatePayload)
  assert.equal(replayed.isError, false)
  assert.equal(replayed.data.idempotent, true)
  assert.equal(replayed.data.auditId, created.data.auditId)

  const conflict = await callToolJson(adapter, 'lab_service_upsert', {
    ...candidatePayload,
    potentialValue: 'Changed payload with same requestId'
  })
  assert.equal(conflict.isError, true)
  assert.match(conflict.text, /Reused requestId/)

  const duplicateUrl = await callToolJson(adapter, 'lab_service_upsert', {
    ...candidatePayload,
    id: 'dexpaprika-duplicate',
    url: 'https://www.docs.dexpaprika.com/mcp/',
    requestId: 'desk-svc-dup-v1'
  })
  assert.equal(duplicateUrl.isError, true)
  assert.match(duplicateUrl.text, /Duplicate service detected/)

  const leads = await callToolJson(adapter, 'lab_service_search', { view: 'unused_leads', ticket: 313 })
  assert.equal(leads.isError, false)
  assert.equal(leads.data.total, 1)
  assert.equal(leads.data.items[0].id, 'dexpaprika-mcp')
  assert.deepEqual(leads.data.items[0].tickets, [289, 313])

  const detail = await callToolJson(adapter, 'lab_service_search', { id: 'dexpaprika-mcp' })
  assert.equal(detail.isError, false)
  assert.equal(detail.data.items[0].evidence, 'Reviewed during #313/#289 free market data API audit')
  assert.equal(detail.data.audit.length, 1)
  assert.equal(detail.data.audit[0].action, 'created')

  const dismissed = await callToolJson(adapter, 'lab_service_dismiss', {
    id: 'dexpaprika-mcp',
    action: 'dismiss',
    reason: 'Deferring DEX feeds until core market pipeline settles',
    requestId: 'desk-dismiss-dex-1'
  })
  assert.equal(dismissed.isError, false)
  assert.equal(dismissed.data.action, 'dismiss')
  assert.equal(dismissed.data.service.dismissed, true)

  const dismissedReplay = await callToolJson(adapter, 'lab_service_dismiss', {
    id: 'dexpaprika-mcp',
    action: 'dismiss',
    reason: 'Deferring DEX feeds until core market pipeline settles',
    requestId: 'desk-dismiss-dex-1'
  })
  assert.equal(dismissedReplay.isError, false)
  assert.equal(dismissedReplay.data.idempotent, true)

  const leadsAfterDismiss = await callToolJson(adapter, 'lab_service_search', { view: 'unused_leads', q: 'dexpaprika' })
  assert.equal(leadsAfterDismiss.data.total, 0)

  const updatedWhileDismissed = await callToolJson(adapter, 'lab_service_upsert', {
    id: 'dexpaprika-mcp',
    status: 'evaluated',
    evidence: 'Updated notes while dismissed',
    requestId: 'desk-svc-dex-v2'
  })
  assert.equal(updatedWhileDismissed.isError, false)
  assert.equal(updatedWhileDismissed.data.service.dismissed, true)
  assert.deepEqual(updatedWhileDismissed.data.service.tickets, [289, 313])

  const restored = await callToolJson(adapter, 'lab_service_dismiss', {
    id: 'dexpaprika-mcp',
    action: 'restore',
    reason: 'Re-evaluating for crypto analytics',
    requestId: 'desk-restore-dex-1'
  })
  assert.equal(restored.isError, false)
  assert.equal(restored.data.service.dismissed, false)

  const leadsAfterRestore = await callToolJson(adapter, 'lab_service_search', { view: 'unused_leads', q: 'dexpaprika' })
  assert.equal(leadsAfterRestore.data.total, 1)

  const dismissAdopted = await callToolJson(adapter, 'lab_service_dismiss', {
    id: 'fred-api',
    action: 'dismiss',
    reason: 'Should fail on adopted service',
    requestId: 'desk-dismiss-fred-1'
  })
  assert.equal(dismissAdopted.isError, true)
  assert.match(dismissAdopted.text, /Adopted services cannot be dismissed/)

  const flagged = await callToolJson(adapter, 'lab_service_upsert', {
    id: 'fred-api',
    deteriorationFlag: true,
    deteriorationNote: 'Synthetic rate-limit reduction observed during nightly check',
    requestId: 'desk-flag-fred-1'
  })
  assert.equal(flagged.isError, false)
  assert.equal(flagged.data.action, 'flagged_deterioration')
  assert.equal(flagged.data.service.deteriorationFlag, true)
})

test('unauthorized roles, disallowed privileged tools, invalid schemas, and security boundaries are strictly enforced', async () => {
  const worker = createSyntheticLabWorker()

  const writerAdapter = createDeskAdapter({ token: VALID_WRITER_KEY, fetchImpl: worker.fetchImpl })
  const countBefore = worker.requests.length
  for (const op of DESK_DISALLOWED_OPS) {
    const res = await callRpc(writerAdapter, 'tools/call', { name: 'lab_' + op, arguments: {} }, 99)
    assert.equal(res.body.error.code, -32601)
  }
  assert.equal(worker.requests.length, countBefore)

  const directedAttempt = await callToolJson(writerAdapter, 'lab_add', {
    kind: 'comment',
    parent: 205,
    note: 'Unauthorized directed flag attempt',
    directed: 'owner'
  })
  assert.equal(directedAttempt.isError, true)
  assert.match(directedAttempt.text, /Delegated posting permission required/)

  const readerAdapter = createDeskAdapter({ token: VALID_READER_KEY, fetchImpl: worker.fetchImpl })
  const readerAdd = await callToolJson(readerAdapter, 'lab_add', { kind: 'comment', parent: 205, note: 'Blocked' })
  assert.equal(readerAdd.isError, true)
  assert.match(readerAdd.text, /Read only/)

  const readerUpsert = await callToolJson(readerAdapter, 'lab_service_upsert', { id: 'blocked-svc' })
  assert.equal(readerUpsert.isError, true)
  assert.match(readerUpsert.text, /Writer access required/)

  const readerDismiss = await callToolJson(readerAdapter, 'lab_service_dismiss', { id: 'fred-api', action: 'dismiss' })
  assert.equal(readerDismiss.isError, true)
  assert.match(readerDismiss.text, /Writer access required/)

  const commenterAdapter = createDeskAdapter({ token: VALID_COMMENTER_KEY, fetchImpl: worker.fetchImpl })
  const commenterStatus = await callToolJson(commenterAdapter, 'lab_status', { parent: 205, state: 'claimed', note: 'Blocked' })
  assert.equal(commenterStatus.isError, true)
  assert.match(commenterStatus.text, /Contributor access/)

  const commenterUpsert = await callToolJson(commenterAdapter, 'lab_service_upsert', { id: 'blocked-svc' })
  assert.equal(commenterUpsert.isError, true)
  assert.match(commenterUpsert.text, /Writer access required/)

  const badToken = 'x'.repeat(48)
  const badTokenAdapter = createDeskAdapter({
    token: badToken,
    fetchImpl: async () => new Response(JSON.stringify({ error: `Rejected Bearer ${badToken}` }), { status: 401 })
  })
  const badAuth = await callToolJson(badTokenAdapter, 'lab_brief', {})
  assert.equal(badAuth.isError, true)
  assert.ok(!badAuth.text.includes(badToken), 'Token must never leak in error output')
  assert.match(badAuth.text, /\[REDACTED\]/)

  const beforeValidation = worker.requests.length
  assert.equal(validateDeskToolArguments('lab_add', { kind: 'comment', note: 'hi', actor: 'owner' }).ok, false)
  assert.equal(validateDeskToolArguments('lab_status', { parent: 205, state: 'invalid', note: 'hi' }).ok, false)
  assert.equal(validateDeskToolArguments('lab_service_upsert', { id: 'svc', status: 'bad' }).ok, false)
  assert.equal(validateDeskToolArguments('lab_service_upsert', { id: 'svc', tickets: [] }).ok, false)
  assert.equal(validateDeskToolArguments('lab_service_dismiss', { id: 'svc', action: 'delete' }).ok, false)
  assert.equal(validateDeskToolArguments('lab_brief', { unexpected: true }).ok, false)

  const badArgsCall = await callToolJson(writerAdapter, 'lab_add', { kind: 'comment', note: 'spoof', role: 'owner' })
  assert.equal(badArgsCall.isError, true)
  assert.match(badArgsCall.text, /Unknown or restricted argument: role/)
  assert.equal(worker.requests.length, beforeValidation)

  const oversized = await callToolJson(writerAdapter, 'lab_add', { kind: 'thought', note: 'a'.repeat(17000) })
  assert.equal(oversized.isError, true)
  assert.match(oversized.text, /Request too large/)
})

test('registerDeskToolsWithMcpServer helper registers all 13 tools and passes v2-resolved token cleanly', async () => {
  const worker = createSyntheticLabWorker()
  const registry = new Map()
  const fakeMcpServer = {
    registerTool(name, config, handler) {
      registry.set(name, { config, handler })
    }
  }
  let seenExtra = null
  const client = createDeskClient({
    resolveToken: async (extra) => {
      seenExtra = extra
      return VALID_WRITER_KEY
    },
    fetchImpl: worker.fetchImpl
  })
  const names = registerDeskToolsWithMcpServer(fakeMcpServer, client)
  assert.equal(names.length, 13)
  assert.equal(registry.size, 13)

  const searchRes = await registry.get('lab_service_search').handler({ view: 'adopted' }, { session: 'v2-owner' })
  assert.equal(Boolean(searchRes.isError), false)
  assert.deepEqual(seenExtra, { session: 'v2-owner' })
  const parsed = JSON.parse(searchRes.content[0].text)
  assert.equal(parsed.items[0].id, 'fred-api')
})
