import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AiRole, JsonValue } from "@saboteur/shared";
import { runProcess, type ExecResult } from "../exec/executor.ts";
import { AiCheckFailed, AiInfraError, AiOutputError, AiTimeout, type AiClient, type AiRequest, type AiResult } from "./client.ts";
import { SCHEMAS, WRITING_ROLES } from "./roles.ts";
import { validate, withoutLimits } from "./schema.ts";
import { removeTirionContainer, tirionContainerArgs, tirionContainerName, type TirionContainerOptions } from "./tirion-container.ts";

export interface TirionCliOptions {
  /** Path or name of the tirion executable. */
  executable?: string;
  /** `--build-base-model`; Tirion's model id (docs/09 open question 1). */
  model?: string;
  /** `--build-provider-profile`. */
  providerProfile?: string;
  reasoningEffort?: string;
  /** Another effort for some roles. */
  effortOf?: Partial<Record<AiRole, string>>;
  /** Run each session in its own container (production). Unset: directly on this machine. */
  container?: TirionContainerOptions;
  /** Where the prompt schema and result files are exchanged; with `container`, a path the host shares. */
  exchangeRoot?: string;
}

/** Tools that change files. Read-only roles have them denied for the whole session. */
const EDIT_TOOLS = ["apply_patch", "write_file", "plan_patch", "notebook_edit", "checkpoint_restore"];

export function buildTirionArgs(req: AiRequest, files: { schema: string; result: string }, o: TirionCliOptions): string[] {
  const args = [
    "--cd", req.cwd,
    "--prompt", "-",
    "--mode", "build",
    "--format", "text",
    "--quiet",
    "--ephemeral",
    "--no-subagents",
    "--no-memory-auto-save",
    // Nobody is there to answer an approval card during a night run.
    "--prompt-permission-mode", "auto-approve-ask",
    "--output-schema", `@${files.schema}`,
    "--result-file", files.result,
    "--timeout", String(req.timeoutSec),
  ];
  if (o.model) args.push("--build-base-model", o.model);
  if (o.providerProfile) args.push("--build-provider-profile", o.providerProfile);
  const effort = o.effortOf?.[req.role] ?? o.reasoningEffort;
  if (effort) args.push("--reasoning-effort", effort);
  if (!WRITING_ROLES.has(req.role)) for (const t of EDIT_TOOLS) args.push("--deny-tool", t);
  return args;
}

/**
 * Tokens and cost of one session, from `usage.session` in Tirion's result file. Tirion reports an
 * estimated cost in millionths of a dollar and leaves out what it does not know.
 */
export function readUsage(result: Record<string, unknown>): Pick<AiResult, "tokens" | "cost"> {
  const session = (result.usage as { session?: Record<string, unknown> } | undefined)?.session ?? {};
  const num = (key: string): number | undefined => {
    const v = session[key];
    return typeof v === "number" && Number.isFinite(v) ? v : undefined;
  };
  const input = num("input_tokens");
  const output = num("output_tokens");
  const micros = num("estimated_usd_micros");
  return {
    tokens: input === undefined && output === undefined ? undefined : (input ?? 0) + (output ?? 0),
    cost: micros === undefined ? undefined : micros / 1_000_000,
  };
}

/** How Tirion says that a command it ran as its own check never passed. */
const CHECK_STILL_FAILS = /Completion recovery stopped/;

/** A session's structured answer, or the kind of failure it ended in. */
export function readOutcome(role: AiRole, res: Pick<ExecResult, "code" | "stdout" | "stderr" | "timedOut">, result: Record<string, unknown> | null): JsonValue {
  const usage = readUsage(result ?? {});
  const failed = <E extends AiInfraError | AiOutputError>(error: E): E => Object.assign(error, { usage });
  const classification = result?.exit_classification;
  if (res.timedOut || res.code === 143 || classification === "cancelled") {
    throw failed(new AiTimeout("tirion session timed out or was cancelled"));
  }
  if (res.code === 75 || classification === "connection_lost") {
    throw failed(new AiInfraError("tirion lost its connection to the model provider"));
  }
  // The cap is per session, so it is about this one piece of work, not about the night.
  if (classification === "budget_cap") throw failed(new AiOutputError("tirion hit its cost or input cap for one session"));
  if (classification === "structured_output_invalid") {
    throw failed(new AiOutputError("tirion's answer did not match the required schema"));
  }
  const output = result?.structured_output as JsonValue | undefined;
  const answered = output !== undefined && output !== null;
  const checkFailed = res.code !== 0 && CHECK_STILL_FAILS.test(`${res.stderr}\n${res.stdout}`);
  if (checkFailed && !answered) throw failed(new AiCheckFailed("tirion's own check of its work still failed"));
  if (!checkFailed && (res.code !== 0 || !result)) {
    // Exit code 2 is a refused command line: the same call would fail again every time.
    throw failed(new AiInfraError(`tirion exited with ${res.code}: ${res.stderr.trim().slice(-500)}`, res.code !== 2));
  }
  if (!answered) throw failed(new AiOutputError("tirion returned no structured output"));
  const problems = validate(SCHEMAS[role], output);
  if (problems.length > 0) throw failed(new AiOutputError(`invalid ${role} output: ${problems.join("; ")}`));
  return output;
}

/**
 * One fresh headless Tirion session per piece of AI work (ADR-0011). Nothing carries over between
 * calls, which is what makes resuming safe.
 */
export class TirionCli implements AiClient {
  private readonly options: TirionCliOptions;
  constructor(options: TirionCliOptions = {}) {
    this.options = options;
  }

  async run(req: AiRequest): Promise<AiResult> {
    const root = this.options.exchangeRoot ?? tmpdir();
    await mkdir(root, { recursive: true });
    const dir = await mkdtemp(join(root, "saboteur-tirion-"));
    const container = this.options.container;
    const name = tirionContainerName();
    const files = { schema: join(dir, "schema.json"), result: join(dir, "result.json") };
    try {
      await writeFile(files.schema, JSON.stringify(withoutLimits(SCHEMAS[req.role])));
      const prompt = `${req.instructions}\n\n${req.pack}`;
      let res;
      try {
        const command = [this.options.executable ?? "tirion", ...buildTirionArgs(req, files, this.options)];
        const [file, ...args] = container
          ? ["docker", ...tirionContainerArgs(name, { cwd: req.cwd, exchangeDir: dir }, command, container)]
          : command;
        res = await runProcess(file as string, args, {
          input: prompt,
          timeoutMs: (req.timeoutSec + 60) * 1000,
        });
      } catch (e) {
        throw new AiInfraError(`could not start tirion: ${(e as Error).message}`, false);
      }

      let result: Record<string, unknown> | null = null;
      try {
        result = JSON.parse(await readFile(files.result, "utf8")) as Record<string, unknown>;
      } catch {
        // No result file: the run died before writing one.
      }
      const output = readOutcome(req.role, res, result);
      return {
        output,
        sessionId: typeof result?.session_id === "string" ? result.session_id : undefined,
        ...readUsage(result ?? {}),
      };
    } finally {
      // Killing the docker client on a timeout does not stop the container.
      if (container) await removeTirionContainer(name);
      await rm(dir, { recursive: true, force: true });
    }
  }
}
