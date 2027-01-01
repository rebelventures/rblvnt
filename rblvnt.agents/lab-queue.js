// Lab queue counts (#222), revoked-contributor queue cleanup (#223),
// and Phase 1 search engine (#515 / #606 / #608 / #609 / #613):
// - Stage 0: Exact backend lookup for #ID, bare ID, and 7-40 hex commit SHA (numeric ID precedence, ambiguity handling, child event -> parent resolution)
// - Stage 1: FTS5 BM25 weighted ranking, bounded OR/prefix fallback for sparse hits, indexed FTS5 tag filtering
// - Stage 3: Compact MCP stubs (default on /lab/mcp, full preserved on HTTP /lab), optional total count, and authorized batch lab_get

const IMPORTED_SQL = "(l.actor='migration' AND (l.nonce IN ('seed:v1','seed:capabilities') OR (l.nonce LIKE 'registry:%' AND l.id BETWEEN 1 AND 39)))"
const BASE_COLS = "CASE WHEN " + IMPORTED_SQL + " THEN 'Astra 6.3' END AS preparedBy," +
  'l.id,l.ts,l.actor,l.actorRole,l.reportedModel,l.directed,l.kind,l.title,l.note,l.why,l.tags,l.ref,l.parent,l.state,c.state AS current,c.holder,c.latest'
const CLOSED_SUMMARY = "l.parent IS NULL AND c.state='closed'"
const BM25_ORDER = 'bm25(lab_search,10.0,4.0,3.0,6.0,4.0,1.0,1.0,1.0) ASC, l.id DESC'
const SPARSE_HIT_THRESHOLD = 5
const MAX_SNIPPET_CHARS = 120
const MAX_OFFSET = 10000
const MAX_SHA_SCAN_ROWS = 1000
const MAX_GET_IDS = 20
const MAX_GET_THREAD_ITEMS = 50

function cleanRow(r) {
  return Object.fromEntries(Object.entries(r).filter(([, v]) => v != null && v !== ''))
}

function escapeFtsToken(w) {
  return '"' + String(w).replace(/"/g, '""') + '"'
}

export function parseExactQuery(rawQ) {
  const q = String(rawQ ?? '').trim()
  if (!q) return null
  const hashId = /^#(\d+)$/.exec(q)
  if (hashId) {
    const id = Number(hashId[1])
    return { kind: 'id', query: q, targetId: Number.isSafeInteger(id) && id > 0 ? id : 0, allowShaFallback: false }
  }
  if (/^\d+$/.test(q)) {
    const id = Number(q)
    return {
      kind: 'id',
      query: q,
      targetId: Number.isSafeInteger(id) && id > 0 ? id : 0,
      allowShaFallback: q.length >= 7 && q.length <= 40,
      shaPrefix: q.length >= 7 && q.length <= 40 ? q.toLowerCase() : null,
    }
  }
  if (/^[0-9a-fA-F]{7,40}$/.test(q)) {
    return { kind: 'sha', query: q, shaPrefix: q.toLowerCase() }
  }
  return null
}

function makeSnippet(note, terms = [], maxChars = MAX_SNIPPET_CHARS) {
  const flat = String(note ?? '').replace(/\s+/g, ' ').trim()
  if (!flat) return ''
  if (flat.length <= maxChars) return flat
  let pos = -1
  const lower = flat.toLowerCase()
  for (const t of terms) {
    const idx = lower.indexOf(String(t).toLowerCase())
    if (idx >= 0 && (pos < 0 || idx < pos)) pos = idx
  }
  if (pos < 0 || pos < Math.floor(maxChars * 0.45)) {
    return flat.slice(0, maxChars - 1).trimEnd() + '…'
  }
  const start = Math.max(0, pos - Math.floor(maxChars * 0.35))
  const slice = flat.slice(start, start + maxChars - (start > 0 ? 2 : 1)).trim()
  return (start > 0 ? '…' : '') + slice + (start + maxChars - 2 < flat.length ? '…' : '')
}

export function formatStubItem(row, terms = []) {
  const out = {
    id: row.id,
    ts: row.ts,
    kind: row.kind,
    actor: row.actor,
    title: row.title,
    current: row.current,
    snippet: makeSnippet(row.note, terms),
  }
  if (row.parent != null) out.parent = row.parent
  if (row.parentTitle) out.parentTitle = row.parentTitle
  if (row.parentKind) out.parentKind = row.parentKind
  if (row.state && row.state !== row.current) out.state = row.state
  if (row.holder) out.holder = row.holder
  if (row.latest != null && row.latest !== row.id) out.latest = row.latest
  if (row.directed) out.directed = row.directed
  if (row.preparedBy) out.preparedBy = row.preparedBy
  return out
}

function extractMatchingShas(row, shaPrefix) {
  const re = new RegExp('(?<![0-9a-f])' + shaPrefix + '[0-9a-f]{0,' + (40 - shaPrefix.length) + '}(?![0-9a-f])', 'gi')
  const found = new Set()
  for (const field of [row.ref, row.title, row.note, row.why]) {
    if (!field) continue
    const matches = String(field).match(re)
    if (matches) for (const m of matches) found.add(m.toLowerCase())
  }
  return [...found]
}

function analyzeShaAmbiguity(tokens) {
  const uniq = [...new Set(tokens.map(s => s.toLowerCase()))].sort((a, b) => b.length - a.length || a.localeCompare(b))
  const canonical = []
  for (const t of uniq) {
    if (!canonical.some(c => c.startsWith(t))) canonical.push(t)
  }
  return {
    ambiguous: canonical.length > 1,
    matchedShas: canonical.slice(0, 10),
  }
}

function buildTagFilter(rawTag) {
  const tag = String(rawTag ?? '').trim()
  if (!tag) return null
  const tokens = tag.match(/[\p{L}\p{N}]+/gu)
  const ftsExpr = tokens && tokens.length ? 'tags:(' + tokens.map(escapeFtsToken).join(' ') + ')' : null
  const exactSql = "instr(' '||lower(replace(l.tags,',',' '))||' ',' '||lower(?)||' ')>0"
  return { tag, ftsExpr, exactSql }
}

function appendCommonFilters(a, where, args, labString, labCheck, { includeBefore = true, exactIdMode = false, tagFilter = null } = {}) {
  const add = (s, v) => { where.push(s); args.push(v) }
  if (a.actor) {
    const actor = labString(a.actor, 50)
    if (['astra 6.3', 'astra-6-3'].includes(actor.toLowerCase())) where.push('(' + IMPORTED_SQL + " OR l.actor='astra-6-3')")
    else add('l.actor=?', actor)
  }
  for (const key of ['directed', 'kind']) if (a[key]) add('l.' + key + '=?', labString(a[key], 50))
  if (a.state) {
    add('c.state=?', labString(a.state, 20))
    if (!exactIdMode) where.push('l.parent IS NULL')
  }
  if (tagFilter) add(tagFilter.exactSql, tagFilter.tag)
  if (a.since) add('l.ts>=?', labString(a.since, 30))
  if (a.until) add('l.ts<?', labString(a.until, 30))
  const numericKeys = includeBefore ? ['id', 'thread', 'before', 'after'] : ['id', 'thread', 'after']
  for (const key of numericKeys) if (a[key] != null) {
    labCheck(Number.isSafeInteger(a[key]) && a[key] > 0)
    if (key === 'thread') { add('(l.parent=? OR l.id=?)', a[key]); args.push(a[key]) }
    else add('l.id' + ({ id: '=', before: '<', after: '>' })[key] + '?', a[key])
  }
}

async function fetchParentSummary(db, parentId) {
  const p = await db.prepare(
    'SELECT l.id,l.ts,l.actor,l.actorRole,l.kind,l.title,l.state,c.state AS current,c.holder,c.latest ' +
    'FROM lab_log l JOIN lab_current c ON c.root=l.id WHERE l.id=?'
  ).bind(parentId).first()
  return p ? cleanRow(p) : null
}

function selectSql(from, where, orderBy, { withOffset = false } = {}) {
  return 'SELECT ' + BASE_COLS + ',z.actor AS closedBy,z.ts AS closedAt,z.note AS closeReason FROM ' + from +
    ' JOIN lab_current c ON c.root=coalesce(l.parent,l.id)' +
    ' LEFT JOIN lab_log z ON z.id=c.latest AND ' + CLOSED_SUMMARY + ' ' +
    (where.length ? 'WHERE ' + where.join(' AND ') + ' ' : '') +
    'ORDER BY ' + orderBy + ' LIMIT ?' + (withOffset ? ' OFFSET ?' : '')
}

async function executeShaLookup(db, a, shaPrefix, rawQuery, limit, offset, { fields, includeTotal, maxShaScan = MAX_SHA_SCAN_ROWS, maxOffset = MAX_OFFSET }, labString, labCheck, tagFilter, extraLookup = {}) {
  const where = []
  const args = []
  const shaFts = escapeFtsToken(shaPrefix) + '*'
  const matchExpr = tagFilter?.ftsExpr ? '(' + tagFilter.ftsExpr + ') AND (' + shaFts + ')' : shaFts
  where.push('lab_search MATCH ?')
  args.push(matchExpr)
  appendCommonFilters(a, where, args, labString, labCheck, { includeBefore: false, exactIdMode: true, tagFilter })

  const scanCap = Math.max(1, maxShaScan)
  const offsetCap = Math.max(0, maxOffset)
  const sql = selectSql('lab_search JOIN lab_log l ON l.id=lab_search.rowid', where, 'l.id DESC')
  const { results } = await db.prepare(sql).bind(...args, scanCap + 1).all()
  const scanTruncated = results.length > scanCap
  const scanned = scanTruncated ? results.slice(0, scanCap) : results

  const matched = []
  const allShas = []
  for (const r of scanned) {
    const shas = extractMatchingShas(r, shaPrefix)
    if (!shas.length) continue
    allShas.push(...shas)
    const inRef = extractMatchingShas({ ref: r.ref }, shaPrefix).length > 0
    matched.push({ row: cleanRow(r), inRef })
  }
  matched.sort((x, y) => Number(y.inRef) - Number(x.inRef) || y.row.id - x.row.id)
  const analyzed = analyzeShaAmbiguity(allShas)
  // Never falsely report ambiguous=false when unexamined candidates remain beyond scanCap.
  const ambiguous = analyzed.ambiguous ? true : (scanTruncated ? null : false)
  const matchedShas = analyzed.matchedShas

  const pageRows = matched.slice(offset, offset + limit).map(m => m.row)
  const candidateNext = offset + pageRows.length
  const hasMore = candidateNext < matched.length
  const offsetTruncated = hasMore && candidateNext > offsetCap
  const nextOffset = (hasMore && !offsetTruncated) ? candidateNext : null
  const isTruncated = scanTruncated || offsetTruncated
  const items = fields === 'stub' ? pageRows.map(r => formatStubItem(r, [shaPrefix])) : pageRows
  const note = ambiguous === true
    ? 'Ambiguous commit SHA prefix matched ' + matchedShas.length + ' distinct SHAs; supply more hex characters to narrow.'
    : scanTruncated
      ? 'More than ' + scanCap + ' candidate entries matched prefix "' + shaPrefix + '"; ambiguity and result set may be incomplete. Supply more hex characters to narrow.'
      : offsetTruncated
        ? 'Result pagination reached the maximum offset (' + offsetCap + '); supply more hex characters to narrow.'
        : undefined
  const lookup = {
    kind: 'sha',
    query: rawQuery,
    shaPrefix,
    found: matched.length > 0,
    ambiguous,
    matchedShas,
    ...(isTruncated ? { truncated: true } : {}),
    ...(note ? { note } : {}),
    ...extraLookup,
  }
  return {
    ...(includeTotal ? { total: matched.length } : {}),
    before: null,
    nextOffset,
    ...(isTruncated ? { truncated: true } : {}),
    searchMode: 'exact_sha',
    lookup,
    items,
  }
}

export async function ensureCardsHidden(db) {
  const has = async () => !!await db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='lab_cards' AND sql LIKE '%hidden%'").first()
  if (await has()) return
  try {
    await db.prepare('ALTER TABLE lab_cards ADD COLUMN hidden INTEGER NOT NULL DEFAULT 0').run()
  } catch (error) {
    if (!await has()) throw error
  }
}

export async function labSearch(db, a, labString, labCheck, { transport = 'http', maxShaScan = MAX_SHA_SCAN_ROWS, maxOffset = MAX_OFFSET } = {}) {
  const isMcp = transport === 'mcp'
  const fields = a.fields ?? (isMcp ? 'stub' : 'full')
  labCheck(fields === 'stub' || fields === 'full', 'fields must be stub or full')
  const includeTotal = a.includeTotal ?? !isMcp
  labCheck(typeof includeTotal === 'boolean', 'includeTotal must be boolean')
  const limit = a.limit ?? (isMcp ? 8 : 12)
  labCheck(Number.isInteger(limit) && limit > 0 && limit <= 50)
  const offsetCap = Math.max(0, maxOffset)
  const offset = a.offset ?? 0
  labCheck(Number.isInteger(offset) && offset >= 0 && offset <= offsetCap, 'offset must be an integer 0–' + offsetCap)
  labCheck(!(a.before != null && a.offset != null), 'Use either before or offset for pagination, not both')

  const rawQ = a.q != null ? labString(a.q, 160) : ''
  const tagFilter = a.tag ? buildTagFilter(labString(a.tag, 40)) : null

  // Stage 0: Exact backend lookup for #ID, bare ID, and 7-40 hex commit SHA (independent of pagination)
  if (rawQ && a.id == null && a.thread == null) {
    const exact = parseExactQuery(rawQ)
    if (exact?.kind === 'id') {
      if (exact.targetId > 0) {
        const where = ['l.id=?']
        const args = [exact.targetId]
        appendCommonFilters(a, where, args, labString, labCheck, { includeBefore: false, exactIdMode: true, tagFilter })
        const sql = selectSql('lab_log l', where, 'l.id DESC')
        const { results } = await db.prepare(sql).bind(...args, 1).all()
        if (results.length > 0) {
          const row = cleanRow(results[0])
          let parentTicket = null
          if (row.parent != null) {
            parentTicket = await fetchParentSummary(db, row.parent)
            if (parentTicket) {
              row.parentTitle = parentTicket.title
              row.parentKind = parentTicket.kind
            }
          }
          const item = fields === 'stub' ? formatStubItem(row, []) : row
          const lookup = {
            kind: 'id',
            query: exact.query,
            targetId: exact.targetId,
            found: true,
            isEvent: row.parent != null,
            rootId: row.parent ?? row.id,
            current: row.current,
            latest: row.latest,
            ...(row.holder ? { holder: row.holder } : {}),
            ...(parentTicket ? { parentId: row.parent, parentTicket } : {}),
          }
          return {
            ...(includeTotal ? { total: 1 } : {}),
            before: null,
            searchMode: 'exact_id',
            lookup,
            items: [item],
          }
        }
      }
      // Numeric ID precedence: only check commit SHA if 7-40 all-digit input was not found as an ID
      if (exact.allowShaFallback && exact.shaPrefix) {
        const shaResult = await executeShaLookup(
          db, a, exact.shaPrefix, exact.query, limit, offset, { fields, includeTotal, maxShaScan, maxOffset: offsetCap }, labString, labCheck, tagFilter,
          { numericIdChecked: exact.targetId, numericIdFound: false }
        )
        if (shaResult.items.length > 0 || shaResult.lookup.truncated) return shaResult
      }
      return {
        ...(includeTotal ? { total: 0 } : {}),
        before: null,
        searchMode: 'exact_id',
        lookup: { kind: 'id', query: exact.query, targetId: exact.targetId, found: false },
        items: [],
      }
    }
    if (exact?.kind === 'sha') {
      return executeShaLookup(db, a, exact.shaPrefix, exact.query, limit, offset, { fields, includeTotal, maxShaScan, maxOffset: offsetCap }, labString, labCheck, tagFilter)
    }
  }

  // Stage 1: Upgraded FTS5 text search (BM25 weighted ranking, deterministic offset paging, bounded OR/prefix fallback, FTS5 tag filter)
  const terms = rawQ ? rawQ.match(/[\p{L}\p{N}]+/gu) : null
  if (rawQ) labCheck(terms && terms.length <= 12, 'Search for 1–12 words')

  const useFts = Boolean(rawQ || tagFilter?.ftsExpr)
  const from = useFts ? 'lab_search JOIN lab_log l ON l.id=lab_search.rowid' : 'lab_log l'
  const buildMatch = textExpr => {
    if (textExpr && tagFilter?.ftsExpr) return '(' + tagFilter.ftsExpr + ') AND (' + textExpr + ')'
    return textExpr || tagFilter?.ftsExpr || null
  }

  const primaryTextExpr = terms ? terms.map(escapeFtsToken).join(' AND ') : null
  const primaryMatch = buildMatch(primaryTextExpr)
  const useBm25 = Boolean(terms && a.before == null)
  const orderBy = useBm25 ? BM25_ORDER : 'l.id DESC'

  const where = []
  const args = []
  if (primaryMatch) { where.push('lab_search MATCH ?'); args.push(primaryMatch) }
  appendCommonFilters(a, where, args, labString, labCheck, { includeBefore: true, tagFilter })

  const useOffset = useBm25 || a.offset != null
  const primaryQuery = selectSql(from, where, orderBy, { withOffset: useOffset })
  const primaryParams = useOffset ? [...args, limit + 1, offset] : [...args, limit + 1]
  const { results: rawPrimary } = await db.prepare(primaryQuery).bind(...primaryParams).all()
  let rows = rawPrimary.slice(0, limit).map(cleanRow)
  let hasMore = rawPrimary.length > limit
  let searchMode = rawQ ? 'fts_and' : 'browse'
  let countMatchExpr = primaryMatch

  // Bounded OR/prefix fallback for sparse strict-AND results (<5 total primary hits), deterministic across offset pages
  if (useBm25 && rows.length < limit) {
    const canFallback = terms.length > 1 || terms.some(w => w.length >= 3)
    if (canFallback) {
      let primaryIds = null
      if (offset === 0) {
        if (rows.length < Math.min(SPARSE_HIT_THRESHOLD, limit)) primaryIds = rows.map(r => r.id)
      } else {
        const probeSql = 'SELECT l.id FROM ' + from + ' JOIN lab_current c ON c.root=coalesce(l.parent,l.id) ' +
          (where.length ? 'WHERE ' + where.join(' AND ') + ' ' : '') +
          'ORDER BY ' + BM25_ORDER + ' LIMIT ?'
        const { results: probe } = await db.prepare(probeSql).bind(...args, SPARSE_HIT_THRESHOLD).all()
        if (probe.length < SPARSE_HIT_THRESHOLD) primaryIds = probe.map(r => r.id)
      }
      if (primaryIds !== null) {
        const fallbackTextExpr = terms.map(w => (w.length >= 3 ? escapeFtsToken(w) + '*' : escapeFtsToken(w))).join(' OR ')
        const fallbackMatch = buildMatch(fallbackTextExpr)
        const fbWhere = ['lab_search MATCH ?']
        const fbArgs = [fallbackMatch]
        if (primaryIds.length > 0) {
          fbWhere.push('l.id NOT IN (' + primaryIds.map(() => '?').join(',') + ')')
          fbArgs.push(...primaryIds)
        }
        appendCommonFilters(a, fbWhere, fbArgs, labString, labCheck, { includeBefore: false, tagFilter })
        const remaining = limit - rows.length
        const fbOffset = Math.max(0, offset - primaryIds.length)
        const { results: rawFallback } = await db.prepare(selectSql(from, fbWhere, BM25_ORDER, { withOffset: true }))
          .bind(...fbArgs, remaining + 1, fbOffset).all()
        if (rawFallback.length > 0 || fbOffset > 0) {
          rows = rows.concat(rawFallback.slice(0, remaining).map(cleanRow))
          hasMore = rawFallback.length > remaining
          searchMode = 'fts_or_prefix_fallback'
          countMatchExpr = fallbackMatch
        }
      }
    }
  }

  let total
  if (includeTotal) {
    const cWhere = []
    const cArgs = []
    if (countMatchExpr) { cWhere.push('lab_search MATCH ?'); cArgs.push(countMatchExpr) }
    appendCommonFilters(a, cWhere, cArgs, labString, labCheck, { includeBefore: false, tagFilter })
    const countSql = 'SELECT count(*) AS n FROM ' + from + ' JOIN lab_current c ON c.root=coalesce(l.parent,l.id)' +
      (cWhere.length ? ' WHERE ' + cWhere.join(' AND ') : '')
    const countRow = await db.prepare(countSql).bind(...cArgs).first()
    total = countRow?.n ?? 0
  }

  const items = fields === 'stub' ? rows.map(r => formatStubItem(r, terms || [])) : rows
  // Never emit a chronological `before` cursor on BM25-ranked results (use `nextOffset` instead).
  const before = (!useOffset && hasMore && rows.length) ? rows[rows.length - 1].id : null
  const candidateNext = offset + rows.length
  const offsetTruncated = Boolean(useOffset && hasMore && candidateNext > offsetCap)
  const nextOffset = (useOffset && hasMore && !offsetTruncated) ? candidateNext : null
  return {
    ...(includeTotal ? { total } : {}),
    before,
    ...(useOffset ? { nextOffset } : {}),
    ...(offsetTruncated ? { truncated: true } : {}),
    ...(rawQ ? { searchMode } : {}),
    items,
  }
}

export async function labSearchWithTotal(db, a, _labFind, labString, labCheck, ctx = {}) {
  return labSearch(db, a, labString, labCheck, ctx)
}

export async function labGetEntries(db, a, labCheck) {
  labCheck(Array.isArray(a.ids) && a.ids.length >= 1 && a.ids.length <= MAX_GET_IDS, 'Provide 1–' + MAX_GET_IDS + ' entry IDs')
  const uniqueIds = []
  const seen = new Set()
  for (const raw of a.ids) {
    labCheck(Number.isSafeInteger(raw) && raw > 0, 'Each ID must be a positive integer')
    if (!seen.has(raw)) {
      seen.add(raw)
      uniqueIds.push(raw)
    }
  }
  const includeThread = a.includeThread ?? false
  labCheck(typeof includeThread === 'boolean', 'includeThread must be boolean')

  const placeholders = uniqueIds.map(() => '?').join(',')
  const sql = 'SELECT ' + BASE_COLS + ',z.actor AS closedBy,z.ts AS closedAt,z.note AS closeReason ' +
    'FROM lab_log l JOIN lab_current c ON c.root=coalesce(l.parent,l.id) ' +
    'LEFT JOIN lab_log z ON z.id=c.latest AND ' + CLOSED_SUMMARY + ' ' +
    'WHERE l.id IN (' + placeholders + ')'
  const { results } = await db.prepare(sql).bind(...uniqueIds).all()
  const byId = new Map(results.map(r => [r.id, cleanRow(r)]))
  const missingIds = uniqueIds.filter(id => !byId.has(id))

  if (!includeThread) {
    const items = []
    const parentCache = new Map()
    for (const id of uniqueIds) {
      const row = byId.get(id)
      if (!row) continue
      if (row.parent != null) {
        let p = parentCache.get(row.parent)
        if (p === undefined) {
          p = await fetchParentSummary(db, row.parent)
          parentCache.set(row.parent, p)
        }
        if (p) {
          row.parentTitle = p.title
          row.parentKind = p.kind
        }
      }
      items.push(row)
    }
    return { items, missingIds }
  }

  const rootIds = [...new Set([...byId.values()].map(r => r.parent ?? r.id))]
  if (!rootIds.length) return { items: [], missingIds, includeThread: true, truncated: false }
  const rPh = rootIds.map(() => '?').join(',')
  const threadSql = 'SELECT ' + BASE_COLS + ',z.actor AS closedBy,z.ts AS closedAt,z.note AS closeReason ' +
    'FROM lab_log l JOIN lab_current c ON c.root=coalesce(l.parent,l.id) ' +
    'LEFT JOIN lab_log z ON z.id=c.latest AND ' + CLOSED_SUMMARY + ' ' +
    'WHERE l.id IN (' + rPh + ') OR l.parent IN (' + rPh + ') ' +
    'ORDER BY coalesce(l.parent,l.id) ASC, l.id ASC LIMIT ?'
  const { results: threadRows } = await db.prepare(threadSql).bind(...rootIds, ...rootIds, MAX_GET_THREAD_ITEMS + 1).all()
  return {
    items: threadRows.slice(0, MAX_GET_THREAD_ITEMS).map(cleanRow),
    missingIds,
    includeThread: true,
    truncated: threadRows.length > MAX_GET_THREAD_ITEMS,
  }
}

export async function labCounts(db, user) {
  const states = { open: 0, claimed: 0, resolved: 0, closed: 0, archived: 0, info: 0 }
  const { results } = await db.prepare('SELECT state,count(*) AS n FROM lab_current GROUP BY state').all()
  for (const r of results) if (r.state in states) states[r.state] = r.n
  const totals = await db.prepare("SELECT count(*) AS entries, COALESCE(sum(kind='integration'),0) AS integrations, COALESCE(sum(actor='glitch'),0) AS glitch FROM lab_log").first()
  let unread = 0
  if (await db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='lab_seen'").first()) {
    const m = await db.prepare("SELECT count(*) AS n FROM lab_mail m LEFT JOIN lab_seen s ON s.member=? AND s.message=m.id WHERE m.recipient IN (?, '*') AND m.sender<>? AND s.message IS NULL")
      .bind(user.name, user.name, user.name).first()
    unread = m?.n ?? 0
  }
  const counts = {
    ...states,
    activeQueue: states.open + states.claimed,
    entries: totals?.entries ?? 0,
    integrations: totals?.integrations ?? 0,
    glitch: totals?.glitch ?? 0,
    unread,
  }
  if (user.role === 'owner') {
    await ensureCardsHidden(db)
    const c = await db.prepare('SELECT COALESCE(sum(digest IS NOT NULL),0) AS active, COALESCE(sum(digest IS NULL AND COALESCE(hidden,0)=0),0) AS revoked, COALESCE(sum(digest IS NULL AND COALESCE(hidden,0)=1),0) AS hidden FROM lab_cards').first()
    counts.contributors = { active: c?.active ?? 0, revoked: c?.revoked ?? 0, hidden: c?.hidden ?? 0 }
  }
  return counts
}

export async function listLabCards(db, includeHidden = false) {
  await ensureCardsHidden(db)
  const sql = includeHidden
    ? 'SELECT name,role,issued,digest IS NOT NULL AS active,COALESCE(hidden,0) AS hidden FROM lab_cards ORDER BY active DESC,hidden ASC,name ASC'
    : 'SELECT name,role,issued,digest IS NOT NULL AS active,COALESCE(hidden,0) AS hidden FROM lab_cards WHERE digest IS NOT NULL OR COALESCE(hidden,0)=0 ORDER BY active DESC,name ASC'
  return (await db.prepare(sql).all()).results
}

export async function hideRevokedCards(db, args, labCheck, labID) {
  await ensureCardsHidden(db)
  if (args.all === true) {
    const r = await db.prepare('UPDATE lab_cards SET hidden=1 WHERE digest IS NULL AND COALESCE(hidden,0)=0').run()
    return { hiddenAll: true, removed: r.meta?.changes ?? 0 }
  }
  labCheck(typeof args.name === 'string' && labID.test(args.name))
  const row = await db.prepare('SELECT digest IS NOT NULL AS active FROM lab_cards WHERE name=?').bind(args.name).first()
  labCheck(row, 'Unknown contributor', 404)
  labCheck(!row.active, 'Revoke contributor before removing from queue', 409)
  await db.prepare('UPDATE lab_cards SET hidden=1 WHERE name=? AND digest IS NULL').bind(args.name).run()
  return { removed: args.name, hidden: true }
}

export async function restoreRevokedCard(db, args, labCheck, labID) {
  await ensureCardsHidden(db)
  labCheck(typeof args.name === 'string' && labID.test(args.name))
  const row = await db.prepare('SELECT digest IS NOT NULL AS active FROM lab_cards WHERE name=?').bind(args.name).first()
  labCheck(row, 'Unknown contributor', 404)
  labCheck(!row.active, 'Contributor is already active', 409)
  await db.prepare('UPDATE lab_cards SET hidden=0 WHERE name=? AND digest IS NULL').bind(args.name).run()
  return { restored: args.name, hidden: false }
}
