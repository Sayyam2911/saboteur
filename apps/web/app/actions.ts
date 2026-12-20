"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import * as Q from "@saboteur/db";
import { resolveSettings } from "@saboteur/shared";
import { signIn, signOut } from "@/auth.ts";
import { db } from "@/lib/db.ts";
import { parseSettings, type SettingsResult } from "@/lib/settings-form.ts";
import { requireRepo, requireUser } from "@/lib/session.ts";
import { commandFromForm } from "@/lib/commands.ts";

// The web never runs anything itself: every button writes a `commands` row and the worker
// carries it out (ADR-0003, docs/07 7.4).

export async function signInWithGitHub() {
  await signIn("github", { redirectTo: "/dashboard" });
}

export async function signOutAction() {
  await signOut({ redirectTo: "/" });
}

export async function chooseRepoAction(form: FormData) {
  const user = await requireUser();
  const owner = String(form.get("owner") ?? "");
  const name = String(form.get("name") ?? "");
  const defaultBranch = String(form.get("defaultBranch") ?? "main") || "main";
  if (!owner || !name || owner.toLowerCase() !== user.login.toLowerCase()) throw new Error("pick one of your own repositories");
  await Q.chooseRepository(db(), { userId: user.id, owner, name, defaultBranch });
  revalidatePath("/", "layout");
  redirect("/dashboard");
}

export type CommandState = { sent: boolean; error: string | null };

export async function sendCommandAction(_prev: CommandState, form: FormData): Promise<CommandState> {
  const { repo } = await requireRepo();
  const parsed = commandFromForm(form);
  if (!parsed.ok) return { sent: false, error: parsed.error };
  if (parsed.command.type === "run_now") {
    if (await Q.activeRun(db(), repo.id)) return { sent: false, error: "A run is already going." };
    // A double click (or a second tab) must not queue two runs before the worker picks the first.
    const open = await Q.listOpenCommands(db(), repo.id);
    if (open.some((c) => c.type === "run_now")) return { sent: false, error: "A run is already on its way." };
  }
  await Q.enqueueCommand(db(), { repositoryId: repo.id, type: parsed.command.type, payload: parsed.command.payload });
  revalidatePath("/dashboard");
  return { sent: true, error: null };
}

export type SettingsState = { saved: boolean; errors: Record<string, string> };

export async function saveSettingsAction(_prev: SettingsState, form: FormData): Promise<SettingsState> {
  const { repo } = await requireRepo();
  const fields: Record<string, string> = {};
  for (const [k, v] of form.entries()) if (typeof v === "string") fields[k] = v;
  const result: SettingsResult = parseSettings(fields);
  if (!result.ok) return { saved: false, errors: result.errors };
  // Stored whole, so the worker sees exactly what the page showed (resolveSettings fills gaps).
  await Q.updateRepositorySettings(db(), repo.id, resolveSettings(result.settings));
  revalidatePath("/settings");
  return { saved: true, errors: {} };
}
