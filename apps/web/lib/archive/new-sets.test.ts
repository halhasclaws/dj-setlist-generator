import { describe, expect, it } from "vitest";

import { formatNewSetMeta, formatWeekLabel, groupNewSets, type NewSetItem } from "./new-sets";

const item = (overrides: Partial<NewSetItem>): NewSetItem => ({
  artistName: "Jump Source",
  artistSlug: "jump-source",
  createdAt: "2026-12-08T12:00:00.000Z",
  durationSeconds: 3900,
  id: "set",
  read: false,
  recognitionRate: 62.4,
  slug: "set",
  thumbnailUrl: null,
  title: "Set",
  totalTracks: 14,
  weekStart: "2026-12-07",
  ...overrides,
});

describe("new-sets inbox grouping", () => {
  it("groups by week (newest first), then one stack per artist", () => {
    const feed = groupNewSets([
      item({ id: "a", createdAt: "2026-12-08T10:00:00.000Z" }),
      item({ id: "b", createdAt: "2026-12-09T10:00:00.000Z" }),
      item({ id: "c", artistName: "Priori", artistSlug: "priori", createdAt: "2026-12-10T10:00:00.000Z", read: true }),
      item({ id: "d", createdAt: "2026-11-25T10:00:00.000Z", weekStart: "2026-11-23" }),
    ]);

    expect(feed.unreadCount).toBe(3);
    expect(feed.weeks.map((week) => week.weekStart)).toEqual(["2026-12-07", "2026-11-23"]);
    const [thisWeek] = feed.weeks;
    expect(thisWeek.setCount).toBe(3);
    expect(thisWeek.unreadCount).toBe(2);
    // An artist with unread sets comes before one whose sets are all read.
    expect(thisWeek.artists.map((stack) => stack.artistSlug)).toEqual(["jump-source", "priori"]);
    expect(thisWeek.artists[0].sets.map((set) => set.id)).toEqual(["b", "a"]);
  });

  it("puts unread sets ahead of read ones in a stack", () => {
    const feed = groupNewSets([
      item({ id: "old-unread", createdAt: "2026-12-07T10:00:00.000Z" }),
      item({ id: "new-read", createdAt: "2026-12-12T10:00:00.000Z", read: true }),
      item({ id: "mid-unread", createdAt: "2026-12-09T10:00:00.000Z" }),
    ]);
    expect(feed.weeks[0].artists[0].sets.map((set) => set.id)).toEqual(["mid-unread", "old-unread", "new-read"]);
    expect(feed.weeks[0].artists[0].unreadCount).toBe(2);
  });

  it("formats week labels and card meta like the Set Atlas", () => {
    expect(formatWeekLabel("2026-12-07")).toBe("WEEK OF DEC 7");
    expect(formatNewSetMeta(item({}))).toBe("14 TRACKS · 62% MATCH · 1H 5M");
    expect(formatNewSetMeta(item({ durationSeconds: 2700, recognitionRate: null }))).toBe("14 TRACKS · 0% MATCH · 45M");
  });
});
