import { COMMAND_TYPES, type CommandType } from "@saboteur/shared";

// Which dashboard buttons may send which payloads (docs/07 7.4). Checked on the server, since a
// form can be edited in the browser.

const PAYLOAD_KEYS: Record<CommandType, string[]> = {
  run_now: [],
  stop_run: [],
  drop_test: ["testId"],
  create_pr_from_unmerged: [],
  mark_bug_fine: ["analysisId", "jobId"],
  retry_push: ["targetId"],
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Parsed = { ok: true; command: { type: CommandType; payload: Record<string, string> } } | { ok: false; error: string };

export function parseCommand(type: string, fields: Record<string, string>): Parsed {
  if (!(COMMAND_TYPES as readonly string[]).includes(type)) return { ok: false, error: `Unknown action "${type}".` };
  const t = type as CommandType;
  const payload: Record<string, string> = {};
  for (const key of PAYLOAD_KEYS[t]) {
    const v = fields[key];
    if (v === undefined || v === "") continue;
    if (!UUID.test(v)) return { ok: false, error: `"${key}" is not a valid id.` };
    payload[key] = v;
  }
  const needs = PAYLOAD_KEYS[t];
  if (needs.length > 0 && Object.keys(payload).length === 0) return { ok: false, error: `This action needs ${needs.join(" or ")}.` };
  return { ok: true, command: { type: t, payload } };
}

export function commandFromForm(form: FormData): Parsed {
  const fields: Record<string, string> = {};
  for (const [k, v] of form.entries()) if (typeof v === "string") fields[k] = v;
  return parseCommand(fields.type ?? "", fields);
}
