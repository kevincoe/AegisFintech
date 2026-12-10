import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { randomBytes } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { buildApp } from '../../src/app.js';
import { db, queryClient } from '../../src/db/index.js';
import { seedDatabase } from '../../src/db/seed.js';
import { accounts } from '../../src/db/schema.js';
import { postLedgerTransaction } from '../../src/domain/ledger/post-ledger-transaction.js';
import { reverseLedgerTransaction } from '../../src/domain/ledger/reverse-ledger-transaction.js';
import { purgeExpiredIdempotencyRecords } from '../../src/core/retention.js';

/**
 * ADR-005 — Storage-Layer Ledger Invariants & Append-Only Reversals.
 *
 * Every negative probe asserts the EXACT PostgreSQL SQLSTATE returned when a
 * bad write is rejected ("prove every invariant with negative tests"), and the
 * reversal flow proves that corrections restore balances without ever editing
 * history. All raw-SQL probes run inside transactions that roll back, so the
 * global zero-sum invariant is preserved for the whole suite.
 */
describe('Aegis FinTech — ADR-005 Storage-Layer Invariants & Reversals', () => {
  let app: FastifyInstance;
  let ownerToken = '';
  let ownerUserId = '';
  let outsiderToken = '';
  let ownerBrlAccountId = '';
  let treasuryBrlAccountId = '';
  let fixtureTransactionId = '';
  let ownerBalanceBeforeFixture = 0;

  // Unique per run — no collision with the parallel banking-and-market suite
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

  beforeAll(async () => {
    await seedDatabase();
    app = await buildApp({ logger: false });
    await app.ready();

    const ownerRes = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: {
        name: 'Storage Invariant Owner',
        email: `owner.invariants.${rand}@aegis.bank`,
        documentNumber: `933${randDocNum}`,
        password: 'password123',
      },
    });
    expect(ownerRes.statusCode).toBe(201);
    ownerToken = ownerRes.json().token;
    ownerUserId = ownerRes.json().user.id;

    const outsiderRes = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: {
        name: 'Storage Invariant Outsider',
        email: `outsider.invariants.${rand}@aegis.bank`,
        documentNumber: `944${randDocNum}`,
        password: 'password123',
      },
    });
    expect(outsiderRes.statusCode).toBe(201);
    outsiderToken = outsiderRes.json().token;

    const [ownerBrl] = await db
      .select()
      .from(accounts)
      .where(
        and(
          eq(accounts.userId, ownerUserId),
          eq(accounts.currency, 'BRL'),
          eq(accounts.accountType, 'CHECKING')
        )
      )
      .limit(1);
    ownerBrlAccountId = ownerBrl!.id;

    const [treasury] = await db
      .select()
      .from(accounts)
      .where(eq(accounts.accountNumber, 'SYS-TREASURY-BRL'))
      .limit(1);
    treasuryBrlAccountId = treasury!.id;
  });

  afterAll(async () => {
    await app.close();
    await queryClient.end();
  });

  it('1. Fixture: a balanced treasury→owner transaction commits through every deferred trigger', async () => {
    ownerBalanceBeforeFixture = await brlBalance(ownerToken);

    const receipt = await db.transaction((tx) =>
      postLedgerTransaction(tx, {
        category: 'TRANSFER',
        description: 'Fixture deposit for ADR-005 negative tests',
        postings: [
          {
            accountId: treasuryBrlAccountId,
            direction: 'DEBIT',
            amountCents: 100_000,
            currency: 'BRL',
          },
          {
            accountId: ownerBrlAccountId,
            direction: 'CREDIT',
            amountCents: 100_000,
            currency: 'BRL',
          },
        ],
      })
    );
    fixtureTransactionId = receipt.transactionId;

    expect(await brlBalance(ownerToken)).toBe(ownerBalanceBeforeFixture + 100_000);
  });

  it('2. Reverses the fixture via the API: balances restored, REVERSAL linked, replay-safe', async () => {
    // Owner can inspect their own transaction (party-scoped read)
    const inspectRes = await app.inject({
      method: 'GET',
      url: `/api/ledger/transactions/${fixtureTransactionId}`,
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    expect(inspectRes.statusCode).toBe(200);
    expect(inspectRes.json().entries.length).toBe(2);

    const res = await app.inject({
      method: 'POST',
      url: `/api/ledger/transactions/${fixtureTransactionId}/reverse`,
      headers: {
        authorization: `Bearer ${ownerToken}`,
        'idempotency-key': `reverse-fixture-${rand}`,
      },
      payload: { reason: 'Fixture correction for ADR-005 test suite' },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.receipt.category).toBe('REVERSAL');
    expect(body.receipt.transactionId).not.toBe(fixtureTransactionId);

    // The reversal is permanently LINKED to the original (append-only correction)
    const [reversalRow] = (await db.execute(sql`
      SELECT category, reverses_id FROM ledger_transactions WHERE id = ${body.receipt.transactionId}::uuid
    `)) as unknown as Array<{ category: string; reverses_id: string }>;
    expect(reversalRow!.category).toBe('REVERSAL');
    expect(reversalRow!.reverses_id).toBe(fixtureTransactionId);

    // Balance fully restored to the pre-fixture value
    expect(await brlBalance(ownerToken)).toBe(ownerBalanceBeforeFixture);

    // Replay with the SAME idempotency key returns the cached receipt (no double reversal)
    const replayRes = await app.inject({
      method: 'POST',
      url: `/api/ledger/transactions/${fixtureTransactionId}/reverse`,
      headers: {
        authorization: `Bearer ${ownerToken}`,
        'idempotency-key': `reverse-fixture-${rand}`,
      },
      payload: { reason: 'Fixture correction for ADR-005 test suite' },
    });
    expect(replayRes.statusCode).toBe(201);
    expect(replayRes.json().idempotency.replayed).toBe(true);
    expect(replayRes.json().receipt.transactionId).toBe(body.receipt.transactionId);
  });

  it('3. A second reversal of the same original is rejected (409 LEDGER_ALREADY_REVERSED)', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/api/ledger/transactions/${fixtureTransactionId}/reverse`,
      headers: {
        authorization: `Bearer ${ownerToken}`,
        'idempotency-key': `reverse-fixture-2-${rand}`,
      },
      payload: { reason: 'Duplicate reversal attempt must fail' },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('LEDGER_ALREADY_REVERSED');
  });

  it('4. Party gate: an outsider can neither reverse (403) nor inspect (403) the fixture', async () => {
    const reverseRes = await app.inject({
      method: 'POST',
      url: `/api/ledger/transactions/${fixtureTransactionId}/reverse`,
      headers: {
        authorization: `Bearer ${outsiderToken}`,
        'idempotency-key': `reverse-outsider-${rand}`,
      },
      payload: { reason: 'Outsider reversal must be forbidden' },
    });
    expect(reverseRes.statusCode).toBe(403);
    expect(reverseRes.json().error.code).toBe('FORBIDDEN');

    const inspectRes = await app.inject({
      method: 'GET',
      url: `/api/ledger/transactions/${fixtureTransactionId}`,
      headers: { authorization: `Bearer ${outsiderToken}` },
    });
    expect(inspectRes.statusCode).toBe(403);
  });

  it('5. A REVERSAL can never itself be reversed (domain guard)', async () => {
    const [reversalRow] = (await db.execute(sql`
      SELECT id FROM ledger_transactions WHERE reverses_id = ${fixtureTransactionId}::uuid
    `)) as unknown as Array<{ id: string }>;

    await expect(
      db.transaction((tx) =>
        reverseLedgerTransaction(tx, {
          originalTransactionId: reversalRow!.id,
          reason: 'Reversing a reversal must be rejected',
        })
      )
    ).rejects.toMatchObject({ code: 'LEDGER_ALREADY_REVERSED' });
  });

  it('6. Storage layer: zero-amount entries are rejected by the CHECK constraint (23514)', async () => {
    await expectSqlState(
      () =>
        queryClient.begin(async (tx) => {
          const [hdr] = await tx`
            INSERT INTO ledger_transactions (category, description)
            VALUES ('TRANSFER', 'zero-amount probe') RETURNING id`;
          await tx`
            INSERT INTO ledger_entries (transaction_id, account_id, direction, amount_cents, currency, balance_after_cents)
            VALUES (${hdr!.id}::uuid, ${ownerBrlAccountId}::uuid, 'DEBIT', 0, 'BRL', 0)`;
        }),
      '23514'
    );
  });

  it('7. Storage layer: an unbalanced transaction fails at COMMIT (23514, deferred trigger)', async () => {
    await expectSqlState(
      () =>
        queryClient.begin(async (tx) => {
          const [hdr] = await tx`
            INSERT INTO ledger_transactions (category, description)
            VALUES ('TRANSFER', 'unbalanced probe') RETURNING id`;
          await tx`
            INSERT INTO ledger_entries (transaction_id, account_id, direction, amount_cents, currency, balance_after_cents)
            VALUES (${hdr!.id}::uuid, ${ownerBrlAccountId}::uuid, 'DEBIT', 1000, 'BRL', 0)`;
          // No CREDIT leg — the deferred constraint trigger must reject at COMMIT
        }),
      '23514'
    );
  });

  it('8. Storage layer: a transaction header with zero entries cannot commit (23514)', async () => {
    await expectSqlState(
      () =>
        queryClient.begin(async (tx) => {
          await tx`
            INSERT INTO ledger_transactions (category, description)
            VALUES ('TRANSFER', 'empty-header probe')`;
        }),
      '23514'
    );
  });

  it('9. Storage layer: UPDATE and DELETE on ledger history are rejected (23514, append-only)', async () => {
    await expectSqlState(
      () =>
        queryClient.begin(async (tx) => {
          const [hdr] = await tx`
            INSERT INTO ledger_transactions (category, description)
            VALUES ('TRANSFER', 'mutation probe') RETURNING id`;
          await tx`
            INSERT INTO ledger_entries (transaction_id, account_id, direction, amount_cents, currency, balance_after_cents)
            VALUES (${hdr!.id}::uuid, ${ownerBrlAccountId}::uuid, 'DEBIT', 1000, 'BRL', 0)`;
          await tx`
            INSERT INTO ledger_entries (transaction_id, account_id, direction, amount_cents, currency, balance_after_cents)
            VALUES (${hdr!.id}::uuid, ${treasuryBrlAccountId}::uuid, 'CREDIT', 1000, 'BRL', 0)`;
          await tx`UPDATE ledger_entries SET amount_cents = 999 WHERE transaction_id = ${hdr!.id}::uuid`;
        }),
      '23514'
    );

    await expectSqlState(
      () =>
        queryClient.begin(async (tx) => {
          const [entry] = await tx`SELECT id FROM ledger_entries LIMIT 1`;
          await tx`DELETE FROM ledger_entries WHERE id = ${entry!.id}::uuid`;
        }),
      '23514'
    );
  });

  it('10. Storage layer: TRUNCATE on ledger tables is rejected (statement trigger + FK guard)', async () => {
    // ledger_entries: rejected by the append-only statement trigger (23514)
    await expectSqlState(() => db.execute(sql`TRUNCATE ledger_entries`), '23514');

    // ledger_transactions: rejected even earlier by PostgreSQL's own FK protection
    // (0A000 feature_not_supported — it is referenced by ledger_entries and
    // trade_orders), so the append-only trigger is defense in depth here.
    await expectSqlState(() => db.execute(sql`TRUNCATE ledger_transactions`), '0A000');

    // History is intact
    const [rows] = (await db.execute(sql`SELECT count(*)::int AS count FROM ledger_entries`)) as unknown as Array<{
      count: number;
    }>;
    expect(rows!.count).toBeGreaterThan(0);
  });

  it('11. Storage layer: cross-currency postings are structurally impossible (23503, composite FK)', async () => {
    await expectSqlState(
      () =>
        queryClient.begin(async (tx) => {
          const [hdr] = await tx`
            INSERT INTO ledger_transactions (category, description)
            VALUES ('FX_EXCHANGE', 'cross-currency probe') RETURNING id`;
          // Owner account is BRL; posting it as USD must violate the composite FK
          await tx`
            INSERT INTO ledger_entries (transaction_id, account_id, direction, amount_cents, currency, balance_after_cents)
            VALUES (${hdr!.id}::uuid, ${ownerBrlAccountId}::uuid, 'DEBIT', 1000, 'USD', 0)`;
        }),
      '23503'
    );
  });

  it('12. Storage layer: a duplicate reversal row violates the partial unique index (23505)', async () => {
    await expectSqlState(
      () =>
        queryClient.begin(async (tx) => {
          await tx`
            INSERT INTO ledger_transactions (category, description, reverses_id)
            VALUES ('REVERSAL', 'duplicate reversal probe', ${fixtureTransactionId}::uuid)`;
        }),
      '23505'
    );
  });

  it('13. Retention: idempotency records older than the TTL window are purged', async () => {
    await db.execute(sql`
      INSERT INTO idempotency_records
        (user_id, idempotency_key, endpoint, request_hash, status_code, response_body, created_at)
      VALUES
        (${ownerUserId}::uuid, ${`expired-key-${rand}`}, 'POST /api/test/expired', 'stale', 200, '{}'::jsonb, NOW() - INTERVAL '25 hours'),
        (${ownerUserId}::uuid, ${`fresh-key-${rand}`}, 'POST /api/test/fresh', 'fresh', 200, '{}'::jsonb, NOW())
    `);

    const purged = await purgeExpiredIdempotencyRecords();
    expect(purged).toBeGreaterThanOrEqual(1);

    const remaining = (await db.execute(sql`
      SELECT idempotency_key FROM idempotency_records WHERE user_id = ${ownerUserId}::uuid
    `)) as unknown as Array<{ idempotency_key: string }>;
    const keys = remaining.map((row) => row.idempotency_key);
    expect(keys).not.toContain(`expired-key-${rand}`);
    expect(keys).toContain(`fresh-key-${rand}`);

    await db.execute(sql`
      DELETE FROM idempotency_records WHERE user_id = ${ownerUserId}::uuid AND idempotency_key = ${`fresh-key-${rand}`}
    `);
  });

  it('14. Logout genuinely revokes the token (jti blocklist)', async () => {
    const meRes = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: `Bearer ${outsiderToken}` },
    });
    expect(meRes.statusCode).toBe(200);

    const logoutRes = await app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: { authorization: `Bearer ${outsiderToken}` },
    });
    expect(logoutRes.statusCode).toBe(200);

    const afterRes = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: `Bearer ${outsiderToken}` },
    });
    expect(afterRes.statusCode).toBe(401);
  });

  it('15. The global zero-sum invariant still holds after every probe and reversal', async () => {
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