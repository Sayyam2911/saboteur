import { fileURLToPath } from "node:url";

/**
 * Where the generated SQL migrations live, whoever imports this package. A subpath of its own
 * (`@saboteur/db/migrations`) so bundlers of the web app never try to pack the SQL folder.
 */
export const migrationsFolder = fileURLToPath(new URL("../migrations", import.meta.url));
