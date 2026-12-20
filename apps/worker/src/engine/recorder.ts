import { appendFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import * as Q from "@saboteur/db";
import type { JsonValue } from "@saboteur/shared";

/**
 * Everything that happens goes to two places (docs/06-durability.md 6.1): the `events` table
 * for the dashboard, and a readable `runs/<run-id>/run.log` as evidence of the unattended run.
 */
export class Recorder {
  private readonly db: Q.Db;
  private readonly runId: string;
  private readonly logFile: string | null;
  private dirReady = false;
  private readonly logDir: string | null;

  constructor(db: Q.Db, runId: string, logDir: string | null) {
    this.db = db;
    this.runId = runId;
    this.logDir = logDir;
    this.logFile = logDir ? join(logDir, "run.log") : null;
  }

  async event(type: string, payload: JsonValue = {}): Promise<void> {
    await Q.appendEvent(this.db, this.runId, type, payload);
    if (this.logFile && this.logDir) {
      try {
        if (!this.dirReady) {
          await mkdir(this.logDir, { recursive: true });
          this.dirReady = true;
        }
        await appendFile(this.logFile, `${new Date().toISOString()} ${type} ${JSON.stringify(payload)}\n`);
      } catch {
        // The log file is evidence, not state; never fail a run because the disk is full.
      }
    }
  }
}
