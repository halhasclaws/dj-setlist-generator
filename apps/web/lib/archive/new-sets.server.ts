import "server-only";

import { and, eq, inArray, sql } from "drizzle-orm";

import { readableSetPredicate } from "@/lib/archive/access-policy";
import {
  groupNewSets,
  NEW_SETS_FEED_LIMIT,
  NEW_SETS_FEED_WEEKS,
  NEW_SETS_TIME_ZONE,
  NEW_SETS_UNREAD_WINDOW_DAYS,
  type NewSetItem,
  type NewSetsFeed,
} from "@/lib/archive/new-sets";
import { getDb, type AppDb } from "@/lib/db/client";
import { sets, userSetReads } from "@/lib/db/schema";

// New-sets inbox. The feed lists public sets added in the last
// NEW_SETS_FEED_WEEKS weeks. A set is unread for a user when it was added in the
// last NEW_SETS_UNREAD_WINDOW_DAYS days and they haven't marked it read, so a new
// account doesn't open to hundreds of unread sets from older catalogue runs.

export const MAX_MARK_READ_SET_IDS = NEW_SETS_FEED_LIMIT;

const unreadWindowDays = () => {
  const configured = Number(process.env.NEW_SETS_UNREAD_WINDOW_DAYS);
  return Number.isFinite(configured) && configured > 0 ? Math.floor(configured) : NEW_SETS_UNREAD_WINDOW_DAYS;
};

type NewSetRow = {
  artistName: string | null;
  artistSlug: string | null;
  createdAt: string | Date;
  durationSeconds: number | string | null;
  id: string;
  read: boolean;
  recognitionRate: number | string | null;
  slug: string;
  thumbnailUrl: string | null;
  title: string;
  totalTracks: number | string | null;
  unreadEligible: boolean;
  weekStart: string;
};

const toNumber = (value: number | string | null | undefined) => {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
};

export const mapNewSetRow = (row: NewSetRow): NewSetItem => ({
  artistName: row.artistName ?? "Unknown Artist",
  artistSlug: row.artistSlug ?? "",
  createdAt: new Date(row.createdAt).toISOString(),
  durationSeconds: toNumber(row.durationSeconds),
  id: row.id,
  // Sets older than the unread window count as read, even with no read row.
  read: Boolean(row.read) || !row.unreadEligible,
  recognitionRate: row.recognitionRate === null ? null : toNumber(row.recognitionRate),
  slug: row.slug,
  thumbnailUrl: row.thumbnailUrl,
  title: row.title,
  totalTracks: toNumber(row.totalTracks),
  weekStart: row.weekStart,
});

const listNewSetRows = async (userId: string, db: AppDb) => {
  const result = await db.execute(sql`
    SELECT
      mv.set_id::text AS id,
      mv.set_slug AS slug,
      mv.set_title AS title,
      mv.artist_slug AS "artistSlug",
      mv.artist_name AS "artistName",
      mv.duration_seconds AS "durationSeconds",
      mv.recognition_rate AS "recognitionRate",
      mv.thumbnail_url AS "thumbnailUrl",
      mv.total_tracks AS "totalTracks",
      s.created_at AS "createdAt",
      to_char(date_trunc('week', s.created_at AT TIME ZONE ${NEW_SETS_TIME_ZONE}), 'YYYY-MM-DD') AS "weekStart",
      (r.set_id IS NOT NULL) AS read,
      (s.created_at >= now() - make_interval(days => ${unreadWindowDays()})) AS "unreadEligible"
    FROM "app"."archive_home_set_library_index_mv" mv
    JOIN "app"."sets" s ON s.id = mv.set_id
    LEFT JOIN "app"."user_set_reads" r ON r.set_id = mv.set_id AND r.user_id = ${userId}
    WHERE s.visibility = 'public'
      AND s.created_at >= now() - make_interval(days => ${NEW_SETS_FEED_WEEKS * 7})
    ORDER BY s.created_at DESC, mv.set_title ASC
    LIMIT ${NEW_SETS_FEED_LIMIT}
  `);
  return (result.rows as NewSetRow[]).map(mapNewSetRow);
};

export const getNewSetsFeed = async (userId: string, deps: { db?: AppDb } = {}): Promise<NewSetsFeed> =>
  groupNewSets(await listNewSetRows(userId, deps.db ?? getDb()));

export const countUnreadNewSets = async (userId: string, deps: { db?: AppDb } = {}): Promise<number> => {
  const db = deps.db ?? getDb();
  const result = await db.execute(sql`
    SELECT count(*)::int AS "unreadCount"
    FROM "app"."archive_home_set_library_index_mv" mv
    JOIN "app"."sets" s ON s.id = mv.set_id
    WHERE s.visibility = 'public'
      AND s.created_at >= now() - make_interval(days => ${unreadWindowDays()})
      AND NOT EXISTS (
        SELECT 1 FROM "app"."user_set_reads" r WHERE r.set_id = mv.set_id AND r.user_id = ${userId}
      )
  `);
  return toNumber((result.rows[0] as { unreadCount?: number | string } | undefined)?.unreadCount);
};

// Marks the given sets read (or unread) for the user. Only sets the user can
// read are touched; returns the ids that were saved.
export const setNewSetsRead = async (
  userId: string,
  setIds: string[],
  read: boolean,
  deps: { db?: AppDb; now?: Date } = {},
): Promise<string[]> => {
  const db = deps.db ?? getDb();
  const unique = [...new Set(setIds)].filter(Boolean).slice(0, MAX_MARK_READ_SET_IDS);
  if (unique.length === 0) return [];

  const readable = await db
    .select({ id: sets.id })
    .from(sets)
    .where(and(inArray(sets.id, unique), readableSetPredicate(userId)));
  const readableIds = readable.map((row) => row.id);
  if (readableIds.length === 0) return [];

  if (read) {
    const now = deps.now ?? new Date();
    await db
      .insert(userSetReads)
      .values(readableIds.map((setId) => ({ createdAt: now, setId, userId })))
      .onConflictDoNothing({ target: [userSetReads.userId, userSetReads.setId] });
  } else {
    await db
      .delete(userSetReads)
      .where(and(eq(userSetReads.userId, userId), inArray(userSetReads.setId, readableIds)));
  }

  return readableIds;
};
