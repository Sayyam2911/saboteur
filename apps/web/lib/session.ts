import "server-only";
import { redirect } from "next/navigation";
import * as Q from "@saboteur/db";
import { auth } from "@/auth.ts";
import { db } from "./db.ts";

/** The signed-in user, or back to the landing page. */
export async function requireUser() {
  const session = await auth();
  if (!session?.userId) redirect("/");
  const user = await Q.getUser(db(), session.userId);
  if (!user) redirect("/");
  return user;
}

/** The signed-in user and their one monitored repository, or the repository picker. */
export async function requireRepo() {
  const user = await requireUser();
  const repo = await Q.getActiveRepositoryForUser(db(), user.id);
  if (!repo) redirect("/repos");
  return { user, repo };
}
