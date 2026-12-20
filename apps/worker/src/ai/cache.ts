import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { JsonValue } from "@saboteur/shared";
import type { AiClient, AiRequest, AiResult } from "./client.ts";

export interface ResponseStore {
  get(hash: string): Promise<JsonValue | null>;
  put(hash: string, role: string, response: JsonValue): Promise<void>;
}

/** Hash of role, instructions and starting pack (docs/05-data-model.md `ai_responses`). */
export function requestHash(req: Pick<AiRequest, "role" | "instructions" | "pack">): string {
  return createHash("sha256").update([req.role, req.instructions, req.pack].join("\u0000")).digest("hex");
}

interface Recorded {
  output: JsonValue;
  files: Record<string, string>;
  tokens?: number;
  cost?: number;
}

/**
 * Record and replay. A matching request is answered from the store without calling the model,
 * and the files the original session wrote are written again. Off for real nightly runs.
 */
export class CachingAi implements AiClient {
  hits = 0;
  misses = 0;
  private readonly inner: AiClient;
  private readonly store: ResponseStore;
  constructor(inner: AiClient, store: ResponseStore) {
    this.inner = inner;
    this.store = store;
  }

  async run(req: AiRequest): Promise<AiResult> {
    const hash = requestHash(req);
    const cached = (await this.store.get(hash)) as Recorded | null;
    if (cached) {
      this.hits++;
      for (const [rel, content] of Object.entries(cached.files)) {
        await mkdir(dirname(join(req.cwd, rel)), { recursive: true });
        await writeFile(join(req.cwd, rel), content, "utf8");
      }
      return { output: cached.output, files: cached.files, tokens: cached.tokens, cost: cached.cost };
    }
    this.misses++;
    const result = await this.inner.run(req);
    const files: Record<string, string> = { ...(result.files ?? {}) };
    for (const rel of req.writablePaths) {
      if (rel in files) continue;
      try {
        files[rel] = await readFile(join(req.cwd, rel), "utf8");
      } catch {
        // The session did not create it.
      }
    }
    const recorded: Recorded = { output: result.output, files, tokens: result.tokens, cost: result.cost };
    await this.store.put(hash, req.role, recorded as unknown as JsonValue);
    return { ...result, files };
  }
}
