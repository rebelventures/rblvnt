# Release Autonomy Activation Prerequisites, Gap Inventory & Bootstrap Plan (#311)

> **Status: DISABLED BY DEFAULT & PRE-REVIEW (`RELEASE_DISPATCHER_ENABLED=false`, `RELEASE_TRUSTED_RUNNER` unset).**
> Reuses merged PR `#47` (`6e3ee9f9`, `scripts/release-dispatcher.mjs`) and addresses all four findings from Sirena review `6515683859` (`#430`). **No activation recommendation or Owner activation action is requested until Sirena completes independent re-review.** Zero live permissions, credentials, rulesets, workflows, or production deployments are activated by this PR.

---

## 1. Security & Contract Hardening (Addressing Review `6515683859`)

1. **Verified Effective Token Scope & Bounded TTL (`scripts/release-credentials.mjs`):**
   - **GitHub App installation tokens:** strict exact-key permission allowlist (rejects ANY extra permission key beyond `{ contents, pull_requests, checks, metadata }`, not just a blocklist), explicit single-repo enumeration (`rebelventures/rblvnt`), short-lived TTL ceiling (`<= 65 minutes`), and mandatory `DELETE /installation/token` revocation in `finally`.
   - **Cloudflare Worker-deploy token:** real Cloudflare `GET /user/tokens/verify` omits scope arrays, so the broker enforces bounded TTL (`expires_on <= 90 days`), runs **four live negative-capability probes** confirming HTTP `401`/`403` on Billing (`/accounts/{id}/billing/profile`), DNS/Zones (`/zones`), D1 Admin (`/accounts/{id}/d1/database`), and Account Tokens (`/accounts/{id}/tokens`), and confirms target Worker `/settings` reachability with `logpush: false` and zero paid bindings.
2. **Review- and CI-Compliant `#129` Rollback (`scripts/release-adapters.mjs`):**
   - **Worker rollback (`rollback_worker`):** restores exact preauthorized previous Worker version ID via Cloudflare Workers Deployments API (`100%` percentage routing) with active lease fencing.
   - **GitHub PR rollback (`revert_pr`):** never force-pushes and **never attempts an illegal bypass merge** under zero-bypass `#129` rulesets. Opens a clean revert PR (`rollback/<branch>-<sha8>`), checks live `#129` rulesets, independent exact-head approval, and passing trusted `main-tests`/`worker-tests` CI. When review or CI is not yet complete (the real immediate post-smoke case), stops without calling merge and returns `ROLLBACK_PENDING_REVIEW_AND_CI` with the exact `revertPrNumber` and `revertHeadSha` preserved in Lab audit receipts. Merges ONLY once live independent review + trusted CI are verified green.
3. **Binding & Lease Enforcement Through Every Provider Call (`scripts/release-adapters.mjs`, `scripts/release-runner.mjs`):**
   - `validateTargetAndPlanBinding` enforces strict `targetEnv` <-> `baseBranch` <-> step/rollback target compatibility on both `/v1/authorizations` and `/v1/releases` (blocking cross-target smuggling such as `deploy_worker` on `rblvnt-pages` or `verify_pages` on `rblvnt-agents`).
   - `createActiveFenceGuard` wires durable SQLite active lock verification directly into `GitHubReleaseAdapter` and `CloudflareReleaseAdapter`, re-checking the monotonic `fenceToken` immediately before `POST /versions`, `POST /deployments`, `PUT /pulls/:n/merge`, and rollback mutations (`LOCK_LEASE_EXPIRED` if expired or superseded).
   - `GitHubReleaseAdapter.mergePullRequest` re-verifies live PR `headSha`, `baseSha`, and `integrationSha` at the provider boundary before minting merge tokens; `CloudflareReleaseAdapter.deployWorker` fetches the multi-module bundle directly from pinned `headSha` via GitHub Contents API, checks `computeWorkerBundleDigest`, and verifies actual live `deployedSha` from the real `rblvnt.agents` `/healthz` contract (`{ service: 'rblvnt.agents', status: 'ok', gitSha }`) with zero synthetic Cloudflare fields and zero fallback to `headSha`.
4. **Actual Cryptographic Trusted Code Pin (`scripts/release-runner.mjs`):**
   - `assertTrustedRunnerEnvironment` resolves `fs.realpathSync` on both `RELEASE_TRUSTED_CODE_ROOT` and the **actual loaded module directory** (`import.meta.url`), blocks symlink escapes and `GITHUB_WORKSPACE` / `pull_request` contexts, rejects `NODE_OPTIONS` preload/loader injection (`--import`/`--loader`/`-r`), and verifies `RELEASE_TRUSTED_COMMIT_SHA` plus a live byte-for-byte SHA-256 manifest (`RELEASE_TRUSTED_MANIFEST_SHA256`) across all 6 loaded runner modules on every request (`CODE_PIN_MISMATCH` on any 1-byte tamper).

---

## 2. Realistic Provider Contracts Verified (`scripts/release-infra.test.mjs`)

- **GitHub REST:** check runs queried on `headSha` (`/commits/{headSha}/check-runs`) with `app.slug === 'github-actions'`, `/actions/runs/{runId}` path/repo/head verification, `/git/commits/{integrationSha}` 2-parent `[baseSha, headSha]` verification, and base commit timestamp freshness check rejecting stale-base CI; GitHub Pages verified via `deployments?environment=github-pages` + `/statuses` (Actions Pages) with fallback to `pages/builds/latest`.
- **Cloudflare Workers API:** `/user/tokens/verify` returning real payload (no `scopes` array), negative capability probes returning `403`, `/versions` returning real `{ success: true, result: { id } }` (no synthetic `deployed_sha`), `/deployments` returning `{ success: true, result: { versions: [{ version_id, percentage: 100 }] } }`, and live Worker `/healthz` returning exact `rblvnt.agents/worker.js` shape `{ service: 'rblvnt.agents', version: '1.3.4', status: 'ok', gitSha }`.

---

## 3. Ordered Bootstrap Reference (Hold Until Independent Review Passes)

1. **Phase 0 — Independent Re-Review (Sirena):** Review this disabled draft PR and fresh `main-tests` CI evidence. No activation recommendation or live changes until review passes.
2. **Phase 1 — Owner Decisions (Only After Sirena Approval):** Confirm `DEC-1`..`DEC-5` (`scripts/release-bootstrap-specs.mjs`) for `$0` trusted host, dedicated single-repo GitHub App, scoped `<=90d` Cloudflare Workers Scripts Edit token, `data` branch + 4-publisher cutover + zero-bypass `#129` rulesets, and separate Sirena/Steve identity provisioning.
3. **Phase 2 — Supervised First Release (Separate Exact Approval):** After activation, Sirena authorizes exact SHAs for code-approved combined Worker PR `#51` (`5d82c81b`, preserving live v41 rollback anchor `9f2c3305-b94d-49c6-890b-cbe514055aaf`), Steve executes Worker-first and verifies live health/queue endpoints, then releases `#49` Lab UI only after revalidation.
