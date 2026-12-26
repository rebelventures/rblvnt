import { createSign } from 'node:crypto'

export const ALLOWED_RELEASE_REPO = 'rebelventures/rblvnt'
export const ALLOWED_WORKER_NAME = 'rblvnt-agents'
export const MAX_GITHUB_APP_JWT_SECONDS = 60

export const REQUIRED_GH_MERGE_PERMISSIONS = Object.freeze({
  contents: 'write',
  pull_requests: 'write',
  checks: 'read',
  metadata: 'read',
})

export const FORBIDDEN_GH_PERMISSIONS = Object.freeze([
  'workflows',
  'administration',
  'actions',
  'secrets',
  'environments',
  'members',
  'organization_administration',
  'organization_secrets',
  'organization_hooks',
  'repository_hooks',
])

export const FORBIDDEN_CF_SCOPES = Object.freeze([
  'billing',
  'dns',
  'account_settings',
  'account_admin',
  'd1_write',
  'd1_delete',
  'r2_write',
  'kv_write',
  'queues_write',
  'zone_settings',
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
 * trusted dispatcher. Mints single-repo GitHub App installation tokens with
 * immediate post-operation revocation, and validates scoped Cloudflare
 * Worker-deploy-only tokens before any deployment or rollback call.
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

  /**
   * Mints a short-lived, single-repository GitHub App installation token strictly
   * scoped to PR merge / read operations on rebelventures/rblvnt. Rejects any
   * response granting forbidden scopes or multi-repo access, and returns a
   * revocable lease handle.
   */
  async mintGitHubMergeToken({ repo, scope }) {
    check(repo === ALLOWED_RELEASE_REPO, `Disallowed repository for merge token: ${String(repo)}`, 'INVALID_REPO')
    check(scope === 'repo_pr_merge_only', `Disallowed GitHub token scope request: ${String(scope)}`, 'EXCESSIVE_PRIVILEGE')
    check(this.githubAppId && this.githubInstallationId && this.githubPrivateKeyPem, 'GitHub App credentials not configured in trusted broker', 'MISSING_CREDENTIAL')

    const repoName = repo.split('/')[1]
    const nowSec = Math.floor(Date.parse(this.now()) / 1000)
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
        'Content-Type': 'application/json',
        'User-Agent': 'rblvnt-trusted-release-dispatcher/1.0',
      },
      body: JSON.stringify({
        repositories: [repoName],
        permissions: REQUIRED_GH_MERGE_PERMISSIONS,
      }),
    })
    check(res.ok, `GitHub installation token mint failed with HTTP ${res.status}`, 'CREDENTIAL_MINT_FAILED')
    const data = await res.json()
    check(typeof data?.token === 'string' && data.token.length >= 20, 'GitHub installation token missing from response', 'CREDENTIAL_MINT_FAILED')
    check(typeof data.expires_at === 'string' && Number.isFinite(Date.parse(data.expires_at)), 'GitHub installation token missing expires_at', 'CREDENTIAL_MINT_FAILED')
    check(Date.parse(data.expires_at) > Date.parse(this.now()), 'Minted GitHub token is already expired', 'CREDENTIAL_EXPIRED')
    check(data.repository_selection === 'selected', 'GitHub installation token must be restricted to selected repository only', 'EXCESSIVE_PRIVILEGE')
    if (Array.isArray(data.repositories)) {
      check(
        data.repositories.length === 1 && data.repositories[0]?.full_name === ALLOWED_RELEASE_REPO,
        'GitHub installation token granted access outside rebelventures/rblvnt',
        'EXCESSIVE_PRIVILEGE'
      )
    }

    const grantedPerms = data.permissions && typeof data.permissions === 'object' ? data.permissions : {}
    for (const forbidden of FORBIDDEN_GH_PERMISSIONS) {
      check(!(forbidden in grantedPerms), `GitHub installation token granted forbidden permission: ${forbidden}`, 'EXCESSIVE_PRIVILEGE')
    }
    for (const [k, v] of Object.entries(REQUIRED_GH_MERGE_PERMISSIONS)) {
      check(grantedPerms[k] === v, `GitHub installation token permission mismatch for ${k}: expected ${v}, got ${String(grantedPerms[k])}`, 'CREDENTIAL_SCOPE_MISMATCH')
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

  /**
   * Validates the separately scoped Cloudflare Worker-deploy-only token via
   * /user/tokens/verify before allowing deploy_worker or rollback_worker.
   * Rejects inactive, expired, unbounded, or overly-broad tokens.
   */
  async acquireCloudflareDeployToken({ workerName, scope }) {
    check(workerName === ALLOWED_WORKER_NAME, `Disallowed Worker target for Cloudflare credential: ${String(workerName)}`, 'INVALID_TARGET')
    check(scope === 'worker_deploy_only', `Disallowed Cloudflare token scope request: ${String(scope)}`, 'EXCESSIVE_PRIVILEGE')
    check(this.cloudflareApiToken && this.cloudflareAccountId, 'Cloudflare deploy credentials not configured in trusted broker', 'MISSING_CREDENTIAL')

    const verifyUrl = this._assertAllowedUrl(`${this.cloudflareApiBase}/user/tokens/verify`)
    const res = await this.fetchImpl(verifyUrl, {
      method: 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(this.timeoutMs),
      headers: {
        Authorization: `Bearer ${this.cloudflareApiToken}`,
        Accept: 'application/json',
      },
    })
    check(res.ok, `Cloudflare token verification failed with HTTP ${res.status}`, 'CREDENTIAL_VERIFY_FAILED')
    const body = await res.json()
    check(body && body.success === true && body.result?.status === 'active', 'Cloudflare deploy token is not active', 'CREDENTIAL_INACTIVE')

    const nowMs = Date.parse(this.now())
    if (body.result.not_before) {
      check(Date.parse(body.result.not_before) <= nowMs, 'Cloudflare deploy token is not yet valid', 'CREDENTIAL_NOT_YET_VALID')
    }
    check(typeof body.result.expires_on === 'string' && Number.isFinite(Date.parse(body.result.expires_on)), 'Cloudflare deploy token must have an explicit expiration (expires_on)', 'CREDENTIAL_UNBOUNDED')
    check(Date.parse(body.result.expires_on) > nowMs, 'Cloudflare deploy token has expired', 'CREDENTIAL_EXPIRED')

    const reportedScopes = Array.isArray(body.result.scopes) ? body.result.scopes : []
    for (const s of reportedScopes) {
      check(!FORBIDDEN_CF_SCOPES.includes(String(s).toLowerCase()), `Cloudflare token contains forbidden scope: ${s}`, 'EXCESSIVE_PRIVILEGE')
    }

    return {
      token: this.cloudflareApiToken,
      accountId: this.cloudflareAccountId,
      tokenId: body.result.id || 'verified',
      expiresOn: body.result.expires_on,
    }
  }

  redact(value) {
    return redactSecrets(value, [...this._activeSecrets, this.cloudflareAccountId].filter(Boolean))
  }
}
