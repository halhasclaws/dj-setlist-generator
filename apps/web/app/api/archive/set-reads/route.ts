import { NextResponse } from "next/server";
import { ZodError, z } from "zod";

import { countUnreadNewSets, MAX_MARK_READ_SET_IDS, setNewSetsRead } from "@/lib/archive/new-sets.server";
import { getSessionActor } from "@/lib/auth/session";
import { isJsonRequest, readRequestBody } from "@/lib/http/request-body";

// New-sets inbox read state. A signed-in browser session only (no API tokens).
export const dynamic = "force-dynamic";

const setReadsSchema = z.object({
  read: z.boolean().default(true),
  setIds: z.array(z.string().uuid()).min(1).max(MAX_MARK_READ_SET_IDS),
});

const noStore = { "cache-control": "private, no-store" };

export async function GET() {
  const actor = await getSessionActor();
  if (!actor) return NextResponse.json({ error: "Authentication required" }, { status: 401, headers: noStore });

  const unreadCount = await countUnreadNewSets(actor.userId);
  return NextResponse.json({ unreadCount }, { headers: noStore });
}

export async function PUT(request: Request) {
  const actor = await getSessionActor();
  if (!actor) return NextResponse.json({ error: "Authentication required" }, { status: 401, headers: noStore });

  // JSON only: a cross-site page can't send a JSON PUT without CORS approval.
  if (!isJsonRequest(request)) {
    return NextResponse.json({ error: "Invalid read payload" }, { status: 415, headers: noStore });
  }

  try {
    const input = setReadsSchema.parse(await readRequestBody(request));
    const setIds = await setNewSetsRead(actor.userId, input.setIds, input.read);
    if (setIds.length === 0) return NextResponse.json({ error: "Set not found" }, { status: 404, headers: noStore });
    return NextResponse.json({ read: input.read, setIds }, { headers: noStore });
  } catch (error) {
    if (error instanceof ZodError || error instanceof SyntaxError) {
      return NextResponse.json({ error: "Invalid read payload" }, { status: 400, headers: noStore });
    }
    throw error;
  }
}
