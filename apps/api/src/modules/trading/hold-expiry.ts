import { and, eq, sql } from 'drizzle-orm';
import type { CurrencyCode } from '@aegis/shared';
import { db } from '../../db/index.js';
import { accounts, complianceOverrides, portfolios, tradeOrders } from '../../db/schema.js';
import { transitionOrder } from './order-state-machine.js';

/**
 * ADR-007 — Compliance Hold Expiry Sweeper.
 *
 * SOTA authorization/hold designs never let a reservation live forever: card
 * authorizations expire (`capture_before` deadlines) and platforms run scheduled
 * jobs to release lapsed holds. The same rule applies to Gate 4 concentration
 * holds: an order sitting in PENDING_COMPLIANCE_APPROVAL with escrow locked
 * beyond `hold_expires_at` is cancelled automatically, its cash/share escrow is
 * released, the pending override is marked EXPIRED, and the whole lifecycle is
 * recorded in the append-only order status history (source: HOLD_EXPIRY_SWEEPER).
 *
 * Each hold is settled in its own ACID transaction — one bad hold never blocks
 * the rest of the sweep — and every cancel goes through the guarded state
 * machine, so a supervisory decision racing the sweeper can never double-release
 * escrow.
 */
export interface HoldSweepSummary {
  expiredCount: number;
}

export async function sweepExpiredComplianceHolds(): Promise<HoldSweepSummary> {
  const staleOrders = (await db.execute(sql`
    SELECT id
    FROM trade_orders
    WHERE status = 'PENDING_COMPLIANCE_APPROVAL'
      AND hold_expires_at IS NOT NULL
      AND hold_expires_at <= NOW()
    ORDER BY created_at ASC
  `)) as unknown as Array<{ id: string }>;

  let expiredCount = 0;

  for (const stale of staleOrders) {
    await db.transaction(async (tx) => {
      const [order] = await tx
        .select()
        .from(tradeOrders)
        .where(eq(tradeOrders.id, stale.id))
        .limit(1);

      // A supervisory decision may have raced the sweep — only expire true holds
      if (!order || order.status !== 'PENDING_COMPLIANCE_APPROVAL') {
        return;
      }

      const currency = order.currency as CurrencyCode;

      if (order.side === 'BUY') {
        const [userChecking] = await tx
          .select()
          .from(accounts)
          .where(
            and(
              eq(accounts.userId, order.userId),
              eq(accounts.currency, currency),
              eq(accounts.accountType, 'CHECKING')
            )
          )
          .limit(1);

        if (userChecking) {
          const reservedCents = order.totalGrossCents + order.feeCents;
          await tx.execute(sql`
            UPDATE accounts
            SET locked_balance_cents = GREATEST(0, locked_balance_cents - ${reservedCents})
            WHERE id = ${userChecking.id}::uuid
          `);
        }
      } else {
        await tx.execute(sql`
          UPDATE portfolios
          SET locked_quantity = GREATEST(0, locked_quantity - ${order.quantity})
          WHERE user_id = ${order.userId}::uuid
            AND symbol = ${order.symbol}
        `);
      }

      await transitionOrder(tx, {
        orderId: order.id,
        fromStatuses: ['PENDING_COMPLIANCE_APPROVAL'],
        toStatus: 'CANCELLED',
        eventSource: 'HOLD_EXPIRY_SWEEPER',
        triggeredByUserId: null,
        reason:
          'Compliance hold expired without a supervisory decision — escrow released automatically.',
      });

      await tx
        .update(complianceOverrides)
        .set({
          status: 'EXPIRED',
          reviewerRationale: 'Hold expired — order auto-cancelled by the expiry sweeper.',
          reviewedAt: new Date(),
        })
        .where(
          and(eq(complianceOverrides.orderId, order.id), eq(complianceOverrides.status, 'PENDING'))
        );

      expiredCount++;
    });
  }

  return { expiredCount };
}