# RBLVNT Local Read-Only Cloudflare MCP Server (`scripts/cf-ro-mcp.ps1`)

Strictly read-only local stdio MCP server (JSON-RPC 2.0) for RBLVNT Worker diagnostics and Workers Observability, built for Lab Notes `#211`.

## Why Local Direct-API Instead of Hosted `mcp.cloudflare.com/mcp`

Empirical diagnostics against Cloudflare's hosted `https://mcp.cloudflare.com/mcp` endpoint using the scoped account-owned API token `rblvnt-cf-ro-steve` returned `HTTP 403 insufficient_scope` requiring `user:read account:read`, while direct REST API calls (`GET https://api.cloudflare.com/client/v4/accounts?per_page=5`) succeeded with `HTTP 200`.

Bypassing the hosted MCP proxy and talking directly to `https://api.cloudflare.com/client/v4` preserves:

- **Account-owned least privilege** (no user-owned tokens, no `user:read` expansion).
- **Independent contributor credentials** (`rblvnt-cf-ro-steve` is isolated from Owner and Sirena tokens).
- **Explicit defense-in-depth allowlisting** beyond Cloudflare token permissions alone.

## Token Scope (Unchanged)

- **Token Name:** `rblvnt-cf-ro-steve` (Account-owned API token)
- **Expiration:** `2027-12-22` (1 year)
- **Permissions:**
  - `Workers: Metadata Read`
  - `Workers Observability: Read`
  - `Account Settings: Read`
- **Explicitly Excluded:** D1 (`OBS`), Worker script writes/deploys/source downloads, DNS/SSL/TLS/Firewall/Rulesets, KV/R2/Queues, Token/Billing admin.

## Empirical Capability & Boundary Test Results (2026-12-22)

| # | Endpoint | HTTP | Outcome & Analysis |
|---|----------|------|--------------------|
| 1 | `GET /accounts?per_page=5` | `200` | Allowed — resolves single scoped account ID in memory. |
| 2 | `GET /accounts/{id}/workers/scripts` | `200` | Allowed — Worker script metadata list. |
| 3 | `GET /accounts/{id}/workers/scripts/rblvnt-agents/deployments` | `200` | Allowed — active deployed version IDs & traffic split. |
| 4 | `GET /accounts/{id}/workers/scripts/rblvnt-agents/versions?per_page=3` | `200` | Allowed — recent version history metadata. |
| 5 | `GET /accounts/{id}/workers/scripts/rblvnt-agents/schedules` | `200` | Allowed — Cron Trigger schedules (supports `#51`). |
| 6 | `GET /accounts/{id}/workers/scripts/rblvnt-agents/settings` | `200` | Allowed — bindings/observability config (MCP strips binding values). |
| 7 | `GET /accounts/{id}/workers/observability/usage` | `400` | **Root cause confirmed:** OpenAPI spec requires `?from=<ms>&to=<ms>` query params (authorization passed; omitted params caused 400). `cf_observability_usage` always supplies bounded `from`/`to` ms timestamps. |
| 8 | `GET /accounts/{id}/workers/observability/agents/traces` | `200` | Allowed — recent Agent trace summaries. |
| 9 | `POST /accounts/{id}/workers/observability/telemetry/query` (`dry: true`) | `200` | Allowed — per Cloudflare OpenAPI spec, `dry: true` (`preview`) executes the query and returns full `events` / `calculations` / `traces` / `invocations` results **without persisting** query run state. |
| 10 | `GET /accounts/{id}/d1/database` | Denied | Fail-closed PASS — D1 (`OBS`) inaccessible. |
| 11 | `GET /accounts/{id}/workers/scripts/rblvnt-agents` (source) | Denied | Fail-closed PASS — raw Worker script download denied. |
| 12 | `GET /accounts/{id}/tokens` | Denied | Fail-closed PASS — token administration denied. |
| 13 | `GET /zones` | `200` (1 zone) | **Investigation:** `GET /zones` checks account-level `com.cloudflare.api.account.zone.list`, which Cloudflare's `Account Settings: Read` account-resource policy satisfies even without Zone/DNS permissions. It does **not** grant DNS/SSL/zone edits. As defense in depth, **all `/zones` and DNS paths are hard-excluded from the MCP allowlist and tool list**. |

## Explicit Endpoint Allowlist & Exposed MCP Tools

Every request passes `Assert-AllowedCloudflareRequest` before any HTTP call is sent:

- Only `https://api.cloudflare.com` (default port 443, `AllowAutoRedirect = $false`, TLS 1.2).
- Path traversal (`..`, `%2e`, `%2f`, `%5c`) and excluded prefixes (`/zones`, `/user`, `/memberships`, `/dns_records`, `/d1`, `/tokens`, `/ssl`, `/firewall`, `/rulesets`, `/r2`, `/kv`, `/queues`) are rejected.
- `POST` is permitted **only** on `/client/v4/accounts/{32-hex}/workers/observability/telemetry/query` when the JSON body sets `"dry": true`.

| MCP Tool | Method & Cloudflare Endpoint | Controls |
|----------|------------------------------|----------|
| `cf_list_workers` | `GET /accounts/{id}/workers/scripts` | Metadata projection only |
| `cf_worker_deployments` | `GET .../scripts/{script}/deployments` | Validated script name; `author_email` redacted |
| `cf_worker_versions` | `GET .../scripts/{script}/versions?per_page=1..10` | Bounded pagination |
| `cf_worker_schedules` | `GET .../scripts/{script}/schedules` | Validated script name |
| `cf_worker_settings` | `GET .../scripts/{script}/settings` | Redacts `text`/`secret`/`json` binding values |
| `cf_observability_usage` | `GET .../observability/usage?from=&to=&tz=` | Required `from`/`to` ms; 1–2160h window |
| `cf_observability_traces` | `GET .../observability/agents/traces` | Bounded `limit` (1–50) |
| `cf_observability_query` | `POST .../observability/telemetry/query` | `dry: true` hardcoded; service filter enforced; max 168h / 50 rows; non-regex `needle` |

## Security, Redaction & Credential Storage

- **Credential Storage:** `CF_RO_STEVE_TOKEN` is stored exclusively in Antigravity's native plugin secret store (`variables` in `mcp_config.json`) and injected via process environment at runtime (`"CF_RO_STEVE_TOKEN": "${CF_RO_STEVE_TOKEN}"`). Never commit tokens to GitHub, Lab Notes, chat, or plugin files.
- **No `-ExecutionPolicy Bypass`:** Invoked via `powershell.exe -NoProfile -NonInteractive -Command "& ([ScriptBlock]::Create([IO.File]::ReadAllText('<path>')))"`, avoiding `-ExecutionPolicy Bypass`.
- **Response & Error Sanitization:** Recursively redacts resolved `accountId` (`<REDACTED_ACCOUNT_ID>`), token values (`<REDACTED_TOKEN>`), `Bearer ...` headers, email addresses (`<REDACTED_EMAIL>`), sensitive keys (`authorization`, `cookie`, `set-cookie`, `oai-sites-id-token`, `userId`, `author_email`, etc.), and Worker binding payloads (`text`, `secret`, `json`).

## Antigravity Plugin `mcp_config.json` Template

Place `cf-ro-mcp.ps1` inside the local `rblvnt-cloudflare-ro` plugin directory and configure `mcp_config.json`:

```json
{
  "mcpServers": {
    "rblvnt-cloudflare-ro": {
      "command": "powershell.exe",
      "args": [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "& ([ScriptBlock]::Create([IO.File]::ReadAllText('C:\\Users\\<user>\\.gemini\\config\\plugins\\rblvnt-cloudflare-ro\\cf-ro-mcp.ps1')))"
      ],
      "env": {
        "CF_RO_STEVE_TOKEN": "${CF_RO_STEVE_TOKEN}"
      },
      "variables": [
        {
          "name": "CF_RO_STEVE_TOKEN",
          "title": "Cloudflare Read-Only Account API Token (rblvnt-cf-ro-steve)",
          "description": "Dedicated scoped read-only Cloudflare Account API Token (Workers Metadata Read, Workers Observability Read, Account Settings Read). Stored in Antigravity's native secret store only.",
          "link": "https://dash.cloudflare.com/profile/api-tokens"
        }
      ]
    }
  }
}
```

## Running the Offline Test Suite

Zero network calls and zero real tokens are required:

```powershell
& ([ScriptBlock]::Create([IO.File]::ReadAllText('scripts\cf-ro-mcp.test.ps1'))) -ServerPath (Resolve-Path 'scripts\cf-ro-mcp.ps1')
```

## Known Limitations

- **PowerShell 5.1+ Windows runtime:** Built specifically for Steve's Windows Antigravity host (where Node.js and Python are not installed).
- **Single-account token assumption:** `Resolve-CfAccountId` asserts `accounts.Count -eq 1` so an accidentally over-broad multi-account token fails closed.
- **No live telemetry persistence:** `cf_observability_query` hardcodes `dry: true` (preview/non-persisting). Queries are capped at 7 days (`168h`) and 50 rows/events.
- **Live telemetry verification step:** Live `cf_observability_usage` (with `from`/`to`) and live `cf_observability_query` (non-empty `events`/`calculations` retrieval) are verified on the first connected session after Antigravity loads the updated local plugin.

## Credential Renewal & Revocation Procedure

**Current Token Expiration:** `2027-12-22` (recommend rotating by `2027-12-01`).

1. **Rotate / Renew (Owner only):**
   - Open Cloudflare Dashboard -> **Manage Account** -> **Account API Tokens**.
   - Locate `rblvnt-cf-ro-steve`.
   - Use **Roll** (or create a replacement token with the exact same 3 read-only permissions: `Workers: Metadata Read`, `Workers Observability: Read`, `Account Settings: Read`, and a 1-year TTL).
   - Paste the new token **only** into Antigravity's **Plugins -> RBLVNT Cloudflare (Read-Only) -> Configure (`CF_RO_STEVE_TOKEN`)** secret field.
   - Start a fresh Antigravity chat and run `cf_worker_deployments` + `cf_observability_usage` to confirm health; revoke the previous token if replaced.
2. **Emergency Revocation (Owner only):**
   - In Cloudflare Dashboard -> **Manage Account** -> **Account API Tokens**, click **Revoke** or **Delete** on `rblvnt-cf-ro-steve`.
   - Access ceases immediately with zero impact on production Workers, Sirena, or Owner credentials.
3. **Optional Future Tightening:**
   - If Owner later removes `Account Settings: Read` to prevent account-level `GET /zones` listing, the server would require an explicit `CF_ACCOUNT_ID` variable instead of `GET /accounts` auto-discovery.
