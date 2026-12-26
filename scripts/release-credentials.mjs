import { createSign } from 'node:crypto'

export const ALLOWED_RELEASE_REPO = 'rebelventures/rblvnt'
export const ALLOWED_WORKER_NAME = 'rblvnt-agents'
export const MAX_GITHUB_APP_JWT_SECONDS = 60
export const MAX_GITHUB_INSTALL_TOKEN_TTL_MS = 65 * 60 * 1000 // GitHub App installation tokens are strictly 1h (5m clock slack)
export const MAX_CLOUDFLARE_TOKEN_TTL_DAYS = 90

export const REQUIRED_GH_MERGE_PERMISSIONS = Object.freeze({
  contents: 'write',
  pull_requests: 'write',
  checks: 'read',
  metadata: 'read',
})

export const REQUIRED_GH_READ_PERMISSIONS = Object.freeze({
  contents: 'read',
  pull_requests: 'read',
  checks: 'read',
  metadata: 'read',
})

export const FORBIDDEN_CF_PROBE_PATHS = Object.freeze([
  Object.freeze({ name: 'billing', path: accountId => `/accounts/${encodeURIComponent(accountId)}/billing/profile` }),
  Object.freeze({ name: 'dns_zones', path: () => '/zones?per_page=1' }),
  Object.freeze({ name: 'd1_admin', path: accountId => `/accounts/${encodeURIComponent(accountId)}/d1/database?per_page=1` }),
  Object.freeze({ name: 'account_tokens', path: accountId => `/accounts/${encodeURIComponent(accountId)}/tokens?per_page=1` }),
])

const FORBIDDEN_CF_BINDING_TYPES = Object.freeze([
  'r2_bucket',
  'kv_namespace',
  'queue',
  'durable_object_namespace',
  'vectorize',
  'hyperdrive',
  'browser',
  'workflow',
  'analytics_engine',
])

function check(ok, message, code = 'CREDENTIAL_POLICY_VIOLATION') {
  if (!ok) {
    const err = new Error(message)
    err.code = code
    throw err
  }
}

function base64UrlEncode(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8')
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

/**
 * Generates a short-lived RS256 GitHub App JWT (<= 60s lifetime) using Node's
 * built-in node:crypto signer with zero external dependencies.
 */
export function createGitHubAppJwt({ appId, privateKeyPem, nowSec = Math.floor(Date.now() / 1000), ttlSeconds = MAX_GITHUB_APP_JWT_SECONDS }) {
  check(typeof appId === 'string' || Number.isInteger(appId), 'Valid GitHub App ID required', 'INVALID_APP_CONFIG')
  const iss = String(appId).trim()
  check(/^[0-9]{1,20}$/.test(iss), 'GitHub App ID must be numeric', 'INVALID_APP_CONFIG')
  check(typeof privateKeyPem === 'string' && privateKeyPem.includes('PRIVATE KEY'), 'Valid PEM private key required', 'INVALID_APP_CONFIG')
  check(Number.isInteger(ttlSeconds) && ttlSeconds >= 10 && ttlSeconds <= MAX_GITHUB_APP_JWT_SECONDS, `JWT ttlSeconds must be 10-${MAX_GITHUB_APP_JWT_SECONDS}`, 'INVALID_TTL')

  const header = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))
  const payload = base64UrlEncode(JSON.stringify({
    iat: nowSec - 10,
    exp: nowSec + ttlSeconds,
    iss,
  }))
  const signingInput = `${header}.${payload}`
  const signer = createSign('RSA-SHA256')
  signer.update(signingInput)
  signer.end()
  const signature = base64UrlEncode(signer.sign(privateKeyPem))
  return `${signingInput}.${signature}`
}

/**
 * Recursively scrubs known secret values, Authorization headers, Bearer/token patterns,
 * and sensitive credential strings from audit records, logs, and error outputs.
 */
export function redactSecrets(value, secrets = []) {
  const secretList = secrets.filter(s => typeof s === 'string' && s.length >= 8)
  const scrubString = str => {
    let out = str
    for (const s of secretList) {
      if (out.includes(s)) out = out.split(s).join('[REDACTED]')
    }
    out = out.replace(/\b(Bearer|token)\s+[A-Za-z0-9._-]{12,}/gi, '$1 [REDACTED]')
    out = out.replace(/\brblvnt_(?:apr|req|own)_[A-Za-z0-9]{16,}\b/g, '[REDACTED_IDENTITY_TOKEN]')
    out = out.replace(/\b(?:ghs|ghp|gho|ghu|github_pat)_[A-Za-z0-9_]{16,}\b/g, '[REDACTED_GH_TOKEN]')
    return out
  }

  if (typeof value === 'string') return scrubString(value)
  if (Array.isArray(value)) return value.map(v => redactSecrets(v, secretList))
  if (value && typeof value === 'object') {
    const out = {}
    for (const [k, v] of Object.entries(value)) {
      if (/^(?:authorization|cookie|token|secret|credential|privateKey|privateKeyPem|apiKey|password|hmacKeyHex)$/i.test(k)) {
        out[k] = '[REDACTED]'
      } else {
        out[k] = redactSecrets(v, secretList)
      }
    }
    return out
  }
  return value
}

/**
 * Isolated short-lived credential broker running strictly inside the protected
 * trusted runner.
 *
 * - GitHub: mints single-repo GitHub App installation tokens with strict exact-key
 *   permission allowlist, <=65m bounded TTL, and mandatory DELETE revocation.
 * - Cloudflare: verifies real /user/tokens/verify status + <=90d bounded TTL,
 *   executes live negative-capability probes confirming HTTP 401/403 on Billing,
 *   DNS/Zones, D1 Admin, and Account Tokens, and confirms target Worker access
 *   with zero paid bindings or logpush.
 */
export class ScopedCredentialBroker {
  constructor({
    githubAppId = null,
    githubInstallationId = null,
    githubPrivateKeyPem = null,
    githubApiBase = 'https://api.github.com',
    cloudflareApiToken = null,
    cloudflareAccountId = null,
    cloudflareApiBase = 'https://api.cloudflare.com/client/v4',
    allowedOrigins = null,
    fetchImpl = globalThis.fetch,
    timeoutMs = 15000,
    now = () => new Date().toISOString(),
  } = {}) {
    this.githubAppId = githubAppId
    this.githubInstallationId = githubInstallationId
    this.githubPrivateKeyPem = githubPrivateKeyPem
    this.githubApiBase = githubApiBase.replace(/\/+$/, '')
    this.cloudflareApiToken = cloudflareApiToken
    this.cloudflareAccountId = cloudflareAccountId
    this.cloudflareApiBase = cloudflareApiBase.replace(/\/+$/, '')
    this.allowedOrigins = new Set(
      allowedOrigins || [
        new URL(this.githubApiBase).origin,
        new URL(this.cloudflareApiBase).origin,
      ]
    )
    this.fetchImpl = fetchImpl
    this.timeoutMs = timeoutMs
    this.now = now
    this._activeSecrets = new Set()
    if (cloudflareApiToken) this._activeSecrets.add(cloudflareApiToken)
    if (githubPrivateKeyPem) this._activeSecrets.add(githubPrivateKeyPem)
  }

  _assertAllowedUrl(urlStr) {
    const u = new URL(urlStr)
    const isLocalhost = u.hostname === '127.0.0.1' || u.hostname === 'localhost'
    check(u.protocol === 'https:' || (u.protocol === 'http:' && isLocalhost), `Disallowed protocol for credential call: ${u.protocol}`, 'UNSAFE_URL')
    check(this.allowedOrigins.has(u.origin), `Origin outside credential broker allowlist: ${u.origin}`, 'UNSAFE_URL')
    return u.toString()
  }

  async _mintGitHubToken({ repo, expectedPermissions }) {
    check(repo === ALLOWED_RELEASE_REPO, `Disallowed repository for GitHub token: ${String(repo)}`, 'INVALID_REPO')
    check(this.githubAppId && this.githubInstallationId && this.githubPrivateKeyPem, 'GitHub App credentials not configured in trusted broker', 'MISSING_CREDENTIAL')

    const repoName = repo.split('/')[1]
    const nowMs = Date.parse(this.now())
    const nowSec = Math.floor(nowMs / 1000)
    const jwt = createGitHubAppJwt({
      appId: this.githubAppId,
      privateKeyPem: this.githubPrivateKeyPem,
      nowSec,
    })

    const mintUrl = this._assertAllowedUrl(`${this.githubApiBase}/app/installations/${encodeURIComponent(String(this.githubInstallationId))}/access_tokens`)
    const res = await this.fetchImpl(mintUrl, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(this.timeoutMs),
      headers: {
        Authorization: `Bearer ${jwt}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'Content-Type': 'application/json',
        'User-Agent': 'rblvnt-trusted-release-dispatcher/1.0',
      },
      body: JSON.stringify({
        repositories: [repoName],
        permissions: expectedPermissions,
      }),
    })
    check(res.ok, `GitHub installation token mint failed with HTTP ${res.status}`, 'CREDENTIAL_MINT_FAILED')
    const data = await res.json()
    check(typeof data?.token === 'string' && data.token.length >= 20, 'GitHub installation token missing from response', 'CREDENTIAL_MINT_FAILED')
    check(typeof data.expires_at === 'string' && Number.isFinite(Date.parse(data.expires_at)), 'GitHub installation token missing expires_at', 'CREDENTIAL_MINT_FAILED')
    const expiresAtMs = Date.parse(data.expires_at)
    check(expiresAtMs > nowMs, 'Minted GitHub token is already expired', 'CREDENTIAL_EXPIRED')
    check(
      expiresAtMs - nowMs <= MAX_GITHUB_INSTALL_TOKEN_TTL_MS,
      `Minted GitHub token TTL exceeds short-lived limit (${Math.round((expiresAtMs - nowMs) / 60000)}m > 65m)`,
      'CREDENTIAL_TTL_EXCEEDED'
    )
    check(data.repository_selection === 'selected', 'GitHub installation token must be restricted to selected repository only', 'EXCESSIVE_PRIVILEGE')
    check(
      Array.isArray(data.repositories) &&
      data.repositories.length === 1 &&
      data.repositories[0]?.full_name === ALLOWED_RELEASE_REPO,
      'GitHub installation token must explicitly enumerate single allowed repository rebelventures/rblvnt',
      'EXCESSIVE_PRIVILEGE'
    )

    // Strict exact-key permission allowlist (rejects ANY extra permission key, not just a blocklist).
    const grantedPerms = data.permissions && typeof data.permissions === 'object' && !Array.isArray(data.permissions)
      ? data.permissions
      : null
    check(grantedPerms, 'GitHub installation token response missing permissions object', 'CREDENTIAL_SCOPE_MISMATCH')
    const expectedKeys = Object.keys(expectedPermissions).sort()
    const grantedKeys = Object.keys(grantedPerms).sort()
    for (const k of grantedKeys) {
      check(
        Object.hasOwn(expectedPermissions, k),
        `GitHub installation token granted unallowlisted extra permission: ${k}`,
        'EXCESSIVE_PRIVILEGE'
      )
    }
    check(
      grantedKeys.length === expectedKeys.length,
      `GitHub installation token permission set mismatch (expected ${expectedKeys.join(',')}, got ${grantedKeys.join(',')})`,
      'CREDENTIAL_SCOPE_MISMATCH'
    )
    for (const [k, v] of Object.entries(expectedPermissions)) {
      check(
        grantedPerms[k] === v,
        `GitHub installation token permission level mismatch for ${k}: expected ${v}, got ${String(grantedPerms[k])}`,
        'CREDENTIAL_SCOPE_MISMATCH'
      )
    }

    const token = data.token
    this._activeSecrets.add(token)
    let revoked = false
    const revoke = async () => {
      if (revoked) return
      revoked = true
      const revokeUrl = this._assertAllowedUrl(`${this.githubApiBase}/installation/token`)
      const revRes = await this.fetchImpl(revokeUrl, {
        method: 'DELETE',
        redirect: 'error',
        signal: AbortSignal.timeout(this.timeoutMs),
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'rblvnt-trusted-release-dispatcher/1.0',
        },
      })
      check(revRes.status === 204 || revRes.ok, `GitHub installation token revocation failed with HTTP ${revRes.status}`, 'CREDENTIAL_REVOKE_FAILED')
    }

    return {
      token,
      expiresAt: data.expires_at,
      permissions: { ...grantedPerms },
      revoke,
    }
  }

  async mintGitHubMergeToken({ repo, scope }) {
    check(scope === 'repo_pr_merge_only', `Disallowed GitHub token scope request: ${String(scope)}`, 'EXCESSIVE_PRIVILEGE')
    return this._mintGitHubToken({ repo, expectedPermissions: REQUIRED_GH_MERGE_PERMISSIONS })
  }

  async mintGitHubReadToken({ repo }) {
    return this._mintGitHubToken({ repo, expectedPermissions: REQUIRED_GH_READ_PERMISSIONS })
  }

  /**
   * Verifies the separately scoped Cloudflare Worker-deploy-only token against
   * real Cloudflare API contracts:
   * 1. GET /user/tokens/verify -> active status, valid not_before, bounded expires_on (<=90d).
   * 2. Effective-scope negative probes -> Billing, DNS/Zones, D1 Admin, Account Tokens
   *    MUST all return HTTP 401/403 (fail closed if ANY returns 200 or non-denied status).
   * 3. Positive target probe -> GET /accounts/{id}/workers/scripts/rblvnt-agents/settings
   *    MUST return HTTP 200 with logpush=false and zero forbidden paid binding types.
   */
  async acquireCloudflareDeployToken({ workerName, scope }) {
    check(workerName === ALLOWED_WORKER_NAME, `Disallowed Worker target for Cloudflare credential: ${String(workerName)}`, 'INVALID_TARGET')
    check(scope === 'worker_deploy_only', `Disallowed Cloudflare token scope request: ${String(scope)}`, 'EXCESSIVE_PRIVILEGE')
    check(this.cloudflareApiToken && this.cloudflareAccountId, 'Cloudflare deploy credentials not configured in trusted broker', 'MISSING_CREDENTIAL')

    const authHeaders = {
      Authorization: `Bearer ${this.cloudflareApiToken}`,
      Accept: 'application/json',
    }

    // 1. Real /user/tokens/verify status + bounded TTL verification
    const verifyUrl = this._assertAllowedUrl(`${this.cloudflareApiBase}/user/tokens/verify`)
    const res = await this.fetchImpl(verifyUrl, {
      method: 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(this.timeoutMs),
      headers: authHeaders,
    })
    check(res.ok, `Cloudflare token verification failed with HTTP ${res.status}`, 'CREDENTIAL_VERIFY_FAILED')
    const body = await res.json()
    check(body && body.success === true && body.result?.status === 'active', 'Cloudflare deploy token is not active', 'CREDENTIAL_INACTIVE')

    const nowMs = Date.parse(this.now())
    if (body.result.not_before) {
      const notBeforeMs = Date.parse(body.result.not_before)
      check(Number.isFinite(notBeforeMs) && notBeforeMs <= nowMs, 'Cloudflare deploy token is not yet valid', 'CREDENTIAL_NOT_YET_VALID')
    }
    check(typeof body.result.expires_on === 'string' && Number.isFinite(Date.parse(body.result.expires_on)), 'Cloudflare deploy token must have an explicit expiration (expires_on)', 'CREDENTIAL_UNBOUNDED')
    const expiresOnMs = Date.parse(body.result.expires_on)
    check(expiresOnMs > nowMs, 'Cloudflare deploy token has expired', 'CREDENTIAL_EXPIRED')
    check(
      expiresOnMs - nowMs <= MAX_CLOUDFLARE_TOKEN_TTL_DAYS * 86400000,
      `Cloudflare deploy token TTL exceeds maximum ${MAX_CLOUDFLARE_TOKEN_TTL_DAYS} days`,
      'CREDENTIAL_TTL_EXCEEDED'
    )

    // 2. Real effective-scope negative capability probes (real CF /verify omits scopes)
    const deniedCapabilities = []
    for (const probe of FORBIDDEN_CF_PROBE_PATHS) {
      const probeUrl = this._assertAllowedUrl(`${this.cloudflareApiBase}${probe.path(this.cloudflareAccountId)}`)
      const probeRes = await this.fetchImpl(probeUrl, {
        method: 'GET',
        redirect: 'error',
        signal: AbortSignal.timeout(this.timeoutMs),
        headers: authHeaders,
      })
      check(
        probeRes.status === 401 || probeRes.status === 403,
        `Cloudflare deploy token unexpectedly permitted or failed to deny forbidden capability "${probe.name}" (HTTP ${probeRes.status})`,
        'EXCESSIVE_PRIVILEGE'
      )
      deniedCapabilities.push(probe.name)
    }

    // 3. Positive target-script settings probe confirming least-privilege Worker reachability & $0 settings
    const settingsUrl = this._assertAllowedUrl(
      `${this.cloudflareApiBase}/accounts/${encodeURIComponent(this.cloudflareAccountId)}/workers/scripts/${encodeURIComponent(workerName)}/settings`
    )
    const settingsRes = await this.fetchImpl(settingsUrl, {
      method: 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(this.timeoutMs),
      headers: authHeaders,
    })
    check(settingsRes.ok, `Cloudflare deploy token cannot read target Worker settings (HTTP ${settingsRes.status})`, 'CREDENTIAL_SCOPE_MISMATCH')
    const settingsJson = await settingsRes.json().catch(() => null)
    check(settingsJson?.success === true && settingsJson?.result, 'Cloudflare target Worker settings payload invalid', 'CREDENTIAL_SCOPE_MISMATCH')
    check(settingsJson.result.logpush !== true, 'Target Worker has logpush enabled (billing guard violation)', 'BILLING_GUARD_FAILED')
    for (const b of settingsJson.result.bindings || []) {
      check(!FORBIDDEN_CF_BINDING_TYPES.includes(b.type), `Target Worker has forbidden paid binding type: ${b.type}`, 'BILLING_GUARD_FAILED')
    }

    return {
      token: this.cloudflareApiToken,
      accountId: this.cloudflareAccountId,
      tokenId: body.result.id || 'verified',
      expiresOn: body.result.expires_on,
      verifiedDeniedCapabilities: deniedCapabilities,
    }
  }

  redact(value) {
    return redactSecrets(value, [...this._activeSecrets, this.cloudflareAccountId].filter(Boolean))
  }
}
