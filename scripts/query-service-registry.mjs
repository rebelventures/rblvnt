import fs from 'node:fs'
import { pathToFileURL } from 'node:url'

export const VALID_STATUSES = ['candidate', 'evaluated', 'rejected', 'adopted', 'retired']
export const VALID_CARD_VALUES = ['yes', 'no', 'unknown']
export const FORBIDDEN_PUBLIC_FIELDS = [
  'dismissed', 'dismissedBy', 'dismissedAt', 'dismissReason',
  'audit', 'updatedBy', 'updatedAt', 'actorRole', 'reportedModel',
  'ownerAuthId', 'deteriorationBy', 'privateNotes'
]

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/
const DAY_MS = 86400000

function isValidIsoDate(s) {
  if (typeof s !== 'string' || !ISO_DATE.test(s)) return false
  const ms = Date.parse(s + 'T00:00:00Z')
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === s
}

export function normalizeServiceUrl(raw) {
  const u = new URL(raw)
  if (u.protocol !== 'https:' || u.username || u.password || !u.hostname) {
    throw new Error('URL must be credential-free https')
  }
  const host = u.hostname.toLowerCase().replace(/^www\./, '')
  const port = u.port && u.port !== '443' ? ':' + u.port : ''
  let pathname = u.pathname.replace(/\/+$/, '')
  if (pathname === '/') pathname = ''
  const params = new URLSearchParams()
  for (const [k, v] of [...u.searchParams.entries()].sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]))) {
    if (!/^utm_/i.test(k)) params.append(k, v)
  }
  const qs = params.toString()
  return 'https://' + host + port + pathname + (qs ? '?' + qs : '')
}

export function loadRegistry(fileUrl = new URL('../lab/service-research-registry.json', import.meta.url)) {
  return JSON.parse(fs.readFileSync(fileUrl, 'utf8'))
}

export function validateRegistry(registry) {
  const errors = []
  if (!registry || typeof registry !== 'object') return ['Registry root must be an object']
  if (registry.schemaVersion !== 1) errors.push('schemaVersion must be 1')
  if (!isValidIsoDate(registry.asOf)) errors.push('asOf must be a valid YYYY-MM-DD date')
  if (!Number.isInteger(registry.defaultReverifyDays) || registry.defaultReverifyDays < 7 || registry.defaultReverifyDays > 365) {
    errors.push('defaultReverifyDays must be an integer between 7 and 365')
  }
  if (!Array.isArray(registry.services) || registry.services.length === 0) {
    errors.push('services must be a non-empty array')
    return errors
  }

  const seenIds = new Set()
  const seenUrls = new Set()
  for (const [idx, s] of registry.services.entries()) {
    const label = s?.id || `index ${idx}`
    if (!s || typeof s !== 'object') {
      errors.push(`${label}: entry must be an object`)
      continue
    }
    for (const priv of FORBIDDEN_PUBLIC_FIELDS) {
      if (Object.hasOwn(s, priv)) errors.push(`${label}: private field ${priv} must not appear in public snapshot`)
    }
    if (typeof s.id !== 'string' || !/^[a-z0-9][a-z0-9-]{1,63}$/.test(s.id)) {
      errors.push(`${label}: invalid id slug`)
    } else if (seenIds.has(s.id)) {
      errors.push(`${label}: duplicate id`)
    } else {
      seenIds.add(s.id)
    }
    if (typeof s.name !== 'string' || !s.name.trim()) errors.push(`${label}: name required`)
    try {
      const canonical = normalizeServiceUrl(s.url)
      if (seenUrls.has(canonical)) errors.push(`${label}: duplicate canonical url ${canonical}`)
      else seenUrls.add(canonical)
    } catch {
      errors.push(`${label}: url must be credential-free https`)
    }
    if (typeof s.category !== 'string' || !/^[a-z][a-z0-9-]{1,40}$/.test(s.category)) {
      errors.push(`${label}: invalid category`)
    }
    if (typeof s.freeTierLimits !== 'string' || !s.freeTierLimits.trim()) {
      errors.push(`${label}: freeTierLimits required`)
    }
    if (!VALID_CARD_VALUES.includes(s.creditCardRequired)) {
      errors.push(`${label}: creditCardRequired must be one of ${VALID_CARD_VALUES.join(', ')}`)
    }
    if (typeof s.potentialValue !== 'string' || !s.potentialValue.trim()) {
      errors.push(`${label}: potentialValue required`)
    }
    if (!VALID_STATUSES.includes(s.status)) {
      errors.push(`${label}: status must be one of ${VALID_STATUSES.join(', ')}`)
    }
    if (s.status === 'rejected' || s.status === 'retired') {
      if (typeof s.rejectionRationale !== 'string' || s.rejectionRationale.trim().length < 10) {
        errors.push(`${label}: ${s.status} service must include rejectionRationale`)
      }
    } else if (s.rejectionRationale !== null && s.rejectionRationale !== undefined) {
      errors.push(`${label}: non-rejected/non-retired service should have rejectionRationale: null`)
    }
    if (s.status === 'adopted') {
      if (typeof s.inventoryRef !== 'string' || !s.inventoryRef.trim()) {
        errors.push(`${label}: adopted service must link inventoryRef to existing inventory`)
      }
    }
    if (s.deteriorationFlag === true) {
      if (s.status !== 'adopted') errors.push(`${label}: deteriorationFlag applies only to adopted services`)
      if (typeof s.deteriorationNote !== 'string' || s.deteriorationNote.trim().length < 10) {
        errors.push(`${label}: deteriorationFlag requires deteriorationNote`)
      }
    }
    if (!Array.isArray(s.tickets) || s.tickets.length === 0 || s.tickets.some(t => !Number.isInteger(t) || t <= 0)) {
      errors.push(`${label}: tickets must be a non-empty array of positive integers`)
    }
    if (!isValidIsoDate(s.lastVerified)) {
      errors.push(`${label}: lastVerified must be a valid YYYY-MM-DD date`)
    }
    const reverify = s.reverifyDays ?? registry.defaultReverifyDays
    if (!Number.isInteger(reverify) || reverify < 7 || reverify > 365) {
      errors.push(`${label}: reverifyDays must be an integer between 7 and 365`)
    }
  }
  return errors
}

export function searchServices(
  registry,
  { q = '', category = '', status = '', creditCardRequired = '', ticket = null, includeInactive = true } = {}
) {
  const terms = String(q || '').toLowerCase().split(/\s+/).filter(Boolean)
  const explicitInactive = status === 'rejected' || status === 'retired'
  return (registry.services || []).filter(s => {
    if (!includeInactive && !explicitInactive && (s.status === 'rejected' || s.status === 'retired')) return false
    if (category && s.category !== category) return false
    if (status && s.status !== status) return false
    if (creditCardRequired && s.creditCardRequired !== creditCardRequired) return false
    if (ticket !== null && ticket !== undefined && !s.tickets.includes(Number(ticket))) return false
    if (terms.length) {
      const hay = [
        s.id, s.name, s.url, s.category, s.capabilities || '',
        s.freeTierLimits, s.potentialValue, s.rejectionRationale || '', s.inventoryRef || '',
      ]
        .join(' ')
        .toLowerCase()
      if (!terms.every(t => hay.includes(t))) return false
    }
    return true
  })
}

export function dueForReverification(registry, asOfIso = new Date().toISOString().slice(0, 10)) {
  if (!isValidIsoDate(asOfIso)) throw new Error('Invalid asOfIso date: ' + asOfIso)
  const asOfMs = Date.parse(asOfIso + 'T00:00:00Z')
  const defaultDays = registry.defaultReverifyDays || 90
  return (registry.services || [])
    .filter(s => s.status !== 'rejected' && s.status !== 'retired')
    .map(s => {
      const cadence = s.reverifyDays || defaultDays
      const verifiedMs = Date.parse(s.lastVerified + 'T00:00:00Z')
      const ageDays = Math.floor((asOfMs - verifiedMs) / DAY_MS)
      const reverifyBy = new Date(verifiedMs + cadence * DAY_MS).toISOString().slice(0, 10)
      return { ...s, ageDays, reverifyBy, due: ageDays >= cadence }
    })
    .filter(s => s.due)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2)
  const flag = name => {
    const idx = args.indexOf(name)
    return idx >= 0 ? args[idx + 1] : ''
  }
  const registry = loadRegistry()
  if (args.includes('--validate')) {
    const errs = validateRegistry(registry)
    if (errs.length) {
      console.error('Service Research Registry validation failed:\n- ' + errs.join('\n- '))
      process.exitCode = 1
    } else {
      console.log(`PASS: ${registry.services.length} services validated (asOf ${registry.asOf})`)
    }
  } else if (args.includes('--stale')) {
    const asOf = flag('--as-of') || new Date().toISOString().slice(0, 10)
    console.log(JSON.stringify({ asOf, due: dueForReverification(registry, asOf) }, null, 2))
  } else {
    const results = searchServices(registry, {
      q: flag('--q'),
      category: flag('--category'),
      status: flag('--status'),
      creditCardRequired: flag('--card'),
      ticket: flag('--ticket') ? Number(flag('--ticket')) : null,
      includeInactive: !args.includes('--active-only'),
    })
    console.log(JSON.stringify({ count: results.length, services: results }, null, 2))
  }
}