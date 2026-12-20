import type { Metadata } from "next";
import { resolveSettings } from "@saboteur/shared";
import { AppHeader } from "@/components/AppHeader.tsx";
import { SettingsForm } from "@/components/SettingsForm.tsx";
import { settingsToForm } from "@/lib/settings-form.ts";
import { requireRepo } from "@/lib/session.ts";

export const metadata: Metadata = { title: "House settings" };

export default async function Settings() {
  const { repo } = await requireRepo();
  return (
    <>
      <AppHeader eyebrow={`${repo.owner}/${repo.name}`.toUpperCase()} title="House settings." lede="Saboteur fills in what it can detect. Change only what it gets wrong." note="the defaults are good for most repos" />
      <main id="content" tabIndex={-1} className="wrap" style={{ paddingTop: 60, paddingBottom: 160 }}>
        <SettingsForm values={settingsToForm(resolveSettings(repo.settings))} />
      </main>
    </>
  );
}
