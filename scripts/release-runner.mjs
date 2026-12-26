import http from 'node:http'
import path from 'node:path'
import { ReleaseDispatcher, RELEASE_DISPATCHER_DEFAULT_ENABLED, SqliteReleaseStateStore } from './release-dispatcher.mjs'
import { ReleaseIdentityStore } from './release-identities.mjs'
import { redactSecrets } from './release-credentials.mjs'

export const RELEASE_RUNNER_DEFAULT_ENABLED = RELEASE_DISPATCHER_DEFAULT_ENABLED
export const MAX_RUNNER_BODY_BYTES = 64 * 1024

function check(ok, message, code = 'RUNNER_POLICY_VIOLATION') {
  if (!ok) {
    const err = new Error(message)
    err.code = code
    throw err
  }
}

/**
 * Verifies the protected trusted runner is executing strictly outside any
 * submitted PR workspace, with explicit activation flags and loopback/private
 * binding safeguards.
 */
export function assertTrustedRunnerEnvironment({
  env = {},
  codeRoot = '',
  bindHost = '127.0.0.1',
} = {}) {
  check(
    env.RELEASE_DISPATCHER_ENABLED === 'true',
    'Release runner is disabled by default (RELEASE_DISPATCHER_ENABLED must be explicitly set to "true" after Sirena review and Owner activation).',
    'DISPATCHER_DISABLED'
  )
  check(
    env.RELEASE_TRUSTED_RUNNER === 'true',
    'Untrusted runner context: RELEASE_TRUSTED_RUNNER="true" must be injected only by protected trusted host infrastructure.',
    'UNTRUSTED_ORIGIN'
  )
  check(
    typeof codeRoot === 'string' && codeRoot.trim().length > 0,
    'RELEASE_TRUSTED_CODE_ROOT must identify a pinned trusted deployment path outside submitted PR code.',
    'UNTRUSTED_CODE_ROOT'
  )
  const resolvedRoot = path.resolve(codeRoot)
  const untrustedWorkspace = env.GITHUB_WORKSPACE ? path.resolve(env.GITHUB_WORKSPACE) : null
  if (untrustedWorkspace) {
    const insideWorkspace =
      resolvedRoot === untrustedWorkspace ||
      resolvedRoot.startsWith(untrustedWorkspace + path.sep)
    check(
      !insideWorkspace,
      'Protected trusted runner cannot execute from inside an untrusted PR checkout (GITHUB_WORKSPACE).',
      'UNTRUSTED_CODE_ROOT'
    )
  }
  check(
    env.GITHUB_EVENT_NAME !== 'pull_request' && env.GITHUB_EVENT_NAME !== 'pull_request_target',
    'Protected trusted runner cannot execute inside a pull_request workflow context.',
    'UNTRUSTED_ORIGIN'
  )
  const isLoopback = bindHost === '127.0.0.1' || bindHost === '::1' || bindHost === 'localhost'
  check(
    isLoopback || env.RELEASE_PRIVATE_TLS_TERMINATED === 'true',
    'Non-loopback bind prohibited without explicit verified private TLS/Access termination.',
    'UNSAFE_BIND_HOST'
  )
  return { trusted: true, resolvedRoot, bindHost }
}

function readLimitedBody(req, maxBytes = MAX_RUNNER_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    req.on('data', chunk => {
      total += chunk.length
      if (total > maxBytes) {
        const err = new Error(`Request body exceeded ${maxBytes} bytes limit`)
        err.code = 'PAYLOAD_TOO_LARGE'
        reject(err)
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

function statusCodeForError(code) {
  switch (code) {
    case 'DISPATCHER_DISABLED': return 503
    case 'AUTH_FAILED':
    case 'ACTOR_REVOKED':
    case 'ACTOR_EXPIRED':
    case 'INVALID_SIGNATURE':
    case 'ENVELOPE_EXPIRED':
    case 'NONCE_REPLAY': return 401
    case 'FORBIDDEN_ROLE':
    case 'SELF_APPROVAL':
    case 'SHARED_CREDENTIAL':
    case 'EXCESSIVE_PRIVILEGE':
    case 'UNTRUSTED_ORIGIN':
    case 'UNTRUSTED_CODE_ROOT': return 403
    case 'AUTH_NOT_FOUND':
    case 'ACTOR_NOT_FOUND':
    case 'PR_NOT_FOUND': return 404
    case 'AUTH_REPLAY':
    case 'AUTH_REVOKED':
    case 'AUTH_EXPIRED':
    case 'RELEASE_LOCKED':
    case 'STALE_SHA':
    case 'BASE_DRIFT':
    case 'INTEGRATION_DRIFT':
    case 'BINDING_MISMATCH':
    case 'CHANGES_REQUESTED':
    case 'MISSING_APPROVAL':
    case 'BYPASS_DETECTED':
    case 'UNPROTECTED_BRANCH':
    case 'CI_FAILED':
    case 'CI_INTEGRATION_MISMATCH':
    case 'BILLING_GUARD_FAILED':
    case 'PR_NOT_READY':
    case 'PR_NOT_MERGEABLE':
    case 'PR_DRAFT': return 409
    case 'PAYLOAD_TOO_LARGE': return 413
    case 'INVALID_JSON':
    case 'INVALID_ENVELOPE':
    case 'INVALID_TARGET':
    case 'INVALID_PLAN':
    case 'INVALID_ROLLBACK':
    case 'DISALLOWED_ACTION':
    case 'INVALID_REPO':
    case 'INVALID_SHA': return 400
    default: return 500
  }
}

/**
 * Creates the protected trusted HTTP+JSON release runner server.
 * Disabled by default (RELEASE_DISPATCHER_ENABLED !== 'true').
 * Enforces separate signed identities, durable SQLite state & locking,
 * isolated real adapters, and zero-secret JSON responses.
 */
export function createReleaseRunnerServer({
  env = {},
  codeRoot = env.RELEASE_TRUSTED_CODE_ROOT || '',
  bindHost = '127.0.0.1',
  dbPath,
  stateStore = null,
  identityStore = null,
  github,
  cloudflare,
  billingGuard,
  smokeRunner,
  labAudit,
  credentialBroker = null,
  lockLeaseMs = 15 * 60 * 1000,
  now = () => new Date().toISOString(),
} = {}) {
  const ownsStateStore = !stateStore
  const ownsIdentityStore = !identityStore
  const sharedStateStore = stateStore || (dbPath ? new SqliteReleaseStateStore(dbPath) : null)
  const sharedIdentityStore = identityStore || (dbPath ? new ReleaseIdentityStore(dbPath) : null)

  const dispatcher = new ReleaseDispatcher({
    env,
    dispatcherOrigin: env.RELEASE_TRUSTED_RUNNER === 'true' ? 'protected-trusted-dispatcher' : 'untrusted-context',
    identities: sharedIdentityStore ? sharedIdentityStore.asLiveDispatcherIdentities(now) : [],
    stateStore: sharedStateStore,
    github,
    cloudflare,
    billingGuard,
    smokeRunner,
    labAudit,
    lockLeaseMs,
    now,
  })

  const redact = value => (credentialBroker ? credentialBroker.redact(value) : redactSecrets(value))

  const sendJson = (res, status, payload) => {
    const safeBody = JSON.stringify(redact(payload))
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    })
    res.end(safeBody)
  }

  const server = http.createServer(async (req, res) => {
    const urlObj = new URL(req.url || '/', 'http://127.0.0.1')
    const pathname = urlObj.pathname
    const method = (req.method || 'GET').toUpperCase()

    try {
      if (method === 'GET' && pathname === '/healthz') {
        let enabled = false
        let reason = 'disabled_by_default'
        try {
          assertTrustedRunnerEnvironment({ env, codeRoot, bindHost })
          dispatcher.assertEnabled()
          enabled = true
          reason = 'ready'
        } catch (err) {
          reason = err.code || 'DISPATCHER_DISABLED'
        }
        sendJson(res, 200, {
          ok: true,
          enabled,
          status: reason,
          durableState: Boolean(sharedStateStore?.isDurable && sharedIdentityStore?.isDurable),
          timestamp: now(),
        })
        return
      }

      // All mutating routes require explicit activation + trusted runner environment.
      assertTrustedRunnerEnvironment({ env, codeRoot, bindHost })
      dispatcher.assertEnabled()
      check(sharedIdentityStore && sharedIdentityStore.isDurable, 'Durable identity store required', 'DURABLE_STATE_REQUIRED')

      const contentType = String(req.headers['content-type'] || '')
      check(contentType.toLowerCase().includes('application/json'), 'Content-Type: application/json required', 'INVALID_JSON')
      const rawBody = await readLimitedBody(req)
      let parsedBody
      try {
        parsedBody = rawBody.length > 0 ? JSON.parse(rawBody) : {}
      } catch {
        check(false, 'Malformed JSON request body', 'INVALID_JSON')
      }

      if (method === 'POST' && pathname === '/v1/authorizations') {
        const authActor = sharedIdentityStore.verifySignedRequest({
          headers: req.headers,
          method,
          path: pathname,
          rawBody,
          expectedRole: 'approver',
          nowIso: now(),
        })
        const auth = await dispatcher.issueAuthorization({
          ...parsedBody,
          approverCredential: authActor.credential,
        })
        sendJson(res, 201, {
          authorizationId: auth.authorizationId,
          bindingDigest: auth.bindingDigest,
          issuer: auth.issuer,
          repo: auth.repo,
          prNumber: auth.prNumber,
          headSha: auth.headSha,
          baseBranch: auth.baseBranch,
          baseSha: auth.baseSha,
          integrationSha: auth.integrationSha,
          targetEnv: auth.targetEnv,
          issuedAt: auth.issuedAt,
          expiresAt: auth.expiresAt,
        })
        return
      }

      const revokeMatch = method === 'POST' ? pathname.match(/^\/v1\/authorizations\/(rel_[0-9a-f]{24})\/revoke$/) : null
      if (revokeMatch) {
        let revoker
        try {
          revoker = sharedIdentityStore.verifySignedRequest({
            headers: req.headers,
            method,
            path: pathname,
            rawBody,
            expectedRole: 'approver',
            nowIso: now(),
          })
        } catch (err) {
          if (err.code !== 'FORBIDDEN_ROLE') throw err
          revoker = sharedIdentityStore.verifySignedRequest({
            headers: req.headers,
            method,
            path: pathname,
            rawBody,
            expectedRole: 'owner',
            nowIso: now(),
          })
        }
        const revoked = sharedStateStore.revoke(
          revokeMatch[1],
          `${revoker.actor}: ${String(parsedBody.reason || 'revoked')}`,
          now()
        )
        sendJson(res, 200, {
          authorizationId: revoked.authorizationId,
          revokedAt: revoked.revokedAt,
          revokeReason: revoked.revokeReason,
        })
        return
      }

      if (method === 'POST' && pathname === '/v1/releases') {
        const reqActor = sharedIdentityStore.verifySignedRequest({
          headers: req.headers,
          method,
          path: pathname,
          rawBody,
          expectedRole: 'requestor',
          nowIso: now(),
        })
        const receipt = await dispatcher.executeRelease({
          ...parsedBody,
          requestorCredential: reqActor.credential,
        })
        sendJson(res, 200, receipt)
        return
      }

      if (method === 'POST' && pathname === '/v1/identities/revoke') {
        const ownerActor = sharedIdentityStore.verifySignedRequest({
          headers: req.headers,
          method,
          path: pathname,
          rawBody,
          expectedRole: 'owner',
          nowIso: now(),
        })
        const revoked = sharedIdentityStore.revokeIdentity({
          actor: parsedBody.actor,
          reason: parsedBody.reason || 'owner_revoked',
          revokedBy: ownerActor.actor,
          nowIso: now(),
        })
        sendJson(res, 200, { identity: revoked })
        return
      }

      sendJson(res, 404, { errorCode: 'NOT_FOUND', error: `Unknown route ${method} ${pathname}` })
    } catch (err) {
      const code = err.code || 'INTERNAL_ERROR'
      sendJson(res, statusCodeForError(code), {
        errorCode: code,
        error: err.message,
        ...(err.rollback ? { rollback: err.rollback } : {}),
        ...(err.partialReceipts ? { partialReceipts: err.partialReceipts } : {}),
        ...(err.requiresManualIntervention ? { requiresManualIntervention: true } : {}),
      })
    }
  })

  let closed = false
  const closeAll = () =>
    new Promise(resolve => {
      if (closed) {
        resolve()
        return
      }
      closed = true
      server.close(() => {
        if (ownsStateStore && sharedStateStore) sharedStateStore.close()
        if (ownsIdentityStore && sharedIdentityStore) sharedIdentityStore.close()
        resolve()
      })
    })

  return {
    server,
    dispatcher,
    stateStore: sharedStateStore,
    identityStore: sharedIdentityStore,
    closeAll,
  }
}
