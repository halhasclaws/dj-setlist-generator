// New-sets inbox (profile menu → New sets). Pure helpers shared by the server
// loader, the page and the client stack, so grouping and unread rules can be
// tested without a database.

export const NEW_SETS_FEED_WEEKS = 12;
export const NEW_SETS_UNREAD_WINDOW_DAYS = 28;
export const NEW_SETS_FEED_LIMIT = 500;
export const NEW_SETS_TIME_ZONE = "America/New_York";

export type NewSetItem = {
  artistName: string;
  artistSlug: string;
  createdAt: string;
  durationSeconds: number;
  id: string;
  read: boolean;
  recognitionRate: number | null;
  slug: string;
  thumbnailUrl: string | null;
  title: string;
  totalTracks: number;
  weekStart: string;
};

export type NewSetArtistStack = {
  artistName: string;
  artistSlug: string;
  sets: NewSetItem[];
  unreadCount: number;
};

export type NewSetWeek = {
  artists: NewSetArtistStack[];
  setCount: number;
  unreadCount: number;
  weekStart: string;
};

export type NewSetsFeed = {
  unreadCount: number;
  weeks: NewSetWeek[];
};

const byNewest = (left: NewSetItem, right: NewSetItem) =>
  right.createdAt.localeCompare(left.createdAt) || left.title.localeCompare(right.title);

// Unread sets first (newest first), then read ones. The order is fixed for a
// visit: marking a set read moves it to the back of its stack on the client.
export const orderStackSets = (items: NewSetItem[]) => [
  ...items.filter((item) => !item.read).sort(byNewest),
  ...items.filter((item) => item.read).sort(byNewest),
];

// Weeks newest first; inside a week, artists with unread sets first, then by
// their newest set. One stack per artist per week.
export const groupNewSets = (items: NewSetItem[]): NewSetsFeed => {
  const weeks = new Map<string, Map<string, NewSetItem[]>>();

  for (const item of items) {
    const artistKey = item.artistSlug || item.artistName;
    const week = weeks.get(item.weekStart) ?? new Map<string, NewSetItem[]>();
    week.set(artistKey, [...(week.get(artistKey) ?? []), item]);
    weeks.set(item.weekStart, week);
  }

  const grouped = [...weeks.entries()]
    .sort(([left], [right]) => right.localeCompare(left))
    .map(([weekStart, artistMap]): NewSetWeek => {
      const artists = [...artistMap.values()]
        .map((sets): NewSetArtistStack => {
          const ordered = orderStackSets(sets);
          return {
            artistName: ordered[0].artistName,
            artistSlug: ordered[0].artistSlug,
            sets: ordered,
            unreadCount: ordered.filter((item) => !item.read).length,
          };
        })
        .sort((left, right) => {
          const unreadDelta = Number(right.unreadCount > 0) - Number(left.unreadCount > 0);
          if (unreadDelta) return unreadDelta;
          const newest = (stack: NewSetArtistStack) =>
            stack.sets.reduce((max, item) => (item.createdAt > max ? item.createdAt : max), "");
          return newest(right).localeCompare(newest(left)) || left.artistName.localeCompare(right.artistName);
        });

      return {
        artists,
        setCount: artists.reduce((total, stack) => total + stack.sets.length, 0),
        unreadCount: artists.reduce((total, stack) => total + stack.unreadCount, 0),
        weekStart,
      };
    });

  return {
    unreadCount: grouped.reduce((total, week) => total + week.unreadCount, 0),
    weeks: grouped,
  };
};

// "2026-12-07" → "WEEK OF DEC 7"
export const formatWeekLabel = (weekStart: string) => {
  const [year, month, day] = weekStart.split("-").map(Number);
  if (!year || !month || !day) return "WEEK";
  const label = new Date(Date.UTC(year, month - 1, day)).toLocaleDateString("en-US", {
    day: "numeric",
    month: "short",
    timeZone: "UTC",
  });
  return `WEEK OF ${label.toUpperCase()}`;
};

export const formatNewSetMeta = (item: Pick<NewSetItem, "durationSeconds" | "recognitionRate" | "totalTracks">) => {
  const seconds = Math.max(0, Math.floor(item.durationSeconds));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const duration = hours > 0 ? `${hours}H ${minutes}M` : `${minutes}M`;
  return `${item.totalTracks} TRACKS · ${Math.round(item.recognitionRate ?? 0)}% MATCH · ${duration}`;
};
