import { resolveSettings } from "@saboteur/shared";
import { SettingsForm } from "@/components/SettingsForm.tsx";
import { settingsToForm } from "@/lib/settings-form.ts";
import { requireRepo } from "@/lib/session.ts";

export default async function Settings() {
  const { repo } = await requireRepo();
  return (
    <main className="wrap" style={{ paddingBottom: 160 }}>
      <h1 className="page-title">House settings.</h1>
      <p className="lede">
        For {repo.owner}/{repo.name}. Saboteur fills in what it can detect; change only what it gets wrong.
      </p>
      <SettingsForm values={settingsToForm(resolveSettings(repo.settings))} />
    </main>
  );
}
