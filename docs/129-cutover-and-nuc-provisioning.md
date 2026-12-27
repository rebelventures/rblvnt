# #129 Data-Branch Cutover & NUC11PAHi7 Release Runner Provisioning

> **Status:** Staged $0 setup only. Current publishers/readers remain live. Zero workflow edits, zero live grants, zero ruleset enforcement, zero deployments, and `RELEASE_DISPATCHER_ENABLED=false`.
> **Seeded `data` branch:** `1ead3a2b9f12d37b30150e74f526fb799a1d6a1d` (must be refreshed and verified current across all 5 snapshots immediately before enabling primary reads — see §3).
> **Worker PR `#55`:** Approved by Sirena (`2f530558`, review `6518140708`, `worker-tests` 82/82), stacked on `#51`.

---

## 1. Reader Fallback Order (Worker First, Site Second)

### 1A. Site Reader (`risk/dashboard.mjs` — included in PR `#54`)
- Primary: `https://raw.githubusercontent.com/rebelventures/rblvnt/data/risk/{snapshot,public-series,thrust}.json`
- Fallback 1: `./{file}` (GitHub Pages baseline)
- Fallback 2: `https://raw.githubusercontent.com/rebelventures/rblvnt/main/risk/{file}`

### 1B. Worker Reader (`rblvnt.agents/worker.js` — delivered & approved in PR `#55`)
- Primary: `https://raw.githubusercontent.com/rebelventures/rblvnt/data/rblvnt.agents/{apocalypse,storefront}.json`
- Fallback: `https://raw.githubusercontent.com/rebelventures/rblvnt/rblvnt.agents/rblvnt.agents/{apocalypse,storefront}.json`
- Preserves `#51` (`#221` Surprise Billing Protection + `#222`/`#223` `lab-queue.js`).

---

## 2. Four Publisher Migration Drafts (Owner / Sirena Review Only — `.github/workflows/` Untouched)

All four publisher drafts enforce:
1. **Preserved path-filtered `push:` triggers** matching live workflows on `main`.
2. **Pre-generation seeding from `origin/data`** (`git fetch origin data` + `git show origin/data:<path>`) BEFORE running each generator so prior history, ranks, daily filing throttle, last-good feeds, observations, `lastFullSuccessAt`, and Thrust date monotonicity are preserved.
3. **Collision-safe bounded non-force publish retries** (`for attempt in 1 2 3`, zero force push):
   - Unrelated concurrent updates on `origin/data` (`CUR_BLOB == BASE_BLOB` for owned files): reapply cleanly atop the new `origin/data` worktree so **both** updates survive.
   - Same-file drift (`CUR_BLOB != BASE_BLOB`): re-seed from new `origin/data` and **recompute** before retrying; stop fail-closed after 3 attempts.
4. **Pinned `actions/checkout@d23441a48e516b6c34aea4fa41551a30e30af803`** (`persist-credentials: false`), strict push to `HEAD:refs/heads/data`, zero push to `main` or `rblvnt.agents`.

### 2A. `.github/workflows/risk.yml` (`risk/public-series.json`, `risk/snapshot.json`)
```yaml
# publisher:risk.yml
name: Refresh Risk Monitor
on:
  schedule:
    - cron: '37 23 * * 1-5'
  workflow_dispatch:
  push:
    branches: [main]
    paths:
      - '.github/workflows/risk.yml'
      - 'risk/engine.mjs'
      - 'risk/engine.test.mjs'
      - 'scripts/refresh-risk.test.py'
      - 'scripts/refresh-risk.py'
      - 'scripts/build-risk.mjs'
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
      - name: Seed latest validated data baseline before calculation
        run: |
          git fetch origin data
          git show origin/data:risk/public-series.json > risk/public-series.json
          git show origin/data:risk/snapshot.json > risk/snapshot.json
          echo "BASE_BLOB_1=$(git rev-parse origin/data:risk/public-series.json)" >> "$GITHUB_ENV"
          echo "BASE_BLOB_2=$(git rev-parse origin/data:risk/snapshot.json)" >> "$GITHUB_ENV"
      - name: Calculate and test
        run: |
          node --test risk/engine.test.mjs
          python scripts/refresh-risk.test.py
          python scripts/refresh-risk.py
          node scripts/build-risk.mjs
      - name: Publish validated snapshot to data branch (collision-safe, non-force)
        env:
          GH_TOKEN: ${{ github.token }}
        run: |
          git config user.name "github-actions[bot]"
          git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
          gh auth setup-git
          for attempt in 1 2 3; do
            git fetch origin data
            CUR_BLOB_1=$(git rev-parse origin/data:risk/public-series.json)
            CUR_BLOB_2=$(git rev-parse origin/data:risk/snapshot.json)
            if [ "$CUR_BLOB_1" != "$BASE_BLOB_1" ] || [ "$CUR_BLOB_2" != "$BASE_BLOB_2" ]; then
              echo "Same-file drift detected on attempt $attempt; re-seeding from origin/data and recomputing"
              git show origin/data:risk/public-series.json > risk/public-series.json
              git show origin/data:risk/snapshot.json > risk/snapshot.json
              BASE_BLOB_1="$CUR_BLOB_1"
              BASE_BLOB_2="$CUR_BLOB_2"
              python scripts/refresh-risk.py
              node scripts/build-risk.mjs
            fi
            rm -rf /tmp/data-pub && git worktree prune
            git worktree add --detach /tmp/data-pub origin/data
            cp risk/public-series.json /tmp/data-pub/risk/public-series.json
            cp risk/snapshot.json /tmp/data-pub/risk/snapshot.json
            (
              cd /tmp/data-pub
              git add -- risk/public-series.json risk/snapshot.json
              git diff --cached --quiet && exit 0
              git commit -m "Refresh website risk monitor readings"
              git push origin HEAD:refs/heads/data
            ) && exit 0
            echo "Push rejected on attempt $attempt; retrying bounded non-force publish"
          done
          echo "Bounded non-force publish failed after 3 attempts" >&2
          exit 1
```

### 2B. `.github/workflows/thrust.yml` (`risk/thrust.json`)
```yaml
# publisher:thrust.yml
name: Refresh Recovery Thrust
on:
  schedule:
    - cron: '43 23 * * 1-5'
  workflow_dispatch:
  push:
    branches: [main]
    paths:
      - '.github/workflows/thrust.yml'
      - 'scripts/refresh-thrust.mjs'
      - 'scripts/refresh-thrust.test.mjs'
      - 'risk/engine.mjs'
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
      - name: Seed latest validated data baseline before calculation
        run: |
          git fetch origin data
          git show origin/data:risk/thrust.json > risk/thrust.json
          echo "BASE_BLOB_1=$(git rev-parse origin/data:risk/thrust.json)" >> "$GITHUB_ENV"
      - run: node --test risk/engine.test.mjs scripts/refresh-thrust.test.mjs
      - run: node scripts/refresh-thrust.mjs
      - name: Publish validated aggregate to data branch (collision-safe, non-force)
        env:
          GH_TOKEN: ${{ github.token }}
        run: |
          git config user.name "github-actions[bot]"
          git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
          gh auth setup-git
          for attempt in 1 2 3; do
            git fetch origin data
            CUR_BLOB_1=$(git rev-parse origin/data:risk/thrust.json)
            if [ "$CUR_BLOB_1" != "$BASE_BLOB_1" ]; then
              echo "Same-file drift detected on attempt $attempt; re-seeding from origin/data and recomputing"
              git show origin/data:risk/thrust.json > risk/thrust.json
              BASE_BLOB_1="$CUR_BLOB_1"
              node scripts/refresh-thrust.mjs
            fi
            rm -rf /tmp/data-pub && git worktree prune
            git worktree add --detach /tmp/data-pub origin/data
            cp risk/thrust.json /tmp/data-pub/risk/thrust.json
            (
              cd /tmp/data-pub
              git add -- risk/thrust.json
              git diff --cached --quiet && exit 0
              git commit -m "Refresh Recovery Thrust signal"
              git push origin HEAD:refs/heads/data
            ) && exit 0
            echo "Push rejected on attempt $attempt; retrying bounded non-force publish"
          done
          echo "Bounded non-force publish failed after 3 attempts" >&2
          exit 1
```

### 2C. `.github/workflows/apocalypse.yml` (`rblvnt.agents/apocalypse.json`)
```yaml
# publisher:apocalypse.yml
name: Refresh Apocalypse Index
on:
  schedule:
    - cron: '17 */6 * * *'
  workflow_dispatch:
  push:
    branches: [main]
    paths: ['.github/workflows/apocalypse.yml']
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
      - name: Seed latest validated data baseline before calculation
        run: |
          git fetch origin data
          git show origin/data:rblvnt.agents/apocalypse.json > rblvnt.agents/apocalypse.json
          echo "BASE_BLOB_1=$(git rev-parse origin/data:rblvnt.agents/apocalypse.json)" >> "$GITHUB_ENV"
      - name: Refresh, validate and save evidence
        working-directory: rblvnt.agents
        run: |
          node refresh.mjs
      - name: Publish validated snapshot to data branch (collision-safe, non-force)
        env:
          GH_TOKEN: ${{ github.token }}
        run: |
          git config user.name "github-actions[bot]"
          git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
          gh auth setup-git
          for attempt in 1 2 3; do
            git fetch origin data
            CUR_BLOB_1=$(git rev-parse origin/data:rblvnt.agents/apocalypse.json)
            if [ "$CUR_BLOB_1" != "$BASE_BLOB_1" ]; then
              echo "Same-file drift detected on attempt $attempt; re-seeding from origin/data and recomputing"
              git show origin/data:rblvnt.agents/apocalypse.json > rblvnt.agents/apocalypse.json
              BASE_BLOB_1="$CUR_BLOB_1"
              (cd rblvnt.agents && node refresh.mjs)
            fi
            rm -rf /tmp/data-pub && git worktree prune
            git worktree add --detach /tmp/data-pub origin/data
            cp rblvnt.agents/apocalypse.json /tmp/data-pub/rblvnt.agents/apocalypse.json
            (
              cd /tmp/data-pub
              git add -- rblvnt.agents/apocalypse.json
              git diff --cached --quiet && exit 0
              git commit -m "Record Apocalypse Index evidence and history"
              git push origin HEAD:refs/heads/data
            ) && exit 0
            echo "Push rejected on attempt $attempt; retrying bounded non-force publish"
          done
          echo "Bounded non-force publish failed after 3 attempts" >&2
          exit 1
```

### 2D. `.github/workflows/storefront.yml` (`rblvnt.agents/storefront.json`)
```yaml
# publisher:storefront.yml
name: Refresh storefront feeds
on:
  schedule:
    - cron: '43 */6 * * *'
  workflow_dispatch:
  push:
    branches: [main]
    paths: ['.github/workflows/storefront.yml']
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
      - name: Seed latest validated data baseline before calculation
        run: |
          git fetch origin data
          git show origin/data:rblvnt.agents/storefront.json > rblvnt.agents/storefront.json
          echo "BASE_BLOB_1=$(git rev-parse origin/data:rblvnt.agents/storefront.json)" >> "$GITHUB_ENV"
      - name: Collect dated feeds and daily issuer reports
        working-directory: rblvnt.agents
        run: |
          python -m pip install --quiet beautifulsoup4==4.13.4 PyYAML==6.0.2
          python storefront.py
      - name: Publish validated snapshot to data branch (collision-safe, non-force)
        env:
          GH_TOKEN: ${{ github.token }}
        run: |
          git config user.name "github-actions[bot]"
          git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
          gh auth setup-git
          for attempt in 1 2 3; do
            git fetch origin data
            CUR_BLOB_1=$(git rev-parse origin/data:rblvnt.agents/storefront.json)
            if [ "$CUR_BLOB_1" != "$BASE_BLOB_1" ]; then
              echo "Same-file drift detected on attempt $attempt; re-seeding from origin/data and recomputing"
              git show origin/data:rblvnt.agents/storefront.json > rblvnt.agents/storefront.json
              BASE_BLOB_1="$CUR_BLOB_1"
              (cd rblvnt.agents && python storefront.py)
            fi
            rm -rf /tmp/data-pub && git worktree prune
            git worktree add --detach /tmp/data-pub origin/data
            cp rblvnt.agents/storefront.json /tmp/data-pub/rblvnt.agents/storefront.json
            (
              cd /tmp/data-pub
              git add -- rblvnt.agents/storefront.json
              git diff --cached --quiet && exit 0
              git commit -m "Refresh storefront data"
              git push origin HEAD:refs/heads/data
            ) && exit 0
            echo "Push rejected on attempt $attempt; retrying bounded non-force publish"
          done
          echo "Bounded non-force publish failed after 3 attempts" >&2
          exit 1
```

---

## 3. Coordinated Cutover & Stale HTTP 200 Go/No-Go Checklist

> **Stale HTTP 200 Hazard:** Because `raw.githubusercontent.com/rebelventures/rblvnt/data/...` returns **HTTP 200** even when a seeded snapshot lags behind `rblvnt.agents` or `main` (e.g., `13:06Z` vs `21:51Z`), readers will NOT trigger fallback on a stale HTTP 200 response. Therefore, `data` MUST be refreshed and live publishers MUST be verified writing current snapshots to `refs/heads/data` **before** enabling primary reads from `data`.

### Go/No-Go Cutover Sequence (STOP immediately on any lag or mismatch)
1. **Refresh & Compare All 5 Snapshots on `data`:**
   - Sync all 5 files (`rblvnt.agents/apocalypse.json`, `rblvnt.agents/storefront.json`, `risk/public-series.json`, `risk/snapshot.json`, `risk/thrust.json`) from latest `rblvnt.agents` and `main` onto `data`.
   - Compare every snapshot's timestamp (`at`, `checked`, `retrievedAt`, `date`) and blob SHA on `data` against its source branch. **NO-GO / STOP** if any of the 5 lags by even one cycle.
2. **Confirm Publishers Write Current Data to `refs/heads/data`:**
   - Apply the 4 reviewed publisher workflow diffs above (`risk.yml`, `thrust.yml`, `apocalypse.yml`, `storefront.yml`), run `workflow_dispatch` on each, and confirm fresh commits land on `refs/heads/data` with preserved history/ranks/observations and zero writes to `main` or `rblvnt.agents`.
3. **Activate Readers — Worker First, Site Second:**
   - **Step 3A (Worker First):** Integrate `#51`, then `#55` (`rblvnt.agents`), deploy `rblvnt-agents`, and verify `GET /apocalypse.json` and `POST /mcp` (`macro_indicators`) return timestamps matching `data` (zero stale HTTP 200 lag). **STOP** if Worker lags.
   - **Step 3B (Site Second):** Integrate `#54` (`main`), wait for Pages deploy, and verify `rblvnt.com/risk/` loads current `snapshot.json`, `public-series.json`, and `thrust.json` timestamps matching `data`. **STOP** if Site lags.
4. **Enforce `#129` Zero-Bypass Rulesets:**
   - Only after Steps 1–3 pass cleanly with zero lag, activate `RULESET_MAIN_SPEC` (`main-tests`, `bypass_actors: []`) and `RULESET_WORKER_SPEC` (`worker-tests`, `bypass_actors: []`).

### Automated Dry Runs & Regression Suite (`scripts/data-branch-migration.test.mjs`)
- **Dry Run 1:** Loopback reader fallback (`data` primary + 404 fallback to `./`).
- **Dry Run 2:** 4-publisher YAML validation (path-filtered triggers, pre-generation `origin/data` seeding, bounded non-force retries, same-file drift recomputation, `billing-guard`, 5 blobs).
- **Regression 3:** 2 sequential generation cycles with newer `data` baseline than code branch (Apocalypse history/diffs, Storefront ranks/throttle/outage retention, Risk observations/`lastFullSuccessAt`, Thrust older-date rejection).
- **Regression 4:** Real `git` racing publishers (overlapping unrelated updates both survive; same-file drift triggers re-seed & recompute; bounded 3-attempt fail-closed stop with zero force push).
- **Regression 5:** Coordinated cutover rehearsal catching stale HTTP 200 lag and verifying Worker-first, Site-second ordering.

---

## 4. Minimum NUC11PAHi7 Installation, Connectivity & Provider Permissions

### 4A. NUC11PAHi7 Host Setup ($0, Outside Codex Sandbox)
1. **OS Runtime:** Install Node.js 24 LTS at OS level (with built-in `node:sqlite`, zero npm dependencies). Verify `node -v` >= `v24.0.0` outside Codex.
2. **Dedicated User & Pinned Code Root:**
   - Create non-root OS user `rblvnt-runner` with read-only pinned checkout at `/opt/rblvnt-release-runner` (checked out at the Sirena-approved commit SHA combining `#50` + `#52`).
   - Create durable WAL SQLite state dir `/var/lib/rblvnt-release-runner` (`chmod 700`, owned by `rblvnt-runner`).
   - Compute cryptographic code pin once per approved release:
     `node -e "import('./scripts/release-runner.mjs').then(m => console.log(m.computeTrustedCodeManifest('/opt/rblvnt-release-runner/scripts','/opt/rblvnt-release-runner').manifestSha256))"`
3. **Persistent Service (`systemd` or Windows Service/NSSM):**
   - Bind strictly to `127.0.0.1:8788`.
   - Start **disabled by default**: `RELEASE_DISPATCHER_ENABLED=false`, `RELEASE_TRUSTED_RUNNER=true`, `RELEASE_TRUSTED_CODE_ROOT=/opt/rblvnt-release-runner`, `RELEASE_TRUSTED_COMMIT_SHA=<40-char SHA>`, `RELEASE_TRUSTED_MANIFEST_SHA256=<64-char SHA-256>`, unset `NODE_OPTIONS`.
   - Verify `GET http://127.0.0.1:8788/healthz` returns `{"ok":true,"enabled":false,"status":"DISPATCHER_DISABLED","durableState":true}`.

### 4B. Authenticated Client Connectivity (Sirena & Steve -> NUC Runner)
1. **Transport ($0, zero public exposure):**
   - **Option A (Recommended, $0):** Cloudflare Tunnel (`cloudflared`) + Cloudflare Access (Zero Trust Free, <=50 seats) fronting `127.0.0.1:8788` with per-client Access Service Tokens (`CF-Access-Client-Id` / `CF-Access-Client-Secret`), keeping runner bound to `127.0.0.1:8788`.
   - **Option B ($0 LAN/Tailscale):** Keep runner on `127.0.0.1:8788` and reach via SSH local port forward (`ssh -N -L 8788:127.0.0.1:8788`) or Tailscale ACL-restricted host.
2. **Application-Layer Auth (Mandatory on every mutating request):**
   - Provision **three separate revocable identities** in SQLite (`ReleaseIdentityStore.provisionIdentity`): `astra-6-3` (`approver`), `gemini-steve_4` (`requestor`), `sergio-owner` (`owner`).
   - Every `POST /v1/{authorizations,releases,identities/revoke}` requires `Authorization: Bearer <actor_token>`, `X-Release-Timestamp`, `X-Release-Nonce` (single-use), and `X-Release-Signature` (HMAC-SHA256 over method + path + timestamp + nonce + raw body).

### 4C. Minimum Provider Permissions (No Live Grants Until Owner Activation)

| Credential | Scope / Target | Minimum Required Permissions | Explicitly Prohibited |
|---|---|---|---|
| **GitHub App** (short-lived installation token, <=60m, revoked in `finally`) | Selected repo ONLY: `rebelventures/rblvnt` | `Contents: Read & Write`, `Pull Requests: Read & Write`, `Checks: Read`, **`Actions: Read`** *(required for `GET /actions/runs/{runId}` workflow path/event/freshness verification)*, `Metadata: Read` | `Workflows: Write`, `Administration`, `Secrets`, `Environments`, `repository_selection: all`, any `bypass_actors` |
| **GitHub Read-Only Token** (optional separate read token) | `rebelventures/rblvnt` | `Contents: Read`, `Pull Requests: Read`, `Checks: Read`, **`Actions: Read`**, `Metadata: Read` | Any write permission |
| **Cloudflare Deploy Token** (separate from `#211` RO token) | Single account + single Worker `rblvnt-agents`, TTL <= 90d | `Workers Scripts: Edit` (and `Workers Scripts: Read` for `GET /deployments` traffic reconciliation) | Billing, Zones/DNS, D1 admin, Account API Tokens, R2, KV, Queues (all 7 negative probes must return `403`) |
| **Cloudflare Policy Verifier Token** (MUST be separate from deploy token) | Single account, read-only | `Account API Tokens: Read` (`GET /accounts/{id}/tokens/{tokenId}`), `Workers Scripts: Read` | Any write permission; never shared with deploy token |
| **Lab Audit Token** | `agents.rblvnt.com/lab` | Report `add` on `#311`/`#129` | Owner/admin ops |
