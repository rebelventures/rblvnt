# RBLVNT Private Lab Notes Backup, Verification & Configuration Recovery

Zero-dependency Windows PowerShell 5.1 incremental backup and verification tooling for Ticket `#48` (*Automate private backups and test restoration*).

## Components
- `scripts/backup-lab.ps1` — Incremental UTF-8 JSONL backup runner. Reads `LAB_KEY` exclusively from the environment, refuses to write inside any Git repository directory, fetches new events after the saved `lastId` watermark, stages and verifies the merged JSONL before replacing the backup file, and records a SHA-256 checksum in `lab-backup.state.json`.
- `scripts/verify-lab-backup.ps1` — Offline integrity verifier and isolated restore replay harness. Checks valid JSONL syntax, required fields, unique IDs, optional ID contiguity (`-RequireContiguousIds`), parent-link validity (no orphans or cycles), and replays status transitions in isolation to confirm reconstructed root state matches exported snapshots. Never prints private note bodies.
- `scripts/backup-lab.test.ps1` — Automated unit and isolated restore test suite.

## Manual Run & Isolated Restore Test

Store backups only in approved encrypted private storage **outside** the public repository.

```powershell
# 1. Supply LAB_KEY from a password manager / secret vault into this process only
# 2. Run incremental backup + automatic integrity check
powershell -File .\backup-lab.ps1 -BackupDir "C:\PrivateBackups\rblvnt-lab"
Remove-Item Env:LAB_KEY

# 3. Run standalone verification + isolated restore replay into a temporary directory
powershell -File .\verify-lab-backup.ps1 `
  -BackupPath "C:\PrivateBackups\rblvnt-lab\lab-backup.jsonl" `
  -RequireContiguousIds `
  -RestoreOutDir "$env:TEMP\lab-restore-drill" `
  -ReportFile "$env:TEMP\lab-verify-report.json"
Remove-Item -Recurse -Force "$env:TEMP\lab-restore-drill"
```

## Scheduling Incremental Backups (Owner Host)

Do **not** embed `LAB_KEY` in Task Scheduler arguments, scripts, or GitHub Actions workflows. On a trusted owner workstation with encrypted disk storage (BitLocker / FileVault / encrypted volume):

1. Store a dedicated read-only (`reader`) contributor key in Windows Credential Manager (or a password manager CLI).
2. Schedule a daily Windows Task Scheduler job running a local wrapper outside the repository that loads `LAB_KEY` into the child process environment, runs `scripts/backup-lab.ps1 -BackupDir "<encrypted-private-dir>"`, and clears `Env:LAB_KEY` immediately after exit.
3. Mirror the encrypted backup directory to a second approved private backup target (never to a public repository).

## Separate Configuration & Account Recovery (Not Stored in JSONL)

Per `LAB.md`, Journal JSONL exports store event history and thread state **only**. They deliberately exclude access keys, contributor credentials, OAuth sessions, and Worker deployment settings. Maintain a separate encrypted configuration record alongside your password manager so the service can be recovered independently:

1. **Cloudflare Worker (`rblvnt-agents`, branch `rblvnt.agents`):**
   - Bindings (`wrangler.jsonc`): D1 `OBS` (`rblvnt-observatory`), Workers AI `AI`, cron schedule (`triggers.crons`), and non-secret `vars` (e.g., `AI_BRIEF_ENABLED`).
   - Encrypted runtime secrets (set via Cloudflare Dashboard / Wrangler secrets, never committed): `LAB_OWNER_SHA` (64-char SHA-256 fingerprint of the owner key), `LAB_RESOURCES` (non-secret capability JSON), and any external provider API keys.
2. **D1 Database Rollback:**
   - For point-in-time database rollback (including `OBS` and team message tables), use Cloudflare D1 Time Travel / recovery rather than replaying JSONL over production.
   - Never purge shared `OBS` tables during Lab recovery.
3. **Contributor & OAuth Access Recovery:**
   - Unlock `/lab/` with the owner key (stored in the password manager) to verify or re-issue scoped contributor keys under **Contributors** (always issue new IDs for replacements; revoke compromised keys).
   - Re-authorize any AI OAuth connections explicitly from `/lab/` as owner.

## Tests

```powershell
powershell -File .\backup-lab.test.ps1
```

## Interrupted writes

Treat the JSONL and its state file as one pair. Keep the adjacent
`.previous` files on the same encrypted volume and include them in the
private retention policy. Schedule only one run at a time. If the stored
hash, event count or last ID disagrees, the job stops before fetching.
Preserve the directory. Rebuild in a new, empty private directory from
the full journal, verify the export and rehearse restore before switching
the schedule. Never copy the old watermark onto a fresh backup.
