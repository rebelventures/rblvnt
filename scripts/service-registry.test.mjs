import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import {
  loadRegistry,
  validateRegistry,
  searchServices,
  dueForReverification,
  normalizeServiceUrl,
  FORBIDDEN_PUBLIC_FIELDS,
} from './query-service-registry.mjs'

const registry = loadRegistry()

test('lab/service-research-registry.json passes full schema and invariant validation (#241, #300)', () => {
  assert.deepEqual(validateRegistry(registry), [])
  assert.equal(registry.services.length, 23, 'expected all 23 PR #36 baseline seeded services preserved')
  assert.ok(registry.enums.status.includes('retired'), 'expected retired lifecycle status in schema enums')
})

test('public baseline snapshot preserves PR #36 seed provenance, distinguishes live canonical D1, and excludes private fields', () => {
  assert.equal(registry.snapshotType, 'public-static-baseline-snapshot')
  assert.match(registry.seedProvenance, /PR #36/)
  assert.equal(registry.canonicalLiveRegistry.storage, 'Cloudflare D1 (OBS, private Lab)')
  assert.equal(registry.canonicalLiveRegistry.privateEditsInPublicSnapshot, false)
  for (const s of registry.services) {
    for (const priv of FORBIDDEN_PUBLIC_FIELDS) {
      assert.equal(Object.hasOwn(s, priv), false, `${s.id} must not expose private field ${priv}`)
    }
  }
  const leaked = {
    ...registry,
    services: [{ ...registry.services[0], dismissed: true, dismissedBy: 'gemini-steve_4', audit: [{ action: 'dismiss' }] }],
  }
  const errs = validateRegistry(leaked)
  assert.ok(errs.some(e => e.includes('dismissed') && e.includes('must not appear')))
  assert.ok(errs.some(e => e.includes('audit') && e.includes('must not appear')))
})

test('registry is seeded from #239, #240, #123, #218, and #237 and links adopted services to existing inventory', () => {
  const byId = new Map(registry.services.map(s => [s.id, s]))
  assert.ok(byId.has('freeai'), 'missing #239 FreeAI.com seed')
  assert.ok(byId.get('freeai').tickets.includes(239))

  for (const id of ['upstash-redis-qstash', 'sentry', 'posthog', 'sec-edgar', 'treasury-fiscal-data', 'frankfurter']) {
    assert.ok(byId.has(id), `missing #240 seed ${id}`)
    assert.ok(byId.get(id).tickets.includes(240), `${id} should reference ticket #240`)
  }

  const sec = byId.get('sec-edgar')
  assert.equal(sec.status, 'adopted')
  assert.equal(sec.inventoryRef, 'SEC EDGAR')
  assert.equal(sec.creditCardRequired, 'no')

  const rt = byId.get('rottentomatoes-scraping')
  assert.equal(rt.status, 'rejected')
  assert.ok(rt.rejectionRationale && rt.rejectionRationale.length > 20)
})

test('searchServices filters accurately by query, category, status, creditCardRequired, ticket, and includeInactive', () => {
  const noCard = searchServices(registry, { creditCardRequired: 'no' })
  assert.ok(noCard.length >= 4)
  assert.ok(noCard.every(s => s.creditCardRequired === 'no'))

  const t240 = searchServices(registry, { ticket: 240 })
  assert.ok(t240.length >= 6)

  const inference = searchServices(registry, { category: 'inference', q: 'freeai' })
  assert.deepEqual(inference.map(s => s.id), ['freeai'])

  const activeOnly = searchServices(registry, { includeInactive: false })
  assert.ok(!activeOnly.some(s => s.status === 'rejected' || s.status === 'retired'))
})

test('dueForReverification flags stale active services according to per-service cadence and excludes rejected/retired', () => {
  assert.equal(dueForReverification(registry, '2026-12-23').length, 0)
  const after70Days = dueForReverification(registry, '2027-03-03')
  assert.ok(after70Days.some(s => s.id === 'freeai'))
  assert.ok(!after70Days.some(s => s.id === 'sec-edgar'))
  const afterYear = dueForReverification(registry, '2027-12-24')
  const activeCount = registry.services.filter(s => s.status !== 'rejected' && s.status !== 'retired').length
  assert.equal(afterYear.length, activeCount)
})

test('normalizeServiceUrl canonicalizes host casing, www prefix, trailing slashes, and utm parameters', () => {
  assert.equal(normalizeServiceUrl('https://www.FreeAI.com/'), 'https://freeai.com')
  assert.equal(
    normalizeServiceUrl('https://Example.org/api/v1/?utm_source=x&b=2&a=1#frag'),
    'https://example.org/api/v1?a=1&b=2'
  )
})

test('validator rejects malformed status/rationale/inventoryRef/retired/deterioration/duplicate entries', () => {
  const bad = {
    schemaVersion: 1,
    asOf: '2026-12-25',
    defaultReverifyDays: 90,
    services: [
      {
        id: 'bad-one',
        name: 'Bad Rejected',
        url: 'https://example.com',
        category: 'inference',
        freeTierLimits: 'Unknown',
        creditCardRequired: 'no',
        potentialValue: 'Test',
        status: 'rejected',
        rejectionRationale: null,
        tickets: [241],
        lastVerified: '2026-12-23',
      },
      {
        id: 'bad-retired',
        name: 'Bad Retired',
        url: 'https://retired.example.com',
        category: 'inference',
        freeTierLimits: 'Unknown',
        creditCardRequired: 'no',
        potentialValue: 'Test',
        status: 'retired',
        rejectionRationale: 'short',
        tickets: [241],
        lastVerified: '2026-12-23',
      },
      {
        id: 'bad-two',
        name: 'Bad Adopted',
        url: 'https://adopted.example.com',
        category: 'data-feed',
        freeTierLimits: 'Free',
        creditCardRequired: 'no',
        potentialValue: 'Test',
        status: 'adopted',
        rejectionRationale: null,
        tickets: [241],
        lastVerified: '2026-12-23',
        inventoryRef: null,
        deteriorationFlag: true,
        deteriorationNote: 'tiny',
      },
      {
        id: 'dup-url',
        name: 'Duplicate URL',
        url: 'https://www.example.com/',
        category: 'inference',
        freeTierLimits: 'Free',
        creditCardRequired: 'no',
        potentialValue: 'Test',
        status: 'candidate',
        rejectionRationale: null,
        tickets: [241],
        lastVerified: '2026-12-23',
      },
    ],
  }
  const errs = validateRegistry(bad)
  assert.ok(errs.some(e => e.includes('bad-one') && e.includes('rejectionRationale')))
  assert.ok(errs.some(e => e.includes('bad-retired') && e.includes('rejectionRationale')))
  assert.ok(errs.some(e => e.includes('bad-two') && e.includes('inventoryRef')))
  assert.ok(errs.some(e => e.includes('bad-two') && e.includes('deteriorationNote')))
  assert.ok(errs.some(e => e.includes('dup-url') && e.includes('duplicate canonical url')))
})

test('lab/context.json and llms.txt expose service-research-registry.json for agent discovery', () => {
  const ctx = JSON.parse(fs.readFileSync(fileURLToPath(new URL('../lab/context.json', import.meta.url)), 'utf8'))
  const llms = fs.readFileSync(fileURLToPath(new URL('../llms.txt', import.meta.url)), 'utf8')
  assert.equal(ctx.serviceResearchRegistry, 'https://rblvnt.com/lab/service-research-registry.json')
  assert.ok(llms.includes('https://rblvnt.com/lab/service-research-registry.json'))
})