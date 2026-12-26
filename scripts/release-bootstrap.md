# Release Autonomy Activation Prerequisites, Gap Inventory & Bootstrap Plan (#311)

> **Status: DISABLED BY DEFAULT (`RELEASE_DISPATCHER_ENABLED=false`, `RELEASE_TRUSTED_RUNNER` unset).**
> Reuses merged PR `#47` (`6e3ee9f9`, `scripts/release-dispatcher.mjs`) and completes all remaining activation prerequisites per Lab Note `#420` and Handoffs `#29`/`#30`. Zero live permissions, credentials, rulesets, workflows, or production deployments are activated by this PR.

---

## 1. Gap Inventory vs. Merged PR `#47` (`6e3ee9f9`)

| Activation Prerequisite (`#420`) | Merged `#47` Baseline | Gap Filled in This PR (Disabled by Default) | Remaining Owner-Only Activation Action |
| :--- | :--- | :--- | :--- |
| **1. Protected runner outside submitted code** | Library-only `ReleaseDispatcher` class | `scripts/release-runner.mjs` (`createReleaseRunnerServer`, `assertTrustedRunnerEnvironment`): Node 24 HTTP+JSON service refusing execution unless `RELEASE_DISPATCHER_ENABLED=true`, `RELEASE_TRUSTED_RUNNER=true`, pinned `RELEASE_TRUSTED_CODE_ROOT` is outside `GITHUB_WORKSPACE`, not inside `pull_request` / `pull_request_target`, and bound to loopback or verified private TLS. | Owner chooses host (`DEC-1`) and flips flags only after Sirena review. |
| **2. Authenticated separate identities** | Static mock array in unit tests | `scripts/release-identities.mjs` (`ReleaseIdentityStore`): durable WAL SQLite registry for distinct `approver` (Sirena), `requestor` (Steve), and `owner` (Sergio) identities, bounded TTLs, instant revocation/rotation, zero shared credentials, HMAC-SHA256 signed request envelopes, and durable single-use nonce anti-replay. | Owner provisions Sirena & Steve credentials in trusted SQLite (`DEC-5`). |
| **3. Scoped short-lived execution credentials** | Mock callbacks only | `scripts/release-credentials.mjs` (`ScopedCredentialBroker`, `createGitHubAppJwt`, `redactSecrets`): RS256 GitHub App JWT (`<=60s`), single-repo `rebelventures/rblvnt` merge-only installation token minting with mandatory post-operation `DELETE /installation/token` revocation, forbidden-permission fail-closed checks, live Cloudflare `/user/tokens/verify` + expiration/scope check, and deep secret redaction. | Owner creates dedicated GitHub App (`DEC-2`) and scoped Cloudflare deploy token (`DEC-3`). |
| **4. Real GitHub, Cloudflare, Billing, Smoke & Lab adapters** | In-memory fakes only | `scripts/release-adapters.mjs`: zero-dependency Node 24 `fetch` adapters (`redirect: 'error'`, timeouts, strict origin allowlists) for GitHub PR/reviews/rulesets/trusted check runs/merge/Pages/revert-PR, Cloudflare Workers Versions multipart upload (preserving bindings/secrets via `keep_bindings`) + exact-version rollback, live `#221` billing/packaging guard, live `/healthz` + `/mcp` + Pages CSP smoke runner, and idempotent Lab Notes audit receipts. | None in code; Owner supplies runtime credentials to trusted host. |
| **5. Shared durable authorization & locking** | `SqliteReleaseStateStore` in `#47` | Reused verbatim (`scripts/release-dispatcher.mjs` untouched) and wired into `createReleaseRunnerServer` alongside durable `ReleaseIdentityStore` sharing the same WAL/FULL SQLite file across restarts. | Mount persistent local/volume path on trusted host. |
| **6. `#129` zero-bypass rulesets & 4-publisher migration** | Prose checklist in `quality-gates.md` / `release-autonomy.md` | `scripts/release-bootstrap-specs.mjs`: exact GitHub Ruleset JSON payloads (`RULESET_MAIN_SPEC`, `RULESET_WORKER_SPEC` with `bypass_actors: []`), exact consumer reader map (`risk/dashboard.mjs:46`, `rblvnt.agents/worker.js:110`), ready-to-apply migrated YAML templates for all 4 publishers (`risk.yml`, `thrust.yml`, `apocalypse.yml`, `storefront.yml`) validated against `#221` `validateWorkflowYaml` and zero-push-to-code-branch invariants. | Owner creates `data` branch, merges consumer fallback PRs, applies 4 workflow updates, verifies dry runs, and activates zero-bypass Rulesets (`DEC-4`). |

---

## 2. Isolated Verification Coverage (`scripts/release-infra.test.mjs`)

All verification runs hermetically in `main-tests` CI (Node 24 + `node:sqlite` + local loopback `127.0.0.1` HTTP servers, zero external network or live credentials):

- **Default-disabled & trust-boundary enforcement:** `/healthz` reports `enabled: false`; mutating routes return `503 DISPATCHER_DISABLED`; running inside `GITHUB_WORKSPACE` or `pull_request` fails closed (`UNTRUSTED_CODE_ROOT` / `UNTRUSTED_ORIGIN`).
- **Separate identities & signed envelopes:** distinct Sirena (`approver`), Steve (`requestor`), and Owner credentials; cross-role calls rejected (`403 FORBIDDEN_ROLE`); tampered HMAC rejected (`401 INVALID_SIGNATURE`); nonce replay rejected (`401 NONCE_REPLAY`); instant revocation & rotation verified.
- **Scoped short-lived credentials:** real RS256 JWT verified with ephemeral runtime-generated RSA keypair; GitHub merge token strictly restricted to `rebelventures/rblvnt` and revoked via `DELETE /installation/token` after every merge/revert; forbidden permissions (`workflows`, `administration`, `secrets`) and multi-repo tokens rejected; inactive/unbounded/forbidden-scope Cloudflare tokens rejected; zero secrets leaked in responses or Lab audit receipts.
- **Full isolated end-to-end success:** Sirena authorizes via signed `POST /v1/authorizations` -> Steve executes via signed `POST /v1/releases` -> real HTTP adapters execute `deploy_worker` (verifying bundle SHA-256 + `#221` fail-closed config + preserving secrets/bindings) -> `merge_pr` -> `verify_pages` -> `smoke_check` (`/healthz` + `/mcp`) -> immutable Lab Notes audit receipt recorded with verified `versionId`, `mergeSha`, `deployedSha`, and `labEntryId`.
- **Negative rejections (zero mutations):** self-approval (`SELF_APPROVAL`), `#129` ruleset bypass (`BYPASS_DETECTED`), stale/drifted head or base SHA (`STALE_SHA`, `BASE_DRIFT`), withdrawn/revoked authorization (`AUTH_REVOKED`), withdrawn GitHub review (`CHANGES_REQUESTED`), replayed authorization across full server restart (`AUTH_REPLAY`), failed or untrusted third-party CI check (`CI_FAILED`), wrong target / plan tampering (`BINDING_MISMATCH`), and `#221` billing exposure (non-empty `crons`, `AI_BRIEF_ENABLED="true"`, `r2_buckets`, live `logpush: true` -> `BILLING_GUARD_FAILED`).
- **Automated rollback & audit receipts:** failed post-deploy `/healthz` triggers preauthorized `rollback_worker` (restoring exact previous version ID `9f2c3305-b94d-49c6-890b-cbe514055aaf`) and clean `revert_pr` (zero force push, verified 40-hex `revertCommitSha`) and records complete `rolled_back` audit receipts in Lab Notes.
- **`#129` rulesets & 4-publisher specs:** programmatically validates `RULESET_MAIN_SPEC`, `RULESET_WORKER_SPEC` (`bypass_actors: []`, `main-tests`, `worker-tests`), and all 4 migrated publisher workflows (`risk.yml`, `thrust.yml`, `apocalypse.yml`, `storefront.yml`) against `#221` `validateWorkflowYaml`.

---

## 3. Ordered Bootstrap Plan (Zero Live Changes Until Approved)

1. **Phase 0 — Independent Engineering Review (Sirena):**
   - Review this disabled draft PR, `main-tests` CI run, and `#34` reconciled Worker draft PR + `worker-tests` CI run.
   - Confirm all negative tests, rollback proofs, and zero-cost invariants pass.
2. **Phase 1 — Owner Activation Decisions (Sergio):**
   - Confirm minimal decisions `DEC-1` through `DEC-5` below (all `$0`).
3. **Phase 2 — Credential & Identity Provisioning (Owner only, zero agent access to root credentials):**
   - Create dedicated GitHub App (`DEC-2`) installed ONLY on `rebelventures/rblvnt` with `contents: write`, `pull_requests: write`, `checks: read`, `metadata: read`. Store App ID, Installation ID, and private key exclusively on the protected trusted runner host.
   - Create scoped Cloudflare API token (`DEC-3`) limited strictly to `Workers Scripts: Edit` on `rblvnt-agents` with `<=90d` expiration (separate from `#211` read-only `rblvnt-cf-ro-steve`).
   - Provision separate revocable runner identities for Sirena (`approver`), Steve (`requestor`), and Owner (`owner`) in durable SQLite on the trusted host.
4. **Phase 3 — `#129` Zero-Bypass Branch Protections & 4-Publisher Cutover:**
   - Seed non-code `data` branch with the 5 validated JSON snapshots (`risk/public-series.json`, `risk/snapshot.json`, `risk/thrust.json`, `rblvnt.agents/apocalypse.json`, `rblvnt.agents/storefront.json`).
   - Merge reviewed consumer fallback PRs (Worker `rblvnt.agents/worker.js` first, site `risk/dashboard.mjs` second) reading `data` with baseline fallback.
   - Apply the 4 validated publisher workflow templates (`PUBLISHER_MIGRATION_SPECS`) to `.github/workflows/{risk,thrust,apocalypse,storefront}.yml` and verify clean `workflow_dispatch` runs writing solely to `refs/heads/data`.
   - Activate `RULESET_MAIN_SPEC` (`main-tests`) and `RULESET_WORKER_SPEC` (`worker-tests`) with `bypass_actors: []`, and run the `#129` negative merge-block check.
5. **Phase 4 — Enable Protected Trusted Runner:**
   - Pin trusted checkout outside any PR workspace (`RELEASE_TRUSTED_CODE_ROOT`), confirm `/healthz` reports `durableState: true`, then set `RELEASE_DISPATCHER_ENABLED=true` and `RELEASE_TRUSTED_RUNNER=true`.
6. **Phase 5 — First Supervised Release (Separate Exact Sirena Approval Required):**
   - Sirena reviews and authorizes exact head/base/integration SHAs for reconciled `#34` combined Worker (`rblvnt.agents`, preserving v41 `9f2c3305-b94d-49c6-890b-cbe514055aaf` rollback anchor, `crons: []`, `AI_BRIEF_ENABLED: "false"`).
   - Steve executes Worker release via trusted runner -> verifies `/healthz`, queue counts, and MCP health -> records receipt in Lab Notes.
   - Only after live Worker health passes and Sirena revalidates, Steve executes `#49` Lab UI release (`main`) -> verifies GitHub Pages & `/lab/` CSP -> records receipt in Lab Notes. Stop immediately on any drift or failure.

---

## 4. Minimum Owner Decisions Required (Sergio)

| ID | Decision | Recommended `$0` Option | Impact if Deferred |
| :--- | :--- | :--- | :--- |
| **`DEC-1`** | Trusted runner host boundary | Owner-managed Node 24 host on `127.0.0.1` with WAL SQLite (optional Cloudflare Zero Trust Free tunnel if remote Sirena/Steve access is desired) | Runner stays disabled (`false`) |
| **`DEC-2`** | Dedicated single-repo GitHub App | Install strictly on `rebelventures/rblvnt` (`contents:write`, `pull_requests:write`, `checks:read`, `metadata:read`; zero workflows/admin/secrets) | PR merges remain manual |
| **`DEC-3`** | Scoped Cloudflare deploy token | `Workers Scripts: Edit` on `rblvnt-agents` only, `<=90d` TTL, zero Billing/DNS/D1-destructive/R2/KV/Queues | Worker uploads remain manual |
| **`DEC-4`** | `#129` zero-bypass Rulesets & `data` branch | Create `data` branch, apply 4 migrated publisher workflows, activate `RULESET_MAIN_SPEC` & `RULESET_WORKER_SPEC` (`bypass_actors: []`) | Dispatcher rejects releases (`UNPROTECTED_BRANCH`) |
| **`DEC-5`** | Identity provisioning & activation toggle | Provision separate Sirena (`approver`) + Steve (`requestor`) tokens and enable `RELEASE_DISPATCHER_ENABLED=true` after Sirena review | Production hold remains in place |
