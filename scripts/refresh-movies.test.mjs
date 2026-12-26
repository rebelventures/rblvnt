import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  PROVIDERS,
  boiseDateKey,
  isBoiseMidnightWindow,
  shouldRunScheduledRefresh,
  validateMovie,
  validateProviderList,
  fetchJsonWithRetry,
  normalizeTmdbMovie,
  normalizeWatchmodeMovie,
  mergeCatalog,
  writeCatalogFile,
} from './refresh-movies.mjs'

const catalog = JSON.parse(fs.readFileSync(fileURLToPath(new URL('../movies/catalog.json', import.meta.url)), 'utf8'))
const html = fs.readFileSync(fileURLToPath(new URL('../movies/index.html', import.meta.url)), 'utf8')

test('movies/catalog.json contains valid seeded movies across all 5 supported providers (#217)', () => {
  assert.equal(catalog.schema, 1)
  assert.equal(catalog.timezone, 'America/Boise')
  assert.deepEqual(catalog.services, PROVIDERS.map(p => p.name))
  assert.equal(catalog.movies.length, 30)
  for (const m of catalog.movies) {
    assert.equal(validateMovie(m), true, `invalid seeded movie ${m.id}`)
  }
  for (const p of PROVIDERS) {
    const count = catalog.movies.filter(m => m.service === p.service).length
    assert.ok(count >= 6, `expected >=6 movies for ${p.name}, got ${count}`)
  }
})

test('isBoiseMidnightWindow and shouldRunScheduledRefresh handle MST/MDT DST transitions, delayed starts, and same-day idempotency (#217, #257)', () => {
  const prevDay = { refreshedAt: '2026-12-22T07:05:00.000Z' } // 2026-12-22 00:05 MST

  // Winter MST (UTC-7): midnight America/Boise is 07:00 UTC
  assert.equal(isBoiseMidnightWindow(Date.parse('2026-12-23T07:05:00Z')), true)
  assert.equal(isBoiseMidnightWindow(Date.parse('2026-12-23T06:05:00Z')), false) // 23:05 MST on Dec 22
  assert.equal(isBoiseMidnightWindow(Date.parse('2026-12-23T08:05:00Z')), false) // 01:05 MST on Dec 23

  // 06:05 UTC in winter is 23:05 Boise (still Dec 22, already refreshed) -> skip cleanly
  const winterEarly = shouldRunScheduledRefresh({ existing: prevDay, now: Date.parse('2026-12-23T06:05:00Z') })
  assert.equal(winterEarly.shouldRun, false)
  assert.equal(winterEarly.reason, 'already_refreshed_today')

  // Regression #257: Winter 07:05 UTC run delayed by 1 hour to 08:05 UTC (01:05 America/Boise)
  // MUST recover the intended local day once rather than skipping with stale data!
  const winterDelayed = shouldRunScheduledRefresh({ existing: prevDay, now: Date.parse('2026-12-23T08:05:00Z') })
  assert.equal(winterDelayed.shouldRun, true)
  assert.equal(winterDelayed.reason, 'late_start_recovery')
  assert.equal(winterDelayed.boiseDate, '2026-12-23')

  // Duplicate suppression: once Dec 23 has succeeded at 08:05 UTC, a second trigger at 09:05 UTC skips
  const afterDec23 = { refreshedAt: '2026-12-23T08:05:00.000Z' }
  const winterDup = shouldRunScheduledRefresh({ existing: afterDec23, now: Date.parse('2026-12-23T09:05:00Z') })
  assert.equal(winterDup.shouldRun, false)
  assert.equal(winterDup.reason, 'already_refreshed_today')

  // Summer MDT (UTC-6): midnight America/Boise is 06:00 UTC
  assert.equal(isBoiseMidnightWindow(Date.parse('2026-07-15T06:05:00Z')), true)
  const prevSummer = { refreshedAt: '2026-07-14T06:05:00.000Z' }
  const summerFirst = shouldRunScheduledRefresh({ existing: prevSummer, now: Date.parse('2026-07-15T06:05:00Z') })
  assert.equal(summerFirst.shouldRun, true)
  assert.equal(summerFirst.reason, 'scheduled_midnight_window')
  // Second cron at 07:05 UTC (01:05 MDT) on same day is suppressed by idempotency!
  const summerSecond = shouldRunScheduledRefresh({
    existing: { refreshedAt: '2026-07-15T06:05:00.000Z' },
    now: Date.parse('2026-07-15T07:05:00Z'),
  })
  assert.equal(summerSecond.shouldRun, false)
  assert.equal(summerSecond.reason, 'already_refreshed_today')
  // If 06:05 UTC was missed in summer, 07:05 UTC (01:05 MDT) recovers the day once
  const summerRecovered = shouldRunScheduledRefresh({ existing: prevSummer, now: Date.parse('2026-07-15T07:05:00Z') })
  assert.equal(summerRecovered.shouldRun, true)
  assert.equal(summerRecovered.reason, 'late_start_recovery')

  // Spring-forward DST transition day (2026-03-08 America/Boise: MST -> MDT at 02:00 local)
  const preSpring = { refreshedAt: '2026-03-07T07:05:00.000Z' }
  const springLate = shouldRunScheduledRefresh({ existing: preSpring, now: Date.parse('2026-03-08T09:15:00Z') }) // 03:15 MDT
  assert.equal(springLate.shouldRun, true)
  assert.equal(springLate.reason, 'late_start_recovery')
  assert.equal(boiseDateKey(Date.parse('2026-03-08T09:15:00Z')), '2026-03-08')

  // Fall-back DST transition day (2026-11-01 America/Boise: MDT -> MST at 02:00 local)
  const preFall = { refreshedAt: '2026-10-31T06:05:00.000Z' }
  const fallLate = shouldRunScheduledRefresh({ existing: preFall, now: Date.parse('2026-11-01T08:15:00Z') }) // 01:15 MST
  assert.equal(fallLate.shouldRun, true)
  assert.equal(fallLate.reason, 'late_start_recovery')
  assert.equal(boiseDateKey(Date.parse('2026-11-01T08:15:00Z')), '2026-11-01')

  // Outside recovery window (e.g. 18:00 UTC = 11:00 MST) skips even if unrefreshed
  const middaySkip = shouldRunScheduledRefresh({ existing: prevDay, now: Date.parse('2026-12-23T18:00:00Z') })
  assert.equal(middaySkip.shouldRun, false)
  assert.equal(middaySkip.reason, 'outside_recovery_window')
})

test('TMDB and Watchmode normalizers enforce data quality and reject unsafe URLs', () => {
  const tmdb = normalizeTmdbMovie({
    id: 693134,
    title: 'Dune: Part Two',
    release_date: '2024-02-27',
    runtime: 166,
    vote_average: 8.3,
    genres: [{ name: 'Sci-Fi' }, { name: 'Adventure' }],
    overview: 'Paul joins the Fremen.',
    poster_path: '/poster.jpg',
    release_dates: { results: [{ iso_3166_1: 'US', release_dates: [{ certification: 'PG-13' }] }] },
  }, 0)
  assert.ok(tmdb)
  assert.equal(tmdb.rating, 'PG-13')
  assert.equal(tmdb.audience, 83)
  assert.equal(tmdb.watchUrl, 'https://www.themoviedb.org/movie/693134/watch?locale=US')

  const wm = normalizeWatchmodeMovie({
    id: 12345,
    title: 'Wolfwalkers',
    year: 2020,
    runtime_minutes: 103,
    critic_score: 99,
    user_rating: 8.7,
    us_rating: 'PG',
    genre_names: ['Animation', 'Fantasy'],
    plot_overview: 'A young hunter travels to Ireland.',
    poster: 'https://cdn.watchmode.com/posters/12345.jpg',
  }, 4)
  assert.ok(wm)
  assert.equal(wm.critics, 99)
  assert.equal(wm.audience, 87)

  // Reject insecure http:// poster URLs and out-of-range scores
  assert.equal(validateMovie({ ...tmdb, poster: 'http://insecure.example/a.jpg' }), false)
  assert.equal(validateMovie({ ...tmdb, audience: 150 }), false)
  assert.equal(validateProviderList([tmdb, tmdb], 3).length, 0)
})

test('fetchJsonWithRetry retries transient 5xx/429 and enforces free-tier call budget cap', async () => {
  let calls = 0
  const budget = { remaining: 5 }
  const data = await fetchJsonWithRetry('https://api.example/test', {}, {
    maxRetries: 2,
    budget,
    sleep: async () => {},
    fetchImpl: async () => {
      calls++
      if (calls < 2) return { ok: false, status: 503 }
      return { ok: true, json: async () => ({ ok: true }) }
    },
  })
  assert.deepEqual(data, { ok: true })
  assert.equal(calls, 2)
  assert.equal(budget.remaining, 3)

  // Non-429 4xx fails immediately without retrying
  let fourOhFourCalls = 0
  await assert.rejects(
    fetchJsonWithRetry('https://api.example/missing', {}, {
      maxRetries: 2,
      budget: { remaining: 5 },
      sleep: async () => {},
      fetchImpl: async () => {
        fourOhFourCalls++
        return { ok: false, status: 404 }
      },
    }),
    /HTTP 404/
  )
  assert.equal(fourOhFourCalls, 1)

  await assert.rejects(
    fetchJsonWithRetry('https://api.example/test', {}, { budget: { remaining: 0 }, fetchImpl: async () => ({ ok: true }) }),
    /budget exhausted/i
  )
})

test('mergeCatalog preserves per-provider freshness on partial failure and preserves exact catalog bytes on total failure', () => {
  const mk = (svc, n) => Array.from({ length: n }, (_, i) => ({
    id: `tmdb_${svc}_${i}`,
    title: `Movie ${svc}-${i}`,
    rating: 'PG-13',
    year: 2025,
    min: 110,
    genres: ['Drama'],
    critics: null,
    audience: 85,
    service: svc,
    desc: 'Synthetic test film.',
    poster: 'https://image.tmdb.org/t/p/w154/x.jpg',
    watchUrl: 'https://www.themoviedb.org/movie/1/watch?locale=US',
  }))

  // Partial update: providers 0..3 succeed, provider 4 (Apple TV) fails -> retains Apple TV's 6 existing movies and prior freshness!
  const partialNow = Date.parse('2026-12-24T07:05:00Z')
  const partial = mergeCatalog({
    existing: catalog,
    updates: { 0: mk(0, 4), 1: mk(1, 4), 2: mk(2, 4), 3: mk(3, 4) },
    providerErrors: { 4: 'HTTP 503' },
    source: 'tmdb',
    now: partialNow,
  })
  assert.equal(partial.status, 'partial')
  assert.equal(partial.providerStatus['0'].ok, true)
  assert.equal(partial.providerStatus['0'].refreshedAt, new Date(partialNow).toISOString())
  assert.equal(partial.providerStatus['4'].ok, false)
  assert.equal(partial.providerStatus['4'].retainedFrom, catalog.refreshedAt)
  assert.equal(partial.movies.filter(m => m.service === 4).length, 6)

  // Total failure: target catalog.json bytes remain byte-for-byte identical on disk
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'movies-test-'))
  try {
    const targetPath = path.join(tmpDir, 'catalog.json')
    const originalBytes = Buffer.from(JSON.stringify(catalog, null, 2) + '\n', 'utf8')
    fs.writeFileSync(targetPath, originalBytes)
    assert.throws(
      () => writeCatalogFile({ targetPath, existing: catalog, updates: {}, providerErrors: { 0: 'down' }, source: 'tmdb' }),
      /preserving last successful catalog/i
    )
    const afterBytes = fs.readFileSync(targetPath)
    assert.equal(Buffer.compare(originalBytes, afterBytes), 0, 'total failure must preserve existing catalog.json byte-for-byte')
    assert.equal(fs.existsSync(`${targetPath}.tmp`), false, 'total failure must not leave stray temp file')
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('movies/index.html loads catalog.json dynamically and renders actual refresh timestamp & attribution', () => {
  assert.ok(html.includes('./catalog.json'))
  assert.ok(html.includes('id="freshness"'))
  assert.ok(html.includes('id="attribution"'))
  assert.ok(!html.includes('Curated picks checked Dec 19, 2026'))
  assert.ok(html.includes('<link rel="canonical" href="https://rblvnt.com/movies/">'))
})
