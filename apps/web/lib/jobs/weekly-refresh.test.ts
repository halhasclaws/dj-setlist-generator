import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
const mocks = vi.hoisted(() => ({ execute: vi.fn(), event: vi.fn(), transferPause: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/db/client", () => ({ getDb: () => ({ execute: mocks.execute }) }));
vi.mock("@/lib/jobs/internal", () => ({ createWorkerEvent: mocks.event }));
vi.mock("@/lib/jobs/neon-transfer", () => ({ transferPauseActive: mocks.transferPause }));
import { effectiveRefreshDays, enqueueWeeklyRefreshQuery, enqueueWeeklyRefreshes, inWeekendRefreshWindow, refreshIntervalDays, refreshMaxActive, refreshMaxStoredWindows, refreshMonthlyWindowBudget } from "./weekly-refresh";

// Friday Dec 25, 2026 9 PM PST (inside the window) and Wednesday Dec 23 noon PST (outside).
const FRIDAY_NIGHT = new Date("2026-12-26T05:00:00Z");
const WEDNESDAY = new Date("2026-12-23T20:00:00Z");

describe("weekly artist refresh", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.transferPause.mockResolvedValue(false);
  });
  afterEach(() => vi.unstubAllEnvs());

  it("queues public artist discoveries only for covered, idle, overdue artists within free slots", () => {
    const query = new PgDialect().sqlToQuery(enqueueWeeklyRefreshQuery(7, 2));
    expect(query.sql).toContain("insert into ops.submissions");
    expect(query.sql).toContain("'artist', 'public', 'queued'");
    expect(query.sql).toContain("r.status = 'completed'");
    expect(query.sql).toContain("not a.active");
    expect(query.sql).toContain("pg_try_advisory_xact_lock");
    expect(query.sql).toContain("is_admin");
    expect(query.sql).toContain("latest_held");
    expect(query.sql).toContain("like 'Held: AI review unavailable%'");
    expect(query.params).toEqual([0, 0, 0, 0, 3, 7, 2]);
  });

  it("logs one event per queued refresh", async () => {
    mocks.execute.mockResolvedValue({ rows: [{ id: "a", artist_name: "Ben UFO" }, { id: "b", artist_name: "Raresh" }] });
    expect(await enqueueWeeklyRefreshes(FRIDAY_NIGHT)).toEqual([{ id: "a", artistName: "Ben UFO" }, { id: "b", artistName: "Raresh" }]);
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

  it("queues nothing outside the Friday night to Saturday window by default", async () => {
    expect(await enqueueWeeklyRefreshes(WEDNESDAY)).toEqual([]);
    expect(mocks.execute).not.toHaveBeenCalled();
  });

  it("opens Friday 10 AM Pacific and closes after Saturday", () => {
    expect(inWeekendRefreshWindow(new Date("2026-12-25T17:59:00Z"))).toBe(false); // Fri 9:59 AM PST
    expect(inWeekendRefreshWindow(new Date("2026-12-25T18:00:00Z"))).toBe(true); // Fri 10:00 AM PST
    expect(inWeekendRefreshWindow(new Date("2026-12-27T07:59:00Z"))).toBe(true); // Sat 11:59 PM PST
    expect(inWeekendRefreshWindow(new Date("2026-12-27T08:00:00Z"))).toBe(false); // Sun 12:00 AM PST
    expect(inWeekendRefreshWindow(new Date("2026-07-10T17:30:00Z"))).toBe(true); // Fri 10:30 AM PDT
    expect(inWeekendRefreshWindow(new Date("2026-12-24T20:00:00Z"))).toBe(false); // Thu noon PST
  });

  it("refreshes every covered artist once per weekend, or by DISCOVERY_REFRESH_DAYS when always on", async () => {
    expect(effectiveRefreshDays()).toBe(2);
    vi.stubEnv("DISCOVERY_REFRESH_WINDOW", "always");
    expect(effectiveRefreshDays()).toBe(7);
    mocks.execute.mockResolvedValue({ rows: [] });
    await enqueueWeeklyRefreshes(WEDNESDAY);
    expect(mocks.execute).toHaveBeenCalledTimes(1);
  });

  it("outside the window queues only held retries, and only when the scheduler asks", async () => {
    expect(await enqueueWeeklyRefreshes(WEDNESDAY)).toEqual([]);
    expect(mocks.execute).not.toHaveBeenCalled();
    mocks.execute.mockResolvedValue({ rows: [{ id: "h", artist_name: "DJ Pipe", held_retry: true }] });
    expect(await enqueueWeeklyRefreshes(WEDNESDAY, { includeHeld: true })).toEqual([{ id: "h", artistName: "DJ Pipe" }]);
    const query = new PgDialect().sqlToQuery(mocks.execute.mock.calls[0][0]);
    expect(query.params).toEqual([300000, 300000, 100000, 100000, 3, 36500, 2]);
    expect(mocks.event).toHaveBeenCalledWith(expect.objectContaining({ submissionId: "h", eventType: "submission.review_held_retry" }));
  });

  it("stops queueing for the month once the month's recognition windows reach the budget", async () => {
    expect(refreshMonthlyWindowBudget()).toBe(300000);
    vi.stubEnv("DISCOVERY_REFRESH_MONTHLY_WINDOWS", "0");
    expect(refreshMonthlyWindowBudget()).toBe(0);
    vi.stubEnv("DISCOVERY_REFRESH_MONTHLY_WINDOWS", "nope");
    expect(refreshMonthlyWindowBudget()).toBe(300000);
    vi.stubEnv("DISCOVERY_REFRESH_MONTHLY_WINDOWS", "120000");
    mocks.execute.mockResolvedValue({ rows: [] });
    await enqueueWeeklyRefreshes(FRIDAY_NIGHT);
    const query = new PgDialect().sqlToQuery(mocks.execute.mock.calls[0][0]);
    expect(query.sql).toContain("date_trunc('month', now() at time zone 'UTC')");
    expect(query.sql).toContain("'geometry'->>'segment_count'");
    expect(query.sql).toContain("month_windows.n <");
    expect(query.params.slice(0, 2)).toEqual([120000, 120000]);
  });

  it("queues nothing, held retries included, while Neon's transfer meter is at the pause level", async () => {
    mocks.transferPause.mockResolvedValue(true);
    expect(await enqueueWeeklyRefreshes(FRIDAY_NIGHT)).toEqual([]);
    expect(await enqueueWeeklyRefreshes(WEDNESDAY, { includeHeld: true })).toEqual([]);
    expect(mocks.execute).not.toHaveBeenCalled();
    expect(mocks.transferPause).toHaveBeenCalledWith(FRIDAY_NIGHT.getTime());
  });

  it("doesn't read the meter outside the window unless the scheduler asks for held retries", async () => {
    await enqueueWeeklyRefreshes(WEDNESDAY);
    expect(mocks.transferPause).not.toHaveBeenCalled();
  });

  it("waits while the stored Shazam results are near Neon's 1 GB storage cap", async () => {
    expect(refreshMaxStoredWindows()).toBe(100000);
    vi.stubEnv("DISCOVERY_REFRESH_MAX_STORED_WINDOWS", "0");
    expect(refreshMaxStoredWindows()).toBe(0);
    vi.stubEnv("DISCOVERY_REFRESH_MAX_STORED_WINDOWS", "80000");
    mocks.execute.mockResolvedValue({ rows: [] });
    await enqueueWeeklyRefreshes(FRIDAY_NIGHT);
    const query = new PgDialect().sqlToQuery(mocks.execute.mock.calls[0][0]);
    expect(query.sql).toContain("select count(*) as n from ops.segment_hits");
    expect(query.sql).toContain("stored_windows.n <");
    expect(query.params.slice(2, 4)).toEqual([80000, 80000]);
  });
});
