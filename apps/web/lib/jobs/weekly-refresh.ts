import "server-only";

import { sql } from "drizzle-orm";

import { getDb } from "@/lib/db/client";
import { createWorkerEvent } from "@/lib/jobs/internal";
import { transferPauseActive } from "@/lib/jobs/neon-transfer";

const db = getDb();

/** Days between discovery runs for an artist the archive already covers. */
export const refreshIntervalDays = () => {
  const days = Number(process.env.DISCOVERY_REFRESH_DAYS ?? 7);
  return Number.isFinite(days) && days >= 1 ? Math.floor(days) : 7;
};

/** Public artist discoveries allowed to be queued or running at once. */
export const refreshMaxActive = () => {
  const max = Number(process.env.DISCOVERY_REFRESH_MAX_ACTIVE ?? 2);
  return Number.isFinite(max) && max >= 0 ? Math.floor(max) : 2;
};

/**
 * Recognition windows (30 s audio slices) the refresh may start in a calendar
 * month (UTC, Neon's billing month), counted over every set run created that
 * month, manual ones included. At the budget, the refresh queues nothing until
 * the 1st; manual submissions still run. Neon's free plan allows 5 GB of data
 * transfer a month, and one window costs about 7-8 KB of it end to end (Dec
 * 2026), so the default 300,000 (about 2.4 GB) leaves room for the site and
 * manual sets. 0 turns the budget off.
 */
export const DEFAULT_REFRESH_MONTHLY_WINDOWS = 300_000;
export const refreshMonthlyWindowBudget = () => {
  const raw = process.env.DISCOVERY_REFRESH_MONTHLY_WINDOWS;
  const budget = Number(raw ?? DEFAULT_REFRESH_MONTHLY_WINDOWS);
  return raw !== undefined && raw.trim() !== "" && Number.isFinite(budget) && budget >= 0
    ? Math.floor(budget)
    : DEFAULT_REFRESH_MONTHLY_WINDOWS;
};

/**
 * Neon's free plan also caps storage at 1 GB a branch, and inserts fail past
 * it. Most of the database is the Shazam results of the last 7 days
 * (ops.segment_hits, about 3.5 KB a window with its indexes, kept 7 days and
 * then deleted by the scheduler's cleanup). The refresh (and held retries)
 * queue nothing while that many windows or more are stored; it picks up again
 * as older ones expire. Discoveries already queued still finish, so the
 * stored total can pass the limit by about two discoveries' sets. 100,000
 * windows is about 350 MB, on about 360 MB for everything else (Dec 2026), and
 * the Dec 26-27 peak of 171,000 stored windows fit at 958 MB. 0 turns it off.
 * Manual submissions are never blocked.
 */
export const DEFAULT_REFRESH_MAX_STORED_WINDOWS = 100_000;
export const refreshMaxStoredWindows = () => {
  const raw = process.env.DISCOVERY_REFRESH_MAX_STORED_WINDOWS;
  const limit = Number(raw ?? DEFAULT_REFRESH_MAX_STORED_WINDOWS);
  return raw !== undefined && raw.trim() !== "" && Number.isFinite(limit) && limit >= 0
    ? Math.floor(limit)
    : DEFAULT_REFRESH_MAX_STORED_WINDOWS;
};

export const weeklyRefreshEnabled = () => (process.env.DISCOVERY_WEEKLY_REFRESH ?? "on").toLowerCase() !== "off";

/**
 * When the refresh may queue artists. "weekend" (the default): Friday 10 AM to
 * Saturday 11:59 PM Pacific. It opens Friday morning so the batch is done
 * before the Saturday morning brief even when GitHub fires the scheduler cron
 * up to ~10 hours late; it stays open through Saturday in case it starts very
 * late. "always": any time, every DISCOVERY_REFRESH_DAYS days per artist.
 */
export const refreshWindowMode = () =>
  (process.env.DISCOVERY_REFRESH_WINDOW ?? "weekend").toLowerCase() === "always" ? "always" : "weekend";

const pacificWeekdayHour = (now: Date) => {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Los_Angeles",
    weekday: "short",
    hour: "numeric",
    hourCycle: "h23",
  }).formatToParts(now);
  const weekday = parts.find((part) => part.type === "weekday")?.value ?? "";
  const hour = Number(parts.find((part) => part.type === "hour")?.value ?? "0");
  return { weekday, hour };
};

/** Hour (Pacific, 24 h) on Friday when the weekend refresh window opens. */
export const REFRESH_WINDOW_FRIDAY_START_HOUR = 10;

export const inWeekendRefreshWindow = (now = new Date()) => {
  const { weekday, hour } = pacificWeekdayHour(now);
  return (weekday === "Fri" && hour >= REFRESH_WINDOW_FRIDAY_START_HOUR) || weekday === "Sat";
};

/**
 * Days since an artist's latest discovery before it is due. In the weekend
 * window every covered artist gets one refresh, except one discovered in the
 * last 2 days (for example a manual submission on Thursday).
 */
export const effectiveRefreshDays = () => (refreshWindowMode() === "always" ? refreshIntervalDays() : 2);

/**
 * A discovery the worker held because the AI review couldn't run (its error
 * summary starts with this, see worker/jobs/discover_artist.py) doesn't count
 * as a discovery: the artist is queued again HELD_RETRY_HOURS later, in or out
 * of the weekend window, covered or not.
 */
export const HELD_SUMMARY_PREFIX = "Held: AI review unavailable";
export const HELD_RETRY_HOURS = 3;
/** Days passed when only held retries may be queued (outside the window). */
const HELD_ONLY_DAYS = 36500;
const heldSubmission = sql.raw(
  `(s.status = 'failed' and coalesce(s.error_summary, '') like '${HELD_SUMMARY_PREFIX}%')`,
);

/**
 * One statement that queues a new public artist discovery for each covered
 * artist whose latest reviewed discovery is older than the interval, and for each
 * artist whose latest discovery was held, up to the free slots. "Covered" means an earlier public artist discovery for the name has at
 * least one completed set run. The discovery worker leaves out sets it already
 * processed, so a refresh only reviews and queues new ones.
 *
 * The requester is the latest requester when they are an admin (so the AI
 * review runs on Russell's subscription), else the first admin.
 */
export const enqueueWeeklyRefreshQuery = (
  intervalDays: number,
  maxActive: number,
  monthlyWindowBudget = 0,
  maxStoredWindows = 0,
) => sql`
  with lock as (
    select pg_try_advisory_xact_lock(hashtext('ops.weekly_artist_refresh')) as ok
  ),
  active as (
    select count(*)::int as n
    from ops.submissions
    where mode = 'artist' and visibility = 'public' and status in ('queued', 'running')
  ),
  month_windows as (
    select coalesce(sum(case
      when r.source_metadata->'shared_recognition'->'geometry'->>'segment_count' ~ '^[0-9]{1,9}$'
        then (r.source_metadata->'shared_recognition'->'geometry'->>'segment_count')::bigint
      else 0 end), 0) as n
    from ops.set_runs r
    where r.created_at >= date_trunc('month', now() at time zone 'UTC') at time zone 'UTC'
  ),
  stored_windows as (
    select count(*) as n from ops.segment_hits
  ),
  covered_ids as (
    select distinct r.submission_id from ops.set_runs r where r.status = 'completed'
  ),
  artists as (
    select
      lower(s.artist_name) as artist_key,
      (array_agg(s.artist_name order by s.created_at desc))[1] as artist_name,
      (array_agg(s.artist_aliases order by s.created_at desc))[1] as artist_aliases,
      (array_agg(s.requested_by order by s.created_at desc))[1] as requested_by,
      max(s.created_at) as last_created,
      max(s.created_at) filter (where not ${heldSubmission}) as last_reviewed_created,
      (array_agg(${heldSubmission} order by s.created_at desc))[1] as latest_held,
      bool_or(s.status in ('queued', 'running')) as active,
      bool_or(c.submission_id is not null) as covered
    from ops.submissions s
    left join covered_ids c on c.submission_id = s.id
    where s.mode = 'artist' and s.visibility = 'public' and s.artist_name is not null
    group by lower(s.artist_name)
  ),
  fallback_admin as (
    select user_id from authn.user_profiles where is_admin order by created_at limit 1
  ),
  due as (
    select a.*
    from artists a, lock, active, month_windows, stored_windows
    where lock.ok
      and (${monthlyWindowBudget} <= 0 or month_windows.n < ${monthlyWindowBudget})
      and (${maxStoredWindows} <= 0 or stored_windows.n < ${maxStoredWindows})
      and not a.active
      and a.last_created < now() - make_interval(hours => ${HELD_RETRY_HOURS})
      and (
        (a.covered and coalesce(a.last_reviewed_created, '-infinity'::timestamptz) < now() - make_interval(days => ${intervalDays}))
        or a.latest_held
      )
    order by a.last_created
    limit greatest(0, ${maxActive} - (select n from active))
  )
  insert into ops.submissions as ins (requested_by, mode, visibility, status, artist_name, artist_aliases)
  select
    coalesce(
      (select p.user_id from authn.user_profiles p where p.user_id = due.requested_by and p.is_admin),
      (select user_id from fallback_admin)
    ),
    'artist', 'public', 'queued', due.artist_name, coalesce(due.artist_aliases, '[]'::jsonb)
  from due
  where coalesce(
      (select p.user_id from authn.user_profiles p where p.user_id = due.requested_by and p.is_admin),
      (select user_id from fallback_admin)
    ) is not null
  returning ins.id, ins.artist_name, exists (
    select 1 from due d where lower(d.artist_name) = lower(ins.artist_name) and d.latest_held
  ) as held_retry
`;

/**
 * Queue due refreshes. Outside the weekend window nothing is queued, except
 * held retries when includeHeld is set (the scheduler sets it; the per-dispatch
 * call doesn't, so it stays free of database work outside the window). Nothing
 * is queued either while Neon's transfer meter is at the pause level
 * (lib/jobs/neon-transfer.ts).
 */
export const enqueueWeeklyRefreshes = async (now = new Date(), options: { includeHeld?: boolean } = {}) => {
  if (!weeklyRefreshEnabled()) return [];
  const inWindow = refreshWindowMode() === "always" || inWeekendRefreshWindow(now);
  if (!inWindow && !options.includeHeld) return [];
  if (await transferPauseActive(now.getTime())) return [];
  const days = inWindow ? effectiveRefreshDays() : HELD_ONLY_DAYS;
  const result = await db.execute(enqueueWeeklyRefreshQuery(days, refreshMaxActive(), refreshMonthlyWindowBudget(), refreshMaxStoredWindows()));
  const queued = result.rows.map((row) => ({
    id: String(row.id),
    artistName: String(row.artist_name),
    heldRetry: row.held_retry === true,
  }));
  for (const submission of queued) {
    await createWorkerEvent({
      submissionId: submission.id,
      eventType: submission.heldRetry ? "submission.review_held_retry" : "submission.weekly_refresh",
      message: submission.heldRetry
        ? `Discovery for ${submission.artistName} queued again after the AI review was unavailable`
        : `Weekly refresh queued for ${submission.artistName}`,
    });
  }
  return queued.map(({ id, artistName }) => ({ id, artistName }));
};
