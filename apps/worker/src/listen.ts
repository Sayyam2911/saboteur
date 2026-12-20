import pg from "pg";

/**
 * `LISTEN saboteur_commands` on a connection of its own, reconnecting after a drop. The worker
 * also polls every few seconds, so a missed notification only delays a command (docs/02).
 */
export async function listenForCommands(
  databaseUrl: string,
  onNotify: () => void,
  log: (message: string, data?: Record<string, unknown>) => void = () => {},
): Promise<() => Promise<void>> {
  let client: pg.Client | null = null;
  let closed = false;
  let retry: NodeJS.Timeout | null = null;
  let reconnecting = false;

  const connect = async (): Promise<void> => {
    if (closed) return;
    const c = new pg.Client({ connectionString: databaseUrl });
    const lost = (e?: Error) => {
      if (closed || client !== c) return;
      client = null;
      log("listener lost", { error: e?.message ?? "connection closed" });
      retry = setTimeout(() => void connect().catch(() => lost()), 5_000);
    };
    c.on("error", lost);
    c.on("end", () => lost());
    c.on("notification", () => onNotify());
    client = c;
    try {
      await c.connect();
      await c.query("LISTEN saboteur_commands");
      // Anything sent while the connection was down was missed: look at the queue once now.
      if (reconnecting) onNotify();
      reconnecting = true;
    } catch (e) {
      lost(e as Error);
    }
  };
  await connect();
  return async () => {
    closed = true;
    if (retry) clearTimeout(retry);
    await client?.end().catch(() => {});
  };
}
