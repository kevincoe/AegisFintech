import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { DbClient, DbTransaction } from '../../db/index.js';
import { db } from '../../db/index.js';

/**
 * ADR-009 — Tamper-Evident Ledger Hash Chain.
 *
 * Every ledger_transactions row carries `seq_no` (a monotonic insertion
 * sequence assigned under the advisory chain lock in postLedgerTransaction),
 * `prev_hash` (the preceding row's record hash, or GENESIS) and `record_hash`
 * (SHA-256 over prev_hash + the row's canonical scalar payload). Any forged,
 * reordered, or altered row breaks the chain and is detected by
 * `verifyLedgerHashChain()` — extending the SEC 17a-4-style hash discipline
 * already proven on `compliance_audit_logs` to the ledger itself.
 *
 * Design notes:
 * - The chain orders by `seq_no`, NOT `created_at`: created_at reflects
 *   transaction START time and can interleave under concurrency, producing
 *   false verification failures. seq_no is assignment-serialized by the chain
 *   lock, so it is a strict insertion order.
 * - Rows with NULL `record_hash` are legacy rows from before the chain
 *   existed; they are skipped and counted. Their integrity is still covered by
 *   the append-only triggers and the deferred zero-sum triggers (ADR-005).
 * - The canonical payload covers scalar fields only. JSONB `metadata` is
 *   deliberately excluded: PostgreSQL normalizes jsonb key order, so
 *   re-serializing a stored row is not guaranteed byte-identical to the
 *   writer's original JSON. Metadata tampering remains impossible anyway —
 *   the append-only triggers reject every UPDATE/DELETE on the table.
 */
export const GENESIS_HASH = '0'.repeat(64);

export interface ChainHashInput {
  seqNo: number;
  id: string;
  category: string;
  description: string;
  reversesId: string | null;
  effectiveAt: Date | string | number;
  recordedAt: Date | string | number;
  idempotencyKey: string | null;
}

export function computeRecordHash(prevHash: string, row: ChainHashInput): string {
  const canonical = JSON.stringify({
    seqNo: row.seqNo,
    id: row.id,
    category: row.category,
    description: row.description,
    reversesId: row.reversesId ?? null,
    // Normalize timestamps: the writer passes Date objects, the verifier reads
    // back PG text/Date values — new Date(x).toISOString() is stable for both.
    effectiveAt: new Date(row.effectiveAt).toISOString(),
    recordedAt: new Date(row.recordedAt).toISOString(),
    idempotencyKey: row.idempotencyKey ?? null,
  });
  return createHash('sha256').update(prevHash + canonical).digest('hex');
}

interface ChainRow {
  id: string;
  seq_no: number | string;
  prev_hash: string | null;
  record_hash: string;
  category: string;
  description: string;
  reverses_id: string | null;
  effective_at: unknown;
  recorded_at: unknown;
  idempotency_key: string | null;
}

export interface ChainVerificationResult {
  valid: boolean;
  checkedRows: number;
  legacyRowsSkipped: number;
  firstBrokenAt: { id: string; seqNo: number; reason: string } | null;
}

export async function verifyLedgerHashChain(
  dbOrTx: DbClient | DbTransaction = db
): Promise<ChainVerificationResult> {
  const rows = (await dbOrTx.execute(sql`
    SELECT
      id, seq_no, prev_hash, record_hash, category, description,
      reverses_id, effective_at, recorded_at, idempotency_key
    FROM ledger_transactions
    WHERE record_hash IS NOT NULL
    ORDER BY seq_no ASC
  `)) as unknown as ChainRow[];

  const legacyRows = (await dbOrTx.execute(sql`
    SELECT count(*)::int AS legacy_count FROM ledger_transactions WHERE record_hash IS NULL
  `)) as unknown as Array<{ legacy_count: number }>;

  let expectedPrev = GENESIS_HASH;

  for (let index = 0; index < rows.length; index++) {
    const row = rows[index]!;
    const seqNo = Number(row.seq_no);

    if (row.prev_hash !== expectedPrev) {
      return {
        valid: false,
        checkedRows: index,
        legacyRowsSkipped: Number(legacyRows[0]?.legacy_count ?? 0),
        firstBrokenAt: {
          id: row.id,
          seqNo,
          reason: `prev_hash (${row.prev_hash ?? 'NULL'}) does not link to the preceding record_hash (${expectedPrev.slice(0, 12)}…) — the chain was broken, reordered, or a row was forged`,
        },
      };
    }

    const recomputed = computeRecordHash(row.prev_hash!, {
      seqNo,
      id: row.id,
      category: row.category,
      description: row.description,
      reversesId: row.reverses_id,
      effectiveAt: row.effective_at as string,
      recordedAt: row.recorded_at as string,
      idempotencyKey: row.idempotency_key,
    });

    if (recomputed !== row.record_hash) {
      return {
        valid: false,
        checkedRows: index + 1,
        legacyRowsSkipped: Number(legacyRows[0]?.legacy_count ?? 0),
        firstBrokenAt: {
          id: row.id,
          seqNo,
          reason: 'record_hash does not match the recomputed SHA-256 of the canonical row payload — the row was altered or forged',
        },
      };
    }

    expectedPrev = row.record_hash;
  }

  return {
    valid: true,
    checkedRows: rows.length,
    legacyRowsSkipped: Number(legacyRows[0]?.legacy_count ?? 0),
    firstBrokenAt: null,
  };
}