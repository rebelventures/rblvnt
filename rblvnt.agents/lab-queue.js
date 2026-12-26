// Lab queue counts (#222) and revoked-contributor queue cleanup (#223).
// Preserves permanent ID reservation in lab_cards (hidden=1, digest=NULL) so revoked IDs can never be re-issued.

export async function ensureCardsHidden(db) {
  const has = async () => !!await db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='lab_cards' AND sql LIKE '%hidden%'").first()
  if (await has()) return
  try {
    await db.prepare('ALTER TABLE lab_cards ADD COLUMN hidden INTEGER NOT NULL DEFAULT 0').run()
  } catch (error) {
    if (!await has()) throw error
  }
}

export async function labSearchWithTotal(db, a, labFind, labString, labCheck) {
  const page = await labFind(db, a)
  const where = []
  const args = []
  const add = (s, v) => { where.push(s); args.push(v) }
  const terms = labString(a.q, 160).match(/[\p{L}\p{N}]+/gu)
  let from = 'lab_log l'
  if (a.q) {
    labCheck(terms && terms.length <= 12, 'Search for 1–12 words')
    from = 'lab_search JOIN lab_log l ON l.id=lab_search.rowid'
    add('lab_search MATCH ?', terms.map(w => '"' + w + '"').join(' AND '))
  }
  const imported = "(l.actor='migration' AND (l.nonce IN ('seed:v1','seed:capabilities') OR (l.nonce LIKE 'registry:%' AND l.id BETWEEN 1 AND 39)))"
  if (a.actor) {
    const actor = labString(a.actor, 50)
    if (['astra 6.3', 'astra-6-3'].includes(actor.toLowerCase())) where.push('(' + imported + " OR l.actor='astra-6-3')")
    else add('l.actor=?', actor)
  }
  for (const key of ['directed', 'kind']) if (a[key]) add('l.' + key + '=?', labString(a[key], 50))
  if (a.state) { add('c.state=?', labString(a.state, 20)); where.push('l.parent IS NULL') }
  if (a.tag) add("instr(' '||lower(l.tags)||' ',' '||lower(?)||' ')>0", labString(a.tag, 40))
  if (a.since) add('l.ts>=?', labString(a.since, 30))
  if (a.until) add('l.ts<?', labString(a.until, 30))
  // Pagination-independent total: include id/thread/after scope filters, omit 'before' cursor.
  for (const key of ['id', 'thread', 'after']) if (a[key] != null) {
    labCheck(Number.isSafeInteger(a[key]) && a[key] > 0)
    if (key === 'thread') { add('(l.parent=? OR l.id=?)', a[key]); args.push(a[key]) }
    else add('l.id' + ({ id: '=', after: '>' })[key] + '?', a[key])
  }
  const countSql = 'SELECT count(*) AS n FROM ' + from + ' JOIN lab_current c ON c.root=coalesce(l.parent,l.id) ' + (where.length ? 'WHERE ' + where.join(' AND ') : '')
  const countRow = await db.prepare(countSql).bind(...args).first()
  return { total: countRow?.n ?? 0, ...page }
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
