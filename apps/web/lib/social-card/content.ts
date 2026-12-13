import type { ArchiveArtistSummary, ArchiveSetDetail } from "@/lib/archive/types";

export type SocialCardContent = {
  kicker: string;
  title: string;
  subtitle: string | null;
  chips: string[];
  imageUrl: string | null;
};

export const SITE_SOCIAL_CARD: SocialCardContent = {
  kicker: "DJ set archive",
  title: "Every track in the set",
  subtitle: "Setlists, artist decks and track atlases for DJ sets.",
  chips: ["Setlists", "Artists", "Tracks"],
  imageUrl: null,
};

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

const clean = (value: string | null | undefined) => {
  const trimmed = value?.replace(/\s+/g, " ").trim();
  return trimmed ? trimmed : null;
};

export const truncateText = (value: string, maxLength: number) => {
  if (value.length <= maxLength) {
    return value;
  }

  const cut = value.slice(0, maxLength - 1);
  const lastSpace = cut.lastIndexOf(" ");
  return `${(lastSpace > maxLength * 0.6 ? cut.slice(0, lastSpace) : cut).trimEnd()}…`;
};

export const setArtistLine = (detail: Pick<ArchiveSetDetail, "artists" | "artistName">) => {
  const names = detail.artists.map((artist) => clean(artist.name)).filter(Boolean) as string[];
  if (names.length > 0) {
    return names.join(", ");
  }

  return clean(detail.artistName);
};

const setIdentifiedTracks = (detail: Pick<ArchiveSetDetail, "stats">) =>
  detail.stats.identifiedTracks || detail.stats.totalTracks;

/** Plain-language summary used for the description tags of a set page. */
export const buildSetSocialDescription = (
  detail: Pick<ArchiveSetDetail, "artists" | "artistName" | "stats" | "duration" | "durationFmt">,
) => {
  const parts: string[] = [];
  const artistLine = setArtistLine(detail);
  const tracks = setIdentifiedTracks(detail);

  if (tracks > 0) {
    parts.push(`${plural(tracks, "track")} identified`);
  }

  if (detail.duration > 0 && detail.durationFmt) {
    parts.push(`${detail.durationFmt} set`);
  }

  const stats = parts.join(", ");
  const lead = artistLine ? `Setlist for ${artistLine}'s set` : "Setlist";

  return stats ? `${lead}: ${stats}.` : `${lead}, with every track it could identify.`;
};

/** The image shown at the top of the set page, which is also the set's link preview image. */
export const pickSetSocialImageUrl = (
  detail: Pick<ArchiveSetDetail, "heroImageUrl" | "thumbnailUrl">,
) => clean(detail.heroImageUrl) ?? clean(detail.thumbnailUrl);

export const buildSetSocialCard = (detail: ArchiveSetDetail): SocialCardContent => {
  const tracks = setIdentifiedTracks(detail);
  const chips: string[] = [];

  if (tracks > 0) {
    chips.push(plural(tracks, "track"));
  }

  if (detail.duration > 0 && detail.durationFmt) {
    chips.push(detail.durationFmt);
  }

  const artists = setArtistLine(detail);

  return {
    kicker: "Setlist",
    title: detail.title,
    subtitle: artists,
    chips,
    imageUrl: pickSetSocialImageUrl(detail),
  };
};

export const buildArtistSocialDescription = (
  artist: Pick<ArchiveArtistSummary, "name" | "stats">,
) => {
  const sets = artist.stats.setsAnalyzed;
  const tracks = artist.stats.uniqueTracks;

  if (sets <= 0) {
    return `Setlists for ${artist.name}'s DJ sets.`;
  }

  return tracks > 0
    ? `Setlists for ${plural(sets, "set")} by ${artist.name}, ${plural(tracks, "unique track")} identified.`
    : `Setlists for ${plural(sets, "set")} by ${artist.name}.`;
};

export const buildArtistSocialCard = (artist: ArchiveArtistSummary): SocialCardContent => {
  const chips: string[] = [];

  if (artist.stats.setsAnalyzed > 0) {
    chips.push(plural(artist.stats.setsAnalyzed, "set"));
  }

  if (artist.stats.uniqueTracks > 0) {
    chips.push(plural(artist.stats.uniqueTracks, "track"));
  }

  return {
    kicker: "Artist",
    title: artist.name,
    subtitle: artist.topGenres.length > 0 ? artist.topGenres.slice(0, 3).join(" · ") : null,
    chips,
    imageUrl: clean(artist.imageUrl) ?? clean(artist.heroImageUrl),
  };
};

/** Title sizes chosen so a title fits in four lines of the card's text column. */
export const socialCardTitleSize = (title: string) => {
  const length = title.length;
  if (length <= 28) return 64;
  if (length <= 48) return 54;
  if (length <= 72) return 46;
  return 40;
};
