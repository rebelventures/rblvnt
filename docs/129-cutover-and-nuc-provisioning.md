# #129 Data-Branch Cutover & NUC11PAHi7 Release Runner Provisioning

> **Status:** Staged $0 setup only. Current publishers/readers remain live. Zero workflow edits, zero live grants, zero ruleset enforcement, zero deployments, and `RELEASE_DISPATCHER_ENABLED=false`.
> **Seeded `data` branch:** `1ead3a2b9f12d37b30150e74f526fb799a1d6a1d` (5 blobs verified against `main@6e3ee9f9` and `rblvnt.agents@56c07b92`).

---

## 1. Reader Fallback Order (Worker First, Site Second)

### 1A. Site Reader (`risk/dashboard.mjs` — included in this PR)
- Primary: `https://raw.githubusercontent.com/rebelventures/rblvnt/data/risk/{snapshot,public-series,thrust}.json`
- Fallback 1: `./{file}` (GitHub Pages baseline)
- Fallback 2: `https://raw.githubusercontent.com/rebelventures/rblvnt/main/risk/{file}`

### 1B. Worker Reader (`rblvnt.agents/worker.js` against `rblvnt.agents@56c07b92`)
Apply as a separate Worker Draft PR targeting `rebelventures/rblvnt:rblvnt.agents` (Worker deploys **first**, before Site and before publisher cutover):

```diff
--- a/rblvnt.agents/worker.js
+++ b/rblvnt.agents/worker.js
@@ -108,7 +108,8 @@
-const archive='https://raw.githubusercontent.com/rebelventures/rblvnt/rblvnt.agents/rblvnt.agents/apocalypse.json'
+const archive='https://raw.githubusercontent.com/rebelventures/rblvnt/data/rblvnt.agents/apocalypse.json'
+const archiveFallback='https://raw.githubusercontent.com/rebelventures/rblvnt/rblvnt.agents/rblvnt.agents/apocalypse.json'
@@ -131,7 +132,7 @@
-    const s=await load(archive,300)
+    const s=await loadSnapshotWithFallback(archive,archiveFallback,300)
@@ -293,7 +294,7 @@
-export async function refreshBrief(env,now=Date.now(),getArchive=()=>load(archive,300)){
+export async function refreshBrief(env,now=Date.now(),getArchive=()=>loadSnapshotWithFallback(archive,archiveFallback,300)){
@@ -411,7 +412,8 @@
 const storefrontArchive=archive.replace('apocalypse.json','storefront.json')
+const storefrontArchiveFallback=archiveFallback.replace('apocalypse.json','storefront.json')
@@ -437,7 +439,7 @@
-    const d=await load(storefrontArchive,300)
+    const d=await loadSnapshotWithFallback(storefrontArchive,storefrontArchiveFallback,300)
@@ -557,7 +559,7 @@
-  const all=await load(storefrontArchive,300)
+  const all=await loadSnapshotWithFallback(storefrontArchive,storefrontArchiveFallback,300)
@@ -626,6 +628,9 @@
 async function load(url,ttl) {
   const response=await fetch(url,{signal:AbortSignal.timeout(12000),cf:{cacheEverything:true,cacheTtl:ttl}})
   if(!response.ok) throw Error()
   return response.json()
 }
+export async function loadSnapshotWithFallback(primaryUrl,fallbackUrl,ttl=300,loader=load){
+  try{return await loader(primaryUrl,ttl)}catch{return await loader(fallbackUrl,ttl)}
+}
```

---

## 2. Four Publisher Migration Drafts (Owner / Sirena Review Only — `.github/workflows/` Untouched)

All four workflows switch from pushing to protected code branches (`main`, `rblvnt.agents`) to pushing strictly to `HEAD:refs/heads/data` via an isolated `git worktree`, with pinned `actions/checkout@d23441a48e516b6c34aea4fa41551a30e30af803` (`persist-credentials: false`).

### 2A. `.github/workflows/risk.yml` (`risk/public-series.json`, `risk/snapshot.json`)
```yaml
# publisher:risk.yml
name: Refresh Risk Monitor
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
          GH_TOKEN: ${{ github.token }}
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
```

### 2B. `.github/workflows/thrust.yml` (`risk/thrust.json`)
```yaml
# publisher:thrust.yml
name: Refresh Recovery Thrust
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
          GH_TOKEN: ${{ github.token }}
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
```

### 2C. `.github/workflows/apocalypse.yml` (`rblvnt.agents/apocalypse.json`)
```yaml
# publisher:apocalypse.yml
name: Refresh Apocalypse Index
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
          GH_TOKEN: ${{ github.token }}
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
```

### 2D. `.github/workflows/storefront.yml` (`rblvnt.agents/storefront.json`)
```yaml
# publisher:storefront.yml
name: Refresh storefront feeds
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
          GH_TOKEN: ${{ github.token }}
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
```

---

## 3. Isolated Dry Runs (Automated in `scripts/data-branch-migration.test.mjs`)
- **Dry Run 1 (Reader Fallback):** Loopback HTTP dry run verifying `data` branch primary read succeeds, and HTTP 404 / failure on `data` falls back cleanly to `./` (site) or `rblvnt.agents` (Worker).
- **Dry Run 2 (4-Publisher Safety & Billing Gate):** Parses all 4 YAML specs above and validates zero pushes to `main`/`rblvnt.agents`, strict `HEAD:refs/heads/data`, `persist-credentials: false`, pinned checkout SHA, all 5 seeded snapshot paths, and `validateWorkflowYaml` (1 job, 1 cron, $0).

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
   - **Option A (Recommended, $0):** Cloudflare Tunnel (`cloudflared`) + Cloudflare Access (Zero Trust Free, <=50 seats) fronting `127.0.0.1:8788` with per-client Access Service Tokens (`CF-Access-Client-Id` / `CF-Access-Client-Secret`), setting `RELEASE_PRIVATE_TLS_TERMINATED=true` ONLY if binding non-loopback (prefer keeping runner on `127.0.0.1:8788` behind `cloudflared`).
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
