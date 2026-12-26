import { createSign, timingSafeEqual } from 'node:crypto'

export const ALLOWED_RELEASE_REPO = 'rebelventures/rblvnt'
export const ALLOWED_RELEASE_OWNER = 'rebelventures'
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

export const ALLOWED_CF_PERMISSION_GROUPS = Object.freeze([
  'Workers Scripts Write',
  'Workers Scripts Read',
])

export const FORBIDDEN_CF_PROBE_PATHS = Object.freeze([
  Object.freeze({ name: 'billing', path: accountId => `/accounts/${encodeURIComponent(accountId)}/billing/profile` }),
  Object.freeze({ name: 'dns_zones', path: () => '/zones?per_page=1' }),
  Object.freeze({ name: 'd1_admin', path: accountId => `/accounts/${encodeURIComponent(accountId)}/d1/database?per_page=1` }),
  Object.freeze({ name: 'account_tokens', path: accountId => `/accounts/${encodeURIComponent(accountId)}/tokens?per_page=1` }),
  Object.freeze({ name: 'r2_buckets', path: accountId => `/accounts/${encodeURIComponent(accountId)}/r2/buckets?per_page=1` }),
  Object.freeze({ name: 'kv_namespaces', path: accountId => `/accounts/${encodeURIComponent(accountId)}/storage/kv/namespaces?per_page=1` }),
  Object.freeze({ name: 'queues', path: accountId => `/accounts/${encodeURIComponent(accountId)}/queues?per_page=1` }),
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

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false
  return timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'))
}

function base64UrlEncode(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8')
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

async function readResponseText(res) {
  try {
    return await res.text()
  } catch {
    return ''
  }
}

function parseJsonSafe(text) {
  if (!text) return null
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

/**
 * Validates that a Cloudflare token policy object strictly binds the token to
 * ONLY the single pinned account/worker with zero wildcard/zone/other-account
 * resources and ONLY allowlisted Worker Scripts permission groups.
 */
function assertCloudflarePolicyBinding({ policyResult, expectedTokenId, expectedExpiresOn, accountId, workerName, allowedPermissionGroups }) {
  check(policyResult && typeof policyResult === 'object', 'Independent Cloudflare token policy payload missing', 'UNVERIFIED_CREDENTIAL_POLICY')
  check(policyResult.id === expectedTokenId, `Cloudflare token ID mismatch in independent policy inspection (expected ${expectedTokenId}, got ${String(policyResult.id)})`, 'CREDENTIAL_POLICY_MISMATCH')
  check(policyResult.status === 'active', `Independent Cloudflare token policy status is not active: ${String(policyResult.status)}`, 'CREDENTIAL_INACTIVE')
  check(policyResult.expires_on === expectedExpiresOn, 'Independent Cloudflare token policy expires_on does not match /verify response', 'CREDENTIAL_POLICY_MISMATCH')

  const policies = policyResult.policies
  check(Array.isArray(policies) && policies.length > 0, 'Cloudflare token policy must declare at least one explicit policy', 'CREDENTIAL_POLICY_MISMATCH')

  const allowedAcctResource = `com.cloudflare.api.account.${accountId}`
  const allowedWorkerResource = `com.cloudflare.edge.account.${accountId}.worker.${workerName}`
  const allowedGroupSet = new Set(allowedPermissionGroups)
  let sawWorkersWrite = false

  for (const policy of policies) {
    check(policy && typeof policy === 'object', 'Invalid Cloudflare policy entry', 'CREDENTIAL_POLICY_MISMATCH')
    check(policy.effect === 'allow', `Unexpected Cloudflare policy effect: ${String(policy.effect)}`, 'CREDENTIAL_POLICY_MISMATCH')

    // Strict resource allowlist: ONLY exact single pinned account or exact single pinned worker script.
    const resources = policy.resources
    check(resources && typeof resources === 'object' && !Array.isArray(resources), 'Cloudflare policy missing resources map', 'CREDENTIAL_POLICY_MISMATCH')
    const resourceKeys = Object.keys(resources)
    check(resourceKeys.length > 0, 'Cloudflare policy resources map cannot be empty', 'CREDENTIAL_POLICY_MISMATCH')
    for (const rk of resourceKeys) {
      check(
        rk === allowedAcctResource || rk === allowedWorkerResource,
        `Cloudflare token policy grants disallowed or wildcard resource scope: ${rk}`,
        'EXCESSIVE_PRIVILEGE'
      )
      const rv = resources[rk]
      if (typeof rv === 'string') {
        check(rv === '*', `Unexpected Cloudflare resource value for ${rk}: ${rv}`, 'CREDENTIAL_POLICY_MISMATCH')
      } else if (rv && typeof rv === 'object' && !Array.isArray(rv)) {
        const subKeys = Object.keys(rv)
        check(subKeys.length > 0, `Empty nested resource scope under ${rk}`, 'CREDENTIAL_POLICY_MISMATCH')
        for (const sk of subKeys) {
          check(
            sk === allowedWorkerResource && rv[sk] === '*',
            `Cloudflare token policy grants disallowed nested resource scope: ${sk}`,
            'EXCESSIVE_PRIVILEGE'
          )
        }
      } else {
        check(false, `Malformed Cloudflare resource scope for ${rk}`, 'CREDENTIAL_POLICY_MISMATCH')
      }
    }

    // Strict permission_groups allowlist
    const groups = policy.permission_groups
    check(Array.isArray(groups) && groups.length > 0, 'Cloudflare policy missing permission_groups', 'CREDENTIAL_POLICY_MISMATCH')
    for (const grp of groups) {
      const name = typeof grp?.name === 'string' ? grp.name.trim() : ''
      check(
        name.length > 0 && allowedGroupSet.has(name),
        `Cloudflare token policy grants unallowlisted permission group: ${name || '<empty>'}`,
        'EXCESSIVE_PRIVILEGE'
      )
      if (name === 'Workers Scripts Write') sawWorkersWrite = true
    }
  }

  check(sawWorkersWrite, 'Cloudflare deploy token policy missing required "Workers Scripts Write" permission group', 'CREDENTIAL_SCOPE_MISMATCH')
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
 * trusted runner with independently verified credential policy bindings:
 *
 * - GitHub: verifies pinned App/Installation policy binding via live
 *   GET /app/installations/{id} (owner, app_id, non-suspended, selected-only,
 *   exact-key installation permission ceiling) BEFORE minting a single-repo
 *   installation token with <=65m TTL and mandatory DELETE revocation.
 * - Cloudflare: verifies pinned token ID + active <=90d /user/tokens/verify,
 *   independently inspects actual token policies[] via a SEPARATE read-only
 *   cloudflarePolicyVerifierToken (GET /accounts/{id}/tokens/{tokenId}) to
 *   enforce exact account/worker resource binding and allowlisted permission
 *   groups, runs 7 live negative-capability 401/403 probes with the deploy
 *   token, and confirms $0 target Worker /settings.
 */
export class ScopedCredentialBroker {
  constructor({
    githubAppId = null,
    githubInstallationId = null,
    githubPrivateKeyPem = null,
    githubApiBase = 'https://api.github.com',
    cloudflareApiToken = null,
    cloudflarePolicyVerifierToken = null,
    cloudflareAccountId = null,
    cloudflareApiBase = 'https://api.cloudflare.com/client/v4',
    credentialPolicy = null,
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
    this.cloudflarePolicyVerifierToken = cloudflarePolicyVerifierToken
    this.cloudflareAccountId = cloudflareAccountId
    this.cloudflareApiBase = cloudflareApiBase.replace(/\/+$/, '')
    this.credentialPolicy = credentialPolicy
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
    if (cloudflarePolicyVerifierToken) this._activeSecrets.add(cloudflarePolicyVerifierToken)
    if (githubPrivateKeyPem) this._activeSecrets.add(githubPrivateKeyPem)
  }

  _assertAllowedUrl(urlStr) {
    const u = new URL(urlStr)
    const isLocalhost = u.hostname === '127.0.0.1' || u.hostname === 'localhost'
    check(u.protocol === 'https:' || (u.protocol === 'http:' && isLocalhost), `Disallowed protocol for credential call: ${u.protocol}`, 'UNSAFE_URL')
    check(this.allowedOrigins.has(u.origin), `Origin outside credential broker allowlist: ${u.origin}`, 'UNSAFE_URL')
    return u.toString()
  }

  _assertPinnedPolicyObject() {
    check(
      this.credentialPolicy && typeof this.credentialPolicy === 'object',
      'Pinned credentialPolicy binding is required in ScopedCredentialBroker',
      'UNVERIFIED_CREDENTIAL_POLICY'
    )
    check(
      this.credentialPolicy.repo === ALLOWED_RELEASE_REPO,
      `Pinned credentialPolicy.repo must be ${ALLOWED_RELEASE_REPO}`,
      'CREDENTIAL_POLICY_MISMATCH'
    )
    check(
      this.credentialPolicy.workerName === ALLOWED_WORKER_NAME,
      `Pinned credentialPolicy.workerName must be ${ALLOWED_WORKER_NAME}`,
      'CREDENTIAL_POLICY_MISMATCH'
    )
    return this.credentialPolicy
  }

  async _mintGitHubToken({ repo, expectedPermissions }) {
    check(repo === ALLOWED_RELEASE_REPO, `Disallowed repository for GitHub token: ${String(repo)}`, 'INVALID_REPO')
    check(this.githubAppId && this.githubInstallationId && this.githubPrivateKeyPem, 'GitHub App credentials not configured in trusted broker', 'MISSING_CREDENTIAL')

    const policy = this._assertPinnedPolicyObject()
    check(
      String(policy.githubAppId || '') === String(this.githubAppId),
      `GitHub App ID does not match pinned credentialPolicy.githubAppId`,
      'CREDENTIAL_POLICY_MISMATCH'
    )
    check(
      String(policy.githubInstallationId || '') === String(this.githubInstallationId),
      `GitHub Installation ID does not match pinned credentialPolicy.githubInstallationId`,
      'CREDENTIAL_POLICY_MISMATCH'
    )
    const expectedOwner = policy.githubOwner || ALLOWED_RELEASE_OWNER
    check(expectedOwner === ALLOWED_RELEASE_OWNER, `Disallowed GitHub owner in credentialPolicy: ${expectedOwner}`, 'CREDENTIAL_POLICY_MISMATCH')

    const repoName = repo.split('/')[1]
    const nowMs = Date.parse(this.now())
    const nowSec = Math.floor(nowMs / 1000)
    const jwt = createGitHubAppJwt({
      appId: this.githubAppId,
      privateKeyPem: this.githubPrivateKeyPem,
      nowSec,
    })

    // 1. Independently inspect live GitHub App installation metadata & permission ceiling BEFORE minting.
    const installUrl = this._assertAllowedUrl(
      `${this.githubApiBase}/app/installations/${encodeURIComponent(String(this.githubInstallationId))}`
    )
    const instRes = await this.fetchImpl(installUrl, {
      method: 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(this.timeoutMs),
      headers: {
        Authorization: `Bearer ${jwt}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'rblvnt-trusted-release-dispatcher/1.0',
      },
    })
    const instText = await readResponseText(instRes)
    check(instRes.ok, `Independent GitHub App installation policy check failed (HTTP ${instRes.status})`, 'UNVERIFIED_CREDENTIAL_POLICY')
    const inst = parseJsonSafe(instText)
    check(inst && typeof inst === 'object', 'GitHub App installation payload missing', 'UNVERIFIED_CREDENTIAL_POLICY')
    check(String(inst.id) === String(this.githubInstallationId), 'GitHub installation ID mismatch in live policy check', 'CREDENTIAL_POLICY_MISMATCH')
    check(String(inst.app_id) === String(this.githubAppId), 'GitHub App ID mismatch in live installation policy check', 'CREDENTIAL_POLICY_MISMATCH')
    check(inst.account?.login === expectedOwner, `GitHub installation bound to wrong owner: ${String(inst.account?.login)}`, 'CREDENTIAL_POLICY_MISMATCH')
    check(inst.suspended_at == null, 'GitHub App installation is suspended', 'CREDENTIAL_INACTIVE')
    check(
      inst.repository_selection === 'selected',
      `GitHub App installation must use selected repositories only (got ${String(inst.repository_selection)})`,
      'EXCESSIVE_PRIVILEGE'
    )
    const instPerms = inst.permissions && typeof inst.permissions === 'object' && !Array.isArray(inst.permissions)
      ? inst.permissions
      : null
    check(instPerms, 'GitHub App installation missing permissions object', 'CREDENTIAL_POLICY_MISMATCH')
    for (const [k, v] of Object.entries(instPerms)) {
      check(
        Object.hasOwn(REQUIRED_GH_MERGE_PERMISSIONS, k),
        `GitHub App installation holds unallowlisted extra permission: ${k}`,
        'EXCESSIVE_PRIVILEGE'
      )
      const allowedLevel = REQUIRED_GH_MERGE_PERMISSIONS[k]
      const validLevel = v === allowedLevel || (allowedLevel === 'write' && v === 'read')
      check(
        validLevel,
        `GitHub App installation permission level exceeds ceiling for ${k}: ${String(v)}`,
        'EXCESSIVE_PRIVILEGE'
      )
    }

    // 2. Mint single-repo short-lived installation token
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
    const mintText = await readResponseText(res)
    check(res.ok, `GitHub installation token mint failed with HTTP ${res.status}`, 'CREDENTIAL_MINT_FAILED')
    const data = parseJsonSafe(mintText)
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

    // Strict exact-key permission allowlist on minted token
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
      await readResponseText(revRes)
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
   * BOTH live negative probes AND an independent read-only Cloudflare policy
   * verifier credential (strictly distinct from the deploy token):
   * 1. Pinned credentialPolicy match (accountId, workerName, cloudflareTokenId).
   * 2. GET /user/tokens/verify (deploy token) -> active, exact pinned tokenId,
   *    valid not_before, bounded expires_on <= 90 days.
   * 3. Independent policy inspection via separate cloudflarePolicyVerifierToken:
   *    GET /accounts/{accountId}/tokens/{tokenId} -> verifies actual policies[]
   *    (effect=allow, single pinned account/worker resource, allowlisted
   *    Workers Scripts permission groups only, matching expires_on & active status).
   * 4. Seven live negative-capability probes with deploy token confirming HTTP
   *    401/403 on Billing, DNS/Zones, D1 Admin, Account Tokens, R2, KV, Queues.
   * 5. Positive target-script /settings probe confirming $0 settings.
   */
  async acquireCloudflareDeployToken({ workerName, scope }) {
    check(workerName === ALLOWED_WORKER_NAME, `Disallowed Worker target for Cloudflare credential: ${String(workerName)}`, 'INVALID_TARGET')
    check(scope === 'worker_deploy_only', `Disallowed Cloudflare token scope request: ${String(scope)}`, 'EXCESSIVE_PRIVILEGE')
    check(this.cloudflareApiToken && this.cloudflareAccountId, 'Cloudflare deploy credentials not configured in trusted broker', 'MISSING_CREDENTIAL')

    const policy = this._assertPinnedPolicyObject()
    check(
      policy.cloudflareAccountId === this.cloudflareAccountId,
      'Cloudflare accountId does not match pinned credentialPolicy.cloudflareAccountId',
      'CREDENTIAL_POLICY_MISMATCH'
    )
    const expectedTokenId = typeof policy.cloudflareTokenId === 'string' ? policy.cloudflareTokenId.trim() : ''
    check(expectedTokenId.length >= 4, 'Pinned credentialPolicy.cloudflareTokenId is required', 'UNVERIFIED_CREDENTIAL_POLICY')
    check(
      typeof this.cloudflarePolicyVerifierToken === 'string' && this.cloudflarePolicyVerifierToken.length >= 16,
      'Independent read-only cloudflarePolicyVerifierToken is required to verify deploy token policy binding',
      'UNVERIFIED_CREDENTIAL_POLICY'
    )
    check(
      !safeEqual(this.cloudflarePolicyVerifierToken, this.cloudflareApiToken),
      'cloudflarePolicyVerifierToken must be strictly separate from cloudflareApiToken (shared credential prohibited)',
      'SHARED_CREDENTIAL'
    )

    const authHeaders = {
      Authorization: `Bearer ${this.cloudflareApiToken}`,
      Accept: 'application/json',
    }

    // 1. Real /user/tokens/verify status + pinned tokenId + bounded TTL
    const verifyUrl = this._assertAllowedUrl(`${this.cloudflareApiBase}/user/tokens/verify`)
    const res = await this.fetchImpl(verifyUrl, {
      method: 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(this.timeoutMs),
      headers: authHeaders,
    })
    const verifyText = await readResponseText(res)
    check(res.ok, `Cloudflare token verification failed with HTTP ${res.status}`, 'CREDENTIAL_VERIFY_FAILED')
    const body = parseJsonSafe(verifyText)
    check(body && body.success === true && body.result?.status === 'active', 'Cloudflare deploy token is not active', 'CREDENTIAL_INACTIVE')
    check(
      body.result.id === expectedTokenId,
      `Cloudflare deploy token ID mismatch (expected pinned ${expectedTokenId}, live ${String(body.result.id)})`,
      'CREDENTIAL_POLICY_MISMATCH'
    )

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

    // 2. Independent Cloudflare token policy inspection using separate read-only verifier token
    const policyUrl = this._assertAllowedUrl(
      `${this.cloudflareApiBase}/accounts/${encodeURIComponent(this.cloudflareAccountId)}/tokens/${encodeURIComponent(expectedTokenId)}`
    )
    const policyRes = await this.fetchImpl(policyUrl, {
      method: 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(this.timeoutMs),
      headers: {
        Authorization: `Bearer ${this.cloudflarePolicyVerifierToken}`,
        Accept: 'application/json',
      },
    })
    const policyText = await readResponseText(policyRes)
    check(policyRes.ok, `Independent Cloudflare token policy lookup failed (HTTP ${policyRes.status})`, 'UNVERIFIED_CREDENTIAL_POLICY')
    const policyJson = parseJsonSafe(policyText)
    check(policyJson?.success === true && policyJson?.result, 'Independent Cloudflare token policy response invalid', 'UNVERIFIED_CREDENTIAL_POLICY')
    assertCloudflarePolicyBinding({
      policyResult: policyJson.result,
      expectedTokenId,
      expectedExpiresOn: body.result.expires_on,
      accountId: this.cloudflareAccountId,
      workerName,
      allowedPermissionGroups: policy.allowedCfPermissionGroups || ALLOWED_CF_PERMISSION_GROUPS,
    })

    // 3. Real effective-scope negative capability probes with the deploy token
    const deniedCapabilities = []
    for (const probe of FORBIDDEN_CF_PROBE_PATHS) {
      const probeUrl = this._assertAllowedUrl(`${this.cloudflareApiBase}${probe.path(this.cloudflareAccountId)}`)
      const probeRes = await this.fetchImpl(probeUrl, {
        method: 'GET',
        redirect: 'error',
        signal: AbortSignal.timeout(this.timeoutMs),
        headers: authHeaders,
      })
      // Always drain response body so HTTP/1.1 keep-alive connections are returned cleanly to the pool.
      await readResponseText(probeRes)
      check(
        probeRes.status === 401 || probeRes.status === 403,
        `Cloudflare deploy token unexpectedly permitted or failed to deny forbidden capability "${probe.name}" (HTTP ${probeRes.status})`,
        'EXCESSIVE_PRIVILEGE'
      )
      deniedCapabilities.push(probe.name)
    }

    // 4. Positive target-script settings probe confirming least-privilege Worker reachability & $0 settings
    const settingsUrl = this._assertAllowedUrl(
      `${this.cloudflareApiBase}/accounts/${encodeURIComponent(this.cloudflareAccountId)}/workers/scripts/${encodeURIComponent(workerName)}/settings`
    )
    const settingsRes = await this.fetchImpl(settingsUrl, {
      method: 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(this.timeoutMs),
      headers: authHeaders,
    })
    const settingsText = await readResponseText(settingsRes)
    check(settingsRes.ok, `Cloudflare deploy token cannot read target Worker settings (HTTP ${settingsRes.status})`, 'CREDENTIAL_SCOPE_MISMATCH')
    const settingsJson = parseJsonSafe(settingsText)
    check(settingsJson?.success === true && settingsJson?.result, 'Cloudflare target Worker settings payload invalid', 'CREDENTIAL_SCOPE_MISMATCH')
    check(settingsJson.result.logpush !== true, 'Target Worker has logpush enabled (billing guard violation)', 'BILLING_GUARD_FAILED')
    for (const b of settingsJson.result.bindings || []) {
      check(!FORBIDDEN_CF_BINDING_TYPES.includes(b.type), `Target Worker has forbidden paid binding type: ${b.type}`, 'BILLING_GUARD_FAILED')
    }

    return {
      token: this.cloudflareApiToken,
      accountId: this.cloudflareAccountId,
      tokenId: expectedTokenId,
      expiresOn: body.result.expires_on,
      policyVerified: true,
      verifiedDeniedCapabilities: deniedCapabilities,
    }
  }

  redact(value) {
    return redactSecrets(value, [...this._activeSecrets, this.cloudflareAccountId].filter(Boolean))
  }
}
