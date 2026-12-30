import { and, eq, or } from 'drizzle-orm';
import { db, type DbTransaction } from '../../db/index.js';
import { accounts, pixKeys, users } from '../../db/schema.js';
import { AppError } from '../../core/errors.js';
import { postLedgerTransaction } from '../ledger/post-ledger-transaction.js';
import { reverseLedgerTransaction } from '../ledger/reverse-ledger-transaction.js';
import { detectPixKeyType, maskCpf, validatePixKey } from './pix-keys.js';
import type {
  MoneyRailAdapter,
  RailAddress,
  RailAddressResolution,
  RailReverseReceipt,
  RailReverseRequest,
  RailSettleContext,
  RailSettleReceipt,
  RailSettleRequest,
} from './adapter.js';

/**
 * SimulatedRail — ADR-010 §1 / ADR-014 (Phase 2a).
 *
 * The default money rail: instant-payment settlement INSIDE the ledger (the
 * current behavior, extracted verbatim from the p2p transfer route). This is
 * the "simulated rail (internal ledger settlement)" the ADR names — the
 * provider-agnostic domain core settles here; a PSP adapter (psp-sandbox-rail)
 * plugs in beside it via configuration, not code changes.
 *
 * Resolution precedence (BACEN addressing first):
 *   1. PIX key (active, globally unique per value) — bound account or the
 *      holder's default CHECKING account in the requested currency
 *   2. Legacy identifiers: e-mail or document number
 *   3. Account number
 *
 * NOT_FOUND messages match the pre-seam route behavior exactly (the existing
 * suite asserts them).
 */
export class SimulatedRail implements MoneyRailAdapter {
  readonly name = 'simulated-ledger';

  async resolveAddress(address: RailAddress): Promise<RailAddressResolution> {
    const identifier = address.identifier.trim();
    const lowered = identifier.toLowerCase();
    const notFound = (): AppError =>
      new AppError(
        'NOT_FOUND',
        `Recipient "${address.identifier}" not found with an active ${address.currency} account.`,
        404
      );

    // 1. PIX key — try the explicit hint, else auto-detect the shape.
    const keyType = address.keyType ?? detectPixKeyType(identifier);
    if (keyType !== null) {
      const validated = validatePixKey(keyType, identifier);
      if (validated.valid && validated.normalized !== undefined) {
        const [key] = await db
          .select()
          .from(pixKeys)
          .where(and(eq(pixKeys.keyValue, validated.normalized), eq(pixKeys.status, 'ACTIVE')))
          .limit(1);

        if (key !== undefined) {
          const accountWhere =
            key.accountId !== null
              ? and(
                  eq(accounts.id, key.accountId),
                  eq(accounts.currency, address.currency),
                  eq(accounts.accountType, 'CHECKING')
                )
              : and(
                  eq(accounts.userId, key.userId),
                  eq(accounts.currency, address.currency),
                  eq(accounts.accountType, 'CHECKING')
                );
          const [target] = await db.select().from(accounts).where(accountWhere).limit(1);

          if (target !== undefined) {
            const [holder] =
              target.userId !== null
                ? await db.select().from(users).where(eq(users.id, target.userId)).limit(1)
                : [];
            return {
              accountId: target.id,
              accountNumber: target.accountNumber,
              holderName: holder?.name ?? 'Account holder',
              userId: target.userId,
              resolutionMethod: 'PIX_KEY',
              maskedDocument:
                holder?.documentNumber !== null && holder?.documentNumber !== undefined
                  ? maskCpf(holder.documentNumber)
                  : undefined,
            };
          }

          // The key exists, but the holder has no CHECKING account in this
          // currency — a distinct, actionable message (do NOT fall through to
          // legacy identifiers: this identifier IS a registered key).
          throw new AppError(
            'NOT_FOUND',
            `Recipient "${address.identifier}" resolved a PIX key but has no active ${address.currency} account.`,
            404
          );
        }
      }
      // Invalid value or unknown key: fall through — the identifier may still
      // be a legacy e-mail/document/account-number (forgiving resolution).
    }

    // 2. Legacy: e-mail or document number (pre-seam p2p behavior).
    const [matchedUser] = await db
      .select()
      .from(users)
      .where(or(eq(users.email, lowered), eq(users.documentNumber, identifier)))
      .limit(1);

    if (matchedUser !== undefined) {
      const [acc] = await db
        .select()
        .from(accounts)
        .where(
          and(
            eq(accounts.userId, matchedUser.id),
            eq(accounts.currency, address.currency),
            eq(accounts.accountType, 'CHECKING')
          )
        )
        .limit(1);

      if (acc === undefined) throw notFound();

      return {
        accountId: acc.id,
        accountNumber: acc.accountNumber,
        holderName: matchedUser.name,
        userId: matchedUser.id,
        resolutionMethod: matchedUser.email === lowered ? 'EMAIL' : 'DOCUMENT',
        maskedDocument:
          matchedUser.documentNumber !== null && matchedUser.documentNumber !== undefined
            ? maskCpf(matchedUser.documentNumber)
            : undefined,
      };
    }

    // 3. Account number (e.g. "1002-1").
    const [acc] = await db
      .select()
      .from(accounts)
      .where(
        and(
          eq(accounts.accountNumber, identifier),
          eq(accounts.currency, address.currency),
          eq(accounts.accountType, 'CHECKING')
        )
      )
      .limit(1);

    if (acc !== undefined) {
      const [holder] =
        acc.userId !== null ? await db.select().from(users).where(eq(users.id, acc.userId)).limit(1) : [];
      return {
        accountId: acc.id,
        accountNumber: acc.accountNumber,
        holderName: holder?.name ?? 'Account holder',
        userId: acc.userId,
        resolutionMethod: 'ACCOUNT_NUMBER',
        maskedDocument:
          holder?.documentNumber !== null && holder?.documentNumber !== undefined
            ? maskCpf(holder.documentNumber)
            : undefined,
      };
    }

    throw notFound();
  }

  async settle(request: RailSettleRequest, context: RailSettleContext): Promise<RailSettleReceipt> {
    const receipt = await postLedgerTransaction(context.tx, {
      idempotencyKey: request.idempotencyKey,
      category: 'TRANSFER',
      description: request.description,
      metadata: request.metadata,
      postings: [
        {
          accountId: request.fromAccountId,
          direction: 'DEBIT',
          amountCents: request.amountCents,
          currency: request.currency,
        },
        {
          accountId: request.to.accountId,
          direction: 'CREDIT',
          amountCents: request.amountCents,
          currency: request.currency,
        },
      ],
    });

    return { settled: true, ...receipt };
  }

  async reverse(
    request: RailReverseRequest,
    context: RailSettleContext
  ): Promise<RailReverseReceipt> {
    if (request.transactionId === undefined) {
      throw new AppError(
        'VALIDATION_ERROR',
        'Simulated-rail reversal requires the ledger transactionId.',
        400
      );
    }

    const receipt = await reverseLedgerTransaction(context.tx, {
      originalTransactionId: request.transactionId,
      reason: request.reason,
      reversedByUserId: request.reversedByUserId,
      idempotencyKey: request.idempotencyKey,
    });

    return {
      settled: true,
      transactionId: receipt.transactionId,
      description: receipt.description,
      createdAt: receipt.createdAt,
    };
  }
}