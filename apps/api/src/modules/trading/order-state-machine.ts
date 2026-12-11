import { and, eq, sql } from 'drizzle-orm';
import type { DbTransaction } from '../../db/index.js';
import { orderStatusHistory, tradeOrders } from '../../db/schema.js';
import { AppError } from '../../core/errors.js';

/**
 * ADR-007 — Guarded Order State Machine.
 *
 * SOTA payment/exchange designs (Payments Mastery state-machine patterns,
 * Slash-style lifecycle workflows) converge on three rules this module enforces:
 *
 *  1. **Every transition has a guard.** State changes are applied as conditional
 *     updates (`UPDATE ... WHERE status = <expected>`) under a row lock, so two
 *     concurrent writers can never both win — the loser gets a 409 instead of a
 *     silently overwritten status.
 *  2. **Terminal states have no outgoing transitions.** `fromStatuses` encodes
 *     the lifecycle table: FILLED and CANCELLED are terminal (no legal path out).
 *  3. **Every transition writes history in the same ACID transaction.** The
 *     append-only `order_status_history` table is the audit trail: when a client
 *     disputes a trade months later, "it's FILLED" is not enough — the path it
 *     took, who triggered it, and why is on record.
 */
export type OrderEventSource =
  | 'CLIENT'
  | 'SYSTEM_TICKER'
  | 'COMPLIANCE_OFFICER'
  | 'HOLD_EXPIRY_SWEEPER'
  | 'SEED';

export interface AppendOrderHistoryParams {
  orderId: string;
  fromStatus: string | null; // NULL = order creation
  toStatus: string;
  eventSource: OrderEventSource;
  triggeredByUserId?: string | null;
  reason?: string | null;
}

export async function appendOrderStatusHistory(
  tx: DbTransaction,
  params: AppendOrderHistoryParams
): Promise<void> {
  await tx.insert(orderStatusHistory).values({
    orderId: params.orderId,
    fromStatus: params.fromStatus,
    toStatus: params.toStatus,
    eventSource: params.eventSource,
    triggeredByUserId: params.triggeredByUserId ?? null,
    reason: params.reason ?? null,
  });
}

export interface TransitionOrderParams {
  orderId: string;
  /** Legal current states for this transition (the lifecycle guard). */
  fromStatuses: readonly string[];
  toStatus: string;
  /** Column updates applied together with the status change (executedAt, etc.). */
  patch?: Partial<typeof tradeOrders.$inferInsert>;
  eventSource: OrderEventSource;
  triggeredByUserId?: string | null;
  reason?: string;
}

export interface TransitionOrderResult {
  order: typeof tradeOrders.$inferSelect;
  fromStatus: string;
}

/**
 * Applies a guarded state transition to a trade order:
 *   SELECT ... FOR UPDATE (serialize concurrent transitions)
 *   → guard current status ∈ fromStatuses (else 409 INVALID_ORDER_STATE)
 *   → conditional UPDATE ... WHERE status = <current> RETURNING (double safety)
 *   → append-only history row in the same transaction.
 */
export async function transitionOrder(
  tx: DbTransaction,
  params: TransitionOrderParams
): Promise<TransitionOrderResult> {
  const [locked] = (await tx.execute(sql`
    SELECT status FROM trade_orders WHERE id = ${params.orderId}::uuid FOR UPDATE
  `)) as unknown as Array<{ status: string }>;

  if (!locked) {
    throw new AppError('NOT_FOUND', `Trade order ${params.orderId} not found.`, 404);
  }

  if (!params.fromStatuses.includes(locked.status)) {
    throw new AppError(
      'INVALID_ORDER_STATE',
      `Order ${params.orderId} cannot move from "${locked.status}" to "${params.toStatus}" — a concurrent writer already changed its state.`,
      409
    );
  }

  // The status change is ALWAYS part of the guarded update — the conditional
  // `WHERE status = <current>` is what makes concurrent writers lose cleanly.
  const [updated] = await tx
    .update(tradeOrders)
    .set({ ...(params.patch ?? {}), status: params.toStatus })
    .where(and(eq(tradeOrders.id, params.orderId), eq(tradeOrders.status, locked.status)))
    .returning();

  if (!updated) {
    throw new AppError(
      'INVALID_ORDER_STATE',
      `Order ${params.orderId} state changed concurrently — transition to "${params.toStatus}" lost the race.`,
      409
    );
  }

  await appendOrderStatusHistory(tx, {
    orderId: params.orderId,
    fromStatus: locked.status,
    toStatus: params.toStatus,
    eventSource: params.eventSource,
    triggeredByUserId: params.triggeredByUserId ?? null,
    reason: params.reason ?? null,
  });

  return { order: updated, fromStatus: locked.status };
}