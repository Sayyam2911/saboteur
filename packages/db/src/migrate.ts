import { fileURLToPath } from "node:url";
import { connect, runMigrations } from "./client.ts";

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL is not set");
  process.exit(1);
}
const handle = connect(url);
try {
  await runMigrations(handle.db, fileURLToPath(new URL("../migrations", import.meta.url)));
  console.log("migrations applied");
} finally {
  await handle.close();
}
