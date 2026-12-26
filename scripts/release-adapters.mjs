import { createHash } from 'node:crypto'
import { ALLOWED_RELEASE_REPO, ALLOWED_WORKER_NAME, redactSecrets } from './release-credentials.mjs'

const SHA40_RE = /^[0-9a-f]{40}$/
const ALLOWED_LOCAL_WORKER_MODULES = Object.freeze([
  './lab-research-registry.js',
  './lab-queue.js',
])
const FORBIDDEN_WRANGLER_BINDINGS = Object.freeze([
  'r2_buckets',
  'kv_namespaces',
  'queues',
  'durable_objects',
  'vectorize',
  'hyperdrive',
  'browser',
  'workflows',
  'analytics_engine',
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

function check(ok, message, code = 'ADAPTER_ERROR') {
  if (!ok) {
    const err = new Error(message)
    err.code = code
    throw err
  }
}

function assertAllowedOrigin(urlStr, allowedOrigins) {
  const u = new URL(urlStr)
  const isLoopback = u.hostname === '127.0.0.1' || u.hostname === 'localhost'
  check(
    u.protocol === 'https:' || (u.protocol === 'http:' && isLoopback),
    `Disallowed URL scheme: ${u.protocol}`,
    'UNSAFE_URL'
  )
  check(allowedOrigins.has(u.origin), `Origin outside adapter allowlist: ${u.origin}`, 'UNSAFE_URL')
  return u.toString()
}

async function fetchJsonStrict({ url, method = 'GET', headers = {}, body, allowedOrigins, fetchImpl = globalThis.fetch, timeoutMs = 15000 }) {
  const safeUrl = assertAllowedOrigin(url, allowedOrigins)
  const res = await fetchImpl(safeUrl, {
    method,
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs),
    headers,
    ...(body !== undefined ? { body } : {}),
  })
  const text = await res.text()
  let json = null
  if (text.length > 0) {
    try { json = JSON.parse(text) } catch { json = null }
  }
  return { ok: res.ok, status: res.status, headers: res.headers, text, json }
}

function extractModuleSpecifiers(source) {
  const specs = []
  const staticRe = /(?:^|[;\n])\s*(?:import\s+(?:[^;'"]*?\s+from\s+)?|export\s+(?:\*|\{[^}]*\})\s+from\s+)(['"])([^'"\r\n]+)\1/g
  let match
  while ((match = staticRe.exec(source)) !== null) specs.push(match[2])
  return specs
}

/**
 * Computes a deterministic sha256:<64 hex> artifact digest for a multi-module Worker bundle.
 */
export function computeWorkerBundleDigest({ wranglerJsonc, modules }) {
  check(typeof wranglerJsonc === 'string' && wranglerJsonc.length > 0, 'wranglerJsonc required for bundle digest', 'INVALID_BUNDLE')
  check(modules && typeof modules === 'object' && typeof modules['worker.js'] === 'string', 'modules["worker.js"] required for bundle digest', 'INVALID_BUNDLE')
  const sortedEntries = Object.keys(modules).sort().map(name => [name, String(modules[name])])
  const hash = createHash('sha256')
    .update(JSON.stringify({ wranglerJsonc, modules: sortedEntries }), 'utf8')
    .digest('hex')
  return `sha256:${hash}`
}

/**
 * Fail-closed #221 packaging and billing safeguard verifier for rblvnt-agents bundles.
 */
export function verifyWorkerPackagingAndBilling({ wranglerJsonc, modules }) {
  try {
    check(typeof wranglerJsonc === 'string' && wranglerJsonc.length > 0, 'Missing wrangler.jsonc', 'BILLING_GUARD_FAILED')
    const cleaned = wranglerJsonc.replace(/^\s*\/\/.*$/gm, '')
    const cfg = JSON.parse(cleaned)
    check(cfg && typeof cfg === 'object', 'Invalid wrangler.jsonc JSON', 'BILLING_GUARD_FAILED')
    check(cfg.name === ALLOWED_WORKER_NAME, `Unexpected Worker name in wrangler.jsonc: ${String(cfg.name)}`, 'BILLING_GUARD_FAILED')
    check(cfg.main === 'worker.js', `Unexpected Worker main module: ${String(cfg.main)}`, 'BILLING_GUARD_FAILED')
    for (const forbidden of FORBIDDEN_WRANGLER_BINDINGS) {
      check(cfg[forbidden] === undefined, `Forbidden paid-risk binding in wrangler.jsonc: ${forbidden}`, 'BILLING_GUARD_FAILED')
    }
    check(cfg.logpush !== true, 'logpush must remain disabled in wrangler.jsonc', 'BILLING_GUARD_FAILED')
    const crons = cfg.triggers?.crons || []
    check(Array.isArray(crons) && crons.length === 0, 'triggers.crons must remain empty [] (fail-closed)', 'BILLING_GUARD_FAILED')
    check(cfg.vars?.AI_BRIEF_ENABLED === 'false', 'vars.AI_BRIEF_ENABLED must default to "false" (fail-closed)', 'BILLING_GUARD_FAILED')

    check(modules && typeof modules === 'object' && typeof modules['worker.js'] === 'string', 'worker.js source required', 'BILLING_GUARD_FAILED')
    const workerSrc = modules['worker.js']
    check(!/\bimport\s*\(/.test(workerSrc), 'worker.js must not use dynamic import()', 'BILLING_GUARD_FAILED')
    check(!/\brequire\s*\(/.test(workerSrc), 'worker.js must not use require()', 'BILLING_GUARD_FAILED')
    const imported = extractModuleSpecifiers(workerSrc)
    for (const spec of imported) {
      check(
        spec.startsWith('./') && !spec.includes('..') && !spec.includes('\\') && ALLOWED_LOCAL_WORKER_MODULES.includes(spec),
        `Unallowlisted Worker module import: ${spec}`,
        'BILLING_GUARD_FAILED'
      )
      const fileName = spec.slice(2)
      const modSrc = modules[fileName]
      check(typeof modSrc === 'string' && modSrc.length > 0, `Imported local Worker module missing from bundle: ${fileName}`, 'BILLING_GUARD_FAILED')
      check(!/\bimport\s*\(/.test(modSrc), `Helper module ${fileName} must not use dynamic import()`, 'BILLING_GUARD_FAILED')
      check(!/\brequire\s*\(/.test(modSrc), `Helper module ${fileName} must not use require()`, 'BILLING_GUARD_FAILED')
      check(extractModuleSpecifiers(modSrc).length === 0, `Helper module ${fileName} must have zero transitive imports`, 'BILLING_GUARD_FAILED')
      check(!/\bfetch\s*\(/.test(modSrc), `Helper module ${fileName} must not invoke fetch() directly`, 'BILLING_GUARD_FAILED')
    }
    check(workerSrc.includes("'openrouter/free'") || workerSrc.includes('model:\'openrouter/free\''), 'OpenRouter must enforce openrouter/free', 'BILLING_GUARD_FAILED')
    check(workerSrc.includes('max_price:{prompt:0,completion:0,request:0}'), 'OpenRouter must enforce max_price=0', 'BILLING_GUARD_FAILED')
    check(workerSrc.includes("redirect:'error'"), 'External fetches must enforce redirect:error', 'BILLING_GUARD_FAILED')

    return {
      passed: true,
      estimatedMonthlyCostUsd: 0,
      paidTriggersDisabled: true,
      compatibilityDate: cfg.compatibility_date || '2026-12-18',
      modulesVerified: ['worker.js', ...imported.map(s => s.slice(2))],
    }
  } catch (err) {
    return {
      passed: false,
      estimatedMonthlyCostUsd: 0,
      paidTriggersDisabled: false,
      reason: err.message,
    }
  }
}

/**
 * Fetches the exact pinned multi-module Worker bundle from GitHub Contents API
 * at the exact reviewed headSha (never reading unpinned workspace files).
 */
export async function fetchPinnedWorkerBundle(githubAdapter, { repo = ALLOWED_RELEASE_REPO, headSha }) {
  check(SHA40_RE.test(headSha || ''), 'Valid 40-char headSha required to fetch Worker bundle', 'INVALID_SHA')
  const wranglerJsonc = await githubAdapter.getFileText({ repo, path: 'rblvnt.agents/wrangler.jsonc', ref: headSha })
  const workerJs = await githubAdapter.getFileText({ repo, path: 'rblvnt.agents/worker.js', ref: headSha })
  const modules = { 'worker.js': workerJs }
  for (const spec of extractModuleSpecifiers(workerJs)) {
    if (spec.startsWith('./') && !spec.includes('..') && ALLOWED_LOCAL_WORKER_MODULES.includes(spec)) {
      const fileName = spec.slice(2)
      modules[fileName] = await githubAdapter.getFileText({ repo, path: `rblvnt.agents/${fileName}`, ref: headSha })
    }
  }
  return { wranglerJsonc, modules }
}

/**
 * Real GitHub REST API adapter using Node 24 built-in fetch (zero dependencies).
 *
 * - Enforces provider-boundary lease fencing (`leaseGuard`) immediately before
 *   every mutating API call.
 * - Matches real GitHub REST contracts for PRs, check-runs on headSha with
 *   merge-commit parent + timestamp verification, GitHub Pages deployments and
 *   builds, and #129 zero-bypass rulesets.
 * - Implements strictly #129 review- and CI-compliant PR rollback: opens a clean
 *   revert PR (zero force push), NEVER attempts an illegal bypass merge if
 *   independent review or required CI is absent, NEVER clobbers intervening
 *   commits (fails closed with ROLLBACK_INTERVENING_CHANGES), and merges ONLY
 *   once live independent exact-head approval and passing trusted CI are verified.
 */
export class GitHubReleaseAdapter {
  constructor({
    apiBase = 'https://api.github.com',
    pagesSiteBase = 'https://rblvnt.com',
    readToken = null,
    credentialBroker = null,
    leaseGuard = null,
    requireLeaseGuard = true,
    allowedOrigins = null,
    fetchImpl = globalThis.fetch,
    timeoutMs = 15000,
    trustedWorkflowPaths = ['.github/workflows/test.yml'],
  } = {}) {
    this.apiBase = apiBase.replace(/\/+$/, '')
    this.pagesSiteBase = pagesSiteBase.replace(/\/+$/, '')
    this.readToken = readToken
    this.credentialBroker = credentialBroker
    this.leaseGuard = leaseGuard
    this.requireLeaseGuard = Boolean(requireLeaseGuard)
    this.fetchImpl = fetchImpl
    this.timeoutMs = timeoutMs
    this.trustedWorkflowPaths = new Set(trustedWorkflowPaths)
    this.allowedOrigins = new Set(
      allowedOrigins || [
        new URL(this.apiBase).origin,
        new URL(this.pagesSiteBase).origin,
      ]
    )
  }

  setLeaseGuard(fn) {
    this.leaseGuard = fn
  }

  _assertFence({ fenceToken, resourceKeys }) {
    if (this.requireLeaseGuard) {
      check(typeof this.leaseGuard === 'function', 'Active leaseGuard required on GitHubReleaseAdapter before mutations', 'LOCK_LEASE_EXPIRED')
    }
    if (typeof this.leaseGuard === 'function') {
      this.leaseGuard({ fenceToken, resourceKeys })
    }
  }

  _readHeaders() {
    const h = {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'rblvnt-trusted-release-dispatcher/1.0',
    }
    if (this.readToken) h.Authorization = `Bearer ${this.readToken}`
    return h
  }

  _assertRepo(repo) {
    check(repo === ALLOWED_RELEASE_REPO, `Repository outside allowlist: ${String(repo)}`, 'INVALID_REPO')
    return repo.split('/')
  }

  async getPullRequest({ repo, prNumber }) {
    const [owner, name] = this._assertRepo(repo)
    const res = await fetchJsonStrict({
      url: `${this.apiBase}/repos/${owner}/${name}/pulls/${prNumber}`,
      headers: this._readHeaders(),
      allowedOrigins: this.allowedOrigins,
      fetchImpl: this.fetchImpl,
      timeoutMs: this.timeoutMs,
    })
    if (!res.ok || !res.json) return null
    const pr = res.json
    return {
      state: pr.state,
      merged: Boolean(pr.merged),
      mergeCommitSha: typeof pr.merge_commit_sha === 'string' ? pr.merge_commit_sha : null,
      draft: Boolean(pr.draft),
      mergeable: pr.mergeable === true,
      author: pr.user?.login || null,
      headSha: pr.head?.sha || null,
      baseBranch: pr.base?.ref || null,
      baseSha: pr.base?.sha || null,
      integrationSha: typeof pr.merge_commit_sha === 'string' ? pr.merge_commit_sha : null,
    }
  }

  async getBranchHead({ repo, branch }) {
    const [owner, name] = this._assertRepo(repo)
    const res = await fetchJsonStrict({
      url: `${this.apiBase}/repos/${owner}/${name}/git/ref/heads/${encodeURIComponent(branch)}`,
      headers: this._readHeaders(),
      allowedOrigins: this.allowedOrigins,
      fetchImpl: this.fetchImpl,
      timeoutMs: this.timeoutMs,
    })
    check(res.ok && typeof res.json?.object?.sha === 'string' && SHA40_RE.test(res.json.object.sha), `Unable to resolve live branch head for ${branch}`, 'BASE_DRIFT')
    return res.json.object.sha
  }

  async getReviews({ repo, prNumber }) {
    const [owner, name] = this._assertRepo(repo)
    const reviews = []
    for (let page = 1; page <= 10; page++) {
      const res = await fetchJsonStrict({
        url: `${this.apiBase}/repos/${owner}/${name}/pulls/${prNumber}/reviews?per_page=100&page=${page}`,
        headers: this._readHeaders(),
        allowedOrigins: this.allowedOrigins,
        fetchImpl: this.fetchImpl,
        timeoutMs: this.timeoutMs,
      })
      check(res.ok && Array.isArray(res.json), `Failed to fetch PR #${prNumber} reviews`, 'GITHUB_API_ERROR')
      for (const r of res.json) {
        if (!r?.user?.login) continue
        if (r.state === 'COMMENTED' || r.state === 'PENDING') continue
        reviews.push({
          reviewer: r.user.login,
          state: r.state,
          commitId: r.commit_id || null,
        })
      }
      if (res.json.length < 100) break
    }
    return reviews
  }

  /**
   * Verifies live #129 GitHub Repository Rulesets on the target branch:
   * active enforcement, PR review + stale review dismissal + last push approval,
   * required check name (main-tests / worker-tests) with strict up-to-date policy,
   * non-fast-forward & deletion blocks, and strictly zero bypass actors.
   */
  async getBranchProtection({ repo, branch }) {
    const [owner, name] = this._assertRepo(repo)
    const requiredCheck = branch === 'rblvnt.agents' ? 'worker-tests' : 'main-tests'
    const res = await fetchJsonStrict({
      url: `${this.apiBase}/repos/${owner}/${name}/rulesets?includes_parents=true`,
      headers: this._readHeaders(),
      allowedOrigins: this.allowedOrigins,
      fetchImpl: this.fetchImpl,
      timeoutMs: this.timeoutMs,
    })
    if (!res.ok || !Array.isArray(res.json)) {
      return { enforced: false, bypassCount: 1, reason: `HTTP ${res.status}` }
    }

    const refName = `refs/heads/${branch}`
    let matchedRulesets = 0
    let bypassCount = 0
    let hasPullRequestRule = false
    let hasRequiredCheck = false
    let hasNoForcePush = false
    let hasNoDeletion = false

    for (const summary of res.json) {
      if (summary.enforcement !== 'active') continue
      const detailRes = summary.rules && summary.conditions
        ? { ok: true, json: summary }
        : await fetchJsonStrict({
            url: `${this.apiBase}/repos/${owner}/${name}/rulesets/${summary.id}`,
            headers: this._readHeaders(),
            allowedOrigins: this.allowedOrigins,
            fetchImpl: this.fetchImpl,
            timeoutMs: this.timeoutMs,
          })
      if (!detailRes.ok || !detailRes.json) continue
      const rs = detailRes.json
      const includes = rs.conditions?.ref_name?.include || []
      const excludes = rs.conditions?.ref_name?.exclude || []
      const matchesBranch =
        (includes.includes(refName) || (branch === 'main' && includes.includes('~DEFAULT_BRANCH')) || includes.includes('~ALL')) &&
        !excludes.includes(refName)
      if (!matchesBranch) continue

      matchedRulesets++
      if (Array.isArray(rs.bypass_actors)) bypassCount += rs.bypass_actors.length
      else bypassCount += 1 // Fail closed if bypass_actors is absent or non-array

      for (const rule of rs.rules || []) {
        if (rule.type === 'pull_request') {
          const p = rule.parameters || {}
          if (
            (p.required_approving_review_count ?? 0) >= 1 &&
            p.dismiss_stale_reviews_on_push === true &&
            p.require_last_push_approval === true
          ) {
            hasPullRequestRule = true
          }
        } else if (rule.type === 'required_status_checks') {
          const checks = rule.parameters?.required_status_checks || []
          if (
            rule.parameters?.strict_required_status_checks_policy === true &&
            checks.some(c => c.context === requiredCheck)
          ) {
            hasRequiredCheck = true
          }
        } else if (rule.type === 'non_fast_forward') {
          hasNoForcePush = true
        } else if (rule.type === 'deletion') {
          hasNoDeletion = true
        }
      }
    }

    const enforced = matchedRulesets > 0 && hasPullRequestRule && hasRequiredCheck && hasNoForcePush && hasNoDeletion
    return { enforced, bypassCount, matchedRulesets }
  }

  /**
   * Verifies at the provider boundary that:
   * 1. Live baseBranch head still equals baseSha (when baseBranch is provided).
   * 2. integrationSha is an actual 2-parent merge commit of [baseSha, headSha].
   * Returns commit timestamps so callers can enforce CI freshness fail-closed.
   */
  async verifyIntegrationCommit({ repo, baseBranch = null, headSha, baseSha, integrationSha }) {
    const [owner, name] = this._assertRepo(repo)
    check(SHA40_RE.test(headSha || ''), 'Valid 40-char headSha required', 'INVALID_SHA')
    check(SHA40_RE.test(baseSha || ''), 'Valid 40-char baseSha required', 'INVALID_BASE_SHA')
    check(SHA40_RE.test(integrationSha || ''), 'Valid 40-char integrationSha required', 'INVALID_INTEGRATION_SHA')

    if (baseBranch) {
      const liveHead = await this.getBranchHead({ repo, branch: baseBranch })
      check(
        liveHead === baseSha,
        `Provider boundary base drift on ${baseBranch}: expected ${baseSha}, live ${liveHead}`,
        'BASE_DRIFT'
      )
    }

    const integRes = await fetchJsonStrict({
      url: `${this.apiBase}/repos/${owner}/${name}/git/commits/${encodeURIComponent(integrationSha)}`,
      headers: this._readHeaders(),
      allowedOrigins: this.allowedOrigins,
      fetchImpl: this.fetchImpl,
      timeoutMs: this.timeoutMs,
    })
    check(
      integRes.ok && Array.isArray(integRes.json?.parents) && integRes.json.parents.length === 2,
      `Unable to verify 2-parent integration commit ${integrationSha}`,
      'INTEGRATION_DRIFT'
    )
    const [pBase, pHead] = integRes.json.parents.map(p => p.sha)
    check(
      pBase === baseSha && pHead === headSha,
      `Integration commit ${integrationSha} parents [${pBase}, ${pHead}] do not match [${baseSha}, ${headSha}]`,
      'INTEGRATION_DRIFT'
    )

    const integTs = integRes.json?.committer?.date || integRes.json?.author?.date || null
    const integrationCommitTimeMs = integTs && Number.isFinite(Date.parse(integTs)) ? Date.parse(integTs) : null

    const baseRes = await fetchJsonStrict({
      url: `${this.apiBase}/repos/${owner}/${name}/git/commits/${encodeURIComponent(baseSha)}`,
      headers: this._readHeaders(),
      allowedOrigins: this.allowedOrigins,
      fetchImpl: this.fetchImpl,
      timeoutMs: this.timeoutMs,
    })
    const baseTs = baseRes.json?.committer?.date || baseRes.json?.author?.date || null
    const baseCommitTimeMs = baseRes.ok && baseTs && Number.isFinite(Date.parse(baseTs)) ? Date.parse(baseTs) : null

    return {
      ok: true,
      baseSha: pBase,
      headSha: pHead,
      integrationSha,
      baseCommitTimeMs,
      integrationCommitTimeMs,
    }
  }

  /**
   * Matches real GitHub Actions check-run contract fail-closed:
   * 1. Queries GET /commits/{headSha}/check-runs.
   * 2. Verifies app.slug === 'github-actions', /actions/runs/{runId} repository,
   *    trusted workflow path (.github/workflows/test.yml), event === 'pull_request',
   *    status === 'completed', conclusion === 'success', and exact head_sha === sha.
   * 3. Verifies integrationSha parents === [baseSha, headSha] and enforces
   *    baseCommitTimeMs !== null with wfRunMs >= baseCommitTimeMs (and >= integrationCommitTimeMs
   *    when present), plus exact pull_requests[].base.sha/ref matching when present.
   */
  async getChecks({ repo, sha, baseBranch = null, baseSha, prNumber = null, integrationSha }) {
    const [owner, name] = this._assertRepo(repo)
    check(SHA40_RE.test(sha || ''), 'Valid 40-char head sha required for getChecks', 'INVALID_SHA')

    const res = await fetchJsonStrict({
      url: `${this.apiBase}/repos/${owner}/${name}/commits/${encodeURIComponent(sha)}/check-runs?per_page=100`,
      headers: this._readHeaders(),
      allowedOrigins: this.allowedOrigins,
      fetchImpl: this.fetchImpl,
      timeoutMs: this.timeoutMs,
    })
    check(res.ok && Array.isArray(res.json?.check_runs), 'Failed to fetch GitHub check runs', 'GITHUB_API_ERROR')

    // Verify intended integration commit cryptographically links [baseSha, headSha]
    let verifiedIntegrationSha = null
    let verifiedBaseSha = null
    let baseCommitTimeMs = null
    let integrationCommitTimeMs = null
    if (SHA40_RE.test(integrationSha || '') && SHA40_RE.test(baseSha || '')) {
      try {
        const integ = await this.verifyIntegrationCommit({
          repo,
          baseBranch: null,
          headSha: sha,
          baseSha,
          integrationSha,
        })
        verifiedIntegrationSha = integ.integrationSha
        verifiedBaseSha = integ.baseSha
        baseCommitTimeMs = integ.baseCommitTimeMs
        integrationCommitTimeMs = integ.integrationCommitTimeMs
      } catch {
        verifiedIntegrationSha = null
        verifiedBaseSha = null
      }
    }

    const out = []
    for (const run of res.json.check_runs) {
      const isGhActions = run.app?.slug === 'github-actions' && run.head_sha === sha
      let trusted = false
      let runHeadSha = run.head_sha || null
      let runBaseSha = null
      let runIntegrationSha = null
      let runId = String(run.id)

      if (isGhActions) {
        const workflowRunId = run.details_url?.match(/\/actions\/runs\/([0-9]+)/)?.[1]
        if (workflowRunId) {
          runId = String(workflowRunId)
          const wfRes = await fetchJsonStrict({
            url: `${this.apiBase}/repos/${owner}/${name}/actions/runs/${encodeURIComponent(runId)}`,
            headers: this._readHeaders(),
            allowedOrigins: this.allowedOrigins,
            fetchImpl: this.fetchImpl,
            timeoutMs: this.timeoutMs,
          })
          if (wfRes.ok && wfRes.json) {
            const wf = wfRes.json
            const wfRepoOk = wf.repository?.full_name === ALLOWED_RELEASE_REPO
            const wfPathOk = this.trustedWorkflowPaths.has(wf.path)
            // Must be pull_request event so GitHub Actions actually tested the PR merge integration
            const wfEventOk = wf.event === 'pull_request'
            const wfHeadOk = wf.head_sha === sha
            const wfCompletedOk = (wf.status == null || wf.status === 'completed') && (wf.conclusion == null || wf.conclusion === 'success')
            const wfRunMs = Date.parse(wf.run_started_at || wf.created_at || '')

            // Fail CLOSED if base commit timestamp is missing or run predates base/integration commit
            const freshAgainstBase =
              baseCommitTimeMs !== null &&
              Number.isFinite(wfRunMs) &&
              wfRunMs >= baseCommitTimeMs &&
              (integrationCommitTimeMs === null || wfRunMs >= integrationCommitTimeMs)

            // If workflow run lists pull_requests metadata, verify exact base SHA/ref/PR match
            let prMetaOk = true
            let prBase = null
            if (Array.isArray(wf.pull_requests) && wf.pull_requests.length > 0) {
              const matchingPr = wf.pull_requests.find(p => prNumber == null || p.number == null || p.number === prNumber) || wf.pull_requests[0]
              prBase = matchingPr?.base?.sha || null
              const refOk = !baseBranch || !matchingPr?.base?.ref || matchingPr.base.ref === baseBranch
              prMetaOk = Boolean(prBase === baseSha && refOk)
            }

            trusted = Boolean(wfRepoOk && wfPathOk && wfEventOk && wfHeadOk && wfCompletedOk)
            runHeadSha = wf.head_sha || runHeadSha
            if (trusted && freshAgainstBase && prMetaOk && verifiedIntegrationSha) {
              runBaseSha = prBase || verifiedBaseSha
              runIntegrationSha = verifiedIntegrationSha
            } else {
              runBaseSha = prBase && prBase !== baseSha ? prBase : null
              runIntegrationSha = null
            }
          }
        }
      }

      out.push({
        name: run.name,
        trusted,
        status: run.status,
        conclusion: run.conclusion,
        runId,
        headSha: runHeadSha,
        baseSha: runBaseSha,
        integrationSha: runIntegrationSha,
      })
    }
    return out
  }

  async getFileText({ repo, path, ref }) {
    const [owner, name] = this._assertRepo(repo)
    const res = await fetchJsonStrict({
      url: `${this.apiBase}/repos/${owner}/${name}/contents/${path.split('/').map(encodeURIComponent).join('/')}?ref=${encodeURIComponent(ref)}`,
      headers: this._readHeaders(),
      allowedOrigins: this.allowedOrigins,
      fetchImpl: this.fetchImpl,
      timeoutMs: this.timeoutMs,
    })
    check(res.ok && res.json && typeof res.json.content === 'string', `Unable to read ${path} at ${ref}`, 'GITHUB_API_ERROR')
    return Buffer.from(res.json.content, res.json.encoding || 'base64').toString('utf8')
  }

  /**
   * Merges an approved PR using a short-lived, single-repository GitHub App
   * installation token revoked immediately in finally. Enforces active lease
   * fencing, live PR head/baseBranch/baseSha/integrationSha binding, live
   * branch head, AND 2-parent integration commit verification right at the
   * provider mutation boundary.
   */
  async mergePullRequest({ repo, prNumber, expectedBaseBranch = null, expectedHeadSha, expectedBaseSha, expectedIntegrationSha, fenceToken, scope }) {
    const [owner, name] = this._assertRepo(repo)
    check(scope === 'repo_pr_merge_only', `Disallowed merge scope: ${String(scope)}`, 'EXCESSIVE_PRIVILEGE')
    check(SHA40_RE.test(expectedHeadSha || ''), 'Valid 40-char expectedHeadSha required for merge', 'INVALID_SHA')
    check(SHA40_RE.test(expectedBaseSha || ''), 'Valid 40-char expectedBaseSha required for merge', 'INVALID_BASE_SHA')
    check(SHA40_RE.test(expectedIntegrationSha || ''), 'Valid 40-char expectedIntegrationSha required for merge', 'INVALID_INTEGRATION_SHA')
    check(this.credentialBroker, 'ScopedCredentialBroker required for PR merge', 'MISSING_CREDENTIAL')

    // Live provider-boundary binding + integration + branch-head recheck BEFORE minting credentials
    const livePr = await this.getPullRequest({ repo, prNumber })
    check(livePr && livePr.state === 'open' && !livePr.draft && livePr.mergeable === true, 'PR not mergeable at provider boundary', 'PR_NOT_MERGEABLE')
    check(['main', 'rblvnt.agents'].includes(livePr.baseBranch), `Disallowed PR baseBranch at provider boundary: ${String(livePr.baseBranch)}`, 'BASE_MISMATCH')
    if (expectedBaseBranch) {
      check(livePr.baseBranch === expectedBaseBranch, `Provider boundary baseBranch mismatch (expected ${expectedBaseBranch}, live ${livePr.baseBranch})`, 'BASE_MISMATCH')
    }
    check(livePr.headSha === expectedHeadSha, 'Provider boundary headSha drift detected before merge', 'STALE_SHA')
    check(livePr.baseSha === expectedBaseSha, 'Provider boundary baseSha drift detected before merge', 'BASE_DRIFT')
    check(livePr.integrationSha === expectedIntegrationSha, 'Provider boundary integrationSha drift detected before merge', 'INTEGRATION_DRIFT')
    await this.verifyIntegrationCommit({
      repo,
      baseBranch: livePr.baseBranch,
      headSha: expectedHeadSha,
      baseSha: expectedBaseSha,
      integrationSha: expectedIntegrationSha,
    })

    const lockKeys = [`repo:${repo}:branch:${livePr.baseBranch}`]
    this._assertFence({ fenceToken, resourceKeys: lockKeys })

    const lease = await this.credentialBroker.mintGitHubMergeToken({ repo, scope })
    try {
      // Re-assert active lock lease AND live integration/base state immediately before mutating PUT /merge
      this._assertFence({ fenceToken, resourceKeys: lockKeys })
      await this.verifyIntegrationCommit({
        repo,
        baseBranch: livePr.baseBranch,
        headSha: expectedHeadSha,
        baseSha: expectedBaseSha,
        integrationSha: expectedIntegrationSha,
      })
      const res = await fetchJsonStrict({
        url: `${this.apiBase}/repos/${owner}/${name}/pulls/${prNumber}/merge`,
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${lease.token}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'Content-Type': 'application/json',
          'User-Agent': 'rblvnt-trusted-release-dispatcher/1.0',
        },
        body: JSON.stringify({
          sha: expectedHeadSha,
          merge_method: 'merge',
        }),
        allowedOrigins: this.allowedOrigins,
        fetchImpl: this.fetchImpl,
        timeoutMs: this.timeoutMs,
      })
      check(res.ok && res.json, `GitHub PR #${prNumber} merge failed with HTTP ${res.status}`, 'MERGE_FAILED')
      return {
        merged: res.json.merged === true,
        mergeSha: typeof res.json.sha === 'string' ? res.json.sha : null,
      }
    } finally {
      await lease.revoke()
    }
  }

  /**
   * Verifies GitHub Pages deployed the exact expected merge SHA via either
   * GitHub Deployments API (environment=github-pages, Actions Pages) or classic
   * pages/builds/latest, plus live HTTP 200 check on the site URL.
   * Never falls back to expectedSha.
   */
  async verifyPages({ repo, target, expectedSha, fenceToken }) {
    const [owner, name] = this._assertRepo(repo)
    check(target === 'rblvnt.com', `Disallowed Pages target: ${String(target)}`, 'INVALID_TARGET')
    check(SHA40_RE.test(expectedSha || ''), 'Valid 40-char expectedSha required for verifyPages', 'INVALID_SHA')
    if (fenceToken != null) {
      this._assertFence({ fenceToken, resourceKeys: [`repo:${repo}:surface:pages:rblvnt.com`] })
    }

    let builtSha = null

    // 1. Check Actions-based GitHub Pages deployments (real github-pages environment)
    const depRes = await fetchJsonStrict({
      url: `${this.apiBase}/repos/${owner}/${name}/deployments?environment=github-pages&per_page=5`,
      headers: this._readHeaders(),
      allowedOrigins: this.allowedOrigins,
      fetchImpl: this.fetchImpl,
      timeoutMs: this.timeoutMs,
    })
    if (depRes.ok && Array.isArray(depRes.json) && depRes.json.length > 0) {
      for (const dep of depRes.json) {
        if (!dep?.id || !SHA40_RE.test(dep.sha || '')) continue
        const stRes = await fetchJsonStrict({
          url: `${this.apiBase}/repos/${owner}/${name}/deployments/${dep.id}/statuses?per_page=5`,
          headers: this._readHeaders(),
          allowedOrigins: this.allowedOrigins,
          fetchImpl: this.fetchImpl,
          timeoutMs: this.timeoutMs,
        })
        if (stRes.ok && Array.isArray(stRes.json) && stRes.json[0]?.state === 'success') {
          builtSha = dep.sha
          break
        }
      }
    }

    // 2. Fallback to classic /pages/builds/latest if deployments API returned none
    if (!builtSha) {
      const buildRes = await fetchJsonStrict({
        url: `${this.apiBase}/repos/${owner}/${name}/pages/builds/latest`,
        headers: this._readHeaders(),
        allowedOrigins: this.allowedOrigins,
        fetchImpl: this.fetchImpl,
        timeoutMs: this.timeoutMs,
      })
      if (buildRes.ok && buildRes.json?.status === 'built' && SHA40_RE.test(buildRes.json.commit || '')) {
        builtSha = buildRes.json.commit
      }
    }

    if (!builtSha) return { ok: false, url: null, deployedSha: null }

    const siteUrl = `${this.pagesSiteBase}/`
    const siteRes = await fetchJsonStrict({
      url: siteUrl,
      headers: { Accept: 'text/html' },
      allowedOrigins: this.allowedOrigins,
      fetchImpl: this.fetchImpl,
      timeoutMs: this.timeoutMs,
    })
    const reportedUrl = this.pagesSiteBase.startsWith('https://') ? siteUrl : `https://${target}/`
    return {
      ok: Boolean(siteRes.ok && builtSha === expectedSha),
      url: siteRes.ok ? reportedUrl : null,
      deployedSha: builtSha,
    }
  }

  /**
   * Verifies that NO intervening commit has landed on baseBranch since mergeSha
   * (and that currentHead's first parent is revertToSha), so restoring the tree
   * of revertToSha is mathematically identical to `git revert -m 1 <mergeSha>`
   * and can NEVER silently clobber intervening changes.
   */
  async _assertNoInterveningChanges({ repo, baseBranch, revertToSha, mergeSha = null }) {
    const [owner, name] = this._assertRepo(repo)
    const currentHead = await this.getBranchHead({ repo, branch: baseBranch })
    if (mergeSha && currentHead !== mergeSha) {
      const err = new Error(
        `Refusing blind tree rollback on ${baseBranch}: intervening commit(s) detected (expected head ${mergeSha}, live ${currentHead}); manual scoped git revert required`
      )
      err.code = 'ROLLBACK_INTERVENING_CHANGES'
      err.requiresManualIntervention = true
      err.currentHead = currentHead
      err.expectedMergeSha = mergeSha
      err.revertToSha = revertToSha
      throw err
    }

    const headCommitRes = await fetchJsonStrict({
      url: `${this.apiBase}/repos/${owner}/${name}/git/commits/${encodeURIComponent(currentHead)}`,
      headers: this._readHeaders(),
      allowedOrigins: this.allowedOrigins,
      fetchImpl: this.fetchImpl,
      timeoutMs: this.timeoutMs,
    })
    const firstParent = Array.isArray(headCommitRes.json?.parents) ? headCommitRes.json.parents[0]?.sha : null
    if (!headCommitRes.ok || firstParent !== revertToSha) {
      const err = new Error(
        `Refusing blind tree rollback on ${baseBranch}: live head ${currentHead} first parent (${String(firstParent)}) does not match pre-release base ${revertToSha}; intervening changes would be clobbered`
      )
      err.code = 'ROLLBACK_INTERVENING_CHANGES'
      err.requiresManualIntervention = true
      err.currentHead = currentHead
      err.expectedMergeSha = mergeSha
      err.revertToSha = revertToSha
      throw err
    }
    return currentHead
  }

  /**
   * Strictly #129 zero-bypass, intervening-change-safe, review- and CI-compliant PR rollback:
   * - Never force-pushes, never clobbers intervening commits (fails closed with
   *   ROLLBACK_INTERVENING_CHANGES if baseBranch moved past mergeSha or is not a
   *   direct child of revertToSha), and never attempts an unreviewed/untested bypass merge.
   * - Reuses an already-open rollback PR for this branch+target SHA if present,
   *   or opens a clean revert PR using a short-lived token (revoked in finally).
   * - Verifies live #129 rulesets, live independent exact-head APPROVED review
   *   (with zero CHANGES_REQUESTED and reviewer !== PR author), live passing
   *   trusted required CI check (main-tests / worker-tests), AND zero intervening
   *   changes immediately before merging.
   */
  async revertCommit({ repo, baseBranch, revertToSha, mergeSha = null, fenceToken, scope }) {
    const [owner, name] = this._assertRepo(repo)
    check(scope === 'repo_pr_merge_only', `Disallowed revert scope: ${String(scope)}`, 'EXCESSIVE_PRIVILEGE')
    check(['main', 'rblvnt.agents'].includes(baseBranch), `Disallowed rollback baseBranch: ${String(baseBranch)}`, 'INVALID_BASE')
    check(SHA40_RE.test(revertToSha || ''), 'Valid 40-char revertToSha required', 'INVALID_SHA')
    check(this.credentialBroker, 'ScopedCredentialBroker required for revert PR', 'MISSING_CREDENTIAL')

    const lockKeys = [`repo:${repo}:branch:${baseBranch}`]
    this._assertFence({ fenceToken, resourceKeys: lockKeys })

    // Fail closed with ZERO git mutations if any intervening commit landed on baseBranch!
    const safeBaseHead = await this._assertNoInterveningChanges({ repo, baseBranch, revertToSha, mergeSha })

    const revertBranch = `rollback/${baseBranch.replace(/[^a-z0-9.-]/gi, '-')}-${revertToSha.slice(0, 8)}`
    const requiredCheck = baseBranch === 'rblvnt.agents' ? 'worker-tests' : 'main-tests'

    // Check if a clean rollback PR already exists (e.g., staged or awaiting merge after review + CI)
    const listRes = await fetchJsonStrict({
      url: `${this.apiBase}/repos/${owner}/${name}/pulls?state=open&head=${encodeURIComponent(`${owner}:${revertBranch}`)}&base=${encodeURIComponent(baseBranch)}`,
      headers: this._readHeaders(),
      allowedOrigins: this.allowedOrigins,
      fetchImpl: this.fetchImpl,
      timeoutMs: this.timeoutMs,
    })

    let revertPr = listRes.ok && Array.isArray(listRes.json) && listRes.json.length > 0 ? listRes.json[0] : null

    if (!revertPr) {
      const lease = await this.credentialBroker.mintGitHubMergeToken({ repo, scope })
      const headers = {
        Authorization: `Bearer ${lease.token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'Content-Type': 'application/json',
        'User-Agent': 'rblvnt-trusted-release-dispatcher/1.0',
      }
      try {
        this._assertFence({ fenceToken, resourceKeys: lockKeys })
        // Re-verify no intervening commit landed right before creating the revert commit
        const currentHead = await this._assertNoInterveningChanges({ repo, baseBranch, revertToSha, mergeSha })
        const targetCommit = await fetchJsonStrict({
          url: `${this.apiBase}/repos/${owner}/${name}/git/commits/${revertToSha}`,
          headers,
          allowedOrigins: this.allowedOrigins,
          fetchImpl: this.fetchImpl,
          timeoutMs: this.timeoutMs,
        })
        check(targetCommit.ok && targetCommit.json?.tree?.sha, 'Unable to read preauthorized rollback commit tree', 'ROLLBACK_ACTION_FAILED')

        const newCommit = await fetchJsonStrict({
          url: `${this.apiBase}/repos/${owner}/${name}/git/commits`,
          method: 'POST',
          headers,
          body: JSON.stringify({
            message: `revert(${baseBranch}): preauthorized rollback to ${revertToSha.slice(0, 8)}`,
            tree: targetCommit.json.tree.sha,
            parents: [currentHead],
          }),
          allowedOrigins: this.allowedOrigins,
          fetchImpl: this.fetchImpl,
          timeoutMs: this.timeoutMs,
        })
        check(newCommit.ok && SHA40_RE.test(newCommit.json?.sha || ''), 'Failed to create revert commit', 'ROLLBACK_ACTION_FAILED')

        const refRes = await fetchJsonStrict({
          url: `${this.apiBase}/repos/${owner}/${name}/git/refs`,
          method: 'POST',
          headers,
          body: JSON.stringify({ ref: `refs/heads/${revertBranch}`, sha: newCommit.json.sha }),
          allowedOrigins: this.allowedOrigins,
          fetchImpl: this.fetchImpl,
          timeoutMs: this.timeoutMs,
        })
        check(refRes.ok, 'Failed to create rollback branch ref', 'ROLLBACK_ACTION_FAILED')

        const prRes = await fetchJsonStrict({
          url: `${this.apiBase}/repos/${owner}/${name}/pulls`,
          method: 'POST',
          headers,
          body: JSON.stringify({
            title: `revert(${baseBranch}): preauthorized rollback to ${revertToSha.slice(0, 8)}`,
            head: revertBranch,
            base: baseBranch,
            body: `Automated #129-compliant rollback PR restoring tree from verified SHA ${revertToSha} directly atop ${currentHead} (verified zero intervening changes). Requires independent exact-head approval and passing ${requiredCheck} before merge.`,
          }),
          allowedOrigins: this.allowedOrigins,
          fetchImpl: this.fetchImpl,
          timeoutMs: this.timeoutMs,
        })
        check(prRes.ok && prRes.json?.number, 'Failed to open rollback PR', 'ROLLBACK_ACTION_FAILED')
        revertPr = prRes.json
      } finally {
        await lease.revoke()
      }
    }

    // Fetch live full PR details, #129 rulesets, independent exact-head review, and trusted required CI
    const prDetails = await this.getPullRequest({ repo, prNumber: revertPr.number })
    const revertHeadSha = prDetails?.headSha || revertPr.head?.sha || null
    const revertBaseSha = prDetails?.baseSha || revertPr.base?.sha || null
    const revertIntegrationSha = prDetails?.integrationSha || revertPr.merge_commit_sha || null

    // Confirm revert PR base still matches live safeBaseHead (zero intervening commits)
    if (revertBaseSha !== safeBaseHead) {
      const err = new Error(
        `Refusing to merge stale rollback PR #${revertPr.number}: baseSha ${String(revertBaseSha)} no longer matches live ${baseBranch} head ${safeBaseHead}`
      )
      err.code = 'ROLLBACK_INTERVENING_CHANGES'
      err.requiresManualIntervention = true
      err.revertPrNumber = revertPr.number
      err.revertHeadSha = revertHeadSha
      throw err
    }

    const protection = await this.getBranchProtection({ repo, branch: baseBranch })
    const reviews = await this.getReviews({ repo, prNumber: revertPr.number })
    const latestByReviewer = new Map()
    for (const r of reviews) latestByReviewer.set(r.reviewer, r)
    const hasChangeRequests = [...latestByReviewer.values()].some(r => r.state === 'CHANGES_REQUESTED')
    const independentApproval = [...latestByReviewer.values()].some(
      r => r.state === 'APPROVED' && r.commitId === revertHeadSha && r.reviewer !== prDetails?.author
    )

    let trustedCheckPassed = false
    if (SHA40_RE.test(revertHeadSha || '') && SHA40_RE.test(revertBaseSha || '') && SHA40_RE.test(revertIntegrationSha || '')) {
      const checks = await this.getChecks({
        repo,
        sha: revertHeadSha,
        baseBranch,
        baseSha: revertBaseSha,
        prNumber: revertPr.number,
        integrationSha: revertIntegrationSha,
      })
      trustedCheckPassed = checks.some(
        c =>
          c.name === requiredCheck &&
          c.trusted === true &&
          c.status === 'completed' &&
          c.conclusion === 'success' &&
          c.headSha === revertHeadSha &&
          c.baseSha === revertBaseSha &&
          c.integrationSha === revertIntegrationSha
      )
    }

    if (!protection?.enforced || (protection.bypassCount ?? 1) !== 0 || hasChangeRequests || !independentApproval || !trustedCheckPassed || !prDetails?.mergeable) {
      const missing = []
      if (!protection?.enforced || (protection.bypassCount ?? 1) !== 0) missing.push('#129 zero-bypass protection')
      if (hasChangeRequests) missing.push('outstanding CHANGES_REQUESTED')
      if (!independentApproval) missing.push('independent exact-head approval')
      if (!trustedCheckPassed) missing.push(`passing trusted ${requiredCheck}`)
      if (!prDetails?.mergeable) missing.push('clean mergeability')
      const err = new Error(
        `Opened #129-compliant rollback PR #${revertPr.number} (${revertHeadSha || 'unknown'}) without bypass merge; awaiting ${missing.join(' + ')}`
      )
      err.code = 'ROLLBACK_PENDING_REVIEW_AND_CI'
      err.pendingReviewAndCi = true
      err.revertPrNumber = revertPr.number
      err.revertHeadSha = revertHeadSha
      throw err
    }

    // Independent approval + trusted required CI verified -> re-verify zero intervening changes before merge
    const mergeLease = await this.credentialBroker.mintGitHubMergeToken({ repo, scope })
    try {
      this._assertFence({ fenceToken, resourceKeys: lockKeys })
      const finalBaseHead = await this._assertNoInterveningChanges({ repo, baseBranch, revertToSha, mergeSha })
      check(finalBaseHead === revertBaseSha, 'Intervening commit landed before rollback PR merge', 'ROLLBACK_INTERVENING_CHANGES')
      const mergeRes = await fetchJsonStrict({
        url: `${this.apiBase}/repos/${owner}/${name}/pulls/${revertPr.number}/merge`,
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${mergeLease.token}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'Content-Type': 'application/json',
          'User-Agent': 'rblvnt-trusted-release-dispatcher/1.0',
        },
        body: JSON.stringify({ sha: revertHeadSha, merge_method: 'merge' }),
        allowedOrigins: this.allowedOrigins,
        fetchImpl: this.fetchImpl,
        timeoutMs: this.timeoutMs,
      })
      check(mergeRes.ok && mergeRes.json?.merged === true && SHA40_RE.test(mergeRes.json?.sha || ''), 'Failed to merge verified rollback PR', 'ROLLBACK_ACTION_FAILED')
      return {
        ok: true,
        revertPrNumber: revertPr.number,
        revertCommitSha: mergeRes.json.sha,
      }
    } finally {
      await mergeLease.revoke()
    }
  }
}

/**
 * Real Cloudflare Workers Versions/Deployments API adapter:
 * - Enforces provider-boundary active lock fencing (`leaseGuard`) before BOTH
 *   POST /versions and POST /deployments (and before rollback POST /deployments).
 * - Fetches the Worker bundle pinned to exact headSha (never reading unpinned files)
 *   and verifies SHA-256 digest + #221 fail-closed packaging before uploading.
 * - Matches real Cloudflare Workers API responses (result.id + deployments versions[])
 *   and verifies actual live deployedSha from GET ${workerOrigin}/healthz (status==='ok',
 *   service==='rblvnt.agents', gitSha===headSha) with zero fallback to headSha.
 */
export class CloudflareReleaseAdapter {
  constructor({
    apiBase = 'https://api.cloudflare.com/client/v4',
    workerOrigin = 'https://agents.rblvnt.com',
    credentialBroker,
    githubAdapter = null,
    bundleProvider = null,
    leaseGuard = null,
    requireLeaseGuard = true,
    allowedOrigins = null,
    fetchImpl = globalThis.fetch,
    timeoutMs = 20000,
  } = {}) {
    this.apiBase = apiBase.replace(/\/+$/, '')
    this.workerOrigin = workerOrigin.replace(/\/+$/, '')
    this.credentialBroker = credentialBroker
    this.githubAdapter = githubAdapter
    this.bundleProvider = bundleProvider
    this.leaseGuard = leaseGuard
    this.requireLeaseGuard = Boolean(requireLeaseGuard)
    this.fetchImpl = fetchImpl
    this.timeoutMs = timeoutMs
    this.allowedOrigins = new Set(
      allowedOrigins || [
        new URL(this.apiBase).origin,
        new URL(this.workerOrigin).origin,
      ]
    )
  }

  setLeaseGuard(fn) {
    this.leaseGuard = fn
  }

  _assertFence({ fenceToken }) {
    if (this.requireLeaseGuard) {
      check(typeof this.leaseGuard === 'function', 'Active leaseGuard required on CloudflareReleaseAdapter before mutations', 'LOCK_LEASE_EXPIRED')
    }
    if (typeof this.leaseGuard === 'function') {
      this.leaseGuard({
        fenceToken,
        resourceKeys: [`repo:${ALLOWED_RELEASE_REPO}:surface:worker:${ALLOWED_WORKER_NAME}`],
      })
    }
  }

  async deployWorker({ repo = ALLOWED_RELEASE_REPO, baseBranch = null, workerName, headSha, baseSha, integrationSha, artifactDigest, fenceToken, scope }) {
    check(repo === ALLOWED_RELEASE_REPO, `Disallowed repository for Worker deploy: ${String(repo)}`, 'INVALID_REPO')
    check(workerName === ALLOWED_WORKER_NAME, `Disallowed Worker target: ${String(workerName)}`, 'INVALID_TARGET')
    check(scope === 'worker_deploy_only', `Disallowed Cloudflare deploy scope: ${String(scope)}`, 'EXCESSIVE_PRIVILEGE')
    check(SHA40_RE.test(headSha || ''), 'Valid 40-char headSha required for deployWorker', 'INVALID_SHA')
    check(SHA40_RE.test(baseSha || ''), 'Valid 40-char baseSha required for deployWorker', 'INVALID_BASE_SHA')
    check(SHA40_RE.test(integrationSha || ''), 'Valid 40-char integrationSha required for deployWorker', 'INVALID_INTEGRATION_SHA')
    check(this.credentialBroker, 'ScopedCredentialBroker required for Worker deployment', 'MISSING_CREDENTIAL')

    // Verify live integration commit [baseSha, headSha] and baseBranch head before fetching/uploading
    if (this.githubAdapter && typeof this.githubAdapter.verifyIntegrationCommit === 'function') {
      await this.githubAdapter.verifyIntegrationCommit({ repo, baseBranch, headSha, baseSha, integrationSha })
    }

    const bundle = typeof this.bundleProvider === 'function'
      ? await this.bundleProvider({ workerName, headSha, baseSha, integrationSha })
      : this.githubAdapter
        ? await fetchPinnedWorkerBundle(this.githubAdapter, { repo, headSha })
        : null
    check(bundle, 'Pinned Worker bundle provider or githubAdapter required for deployWorker', 'MISSING_BUNDLE')

    const actualDigest = computeWorkerBundleDigest(bundle)
    check(actualDigest === artifactDigest, `Worker bundle digest mismatch (expected ${artifactDigest}, got ${actualDigest})`, 'ARTIFACT_DIGEST_MISMATCH')

    const pkg = verifyWorkerPackagingAndBilling(bundle)
    check(pkg.passed === true, `Worker packaging/billing verification failed closed: ${pkg.reason}`, 'BILLING_GUARD_FAILED')

    this._assertFence({ fenceToken })
    const creds = await this.credentialBroker.acquireCloudflareDeployToken({ workerName, scope })

    const form = new FormData()
    const metadata = {
      main_module: 'worker.js',
      compatibility_date: pkg.compatibilityDate,
      keep_bindings: ['secret_text', 'plain_text', 'd1', 'ai'],
      bindings: [
        { type: 'plain_text', name: 'GIT_SHA', text: headSha },
        { type: 'plain_text', name: 'AI_BRIEF_ENABLED', text: 'false' },
      ],
      annotations: {
        'workers/message': `Authorized release ${headSha.slice(0, 8)}`,
      },
    }
    form.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }), 'metadata.json')
    for (const modName of Object.keys(bundle.modules).sort()) {
      form.append(modName, new Blob([bundle.modules[modName]], { type: 'application/javascript+module' }), modName)
    }

    // Re-assert active lock lease AND integration/base state immediately before POST /versions
    this._assertFence({ fenceToken })
    if (this.githubAdapter && typeof this.githubAdapter.verifyIntegrationCommit === 'function') {
      await this.githubAdapter.verifyIntegrationCommit({ repo, baseBranch, headSha, baseSha, integrationSha })
    }
    const uploadUrl = assertAllowedOrigin(
      `${this.apiBase}/accounts/${encodeURIComponent(creds.accountId)}/workers/scripts/${encodeURIComponent(workerName)}/versions`,
      this.allowedOrigins
    )
    const uploadRes = await this.fetchImpl(uploadUrl, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(this.timeoutMs),
      headers: { Authorization: `Bearer ${creds.token}` },
      body: form,
    })
    const uploadJson = await uploadRes.json().catch(() => null)
    check(
      uploadRes.ok && uploadJson?.success === true && typeof uploadJson?.result?.id === 'string' && uploadJson.result.id.length >= 4,
      `Cloudflare version upload failed (HTTP ${uploadRes.status})`,
      'DEPLOY_FAILED'
    )
    const versionId = uploadJson.result.id

    // Re-assert active lock lease AND integration/base state immediately before POST /deployments (traffic switch)
    this._assertFence({ fenceToken })
    if (this.githubAdapter && typeof this.githubAdapter.verifyIntegrationCommit === 'function') {
      await this.githubAdapter.verifyIntegrationCommit({ repo, baseBranch, headSha, baseSha, integrationSha })
    }
    const deployRes = await fetchJsonStrict({
      url: `${this.apiBase}/accounts/${encodeURIComponent(creds.accountId)}/workers/scripts/${encodeURIComponent(workerName)}/deployments`,
      method: 'POST',
      headers: {
        Authorization: `Bearer ${creds.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        strategy: 'percentage',
        versions: [{ version_id: versionId, percentage: 100 }],
      }),
      allowedOrigins: this.allowedOrigins,
      fetchImpl: this.fetchImpl,
      timeoutMs: this.timeoutMs,
    })
    const activeVer = deployRes.json?.result?.versions?.[0]
    check(
      deployRes.ok &&
      deployRes.json?.success === true &&
      activeVer?.version_id === versionId &&
      activeVer?.percentage === 100,
      `Cloudflare deployment activation failed or did not route 100% traffic to ${versionId} (HTTP ${deployRes.status})`,
      'DEPLOY_FAILED'
    )

    // Traffic has now switched 100% to versionId. Probe live /healthz inside try/catch so
    // any HTTP error, network error, or missing/wrong gitSha ALWAYS returns trafficSwitched:true
    // + versionId, triggering automatic recovery back to the preauthorized rollback anchor.
    let liveGitSha = null
    let healthStatus = null
    let healthOk = false
    try {
      const healthRes = await fetchJsonStrict({
        url: `${this.workerOrigin}/healthz`,
        headers: { Accept: 'application/json' },
        allowedOrigins: this.allowedOrigins,
        fetchImpl: this.fetchImpl,
        timeoutMs: this.timeoutMs,
      })
      healthStatus = healthRes.status
      healthOk = Boolean(
        healthRes.ok &&
        healthRes.json?.status === 'ok' &&
        healthRes.json?.service === 'rblvnt.agents'
      )
      if (healthOk && typeof healthRes.json?.gitSha === 'string' && healthRes.json.gitSha.trim().length > 0) {
        liveGitSha = healthRes.json.gitSha.trim()
      }
    } catch {
      healthStatus = 0
      healthOk = false
      liveGitSha = null
    }

    return {
      versionId,
      deployedSha: liveGitSha,
      trafficSwitched: true,
      healthOk,
      healthStatus,
      modulesUploaded: pkg.modulesVerified,
    }
  }

  async rollbackWorker({ workerName, versionId, fenceToken, scope }) {
    check(workerName === ALLOWED_WORKER_NAME, `Disallowed Worker target for rollback: ${String(workerName)}`, 'INVALID_TARGET')
    check(scope === 'worker_deploy_only', `Disallowed Cloudflare rollback scope: ${String(scope)}`, 'EXCESSIVE_PRIVILEGE')
    check(typeof versionId === 'string' && versionId.trim().length >= 4, 'Valid previous versionId required for rollback', 'INVALID_ROLLBACK')

    this._assertFence({ fenceToken })
    const creds = await this.credentialBroker.acquireCloudflareDeployToken({ workerName, scope })

    this._assertFence({ fenceToken })
    const res = await fetchJsonStrict({
      url: `${this.apiBase}/accounts/${encodeURIComponent(creds.accountId)}/workers/scripts/${encodeURIComponent(workerName)}/deployments`,
      method: 'POST',
      headers: {
        Authorization: `Bearer ${creds.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        strategy: 'percentage',
        versions: [{ version_id: versionId.trim(), percentage: 100 }],
      }),
      allowedOrigins: this.allowedOrigins,
      fetchImpl: this.fetchImpl,
      timeoutMs: this.timeoutMs,
    })
    check(res.ok && res.json?.success === true, `Cloudflare Worker rollback failed (HTTP ${res.status})`, 'ROLLBACK_ACTION_FAILED')
    const activeVer = res.json?.result?.versions?.[0]
    const restored = activeVer?.percentage === 100 ? activeVer?.version_id || null : null

    // Verify post-rollback live Worker /healthz recovery before reporting ok:true
    let postRollbackHealthOk = false
    let restoredGitSha = null
    if (restored === versionId.trim()) {
      try {
        const healthRes = await fetchJsonStrict({
          url: `${this.workerOrigin}/healthz`,
          headers: { Accept: 'application/json' },
          allowedOrigins: this.allowedOrigins,
          fetchImpl: this.fetchImpl,
          timeoutMs: this.timeoutMs,
        })
        const sha = typeof healthRes.json?.gitSha === 'string' ? healthRes.json.gitSha.trim() : ''
        if (healthRes.ok && healthRes.json?.status === 'ok' && healthRes.json?.service === 'rblvnt.agents' && SHA40_RE.test(sha)) {
          postRollbackHealthOk = true
          restoredGitSha = sha
        }
      } catch {
        postRollbackHealthOk = false
      }
    }

    return {
      ok: Boolean(restored === versionId.trim() && postRollbackHealthOk),
      restoredVersionId: restored,
      postRollbackHealthOk,
      restoredGitSha,
    }
  }
}

/**
 * Live #221 fail-closed zero-cost billing guard inspecting pinned Worker config/modules
 * and optional Cloudflare read-only settings before every mutation.
 */
export class LiveBillingGuardAdapter {
  constructor({
    githubAdapter,
    cloudflareApiBase = 'https://api.cloudflare.com/client/v4',
    cloudflareReadOnlyToken = null,
    cloudflareAccountId = null,
    allowedOrigins = null,
    fetchImpl = globalThis.fetch,
    timeoutMs = 15000,
  } = {}) {
    this.githubAdapter = githubAdapter
    this.cloudflareApiBase = cloudflareApiBase.replace(/\/+$/, '')
    this.cloudflareReadOnlyToken = cloudflareReadOnlyToken
    this.cloudflareAccountId = cloudflareAccountId
    this.fetchImpl = fetchImpl
    this.timeoutMs = timeoutMs
    this.allowedOrigins = new Set(allowedOrigins || [new URL(this.cloudflareApiBase).origin])
  }

  async verify({ repo, headSha, targetEnv }) {
    if (targetEnv === 'rblvnt-pages') {
      return { passed: true, estimatedMonthlyCostUsd: 0, paidTriggersDisabled: true }
    }
    try {
      const bundle = await fetchPinnedWorkerBundle(this.githubAdapter, { repo, headSha })
      const pkg = verifyWorkerPackagingAndBilling(bundle)
      if (!pkg.passed) return pkg

      if (this.cloudflareReadOnlyToken && this.cloudflareAccountId) {
        const res = await fetchJsonStrict({
          url: `${this.cloudflareApiBase}/accounts/${encodeURIComponent(this.cloudflareAccountId)}/workers/scripts/${ALLOWED_WORKER_NAME}/settings`,
          headers: { Authorization: `Bearer ${this.cloudflareReadOnlyToken}` },
          allowedOrigins: this.allowedOrigins,
          fetchImpl: this.fetchImpl,
          timeoutMs: this.timeoutMs,
        })
        if (!res.ok || !res.json?.success) {
          return { passed: false, estimatedMonthlyCostUsd: 0, paidTriggersDisabled: false, reason: `Live Cloudflare settings check failed (HTTP ${res.status})` }
        }
        const settings = res.json.result || {}
        if (settings.logpush === true) {
          return { passed: false, estimatedMonthlyCostUsd: 0, paidTriggersDisabled: false, reason: 'Live Cloudflare Worker has logpush enabled' }
        }
        for (const b of settings.bindings || []) {
          if (FORBIDDEN_CF_BINDING_TYPES.includes(b.type)) {
            return { passed: false, estimatedMonthlyCostUsd: 0, paidTriggersDisabled: false, reason: `Live Cloudflare Worker has forbidden paid binding type: ${b.type}` }
          }
        }
      }

      return { passed: true, estimatedMonthlyCostUsd: 0, paidTriggersDisabled: true }
    } catch (err) {
      return { passed: false, estimatedMonthlyCostUsd: 0, paidTriggersDisabled: false, reason: err.message }
    }
  }
}

/**
 * Live post-deploy smoke checker aligned with real rblvnt.agents/worker.js /healthz
 * contract ({ service: 'rblvnt.agents', status: 'ok', version, gitSha }) plus /mcp
 * self_help and Pages / + /lab/ CSP integrity.
 */
export class LiveSmokeRunnerAdapter {
  constructor({
    workerOrigin = 'https://agents.rblvnt.com',
    pagesOrigin = 'https://rblvnt.com',
    allowedOrigins = null,
    fetchImpl = globalThis.fetch,
    timeoutMs = 15000,
  } = {}) {
    this.workerOrigin = workerOrigin.replace(/\/+$/, '')
    this.pagesOrigin = pagesOrigin.replace(/\/+$/, '')
    this.fetchImpl = fetchImpl
    this.timeoutMs = timeoutMs
    this.allowedOrigins = new Set(
      allowedOrigins || [
        new URL(this.workerOrigin).origin,
        new URL(this.pagesOrigin).origin,
      ]
    )
  }

  async run({ target, deployedSha, workerDeployedSha = null, headSha = null, workerVersionId, mergeSha }) {
    const isWorker = target.includes('agents.rblvnt.com') || target.includes('/healthz') || target === ALLOWED_WORKER_NAME
    if (isWorker) {
      const healthRes = await fetchJsonStrict({
        url: `${this.workerOrigin}/healthz`,
        headers: { Accept: 'application/json' },
        allowedOrigins: this.allowedOrigins,
        fetchImpl: this.fetchImpl,
        timeoutMs: this.timeoutMs,
      })
      if (
        !healthRes.ok ||
        !healthRes.json ||
        healthRes.json.status !== 'ok' ||
        healthRes.json.service !== 'rblvnt.agents'
      ) {
        return { ok: false, detail: `Worker /healthz failed real contract (HTTP ${healthRes.status})` }
      }
      // ALWAYS verify live /healthz gitSha against the expected deployed Worker SHA
      // (even in rblvnt-full releases where mergeSha is also set).
      const liveSha = typeof healthRes.json.gitSha === 'string' ? healthRes.json.gitSha.trim() : ''
      if (!SHA40_RE.test(liveSha)) {
        return { ok: false, detail: 'Worker /healthz missing 40-char gitSha' }
      }
      const expectedWorkerSha = workerDeployedSha || headSha || deployedSha
      if (expectedWorkerSha && liveSha !== expectedWorkerSha) {
        return { ok: false, detail: `Worker /healthz gitSha mismatch (expected ${expectedWorkerSha}, got ${liveSha})` }
      }

      const mcpRes = await fetchJsonStrict({
        url: `${this.workerOrigin}/mcp`,
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'self_help', arguments: {} } }),
        allowedOrigins: this.allowedOrigins,
        fetchImpl: this.fetchImpl,
        timeoutMs: this.timeoutMs,
      })
      if (!mcpRes.ok || !mcpRes.json?.result || mcpRes.json.result.isError) {
        return { ok: false, detail: `Worker /mcp smoke failed (HTTP ${mcpRes.status})` }
      }
      return {
        ok: true,
        detail: `Worker /healthz status=ok gitSha=${liveSha.slice(0, 8)} (${workerVersionId || 'active'}) and /mcp self_help OK`,
      }
    }

    const homeRes = await fetchJsonStrict({
      url: `${this.pagesOrigin}/`,
      headers: { Accept: 'text/html' },
      allowedOrigins: this.allowedOrigins,
      fetchImpl: this.fetchImpl,
      timeoutMs: this.timeoutMs,
    })
    if (!homeRes.ok) return { ok: false, detail: `Pages / returned HTTP ${homeRes.status}` }

    const labRes = await fetchJsonStrict({
      url: `${this.pagesOrigin}/lab/`,
      headers: { Accept: 'text/html' },
      allowedOrigins: this.allowedOrigins,
      fetchImpl: this.fetchImpl,
      timeoutMs: this.timeoutMs,
    })
    if (!labRes.ok || !/Content-Security-Policy/i.test(labRes.text)) {
      return { ok: false, detail: `Pages /lab/ smoke failed or missing CSP (HTTP ${labRes.status})` }
    }
    return { ok: true, detail: 'Pages / and /lab/ HTTP 200 with CSP intact' }
  }
}

/**
 * Immutable Lab Notes audit receipt adapter with automatic secret redaction
 * and idempotent requestId per authorization+status.
 */
export class LabAuditAdapter {
  constructor({
    labBaseUrl = 'https://agents.rblvnt.com',
    auditToken,
    parentTicket = 311,
    credentialBroker = null,
    allowedOrigins = null,
    fetchImpl = globalThis.fetch,
    timeoutMs = 15000,
  } = {}) {
    this.labBaseUrl = labBaseUrl.replace(/\/+$/, '')
    this.auditToken = auditToken
    this.parentTicket = parentTicket
    this.credentialBroker = credentialBroker
    this.fetchImpl = fetchImpl
    this.timeoutMs = timeoutMs
    this.allowedOrigins = new Set(allowedOrigins || [new URL(this.labBaseUrl).origin])
  }

  async record(auditRecord) {
    const clean = this.credentialBroker
      ? this.credentialBroker.redact(auditRecord)
      : redactSecrets(auditRecord, [this.auditToken])

    const rollbackActionsSummary = (clean.rollback?.actions || [])
      .map(a => {
        const detail = a.restoredVersionId || a.revertCommitSha || (a.revertPrNumber ? `PR#${a.revertPrNumber}:${a.errorCode || 'pending'}` : a.errorCode || 'none')
        return `${a.action}:${a.ok ? 'ok' : 'failed'}:${detail}`
      })
      .join(', ')
    const partialSummary = (clean.partialReceipts || [])
      .map(p => `${p.action}(v=${p.versionId || 'none'},sha=${p.deployedSha || 'none'},switched=${Boolean(p.trafficSwitched)})`)
      .join(', ')

    const summaryLines = [
      `Release audit [${clean.status}] auth=${clean.authorizationId} PR=#${clean.prNumber} target=${clean.targetEnv}`,
      `Actor=${clean.actor} Approver=${clean.approver} head=${clean.headSha} base=${clean.baseSha} integration=${clean.integrationSha}`,
      `Receipts: deployedSha=${clean.deployedSha || 'none'} workerVersionId=${clean.workerVersionId || 'none'} mergeSha=${clean.mergeSha || 'none'}`,
      `Checks: ${(clean.checks || []).map(c => `${c.name}:${c.conclusion}#${c.runId}`).join(', ') || 'none'}`,
      `Rollback: ${clean.rollback ? `${clean.rollback.ok ? 'ok' : 'failed'} (${clean.rollback.abortedReason || clean.rollback.reason || 'n/a'})` : 'not-triggered'}`,
      ...(rollbackActionsSummary ? [`RollbackActions: ${rollbackActionsSummary}`] : []),
      ...(partialSummary ? [`PartialReceipts: ${partialSummary}`] : []),
      `RequiresManualIntervention: ${Boolean(clean.requiresManualIntervention)}`,
      ...(clean.errorCode ? [`Error: ${clean.errorCode} — ${clean.error || ''}`] : []),
    ]

    const res = await fetchJsonStrict({
      url: `${this.labBaseUrl}/lab`,
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.auditToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        op: 'add',
        args: {
          kind: 'report',
          parent: this.parentTicket,
          title: `Release receipt ${clean.authorizationId} (${clean.status})`,
          note: summaryLines.join('\n'),
          ref: `PR #${clean.prNumber} ${clean.headSha}`,
          tags: 'release audit receipt 311',
          requestId: `rel-audit-${clean.authorizationId}-${clean.status}`,
        },
      }),
      allowedOrigins: this.allowedOrigins,
      fetchImpl: this.fetchImpl,
      timeoutMs: this.timeoutMs,
    })
    check(res.ok && res.json && Number.isInteger(res.json.id), `Lab audit receipt post failed (HTTP ${res.status})`, 'AUDIT_LOG_FAILED')
    return { labEntryId: res.json.id, record: clean }
  }
}
