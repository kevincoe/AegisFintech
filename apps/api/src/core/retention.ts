import { lt } from 'drizzle-orm';
import { db } from '../db/index.js';
import { idempotencyRecords, revokedJtis } from '../db/schema.js';
import { env } from '../config/env.js';

/**
 * ADR-005 — Retention sweeps for finite-window contracts.
 *
 * 1. Idempotency keys are NOT permanent deduplication: Stripe expires keys after
 *    24h (settlement APIs recommend 48h). Records older than `IDEMPOTENCY_TTL_HOURS`
 *    are purged so a stale key cannot silently replay a response forever, and storage
 *    stays bounded. Clients must treat the key window as documented, not infinite.
 *
 * 2. Revoked-JTI records older than the maximum token lifetime (7 days + 1 day buffer)
 *    can no longer match a live token and are purged.
 */
export async function purgeExpiredIdempotencyRecords(): Promise<number> {
  const cutoff = new Date(Date.now() - env.IDEMPOTENCY_TTL_HOURS * 3_600_000);

  const deleted = await db
    .delete(idempotencyRecords)
    .where(lt(idempotencyRecords.createdAt, cutoff))
    .returning({ id: idempotencyRecords.id });

  return deleted.length;
}

export async function purgeExpiredRevocations(): Promise<number> {
  const cutoff = new Date(Date.now() - 8 * 24 * 3_600_000);

  const deleted = await db
    .delete(revokedJtis)
    .where(lt(revokedJtis.revokedAt, cutoff))
    .returning({ jti: revokedJtis.jti });

  return deleted.length;
}