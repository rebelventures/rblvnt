/**
 * Automated nightly Movie Night catalog refresh (#217).
 * - DST-aware America/Boise midnight scheduler with late-start recovery and
 *   same-day duplicate suppression (MST UTC-7 / MDT UTC-6).
 * - Uses permitted free-tier APIs only (TMDB or Watchmode); refuses prohibited
 *   Rotten Tomatoes direct scraping per Fandango Terms of Use.
 * - Bounded retries + hard per-run API call budget cap.
 * - Strict data quality validation, per-provider partial fallback, and
 *   byte-preserving full-failure protection of movies/catalog.json.
 */
import fs from 'node:fs'
import { pathToFileURL } from 'node:url'

export const PROVIDERS = Object.freeze([
  { service: 0, name: 'HBO Max', tmdbId: 1899, watchmodeId: 387 },
  { service: 1, name: 'Prime Video', tmdbId: 9, watchmodeId: 26 },
  { service: 2, name: 'Peacock', tmdbId: 386, watchmodeId: 388 },
  { service: 3, name: 'Paramount+', tmdbId: 531, watchmodeId: 444 },
  { service: 4, name: 'Apple TV', tmdbId: 350, watchmodeId: 371 },
])

export const ATTRIBUTIONS = Object.freeze({
  tmdb: {
    label: 'TMDB',
    url: 'https://www.themoviedb.org/',
    notice: 'This site uses TMDB and the TMDB APIs for streaming availability and movie metadata, but is not endorsed, certified, or otherwise approved by TMDB. US streaming availability via JustWatch/TMDB.',
  },
  watchmode: {
    label: 'Watchmode',
    url: 'https://www.watchmode.com/',
    notice: 'Streaming availability and scores powered by Watchmode. Plans and availability vary.',
  },
})

const VALID_RATINGS = new Set(['G', 'PG', 'PG-13', 'R', 'NC-17', 'NR'])

export function boiseLocalParts(now = Date.now()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Boise',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(now))
  const get = type => Number(parts.find(p => p.type === type)?.value)
  return {
    year: get('year'),
    month: get('month'),
    day: get('day'),
    hour: get('hour'),
    minute: get('minute'),
  }
}

export function boiseDateKey(now = Date.now()) {
  const p = boiseLocalParts(now)
  return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`
}

// Strict 00:00–00:59 America/Boise midnight hour check (retained for callers/diagnostics).
export function isBoiseMidnightWindow(now = Date.now()) {
  return boiseLocalParts(now).hour === 0
}

/**
 * DST-aware scheduler gate with late-start recovery and same-day idempotency (#217, #257).
 * - Dual UTC crons (06:05 UTC & 07:05 UTC) target America/Boise midnight across MDT & MST.
 * - If GitHub Actions delays a winter 07:05 UTC trigger to 08:05 UTC (01:05 Boise) or later
 *   within [00:00, maxDelayHours:59] America/Boise, the delayed run recovers the intended
 *   local day ONCE instead of skipping and exiting green with stale data.
 * - If the current America/Boise calendar day already has a recorded successful refresh
 *   (existing.refreshedAt maps to the same Boise YYYY-MM-DD), duplicate triggers skip cleanly.
 */
export function shouldRunScheduledRefresh({ existing = null, now = Date.now(), maxDelayHours = 6 } = {}) {
  const local = boiseLocalParts(now)
  const boiseDate = boiseDateKey(now)
  const lastMs = typeof existing?.refreshedAt === 'string' ? Date.parse(existing.refreshedAt) : NaN
  const lastBoiseDate = Number.isFinite(lastMs) ? boiseDateKey(lastMs) : null

  if (lastBoiseDate === boiseDate) {
    return {
      shouldRun: false,
      reason: 'already_refreshed_today',
      boiseDate,
      lastBoiseDate,
      localHour: local.hour,
    }
  }

  if (local.hour === 0) {
    return {
      shouldRun: true,
      reason: 'scheduled_midnight_window',
      boiseDate,
      lastBoiseDate,
      localHour: local.hour,
    }
  }

  if (local.hour > 0 && local.hour <= maxDelayHours) {
    return {
      shouldRun: true,
      reason: 'late_start_recovery',
      boiseDate,
      lastBoiseDate,
      localHour: local.hour,
    }
  }

  return {
    shouldRun: false,
    reason: 'outside_recovery_window',
    boiseDate,
    lastBoiseDate,
    localHour: local.hour,
  }
}

function safeHttps(url) {
  if (typeof url !== 'string' || !url.trim()) return ''
  try {
    const u = new URL(url)
    return u.protocol === 'https:' && !u.username && !u.password ? u.href : ''
  } catch {
    return ''
  }
}

export function validateMovie(m) {
  if (!m || typeof m !== 'object') return false
  if (typeof m.id !== 'string' || !/^[a-z0-9_-]{2,80}$/i.test(m.id)) return false
  if (typeof m.title !== 'string' || !m.title.trim() || m.title.length > 160) return false
  if (!Number.isInteger(m.year) || m.year < 1920 || m.year > 2100) return false
  if (!Number.isInteger(m.min) || m.min < 30 || m.min > 360) return false
  if (!Number.isInteger(m.service) || m.service < 0 || m.service >= PROVIDERS.length) return false
  if (!Array.isArray(m.genres) || !m.genres.length || m.genres.some(g => typeof g !== 'string' || !g.trim())) return false
  if (typeof m.desc !== 'string' || !m.desc.trim()) return false
  if (m.rating && !VALID_RATINGS.has(m.rating)) return false
  const hasCritics = Number.isInteger(m.critics) && m.critics >= 0 && m.critics <= 100
  const hasAudience = Number.isInteger(m.audience) && m.audience >= 0 && m.audience <= 100
  if (!hasCritics && !hasAudience) return false
  if (m.poster && !safeHttps(m.poster)) return false
  if (m.watchUrl && !safeHttps(m.watchUrl)) return false
  return true
}

export function validateProviderList(list, minCount = 3) {
  if (!Array.isArray(list)) return []
  const seen = new Set()
  const clean = []
  for (const m of list) {
    if (!validateMovie(m) || seen.has(m.id)) continue
    seen.add(m.id)
    clean.push(m)
  }
  return clean.length >= minCount ? clean : []
}

export async function fetchJsonWithRetry(url, opts = {}, {
  maxRetries = 2,
  baseDelayMs = 400,
  budget = { remaining: 60 },
  fetchImpl = fetch,
  sleep = ms => new Promise(r => setTimeout(r, ms)),
} = {}) {
  let lastErr
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (budget.remaining <= 0) throw new Error('Free-tier request budget exhausted')
    budget.remaining--
    try {
      const r = await fetchImpl(url, { ...opts, redirect: 'error', signal: AbortSignal.timeout(15000) })
      if (r.ok) return await r.json()
      if (r.status !== 429 && r.status < 500) throw new Error('HTTP ' + r.status)
      lastErr = new Error('HTTP ' + r.status)
    } catch (e) {
      lastErr = e
      if (e.message?.startsWith('HTTP 4') && e.message !== 'HTTP 429') throw e
    }
    if (attempt < maxRetries) await sleep(baseDelayMs * (attempt + 1))
  }
  throw lastErr || new Error('Fetch failed')
}

export function extractUsMpaaRating(releaseDatesPayload) {
  const us = (releaseDatesPayload?.results || []).find(r => r.iso_3166_1 === 'US')
  for (const entry of us?.release_dates || []) {
    const cert = String(entry?.certification || '').trim().toUpperCase()
    if (VALID_RATINGS.has(cert)) return cert
  }
  return 'NR'
}

export function normalizeTmdbMovie(detail, serviceIndex) {
  const year = Number(String(detail?.release_date || '').slice(0, 4))
  const min = Number(detail?.runtime)
  const audience = Number.isFinite(detail?.vote_average) ? Math.round(detail.vote_average * 10) : null
  const genres = (detail?.genres || []).map(g => String(g?.name || '').trim()).filter(Boolean).slice(0, 5)
  const desc = String(detail?.overview || '').trim().slice(0, 220)
  const poster = detail?.poster_path ? 'https://image.tmdb.org/t/p/w154' + detail.poster_path : ''
  const movie = {
    id: 'tmdb_' + String(detail?.id || ''),
    title: String(detail?.title || '').trim(),
    rating: extractUsMpaaRating(detail?.release_dates),
    year,
    min,
    genres: genres.length ? genres : ['Drama'],
    critics: null,
    audience,
    service: serviceIndex,
    desc,
    poster,
    watchUrl: detail?.id ? `https://www.themoviedb.org/movie/${detail.id}/watch?locale=US` : '',
  }
  return validateMovie(movie) ? movie : null
}

export async function refreshFromTmdb({
  token = '',
  apiKey = '',
  perProvider = 6,
  budget = { remaining: 60 },
  fetchImpl = fetch,
  sleep,
} = {}) {
  const headers = { Accept: 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) }
  const authQuery = !token && apiKey ? '&api_key=' + encodeURIComponent(apiKey) : ''
  const updates = {}
  const providerErrors = {}

  for (const provider of PROVIDERS) {
    try {
      const discoverUrl = `https://api.themoviedb.org/3/discover/movie?include_adult=false&language=en-US&page=1&sort_by=vote_average.desc&vote_count.gte=250&watch_region=US&with_watch_monetization_types=flatrate&with_watch_providers=${provider.tmdbId}${authQuery}`
      const page = await fetchJsonWithRetry(discoverUrl, { headers }, { budget, fetchImpl, sleep })
      const candidates = (page?.results || []).slice(0, perProvider + 3)
      const list = []
      for (const c of candidates) {
        if (list.length >= perProvider) break
        const detailUrl = `https://api.themoviedb.org/3/movie/${c.id}?language=en-US&append_to_response=release_dates${authQuery}`
        const detail = await fetchJsonWithRetry(detailUrl, { headers }, { budget, fetchImpl, sleep })
        const norm = normalizeTmdbMovie(detail, provider.service)
        if (norm) list.push(norm)
      }
      const valid = validateProviderList(list, 3)
      if (!valid.length) throw new Error('Insufficient valid titles')
      updates[provider.service] = valid
    } catch (e) {
      providerErrors[provider.service] = String(e?.message || 'Refresh failed').slice(0, 160)
    }
  }
  return { updates, providerErrors, source: 'tmdb', attribution: ATTRIBUTIONS.tmdb }
}

export function normalizeWatchmodeMovie(detail, serviceIndex) {
  const year = Number(detail?.year)
  const min = Number(detail?.runtime_minutes)
  const critics = Number.isFinite(detail?.critic_score) ? Math.round(detail.critic_score) : null
  const audience = Number.isFinite(detail?.user_rating) ? Math.round(detail.user_rating * 10) : null
  const rating = VALID_RATINGS.has(String(detail?.us_rating || '').toUpperCase()) ? String(detail.us_rating).toUpperCase() : 'NR'
  const genres = Array.isArray(detail?.genre_names) ? detail.genre_names.filter(Boolean).slice(0, 5) : []
  const desc = String(detail?.plot_overview || '').trim().slice(0, 220)
  const poster = safeHttps(detail?.poster)
  const watchUrl = safeHttps(detail?.watchUrl || (detail?.id ? `https://www.watchmode.com/title/movie-${detail.id}/` : ''))
  const movie = {
    id: 'wm_' + String(detail?.id || ''),
    title: String(detail?.title || '').trim(),
    rating,
    year,
    min,
    genres: genres.length ? genres : ['Drama'],
    critics,
    audience,
    service: serviceIndex,
    desc,
    poster,
    watchUrl,
  }
  return validateMovie(movie) ? movie : null
}

export async function refreshFromWatchmode({
  apiKey = '',
  perProvider = 6,
  budget = { remaining: 50 },
  fetchImpl = fetch,
  sleep,
} = {}) {
  const updates = {}
  const providerErrors = {}
  const qKey = encodeURIComponent(apiKey)

  for (const provider of PROVIDERS) {
    try {
      const listUrl = `https://api.watchmode.com/v1/list-titles/?apiKey=${qKey}&types=movie&regions=US&source_ids=${provider.watchmodeId}&source_types=sub&sort_by=relevance_desc&limit=${perProvider + 2}`
      const page = await fetchJsonWithRetry(listUrl, {}, { budget, fetchImpl, sleep })
      const list = []
      for (const item of (page?.titles || []).slice(0, perProvider + 2)) {
        if (list.length >= perProvider) break
        const detailUrl = `https://api.watchmode.com/v1/title/${item.id}/details/?apiKey=${qKey}`
        const detail = await fetchJsonWithRetry(detailUrl, {}, { budget, fetchImpl, sleep })
        const norm = normalizeWatchmodeMovie(detail, provider.service)
        if (norm) list.push(norm)
      }
      const valid = validateProviderList(list, 3)
      if (!valid.length) throw new Error('Insufficient valid titles')
      updates[provider.service] = valid
    } catch (e) {
      providerErrors[provider.service] = String(e?.message || 'Refresh failed').slice(0, 160)
    }
  }
  return { updates, providerErrors, source: 'watchmode', attribution: ATTRIBUTIONS.watchmode }
}

export function mergeCatalog({ existing = null, updates = {}, providerErrors = {}, source, attribution, now = Date.now() }) {
  const nowIso = new Date(now).toISOString()
  const prevMovies = Array.isArray(existing?.movies) ? existing.movies : []
  const prevStatus = existing?.providerStatus || {}
  const movies = []
  const providerStatus = {}
  let succeeded = 0

  for (const p of PROVIDERS) {
    const fresh = validateProviderList(updates[p.service], 3)
    if (fresh.length) {
      succeeded++
      movies.push(...fresh)
      providerStatus[String(p.service)] = {
        name: p.name,
        ok: true,
        count: fresh.length,
        refreshedAt: nowIso,
      }
    } else {
      const retained = prevMovies.filter(m => m.service === p.service)
      movies.push(...retained)
      providerStatus[String(p.service)] = {
        name: p.name,
        ok: false,
        count: retained.length,
        retainedFrom: prevStatus[String(p.service)]?.refreshedAt || existing?.refreshedAt || null,
        error: providerErrors[p.service] || 'No valid titles returned',
      }
    }
  }

  if (succeeded === 0) {
    throw new Error('All providers failed validation or download; preserving last successful catalog.')
  }

  return {
    schema: 1,
    refreshedAt: nowIso,
    lastAttemptAt: nowIso,
    status: succeeded === PROVIDERS.length ? 'ok' : 'partial',
    timezone: 'America/Boise',
    source: source || existing?.source || 'tmdb',
    attribution: attribution || existing?.attribution || ATTRIBUTIONS.tmdb,
    services: PROVIDERS.map(p => p.name),
    providerStatus,
    movies,
  }
}

export function writeCatalogFile({ targetPath, existing = null, updates = {}, providerErrors = {}, source, attribution, now = Date.now() }) {
  const next = mergeCatalog({ existing, updates, providerErrors, source, attribution, now })
  const tempPath = `${targetPath}.tmp`
  fs.writeFileSync(tempPath, JSON.stringify(next, null, 2) + '\n')
  fs.renameSync(tempPath, targetPath)
  return next
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2)
  const checkSchedule = args.includes('--check-schedule')
  const force = args.includes('--force')
  const target = new URL('../movies/catalog.json', import.meta.url)
  const targetPath = target.pathname
  const existing = fs.existsSync(target) ? JSON.parse(fs.readFileSync(target, 'utf8')) : null

  if (checkSchedule && !force) {
    const gate = shouldRunScheduledRefresh({ existing })
    if (!gate.shouldRun) {
      console.log(`Skipping scheduled Movie Night refresh (${gate.reason}; Boise date=${gate.boiseDate}, local hour=${gate.localHour}).`)
      process.exit(0)
    }
    console.log(`Proceeding with scheduled Movie Night refresh (${gate.reason}; Boise date=${gate.boiseDate}, local hour=${gate.localHour}).`)
  }

  const tmdbToken = process.env.TMDB_READ_TOKEN?.trim() || ''
  const tmdbKey = process.env.TMDB_API_KEY?.trim() || ''
  const wmKey = process.env.WATCHMODE_API_KEY?.trim() || ''

  if (!tmdbToken && !tmdbKey && !wmKey) {
    console.error('No permitted streaming API credentials configured (set TMDB_READ_TOKEN / TMDB_API_KEY or WATCHMODE_API_KEY). Direct Rotten Tomatoes scraping is disallowed by Fandango Terms of Use. Prior catalog.json retained.')
    process.exitCode = 1
  } else {
    try {
      const result = (tmdbToken || tmdbKey)
        ? await refreshFromTmdb({ token: tmdbToken, apiKey: tmdbKey })
        : await refreshFromWatchmode({ apiKey: wmKey })
      const next = writeCatalogFile({ targetPath, existing, ...result })
      console.log(`Movie Night catalog updated (${next.status}, ${next.movies.length} movies via ${next.source}) at ${next.refreshedAt}`)
    } catch (e) {
      console.error('Movie Night refresh failed; last successful catalog preserved:', e.message)
      process.exitCode = 1
    }
  }
}
