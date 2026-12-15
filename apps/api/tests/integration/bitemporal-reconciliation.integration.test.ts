import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { randomBytes } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { buildApp } from '../../src/app.js';
import { db, queryClient } from '../../src/db/index.js';
import { accounts, users } from '../../src/db/schema.js';
import { postLedgerTransaction } from '../../src/domain/ledger/post-ledger-transaction.js';
import { balanceAsOf } from '../../src/domain/ledger/balance-as-of.js';
import { runReconciliation } from '../../src/domain/reconciliation/reconcile.js';

/**
 * ADR-006 — Bi-Temporal Ledger & Reconciliation as a Separate Concern.
 *
 * Proves: (1) every posting carries two time axes (effective_at / recorded_at),
 * (2) point-in-time balances fold correctly from immutable history, (3) the
 * statement endpoint answers as-of queries, and (4) the reconciliation worker
 * detects, records, and resolves materialized-balance drift.
 */
describe('Aegis FinTech — ADR-006 Bitemporal Ledger & Reconciliation', () => {
  let app: FastifyInstance;
  let token = '';
  let userId = '';
  let userBrlAccountId = '';
  let treasuryBrlAccountId = '';
  let balanceBeforeFixture = 0;

  const rand = randomBytes(4).toString('hex');
  const randDocNum = String(parseInt(rand.slice(0, 6), 16)).padStart(8, '0');

  beforeAll(async () => {
    app = await buildApp({ logger: false });
    await app.ready();

    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: {
        name: 'Reconciliation Auditor',
        email: `recon.auditor.${rand}@aegis.bank`,
        documentNumber: `955${randDocNum}`,
        password: 'password123',
      },
    });
    expect(res.statusCode).toBe(201);
    token = res.json().token;
    userId = res.json().user.id;
    // ADR-011: the ops surface is role-gated — promote this fixture user to
    // the staff ops role (the legacy auth path reads users.role per request).
    await db.update(users).set({ role: 'ops' }).where(eq(users.id, userId));

    const [userBrl] = await db
      .select()
      .from(accounts)
      .where(
        and(eq(accounts.userId, userId), eq(accounts.currency, 'BRL'), eq(accounts.accountType, 'CHECKING'))
      )
      .limit(1);
    userBrlAccountId = userBrl!.id;

    const [treasury] = await db
      .select()
      .from(accounts)
      .where(eq(accounts.accountNumber, 'SYS-TREASURY-BRL'))
      .limit(1);
    treasuryBrlAccountId = treasury!.id;

    // Self-healing baseline: if a previously aborted run left materialized drift
    // (or the dev DB was mutated out-of-band), restore every account's materialized
    // balance to the fold of its immutable entries — the ledger is the source of
    // truth (ADR-006) — then resolve any pre-existing OPEN breaks so the suite is
    // repeatable across runs.
    await db.execute(sql`
      UPDATE accounts a
      SET balance_cents = COALESCE((
        SELECT SUM(CASE WHEN e.direction = 'CREDIT' THEN e.amount_cents ELSE -e.amount_cents END)
        FROM ledger_entries e
        WHERE e.account_id = a.id
      ), 0)
      WHERE a.balance_cents <> COALESCE((
        SELECT SUM(CASE WHEN e.direction = 'CREDIT' THEN e.amount_cents ELSE -e.amount_cents END)
        FROM ledger_entries e
        WHERE e.account_id = a.id
      ), 0)
    `);
    await db.execute(sql`
      UPDATE reconciliation_breaks
      SET status = 'RESOLVED', resolved_at = NOW(), resolution_note = 'Resolved by test-suite baseline cleanup'
      WHERE status = 'OPEN'
    `);
  });

  afterAll(async () => {
    await app.close();
    await queryClient.end();
  });

  it('1. Clean baseline: reconciliation folds match materialized balances (0 open breaks)', async () => {
    const summary = await runReconciliation();
    expect(summary.accountsChecked).toBeGreaterThan(0);
    expect(summary.openBreaksTotal).toBe(0);
  });

  it('2. Every posting carries two time axes (effective_at / recorded_at)', async () => {
    const threeDaysAgo = new Date(Date.now() - 3 * 24 * 3_600_000);

    const summaryRes = await app.inject({
      method: 'GET',
      url: '/api/accounts/summary',
      headers: { authorization: `Bearer ${token}` },
    });
    balanceBeforeFixture = summaryRes
      .json()
      .checkingAccounts.find((a: { currency: string }) => a.currency === 'BRL').balanceCents;

    const receipt = await db.transaction((tx) =>
      postLedgerTransaction(tx, {
        category: 'TRANSFER',
        description: 'Backdated fixture for ADR-006 bitemporal tests',
        effectiveAt: threeDaysAgo,
        postings: [
          {
            accountId: treasuryBrlAccountId,
            direction: 'DEBIT',
            amountCents: 50_000,
            currency: 'BRL',
          },
          {
            accountId: userBrlAccountId,
            direction: 'CREDIT',
            amountCents: 50_000,
            currency: 'BRL',
          },
        ],
      })
    );

    const [row] = (await db.execute(sql`
      SELECT effective_at, recorded_at FROM ledger_transactions WHERE id = ${receipt.transactionId}::uuid
    `)) as unknown as Array<{ effective_at: unknown; recorded_at: unknown }>;

    // Effective date is the backdated value date; recorded date is "now" (knowledge time).
    // Raw db.execute may hand back timestamps as strings — normalize via Date.
    const effectiveAt = new Date(row!.effective_at as string | number | Date);
    const recordedAt = new Date(row!.recorded_at as string | number | Date);

    expect(Math.abs(effectiveAt.getTime() - threeDaysAgo.getTime())).toBeLessThan(2_000);
    expect(Date.now() - recordedAt.getTime()).toBeLessThan(60_000);
    expect(recordedAt.getTime()).toBeGreaterThan(effectiveAt.getTime());

    // The materialized balance reflects the fixture immediately (projection stays in sync)
    const afterRes = await app.inject({
      method: 'GET',
      url: '/api/accounts/summary',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(
      afterRes
        .json()
        .checkingAccounts.find((a: { currency: string }) => a.currency === 'BRL').balanceCents
    ).toBe(balanceBeforeFixture + 50_000);
  });

  it('3. Point-in-time balance folds from immutable history (as-of query)', async () => {
    // Timeline: fixture effective 3 days ago; welcome bonus effective now (today).
    const fourDaysAgo = new Date(Date.now() - 4 * 24 * 3_600_000);
    const twoDaysAgo = new Date(Date.now() - 2 * 24 * 3_600_000);

    // Before everything existed → empty fold
    expect(await balanceAsOf(db, userBrlAccountId, fourDaysAgo)).toBe(0);

    // Between the two effective dates → ONLY the fixture is economically effective
    expect(await balanceAsOf(db, userBrlAccountId, twoDaysAgo)).toBe(50_000);

    // From now on → everything; and the fold matches the materialized balance
    const current = await balanceAsOf(db, userBrlAccountId, new Date());
    const [materialized] = await db
      .select({ balanceCents: accounts.balanceCents })
      .from(accounts)
      .where(eq(accounts.id, userBrlAccountId))
      .limit(1);
    expect(current).toBe(materialized!.balanceCents);
    expect(current).toBe(balanceBeforeFixture + 50_000);
  });

  it('4. Statement endpoint answers as-of queries via ?asOf=', async () => {
    const fourDaysAgo = new Date(Date.now() - 4 * 24 * 3_600_000);

    const asOfRes = await app.inject({
      method: 'GET',
      url: `/api/accounts/statement?asOf=${encodeURIComponent(fourDaysAgo.toISOString())}`,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(asOfRes.statusCode).toBe(200);
    const asOfBody = asOfRes.json();
    expect(asOfBody.asOf).toBeTruthy();
    // The fixture (effective 3 days ago) and the welcome bonus (effective now)
    // are both AFTER the as-of cut — neither may appear in the historical view
    expect(
      asOfBody.transactions.some((t: { description: string }) =>
        t.description.includes('ADR-006 bitemporal tests')
      )
    ).toBe(false);

    const currentRes = await app.inject({
      method: 'GET',
      url: '/api/accounts/statement',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(currentRes.statusCode).toBe(200);
    const currentBody = currentRes.json();
    expect(currentBody.asOf).toBeNull();
    expect(
      currentBody.transactions.some((t: { description: string }) =>
        t.description.includes('ADR-006 bitemporal tests')
      )
    ).toBe(true);
    // Bi-temporal fields are surfaced for the Engineering X-Ray inspector
    expect(currentBody.transactions[0]).toHaveProperty('effectiveAt');
    expect(currentBody.transactions[0]).toHaveProperty('recordedAt');
  });

  it('5. Reconciliation detects, records, and resolves materialized-balance drift', async () => {
    // Simulate a drift: someone bypasses the ledger and mutates the materialized column
    await db.execute(sql`
      UPDATE accounts SET balance_cents = balance_cents + 77_777 WHERE id = ${userBrlAccountId}::uuid
    `);

    try {
      const driftRun = await runReconciliation();
      expect(driftRun.breaksOpened).toBeGreaterThanOrEqual(1);

      const [openBreak] = (await db.execute(sql`
        SELECT id, check_type, expected_balance_cents, folded_balance_cents, delta_cents
        FROM reconciliation_breaks
        WHERE account_id = ${userBrlAccountId}::uuid AND check_type = 'MATERIALIZED_DRIFT' AND status = 'OPEN'
      `)) as unknown as Array<{
        id: string;
        check_type: string;
        expected_balance_cents: number | string;
        folded_balance_cents: number | string;
        delta_cents: number | string;
      }>;

      expect(openBreak).toBeDefined();
      expect(openBreak!.check_type).toBe('MATERIALIZED_DRIFT');
      // postgres.js returns BIGINT columns as strings — compare numerically
      expect(Number(openBreak!.delta_cents)).toBe(77_777);
      expect(Number(openBreak!.expected_balance_cents)).toBe(
        Number(openBreak!.folded_balance_cents) + 77_777
      );

      // Resolve through the ops API with an auditable note
      const resolveRes = await app.inject({
        method: 'POST',
        url: `/api/ops/reconciliation/breaks/${openBreak!.id}/resolve`,
        headers: { authorization: `Bearer ${token}` },
        payload: { note: 'Drift corrected by re-aligned materialized balance (test).' },
      });
      expect(resolveRes.statusCode).toBe(200);
      expect(resolveRes.json().break.status).toBe('RESOLVED');

      // Re-resolving is a 409 CONFLICT (breaks have a strict lifecycle)
      const secondResolveRes = await app.inject({
        method: 'POST',
        url: `/api/ops/reconciliation/breaks/${openBreak!.id}/resolve`,
        headers: { authorization: `Bearer ${token}` },
        payload: { note: 'Should be rejected — already resolved.' },
      });
      expect(secondResolveRes.statusCode).toBe(409);
    } finally {
      // ALWAYS restore the materialized column — an aborted run must not leave
      // persistent drift behind in the shared dev database.
      await db.execute(sql`
        UPDATE accounts SET balance_cents = balance_cents - 77_777 WHERE id = ${userBrlAccountId}::uuid
      `);
    }

    // Re-run after restoration: fold matches again, no new open breaks
    const healedRun = await runReconciliation();
    expect(healedRun.breaksOpened).toBe(0);
    const [stillOpen] = (await db.execute(sql`
      SELECT count(*)::int AS count FROM reconciliation_breaks
      WHERE account_id = ${userBrlAccountId}::uuid AND status = 'OPEN'
    `)) as unknown as Array<{ count: number }>;
    expect(stillOpen!.count).toBe(0);
  });

  it('6. The global closed-loop zero-sum tripwire stays silent (append-only makes it unreachable)', async () => {
    const summary = await runReconciliation();
    expect(summary.openBreaksTotal).toBe(0);

    const [globalBreaks] = (await db.execute(sql`
      SELECT count(*)::int AS count FROM reconciliation_breaks WHERE check_type = 'GLOBAL_ZERO_SUM'
    `)) as unknown as Array<{ count: number }>;
    expect(globalBreaks!.count).toBe(0);
  });

  it('7. The ops break register is queryable and status-filterable', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/ops/reconciliation/breaks?status=RESOLVED',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(Array.isArray(body.breaks)).toBe(true);
    // Every row in the filtered register honors the filter and carries audit fields
    for (const b of body.breaks) {
      expect(b.status).toBe('RESOLVED');
      expect(b).toHaveProperty('checkType');
      expect(b).toHaveProperty('deltaCents');
      expect(b).toHaveProperty('createdAt');
    }
  });
});