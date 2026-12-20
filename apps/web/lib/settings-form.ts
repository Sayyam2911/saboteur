import { CATEGORIES, DEFAULT_SETTINGS, type Category, type CategoryPattern, type RepoSettings } from "@saboteur/shared";

// The settings page (docs/07 7.3). One form for the one repository; blank fields mean "detect it".

export type SettingsResult = { ok: true; settings: RepoSettings } | { ok: false; errors: Record<string, string> };

const lines = (raw: string) =>
  raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

function validTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-GB", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** Reads the form. Category lines look like `service: src/**\/*.service.ts`, in scan order. */
export function parseSettings(form: Record<string, string | undefined>): SettingsResult {
  const errors: Record<string, string> = {};

  const categories: CategoryPattern[] = [];
  for (const line of lines(form.categories ?? "")) {
    const m = /^([a-z]+)\s*:\s*(\S.*)$/.exec(line);
    if (!m || !(CATEGORIES as readonly string[]).includes(m[1]!)) {
      errors.categories = `"${line}" should look like "service: src/**/*.service.ts" (categories: ${CATEGORIES.join(", ")})`;
      break;
    }
    categories.push({ category: m[1] as Category, pattern: m[2]!.trim() });
  }
  if (!errors.categories && categories.length === 0) errors.categories = "Add at least one category pattern";

  const nightlyStart = (form.nightlyStart ?? "").trim();
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(nightlyStart)) errors.nightlyStart = "Use 24-hour time, like 01:00";

  const timezone = (form.timezone ?? "").trim() || DEFAULT_SETTINGS.timezone;
  if (!validTimeZone(timezone)) errors.timezone = `"${timezone}" is not a time zone`;

  const timeLimitHours = Number(form.timeLimitHours);
  if (!Number.isFinite(timeLimitHours) || timeLimitHours < 1 || timeLimitHours > 24) errors.timeLimitHours = "Between 1 and 24 hours";

  const wrapUpMinutes = Number(form.wrapUpMinutes);
  if (!Number.isInteger(wrapUpMinutes) || wrapUpMinutes < 5 || wrapUpMinutes > 180) errors.wrapUpMinutes = "Between 5 and 180 minutes";

  const noisePatterns = lines(form.noisePatterns ?? "");
  for (const p of noisePatterns) {
    try {
      new RegExp(p);
    } catch {
      errors.noisePatterns = `"${p}" is not a valid regular expression`;
      break;
    }
  }

  if (Object.keys(errors).length > 0) return { ok: false, errors };
  const testCommand = (form.testCommand ?? "").trim();
  const sonarProjectKey = (form.sonarProjectKey ?? "").trim();
  return {
    ok: true,
    settings: {
      categories,
      testCommand: testCommand || null,
      nightlyStart,
      timezone,
      timeLimitHours,
      wrapUpMinutes,
      sonarProjectKey: sonarProjectKey || null,
      noiseCallees: lines((form.noiseCallees ?? "").replace(/,/g, "\n")),
      noisePatterns,
    },
  };
}

/** The form's starting values. */
export function settingsToForm(s: RepoSettings): Record<string, string> {
  return {
    categories: s.categories.map((c) => `${c.category}: ${c.pattern}`).join("\n"),
    testCommand: s.testCommand ?? "",
    nightlyStart: s.nightlyStart,
    timezone: s.timezone,
    timeLimitHours: String(s.timeLimitHours),
    wrapUpMinutes: String(s.wrapUpMinutes),
    sonarProjectKey: s.sonarProjectKey ?? "",
    noiseCallees: s.noiseCallees.join(", "),
    noisePatterns: s.noisePatterns.join("\n"),
  };
}
