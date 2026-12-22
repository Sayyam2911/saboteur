import { access, appendFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import * as Q from "@saboteur/db";
import type { JsonValue } from "@saboteur/shared";
import { logLine } from "./log-line.ts";

export interface RecorderOptions {
  /** The zone of the times in `run.log`. */
  timeZone?: string;
  /** What the run works on, for the first line of the log. */
  title?: string;
}

/** A file that only grows. What a full or slow disk refused is written with the next line. */
class LogFile {
  private readonly path: string;
  private unwritten: string;

  constructor(path: string) {
    this.path = path;
    this.unwritten = "";
  }

  async start(header: string): Promise<void> {
    const exists = await access(this.path).then(() => true, () => false);
    if (!exists) this.unwritten = header + this.unwritten;
  }

  async append(line: string): Promise<void> {
    this.unwritten += `${line}\n`;
    await appendFile(this.path, this.unwritten);
    this.unwritten = "";
  }
}

/**
 * Everything that happens goes to two places (docs/06-durability.md 6.1): the `events` table for
 * the dashboard, and the folder `runs/<run-id>/` as evidence of the unattended run. There,
 * `run.log` is for people and `events.jsonl` holds the same events in full. Every time in
 * them comes from the database's clock.
 */
export class Recorder {
  private readonly db: Q.Db;
  private readonly runId: string;
  private readonly logDir: string | null;
  private readonly timeZone: string;
  private readonly title: string;
  private readonly names = new Map<string, string>();
  private readonly files: { readable: LogFile; raw: LogFile } | null;
  private dirReady = false;
  private warned = false;
  private last: Promise<void> = Promise.resolve();
  private lastAt = 0;
  /** The roles of the AI sessions that are going on now. */
  readonly sessions = new Set<{ role: string }>();

  constructor(db: Q.Db, runId: string, logDir: string | null, options: RecorderOptions = {}) {
    this.db = db;
    this.runId = runId;
    this.logDir = logDir;
    this.timeZone = options.timeZone ?? "UTC";
    this.title = options.title ?? "";
    this.files = logDir ? { readable: new LogFile(join(logDir, "run.log")), raw: new LogFile(join(logDir, "events.jsonl")) } : null;
  }

  /** What the log calls this id, such as "PR #3" for a target. */
  name(id: string, name: string): void {
    this.names.set(id, name);
  }

  /** One at a time, so that lines from work done side by side stay in order of time. */
  event(type: string, payload: JsonValue = {}): Promise<void> {
    return this.next(async () => {
      const { at } = await Q.appendEvent(this.db, this.runId, type, payload);
      await this.write(at, type, payload);
    });
  }

  /** A line for the files only: the dashboard shows the last few events, and these would fill it. */
  aside(type: string, payload: JsonValue = {}): Promise<void> {
    return this.next(async () => this.write(await Q.databaseTime(this.db), type, payload));
  }

  /** Milliseconds since this recorder last wrote a line. */
  quietFor(): number {
    return Date.now() - this.lastAt;
  }

  private next(write: () => Promise<void>): Promise<void> {
    const mine = this.last.then(write);
    this.last = mine.catch(() => {}); // the caller hears about it; the next event still goes on
    return mine;
  }

  private async write(at: Date, type: string, payload: JsonValue): Promise<void> {
    this.lastAt = Date.now();
    if (!this.files || !this.logDir) return;
    if (type === "job.started") this.rememberJob(payload);
    try {
      if (!this.dirReady) {
        await mkdir(this.logDir, { recursive: true });
        await this.files.readable.start(this.header());
        this.dirReady = true;
      }
      await this.files.readable.append(logLine(at, type, payload, this.timeZone, (id) => this.names.get(id)));
      await this.files.raw.append(JSON.stringify({ at: at.toISOString(), type, payload }));
    } catch (e) {
      // The log file is evidence, not state; never fail a run because the disk is full. But say so.
      if (!this.warned) console.error(`${new Date().toISOString()} the run log cannot be written: ${(e as Error).message}`);
      this.warned = true;
    }
  }

  private rememberJob(payload: JsonValue): void {
    const { jobId, service } = payload as { jobId?: unknown; service?: unknown };
    if (typeof jobId === "string" && typeof service === "string") this.names.set(jobId, service);
  }

  private header(): string {
    return [
      `# Saboteur run log${this.title ? `: ${this.title}` : ""}`,
      `# Run ${this.runId}. Written by the worker as each step happens. Times are ${this.timeZone}, with the offset from UTC.`,
      "# events.jsonl in this folder has the same events in full, with UTC times.",
      "",
    ].join("\n");
  }
}
