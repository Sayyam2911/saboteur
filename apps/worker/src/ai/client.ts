import type { AiRole, JsonValue } from "@saboteur/shared";

export interface AiRequest {
  role: AiRole;
  /** Role instructions: the fixed rules for this kind of session. */
  instructions: string;
  /** The starting pack for this one piece of work. */
  pack: string;
  /** Checkout the session works in. */
  cwd: string;
  /**
   * Files (relative to `cwd`) the session may write. Empty for read-only roles. Tirion cannot
   * restrict by path on its own, so the Judge and merge check enforce this afterwards.
   */
  writablePaths: string[];
  timeoutSec: number;
}

export interface AiResult<T = JsonValue> {
  /** The role's structured output, already checked against its schema. */
  output: T;
  tokens?: number;
  cost?: number;
  sessionId?: string;
  /** Files the session wrote, by relative path, captured for record and replay. */
  files?: Record<string, string>;
}

/** What a session used, also when it failed. */
export type AiUsage = Pick<AiResult, "tokens" | "cost">;

/**
 * The model, network or Tirion itself failed. This never counts as a try (docs/03-engine.md 3.4);
 * the caller waits and retries with backoff.
 */
export class AiInfraError extends Error {
  readonly retryable: boolean;
  usage?: AiUsage;
  constructor(message: string, retryable = true) {
    super(message);
    this.retryable = retryable;
  }
}

/** One session ran out of time. Often the provider's fault, but not when it happens again. */
export class AiTimeout extends AiInfraError {}

/** The session ended normally but gave nothing usable (output did not match its schema). Counts as a failed try. */
export class AiOutputError extends Error {
  usage?: AiUsage;
}

/**
 * Tirion ended the session because a command it ran as its own check still failed. That is about
 * the work, not the provider: the same call would end the same way. What it wrote is still there.
 */
export class AiCheckFailed extends AiOutputError {}

export interface AiClient {
  run(request: AiRequest): Promise<AiResult>;
}
