import { eq } from 'drizzle-orm';
import type { CurrencyCode } from '@aegis/shared';
import type { DbTransaction } from '../../db/index.js';
import { ledgerEntries, ledgerTransactions } from '../../db/schema.js';
import { AppError } from '../../core/errors.js';
import type { LedgerDirection, LedgerPostingInput } from '../money/financial-math.js';
import { postLedgerTransaction, type LedgerReceipt } from './post-ledger-transaction.js';

/**
 * ADR-005 — Append-Only Correction via REVERSAL Postings.
 *
 * The ledger is immutable at the storage layer (BEFORE UPDATE/DELETE/TRUNCATE
 * triggers on `ledger_transactions` and `ledger_entries`). Errors are therefore
 * corrected by posting a NEW `REVERSAL` transaction that flips the direction of
 * every entry of the original transaction — never by editing history.
 *
 * Both the original and the reversal remain permanently visible: that is the
 * audit trail regulators and examiners require ("we corrected an error on
 * <date> with reversal <tx>", not "we silently amended a row").
 *
 * Invariants enforced here + at the storage layer:
 *  - A transaction can be reversed at most once (partial unique index on
 *    `ledger_transactions.reverses_id`).
 *  - A REVERSAL can never itself be reversed.
 *  - The inverted postings are re-validated by `postLedgerTransaction`
 *    (sum-to-zero, locks, sufficient funds) exactly like any other movement.
 */
export interface ReverseLedgerInput {
  originalTransactionId: string;
  reason: string;
  reversedByUserId?: string;
  idempotencyKey?: string;
}

export async function reverseLedgerTransaction(
  tx: DbTransaction,
  input: ReverseLedgerInput
): Promise<LedgerReceipt> {
  const [original] = await tx
    .select()
    .from(ledgerTransactions)
    .where(eq(ledgerTransactions.id, input.originalTransactionId))
    .limit(1);

  if (!original) {
    throw new AppError(
      'NOT_FOUND',
      `Ledger transaction ${input.originalTransactionId} not found.`,
      404
    );
  }

  if (original.category === 'REVERSAL') {
    throw new AppError(
      'LEDGER_ALREADY_REVERSED',
      'A reversal transaction cannot itself be reversed. Post a new correcting transaction instead.',
      409
    );
  }

  const [existingReversal] = await tx
    .select({ id: ledgerTransactions.id })
    .from(ledgerTransactions)
    .where(eq(ledgerTransactions.reversesId, original.id))
    .limit(1);

  if (existingReversal) {
    throw new AppError(
      'LEDGER_ALREADY_REVERSED',
      `Transaction ${original.id} was already reversed by transaction ${existingReversal.id}.`,
      409
    );
  }

  const entries = await tx
    .select()
    .from(ledgerEntries)
    .where(eq(ledgerEntries.transactionId, original.id));

  if (entries.length < 2) {
    throw new AppError('CONFLICT', 'Cannot reverse a transaction with fewer than 2 entries.', 409);
  }

  const invertedPostings: LedgerPostingInput[] = entries.map((entry) => ({
    accountId: entry.accountId,
    direction: (entry.direction === 'DEBIT' ? 'CREDIT' : 'DEBIT') as LedgerDirection,
    amountCents: entry.amountCents,
    currency: entry.currency as CurrencyCode,
  }));

  return postLedgerTransaction(tx, {
    idempotencyKey: input.idempotencyKey,
    category: 'REVERSAL',
    reversesId: original.id,
    description: `Reversal of transaction ${original.id}: ${input.reason}`.slice(0, 240),
    metadata: {
      reversesId: original.id,
      reversedCategory: original.category,
      reason: input.reason,
      reversedByUserId: input.reversedByUserId ?? null,
    },
    postings: invertedPostings,
  });
}