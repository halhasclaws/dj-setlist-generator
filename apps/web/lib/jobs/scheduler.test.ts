import { beforeEach, describe, expect, it, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
const mocks = vi.hoisted(() => ({ execute: vi.fn(), dispatch: vi.fn(), event: vi.fn(), refresh: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/db/client", () => ({ getDb: () => ({ execute: mocks.execute }) }));
vi.mock("@/lib/jobs/dispatch", () => ({ dispatchPendingWork: mocks.dispatch }));
vi.mock("@/lib/jobs/internal", () => ({ createWorkerEvent: mocks.event }));
vi.mock("./weekly-refresh", () => ({ enqueueWeeklyRefreshes: mocks.refresh }));
import { runSchedulerRecovery } from "./scheduler";

describe("scheduler recovery", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.refresh.mockResolvedValue([]);
  });
  it("queues weekly refreshes after cleanup and before dispatch", async () => {
    const order: string[] = [];
    mocks.execute.mockResolvedValue({ rows: [] });
    mocks.refresh.mockImplementation(async () => { order.push("refresh"); return [{ id: "s1", artistName: "Ben UFO" }]; });
    mocks.dispatch.mockImplementation(async () => { order.push("dispatch"); return { artistDispatch: [], setDispatch: [] }; });
    const result = await runSchedulerRecovery();
    expect(order).toEqual(["refresh", "dispatch"]);
    expect(result.weeklyRefresh).toEqual([{ id: "s1", artistName: "Ben UFO" }]);
  });
  it("still dispatches when the weekly refresh fails", async () => {
    mocks.execute.mockResolvedValue({ rows: [] });
    mocks.refresh.mockRejectedValue(new Error("refresh broke"));
    mocks.dispatch.mockResolvedValue({ artistDispatch: [], setDispatch: [] });
    await runSchedulerRecovery();
    expect(mocks.dispatch).toHaveBeenCalledTimes(1);
    expect(mocks.event).toHaveBeenCalledWith(expect.objectContaining({ eventType: "scheduler.weekly_refresh_failed" }));
  });
  it("finishes recovery and cleanup before dispatching once", async () => {
    const order: string[] = [];
    mocks.execute
      .mockImplementationOnce(async () => { order.push("leases"); return { rows: [{ recovered: 2 }] }; })
      .mockImplementationOnce(async () => { order.push("runs"); return { rows: [{ recovered: 1 }] }; })
      .mockImplementationOnce(async () => { order.push("orphans"); return { rows: [] }; })
      .mockImplementationOnce(async () => { order.push("cleanup"); return { rows: [{ counts: {} }] }; });
    mocks.dispatch.mockImplementation(async () => { order.push("dispatch"); return { artistDispatch: [], setDispatch: [] }; });
    const result = await runSchedulerRecovery();
    expect(order).toEqual(["leases", "runs", "orphans", "cleanup", "dispatch"]);
    expect(result).toMatchObject({ recoveredLeases: 2, recoveredRuns: 1 });
    expect(mocks.dispatch).toHaveBeenCalledTimes(1);
    expect(mocks.event).toHaveBeenCalledOnce();
  });
  it("uses guarded recovery instead of legacy functions that erase publication boundaries", async () => {
    mocks.execute.mockResolvedValue({ rows: [] });
    mocks.dispatch.mockResolvedValue({ artistDispatch: [], setDispatch: [] });
    await runSchedulerRecovery();
    const dialect = new PgDialect();
    const queries = mocks.execute.mock.calls.slice(0, 2).map(([query]) => dialect.sqlToQuery(query).sql);
    for (const query of queries) {
      expect(query).toContain("published_set_id is null");
      expect(query).toContain("stage is distinct from 'publishing_committed'");
      expect(query).not.toContain("ops.recover_stale_");
    }
    expect(queries[1]).toContain("cancel_requested_at is not null or status = 'cancelling'");
    expect(queries[1]).toContain("cancelled_leases");
  });
  it("requeues orphaned shared-recognition runs through the guarded requeue and records each", async () => {
    mocks.execute
      .mockResolvedValueOnce({ rows: [{ recovered: 0 }] })
      .mockResolvedValueOnce({ rows: [{ recovered: 0 }] })
      .mockResolvedValueOnce({ rows: [{ id: "run-a" }, { id: "run-b" }] })
      .mockResolvedValueOnce({ rows: [{ set_run_id: "run-a", submission_id: "sub-1" }, { set_run_id: "run-b", submission_id: "sub-1" }] })
      .mockResolvedValue({ rows: [{ counts: {} }] });
    mocks.dispatch.mockResolvedValue({ artistDispatch: [], setDispatch: [] });
    const result = await runSchedulerRecovery();
    expect(result.recoveredRuns).toBe(2);
    const orphanSql = new PgDialect().sqlToQuery(mocks.execute.mock.calls[2][0]).sql;
    expect(orphanSql).toContain("? 'shared_recognition'");
    expect(orphanSql).toContain("not like 'local%'");
    expect(orphanSql).toContain("'in_flight' = 'false'");
    expect(orphanSql).toContain("reset_shared_leases");
    expect(orphanSql).toContain("published_set_id\" is null");
    expect(mocks.event).toHaveBeenCalledWith(expect.objectContaining({ setRunId: "run-a", submissionId: "sub-1", eventType: "set_run.requeued" }));
    expect(mocks.dispatch).toHaveBeenCalledTimes(1);
    // ids go in as separate uuid-cast params, never as a row value cast to uuid[]
    const ownersQuery = new PgDialect().sqlToQuery(mocks.execute.mock.calls[3][0]);
    expect(ownersQuery.sql).toMatch(/r\.id in \(\$1::uuid, \$2::uuid\)/);
    expect(ownersQuery.params).toEqual(["run-a", "run-b"]);
  });
  it("still dispatches when orphan bookkeeping fails after the requeue", async () => {
    mocks.execute
      .mockResolvedValueOnce({ rows: [{ recovered: 0 }] })
      .mockResolvedValueOnce({ rows: [{ recovered: 0 }] })
      .mockResolvedValueOnce({ rows: [{ id: "run-a" }] })
      .mockRejectedValueOnce(new Error("bookkeeping broke"))
      .mockResolvedValue({ rows: [{ counts: {} }] });
    mocks.event.mockResolvedValue(undefined);
    mocks.dispatch.mockResolvedValue({ artistDispatch: [], setDispatch: [] });
    expect((await runSchedulerRecovery()).recoveredRuns).toBe(1);
    expect(mocks.dispatch).toHaveBeenCalledTimes(1);
    expect(mocks.event).toHaveBeenCalledWith(expect.objectContaining({ eventType: "scheduler.orphan_bookkeeping_failed" }));
  });
  it("does not dispatch when recovery fails", async () => {
    mocks.execute.mockRejectedValueOnce(new Error("database unavailable"));
    await expect(runSchedulerRecovery()).rejects.toThrow("database unavailable");
    expect(mocks.dispatch).not.toHaveBeenCalled();
  });
  it("empty recovery dispatches once without a misleading recovery event", async () => {
    mocks.execute.mockResolvedValue({ rows: [] });
    mocks.dispatch.mockResolvedValue({ artistDispatch: [], setDispatch: [] });
    expect(await runSchedulerRecovery()).toMatchObject({ recoveredLeases: 0, recoveredRuns: 0 });
    expect(mocks.event).not.toHaveBeenCalled();
    expect(mocks.dispatch).toHaveBeenCalledTimes(1);
  });
});
