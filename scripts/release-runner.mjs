import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { createHash, timingSafeEqual } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import {
  ReleaseDispatcher,
  RELEASE_DISPATCHER_DEFAULT_ENABLED,
  SqliteReleaseStateStore,
  computeLockResourceKeys,
} from './release-dispatcher.mjs'
import { ReleaseIdentityStore } from './release-identities.mjs'
import { ALLOWED_RELEASE_REPO, ALLOWED_WORKER_NAME, redactSecrets } from './release-credentials.mjs'

export const RELEASE_RUNNER_DEFAULT_ENABLED = RELEASE_DISPATCHER_DEFAULT_ENABLED
export const MAX_RUNNER_BODY_BYTES = 64 * 1024
export const TRUSTED_RUNNER_FILES = Object.freeze([
  'release-dispatcher.mjs',
  'release-identities.mjs',
  'release-credentials.mjs',
  'release-adapters.mjs',
  'release-runner.mjs',
  'release-bootstrap-specs.mjs',
])

const ACTUAL_LOADED_SCRIPTS_DIR = path.dirname(fileURLToPath(import.meta.url))
const SHA40_RE = /^[0-9a-f]{40}$/
const SHA64_RE = /^[0-9a-f]{64}$/
const UNSAFE_NODE_OPTIONS_RE = /(?:^|\s)(?:--import|--loader|--experimental-loader|--require|-r)(?:=|\s|$)/i

function check(ok, message, code = 'RUNNER_POLICY_VIOLATION') {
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

function isPathInside(childPath, parentPath) {
  const rel = path.relative(parentPath, childPath)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

/**
 * Computes a deterministic SHA-256 manifest over the exact loaded trusted runner
 * module files on disk, resolving symlinks via realpathSync so symlink escapes
 * outside codeRoot are detected and rejected.
 */
export function computeTrustedCodeManifest(scriptsDir = ACTUAL_LOADED_SCRIPTS_DIR, codeRoot = null) {
  check(typeof scriptsDir === 'string' && scriptsDir.trim().length > 0, 'scriptsDir required', 'UNTRUSTED_CODE_ROOT')
  check(fs.existsSync(scriptsDir), `Trusted scriptsDir does not exist: ${scriptsDir}`, 'UNTRUSTED_CODE_ROOT')
  const realScriptsDir = fs.realpathSync(scriptsDir)
  const realRoot = codeRoot ? fs.realpathSync(codeRoot) : realScriptsDir
  check(
    isPathInside(realScriptsDir, realRoot),
    `Loaded runner directory (${realScriptsDir}) escapes pinned trusted codeRoot (${realRoot})`,
    'UNTRUSTED_CODE_ROOT'
  )

  const files = {}
  for (const name of TRUSTED_RUNNER_FILES) {
    const full = path.join(realScriptsDir, name)
    check(fs.existsSync(full), `Required trusted runner file missing: ${name}`, 'CODE_PIN_MISMATCH')
    const realFile = fs.realpathSync(full)
    check(
      isPathInside(realFile, realRoot),
      `Symlink escape detected for trusted runner file ${name}`,
      'UNTRUSTED_CODE_ROOT'
    )
    const content = fs.readFileSync(realFile)
    files[name] = createHash('sha256').update(content).digest('hex')
  }

  const canonical = JSON.stringify(TRUSTED_RUNNER_FILES.map(f => [f, files[f]]))
  const manifestSha256 = createHash('sha256').update(canonical, 'utf8').digest('hex')
  return { realRoot, realScriptsDir, files, manifestSha256 }
}

/**
 * Enforces strict targetEnv <-> baseBranch <-> step target/action compatibility
 * so authorizations and execution requests cannot mix Worker-only, Pages-only,
 * and full-stack operations or smuggle unauthorized targets.
 */
export function validateTargetAndPlanBinding({ repo, baseBranch, baseSha, targetEnv, orderedPlan = [], rollbackPlan = [] }) {
  check(repo === ALLOWED_RELEASE_REPO, `Disallowed repository: ${String(repo)}`, 'INVALID_REPO')
  check(['main', 'rblvnt.agents'].includes(baseBranch), `Disallowed baseBranch: ${String(baseBranch)}`, 'INVALID_BASE')
  check(['rblvnt-agents', 'rblvnt-pages', 'rblvnt-full'].includes(targetEnv), `Disallowed targetEnv: ${String(targetEnv)}`, 'INVALID_TARGET')
  check(Array.isArray(orderedPlan) && orderedPlan.length > 0, 'orderedPlan must be non-empty', 'INVALID_PLAN')
  check(Array.isArray(rollbackPlan) && rollbackPlan.length > 0, 'rollbackPlan must be non-empty', 'INVALID_ROLLBACK')

  // Enforce strict targetEnv <-> baseBranch binding even when orderedPlan omits merge_pr.
  if (targetEnv === 'rblvnt-agents') {
    check(baseBranch === 'rblvnt.agents', 'rblvnt-agents releases must bind to baseBranch rblvnt.agents', 'TARGET_PLAN_MISMATCH')
  } else if (targetEnv === 'rblvnt-pages') {
    check(baseBranch === 'main', 'rblvnt-pages releases must bind to baseBranch main', 'TARGET_PLAN_MISMATCH')
  }

  let hasDeployWorker = false
  let hasMergePr = false

  for (const step of orderedPlan) {
    if (step.action === 'deploy_worker') {
      hasDeployWorker = true
      check(step.target === ALLOWED_WORKER_NAME, `deploy_worker target must be ${ALLOWED_WORKER_NAME}`, 'TARGET_PLAN_MISMATCH')
      check(targetEnv !== 'rblvnt-pages', 'deploy_worker is prohibited for rblvnt-pages targetEnv', 'TARGET_PLAN_MISMATCH')
    } else if (step.action === 'verify_pages') {
      check(step.target === 'rblvnt.com', 'verify_pages target must be rblvnt.com', 'TARGET_PLAN_MISMATCH')
      check(targetEnv !== 'rblvnt-agents', 'verify_pages is prohibited for rblvnt-agents targetEnv', 'TARGET_PLAN_MISMATCH')
    } else if (step.action === 'merge_pr') {
      hasMergePr = true
      check(step.target === ALLOWED_RELEASE_REPO, `merge_pr target must be ${ALLOWED_RELEASE_REPO}`, 'TARGET_PLAN_MISMATCH')
    } else if (step.action === 'smoke_check') {
      const isWorkerSmoke = step.target === 'https://agents.rblvnt.com/healthz' || step.target === ALLOWED_WORKER_NAME
      const isPagesSmoke = step.target === 'https://rblvnt.com/' || step.target === 'rblvnt.com'
      check(isWorkerSmoke || isPagesSmoke, `Disallowed smoke_check target: ${String(step.target)}`, 'TARGET_PLAN_MISMATCH')
      if (targetEnv === 'rblvnt-agents') check(isWorkerSmoke, 'rblvnt-agents smoke_check must target Worker healthz', 'TARGET_PLAN_MISMATCH')
      if (targetEnv === 'rblvnt-pages') check(isPagesSmoke, 'rblvnt-pages smoke_check must target rblvnt.com', 'TARGET_PLAN_MISMATCH')
    }
  }

  let hasRollbackWorker = false
  let hasRevertPr = false

  for (const rb of rollbackPlan) {
    if (rb.action === 'rollback_worker') {
      hasRollbackWorker = true
      check(rb.target === ALLOWED_WORKER_NAME, `rollback_worker target must be ${ALLOWED_WORKER_NAME}`, 'TARGET_PLAN_MISMATCH')
      check(targetEnv !== 'rblvnt-pages', 'rollback_worker is prohibited for rblvnt-pages targetEnv', 'TARGET_PLAN_MISMATCH')
      check(typeof rb.previousVersionOrSha === 'string' && rb.previousVersionOrSha.trim().length >= 4, 'rollback_worker requires previousVersionOrSha', 'INVALID_ROLLBACK')
    } else if (rb.action === 'revert_pr') {
      hasRevertPr = true
      check(rb.target === ALLOWED_RELEASE_REPO, `revert_pr target must be ${ALLOWED_RELEASE_REPO}`, 'TARGET_PLAN_MISMATCH')
      check(SHA40_RE.test(rb.previousVersionOrSha || ''), 'revert_pr requires exact 40-char previousVersionOrSha', 'INVALID_ROLLBACK')
      if (SHA40_RE.test(baseSha || '')) {
        check(
          rb.previousVersionOrSha === baseSha,
          `revert_pr previousVersionOrSha (${rb.previousVersionOrSha}) must match pinned baseSha (${baseSha})`,
          'INVALID_ROLLBACK'
        )
      }
    }
  }

  if (hasDeployWorker) {
    check(hasRollbackWorker, 'Every orderedPlan with deploy_worker must include a preauthorized rollback_worker action', 'INVALID_ROLLBACK')
  }
  if (hasMergePr) {
    check(hasRevertPr, 'Every orderedPlan with merge_pr must include a preauthorized revert_pr action', 'INVALID_ROLLBACK')
  }
  return true
}

/**
 * Verifies the protected trusted runner is executing strictly outside any
 * submitted PR workspace, with explicit activation flags, no NODE_OPTIONS
 * loader injection, loopback/private binding safeguards, AND cryptographic
 * SHA-256 verification of the actual loaded runner module files on disk.
 */
export function assertTrustedRunnerEnvironment({
  env = {},
  codeRoot = '',
  loadedScriptsDir = ACTUAL_LOADED_SCRIPTS_DIR,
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
    !UNSAFE_NODE_OPTIONS_RE.test(String(env.NODE_OPTIONS || '')),
    'Untrusted runtime preload detected in NODE_OPTIONS (--import/--loader/--require prohibited).',
    'UNTRUSTED_RUNTIME_INJECTION'
  )
  check(
    env.GITHUB_EVENT_NAME !== 'pull_request' && env.GITHUB_EVENT_NAME !== 'pull_request_target',
    'Protected trusted runner cannot execute inside a pull_request workflow context.',
    'UNTRUSTED_ORIGIN'
  )
  check(
    typeof codeRoot === 'string' && codeRoot.trim().length > 0 && fs.existsSync(codeRoot),
    'RELEASE_TRUSTED_CODE_ROOT must identify an existing pinned trusted deployment path outside submitted PR code.',
    'UNTRUSTED_CODE_ROOT'
  )
  const realRoot = fs.realpathSync(codeRoot)
  const realLoadedDir = fs.realpathSync(loadedScriptsDir)

  check(
    isPathInside(realLoadedDir, realRoot),
    `Actual loaded runner modules (${realLoadedDir}) are outside pinned RELEASE_TRUSTED_CODE_ROOT (${realRoot}).`,
    'UNTRUSTED_CODE_ROOT'
  )

  if (env.GITHUB_WORKSPACE) {
    const resolvedWs = fs.existsSync(env.GITHUB_WORKSPACE)
      ? fs.realpathSync(env.GITHUB_WORKSPACE)
      : path.resolve(env.GITHUB_WORKSPACE)
    check(
      !isPathInside(realRoot, resolvedWs) && !isPathInside(realLoadedDir, resolvedWs),
      'Protected trusted runner cannot execute from inside an untrusted PR checkout (GITHUB_WORKSPACE).',
      'UNTRUSTED_CODE_ROOT'
    )
  }

  // Cryptographic code pin: verify pinned commit SHA and live SHA-256 manifest of all loaded runner files
  const pinnedCommitSha = String(env.RELEASE_TRUSTED_COMMIT_SHA || '').trim()
  const pinnedManifestSha = String(env.RELEASE_TRUSTED_MANIFEST_SHA256 || '').trim()
  check(
    SHA40_RE.test(pinnedCommitSha),
    'RELEASE_TRUSTED_COMMIT_SHA must pin an exact 40-character reviewed commit SHA.',
    'CODE_PIN_MISSING'
  )
  check(
    SHA64_RE.test(pinnedManifestSha),
    'RELEASE_TRUSTED_MANIFEST_SHA256 must pin the exact 64-character SHA-256 manifest of trusted runner files.',
    'CODE_PIN_MISSING'
  )

  const liveManifest = computeTrustedCodeManifest(realLoadedDir, realRoot)
  check(
    safeEqual(liveManifest.manifestSha256, pinnedManifestSha),
    `Trusted runner code manifest mismatch (expected ${pinnedManifestSha}, live ${liveManifest.manifestSha256}); refusing execution.`,
    'CODE_PIN_MISMATCH'
  )

  const isLoopback = bindHost === '127.0.0.1' || bindHost === '::1' || bindHost === 'localhost'
  check(
    isLoopback || env.RELEASE_PRIVATE_TLS_TERMINATED === 'true',
    'Non-loopback bind prohibited without explicit verified private TLS/Access termination.',
    'UNSAFE_BIND_HOST'
  )

  return {
    trusted: true,
    realRoot,
    realLoadedDir,
    pinnedCommitSha,
    manifestSha256: liveManifest.manifestSha256,
    bindHost,
  }
}

/**
 * Creates a provider-boundary lease & fencing guard backed directly by durable
 * SQLite active lock rows. Every mutating GitHub/Cloudflare HTTP call invokes
 * this guard immediately prior to sending a mutation request.
 */
export function createActiveFenceGuard(stateStore, nowFn = () => new Date().toISOString()) {
  return function assertActiveFence({ fenceToken, resourceKeys }) {
    check(
      Number.isInteger(fenceToken) && fenceToken > 0,
      'Valid positive monotonic fenceToken required at provider mutation boundary',
      'LOCK_LEASE_EXPIRED'
    )
    check(
      Array.isArray(resourceKeys) && resourceKeys.length > 0,
      'At least one lock resourceKey required at provider mutation boundary',
      'LOCK_LEASE_EXPIRED'
    )
    const nowIso = nowFn()
    const nowMs = Date.parse(nowIso)
    const activeLocks = stateStore.listActiveLocks(nowIso)
    for (const key of resourceKeys) {
      const held = activeLocks.find(
        row =>
          row.resource_key === key &&
          Number(row.fence_token) === fenceToken &&
          Number(row.expires_at_ms) > nowMs
      )
      check(
        Boolean(held),
        `Provider boundary rejected mutation: lock lease expired or superseded for ${key} (fenceToken=${fenceToken})`,
        'LOCK_LEASE_EXPIRED'
      )
    }
    return true
  }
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
    case 'CREDENTIAL_POLICY_MISMATCH':
    case 'UNVERIFIED_CREDENTIAL_POLICY':
    case 'CREDENTIAL_TTL_EXCEEDED':
    case 'UNTRUSTED_ORIGIN':
    case 'UNTRUSTED_CODE_ROOT':
    case 'UNTRUSTED_RUNTIME_INJECTION':
    case 'CODE_PIN_MISSING':
    case 'CODE_PIN_MISMATCH': return 403
    case 'AUTH_NOT_FOUND':
    case 'ACTOR_NOT_FOUND':
    case 'PR_NOT_FOUND': return 404
    case 'AUTH_REPLAY':
    case 'AUTH_REVOKED':
    case 'AUTH_EXPIRED':
    case 'RELEASE_LOCKED':
    case 'LOCK_LEASE_EXPIRED':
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
    case 'PR_DRAFT':
    case 'ROLLBACK_FAILED':
    case 'ROLLBACK_PENDING_REVIEW_AND_CI':
    case 'ROLLBACK_INTERVENING_CHANGES':
    case 'ROLLBACK_TRAFFIC_MISMATCH':
    case 'TRAFFIC_SUCCESSOR_TAKEOVER':
    case 'UNTESTED_ARTIFACT_MISMATCH': return 409
    case 'MISSING_RECEIPT':
    case 'RECEIPT_MISMATCH':
    case 'PAGES_VERIFY_FAILED':
    case 'HEALTH_CHECK_FAILED':
    case 'DEPLOY_RESPONSE_LOST':
    case 'DEPLOY_TRAFFIC_UNCHANGED':
    case 'TRAFFIC_UNCERTAIN': return 502
    case 'PAYLOAD_TOO_LARGE': return 413
    case 'INVALID_JSON':
    case 'INVALID_ENVELOPE':
    case 'INVALID_TARGET':
    case 'TARGET_PLAN_MISMATCH':
    case 'INVALID_PLAN':
    case 'INVALID_ROLLBACK':
    case 'DISALLOWED_ACTION':
    case 'INVALID_REPO':
    case 'INVALID_BASE':
    case 'INVALID_SHA': return 400
    default: return 500
  }
}

/**
 * Creates the protected trusted HTTP+JSON release runner server.
 * Disabled by default (RELEASE_DISPATCHER_ENABLED !== 'true').
 * Enforces cryptographic code pinning, separate signed identities,
 * target/plan binding, durable SQLite state & provider-level lease fencing,
 * isolated real adapters, and zero-secret JSON responses.
 */
export function createReleaseRunnerServer({
  env = {},
  codeRoot = env.RELEASE_TRUSTED_CODE_ROOT || '',
  loadedScriptsDir = ACTUAL_LOADED_SCRIPTS_DIR,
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
  autoRenewLease = true,
  now = () => new Date().toISOString(),
} = {}) {
  const ownsStateStore = !stateStore
  const ownsIdentityStore = !identityStore
  const sharedStateStore = stateStore || (dbPath ? new SqliteReleaseStateStore(dbPath) : null)
  const sharedIdentityStore = identityStore || (dbPath ? new ReleaseIdentityStore(dbPath) : null)

  // Wire provider-boundary active fence guard and durable intent store directly onto adapters
  if (sharedStateStore) {
    const fenceGuard = createActiveFenceGuard(sharedStateStore, now)
    if (github && typeof github.setLeaseGuard === 'function') github.setLeaseGuard(fenceGuard)
    if (cloudflare && typeof cloudflare.setLeaseGuard === 'function') cloudflare.setLeaseGuard(fenceGuard)
    if (cloudflare && typeof cloudflare.setStateStore === 'function') cloudflare.setStateStore(sharedStateStore)
  }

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
    autoRenewLease,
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
        let codePin = null
        try {
          const verified = assertTrustedRunnerEnvironment({ env, codeRoot, loadedScriptsDir, bindHost })
          dispatcher.assertEnabled()
          enabled = true
          reason = 'ready'
          codePin = { commitSha: verified.pinnedCommitSha, manifestSha256: verified.manifestSha256 }
        } catch (err) {
          reason = err.code || 'DISPATCHER_DISABLED'
        }
        const pendingActivationIntents =
          sharedStateStore && typeof sharedStateStore.getPendingWorkerActivationIntents === 'function'
            ? sharedStateStore.getPendingWorkerActivationIntents().length
            : 0
        sendJson(res, 200, {
          ok: true,
          enabled,
          status: reason,
          codePin,
          durableState: Boolean(sharedStateStore?.isDurable && sharedIdentityStore?.isDurable),
          pendingActivationIntents,
          timestamp: now(),
        })
        return
      }

      // Re-verify trusted environment + cryptographic code pin on every mutating request.
      assertTrustedRunnerEnvironment({ env, codeRoot, loadedScriptsDir, bindHost })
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
        validateTargetAndPlanBinding(parsedBody)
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
          lockKeys: computeLockResourceKeys(auth),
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
        validateTargetAndPlanBinding(parsedBody)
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
        ...(err.alert ? { alert: err.alert } : {}),
        ...(err.intentId ? { intentId: err.intentId } : {}),
        ...(err.observedActiveVersionId ? { observedActiveVersionId: err.observedActiveVersionId } : {}),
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
      if (typeof server.closeIdleConnections === 'function') server.closeIdleConnections()
    })

  return {
    server,
    dispatcher,
    stateStore: sharedStateStore,
    identityStore: sharedIdentityStore,
    closeAll,
  }
}
