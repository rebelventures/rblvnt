-- REVIEW ONLY — NOT AUTO-EXECUTED BY WORKER (#515 / #609 / #613 / #690)
-- Proposal: Rebuild existing live D1 `lab_search` FTS5 virtual table with
-- `tokenize='porter unicode61'` so morphological stemming ("optimizing" -> "optimize")
-- works on existing entries in addition to fresh databases.
--
-- Prerequisites (DO NOT RUN WITHOUT OWNER APPROVAL + SIRENA REVIEW):
-- 1. Capture and verify a full private JSONL backup via `scripts/backup-lab.ps1`
--    (pinned to `fields: "full"`).
-- 2. Record the current Cloudflare D1 Time Travel bookmark for `OBS`.
-- 3. NOTE: Cloudflare D1 FTS5 SQL exports (`--compatibility sqlite3_cli_only`) are NOT
--    directly re-importable into D1; `lab_search` is strictly a derived index rebuilt
--    from canonical `lab_log`.
-- 4. Keep backfill chunked to <= 200 rows per batch so D1 `rows_written` stays well
--    below the 100,000 rows_written/day Cloudflare Workers Free cap.

-- Step 1: Recreate virtual table with porter unicode61 tokenizer (preserves lab_log intact)
DROP TRIGGER IF EXISTS lab_index;
DROP TABLE IF EXISTS lab_search;

CREATE VIRTUAL TABLE lab_search USING fts5(
  title,
  note,
  why,
  tags,
  ref,
  actor,
  directed,
  kind,
  content='lab_log',
  content_rowid='id',
  tokenize='porter unicode61'
);

CREATE TRIGGER lab_index AFTER INSERT ON lab_log BEGIN
  INSERT INTO lab_search(rowid,title,note,why,tags,ref,actor,directed,kind)
  VALUES(new.id,new.title,new.note,new.why,new.tags,new.ref,new.actor,new.directed,new.kind);
  INSERT INTO lab_current(root,latest,state,holder)
  SELECT coalesce(new.parent,new.id),new.id,new.state,
    CASE WHEN new.state='claimed' THEN new.actor END
  WHERE new.state IS NOT NULL
  ON CONFLICT(root) DO UPDATE SET latest=excluded.latest,state=excluded.state,holder=excluded.holder;
END;

-- Step 2: Chunked backfill template (repeat advancing :after_id in <=200-row batches)
-- Example Batch 1 (IDs 1..200):
-- INSERT INTO lab_search(rowid,title,note,why,tags,ref,actor,directed,kind)
-- SELECT id,title,note,why,tags,ref,actor,directed,kind
-- FROM lab_log
-- WHERE id > 0 AND id <= 200
-- ORDER BY id ASC;
--
-- Step 3: Post-reindex verification queries (read-only)
-- SELECT count(*) AS log_rows FROM lab_log;
-- SELECT count(*) AS fts_rows FROM lab_search;
-- SELECT rowid FROM lab_search WHERE lab_search MATCH 'optimize' LIMIT 5;
