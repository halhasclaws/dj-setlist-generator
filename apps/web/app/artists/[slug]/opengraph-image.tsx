import { renderArtistSocialCard } from "@/lib/social-card/routes";
import { SOCIAL_CARD_CONTENT_TYPE, SOCIAL_CARD_SIZE } from "@/lib/social-card/image";

export const alt = "Set Signal Archive artist card";
export const size = SOCIAL_CARD_SIZE;
export const contentType = SOCIAL_CARD_CONTENT_TYPE;

export default async function Image({
  params,
}: {
  params: { slug: string } | Promise<{ slug: string }>;
}) {
  const { slug } = await params;
  return renderArtistSocialCard(slug);
}
