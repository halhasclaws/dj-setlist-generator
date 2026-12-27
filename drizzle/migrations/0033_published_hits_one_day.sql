-- Shazam results of a published set are deleted a day after it publishes,
-- instead of after 7 days. Only recognition, retries and publishing read them;
-- after publishing, only the jobs page's match counts did, so the counts are
-- copied onto the run (source_metadata.segment_hit_rollup) before the rows go.
-- Runs that are not published (failed, cancelled, deduped) keep the 7-day rule.
-- Private runs are never touched.

-- The evidence guard protects a shared run's results until its retry deadline
-- (about 7 days after it starts). A completed, published run retries no more,
-- so its results may go once it has been published for a day.
CREATE OR REPLACE FUNCTION ops.guard_shared_recognition_evidence()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE r ops.set_runs; protected boolean;
BEGIN
  SELECT * INTO r FROM ops.set_runs WHERE id=OLD.set_run_id;
  IF r.publication_visibility IS DISTINCT FROM 'public' OR
     r.source_metadata->'shared_recognition'->>'version' IS DISTINCT FROM '1'
  THEN IF TG_OP='DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF; END IF;
  IF TG_TABLE_NAME='segment_hits' AND TG_OP='DELETE'
     AND r.status='completed' AND r.published_set_id IS NOT NULL
     AND r.completed_at < now() - interval '1 day'
     AND r.source_metadata->'shared_recognition'->>'review_required' = 'false'
     AND r.source_metadata->'shared_recognition'->>'in_flight' = 'false'
  THEN RETURN OLD; END IF;
  protected := r.status NOT IN ('completed','failed','cancelled')
    OR r.source_metadata->'shared_recognition'->>'review_required' IS DISTINCT FROM 'false'
    OR r.source_metadata->'shared_recognition'->>'in_flight' IS DISTINCT FROM 'false'
    OR jsonb_typeof(r.source_metadata->'shared_recognition'->'deadline') IS DISTINCT FROM 'number';
  IF NOT protected THEN
    protected := (r.source_metadata->'shared_recognition'->>'deadline')::numeric > extract(epoch from now())
      OR EXISTS (SELECT 1 FROM ops.segment_hits h WHERE h.set_run_id=r.id
        AND h.raw_data->'shared_recognition'->>'in_flight' = 'true');
  END IF;
  IF TG_TABLE_NAME='segment_hits' THEN
    IF TG_OP='UPDATE' THEN
      -- Settling an in-flight reservation is permitted; overwriting completed
      -- valid evidence is not. The worker owns reservation-token CAS.
      IF OLD.raw_data->'shared_recognition'->>'valid' = 'true' THEN
        RAISE EXCEPTION 'Shared recognition valid evidence is immutable';
      END IF;
    ELSIF protected THEN
      RAISE EXCEPTION 'Shared recognition evidence requires retention/reconciliation';
    END IF;
  ELSIF TG_OP='DELETE' AND protected THEN
    RAISE EXCEPTION 'Shared recognition leases require retention/reconciliation';
  END IF;
  IF TG_OP='DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
END;
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "ops"."cleanup_expired_ops_data"()
RETURNS jsonb
LANGUAGE sql
AS $$
  WITH
    -- Up to 100 published runs a call, oldest first, so one scheduler tick
    -- stays short; a weekend batch publishes a few hundred over a day or two.
    published_runs AS (
      SELECT r.id FROM ops.set_runs r
      WHERE r.publication_visibility='public' AND r.status='completed'
        AND r.published_set_id IS NOT NULL
        AND r.completed_at < now() - interval '1 day'
        AND (NOT (coalesce(r.source_metadata,'{}'::jsonb) ? 'shared_recognition')
          OR (r.source_metadata->'shared_recognition'->>'review_required' = 'false'
            AND r.source_metadata->'shared_recognition'->>'in_flight' = 'false'))
        AND EXISTS (SELECT 1 FROM ops.segment_hits h WHERE h.set_run_id=r.id)
      ORDER BY r.completed_at
      LIMIT 100
    ),
    saved_rollups AS (
      UPDATE ops.set_runs r
      SET source_metadata = coalesce(r.source_metadata,'{}'::jsonb) || jsonb_build_object(
        'segment_hit_rollup', jsonb_build_object('hit_count', c.hit_count, 'recognized_count', c.recognized_count))
      FROM (
        SELECT h.set_run_id, count(*) AS hit_count, count(*) FILTER (WHERE h.recognized) AS recognized_count
        FROM ops.segment_hits h WHERE h.set_run_id IN (SELECT id FROM published_runs)
        GROUP BY h.set_run_id
      ) c
      WHERE r.id=c.set_run_id
      RETURNING r.id
    ),
    deleted_published_hits AS (
      DELETE FROM ops.segment_hits h USING published_runs p
      WHERE h.set_run_id=p.id
      RETURNING h.id
    ),
    deleted_hits AS (
      DELETE FROM ops.segment_hits
      WHERE created_at < now() - interval '7 days'
        AND set_run_id NOT IN (SELECT id FROM published_runs)
        AND EXISTS (SELECT 1 FROM ops.set_runs r WHERE r.id=segment_hits.set_run_id AND r.publication_visibility='public'
          AND (NOT (coalesce(r.source_metadata,'{}'::jsonb) ? 'shared_recognition')
            OR (r.status IN ('completed','failed','cancelled')
              AND r.source_metadata->'shared_recognition'->>'review_required' = 'false'
              AND r.source_metadata->'shared_recognition'->>'in_flight' = 'false'
              AND jsonb_typeof(r.source_metadata->'shared_recognition'->'deadline') = 'number'
              AND (r.source_metadata->'shared_recognition'->>'deadline')::numeric <= extract(epoch from now())
              AND NOT EXISTS (SELECT 1 FROM ops.segment_hits h WHERE h.set_run_id=r.id
                AND h.raw_data->'shared_recognition'->>'in_flight' = 'true'))))
      RETURNING id
    ),
    deleted_events AS (
      DELETE FROM ops.worker_events
      WHERE created_at < now() - interval '14 days'
      RETURNING id
    ),
    deleted_candidates AS (
      DELETE FROM ops.discovery_candidates
      WHERE created_at < now() - interval '7 days'
      RETURNING id
    )
  SELECT jsonb_build_object(
    'deleted_segment_hits',        (SELECT count(*) FROM deleted_hits) + (SELECT count(*) FROM deleted_published_hits),
    'deleted_published_hits',      (SELECT count(*) FROM deleted_published_hits),
    'saved_hit_rollups',           (SELECT count(*) FROM saved_rollups),
    'deleted_worker_events',       (SELECT count(*) FROM deleted_events),
    'deleted_discovery_candidates',(SELECT count(*) FROM deleted_candidates)
  );
$$;
--> statement-breakpoint
COMMENT ON FUNCTION ops.cleanup_expired_ops_data() IS 'published-hits-one-day-v1';
