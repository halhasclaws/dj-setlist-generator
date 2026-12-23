import "server-only";

import { sql } from "drizzle-orm";

import { getDb } from "@/lib/db/client";
import { createWorkerEvent } from "@/lib/jobs/internal";
import { dispatchPendingWork } from "@/lib/jobs/dispatch";
import { recoverOrphanedSharedRunsQuery, recoverStaleLeasesQuery, recoverStaleRunsQuery } from "./recovery-sql";
import { enqueueWeeklyRefreshes } from "./weekly-refresh";

const db = getDb();

export const runSchedulerRecovery = async () => {
  // Recover leases before runs: a run reset to queued must not have stale claimed
  // leases still attached when the dispatcher picks it up again.
  const leaseRecovery = await db.execute(
    recoverStaleLeasesQuery,
  );
  const runRecovery = await db.execute(
    recoverStaleRunsQuery,
  );
  const orphanRecovery = await db.execute(recoverOrphanedSharedRunsQuery);
  const orphanedRunIds = (orphanRecovery?.rows ?? []).map((row) => String(row.id));
  if (orphanedRunIds.length > 0) {
    // Same as a finalizer requeue: keep the artist submission running (not
    // queued, which would re-run its discovery) and record each recovery. The
    // runs are already requeued, so a failure here must not block dispatch.
    try {
      const idList = sql.join(orphanedRunIds.map((id) => sql`${id}::uuid`), sql`, `);
      const owners = await db.execute(sql`
        update ops.submissions s set status = 'running', error_summary = null, completed_at = null, updated_at = now()
        from ops.set_runs r where r.submission_id = s.id and r.id in (${idList})
        returning r.id as set_run_id, s.id as submission_id
      `);
      const submissionByRun = new Map((owners?.rows ?? []).map((row) => [String(row.set_run_id), String(row.submission_id)]));
      for (const id of orphanedRunIds) {
        await createWorkerEvent({
          submissionId: submissionByRun.get(id),
          setRunId: id,
          eventType: "set_run.requeued",
          message: "Scheduler recovered a recognition run that stopped without a workflow to finish it; completed windows kept",
          details: { recovery: "orphaned_shared_run", staleAfter: "8 hours" },
        });
      }
    } catch (error) {
      await createWorkerEvent({
        eventType: "scheduler.orphan_bookkeeping_failed",
        message: error instanceof Error ? error.message.slice(0, 300) : "Orphan recovery bookkeeping failed",
        details: { setRunIds: orphanedRunIds },
      }).catch(() => undefined);
    }
  }
  const cleanup = await db.execute(sql`select ops.cleanup_expired_ops_data() as counts`);

  const recoveredLeases = Number(leaseRecovery.rows[0]?.recovered ?? 0);
  const recoveredRuns = Number(runRecovery.rows[0]?.recovered ?? 0) + orphanedRunIds.length;
  const cleanupCounts = (cleanup.rows[0]?.counts ?? {}) as Record<string, number>;

  if (recoveredLeases > 0 || recoveredRuns > 0) {
    await createWorkerEvent({
      eventType: "scheduler.stale_recovery",
      message: `Recovered ${recoveredLeases} stale lease(s) and ${recoveredRuns} stale run(s)`,
      details: { recoveredLeases, recoveredRuns },
    });
  }

  // Queue weekly re-discovery for covered artists before dispatching, so a
  // refresh goes out on this tick. A failure here must not block dispatch.
  let weeklyRefresh: { id: string; artistName: string }[] = [];
  try {
    weeklyRefresh = await enqueueWeeklyRefreshes(new Date(), { includeHeld: true });
  } catch (error) {
    await createWorkerEvent({
      eventType: "scheduler.weekly_refresh_failed",
      message: error instanceof Error ? error.message : "Weekly refresh failed",
    });
  }

  const { artistDispatch, setDispatch } = await dispatchPendingWork();

  return {
    recoveredLeases,
    recoveredRuns,
    cleanup: cleanupCounts,
    weeklyRefresh,
    artistDispatch,
    setDispatch,
  };
};
