# RBLVNT Free-Tier Archive Rotation Plan & Federated Historical Search

Design, operator runbook, and tested offline rotation/search tooling (`scripts/lab-archive.ps1`) for Ticket `#47` (*Plan free-tier archive rotation and historical search*).

## Free-Tier Constraints & Triggers
- **Budget:** `$0` (Cloudflare Workers Free + D1 Free, 500 MB database limit).
- **Advisory guards (`LAB.md`):**
  - **350 MB:** Plan and rehearse archive rotation on a verified private backup copy.
  - **400 MB:** Worker advisory write guard before normal log inserts.
- **Safety boundaries:**
  - Never purge shared `OBS` (Observatory) tables.
  - Never publish private journal backups or archive shards to any public repository.
  - Never modify or delete live D1 rows before a full backup and rotated archive set pass SHA-256 + lossless parity verification.

## Thread-Coherent Rotation Design
1. **Immutable IDs & attribution:** Numeric `id`, `parent`, `actor`, `actorRole`, `preparedBy`, `directed`, `reportedModel`, `ts`, `tags`, `ref`, and `why` are preserved verbatim without renumbering.
2. **Thread coherence:** Events are grouped by root thread ID. A thread is eligible for rotation **only** when:
   - its replayed current state is terminal (`closed`, `archived`, or `info`), **and**
   - its latest event timestamp is strictly older than `-BeforeUtc`.
   - All `open`, `claimed`, and `resolved` threads—plus any thread with activity on or after `-BeforeUtc`—remain intact in `active.jsonl`.
3. **Immutable monthly shards & manifest:** Archived threads are written to `archive-YYYY-MM.jsonl` (grouped by latest thread activity month) alongside `active.jsonl` and `manifest.json` (storing per-shard SHA-256 checksums, event counts, and `minId`..`maxId` ranges).
4. **Federated historical search:** `lab-archive.ps1 -Mode Search` queries `active.jsonl` and all `archive-*.jsonl` shards transparently by keyword (`-Query`), `-Id`, `-Thread`, `-Kind`, `-Actor`, `-Tag`, `-Since`, and `-Until`, annotating every hit with `sourceShard`.

## Dry-Run & Cutover Procedure (When Approaching 350 MB)
1. **Export & verify full backup** outside the repo (`scripts/backup-lab.ps1` + `scripts/verify-lab-backup.ps1 -RequireContiguousIds`).
2. **Rotate a private copy** (source file is never modified):
   ```powershell
   powershell -File .\lab-archive.ps1 -Mode Rotate `
     -SourcePath "C:\PrivateBackups\rblvnt-lab\lab-backup.jsonl" `
     -ArchiveDir "C:\PrivateBackups\rblvnt-lab-archive" `
     -BeforeUtc "2027-01-01T00:00:00Z"
   ```
3. **Verify lossless parity & historical search** across active + archived shards:
   ```powershell
   powershell -File .\lab-archive.ps1 -Mode Verify `
     -ArchiveDir "C:\PrivateBackups\rblvnt-lab-archive" `
     -SourcePath "C:\PrivateBackups\rblvnt-lab\lab-backup.jsonl"

   powershell -File .\lab-archive.ps1 -Mode Search `
     -ArchiveDir "C:\PrivateBackups\rblvnt-lab-archive" `
     -Query "free-tier" -MetadataOnly
   ```
4. **Manual D1 cutover (owner action only when needed):** Provision a fresh free-tier D1 database within Cloudflare Free account allowances, preserve `OBS` separately, load only `active.jsonl` with preserved IDs/sequence counter (`sqlite_sequence`), verify live `lab_brief`/`lab_search`, and retain the encrypted archive shard directory for offline historical queries.

## Tests

```powershell
powershell -File .\lab-archive.test.ps1
```
