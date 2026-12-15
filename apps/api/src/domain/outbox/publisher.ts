import { Redis } from 'ioredis';
import { env } from '../../config/env.js';
import type { OutboxEvent } from './relay.js';

/**
 * ADR-010 — Broker bridge seam for the transactional outbox.
 *
 * The relay (ADR-009) fans events out to in-process listeners AND — when an
 * external broker is configured — publishes them to a durable stream that
 * downstream consumers (notifications, monitoring, projection rebuilds) can
 * tail independently of this process.
 *
 * Delivery semantics remain AT-LEAST-ONCE end to end: the relay only marks an
 * event published AFTER the bridge accepted it, so a broker outage redelivers
 * instead of losing. Consumers dedupe on event id — the same discipline any
 * broker demands.
 *
 * First implementation: Redis Streams (XADD). The Debezium/Kafka seam
 * (CDC tailing the WAL) is the documented production path — swapping it in
 * means implementing this same interface; nothing else changes.
 */
export const OUTBOX_STREAM_KEY = 'aegis:outbox:events';

export interface OutboxEventPublisher {
  /** Hand one event to the external broker. Must throw on failure so the
   *  relay leaves the row unpublished (at-least-once redelivery). */
  publish(event: OutboxEvent): Promise<void>;
  close(): Promise<void>;
}

/** Redis Streams implementation: XADD the event as a stream entry. */
export class RedisStreamEventPublisher implements OutboxEventPublisher {
  constructor(private readonly redis: Redis, private readonly streamKey: string = OUTBOX_STREAM_KEY) {}

  async publish(event: OutboxEvent): Promise<void> {
    await this.redis.xadd(
      this.streamKey,
      '*',
      'eventId',
      event.id,
      'eventType',
      event.eventType,
      'aggregateType',
      event.aggregateType,
      'aggregateId',
      event.aggregateId ?? '',
      'payload',
      JSON.stringify(event.payload),
      'createdAt',
      event.createdAt.toISOString()
    );
  }

  async close(): Promise<void> {
    await this.redis.quit();
  }
}

/**
 * Default when no broker is configured (dev/test without REDIS_URL): the
 * in-process fan-out is the only channel — exactly the ADR-009 behavior.
 */
export class InProcessOnlyPublisher implements OutboxEventPublisher {
  async publish(_event: OutboxEvent): Promise<void> {
    /* no external broker configured */
  }

  async close(): Promise<void> {
    /* nothing to close */
  }
}

let publisher: OutboxEventPublisher | null = null;
let publisherRedis: Redis | null = null;

/**
 * Lazily creates the configured publisher. Tests never reach the Redis path
 * (vitest pins REDIS_URL=''), keeping the suite hermetic.
 */
export function getOutboxEventPublisher(): OutboxEventPublisher {
  if (!publisher) {
    if (env.REDIS_URL && env.REDIS_URL.length > 0) {
      publisherRedis = new Redis(env.REDIS_URL, { maxRetriesPerRequest: null });
      publisher = new RedisStreamEventPublisher(publisherRedis);
    } else {
      publisher = new InProcessOnlyPublisher();
    }
  }
  return publisher;
}

/** Called by server shutdown (graceful drain closes the bridge too). */
export async function closeOutboxEventPublisher(): Promise<void> {
  await publisher?.close();
  publisher = null;
  publisherRedis = null;
}