# Automated Engineering Quality Gates & Zero-Bypass Branch Protection (#204 & #129)

This document separates **deterministic CI test coverage** (`scripts/quality-gates.test.mjs`) from **branch protection enforcement** (Owner-activated GitHub Repository Rulesets coordinated with `#129` and `#311`). No repository settings, Rulesets, or `.github/workflows/` files are modified or activated by this draft.

---

## 1. Deterministic Test Coverage vs. Branch Protection Enforcement

| Layer | Current Status | Scope |
|---|---|---|
| **Deterministic CI Test Coverage** | Active when maintainer authorizes PR checks | Runs `scripts/quality-gates.test.mjs`, site tests, Python tests, PowerShell suites, and Worker suites; reports pass/fail status checks |
| **Branch Protection Enforcement (`#129`)** | **Not yet enabled** (Owner activation after publisher migration) | GitHub Repository Rulesets requiring PR review + passing required checks on `main` and `rblvnt.agents` with **zero bypass actors** |
| **Autonomous Release Controls (`#311`)** | Separate disabled-by-default PR | Trusted dispatcher enforcing exact-head Sirena approval, single-use authorization, CI verification, billing guards, and rollback |

### Observed Required Check Names per Target Branch

| Target Branch | Workflow Name & File | Exact Observed Required Check Name | Test Command |
|---|---|---|---|
| `main` | `Site tests` (`.github/workflows/test.yml`) | **`main-tests`** | `node --test scripts/*.test.mjs risk/engine.test.mjs`, `python scripts/refresh-risk.test.py`, `pwsh scripts/*.test.ps1` |
| `rblvnt.agents` | `Worker tests` (`.github/workflows/test.yml` on `rblvnt.agents`) | **`worker-tests`** | `node --test` inside `rblvnt.agents/` (Node 24 + `node:sqlite`) |

### Reserved for Independent Lead / Owner Review
- Auth, OAuth, CORS, CSP, and privilege-boundary changes.
- Cloudflare bindings, Wrangler settings, Worker schedules, and surprise-billing controls (`#221`).
- D1 schema migrations and backward-compatibility ordering (`rblvnt.agents` Worker first, `main` UI second).
- External data source licensing, Terms of Use, and reuse rights.
- Repository Rulesets, branch protections, and `.github/workflows/` changes.

---

## 2. Default Zero-Bypass Branch Protection Architecture (`#129` & `#311`)

**Policy:** Neither `main` nor `rblvnt.agents` may configure a Ruleset bypass list (no publisher app bypass, no bot bypass, no optional Repository Admin exception).

> **Why bypasses are rejected:** Any actor on a Ruleset bypass list with `contents: write` holds repository-wide write authority over the protected branch. Restricting staged paths with `git add -- <file>` inside a workflow script is only an in-script convention — it does **not** constrain repository-wide write authority at the GitHub enforcement layer.

### Default No-Bypass Publication Design: Dedicated `data` Snapshot Branch

To enforce mandatory PRs, independent review, and passing required checks (`main-tests` on `main`, `worker-tests` on `rblvnt.agents`) with **zero bypasses**, automated snapshot writers publish strictly to a dedicated, non-code `data` branch rather than pushing directly to protected code branches:

1. **Code branches (`main`, `rblvnt.agents`):**
   - Protected by GitHub Repository Rulesets with **zero bypass actors**:
     - Require pull request before merging (no direct pushes).
     - Require independent exact-head approval and dismiss stale approvals on new commits.
     - Require status checks to pass before merging: `main-tests` (for `main`), `worker-tests` (for `rblvnt.agents`).
     - Require branches to be up to date before merging.
     - Block force pushes and branch deletion.
2. **Snapshot branch (`data`):**
   - Holds **only** machine-generated JSON data snapshots (never HTML, JS, CSS, Worker code, or `.github/workflows/`).
   - Scheduled publishers push validated JSON outputs to `refs/heads/data` using minimal branch-scoped ref checks; `main` and `rblvnt.agents` never accept unreviewed pushes from scheduled jobs.
   - Consumers read the published JSON snapshots from `https://raw.githubusercontent.com/rebelventures/rblvnt/data/<path>` (or a reviewed same-origin Worker cache proxy) with fallback to the last checked-in baseline on `main`/`rblvnt.agents`.

---

## 3. Pre-Enforcement Migration, Dry-Run & Rollback Plan (All Four Scheduled Publishers)

All four existing scheduled publishers must complete migration, dry-run validation, and rollback verification **before** Owner activates the zero-bypass Rulesets on `main` and `rblvnt.agents`:

| # | Publisher Workflow | Current Target & Files | Migrated No-Bypass Target (`data` branch) | Dry-Run Check (Before Enforcement) | Rollback Procedure |
|---|---|---|---|---|---|
| 1 | `.github/workflows/risk.yml` | `main`: `risk/public-series.json`, `risk/snapshot.json` | `data`: `risk/public-series.json`, `risk/snapshot.json` | Run `workflow_dispatch` writing to `data`; verify `risk/engine.test.mjs`, `refresh-risk.test.py`, JSON schema, and browser dashboard fetch + baseline fallback | Revert `risk/` reader URL via reviewed PR (fallback to baseline on `main`), pause `risk.yml` schedule if needed; do **not** add Ruleset bypasses |
| 2 | `.github/workflows/thrust.yml` | `main`: `risk/thrust.json` | `data`: `risk/thrust.json` | Run `workflow_dispatch` writing to `data`; verify `refresh-thrust.test.mjs`, JSON validity, and Recovery Thrust rendering | Revert reader ref via reviewed PR (last baseline remains valid), disable `thrust.yml` schedule via PR; keep Ruleset intact |
| 3 | `.github/workflows/apocalypse.yml` | `rblvnt.agents`: `rblvnt.agents/apocalypse.json` | `data`: `rblvnt.agents/apocalypse.json` | Run `workflow_dispatch` writing to `data`; verify `refresh.mjs` validation and Worker `/mcp` `apocalypse_meter` reading `data` with fallback | Point Worker snapshot constant back to `rblvnt.agents` baseline via reviewed Worker deploy; pause `apocalypse.yml` schedule; keep Ruleset intact |
| 4 | `.github/workflows/storefront.yml` | `rblvnt.agents`: `rblvnt.agents/storefront.json` | `data`: `rblvnt.agents/storefront.json` | Run `workflow_dispatch` writing to `data`; verify `storefront.py` output, `/store` API, and `check-storefront-browser.yml` WebKit check | Revert Worker storefront snapshot ref via reviewed Worker deploy; pause `storefront.yml` schedule; keep Ruleset intact |

### Migration Sequencing Gate
1. Create `data` branch seeded with the 5 validated JSON snapshots only (no code or workflows).
2. Deploy consumer read updates with safe fallback (Worker first on `rblvnt.agents`, site second on `main`) via normal reviewed PRs.
3. Migrate all four publisher workflows (Sirena/Owner PR) to push validated snapshots to `data` instead of `main`/`rblvnt.agents`.
4. Run a `workflow_dispatch` **dry run** on all four workflows and verify fresh data renders on `rblvnt.com` and `agents.rblvnt.com` while zero commits hit `main` or `rblvnt.agents`.
5. Only after all four publishers pass dry-run verification, Owner enables the zero-bypass Rulesets on `main` (`main-tests`) and `rblvnt.agents` (`worker-tests`).

---

## 4. Post-Enforcement Verification Protocol (`#129` Acceptance Criterion)

After Owner enables the zero-bypass Rulesets on `main` and `rblvnt.agents`:
1. Open a temporary test PR against `main` with an intentionally failing `node:test` assertion; confirm **`main-tests`** fails and GitHub blocks merge with **zero** bypass options. Close PR and delete branch.
2. Open a temporary test PR against `rblvnt.agents` with an intentionally failing `node:test` assertion; confirm **`worker-tests`** fails and GitHub blocks merge with **zero** bypass options. Close PR and delete branch.
3. Verify direct push attempts to `main` and `rblvnt.agents` are rejected by GitHub Rulesets.
4. Trigger `workflow_dispatch` on all four migrated publishers (`risk.yml`, `thrust.yml`, `apocalypse.yml`, `storefront.yml`) and verify all four update `data` cleanly while `main` and `rblvnt.agents` remain protected.
5. Record run URLs and verification evidence in Lab Notes `#129` before closing `#129`.
