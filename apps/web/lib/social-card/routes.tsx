import { notFound } from "next/navigation";

import { buildArtistSocialCard, buildSetSocialCard, SITE_SOCIAL_CARD } from "./content";
import { fetchSocialCardImage, renderSocialCard } from "./image";

const loadArchiveData = async () => import("@/lib/archive/data");

export const renderSiteSocialCard = () => renderSocialCard(SITE_SOCIAL_CARD, null);

export const renderSetSocialCard = async (slug: string) => {
  const { getArchiveSetDetailBySlug } = await loadArchiveData();
  const detail = await getArchiveSetDetailBySlug(slug);
  if (!detail) notFound();
  const content = buildSetSocialCard(detail);
  return renderSocialCard(content, await fetchSocialCardImage(content.imageUrl));
};

export const renderArtistSocialCard = async (slug: string) => {
  const { getArchiveArtistSummaryBySlug } = await loadArchiveData();
  const artist = await getArchiveArtistSummaryBySlug(slug);
  if (!artist) notFound();
  const content = buildArtistSocialCard(artist);
  return renderSocialCard(content, await fetchSocialCardImage(content.imageUrl));
};
