import { eq, and, asc } from "drizzle-orm";
import {
  InMemoryOmegaDurableTaskJournalStore,
  type OmegaDurableTaskJournalFilter,
  type OmegaDurableTaskJournalRecord,
  type OmegaDurableTaskJournalRecordInput,
  type OmegaDurableTaskJournalStore,
} from "@future-agi/omega-core";
import { schema, type Db } from "@saboteur/db";
import type { JsonValue } from "@saboteur/shared";

/**
 * Omega's durable-task journal, kept in the same PostgreSQL database as the job journal
 * (docs/06-durability.md 6.1). Omega ships file and SQLite journals; this one survives the
 * loss of the VM. The transition rules (started, succeeded, failed, compensated, identity
 * checks) are Omega's own: each save replays the stored record through Omega's in-memory store
 * to merge the new one, inside a transaction that locks the row.
 */
export class PostgresDurableTaskJournalStore implements OmegaDurableTaskJournalStore {
  private readonly db: Db;
  constructor(db: Db) {
    this.db = db;
  }

  async save(
    input: OmegaDurableTaskJournalRecordInput | OmegaDurableTaskJournalRecord,
  ): Promise<OmegaDurableTaskJournalRecord> {
    return this.db.transaction(async (tx) => {
      const key = input.idempotencyKey;
      const [existing] = await tx
        .select()
        .from(schema.omegaTaskJournal)
        .where(eq(schema.omegaTaskJournal.idempotencyKey, key))
        .for("update");
      const memory = new InMemoryOmegaDurableTaskJournalStore();
      if (existing) await memory.save(existing.record as unknown as OmegaDurableTaskJournalRecord);
      const merged = await memory.save(input);
      await tx
        .insert(schema.omegaTaskJournal)
        .values({
          idempotencyKey: key,
          taskId: merged.taskId,
          epochId: merged.epochId,
          record: merged as unknown as JsonValue,
        })
        .onConflictDoUpdate({
          target: schema.omegaTaskJournal.idempotencyKey,
          set: { record: merged as unknown as JsonValue },
        });
      return merged;
    });
  }

  async get(idempotencyKey: string): Promise<OmegaDurableTaskJournalRecord | undefined> {
    const [row] = await this.db
      .select()
      .from(schema.omegaTaskJournal)
      .where(eq(schema.omegaTaskJournal.idempotencyKey, idempotencyKey));
    return row ? (row.record as unknown as OmegaDurableTaskJournalRecord) : undefined;
  }

  async list(filter: OmegaDurableTaskJournalFilter = {}): Promise<OmegaDurableTaskJournalRecord[]> {
    const conds = [];
    if (filter.taskId) conds.push(eq(schema.omegaTaskJournal.taskId, filter.taskId));
    if (filter.epochId) conds.push(eq(schema.omegaTaskJournal.epochId, filter.epochId));
    const rows = await this.db
      .select()
      .from(schema.omegaTaskJournal)
      .where(conds.length ? and(...conds) : undefined)
      .orderBy(asc(schema.omegaTaskJournal.createdAt));
    // Omega applies the remaining exact-match filters and the limit.
    const memory = new InMemoryOmegaDurableTaskJournalStore();
    for (const r of rows) await memory.save(r.record as unknown as OmegaDurableTaskJournalRecord);
    return memory.list(filter);
  }
}
