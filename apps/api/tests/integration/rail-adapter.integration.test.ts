import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { randomBytes, randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { createOidcSuiteContext, type OidcSuiteContext } from '../helpers/oidc-suite.js';
import { accounts, ledgerEntries, ledgerTransactions, users } from '../../src/db/schema.js';
import { SimulatedRail } from '../../src/domain/rail/simulated-rail.js';
import { getRailAdapter } from '../../src/domain/rail/factory.js';
import { isValidCpf } from '../../src/domain/rail/pix-keys.js';

/**
 * ADR-014 Phase 2a — SimulatedRail contract (against real PostgreSQL).
 *
 * The simulated rail is the default money rail: PIX key / e-mail / document /
 * account-number resolution + ledger-settled transfers. These tests pin the
 * adapter contract — the same contract a PSP adapter must honor at go-live
 * (ADR-010 §1) — plus the PIX key lifecycle end-to-end through the routes.
 *
 * Test order matters where noted (PIX key registration changes how later
 * email-identifier lookups resolve — precedence is part of the contract).
 */
describe('ADR-014 — MoneyRailAdapter (simulated) contract', () => {
  let ctx: OidcSuiteContext;
  let app: FastifyInstance;
  const rail = new SimulatedRail();

  let senderToken = '';
  let recipientToken = '';
  let recipientEmail = '';
  let senderUserId = '';
  let recipientUserId = '';
  let recipientAccountNumber = '';
  let fixtureTransactionId = '';
  let recipientCpf = '';
  let rand = '';

  /**
   * A run-unique VALID CPF: random 9-digit body (not all-identical) + the
   * mod-11 check digits. The dev DB persists across runs (suite convention:
   * random identities, no cleanup), so a hardcoded CPF would collide with a
   * previous run's row on users_document_idx.
   */
  function generateUniqueCpf(): string {
    let body = '';
    do {
      body = Array.from({ length: 9 }, () => Math.floor(Math.random() * 10)).join('');
    } while (/^(\d)\1{9}$/.test(body));
    // The check digit over `count` digits must read the CANDIDATE string —
    // the second digit's input is the 10-digit prefix, not the 9-digit body
    // (indexing the body here would yield NaN and a malformed "CPF").
    const checkDigit = (candidate: string, count: number, weightStart: number): number => {
      let sum = 0;
      for (let i = 0; i < count; i++) sum += Number(candidate[i]) * (weightStart - i);
      const rem = sum % 11;
      return rem < 2 ? 0 : 11 - rem;
    };
    const withFirstCheck = body + String(checkDigit(body, 9, 10));
    return withFirstCheck + String(checkDigit(withFirstCheck, 10, 11));
  }

  /** The confirmation-UX mask for a CPF (mirrors domain maskCpf). */
  function maskOf(cpf: string): string {
    return `***.${cpf.slice(3, 6)}.${cpf.slice(6, 9)}-**`;
  }

  beforeAll(async () => {
    rand = randomBytes(4).toString('hex');
    ctx = await createOidcSuiteContext();
    app = ctx.app;

    senderToken = await ctx.mintToken({
      sub: randomUUID(),
      email: `rail.sender.${rand}@aegis.bank`,
      name: 'Rail Contract Sender',
    });
    await ctx.activate(senderToken);
    const senderMe = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: `Bearer ${senderToken}` },
    });
    senderUserId = senderMe.json().user.id;

    recipientEmail = `rail.recipient.${rand}@aegis.bank`;
    recipientToken = await ctx.mintToken({
      sub: randomUUID(),
      email: recipientEmail,
      name: 'Rail Contract Recipient',
    });
    await ctx.activate(recipientToken);
    const recipientMe = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: `Bearer ${recipientToken}` },
    });
    recipientUserId = recipientMe.json().user.id;

    const [senderAccount] = await ctx.db
      .select()
      .from(accounts)
      .where(
        and(
          eq(accounts.userId, senderUserId),
          eq(accounts.currency, 'BRL'),
          eq(accounts.accountType, 'CHECKING')
        )
      )
      .limit(1);
    const [recipientAccount] = await ctx.db
      .select()
      .from(accounts)
      .where(
        and(
          eq(accounts.userId, recipientUserId),
          eq(accounts.currency, 'BRL'),
          eq(accounts.accountType, 'CHECKING')
        )
      )
      .limit(1);
    expect(senderAccount).toBeDefined();
    recipientAccountNumber = recipientAccount!.accountNumber;

    // Give the recipient a document on file (valid CPF) so the DOCUMENT
    // resolution path is exercised — OIDC-provisioned users arrive without one.
    recipientCpf = generateUniqueCpf();
    expect(isValidCpf(recipientCpf), 'generated CPF must pass the domain checksum').toBe(true);
    await ctx.db.update(users).set({ documentNumber: recipientCpf }).where(eq(users.id, recipientUserId));
  });

  afterAll(async () => {
    await ctx.close();
  });

  it('factory returns the simulated rail by default (hermetic env)', () => {
    const adapter = getRailAdapter();
    expect(adapter).toBeInstanceOf(SimulatedRail);
    expect(adapter.name).toBe('simulated-ledger');
  });

  it('resolves by e-mail (EMAIL)', async () => {
    // Runs BEFORE any PIX key is registered — plain legacy precedence.
    const resolution = await rail.resolveAddress({ identifier: recipientEmail, currency: 'BRL' });
    expect(resolution.resolutionMethod).toBe('EMAIL');
    expect(resolution.holderName).toBe('Rail Contract Recipient');
    expect(resolution.accountNumber).toBe(recipientAccountNumber);
  });

  it('resolves by account number (ACCOUNT_NUMBER)', async () => {
    const resolution = await rail.resolveAddress({ identifier: recipientAccountNumber, currency: 'BRL' });
    expect(resolution.resolutionMethod).toBe('ACCOUNT_NUMBER');
    expect(resolution.holderName).toBe('Rail Contract Recipient');
  });

  it('resolves by document number (DOCUMENT)', async () => {
    const resolution = await rail.resolveAddress({ identifier: recipientCpf, currency: 'BRL' });
    expect(resolution.resolutionMethod).toBe('DOCUMENT');
    expect(resolution.maskedDocument).toBe(maskOf(recipientCpf));
  });

  it('404s an unknown identifier with the legacy message', async () => {
    try {
      await rail.resolveAddress({ identifier: 'nobody@nowhere', currency: 'BRL' });
      throw new Error('Expected NOT_FOUND');
    } catch (err) {
      const e = err as { code?: string; message?: string };
      expect(e.code).toBe('NOT_FOUND');
      expect(e.message).toBe('Recipient "nobody@nowhere" not found with an active BRL account.');
    }
  });

  it('registers a PIX e-mail key, after which that identifier resolves as PIX_KEY (precedence)', async () => {
    const registered = await app.inject({
      method: 'POST',
      url: '/api/pix/keys',
      headers: { authorization: `Bearer ${recipientToken}` },
      payload: { keyValue: recipientEmail.toUpperCase() }, // normalization: lowercase
    });
    expect(registered.statusCode).toBe(201);
    expect(registered.json().key.keyType).toBe('EMAIL');
    expect(registered.json().key.keyValue).toBe(recipientEmail);

    const resolution = await rail.resolveAddress({ identifier: recipientEmail, currency: 'BRL' });
    expect(resolution.resolutionMethod).toBe('PIX_KEY');
  });

  it('settles a p2p transfer addressed by PIX key with balanced entries', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/transfers/p2p',
      headers: {
        authorization: `Bearer ${senderToken}`,
        'idempotency-key': `idemp-rail-key-${rand}`,
      },
      payload: {
        recipientIdentifier: recipientEmail, // now a PIX key
        currency: 'BRL',
        amountCents: 25_000,
        description: 'Rail contract Pix',
      },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.transfer.recipientName).toBe('Rail Contract Recipient');
    expect(body.transfer.amountCents).toBe(25_000);
    expect(body.ledgerReceipt.category).toBe('TRANSFER');
    fixtureTransactionId = body.ledgerReceipt.transactionId;

    // Balanced double-entry: one DEBIT + one CREDIT of the same amount.
    const entries = await ctx.db
      .select()
      .from(ledgerEntries)
      .where(eq(ledgerEntries.transactionId, fixtureTransactionId));
    expect(entries).toHaveLength(2);
    const debit = entries.find((e) => e.direction === 'DEBIT');
    const credit = entries.find((e) => e.direction === 'CREDIT');
    expect(debit!.amountCents).toBe(25_000);
    expect(credit!.amountCents).toBe(25_000);
  });

  it('rejects a self-transfer addressed by the sender\'s own PIX key', async () => {
    const registered = await app.inject({
      method: 'POST',
      url: '/api/pix/keys',
      headers: { authorization: `Bearer ${senderToken}` },
      payload: { keyValue: `rail.sender.${rand}@aegis.bank` },
    });
    expect(registered.statusCode).toBe(201);

    const res = await app.inject({
      method: 'POST',
      url: '/api/transfers/p2p',
      headers: {
        authorization: `Bearer ${senderToken}`,
        'idempotency-key': `idemp-rail-self-${rand}`,
      },
      payload: {
        recipientIdentifier: `rail.sender.${rand}@aegis.bank`,
        currency: 'BRL',
        amountCents: 1_000,
      },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().code ?? res.json().error?.code).toMatch('SELF_TRANSFER_NOT_ALLOWED');
  });

  it('rejects registering another account\'s key (BACEN: one key, one owner)', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/pix/keys',
      headers: { authorization: `Bearer ${senderToken}` },
      payload: { keyValue: recipientEmail }, // belongs to the recipient
    });
    expect(res.statusCode).toBe(409);
  });

  it('EVP lifecycle: auto-generated key → resolve (privacy) → deactivate → 404', async () => {
    // Register (server-generated UUID).
    const registered = await app.inject({
      method: 'POST',
      url: '/api/pix/keys',
      headers: { authorization: `Bearer ${recipientToken}` },
      payload: { keyType: 'EVP' },
    });
    expect(registered.statusCode).toBe(201);
    const key = registered.json().key;
    expect(key.keyType).toBe('EVP');
    expect(key.keyValue).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);

    // Resolve — Davam-style confirmation data, privacy-safe.
    const resolved = await app.inject({
      method: 'POST',
      url: '/api/pix/resolve',
      headers: { authorization: `Bearer ${senderToken}` },
      payload: { key: key.keyValue },
    });
    expect(resolved.statusCode).toBe(200);
    expect(resolved.json().holderName).toBe('Rail Contract Recipient');
    expect(resolved.json().maskedDocument).toBe(maskOf(recipientCpf));
    expect(resolved.json().resolutionMethod).toBe('PIX_KEY');
    // Privacy regression (§1.4.4): the account number must NOT leak.
    expect(Object.keys(resolved.json())).not.toContain('accountNumber');

    // Deactivate (PIX preserves ownership history — the row stays).
    const removed = await app.inject({
      method: 'DELETE',
      url: `/api/pix/keys/${key.id}`,
      headers: { authorization: `Bearer ${recipientToken}` },
    });
    expect(removed.statusCode).toBe(204);

    // An EVP value is not a legacy identifier → no fall-through match → 404.
    const after = await app.inject({
      method: 'POST',
      url: '/api/pix/resolve',
      headers: { authorization: `Bearer ${senderToken}` },
      payload: { key: key.keyValue },
    });
    expect(after.statusCode).toBe(404);
  });

  it('rail.reverse appends an append-only REVERSAL (ADR-005 semantics)', async () => {
    expect(fixtureTransactionId).not.toBe('');

    const receipt = await ctx.db.transaction(async (tx) =>
      rail.reverse(
        {
          transactionId: fixtureTransactionId,
          reason: 'Rail contract reversal',
          reversedByUserId: senderUserId,
        },
        { tx }
      )
    );

    expect(receipt.settled).toBe(true);
    if (!receipt.settled) {
      throw new Error('Expected a settled reversal receipt');
    }
    expect(receipt.transactionId).not.toBe(fixtureTransactionId);

    const [reversal] = await ctx.db
      .select()
      .from(ledgerTransactions)
      .where(eq(ledgerTransactions.id, receipt.transactionId));
    expect(reversal!.category).toBe('REVERSAL');
    expect(reversal!.reversesId).toBe(fixtureTransactionId);
    // The original history is NEVER edited.
    const [original] = await ctx.db
      .select()
      .from(ledgerTransactions)
      .where(eq(ledgerTransactions.id, fixtureTransactionId));
    expect(original!.category).toBe('TRANSFER');
  });
});