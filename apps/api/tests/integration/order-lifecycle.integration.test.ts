import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { randomBytes } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { buildApp } from '../../src/app.js';
import { db, queryClient } from '../../src/db/index.js';
import { seedDatabase } from '../../src/db/seed.js';
import { accounts, complianceOverrides, tradeOrders } from '../../src/db/schema.js';
import { calculateBrokerageFee } from '../../src/domain/money/financial-math.js';
import { sweepExpiredComplianceHolds } from '../../src/modules/trading/hold-expiry.js';

/**
 * ADR-007 — Guarded Order State Machine, Finite Compliance Holds & Fee Attribution.
 *
 * Asset choice note: PETR4/ITUB4/VALE3 are exercised by the parallel
 * banking-and-market suite; this file uses WEGE3/IVVB11 exclusively so
 * deterministic price assertions never race across test files.
 */
describe('Aegis FinTech — ADR-007 Order Lifecycle & Fee Attribution', () => {
  let app: FastifyInstance;
  let traderToken = '';
  let holdToken = '';
  let traderUserId = '';

  const rand = randomBytes(4).toString('hex');
  const randDocNum = String(parseInt(rand.slice(0, 6), 16)).padStart(8, '0');

  async function expectSqlState(run: () => Promise<unknown>, sqlState: string): Promise<void> {
    try {
      await run();
    } catch (err) {
      expect((err as { code?: string }).code, `expected SQLSTATE ${sqlState}`).toBe(sqlState);
      return;
    }
    throw new Error(`Expected SQLSTATE ${sqlState}, but the operation succeeded.`);
  }

  async function brlBalance(token: string): Promise<number> {
    const res = await app.inject({
      method: 'GET',
      url: '/api/accounts/summary',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.statusCode).toBe(200);
    return res
      .json()
      .checkingAccounts.find((a: { currency: string }) => a.currency === 'BRL').balanceCents;
  }

  async function brlLocked(token: string): Promise<number> {
    const res = await app.inject({
      method: 'GET',
      url: '/api/accounts/summary',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.statusCode).toBe(200);
    return res
      .json()
      .checkingAccounts.find((a: { currency: string }) => a.currency === 'BRL').lockedBalanceCents;
  }

  beforeAll(async () => {
    await seedDatabase();
    app = await buildApp({ logger: false });
    await app.ready();

    const traderRes = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: {
        name: 'Lifecycle Trader',
        email: `lifecycle.trader.${rand}@aegis.bank`,
        documentNumber: `966${randDocNum}`,
        password: 'password123',
      },
    });
    expect(traderRes.statusCode).toBe(201);
    traderToken = traderRes.json().token;
    traderUserId = traderRes.json().user.id;

    const holdRes = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: {
        name: 'Lifecycle Hold Client',
        email: `lifecycle.hold.${rand}@aegis.bank`,
        documentNumber: `977${randDocNum}`,
        password: 'password123',
      },
    });
    expect(holdRes.statusCode).toBe(201);
    holdToken = holdRes.json().token;

    // Calibrate the hold client to CONSERVATIVE (15% concentration cap) so a large
    // ITUB4 buy trips the Gate 4 supervisory hold (same pattern as the main suite)
    const suitRes = await app.inject({
      method: 'PUT',
      url: '/api/crm/suitability',
      headers: { authorization: `Bearer ${holdToken}` },
      payload: {
        investmentObjective: 'CAPITAL_PRESERVATION',
        horizonMonths: 12,
        liquidityNeed: 'HIGH_IMMEDIATE',
        experienceLevel: 'BASIC_FIXED_INCOME',
        maxDrawdownTolerancePct: 5,
      },
    });
    expect(suitRes.statusCode).toBe(200);
  });

  afterAll(async () => {
    await app.close();
    await queryClient.end();
  });

  it('1. Gate 4 hold gets a finite deadline; the sweeper cancels expired holds and releases escrow', async () => {
    // Price-robust sizing: the dev ticker's random walk moves ITUB4, and a
    // hard-coded share count eventually becomes unaffordable against the
    // R$25,000 welcome balance (422 before the compliance gate ever runs).
    // Derive the quantity from the LIVE quote so the notional stays ~R$12,500
    // at any price: affordable (≤ R$25,000) and ~3.3× the conservative 15%
    // concentration cap, so Gate 4 trips deterministically.
    const [asset] = (await db.execute(sql`
      SELECT current_price_cents FROM assets WHERE symbol = 'ITUB4'
    `)) as unknown as Array<{ current_price_cents: number | string }>;
    const priceCents = Number(asset!.current_price_cents);
    const quantity = Math.max(1, Math.floor(1_250_000 / priceCents));

    const holdRes = await app.inject({
      method: 'POST',
      url: '/api/trading/orders',
      headers: {
        authorization: `Bearer ${holdToken}`,
        'idempotency-key': `lifecycle-hold-${rand}`,
      },
      payload: { symbol: 'ITUB4', side: 'BUY', orderType: 'MARKET', quantity },
    });
    expect(holdRes.statusCode).toBe(201);
    const heldOrder = holdRes.json().order;
    expect(heldOrder.status).toBe('PENDING_COMPLIANCE_APPROVAL');

    // ADR-007: the hold carries an explicit expiry (~COMPLIANCE_HOLD_TTL_HOURS ahead)
    const holdExpiry = new Date(heldOrder.holdExpiresAt).getTime();
    expect(holdExpiry).toBeGreaterThan(Date.now());
    expect(holdExpiry).toBeLessThan(Date.now() + 25 * 3_600_000);

    // Escrow is fully reserved while the hold is pending
    expect(await brlLocked(holdToken)).toBe(heldOrder.totalGrossCents + heldOrder.feeCents);

    // Lapse the hold, then run the sweeper
    await db.execute(sql`
      UPDATE trade_orders SET hold_expires_at = NOW() - INTERVAL '1 hour' WHERE id = ${heldOrder.id}::uuid
    `);
    const sweep = await sweepExpiredComplianceHolds();
    expect(sweep.expiredCount).toBeGreaterThanOrEqual(1);

    // Order is CANCELLED via the guarded transition, escrow fully released
    const [cancelled] = await db
      .select({ status: tradeOrders.status })
      .from(tradeOrders)
      .where(eq(tradeOrders.id, heldOrder.id))
      .limit(1);
    expect(cancelled!.status).toBe('CANCELLED');
    expect(await brlLocked(holdToken)).toBe(0);

    // The pending override was marked EXPIRED
    const [override] = await db
      .select({ status: complianceOverrides.status })
      .from(complianceOverrides)
      .where(eq(complianceOverrides.orderId, heldOrder.id))
      .limit(1);
    expect(override!.status).toBe('EXPIRED');

    // Full append-only lifecycle on record: creation + sweeper cancellation
    const history = (await db.execute(sql`
      SELECT from_status, to_status, event_source
      FROM order_status_history
      WHERE order_id = ${heldOrder.id}::uuid
      ORDER BY created_at ASC
    `)) as unknown as Array<{ from_status: string | null; to_status: string; event_source: string }>;
    expect(history.length).toBe(2);
    expect(history[0]!.from_status).toBeNull();
    expect(history[0]!.to_status).toBe('PENDING_COMPLIANCE_APPROVAL');
    expect(history[0]!.event_source).toBe('CLIENT');
    expect(history[1]!.from_status).toBe('PENDING_COMPLIANCE_APPROVAL');
    expect(history[1]!.to_status).toBe('CANCELLED');
    expect(history[1]!.event_source).toBe('HOLD_EXPIRY_SWEEPER');
  });

  it('2. Concurrent cancels: exactly one wins (409 for the loser), escrow released once', async () => {
    // Deterministic price on an asset no other suite touches
    await app.inject({
      method: 'POST',
      url: '/api/market/set-price',
      headers: { authorization: `Bearer ${traderToken}` },
      payload: { symbol: 'WEGE3', priceCents: 5240 },
    });

    const limitRes = await app.inject({
      method: 'POST',
      url: '/api/trading/orders',
      headers: {
        authorization: `Bearer ${traderToken}`,
        'idempotency-key': `lifecycle-limit-${rand}`,
      },
      payload: { symbol: 'WEGE3', side: 'BUY', orderType: 'LIMIT', quantity: 10, limitPriceCents: 4500 },
    });
    expect(limitRes.statusCode).toBe(201);
    const order = limitRes.json().order;
    expect(order.status).toBe('OPEN');
    expect(await brlLocked(traderToken)).toBe(order.totalGrossCents + order.feeCents);

    // Fire two cancels simultaneously — the state machine must admit exactly one
    const results = await Promise.all(
      [0, 1].map(() =>
        app.inject({
          method: 'POST',
          url: `/api/trading/orders/${order.id}/cancel`,
          headers: { authorization: `Bearer ${traderToken}` },
        })
      )
    );

    const statuses = results.map((r) => r.statusCode).sort();
    expect(statuses).toEqual([200, 409]);
    const loser = results.find((r) => r.statusCode === 409)!;
    expect(loser.json().error.code).toBe('INVALID_ORDER_STATE');

    // Escrow released exactly once; history shows a single OPEN -> CANCELLED transition
    expect(await brlLocked(traderToken)).toBe(0);
    const history = (await db.execute(sql`
      SELECT from_status, to_status, event_source
      FROM order_status_history
      WHERE order_id = ${order.id}::uuid
      ORDER BY created_at ASC
    `)) as unknown as Array<{ from_status: string | null; to_status: string; event_source: string }>;
    expect(history.length).toBe(2);
    expect(history[1]!.to_status).toBe('CANCELLED');
    expect(history[1]!.event_source).toBe('CLIENT');
  });

  it('3. Fee revenue is attributed to the explicit revenue account (3-leg postings)', async () => {
    // Keep the quote sane (10 shares must stay affordable against the welcome
    // balance), but NEVER assert against the pinned price: the dev ticker's
    // 2.5s random walk can overwrite the pin between this set-price call and
    // the fill. All economics below are derived from the order responses
    // themselves — the fee-attribution invariant is price-agnostic.
    await app.inject({
      method: 'POST',
      url: '/api/market/set-price',
      headers: { authorization: `Bearer ${traderToken}` },
      payload: { symbol: 'IVVB11', priceCents: 34200 },
    });

    const balanceBefore = await brlBalance(traderToken);

    const buyRes = await app.inject({
      method: 'POST',
      url: '/api/trading/orders',
      headers: {
        authorization: `Bearer ${traderToken}`,
        'idempotency-key': `lifecycle-fee-buy-${rand}`,
      },
      payload: { symbol: 'IVVB11', side: 'BUY', orderType: 'MARKET', quantity: 10 },
    });
    expect(buyRes.statusCode).toBe(201);
    const buyOrder = buyRes.json().order;
    expect(buyOrder.status).toBe('FILLED');
    const buyGross = buyOrder.totalGrossCents as number;
    const buyFee = calculateBrokerageFee(buyGross);
    expect(buyOrder.feeCents).toBe(buyFee);

    const sellRes = await app.inject({
      method: 'POST',
      url: '/api/trading/orders',
      headers: {
        authorization: `Bearer ${traderToken}`,
        'idempotency-key': `lifecycle-fee-sell-${rand}`,
      },
      payload: { symbol: 'IVVB11', side: 'SELL', orderType: 'MARKET', quantity: 10 },
    });
    expect(sellRes.statusCode).toBe(201);
    const sellOrder = sellRes.json().order;
    expect(sellOrder.status).toBe('FILLED');
    const sellGross = sellOrder.totalGrossCents as number;
    const sellFee = calculateBrokerageFee(sellGross);
    expect(sellOrder.feeCents).toBe(sellFee);

    // User economics: -gross1-fee1 on the buy, +gross2-fee2 on the sell =>
    // net (gross2 - gross1) - (fee1 + fee2). The two fills need NOT share a
    // price (the ticker can move between them) — the FEES are the invariant.
    const balanceAfter = await brlBalance(traderToken);
    expect(balanceAfter).toBe(balanceBefore + (sellGross - buyGross) - buyFee - sellFee);

    // Ledger evidence: both transactions carry an explicit CREDIT leg to the
    // revenue account summing to exactly the fees charged (3-leg postings).
    // (The fees account is created lazily by the first settlement — query now.)
    const [feesAccount] = await db
      .select({ id: accounts.id })
      .from(accounts)
      .where(eq(accounts.accountNumber, 'SYS-FEES-REVENUE-BRL'))
      .limit(1);
    expect(feesAccount).toBeDefined();

    const feeLegs = (await db.execute(sql`
      SELECT COALESCE(SUM(amount_cents), 0)::bigint AS fee_total
      FROM ledger_entries
      WHERE transaction_id IN (${buyOrder.ledgerTransactionId}::uuid, ${sellOrder.ledgerTransactionId}::uuid)
        AND account_id = ${feesAccount!.id}::uuid
        AND direction = 'CREDIT'
    `)) as unknown as Array<{ fee_total: number | string }>;
    expect(Number(feeLegs[0]!.fee_total)).toBe(buyFee + sellFee);

    // Each trade booked exactly 3 legs (user, clearing, fees)
    const legCounts = (await db.execute(sql`
      SELECT transaction_id, count(*)::int AS legs
      FROM ledger_entries
      WHERE transaction_id IN (${buyOrder.ledgerTransactionId}::uuid, ${sellOrder.ledgerTransactionId}::uuid)
      GROUP BY transaction_id
    `)) as unknown as Array<{ transaction_id: string; legs: number }>;
    expect(legCounts.length).toBe(2);
    for (const row of legCounts) {
      expect(row.legs).toBe(3);
    }
  });

  it('4. Limit fills through the matching engine record a SYSTEM_TICKER transition', async () => {
    await app.inject({
      method: 'POST',
      url: '/api/market/set-price',
      headers: { authorization: `Bearer ${traderToken}` },
      payload: { symbol: 'WEGE3', priceCents: 5240 },
    });

    const limitRes = await app.inject({
      method: 'POST',
      url: '/api/trading/orders',
      headers: {
        authorization: `Bearer ${traderToken}`,
        'idempotency-key': `lifecycle-fill-${rand}`,
      },
      payload: { symbol: 'WEGE3', side: 'BUY', orderType: 'LIMIT', quantity: 5, limitPriceCents: 5000 },
    });
    expect(limitRes.statusCode).toBe(201);
    const order = limitRes.json().order;
    expect(order.status).toBe('OPEN');

    // Cross the limit: market drops to R$ 49,00 <= R$ 50,00
    const priceRes = await app.inject({
      method: 'POST',
      url: '/api/market/set-price',
      headers: { authorization: `Bearer ${traderToken}` },
      payload: { symbol: 'WEGE3', priceCents: 4900 },
    });
    expect(priceRes.statusCode).toBe(200);
    expect(priceRes.json().filledOrdersCount).toBeGreaterThanOrEqual(1);

    const [filled] = await db
      .select({ status: tradeOrders.status, executedPriceCents: tradeOrders.executedPriceCents })
      .from(tradeOrders)
      .where(eq(tradeOrders.id, order.id))
      .limit(1);
    expect(filled!.status).toBe('FILLED');
    expect(filled!.executedPriceCents).toBe(4900);

    const history = (await db.execute(sql`
      SELECT from_status, to_status, event_source
      FROM order_status_history
      WHERE order_id = ${order.id}::uuid
      ORDER BY created_at ASC
    `)) as unknown as Array<{ from_status: string | null; to_status: string; event_source: string }>;
    expect(history.length).toBe(2);
    expect(history[1]!.from_status).toBe('OPEN');
    expect(history[1]!.to_status).toBe('FILLED');
    expect(history[1]!.event_source).toBe('SYSTEM_TICKER');

    // Escrow fully consumed/released after settlement
    expect(await brlLocked(traderToken)).toBe(0);
  });

  it('5. Order status history is append-only (23514 on UPDATE/DELETE)', async () => {
    await expectSqlState(
      () => db.execute(sql`UPDATE order_status_history SET to_status = 'HACKED' WHERE from_status IS NULL`),
      '23514'
    );
    await expectSqlState(
      () => db.execute(sql`DELETE FROM order_status_history WHERE event_source = 'CLIENT'`),
      '23514'
    );
  });

  it('6. Global zero-sum invariant still holds after every lifecycle probe', async () => {
    const rows = (await db.execute(sql`
      SELECT
        currency,
        SUM(CASE WHEN direction = 'DEBIT' THEN amount_cents ELSE 0 END)::bigint AS total_debits,
        SUM(CASE WHEN direction = 'CREDIT' THEN amount_cents ELSE 0 END)::bigint AS total_credits
      FROM ledger_entries
      GROUP BY currency
    `)) as unknown as Array<{ currency: string; total_debits: string; total_credits: string }>;

    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(row.total_debits).toBe(row.total_credits);
    }
  });
});