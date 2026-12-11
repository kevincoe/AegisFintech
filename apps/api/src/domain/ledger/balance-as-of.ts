import { sql } from 'drizzle-orm';
import type { DbClient, DbTransaction } from '../../db/index.js';
import { db } from '../../db/index.js';

/**
 * ADR-006 — Point-in-Time Balance (bi-temporal fold).
 *
 * Folds the immutable ledger entries whose transaction `effective_at` is on or
 * before `asOf`, using the ADR-002 customer-centric convention:
 *   CREDIT (+) increases the customer balance, DEBIT (−) decreases it.
 *
 * This is the "as-of" query regulators and auditors ask for: "what was the
 * (corrected) balance at date V?" — reconstructed purely from append-only
 * history, never from the mutable materialized column.
 */
export async function balanceAsOf(
  dbOrTx: DbClient | DbTransaction = db,
  accountId: string,
  asOf: Date
): Promise<number> {
  const rows = (await dbOrTx.execute(sql`
    SELECT COALESCE(
      SUM(
        CASE WHEN e.direction = 'CREDIT' THEN e.amount_cents ELSE -e.amount_cents END
      ),
      0
    )::bigint AS net_cents
    FROM ledger_entries e
    JOIN ledger_transactions t ON t.id = e.transaction_id
    WHERE e.account_id = ${accountId}::uuid
      AND t.effective_at <= ${asOf.toISOString()}
  `)) as unknown as Array<{ net_cents: number | string }>;

  return Number(rows[0]?.net_cents ?? 0);
}