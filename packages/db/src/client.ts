import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import * as schema from "./schema.ts";

/** Where the generated SQL migrations live, whoever imports this package. */
export const migrationsFolder = fileURLToPath(new URL("../migrations", import.meta.url));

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
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 8 });
  // A dropped idle connection must not crash the worker; the next query reconnects.
  pool.on("error", () => {});
  const db = drizzle(pool, { schema });
  return { db, pool, close: () => pool.end() };
}

export async function runMigrations(db: Db, migrationsFolder: string): Promise<void> {
  await migrate(db, { migrationsFolder });
}
