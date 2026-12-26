import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { FORBIDDEN_SCOPES, isDurableSqlitePath, sha256Hex } from './release-dispatcher.mjs'

export const ALLOWED_IDENTITY_ROLES = Object.freeze(['approver', 'requestor', 'owner'])
export const ROLE_ALLOWED_SCOPES = Object.freeze({
  approver: Object.freeze(['release_authorize', 'release_revoke']),
  requestor: Object.freeze(['release_request']),
  owner: Object.freeze(['identity_admin', 'release_revoke']),
})
export const MAX_ENVELOPE_SKEW_MS = 5 * 60 * 1000
export const MAX_IDENTITY_TTL_DAYS = 90

const ACTOR_ID_RE = /^[a-z0-9][a-z0-9._-]{2,63}$/
const NONCE_RE = /^[A-Za-z0-9._:-]{12,128}$/
const TOKEN_PREFIX_BY_ROLE = Object.freeze({
  approver: 'rblvnt_apr_',
  requestor: 'rblvnt_req_',
  owner: 'rblvnt_own_',
})

function check(ok, message, code = 'IDENTITY_ERROR') {
  if (!ok) {
    const err = new Error(message)
    err.code = code
    throw err
  }
}

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false
  return timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'))
}

function validateScopes(role, scopes) {
  check(Array.isArray(scopes) && scopes.length > 0, 'Identity scopes must be a non-empty array', 'INVALID_SCOPES')
  const allowed = ROLE_ALLOWED_SCOPES[role]
  check(allowed, `Unsupported role: ${String(role)}`, 'INVALID_ROLE')
  const normalized = [...new Set(scopes.map(s => String(s).trim()))]
  for (const scope of normalized) {
    check(!FORBIDDEN_SCOPES.includes(scope), `Forbidden scope prohibited: ${scope}`, 'EXCESSIVE_PRIVILEGE')
    check(allowed.includes(scope), `Scope "${scope}" is not permitted for role "${role}"`, 'EXCESSIVE_PRIVILEGE')
  }
  return normalized
}

/**
 * Computes an HMAC-SHA256 signature over a canonical HTTP release request envelope
 * binding method, path, ISO timestamp, unique nonce, and exact request body hash.
 */
export function signRequestEnvelope({ credential, method, path, body = '', timestamp, nonce }) {
  check(typeof credential === 'string' && credential.length >= 24, 'Valid credential required to sign envelope', 'AUTH_FAILED')
  check(typeof method === 'string' && method.length > 0, 'HTTP method required', 'INVALID_ENVELOPE')
  check(typeof path === 'string' && path.startsWith('/'), 'Canonical request path required', 'INVALID_ENVELOPE')
  check(typeof timestamp === 'string' && Number.isFinite(Date.parse(timestamp)), 'Valid ISO timestamp required', 'INVALID_ENVELOPE')
  check(typeof nonce === 'string' && NONCE_RE.test(nonce), 'Valid request nonce required', 'INVALID_ENVELOPE')
  const bodyStr = typeof body === 'string' ? body : JSON.stringify(body)
  const bodyHash = createHash('sha256').update(bodyStr, 'utf8').digest('hex')
  const canonical = `${method.toUpperCase()}\n${path}\n${timestamp}\n${nonce}\n${bodyHash}`
  return createHmac('sha256', credential).update(canonical, 'utf8').digest('hex')
}

function rowToIdentity(row, includeDigest = false) {
  if (!row) return null
  const out = {
    actor: row.actor,
    role: row.role,
    scopes: JSON.parse(row.scopes_json),
    createdAt: row.created_at,
    createdBy: row.created_by,
    expiresAt: row.expires_at,
    rotatedAt: row.rotated_at || null,
    revoked: Boolean(row.revoked_at),
    revokedAt: row.revoked_at || null,
    revokeReason: row.revoke_reason || null,
  }
  if (includeDigest) {
    out.credentialDigest = row.credential_digest
    out.hmacKeyHex = row.hmac_key_hex
  }
  return out
}

/**
 * Durable SQLite-backed identity registry enforcing separate revocable identities
 * for Sirena (approver), Steve (requestor), and Owner (admin/revocation), with
 * zero shared credentials, bounded expiration, instant revocation, and durable
 * nonce replay protection for signed request envelopes.
 */
export class ReleaseIdentityStore {
  constructor(dbPath) {
    check(typeof dbPath === 'string' && dbPath.trim().length > 0, 'Identity store dbPath is required', 'INVALID_STORE')
    this.dbPath = dbPath
    this._isDurable = isDurableSqlitePath(dbPath)
    this.db = new DatabaseSync(dbPath)
    this._closed = false
    if (this._isDurable) {
      this.db.exec('PRAGMA journal_mode = WAL;')
      this.db.exec('PRAGMA synchronous = FULL;')
    }
    this.db.exec('PRAGMA busy_timeout = 5000;')
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS release_identities (
        actor TEXT PRIMARY KEY,
        role TEXT NOT NULL,
        scopes_json TEXT NOT NULL,
        credential_digest TEXT NOT NULL UNIQUE,
        hmac_key_hex TEXT NOT NULL,
        created_at TEXT NOT NULL,
        created_by TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        expires_at_ms INTEGER NOT NULL,
        rotated_at TEXT,
        revoked_at TEXT,
        revoke_reason TEXT
      );
      CREATE TABLE IF NOT EXISTS release_request_nonces (
        actor TEXT NOT NULL,
        nonce TEXT NOT NULL,
        seen_at_ms INTEGER NOT NULL,
        expires_at_ms INTEGER NOT NULL,
        PRIMARY KEY (actor, nonce)
      );
    `)
  }

  get isDurable() {
    return this._isDurable && !this._closed
  }

  _tx(fn) {
    check(!this._closed, 'Identity store is closed', 'STORE_CLOSED')
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      this.db.exec('COMMIT')
      return result
    } catch (err) {
      try { this.db.exec('ROLLBACK') } catch {}
      throw err
    }
  }

  provisionIdentity({ actor, role, scopes, ttlDays = 30, createdBy = 'owner', nowIso = new Date().toISOString() }) {
    check(typeof actor === 'string' && ACTOR_ID_RE.test(actor), 'Invalid actor identifier', 'INVALID_ACTOR')
    check(ALLOWED_IDENTITY_ROLES.includes(role), `Disallowed identity role: ${String(role)}`, 'INVALID_ROLE')
    const validScopes = validateScopes(role, scopes || ROLE_ALLOWED_SCOPES[role])
    check(Number.isInteger(ttlDays) && ttlDays >= 1 && ttlDays <= MAX_IDENTITY_TTL_DAYS, `ttlDays must be 1-${MAX_IDENTITY_TTL_DAYS}`, 'INVALID_TTL')
    const nowMs = Date.parse(nowIso)
    check(Number.isFinite(nowMs), 'Invalid nowIso timestamp', 'INVALID_TIME')
    const expiresAtMs = nowMs + ttlDays * 86400000
    const expiresAt = new Date(expiresAtMs).toISOString()

    const credential = TOKEN_PREFIX_BY_ROLE[role] + randomBytes(24).toString('hex')
    const digest = sha256Hex(credential)
    // Store credential bytes hex ONLY for HMAC verification inside trusted runner DB;
    // never returned by listIdentities() or exposed outside the trusted runner boundary.
    const hmacKeyHex = Buffer.from(credential, 'utf8').toString('hex')

    const record = this._tx(() => {
      const existing = this.db.prepare('SELECT actor FROM release_identities WHERE actor = ?').get(actor)
      check(!existing, `Identity ${actor} already exists (use rotateIdentity instead)`, 'DUPLICATE_ACTOR')
      this.db.prepare(`
        INSERT INTO release_identities (
          actor, role, scopes_json, credential_digest, hmac_key_hex,
          created_at, created_by, expires_at, expires_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        actor,
        role,
        JSON.stringify(validScopes),
        digest,
        hmacKeyHex,
        nowIso,
        String(createdBy),
        expiresAt,
        expiresAtMs
      )
      return rowToIdentity(this.db.prepare('SELECT * FROM release_identities WHERE actor = ?').get(actor), false)
    })

    return { identity: record, credential }
  }

  rotateIdentity({ actor, ttlDays = 30, rotatedBy = 'owner', nowIso = new Date().toISOString() }) {
    check(typeof actor === 'string' && ACTOR_ID_RE.test(actor), 'Invalid actor identifier', 'INVALID_ACTOR')
    check(Number.isInteger(ttlDays) && ttlDays >= 1 && ttlDays <= MAX_IDENTITY_TTL_DAYS, `ttlDays must be 1-${MAX_IDENTITY_TTL_DAYS}`, 'INVALID_TTL')
    const nowMs = Date.parse(nowIso)
    check(Number.isFinite(nowMs), 'Invalid nowIso timestamp', 'INVALID_TIME')
    const expiresAtMs = nowMs + ttlDays * 86400000
    const expiresAt = new Date(expiresAtMs).toISOString()

    return this._tx(() => {
      const existing = this.db.prepare('SELECT * FROM release_identities WHERE actor = ?').get(actor)
      check(existing, `Unknown actor: ${actor}`, 'ACTOR_NOT_FOUND')
      check(!existing.revoked_at, `Cannot rotate permanently revoked actor ${actor}`, 'ACTOR_REVOKED')
      const credential = TOKEN_PREFIX_BY_ROLE[existing.role] + randomBytes(24).toString('hex')
      const digest = sha256Hex(credential)
      const hmacKeyHex = Buffer.from(credential, 'utf8').toString('hex')
      this.db.prepare(`
        UPDATE release_identities
        SET credential_digest = ?, hmac_key_hex = ?, rotated_at = ?, expires_at = ?, expires_at_ms = ?
        WHERE actor = ?
      `).run(digest, hmacKeyHex, nowIso, expiresAt, expiresAtMs, actor)
      return {
        identity: rowToIdentity(this.db.prepare('SELECT * FROM release_identities WHERE actor = ?').get(actor), false),
        credential,
        rotatedBy: String(rotatedBy),
      }
    })
  }

  revokeIdentity({ actor, reason = 'owner_revoked', revokedBy = 'owner', nowIso = new Date().toISOString() }) {
    check(typeof actor === 'string' && ACTOR_ID_RE.test(actor), 'Invalid actor identifier', 'INVALID_ACTOR')
    return this._tx(() => {
      const res = this.db.prepare(`
        UPDATE release_identities
        SET revoked_at = ?, revoke_reason = ?
        WHERE actor = ?
      `).run(nowIso, `${String(revokedBy)}: ${String(reason)}`, actor)
      check(Number(res.changes) === 1, `Unknown actor: ${actor}`, 'ACTOR_NOT_FOUND')
      return rowToIdentity(this.db.prepare('SELECT * FROM release_identities WHERE actor = ?').get(actor), false)
    })
  }

  listIdentities() {
    check(!this._closed, 'Identity store is closed', 'STORE_CLOSED')
    const rows = this.db.prepare('SELECT * FROM release_identities ORDER BY role, actor').all()
    return rows.map(r => rowToIdentity(r, false))
  }

  authenticateCredential({ credential, expectedRole, nowIso = new Date().toISOString() }) {
    check(!this._closed, 'Identity store is closed', 'STORE_CLOSED')
    check(typeof credential === 'string' && credential.length >= 24, 'Valid actor credential required', 'AUTH_FAILED')
    const nowMs = Date.parse(nowIso)
    check(Number.isFinite(nowMs), 'Invalid nowIso timestamp', 'INVALID_TIME')
    const digest = sha256Hex(credential)
    const rows = this.db.prepare('SELECT * FROM release_identities').all()
    const match = rows.find(r => safeEqual(r.credential_digest, digest))
    check(match, 'Unknown or invalid actor credential', 'AUTH_FAILED')
    check(!match.revoked_at, `Actor identity ${match.actor} has been revoked`, 'ACTOR_REVOKED')
    check(Number(match.expires_at_ms) > nowMs, `Actor identity ${match.actor} has expired`, 'ACTOR_EXPIRED')
    if (expectedRole) {
      check(match.role === expectedRole, `Role mismatch: expected ${expectedRole}, got ${match.role}`, 'FORBIDDEN_ROLE')
    }
    const scopes = validateScopes(match.role, JSON.parse(match.scopes_json))
    return {
      actor: match.actor,
      role: match.role,
      scopes,
      digest: match.credential_digest,
      expiresAt: match.expires_at,
    }
  }

  /**
   * Authenticates an incoming HTTP request using:
   * - Authorization: Bearer <credential>
   * - X-Release-Timestamp: <ISO-8601> (within +/- 5 min skew)
   * - X-Release-Nonce: <unique 12-128 char token> (single-use in durable SQLite)
   * - X-Release-Signature: <HMAC-SHA256 hex over canonical method/path/ts/nonce/bodyHash>
   */
  verifySignedRequest({ headers = {}, method, path, rawBody = '', expectedRole, nowIso = new Date().toISOString() }) {
    const getHeader = name => {
      const target = name.toLowerCase()
      for (const [k, v] of Object.entries(headers)) {
        if (k.toLowerCase() === target) return Array.isArray(v) ? v[0] : v
      }
      return undefined
    }
    const authHeader = getHeader('authorization')
    check(typeof authHeader === 'string' && authHeader.startsWith('Bearer '), 'Bearer credential required', 'AUTH_FAILED')
    const credential = authHeader.slice(7).trim()
    const actorInfo = this.authenticateCredential({ credential, expectedRole, nowIso })

    const timestamp = getHeader('x-release-timestamp')
    const nonce = getHeader('x-release-nonce')
    const signature = getHeader('x-release-signature')
    check(typeof timestamp === 'string' && Number.isFinite(Date.parse(timestamp)), 'Missing or invalid X-Release-Timestamp', 'INVALID_ENVELOPE')
    check(typeof nonce === 'string' && NONCE_RE.test(nonce), 'Missing or invalid X-Release-Nonce', 'INVALID_ENVELOPE')
    check(typeof signature === 'string' && /^[0-9a-f]{64}$/.test(signature), 'Missing or invalid X-Release-Signature', 'INVALID_SIGNATURE')

    const nowMs = Date.parse(nowIso)
    const reqMs = Date.parse(timestamp)
    check(Math.abs(nowMs - reqMs) <= MAX_ENVELOPE_SKEW_MS, 'Signed request timestamp outside allowed skew window', 'ENVELOPE_EXPIRED')

    const expectedSig = signRequestEnvelope({ credential, method, path, body: rawBody, timestamp, nonce })
    check(safeEqual(signature, expectedSig), 'Signed request HMAC verification failed', 'INVALID_SIGNATURE')

    // Atomically record nonce to prevent replay across requests or restarts.
    this._tx(() => {
      this.db.prepare('DELETE FROM release_request_nonces WHERE expires_at_ms <= ?').run(nowMs)
      const existing = this.db
        .prepare('SELECT nonce FROM release_request_nonces WHERE actor = ? AND nonce = ?')
        .get(actorInfo.actor, nonce)
      check(!existing, 'Signed request nonce replay rejected', 'NONCE_REPLAY')
      this.db
        .prepare('INSERT INTO release_request_nonces (actor, nonce, seen_at_ms, expires_at_ms) VALUES (?, ?, ?, ?)')
        .run(actorInfo.actor, nonce, nowMs, nowMs + MAX_ENVELOPE_SKEW_MS * 2)
    })

    return { ...actorInfo, credential, timestamp, nonce }
  }

  /**
   * Returns a live array-like lookup view compatible with ReleaseDispatcher.identities.find(...)
   * so revocations and expirations in durable SQLite take effect immediately without restarts.
   */
  asLiveDispatcherIdentities(nowFn = () => new Date().toISOString()) {
    const store = this
    return {
      find(predicate) {
        check(!store._closed, 'Identity store is closed', 'STORE_CLOSED')
        const nowMs = Date.parse(nowFn())
        const rows = store.db.prepare('SELECT * FROM release_identities').all()
        const mapped = rows
          .filter(r => r.revoked_at || Number(r.expires_at_ms) > nowMs)
          .map(r => ({
            actor: r.actor,
            role: r.role,
            credentialDigest: r.credential_digest,
            revoked: Boolean(r.revoked_at),
            scopes: JSON.parse(r.scopes_json),
          }))
        return mapped.find(predicate)
      },
    }
  }

  close() {
    if (!this._closed) {
      this._closed = true
      this.db.close()
    }
  }
}
