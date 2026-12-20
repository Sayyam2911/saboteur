import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import * as schema from "./schema.ts";
import type { Db } from "./client.ts";

/** An in-process PostgreSQL with all migrations applied, for tests. */
export async function createTestDb(): Promise<{ db: Db; close(): Promise<void> }> {
  const client = new PGlite();
  const pgliteDb = drizzle(client, { schema });
  await migrate(pgliteDb, {
    migrationsFolder: fileURLToPath(new URL("../migrations", import.meta.url)),
  });
  // PGlite's drizzle db exposes the same query API as node-postgres.
  return { db: pgliteDb as unknown as Db, close: () => client.close() };
}
