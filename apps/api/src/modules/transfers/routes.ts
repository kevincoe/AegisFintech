import type { FastifyInstance } from 'fastify';
import { and, eq } from 'drizzle-orm';
import { BillPaymentInputSchema, P2PTransferInputSchema } from '@aegis/shared';
import { accounts } from '../../db/schema.js';
import { AppError } from '../../core/errors.js';
import { requireAuth } from '../../core/auth.js';
import { executeIdempotent } from '../../core/idempotency.js';
import { postLedgerTransaction } from '../../domain/ledger/post-ledger-transaction.js';
import { getOrCreateSystemAccount } from '../../domain/ledger/system-accounts.js';
import { getRailAdapter } from '../../domain/rail/factory.js';

export async function transferRoutes(app: FastifyInstance): Promise<void> {
  /**
   * POST /api/transfers/p2p
   * Instant P2P / Pix Transfer between two users in BRL, USD, or EUR.
   *
   * ENGINEERING GUARANTEES (ADR-002 & ADR-003):
   * 1. Requires `Idempotency-Key` header — safe against network retries.
   * 2. Resolves sender and recipient through the configured MONEY RAIL
   *    adapter (ADR-014 Phase 2a): PIX key, e-mail, document, or account
   *    number — the rail is provider-agnostic (simulated ledger settlement
   *    by default; PSP seams configurable per ADR-010 §1).
   * 3. Settlement runs inside `postLedgerTransaction` (via the rail), which
   *    sorts account IDs (`ORDER BY id ASC`), acquires `SELECT ... FOR UPDATE`
   *    row locks (preventing double-spend & deadlocks), and writes balanced
   *    DEBIT + CREDIT entries. The atomicity + idempotency context stays at
   *    the route level — guarantees never move under the adapter.
   */
  app.post('/api/transfers/p2p', { preHandler: [requireAuth] }, async (request, reply) => {
    const userId = request.authUser!.id;
    const body = P2PTransferInputSchema.parse(request.body);
    const idempotencyKey = request.headers['idempotency-key'] as string | undefined;
    const rail = getRailAdapter();

    const result = await executeIdempotent({
      userId,
      idempotencyKey,
      endpoint: 'POST /api/transfers/p2p',
      payload: body,
      statusCode: 201,
      handler: async (tx) => {
        // 1. Find sender's checking account for the requested currency
        //    (user context — not a rail concern).
        const [senderAccount] = await tx
          .select()
          .from(accounts)
          .where(
            and(
              eq(accounts.userId, userId),
              eq(accounts.currency, body.currency),
              eq(accounts.accountType, 'CHECKING')
            )
          )
          .limit(1);

        if (!senderAccount) {
          throw new AppError(
            'NOT_FOUND',
            `You do not have an active ${body.currency} checking account.`,
            404
          );
        }

        // 2. Resolve the recipient through the rail (PIX key / e-mail /
        //    document / account number).
        const resolution = await rail.resolveAddress({
          identifier: body.recipientIdentifier,
          currency: body.currency,
        });

        if (resolution.accountId === senderAccount.id) {
          throw new AppError(
            'SELF_TRANSFER_NOT_ALLOWED',
            'Cannot transfer funds to the same source account.',
            400
          );
        }

        // 3. Settle through the rail inside this transactional context —
        //    the simulated rail posts the atomic double-entry transfer with
        //    sorted SELECT FOR UPDATE locks (ADR-002/003 guarantees intact).
        const receipt = await rail.settle(
          {
            fromAccountId: senderAccount.id,
            to: resolution,
            amountCents: body.amountCents,
            currency: body.currency,
            description: `${body.description || 'Pix Transfer'} to ${resolution.holderName}`,
            idempotencyKey,
            metadata: {
              senderUserId: userId,
              recipientAccountId: resolution.accountId,
              recipientAccountNumber: resolution.accountNumber,
              recipientName: resolution.holderName,
            },
          },
          { tx }
        );

        if (!receipt.settled) {
          // PSP rail: async submission — the ledger effect lands when the rail
          // confirms (go-live flow; the simulated rail always settles).
          return {
            transfer: {
              transactionId: receipt.externalId,
              recipientName: resolution.holderName,
              recipientAccountNumber: resolution.accountNumber,
              currency: body.currency,
              amountCents: body.amountCents,
              description: body.description || 'Pix Transfer',
              status: receipt.status,
            },
          };
        }

        // Strip the discriminated-union flag so `ledgerReceipt` keeps its
        // exact pre-seam shape (behavior-neutral response contract).
        const { settled: _settled, ...ledgerReceipt } = receipt;

        return {
          transfer: {
            transactionId: receipt.transactionId,
            recipientName: resolution.holderName,
            recipientAccountNumber: resolution.accountNumber,
            currency: body.currency,
            amountCents: body.amountCents,
            description: receipt.description,
            createdAt: receipt.createdAt,
          },
          ledgerReceipt,
        };
      },
    });

    return reply.status(result.statusCode).send({
      ...result.body,
      idempotency: {
        key: result.idempotencyKey,
        replayed: result.replayed,
      },
    });
  });

  /**
   * POST /api/transfers/bill-payment
   * Pays a Boleto / Utility Barcode by debiting the user's checking account and crediting
   * the institutional `SYS-BILL-SETTLEMENT` counterparty account.
   */
  app.post('/api/transfers/bill-payment', { preHandler: [requireAuth] }, async (request, reply) => {
    const userId = request.authUser!.id;
    const body = BillPaymentInputSchema.parse(request.body);
    const idempotencyKey = request.headers['idempotency-key'] as string | undefined;

    const result = await executeIdempotent({
      userId,
      idempotencyKey,
      endpoint: 'POST /api/transfers/bill-payment',
      payload: body,
      statusCode: 201,
      handler: async (tx) => {
        const [senderAccount] = await tx
          .select()
          .from(accounts)
          .where(
            and(
              eq(accounts.userId, userId),
              eq(accounts.currency, body.currency),
              eq(accounts.accountType, 'CHECKING')
            )
          )
          .limit(1);

        if (!senderAccount) {
          throw new AppError('NOT_FOUND', `Active ${body.currency} checking account not found`, 404);
        }

        const settlementAccount = await getOrCreateSystemAccount(
          tx,
          'SYS-BILL-SETTLEMENT',
          body.currency
        );

        const receipt = await postLedgerTransaction(tx, {
          idempotencyKey,
          category: 'BILL_PAYMENT',
          description: `Bill Payment: ${body.billerName} (${body.barcode.slice(0, 12)}...)`,
          metadata: {
            barcode: body.barcode,
            billerName: body.billerName,
          },
          postings: [
            {
              accountId: senderAccount.id,
              direction: 'DEBIT',
              amountCents: body.amountCents,
              currency: body.currency,
            },
            {
              accountId: settlementAccount.id,
              direction: 'CREDIT',
              amountCents: body.amountCents,
              currency: body.currency,
            },
          ],
        });

        return {
          payment: {
            transactionId: receipt.transactionId,
            billerName: body.billerName,
            barcode: body.barcode,
            currency: body.currency,
            amountCents: body.amountCents,
            createdAt: receipt.createdAt,
          },
          ledgerReceipt: receipt,
        };
      },
    });

    return reply.status(result.statusCode).send({
      ...result.body,
      idempotency: {
        key: result.idempotencyKey,
        replayed: result.replayed,
      },
    });
  });
}