import "server-only";
import { connect, type DbHandle } from "@saboteur/db";
import { requireEnv } from "./env.ts";

// One pool per server process; Next's dev server reloads modules, so it is kept on globalThis.
const g = globalThis as unknown as { __saboteurDb?: DbHandle };

export function db() {
  g.__saboteurDb ??= connect(requireEnv("DATABASE_URL"));
  return g.__saboteurDb.db;
}
