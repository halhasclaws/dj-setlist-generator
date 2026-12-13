import { describe, expect, it } from "vitest";

import type { ArchiveSetDetail } from "@/lib/archive/types";

import {
  buildArtistSocialDescription,
  buildSetSocialCard,
  buildSetSocialDescription,
  pickSetSocialImageUrl,
  truncateText,
} from "./content";

const setDetail = (overrides: Partial<ArchiveSetDetail> = {}) =>
  ({
    title: "Gottwood Mix 85 - Baby Rollen B2B Wilba [Heartbreak Hombres]",
    artistName: "Baby Rollen",
    artists: [
      { id: "a1", name: "Baby Rollen", slug: "baby-rollen" },
      { id: "a2", name: "Wilba", slug: "wilba" },
    ],
    heroImageUrl: "https://i.scdn.co/image/hero",
    thumbnailUrl: "https://i.ytimg.com/vi/x/hqdefault.jpg",
    duration: 7080,
    durationFmt: "1:58:00",
    stats: { totalTracks: 20, identifiedTracks: 18, highOrMediumTracks: 15, distinctArtists: 16 },
    ...overrides,
  }) as ArchiveSetDetail;

describe("set link previews", () => {
  it("describes the set with its artists, identified tracks and length", () => {
    expect(buildSetSocialDescription(setDetail())).toBe(
      "Setlist for Baby Rollen, Wilba's set: 18 tracks identified, 1:58:00 set.",
    );
  });

  it("falls back to the set's artist name and copes with missing stats", () => {
    expect(
      buildSetSocialDescription(
        setDetail({
          artists: [],
          duration: 0,
          stats: { totalTracks: 0, identifiedTracks: 0, highOrMediumTracks: 0, distinctArtists: 0 },
        }),
      ),
    ).toBe("Setlist for Baby Rollen's set, with every track it could identify.");
  });

  it("uses the same image as the top of the set page", () => {
    expect(pickSetSocialImageUrl(setDetail())).toBe("https://i.scdn.co/image/hero");
    expect(pickSetSocialImageUrl(setDetail({ heroImageUrl: " " }))).toBe(
      "https://i.ytimg.com/vi/x/hqdefault.jpg",
    );
    expect(pickSetSocialImageUrl(setDetail({ heroImageUrl: null, thumbnailUrl: null }))).toBeNull();
  });

  it("builds the card's text", () => {
    expect(buildSetSocialCard(setDetail())).toMatchObject({
      chips: ["18 tracks", "1:58:00"],
      subtitle: "Baby Rollen, Wilba",
    });
  });
});

describe("artist link previews", () => {
  it("counts sets and tracks", () => {
    expect(
      buildArtistSocialDescription({
        name: "Wilba",
        stats: { setsAnalyzed: 1, uniqueTracks: 18, totalDetections: 0, recurringTracks: 0 },
      }),
    ).toBe("Setlists for 1 set by Wilba, 18 unique tracks identified.");
  });
});

describe("truncateText", () => {
  it("cuts at a word boundary with an ellipsis", () => {
    expect(truncateText("Closing set in the Selectors tent", 24)).toBe("Closing set in the…");
    expect(truncateText("short", 12)).toBe("short");
  });
});
