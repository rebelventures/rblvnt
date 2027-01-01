# Isolated D1 FTS5 `porter unicode61` Reindex Proposal (#515 / #690)

This directory holds **review-only** migration proposals. Nothing in `migrations/` is auto-executed by `worker.js`.

## Why this is isolated
- Fresh databases created via `labDDL` automatically create `lab_search` with `tokenize='porter unicode61'`.
- Existing live D1 databases (such as `OBS`) keep their existing `lab_search` table untouched on Worker deploy (`CREATE VIRTUAL TABLE IF NOT EXISTS` is a no-op), preventing unexpected startup write spikes or schema drift.
- Upgrading existing live `OBS.lab_search` to `porter unicode61` requires dropping/recreating the derived virtual table and re-indexing existing `lab_log` rows in bounded `<= 200`-row chunks (`001-fts5-porter-reindex.sql`).

## Rollout Checklist (Owner-approved maintenance window only)
1. Run full verified JSONL backup (`scripts/backup-lab.ps1` with pinned `fields: "full"`).
2. Capture a D1 Time Travel bookmark on `OBS`.
3. Execute Step 1 of `001-fts5-porter-reindex.sql` and run Step 2 in `<= 200`-row chunks (~4 batches for ~700 entries, well under D1's 100k `rows_written/day` free cap).
4. Verify `count(*) FROM lab_search == count(*) FROM lab_log` and test a stemmed query (`"optimizing"` -> `"optimize"`).
