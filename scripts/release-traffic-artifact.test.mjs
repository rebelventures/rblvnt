import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { SqliteReleaseStateStore } from './release-dispatcher.mjs'
import { ReleaseIdentityStore, signRequestEnvelope } from './release-identities.mjs'
import { ScopedCredentialBroker } from './release-credentials.mjs'
import {
  GitHubReleaseAdapter,
  CloudflareReleaseAdapter,
  LiveBillingGuardAdapter,
  LiveSmokeRunnerAdapter,
  LabAuditAdapter,
  computeWorkerBundleDigest,
  fetchTestedWorkerBundle,
  verifyBundleParityAgainstIntegration,
} from './release-adapters.mjs'
import {
  createReleaseRunnerServer,
  computeTrustedCodeManifest,
  TRUSTED_RUNNER_FILES,
} from './release-runner.mjs'
import { RULESET_MAIN_SPEC, RULESET_WORKER_SPEC } from './release-bootstrap-specs.mjs'

const SCRIPTS_DIR = path.dirname(fileURLToPath(import.meta.url))
const HEAD_SHA = 'a1'.repeat(20)
const BASE_SHA = 'c3'.repeat(20)
const INTEGRATION_SHA = 'e5'.repeat(20)
const MERGE_SHA = 'f6'.repeat(20)
const PREV_WORKER_SHA = '41'.repeat(20)
const PINNED_RUNNER_COMMIT = '2eadbb1dff797c97ab082108977bc18d0b255183'
const PREV_WORKER_VERSION = '9f2c3305-b94d-49c6-890b-cbe514055aaf'
const NEW_WORKER_VERSION = 'aa11bb22-cc33-44dd-88ee-ff9900112233'
const SUCCESSOR_WORKER_VERSION = '778899aa-bbcc-44dd-99ee-112233445566'
const PINNED_CF_TOKEN_ID = 'cf-tok-deploy-test-439'
const PINNED_CF_ACCOUNT_ID = 'acct-test-439'
const TEST_CF_DEPLOY_TOKEN = 'cf-test-deploy-token-439-0123456789ab'
const TEST_CF_POLICY_VERIFIER_TOKEN = 'cf-test-ro-policy-verifier-439-9876543210'

const DEFAULT_CREDENTIAL_POLICY = Object.freeze({
  repo: 'rebelventures/rblvnt',
  workerName: 'rblvnt-agents',
  githubOwner: 'rebelventures',
  githubAppId: '987654',
  githubInstallationId: '12345678',
  cloudflareAccountId: PINNED_CF_ACCOUNT_ID,
  cloudflareTokenId: PINNED_CF_TOKEN_ID,
  allowedCfPermissionGroups: ['Workers Scripts Write', 'Workers Scripts Read'],
})

const SAMPLE_WRANGLER_SAFE = `{
  "name": "rblvnt-agents",
  "main": "worker.js",
  "d1_databases": [{ "binding": "OBS", "database_name": "rblvnt-observatory", "database_id": "358a8eb5-f8cb-42df-937a-c68c31be9ad9" }],
  "compatibility_date": "2026-12-18",
  "workers_dev": true,
  "preview_urls": false,
  "ai": { "binding": "AI" },
  "triggers": { "crons": [] },
  "vars": { "AI_BRIEF_ENABLED": "false" }
}`

const SAMPLE_MODULES_SAFE = {
  'worker.js': `import { labResearchQueue } from './lab-research-registry.js'
import { labCounts } from './lab-queue.js'
const cfg = { model:'openrouter/free', provider:{max_price:{prompt:0,completion:0,request:0}}, redirect:'error' }
export default { async fetch() { return Response.json({ ok: true, cfg, labResearchQueue, labCounts }) } }
`,
  'lab-research-registry.js': 'export function labResearchQueue() { return { counts: {} } }\n',
  'lab-queue.js': 'export function labCounts() { return { open: 0 } }\n',
}

const SAMPLE_BUNDLE_SAFE = {
  wranglerJsonc: SAMPLE_WRANGLER_SAFE,
  modules: SAMPLE_MODULES_SAFE,
}
const SAMPLE_ARTIFACT_DIGEST = computeWorkerBundleDigest(SAMPLE_BUNDLE_SAFE)

const { privateKey: TEST_APP_PRIVATE_KEY_PEM } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
})

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rblvnt-439-'))
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => fs.rmSync(dir, { recursive: true, force: true }))
}

function stagePinnedTrustedRoot(dir) {
  const trustedRoot = path.join(dir, 'trusted-runner-opt')
  const trustedScripts = path.join(trustedRoot, 'scripts')
  fs.mkdirSync(trustedScripts, { recursive: true })
  for (const name of TRUSTED_RUNNER_FILES) {
    fs.copyFileSync(path.join(SCRIPTS_DIR, name), path.join(trustedScripts, name))
  }
  const manifest = computeTrustedCodeManifest(trustedScripts, trustedRoot)
  return { trustedRoot, trustedScripts, manifest }
}

function listenOnLoopback(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      resolve(`http://127.0.0.1:${addr.port}`)
    })
  })
}

function closeServer(server) {
  return new Promise(resolve => {
    server.close(() => resolve())
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections()
  })
}

function readReqBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

async function startTrafficMock(overrides = {}) {
  const defaultFiles = {
    'rblvnt.agents/wrangler.jsonc': SAMPLE_WRANGLER_SAFE,
    'rblvnt.agents/worker.js': SAMPLE_MODULES_SAFE['worker.js'],
    'rblvnt.agents/lab-research-registry.js': SAMPLE_MODULES_SAFE['lab-research-registry.js'],
    'rblvnt.agents/lab-queue.js': SAMPLE_MODULES_SAFE['lab-queue.js'],
  }

  const state = {
    pr: {
      number: 51,
      state: 'open',
      merged: false,
      merge_commit_sha: INTEGRATION_SHA,
      draft: false,
      mergeable: true,
      user: { login: 'geministeve' },
      head: { sha: HEAD_SHA },
      base: { ref: 'rblvnt.agents', sha: BASE_SHA },
    },
    branchHeadSha: BASE_SHA,
    reviews: [{ user: { login: 'astra-6-3' }, state: 'APPROVED', commit_id: HEAD_SHA }],
    rulesets: [RULESET_MAIN_SPEC, RULESET_WORKER_SPEC],
    checkRunsBySha: {
      [HEAD_SHA]: [{
        id: 7002,
        name: 'worker-tests',
        status: 'completed',
        conclusion: 'success',
        head_sha: HEAD_SHA,
        app: { slug: 'github-actions' },
        details_url: 'https://github.com/rebelventures/rblvnt/actions/runs/51990002/job/7002',
      }],
    },
    workflowRuns: {
      '51990002': {
        id: 51990002,
        repository: { full_name: 'rebelventures/rblvnt' },
        path: '.github/workflows/test.yml',
        event: 'pull_request',
        status: 'completed',
        conclusion: 'success',
        head_sha: HEAD_SHA,
        created_at: '2026-12-26T15:55:00Z',
        run_started_at: '2026-12-26T15:55:02Z',
        pull_requests: [{ number: 51, head: { sha: HEAD_SHA }, base: { ref: 'rblvnt.agents', sha: BASE_SHA } }],
      },
    },
    commits: {
      [INTEGRATION_SHA]: {
        sha: INTEGRATION_SHA,
        tree: { sha: '77'.repeat(20) },
        parents: [{ sha: BASE_SHA }, { sha: HEAD_SHA }],
        committer: { date: '2026-12-26T15:52:00Z' },
      },
      [BASE_SHA]: {
        sha: BASE_SHA,
        tree: { sha: '88'.repeat(20) },
        parents: [],
        committer: { date: '2026-12-26T15:50:00Z' },
      },
    },
    repoFilesByRef: {
      [HEAD_SHA]: { ...defaultFiles },
      [INTEGRATION_SHA]: { ...defaultFiles },
    },
    activeWorkerVersion: PREV_WORKER_VERSION,
    activeTrafficVersions: null, // Optional split traffic override
    prevWorkerHealthzStatus: 200,
    prevWorkerHealthzSha: PREV_WORKER_SHA,
    newWorkerHealthzStatus: 200,
    newWorkerHealthzSha: HEAD_SHA,
    // Modes for POST /deployments simulation:
    // 'normal' | 'lost_after_switch' | 'lost_unchanged' | 'lost_successor_takeover'
    deployPostMode: 'normal',
    failTrafficQuery: false,
    onTrafficPostReceived: null,
    onTrafficGetReceived: null,
    onIntegrationCommitRead: null,
    onHealthzAfterDeploy: null,
    workerUploads: [],
    workerDeployPosts: [],
    workerTrafficGets: 0,
    contentRefsFetched: [],
    labAuditPosts: [],
    ...overrides,
  }

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1')
    const p = u.pathname
    const m = (req.method || 'GET').toUpperCase()
    const raw = await readReqBody(req)
    const send = (status, body, contentType = 'application/json') => {
      res.writeHead(status, { 'Content-Type': contentType })
      res.end(typeof body === 'string' ? body : JSON.stringify(body))
    }

    // --- GitHub Mock Routes ---
    if (m === 'GET' && p.match(/^\/gh\/app\/installations\/[^/]+$/)) {
      return send(200, {
        id: 12345678, app_id: 987654, account: { login: 'rebelventures' },
        suspended_at: null, repository_selection: 'selected',
        permissions: { contents: 'write', pull_requests: 'write', checks: 'read', metadata: 'read' },
      })
    }
    if (m === 'GET' && p === '/gh/repos/rebelventures/rblvnt/pulls/51') return send(200, state.pr)
    if (m === 'GET' && p.startsWith('/gh/repos/rebelventures/rblvnt/git/ref/heads/')) {
      return send(200, { object: { sha: state.branchHeadSha } })
    }
    if (m === 'GET' && p === '/gh/repos/rebelventures/rblvnt/pulls/51/reviews') return send(200, state.reviews)
    if (m === 'GET' && p === '/gh/repos/rebelventures/rblvnt/rulesets') return send(200, state.rulesets)
    if (m === 'GET' && p.match(/^\/gh\/repos\/rebelventures\/rblvnt\/commits\/[^/]+\/check-runs$/)) {
      const sha = p.split('/')[6]
      return send(200, { check_runs: state.checkRunsBySha[sha] || [] })
    }
    if (m === 'GET' && p.startsWith('/gh/repos/rebelventures/rblvnt/actions/runs/')) {
      const wf = state.workflowRuns[p.split('/').pop()]
      return wf ? send(200, wf) : send(404, { message: 'Not Found' })
    }
    if (m === 'GET' && p.startsWith('/gh/repos/rebelventures/rblvnt/git/commits/')) {
      const sha = p.split('/').pop()
      if (sha === INTEGRATION_SHA && typeof state.onIntegrationCommitRead === 'function') {
        state.onIntegrationCommitRead(state)
      }
      const c = state.commits[sha]
      return c ? send(200, c) : send(404, { message: 'Not Found' })
    }
    if (m === 'GET' && p.startsWith('/gh/repos/rebelventures/rblvnt/contents/')) {
      const ref = u.searchParams.get('ref')
      state.contentRefsFetched.push(ref)
      const fileMap = state.repoFilesByRef[ref]
      if (!fileMap) return send(404, { message: `Unknown ref ${ref}` })
      const relPath = decodeURIComponent(p.slice('/gh/repos/rebelventures/rblvnt/contents/'.length))
      const content = fileMap[relPath]
      if (typeof content !== 'string') return send(404, { message: 'Not Found' })
      return send(200, { encoding: 'base64', content: Buffer.from(content, 'utf8').toString('base64') })
    }

    // --- Cloudflare Mock Routes ---
    if (m === 'GET' && p === '/cf/user/tokens/verify') {
      return send(200, {
        success: true,
        result: { id: PINNED_CF_TOKEN_ID, status: 'active', not_before: '2026-12-01T00:00:00Z', expires_on: '2027-02-15T00:00:00Z' },
      })
    }
    if (m === 'GET' && p === `/cf/accounts/${PINNED_CF_ACCOUNT_ID}/tokens/${PINNED_CF_TOKEN_ID}`) {
      if (req.headers.authorization !== `Bearer ${TEST_CF_POLICY_VERIFIER_TOKEN}`) {
        return send(403, { success: false })
      }
      return send(200, {
        success: true,
        result: {
          id: PINNED_CF_TOKEN_ID,
          status: 'active',
          expires_on: '2027-02-15T00:00:00Z',
          policies: [{
            effect: 'allow',
            resources: {
              [`com.cloudflare.api.account.${PINNED_CF_ACCOUNT_ID}`]: {
                [`com.cloudflare.edge.account.${PINNED_CF_ACCOUNT_ID}.worker.rblvnt-agents`]: '*',
              },
            },
            permission_groups: [{ id: '1', name: 'Workers Scripts Write' }],
          }],
        },
      })
    }
    if (m === 'GET' && (
      p === `/cf/accounts/${PINNED_CF_ACCOUNT_ID}/billing/profile` ||
      p === '/cf/zones' ||
      p === `/cf/accounts/${PINNED_CF_ACCOUNT_ID}/d1/database` ||
      p === `/cf/accounts/${PINNED_CF_ACCOUNT_ID}/tokens` ||
      p === `/cf/accounts/${PINNED_CF_ACCOUNT_ID}/r2/buckets` ||
      p === `/cf/accounts/${PINNED_CF_ACCOUNT_ID}/storage/kv/namespaces` ||
      p === `/cf/accounts/${PINNED_CF_ACCOUNT_ID}/queues`
    )) {
      return send(403, { success: false })
    }
    if (m === 'GET' && p === `/cf/accounts/${PINNED_CF_ACCOUNT_ID}/workers/scripts/rblvnt-agents/settings`) {
      return send(200, {
        success: true,
        result: { logpush: false, bindings: [{ name: 'AI', type: 'ai' }, { name: 'OBS', type: 'd1' }] },
      })
    }
    if (m === 'POST' && p === `/cf/accounts/${PINNED_CF_ACCOUNT_ID}/workers/scripts/rblvnt-agents/versions`) {
      state.workerUploads.push({ rawLen: raw.length, raw })
      return send(200, { success: true, result: { id: NEW_WORKER_VERSION, number: 42 } })
    }
    if (m === 'GET' && p === `/cf/accounts/${PINNED_CF_ACCOUNT_ID}/workers/scripts/rblvnt-agents/deployments`) {
      state.workerTrafficGets += 1
      if (typeof state.onTrafficGetReceived === 'function') state.onTrafficGetReceived(state)
      if (state.failTrafficQuery) return send(503, { success: false, errors: [{ message: 'CF API unavailable' }] })
      const versions = state.activeTrafficVersions || [{ version_id: state.activeWorkerVersion, percentage: 100 }]
      return send(200, {
        success: true,
        result: {
          deployments: [{ id: 'dep_live', strategy: 'percentage', versions }],
        },
      })
    }
    if (m === 'POST' && p === `/cf/accounts/${PINNED_CF_ACCOUNT_ID}/workers/scripts/rblvnt-agents/deployments`) {
      const body = JSON.parse(raw || '{}')
      const vid = body.versions?.[0]?.version_id
      state.workerDeployPosts.push(body)
      if (typeof state.onTrafficPostReceived === 'function') state.onTrafficPostReceived(state, body)

      if (vid === NEW_WORKER_VERSION && state.deployPostMode === 'lost_after_switch') {
        // Server DID switch traffic to NEW_WORKER_VERSION, then connection dropped (502 / lost response)
        state.activeWorkerVersion = NEW_WORKER_VERSION
        return send(502, { success: false, errors: [{ message: 'upstream gateway timeout after apply' }] })
      }
      if (vid === NEW_WORKER_VERSION && state.deployPostMode === 'lost_unchanged') {
        // Request failed before switching traffic -> PREV_WORKER_VERSION remains active
        return send(502, { success: false, errors: [{ message: 'upstream gateway timeout before apply' }] })
      }
      if (vid === NEW_WORKER_VERSION && state.deployPostMode === 'lost_successor_takeover') {
        // Another deployment won live traffic while our POST response was lost
        state.activeWorkerVersion = SUCCESSOR_WORKER_VERSION
        return send(502, { success: false, errors: [{ message: 'gateway timeout during concurrent rollout' }] })
      }

      if (body.versions?.[0]?.percentage === 100 && typeof vid === 'string') {
        state.activeWorkerVersion = vid
      }
      return send(200, { success: true, result: { id: `dep_${randomUUID().slice(0, 8)}`, strategy: body.strategy, versions: body.versions } })
    }

    // --- Worker /healthz, /mcp, /lab ---
    if (m === 'GET' && p === '/worker/healthz') {
      if (state.activeWorkerVersion === NEW_WORKER_VERSION && typeof state.onHealthzAfterDeploy === 'function') {
        state.onHealthzAfterDeploy(state)
      }
      const isNew = state.activeWorkerVersion === NEW_WORKER_VERSION
      const st = isNew ? state.newWorkerHealthzStatus : state.prevWorkerHealthzStatus
      const sha = isNew ? state.newWorkerHealthzSha : state.prevWorkerHealthzSha
      if (st !== 200) return send(st, { error: 'unhealthy' })
      return send(200, { service: 'rblvnt.agents', version: isNew ? '1.4.0' : '1.3.4', status: 'ok', gitSha: sha })
    }
    if (m === 'POST' && p === '/worker/mcp') {
      return send(200, { jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: 'OK' }] } })
    }
    if (m === 'POST' && p === '/worker/lab') {
      state.labAuditPosts.push(JSON.parse(raw || '{}'))
      return send(200, { id: 600 + state.labAuditPosts.length })
    }
    return send(404, { error: `Unhandled ${m} ${p}` })
  })

  const baseUrl = await listenOnLoopback(server)
  return { baseUrl, state, close: () => closeServer(server) }
}

async function signedPost(runnerBaseUrl, pathname, credential, payload, nowIso = '2026-12-26T16:00:00.000Z', nonce = `nonce-${randomUUID()}`) {
  const rawBody = JSON.stringify(payload)
  const sig = signRequestEnvelope({ credential, method: 'POST', path: pathname, body: rawBody, timestamp: nowIso, nonce })
  const res = await fetch(`${runnerBaseUrl}${pathname}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${credential}`,
      'Content-Type': 'application/json',
      'X-Release-Timestamp': nowIso,
      'X-Release-Nonce': nonce,
      'X-Release-Signature': sig,
    },
    body: rawBody,
  })
  return { status: res.status, json: await res.json() }
}

async function build439Stack(dir, mockOverrides = {}, opts = {}) {
  const mock = await startTrafficMock(mockOverrides)
  const dbPath = path.join(dir, 'release-439.sqlite')
  const { trustedRoot, trustedScripts, manifest } = stagePinnedTrustedRoot(dir)
  let clockMs = Date.parse('2026-12-26T16:00:00.000Z')
  const nowFn = opts.now || (() => new Date(clockMs).toISOString())

  const identityStore = new ReleaseIdentityStore(dbPath)
  const sirena = identityStore.provisionIdentity({ actor: 'astra-6-3', role: 'approver', ttlDays: 30, nowIso: nowFn() })
  const steve = identityStore.provisionIdentity({ actor: 'gemini-steve_4', role: 'requestor', ttlDays: 30, nowIso: nowFn() })

  const broker = new ScopedCredentialBroker({
    githubAppId: '987654',
    githubInstallationId: '12345678',
    githubPrivateKeyPem: TEST_APP_PRIVATE_KEY_PEM,
    githubApiBase: `${mock.baseUrl}/gh`,
    cloudflareApiToken: TEST_CF_DEPLOY_TOKEN,
    cloudflarePolicyVerifierToken: TEST_CF_POLICY_VERIFIER_TOKEN,
    cloudflareAccountId: PINNED_CF_ACCOUNT_ID,
    cloudflareApiBase: `${mock.baseUrl}/cf`,
    credentialPolicy: DEFAULT_CREDENTIAL_POLICY,
    allowedOrigins: [mock.baseUrl],
    now: nowFn,
  })

  const github = new GitHubReleaseAdapter({
    apiBase: `${mock.baseUrl}/gh`,
    pagesSiteBase: `${mock.baseUrl}/pages`,
    readToken: 'gh-ro-439-token-0123456789',
    credentialBroker: broker,
    allowedOrigins: [mock.baseUrl],
  })

  const cloudflare = new CloudflareReleaseAdapter({
    apiBase: `${mock.baseUrl}/cf`,
    workerOrigin: `${mock.baseUrl}/worker`,
    credentialBroker: broker,
    githubAdapter: github,
    allowedOrigins: [mock.baseUrl],
    now: nowFn,
  })

  const billingGuard = new LiveBillingGuardAdapter({
    githubAdapter: github,
    cloudflareApiBase: `${mock.baseUrl}/cf`,
    cloudflareReadOnlyToken: 'cf-ro-439-token-0123456789',
    cloudflareAccountId: PINNED_CF_ACCOUNT_ID,
    allowedOrigins: [mock.baseUrl],
  })

  const smokeRunner = new LiveSmokeRunnerAdapter({
    workerOrigin: `${mock.baseUrl}/worker`,
    pagesOrigin: `${mock.baseUrl}/pages`,
    allowedOrigins: [mock.baseUrl],
  })

  const labAudit = new LabAuditAdapter({
    labBaseUrl: `${mock.baseUrl}/worker`,
    auditToken: 'lab-audit-439-token-0123456789',
    parentTicket: 439,
    credentialBroker: broker,
    allowedOrigins: [mock.baseUrl],
  })

  const runner = createReleaseRunnerServer({
    env: {
      RELEASE_DISPATCHER_ENABLED: 'true',
      RELEASE_TRUSTED_RUNNER: 'true',
      RELEASE_TRUSTED_CODE_ROOT: trustedRoot,
      RELEASE_TRUSTED_COMMIT_SHA: PINNED_RUNNER_COMMIT,
      RELEASE_TRUSTED_MANIFEST_SHA256: manifest.manifestSha256,
    },
    codeRoot: trustedRoot,
    loadedScriptsDir: trustedScripts,
    bindHost: '127.0.0.1',
    dbPath,
    identityStore,
    github,
    cloudflare,
    billingGuard,
    smokeRunner,
    labAudit,
    credentialBroker: broker,
    lockLeaseMs: opts.lockLeaseMs ?? 15 * 60 * 1000,
    autoRenewLease: opts.autoRenewLease ?? false,
    now: nowFn,
  })

  const runnerBaseUrl = await listenOnLoopback(runner.server)
  const workerSpec = {
    repo: 'rebelventures/rblvnt',
    prNumber: 51,
    headSha: HEAD_SHA,
    baseBranch: 'rblvnt.agents',
    baseSha: BASE_SHA,
    integrationSha: INTEGRATION_SHA,
    targetEnv: 'rblvnt-agents',
    artifactDigest: SAMPLE_ARTIFACT_DIGEST,
    orderedPlan: [
      { action: 'deploy_worker', target: 'rblvnt-agents' },
      { action: 'smoke_check', target: 'https://agents.rblvnt.com/healthz' },
    ],
    rollbackPlan: [
      { action: 'rollback_worker', target: 'rblvnt-agents', previousVersionOrSha: PREV_WORKER_VERSION },
    ],
    ttlMinutes: 30,
  }

  return {
    mock,
    dbPath,
    sirena,
    steve,
    broker,
    github,
    cloudflare,
    labAudit,
    runner,
    runnerBaseUrl,
    workerSpec,
    nowFn,
    advanceMinutes: m => { clockMs += m * 60000 },
    async teardown() {
      await runner.closeAll()
      identityStore.close()
      await mock.close()
    },
  }
}

test('#439(1a): persists upload ID + activation intent BEFORE traffic POST and reconciles lost response when failed version is active & lease valid', async () => {
  await withTempDir(async dir => {
    let persistedBeforeTrafficPost = null
    const stack = await build439Stack(dir, {
      deployPostMode: 'lost_after_switch',
      onTrafficPostReceived: (s, body) => {
        if (body.versions?.[0]?.version_id === NEW_WORKER_VERSION) {
          // Verify durable SQLite intent row ALREADY exists BEFORE traffic POST returns!
          const pending = stack.runner.stateStore.getPendingWorkerActivationIntents('rblvnt-agents')
          persistedBeforeTrafficPost = pending.find(p => p.uploadedVersionId === NEW_WORKER_VERSION) || null
        }
      },
    })
    try {
      const auth = await signedPost(stack.runnerBaseUrl, '/v1/authorizations', stack.sirena.credential, stack.workerSpec, stack.nowFn())
      assert.equal(auth.status, 201)

      const exec = await signedPost(stack.runnerBaseUrl, '/v1/releases', stack.steve.credential, {
        ...stack.workerSpec,
        authorizationId: auth.json.authorizationId,
      }, stack.nowFn())

      // Intent MUST have been durably persisted as 'activating' with upload ID BEFORE traffic POST
      assert.ok(persistedBeforeTrafficPost, 'Upload ID & activation intent must be persisted before traffic POST')
      assert.equal(persistedBeforeTrafficPost.status, 'activating')
      assert.equal(persistedBeforeTrafficPost.uploadedVersionId, NEW_WORKER_VERSION)
      assert.equal(persistedBeforeTrafficPost.previousVersionId, PREV_WORKER_VERSION)

      // Reconciliation confirmed NEW_WORKER_VERSION was active + lease valid -> rolled back to PREV_WORKER_VERSION!
      assert.equal(exec.json.errorCode, 'DEPLOY_RESPONSE_LOST')
      assert.equal(exec.json.rollback.ok, true)
      assert.equal(exec.json.rollback.actions[0].restoredVersionId, PREV_WORKER_VERSION)
      assert.equal(stack.mock.state.activeWorkerVersion, PREV_WORKER_VERSION)
      assert.ok(stack.mock.state.workerTrafficGets >= 2)
      assert.equal(stack.mock.state.workerDeployPosts.length, 2)

      // Durable intent updated cleanly to 'rolled_back'
      const finalIntent = stack.runner.stateStore.getWorkerActivationIntent(persistedBeforeTrafficPost.intentId)
      assert.equal(finalIntent.status, 'rolled_back')
      assert.equal(finalIntent.observedActiveVersionId, PREV_WORKER_VERSION)

      // Lab audit receipt recorded
      assert.equal(stack.mock.state.labAuditPosts.length, 1)
      assert.match(stack.mock.state.labAuditPosts[0].args.note, /\[rejected_rolled_back\]/)
      assert.match(stack.mock.state.labAuditPosts[0].args.note, new RegExp(`rollback_worker:ok:${PREV_WORKER_VERSION}`))
    } finally {
      await stack.teardown()
    }
  })
})

test('#439(1b): lost response with UNCHANGED traffic reconciles cleanly without overwriting or rolling back live traffic', async () => {
  await withTempDir(async dir => {
    const stack = await build439Stack(dir, { deployPostMode: 'lost_unchanged' })
    try {
      const auth = await signedPost(stack.runnerBaseUrl, '/v1/authorizations', stack.sirena.credential, stack.workerSpec, stack.nowFn())
      const exec = await signedPost(stack.runnerBaseUrl, '/v1/releases', stack.steve.credential, {
        ...stack.workerSpec,
        authorizationId: auth.json.authorizationId,
      }, stack.nowFn())

      assert.equal(exec.status, 502)
      assert.equal(exec.json.errorCode, 'DEPLOY_TRAFFIC_UNCHANGED')
      assert.equal(exec.json.observedActiveVersionId, PREV_WORKER_VERSION)
      assert.equal(exec.json.requiresManualIntervention, undefined)
      assert.equal(exec.json.rollback, undefined, 'Must NOT trigger rollback when traffic never switched')

      // Only the initial failed POST was sent — ZERO rollback POST /deployments!
      assert.equal(stack.mock.state.workerDeployPosts.length, 1)
      assert.equal(stack.mock.state.activeWorkerVersion, PREV_WORKER_VERSION)

      // Durable intent marked 'reconciled_unchanged'
      const intent = stack.runner.stateStore.getWorkerActivationIntent(exec.json.intentId)
      assert.equal(intent.status, 'reconciled_unchanged')
      assert.equal(intent.observedActiveVersionId, PREV_WORKER_VERSION)
      assert.equal(stack.runner.stateStore.getPendingWorkerActivationIntents('rblvnt-agents').length, 0)

      // Lab audit recorded cleanly
      assert.equal(stack.mock.state.labAuditPosts.length, 1)
      assert.match(stack.mock.state.labAuditPosts[0].args.note, /DEPLOY_TRAFFIC_UNCHANGED/)
    } finally {
      await stack.teardown()
    }
  })
})

test('#439(1c): successor takeover (on lost response OR during post-health-failure rollback) NEVER overwrites another deployment and alerts for manual recovery', async () => {
  // Case A: Successor took over while POST /deployments response was lost
  await withTempDir(async dir => {
    const stack = await build439Stack(dir, { deployPostMode: 'lost_successor_takeover' })
    try {
      const auth = await signedPost(stack.runnerBaseUrl, '/v1/authorizations', stack.sirena.credential, stack.workerSpec, stack.nowFn())
      const exec = await signedPost(stack.runnerBaseUrl, '/v1/releases', stack.steve.credential, {
        ...stack.workerSpec,
        authorizationId: auth.json.authorizationId,
      }, stack.nowFn())

      assert.equal(exec.status, 409)
      assert.equal(exec.json.errorCode, 'TRAFFIC_SUCCESSOR_TAKEOVER')
      assert.equal(exec.json.alert, 'MANUAL_RECOVERY_REQUIRED')
      assert.equal(exec.json.requiresManualIntervention, true)
      assert.equal(exec.json.observedActiveVersionId, SUCCESSOR_WORKER_VERSION)

      // ZERO rollback POST /deployments sent; successor traffic untouched!
      assert.equal(stack.mock.state.workerDeployPosts.length, 1)
      assert.equal(stack.mock.state.activeWorkerVersion, SUCCESSOR_WORKER_VERSION)

      const intent = stack.runner.stateStore.getWorkerActivationIntent(exec.json.intentId)
      assert.equal(intent.status, 'manual_recovery_required')
      assert.equal(intent.observedActiveVersionId, SUCCESSOR_WORKER_VERSION)

      // Lab audit records alert + manual recovery
      assert.equal(stack.mock.state.labAuditPosts.length, 1)
      const note = stack.mock.state.labAuditPosts[0].args.note
      assert.match(note, /\[manual_recovery_required\]/)
      assert.match(note, /Alert: MANUAL_RECOVERY_REQUIRED/)
      assert.match(note, /RequiresManualIntervention: true/)
      assert.match(note, new RegExp(SUCCESSOR_WORKER_VERSION))
    } finally {
      await stack.teardown()
    }
  })

  // Case B: POST /deployments succeeded, /healthz returned 500, and a successor took over BEFORE rollbackWorker ran!
  await withTempDir(async dir => {
    const stack = await build439Stack(dir, {
      newWorkerHealthzStatus: 500,
      onHealthzAfterDeploy: s => {
        // Simulate a concurrent/manual successor deployment taking over live traffic right before rollback
        s.activeWorkerVersion = SUCCESSOR_WORKER_VERSION
      },
    })
    try {
      const auth = await signedPost(stack.runnerBaseUrl, '/v1/authorizations', stack.sirena.credential, stack.workerSpec, stack.nowFn())
      const exec = await signedPost(stack.runnerBaseUrl, '/v1/releases', stack.steve.credential, {
        ...stack.workerSpec,
        authorizationId: auth.json.authorizationId,
      }, stack.nowFn())

      assert.equal(exec.status, 502)
      assert.equal(exec.json.requiresManualIntervention, true)
      assert.equal(exec.json.rollback.ok, false)
      assert.equal(exec.json.rollback.abortedReason, 'ROLLBACK_TRAFFIC_MISMATCH')

      // ZERO rollback POST /deployments sent; successor traffic preserved!
      assert.equal(stack.mock.state.workerDeployPosts.length, 1)
      assert.equal(stack.mock.state.activeWorkerVersion, SUCCESSOR_WORKER_VERSION)
      assert.equal(stack.mock.state.labAuditPosts.length, 1)
      assert.match(stack.mock.state.labAuditPosts[0].args.note, /ROLLBACK_TRAFFIC_MISMATCH/)
      assert.match(stack.mock.state.labAuditPosts[0].args.note, /RequiresManualIntervention: true/)
    } finally {
      await stack.teardown()
    }
  })

  // Case C: Lost response AND live traffic query fails (uncertain traffic) -> stops, alerts, never guesses!
  await withTempDir(async dir => {
    const stack = await build439Stack(dir, {
      deployPostMode: 'lost_after_switch',
      failTrafficQuery: true,
    })
    try {
      const auth = await signedPost(stack.runnerBaseUrl, '/v1/authorizations', stack.sirena.credential, stack.workerSpec, stack.nowFn())
      const exec = await signedPost(stack.runnerBaseUrl, '/v1/releases', stack.steve.credential, {
        ...stack.workerSpec,
        authorizationId: auth.json.authorizationId,
      }, stack.nowFn())

      assert.equal(exec.status, 502)
      assert.equal(exec.json.errorCode, 'TRAFFIC_UNCERTAIN')
      assert.equal(exec.json.alert, 'MANUAL_RECOVERY_REQUIRED')
      assert.equal(exec.json.requiresManualIntervention, true)
      assert.equal(stack.mock.state.workerDeployPosts.length, 1)
      assert.equal(stack.mock.state.labAuditPosts.length, 1)
      assert.match(stack.mock.state.labAuditPosts[0].args.note, /Alert: MANUAL_RECOVERY_REQUIRED/)
    } finally {
      await stack.teardown()
    }
  })
})

test('#439(1d): post-restart reconciliation handles unchanged traffic, still-active failed version without lease (manual alert), and successor takeover', async () => {
  await withTempDir(async dir => {
    const stack = await build439Stack(dir)
    try {
      // Simulate process crash after persisting 3 durable 'activating' intents before traffic confirmation
      const i1 = stack.runner.stateStore.recordWorkerActivationIntent({
        authorizationId: 'rel_restart_unchanged',
        workerName: 'rblvnt-agents',
        uploadedVersionId: NEW_WORKER_VERSION,
        previousVersionId: PREV_WORKER_VERSION,
        headSha: HEAD_SHA,
        integrationSha: INTEGRATION_SHA,
        fenceToken: 1,
        nowIso: stack.nowFn(),
      })

      // Healthz exposes pendingActivationIntents count across restarts
      const healthBefore = await fetch(`${stack.runnerBaseUrl}/healthz`).then(r => r.json())
      assert.equal(healthBefore.pendingActivationIntents, 1)

      // Close runner & reopen durable SQLite store (simulating full process restart)
      await stack.runner.closeAll()
      const reopenedStore = new SqliteReleaseStateStore(stack.dbPath)
      try {
        // 1. Traffic is unchanged (PREV_WORKER_VERSION) -> reconciles cleanly with 0 POST /deployments
        stack.mock.state.activeWorkerVersion = PREV_WORKER_VERSION
        const rec1 = await stack.cloudflare.reconcilePendingIntents({
          stateStore: reopenedStore,
          labAudit: stack.labAudit,
        })
        assert.equal(rec1.length, 1)
        assert.equal(rec1[0].intentId, i1.intentId)
        assert.equal(rec1[0].outcome, 'unchanged')
        assert.equal(rec1[0].status, 'reconciled_unchanged')
        assert.equal(rec1[0].requiresManualIntervention, false)
        assert.equal(stack.mock.state.workerDeployPosts.length, 0)

        // 2. Restart when failed version IS still active, but no active lease held -> stop, alert, manual recovery!
        const i2 = reopenedStore.recordWorkerActivationIntent({
          authorizationId: 'rel_restart_active_nolease',
          workerName: 'rblvnt-agents',
          uploadedVersionId: NEW_WORKER_VERSION,
          previousVersionId: PREV_WORKER_VERSION,
          headSha: HEAD_SHA,
          integrationSha: INTEGRATION_SHA,
          fenceToken: 2,
          nowIso: stack.nowFn(),
        })
        stack.mock.state.activeWorkerVersion = NEW_WORKER_VERSION
        const rec2 = await stack.cloudflare.reconcilePendingIntents({
          stateStore: reopenedStore,
          fenceToken: null, // No active lease after restart!
          labAudit: stack.labAudit,
        })
        assert.equal(rec2.length, 1)
        assert.equal(rec2[0].intentId, i2.intentId)
        assert.equal(rec2[0].outcome, 'failed_version_active_lease_expired')
        assert.equal(rec2[0].status, 'manual_recovery_required')
        assert.equal(rec2[0].requiresManualIntervention, true)
        assert.equal(rec2[0].alert, 'MANUAL_RECOVERY_REQUIRED')
        assert.equal(stack.mock.state.workerDeployPosts.length, 0, 'Must NEVER roll back without valid active lease')
        assert.equal(stack.mock.state.labAuditPosts.length, 1)
        assert.match(stack.mock.state.labAuditPosts[0].args.note, /Alert: MANUAL_RECOVERY_REQUIRED/)

        // 3. Restart when successor took over -> stop, alert, never overwrite!
        const i3 = reopenedStore.recordWorkerActivationIntent({
          authorizationId: 'rel_restart_successor',
          workerName: 'rblvnt-agents',
          uploadedVersionId: NEW_WORKER_VERSION,
          previousVersionId: PREV_WORKER_VERSION,
          headSha: HEAD_SHA,
          integrationSha: INTEGRATION_SHA,
          fenceToken: 3,
          nowIso: stack.nowFn(),
        })
        stack.mock.state.activeWorkerVersion = SUCCESSOR_WORKER_VERSION
        const rec3 = await stack.cloudflare.reconcilePendingIntents({
          stateStore: reopenedStore,
          fenceToken: null,
          labAudit: stack.labAudit,
        })
        assert.equal(rec3.length, 1)
        assert.equal(rec3[0].intentId, i3.intentId)
        assert.equal(rec3[0].outcome, 'successor_takeover')
        assert.equal(rec3[0].status, 'manual_recovery_required')
        assert.equal(rec3[0].observedActiveVersionId, SUCCESSOR_WORKER_VERSION)
        assert.equal(rec3[0].requiresManualIntervention, true)
        assert.equal(stack.mock.state.workerDeployPosts.length, 0)
        assert.equal(stack.mock.state.activeWorkerVersion, SUCCESSOR_WORKER_VERSION)
      } finally {
        reopenedStore.close()
      }
    } finally {
      await stack.teardown()
    }
  })
})

test('#439(1e): checks lease AFTER the last async check before deploy POST, rollback POST, and lost-response recovery', async () => {
  // 1. Lease expires DURING the last async verifyIntegrationCommit right before traffic POST /deployments
  await withTempDir(async dir => {
    let integReadCount = 0
    const stack = await build439Stack(dir, {
      onIntegrationCommitRead: () => {
        integReadCount += 1
        // During direct deployWorker: read #1 (preflight), #2 (before /versions), #3 (before /deployments)!
        if (integReadCount === 3) {
          stack.advanceMinutes(20) // Lease expires during the last async check before POST /deployments!
        }
      },
    })
    try {
      const lock = stack.runner.stateStore.acquireLocks({
        resourceKeys: ['repo:rebelventures/rblvnt:surface:worker:rblvnt-agents'],
        authorizationId: 'rel_post_async_deploy',
        ownerActor: 'gemini-steve_4',
        nowIso: stack.nowFn(),
        leaseMs: 15 * 60 * 1000,
      })
      try {
        await assert.rejects(
          stack.cloudflare.deployWorker({
            authorizationId: 'rel_post_async_deploy',
            repo: 'rebelventures/rblvnt',
            baseBranch: 'rblvnt.agents',
            workerName: 'rblvnt-agents',
            previousVersionId: PREV_WORKER_VERSION,
            headSha: HEAD_SHA,
            baseSha: BASE_SHA,
            integrationSha: INTEGRATION_SHA,
            artifactDigest: SAMPLE_ARTIFACT_DIGEST,
            fenceToken: lock.fenceToken,
            scope: 'worker_deploy_only',
          }),
          err => err.code === 'LOCK_LEASE_EXPIRED'
        )
        // Upload occurred, then lease expired during final async verifyIntegrationCommit -> ZERO POST /deployments!
        assert.equal(stack.mock.state.workerUploads.length, 1)
        assert.equal(stack.mock.state.workerDeployPosts.length, 0)
        assert.equal(stack.mock.state.activeWorkerVersion, PREV_WORKER_VERSION)
      } finally {
        stack.runner.stateStore.releaseLocks(lock.lockToken)
      }
    } finally {
      await stack.teardown()
    }
  })

  // 2. Lease expires DURING the last async GET /deployments inside rollbackWorker -> ZERO rollback POST!
  await withTempDir(async dir => {
    const stack = await build439Stack(dir, {
      activeWorkerVersion: NEW_WORKER_VERSION,
      onTrafficGetReceived: () => {
        stack.advanceMinutes(20) // Lease expires during GET /deployments!
      },
    })
    try {
      const lock = stack.runner.stateStore.acquireLocks({
        resourceKeys: ['repo:rebelventures/rblvnt:surface:worker:rblvnt-agents'],
        authorizationId: 'rel_post_async_rollback',
        ownerActor: 'gemini-steve_4',
        nowIso: stack.nowFn(),
        leaseMs: 15 * 60 * 1000,
      })
      try {
        await assert.rejects(
          stack.cloudflare.rollbackWorker({
            workerName: 'rblvnt-agents',
            versionId: PREV_WORKER_VERSION,
            failedVersionId: NEW_WORKER_VERSION,
            fenceToken: lock.fenceToken,
            scope: 'worker_deploy_only',
          }),
          err => err.code === 'LOCK_LEASE_EXPIRED'
        )
        assert.equal(stack.mock.state.workerDeployPosts.length, 0)
        assert.equal(stack.mock.state.activeWorkerVersion, NEW_WORKER_VERSION)
      } finally {
        stack.runner.stateStore.releaseLocks(lock.lockToken)
      }
    } finally {
      await stack.teardown()
    }
  })

  // 3. Lost response where failed version IS active, but lease expires during GET /deployments reconciliation -> manual recovery alert, ZERO unguarded rollback!
  await withTempDir(async dir => {
    const stack = await build439Stack(dir, {
      deployPostMode: 'lost_after_switch',
      onTrafficGetReceived: () => {
        stack.advanceMinutes(20) // Lease expires during reconciliation GET /deployments!
      },
    })
    try {
      const auth = await signedPost(stack.runnerBaseUrl, '/v1/authorizations', stack.sirena.credential, stack.workerSpec, stack.nowFn())
      const exec = await signedPost(stack.runnerBaseUrl, '/v1/releases', stack.steve.credential, {
        ...stack.workerSpec,
        authorizationId: auth.json.authorizationId,
      }, stack.nowFn())

      assert.equal(exec.status, 409)
      assert.equal(exec.json.errorCode, 'LOCK_LEASE_EXPIRED')
      assert.equal(exec.json.requiresManualIntervention, true)
      assert.equal(exec.json.alert, 'MANUAL_RECOVERY_REQUIRED')
      assert.equal(stack.mock.state.workerDeployPosts.length, 1, 'No unguarded rollback POST allowed when lease expired')
      assert.equal(stack.mock.state.labAuditPosts.length, 1)
      assert.match(stack.mock.state.labAuditPosts[0].args.note, /Alert: MANUAL_RECOVERY_REQUIRED/)
    } finally {
      await stack.teardown()
    }
  })
})

test('#439(2): fetches from tested integrationSha and rejects differing bytes in worker.js, wrangler.jsonc, helper modules, or custom bundleProvider before upload', async () => {
  // 1. Unit parity check catches 1-byte difference in wrangler.jsonc, worker.js, and helper module
  assert.throws(
    () => verifyBundleParityAgainstIntegration({
      candidateBundle: { ...SAMPLE_BUNDLE_SAFE, wranglerJsonc: SAMPLE_WRANGLER_SAFE + ' ' },
      integrationBundle: SAMPLE_BUNDLE_SAFE,
      headSha: HEAD_SHA,
      integrationSha: INTEGRATION_SHA,
    }),
    err => err.code === 'UNTESTED_ARTIFACT_MISMATCH' && /wrangler\.jsonc/.test(err.message)
  )
  assert.throws(
    () => verifyBundleParityAgainstIntegration({
      candidateBundle: {
        wranglerJsonc: SAMPLE_WRANGLER_SAFE,
        modules: { ...SAMPLE_MODULES_SAFE, 'worker.js': SAMPLE_MODULES_SAFE['worker.js'] + '\n// drift' },
      },
      integrationBundle: SAMPLE_BUNDLE_SAFE,
      headSha: HEAD_SHA,
      integrationSha: INTEGRATION_SHA,
    }),
    err => err.code === 'UNTESTED_ARTIFACT_MISMATCH' && /worker\.js/.test(err.message)
  )
  assert.throws(
    () => verifyBundleParityAgainstIntegration({
      candidateBundle: {
        wranglerJsonc: SAMPLE_WRANGLER_SAFE,
        modules: { ...SAMPLE_MODULES_SAFE, 'lab-queue.js': SAMPLE_MODULES_SAFE['lab-queue.js'] + '// extra' },
      },
      integrationBundle: SAMPLE_BUNDLE_SAFE,
      headSha: HEAD_SHA,
      integrationSha: INTEGRATION_SHA,
    }),
    err => err.code === 'UNTESTED_ARTIFACT_MISMATCH' && /lab-queue\.js/.test(err.message)
  )

  // 2. Fixture test: HEAD_SHA worker.js differs by 1 byte from tested INTEGRATION_SHA -> fails closed with ZERO uploads!
  await withTempDir(async dir => {
    const stack = await build439Stack(dir, {
      repoFilesByRef: {
        [HEAD_SHA]: {
          'rblvnt.agents/wrangler.jsonc': SAMPLE_WRANGLER_SAFE,
          'rblvnt.agents/worker.js': SAMPLE_MODULES_SAFE['worker.js'] + '\n// untested-head-diff\n',
          'rblvnt.agents/lab-research-registry.js': SAMPLE_MODULES_SAFE['lab-research-registry.js'],
          'rblvnt.agents/lab-queue.js': SAMPLE_MODULES_SAFE['lab-queue.js'],
        },
        [INTEGRATION_SHA]: {
          'rblvnt.agents/wrangler.jsonc': SAMPLE_WRANGLER_SAFE,
          'rblvnt.agents/worker.js': SAMPLE_MODULES_SAFE['worker.js'],
          'rblvnt.agents/lab-research-registry.js': SAMPLE_MODULES_SAFE['lab-research-registry.js'],
          'rblvnt.agents/lab-queue.js': SAMPLE_MODULES_SAFE['lab-queue.js'],
        },
      },
    })
    try {
      // Direct fetchTestedWorkerBundle rejects differing bytes
      await assert.rejects(
        fetchTestedWorkerBundle(stack.github, { repo: 'rebelventures/rblvnt', headSha: HEAD_SHA, integrationSha: INTEGRATION_SHA }),
        err => err.code === 'UNTESTED_ARTIFACT_MISMATCH' && /worker\.js/.test(err.message)
      )

      // Direct deployWorker rejects differing bytes BEFORE any Cloudflare upload!
      const lock = stack.runner.stateStore.acquireLocks({
        resourceKeys: ['repo:rebelventures/rblvnt:surface:worker:rblvnt-agents'],
        authorizationId: 'rel_untested_bytes',
        ownerActor: 'gemini-steve_4',
        nowIso: stack.nowFn(),
      })
      try {
        await assert.rejects(
          stack.cloudflare.deployWorker({
            authorizationId: 'rel_untested_bytes',
            repo: 'rebelventures/rblvnt',
            baseBranch: 'rblvnt.agents',
            workerName: 'rblvnt-agents',
            previousVersionId: PREV_WORKER_VERSION,
            headSha: HEAD_SHA,
            baseSha: BASE_SHA,
            integrationSha: INTEGRATION_SHA,
            artifactDigest: SAMPLE_ARTIFACT_DIGEST,
            fenceToken: lock.fenceToken,
            scope: 'worker_deploy_only',
          }),
          err => err.code === 'UNTESTED_ARTIFACT_MISMATCH'
        )
        assert.equal(stack.mock.state.workerUploads.length, 0)
        assert.equal(stack.mock.state.workerDeployPosts.length, 0)
      } finally {
        stack.runner.stateStore.releaseLocks(lock.lockToken)
      }

      // End-to-end runner request also fails closed at preflight with ZERO uploads!
      const auth = await signedPost(stack.runnerBaseUrl, '/v1/authorizations', stack.sirena.credential, stack.workerSpec, stack.nowFn())
      assert.equal(auth.status, 201)
      const exec = await signedPost(stack.runnerBaseUrl, '/v1/releases', stack.steve.credential, {
        ...stack.workerSpec,
        authorizationId: auth.json.authorizationId,
      }, stack.nowFn())
      assert.equal(exec.status, 409)
      assert.equal(stack.mock.state.workerUploads.length, 0)
      assert.equal(stack.mock.state.workerDeployPosts.length, 0)
    } finally {
      await stack.teardown()
    }
  })

  // 3. Custom bundleProvider returning bytes differing from tested INTEGRATION_SHA -> rejected with ZERO uploads!
  await withTempDir(async dir => {
    const stack = await build439Stack(dir)
    try {
      const driftingBundle = {
        wranglerJsonc: SAMPLE_WRANGLER_SAFE,
        modules: { ...SAMPLE_MODULES_SAFE, 'lab-research-registry.js': '// tampered-before-upload\n' },
      }
      const cfWithCustomProvider = new CloudflareReleaseAdapter({
        apiBase: `${stack.mock.baseUrl}/cf`,
        workerOrigin: `${stack.mock.baseUrl}/worker`,
        credentialBroker: stack.broker,
        githubAdapter: stack.github,
        bundleProvider: async () => driftingBundle,
        leaseGuard: () => true,
        allowedOrigins: [stack.mock.baseUrl],
      })
      await assert.rejects(
        cfWithCustomProvider.deployWorker({
          repo: 'rebelventures/rblvnt',
          baseBranch: 'rblvnt.agents',
          workerName: 'rblvnt-agents',
          headSha: HEAD_SHA,
          baseSha: BASE_SHA,
          integrationSha: INTEGRATION_SHA,
          artifactDigest: computeWorkerBundleDigest(driftingBundle),
          fenceToken: 1,
          scope: 'worker_deploy_only',
        }),
        err => err.code === 'UNTESTED_ARTIFACT_MISMATCH' && /lab-research-registry\.js/.test(err.message)
      )
      assert.equal(stack.mock.state.workerUploads.length, 0)
    } finally {
      await stack.teardown()
    }
  })
})
