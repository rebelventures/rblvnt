import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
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
  computeTrustedCodeManifest,
  validateTargetAndPlanBinding,
  TRUSTED_RUNNER_FILES,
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

const SCRIPTS_DIR = path.dirname(fileURLToPath(import.meta.url))
const HEAD_SHA = 'a1'.repeat(20)
const DRIFT_HEAD_SHA = 'b2'.repeat(20)
const BASE_SHA = 'c3'.repeat(20)
const DRIFT_BASE_SHA = 'd4'.repeat(20)
const INTEGRATION_SHA = 'e5'.repeat(20)
const MERGE_SHA = 'f6'.repeat(20)
const REVERT_COMMIT_SHA = '19'.repeat(20)
const REVERT_INTEGRATION_SHA = '27'.repeat(20)
const REVERT_MERGE_SHA = '28'.repeat(20)
const PINNED_RUNNER_COMMIT = '6e3ee9f9f5653e4a56cfd81dde6d6ef331def9d1'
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
 * Realistic loopback mock infrastructure matching actual GitHub REST API,
 * Cloudflare Workers API (no fake scopes on /verify, no fake deployed_sha on /versions),
 * real rblvnt.agents /healthz shape, and Lab Notes API.
 */
async function startMockExternalServices(overrides = {}) {
  const state = {
    pr: {
      number: 48,
      state: 'open',
      merged: false,
      merge_commit_sha: INTEGRATION_SHA,
      draft: false,
      mergeable: true,
      user: { login: 'geministeve' },
      head: { sha: HEAD_SHA },
      base: { ref: 'main', sha: BASE_SHA },
    },
    revertPr: null, // Populated on POST /pulls or pre-staged by test
    revertPrReviews: [],
    revertPrChecks: [],
    branchHeadSha: BASE_SHA,
    reviews: [{ user: { login: 'astra-6-3' }, state: 'APPROVED', commit_id: HEAD_SHA }],
    rulesets: [RULESET_MAIN_SPEC, RULESET_WORKER_SPEC],
    checkRunsBySha: {
      [HEAD_SHA]: [
        {
          id: 7001,
          name: 'main-tests',
          status: 'completed',
          conclusion: 'success',
          head_sha: HEAD_SHA,
          app: { slug: 'github-actions' },
          details_url: 'https://github.com/rebelventures/rblvnt/actions/runs/51990001/job/7001',
        },
        {
          id: 7002,
          name: 'worker-tests',
          status: 'completed',
          conclusion: 'success',
          head_sha: HEAD_SHA,
          app: { slug: 'github-actions' },
          details_url: 'https://github.com/rebelventures/rblvnt/actions/runs/51990002/job/7002',
        },
      ],
    },
    workflowRuns: {
      '51990001': {
        id: 51990001,
        repository: { full_name: 'rebelventures/rblvnt' },
        path: '.github/workflows/test.yml',
        event: 'pull_request',
        head_sha: HEAD_SHA,
        created_at: '2026-12-26T15:55:00Z',
        run_started_at: '2026-12-26T15:55:02Z',
        pull_requests: [], // Fork PRs often omit pull_requests -> verified via merge commit parents + base timestamp
      },
      '51990002': {
        id: 51990002,
        repository: { full_name: 'rebelventures/rblvnt' },
        path: '.github/workflows/test.yml',
        event: 'pull_request',
        head_sha: HEAD_SHA,
        created_at: '2026-12-26T15:55:00Z',
        run_started_at: '2026-12-26T15:55:02Z',
        pull_requests: [{ head: { sha: HEAD_SHA }, base: { sha: BASE_SHA } }],
      },
      '51990099': {
        id: 51990099,
        repository: { full_name: 'rebelventures/rblvnt' },
        path: '.github/workflows/test.yml',
        event: 'pull_request',
        head_sha: REVERT_COMMIT_SHA,
        created_at: '2026-12-26T16:05:00Z',
        run_started_at: '2026-12-26T16:05:02Z',
        pull_requests: [],
      },
    },
    commits: {
      [INTEGRATION_SHA]: {
        sha: INTEGRATION_SHA,
        tree: { sha: '77'.repeat(20) },
        parents: [{ sha: BASE_SHA }, { sha: HEAD_SHA }],
      },
      [BASE_SHA]: {
        sha: BASE_SHA,
        tree: { sha: '88'.repeat(20) },
        parents: [],
        committer: { date: '2026-12-26T15:50:00Z' },
      },
      [MERGE_SHA]: {
        sha: MERGE_SHA,
        tree: { sha: '99'.repeat(20) },
        parents: [{ sha: BASE_SHA }, { sha: HEAD_SHA }],
        committer: { date: '2026-12-26T16:00:00Z' },
      },
      [REVERT_INTEGRATION_SHA]: {
        sha: REVERT_INTEGRATION_SHA,
        tree: { sha: '88'.repeat(20) },
        parents: [{ sha: MERGE_SHA }, { sha: REVERT_COMMIT_SHA }],
      },
    },
    repoFiles: {
      'rblvnt.agents/wrangler.jsonc': SAMPLE_WRANGLER_SAFE,
      'rblvnt.agents/worker.js': SAMPLE_MODULES_SAFE['worker.js'],
      'rblvnt.agents/lab-research-registry.js': SAMPLE_MODULES_SAFE['lab-research-registry.js'],
      'rblvnt.agents/lab-queue.js': SAMPLE_MODULES_SAFE['lab-queue.js'],
    },
    pagesDeployments: [{ id: 8801, environment: 'github-pages', sha: MERGE_SHA }],
    pagesDeploymentStatuses: { '8801': [{ state: 'success' }] },
    pagesBuild: { status: 'built', commit: MERGE_SHA },
    mintedTokenResponse: null,
    // Real Cloudflare /user/tokens/verify payload (NO scopes array!)
    cfTokenVerify: {
      success: true,
      result: {
        id: 'cf-tok-deploy-test',
        status: 'active',
        not_before: '2026-12-01T00:00:00Z',
        expires_on: '2027-02-15T00:00:00Z',
      },
    },
    // Real negative-capability probe statuses (all MUST be 403 for least-privilege deploy token)
    cfProbeStatus: {
      billing: 403,
      dns_zones: 403,
      d1_admin: 403,
      account_tokens: 403,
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
    workerHealthzStatus: 200,
    workerHealthzSha: HEAD_SHA,
    smokeMcpOk: true,
    smokePagesOk: true,
    onAfterWorkerDeploy: null,
    onBeforeMerge: null,
    mintedTokens: [],
    revokedTokens: [],
    cfProbeCalls: [],
    workerUploads: [],
    workerDeployments: [],
    mergeCalls: [],
    revertPrCalls: [],
    revertMergeCalls: [],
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
    if (m === 'GET' && p === '/gh/repos/rebelventures/rblvnt/pulls') {
      const headParam = u.searchParams.get('head') || ''
      if (state.revertPr && headParam.includes(state.revertPr.head.ref)) {
        return send(200, [state.revertPr])
      }
      return send(200, [])
    }
    if (m === 'GET' && p === '/gh/repos/rebelventures/rblvnt/pulls/48') {
      return send(200, state.pr)
    }
    if (m === 'GET' && p === '/gh/repos/rebelventures/rblvnt/pulls/99') {
      return state.revertPr ? send(200, state.revertPr) : send(404, { message: 'Not Found' })
    }
    if (m === 'GET' && p.startsWith('/gh/repos/rebelventures/rblvnt/git/ref/heads/')) {
      return send(200, { object: { sha: state.branchHeadSha } })
    }
    if (m === 'GET' && p === '/gh/repos/rebelventures/rblvnt/pulls/48/reviews') {
      return send(200, state.reviews)
    }
    if (m === 'GET' && p === '/gh/repos/rebelventures/rblvnt/pulls/99/reviews') {
      return send(200, state.revertPrReviews)
    }
    if (m === 'GET' && p === '/gh/repos/rebelventures/rblvnt/rulesets') {
      return send(200, state.rulesets)
    }
    if (m === 'GET' && p.match(/^\/gh\/repos\/rebelventures\/rblvnt\/commits\/[^/]+\/check-runs$/)) {
      const sha = p.split('/')[6]
      if (sha === REVERT_COMMIT_SHA) return send(200, { check_runs: state.revertPrChecks })
      return send(200, { check_runs: state.checkRunsBySha[sha] || [] })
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
      if (typeof state.onBeforeMerge === 'function') state.onBeforeMerge(state)
      const body = JSON.parse(raw || '{}')
      state.mergeCalls.push(body)
      state.pr = { ...state.pr, state: 'closed', merged: true, merge_commit_sha: MERGE_SHA }
      state.branchHeadSha = MERGE_SHA
      return send(200, { merged: true, sha: MERGE_SHA })
    }
    if (m === 'GET' && p === '/gh/repos/rebelventures/rblvnt/deployments') {
      return send(200, state.pagesDeployments)
    }
    if (m === 'GET' && p.match(/^\/gh\/repos\/rebelventures\/rblvnt\/deployments\/[^/]+\/statuses$/)) {
      const depId = p.split('/')[6]
      return send(200, state.pagesDeploymentStatuses[depId] || [])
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
      state.revertPr = {
        number: 99,
        state: 'open',
        merged: false,
        draft: false,
        mergeable: true,
        merge_commit_sha: REVERT_INTEGRATION_SHA,
        user: { login: 'rblvnt-release-app[bot]' },
        head: { ref: body.head, sha: REVERT_COMMIT_SHA },
        base: { ref: body.base, sha: MERGE_SHA },
      }
      return send(201, state.revertPr)
    }
    if (m === 'PUT' && p === '/gh/repos/rebelventures/rblvnt/pulls/99/merge') {
      state.revertMergeCalls.push(JSON.parse(raw || '{}'))
      return send(200, { merged: true, sha: REVERT_MERGE_SHA })
    }

    // --- Cloudflare Mock Routes (REAL API shapes) ---
    if (m === 'GET' && p === '/cf/user/tokens/verify') {
      return send(200, state.cfTokenVerify)
    }
    if (m === 'GET' && p === '/cf/accounts/acct-test-001/billing/profile') {
      state.cfProbeCalls.push('billing')
      return send(state.cfProbeStatus.billing, { success: state.cfProbeStatus.billing === 200 })
    }
    if (m === 'GET' && p === '/cf/zones') {
      state.cfProbeCalls.push('dns_zones')
      return send(state.cfProbeStatus.dns_zones, { success: state.cfProbeStatus.dns_zones === 200 })
    }
    if (m === 'GET' && p === '/cf/accounts/acct-test-001/d1/database') {
      state.cfProbeCalls.push('d1_admin')
      return send(state.cfProbeStatus.d1_admin, { success: state.cfProbeStatus.d1_admin === 200 })
    }
    if (m === 'GET' && p === '/cf/accounts/acct-test-001/tokens') {
      state.cfProbeCalls.push('account_tokens')
      return send(state.cfProbeStatus.account_tokens, { success: state.cfProbeStatus.account_tokens === 200 })
    }
    if (m === 'GET' && p === '/cf/accounts/acct-test-001/workers/scripts/rblvnt-agents/settings') {
      return send(200, state.cfSettings)
    }
    if (m === 'POST' && p === '/cf/accounts/acct-test-001/workers/scripts/rblvnt-agents/versions') {
      state.workerUploads.push({ contentType: req.headers['content-type'], bodyLen: raw.length, raw })
      // Real Cloudflare /versions response: id + number + metadata, NO deployed_sha field!
      return send(200, {
        success: true,
        result: { id: NEW_WORKER_VERSION, number: 42, metadata: { has_preview: false } },
      })
    }
    if (m === 'POST' && p === '/cf/accounts/acct-test-001/workers/scripts/rblvnt-agents/deployments') {
      const body = JSON.parse(raw || '{}')
      state.workerDeployments.push(body)
      const vid = body.versions?.[0]?.version_id
      if (vid === NEW_WORKER_VERSION && typeof state.onAfterWorkerDeploy === 'function') {
        state.onAfterWorkerDeploy(state)
      }
      // Real Cloudflare /deployments response: strategy + versions[], NO deployed_sha field!
      return send(200, {
        success: true,
        result: {
          id: `dep_${randomUUID().slice(0, 8)}`,
          strategy: body.strategy,
          versions: body.versions,
        },
      })
    }

    // --- Real rblvnt.agents /healthz, /mcp, /lab + Pages Mock Routes ---
    if (m === 'GET' && p === '/worker/healthz') {
      if (state.workerHealthzStatus !== 200) return send(state.workerHealthzStatus, { error: 'unhealthy' })
      // Exact rblvnt.agents/worker.js handle() response contract
      return send(200, {
        service: 'rblvnt.agents',
        version: '1.3.4',
        status: 'ok',
        ...(state.workerHealthzSha ? { gitSha: state.workerHealthzSha } : {}),
      })
    }
    if (m === 'POST' && p === '/worker/mcp') {
      if (!state.smokeMcpOk) return send(503, { error: 'mcp_unavailable' })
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
  return { status: res.status, json: await res.json() }
}

async function buildIsolatedStack(dir, mockOverrides = {}, runnerEnvOverrides = {}, opts = {}) {
  const mock = await startMockExternalServices(mockOverrides)
  const dbPath = path.join(dir, 'release-runner.sqlite')
  const { trustedRoot, trustedScripts, manifest } = stagePinnedTrustedRoot(dir)
  const fixedNow = '2026-12-26T16:00:00.000Z'

  const identityStore = new ReleaseIdentityStore(dbPath)
  const sirena = identityStore.provisionIdentity({ actor: 'astra-6-3', role: 'approver', ttlDays: 30, nowIso: fixedNow })
  const steve = identityStore.provisionIdentity({ actor: 'gemini-steve_4', role: 'requestor', ttlDays: 30, nowIso: fixedNow })
  const owner = identityStore.provisionIdentity({ actor: 'sergio-owner', role: 'owner', ttlDays: 30, nowIso: fixedNow })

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

  // Uses real GitHub Contents API bundle fetching pinned to exact headSha (no static local bundle!)
  const cloudflare = new CloudflareReleaseAdapter({
    apiBase: `${mock.baseUrl}/cf`,
    workerOrigin: `${mock.baseUrl}/worker`,
    credentialBroker: broker,
    githubAdapter: github,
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
    RELEASE_TRUSTED_COMMIT_SHA: PINNED_RUNNER_COMMIT,
    RELEASE_TRUSTED_MANIFEST_SHA256: manifest.manifestSha256,
    ...runnerEnvOverrides,
  }

  const runner = createReleaseRunnerServer({
    env,
    codeRoot: env.RELEASE_TRUSTED_CODE_ROOT,
    loadedScriptsDir: opts.loadedScriptsDir || trustedScripts,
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
    autoRenewLease: opts.autoRenewLease ?? true,
    now: opts.now || (() => fixedNow),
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
    trustedScripts,
    manifest,
    fixedNow,
    identityStore,
    sirena,
    steve,
    owner,
    broker,
    github,
    cloudflare,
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

test('cryptographic trusted code pin & runtime isolation: enforces real loaded directory, SHA-256 manifest, and NODE_OPTIONS guard (#311)', async () => {
  assert.equal(RELEASE_RUNNER_DEFAULT_ENABLED, false)

  await withTempDir(async dir => {
    const { trustedRoot, trustedScripts, manifest } = stagePinnedTrustedRoot(dir)

    // 1. Disabled by default
    const stackDisabled = await buildIsolatedStack(dir, {}, { RELEASE_DISPATCHER_ENABLED: 'false' })
    try {
      const health = await fetch(`${stackDisabled.runnerBaseUrl}/healthz`).then(r => r.json())
      assert.equal(health.ok, true)
      assert.equal(health.enabled, false)
      assert.equal(health.status, 'DISPATCHER_DISABLED')
      const res = await signedPost(stackDisabled.runnerBaseUrl, '/v1/authorizations', stackDisabled.sirena.credential, stackDisabled.baseSpec)
      assert.equal(res.status, 503)
      assert.equal(res.json.errorCode, 'DISPATCHER_DISABLED')
    } finally {
      await stackDisabled.teardown()
    }

    // 2. Missing cryptographic manifest pin fails closed
    assert.throws(
      () => assertTrustedRunnerEnvironment({
        env: { RELEASE_DISPATCHER_ENABLED: 'true', RELEASE_TRUSTED_RUNNER: 'true' },
        codeRoot: trustedRoot,
        loadedScriptsDir: trustedScripts,
      }),
      err => err.code === 'CODE_PIN_MISSING'
    )

    // 3. NODE_OPTIONS preload injection fails closed
    assert.throws(
      () => assertTrustedRunnerEnvironment({
        env: {
          RELEASE_DISPATCHER_ENABLED: 'true',
          RELEASE_TRUSTED_RUNNER: 'true',
          RELEASE_TRUSTED_COMMIT_SHA: PINNED_RUNNER_COMMIT,
          RELEASE_TRUSTED_MANIFEST_SHA256: manifest.manifestSha256,
          NODE_OPTIONS: '--import ./malicious-hook.mjs',
        },
        codeRoot: trustedRoot,
        loadedScriptsDir: trustedScripts,
      }),
      err => err.code === 'UNTRUSTED_RUNTIME_INJECTION'
    )

    // 4. Actual loaded module directory outside codeRoot fails closed (cannot spoof codeRoot string!)
    const fakeEmptyRoot = path.join(dir, 'fake-empty-root')
    fs.mkdirSync(fakeEmptyRoot, { recursive: true })
    assert.throws(
      () => assertTrustedRunnerEnvironment({
        env: {
          RELEASE_DISPATCHER_ENABLED: 'true',
          RELEASE_TRUSTED_RUNNER: 'true',
          RELEASE_TRUSTED_COMMIT_SHA: PINNED_RUNNER_COMMIT,
          RELEASE_TRUSTED_MANIFEST_SHA256: manifest.manifestSha256,
        },
        codeRoot: fakeEmptyRoot,
        loadedScriptsDir: trustedScripts,
      }),
      err => err.code === 'UNTRUSTED_CODE_ROOT'
    )

    // 5. Running from inside GITHUB_WORKSPACE or pull_request fails closed
    assert.throws(
      () => assertTrustedRunnerEnvironment({
        env: {
          RELEASE_DISPATCHER_ENABLED: 'true',
          RELEASE_TRUSTED_RUNNER: 'true',
          RELEASE_TRUSTED_COMMIT_SHA: PINNED_RUNNER_COMMIT,
          RELEASE_TRUSTED_MANIFEST_SHA256: manifest.manifestSha256,
          GITHUB_WORKSPACE: trustedRoot,
        },
        codeRoot: trustedRoot,
        loadedScriptsDir: trustedScripts,
      }),
      err => err.code === 'UNTRUSTED_CODE_ROOT'
    )

    // 6. 1-byte tamper in pinned trusted runner file immediately triggers CODE_PIN_MISMATCH
    fs.appendFileSync(path.join(trustedScripts, 'release-runner.mjs'), '\n// tampered\n')
    assert.throws(
      () => assertTrustedRunnerEnvironment({
        env: {
          RELEASE_DISPATCHER_ENABLED: 'true',
          RELEASE_TRUSTED_RUNNER: 'true',
          RELEASE_TRUSTED_COMMIT_SHA: PINNED_RUNNER_COMMIT,
          RELEASE_TRUSTED_MANIFEST_SHA256: manifest.manifestSha256,
        },
        codeRoot: trustedRoot,
        loadedScriptsDir: trustedScripts,
      }),
      err => err.code === 'CODE_PIN_MISMATCH'
    )
  })
})

test('isolated end-to-end SUCCESS with realistic GitHub/Cloudflare/Worker contracts & post-restart replay guard (#311)', async () => {
  await withTempDir(async dir => {
    const stack = await buildIsolatedStack(dir)
    try {
      const health = await fetch(`${stack.runnerBaseUrl}/healthz`).then(r => r.json())
      assert.equal(health.enabled, true)
      assert.equal(health.durableState, true)
      assert.equal(health.codePin.commitSha, PINNED_RUNNER_COMMIT)
      assert.equal(health.codePin.manifestSha256, stack.manifest.manifestSha256)

      const authRes = await signedPost(stack.runnerBaseUrl, '/v1/authorizations', stack.sirena.credential, stack.baseSpec)
      assert.equal(authRes.status, 201)

      const execRes = await signedPost(stack.runnerBaseUrl, '/v1/releases', stack.steve.credential, {
        ...stack.baseSpec,
        authorizationId: authRes.json.authorizationId,
      })
      assert.equal(execRes.status, 200)
      assert.equal(execRes.json.status, 'succeeded')
      assert.equal(execRes.json.workerVersionId, NEW_WORKER_VERSION)
      assert.equal(execRes.json.mergeSha, MERGE_SHA)
      assert.equal(execRes.json.deployedSha, MERGE_SHA)

      // Real Cloudflare negative-capability probes executed (Billing, DNS, D1, Account Tokens)
      assert.deepEqual(
        [...new Set(stack.mock.state.cfProbeCalls)].sort(),
        ['account_tokens', 'billing', 'd1_admin', 'dns_zones']
      )

      // Worker uploaded all 3 modules fetched from pinned headSha with keep_bindings & AI_BRIEF_ENABLED=false
      assert.equal(stack.mock.state.workerUploads.length, 1)
      const uploadRaw = stack.mock.state.workerUploads[0].raw
      assert.match(uploadRaw, /lab-research-registry\.js/)
      assert.match(uploadRaw, /lab-queue\.js/)
      assert.match(uploadRaw, /keep_bindings/)
      assert.match(uploadRaw, /"AI_BRIEF_ENABLED","text":"false"/)

      // Short-lived GitHub merge token minted strictly for rebelventures/rblvnt and immediately revoked
      assert.equal(stack.mock.state.mintedTokens.length, 1)
      assert.deepEqual(stack.mock.state.mintedTokens[0].body.repositories, ['rblvnt'])
      assert.equal(stack.mock.state.revokedTokens.length, 1)

      // Immutable Lab Notes audit receipt posted with zero leaked secrets
      assert.equal(stack.mock.state.labAuditPosts.length, 1)
      const auditText = JSON.stringify(stack.mock.state.labAuditPosts[0])
      assert.ok(!auditText.includes(stack.sirena.credential))
      assert.ok(!auditText.includes(stack.steve.credential))
      assert.ok(!auditText.includes('cf-test-deploy-token'))
      assert.ok(!auditText.includes('acct-test-001'))

      // Restart runner against same SQLite DB -> replay still rejected (AUTH_REPLAY)
      await stack.runner.closeAll()
      const restarted = createReleaseRunnerServer({
        env: {
          RELEASE_DISPATCHER_ENABLED: 'true',
          RELEASE_TRUSTED_RUNNER: 'true',
          RELEASE_TRUSTED_CODE_ROOT: stack.trustedRoot,
          RELEASE_TRUSTED_COMMIT_SHA: PINNED_RUNNER_COMMIT,
          RELEASE_TRUSTED_MANIFEST_SHA256: stack.manifest.manifestSha256,
        },
        codeRoot: stack.trustedRoot,
        loadedScriptsDir: stack.trustedScripts,
        bindHost: '127.0.0.1',
        dbPath: stack.dbPath,
        identityStore: stack.identityStore,
        github: stack.github,
        cloudflare: stack.cloudflare,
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

test('verified effective token scope & TTL: rejects over-privileged Cloudflare capabilities, long TTLs, and extra GitHub permissions (#311)', async () => {
  const jwt = createGitHubAppJwt({ appId: '987654', privateKeyPem: TEST_APP_PRIVATE_KEY_PEM })
  assert.equal(jwt.split('.').length, 3)

  // 1. Cloudflare effective-scope negative probes: ANY forbidden surface returning HTTP 200 fails closed
  for (const forbiddenCap of ['billing', 'dns_zones', 'd1_admin', 'account_tokens']) {
    await withTempDir(async dir => {
      const stack = await buildIsolatedStack(dir, {
        cfProbeStatus: { billing: 403, dns_zones: 403, d1_admin: 403, account_tokens: 403, [forbiddenCap]: 200 },
      })
      try {
        await assert.rejects(
          stack.broker.acquireCloudflareDeployToken({ workerName: 'rblvnt-agents', scope: 'worker_deploy_only' }),
          err => err.code === 'EXCESSIVE_PRIVILEGE' && err.message.includes(forbiddenCap)
        )
      } finally {
        await stack.teardown()
      }
    })
  }

  // 2. Cloudflare token exceeding 90-day max TTL fails closed (CREDENTIAL_TTL_EXCEEDED)
  await withTempDir(async dir => {
    const stack = await buildIsolatedStack(dir, {
      cfTokenVerify: {
        success: true,
        result: { id: 'long-lived', status: 'active', expires_on: '2028-12-26T00:00:00Z' },
      },
    })
    try {
      await assert.rejects(
        stack.broker.acquireCloudflareDeployToken({ workerName: 'rblvnt-agents', scope: 'worker_deploy_only' }),
        err => err.code === 'CREDENTIAL_TTL_EXCEEDED'
      )
    } finally {
      await stack.teardown()
    }
  })

  // 3. GitHub token with extra unallowlisted permission key OR TTL > 65m fails closed
  await withTempDir(async dir => {
    const stack = await buildIsolatedStack(dir, {
      mintedTokenResponse: {
        expires_at: '2026-12-26T17:00:00Z',
        repository_selection: 'selected',
        repositories: [{ full_name: 'rebelventures/rblvnt' }],
        permissions: { contents: 'write', pull_requests: 'write', checks: 'read', metadata: 'read', packages: 'read' },
      },
    })
    try {
      await assert.rejects(
        stack.broker.mintGitHubMergeToken({ repo: 'rebelventures/rblvnt', scope: 'repo_pr_merge_only' }),
        err => err.code === 'EXCESSIVE_PRIVILEGE' && /packages/.test(err.message)
      )

      stack.mock.state.mintedTokenResponse = {
        expires_at: '2026-12-26T22:00:00Z', // 6 hours > 65m limit
        repository_selection: 'selected',
        repositories: [{ full_name: 'rebelventures/rblvnt' }],
        permissions: { contents: 'write', pull_requests: 'write', checks: 'read', metadata: 'read' },
      }
      await assert.rejects(
        stack.broker.mintGitHubMergeToken({ repo: 'rebelventures/rblvnt', scope: 'repo_pr_merge_only' }),
        err => err.code === 'CREDENTIAL_TTL_EXCEEDED'
      )
    } finally {
      await stack.teardown()
    }
  })

  const redacted = redactSecrets({
    authorization: 'Bearer secret-token-value-123456789',
    note: 'leaked rblvnt_req_0123456789abcdef0123456789abcdef in logs',
  })
  assert.equal(redacted.authorization, '[REDACTED]')
  assert.match(redacted.note, /\[REDACTED_IDENTITY_TOKEN\]/)
})

test('provider-contract & target/lease enforcement: blocks stale-base CI, missing /healthz SHA, target/plan mismatch, and expired fence at provider calls (#311)', async () => {
  // 1. Target/plan cross-contamination rejected before authorization
  assert.throws(
    () => validateTargetAndPlanBinding({
      repo: 'rebelventures/rblvnt',
      baseBranch: 'main',
      targetEnv: 'rblvnt-pages',
      orderedPlan: [{ action: 'deploy_worker', target: 'rblvnt-agents' }],
      rollbackPlan: [{ action: 'revert_pr', target: 'rebelventures/rblvnt', previousVersionOrSha: BASE_SHA }],
    }),
    err => err.code === 'TARGET_PLAN_MISMATCH'
  )
  assert.throws(
    () => validateTargetAndPlanBinding({
      repo: 'rebelventures/rblvnt',
      baseBranch: 'main',
      targetEnv: 'rblvnt-agents',
      orderedPlan: [{ action: 'verify_pages', target: 'rblvnt.com' }],
      rollbackPlan: [{ action: 'rollback_worker', target: 'rblvnt-agents', previousVersionOrSha: PREV_WORKER_VERSION }],
    }),
    err => err.code === 'TARGET_PLAN_MISMATCH'
  )

  // 2. Stale CI run whose created_at predates base commit timestamp -> CI_INTEGRATION_MISMATCH
  await withTempDir(async dir => {
    const stack = await buildIsolatedStack(dir, {
      workflowRuns: {
        '51990001': {
          id: 51990001,
          repository: { full_name: 'rebelventures/rblvnt' },
          path: '.github/workflows/test.yml',
          event: 'pull_request',
          head_sha: HEAD_SHA,
          created_at: '2026-12-26T15:00:00Z', // Predates BASE_SHA committer.date 15:50:00Z!
          run_started_at: '2026-12-26T15:00:02Z',
          pull_requests: [],
        },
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
      assert.equal(exec.json.errorCode, 'CI_INTEGRATION_MISMATCH')
      assert.equal(stack.mock.state.workerUploads.length, 0)
    } finally {
      await stack.teardown()
    }
  })

  // 3. Real Worker /healthz missing gitSha fails closed with MISSING_RECEIPT (no fallback to headSha!)
  await withTempDir(async dir => {
    const stack = await buildIsolatedStack(dir, { workerHealthzSha: '' })
    try {
      const auth = await signedPost(stack.runnerBaseUrl, '/v1/authorizations', stack.sirena.credential, stack.baseSpec)
      assert.equal(auth.status, 201)
      const exec = await signedPost(stack.runnerBaseUrl, '/v1/releases', stack.steve.credential, {
        ...stack.baseSpec,
        authorizationId: auth.json.authorizationId,
      })
      assert.equal(exec.status, 500)
      assert.equal(exec.json.errorCode, 'MISSING_RECEIPT')
      assert.equal(stack.mock.state.mergeCalls.length, 0)
    } finally {
      await stack.teardown()
    }
  })

  // 4. Provider-boundary lease/fence enforcement: calling deployWorker or mergePullRequest with expired/unheld fenceToken sends ZERO HTTP mutations
  await withTempDir(async dir => {
    const stack = await buildIsolatedStack(dir)
    try {
      await assert.rejects(
        stack.cloudflare.deployWorker({
          workerName: 'rblvnt-agents',
          headSha: HEAD_SHA,
          baseSha: BASE_SHA,
          integrationSha: INTEGRATION_SHA,
          artifactDigest: SAMPLE_ARTIFACT_DIGEST,
          fenceToken: 999, // Not held in SQLite!
          scope: 'worker_deploy_only',
        }),
        err => err.code === 'LOCK_LEASE_EXPIRED'
      )
      assert.equal(stack.mock.state.workerUploads.length, 0)
      assert.equal(stack.mock.state.workerDeployments.length, 0)

      await assert.rejects(
        stack.github.mergePullRequest({
          repo: 'rebelventures/rblvnt',
          prNumber: 48,
          expectedHeadSha: HEAD_SHA,
          expectedBaseSha: BASE_SHA,
          expectedIntegrationSha: INTEGRATION_SHA,
          fenceToken: 999, // Not held in SQLite!
          scope: 'repo_pr_merge_only',
        }),
        err => err.code === 'LOCK_LEASE_EXPIRED'
      )
      assert.equal(stack.mock.state.mintedTokens.length, 0)
      assert.equal(stack.mock.state.mergeCalls.length, 0)
    } finally {
      await stack.teardown()
    }
  })
})

test('#129 review/CI-compliant rollback: opens revert PR without bypass when unreviewed, and merges cleanly once independently reviewed + CI-green (#311)', async () => {
  // Path A: Immediate post-smoke failure under zero-bypass #129 -> Worker rolls back to v41,
  // clean revert PR #99 is opened, ZERO bypass merge is attempted, and Lab records ROLLBACK_PENDING_REVIEW_AND_CI.
  await withTempDir(async dir => {
    const stack = await buildIsolatedStack(dir, { smokeMcpOk: false })
    try {
      const auth = await signedPost(stack.runnerBaseUrl, '/v1/authorizations', stack.sirena.credential, stack.baseSpec)
      assert.equal(auth.status, 201)
      const exec = await signedPost(stack.runnerBaseUrl, '/v1/releases', stack.steve.credential, {
        ...stack.baseSpec,
        authorizationId: auth.json.authorizationId,
      })
      assert.equal(exec.status, 409)
      assert.equal(exec.json.errorCode, 'ROLLBACK_FAILED')
      assert.equal(exec.json.requiresManualIntervention, true)
      assert.equal(exec.json.rollback.abortedReason, 'ROLLBACK_PENDING_REVIEW_AND_CI')
      // Step 1 rollback (Cloudflare Worker v41) completed cleanly
      assert.equal(exec.json.rollback.actions[0].ok, true)
      assert.equal(exec.json.rollback.actions[0].restoredVersionId, PREV_WORKER_VERSION)
      // Step 2 rollback (GitHub revert PR #99) opened WITHOUT attempting an illegal bypass merge!
      assert.equal(exec.json.rollback.actions[1].ok, false)
      assert.equal(exec.json.rollback.actions[1].errorCode, 'ROLLBACK_PENDING_REVIEW_AND_CI')
      assert.match(exec.json.rollback.actions[1].error, /PR #99/)
      assert.equal(stack.mock.state.revertPrCalls.length, 1)
      assert.equal(stack.mock.state.revertMergeCalls.length, 0, 'Must NEVER attempt bypass merge on unreviewed/untested revert PR')
      assert.equal(stack.mock.state.mintedTokens.length, 2)
      assert.equal(stack.mock.state.revokedTokens.length, 2)
      assert.equal(stack.mock.state.labAuditPosts.length, 1)
      assert.match(stack.mock.state.labAuditPosts[0].args.note, /ROLLBACK_PENDING_REVIEW_AND_CI/)
    } finally {
      await stack.teardown()
    }
  })

  // Path B: Independently reviewed (astra-6-3) + passing trusted main-tests revert PR #99 merges cleanly!
  await withTempDir(async dir => {
    const stack = await buildIsolatedStack(dir, {
      smokeMcpOk: false,
      revertPrReviews: [{ user: { login: 'astra-6-3' }, state: 'APPROVED', commit_id: REVERT_COMMIT_SHA }],
      revertPrChecks: [
        {
          id: 7099,
          name: 'main-tests',
          status: 'completed',
          conclusion: 'success',
          head_sha: REVERT_COMMIT_SHA,
          app: { slug: 'github-actions' },
          details_url: 'https://github.com/rebelventures/rblvnt/actions/runs/51990099/job/7099',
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
      assert.equal(exec.status, 200)
      assert.equal(exec.json.status, 'rolled_back')
      assert.equal(exec.json.rollback.ok, true)
      assert.equal(exec.json.rollback.actions[0].restoredVersionId, PREV_WORKER_VERSION)
      assert.equal(exec.json.rollback.actions[1].revertCommitSha, REVERT_MERGE_SHA)
      assert.equal(stack.mock.state.revertMergeCalls.length, 1)
      assert.equal(stack.mock.state.mintedTokens.length, 3)
      assert.equal(stack.mock.state.revokedTokens.length, 3)
      assert.equal(stack.mock.state.labAuditPosts.length, 1)
      assert.match(stack.mock.state.labAuditPosts[0].args.note, /rolled_back/)
    } finally {
      await stack.teardown()
    }
  })

  // Path C: Mid-flight withdrawn GitHub approval after deploy_worker automatically rolls back Worker before merge_pr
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
    } finally {
      await stack.teardown()
    }
  })
})

test('separate identities, negative rejections (self-approval, bypass, stale SHA, untrusted CI, wrong target, #221 billing) (#311)', async () => {
  // Separate identities, cross-role, HMAC tamper, nonce replay, revocation
  await withTempDir(async dir => {
    const stack = await buildIsolatedStack(dir)
    try {
      const steveAuth = await signedPost(stack.runnerBaseUrl, '/v1/authorizations', stack.steve.credential, stack.baseSpec)
      assert.equal(steveAuth.status, 403)
      assert.equal(steveAuth.json.errorCode, 'FORBIDDEN_ROLE')

      const auth = await signedPost(stack.runnerBaseUrl, '/v1/authorizations', stack.sirena.credential, stack.baseSpec)
      assert.equal(auth.status, 201)

      const sirenaExec = await signedPost(stack.runnerBaseUrl, '/v1/releases', stack.sirena.credential, {
        ...stack.baseSpec,
        authorizationId: auth.json.authorizationId,
      })
      assert.equal(sirenaExec.status, 403)
      assert.equal(sirenaExec.json.errorCode, 'FORBIDDEN_ROLE')

      const fixedNonce = 'nonce-replay-guard-123456'
      const rev1 = await signedPost(stack.runnerBaseUrl, `/v1/authorizations/${auth.json.authorizationId}/revoke`, stack.sirena.credential, { reason: 'withdrawn' }, stack.fixedNow, fixedNonce)
      assert.equal(rev1.status, 200)
      const revReplay = await signedPost(stack.runnerBaseUrl, `/v1/authorizations/${auth.json.authorizationId}/revoke`, stack.sirena.credential, { reason: 'withdrawn' }, stack.fixedNow, fixedNonce)
      assert.equal(revReplay.status, 401)
      assert.equal(revReplay.json.errorCode, 'NONCE_REPLAY')

      const execRevoked = await signedPost(stack.runnerBaseUrl, '/v1/releases', stack.steve.credential, {
        ...stack.baseSpec,
        authorizationId: auth.json.authorizationId,
      })
      assert.equal(execRevoked.status, 409)
      assert.equal(execRevoked.json.errorCode, 'AUTH_REVOKED')

      const revActor = await signedPost(stack.runnerBaseUrl, '/v1/identities/revoke', stack.owner.credential, { actor: 'gemini-steve_4', reason: 'test' })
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

  // Self-approval rejected
  await withTempDir(async dir => {
    const stack = await buildIsolatedStack(dir, {
      pr: {
        number: 48,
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

  // #129 bypass actor rejected
  await withTempDir(async dir => {
    const stack = await buildIsolatedStack(dir, {
      rulesets: [{ ...RULESET_MAIN_SPEC, bypass_actors: [{ actor_id: 1, actor_type: 'RepositoryRole' }] }],
    })
    try {
      const auth = await signedPost(stack.runnerBaseUrl, '/v1/authorizations', stack.sirena.credential, stack.baseSpec)
      const exec = await signedPost(stack.runnerBaseUrl, '/v1/releases', stack.steve.credential, {
        ...stack.baseSpec,
        authorizationId: auth.json.authorizationId,
      })
      assert.equal(exec.status, 409)
      assert.equal(exec.json.errorCode, 'BYPASS_DETECTED')
      assert.equal(stack.mock.state.workerUploads.length, 0)
    } finally {
      await stack.teardown()
    }
  })

  // Stale head SHA & base drift rejected
  await withTempDir(async dir => {
    const stack = await buildIsolatedStack(dir)
    try {
      const auth = await signedPost(stack.runnerBaseUrl, '/v1/authorizations', stack.sirena.credential, stack.baseSpec)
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
    } finally {
      await stack.teardown()
    }
  })

  // Untrusted third-party CI check rejected
  await withTempDir(async dir => {
    const stack = await buildIsolatedStack(dir, {
      checkRunsBySha: {
        [HEAD_SHA]: [{ id: 9001, name: 'main-tests', status: 'completed', conclusion: 'success', head_sha: HEAD_SHA, app: { slug: 'untrusted-ci' }, details_url: 'https://evil.example/runs/1' }],
      },
    })
    try {
      const auth = await signedPost(stack.runnerBaseUrl, '/v1/authorizations', stack.sirena.credential, stack.baseSpec)
      const exec = await signedPost(stack.runnerBaseUrl, '/v1/releases', stack.steve.credential, {
        ...stack.baseSpec,
        authorizationId: auth.json.authorizationId,
      })
      assert.equal(exec.status, 409)
      assert.equal(exec.json.errorCode, 'CI_FAILED')
    } finally {
      await stack.teardown()
    }
  })

  // #221 Billing risk (active cron) rejected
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

test('#129 rulesets, 4-publisher data-branch migration specs, and Worker packaging verifier pass strict gates (#129, #221, #311)', () => {
  assert.deepEqual(validateRulesetSpec(RULESET_MAIN_SPEC, { expectedBranch: 'main', expectedCheck: 'main-tests' }), { ok: true, errors: [] })
  assert.deepEqual(validateRulesetSpec(RULESET_WORKER_SPEC, { expectedBranch: 'rblvnt.agents', expectedCheck: 'worker-tests' }), { ok: true, errors: [] })

  const badRuleset = validateRulesetSpec(
    { ...RULESET_MAIN_SPEC, bypass_actors: [{ actor_id: 99 }] },
    { expectedBranch: 'main', expectedCheck: 'main-tests' }
  )
  assert.equal(badRuleset.ok, false)

  assert.equal(PUBLISHER_MIGRATION_SPECS.length, 4)
  for (const spec of PUBLISHER_MIGRATION_SPECS) {
    assert.deepEqual(validatePublisherMigrationSpec(spec), { ok: true, errors: [] })
    const wfResult = validateWorkflowYaml(spec.workflow, spec.migratedYaml)
    assert.equal(wfResult.jobs, 1)
    assert.equal(wfResult.crons, 1)
  }

  assert.equal(CONSUMER_READER_MIGRATION_MAP.length, 2)
  assert.equal(OWNER_ACTIVATION_DECISIONS.length, 5)
  assert.equal(verifyWorkerPackagingAndBilling(SAMPLE_BUNDLE_SAFE).passed, true)
  assert.equal(
    verifyWorkerPackagingAndBilling({
      wranglerJsonc: SAMPLE_WRANGLER_SAFE.replace('"vars":', '"r2_buckets": [{"binding":"B"}], "vars":'),
      modules: SAMPLE_MODULES_SAFE,
    }).passed,
    false
  )
})
