import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import {
  businessDaysBetween,
  assessRiskFreshness,
  assessThrustFreshness,
  formatUtcTimestamp,
} from '../risk/freshness.mjs'

test('businessDaysBetween excludes weekends cleanly', () => {
  // 2026-12-18 (Fri) -> 2026-12-22 (Tue) = Mon, Tue = 2 business days
  assert.equal(businessDaysBetween('2026-12-18', '2026-12-22'), 2)
  // 2026-12-18 (Fri) -> 2026-12-23 (Wed) = Mon, Tue, Wed = 3 business days
  assert.equal(businessDaysBetween('2026-12-18', '2026-12-23'), 3)
  assert.equal(businessDaysBetween('2026-12-22', '2026-12-22'), 0)
  assert.equal(businessDaysBetween('bad', '2026-12-22'), null)
})

test('#235 scenario: normal OFR ~2-3 business-day lag is distinguished from stale data and faster feeds are explained', () => {
  // Reported scenario: Dec 22 19:39 Mountain = Dec 23 02:39 UTC; prior run Dec 22 04:10 UTC (22h29m old).
  const now = Date.parse('2026-12-23T02:39:00Z')
  const snap = {
    asOf: '2026-12-17',
    latest: { available: 27 },
    retrievedAt: '2026-12-22T04:10:52Z',
    refreshStatus: 'ok',
    ceilingSource: 'OFR_CREDIT',
    sourceErrors: {},
    latestDates: { DGS2: '2026-12-21', OFR_CREDIT: '2026-12-17' },
  }
  const f = assessRiskFreshness(snap, now)
  assert.equal(f.status, 'lagged')
  assert.equal(f.staleRefresh, false)
  assert.equal(f.staleObservation, false)
  assert.equal(f.expectedLag, true)
  assert.equal(f.obsBusinessDays, 4)
  assert.equal(f.latestSourceDate, '2026-12-21')
  assert.match(f.badge, /expected OFR lag/i)
  assert.match(f.summary, /OFR_CREDIT/)
  assert.match(f.summary, /2026-12-21/)
})

test('weekday overdue refresh (>36h) or >5 business-day observation flags stale, while weekend gap does not false-alarm', () => {
  const base = {
    asOf: '2026-12-18',
    latest: { available: 27 },
    retrievedAt: '2026-12-19T03:00:00Z',
    refreshStatus: 'ok',
    sourceErrors: {},
    latestDates: { OFR_CREDIT: '2026-12-18' },
  }
  // Sunday evening (40h after Friday night run) is within the 84h weekend window.
  const sunday = Date.parse('2026-12-20T19:00:00Z')
  assert.equal(assessRiskFreshness(base, sunday).staleRefresh, false)

  // Wednesday afternoon (40h after Monday night run) exceeds 36h weekday budget -> stale.
  const wed = Date.parse('2026-12-23T20:00:00Z')
  const overdue = assessRiskFreshness({ ...base, retrievedAt: '2026-12-22T02:00:00Z' }, wed)
  assert.equal(overdue.status, 'stale')
  assert.equal(overdue.staleRefresh, true)

  // Observation >5 business days old flags staleObservation even if a refresh just ran.
  const oldObs = assessRiskFreshness(
    { ...base, asOf: '2026-12-10', retrievedAt: '2026-12-23T03:38:00Z' },
    Date.parse('2026-12-23T12:00:00Z')
  )
  assert.equal(oldObs.status, 'stale')
  assert.equal(oldObs.staleObservation, true)
})

test('partial refresh flags partial status and preserves lastFullSuccessAt', () => {
  const now = Date.parse('2026-12-23T12:00:00Z')
  const f = assessRiskFreshness({
    asOf: '2026-12-18',
    latest: { available: 27 },
    retrievedAt: '2026-12-23T03:38:00Z',
    refreshStatus: 'partial',
    lastFullSuccessAt: '2026-12-22T04:10:00Z',
    sourceErrors: { OFR: 'HTTP 503' },
    latestDates: { OFR_CREDIT: '2026-12-18', DGS2: '2026-12-22' },
  }, now)
  assert.equal(f.status, 'partial')
  assert.equal(f.partial, true)
  assert.equal(f.lastFullSuccessAt, '2026-12-22T04:10:00Z')
  assert.match(f.summary, /Last full refresh 2026-12-22 04:10 UTC/)
})

test('Recovery Thrust freshness is evaluated independently from Risk Monitor', () => {
  const now = Date.parse('2026-12-23T12:00:00Z')
  const fresh = assessThrustFreshness({
    status: 'ready',
    date: '2026-12-22',
    retrievedAt: '2026-12-23T03:38:35Z',
  }, now)
  assert.equal(fresh.status, 'current')
  assert.equal(fresh.asOf, '2026-12-22')
  assert.equal(formatUtcTimestamp(fresh.retrievedAt), '2026-12-23 03:38 UTC')

  // Legacy thrust.json without retrievedAt still evaluates date cleanly.
  const legacy = assessThrustFreshness({ status: 'ready', date: '2026-12-22' }, now)
  assert.equal(legacy.status, 'current')
  assert.equal(legacy.retrievedAt, null)

  // Overdue thrust refresh or stale date flags stale.
  const stale = assessThrustFreshness({
    status: 'ready',
    date: '2026-12-15',
    retrievedAt: '2026-12-16T04:00:00Z',
  }, now)
  assert.equal(stale.status, 'stale')
  assert.equal(stale.staleObservation, true)
  assert.equal(stale.staleRefresh, true)
})

test('risk/index.html and risk/dashboard.mjs wire per-calculation freshness UI without breaking cache tests', () => {
  const html = fs.readFileSync(fileURLToPath(new URL('../risk/index.html', import.meta.url)), 'utf8')
  const js = fs.readFileSync(fileURLToPath(new URL('../risk/dashboard.mjs', import.meta.url)), 'utf8')
  assert.ok(html.includes('id="riskStatusBadge"'))
  assert.ok(html.includes('id="riskRefresh"'))
  assert.ok(html.includes('id="thrustRefresh"'))
  assert.ok(js.includes("from './freshness.mjs?v=0.4'"))
  assert.ok(js.indexOf("const rawBase='") < js.indexOf('function renderThrust('))
})
