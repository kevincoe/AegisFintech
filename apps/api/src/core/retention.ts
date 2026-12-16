import { lt } from 'drizzle-orm';
import { db } from '../db/index.js';
import { idempotencyRecords } from '../db/schema.js';
import { env } from '../config/env.js';

/**
 * ADR-005 — Retention sweep for the finite-window idempotency contract.
 *
 * Idempotency keys are NOT permanent deduplication: Stripe expires keys after
 * 24h (settlement APIs recommend 48h). Records older than `IDEMPOTENCY_TTL_HOURS`
 * are purged so a stale key cannot silently replay a response forever, and storage
 * stays bounded. Clients must treat the key window as documented, not infinite.
 *
 * (ADR-011: the revoked-JTI sweep was retired with the legacy jti blocklist —
 * OIDC session revocation is the IdP's job.)
 */
export async function purgeExpiredIdempotencyRecords(): Promise<number> {
  const cutoff = new Date(Date.now() - env.IDEMPOTENCY_TTL_HOURS * 3_600_000);

  const deleted = await db
    .delete(idempotencyRecords)
    .where(lt(idempotencyRecords.createdAt, cutoff))
    .returning({ id: idempotencyRecords.id });

  return deleted.length;
}