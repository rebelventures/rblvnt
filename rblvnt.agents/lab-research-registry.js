// Open Research queue & mandatory Implementation Review (#296),
// canonical Service Research Registry (#241/#297/#298/#300),
// and Unused Leads queue dismiss/restore (#299). Zero extra paid services.

const DAY_MS = 86400000
export const labReviewDecisions = ['move_forward', 'wait', 'stop']
export const labReviewPriorities = ['urgent', 'high', 'medium', 'low']
export const labImplKinds = ['change', 'bug', 'roadmap', 'integration', 'priority']
export const labServiceStatuses = ['candidate', 'evaluated', 'adopted', 'rejected', 'retired']
export const labServiceCardValues = ['yes', 'no', 'unknown']
export const labServiceViews = ['active', 'unused_leads', 'overdue', 'adopted', 'dismissed', 'inactive', 'all']

const labSlug = /^[a-z0-9][a-z0-9-]{1,63}$/
const labCategory = /^[a-z][a-z0-9-]{1,40}$/
const labIsoDateRe = /^\d{4}-\d{2}-\d{2}$/
const labActorRe = /^(?:oauth:[a-z0-9_-]{1,30}|[a-z][a-z0-9_-]{1,39})$/

function labCheck(ok, error = 'Invalid request', code = 400) {
  if (!ok) throw Object.assign(new Error(error), { labCode: code })
}
function labString(s, max, required = false) {
  s = s ?? ''
  labCheck(typeof s === 'string' && s.length <= max && (!required || s.trim()), 'Missing text or length exceeded (' + max + ')')
  return s.trim()
}
function reportedModel(a) {
  const model = labString(a.reportedModel, 80)
  labCheck(!model || /^[\p{L}\p{N}][\p{L}\p{N} ._+:/()@-]*$/u.test(model), 'Invalid reported model')
  return model || null
}
function labIsoDate(s, required = false) {
  if (s == null || s === '') {
    labCheck(!required, 'Valid YYYY-MM-DD date required')
    return null
  }
  labCheck(typeof s === 'string' && labIsoDateRe.test(s), 'Date must be YYYY-MM-DD')
  const ms = Date.parse(s + 'T00:00:00Z')
  labCheck(Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === s, 'Invalid calendar date')
  return s
}
export function normalizeServiceUrl(raw) {
  const s = labString(raw, 300, true)
  let u
  try { u = new URL(s) } catch { labCheck(false, 'Valid https URL required') }
  labCheck(u.protocol === 'https:' && !u.username && !u.password && !!u.hostname, 'URL must be credential-free https')
  const host = u.hostname.toLowerCase().replace(/^www\./, '')
  const port = u.port && u.port !== '443' ? ':' + u.port : ''
  let pathname = u.pathname.replace(/\/+$/, '')
  if (pathname === '/') pathname = ''
  const params = new URLSearchParams()
  for (const [k, v] of [...u.searchParams.entries()].sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]))) {
    if (!/^utm_/i.test(k)) params.append(k, v)
  }
  const qs = params.toString()
  return { url: s, canonical: 'https://' + host + port + pathname + (qs ? '?' + qs : '') }
}

export async function assertNotDirectResearchClose(db, parent, checkFn = labCheck) {
  if (!Number.isSafeInteger(parent) || parent <= 0) return
  const row = await db.prepare('SELECT kind FROM lab_log WHERE id=? AND parent IS NULL').bind(parent).first()
  checkFn(
    row?.kind !== 'research',
    'Research tickets require an implementation review decision (move_forward, wait, or stop) before closing. Use lab_research_review.',
    409
  )
}

const researchReviewDDL = [
  "CREATE TABLE IF NOT EXISTS lab_research_review(root INTEGER PRIMARY KEY,decision TEXT NOT NULL,rationale TEXT NOT NULL,linked_tickets TEXT,priority TEXT,revisit_date TEXT,reviewer TEXT NOT NULL,reviewer_role TEXT,reported_model TEXT,reviewed_at TEXT NOT NULL,log_id INTEGER NOT NULL,auth_id TEXT)",
  "CREATE TABLE IF NOT EXISTS lab_research_auth(auth_id TEXT PRIMARY KEY,root INTEGER NOT NULL,expected_latest INTEGER NOT NULL,decision TEXT NOT NULL,linked_tickets TEXT,priority TEXT,revisit_date TEXT,delegate_actor TEXT,issued_by TEXT NOT NULL,issued_at TEXT NOT NULL,expires_at TEXT NOT NULL,consumed_at TEXT,consumed_by TEXT,consumed_log_id INTEGER)"
]
async function ensureResearchReview(db) {
  const hasAuth = await db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='lab_research_auth'").first()
  if (!hasAuth) await db.batch(researchReviewDDL.map(sql => db.prepare(sql)))
  const hasAuthCol = async () => !!await db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='lab_research_review' AND sql LIKE '%auth_id%'").first()
  if (!await hasAuthCol()) {
    try { await db.prepare('ALTER TABLE lab_research_review ADD COLUMN auth_id TEXT').run() }
    catch (error) { if (!await hasAuthCol()) throw error }
  }
}

async function validateLinkedImplementationTickets(db, parentId, rawLinked) {
  const linkedTickets = []
  if (rawLinked !== undefined && rawLinked !== null) {
    labCheck(Array.isArray(rawLinked) && rawLinked.length <= 20, 'linkedTickets must be an array of up to 20 ticket IDs')
    for (const tid of rawLinked) {
      labCheck(Number.isSafeInteger(tid) && tid > 0 && tid !== parentId, 'Invalid linked ticket ID')
      if (!linkedTickets.includes(tid)) linkedTickets.push(tid)
    }
    linkedTickets.sort((x, y) => x - y)
  }
  for (const tid of linkedTickets) {
    const row = await db.prepare('SELECT c.root,c.state,l.kind,l.parent FROM lab_current c JOIN lab_log l ON l.id=c.root WHERE c.root=?').bind(tid).first()
    labCheck(row && row.parent == null, 'Linked implementation ticket #' + tid + ' not found', 400)
    labCheck(
      labImplKinds.includes(row.kind),
      'Linked ticket #' + tid + ' has kind "' + row.kind + '"; Move Forward requires implementation work (' + labImplKinds.join(', ') + ').',
      400
    )
    labCheck(
      ['open', 'claimed', 'resolved'].includes(row.state),
      'Linked implementation ticket #' + tid + ' is ' + row.state + '; link active implementation work.',
      400
    )
  }
  return linkedTickets
}

export async function labResearchQueue(db, a = {}) {
  labCheck(Object.keys(a).every(k => ['q', 'bucket', 'actor', 'limit'].includes(k)))
  const q = labString(a.q, 160).toLowerCase().split(/\s+/).filter(Boolean)
  const bucket = labString(a.bucket, 30)
  labCheck(!bucket || ['active', 'awaiting_review', 'deferred'].includes(bucket), 'Invalid research bucket')
  const actor = labString(a.actor, 50)
  const limit = a.limit ?? 50
  labCheck(Number.isInteger(limit) && limit > 0 && limit <= 50)
  await ensureResearchReview(db)
  const { results } = await db.prepare(
    "SELECT l.id,l.ts,l.actor,l.actorRole,l.reportedModel,l.directed,l.title,l.note,l.why,l.tags,l.ref,c.state AS current,c.holder,c.latest," +
    "rr.decision,rr.rationale,rr.linked_tickets,rr.priority,rr.revisit_date,rr.reviewer,rr.reviewer_role,rr.reported_model AS review_model,rr.reviewed_at,rr.log_id,rr.auth_id " +
    "FROM lab_log l JOIN lab_current c ON c.root=l.id LEFT JOIN lab_research_review rr ON rr.root=l.id " +
    "WHERE l.parent IS NULL AND l.kind='research' AND c.state IN ('open','claimed','resolved') ORDER BY l.id DESC"
  ).all()
  const today = new Date().toISOString().slice(0, 10)
  const active = [], awaitingReview = [], deferred = []
  let overdueRevisit = 0
  for (const r of results) {
    if (actor && r.actor !== actor) continue
    const isDeferred = r.current === 'resolved' && r.decision === 'wait' && r.log_id === r.latest
    const itemBucket = isDeferred ? 'deferred' : r.current === 'resolved' ? 'awaiting_review' : 'active'
    if (bucket && itemBucket !== bucket) continue
    const hay = [r.id, r.title, r.note, r.why, r.tags, r.ref, r.actor, r.rationale].filter(Boolean).join(' ').toLowerCase()
    if (q.length && !q.every(t => hay.includes(t))) continue
    const overdue = isDeferred && !!r.revisit_date && today >= r.revisit_date
    if (overdue) overdueRevisit++
    const entry = {
      id: r.id, ts: r.ts, actor: r.actor, ...r.actorRole ? { actorRole: r.actorRole } : {},
      ...r.reportedModel ? { reportedModel: r.reportedModel } : {},
      ...r.directed ? { directed: r.directed } : {}, title: r.title, note: r.note,
      ...r.why ? { why: r.why } : {}, ...r.tags ? { tags: r.tags } : {}, ...r.ref ? { ref: r.ref } : {},
      current: r.current, ...r.holder ? { holder: r.holder } : {}, latest: r.latest, bucket: itemBucket
    }
    if (r.decision) {
      const linked = r.linked_tickets ? JSON.parse(r.linked_tickets) : []
      entry.review = {
        decision: r.decision, rationale: r.rationale, ...linked.length ? { linkedTickets: linked } : {},
        ...r.priority ? { priority: r.priority } : {},
        ...r.revisit_date ? { revisitDate: r.revisit_date, overdue } : {},
        reviewer: r.reviewer, ...r.reviewer_role ? { reviewerRole: r.reviewer_role } : {},
        ...r.review_model ? { reportedModel: r.review_model } : {},
        ...r.auth_id ? { ownerAuthId: r.auth_id } : {},
        reviewedAt: r.reviewed_at, logId: r.log_id, active: r.log_id === r.latest
      }
    }
    if (itemBucket === 'deferred') deferred.push(entry)
    else if (itemBucket === 'awaiting_review') awaitingReview.push(entry)
    else active.push(entry)
  }
  deferred.sort((x, y) => (x.review?.revisitDate || '9999-12-31').localeCompare(y.review?.revisitDate || '9999-12-31') || y.id - x.id)
  return {
    asOf: new Date().toISOString(), today,
    counts: { total: active.length + awaitingReview.length + deferred.length, active: active.length, awaitingReview: awaitingReview.length, deferred: deferred.length, overdueRevisit },
    active: active.slice(0, limit), awaitingReview: awaitingReview.slice(0, limit), deferred: deferred.slice(0, limit)
  }
}

export async function labResearchAuthorize(db, user, a = {}) {
  labCheck(user.role === 'owner', 'Only the authenticated Lab owner may authorize a research disposition.', 403)
  const allowed = ['parent', 'decision', 'linkedTickets', 'priority', 'revisitDate', 'delegateActor', 'latest', 'ttlMinutes']
  labCheck(Object.keys(a).every(k => allowed.includes(k)), 'Unknown or restricted field')
  labCheck(Number.isSafeInteger(a.parent) && a.parent > 0, 'Valid research ticket ID required')
  const decision = labString(a.decision, 20, true)
  labCheck(labReviewDecisions.includes(decision), 'Decision must be move_forward, wait, or stop')
  const priority = a.priority != null && a.priority !== '' ? labString(a.priority, 20, true) : null
  if (priority) labCheck(labReviewPriorities.includes(priority), 'Priority must be urgent, high, medium, or low')
  const revisitDate = labIsoDate(a.revisitDate, decision === 'wait')
  const delegateActor = a.delegateActor != null && a.delegateActor !== '' ? labString(a.delegateActor, 50, true) : null
  if (delegateActor) labCheck(labActorRe.test(delegateActor), 'Invalid delegateActor')
  const ttlMinutes = a.ttlMinutes ?? 60
  labCheck(Number.isInteger(ttlMinutes) && ttlMinutes >= 1 && ttlMinutes <= 1440, 'ttlMinutes must be an integer between 1 and 1440')
  if (a.latest != null) labCheck(Number.isSafeInteger(a.latest) && a.latest > 0)
  await ensureResearchReview(db)
  const root = await db.prepare('SELECT c.*,l.title,l.kind FROM lab_current c JOIN lab_log l ON l.id=c.root WHERE c.root=?').bind(a.parent).first()
  labCheck(root, 'Use an existing root ID', 404)
  labCheck(root.kind === 'research', 'Implementation review applies to research tickets only', 400)
  labCheck(root.state === 'resolved', 'Research ticket must be in resolved state before issuing disposition authorization.', 409)
  if (a.latest != null) labCheck(root.latest === a.latest, 'Task changed. Refresh before authorizing.', 409)
  const linkedTickets = await validateLinkedImplementationTickets(db, a.parent, a.linkedTickets)
  if (decision === 'move_forward') {
    labCheck(linkedTickets.length > 0, 'Move Forward requires at least one linked implementation ticket ID')
    labCheck(!!priority, 'Move Forward requires a priority (urgent, high, medium, or low)')
    labCheck(!revisitDate, 'Move Forward cannot include revisitDate')
  }
  if (decision === 'stop') labCheck(!revisitDate, 'Stop cannot include revisitDate')
  const authId = 'ra_' + crypto.randomUUID().replaceAll('-', '')
  const nowMs = Date.now()
  const issuedAt = new Date(nowMs).toISOString()
  const expiresAt = new Date(nowMs + ttlMinutes * 60000).toISOString()
  const linkedJson = linkedTickets.length ? JSON.stringify(linkedTickets) : null
  await db.prepare(
    'INSERT INTO lab_research_auth(auth_id,root,expected_latest,decision,linked_tickets,priority,revisit_date,delegate_actor,issued_by,issued_at,expires_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)'
  ).bind(authId, a.parent, root.latest, decision, linkedJson, priority, revisitDate, delegateActor, user.name, issuedAt, expiresAt).run()
  return { authId, parent: a.parent, expectedLatest: root.latest, decision, linkedTickets, priority, revisitDate, delegateActor, issuedBy: user.name, issuedAt, expiresAt }
}

export async function labResearchReview(db, user, a, { labBudget, labFields, labValues }) {
  const { name, role } = user, owner = role === 'owner'
  // Strict disposition authorization: owner directly, or delegate with verifiable decision-bound ownerAuthId.
  labCheck(owner || role === 'delegate', 'Owner disposition or delegate with verifiable owner authorization required.', 403)
  const allowed = ['parent', 'decision', 'rationale', 'linkedTickets', 'priority', 'revisitDate', 'ref', 'directed', 'ownerAuthId', 'latest', 'requestId', 'reportedModel']
  labCheck(Object.keys(a).every(k => allowed.includes(k)), 'Unknown or restricted field')
  if (a.directed != null) labCheck(role === 'delegate' && a.directed === 'owner', 'Delegated posting permission required', 403)
  const ownerAuthId = a.ownerAuthId != null && a.ownerAuthId !== '' ? labString(a.ownerAuthId, 80, true) : null
  if (!owner) {
    labCheck(
      !!ownerAuthId,
      'A directed flag alone is insufficient; verifiable owner authorization (ownerAuthId) bound to this exact decision is required.',
      403
    )
  }
  labCheck(Number.isSafeInteger(a.parent) && a.parent > 0, 'Valid research ticket ID required')
  const decision = labString(a.decision, 20, true)
  labCheck(labReviewDecisions.includes(decision), 'Decision must be move_forward, wait, or stop')
  const rationale = labString(a.rationale, 1000, true)
  const ref = labString(a.ref, 300)
  const model = reportedModel(a)
  if (a.latest != null) labCheck(Number.isSafeInteger(a.latest) && a.latest > 0)
  await ensureResearchReview(db)
  const root = await db.prepare('SELECT c.*,l.title,l.kind FROM lab_current c JOIN lab_log l ON l.id=c.root WHERE c.root=?').bind(a.parent).first()
  labCheck(root, 'Use an existing root ID', 404)
  labCheck(root.kind === 'research', 'Implementation review applies to research tickets only', 400)
  const linkedTickets = await validateLinkedImplementationTickets(db, a.parent, a.linkedTickets)
  const priority = a.priority != null && a.priority !== '' ? labString(a.priority, 20, true) : null
  if (priority) labCheck(labReviewPriorities.includes(priority), 'Priority must be urgent, high, medium, or low')
  const revisitDate = labIsoDate(a.revisitDate, decision === 'wait')
  if (decision === 'move_forward') {
    labCheck(linkedTickets.length > 0, 'Move Forward requires at least one linked implementation ticket ID')
    labCheck(!!priority, 'Move Forward requires a priority (urgent, high, medium, or low)')
    labCheck(!revisitDate, 'Move Forward cannot include revisitDate')
  }
  if (decision === 'stop') labCheck(!revisitDate, 'Stop cannot include revisitDate')
  const linkedJson = linkedTickets.length ? JSON.stringify(linkedTickets) : null
  const targetState = decision === 'wait' ? 'resolved' : 'closed'
  const header = decision === 'move_forward' ? '[Implementation Review: MOVE FORWARD | Priority: ' + priority + ' | Linked: ' + linkedTickets.map(id => '#' + id).join(', ') + ']' :
    decision === 'wait' ? '[Implementation Review: WAIT | Revisit: ' + revisitDate + ']' : '[Implementation Review: STOP]'
  const note = (header + '\n' + rationale).slice(0, 2000)
  const refParts = [ref, ...linkedTickets.map(id => '#' + id)].filter(Boolean)
  const fullRef = refParts.join(' ').slice(0, 300)
  const userNonce = a.requestId !== undefined ? 'review:' + name + ':' + labString(a.requestId, 90, true) : null

  const checkReplay = async () => {
    if (!userNonce) return null
    const old = await db.prepare('SELECT id,parent,state,note,ref,directed,actor,actorRole,reportedModel FROM lab_log WHERE nonce=?').bind(userNonce).first()
    if (!old) return null
    labCheck(
      old.parent === a.parent &&
      old.state === targetState &&
      old.note === note &&
      old.ref === fullRef &&
      (old.directed ?? null) === (a.directed ?? null) &&
      old.actor === name &&
      (old.reportedModel ?? null) === model,
      'Reused requestId',
      409
    )
    // Never treat a partial write as a successful replay: verify matching lab_research_review row exists.
    const rr = await db.prepare('SELECT decision,rationale,linked_tickets,priority,revisit_date,log_id,auth_id,reviewed_at FROM lab_research_review WHERE root=? AND log_id=?')
      .bind(a.parent, old.id).first()
    labCheck(
      rr && rr.decision === decision && rr.rationale === rationale && (rr.linked_tickets ?? null) === linkedJson && (rr.priority ?? null) === priority && (rr.revisit_date ?? null) === revisitDate,
      'Incomplete or mismatched review transaction; retry cannot replay as success.',
      500
    )
    const cur = await db.prepare('SELECT state,holder,latest FROM lab_current WHERE root=?').bind(a.parent).first()
    labCheck(cur && cur.latest >= old.id, 'State verification failed', 500)
    return {
      id: old.id, parent: a.parent, decision, rationale, linkedTickets, priority, revisitDate,
      ...rr.auth_id ? { ownerAuthId: rr.auth_id } : {},
      actor: old.actor, actorRole: old.actorRole, ...old.reportedModel ? { reportedModel: old.reportedModel } : {},
      state: old.state, current: cur.state, holder: cur.holder ?? null, latest: cur.latest, reviewedAt: rr.reviewed_at, idempotent: true
    }
  }

  const replayed = await checkReplay()
  if (replayed) return replayed

  // Enforce resolved state and optimistic version check before writing.
  if (a.latest != null) labCheck(root.latest === a.latest, 'Task changed. Refresh before updating.', 409)
  labCheck(root.state === 'resolved', 'Research ticket must be in resolved state (awaiting implementation review) before recording a disposition.', 409)

  const now = new Date().toISOString()
  if (!owner) {
    const authRow = await db.prepare('SELECT * FROM lab_research_auth WHERE auth_id=?').bind(ownerAuthId).first()
    labCheck(authRow && authRow.issued_by === 'owner', 'Invalid owner authorization.', 403)
    labCheck(authRow.consumed_at == null, 'Owner authorization has already been used.', 409)
    labCheck(authRow.expires_at > now, 'Owner authorization has expired.', 403)
    labCheck(!authRow.delegate_actor || authRow.delegate_actor === name, 'Owner authorization is bound to a different delegate.', 403)
    labCheck(authRow.root === a.parent, 'Owner authorization is bound to a different research ticket.', 403)
    labCheck(authRow.expected_latest === root.latest, 'Research ticket changed after owner authorization; re-authorize on latest version.', 409)
    labCheck(
      authRow.decision === decision &&
      (authRow.linked_tickets ?? null) === linkedJson &&
      (authRow.priority ?? null) === priority &&
      (authRow.revisit_date ?? null) === revisitDate,
      'Owner authorization does not match the requested decision payload.',
      403
    )
  }

  await labBudget(db)
  const txNonce = userNonce || ('review-tx:' + crypto.randomUUID())
  const x = {
    kind: 'status', state: targetState, parent: a.parent, directed: a.directed, title: root.title, note,
    why: 'Implementation review decision: ' + decision, tags: 'research implementation-review ' + decision, ref: fullRef, nonce: txNonce
  }

  // Atomic batch: status insert + review upsert (+ single-use auth consumption) guarded by version & resolved-state checks.
  const insertLogStmt = owner
    ? db.prepare(
      'INSERT OR IGNORE INTO lab_log(' + labFields + ',actorRole,reportedModel) SELECT ?,?,?,?,?,?,?,?,?,?,?,?,? ' +
      "WHERE EXISTS(SELECT 1 FROM lab_current WHERE root=? AND state='resolved' AND latest=?)"
    ).bind(...labValues(name, x), role, model, a.parent, root.latest)
    : db.prepare(
      'INSERT OR IGNORE INTO lab_log(' + labFields + ',actorRole,reportedModel) SELECT ?,?,?,?,?,?,?,?,?,?,?,?,? ' +
      "WHERE EXISTS(SELECT 1 FROM lab_current WHERE root=? AND state='resolved' AND latest=?) " +
      "AND EXISTS(SELECT 1 FROM lab_research_auth WHERE auth_id=? AND root=? AND expected_latest=? AND decision=? " +
      "AND COALESCE(linked_tickets,'')=? AND COALESCE(priority,'')=? AND COALESCE(revisit_date,'')=? " +
      "AND (delegate_actor IS NULL OR delegate_actor=?) AND consumed_at IS NULL AND expires_at>?)"
    ).bind(
      ...labValues(name, x), role, model,
      a.parent, root.latest,
      ownerAuthId, a.parent, root.latest, decision,
      linkedJson ?? '', priority ?? '', revisitDate ?? '',
      name, now
    )

  const upsertReviewStmt = db.prepare(
    'INSERT OR REPLACE INTO lab_research_review(root,decision,rationale,linked_tickets,priority,revisit_date,reviewer,reviewer_role,reported_model,reviewed_at,log_id,auth_id) ' +
    'SELECT ?,?,?,?,?,?,?,?,?,?,l.id,? FROM lab_log l WHERE l.nonce=? AND l.parent=? AND l.id>?'
  ).bind(a.parent, decision, rationale, linkedJson, priority, revisitDate, name, role, model, now, ownerAuthId, txNonce, a.parent, root.latest)

  const batchStmts = [insertLogStmt, upsertReviewStmt]
  if (ownerAuthId) {
    batchStmts.push(
      db.prepare(
        'UPDATE lab_research_auth SET consumed_at=?,consumed_by=?,consumed_log_id=(SELECT id FROM lab_log WHERE nonce=?) ' +
        'WHERE auth_id=? AND consumed_at IS NULL AND EXISTS(SELECT 1 FROM lab_log WHERE nonce=? AND parent=? AND id>?)'
      ).bind(now, name, txNonce, ownerAuthId, txNonce, a.parent, root.latest)
    )
  }

  await db.batch(batchStmts)

  const inserted = await db.prepare('SELECT id FROM lab_log WHERE nonce=? AND parent=? AND id>?').bind(txNonce, a.parent, root.latest).first()
  if (!inserted?.id) {
    const r2 = await checkReplay()
    if (r2) return r2
    labCheck(false, 'Task changed or already reviewed. Refresh first.', 409)
  }

  const persistedReview = await db.prepare('SELECT log_id FROM lab_research_review WHERE root=? AND log_id=?').bind(a.parent, inserted.id).first()
  labCheck(persistedReview?.log_id === inserted.id, 'Atomic review verification failed', 500)
  const after = await db.prepare('SELECT state,holder,latest FROM lab_current WHERE root=?').bind(a.parent).first()
  labCheck(after && after.latest >= inserted.id, 'State verification failed', 500)
  return {
    id: inserted.id, parent: a.parent, decision, rationale, linkedTickets, priority, revisitDate,
    ...ownerAuthId ? { ownerAuthId } : {},
    actor: name, actorRole: role, ...model ? { reportedModel: model } : {},
    ...x.directed ? { directed: x.directed } : {},
    previousState: root.state, state: targetState, current: after.state, holder: after.holder ?? null, latest: after.latest, reviewedAt: now
  }
}

const serviceRegistryDDL = [
  "CREATE TABLE IF NOT EXISTS lab_services(id TEXT PRIMARY KEY,name TEXT NOT NULL,url TEXT NOT NULL,canonical_url TEXT NOT NULL UNIQUE,category TEXT NOT NULL,capabilities TEXT NOT NULL DEFAULT '',free_tier_limits TEXT NOT NULL,credit_card_required TEXT NOT NULL,potential_value TEXT NOT NULL,status TEXT NOT NULL,rejection_rationale TEXT,inventory_ref TEXT,tickets TEXT NOT NULL,last_verified TEXT NOT NULL,reverify_days INTEGER NOT NULL DEFAULT 90,evidence TEXT,retired_at TEXT,retired_by TEXT,deterioration_flag INTEGER NOT NULL DEFAULT 0,deterioration_note TEXT,deterioration_at TEXT,deterioration_by TEXT,dismissed INTEGER NOT NULL DEFAULT 0,dismissed_by TEXT,dismissed_at TEXT,dismiss_reason TEXT,created_by TEXT NOT NULL,created_role TEXT,created_at TEXT NOT NULL,updated_by TEXT NOT NULL,updated_role TEXT,reported_model TEXT,updated_at TEXT NOT NULL)",
  "CREATE INDEX IF NOT EXISTS lab_services_status ON lab_services(status,dismissed,id)",
  "CREATE TABLE IF NOT EXISTS lab_service_audit(id INTEGER PRIMARY KEY AUTOINCREMENT,ts TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),service_id TEXT NOT NULL,action TEXT NOT NULL,actor TEXT NOT NULL,actor_role TEXT,reported_model TEXT,summary TEXT NOT NULL,changes TEXT,nonce TEXT UNIQUE)",
  "CREATE INDEX IF NOT EXISTS lab_service_audit_sid ON lab_service_audit(service_id,id)"
]
// Canonical seed from PR #36 (lab/service-research-registry.json, 23 services).
const labServiceSeed = [
  ['freeai', 'FreeAI.com', 'https://www.freeai.com/', 'inference', 'OpenAI-compatible LLM inference and model routing', 'Unverified — pending isolated POC and quota/terms audit under #239.', 'unknown', 'Zero-cost interchangeable OpenAI-compatible inference and model routing fallback for RBLVNT agents.', 'candidate', null, null, [239], '2026-12-23', 60],
  ['upstash-redis-qstash', 'Upstash Redis & QStash', 'https://upstash.com/', 'scheduling-queue', 'Serverless Redis caching, async job queues, retries', 'Unverified — pending zero-card, daily quota, and billing-risk audit under #240.', 'unknown', 'Asynchronous job queues, durable retries, and serverless caching alongside Cloudflare Workers Free.', 'candidate', null, null, [240], '2026-12-23', 90],
  ['sentry', 'Sentry', 'https://sentry.io/', 'observability', 'Error tracking, release diagnostics, agent-readable error API', 'Unverified — pending Developer free-tier event caps, zero-card check, and agent-readable error API audit under #240.', 'unknown', 'Structured, agent-readable error capture and release diagnostics for Workers and web tools.', 'candidate', null, null, [240], '2026-12-23', 90],
  ['posthog', 'PostHog', 'https://posthog.com/', 'analytics', 'Product analytics and feature event tracking', 'Unverified — pending free event quota, privacy alignment, and card-requirement check under #240.', 'unknown', "Product analytics for web tools, evaluated against RBLVNT's minimal-tracking and D1 Observatory approach.", 'candidate', null, null, [240], '2026-12-23', 90],
  ['sec-edgar', 'SEC EDGAR API', 'https://www.sec.gov/edgar/sec-api-documentation', 'data-feed', 'US issuer SEC filings, XBRL company facts, submissions', 'Public government API; requires descriptive User-Agent header and fair-access rate limit (max 10 req/sec).', 'no', 'Official US issuer filings and XBRL company facts powering company_filings; #240 assesses deeper coverage.', 'adopted', null, 'SEC EDGAR', [240], '2026-12-23', 180],
  ['treasury-fiscal-data', 'US Treasury Fiscal Data API', 'https://fiscaldata.treasury.gov/api-documentation/', 'data-feed', 'Federal debt, Treasury cash balance (TGA), macro fiscal datasets', 'Public US government open data API (no API key required); exact pagination/rate ceilings pending verification under #240.', 'no', 'Clean JSON endpoints for federal debt, Treasury cash balance (TGA), and macro datasets to strengthen Risk Monitor and macro tools.', 'candidate', null, null, [240], '2026-12-23', 180],
  ['frankfurter', 'Frankfurter FX API', 'https://frankfurter.dev/', 'data-feed', 'ECB daily reference exchange rates JSON API', 'Open-source ECB reference exchange-rate API; exact rate limits and self-hosting options pending verification under #240.', 'no', 'Redundant public daily FX feed to cross-check or supplement Federal Reserve H.10 currency data.', 'candidate', null, null, [240], '2026-12-23', 180],
  ['val-town', 'Val Town', 'https://www.val.town/', 'compute-storage', 'Hosted JS/TS cron and HTTP endpoint prototyping', 'Unverified — intern claims pending independent verification under #240.', 'unknown', 'Lightweight hosted JS/TS cron and HTTP prototyping; compare against Cloudflare Workers and GitHub Actions.', 'candidate', null, null, [240], '2026-12-23', 90],
  ['cerebras', 'Cerebras Inference', 'https://www.cerebras.ai/', 'inference', 'High-speed LLM inference API', 'Unverified — intern claims on free daily token quota and card requirements pending check under #240.', 'unknown', 'High-speed LLM inference fallback candidate for scheduled synthesis jobs.', 'candidate', null, null, [240], '2026-12-23', 60],
  ['cloudflare-r2-zero-trust', 'Cloudflare R2 & Zero Trust', 'https://developers.cloudflare.com/r2/', 'compute-storage', 'S3-compatible object storage and Zero Trust access gating', 'Unverified — R2 requires payment method on file even for 10 GB free allowance; verify billing-protection rules under #240 and #221.', 'yes', 'Object storage for large historical snapshots and access gating, subject to zero-surprise-billing policy.', 'candidate', null, null, [240, 221], '2026-12-23', 90],
  ['qdrant-cloud', 'Qdrant Cloud', 'https://qdrant.tech/cloud/', 'compute-storage', 'Managed vector search cluster', 'Unverified — intern claims on 1 GB free cluster, suspension policy, and card requirement pending check under #240.', 'unknown', 'Managed vector search if FTS5 in D1 becomes insufficient for semantic archive search.', 'candidate', null, null, [240], '2026-12-23', 90],
  ['nvidia-nim', 'NVIDIA NIM', 'https://build.nvidia.com/', 'inference', 'Hosted LLM inference endpoints', 'Unverified — evaluate strictly as fallback inference option for Glitch under #123.', 'unknown', 'Fallback LLM inference when primary Workers AI, Groq, or OpenRouter quotas exhaust.', 'candidate', null, null, [123], '2026-12-23', 60],
  ['ovhcloud-ai-endpoints', 'OVHcloud AI Endpoints', 'https://endpoints.ai.cloud.ovh.net/', 'inference', 'Hosted LLM inference endpoints', 'Unverified — evaluate strictly as fallback inference option under #123.', 'unknown', 'Fallback hosted LLM inference option for Glitch synthesis.', 'candidate', null, null, [123], '2026-12-23', 60],
  ['context7-mcp', 'Context7 MCP', 'https://context7.com/', 'developer-tools', 'Up-to-date library documentation lookup via MCP', 'Unverified — evaluate free MCP documentation lookup quotas and terms under #123.', 'unknown', 'Up-to-date library documentation lookup for contributor agents.', 'candidate', null, null, [123], '2026-12-23', 90],
  ['kaggle-free-gpus', 'Kaggle Free GPUs', 'https://www.kaggle.com/', 'compute-storage', 'Free weekly GPU notebook compute', 'Unverified — evaluate weekly GPU quota, phone verification, and non-automated experimentation fit under #123.', 'unknown', 'Zero-cost GPU notebook compute for offline research experiments.', 'candidate', null, null, [123], '2026-12-23', 90],
  ['opencode', 'OpenCode', 'https://opencode.ai/', 'agent-workflow', 'Open-source coding agent CLI with BYOK and MCP', 'Unverified — open-source coding agent CLI; verify MCP compatibility and provider bring-your-own-key setup under #123.', 'no', 'Independent contributor agent workflow fallback.', 'candidate', null, null, [123], '2026-12-23', 90],
  ['hermes-agent', 'Hermes Agent', 'https://github.com/RitOnchain/open-fable-alternatives', 'agent-workflow', 'Open-source contributor agent workflow', 'Unverified — evaluate maturity, licensing, and MCP workflow fit under #123.', 'unknown', 'Independent contributor/agent workflow fallback.', 'candidate', null, null, [123], '2026-12-23', 90],
  ['tmdb-api', 'TMDB API (The Movie Database)', 'https://developer.themoviedb.org/', 'streaming-metadata', 'US streaming flatrate availability, posters, ratings, runtimes', 'Free for non-commercial use with mandatory TMDB logo/text attribution; US watch/providers flatrate filtering included (~35 calls/night well within limits).', 'no', 'Primary permitted zero-cost automated nightly catalog source for Movie Night US flatrate availability, posters, ratings, and runtimes.', 'evaluated', null, null, [217, 218], '2026-12-23', 90],
  ['watchmode-api', 'Watchmode API', 'https://api.watchmode.com/', 'streaming-metadata', 'US streaming availability, critic/user scores, upcoming releases', 'Free Developer plan: 2,500 credits/month, up to 3 countries, non-commercial use with visible Watchmode attribution; stops/throttles at cap with no overage billing.', 'no', 'Secondary permitted zero-cost streaming availability, critic/user score, and upcoming-release feed for Movie Night (~150 credits/mo).', 'evaluated', null, null, [217, 218], '2026-12-23', 90],
  ['justwatch', 'JustWatch', 'https://www.justwatch.com/', 'streaming-metadata', 'Upcoming streaming releases and leaving-soon catalog', 'Unverified — public partner API is commercial; free US availability data is indirectly accessible via TMDB watch/providers. Pending #218 check.', 'unknown', 'Upcoming streaming release and leaving-soon coverage for Movie Night.', 'candidate', null, null, [218], '2026-12-23', 90],
  ['streamguide', 'StreamGuide', 'https://www.streamguide.io/', 'streaming-metadata', 'Upcoming streaming movie releases feed', 'Unverified — pending endpoint, US coverage, and reuse-terms evaluation under #218.', 'unknown', 'Alternative feed candidate for upcoming streaming movie releases.', 'candidate', null, null, [218], '2026-12-23', 90],
  ['rottentomatoes-scraping', 'Rotten Tomatoes (Automated Scraping)', 'https://www.rottentomatoes.com/', 'streaming-metadata', 'Critics/audience scores and streaming listings (rejected ToS)', 'No free public API; commercial API requires paid Fabric Origin license.', 'yes', 'Automated critics/audience score and streaming refresh for Movie Night.', 'rejected', 'Fandango Media Terms of Use explicitly prohibit automated scraping, data mining, and redistribution of Rotten Tomatoes scores, posters, and listings; official API requires a paid commercial Fabric Origin agreement.', null, [217, 218], '2026-12-23', 180],
  ['quant-trading-vault', 'The Quant Trading Vault', 'https://github.com/brainbrick-trades/The-Quant-Trading-Vault', 'quant-research', 'Quantitative trading indicators and market regime signals', 'Public GitHub repository; per-strategy provenance and licensing pending audit under #237.', 'no', 'Research reference for regime detection and Risk Monitor indicator ideas (deferred until core feed foundation is strengthened).', 'candidate', null, null, [237], '2026-12-23', 180]
]

export async function ensureServiceRegistry(db) {
  const exists = await db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='lab_service_audit'").first()
  if (!exists) await db.batch(serviceRegistryDDL.map(sql => db.prepare(sql)))
  if (await db.prepare("SELECT id FROM lab_service_audit WHERE nonce='seed:service-registry-v1'").first()) return
  const seedTs = '2026-12-23T21:17:21.127Z'
  const stmts = labServiceSeed.map(([id, name, url, category, capabilities, freeTierLimits, card, potentialValue, status, rationale, invRef, tickets, lastVerified, reverifyDays]) => {
    const { canonical } = normalizeServiceUrl(url)
    return db.prepare(
      'INSERT OR IGNORE INTO lab_services(id,name,url,canonical_url,category,capabilities,free_tier_limits,credit_card_required,potential_value,status,rejection_rationale,inventory_ref,tickets,last_verified,reverify_days,created_by,created_role,created_at,updated_by,updated_role,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)'
    ).bind(id, name, url, canonical, category, capabilities, freeTierLimits, card, potentialValue, status, rationale, invRef, JSON.stringify(tickets), lastVerified, reverifyDays, 'migration', 'system', seedTs, 'migration', 'system', seedTs)
  })
  stmts.push(db.prepare("INSERT OR IGNORE INTO lab_service_audit(service_id,action,actor,actor_role,summary,nonce) VALUES('*','seed','migration','system',?,?)")
    .bind('Seeded ' + labServiceSeed.length + ' canonical services from PR #36 (lab/service-research-registry.json)', 'seed:service-registry-v1'))
  await db.batch(stmts)
}

function formatServiceRow(r, today) {
  const todayMs = Date.parse(today + 'T00:00:00Z')
  const verifiedMs = Date.parse(r.last_verified + 'T00:00:00Z')
  const cadence = r.reverify_days || 90
  const ageDays = Number.isFinite(verifiedMs) ? Math.floor((todayMs - verifiedMs) / DAY_MS) : 0
  const reverifyBy = Number.isFinite(verifiedMs) ? new Date(verifiedMs + cadence * DAY_MS).toISOString().slice(0, 10) : null
  const overdue = !['rejected', 'retired'].includes(r.status) && ageDays >= cadence
  return {
    id: r.id, name: r.name, url: r.url, category: r.category, capabilities: r.capabilities || '', freeTierLimits: r.free_tier_limits,
    creditCardRequired: r.credit_card_required, potentialValue: r.potential_value, status: r.status,
    rejectionRationale: r.rejection_rationale ?? null, inventoryRef: r.inventory_ref ?? null,
    tickets: JSON.parse(r.tickets || '[]'), lastVerified: r.last_verified, reverifyDays: cadence, ageDays, reverifyBy, overdue,
    evidence: r.evidence ?? null, ...r.retired_at ? { retiredAt: r.retired_at, retiredBy: r.retired_by } : {},
    deteriorationFlag: !!r.deterioration_flag, ...r.deterioration_flag ? { deteriorationNote: r.deterioration_note, deteriorationAt: r.deterioration_at, deteriorationBy: r.deterioration_by } : {},
    dismissed: !!r.dismissed, ...r.dismissed ? { dismissedBy: r.dismissed_by, dismissedAt: r.dismissed_at, dismissReason: r.dismiss_reason ?? null } : {},
    createdBy: r.created_by, createdAt: r.created_at, updatedBy: r.updated_by, ...r.updated_role ? { updatedRole: r.updated_role } : {},
    ...r.reported_model ? { reportedModel: r.reported_model } : {}, updatedAt: r.updated_at
  }
}

export async function labServiceSearch(db, a = {}) {
  const allowed = ['id', 'q', 'category', 'status', 'creditCardRequired', 'ticket', 'view', 'overdueOnly', 'includeDismissed', 'includeInactive', 'limit', 'offset']
  labCheck(Object.keys(a).every(k => allowed.includes(k)), 'Unknown filter field')
  const id = a.id != null && a.id !== '' ? labString(a.id, 64, true) : ''
  if (id) labCheck(labSlug.test(id), 'Invalid service id slug')
  const qTerms = labString(a.q, 160).toLowerCase().split(/\s+/).filter(Boolean)
  const category = labString(a.category, 41)
  const status = labString(a.status, 20)
  if (status) labCheck(labServiceStatuses.includes(status), 'Invalid status')
  const card = labString(a.creditCardRequired, 10)
  if (card) labCheck(labServiceCardValues.includes(card), 'Invalid creditCardRequired')
  if (a.ticket != null) labCheck(Number.isSafeInteger(a.ticket) && a.ticket > 0, 'Invalid ticket')
  const explicitInactive = ['rejected', 'retired'].includes(status)
  const view = a.view != null && a.view !== '' ? labString(a.view, 20, true) : (id || explicitInactive ? 'all' : 'active')
  labCheck(labServiceViews.includes(view), 'Invalid view')
  const overdueOnly = a.overdueOnly === true
  const includeDismissed = a.includeDismissed === true
  const includeInactive = a.includeInactive === true
  if (a.overdueOnly !== undefined) labCheck(typeof a.overdueOnly === 'boolean')
  if (a.includeDismissed !== undefined) labCheck(typeof a.includeDismissed === 'boolean')
  if (a.includeInactive !== undefined) labCheck(typeof a.includeInactive === 'boolean')
  const limit = a.limit ?? 25, offset = a.offset ?? 0
  labCheck(Number.isInteger(limit) && limit > 0 && limit <= 50 && Number.isInteger(offset) && offset >= 0)
  await ensureServiceRegistry(db)
  const today = new Date().toISOString().slice(0, 10)
  const { results } = await db.prepare('SELECT * FROM lab_services ORDER BY updated_at DESC, id ASC').all()
  const all = results.map(r => formatServiceRow(r, today))
  const categories = [...new Set(all.map(s => s.category))].sort()
  const counts = {
    all: all.length,
    unusedLeads: all.filter(s => ['candidate', 'evaluated'].includes(s.status) && !s.dismissed).length,
    adopted: all.filter(s => s.status === 'adopted').length,
    overdue: all.filter(s => s.overdue).length,
    deteriorated: all.filter(s => s.status === 'adopted' && s.deteriorationFlag).length,
    dismissed: all.filter(s => s.dismissed).length,
    inactive: all.filter(s => ['rejected', 'retired'].includes(s.status)).length
  }
  const matches = all.filter(s => {
    if (id && s.id !== id) return false
    if (view === 'unused_leads' && (!['candidate', 'evaluated'].includes(s.status) || s.dismissed)) return false
    if (view === 'active') {
      if (!includeInactive && ['rejected', 'retired'].includes(s.status)) return false
      if (!includeDismissed && s.dismissed) return false
    }
    if (view === 'overdue' && !s.overdue) return false
    if (view === 'adopted' && s.status !== 'adopted') return false
    if (view === 'dismissed' && !s.dismissed) return false
    if (view === 'inactive' && !['rejected', 'retired'].includes(s.status)) return false
    if (overdueOnly && !s.overdue) return false
    if (category && s.category !== category) return false
    if (status && s.status !== status) return false
    if (card && s.creditCardRequired !== card) return false
    if (a.ticket != null && !s.tickets.includes(a.ticket)) return false
    if (qTerms.length) {
      const hay = [s.id, s.name, s.url, s.category, s.capabilities, s.freeTierLimits, s.potentialValue, s.rejectionRationale, s.inventoryRef, s.evidence, s.deteriorationNote, s.dismissReason, s.updatedBy].filter(Boolean).join(' ').toLowerCase()
      if (!qTerms.every(t => hay.includes(t))) return false
    }
    return true
  })
  matches.sort((x, y) => (Number(y.deteriorationFlag) - Number(x.deteriorationFlag)) || (Number(y.overdue) - Number(x.overdue)) || x.name.localeCompare(y.name))
  const out = { asOf: new Date().toISOString(), today, total: matches.length, next: offset + limit < matches.length ? offset + limit : null, counts, categories, items: matches.slice(offset, offset + limit) }
  if (id) {
    const hist = await db.prepare('SELECT id,ts,action,actor,actor_role AS actorRole,reported_model AS reportedModel,summary,changes FROM lab_service_audit WHERE service_id=? ORDER BY id DESC LIMIT 25').bind(id).all()
    out.audit = hist.results.map(h => ({ id: h.id, ts: h.ts, action: h.action, actor: h.actor, ...h.actorRole ? { actorRole: h.actorRole } : {}, ...h.reportedModel ? { reportedModel: h.reportedModel } : {}, summary: h.summary, ...h.changes ? { changes: JSON.parse(h.changes) } : {} }))
  }
  return out
}

async function serviceAuditBudget(db) {
  const r = await db.prepare("SELECT count(*) AS n FROM lab_service_audit WHERE ts>=date('now')").all()
  labCheck(r.results[0].n < 500, 'Service registry daily write limit reached. Resume after UTC midnight.', 429)
}

export async function labServiceUpsert(db, user, a, { labBudget }) {
  const { name, role } = user
  labCheck(['owner', 'writer', 'delegate'].includes(role), 'Writer access required', 403)
  const allowed = ['id', 'name', 'url', 'category', 'capabilities', 'freeTierLimits', 'creditCardRequired', 'potentialValue', 'status', 'rejectionRationale', 'inventoryRef', 'tickets', 'lastVerified', 'reverifyDays', 'evidence', 'deteriorationFlag', 'deteriorationNote', 'requestId', 'reportedModel']
  labCheck(Object.keys(a).every(k => allowed.includes(k)), 'Unknown or restricted field')
  const id = labString(a.id, 64, true)
  labCheck(labSlug.test(id), 'Service id must be lowercase slug [a-z0-9-], 2-64 chars')
  const model = reportedModel(a)
  await ensureServiceRegistry(db)
  const today = new Date().toISOString().slice(0, 10)
  const fingerprint = JSON.stringify(Object.fromEntries(allowed.filter(k => k !== 'requestId' && a[k] !== undefined).map(k => [k, a[k]])))
  const nonce = a.requestId !== undefined ? 'svc:' + name + ':' + labString(a.requestId, 90, true) : null
  if (nonce) {
    const old = await db.prepare('SELECT id,service_id,action,changes FROM lab_service_audit WHERE nonce=?').bind(nonce).first()
    if (old) {
      const prev = old.changes ? JSON.parse(old.changes) : null
      labCheck(old.service_id === id && prev?.fingerprint === fingerprint, 'Reused requestId', 409)
      const cur = await db.prepare('SELECT * FROM lab_services WHERE id=?').bind(id).first()
      labCheck(cur, 'Service record missing for audit replay', 500)
      return { action: old.action, auditId: old.id, service: formatServiceRow(cur, today), idempotent: true }
    }
  }
  const existing = await db.prepare('SELECT * FROM lab_services WHERE id=?').bind(id).first()
  const sName = a.name !== undefined ? labString(a.name, 120, true) : (existing ? existing.name : labString('', 120, true))
  const urlInfo = a.url !== undefined ? normalizeServiceUrl(a.url) : (existing ? { url: existing.url, canonical: existing.canonical_url } : normalizeServiceUrl(''))
  const dup = await db.prepare('SELECT id,name,status,dismissed,rejection_rationale FROM lab_services WHERE canonical_url=? AND id<>?').bind(urlInfo.canonical, id).first()
  labCheck(!dup, 'Duplicate service detected: URL matches existing service "' + dup?.id + '" (' + dup?.name + ', status: ' + dup?.status + (dup?.dismissed ? ', dismissed' : '') + '). Update that id instead of creating a duplicate.', 409)
  const category = a.category !== undefined ? labString(a.category, 41, true) : (existing ? existing.category : labString('', 41, true))
  labCheck(labCategory.test(category), 'Category must be lowercase slug [a-z0-9-]')
  const capabilities = a.capabilities !== undefined ? labString(a.capabilities, 400) : (existing ? existing.capabilities : '')
  const freeTierLimits = a.freeTierLimits !== undefined ? labString(a.freeTierLimits, 600, true) : (existing ? existing.free_tier_limits : labString('', 600, true))
  const card = a.creditCardRequired !== undefined ? labString(a.creditCardRequired, 10, true) : (existing ? existing.credit_card_required : labString('', 10, true))
  labCheck(labServiceCardValues.includes(card), 'creditCardRequired must be yes, no, or unknown')
  const potentialValue = a.potentialValue !== undefined ? labString(a.potentialValue, 600, true) : (existing ? existing.potential_value : labString('', 600, true))
  const status = a.status !== undefined ? labString(a.status, 20, true) : (existing ? existing.status : labString('', 20, true))
  labCheck(labServiceStatuses.includes(status), 'status must be candidate, evaluated, adopted, rejected, or retired')
  const wasInactive = existing && ['rejected', 'retired'].includes(existing.status)
  const reactivating = wasInactive && !['rejected', 'retired'].includes(status)
  const retiring = status === 'retired' && (!existing || existing.status !== 'retired')
  let rationale = a.rejectionRationale !== undefined ? (a.rejectionRationale === null ? null : labString(a.rejectionRationale, 600) || null) : (existing ? existing.rejection_rationale : null)
  if (reactivating && a.rejectionRationale === undefined) rationale = null
  if (['rejected', 'retired'].includes(status)) labCheck(typeof rationale === 'string' && rationale.length >= 10, 'Rejected or retired service requires rejectionRationale (at least 10 characters)')
  else labCheck(rationale === null, 'Non-rejected/non-retired service must omit or null rejectionRationale')
  const invRef = a.inventoryRef !== undefined ? (a.inventoryRef === null ? null : labString(a.inventoryRef, 120) || null) : (existing ? existing.inventory_ref : null)
  if (status === 'adopted') labCheck(typeof invRef === 'string' && invRef.length > 0, 'Adopted service must link inventoryRef to existing inventory')
  let tickets = existing ? JSON.parse(existing.tickets || '[]') : []
  if (a.tickets !== undefined) {
    labCheck(Array.isArray(a.tickets) && a.tickets.length > 0 && a.tickets.length <= 20, 'tickets must be a non-empty array of positive integers')
    for (const tid of a.tickets) {
      labCheck(Number.isSafeInteger(tid) && tid > 0, 'tickets must contain positive integers only')
      if (!tickets.includes(tid)) tickets.push(tid)
    }
  }
  labCheck(tickets.length > 0, 'At least one source Lab ticket ID is required')
  tickets.sort((x, y) => x - y)
  const lastVerified = a.lastVerified !== undefined ? labIsoDate(a.lastVerified, true) : (existing ? existing.last_verified : today)
  if (reactivating) labCheck(a.lastVerified !== undefined && lastVerified >= existing.last_verified, 'Reactivating a rejected or retired service requires a fresh lastVerified date (>= ' + existing.last_verified + ')')
  const reverifyDays = a.reverifyDays !== undefined ? a.reverifyDays : (existing ? existing.reverify_days : 90)
  labCheck(Number.isInteger(reverifyDays) && reverifyDays >= 7 && reverifyDays <= 365, 'reverifyDays must be an integer between 7 and 365')
  const evidence = a.evidence !== undefined ? (a.evidence === null ? null : labString(a.evidence, 400) || null) : (existing ? existing.evidence : null)
  let detFlag = existing ? existing.deterioration_flag : 0
  let detNote = existing ? existing.deterioration_note : null
  let detAt = existing ? existing.deterioration_at : null
  let detBy = existing ? existing.deterioration_by : null
  if (a.deteriorationFlag !== undefined) {
    labCheck(typeof a.deteriorationFlag === 'boolean', 'deteriorationFlag must be boolean')
    if (a.deteriorationFlag) {
      labCheck(status === 'adopted', 'deteriorationFlag applies only to adopted services')
      detNote = labString(a.deteriorationNote, 500, true)
      labCheck(detNote.length >= 10, 'deteriorationNote must be at least 10 characters')
      detFlag = 1; detAt = new Date().toISOString(); detBy = name
    } else {
      detFlag = 0; detNote = null; detAt = null; detBy = null
    }
  } else if (status !== 'adopted') {
    detFlag = 0; detNote = null; detAt = null; detBy = null
  }
  const now = new Date().toISOString()
  const retiredAt = status === 'retired' ? (existing?.retired_at || now) : null
  const retiredBy = status === 'retired' ? (existing?.retired_by || name) : null
  await labBudget(db)
  await serviceAuditBudget(db)
  const action = !existing ? 'created' : reactivating ? 'reactivated' : retiring ? 'retired' : (a.deteriorationFlag === true ? 'flagged_deterioration' : a.deteriorationFlag === false && existing?.deterioration_flag ? 'cleared_deterioration' : 'updated')
  const summary = (!existing ? 'Added ' : reactivating ? 'Reactivated ' : retiring ? 'Retired ' : a.deteriorationFlag === true ? 'Flagged deterioration on ' : a.deteriorationFlag === false && existing?.deterioration_flag ? 'Cleared deterioration flag on ' : 'Updated ') + sName + ' (' + status + ')'
  const changesObj = { fingerprint, previousStatus: existing?.status ?? null, status, previousRationale: existing?.rejection_rationale ?? null, tickets, lastVerified, deteriorationFlag: !!detFlag }
  const txNonce = nonce || ('svc-tx:' + crypto.randomUUID())

  // Atomic commit of service mutation + audit entry.
  const svcStmt = !existing
    ? db.prepare(
      'INSERT INTO lab_services(id,name,url,canonical_url,category,capabilities,free_tier_limits,credit_card_required,potential_value,status,rejection_rationale,inventory_ref,tickets,last_verified,reverify_days,evidence,retired_at,retired_by,deterioration_flag,deterioration_note,deterioration_at,deterioration_by,created_by,created_role,created_at,updated_by,updated_role,reported_model,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)'
    ).bind(id, sName, urlInfo.url, urlInfo.canonical, category, capabilities, freeTierLimits, card, potentialValue, status, rationale, invRef, JSON.stringify(tickets), lastVerified, reverifyDays, evidence, retiredAt, retiredBy, detFlag, detNote, detAt, detBy, name, role, now, name, role, model, now)
    : db.prepare(
      'UPDATE lab_services SET name=?,url=?,canonical_url=?,category=?,capabilities=?,free_tier_limits=?,credit_card_required=?,potential_value=?,status=?,rejection_rationale=?,inventory_ref=?,tickets=?,last_verified=?,reverify_days=?,evidence=?,retired_at=?,retired_by=?,deterioration_flag=?,deterioration_note=?,deterioration_at=?,deterioration_by=?,updated_by=?,updated_role=?,reported_model=?,updated_at=? WHERE id=?'
    ).bind(sName, urlInfo.url, urlInfo.canonical, category, capabilities, freeTierLimits, card, potentialValue, status, rationale, invRef, JSON.stringify(tickets), lastVerified, reverifyDays, evidence, retiredAt, retiredBy, detFlag, detNote, detAt, detBy, name, role, model, now, id)

  const auditStmt = db.prepare('INSERT INTO lab_service_audit(service_id,action,actor,actor_role,reported_model,summary,changes,nonce) VALUES(?,?,?,?,?,?,?,?)')
    .bind(id, action, name, role, model, summary, JSON.stringify(changesObj), txNonce)
  await db.batch([svcStmt, auditStmt])

  const audit = await db.prepare('SELECT id FROM lab_service_audit WHERE nonce=?').bind(txNonce).first()
  const saved = await db.prepare('SELECT * FROM lab_services WHERE id=?').bind(id).first()
  return { action, auditId: audit.id, service: formatServiceRow(saved, today) }
}

export async function labServiceDismiss(db, user, a, { labBudget }) {
  const { name, role } = user
  labCheck(['owner', 'writer', 'delegate'].includes(role), 'Writer access required', 403)
  const allowed = ['id', 'action', 'reason', 'requestId', 'reportedModel']
  labCheck(Object.keys(a).every(k => allowed.includes(k)), 'Unknown or restricted field')
  const id = labString(a.id, 64, true)
  labCheck(labSlug.test(id), 'Invalid service id slug')
  const action = labString(a.action, 16, true)
  labCheck(['dismiss', 'restore'].includes(action), 'action must be dismiss or restore')
  const reason = a.reason != null ? labString(a.reason, 400) || null : null
  const model = reportedModel(a)
  await ensureServiceRegistry(db)
  const today = new Date().toISOString().slice(0, 10)
  const fingerprint = JSON.stringify({ id, action, reason, reportedModel: model })
  const nonce = a.requestId !== undefined ? 'svcdism:' + name + ':' + labString(a.requestId, 90, true) : null
  if (nonce) {
    const old = await db.prepare('SELECT id,service_id,action,changes FROM lab_service_audit WHERE nonce=?').bind(nonce).first()
    if (old) {
      const prev = old.changes ? JSON.parse(old.changes) : null
      labCheck(old.service_id === id && prev?.fingerprint === fingerprint, 'Reused requestId', 409)
      const cur = await db.prepare('SELECT * FROM lab_services WHERE id=?').bind(id).first()
      return { action: old.action, auditId: old.id, service: formatServiceRow(cur, today), idempotent: true }
    }
  }
  const existing = await db.prepare('SELECT * FROM lab_services WHERE id=?').bind(id).first()
  labCheck(existing, 'Service not found', 404)
  if (action === 'dismiss') {
    labCheck(existing.status !== 'adopted', 'Adopted services cannot be dismissed from Unused Leads; flag deterioration for implementation review instead.', 409)
    labCheck(!existing.dismissed, 'Lead is already dismissed', 409)
  } else {
    labCheck(!!existing.dismissed, 'Lead is not dismissed', 409)
  }
  await labBudget(db)
  await serviceAuditBudget(db)
  const now = new Date().toISOString()
  const summary = (action === 'dismiss' ? 'Dismissed lead ' : 'Restored lead ') + existing.name + (reason ? ' — ' + reason : '')
  const changesObj = { fingerprint, previousDismissed: !!existing.dismissed, dismissed: action === 'dismiss', reason, priorDismissedBy: existing.dismissed_by ?? null, priorDismissedAt: existing.dismissed_at ?? null }
  const txNonce = nonce || ('svcdism-tx:' + crypto.randomUUID())

  const svcStmt = action === 'dismiss'
    ? db.prepare('UPDATE lab_services SET dismissed=1,dismissed_by=?,dismissed_at=?,dismiss_reason=?,updated_by=?,updated_role=?,reported_model=?,updated_at=? WHERE id=?')
      .bind(name, now, reason, name, role, model, now, id)
    : db.prepare('UPDATE lab_services SET dismissed=0,updated_by=?,updated_role=?,reported_model=?,updated_at=? WHERE id=?')
      .bind(name, role, model, now, id)

  const auditStmt = db.prepare('INSERT INTO lab_service_audit(service_id,action,actor,actor_role,reported_model,summary,changes,nonce) VALUES(?,?,?,?,?,?,?,?)')
    .bind(id, action, name, role, model, summary, JSON.stringify(changesObj), txNonce)
  await db.batch([svcStmt, auditStmt])

  const audit = await db.prepare('SELECT id FROM lab_service_audit WHERE nonce=?').bind(txNonce).first()
  const saved = await db.prepare('SELECT * FROM lab_services WHERE id=?').bind(id).first()
  return { action, auditId: audit.id, service: formatServiceRow(saved, today) }
}

const modelField = { type: 'string', maxLength: 80, description: 'Optional self-reported model name and version. Omit if unknown. Never infer from the contributor account.' }
const researchRegistryReadTools = [
  {
    name: 'lab_research_queue',
    description: 'Read the Open Research queue: active research, completed research awaiting implementation review, and deferred (Wait) research with revisit dates and overdue flags (#296).',
    inputSchema: {
      type: 'object', additionalProperties: false, required: [], properties: {
        q: { type: 'string' },
        bucket: { type: 'string', enum: ['active', 'awaiting_review', 'deferred'] },
        actor: { type: 'string' },
        limit: { type: 'integer' }
      }
    }
  },
  {
    name: 'lab_service_search',
    description: 'Search and read the canonical Service Research Registry and Unused Leads queue (#241/#297/#298/#299/#300). Pass id for single-record detail with audit history. Excludes rejected, retired, and dismissed leads by default unless view/status/flags request them.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: [], properties: {
        id: { type: 'string' },
        q: { type: 'string' },
        category: { type: 'string' },
        status: { type: 'string', enum: labServiceStatuses },
        creditCardRequired: { type: 'string', enum: labServiceCardValues },
        ticket: { type: 'integer' },
        view: { type: 'string', enum: labServiceViews },
        overdueOnly: { type: 'boolean' },
        includeDismissed: { type: 'boolean' },
        includeInactive: { type: 'boolean' },
        limit: { type: 'integer' },
        offset: { type: 'integer' }
      }
    }
  }
]
const serviceRegistryWriteTools = [
  {
    name: 'lab_service_upsert',
    description: 'Create, update, retire, reactivate, or flag deterioration on a canonical Service Research Registry entry (#241/#298/#300). Enforces duplicate URL detection, writer attribution, source ticket preservation, validation, idempotency (requestId), and atomic audit logging. Never hard-deletes or silently resurfaces dismissed leads.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['id'], properties: {
        id: { type: 'string' },
        name: { type: 'string' },
        url: { type: 'string' },
        category: { type: 'string' },
        capabilities: { type: 'string' },
        freeTierLimits: { type: 'string' },
        creditCardRequired: { type: 'string', enum: labServiceCardValues },
        potentialValue: { type: 'string' },
        status: { type: 'string', enum: labServiceStatuses },
        rejectionRationale: { type: 'string' },
        inventoryRef: { type: 'string' },
        tickets: { type: 'array', items: { type: 'integer' }, minItems: 1, maxItems: 20 },
        lastVerified: { type: 'string' },
        reverifyDays: { type: 'integer' },
        evidence: { type: 'string' },
        deteriorationFlag: { type: 'boolean' },
        deteriorationNote: { type: 'string' },
        requestId: { type: 'string' },
        reportedModel: modelField
      }
    }
  },
  {
    name: 'lab_service_dismiss',
    description: 'Dismiss or restore a lead in the Unused Leads queue without deleting its Service Research Registry record (#299). Preserves actor, timestamp, optional reason, and audit history; prevents resurfacing until explicitly restored.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['id', 'action'], properties: {
        id: { type: 'string' },
        action: { type: 'string', enum: ['dismiss', 'restore'] },
        reason: { type: 'string' },
        requestId: { type: 'string' },
        reportedModel: modelField
      }
    }
  }
]
const researchReviewTool = {
  name: 'lab_research_review',
  description: 'Record mandatory Implementation Review disposition for a RESOLVED research ticket (#296): move_forward (requires linked implementation tickets + priority, closes research), wait (requires revisitDate YYYY-MM-DD, keeps visible in Open Research), or stop (records rationale and closes). Requires authenticated owner OR delegate with verifiable ownerAuthId bound to the exact decision (directed flag alone is rejected).',
  inputSchema: {
    type: 'object', additionalProperties: false, required: ['parent', 'decision', 'rationale'], properties: {
      parent: { type: 'integer' },
      decision: { type: 'string', enum: labReviewDecisions },
      rationale: { type: 'string' },
      linkedTickets: { type: 'array', items: { type: 'integer' }, minItems: 1, maxItems: 20 },
      priority: { type: 'string', enum: labReviewPriorities },
      revisitDate: { type: 'string' },
      ref: { type: 'string' },
      directed: { type: 'string' },
      ownerAuthId: { type: 'string' },
      latest: { type: 'integer' },
      requestId: { type: 'string' },
      reportedModel: modelField
    }
  }
}
const researchAuthorizeTool = {
  name: 'lab_research_authorize',
  description: 'Owner-only: issue a single-use, expiring ownerAuthId bound to a specific resolved research ticket, latest event ID, and disposition payload so a delegate can record that exact implementation review decision (#296).',
  inputSchema: {
    type: 'object', additionalProperties: false, required: ['parent', 'decision'], properties: {
      parent: { type: 'integer' },
      decision: { type: 'string', enum: labReviewDecisions },
      linkedTickets: { type: 'array', items: { type: 'integer' }, minItems: 1, maxItems: 20 },
      priority: { type: 'string', enum: labReviewPriorities },
      revisitDate: { type: 'string' },
      delegateActor: { type: 'string' },
      latest: { type: 'integer' },
      ttlMinutes: { type: 'integer' }
    }
  }
}

export function researchRegistryTools(role) {
  if (role === 'owner') return researchRegistryReadTools.concat(serviceRegistryWriteTools, [researchAuthorizeTool, researchReviewTool])
  if (role === 'delegate') return researchRegistryReadTools.concat(serviceRegistryWriteTools, [researchReviewTool])
  if (role === 'writer') return researchRegistryReadTools.concat(serviceRegistryWriteTools)
  return researchRegistryReadTools
}
