import { sql } from "drizzle-orm";
import { setRuns } from "@/lib/db/schema";
import { setRunRetryAttemptLimit } from "./policy";
import { retireWorkflowOwner } from "./publication";
import { buildRequeueWithCleanupQuery } from "./requeue";

// Keep recovery predicates in the application release. The older database
// functions predate cancellation's publication boundary and can erase it.
export const recoverStaleLeasesQuery = sql`
  with recovered as (
    update ops.set_run_leases lease
    set status = 'pending', claimed_by = null, claimed_at = null, updated_at = now()
    from ops.set_runs run
    where lease.set_run_id = run.id
      and lease.status = 'claimed' and lease.claimed_at < now() - interval '15 minutes'
      and run.publication_visibility = 'public'
      and not (coalesce(run.source_metadata, '{}'::jsonb) ? 'shared_recognition')
      and run.cancel_requested_at is null
      and run.status in ('dispatched', 'resolving', 'recognizing', 'aggregating', 'enriching')
      and run.published_set_id is null
      and run.stage is distinct from 'publishing_committed'
    returning lease.id
  ) select count(*)::integer as recovered from recovered
`;

export const recoverStaleRunsQuery = sql`
  with recovered as (
    update ops.set_runs
    set status = case when cancel_requested_at is not null or status = 'cancelling'
                      then 'cancelled' else 'queued' end,
        stage = case when cancel_requested_at is not null or status = 'cancelling'
                     then 'cancelled' else 'queued' end,
        completed_at = case when cancel_requested_at is not null or status = 'cancelling'
                            then now() else null end,
        source_metadata = case when cancel_requested_at is not null or status = 'cancelling'
                               then source_metadata else ${retireWorkflowOwner()} end,
        heartbeat_at = null, updated_at = now()
    where publication_visibility = 'public'
      and not (coalesce(source_metadata, '{}'::jsonb) ? 'shared_recognition')
      and status in ('dispatched', 'resolving', 'recognizing', 'aggregating', 'enriching', 'publishing', 'cancelling')
      and coalesce(heartbeat_at, updated_at, created_at) < now() - interval '30 minutes'
      and published_set_id is null
      and stage is distinct from 'publishing_committed'
    returning id, status
  ), cancelled_leases as (
    update ops.set_run_leases
    set status = 'cancelled', completed_at = now(), updated_at = now()
    where set_run_id in (select id from recovered where status = 'cancelled')
      and status in ('pending', 'claimed')
  ), expired_shared as (
    -- A cooldown can outlast the remaining lifetime. Do not leave that queued
    -- run permanently unclaimable, or dispatch a workflow merely to expire it.
    update ops.set_runs run
    set status = 'failed', stage = 'recognition_budget_exhausted',
        error_summary = 'Durable recognition deadline exhausted',
        completed_at = now(), updated_at = now()
    where run.publication_visibility = 'public' and run.status = 'queued'
      and run.cancel_requested_at is null and run.published_set_id is null
      and run.stage is distinct from 'publishing_committed'
      and run.source_metadata->'shared_recognition'->>'version' = '1'
      and run.source_metadata->'shared_recognition'->'policy_version' is distinct from '3'::jsonb
      and run.source_metadata->'shared_recognition'->>'review_required' = 'false'
      and run.source_metadata->'shared_recognition'->>'in_flight' = 'false'
      and case when jsonb_typeof(run.source_metadata->'shared_recognition'->'deadline') = 'number'
        then (run.source_metadata->'shared_recognition'->>'deadline')::numeric <= extract(epoch from now())
        else false end
      and not exists (select 1 from ops.segment_hits h where h.set_run_id=run.id
        and h.raw_data->'shared_recognition'->>'in_flight' = 'true')
    returning id
  ) select ((select count(*) from recovered) + (select count(*) from expired_shared))::integer as recovered
`;

// Backstop for shared-recognition runs that stopped without a workflow left to
// finalize them (a crashed job, a lost finalize callback). The stale-run query
// above skips shared runs on purpose; this one only takes a run whose heartbeat
// is older than any GitHub job can live (the longest job is 355 minutes) and
// whose durable state is clean, and requeues it through the same guarded query
// the finalizer uses: completed windows are kept, claimed leases go back to
// pending, an in-flight request blocks it, and each recovery counts against the
// retry limit. Hal's local D06 runs (stage local_*) are never touched.
export const orphanedSharedRunAge = "8 hours";

export const recoverOrphanedSharedRunsQuery = buildRequeueWithCleanupQuery({
  predicate: sql`(${setRuns.status} in ('dispatched', 'resolving', 'recognizing', 'aggregating', 'enriching', 'publishing')
    and coalesce(${setRuns.sourceMetadata}, '{}'::jsonb) ? 'shared_recognition'
    and coalesce(${setRuns.stage}, '') not like 'local%'
    and coalesce(${setRuns.heartbeatAt}, ${setRuns.updatedAt}, ${setRuns.createdAt}) < now() - ${orphanedSharedRunAge}::interval
    and ${setRuns.cancelRequestedAt} is null
    and ${setRuns.publishedSetId} is null
    and ${setRuns.stage} is distinct from 'publishing_committed'
    and ${setRuns.attemptCount} < ${setRunRetryAttemptLimit})`,
  stage: "queued",
  incrementAttempt: true,
});
