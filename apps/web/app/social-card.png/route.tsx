import { renderSiteSocialCard } from "@/lib/social-card/routes";

export const dynamic = "force-static";

export function GET() {
  return renderSiteSocialCard();
}
