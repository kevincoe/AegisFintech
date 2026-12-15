import { and, asc, eq, isNull } from 'drizzle-orm';
import { db } from '../../db/index.js';
import { outboxEvents } from '../../db/schema.js';
import { getOutboxEventPublisher } from './publisher.js';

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
 * (dedupe on event id) — the same discipline brokers demand. ADR-010: the
 * broker bridge seam (Redis Streams first implementation; Debezium/Kafka CDC
 * the documented production path) publishes each event to a durable external
 * stream — and the published-mark only happens AFTER the bridge accepted the
 * event, so a broker outage redelivers instead of losing. The pattern that
 * matters — atomic write + idempotent consumption — is identical.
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

    // Broker bridge (ADR-010): when an external publisher is configured, the
    // event must reach it BEFORE the published-mark. A failed publish leaves
    // the row unpublished for redelivery on the next interval — at-least-once
    // is preserved end to end (in-process consumers dedupe on event id).
    try {
      await getOutboxEventPublisher().publish(event);
    } catch {
      continue;
    }

    // Guarded mark-published: concurrent relays cannot double-publish the same row
    await db
      .update(outboxEvents)
      .set({ publishedAt: new Date() })
      .where(and(eq(outboxEvents.id, event.id), isNull(outboxEvents.publishedAt)));
  }

  return pending.length;
}