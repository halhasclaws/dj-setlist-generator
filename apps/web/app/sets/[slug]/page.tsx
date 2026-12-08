import type { Metadata } from "next";
import { notFound } from "next/navigation";

import { ArchiveSetPage } from "@/components/archive/archive-pages";
import { getArchiveSetManagementBySlug } from "@/lib/archive/deletions";
import { listUserSetListenProgress } from "@/lib/archive/listen-progress.server";
import { listUserLikedSetIds } from "@/lib/archive/set-likes.server";
import { buildArchiveMetadata } from "@/lib/archive/metadata";
import { getSessionActor } from "@/lib/auth/session";
import { buildSetSocialDescription } from "@/lib/social-card/content";
import { socialPreview } from "@/lib/social-preview";

type SetDetailPageProps = {
  params: Promise<{ slug: string }>;
  searchParams: Promise<{ q?: string }>;
};

const loadArchiveData = async () => import("@/lib/archive/data");

export async function generateMetadata({ params }: SetDetailPageProps): Promise<Metadata> {
  const { slug } = await params;
  const { getArchiveSetDetailBySlug } = await loadArchiveData();
  const detail = await getArchiveSetDetailBySlug(slug);
  if (!detail) {
    return buildArchiveMetadata({ title: "Set Archive", description: socialPreview.description });
  }
  return buildArchiveMetadata({
    title: `${detail.title} | Set Signal Archive`,
    socialTitle: detail.title,
    description: buildSetSocialDescription(detail),
    canonicalPath: `/sets/${slug}`,
    useRouteImage: true,
  });
}

export default async function SetDetailPage({ params, searchParams }: SetDetailPageProps) {
  const [{ slug }, queryParams] = await Promise.all([params, searchParams]);
  const [{ getArchiveSetDetailBySlug }, actor] = await Promise.all([
    loadArchiveData(),
    getSessionActor(),
  ]);
  const [detail, management] = await Promise.all([
    getArchiveSetDetailBySlug(slug),
    getArchiveSetManagementBySlug(slug, actor),
  ]);
  if (!detail) notFound();
  const [[progress], likedIds] = actor
    ? await Promise.all([
        listUserSetListenProgress(actor.userId, [detail.id]),
        listUserLikedSetIds(actor.userId, [detail.id]),
      ])
    : [[], []];
  return (
    <ArchiveSetPage
      detail={detail}
      initialLiked={actor ? likedIds.includes(detail.id) : null}
      initialListened={actor ? progress?.listened ?? false : null}
      management={management}
      query={queryParams.q?.trim() ?? ""}
    />
  );
}
