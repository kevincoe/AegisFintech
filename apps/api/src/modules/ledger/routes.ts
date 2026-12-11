import type { FastifyInstance } from 'fastify';
import { inArray, eq } from 'drizzle-orm';
import { z } from 'zod';
import { db, type DbClient, type DbTransaction } from '../../db/index.js';
import { accounts, ledgerEntries, ledgerTransactions } from '../../db/schema.js';
import { AppError } from '../../core/errors.js';
import { requireAuth } from '../../core/auth.js';
import { executeIdempotent } from '../../core/idempotency.js';
import { reverseLedgerTransaction } from '../../domain/ledger/reverse-ledger-transaction.js';

const ReverseTransactionInputSchema = z.object({
  reason: z
    .string()
    .trim()
    .min(5, 'A reversal reason of at least 5 characters is required for the audit trail')
    .max(200),
});

async function loadTransactionContext(
  dbOrTx: DbClient | DbTransaction,
  transactionId: string
) {
  const [transaction] = await dbOrTx
    .select()
    .from(ledgerTransactions)
    .where(eq(ledgerTransactions.id, transactionId))
    .limit(1);

  if (!transaction) {
    throw new AppError('NOT_FOUND', 'Ledger transaction not found.', 404);
  }

  const entries = await dbOrTx
    .select()
    .from(ledgerEntries)
    .where(eq(ledgerEntries.transactionId, transaction.id));

  const accountIds = [...new Set(entries.map((entry) => entry.accountId))];
  const relatedAccounts = await dbOrTx
    .select()
    .from(accounts)
    .where(inArray(accounts.id, accountIds));

  return { transaction, entries, relatedAccounts };
}

/**
 * ADR-005 reversal gate: every user-owned account involved in the transaction
 * must belong to the requesting user. System-only transactions belong to
 * institutional operations and are never user-reversible through this endpoint.
 *
 * NOTE (ADR-005): In production this endpoint would sit behind an explicit
 * operations/compliance role with dual control. The study case exposes a
 * party-scoped version so the reversal mechanism is exercisable end-to-end.
 */
function assertReversalOwnership(
  relatedAccounts: Array<{ userId: string | null }>,
  userId: string
): void {
  const userOwned = relatedAccounts.filter((account) => account.userId !== null);

  if (userOwned.length === 0) {
    throw new AppError(
      'FORBIDDEN',
      'This transaction involves only system accounts and cannot be reversed through this endpoint.',
      403
    );
  }

  if (userOwned.some((account) => account.userId !== userId)) {
    throw new AppError(
      'FORBIDDEN',
      'Reversal requires ownership of ALL user accounts involved in the transaction. Cross-party clawbacks require an operations role (see ADR-005).',
      403
    );
  }
}

export async function ledgerRoutes(app: FastifyInstance): Promise<void> {
  /**
   * GET /api/ledger/transactions/:transactionId
   * Inspect an immutable ledger transaction, its entries, and involved accounts.
   * Party-scoped read access: any user owning at least one account involved in
   * the transaction may inspect it (more permissive than the reversal gate).
   */
  app.get(
    '/api/ledger/transactions/:transactionId',
    { preHandler: [requireAuth] },
    async (request) => {
      const userId = request.authUser!.id;
      const { transactionId } = request.params as { transactionId: string };

      const { transaction, entries, relatedAccounts } = await loadTransactionContext(
        db,
        transactionId
      );

      const involvesUserAccounts = relatedAccounts.some((account) => account.userId !== null);
      const isParty = relatedAccounts.some((account) => account.userId === userId);
      if (involvesUserAccounts && !isParty) {
        throw new AppError('FORBIDDEN', 'You are not a party to this ledger transaction.', 403);
      }

      return { transaction, entries, accounts: relatedAccounts };
    }
  );

  /**
   * POST /api/ledger/transactions/:transactionId/reverse
   * Append-only correction (ADR-005): posts a REVERSAL transaction that flips
   * every entry of the original. The original is NEVER edited or deleted.
   *
   * Requires an `Idempotency-Key` header (financial mutation) and passes the
   * ADR-005 ownership gate: the requester must own ALL user-owned accounts
   * involved in the transaction.
   */
  app.post(
    '/api/ledger/transactions/:transactionId/reverse',
    { preHandler: [requireAuth], config: { rateLimit: { max: 30, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const userId = request.authUser!.id;
      const { transactionId } = request.params as { transactionId: string };
      const body = ReverseTransactionInputSchema.parse(request.body);
      const idempotencyKey = request.headers['idempotency-key'] as string | undefined;

      const result = await executeIdempotent({
        userId,
        idempotencyKey,
        endpoint: `POST /api/ledger/transactions/${transactionId}/reverse`,
        payload: body,
        statusCode: 201,
        handler: async (tx) => {
          const { relatedAccounts } = await loadTransactionContext(tx, transactionId);
          assertReversalOwnership(relatedAccounts, userId);

          const receipt = await reverseLedgerTransaction(tx, {
            originalTransactionId: transactionId,
            reason: body.reason,
            reversedByUserId: userId,
            idempotencyKey,
          });

          return { receipt };
        },
      });

      return reply.status(result.statusCode).send({
        ...result.body,
        idempotency: {
          key: result.idempotencyKey,
          replayed: result.replayed,
        },
      });
    }
  );
}