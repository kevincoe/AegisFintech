import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { randomBytes } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { buildApp } from '../../src/app.js';
import { db, queryClient } from '../../src/db/index.js';
import { accounts, users } from '../../src/db/schema.js';
import { postLedgerTransaction } from '../../src/domain/ledger/post-ledger-transaction.js';
import { reverseLedgerTransaction } from '../../src/domain/ledger/reverse-ledger-transaction.js';
import { verifyLedgerHashChain } from '../../src/domain/ledger/verify-chain.js';
import { relayOutboxEvents, subscribeToOutbox, type OutboxEvent } from '../../src/domain/outbox/relay.js';

/**
 * ADR-009 — Operational Hardening: Tamper-Evident Hash Chain, Transactional
 * Outbox & Observability.
 *
 * The forged-row probe runs inside a transaction that HOLDS the advisory chain
 * lock (the same lock postLedgerTransaction takes), so no concurrent writer
 * can interleave — the probe is deterministic and always rolls back, leaving
 * the shared dev database pristine.
 */
describe('Aegis FinTech — ADR-009 Hash Chain, Outbox & Observability', () => {
  let app: FastifyInstance;
  let token = '';
  let userId = '';
  let counterpartyEmail = '';
  let transferTransactionId = '';
  let userBrlAccountId = '';
  let treasuryBrlAccountId = '';

  const rand = randomBytes(4).toString('hex');
  const randDocNum = String(parseInt(rand.slice(0, 6), 16)).padStart(8, '0');

  beforeAll(async () => {
    app = await buildApp({ logger: false });
    await app.ready();

    const userRes = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: {
        name: 'Ops Hardening User',
        email: `ops.user.${rand}@aegis.bank`,
        documentNumber: `988${randDocNum}`,
        password: 'password123',
      },
    });
    expect(userRes.statusCode).toBe(201);
    token = userRes.json().token;
    userId = userRes.json().user.id;
    // ADR-011: the ops surface is role-gated — promote this fixture user to
    // the staff ops role (the legacy auth path reads users.role per request).
    await db.update(users).set({ role: 'ops' }).where(eq(users.id, userId));

    const counterpartyRes = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: {
        name: 'Ops Counterparty',
        email: `ops.counterparty.${rand}@aegis.bank`,
        documentNumber: `999${randDocNum}`,
        password: 'password123',
      },
    });
    expect(counterpartyRes.statusCode).toBe(201);
    counterpartyEmail = counterpartyRes.json().user.email;

    const [userBrl] = await db
      .select()
      .from(accounts)
      .where(eq(accounts.userId, userId))
      .limit(1);
    // pick the BRL checking account explicitly
    const allUserAccounts = await db.select().from(accounts).where(eq(accounts.userId, userId));
    userBrlAccountId = allUserAccounts.find(
      (a) => a.currency === 'BRL' && a.accountType === 'CHECKING'
    )!.id;

    const [treasury] = await db
      .select()
      .from(accounts)
      .where(eq(accounts.accountNumber, 'SYS-TREASURY-BRL'))
      .limit(1);
    treasuryBrlAccountId = treasury!.id;
    expect(userBrl).toBeDefined();
  });

  afterAll(async () => {
    await app.close();
    await queryClient.end();
  });

  it('1. Every posting chains (seq_no + prev/record hashes) and emits an outbox event atomically', async () => {
    const transferRes = await app.inject({
      method: 'POST',
      url: '/api/transfers/p2p',
      headers: {
        authorization: `Bearer ${token}`,
        'idempotency-key': `ops-transfer-${rand}`,
      },
      payload: {
        recipientIdentifier: counterpartyEmail,
        currency: 'BRL',
        amountCents: 10_000,
        description: 'Ops hardening probe transfer',
      },
    });
    expect(transferRes.statusCode).toBe(201);
    transferTransactionId = transferRes.json().transfer.transactionId;

    // The chain verifies end-to-end
    const verifyRes = await app.inject({
      method: 'GET',
      url: '/api/ops/ledger/verify-chain',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(verifyRes.statusCode).toBe(200);
    const verification = verifyRes.json();
    expect(verification.valid).toBe(true);
    expect(verification.checkedRows).toBeGreaterThanOrEqual(1);
    expect(verification.firstBrokenAt).toBeNull();

    // The outbox event was written atomically WITH the posting
    const [outboxRow] = (await db.execute(sql`
      SELECT event_type, aggregate_id, published_at
      FROM outbox_events
      WHERE aggregate_id = ${transferTransactionId}::uuid
    `)) as unknown as Array<{
      event_type: string;
      aggregate_id: string;
      published_at: Date | null;
    }>;
    expect(outboxRow).toBeDefined();
    expect(outboxRow!.event_type).toBe('ledger.transaction.posted');
    expect(outboxRow!.published_at).toBeNull(); // not relayed yet

    // Chain link continuity: the two newest chained rows are linked
    const [newer, older] = (await db.execute(sql`
      SELECT seq_no, prev_hash, record_hash
      FROM ledger_transactions
      WHERE record_hash IS NOT NULL
      ORDER BY seq_no DESC
      LIMIT 2
    `)) as unknown as Array<{ seq_no: number | string; prev_hash: string; record_hash: string }>;
    expect(newer).toBeDefined();
    expect(older).toBeDefined();
    expect(newer!.prev_hash).toBe(older!.record_hash);
  });

  it('2. Outbox atomicity: a rolled-back posting leaves NO event behind', async () => {
    let rolledBackTxId = '';

    await expect(
      db.transaction(async (tx) => {
        const receipt = await postLedgerTransaction(tx, {
          category: 'TRANSFER',
          description: 'Outbox atomicity probe (must roll back)',
          postings: [
            {
              accountId: treasuryBrlAccountId,
              direction: 'DEBIT',
              amountCents: 1_000,
              currency: 'BRL',
            },
            {
              accountId: userBrlAccountId,
              direction: 'CREDIT',
              amountCents: 1_000,
              currency: 'BRL',
            },
          ],
        });
        rolledBackTxId = receipt.transactionId;
        throw new Error('__OUTBOX_ATOMICITY_ROLLBACK__');
      })
    ).rejects.toThrow('__OUTBOX_ATOMICITY_ROLLBACK__');

    const [row] = (await db.execute(sql`
      SELECT count(*)::int AS count FROM outbox_events WHERE aggregate_id = ${rolledBackTxId}::uuid
    `)) as unknown as Array<{ count: number }>;
    expect(row!.count).toBe(0);
  });

  it('3. The relay publishes pending events to subscribers and marks them published', async () => {
    const received: OutboxEvent[] = [];
    const unsubscribe = subscribeToOutbox((event) => {
      received.push(event);
    });

    try {
      await relayOutboxEvents();

      expect(
        received.some(
          (event) =>
            event.eventType === 'ledger.transaction.posted' &&
            event.aggregateId === transferTransactionId
        )
      ).toBe(true);

      const [row] = (await db.execute(sql`
        SELECT published_at FROM outbox_events WHERE aggregate_id = ${transferTransactionId}::uuid
      `)) as unknown as Array<{ published_at: Date | null }>;
      expect(row!.published_at).not.toBeNull();
    } finally {
      unsubscribe();
    }
  });

  it('4. A forged ledger row (bogus record_hash) is detected by the chain verifier', async () => {
    await expect(
      db.transaction(async (tx) => {
        // Global lock-ordering contract (postLedgerTransaction): any transaction
        // that writes ledger_entries must lock the involved account rows FIRST,
        // then the chain lock. Without the row locks, a concurrent writer could
        // hold FOR UPDATE on these very accounts while waiting for the chain
        // lock this probe holds — a classic AB-BA inversion Postgres resolves by
        // killing one of them (deadlock detected, SQLSTATE 40P01).
        await tx.execute(sql`
          SELECT id FROM accounts
          WHERE id IN (${treasuryBrlAccountId}::uuid, ${userBrlAccountId}::uuid)
          ORDER BY id ASC
          FOR UPDATE
        `);

        // Hold the advisory chain lock so concurrent writers cannot interleave —
        // the probe is deterministic and always rolls back.
        await tx.execute(sql`
          SELECT pg_advisory_xact_lock(hashtext('aegis_ledger_hash_chain'))
        `);

        const [forged] = (await tx.execute(sql`
          INSERT INTO ledger_transactions (id, seq_no, category, description, reverses_id, prev_hash, record_hash, metadata, effective_at, recorded_at)
          VALUES (
            gen_random_uuid(),
            (SELECT COALESCE(MAX(seq_no), 0) + 1 FROM ledger_transactions),
            'TRANSFER', 'FORGED CHAIN probe', NULL,
            (SELECT record_hash FROM ledger_transactions WHERE record_hash IS NOT NULL ORDER BY seq_no DESC LIMIT 1),
            ${'f'.repeat(64)},
            '{}'::jsonb, NOW(), NOW()
          )
          RETURNING id
        `)) as unknown as Array<{ id: string }>;

        await tx.execute(sql`
          INSERT INTO ledger_entries (transaction_id, account_id, direction, amount_cents, currency, balance_after_cents)
          VALUES
            (${forged!.id}::uuid, ${treasuryBrlAccountId}::uuid, 'DEBIT', 1000, 'BRL', 0),
            (${forged!.id}::uuid, ${userBrlAccountId}::uuid, 'CREDIT', 1000, 'BRL', 0)
        `);

        const result = await verifyLedgerHashChain(tx);
        expect(result.valid).toBe(false);
        expect(result.firstBrokenAt).not.toBeNull();
        expect(result.firstBrokenAt!.reason).toMatch(/record_hash|prev_hash/);

        throw new Error('__FORGED_CHAIN_TEST_ROLLBACK__');
      })
    ).rejects.toThrow('__FORGED_CHAIN_TEST_ROLLBACK__');

    // The rollback left the real chain intact
    const afterRollback = await verifyLedgerHashChain();
    expect(afterRollback.valid).toBe(true);
    expect(afterRollback.firstBrokenAt).toBeNull();
  });

  it('5. Reversals are chained too — the verifier stays green across corrections', async () => {
    const receipt = await db.transaction((tx) =>
      postLedgerTransaction(tx, {
        category: 'TRANSFER',
        description: 'Chain reversal probe',
        postings: [
          {
            accountId: treasuryBrlAccountId,
            direction: 'DEBIT',
            amountCents: 2_000,
            currency: 'BRL',
          },
          {
            accountId: userBrlAccountId,
            direction: 'CREDIT',
            amountCents: 2_000,
            currency: 'BRL',
          },
        ],
      })
    );

    await db.transaction((tx) =>
      reverseLedgerTransaction(tx, {
        originalTransactionId: receipt.transactionId,
        reason: 'Chain probe reversal (ADR-005 + ADR-009 interaction)',
      })
    );

    const result = await verifyLedgerHashChain();
    expect(result.valid).toBe(true);
    expect(result.checkedRows).toBeGreaterThanOrEqual(2);
  });

  it('6. Correlation IDs: inbound x-request-id is adopted, minted otherwise, and echoed', async () => {
    const rid = `rid-${rand}`;

    const withRid = await app.inject({
      method: 'GET',
      url: '/api/health',
      headers: { 'x-request-id': rid },
    });
    expect(withRid.statusCode).toBe(200);
    expect(withRid.headers['x-request-id']).toBe(rid);

    const withoutRid = await app.inject({ method: 'GET', url: '/api/health' });
    expect(withoutRid.headers['x-request-id']).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-/i);
  });

  it('7. /metrics exposes Prometheus-style counters', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/metrics',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/plain');
    expect(res.payload).toContain('aegis_ledger_postings_total');
    expect(res.payload).toContain('aegis_http_requests_total');
    expect(res.payload).toContain('TRANSFER');

    // Unauthenticated scrapes are rejected
    const unauthorized = await app.inject({ method: 'GET', url: '/metrics' });
    expect(unauthorized.statusCode).toBe(401);
  });
});