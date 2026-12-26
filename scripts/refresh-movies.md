# Movie Night Automated Nightly Refresh (`#217`)

> **Proposal Status:** The workflow schedule below is **documentation only** (not activated in this PR). No new credentials, service adoption, or scheduled execution is authorized until Owner/Sirena review source terms, data-retention compliance, and `#129`/`#311` publication guardrails.

## 1. Current Implementation Audit (`main@cc72c2b9`)
- Prior to this change, `movies/index.html` embedded a static 30-movie array (6 titles × 5 providers: HBO Max, Prime Video, Peacock, Paramount+, Apple TV) with a hardcoded `"Curated picks checked Dec 19, 2026"` string.
- No refresh script, external `catalog.json`, or GitHub Actions schedule existed.

## 2. Source Permissions, Retention Compliance & Activation Dependencies
- **Rotten Tomatoes (Rejected for automated scraping):** Fandango Media Terms of Use explicitly prohibit automated scraping, data mining, and redistribution without a paid commercial Fabric Origin API agreement. `scripts/refresh-movies.mjs` fails closed rather than scraping Rotten Tomatoes.
- **Adapter Activation Dependency (Pending Owner/Sirena Approval):**
  - No external streaming API key is provisioned in this PR (`TMDB_READ_TOKEN` / `WATCHMODE_API_KEY` remain unset, so the script fails closed and preserves `movies/catalog.json` byte-for-byte).
  - Before enabling either adapter in production, verify current non-commercial API terms, attribution requirements, and **data-retention / caching duration limits** for the selected provider (e.g., TMDB/JustWatch streaming-availability caching terms vs. Watchmode caching terms) and obtain explicit Owner approval to adopt that service and provision its read-only free-tier secret.
- **TMDB API (Candidate adapter 1 — non-commercial free tier, no card):**
  - Covers all 5 US flatrate providers (`1899` Max, `9` Prime Video, `386` Peacock, `531` Paramount+, `350` Apple TV+).
  - Hard per-run call cap: `60` calls (typical nightly run ~40 calls).
- **Watchmode API (Candidate adapter 2 — Developer free tier, no card):**
  - 2,500 credits/month, non-commercial with attribution, throttles at cap with zero overage billing.
  - Hard per-run call cap: `50` calls.

## 3. DST-Aware Midnight `America/Boise` Schedule with Late-Start Recovery & Idempotency (`#257`)
GitHub Actions `cron` is UTC-only and can experience 30–90+ minute dispatch delays during busy hours. `America/Boise` alternates between **MST (UTC-7 → midnight = `07:00 UTC`)** and **MDT (UTC-6 → midnight = `06:00 UTC`)**.

`shouldRunScheduledRefresh({ existing, now, maxDelayHours: 6 })` combines dual UTC triggers (`5 6 * * *` and `5 7 * * *`) with local-day idempotency:
1. **Same-day duplicate suppression:** Maps `existing.refreshedAt` into `America/Boise` (`YYYY-MM-DD`). If today's local Boise day already has a successful refresh, any subsequent trigger (e.g., the second `07:05 UTC` cron during summer MDT, or a late retry after success) exits cleanly with `already_refreshed_today`.
2. **Midnight window (`00:00–00:59 America/Boise`):** Runs normally (`scheduled_midnight_window`).
3. **Late-start recovery (`01:00–06:59 America/Boise`):** If a winter `07:05 UTC` trigger is delayed to `08:05 UTC` (`01:05 America/Boise`) or a summer `06:05 UTC` trigger is delayed, it recovers and refreshes the intended local day **once** (`late_start_recovery`) rather than silently skipping with stale data.
4. **Outside recovery window (`>= 07:00 America/Boise`):** Skips cleanly (`outside_recovery_window`).
5. **Failure isolation:** Partial provider failures retain the prior provider entries and record per-provider `retainedFrom` timestamps; total failure throws before touching disk so `movies/catalog.json` remains byte-for-byte identical.

## 4. Documented Workflow Proposal (Not Activated — Pending `#129`/`#311` & Source Approval)
Per contributor guardrails, `.github/workflows/movies.yml` is **not** added in this PR. Once Owner approves the source adapter, verifies retention terms, configures `#129` zero-bypass snapshot publishing (`data` branch), and adds the chosen read-only secret, Sirena/Owner can review and install a workflow following this pattern:

```yaml
name: Refresh Movie Night catalog
on:
  schedule:
    # Dual UTC triggers cover America/Boise midnight across MDT (06:00Z) and MST (07:00Z).
    - cron: '5 6 * * *'
    - cron: '5 7 * * *'
  workflow_dispatch:
permissions:
  contents: write
concurrency:
  group: rblvnt-movies-catalog
  cancel-in-progress: false
jobs:
  refresh:
    if: github.repository == 'rebelventures/rblvnt' && github.ref == 'refs/heads/main'
    runs-on: ubuntu-latest
    timeout-minutes: 6
    steps:
      - uses: actions/checkout@d23441a48e516b6c34aea4fa41551a30e30af803 # v6
      - uses: actions/setup-node@249970729cb0ef3589644e2896645e5dc5ba9c38 # v6
        with:
          node-version: '24'
          package-manager-cache: false
      - name: Run deterministic Movie Night tests
        run: node --test scripts/refresh-movies.test.mjs
      - name: Refresh Movie Night catalog (Boise midnight + late-start recovery + idempotency)
        env:
          TMDB_READ_TOKEN: ${{ secrets.TMDB_READ_TOKEN }}
          WATCHMODE_API_KEY: ${{ secrets.WATCHMODE_API_KEY }}
        run: |
          if [ "${{ github.event_name }}" = "workflow_dispatch" ]; then
            node scripts/refresh-movies.mjs --force
          else
            node scripts/refresh-movies.mjs --check-schedule
          fi
      # Publish validated catalog.json via the #129 zero-bypass snapshot path once approved.
```
