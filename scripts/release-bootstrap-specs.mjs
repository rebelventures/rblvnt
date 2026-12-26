/**
 * #129 Zero-Bypass Repository Ruleset specifications, 4-publisher migration templates,
 * consumer snapshot reader map, and minimum Owner activation decisions (#311).
 *
 * Pure data + deterministic validators only — activates ZERO live rulesets,
 * workflows, permissions, or secrets.
 */

export const RULESET_MAIN_SPEC = Object.freeze({
  name: 'rblvnt-main-zero-bypass-129',
  target: 'branch',
  enforcement: 'active',
  bypass_actors: Object.freeze([]),
  conditions: Object.freeze({
    ref_name: Object.freeze({
      include: Object.freeze(['refs/heads/main']),
      exclude: Object.freeze([]),
    }),
  }),
  rules: Object.freeze([
    Object.freeze({ type: 'deletion' }),
    Object.freeze({ type: 'non_fast_forward' }),
    Object.freeze({
      type: 'pull_request',
      parameters: Object.freeze({
        required_approving_review_count: 1,
        dismiss_stale_reviews_on_push: true,
        require_code_owner_review: false,
        require_last_push_approval: true,
        required_review_thread_resolution: true,
      }),
    }),
    Object.freeze({
      type: 'required_status_checks',
      parameters: Object.freeze({
        strict_required_status_checks_policy: true,
        required_status_checks: Object.freeze([
          Object.freeze({ context: 'main-tests' }),
        ]),
      }),
    }),
  ]),
})

export const RULESET_WORKER_SPEC = Object.freeze({
  name: 'rblvnt-worker-zero-bypass-129',
  target: 'branch',
  enforcement: 'active',
  bypass_actors: Object.freeze([]),
  conditions: Object.freeze({
    ref_name: Object.freeze({
      include: Object.freeze(['refs/heads/rblvnt.agents']),
      exclude: Object.freeze([]),
    }),
  }),
  rules: Object.freeze([
    Object.freeze({ type: 'deletion' }),
    Object.freeze({ type: 'non_fast_forward' }),
    Object.freeze({
      type: 'pull_request',
      parameters: Object.freeze({
        required_approving_review_count: 1,
        dismiss_stale_reviews_on_push: true,
        require_code_owner_review: false,
        require_last_push_approval: true,
        required_review_thread_resolution: true,
      }),
    }),
    Object.freeze({
      type: 'required_status_checks',
      parameters: Object.freeze({
        strict_required_status_checks_policy: true,
        required_status_checks: Object.freeze([
          Object.freeze({ context: 'worker-tests' }),
        ]),
      }),
    }),
  ]),
})

export function validateRulesetSpec(spec, { expectedBranch, expectedCheck }) {
  const errors = []
  if (!spec || typeof spec !== 'object') return { ok: false, errors: ['Missing ruleset spec'] }
  if (spec.target !== 'branch') errors.push('target must be "branch"')
  if (spec.enforcement !== 'active') errors.push('enforcement must be "active"')
  if (!Array.isArray(spec.bypass_actors) || spec.bypass_actors.length !== 0) {
    errors.push('bypass_actors must be empty [] (zero bypass actors required per #129)')
  }
  const includes = spec.conditions?.ref_name?.include || []
  if (!includes.includes(`refs/heads/${expectedBranch}`)) {
    errors.push(`conditions.ref_name.include must contain refs/heads/${expectedBranch}`)
  }
  const rules = Array.isArray(spec.rules) ? spec.rules : []
  if (!rules.some(r => r.type === 'deletion')) errors.push('missing deletion protection rule')
  if (!rules.some(r => r.type === 'non_fast_forward')) errors.push('missing non_fast_forward protection rule')
  const prRule = rules.find(r => r.type === 'pull_request')
  if (!prRule) {
    errors.push('missing pull_request rule')
  } else {
    if ((prRule.parameters?.required_approving_review_count ?? 0) < 1) errors.push('required_approving_review_count must be >= 1')
    if (prRule.parameters?.dismiss_stale_reviews_on_push !== true) errors.push('dismiss_stale_reviews_on_push must be true')
    if (prRule.parameters?.require_last_push_approval !== true) errors.push('require_last_push_approval must be true')
  }
  const checkRule = rules.find(r => r.type === 'required_status_checks')
  if (!checkRule) {
    errors.push('missing required_status_checks rule')
  } else {
    if (checkRule.parameters?.strict_required_status_checks_policy !== true) {
      errors.push('strict_required_status_checks_policy must be true (require up-to-date branch)')
    }
    const contexts = (checkRule.parameters?.required_status_checks || []).map(c => c.context)
    if (!contexts.includes(expectedCheck)) errors.push(`missing required status check "${expectedCheck}"`)
  }
  return { ok: errors.length === 0, errors }
}

/**
 * Exact consumer snapshot reader locations that must read from `data` (with
 * checked-in baseline fallback) BEFORE Owner switches the 4 publisher workflows
 * to push exclusively to `refs/heads/data`.
 */
export const CONSUMER_READER_MIGRATION_MAP = Object.freeze([
  Object.freeze({
    branch: 'main',
    file: 'risk/dashboard.mjs',
    currentLine: 46,
    currentUrl: 'https://raw.githubusercontent.com/rebelventures/rblvnt/main/risk/',
    migratedUrl: 'https://raw.githubusercontent.com/rebelventures/rblvnt/data/risk/',
    fallbackUrl: './',
    snapshots: Object.freeze(['risk/snapshot.json', 'risk/public-series.json', 'risk/thrust.json']),
    deployOrder: 2,
  }),
  Object.freeze({
    branch: 'rblvnt.agents',
    file: 'rblvnt.agents/worker.js',
    currentLine: 110,
    currentUrl: 'https://raw.githubusercontent.com/rebelventures/rblvnt/rblvnt.agents/rblvnt.agents/apocalypse.json',
    migratedUrl: 'https://raw.githubusercontent.com/rebelventures/rblvnt/data/rblvnt.agents/apocalypse.json',
    fallbackUrl: 'https://raw.githubusercontent.com/rebelventures/rblvnt/rblvnt.agents/rblvnt.agents/apocalypse.json',
    snapshots: Object.freeze(['rblvnt.agents/apocalypse.json', 'rblvnt.agents/storefront.json']),
    deployOrder: 1,
  }),
])

/**
 * Ready-to-apply Owner templates migrating all 4 scheduled data publishers off
 * protected code branches (`main`, `rblvnt.agents`) onto the non-code `data`
 * snapshot branch. Never touches live `.github/workflows/` from this PR.
 */
export const PUBLISHER_MIGRATION_SPECS = Object.freeze([
  Object.freeze({
    workflow: '.github/workflows/risk.yml',
    oldTargetBranch: 'main',
    newTargetBranch: 'data',
    publishedPaths: Object.freeze(['risk/public-series.json', 'risk/snapshot.json']),
    migratedYaml: `name: Refresh Risk Monitor
on:
  schedule:
    - cron: '37 23 * * 1-5'
  workflow_dispatch:
permissions:
  contents: write
concurrency:
  group: rblvnt-risk-snapshot
  cancel-in-progress: false
jobs:
  refresh:
    if: github.repository == 'rebelventures/rblvnt' && github.ref == 'refs/heads/main'
    runs-on: ubuntu-latest
    timeout-minutes: 6
    steps:
      - uses: actions/checkout@d23441a48e516b6c34aea4fa41551a30e30af803 # v6
        with:
          persist-credentials: false
      - name: Calculate and test
        run: |
          node --test risk/engine.test.mjs
          python scripts/refresh-risk.test.py
          python scripts/refresh-risk.py
          node scripts/build-risk.mjs
      - name: Publish validated snapshot to data branch only
        env:
          GH_TOKEN: \${{ github.token }}
        run: |
          git config user.name "github-actions[bot]"
          git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
          gh auth setup-git
          git fetch origin data
          git worktree add /tmp/data-pub origin/data
          cp risk/public-series.json /tmp/data-pub/risk/public-series.json
          cp risk/snapshot.json /tmp/data-pub/risk/snapshot.json
          cd /tmp/data-pub
          git add -- risk/public-series.json risk/snapshot.json
          git diff --cached --quiet && exit 0
          git commit -m "Refresh website risk monitor readings"
          git push origin HEAD:refs/heads/data
`,
  }),
  Object.freeze({
    workflow: '.github/workflows/thrust.yml',
    oldTargetBranch: 'main',
    newTargetBranch: 'data',
    publishedPaths: Object.freeze(['risk/thrust.json']),
    migratedYaml: `name: Refresh Recovery Thrust
on:
  schedule:
    - cron: '43 23 * * 1-5'
  workflow_dispatch:
permissions:
  contents: write
concurrency:
  group: rblvnt-recovery-thrust
  cancel-in-progress: false
jobs:
  refresh:
    if: github.repository == 'rebelventures/rblvnt' && github.ref == 'refs/heads/main'
    runs-on: ubuntu-latest
    timeout-minutes: 6
    steps:
      - uses: actions/checkout@d23441a48e516b6c34aea4fa41551a30e30af803 # v6
        with:
          persist-credentials: false
      - run: node --test risk/engine.test.mjs scripts/refresh-thrust.test.mjs
      - run: node scripts/refresh-thrust.mjs
      - name: Publish validated aggregate to data branch only
        env:
          GH_TOKEN: \${{ github.token }}
        run: |
          git config user.name "github-actions[bot]"
          git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
          gh auth setup-git
          git fetch origin data
          git worktree add /tmp/data-pub origin/data
          cp risk/thrust.json /tmp/data-pub/risk/thrust.json
          cd /tmp/data-pub
          git add -- risk/thrust.json
          git diff --cached --quiet && exit 0
          git commit -m "Refresh Recovery Thrust signal"
          git push origin HEAD:refs/heads/data
`,
  }),
  Object.freeze({
    workflow: '.github/workflows/apocalypse.yml',
    oldTargetBranch: 'rblvnt.agents',
    newTargetBranch: 'data',
    publishedPaths: Object.freeze(['rblvnt.agents/apocalypse.json']),
    migratedYaml: `name: Refresh Apocalypse Index
on:
  schedule:
    - cron: '17 */6 * * *'
  workflow_dispatch:
permissions:
  contents: write
concurrency: apocalypse-snapshot
jobs:
  refresh:
    if: github.repository == 'rebelventures/rblvnt' && github.ref == 'refs/heads/main'
    runs-on: ubuntu-latest
    timeout-minutes: 4
    steps:
      - uses: actions/checkout@d23441a48e516b6c34aea4fa41551a30e30af803 # v6
        with:
          ref: rblvnt.agents
          fetch-depth: 0
          persist-credentials: false
      - name: Refresh, validate and save evidence
        working-directory: rblvnt.agents
        run: |
          node refresh.mjs
      - name: Publish validated snapshot to data branch only
        env:
          GH_TOKEN: \${{ github.token }}
        run: |
          git config user.name "github-actions[bot]"
          git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
          gh auth setup-git
          git fetch origin data
          git worktree add /tmp/data-pub origin/data
          cp rblvnt.agents/apocalypse.json /tmp/data-pub/rblvnt.agents/apocalypse.json
          cd /tmp/data-pub
          git add -- rblvnt.agents/apocalypse.json
          git diff --cached --quiet && exit 0
          git commit -m "Record Apocalypse Index evidence and history"
          git push origin HEAD:refs/heads/data
`,
  }),
  Object.freeze({
    workflow: '.github/workflows/storefront.yml',
    oldTargetBranch: 'rblvnt.agents',
    newTargetBranch: 'data',
    publishedPaths: Object.freeze(['rblvnt.agents/storefront.json']),
    migratedYaml: `name: Refresh storefront feeds
on:
  schedule:
    - cron: '43 */6 * * *'
  workflow_dispatch:
permissions:
  contents: write
concurrency: storefront-snapshot
jobs:
  refresh:
    if: github.repository == 'rebelventures/rblvnt' && github.ref == 'refs/heads/main'
    runs-on: ubuntu-latest
    timeout-minutes: 4
    steps:
      - uses: actions/checkout@d23441a48e516b6c34aea4fa41551a30e30af803 # v6
        with:
          ref: rblvnt.agents
          fetch-depth: 0
          persist-credentials: false
      - name: Collect dated feeds and daily issuer reports
        working-directory: rblvnt.agents
        run: |
          python -m pip install --quiet beautifulsoup4==4.13.4 PyYAML==6.0.2
          python storefront.py
      - name: Publish validated snapshot to data branch only
        env:
          GH_TOKEN: \${{ github.token }}
        run: |
          git config user.name "github-actions[bot]"
          git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
          gh auth setup-git
          git fetch origin data
          git worktree add /tmp/data-pub origin/data
          cp rblvnt.agents/storefront.json /tmp/data-pub/rblvnt.agents/storefront.json
          cd /tmp/data-pub
          git add -- rblvnt.agents/storefront.json
          git diff --cached --quiet && exit 0
          git commit -m "Refresh storefront data"
          git push origin HEAD:refs/heads/data
`,
  }),
])

export function validatePublisherMigrationSpec(spec) {
  const errors = []
  if (!spec || typeof spec.migratedYaml !== 'string') return { ok: false, errors: ['Missing migratedYaml'] }
  const y = spec.migratedYaml
  if (spec.newTargetBranch !== 'data') errors.push('newTargetBranch must be "data"')
  if (/git\s+push\s+origin\s+HEAD:(?:refs\/heads\/)?(?:main|rblvnt\.agents)\b/.test(y)) {
    errors.push('migrated workflow must not push to protected code branch main or rblvnt.agents')
  }
  if (!/git\s+push\s+origin\s+HEAD:refs\/heads\/data\b/.test(y)) {
    errors.push('migrated workflow must push strictly to refs/heads/data')
  }
  if (/pull_request_target/.test(y)) errors.push('pull_request_target is prohibited')
  if (!/persist-credentials:\s*false/.test(y)) errors.push('actions/checkout must set persist-credentials: false')
  for (const p of spec.publishedPaths || []) {
    if (!y.includes(p)) errors.push(`migrated workflow missing expected snapshot path ${p}`)
  }
  return { ok: errors.length === 0, errors }
}

/**
 * Minimal Owner (Sergio) activation decisions required ONLY after Sirena
 * completes independent review of the isolated evidence.
 */
export const OWNER_ACTIVATION_DECISIONS = Object.freeze([
  Object.freeze({
    id: 'DEC-1',
    title: 'Trusted runner host location ($0)',
    options: Object.freeze([
      'Owner-managed local/NUC Node 24 service on 127.0.0.1 with durable WAL SQLite (recommended: $0, reuses SqliteReleaseStateStore directly, zero public exposure)',
      'Private Cloudflare Tunnel / Access in front of Owner-managed Node 24 host ($0 Cloudflare Zero Trust Free for up to 50 seats)',
    ]),
    defaultSafeState: 'Disabled (RELEASE_DISPATCHER_ENABLED=false) until approved',
  }),
  Object.freeze({
    id: 'DEC-2',
    title: 'Dedicated GitHub App for short-lived PR merge authority',
    scope: 'Installed strictly on rebelventures/rblvnt with Contents: Read & Write, Pull Requests: Read & Write, Checks: Read, Metadata: Read (zero Workflows, Administration, Actions, Secrets, or Environments permissions).',
    defaultSafeState: 'Not created until approved',
  }),
  Object.freeze({
    id: 'DEC-3',
    title: 'Scoped Cloudflare Workers deploy token (separate from #211 RO token)',
    scope: 'Workers Scripts: Edit restricted to rblvnt-agents only with explicit expiration (<=90 days); zero Billing, DNS, Account Admin, D1 destructive, R2, KV, or Queues scopes.',
    defaultSafeState: 'Not created until approved',
  }),
  Object.freeze({
    id: 'DEC-4',
    title: 'Zero-bypass #129 Rulesets + 4-publisher `data` branch cutover',
    scope: 'Create non-code `data` branch, apply reviewed consumer URL fallback PRs (Worker first, site second), apply the 4 migrated publisher workflows, verify 2 clean dry runs, then activate RULESET_MAIN_SPEC and RULESET_WORKER_SPEC with bypass_actors: [].',
    defaultSafeState: 'Existing workflows and unprotected branches unchanged until approved',
  }),
  Object.freeze({
    id: 'DEC-5',
    title: 'Provision separate revocable runner identities & flip activation flag',
    scope: 'Provision distinct Sirena (approver) and Steve (requestor) identities in durable SQLite, verify healthz + isolated dry run, then set RELEASE_DISPATCHER_ENABLED=true and RELEASE_TRUSTED_RUNNER=true.',
    defaultSafeState: 'Disabled (RELEASE_DISPATCHER_ENABLED=false)',
  }),
])
