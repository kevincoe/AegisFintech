import type { CurrencyCode, PixKeyType } from '@aegis/shared';
import type { DbTransaction } from '../../db/index.js';
import type { LedgerReceipt } from '../ledger/post-ledger-transaction.js';

/**
 * MoneyRailAdapter — ADR-010 §1 / ADR-014 (Phase 2a).
 *
 * The instant-payment rail (PIX-style) as a provider-agnostic interface: the
 * domain core (ledger, hash chain, idempotency, reconciliation) never knows
 * WHICH rail settles. `SimulatedRail` settles internally via the ledger (the
 * current behavior); a PSP-sandbox/real adapter submits to an external rail
 * and returns async receipts (ledger effects land on confirmation). Going
 * live is configuration + contract tests, not a rewrite (ADR-010 §1).
 *
 * EXECUTION MODEL: transactional rails settle inside the CALLER's
 * transaction — the money path's atomicity + idempotency guarantees live at
 * the route level (ADR-003/005) and must not move under the adapter. PSP
 * rails ignore the context (submission is an external API call).
 */

/** A rail address: PIX key, e-mail, CPF/document, or account number. */
export interface RailAddress {
  /** Raw identifier as entered by the customer (key, e-mail, document, or account number). */
  identifier: string;
  currency: CurrencyCode;
  /** Explicit key-type hint; auto-detected from the value's shape when omitted. */
  keyType?: PixKeyType;
}

export type RailResolutionMethod = 'PIX_KEY' | 'EMAIL' | 'DOCUMENT' | 'ACCOUNT_NUMBER';

export interface RailAddressResolution {
  accountId: string;
  accountNumber: string;
  /** Display name of the account holder (sender confirmation UX). */
  holderName: string;
  userId: string | null;
  /** How the address resolved (audit + UX). */
  resolutionMethod: RailResolutionMethod;
  /** Masked document for the confirmation UX (e.g. `***.456.789-**`). */
  maskedDocument?: string;
}

export interface RailSettleRequest {
  fromAccountId: string;
  to: RailAddressResolution;
  amountCents: number;
  currency: CurrencyCode;
  description: string;
  idempotencyKey?: string;
  metadata?: Record<string, unknown>;
}

/**
 * Settlement receipt. Transactional rails settle synchronously and carry the
 * full ledger receipt; PSP rails submit to the external rail and return a
 * handle — the ledger effect lands when the rail confirms.
 */
export type RailSettleReceipt =
  | ({ settled: true } & LedgerReceipt)
  | {
      settled: false;
      externalId: string;
      status: 'SUBMITTED' | 'PENDING';
      estimatedSettlementAt?: string;
    };

export interface RailReverseRequest {
  /** Ledger transaction to reverse (transactional rails). */
  transactionId?: string;
  /** PSP payment id to reverse (PSP rails). */
  externalId?: string;
  reason: string;
  reversedByUserId?: string;
  idempotencyKey?: string;
}

export type RailReverseReceipt =
  | { settled: true; transactionId: string; description: string; createdAt: string }
  | { settled: false; externalId: string; status: string };

export interface RailSettleContext {
  /**
   * The caller's transactional context. Transactional rails post inside it;
   * PSP rails ignore it.
   */
  tx: DbTransaction;
}

export interface MoneyRailAdapter {
  readonly name: string;
  /** Resolve a rail address to a settlement target (read-only; adapter-managed storage). */
  resolveAddress(address: RailAddress): Promise<RailAddressResolution>;
  /** Settle an instant payment. */
  settle(request: RailSettleRequest, context: RailSettleContext): Promise<RailSettleReceipt>;
  /** Append-only reversal of a settled payment (ADR-005 semantics). */
  reverse(request: RailReverseRequest, context: RailSettleContext): Promise<RailReverseReceipt>;
}