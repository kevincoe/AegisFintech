import { and, asc, eq, isNull } from 'drizzle-orm';
import { db } from '../../db/index.js';
import { outboxEvents } from '../../db/schema.js';

/**
 * ADR-009 — Transactional Outbox Relay.
 *
 * Events are written into `outbox_events` INSIDE the same ACID transaction as
 * the state change they announce (see postLedgerTransaction step 8), which
 * eliminates the dual-write hazard: a posted movement whose event was lost is
 * worse than no event at all. This relay polls unpublished events, fans them
 * out to in-process listeners, and marks them published with a guarded update.
 *
 * Delivery semantics are honestly AT-LEAST-ONCE: a crash between fan-out and
 * the published-mark redelivers. Consumers must therefore be idempotent
 * (dedupe on event id) — the same discipline brokers demand. Production would
 * swap the poller for CDC (Debezium tailing the WAL) or a broker bridge; the
 * pattern that matters — atomic write + idempotent consumption — is identical.
 */
export type OutboxEvent = typeof outboxEvents.$inferSelect;
export type OutboxListener = (event: OutboxEvent) => void | Promise<void>;

const listeners = new Set<OutboxListener>();

export function subscribeToOutbox(listener: OutboxListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export async function relayOutboxEvents(batchSize = 100): Promise<number> {
  const pending = await db
    .select()
    .from(outboxEvents)
    .where(isNull(outboxEvents.publishedAt))
    .orderBy(asc(outboxEvents.createdAt))
    .limit(batchSize);

  for (const event of pending) {
    for (const listener of listeners) {
      try {
        await listener(event);
      } catch {
        // A failing consumer must never stall the relay for the others
      }
    }

    // Guarded mark-published: concurrent relays cannot double-publish the same row
    await db
      .update(outboxEvents)
      .set({ publishedAt: new Date() })
      .where(and(eq(outboxEvents.id, event.id), isNull(outboxEvents.publishedAt)));
  }

  return pending.length;
}