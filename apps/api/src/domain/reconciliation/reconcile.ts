import { and, eq, sql } from 'drizzle-orm';
import type { DbTransaction } from '../../db/index.js';
import { db } from '../../db/index.js';
import { accounts, reconciliationBreaks } from '../../db/schema.js';
import { incrementCounter } from '../../core/metrics.js';

/**
 * ADR-006 — Reconciliation as a Separate Concern.
 *
 * SOTA reference models warn: a stored (materialized) balance column can drift
 * from the immutable history it claims to represent, and trusting it silently is
 * exactly how reconciliation tickets are born. This worker treats reconciliation
 * as a parallel, self-healing audit:
 *
 *   1. MATERIALIZED_DRIFT — fold every account's ledger entries (CREDIT − DEBIT)
 *      and compare against `accounts.balance_cents`. Mismatch → OPEN break with
 *      the exact delta. Re-alignment auto-resolves the break.
 *   2. GLOBAL_ZERO_SUM — the closed-loop invariant: the signed sum of ALL entries
 *      per currency must be zero (money is never created or destroyed). Because
 *      the ledger is append-only at the storage layer (ADR-005), a violation is
 *      only reachable through a DB-privilege escalation — the check is the
 *      tripwire that would catch it.
 *
 * Breaks are records, not exceptions: each one carries expected/folded/delta,
 * an owner-auditable status lifecycle (OPEN → RESOLVED), and a resolution note.
 *
 * SNAPSHOT CONSISTENCY: the fold and the materialized balances must be read
 * from ONE consistent MVCC snapshot. Two autocommit reads interleaved with
 * concurrent committed trades would open phantom drift breaks, so the whole
 * run executes inside a REPEATABLE READ transaction.
 */
export type ReconciliationCheckType = 'MATERIALIZED_DRIFT' | 'GLOBAL_ZERO_SUM';

export interface ReconciliationRunSummary {
  accountsChecked: number;
  breaksOpened: number;
  breaksRefreshed: number;
  breaksResolved: number;
  openBreaksTotal: number;
}

interface FoldRow {
  account_id: string;
  net_cents: number | string;
}

interface GlobalRow {
  currency: string;
  net_cents: number | string;
}

export async function runReconciliation(): Promise<ReconciliationRunSummary> {
  return db.transaction(async (tx) => {
    // Pin a single snapshot for every read AND write of this run (REPEATABLE READ)
    await tx.execute(sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ`);
    return reconcileInSnapshot(tx);
  }).then((summary) => {
    incrementCounter('aegis_reconciliation_runs_total');
    if (summary.breaksOpened > 0) {
      incrementCounter('aegis_reconciliation_breaks_opened_total', {}, summary.breaksOpened);
    }
    if (summary.breaksResolved > 0) {
      incrementCounter('aegis_reconciliation_breaks_resolved_total', {}, summary.breaksResolved);
    }
    return summary;
  });
}

async function reconcileInSnapshot(tx: DbTransaction): Promise<ReconciliationRunSummary> {
  const allAccounts = await tx.select().from(accounts);

  const foldRows = (await tx.execute(sql`
    SELECT
      account_id,
      COALESCE(
        SUM(CASE WHEN direction = 'CREDIT' THEN amount_cents ELSE -amount_cents END),
        0
      )::bigint AS net_cents
    FROM ledger_entries
    GROUP BY account_id
  `)) as unknown as FoldRow[];

  const foldedByAccount = new Map<string, number>();
  for (const row of foldRows) {
    foldedByAccount.set(row.account_id, Number(row.net_cents));
  }

  let breaksOpened = 0;
  let breaksRefreshed = 0;
  let breaksResolved = 0;

  // ---- Check 1: materialized balance vs ledger fold, per account ----
  for (const account of allAccounts) {
    const folded = foldedByAccount.get(account.id) ?? 0;
    const materialized = account.balanceCents;

    const [existingBreak] = await tx
      .select()
      .from(reconciliationBreaks)
      .where(
        and(
          eq(reconciliationBreaks.accountId, account.id),
          eq(reconciliationBreaks.checkType, 'MATERIALIZED_DRIFT'),
          eq(reconciliationBreaks.status, 'OPEN')
        )
      )
      .limit(1);

    if (folded !== materialized) {
      if (existingBreak) {
        await tx
          .update(reconciliationBreaks)
          .set({
            foldedBalanceCents: folded,
            deltaCents: materialized - folded,
            details: {
              ...(existingBreak.details as Record<string, unknown>),
              accountNumber: account.accountNumber,
              lastSeenAt: new Date().toISOString(),
            },
          })
          .where(eq(reconciliationBreaks.id, existingBreak.id));
        breaksRefreshed++;
      } else {
        await tx.insert(reconciliationBreaks).values({
          accountId: account.id,
          currency: account.currency,
          checkType: 'MATERIALIZED_DRIFT',
          expectedBalanceCents: materialized,
          foldedBalanceCents: folded,
          deltaCents: materialized - folded,
          status: 'OPEN',
          details: {
            accountNumber: account.accountNumber,
            accountType: account.accountType,
            note: 'Materialized balance diverges from the fold of immutable ledger entries.',
          },
        });
        breaksOpened++;
      }
    } else if (existingBreak) {
      await tx
        .update(reconciliationBreaks)
        .set({
          status: 'RESOLVED',
          foldedBalanceCents: folded,
          deltaCents: 0,
          resolvedAt: new Date(),
          resolutionNote:
            'Auto-resolved: materialized balance re-aligned with the fold of immutable ledger entries.',
        })
        .where(eq(reconciliationBreaks.id, existingBreak.id));
      breaksResolved++;
    }
  }

  // ---- Check 2: global closed-loop zero-sum per currency ----
  const globalRows = (await tx.execute(sql`
    SELECT
      currency,
      SUM(CASE WHEN direction = 'DEBIT' THEN amount_cents ELSE -amount_cents END)::bigint AS net_cents
    FROM ledger_entries
    GROUP BY currency
    HAVING SUM(CASE WHEN direction = 'DEBIT' THEN amount_cents ELSE -amount_cents END) <> 0
  `)) as unknown as GlobalRow[];

  for (const row of globalRows) {
    const net = Number(row.net_cents);

    const [existingBreak] = await tx
      .select()
      .from(reconciliationBreaks)
      .where(
        and(
          eq(reconciliationBreaks.checkType, 'GLOBAL_ZERO_SUM'),
          eq(reconciliationBreaks.currency, row.currency),
          eq(reconciliationBreaks.status, 'OPEN')
        )
      )
      .limit(1);

    if (existingBreak) {
      await tx
        .update(reconciliationBreaks)
        .set({ deltaCents: net, foldedBalanceCents: 0 })
        .where(eq(reconciliationBreaks.id, existingBreak.id));
      breaksRefreshed++;
    } else {
      await tx.insert(reconciliationBreaks).values({
        accountId: null,
        currency: row.currency,
        checkType: 'GLOBAL_ZERO_SUM',
        expectedBalanceCents: 0,
        foldedBalanceCents: 0,
        deltaCents: net,
        status: 'OPEN',
        details: {
          note: 'The closed-loop zero-sum invariant was violated for this currency. Because the ledger is append-only (ADR-005), this is only reachable through a privilege escalation — investigate immediately.',
          netCents: net,
        },
      });
      breaksOpened++;
    }
  }

  const [countRow] = (await tx.execute(sql`
    SELECT count(*)::int AS open_breaks_total FROM reconciliation_breaks WHERE status = 'OPEN'
  `)) as unknown as Array<{ open_breaks_total: number }>;

  return {
    accountsChecked: allAccounts.length,
    breaksOpened,
    breaksRefreshed,
    breaksResolved,
    openBreaksTotal: Number(countRow?.open_breaks_total ?? 0),
  };
}