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
 * Real GitHub REST API adapter using Node 24 built-in fetch (zero dependencies).
 * Separates read-only queries from short-lived single-repo installation tokens
 * minted and revoked per merge/revert via ScopedCredentialBroker.
 */
export class GitHubReleaseAdapter {
  constructor({
    apiBase = 'https://api.github.com',
    pagesSiteBase = 'https://rblvnt.com',
    readToken = null,
    credentialBroker = null,
    allowedOrigins = null,
    fetchImpl = globalThis.fetch,
    timeoutMs = 15000,
    trustedWorkflowPaths = ['.github/workflows/test.yml'],
  } = {}) {
    this.apiBase = apiBase.replace(/\/+$/, '')
    this.pagesSiteBase = pagesSiteBase.replace(/\/+$/, '')
    this.readToken = readToken
    this.credentialBroker = credentialBroker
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

  _readHeaders() {
    const h = {
      Accept: 'application/vnd.github+json',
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
   * active enforcement, PR review + stale review dismissal, required check name
   * (main-tests / worker-tests), non-fast-forward & deletion blocks, and
   * strictly zero bypass actors.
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
          if ((p.required_approving_review_count ?? 0) >= 1 && p.dismiss_stale_reviews_on_push === true) {
            hasPullRequestRule = true
          }
        } else if (rule.type === 'required_status_checks') {
          const checks = rule.parameters?.required_status_checks || []
          if (checks.some(c => c.context === requiredCheck)) {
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
   * Fetches check runs on the pinned integration commit and verifies each check
   * originated from trusted GitHub Actions running an allowlisted workflow path.
   */
  async getChecks({ repo, sha, baseSha, integrationSha }) {
    const [owner, name] = this._assertRepo(repo)
    const targetRef = integrationSha || sha
    const res = await fetchJsonStrict({
      url: `${this.apiBase}/repos/${owner}/${name}/commits/${encodeURIComponent(targetRef)}/check-runs?per_page=100`,
      headers: this._readHeaders(),
      allowedOrigins: this.allowedOrigins,
      fetchImpl: this.fetchImpl,
      timeoutMs: this.timeoutMs,
    })
    check(res.ok && Array.isArray(res.json?.check_runs), 'Failed to fetch GitHub check runs', 'GITHUB_API_ERROR')

    const out = []
    for (const run of res.json.check_runs) {
      const isGhActions = run.app?.slug === 'github-actions'
      let trusted = false
      let runHeadSha = run.head_sha || null
      let runBaseSha = null
      let runIntegrationSha = run.head_sha || null
      let runId = String(run.id)

      if (isGhActions) {
        const workflowRunId = run.details_url?.match(/\/actions\/runs\/([0-9]+)/)?.[1] || run.check_suite?.id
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
            const wfEventOk = wf.event === 'pull_request' || wf.event === 'push'
            trusted = Boolean(wfRepoOk && wfPathOk && wfEventOk)
            if (wf.pull_requests?.[0]?.head?.sha) runHeadSha = wf.pull_requests[0].head.sha
            else if (wf.head_sha) runHeadSha = wf.head_sha
            if (wf.pull_requests?.[0]?.base?.sha) runBaseSha = wf.pull_requests[0].base.sha
            if (wf.integration_sha) runIntegrationSha = wf.integration_sha
          }
        }
      }

      // Fork PRs often omit workflow_run.pull_requests; verify merge commit parents directly
      // so integrationSha is cryptographically bound to exact (baseSha, headSha).
      if (trusted && runIntegrationSha && (!runBaseSha || !runHeadSha)) {
        const commitRes = await fetchJsonStrict({
          url: `${this.apiBase}/repos/${owner}/${name}/git/commits/${encodeURIComponent(runIntegrationSha)}`,
          headers: this._readHeaders(),
          allowedOrigins: this.allowedOrigins,
          fetchImpl: this.fetchImpl,
          timeoutMs: this.timeoutMs,
        })
        if (commitRes.ok && Array.isArray(commitRes.json?.parents) && commitRes.json.parents.length === 2) {
          const [pBase, pHead] = commitRes.json.parents.map(p => p.sha)
          if (!runBaseSha) runBaseSha = pBase
          if (!runHeadSha || runHeadSha === runIntegrationSha) runHeadSha = pHead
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
   * installation token that is revoked immediately after the merge completes.
   */
  async mergePullRequest({ repo, prNumber, expectedHeadSha, scope }) {
    const [owner, name] = this._assertRepo(repo)
    check(scope === 'repo_pr_merge_only', `Disallowed merge scope: ${String(scope)}`, 'EXCESSIVE_PRIVILEGE')
    check(this.credentialBroker, 'ScopedCredentialBroker required for PR merge', 'MISSING_CREDENTIAL')

    const lease = await this.credentialBroker.mintGitHubMergeToken({ repo, scope })
    try {
      const res = await fetchJsonStrict({
        url: `${this.apiBase}/repos/${owner}/${name}/pulls/${prNumber}/merge`,
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${lease.token}`,
          Accept: 'application/vnd.github+json',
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
   * Verifies GitHub Pages built the exact expected merge SHA and serves HTTP 200.
   * Never falls back to expectedSha if the Pages API does not confirm it.
   */
  async verifyPages({ repo, target, expectedSha }) {
    const [owner, name] = this._assertRepo(repo)
    const buildRes = await fetchJsonStrict({
      url: `${this.apiBase}/repos/${owner}/${name}/pages/builds/latest`,
      headers: this._readHeaders(),
      allowedOrigins: this.allowedOrigins,
      fetchImpl: this.fetchImpl,
      timeoutMs: this.timeoutMs,
    })
    if (!buildRes.ok || !buildRes.json || buildRes.json.status !== 'built') {
      return { ok: false, url: null, deployedSha: null }
    }
    const builtSha = typeof buildRes.json.commit === 'string' ? buildRes.json.commit : null
    const siteUrl = `${this.pagesSiteBase}/`
    const siteRes = await fetchJsonStrict({
      url: siteUrl,
      headers: { Accept: 'text/html' },
      allowedOrigins: this.allowedOrigins,
      fetchImpl: this.fetchImpl,
      timeoutMs: this.timeoutMs,
    })
    const reportedUrl = this.pagesSiteBase.startsWith('https://')
      ? siteUrl
      : `https://${target}/`
    return {
      ok: Boolean(siteRes.ok && builtSha && builtSha === expectedSha),
      url: siteRes.ok ? reportedUrl : null,
      deployedSha: builtSha,
    }
  }

  /**
   * Reverts a merged branch back to a preauthorized commit tree via a clean
   * revert PR (zero force-push) using a short-lived installation token.
   */
  async revertCommit({ repo, baseBranch, revertToSha, scope }) {
    const [owner, name] = this._assertRepo(repo)
    check(scope === 'repo_pr_merge_only', `Disallowed revert scope: ${String(scope)}`, 'EXCESSIVE_PRIVILEGE')
    check(SHA40_RE.test(revertToSha || ''), 'Valid 40-char revertToSha required', 'INVALID_SHA')
    check(this.credentialBroker, 'ScopedCredentialBroker required for revert PR', 'MISSING_CREDENTIAL')

    const lease = await this.credentialBroker.mintGitHubMergeToken({ repo, scope })
    const headers = {
      Authorization: `Bearer ${lease.token}`,
      Accept: 'application/vnd.github+json',
      'Content-Type': 'application/json',
      'User-Agent': 'rblvnt-trusted-release-dispatcher/1.0',
    }
    try {
      const currentHead = await this.getBranchHead({ repo, branch: baseBranch })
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

      const revertBranch = `rollback/${baseBranch.replace(/[^a-z0-9.-]/gi, '-')}-${revertToSha.slice(0, 8)}`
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
          body: `Automated preauthorized rollback restoring tree from verified SHA ${revertToSha}. No force push used.`,
        }),
        allowedOrigins: this.allowedOrigins,
        fetchImpl: this.fetchImpl,
        timeoutMs: this.timeoutMs,
      })
      check(prRes.ok && prRes.json?.number, 'Failed to open rollback PR', 'ROLLBACK_ACTION_FAILED')

      const mergeRes = await fetchJsonStrict({
        url: `${this.apiBase}/repos/${owner}/${name}/pulls/${prRes.json.number}/merge`,
        method: 'PUT',
        headers,
        body: JSON.stringify({ sha: newCommit.json.sha, merge_method: 'merge' }),
        allowedOrigins: this.allowedOrigins,
        fetchImpl: this.fetchImpl,
        timeoutMs: this.timeoutMs,
      })
      check(mergeRes.ok && mergeRes.json?.merged === true && SHA40_RE.test(mergeRes.json?.sha || ''), 'Failed to merge rollback PR', 'ROLLBACK_ACTION_FAILED')

      return {
        ok: true,
        revertPrNumber: prRes.json.number,
        revertCommitSha: mergeRes.json.sha,
      }
    } finally {
      await lease.revoke()
    }
  }
}

/**
 * Real Cloudflare Workers Versions/Deployments API adapter preserving existing
 * bindings/secrets, enforcing #221 fail-closed packaging and bundle digest parity,
 * and supporting exact-version rollback.
 */
export class CloudflareReleaseAdapter {
  constructor({
    apiBase = 'https://api.cloudflare.com/client/v4',
    credentialBroker,
    bundleProvider,
    allowedOrigins = null,
    fetchImpl = globalThis.fetch,
    timeoutMs = 20000,
  } = {}) {
    this.apiBase = apiBase.replace(/\/+$/, '')
    this.credentialBroker = credentialBroker
    this.bundleProvider = bundleProvider
    this.fetchImpl = fetchImpl
    this.timeoutMs = timeoutMs
    this.allowedOrigins = new Set(allowedOrigins || [new URL(this.apiBase).origin])
  }

  async deployWorker({ workerName, headSha, artifactDigest, scope }) {
    check(workerName === ALLOWED_WORKER_NAME, `Disallowed Worker target: ${String(workerName)}`, 'INVALID_TARGET')
    check(scope === 'worker_deploy_only', `Disallowed Cloudflare deploy scope: ${String(scope)}`, 'EXCESSIVE_PRIVILEGE')
    check(this.credentialBroker, 'ScopedCredentialBroker required for Worker deployment', 'MISSING_CREDENTIAL')
    check(typeof this.bundleProvider === 'function', 'bundleProvider required for Worker deployment', 'MISSING_BUNDLE')

    const bundle = await this.bundleProvider({ workerName, headSha })
    const actualDigest = computeWorkerBundleDigest(bundle)
    check(actualDigest === artifactDigest, `Worker bundle digest mismatch (expected ${artifactDigest}, got ${actualDigest})`, 'ARTIFACT_DIGEST_MISMATCH')

    const pkg = verifyWorkerPackagingAndBilling(bundle)
    check(pkg.passed === true, `Worker packaging/billing verification failed closed: ${pkg.reason}`, 'BILLING_GUARD_FAILED')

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
    check(uploadRes.ok && uploadJson?.success === true && typeof uploadJson?.result?.id === 'string', `Cloudflare version upload failed (HTTP ${uploadRes.status})`, 'DEPLOY_FAILED')
    const versionId = uploadJson.result.id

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
    check(deployRes.ok && deployRes.json?.success === true, `Cloudflare deployment activation failed (HTTP ${deployRes.status})`, 'DEPLOY_FAILED')

    const deployedSha = deployRes.json?.result?.deployed_sha || uploadJson?.result?.deployed_sha || null
    return {
      versionId,
      deployedSha,
      modulesUploaded: pkg.modulesVerified,
    }
  }

  async rollbackWorker({ workerName, versionId, scope }) {
    check(workerName === ALLOWED_WORKER_NAME, `Disallowed Worker target for rollback: ${String(workerName)}`, 'INVALID_TARGET')
    check(scope === 'worker_deploy_only', `Disallowed Cloudflare rollback scope: ${String(scope)}`, 'EXCESSIVE_PRIVILEGE')
    check(typeof versionId === 'string' && versionId.trim().length >= 4, 'Valid previous versionId required for rollback', 'INVALID_ROLLBACK')
    const creds = await this.credentialBroker.acquireCloudflareDeployToken({ workerName, scope })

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
    const restored = res.json?.result?.versions?.[0]?.version_id || null
    return {
      ok: restored === versionId.trim(),
      restoredVersionId: restored,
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
      const wranglerJsonc = await this.githubAdapter.getFileText({ repo, path: 'rblvnt.agents/wrangler.jsonc', ref: headSha })
      const workerJs = await this.githubAdapter.getFileText({ repo, path: 'rblvnt.agents/worker.js', ref: headSha })
      const modules = { 'worker.js': workerJs }
      for (const spec of extractModuleSpecifiers(workerJs)) {
        if (spec.startsWith('./') && !spec.includes('..') && ALLOWED_LOCAL_WORKER_MODULES.includes(spec)) {
          const fileName = spec.slice(2)
          modules[fileName] = await this.githubAdapter.getFileText({ repo, path: `rblvnt.agents/${fileName}`, ref: headSha })
        }
      }
      const pkg = verifyWorkerPackagingAndBilling({ wranglerJsonc, modules })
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
 * Live post-deploy smoke checker verifying Worker /healthz + /mcp and Pages HTTPS + Lab CSP.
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

  async run({ target, deployedSha, workerVersionId }) {
    const isWorker = target.includes('agents.rblvnt.com') || target.includes('/healthz') || target === ALLOWED_WORKER_NAME
    if (isWorker) {
      const healthRes = await fetchJsonStrict({
        url: `${this.workerOrigin}/healthz`,
        headers: { Accept: 'application/json' },
        allowedOrigins: this.allowedOrigins,
        fetchImpl: this.fetchImpl,
        timeoutMs: this.timeoutMs,
      })
      if (!healthRes.ok || !healthRes.json || healthRes.json.ok !== true) {
        return { ok: false, detail: `Worker /healthz failed (HTTP ${healthRes.status})` }
      }
      if (healthRes.json.gitSha && deployedSha && healthRes.json.gitSha !== deployedSha) {
        return { ok: false, detail: `Worker /healthz gitSha mismatch (expected ${deployedSha}, got ${healthRes.json.gitSha})` }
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
      if (!mcpRes.ok || !mcpRes.json?.result) {
        return { ok: false, detail: `Worker /mcp smoke failed (HTTP ${mcpRes.status})` }
      }
      return {
        ok: true,
        detail: `Worker /healthz OK (${workerVersionId || 'active'}) and /mcp self_help OK`,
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

    const summaryLines = [
      `Release audit [${clean.status}] auth=${clean.authorizationId} PR=#${clean.prNumber} target=${clean.targetEnv}`,
      `Actor=${clean.actor} Approver=${clean.approver} head=${clean.headSha} base=${clean.baseSha} integration=${clean.integrationSha}`,
      `Receipts: deployedSha=${clean.deployedSha || 'none'} workerVersionId=${clean.workerVersionId || 'none'} mergeSha=${clean.mergeSha || 'none'}`,
      `Checks: ${(clean.checks || []).map(c => `${c.name}:${c.conclusion}#${c.runId}`).join(', ') || 'none'}`,
      `Rollback: ${clean.rollback ? `${clean.rollback.ok ? 'ok' : 'failed'} (${clean.rollback.reason || 'n/a'})` : 'not-triggered'}`,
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
