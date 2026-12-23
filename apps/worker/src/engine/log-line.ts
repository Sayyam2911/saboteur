import type { JsonValue } from "@saboteur/shared";
import { localStamp } from "../run/time.ts";

// The words of `runs/<run-id>/run.log`: one event as "when, who, what", for a person to read.

type Payload = Readonly<Record<string, JsonValue | undefined>>;
/** Turns ids into names a reader knows: a target into "main" or "PR #3", a job into its file. */
export type NameOf = (id: string) => string | undefined;
type Describe = (p: Payload, nameOf: NameOf, clock: (iso: string) => string) => string;

const text = (p: Payload, key: string): string => {
  const v = p[key];
  if (v === undefined || v === null) return "";
  return typeof v === "object" ? JSON.stringify(v) : String(v);
};
const num = (p: Payload, key: string): number => Number(p[key] ?? 0) || 0;
const list = (p: Payload, key: string): readonly JsonValue[] => {
  const v = p[key];
  return Array.isArray(v) ? v : [];
};
const count = (n: number, noun: string): string => `${n} ${noun}${n === 1 ? "" : "s"}`;
/** "passes_with_bug: ..." reads as "passes with bug: ...". Only the code in front is changed. */
const words = (code: string): string => {
  const end = code.search(/[^a-z_]/);
  const head = end < 0 ? code : code.slice(0, end);
  return head.replaceAll("_", " ") + code.slice(head.length);
};
const because = (p: Payload, key = "reason"): string => {
  const why = words(text(p, key));
  return why ? `: ${why}` : "";
};
const targetName = (p: Payload, nameOf: NameOf): string => nameOf(text(p, "targetId")) ?? (text(p, "kind") === "pr" ? "a pull request" : "main");
const jobFile = (p: Payload, nameOf: NameOf): string => nameOf(text(p, "jobId")) ?? "a file";

export function duration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s}s`;
  const minutes = Math.floor(s / 60);
  if (minutes < 60) return `${minutes}m ${s % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

const soFar = (p: Payload): string =>
  `${count(num(p, "accepted"), "new test")} accepted, ${num(p, "done")} of ${count(num(p, "total"), "missed bug")} settled`;

const JOB_ENDINGS: Record<string, string> = {
  accepted: "caught by a new test",
  already_covered: "already caught by an earlier new test",
  parked: "left without a test",
  possibly_uncatchable: "possibly impossible to catch",
  possible_real_bug: "may be a real bug in the project",
};

const planned = (p: Payload): string => {
  const targets = list(p, "targets").map((t) => {
    const target = t as Payload;
    const name = target.kind === "pr" ? `PR #${text(target, "pr")}` : "main";
    return target.skip ? `${name} (skip${because(target, "skip")})` : name;
  });
  return `Planned the night: ${targets.join(", ") || "nothing to do"}`;
};

const progress = (p: Payload): string => {
  const roles = list(p, "sessions").map((r) => words(String(r)));
  const now = roles.length ? `, ${count(roles.length, "AI session")} running (${roles.join(", ")})` : "";
  return `Still working after ${duration(num(p, "seconds"))}: ${count(num(p, "files"), "file")} finished, ${soFar(p)}, $${num(p, "cost").toFixed(2)} recorded${now}`;
};

const finished = (p: Payload): string => {
  const parts = [`Run finished (${words(text(p, "status"))})`];
  if (p.seconds !== undefined) parts.push(`${duration(num(p, "seconds"))} from start to finish`);
  if (p.restarts !== undefined) parts.push(`picked up again ${count(num(p, "restarts"), "time")}`);
  if (p.total !== undefined) parts.push(`${count(num(p, "files"), "file")} finished`, soFar(p), `$${num(p, "cost").toFixed(2)} recorded AI cost`);
  if (p.commands !== undefined) parts.push(num(p, "commands") === 0 ? "no commands from a person" : `a person sent ${count(num(p, "commands"), "command")}`);
  return parts.join(", ") + because(p, "error");
};

const session = (p: Payload): string => {
  if (p.error) return `Tirion session failed after ${duration(num(p, "seconds"))}: ${text(p, "error")}`;
  const cost = typeof p.cost === "number" ? `, $${p.cost.toFixed(3)}` : "";
  return `Tirion session finished in ${duration(num(p, "seconds"))}${cost}`;
};

/** Who did it, and what they did. An event that is missing here is still logged, by its type. */
const EVENTS: Record<string, readonly [who: string, describe: Describe]> = {
  "run.started": ["system", (p, _n, clock) => `Run started (${text(p, "trigger")}), time limit ${clock(text(p, "deadline"))}`],
  "run.planned": ["system", planned],
  "pulls.unchanged": ["system", (p) => `Left out, no new commits since the last run: PR #${list(p, "prs").join(", #")}`],
  "run.progress": ["system", progress],
  "run.error": ["system", (p) => `The run hit an error (attempt ${text(p, "attempt")})${because(p, "error")}`],
  "run.finished": ["system", finished],
  "run.report_failed": ["reporter", (p) => `The morning report could not be written${because(p, "error")}`],
  "worker.stopped": ["system", (p) => `Process stopped (${text(p, "signal")})`],
  "worker.resumed": [
    "system",
    (p) => `Picked up again from the last saved step${typeof p.silentSeconds !== "number" ? "" : `, ${duration(num(p, "silentSeconds"))} after the last entry`}: ${soFar(p)}`,
  ],
  "command.received": ["person", (p) => `Sent a command from the dashboard: ${words(text(p, "command"))}`],
  "budget.reached": ["system", (p) => `Cost limit reached ($${num(p, "recordedCost").toFixed(2)} of $${text(p, "limit")}): no new work, wrapping up`],
  "diff.fallback": ["system", (p, n) => `${targetName(p, n)}: the earlier commit is gone, checking everything`],
  "target.started": ["system", (p, n) => `Started on ${targetName(p, n)}`],
  "target.skipped": ["system", (p, n) => `Skipped ${targetName(p, n)}${because(p)}`],
  "target.failed": ["system", (p, n) => `Work on ${targetName(p, n)} failed (attempt ${text(p, "attempt")})${because(p, "error")}`],
  "target.wrapup": ["system", (p, n) => `Wrapping up ${targetName(p, n)}: no new work, merging what is accepted`],
  "target.done": ["system", (p, n) => `Finished ${targetName(p, n)} (${words(text(p, "publish"))})`],
  "baseline.passed": ["tests", (p, n) => `${targetName(p, n)}: the project's own tests pass`],
  "baseline.retry": ["tests", (p, n) => `${targetName(p, n)}: the project's own tests failed, running them once more`],
  "baseline.failed": ["tests", (p, n) => `${targetName(p, n)}: the project's own tests fail before any change, leaving it alone`],
  "lanes.ready": ["system", (p) => `${count(num(p, "lanes"), "lane")} ready to work on files side by side`],
  "files.chosen": ["scanner", (p) => `Found ${count(num(p, "files"), "file")} with logic to check`],
  "scan.started": ["scanner", (p) => `Planting bugs in ${list(p, "names").join(", ") || count(num(p, "files"), "file")}`],
  "scan.done": ["scanner", (p) => `Tried ${count(num(p, "mutants"), "planted bug")}: the project's own tests missed ${num(p, "missed")}${p.names ? ` (${list(p, "names").join(", ")})` : ""}`],
  "scan.failed": ["scanner", (p) => `Left out ${text(p, "file")}${because(p, "error")}`],
  "bugs.invented": ["bug-planter", (p) => `Invented ${count(list(p, "bugs").length, "bug")} for ${text(p, "file")}: ${list(p, "bugs").join("; ")}`],
  "bug.refused": ["bug-planter", (p) => `Dropped a bug in ${text(p, "file")}, the compiler would catch it: ${text(p, "bug")}`],
  "job.started": ["system", (p) => `Working on a missed bug in ${text(p, "service")}`],
  "job.finished": [
    "system",
    (p, n) => `Bug in ${jobFile(p, n)}: ${JOB_ENDINGS[text(p, "status")] ?? words(text(p, "status"))}${text(p, "status") === "accepted" ? "" : because(p)}`,
  ],
  "job.infra": ["system", (p, n) => `Could not plant a bug in ${jobFile(p, n)}${because(p, "error")}`],
  "job.interrupted": ["system", (p) => `Put ${text(p, "service")} back for later${because(p)}`],
  "jobs.recovered": ["system", (p) => `Took back ${count(list(p, "jobs").length, "interrupted job")}; the cut-off try does not count`],
  "infra.retry": ["system", (p) => `Retrying ${text(p, "what")} in ${duration(num(p, "waitMs") / 1000)}${because(p, "error")}`],
  "ai.started": ["tirion", () => "Tirion session started"],
  "ai.session": ["tirion", session],
  "try.started": ["test-writer", (p) => `Try ${text(p, "tryNo")} on ${text(p, "service")} (${count(num(p, "bugs"), "bug")})`],
  "try.judged": ["judge", (p, n) => `Try ${text(p, "tryNo")} on ${jobFile(p, n)} ${p.accepted === true ? "accepted" : `rejected${because(p)}`}`],
  "test.accepted": ["judge", (p, n) => `New test for ${jobFile(p, n)}: "${text(p, "name")}"`],
  "bug.found": [
    "bug-analyst",
    (p, n) => `Possible real bug${p.jobId ? ` in ${jobFile(p, n)}` : ""} (${words(text(p, "verdict"))}): ${text(p, "summary")}`,
  ],
  "service.done": ["system", (p) => `Finished ${text(p, "service")}`],
  "sonar.checked": ["sonarqube", (p) => `New tests of ${text(p, "service")}: ${words(text(p, "status"))}`],
  "sonar.gate": ["sonarqube", (p, n) => `Quality gate of ${targetName(p, n)}: ${text(p, "status")}`],
  "sonar.unavailable": ["sonarqube", (p) => `Could not be reached${because(p, "error")}`],
  "sonar.final_skipped": ["sonarqube", (p) => `Final check skipped${because(p)}`],
  "test.dropped": ["sonarqube", (p) => `Dropped the test "${text(p, "test")}" of ${text(p, "service")}: it kept failing the check`],
  "test.unmerged": ["sonarqube", (p) => `Took the test "${text(p, "test")}" back out of ${text(p, "file")}${because(p)}`],
  "recheck.skipped": ["tests", (p) => `An earlier Saboteur test could not be run, so it stays as it is: "${text(p, "test")}"`],
  "recheck.failed": ["tests", (p) => `An earlier Saboteur test now fails: "${text(p, "test")}" (${words(text(p, "verdict"))})`],
  "review.started": ["pr-reviewer", (p) => `Reviewing PR #${text(p, "pr")}`],
  "review.failed": ["pr-reviewer", (p) => `Could not review PR #${text(p, "pr")} this time; its tests are done`],
  "review.done": ["pr-reviewer", (p) => `Reviewed PR #${text(p, "pr")}: ${count(num(p, "suspicions"), "suspicion")}, ${num(p, "proven")} proven by a test`],
  "merge.try": ["merger", (p) => `Merge try ${text(p, "tryNo")} for ${text(p, "service")} ${p.ok === true ? "passed" : `failed${because(p)}`}`],
  "merge.done": ["merger", (p) => `Merged new tests into ${text(p, "file")}`],
  "merge.failed": ["merger", (p) => `Could not merge the new tests of ${text(p, "service")}${because(p)}`],
  "push.done": ["github", (p) => `Pushed ${count(num(p, "tests"), "new test")} to ${text(p, "branch")} (commit ${text(p, "commitSha").slice(0, 7)})`],
  "push.skipped": ["github", (p) => `Nothing pushed${because(p)}`],
  "push.retry": ["github", (p) => `Retrying ${text(p, "what")}${because(p, "error")}`],
  "push.conflict": ["github", (p) => `Did not push to ${text(p, "branch")}: it changed while Saboteur worked`],
  "push.failed": ["github", (p) => `Push to ${text(p, "branch")} failed, the commit is kept for a retry${because(p, "error")}`],
  "pr.opened": ["github", (p) => `Opened the morning pull request: ${text(p, "url")}`],
  "comment.done": ["github", (p) => `${p.edited === true ? "Updated" : "Wrote"} the summary comment on PR #${text(p, "prNumber")}`],
};

/** Longer text (test output, stack traces) stays whole in `events.jsonl`. */
const MAX_LINE = 600;

export function logLine(at: Date, type: string, payload: JsonValue, timeZone: string, nameOf: NameOf = () => undefined): string {
  const p: Payload = payload !== null && typeof payload === "object" && !Array.isArray(payload) ? payload : {};
  const [who, describe] = EVENTS[type] ?? ["system", () => `${type} ${JSON.stringify(payload)}`];
  const by = type.startsWith("ai.") ? text(p, "role").replaceAll("_", "-") || who : who;
  const clock = (iso: string) => (Number.isNaN(Date.parse(iso)) ? iso : localStamp(new Date(iso), timeZone));
  const what = describe(p, nameOf, clock).split(/\s+/).join(" ").trim();
  return `${localStamp(at, timeZone)}  ${by.padEnd(11)}  ${what.length > MAX_LINE ? `${what.slice(0, MAX_LINE)}…` : what}`;
}
