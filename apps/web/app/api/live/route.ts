import { NextResponse } from "next/server";
import * as Q from "@saboteur/db";
import { auth } from "@/auth.ts";
import { db } from "@/lib/db.ts";
import { liveSnapshot } from "@/lib/live.ts";

export const dynamic = "force-dynamic";

/** Live data is per user and changes every few seconds: no cache may keep any answer, errors included. */
const NO_STORE = { "cache-control": "no-store, private" };

/** The live page polls this every few seconds (docs/02 "How web and worker talk"). */
export async function GET() {
  const session = await auth();
  if (!session?.userId) return NextResponse.json({ error: "sign in first" }, { status: 401, headers: NO_STORE });
  const repo = await Q.getActiveRepositoryForUser(db(), session.userId);
  if (!repo) return NextResponse.json({ error: "no repository" }, { status: 404, headers: NO_STORE });
  return NextResponse.json(await liveSnapshot(repo.id), { headers: NO_STORE });
}
