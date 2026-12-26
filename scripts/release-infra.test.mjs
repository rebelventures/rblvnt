import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { generateKeyPairSync, randomUUID } from 'node:crypto'
import {
  ReleaseIdentityStore,
  signRequestEnvelope,
} from './release-identities.mjs'
import {
  ScopedCredentialBroker,
  createGitHubAppJwt,
  redactSecrets,
} from './release-credentials.mjs'
import {
  GitHubReleaseAdapter,
  CloudflareReleaseAdapter,
  LiveBillingGuardAdapter,
  LiveSmokeRunnerAdapter,
  LabAuditAdapter,
  computeWorkerBundleDigest,
  verifyWorkerPackagingAndBilling,
} from './release-adapters.mjs'
import {
  createReleaseRunnerServer,
  assertTrustedRunnerEnvironment,
  RELEASE_RUNNER_DEFAULT_ENABLED,
} from './release-runner.mjs'
import {
  RULESET_MAIN_SPEC,
  RULESET_WORKER_SPEC,
  PUBLISHER_MIGRATION_SPECS,
  CONSUMER_READER_MIGRATION_MAP,
  OWNER_ACTIVATION_DECISIONS,
  validateRulesetSpec,
  validatePublisherMigrationSpec,
} from './release-bootstrap-specs.mjs'
import { validateWorkflowYaml } from './billing-guard.test.mjs'

const HEAD_SHA = 'a1'.repeat(20)
const DRIFT_HEAD_SHA = 'b2'.repeat(20)
const BASE_SHA = 'c3'.repeat(20)
const DRIFT_BASE_SHA = 'd4'.repeat(20)
const INTEGRATION_SHA = 'e5'.repeat(20)
const MERGE_SHA = 'f6'.repeat(20)
const REVERT_COMMIT_SHA = '19'.repeat(20)
const REVERT_MERGE_SHA = '28'.repeat(20)
const PREV_WORKER_VERSION = '9f2c3305-b94d-49c6-890b-cbe514055aaf'
const NEW_WORKER_VERSION = 'aa11bb22-cc33-44dd-88ee-ff9900112233'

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

// Generate an ephemeral RSA keypair at runtime so zero static private key material exists in repo.
const { privateKey: TEST_APP_PRIVATE_KEY_PEM } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
})

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rblvnt-infra-'))
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => fs.rmSync(dir, { recursive: true, force: true }))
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
  return new Promise(resolve => server.close(() => resolve()))
}

function readReqBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

/**
 * Isolated loopback mock infrastructure emulating real GitHub REST API,
 * Cloudflare Workers API, live Worker/Pages smoke endpoints, and Lab Notes API.
 */
async function startMockExternalServices(overrides = {}) {
  const state = {
    pr: {
      state: 'open',
      merged: false,
      merge_commit_sha: INTEGRATION_SHA,
      draft: false,
      mergeable: true,
      user: { login: 'geministeve' },
      head: { sha: HEAD_SHA },
      base: { ref: 'main', sha: BASE_SHA },
    },
    branchHeadSha: BASE_SHA,
    reviews: [{ user: { login: 'astra-6-3' }, state: 'APPROVED', commit_id: HEAD_SHA }],
    rulesets: [RULESET_MAIN_SPEC, RULESET_WORKER_SPEC],
    checkRuns: [
      {
        id: 7001,
        name: 'main-tests',
        status: 'completed',
        conclusion: 'success',
        head_sha: INTEGRATION_SHA,
        app: { slug: 'github-actions' },
        details_url: 'https://github.com/rebelventures/rblvnt/actions/runs/51990001/job/7001',
      },
      {
        id: 7002,
        name: 'worker-tests',
        status: 'completed',
        conclusion: 'success',
        head_sha: INTEGRATION_SHA,
        app: { slug: 'github-actions' },
        details_url: 'https://github.com/rebelventures/rblvnt/actions/runs/51990002/job/7002',
      },
    ],
    workflowRuns: {
      '51990001': {
        id: 51990001,
        repository: { full_name: 'rebelventures/rblvnt' },
        path: '.github/workflows/test.yml',
        event: 'pull_request',
        head_sha: HEAD_SHA,
        pull_requests: [], // Intentionally empty like real fork PRs to exercise parent commit verification
      },
      '51990002': {
        id: 51990002,
        repository: { full_name: 'rebelventures/rblvnt' },
        path: '.github/workflows/test.yml',
        event: 'pull_request',
        head_sha: HEAD_SHA,
        pull_requests: [{ head: { sha: HEAD_SHA }, base: { sha: BASE_SHA } }],
      },
    },
    commits: {
      [INTEGRATION_SHA]: { sha: INTEGRATION_SHA, tree: { sha: '77'.repeat(20) }, parents: [{ sha: BASE_SHA }, { sha: HEAD_SHA }] },
      [BASE_SHA]: { sha: BASE_SHA, tree: { sha: '88'.repeat(20) }, parents: [] },
    },
    repoFiles: {
      'rblvnt.agents/wrangler.jsonc': SAMPLE_WRANGLER_SAFE,
      'rblvnt.agents/worker.js': SAMPLE_MODULES_SAFE['worker.js'],
      'rblvnt.agents/lab-research-registry.js': SAMPLE_MODULES_SAFE['lab-research-registry.js'],
      'rblvnt.agents/lab-queue.js': SAMPLE_MODULES_SAFE['lab-queue.js'],
    },
    pagesBuild: { status: 'built', commit: MERGE_SHA },
    mintedTokenResponse: null,
    cfTokenVerify: {
      success: true,
      result: {
        id: 'cf-tok-deploy-test',
        status: 'active',
        expires_on: '2027-03-01T00:00:00Z',
        scopes: ['workers_scripts:edit'],
      },
    },
    cfSettings: {
      success: true,
      result: {
        logpush: false,
        bindings: [
          { name: 'AI', type: 'ai' },
          { name: 'OBS', type: 'd1' },
          { name: 'LAB_OWNER_SHA', type: 'secret_text' },
        ],
      },
    },
    smokeWorkerOk: true,
    smokeWorkerSha: null,
    smokePagesOk: true,
    onAfterWorkerDeploy: null,
    mintedTokens: [],
    revokedTokens: [],
    workerUploads: [],
    workerDeployments: [],
    mergeCalls: [],
    revertPrCalls: [],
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
    if (m === 'POST' && p.startsWith('/gh/app/installations/') && p.endsWith('/access_tokens')) {
      const tok = `inst_tok_${randomUUID().replace(/-/g, '')}`
      state.mintedTokens.push({ token: tok, body: JSON.parse(raw || '{}'), authHeader: req.headers.authorization })
      if (state.mintedTokenResponse) {
        return send(201, { token: tok, ...state.mintedTokenResponse })
      }
      return send(201, {
        token: tok,
        expires_at: '2026-12-26T17:00:00Z',
        repository_selection: 'selected',
        repositories: [{ full_name: 'rebelventures/rblvnt' }],
        permissions: { contents: 'write', pull_requests: 'write', checks: 'read', metadata: 'read' },
      })
    }
    if (m === 'DELETE' && p === '/gh/installation/token') {
      state.revokedTokens.push(req.headers.authorization)
      return send(204, '')
    }
    if (m === 'GET' && p === '/gh/repos/rebelventures/rblvnt/pulls/48') {
      return send(200, state.pr)
    }
    if (m === 'GET' && p.startsWith('/gh/repos/rebelventures/rblvnt/git/ref/heads/')) {
      return send(200, { object: { sha: state.branchHeadSha } })
    }
    if (m === 'GET' && p === '/gh/repos/rebelventures/rblvnt/pulls/48/reviews') {
      return send(200, state.reviews)
    }
    if (m === 'GET' && p === '/gh/repos/rebelventures/rblvnt/rulesets') {
      return send(200, state.rulesets)
    }
    if (m === 'GET' && p.includes('/check-runs')) {
      return send(200, { check_runs: state.checkRuns })
    }
    if (m === 'GET' && p.startsWith('/gh/repos/rebelventures/rblvnt/actions/runs/')) {
      const id = p.split('/').pop()
      const wf = state.workflowRuns[id]
      return wf ? send(200, wf) : send(404, { message: 'Not Found' })
    }
    if (m === 'GET' && p.startsWith('/gh/repos/rebelventures/rblvnt/git/commits/')) {
      const sha = p.split('/').pop()
      const c = state.commits[sha]
      return c ? send(200, c) : send(404, { message: 'Not Found' })
    }
    if (m === 'GET' && p.startsWith('/gh/repos/rebelventures/rblvnt/contents/')) {
      const relPath = decodeURIComponent(p.slice('/gh/repos/rebelventures/rblvnt/contents/'.length))
      const content = state.repoFiles[relPath]
      if (typeof content !== 'string') return send(404, { message: 'Not Found' })
      return send(200, { encoding: 'base64', content: Buffer.from(content, 'utf8').toString('base64') })
    }
    if (m === 'PUT' && p === '/gh/repos/rebelventures/rblvnt/pulls/48/merge') {
      const body = JSON.parse(raw || '{}')
      state.mergeCalls.push(body)
      state.pr = { ...state.pr, state: 'closed', merged: true, merge_commit_sha: MERGE_SHA }
      state.branchHeadSha = MERGE_SHA
      return send(200, { merged: true, sha: MERGE_SHA })
    }
    if (m === 'GET' && p === '/gh/repos/rebelventures/rblvnt/pages/builds/latest') {
      return send(200, state.pagesBuild)
    }
    if (m === 'POST' && p === '/gh/repos/rebelventures/rblvnt/git/commits') {
      return send(201, { sha: REVERT_COMMIT_SHA })
    }
    if (m === 'POST' && p === '/gh/repos/rebelventures/rblvnt/git/refs') {
      return send(201, { ref: JSON.parse(raw || '{}').ref })
    }
    if (m === 'POST' && p === '/gh/repos/rebelventures/rblvnt/pulls') {
      const body = JSON.parse(raw || '{}')
      state.revertPrCalls.push(body)
      return send(201, { number: 99, head: { sha: REVERT_COMMIT_SHA } })
    }
    if (m === 'PUT' && p === '/gh/repos/rebelventures/rblvnt/pulls/99/merge') {
      return send(200, { merged: true, sha: REVERT_MERGE_SHA })
    }

    // --- Cloudflare Mock Routes ---
    if (m === 'GET' && p === '/cf/user/tokens/verify') {
      return send(200, state.cfTokenVerify)
    }
    if (m === 'GET' && p === '/cf/accounts/acct-test-001/workers/scripts/rblvnt-agents/settings') {
      return send(200, state.cfSettings)
    }
    if (m === 'POST' && p === '/cf/accounts/acct-test-001/workers/scripts/rblvnt-agents/versions') {
      state.workerUploads.push({ contentType: req.headers['content-type'], bodyLen: raw.length, raw })
      return send(200, {
        success: true,
        result: { id: NEW_WORKER_VERSION, deployed_sha: HEAD_SHA },
      })
    }
    if (m === 'POST' && p === '/cf/accounts/acct-test-001/workers/scripts/rblvnt-agents/deployments') {
      const body = JSON.parse(raw || '{}')
      state.workerDeployments.push(body)
      const vid = body.versions?.[0]?.version_id
      if (vid === NEW_WORKER_VERSION && typeof state.onAfterWorkerDeploy === 'function') {
        state.onAfterWorkerDeploy(state)
      }
      return send(200, {
        success: true,
        result: {
          deployed_sha: vid === NEW_WORKER_VERSION ? HEAD_SHA : BASE_SHA,
          versions: body.versions,
        },
      })
    }

    // --- Live Worker & Pages Smoke + Lab Audit Mock Routes ---
    if (m === 'GET' && p === '/worker/healthz') {
      if (!state.smokeWorkerOk) return send(503, { ok: false, status: 'unhealthy' })
      return send(200, { ok: true, gitSha: state.smokeWorkerSha || MERGE_SHA })
    }
    if (m === 'POST' && p === '/worker/mcp') {
      return send(200, { jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: 'You are special and beautiful.' }] } })
    }
    if (m === 'POST' && p === '/worker/lab') {
      const body = JSON.parse(raw || '{}')
      state.labAuditPosts.push(body)
      return send(200, { id: 500 + state.labAuditPosts.length })
    }
    if (m === 'GET' && (p === '/pages/' || p === '/pages/lab/')) {
      if (!state.smokePagesOk) return send(503, 'Down', 'text/html')
      return send(200, '<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src \'self\'"><h1>RBLVNT</h1>', 'text/html')
    }

    return send(404, { error: `Unhandled mock route ${m} ${p}` })
  })

  const baseUrl = await listenOnLoopback(server)
  return {
    baseUrl,
    state,
    close: () => closeServer(server),
  }
}

async function signedPost(runnerBaseUrl, pathname, credential, payload, nowIso = '2026-12-26T16:00:00.000Z', nonce = `nonce-${randomUUID()}`) {
  const rawBody = JSON.stringify(payload)
  const sig = signRequestEnvelope({
    credential,
    method: 'POST',
    path: pathname,
    body: rawBody,
    timestamp: nowIso,
    nonce,
  })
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
  return { status: res.status, json: await res.json(), rawText: '' }
}

async function buildIsolatedStack(dir, mockOverrides = {}, runnerEnvOverrides = {}) {
  const mock = await startMockExternalServices(mockOverrides)
  const dbPath = path.join(dir, 'release-runner.sqlite')
  const trustedRoot = path.join(dir, 'trusted-runner-opt')
  fs.mkdirSync(trustedRoot, { recursive: true })
  const fixedNow = '2026-12-26T16:00:00.000Z'

  const identityStore = new ReleaseIdentityStore(dbPath)
  const sirena = identityStore.provisionIdentity({
    actor: 'astra-6-3',
    role: 'approver',
    ttlDays: 30,
    nowIso: fixedNow,
  })
  const steve = identityStore.provisionIdentity({
    actor: 'gemini-steve_4',
    role: 'requestor',
    ttlDays: 30,
    nowIso: fixedNow,
  })
  const owner = identityStore.provisionIdentity({
    actor: 'sergio-owner',
    role: 'owner',
    ttlDays: 30,
    nowIso: fixedNow,
  })

  const broker = new ScopedCredentialBroker({
    githubAppId: '987654',
    githubInstallationId: '12345678',
    githubPrivateKeyPem: TEST_APP_PRIVATE_KEY_PEM,
    githubApiBase: `${mock.baseUrl}/gh`,
    cloudflareApiToken: 'cf-test-deploy-token-0123456789abcdef',
    cloudflareAccountId: 'acct-test-001',
    cloudflareApiBase: `${mock.baseUrl}/cf`,
    allowedOrigins: [mock.baseUrl],
    now: () => fixedNow,
  })

  const github = new GitHubReleaseAdapter({
    apiBase: `${mock.baseUrl}/gh`,
    pagesSiteBase: `${mock.baseUrl}/pages`,
    readToken: 'gh-readonly-test-token-0123456789',
    credentialBroker: broker,
    allowedOrigins: [mock.baseUrl],
  })

  const cloudflare = new CloudflareReleaseAdapter({
    apiBase: `${mock.baseUrl}/cf`,
    credentialBroker: broker,
    bundleProvider: async () => SAMPLE_BUNDLE_SAFE,
    allowedOrigins: [mock.baseUrl],
  })

  const billingGuard = new LiveBillingGuardAdapter({
    githubAdapter: github,
    cloudflareApiBase: `${mock.baseUrl}/cf`,
    cloudflareReadOnlyToken: 'cf-ro-test-token-0123456789',
    cloudflareAccountId: 'acct-test-001',
    allowedOrigins: [mock.baseUrl],
  })

  const smokeRunner = new LiveSmokeRunnerAdapter({
    workerOrigin: `${mock.baseUrl}/worker`,
    pagesOrigin: `${mock.baseUrl}/pages`,
    allowedOrigins: [mock.baseUrl],
  })

  const labAudit = new LabAuditAdapter({
    labBaseUrl: `${mock.baseUrl}/worker`,
    auditToken: 'lab-audit-test-token-0123456789abcdef',
    parentTicket: 311,
    credentialBroker: broker,
    allowedOrigins: [mock.baseUrl],
  })

  const env = {
    RELEASE_DISPATCHER_ENABLED: 'true',
    RELEASE_TRUSTED_RUNNER: 'true',
    RELEASE_TRUSTED_CODE_ROOT: trustedRoot,
    ...runnerEnvOverrides,
  }

  const runner = createReleaseRunnerServer({
    env,
    codeRoot: env.RELEASE_TRUSTED_CODE_ROOT,
    bindHost: '127.0.0.1',
    dbPath,
    identityStore,
    github,
    cloudflare,
    billingGuard,
    smokeRunner,
    labAudit,
    credentialBroker: broker,
    now: () => fixedNow,
  })

  const runnerBaseUrl = await listenOnLoopback(runner.server)

  const baseSpec = {
    repo: 'rebelventures/rblvnt',
    prNumber: 48,
    headSha: HEAD_SHA,
    baseBranch: 'main',
    baseSha: BASE_SHA,
    integrationSha: INTEGRATION_SHA,
    targetEnv: 'rblvnt-full',
    artifactDigest: SAMPLE_ARTIFACT_DIGEST,
    orderedPlan: [
      { action: 'deploy_worker', target: 'rblvnt-agents' },
      { action: 'merge_pr', target: 'rebelventures/rblvnt' },
      { action: 'verify_pages', target: 'rblvnt.com' },
      { action: 'smoke_check', target: 'https://agents.rblvnt.com/healthz' },
    ],
    rollbackPlan: [
      { action: 'rollback_worker', target: 'rblvnt-agents', previousVersionOrSha: PREV_WORKER_VERSION },
      { action: 'revert_pr', target: 'rebelventures/rblvnt', previousVersionOrSha: BASE_SHA },
    ],
    ttlMinutes: 30,
  }

  return {
    mock,
    dbPath,
    trustedRoot,
    fixedNow,
    identityStore,
    sirena,
    steve,
    owner,
    broker,
    runner,
    runnerBaseUrl,
    baseSpec,
    async teardown() {
      await runner.closeAll()
      identityStore.close()
      await mock.close()
    },
  }
}

test('default disabled & trust boundary: runner fails closed by default and blocks PR checkout execution (#311)', async () => {
  assert.equal(RELEASE_RUNNER_DEFAULT_ENABLED, false)

  await withTempDir(async dir => {
    const stack = await buildIsolatedStack(dir, {}, { RELEASE_DISPATCHER_ENABLED: 'false' })
    try {
      const health = await fetch(`${stack.runnerBaseUrl}/healthz`).then(r => r.json())
      assert.equal(health.ok, true)
      assert.equal(health.enabled, false)
      assert.equal(health.status, 'DISPATCHER_DISABLED')

      const res = await signedPost(stack.runnerBaseUrl, '/v1/authorizations', stack.sirena.credential, stack.baseSpec)
      assert.equal(res.status, 503)
      assert.equal(res.json.errorCode, 'DISPATCHER_DISABLED')
    } finally {
      await stack.teardown()
    }

    // Reject running from inside untrusted GITHUB_WORKSPACE PR checkout
    assert.throws(
      () => assertTrustedRunnerEnvironment({
        env: {
          RELEASE_DISPATCHER_ENABLED: 'true',
          RELEASE_TRUSTED_RUNNER: 'true',
          GITHUB_WORKSPACE: path.join(dir, 'pr-checkout'),
        },
        codeRoot: path.join(dir, 'pr-checkout', 'scripts'),
      }),
      err => err.code === 'UNTRUSTED_CODE_ROOT'
    )

    // Reject running inside pull_request workflow context
    assert.throws(
      () => assertTrustedRunnerEnvironment({
        env: {
          RELEASE_DISPATCHER_ENABLED: 'true',
          RELEASE_TRUSTED_RUNNER: 'true',
          GITHUB_EVENT_NAME: 'pull_request',
        },
        codeRoot: path.join(dir, 'trusted-outside'),
      }),
      err => err.code === 'UNTRUSTED_ORIGIN'
    )
  })
})

test('isolated end-to-end SUCCESS: separate signed identities, short-lived revoked merge token, real HTTP adapters, and Lab audit receipt (#311)', async () => {
  await withTempDir(async dir => {
    const stack = await buildIsolatedStack(dir)
    try {
      const health = await fetch(`${stack.runnerBaseUrl}/healthz`).then(r => r.json())
      assert.equal(health.enabled, true)
      assert.equal(health.durableState, true)

      // 1. Sirena (approver) signs authorization request
      const authRes = await signedPost(stack.runnerBaseUrl, '/v1/authorizations', stack.sirena.credential, stack.baseSpec)
      assert.equal(authRes.status, 201)
      assert.match(authRes.json.authorizationId, /^rel_[0-9a-f]{24}$/)

      // 2. Steve (requestor) signs execution request referencing exact authorizationId
      const execRes = await signedPost(stack.runnerBaseUrl, '/v1/releases', stack.steve.credential, {
        ...stack.baseSpec,
        authorizationId: authRes.json.authorizationId,
      })
      assert.equal(execRes.status, 200)
      assert.equal(execRes.json.status, 'succeeded')
      assert.equal(execRes.json.actor, 'gemini-steve_4')
      assert.equal(execRes.json.approver, 'astra-6-3')
      assert.equal(execRes.json.workerVersionId, NEW_WORKER_VERSION)
      assert.equal(execRes.json.mergeSha, MERGE_SHA)
      assert.equal(execRes.json.deployedSha, MERGE_SHA)

      // 3. Verify Worker uploaded all 3 modules with keep_bindings & fail-closed AI_BRIEF_ENABLED="false"
      assert.equal(stack.mock.state.workerUploads.length, 1)
      const uploadRaw = stack.mock.state.workerUploads[0].raw
      assert.match(uploadRaw, /lab-research-registry\.js/)
      assert.match(uploadRaw, /lab-queue\.js/)
      assert.match(uploadRaw, /keep_bindings/)
      assert.match(uploadRaw, /"AI_BRIEF_ENABLED","text":"false"/)

      // 4. Verify short-lived GitHub App merge token was minted for rebelventures/rblvnt ONLY and immediately revoked
      assert.equal(stack.mock.state.mintedTokens.length, 1)
      assert.deepEqual(stack.mock.state.mintedTokens[0].body.repositories, ['rblvnt'])
      assert.equal(stack.mock.state.revokedTokens.length, 1)
      assert.equal(stack.mock.state.revokedTokens[0], `Bearer ${stack.mock.state.mintedTokens[0].token}`)

      // 5. Verify immutable Lab Notes audit receipt posted with zero leaked secrets
      assert.equal(stack.mock.state.labAuditPosts.length, 1)
      const auditText = JSON.stringify(stack.mock.state.labAuditPosts[0])
      assert.match(auditText, new RegExp(authRes.json.authorizationId))
      assert.match(auditText, new RegExp(NEW_WORKER_VERSION))
      assert.match(auditText, new RegExp(MERGE_SHA))
      assert.ok(!auditText.includes(stack.sirena.credential), 'approver credential must never leak to Lab audit')
      assert.ok(!auditText.includes(stack.steve.credential), 'requestor credential must never leak to Lab audit')
      assert.ok(!auditText.includes('cf-test-deploy-token'), 'Cloudflare token must never leak to Lab audit')
      assert.ok(!auditText.includes('acct-test-001'), 'Cloudflare account ID must never leak to Lab audit')

      // 6. Replay of consumed authorization MUST fail even after full server restart reopening same SQLite DB
      const replayRes = await signedPost(stack.runnerBaseUrl, '/v1/releases', stack.steve.credential, {
        ...stack.baseSpec,
        authorizationId: authRes.json.authorizationId,
      })
      assert.equal(replayRes.status, 409)
      assert.equal(replayRes.json.errorCode, 'AUTH_REPLAY')

      // Restart runner completely against the same durable SQLite file and confirm replay is still blocked
      await stack.runner.closeAll()
      const restarted = createReleaseRunnerServer({
        env: {
          RELEASE_DISPATCHER_ENABLED: 'true',
          RELEASE_TRUSTED_RUNNER: 'true',
          RELEASE_TRUSTED_CODE_ROOT: stack.trustedRoot,
        },
        codeRoot: stack.trustedRoot,
        bindHost: '127.0.0.1',
        dbPath: stack.dbPath,
        identityStore: stack.identityStore,
        github: stack.runner.dispatcher.github,
        cloudflare: stack.runner.dispatcher.cloudflare,
        billingGuard: stack.runner.dispatcher.billingGuard,
        smokeRunner: stack.runner.dispatcher.smokeRunner,
        labAudit: stack.runner.dispatcher.labAudit,
        credentialBroker: stack.broker,
        now: () => stack.fixedNow,
      })
      const restartedUrl = await listenOnLoopback(restarted.server)
      try {
        const postRestartReplay = await signedPost(restartedUrl, '/v1/releases', stack.steve.credential, {
          ...stack.baseSpec,
          authorizationId: authRes.json.authorizationId,
        })
        assert.equal(postRestartReplay.status, 409)
        assert.equal(postRestartReplay.json.errorCode, 'AUTH_REPLAY')
      } finally {
        await restarted.closeAll()
      }
    } finally {
      await stack.teardown()
    }
  })
})

test('separate identities, envelope tampering, nonce replay, cross-role rejection, and instant revocation (#311)', async () => {
  await withTempDir(async dir => {
    const stack = await buildIsolatedStack(dir)
    try {
      // Steve (requestor) CANNOT issue authorizations
      const steveAuth = await signedPost(stack.runnerBaseUrl, '/v1/authorizations', stack.steve.credential, stack.baseSpec)
      assert.equal(steveAuth.status, 403)
      assert.equal(steveAuth.json.errorCode, 'FORBIDDEN_ROLE')

      // Sirena (approver) CANNOT execute releases
      const auth = await signedPost(stack.runnerBaseUrl, '/v1/authorizations', stack.sirena.credential, stack.baseSpec)
      assert.equal(auth.status, 201)
      const sirenaExec = await signedPost(stack.runnerBaseUrl, '/v1/releases', stack.sirena.credential, {
        ...stack.baseSpec,
        authorizationId: auth.json.authorizationId,
      })
      assert.equal(sirenaExec.status, 403)
      assert.equal(sirenaExec.json.errorCode, 'FORBIDDEN_ROLE')

      // Tampered HMAC signature rejected
      const badSigRes = await fetch(`${stack.runnerBaseUrl}/v1/releases`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${stack.steve.credential}`,
          'Content-Type': 'application/json',
          'X-Release-Timestamp': stack.fixedNow,
          'X-Release-Nonce': 'nonce-tampered-check-0001',
          'X-Release-Signature': '0'.repeat(64),
        },
        body: JSON.stringify({ ...stack.baseSpec, authorizationId: auth.json.authorizationId }),
      })
      assert.equal(badSigRes.status, 401)
      assert.equal((await badSigRes.json()).errorCode, 'INVALID_SIGNATURE')

      // Nonce replay rejected
      const fixedNonce = 'nonce-replay-guard-123456'
      const firstRevoke = await signedPost(
        stack.runnerBaseUrl,
        `/v1/authorizations/${auth.json.authorizationId}/revoke`,
        stack.sirena.credential,
        { reason: 'withdrawn_by_sirena' },
        stack.fixedNow,
        fixedNonce
      )
      assert.equal(firstRevoke.status, 200)
      const replayNonce = await signedPost(
        stack.runnerBaseUrl,
        `/v1/authorizations/${auth.json.authorizationId}/revoke`,
        stack.sirena.credential,
        { reason: 'withdrawn_by_sirena' },
        stack.fixedNow,
        fixedNonce
      )
      assert.equal(replayNonce.status, 401)
      assert.equal(replayNonce.json.errorCode, 'NONCE_REPLAY')

      // Withdrawn authorization rejected on execute
      const execRevoked = await signedPost(stack.runnerBaseUrl, '/v1/releases', stack.steve.credential, {
        ...stack.baseSpec,
        authorizationId: auth.json.authorizationId,
      })
      assert.equal(execRevoked.status, 409)
      assert.equal(execRevoked.json.errorCode, 'AUTH_REVOKED')

      // Owner revokes Steve's identity -> immediate 401 ACTOR_REVOKED
      const revActor = await signedPost(stack.runnerBaseUrl, '/v1/identities/revoke', stack.owner.credential, {
        actor: 'gemini-steve_4',
        reason: 'compromised_test',
      })
      assert.equal(revActor.status, 200)
      const afterRevoke = await signedPost(stack.runnerBaseUrl, '/v1/releases', stack.steve.credential, {
        ...stack.baseSpec,
        authorizationId: auth.json.authorizationId,
      })
      assert.equal(afterRevoke.status, 401)
      assert.equal(afterRevoke.json.errorCode, 'ACTOR_REVOKED')
    } finally {
      await stack.teardown()
    }
  })
})

test('negative rejections: self-approval, #129 bypass, stale SHA, failed/untrusted CI, wrong target, and #221 billing risk (#311)', async () => {
  // 1. Self-approval: PR author === approver ('astra-6-3')
  await withTempDir(async dir => {
    const stack = await buildIsolatedStack(dir, {
      pr: {
        state: 'open',
        merged: false,
        merge_commit_sha: INTEGRATION_SHA,
        draft: false,
        mergeable: true,
        user: { login: 'astra-6-3' },
        head: { sha: HEAD_SHA },
        base: { ref: 'main', sha: BASE_SHA },
      },
    })
    try {
      const res = await signedPost(stack.runnerBaseUrl, '/v1/authorizations', stack.sirena.credential, stack.baseSpec)
      assert.equal(res.status, 403)
      assert.equal(res.json.errorCode, 'SELF_APPROVAL')
    } finally {
      await stack.teardown()
    }
  })

  // 2. #129 Branch protection bypass actor detected -> BYPASS_DETECTED (zero mutations)
  await withTempDir(async dir => {
    const stack = await buildIsolatedStack(dir, {
      rulesets: [{ ...RULESET_MAIN_SPEC, bypass_actors: [{ actor_id: 1, actor_type: 'RepositoryRole' }] }],
    })
    try {
      const auth = await signedPost(stack.runnerBaseUrl, '/v1/authorizations', stack.sirena.credential, stack.baseSpec)
      assert.equal(auth.status, 201)
      const exec = await signedPost(stack.runnerBaseUrl, '/v1/releases', stack.steve.credential, {
        ...stack.baseSpec,
        authorizationId: auth.json.authorizationId,
      })
      assert.equal(exec.status, 409)
      assert.equal(exec.json.errorCode, 'BYPASS_DETECTED')
      assert.equal(stack.mock.state.workerUploads.length, 0)
      assert.equal(stack.mock.state.mergeCalls.length, 0)
    } finally {
      await stack.teardown()
    }
  })

  // 3. Stale head SHA & base drift after authorization -> STALE_SHA / BASE_DRIFT
  await withTempDir(async dir => {
    const stack = await buildIsolatedStack(dir)
    try {
      const auth = await signedPost(stack.runnerBaseUrl, '/v1/authorizations', stack.sirena.credential, stack.baseSpec)
      assert.equal(auth.status, 201)
      stack.mock.state.pr.head.sha = DRIFT_HEAD_SHA
      const execStale = await signedPost(stack.runnerBaseUrl, '/v1/releases', stack.steve.credential, {
        ...stack.baseSpec,
        authorizationId: auth.json.authorizationId,
      })
      assert.equal(execStale.status, 409)
      assert.equal(execStale.json.errorCode, 'STALE_SHA')

      stack.mock.state.pr.head.sha = HEAD_SHA
      stack.mock.state.branchHeadSha = DRIFT_BASE_SHA
      const execBaseDrift = await signedPost(stack.runnerBaseUrl, '/v1/releases', stack.steve.credential, {
        ...stack.baseSpec,
        authorizationId: auth.json.authorizationId,
      })
      assert.equal(execBaseDrift.status, 409)
      assert.equal(execBaseDrift.json.errorCode, 'BASE_DRIFT')
      assert.equal(stack.mock.state.workerUploads.length, 0)
    } finally {
      await stack.teardown()
    }
  })

  // 4. Failed or untrusted third-party CI check -> CI_FAILED (zero mutations)
  await withTempDir(async dir => {
    const stack = await buildIsolatedStack(dir, {
      checkRuns: [
        {
          id: 9001,
          name: 'main-tests',
          status: 'completed',
          conclusion: 'success',
          head_sha: INTEGRATION_SHA,
          app: { slug: 'untrusted-third-party-ci' },
          details_url: 'https://evil.example/runs/1',
        },
      ],
    })
    try {
      const auth = await signedPost(stack.runnerBaseUrl, '/v1/authorizations', stack.sirena.credential, stack.baseSpec)
      assert.equal(auth.status, 201)
      const exec = await signedPost(stack.runnerBaseUrl, '/v1/releases', stack.steve.credential, {
        ...stack.baseSpec,
        authorizationId: auth.json.authorizationId,
      })
      assert.equal(exec.status, 409)
      assert.equal(exec.json.errorCode, 'CI_FAILED')
      assert.equal(stack.mock.state.workerUploads.length, 0)
    } finally {
      await stack.teardown()
    }
  })

  // 5. Wrong target / tampered request binding -> BINDING_MISMATCH
  await withTempDir(async dir => {
    const stack = await buildIsolatedStack(dir)
    try {
      const auth = await signedPost(stack.runnerBaseUrl, '/v1/authorizations', stack.sirena.credential, stack.baseSpec)
      assert.equal(auth.status, 201)
      const exec = await signedPost(stack.runnerBaseUrl, '/v1/releases', stack.steve.credential, {
        ...stack.baseSpec,
        targetEnv: 'rblvnt-agents',
        authorizationId: auth.json.authorizationId,
      })
      assert.equal(exec.status, 409)
      assert.equal(exec.json.errorCode, 'BINDING_MISMATCH')
    } finally {
      await stack.teardown()
    }
  })

  // 6. #221 Billing risk: active cron or AI_BRIEF_ENABLED="true" or live logpush -> BILLING_GUARD_FAILED
  await withTempDir(async dir => {
    const unsafeWrangler = SAMPLE_WRANGLER_SAFE.replace('"crons": []', '"crons": ["30 */6 * * *"]')
    const stack = await buildIsolatedStack(dir, {
      repoFiles: {
        'rblvnt.agents/wrangler.jsonc': unsafeWrangler,
        'rblvnt.agents/worker.js': SAMPLE_MODULES_SAFE['worker.js'],
        'rblvnt.agents/lab-research-registry.js': SAMPLE_MODULES_SAFE['lab-research-registry.js'],
        'rblvnt.agents/lab-queue.js': SAMPLE_MODULES_SAFE['lab-queue.js'],
      },
    })
    try {
      const auth = await signedPost(stack.runnerBaseUrl, '/v1/authorizations', stack.sirena.credential, stack.baseSpec)
      assert.equal(auth.status, 201)
      const exec = await signedPost(stack.runnerBaseUrl, '/v1/releases', stack.steve.credential, {
        ...stack.baseSpec,
        authorizationId: auth.json.authorizationId,
      })
      assert.equal(exec.status, 409)
      assert.equal(exec.json.errorCode, 'BILLING_GUARD_FAILED')
      assert.equal(stack.mock.state.workerUploads.length, 0)
    } finally {
      await stack.teardown()
    }
  })
})

test('automated rollback & audit receipts: failed post-deploy smoke restores v41 Worker and opens clean revert PR (#311)', async () => {
  await withTempDir(async dir => {
    const stack = await buildIsolatedStack(dir, { smokeWorkerOk: false })
    try {
      const auth = await signedPost(stack.runnerBaseUrl, '/v1/authorizations', stack.sirena.credential, stack.baseSpec)
      assert.equal(auth.status, 201)
      const exec = await signedPost(stack.runnerBaseUrl, '/v1/releases', stack.steve.credential, {
        ...stack.baseSpec,
        authorizationId: auth.json.authorizationId,
      })
      assert.equal(exec.status, 200)
      assert.equal(exec.json.status, 'rolled_back')
      assert.equal(exec.json.rollback.ok, true)
      assert.equal(exec.json.rollback.actions.length, 2)
      assert.equal(exec.json.rollback.actions[0].restoredVersionId, PREV_WORKER_VERSION)
      assert.equal(exec.json.rollback.actions[1].revertCommitSha, REVERT_MERGE_SHA)

      // Both deploy + rollback occurred on Cloudflare, and revert PR merged cleanly with token revoked both times
      assert.equal(stack.mock.state.workerDeployments.length, 2)
      assert.equal(stack.mock.state.workerDeployments[1].versions[0].version_id, PREV_WORKER_VERSION)
      assert.equal(stack.mock.state.revertPrCalls.length, 1)
      assert.equal(stack.mock.state.mintedTokens.length, 2)
      assert.equal(stack.mock.state.revokedTokens.length, 2)
      assert.equal(stack.mock.state.labAuditPosts.length, 1)
      assert.match(stack.mock.state.labAuditPosts[0].args.note, /rolled_back/)
    } finally {
      await stack.teardown()
    }
  })

  // Mid-flight withdrawn GitHub approval after deploy_worker automatically rolls back Worker before merge_pr
  await withTempDir(async dir => {
    const stack = await buildIsolatedStack(dir, {
      onAfterWorkerDeploy: s => {
        s.reviews = [{ user: { login: 'astra-6-3' }, state: 'CHANGES_REQUESTED', commit_id: HEAD_SHA }]
      },
    })
    try {
      const auth = await signedPost(stack.runnerBaseUrl, '/v1/authorizations', stack.sirena.credential, stack.baseSpec)
      assert.equal(auth.status, 201)
      const exec = await signedPost(stack.runnerBaseUrl, '/v1/releases', stack.steve.credential, {
        ...stack.baseSpec,
        authorizationId: auth.json.authorizationId,
      })
      assert.equal(exec.status, 409)
      assert.equal(exec.json.errorCode, 'CHANGES_REQUESTED')
      assert.equal(exec.json.rollback.ok, true)
      assert.equal(exec.json.rollback.actions[0].restoredVersionId, PREV_WORKER_VERSION)
      assert.equal(stack.mock.state.mergeCalls.length, 0)
      assert.equal(stack.mock.state.labAuditPosts.length, 1)
      assert.match(stack.mock.state.labAuditPosts[0].args.note, /rejected_rolled_back/)
    } finally {
      await stack.teardown()
    }
  })
})

test('scoped credential broker rejects forbidden GitHub scopes, multi-repo tokens, and unbounded/broad Cloudflare tokens (#311)', async () => {
  // Real RS256 JWT has 3 base64url segments
  const jwt = createGitHubAppJwt({ appId: '987654', privateKeyPem: TEST_APP_PRIVATE_KEY_PEM })
  assert.equal(jwt.split('.').length, 3)

  await withTempDir(async dir => {
    const stack = await buildIsolatedStack(dir, {
      mintedTokenResponse: {
        expires_at: '2026-12-26T17:00:00Z',
        repository_selection: 'selected',
        repositories: [{ full_name: 'rebelventures/rblvnt' }],
        permissions: { contents: 'write', pull_requests: 'write', checks: 'read', metadata: 'read', workflows: 'write' },
      },
    })
    try {
      await assert.rejects(
        stack.broker.mintGitHubMergeToken({ repo: 'rebelventures/rblvnt', scope: 'repo_pr_merge_only' }),
        err => err.code === 'EXCESSIVE_PRIVILEGE' && /workflows/.test(err.message)
      )

      // Cloudflare token with forbidden billing scope fails closed
      stack.mock.state.cfTokenVerify = {
        success: true,
        result: { id: 'bad', status: 'active', expires_on: '2027-03-01T00:00:00Z', scopes: ['billing'] },
      }
      await assert.rejects(
        stack.broker.acquireCloudflareDeployToken({ workerName: 'rblvnt-agents', scope: 'worker_deploy_only' }),
        err => err.code === 'EXCESSIVE_PRIVILEGE' && /billing/.test(err.message)
      )

      // Cloudflare token without explicit expiration fails closed
      stack.mock.state.cfTokenVerify = {
        success: true,
        result: { id: 'unbounded', status: 'active', scopes: ['workers_scripts:edit'] },
      }
      await assert.rejects(
        stack.broker.acquireCloudflareDeployToken({ workerName: 'rblvnt-agents', scope: 'worker_deploy_only' }),
        err => err.code === 'CREDENTIAL_UNBOUNDED'
      )
    } finally {
      await stack.teardown()
    }
  })

  // Secret redactor removes tokens and sensitive fields recursively
  const redacted = redactSecrets({
    authorization: 'Bearer secret-token-value-123456789',
    note: 'leaked rblvnt_req_0123456789abcdef0123456789abcdef in logs',
  })
  assert.equal(redacted.authorization, '[REDACTED]')
  assert.match(redacted.note, /\[REDACTED_IDENTITY_TOKEN\]/)
})

test('#129 rulesets, 4-publisher data-branch migration specs, and Worker packaging verifier pass strict gates (#129, #221, #311)', () => {
  assert.deepEqual(validateRulesetSpec(RULESET_MAIN_SPEC, { expectedBranch: 'main', expectedCheck: 'main-tests' }), { ok: true, errors: [] })
  assert.deepEqual(validateRulesetSpec(RULESET_WORKER_SPEC, { expectedBranch: 'rblvnt.agents', expectedCheck: 'worker-tests' }), { ok: true, errors: [] })

  // Negative ruleset check: non-empty bypass_actors fails
  const badRuleset = validateRulesetSpec(
    { ...RULESET_MAIN_SPEC, bypass_actors: [{ actor_id: 99 }] },
    { expectedBranch: 'main', expectedCheck: 'main-tests' }
  )
  assert.equal(badRuleset.ok, false)

  // All 4 publisher migration workflows push solely to refs/heads/data AND pass #221 validateWorkflowYaml
  assert.equal(PUBLISHER_MIGRATION_SPECS.length, 4)
  for (const spec of PUBLISHER_MIGRATION_SPECS) {
    assert.deepEqual(validatePublisherMigrationSpec(spec), { ok: true, errors: [] })
    const wfResult = validateWorkflowYaml(spec.workflow, spec.migratedYaml)
    assert.equal(wfResult.jobs, 1)
    assert.equal(wfResult.crons, 1)
  }

  // Consumer reader map covers both Worker and site snapshots in Worker-first order
  assert.equal(CONSUMER_READER_MIGRATION_MAP.length, 2)
  assert.equal(OWNER_ACTIVATION_DECISIONS.length, 5)

  // Worker packaging & billing verifier passes safe 3-module bundle and rejects paid binding
  assert.equal(verifyWorkerPackagingAndBilling(SAMPLE_BUNDLE_SAFE).passed, true)
  assert.equal(
    verifyWorkerPackagingAndBilling({
      wranglerJsonc: SAMPLE_WRANGLER_SAFE.replace('"vars":', '"r2_buckets": [{"binding":"B"}], "vars":'),
      modules: SAMPLE_MODULES_SAFE,
    }).passed,
    false
  )
})
