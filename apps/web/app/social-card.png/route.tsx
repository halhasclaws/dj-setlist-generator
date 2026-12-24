// Link previews must be PNG: iMessage and most apps don't show SVG, so
// public/set-signal-social-card.svg is not used for previews.
import { renderSiteSocialCard } from "@/lib/social-card/routes";

export const dynamic = "force-static";

export function GET() {
  return renderSiteSocialCard();
}
