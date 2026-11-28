-- One night's numbers from the Dobby database, one row. Read-only.
--   sqlite3 -readonly -header -cmd '.parameter set $from "2026-11-22T20:00:00Z"' -cmd '.parameter set $to "2026-11-23T08:00:00Z"' <path to dobby.db> < scripts/night.sql
-- $from and $to are ISO times (UTC). plan_peak_pct is the highest five-hour plan window reached; the weekly total is not stored. cost_usd sums runs only: steps.cost_usd and reviews.cost copy spend that every model call already logs in runs.
SELECT
  (SELECT COUNT(DISTINCT r.ticket) FROM runs r JOIN tickets t ON t.id = r.ticket
    WHERE r.kind = 'build' AND t.onto IS NULL AND r.at >= $from AND r.at < $to) AS tickets_tried,
  (SELECT COUNT(*) FROM tickets
    WHERE status = 'shipped' AND onto IS NULL AND NOT (COALESCE(note, '') LIKE 'Marked done%' AND COALESCE(note, '') NOT LIKE '%/pull/%')
      AND updated_at >= $from AND updated_at < $to) AS prs_merged,
  (SELECT COUNT(*) FROM findings WHERE proven = 1 AND at >= $from AND at < $to) AS findings_with_proof,
  (SELECT COUNT(*) FROM findings WHERE at >= $from AND at < $to) AS findings_total,
  (SELECT COUNT(DISTINCT repo || '#' || pr) FROM reviews WHERE verdict = 'fail' AND at >= $from AND at < $to) AS prs_sent_back,
  (SELECT COALESCE(MAX(peak), 0) FROM windows
    WHERE reset_at >= CAST(strftime('%s', $from) AS INTEGER) * 1000 AND reset_at < CAST(strftime('%s', $to) AS INTEGER) * 1000 + 18000000) AS plan_peak_pct,
  ROUND((SELECT COALESCE(SUM(cost_usd), 0) FROM runs WHERE at >= $from AND at < $to), 4) AS cost_usd;
