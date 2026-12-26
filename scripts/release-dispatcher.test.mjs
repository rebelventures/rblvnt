import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  ReleaseDispatcher,
  SqliteReleaseStateStore,
  AuthorizationStore,
  RELEASE_DISPATCHER_DEFAULT_ENABLED,
  computeLockResourceKeys,
  isDurableSqlitePath,
  sha256Hex,
} from './release-dispatcher.mjs'

const read = p => fs.readFileSync(fileURLToPath(new URL('../' + p, import.meta.url)), 'utf8')

const STEVE_CRED = 'steve-revocable-requestor-secret-2026-test'
const SIRENA_CRED = 'sirena-independent-approver-secret-2026-test'
const HEAD_SHA = 'a'.repeat(40)
const DRIFT_SHA = 'b'.repeat(40)
const BASE_SHA = '1'.repeat(40)
const DRIFT_BASE_SHA = '2'.repeat(40)
const INTEGRATION_SHA = '3'.repeat(40)
const DRIFT_INTEGRATION_SHA = '4'.repeat(40)
const MERGE_SHA = 'd'.repeat(40)
const REVERT_SHA = 'e'.repeat(40)
const DIGEST = 'sha256:' + 'c'.repeat(64)

function withTempDbPath(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rblvnt-rel-'))
  const dbPath = path.join(dir, 'release-state.sqlite')
  return Promise.resolve()
    .then(() => fn(dbPath))
    .finally(() => {
      fs.rmSync(dir, { recursive: true, force: true })
    })
}

function makeSharedWorld(overrides = {}) {
  let clockMs = Date.parse('2026-12-26T00:00:00Z')
  const state = {
    pr: {
      state: 'open',
      merged: false,
      mergeCommitSha: null,
      draft: false,
      mergeable: true,
      author: 'geministeve',
      headSha: HEAD_SHA,
      baseBranch: 'main',
      baseSha: BASE_SHA,
      integrationSha: INTEGRATION_SHA,
    },
    branchHeadSha: BASE_SHA,
    reviews: [{ reviewer: 'sirena-approver', state: 'APPROVED', commitId: HEAD_SHA }],
    protection: { enforced: true, bypassCount: 0 },
    checks: [
      {
        name: 'main-tests',
        trusted: true,
        status: 'completed',
        conclusion: 'success',
        runId: 'run-101',
        headSha: HEAD_SHA,
        baseSha: BASE_SHA,
        integrationSha: INTEGRATION_SHA,
      },
      {
        name: 'worker-tests',
        trusted: true,
        status: 'completed',
        conclusion: 'success',
        runId: 'run-102',
        headSha: HEAD_SHA,
        baseSha: BASE_SHA,
        integrationSha: INTEGRATION_SHA,
      },
    ],
    billing: { passed: true, estimatedMonthlyCostUsd: 0, paidTriggersDisabled: true },
    smokeOk: true,
    events: [],
    auditLog: [],
    checkCalls: { reviews: 0, protection: 0, checks: 0, billing: 0 },
    driftBeforeStep2: false,
    onAfterDeployWorker: null,
    onRollbackWorker: null,
    onRevertCommit: null,
    deployWorkerResult: null,
    mergePullRequestResult: null,
    verifyPagesResult: null,
    rollbackWorkerResult: null,
    revertCommitResult: null,
    ...overrides,
  }

  const identities = overrides.identities || [
    { actor: 'steve-requestor', role: 'requestor', credentialDigest: sha256Hex(STEVE_CRED), revoked: false, scopes: ['release_request'] },
    { actor: 'sirena-approver', role: 'approver', credentialDigest: sha256Hex(SIRENA_CRED), revoked: false, scopes: ['release_authorize'] },
  ]

  const basePlan = [
    { action: 'deploy_worker', target: 'rblvnt-agents' },
    { action: 'merge_pr', target: 'rebelventures/rblvnt' },
    { action: 'verify_pages', target: 'rblvnt.com' },
    { action: 'smoke_check', target: 'https://agents.rblvnt.com/healthz' },
  ]
  const workerOnlyPlan = [
    { action: 'deploy_worker', target: 'rblvnt-agents' },
    { action: 'smoke_check', target: 'https://agents.rblvnt.com/healthz' },
  ]
  const pagesOnlyPlan = [
    { action: 'merge_pr', target: 'rebelventures/rblvnt' },
    { action: 'verify_pages', target: 'rblvnt.com' },
    { action: 'smoke_check', target: 'https://rblvnt.com/' },
  ]
  const baseRollback = [
    { action: 'rollback_worker', target: 'rblvnt-agents', previousVersionOrSha: '84e80030-prev' },
    { action: 'revert_pr', target: 'rebelventures/rblvnt', previousVersionOrSha: 'b82b3a91-prev' },
  ]

  function createDispatcher({
    dbPath,
    stateStore,
    env,
    dispatcherOrigin,
    onDeployWorker,
    lockLeaseMs,
    leaseRenewIntervalMs,
    autoRenewLease = false,
    now,
  } = {}) {
    const store = stateStore !== undefined
      ? stateStore
      : (dbPath !== undefined ? new SqliteReleaseStateStore(dbPath) : undefined)
    const dispatcher = new ReleaseDispatcher({
      env: env ?? overrides.env ?? { RELEASE_DISPATCHER_ENABLED: 'true' },
      dispatcherOrigin: dispatcherOrigin ?? overrides.dispatcherOrigin ?? 'protected-trusted-dispatcher',
      identities,
      ...(store !== undefined ? { stateStore: store } : {}),
      ...(lockLeaseMs !== undefined ? { lockLeaseMs } : {}),
      ...(leaseRenewIntervalMs !== undefined ? { leaseRenewIntervalMs } : {}),
      autoRenewLease,
      now: now || (() => new Date(clockMs).toISOString()),
      github: {
        async getPullRequest() { return { ...state.pr } },
        async getBranchHead() { return state.branchHeadSha },
        async getReviews() {
          state.checkCalls.reviews += 1
          return state.reviews.map(r => ({ ...r }))
        },
        async getBranchProtection() {
          state.checkCalls.protection += 1
          return { ...state.protection }
        },
        async getChecks() {
          state.checkCalls.checks += 1
          return state.checks.map(c => ({ ...c }))
        },
        async mergePullRequest({ prNumber, expectedHeadSha, expectedBaseSha, expectedIntegrationSha, fenceToken, scope }) {
          assert.equal(scope, 'repo_pr_merge_only')
          assert.equal(expectedBaseSha, state.pr.baseSha)
          assert.equal(expectedIntegrationSha, state.pr.integrationSha)
          assert.ok(Number.isInteger(fenceToken) && fenceToken >= 1)
          state.events.push(['merge_pr', prNumber, expectedHeadSha, expectedBaseSha, expectedIntegrationSha])
          if (state.mergePullRequestResult) return state.mergePullRequestResult
          state.pr.state = 'closed'
          state.pr.merged = true
          state.pr.mergeCommitSha = MERGE_SHA
          state.branchHeadSha = MERGE_SHA
          return { merged: true, mergeSha: MERGE_SHA }
        },
        async verifyPages({ target, expectedSha, fenceToken }) {
          assert.ok(Number.isInteger(fenceToken) && fenceToken >= 1)
          state.events.push(['verify_pages', target, expectedSha])
          if (state.verifyPagesResult) return state.verifyPagesResult
          return { ok: true, url: 'https://rblvnt.com/', deployedSha: expectedSha }
        },
        async revertCommit({ revertToSha, fenceToken, scope }) {
          assert.equal(scope, 'repo_pr_merge_only')
          assert.ok(Number.isInteger(fenceToken) && fenceToken >= 1)
          state.events.push(['revert_pr', revertToSha])
          if (state.onRevertCommit) await state.onRevertCommit(state)
          if (state.revertCommitResult) return state.revertCommitResult
          return { ok: true, revertCommitSha: REVERT_SHA }
        },
      },
      cloudflare: {
        async deployWorker({ workerName, headSha, baseSha, integrationSha, fenceToken, scope }) {
          assert.equal(scope, 'worker_deploy_only')
          assert.ok(Number.isInteger(fenceToken) && fenceToken >= 1)
          state.events.push(['deploy_worker', workerName, headSha, baseSha, integrationSha])
          if (onDeployWorker) await onDeployWorker({ workerName, headSha, fenceToken })
          if (state.driftBeforeStep2) state.pr.headSha = DRIFT_SHA
          if (state.onAfterDeployWorker) await state.onAfterDeployWorker(state)
          if (state.deployWorkerResult) return state.deployWorkerResult
          return { versionId: 'ver-40', deployedSha: headSha }
        },
        async rollbackWorker({ workerName, versionId, fenceToken, scope }) {
          assert.equal(scope, 'worker_deploy_only')
          assert.ok(Number.isInteger(fenceToken) && fenceToken >= 1)
          state.events.push(['rollback_worker', workerName, versionId])
          if (state.onRollbackWorker) await state.onRollbackWorker(state)
          if (state.rollbackWorkerResult) return state.rollbackWorkerResult
          return { ok: true, restoredVersionId: versionId }
        },
      },
      billingGuard: {
        async verify() {
          state.checkCalls.billing += 1
          return { ...state.billing }
        },
      },
      smokeRunner: {
        async run({ target, deployedSha, workerVersionId, mergeSha, fenceToken }) {
          assert.ok(Number.isInteger(fenceToken) && fenceToken >= 1)
          state.events.push(['smoke_check', target, deployedSha, workerVersionId, mergeSha])
          return { ok: state.smokeOk, detail: state.smokeOk ? 'HTTP 200 ok' : 'HTTP 503 health check failed' }
        },
      },
      labAudit: {
        async record(rec) { state.auditLog.push(rec) },
      },
    })
    return { dispatcher, stateStore: store }
  }

  return {
    state,
    basePlan,
    workerOnlyPlan,
    pagesOnlyPlan,
    baseRollback,
    createDispatcher,
    advanceMinutes: m => { clockMs += m * 60000 },
  }
}

async function withFixture(overrides, fn) {
  return withTempDbPath(async dbPath => {
    const world = makeSharedWorld(overrides)
    const { dispatcher, stateStore } = world.createDispatcher({ dbPath })
    try {
      return await fn({
        ...world,
        dbPath,
        dispatcher,
        stateStore,
        authStore: stateStore,
      })
    } finally {
      stateStore.close()
    }
  })
}

function defaultAuthArgs(world, overrides = {}) {
  return {
    approverCredential: SIRENA_CRED,
    repo: 'rebelventures/rblvnt',
    prNumber: 41,
    headSha: HEAD_SHA,
    baseBranch: 'main',
    baseSha: BASE_SHA,
    integrationSha: INTEGRATION_SHA,
    targetEnv: 'rblvnt-full',
    artifactDigest: DIGEST,
    orderedPlan: world.basePlan,
    rollbackPlan: world.baseRollback,
    ...overrides,
  }
}

function defaultExecArgs(world, authorizationId, overrides = {}) {
  return {
    requestorCredential: STEVE_CRED,
    authorizationId,
    repo: 'rebelventures/rblvnt',
    prNumber: 41,
    headSha: HEAD_SHA,
    baseBranch: 'main',
    baseSha: BASE_SHA,
    integrationSha: INTEGRATION_SHA,
    targetEnv: 'rblvnt-full',
    artifactDigest: DIGEST,
    orderedPlan: world.basePlan,
    rollbackPlan: world.baseRollback,
    ...overrides,
  }
}

test('release dispatcher is disabled by default and fails closed when env flag is unset or origin is untrusted', async () => {
  assert.equal(RELEASE_DISPATCHER_DEFAULT_ENABLED, false)
  await withFixture({ env: {} }, async disabled => {
    await assert.rejects(
      disabled.dispatcher.issueAuthorization(defaultAuthArgs(disabled)),
      err => err.code === 'DISPATCHER_DISABLED'
    )
  })

  await withFixture({ dispatcherOrigin: 'submitted-pr-workflow' }, async untrusted => {
    await assert.rejects(
      untrusted.dispatcher.issueAuthorization(defaultAuthArgs(untrusted)),
      err => err.code === 'UNTRUSTED_ORIGIN'
    )
  })
})

test('negative: enabled mode enforces a shared durable state store and rejects omitted, :memory:, or non-durable stores', async () => {
  assert.equal(isDurableSqlitePath(':memory:'), false)
  assert.equal(isDurableSqlitePath('file::memory:?cache=shared'), false)
  assert.equal(isDurableSqlitePath('file:rel.db?mode=memory'), false)
  assert.equal(isDurableSqlitePath(''), false)
  assert.equal(isDurableSqlitePath('/tmp/release-state.sqlite'), true)

  const world = makeSharedWorld()

  // 1. Omitted store / dbPath in enabled mode fails closed
  const noStore = world.createDispatcher()
  await assert.rejects(
    noStore.dispatcher.issueAuthorization(defaultAuthArgs(world)),
    err => err.code === 'DURABLE_STATE_REQUIRED'
  )
  await assert.rejects(
    noStore.dispatcher.executeRelease(defaultExecArgs(world, 'rel_missing')),
    err => err.code === 'DURABLE_STATE_REQUIRED'
  )

  // 2. Explicit :memory: SQLite store in enabled mode fails closed
  const memInst = world.createDispatcher({ dbPath: ':memory:' })
  try {
    assert.equal(memInst.stateStore.isDurable, false)
    await assert.rejects(
      memInst.dispatcher.issueAuthorization(defaultAuthArgs(world)),
      err => err.code === 'DURABLE_STATE_REQUIRED'
    )
  } finally {
    memInst.stateStore.close()
  }

  // 3. URI mode=memory SQLite paths are classified non-durable (tested via isDurableSqlitePath above)
  // 4. Custom non-durable store (isDurable: false) fails closed
  const ephemeralStore = {
    isDurable: false,
    save() {}, get() {}, consume() {}, revoke() {},
    acquireLocks() {}, verifyLocks() {}, renewLocks() {}, releaseLocks() {},
  }
  const ephemeralInst = world.createDispatcher({ stateStore: ephemeralStore })
  await assert.rejects(
    ephemeralInst.dispatcher.issueAuthorization(defaultAuthArgs(world)),
    err => err.code === 'DURABLE_STATE_REQUIRED'
  )
})

test('positive end-to-end synthetic release repeats live checks per mutation, verifies actual receipts, pins base/integration, and emits Lab audit record', async () => {
  await withFixture({}, async f => {
    const auth = await f.dispatcher.issueAuthorization(defaultAuthArgs(f))
    assert.ok(auth.authorizationId.startsWith('rel_'))
    assert.equal(auth.baseSha, BASE_SHA)
    assert.equal(auth.integrationSha, INTEGRATION_SHA)
    assert.equal(f.stateStore.isDurable, true)

    const result = await f.dispatcher.executeRelease(defaultExecArgs(f, auth.authorizationId))
    assert.equal(result.status, 'succeeded')
    assert.equal(result.actor, 'steve-requestor')
    assert.equal(result.approver, 'sirena-approver')
    assert.equal(result.baseSha, BASE_SHA)
    assert.equal(result.integrationSha, INTEGRATION_SHA)
    assert.equal(result.workerVersionId, 'ver-40')
    assert.equal(result.mergeSha, MERGE_SHA)
    assert.equal(result.deployedSha, MERGE_SHA)
    assert.equal(result.fenceToken, 1)
    assert.ok(result.leaseRenewals >= 4)
    assert.deepEqual(f.state.events.map(e => e[0]), ['deploy_worker', 'merge_pr', 'verify_pages', 'smoke_check'])
    // Live checks repeated for preflight + deploy_worker + merge_pr + verify_pages (4 passes).
    assert.equal(f.state.checkCalls.reviews, 4)
    assert.equal(f.state.checkCalls.protection, 4)
    assert.equal(f.state.checkCalls.checks, 4)
    assert.equal(f.state.checkCalls.billing, 4)
    assert.equal(f.state.auditLog.length, 1)
    assert.equal(f.state.auditLog[0].baseSha, BASE_SHA)
    assert.equal(f.state.auditLog[0].integrationSha, INTEGRATION_SHA)
    assert.equal(f.state.auditLog[0].workerVersionId, 'ver-40')
    assert.equal(f.state.auditLog[0].mergeSha, MERGE_SHA)
    assert.equal(f.stateStore.listActiveLocks('2026-12-26T00:01:00Z').length, 0)
  })
})

test('negative: pinned base/integration drift and mismatched CI integration are rejected before and during release', async () => {
  // 1. Authorization rejects invalid/missing baseSha or integrationSha, or live base/integration mismatch
  await withFixture({}, async f => {
    await assert.rejects(
      f.dispatcher.issueAuthorization(defaultAuthArgs(f, { baseSha: 'short' })),
      err => err.code === 'INVALID_BASE_SHA'
    )
    await assert.rejects(
      f.dispatcher.issueAuthorization(defaultAuthArgs(f, { integrationSha: 'short' })),
      err => err.code === 'INVALID_INTEGRATION_SHA'
    )
    await assert.rejects(
      f.dispatcher.issueAuthorization(defaultAuthArgs(f, { baseSha: DRIFT_BASE_SHA })),
      err => err.code === 'BASE_DRIFT'
    )
    await assert.rejects(
      f.dispatcher.issueAuthorization(defaultAuthArgs(f, { integrationSha: DRIFT_INTEGRATION_SHA })),
      err => err.code === 'INTEGRATION_DRIFT'
    )
  })

  // 2. Base branch advances before execution (same headSha, drifted baseSha) -> BASE_DRIFT
  await withFixture({}, async f => {
    const auth = await f.dispatcher.issueAuthorization(defaultAuthArgs(f))
    f.state.pr.baseSha = DRIFT_BASE_SHA
    f.state.branchHeadSha = DRIFT_BASE_SHA
    await assert.rejects(
      f.dispatcher.executeRelease(defaultExecArgs(f, auth.authorizationId)),
      err => err.code === 'BASE_DRIFT'
    )
    assert.equal(f.state.events.length, 0)
  })

  // 3. Base branch advances mid-flight (after deploy_worker, before merge_pr) -> BASE_DRIFT + rollback of step 1
  await withFixture({
    onAfterDeployWorker: async state => {
      state.pr.baseSha = DRIFT_BASE_SHA
      state.branchHeadSha = DRIFT_BASE_SHA
    },
  }, async f => {
    const auth = await f.dispatcher.issueAuthorization(defaultAuthArgs(f))
    await assert.rejects(
      f.dispatcher.executeRelease(defaultExecArgs(f, auth.authorizationId)),
      err => err.code === 'BASE_DRIFT' && err.rollback?.triggered === true
    )
    assert.deepEqual(f.state.events.map(e => e[0]), ['deploy_worker', 'rollback_worker'])
  })

  // 4. Intended integration SHA drifts while headSha & baseBranch stay identical -> INTEGRATION_DRIFT
  await withFixture({}, async f => {
    const auth = await f.dispatcher.issueAuthorization(defaultAuthArgs(f))
    f.state.pr.integrationSha = DRIFT_INTEGRATION_SHA
    await assert.rejects(
      f.dispatcher.executeRelease(defaultExecArgs(f, auth.authorizationId)),
      err => err.code === 'INTEGRATION_DRIFT'
    )
    assert.equal(f.state.events.length, 0)
  })

  // 5. Trusted CI passed for headSha on an older baseSha / different integrationSha -> CI_INTEGRATION_MISMATCH
  await withFixture({
    checks: [
      {
        name: 'main-tests',
        trusted: true,
        status: 'completed',
        conclusion: 'success',
        runId: 'run-stale-base',
        headSha: HEAD_SHA,
        baseSha: DRIFT_BASE_SHA,
        integrationSha: DRIFT_INTEGRATION_SHA,
      },
    ],
  }, async f => {
    const auth = await f.dispatcher.issueAuthorization(defaultAuthArgs(f))
    await assert.rejects(
      f.dispatcher.executeRelease(defaultExecArgs(f, auth.authorizationId)),
      err => err.code === 'CI_INTEGRATION_MISMATCH'
    )
    assert.equal(f.state.events.length, 0)
  })

  // 6. Request tampering with baseSha/integrationSha breaks cryptographic binding
  await withFixture({}, async f => {
    const auth = await f.dispatcher.issueAuthorization(defaultAuthArgs(f))
    await assert.rejects(
      f.dispatcher.executeRelease(defaultExecArgs(f, auth.authorizationId, { baseSha: DRIFT_BASE_SHA })),
      err => err.code === 'BINDING_MISMATCH'
    )
    await assert.rejects(
      f.dispatcher.executeRelease(defaultExecArgs(f, auth.authorizationId, { integrationSha: DRIFT_INTEGRATION_SHA })),
      err => err.code === 'BINDING_MISMATCH'
    )
  })

  // 7. PR becomes non-mergeable before merge_pr -> PR_NOT_MERGEABLE
  await withFixture({}, async f => {
    const auth = await f.dispatcher.issueAuthorization(defaultAuthArgs(f))
    f.state.pr.mergeable = false
    await assert.rejects(
      f.dispatcher.executeRelease(defaultExecArgs(f, auth.authorizationId)),
      err => err.code === 'PR_NOT_MERGEABLE'
    )
  })
})

test('long operations renew active leases while healthy and fail closed on lease expiry without clobbering successor locks', async () => {
  // 1. Positive: active lease heartbeat keeps lock alive during a long step exceeding initial lockLeaseMs
  await withTempDbPath(async dbPath => {
    const worldA = makeSharedWorld()
    const worldB = makeSharedWorld()
    let concurrentBlocked = false
    let instB

    const instA = worldA.createDispatcher({
      dbPath,
      lockLeaseMs: 600,
      leaseRenewIntervalMs: 80,
      autoRenewLease: true,
      now: () => new Date().toISOString(),
      onDeployWorker: async () => {
        // Sleep past initial 600ms lease; active heartbeat must keep the lock valid
        await new Promise(resolve => setTimeout(resolve, 680))
        const authB = await instB.dispatcher.issueAuthorization(defaultAuthArgs(worldB, {
          prNumber: 45,
          targetEnv: 'rblvnt-agents',
          orderedPlan: worldB.workerOnlyPlan,
          rollbackPlan: [worldB.baseRollback[0]],
        }))
        await assert.rejects(
          instB.dispatcher.executeRelease(defaultExecArgs(worldB, authB.authorizationId, {
            prNumber: 45,
            targetEnv: 'rblvnt-agents',
            orderedPlan: worldB.workerOnlyPlan,
            rollbackPlan: [worldB.baseRollback[0]],
          })),
          err => err.code === 'RELEASE_LOCKED'
        )
        concurrentBlocked = true
      },
    })
    instB = worldB.createDispatcher({
      dbPath,
      lockLeaseMs: 600,
      autoRenewLease: false,
      now: () => new Date().toISOString(),
    })

    try {
      const authA = await instA.dispatcher.issueAuthorization(defaultAuthArgs(worldA, {
        prNumber: 44,
        targetEnv: 'rblvnt-agents',
        orderedPlan: worldA.workerOnlyPlan,
        rollbackPlan: [worldA.baseRollback[0]],
      }))
      const resA = await instA.dispatcher.executeRelease(defaultExecArgs(worldA, authA.authorizationId, {
        prNumber: 44,
        targetEnv: 'rblvnt-agents',
        orderedPlan: worldA.workerOnlyPlan,
        rollbackPlan: [worldA.baseRollback[0]],
      }))
      assert.equal(concurrentBlocked, true)
      assert.equal(resA.status, 'succeeded')
      assert.ok(resA.leaseRenewals >= 2, `Expected lease renewals during long op, got ${resA.leaseRenewals}`)
    } finally {
      instA.stateStore.close()
      instB.stateStore.close()
    }
  })

  // 2. Negative: lease expires during a long step and Instance B acquires the overlapping lock;
  //    Instance A detects LOCK_LEASE_EXPIRED, halts before step 2, skips unguarded rollback,
  //    preserves Instance B's active lock, and logs aborted_lease_expired + requiresManualIntervention.
  await withTempDbPath(async dbPath => {
    const worldA = makeSharedWorld()
    const worldB = makeSharedWorld()
    let instB
    let successorLock = null

    const instA = worldA.createDispatcher({
      dbPath,
      lockLeaseMs: 15 * 60 * 1000,
      autoRenewLease: false,
      onDeployWorker: async () => {
        // Simulate a stalled step exceeding the 15-minute lease
        worldA.advanceMinutes(20)
        // Instance B now legitimately acquires the expired lock with a higher fenceToken
        successorLock = instB.stateStore.acquireLocks({
          resourceKeys: computeLockResourceKeys({
            repo: 'rebelventures/rblvnt',
            targetEnv: 'rblvnt-agents',
            baseBranch: 'main',
            orderedPlan: worldB.workerOnlyPlan,
          }),
          authorizationId: 'rel_successor_b',
          ownerActor: 'steve-requestor',
          nowIso: '2026-12-26T00:20:00Z',
          leaseMs: 15 * 60 * 1000,
        })
        assert.equal(successorLock.fenceToken, 2)
      },
    })
    instB = worldB.createDispatcher({ dbPath, autoRenewLease: false })

    try {
      const authA = await instA.dispatcher.issueAuthorization(defaultAuthArgs(worldA, { ttlMinutes: 60 }))
      await assert.rejects(
        instA.dispatcher.executeRelease(defaultExecArgs(worldA, authA.authorizationId)),
        err => err.code === 'LOCK_LEASE_EXPIRED' && err.rollback?.skipped === true && err.rollback?.requiresManualIntervention === true
      )

      // Step 2 (merge_pr) MUST NOT have run, and unguarded rollback_worker MUST NOT have run!
      assert.deepEqual(worldA.state.events.map(e => e[0]), ['deploy_worker'])
      assert.equal(worldA.state.auditLog[0].status, 'aborted_lease_expired')
      assert.equal(worldA.state.auditLog[0].requiresManualIntervention, true)

      // Instance A's finally block MUST NOT have deleted Instance B's active lock!
      const remainingLocks = instB.stateStore.listActiveLocks('2026-12-26T00:21:00Z')
      assert.equal(remainingLocks.length, 1)
      assert.equal(remainingLocks[0].lock_token, successorLock.lockToken)
      assert.equal(remainingLocks[0].fence_token, 2)

      // Expired locks cannot be resurrected via renewLocks
      assert.throws(
        () => instB.stateStore.renewLocks({
          lockToken: 'lock_stale_expired',
          resourceKeys: successorLock.resourceKeys,
          authorizationId: authA.authorizationId,
          nowIso: '2026-12-26T00:21:00Z',
          leaseMs: 15 * 60 * 1000,
        }),
        err => err.code === 'LOCK_LEASE_EXPIRED'
      )
    } finally {
      if (successorLock) instB.stateStore.releaseLocks(successorLock.lockToken)
      instA.stateStore.close()
      instB.stateStore.close()
    }
  })
})

test('negative: stale SHA before execution and mid-flight SHA drift between steps are rejected (with rollback of step 1)', async () => {
  await withFixture({}, async f => {
    const auth = await f.dispatcher.issueAuthorization(defaultAuthArgs(f))
    f.state.pr.headSha = DRIFT_SHA
    await assert.rejects(
      f.dispatcher.executeRelease(defaultExecArgs(f, auth.authorizationId)),
      err => err.code === 'STALE_SHA'
    )
    assert.equal(f.state.events.length, 0)
  })

  await withFixture({ driftBeforeStep2: true }, async f2 => {
    const auth2 = await f2.dispatcher.issueAuthorization(defaultAuthArgs(f2))
    await assert.rejects(
      f2.dispatcher.executeRelease(defaultExecArgs(f2, auth2.authorizationId)),
      err => err.code === 'STALE_SHA' && err.rollback?.triggered === true
    )
    assert.deepEqual(f2.state.events.map(e => e[0]), ['deploy_worker', 'rollback_worker'])
  })
})

test('negative: changed target, changed plan order, and changed artifact digest are rejected', async () => {
  await withFixture({}, async f => {
    const auth = await f.dispatcher.issueAuthorization(defaultAuthArgs(f))

    await assert.rejects(
      f.dispatcher.executeRelease(defaultExecArgs(f, auth.authorizationId, { targetEnv: 'rblvnt-pages' })),
      err => err.code === 'BINDING_MISMATCH'
    )
    await assert.rejects(
      f.dispatcher.executeRelease(defaultExecArgs(f, auth.authorizationId, { orderedPlan: [f.basePlan[1], f.basePlan[0], f.basePlan[2], f.basePlan[3]] })),
      err => err.code === 'BINDING_MISMATCH'
    )
    await assert.rejects(
      f.dispatcher.executeRelease(defaultExecArgs(f, auth.authorizationId, { artifactDigest: 'sha256:' + 'f'.repeat(64) })),
      err => err.code === 'BINDING_MISMATCH'
    )
  })
})

test('negative: failed/missing CI, draft PR, outstanding change request, and #129 protection bypass are rejected', async () => {
  await withFixture({
    checks: [{ name: 'main-tests', trusted: true, status: 'completed', conclusion: 'failure', runId: 'run-bad', headSha: HEAD_SHA, baseSha: BASE_SHA, integrationSha: INTEGRATION_SHA }],
  }, async fFailCi => {
    const auth = await fFailCi.dispatcher.issueAuthorization(defaultAuthArgs(fFailCi))
    await assert.rejects(
      fFailCi.dispatcher.executeRelease(defaultExecArgs(fFailCi, auth.authorizationId)),
      err => err.code === 'CI_FAILED'
    )
  })

  await withFixture({
    checks: [{ name: 'main-tests', trusted: false, status: 'completed', conclusion: 'success', runId: 'run-untrusted', headSha: HEAD_SHA, baseSha: BASE_SHA, integrationSha: INTEGRATION_SHA }],
  }, async fUntrustedCi => {
    const auth = await fUntrustedCi.dispatcher.issueAuthorization(defaultAuthArgs(fUntrustedCi))
    await assert.rejects(
      fUntrustedCi.dispatcher.executeRelease(defaultExecArgs(fUntrustedCi, auth.authorizationId)),
      err => err.code === 'CI_FAILED'
    )
  })

  await withFixture({}, async fDraft => {
    const auth = await fDraft.dispatcher.issueAuthorization(defaultAuthArgs(fDraft))
    fDraft.state.pr.draft = true
    await assert.rejects(
      fDraft.dispatcher.executeRelease(defaultExecArgs(fDraft, auth.authorizationId)),
      err => err.code === 'PR_DRAFT'
    )
  })

  await withFixture({
    reviews: [
      { reviewer: 'sirena-approver', state: 'APPROVED', commitId: HEAD_SHA },
      { reviewer: 'security-reviewer', state: 'CHANGES_REQUESTED', commitId: HEAD_SHA },
    ],
  }, async fChanges => {
    const auth = await fChanges.dispatcher.issueAuthorization(defaultAuthArgs(fChanges))
    await assert.rejects(
      fChanges.dispatcher.executeRelease(defaultExecArgs(fChanges, auth.authorizationId)),
      err => err.code === 'CHANGES_REQUESTED'
    )
  })

  await withFixture({ protection: { enforced: true, bypassCount: 1 } }, async fBypass => {
    const auth = await fBypass.dispatcher.issueAuthorization(defaultAuthArgs(fBypass))
    await assert.rejects(
      fBypass.dispatcher.executeRelease(defaultExecArgs(fBypass, auth.authorizationId)),
      err => err.code === 'BYPASS_DETECTED'
    )
  })
})

test('negative: self-approval, author approval, replay, expiry, billing guard failure, and arbitrary commands are rejected', async () => {
  await withFixture({}, async fSelf => {
    await assert.rejects(
      fSelf.dispatcher.issueAuthorization(defaultAuthArgs(fSelf, { approverCredential: STEVE_CRED })),
      err => err.code === 'FORBIDDEN_ROLE'
    )
  })

  await withFixture({
    pr: {
      state: 'open', merged: false, mergeCommitSha: null, draft: false, mergeable: true,
      author: 'sirena-approver', headSha: HEAD_SHA, baseBranch: 'main', baseSha: BASE_SHA, integrationSha: INTEGRATION_SHA,
    },
  }, async fAuthor => {
    await assert.rejects(
      fAuthor.dispatcher.issueAuthorization(defaultAuthArgs(fAuthor)),
      err => err.code === 'SELF_APPROVAL'
    )
  })

  await withFixture({}, async fReplay => {
    const auth = await fReplay.dispatcher.issueAuthorization(defaultAuthArgs(fReplay))
    const ok = await fReplay.dispatcher.executeRelease(defaultExecArgs(fReplay, auth.authorizationId))
    assert.equal(ok.status, 'succeeded')
    await assert.rejects(
      fReplay.dispatcher.executeRelease(defaultExecArgs(fReplay, auth.authorizationId)),
      err => err.code === 'AUTH_REPLAY'
    )
  })

  await withFixture({}, async fExpired => {
    const auth = await fExpired.dispatcher.issueAuthorization(defaultAuthArgs(fExpired, { ttlMinutes: 10 }))
    fExpired.advanceMinutes(11)
    await assert.rejects(
      fExpired.dispatcher.executeRelease(defaultExecArgs(fExpired, auth.authorizationId)),
      err => err.code === 'AUTH_EXPIRED'
    )
  })

  await withFixture({
    billing: { passed: false, estimatedMonthlyCostUsd: 5, paidTriggersDisabled: false, reason: 'paid cron detected' },
  }, async fBilling => {
    const auth = await fBilling.dispatcher.issueAuthorization(defaultAuthArgs(fBilling))
    await assert.rejects(
      fBilling.dispatcher.executeRelease(defaultExecArgs(fBilling, auth.authorizationId)),
      err => err.code === 'BILLING_GUARD_FAILED'
    )
  })

  await withFixture({}, async fCmd => {
    await assert.rejects(
      fCmd.dispatcher.issueAuthorization(defaultAuthArgs(fCmd, {
        orderedPlan: [{ action: 'deploy_worker', target: 'rblvnt-agents', command: 'rm -rf /' }],
      })),
      err => err.code === 'DISALLOWED_ACTION'
    )
  })
})

test('negative: failed post-deploy smoke test automatically executes preauthorized rollback and records verified rollback receipts', async () => {
  await withFixture({ smokeOk: false }, async f => {
    const auth = await f.dispatcher.issueAuthorization(defaultAuthArgs(f))
    const result = await f.dispatcher.executeRelease(defaultExecArgs(f, auth.authorizationId))
    assert.equal(result.status, 'rolled_back')
    assert.equal(result.rollback.triggered, true)
    assert.equal(result.rollback.actions.length, 2)
    assert.equal(result.rollback.actions[0].restoredVersionId, '84e80030-prev')
    assert.equal(result.rollback.actions[0].ok, true)
    assert.equal(result.rollback.actions[1].revertCommitSha, REVERT_SHA)
    assert.equal(result.rollback.actions[1].ok, true)
    assert.deepEqual(f.state.events.map(e => e[0]), ['deploy_worker', 'merge_pr', 'verify_pages', 'smoke_check', 'rollback_worker', 'revert_pr'])
  })
})

test('two independent dispatcher instances enforce durable conditional consume and shared locks across overlapping full/Worker/Pages targets', async () => {
  await withTempDbPath(async dbPath => {
    const worldA = makeSharedWorld()
    const worldB = makeSharedWorld()
    let releaseStep1
    const step1Started = new Promise(resolve => { releaseStep1 = resolve })
    let finishStep1
    const step1Gate = new Promise(resolve => { finishStep1 = resolve })

    const instA = worldA.createDispatcher({
      dbPath,
      onDeployWorker: async () => {
        releaseStep1()
        await step1Gate
      },
    })
    const instB = worldB.createDispatcher({ dbPath })

    try {
      const fullKeys = computeLockResourceKeys({ repo: 'rebelventures/rblvnt', targetEnv: 'rblvnt-full', baseBranch: 'main', orderedPlan: worldA.basePlan })
      const workerKeys = computeLockResourceKeys({ repo: 'rebelventures/rblvnt', targetEnv: 'rblvnt-agents', baseBranch: 'main', orderedPlan: worldB.workerOnlyPlan })
      const pagesKeys = computeLockResourceKeys({ repo: 'rebelventures/rblvnt', targetEnv: 'rblvnt-pages', baseBranch: 'main', orderedPlan: worldB.pagesOnlyPlan })
      assert.ok(workerKeys.some(k => fullKeys.includes(k)), 'Worker lock must overlap full release lock')
      assert.ok(pagesKeys.some(k => fullKeys.includes(k)), 'Pages lock must overlap full release lock')

      const authFull = await instA.dispatcher.issueAuthorization(defaultAuthArgs(worldA))
      const authWorker = await instB.dispatcher.issueAuthorization(defaultAuthArgs(worldB, {
        prNumber: 42, targetEnv: 'rblvnt-agents', orderedPlan: worldB.workerOnlyPlan, rollbackPlan: [worldB.baseRollback[0]],
      }))
      const authPages = await instB.dispatcher.issueAuthorization(defaultAuthArgs(worldB, {
        prNumber: 43, targetEnv: 'rblvnt-pages', orderedPlan: worldB.pagesOnlyPlan, rollbackPlan: [worldB.baseRollback[1]],
      }))

      const runA = instA.dispatcher.executeRelease(defaultExecArgs(worldA, authFull.authorizationId))
      await step1Started

      await assert.rejects(
        instB.dispatcher.executeRelease(defaultExecArgs(worldB, authWorker.authorizationId, {
          prNumber: 42, targetEnv: 'rblvnt-agents', orderedPlan: worldB.workerOnlyPlan, rollbackPlan: [worldB.baseRollback[0]],
        })),
        err => err.code === 'RELEASE_LOCKED'
      )
      await assert.rejects(
        instB.dispatcher.executeRelease(defaultExecArgs(worldB, authPages.authorizationId, {
          prNumber: 43, targetEnv: 'rblvnt-pages', orderedPlan: worldB.pagesOnlyPlan, rollbackPlan: [worldB.baseRollback[1]],
        })),
        err => err.code === 'RELEASE_LOCKED'
      )
      assert.equal(instB.stateStore.get(authWorker.authorizationId).consumedAt, null)
      assert.equal(instB.stateStore.get(authPages.authorizationId).consumedAt, null)

      finishStep1()
      const resA = await runA
      assert.equal(resA.status, 'succeeded')

      const authRace = await instB.dispatcher.issueAuthorization(defaultAuthArgs(worldB, {
        prNumber: 44, targetEnv: 'rblvnt-agents', orderedPlan: worldB.workerOnlyPlan, rollbackPlan: [worldB.baseRollback[0]],
      }))
      const c1 = instA.stateStore.consume(authRace.authorizationId, 'steve-requestor', '2026-12-26T00:05:00Z')
      assert.equal(c1.consumedBy, 'steve-requestor')
      assert.throws(
        () => instB.stateStore.consume(authRace.authorizationId, 'steve-requestor', '2026-12-26T00:05:00Z'),
        err => err.code === 'AUTH_REPLAY'
      )
      await assert.rejects(
        instB.dispatcher.executeRelease(defaultExecArgs(worldB, authRace.authorizationId, {
          prNumber: 44, targetEnv: 'rblvnt-agents', orderedPlan: worldB.workerOnlyPlan, rollbackPlan: [worldB.baseRollback[0]],
        })),
        err => err.code === 'AUTH_REPLAY'
      )
    } finally {
      instA.stateStore.close()
      instB.stateStore.close()
    }
  })
})

test('process restart durability: consumed and revoked authorizations remain rejected after full store close and reopen', async () => {
  await withTempDbPath(async dbPath => {
    const world1 = makeSharedWorld()
    const inst1 = world1.createDispatcher({ dbPath })
    let usedAuthId
    let revokedAuthId
    try {
      const authUsed = await inst1.dispatcher.issueAuthorization(defaultAuthArgs(world1, {
        prNumber: 42, targetEnv: 'rblvnt-agents', orderedPlan: world1.workerOnlyPlan, rollbackPlan: [world1.baseRollback[0]],
      }))
      usedAuthId = authUsed.authorizationId
      const res = await inst1.dispatcher.executeRelease(defaultExecArgs(world1, usedAuthId, {
        prNumber: 42, targetEnv: 'rblvnt-agents', orderedPlan: world1.workerOnlyPlan, rollbackPlan: [world1.baseRollback[0]],
      }))
      assert.equal(res.status, 'succeeded')

      const authRevoked = await inst1.dispatcher.issueAuthorization(defaultAuthArgs(world1, {
        prNumber: 42, targetEnv: 'rblvnt-agents', orderedPlan: world1.workerOnlyPlan, rollbackPlan: [world1.baseRollback[0]],
      }))
      revokedAuthId = authRevoked.authorizationId
      inst1.stateStore.revoke(revokedAuthId, 'owner-revoked-before-restart', '2026-12-26T00:02:00Z')
    } finally {
      inst1.stateStore.close()
    }

    const world2 = makeSharedWorld()
    const inst2 = world2.createDispatcher({ dbPath })
    try {
      const persisted = inst2.stateStore.get(usedAuthId)
      assert.equal(persisted.consumedBy, 'steve-requestor')
      assert.equal(persisted.baseSha, BASE_SHA)
      assert.equal(persisted.integrationSha, INTEGRATION_SHA)
      assert.ok(persisted.consumedAt)

      await assert.rejects(
        inst2.dispatcher.executeRelease(defaultExecArgs(world2, usedAuthId, {
          prNumber: 42, targetEnv: 'rblvnt-agents', orderedPlan: world2.workerOnlyPlan, rollbackPlan: [world2.baseRollback[0]],
        })),
        err => err.code === 'AUTH_REPLAY'
      )

      await assert.rejects(
        inst2.dispatcher.executeRelease(defaultExecArgs(world2, revokedAuthId, {
          prNumber: 42, targetEnv: 'rblvnt-agents', orderedPlan: world2.workerOnlyPlan, rollbackPlan: [world2.baseRollback[0]],
        })),
        err => err.code === 'AUTH_REVOKED'
      )
    } finally {
      inst2.stateStore.close()
    }
  })
})

test('withdrawn approval, policy bypass, or billing failure after step one blocks step two and rolls back step one', async () => {
  await withFixture({
    onAfterDeployWorker: async state => {
      state.reviews = [{ reviewer: 'sirena-approver', state: 'DISMISSED', commitId: HEAD_SHA }]
    },
  }, async fWithdrawn => {
    const auth = await fWithdrawn.dispatcher.issueAuthorization(defaultAuthArgs(fWithdrawn, { prNumber: 42 }))
    await assert.rejects(
      fWithdrawn.dispatcher.executeRelease(defaultExecArgs(fWithdrawn, auth.authorizationId, { prNumber: 42 })),
      err => err.code === 'MISSING_APPROVAL' && err.rollback?.triggered === true
    )
    assert.deepEqual(fWithdrawn.state.events.map(e => e[0]), ['deploy_worker', 'rollback_worker'])
  })

  await withFixture({
    onAfterDeployWorker: async state => {
      state.billing = { passed: false, estimatedMonthlyCostUsd: 5, paidTriggersDisabled: false, reason: 'mid-flight paid trigger' }
    },
  }, async fBilling => {
    const auth = await fBilling.dispatcher.issueAuthorization(defaultAuthArgs(fBilling, { prNumber: 42 }))
    await assert.rejects(
      fBilling.dispatcher.executeRelease(defaultExecArgs(fBilling, auth.authorizationId, { prNumber: 42 })),
      err => err.code === 'BILLING_GUARD_FAILED' && err.rollback?.triggered === true
    )
    assert.deepEqual(fBilling.state.events.map(e => e[0]), ['deploy_worker', 'rollback_worker'])
  })
})

test('missing or mismatched deployment, merge, and Pages receipts fail closed without falling back to requested headSha', async () => {
  await withFixture({ deployWorkerResult: { versionId: 'ver-40' } }, async fMissingWorkerSha => {
    const auth = await fMissingWorkerSha.dispatcher.issueAuthorization(defaultAuthArgs(fMissingWorkerSha, { prNumber: 42 }))
    await assert.rejects(
      fMissingWorkerSha.dispatcher.executeRelease(defaultExecArgs(fMissingWorkerSha, auth.authorizationId, { prNumber: 42 })),
      err => err.code === 'MISSING_RECEIPT'
    )
  })

  await withFixture({ deployWorkerResult: { versionId: 'ver-40', deployedSha: DRIFT_SHA } }, async fWrongWorkerSha => {
    const auth = await fWrongWorkerSha.dispatcher.issueAuthorization(defaultAuthArgs(fWrongWorkerSha, { prNumber: 42 }))
    await assert.rejects(
      fWrongWorkerSha.dispatcher.executeRelease(defaultExecArgs(fWrongWorkerSha, auth.authorizationId, { prNumber: 42 })),
      err => err.code === 'RECEIPT_MISMATCH'
    )
  })

  await withFixture({ mergePullRequestResult: { merged: true } }, async fMissingMerge => {
    const auth = await fMissingMerge.dispatcher.issueAuthorization(defaultAuthArgs(fMissingMerge, { prNumber: 42 }))
    await assert.rejects(
      fMissingMerge.dispatcher.executeRelease(defaultExecArgs(fMissingMerge, auth.authorizationId, { prNumber: 42 })),
      err => err.code === 'MISSING_RECEIPT' && err.rollback?.triggered === true
    )
    assert.deepEqual(fMissingMerge.state.events.map(e => e[0]), ['deploy_worker', 'merge_pr', 'rollback_worker'])
  })

  await withFixture({ verifyPagesResult: { ok: true, url: 'https://rblvnt.com/' } }, async fMissingPagesSha => {
    const auth = await fMissingPagesSha.dispatcher.issueAuthorization(defaultAuthArgs(fMissingPagesSha, { prNumber: 42 }))
    await assert.rejects(
      fMissingPagesSha.dispatcher.executeRelease(defaultExecArgs(fMissingPagesSha, auth.authorizationId, { prNumber: 42 })),
      err => err.code === 'MISSING_RECEIPT' && err.rollback?.triggered === true
    )
    assert.deepEqual(fMissingPagesSha.state.events.map(e => e[0]), ['deploy_worker', 'merge_pr', 'verify_pages', 'rollback_worker', 'revert_pr'])
    assert.equal(fMissingPagesSha.state.auditLog[0].partialReceipts.length, 1)
    assert.equal(fMissingPagesSha.state.auditLog[0].partialReceipts[0].url, 'https://rblvnt.com/')
    assert.equal(fMissingPagesSha.state.auditLog[0].partialReceipts[0].deployedSha, null)
  })
})

test('negative: per-action rollback lease checks halt remaining rollback actions on lease expiry while preserving partial receipts and successor locks', async () => {
  await withTempDbPath(async dbPath => {
    const worldA = makeSharedWorld({ smokeOk: false })
    const worldB = makeSharedWorld()
    let instB
    let successorLock = null

    worldA.state.onRollbackWorker = async () => {
      // Simulate rollback_worker exceeding the lease and Instance B acquiring the expired lock before revert_pr
      worldA.advanceMinutes(20)
      successorLock = instB.stateStore.acquireLocks({
        resourceKeys: computeLockResourceKeys({
          repo: 'rebelventures/rblvnt',
          targetEnv: 'rblvnt-pages',
          baseBranch: 'main',
          orderedPlan: worldB.pagesOnlyPlan,
        }),
        authorizationId: 'rel_successor_rb',
        ownerActor: 'steve-requestor',
        nowIso: '2026-12-26T00:20:00Z',
        leaseMs: 15 * 60 * 1000,
      })
    }

    const instA = worldA.createDispatcher({ dbPath, lockLeaseMs: 15 * 60 * 1000, autoRenewLease: false })
    instB = worldB.createDispatcher({ dbPath, autoRenewLease: false })

    try {
      const authA = await instA.dispatcher.issueAuthorization(defaultAuthArgs(worldA, { ttlMinutes: 60 }))
      await assert.rejects(
        instA.dispatcher.executeRelease(defaultExecArgs(worldA, authA.authorizationId)),
        err =>
          err.code === 'LOCK_LEASE_EXPIRED' &&
          err.requiresManualIntervention === true &&
          err.rollback?.ok === false &&
          err.rollback?.leaseExpired === true &&
          err.rollback?.actions?.length === 1 &&
          err.rollback.actions[0].action === 'rollback_worker' &&
          err.rollback.actions[0].restoredVersionId === '84e80030-prev' &&
          err.rollback.actions[0].ok === true &&
          err.rollback?.pendingActions?.length === 1 &&
          err.rollback.pendingActions[0].action === 'revert_pr'
      )

      // revert_pr MUST NOT have executed after lease expiry!
      assert.deepEqual(worldA.state.events.map(e => e[0]), ['deploy_worker', 'merge_pr', 'verify_pages', 'smoke_check', 'rollback_worker'])
      const audit = worldA.state.auditLog[0]
      assert.equal(audit.status, 'rollback_aborted_lease_expired')
      assert.equal(audit.requiresManualIntervention, true)
      assert.equal(audit.workerVersionId, 'ver-40')
      assert.equal(audit.mergeSha, MERGE_SHA)
      assert.equal(audit.rollback.actions[0].restoredVersionId, '84e80030-prev')
      assert.equal(audit.rollback.pendingActions[0].action, 'revert_pr')

      // Successor Instance B's lock MUST remain intact!
      const activeLocks = instB.stateStore.listActiveLocks('2026-12-26T00:21:00Z')
      assert.equal(activeLocks.length, 2)
      assert.ok(activeLocks.every(l => l.lock_token === successorLock.lockToken))
    } finally {
      if (successorLock) instB.stateStore.releaseLocks(successorLock.lockToken)
      instA.stateStore.close()
      instB.stateStore.close()
    }
  })
})

test('negative: rollback throws or invalid rollback receipts fail accurately and preserve all partial step and rollback receipts', async () => {
  // 1. Smoke-check rollback where rollback_worker succeeds and revert_pr throws -> ROLLBACK_FAILED with partial receipt preserved
  await withFixture({
    smokeOk: false,
    onRevertCommit: async () => {
      throw new Error('GitHub revert API 503')
    },
  }, async fThrow => {
    const auth = await fThrow.dispatcher.issueAuthorization(defaultAuthArgs(fThrow))
    await assert.rejects(
      fThrow.dispatcher.executeRelease(defaultExecArgs(fThrow, auth.authorizationId)),
      err =>
        err.code === 'ROLLBACK_FAILED' &&
        err.requiresManualIntervention === true &&
        err.rollback?.ok === false &&
        err.rollback?.actions?.length === 2 &&
        err.rollback.actions[0].ok === true &&
        err.rollback.actions[0].restoredVersionId === '84e80030-prev' &&
        err.rollback.actions[1].ok === false &&
        err.rollback.actions[1].errorCode === 'ROLLBACK_ACTION_FAILED'
    )
    const audit = fThrow.state.auditLog[0]
    assert.equal(audit.status, 'rollback_failed')
    assert.equal(audit.requiresManualIntervention, true)
    assert.equal(audit.rollback.actions[0].restoredVersionId, '84e80030-prev')
    assert.equal(audit.rollback.actions[1].ok, false)
  })

  // 2. Smoke-check rollback where revert_pr returns missing revertCommitSha -> ROLLBACK_FAILED (never reports rolled_back)
  await withFixture({
    smokeOk: false,
    revertCommitResult: { ok: true, revertCommitSha: 'not-a-40-char-sha' },
  }, async fBadReceipt => {
    const auth = await fBadReceipt.dispatcher.issueAuthorization(defaultAuthArgs(fBadReceipt))
    await assert.rejects(
      fBadReceipt.dispatcher.executeRelease(defaultExecArgs(fBadReceipt, auth.authorizationId)),
      err =>
        err.code === 'ROLLBACK_FAILED' &&
        err.requiresManualIntervention === true &&
        err.rollback?.ok === false &&
        err.rollback?.actions?.[0]?.ok === true &&
        err.rollback?.actions?.[1]?.ok === false &&
        err.rollback?.actions?.[1]?.errorCode === 'ROLLBACK_RECEIPT_INVALID'
    )
    assert.equal(fBadReceipt.state.auditLog[0].status, 'rollback_failed')
    assert.equal(fBadReceipt.state.auditLog[0].requiresManualIntervention, true)
  })

  // 3. Mid-flight failure (verify_pages missing deployedSha) where rollback_worker succeeds and revert_pr throws ->
  //    preserves both verify_pages partialReceipts AND rollback_worker partial receipt (never wiped to actions: [])
  await withFixture({
    verifyPagesResult: { ok: true, url: 'https://rblvnt.com/' },
    onRevertCommit: async () => {
      throw new Error('GitHub revert timeout')
    },
  }, async fMidRollbackFail => {
    const auth = await fMidRollbackFail.dispatcher.issueAuthorization(defaultAuthArgs(fMidRollbackFail))
    await assert.rejects(
      fMidRollbackFail.dispatcher.executeRelease(defaultExecArgs(fMidRollbackFail, auth.authorizationId)),
      err =>
        err.code === 'MISSING_RECEIPT' &&
        err.requiresManualIntervention === true &&
        err.partialReceipts?.length === 1 &&
        err.partialReceipts[0].url === 'https://rblvnt.com/' &&
        err.rollback?.ok === false &&
        err.rollback?.actions?.length === 2 &&
        err.rollback.actions[0].ok === true &&
        err.rollback.actions[0].restoredVersionId === '84e80030-prev' &&
        err.rollback.actions[1].ok === false
    )
    const audit = fMidRollbackFail.state.auditLog[0]
    assert.equal(audit.status, 'rejected_rollback_failed')
    assert.equal(audit.requiresManualIntervention, true)
    assert.equal(audit.partialReceipts[0].url, 'https://rblvnt.com/')
    assert.equal(audit.rollback.actions[0].restoredVersionId, '84e80030-prev')
    assert.equal(audit.rollback.actions[1].ok, false)
  })
})

test('release autonomy runbook, templates, and onboarding docs exist, align, and never weaken guardrails', () => {
  const runbook = read('scripts/release-autonomy.md')
  const ticketTpl = read('docs/templates/implementation-ticket.md')
  const prTpl = read('.github/PULL_REQUEST_TEMPLATE.md')
  const agents = read('AGENTS.md')
  const labMd = read('LAB.md')
  const labCopy = read('lab/LAB.md')
  const guide = read('lab/guide.html')

  assert.equal(labMd, labCopy, 'lab/LAB.md must match LAB.md byte for byte')
  assert.match(runbook, /disabled by default/i)
  assert.match(runbook, /DURABLE_STATE_REQUIRED/i)
  assert.match(runbook, /LOCK_LEASE_EXPIRED/i)
  assert.match(runbook, /integrationSha/i)
  assert.match(runbook, /conditional consume/i)
  assert.match(runbook, /overlapping.*lock|shared.*lock/i)
  assert.match(runbook, /actual returned/i)
  assert.match(runbook, /risk\.yml/)
  assert.match(runbook, /thrust\.yml/)
  assert.match(runbook, /apocalypse\.yml/)
  assert.match(runbook, /storefront\.yml/)
  assert.match(runbook, /rblvnt-agents/)
  assert.match(ticketTpl, /Rollback/i)
  assert.match(ticketTpl, /#221/)
  assert.match(prTpl, /exact head SHA/i)
  assert.match(prTpl, /Sirena/i)
  assert.match(agents, /#311/)
  assert.match(labMd, /#311/)
  assert.match(guide, /#311/)
  assert.doesNotMatch(guide, /<script\b|\s(?:on\w+|style)\s*=|javascript:/i)
})
