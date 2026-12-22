# RBLVNT Release Log Check

Lightweight, zero-dependency Windows PowerShell 5.1 release check (`check-release-log.ps1`) for Ticket `#50` (*Make development logging reliable across releases*).

## What it checks
- Matches each non-ignored release commit against private Lab Notes entries by short/full commit SHA or pull request number (including plural/range references such as `PRs 11-13` or `PRs 18 and 19`).
- Ignores routine scheduled snapshot commits by default (`Refresh website risk monitor readings`, `Refresh storefront data`, `Refresh recovery thrust`, `Record Apocalypse Index evidence and history`), configurable via `-IgnoreMessageRegex`.
- Fails with exit code `1` when any release commit has no matching Lab Notes entry.
- Reports metadata quality warnings (and fails under `-Strict`) when matched entries omit:
  - contributor `actor` identity,
  - structured `ref` field (commit/PR/run reference),
  - rationale (`why`),
  - verification evidence (`test`, `passed`, `verified`, `check`, `audit`), or
  - a prior `claimed` transition before a `resolved`/`closed` status update.
- **Privacy:** Never writes raw private journal bodies or credentials to stdout or `-OutFile`.

## Usage

Run from `scripts` with Windows PowerShell 5.1. Keep any output reports outside the public repository.

```powershell
# Check recent git commits against a private local JSONL backup (offline, no key needed)
powershell -File .\check-release-log.ps1 -UseGit -GitRange "HEAD~10..HEAD" -MergeCommitsOnly -JournalPath "C:\private\lab-backup.jsonl" -OutFile "$env:TEMP\release-log-report.json"

# Check exported GitHub commits JSON against live Lab Notes (set LAB_KEY via secret manager first)
powershell -File .\check-release-log.ps1 -CommitsPath "$env:TEMP\commits.json" -MergeCommitsOnly -LiveLab -Strict
Remove-Item Env:LAB_KEY
```

## Tests

```powershell
powershell -File .\check-release-log.test.ps1
```
