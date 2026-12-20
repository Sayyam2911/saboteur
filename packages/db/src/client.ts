import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import * as schema from "./schema.ts";

export type Schema = typeof schema;

/**
 * The query surface the rest of the code uses. Both the node-postgres driver (production) and
 * PGlite (tests) satisfy it, so queries are written once.
 */
export type Db = ReturnType<typeof drizzle<Schema>>;

export interface DbHandle {
  db: Db;
  pool: pg.Pool;
  close(): Promise<void>;
}

export function connect(databaseUrl: string): DbHandle {
  const pool = new pg.Pool({
    connectionString: databaseUrl,
    max: 8,
    // Fail a connect that hangs (Neon waking up, a network blip) instead of waiting forever;
    // callers already retry, and the heartbeat just tries again on its next beat.
    connectionTimeoutMillis: 15_000,
    // Neon closes idle connections; keepalive notices a dead socket before a query lands on it.
    keepAlive: true,
    idleTimeoutMillis: 30_000,
  });
  // A dropped idle connection must not crash the worker; the next query reconnects.
  pool.on("error", () => {});
  const db = drizzle(pool, { schema });
  return { db, pool, close: () => pool.end() };
}

export async function runMigrations(db: Db, migrationsFolder: string): Promise<void> {
  await migrate(db, { migrationsFolder });
}
