# Zero-Cost Billing Guard (`#221`)

> Guiding principle: exhausting a quota causes inconvenience, never an invoice.

This repository enforces automated, deterministic zero-cost guardrails across both branches so accidental paid-resource provisioning, runaway schedules, or credential leaks are caught automatically in CI before review.

## What `scripts/billing-guard.test.mjs` Enforces (`main`)

`scripts/billing-guard.test.mjs` runs automatically inside `.github/workflows/test.yml` (`node --test scripts/*.test.mjs risk/engine.test.mjs`) on every pull request targeting `main` (job `main-tests`):

1. **Per-Job Free-Only Runners (Fail Closed):** Every job under `jobs:` in `.github/workflows/*.yml` must declare a scalar `runs-on` matching standard free Ubuntu runners (`ubuntu-latest`, `ubuntu-24.04`, or `ubuntu-22.04`). Paid-risk runners (`macos-*`, `windows-*`, larger runners, `self-hosted`), array/block-sequence runner labels, dynamic expressions (`${{ ... }}`), reusable workflow calls (`uses:`), and matrix strategies fail closed.
2. **Per-Job Bounded Timeouts:** Every individual job must declare a direct job-level `timeout-minutes` integer between `1` and `15`. Step-only `timeout-minutes` inside `steps:` do **not** satisfy the job timeout guard.
3. **Bounded Cron Schedules (Quoted & Unquoted):** Every `on.schedule` `cron` expression (whether quoted or unquoted) must pin the minute field to a single integer (`0–59`) and use a bounded hour cadence (`0–23` fixed hour or `*/6`–`*/24`), rejecting sub-hourly and high-frequency polling loops.
4. **Fail-Closed Unsupported YAML Syntax:** Tab indentation, YAML anchors/aliases (`&`/`*`), merge keys (`<<:`), multi-document streams, and flow-style `jobs:`/`schedule:` blocks fail closed rather than silently bypassing validation.
5. **No Committed Provider Secrets:** Scans tracked text files for live API key / billing token patterns.
6. **Negative Fixture Regression Coverage:** Unit tests explicitly verify failure on disallowed runners, inline/block array runner labels, step-only timeouts, missing per-job timeouts, excessive timeouts, quoted & unquoted runaway crons, anchors, reusable workflows, and matrix strategies.

## Static CI Checks vs. Live Account Billing Verification

**Important distinction:** Passing `scripts/billing-guard.test.mjs` (static repository guard) and `rblvnt.agents/billing-protection.test.js` (runtime Worker unit tests) does **not** prove live third-party account billing settings.

| Layer | What It Proves | What It Cannot Prove |
|---|---|---|
| **Static CI (`billing-guard.test.mjs`)** | Repo workflows use free Ubuntu runners, per-job timeouts `<= 15m`, bounded crons, and zero committed secrets | Live GitHub Actions account spending limit or Cloudflare/provider console plan state |
| **Worker Unit Suite (`billing-protection.test.js`)** | Worker code fails closed on D1/config errors, caps concurrent reservations, enforces OpenRouter `max_price=0`, and disables crons in `wrangler.jsonc` | Live Cloudflare Workers Free plan setting, D1 caps, or external provider credit-card / auto-top-up settings |
| **Owner Live Account Verification (Required before activation)** | Confirmed in Cloudflare, GitHub, and provider dashboards: zero payment method / auto-upgrade disabled, hard `$0` spending limits, billing alerts enabled, and expiring free grants verified | Must be completed by the Owner before enabling any paid-risk cron or external provider |

## Companion Worker Protections (`rblvnt.agents`)

Runtime billing protections live in `rblvnt.agents/worker.js` and are verified by `rblvnt.agents/billing-protection.test.js` (`node --test` under Node 24):

- **Fail closed:** Unreadable D1 state, corrupted usage/breaker rows, invalid config, or expired grants halt external provider traffic immediately (`0` outbound calls).
- **Independent enforcement:** Compile-time frozen `BILLING_LIMITS`, strict OpenRouter `openrouter/free` + `max_price: { prompt: 0, completion: 0, request: 0 }` + zero-plugin validation, `redirect: 'error'`, and permanent SQL-enforced `tripped_billing` circuit breakers on HTTP `401`/`402`/`403` with no runtime auto-reset.
- **Atomic concurrency protection:** Conditional SQLite/D1 upserts guard per-provider daily/grant counters, per-slot external call ceilings, Workers AI daily Neuron budgets (`<= 2,000` Neurons/day), and single-winner half-open recovery probes.
- **Resource isolation:** Edge caching (`caches.default`) on `/glitch.json`, `/intelligence.json`, and `/reviews`, inbound response byte caps, `env.AI.run()` hard timeout (`15s`), and daily public telemetry write-shedding (`<= 40,000` writes/day) so public traffic cannot exhaust D1 quotas required by Lab Notes.
- **Fail-closed repo config:** `rblvnt.agents/wrangler.jsonc` forbids paid-risk bindings (`r2_buckets`, `kv_namespaces`, `queues`, `durable_objects`, `logpush: true`, etc.), disables `triggers.crons`, and defaults `AI_BRIEF_ENABLED` to `"false"` until Owner approval (`#51` / `#221`).

## Local Verification

```sh
# On main (executed by .github/workflows/test.yml -> main-tests)
node --test scripts/billing-guard.test.mjs

# On rblvnt.agents (executed by .github/workflows/test.yml -> worker-tests)
cd rblvnt.agents && node --test
```
