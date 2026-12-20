import { NextResponse } from "next/server";
import * as Q from "@saboteur/db";
import { auth } from "@/auth.ts";
import { db } from "@/lib/db.ts";
import { liveSnapshot } from "@/lib/live.ts";

export const dynamic = "force-dynamic";

/** The live page polls this every few seconds (docs/02 "How web and worker talk"). */
export async function GET() {
  const session = await auth();
  if (!session?.userId) return NextResponse.json({ error: "sign in first" }, { status: 401 });
  const repo = await Q.getActiveRepositoryForUser(db(), session.userId);
  if (!repo) return NextResponse.json({ error: "no repository" }, { status: 404 });
  return NextResponse.json(await liveSnapshot(repo.id), { headers: { "cache-control": "no-store" } });
}
