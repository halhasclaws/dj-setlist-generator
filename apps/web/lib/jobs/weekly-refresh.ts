import "server-only";

import { sql } from "drizzle-orm";

import { getDb } from "@/lib/db/client";
import { createWorkerEvent } from "@/lib/jobs/internal";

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
 * One statement that queues a new public artist discovery for each covered
 * artist whose latest discovery is older than the interval, up to the free
 * slots. "Covered" means an earlier public artist discovery for the name has at
 * least one completed set run. The discovery worker leaves out sets it already
 * processed, so a refresh only reviews and queues new ones.
 *
 * The requester is the latest requester when they are an admin (so the AI
 * review runs on Russell's subscription), else the first admin.
 */
export const enqueueWeeklyRefreshQuery = (intervalDays: number, maxActive: number) => sql`
  with lock as (
    select pg_try_advisory_xact_lock(hashtext('ops.weekly_artist_refresh')) as ok
  ),
  active as (
    select count(*)::int as n
    from ops.submissions
    where mode = 'artist' and visibility = 'public' and status in ('queued', 'running')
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
    from artists a, lock, active
    where lock.ok
      and a.covered
      and not a.active
      and a.last_created < now() - make_interval(days => ${intervalDays})
    order by a.last_created
    limit greatest(0, ${maxActive} - (select n from active))
  )
  insert into ops.submissions (requested_by, mode, visibility, status, artist_name, artist_aliases)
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
  returning id, artist_name
`;

export const enqueueWeeklyRefreshes = async (now = new Date()) => {
  if (!weeklyRefreshEnabled()) return [];
  if (refreshWindowMode() === "weekend" && !inWeekendRefreshWindow(now)) return [];
  const result = await db.execute(enqueueWeeklyRefreshQuery(effectiveRefreshDays(), refreshMaxActive()));
  const queued = result.rows.map((row) => ({ id: String(row.id), artistName: String(row.artist_name) }));
  for (const submission of queued) {
    await createWorkerEvent({
      submissionId: submission.id,
      eventType: "submission.weekly_refresh",
      message: `Weekly refresh queued for ${submission.artistName}`,
    });
  }
  return queued;
};
