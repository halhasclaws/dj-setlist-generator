import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
const mocks = vi.hoisted(() => ({ execute: vi.fn(), event: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/db/client", () => ({ getDb: () => ({ execute: mocks.execute }) }));
vi.mock("@/lib/jobs/internal", () => ({ createWorkerEvent: mocks.event }));
import { enqueueWeeklyRefreshQuery, enqueueWeeklyRefreshes, refreshIntervalDays, refreshMaxActive } from "./weekly-refresh";

describe("weekly artist refresh", () => {
  beforeEach(() => vi.resetAllMocks());
  afterEach(() => vi.unstubAllEnvs());

  it("queues public artist discoveries only for covered, idle, overdue artists within free slots", () => {
    const query = new PgDialect().sqlToQuery(enqueueWeeklyRefreshQuery(7, 2));
    expect(query.sql).toContain("insert into ops.submissions");
    expect(query.sql).toContain("'artist', 'public', 'queued'");
    expect(query.sql).toContain("r.status = 'completed'");
    expect(query.sql).toContain("not a.active");
    expect(query.sql).toContain("pg_try_advisory_xact_lock");
    expect(query.sql).toContain("is_admin");
    expect(query.params).toEqual([7, 2]);
  });

  it("logs one event per queued refresh", async () => {
    mocks.execute.mockResolvedValue({ rows: [{ id: "a", artist_name: "Ben UFO" }, { id: "b", artist_name: "Raresh" }] });
    expect(await enqueueWeeklyRefreshes()).toEqual([{ id: "a", artistName: "Ben UFO" }, { id: "b", artistName: "Raresh" }]);
    expect(mocks.event).toHaveBeenCalledTimes(2);
    expect(mocks.event).toHaveBeenCalledWith(expect.objectContaining({ submissionId: "a", eventType: "submission.weekly_refresh" }));
  });

  it("does nothing when switched off", async () => {
    vi.stubEnv("DISCOVERY_WEEKLY_REFRESH", "off");
    expect(await enqueueWeeklyRefreshes()).toEqual([]);
    expect(mocks.execute).not.toHaveBeenCalled();
  });

  it("falls back to safe defaults for bad settings", () => {
    vi.stubEnv("DISCOVERY_REFRESH_DAYS", "nope");
    vi.stubEnv("DISCOVERY_REFRESH_MAX_ACTIVE", "-3");
    expect(refreshIntervalDays()).toBe(7);
    expect(refreshMaxActive()).toBe(2);
  });
});
