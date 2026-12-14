import type { Metadata } from "next";

import { ArchiveHeader } from "@/components/archive/archive-header";
import { NewSetsInbox } from "@/components/archive/new-sets-inbox";
import { getNewSetsFeed } from "@/lib/archive/new-sets.server";
import { requireSessionActor } from "@/lib/auth/session";
import { env } from "@/lib/env";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  robots: { follow: false, index: false },
  title: "New sets",
};

// New-sets inbox: sets added in recent weeks, grouped by week and stacked by
// artist. Reached from the profile menu, so it stays out of the way.
export default async function NewSetsPage() {
  const actor = await requireSessionActor("/new-sets");
  const feed = await getNewSetsFeed(actor.userId);

  return (
    <>
      <ArchiveHeader activeHref="/new-sets" navLinks={[]} />
      <main>
        {/* Outside Production the page offers both stack scroll directions. */}
        <NewSetsInbox feed={feed} scrollChoice={env.deploymentTarget !== "production"} />
      </main>
    </>
  );
}
