import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { createOidcSuiteContext, type OidcSuiteContext } from '../helpers/oidc-suite.js';
import { setPriceDeterministically } from '../helpers/market.js';
import { accrueVaultYield } from '../../src/modules/savings/routes.js';

describe('Aegis FinTech — Real PostgreSQL Integration & Concurrency Suite', () => {
  let ctx: OidcSuiteContext;
  let app: FastifyInstance;
  let db: OidcSuiteContext['db'];
  let userAToken = '';
  let userBToken = '';
  let userBEmail = '';
  // ADR-013: a STAFF identity (realm role `compliance`) acts as the supervisory
  // officer for the Gate 2 / Gate 4 controls. Customers must never set them up —
  // a customer calling those endpoints now gets 403 (asserted in test 12).
  let officerToken = '';

  const runSuffix = Date.now().toString().slice(-6);

  beforeAll(async () => {
    ctx = await createOidcSuiteContext();
    app = ctx.app;
    db = ctx.db;
  });

  afterAll(async () => {
    await ctx?.close();
  });

  it('1. JIT-provisions two isolated OIDC identities with multi-currency accounts via Double-Entry Ledger', async () => {
    // ADR-011: OIDC identities — the first authenticated request JIT-provisions
    // each bank profile (accounts + welcome capital via Double-Entry Ledger).
    userAToken = await ctx.mintToken({
      sub: randomUUID(),
      email: `alpha.${runSuffix}@aegis.bank`,
      name: 'Test Trader Alpha',
    });
    await ctx.activate(userAToken);

    userBToken = await ctx.mintToken({
      sub: randomUUID(),
      email: `beta.${runSuffix}@aegis.bank`,
      name: 'Test Trader Beta',
    });
    await ctx.activate(userBToken);
    userBEmail = `beta.${runSuffix}@aegis.bank`;

    // Verify Alpha's initial welcome balances (R$ 25.000,00 BRL, US$ 2,000.00 USD, € 500,00 EUR)
    const summaryRes = await app.inject({
      method: 'GET',
      url: '/api/accounts/summary',
      headers: { authorization: `Bearer ${userAToken}` },
    });
    expect(summaryRes.statusCode).toBe(200);
    const summary = summaryRes.json();
    const brl = summary.checkingAccounts.find((a: { currency: string }) => a.currency === 'BRL');
    expect(brl.balanceCents).toBe(2_500_000);
  });

  it('2. Enforces Idempotency-Key on P2P Transfers (safe replay & payload tamper conflict)', async () => {
    const idempKey = `idemp-transfer-${runSuffix}`;
    const payload = {
      recipientIdentifier: userBEmail,
      currency: 'BRL',
      amountCents: 100_000, // R$ 1.000,00
      description: 'Idempotent Pix Test',
    };

    // First call: executes transfer
    const firstRes = await app.inject({
      method: 'POST',
      url: '/api/transfers/p2p',
      headers: {
        authorization: `Bearer ${userAToken}`,
        'idempotency-key': idempKey,
      },
      payload,
    });
    expect(firstRes.statusCode).toBe(201);
    expect(firstRes.json().idempotency.replayed).toBe(false);

    // Second call with identical Idempotency-Key and payload: returns cached response without double debit
    const replayRes = await app.inject({
      method: 'POST',
      url: '/api/transfers/p2p',
      headers: {
        authorization: `Bearer ${userAToken}`,
        'idempotency-key': idempKey,
      },
      payload,
    });
    expect(replayRes.statusCode).toBe(201);
    expect(replayRes.json().idempotency.replayed).toBe(true);
    expect(replayRes.json().transfer.transactionId).toBe(firstRes.json().transfer.transactionId);

    // Third call with SAME Idempotency-Key but DIFFERENT amount: rejected with 409 CONFLICT
    const tamperedRes = await app.inject({
      method: 'POST',
      url: '/api/transfers/p2p',
      headers: {
        authorization: `Bearer ${userAToken}`,
        'idempotency-key': idempKey,
      },
      payload: {
        ...payload,
        amountCents: 999_999,
      },
    });
    expect(tamperedRes.statusCode).toBe(409);
    expect(tamperedRes.json().error.code).toBe('IDEMPOTENCY_KEY_CONFLICT');
  });

  it('3. Defends against a 10x Concurrent Race-Condition Overdraft Attack via SELECT FOR UPDATE', async () => {
    // Alpha currently has R$ 24.000,00 (2_400_000 cents).
    // We launch 10 simultaneous parallel requests each attempting to transfer R$ 10.000,00 (1_000_000 cents).
    // Only 2 requests can legally succeed (total R$ 20.000,00), leaving R$ 4.000,00.
    // The other 8 MUST be rejected with 422 INSUFFICIENT_FUNDS.
    const attackPromises = Array.from({ length: 10 }, (_, idx) =>
      app.inject({
        method: 'POST',
        url: '/api/transfers/p2p',
        headers: {
          authorization: `Bearer ${userAToken}`,
          'idempotency-key': `race-attack-${runSuffix}-${idx}`,
        },
        payload: {
          recipientIdentifier: userBEmail,
          currency: 'BRL',
          amountCents: 1_000_000, // R$ 10.000,00 each
          description: `Parallel Race Attack #${idx + 1}`,
        },
      })
    );

    const responses = await Promise.all(attackPromises);
    const succeeded = responses.filter((r) => r.statusCode === 201);
    const rejectedInsufficient = responses.filter(
      (r) => r.statusCode === 422 && r.json().error?.code === 'INSUFFICIENT_FUNDS'
    );

    expect(succeeded.length).toBe(2);
    expect(rejectedInsufficient.length).toBe(8);

    // Verify Alpha's balance is strictly R$ 4.000,00 (400_000 cents) and never went negative
    const summaryRes = await app.inject({
      method: 'GET',
      url: '/api/accounts/summary',
      headers: { authorization: `Bearer ${userAToken}` },
    });
    const brl = summaryRes
      .json()
      .checkingAccounts.find((a: { currency: string }) => a.currency === 'BRL');
    expect(brl.balanceCents).toBe(400_000);
  });

  it('4. Prevents AB-BA Database Deadlocks when Alpha->Beta and Beta->Alpha transfer simultaneously', async () => {
    const alphaEmail = `alpha.${runSuffix}@aegis.bank`;

    // Fire 5 simultaneous transfers from Alpha -> Beta (R$ 100,00 each)
    // AND 5 simultaneous transfers from Beta -> Alpha (R$ 100,00 each)
    const crossPromises = [
      ...Array.from({ length: 5 }, (_, i) =>
        app.inject({
          method: 'POST',
          url: '/api/transfers/p2p',
          headers: {
            authorization: `Bearer ${userAToken}`,
            'idempotency-key': `deadlock-a2b-${runSuffix}-${i}`,
          },
          payload: {
            recipientIdentifier: userBEmail,
            currency: 'BRL',
            amountCents: 10_000,
          },
        })
      ),
      ...Array.from({ length: 5 }, (_, i) =>
        app.inject({
          method: 'POST',
          url: '/api/transfers/p2p',
          headers: {
            authorization: `Bearer ${userBToken}`,
            'idempotency-key': `deadlock-b2a-${runSuffix}-${i}`,
          },
          payload: {
            recipientIdentifier: alphaEmail,
            currency: 'BRL',
            amountCents: 10_000,
          },
        })
      ),
    ];

    const results = await Promise.all(crossPromises);
    expect(results.every((r) => r.statusCode === 201)).toBe(true);
  });

  it('5. Executes Savings Vault creation, Time-Travel Compound Interest accrual, and Redemption', async () => {
    // Create a CDB 120% CDI vault with R$ 1.000,00 initial deposit
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/savings/vaults',
      headers: {
        authorization: `Bearer ${userAToken}`,
        'idempotency-key': `vault-create-${runSuffix}`,
      },
      payload: {
        name: 'CDB Plus 120% CDI',
        productType: 'CDB_PLUS_120_CDI',
        currency: 'BRL',
        initialDepositCents: 100_000, // R$ 1.000,00
      },
    });
    expect(createRes.statusCode).toBe(201);
    const vaultId = createRes.json().vault.id;

    // Accrue +252 business days in-process (ADR-010: yield accrual is a
    // scheduled operational job — the time-travel HTTP endpoint was removed
    // with the study artifacts). 1 full year @ 13.50% p.a. -> R$ 135,00.
    const meRes = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: `Bearer ${userAToken}` },
    });
    const userAId = meRes.json().user.id as string;
    const yieldResult = await db.transaction((tx) =>
      accrueVaultYield(tx, {
        userId: userAId,
        vaultId,
        businessDays: 252,
        idempotencyKey: `vault-yield-${runSuffix}`,
      })
    );
    expect(yieldResult.yieldAccruedCents).toBe(13_500);
    expect(yieldResult.vault.totalBalanceCents).toBe(113_500);

    // Redeem R$ 500,00 back to checking
    const redeemRes = await app.inject({
      method: 'POST',
      url: `/api/savings/vaults/${vaultId}/redeem`,
      headers: {
        authorization: `Bearer ${userAToken}`,
        'idempotency-key': `vault-redeem-${runSuffix}`,
      },
      payload: {
        amountCents: 50_000,
      },
    });
    expect(redeemRes.statusCode).toBe(200);
    expect(redeemRes.json().vault.totalBalanceCents).toBe(63_500);
  });

  it('6. Executes Atomic 4-Leg Multi-Currency FX Exchange (USD -> BRL)', async () => {
    const fxRes = await app.inject({
      method: 'POST',
      url: '/api/fx/exchange',
      headers: {
        authorization: `Bearer ${userAToken}`,
        'idempotency-key': `fx-usd-brl-${runSuffix}`,
      },
      payload: {
        fromCurrency: 'USD',
        toCurrency: 'BRL',
        sourceAmountCents: 50_000, // US$ 500.00
      },
    });
    expect(fxRes.statusCode).toBe(201);
    const body = fxRes.json();
    expect(body.ledgerReceipt.entries.length).toBe(4);
    expect(body.exchange.quote.targetAmountCents).toBeGreaterThan(250_000);
  });

  it('7. Executes Stock Market Orders, Limit Order Escrow Locking, and Automatic Limit Order Fill on Price Crossing', async () => {
    // Reset PETR4 price to R$ 38,50 (3850 cents) — in-process (ADR-010: the
    // HTTP set-price debug knob was removed with the study artifacts)
    await setPriceDeterministically('PETR4', 3850);

    // Place a MARKET BUY order for 10 shares of PETR4 @ R$ 38,50
    const marketBuyRes = await app.inject({
      method: 'POST',
      url: '/api/trading/orders',
      headers: {
        authorization: `Bearer ${userAToken}`,
        'idempotency-key': `trade-mkt-buy-${runSuffix}`,
      },
      payload: {
        symbol: 'PETR4',
        side: 'BUY',
        orderType: 'MARKET',
        quantity: 10,
      },
    });
    expect(marketBuyRes.statusCode).toBe(201);
    expect(marketBuyRes.json().order.status).toBe('FILLED');

    // Place a non-marketable LIMIT BUY order for 20 shares of PETR4 @ R$ 36,00 (3600 cents)
    const limitBuyRes = await app.inject({
      method: 'POST',
      url: '/api/trading/orders',
      headers: {
        authorization: `Bearer ${userAToken}`,
        'idempotency-key': `trade-lim-buy-${runSuffix}`,
      },
      payload: {
        symbol: 'PETR4',
        side: 'BUY',
        orderType: 'LIMIT',
        quantity: 20,
        limitPriceCents: 3600,
      },
    });
    expect(limitBuyRes.statusCode).toBe(201);
    expect(limitBuyRes.json().order.status).toBe('OPEN');

    // Verify cash escrow is locked in Alpha's BRL checking account
    const summaryBeforeFill = await app.inject({
      method: 'GET',
      url: '/api/accounts/summary',
      headers: { authorization: `Bearer ${userAToken}` },
    });
    const brlBefore = summaryBeforeFill
      .json()
      .checkingAccounts.find((a: { currency: string }) => a.currency === 'BRL');
    expect(brlBefore.lockedBalanceCents).toBeGreaterThanOrEqual(72_000);

    // Move PETR4 market price down to R$ 35,50 (3550 cents) -> crosses the R$ 36,00 Limit Buy!
    const filledCount = await setPriceDeterministically('PETR4', 3550);
    expect(filledCount).toBeGreaterThanOrEqual(1);

    // Verify portfolio now holds 30 shares of PETR4 (10 Market + 20 Limit) and escrow is unlocked
    const portfolioRes = await app.inject({
      method: 'GET',
      url: '/api/trading/portfolio',
      headers: { authorization: `Bearer ${userAToken}` },
    });
    const petr4Holding = portfolioRes
      .json()
      .holdings.find((h: { symbol: string }) => h.symbol === 'PETR4');
    expect(petr4Holding.quantity).toBe(30);
  });

  it('8. Enforces Salesforce FSC Client 360 Overview, Compliant Interaction Redaction, and Gate 1 KYC Tier Block', async () => {
    // Fetch CRM Client 360 overview for Alpha
    const overviewRes = await app.inject({
      method: 'GET',
      url: '/api/crm/overview',
      headers: { authorization: `Bearer ${userAToken}` },
    });
    expect(overviewRes.statusCode).toBe(200);
    expect(overviewRes.json().kycProfile.tier).toBe('TIER_2_STANDARD');

    // Log a RESTRICTED_MNPI interaction note and verify automatic Chinese Wall redaction
    const interactionRes = await app.inject({
      method: 'POST',
      url: '/api/crm/interactions',
      headers: { authorization: `Bearer ${userAToken}` },
      payload: {
        channel: 'IN_PERSON',
        subject: 'Confidential M&A Mandate Briefing',
        notes: 'Sensitive board restructuring details for mining sector counterparty.',
        confidentialityLevel: 'RESTRICTED_MNPI',
      },
    });
    expect(interactionRes.statusCode).toBe(201);
    expect(interactionRes.json().interaction.redactedNotes).toContain('REDACTED');

    // Downgrade Alpha to TIER_1_SIMPLIFIED -> Gate 1 MUST block stock trading with 403
    const kycDowngradeRes = await app.inject({
      method: 'PUT',
      url: '/api/crm/kyc',
      headers: { authorization: `Bearer ${userAToken}` },
      payload: {
        tier: 'TIER_1_SIMPLIFIED',
        isPep: true,
        pepCategory: 'SENIOR_GOV',
      },
    });
    expect(kycDowngradeRes.statusCode).toBe(200);

    const blockedOrderRes = await app.inject({
      method: 'POST',
      url: '/api/trading/orders',
      headers: {
        authorization: `Bearer ${userAToken}`,
        'idempotency-key': `kyc-block-${runSuffix}`,
      },
      payload: {
        symbol: 'ITUB4',
        side: 'BUY',
        orderType: 'MARKET',
        quantity: 1,
      },
    });
    expect(blockedOrderRes.statusCode).toBe(403);
    expect(blockedOrderRes.json().error.code).toBe('KYC_TIER_INSUFFICIENT');

    // Upgrade Alpha to TIER_3_ENHANCED so subsequent trading gates can be evaluated
    const kycUpgradeRes = await app.inject({
      method: 'PUT',
      url: '/api/crm/kyc',
      headers: { authorization: `Bearer ${userAToken}` },
      payload: {
        tier: 'TIER_3_ENHANCED',
        isPep: false,
      },
    });
    expect(kycUpgradeRes.statusCode).toBe(200);
  });

  it('9. Enforces Gate 2 Restricted Securities Blackout (403) and Gate 3 Conservative Volatility Attestation (422 -> 201)', async () => {
    // ADR-013: Gate 2 list management is staff-only. Mint a compliance officer
    // (realm role) and JIT-provision them — the blackout is set up by staff, not
    // by a customer (a customer calling this endpoint now gets 403: test 12).
    officerToken = await ctx.mintToken({
      sub: randomUUID(),
      email: `officer.${runSuffix}@aegis.bank`,
      name: 'Test Compliance Officer',
      roles: ['compliance'],
    });
    await ctx.activate(officerToken);

    // Ensure VALE3 is active on Restricted Securities List (Gate 2)
    const restrictSetupRes = await app.inject({
      method: 'POST',
      url: '/api/compliance/restricted-securities',
      headers: { authorization: `Bearer ${officerToken}` },
      payload: {
        symbol: 'VALE3',
        restrictionType: 'RESTRICTED_ALL',
        reason: 'M_AND_A_ADVISORY',
        isActive: true,
      },
    });
    expect(restrictSetupRes.statusCode).toBe(200);

    // Attempting to BUY restricted VALE3 must be hard-blocked by Gate 2 with 403 RESTRICTED_SECURITY
    const restrictedBuyRes = await app.inject({
      method: 'POST',
      url: '/api/trading/orders',
      headers: {
        authorization: `Bearer ${userAToken}`,
        'idempotency-key': `restricted-vale3-${runSuffix}`,
      },
      payload: {
        symbol: 'VALE3',
        side: 'BUY',
        orderType: 'MARKET',
        quantity: 2,
      },
    });
    expect(restrictedBuyRes.statusCode).toBe(403);
    expect(restrictedBuyRes.json().error.code).toBe('RESTRICTED_SECURITY');

    // Calibrate Beta (userBToken) to a CONSERVATIVE suitability profile (15% max concentration cap)
    const suitRes = await app.inject({
      method: 'PUT',
      url: '/api/crm/suitability',
      headers: { authorization: `Bearer ${userBToken}` },
      payload: {
        investmentObjective: 'CAPITAL_PRESERVATION',
        horizonMonths: 12,
        liquidityNeed: 'HIGH_IMMEDIATE',
        experienceLevel: 'BASIC_FIXED_INCOME',
        maxDrawdownTolerancePct: 5,
      },
    });
    expect(suitRes.statusCode).toBe(200);
    expect(suitRes.json().suitabilityProfile.riskTier).toBe('CONSERVATIVE');
    expect(suitRes.json().suitabilityProfile.maxStockConcentrationBps).toBe(1500);

    // Beta (CONSERVATIVE) attempts to buy high-volatility PETR4 (140 bps) WITHOUT client attestation -> 422
    const unattestedRes = await app.inject({
      method: 'POST',
      url: '/api/trading/orders',
      headers: {
        authorization: `Bearer ${userBToken}`,
        'idempotency-key': `gate3-unattested-${runSuffix}`,
      },
      payload: {
        symbol: 'PETR4',
        side: 'BUY',
        orderType: 'MARKET',
        quantity: 5,
        hasClientAttestation: false,
      },
    });
    expect(unattestedRes.statusCode).toBe(422);
    expect(unattestedRes.json().error.code).toBe('SUITABILITY_ATTESTATION_REQUIRED');

    // Beta resubmits with signed digital attestation (hasClientAttestation: true) -> 201 FILLED!
    const attestedRes = await app.inject({
      method: 'POST',
      url: '/api/trading/orders',
      headers: {
        authorization: `Bearer ${userBToken}`,
        'idempotency-key': `gate3-attested-${runSuffix}`,
      },
      payload: {
        symbol: 'PETR4',
        side: 'BUY',
        orderType: 'MARKET',
        quantity: 5,
        hasClientAttestation: true,
        attestationText: 'Client digitally accepted volatility waiver.',
      },
    });
    expect(attestedRes.statusCode).toBe(201);
    expect(attestedRes.json().order.status).toBe('FILLED');
  });

  it('10. Enforces Gate 4 Concentration Escrow Hold (PENDING_COMPLIANCE_APPROVAL) and Supervisory APPROVE / REJECT Settlement', async () => {
    // Beta has ~R$ 46.000 BRL checking + USD/EUR (~R$ 60.000 liquid net worth) and a 15% (1500 bps) concentration cap.
    // Price-robust sizing (the dev ticker's random walk drifts prices): derive the
    // quantity from the LIVE quote so the notional stays ~R$17,500 at any price —
    // payable against Beta's BRL and ~2.9× the 15% cap, so Gate 4 trips
    // deterministically. (The original hard-coded 500 shares assumed R$34.80;
    // that breaks once ITUB4 drifts above ~R$92 against Beta's balance.)
    const [itub4] = (await db.execute(sql`
      SELECT current_price_cents FROM assets WHERE symbol = 'ITUB4'
    `)) as unknown as Array<{ current_price_cents: number | string }>;
    const holdQuantity = Math.max(1, Math.floor(1_750_000 / Number(itub4!.current_price_cents)));

    const holdOrderRes = await app.inject({
      method: 'POST',
      url: '/api/trading/orders',
      headers: {
        authorization: `Bearer ${userBToken}`,
        'idempotency-key': `gate4-hold-approve-${runSuffix}`,
      },
      payload: {
        symbol: 'ITUB4',
        side: 'BUY',
        orderType: 'MARKET',
        quantity: holdQuantity,
      },
    });
    expect(holdOrderRes.statusCode).toBe(201);
    const heldOrder = holdOrderRes.json().order;
    expect(heldOrder.status).toBe('PENDING_COMPLIANCE_APPROVAL');

    // Verify cash escrow is locked in Beta's BRL checking account while awaiting supervisory sign-off
    const summaryDuringHold = await app.inject({
      method: 'GET',
      url: '/api/accounts/summary',
      headers: { authorization: `Bearer ${userBToken}` },
    });
    const betaBrlDuringHold = summaryDuringHold
      .json()
      .checkingAccounts.find((a: { currency: string }) => a.currency === 'BRL');
    expect(betaBrlDuringHold.lockedBalanceCents).toBeGreaterThanOrEqual(
      heldOrder.totalGrossCents + heldOrder.feeCents
    );

    // ADR-013: a STAFF compliance officer — not the order owner — APPROVES the
    // held order -> Escrow unlocks, Ledger settles, status becomes FILLED. Beta
    // owns the order; the officer is an independent user, so separation of duties holds.
    const approveRes = await app.inject({
      method: 'POST',
      url: `/api/compliance/overrides/${heldOrder.id}/resolve`,
      headers: {
        authorization: `Bearer ${officerToken}`,
        'idempotency-key': `override-approve-${runSuffix}`,
      },
      payload: {
        action: 'APPROVE',
        rationale: 'Approved after reviewing consolidated household liquidity.',
      },
    });
    expect(approveRes.statusCode).toBe(200);
    expect(approveRes.json().orderStatus).toBe('FILLED');
    expect(approveRes.json().overrideStatus).toBe('APPROVED');

    // Place a second concentration-breaching order (200 ITUB4) and REJECT it -> Escrow must be released and status CANCELLED
    const secondHoldRes = await app.inject({
      method: 'POST',
      url: '/api/trading/orders',
      headers: {
        authorization: `Bearer ${userBToken}`,
        'idempotency-key': `gate4-hold-reject-${runSuffix}`,
      },
      payload: {
        symbol: 'ITUB4',
        side: 'BUY',
        orderType: 'MARKET',
        quantity: 200,
      },
    });
    expect(secondHoldRes.statusCode).toBe(201);
    const secondHeldOrder = secondHoldRes.json().order;
    expect(secondHeldOrder.status).toBe('PENDING_COMPLIANCE_APPROVAL');

    const rejectRes = await app.inject({
      method: 'POST',
      url: `/api/compliance/overrides/${secondHeldOrder.id}/resolve`,
      headers: {
        authorization: `Bearer ${officerToken}`,
        'idempotency-key': `override-reject-${runSuffix}`,
      },
      payload: {
        action: 'REJECT',
        rationale: 'Rejected due to excessive single-issuer banking sector exposure.',
      },
    });
    expect(rejectRes.statusCode).toBe(200);
    expect(rejectRes.json().orderStatus).toBe('CANCELLED');
    expect(rejectRes.json().overrideStatus).toBe('REJECTED');

    // Verify Beta's locked escrow is now completely released (0 locked cents)
    const summaryAfterReject = await app.inject({
      method: 'GET',
      url: '/api/accounts/summary',
      headers: { authorization: `Bearer ${userBToken}` },
    });
    const betaBrlAfter = summaryAfterReject
      .json()
      .checkingAccounts.find((a: { currency: string }) => a.currency === 'BRL');
    expect(betaBrlAfter.lockedBalanceCents).toBe(0);
  });

  it('11. Verifies the Global Double-Entry Zero-Sum Invariant and SEC 17a-4 Audit Hash Integrity across PostgreSQL', async () => {
    const rows = (await db.execute(sql`
      SELECT
        currency,
        SUM(CASE WHEN direction = 'DEBIT' THEN amount_cents ELSE 0 END)::bigint AS total_debits,
        SUM(CASE WHEN direction = 'CREDIT' THEN amount_cents ELSE 0 END)::bigint AS total_credits
      FROM ledger_entries
      GROUP BY currency
    `)) as unknown as Array<{
      currency: string;
      total_debits: string;
      total_credits: string;
    }>;

    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(row.total_debits).toBe(row.total_credits);
    }

    const auditCountRows = (await db.execute(sql`
      SELECT COUNT(*)::int AS count
      FROM compliance_audit_logs
      WHERE length(record_hash) = 64
    `)) as unknown as Array<{ count: number }>;
    expect(Number(auditCountRows[0]?.count ?? 0)).toBeGreaterThanOrEqual(6);
  });

  it('12. Enforces staff-only compliance controls & separation of duties (ADR-013)', async () => {
    // A customer must NOT manage the GLOBAL Gate 2 restricted-securities list —
    // it blocks every customer's trading, so only staff may add or lift it.
    const custRestrictRes = await app.inject({
      method: 'POST',
      url: '/api/compliance/restricted-securities',
      headers: { authorization: `Bearer ${userAToken}` },
      payload: {
        symbol: 'PETR4',
        restrictionType: 'RESTRICTED_ALL',
        reason: 'MNPI_INSIDER',
        isActive: true,
      },
    });
    expect(custRestrictRes.statusCode).toBe(403);

    // A customer must NOT resolve a supervisory compliance override. The role
    // gate runs in the preHandler (before the handler), so any order id is
    // refused with 403 — the customer never reaches settlement logic.
    const custResolveRes = await app.inject({
      method: 'POST',
      url: `/api/compliance/overrides/${randomUUID()}/resolve`,
      headers: {
        authorization: `Bearer ${userAToken}`,
        'idempotency-key': `cust-resolve-${runSuffix}`,
      },
      payload: { action: 'APPROVE', rationale: 'A customer must not self-approve.' },
    });
    expect(custResolveRes.statusCode).toBe(403);

    // Separation of duties: a STAFF officer who OWNS a held order may not
    // resolve their own override. Size the order from the live quote (like
    // test 10) so it breaches the officer's 25% concentration cap -> Gate 4 hold.
    const [itub4] = (await db.execute(sql`
      SELECT current_price_cents FROM assets WHERE symbol = 'ITUB4'
    `)) as unknown as Array<{ current_price_cents: number | string }>;
    const selfHoldQty = Math.max(1, Math.floor(1_800_000 / Number(itub4!.current_price_cents)));
    const selfHoldRes = await app.inject({
      method: 'POST',
      url: '/api/trading/orders',
      headers: {
        authorization: `Bearer ${officerToken}`,
        'idempotency-key': `officer-self-hold-${runSuffix}`,
      },
      payload: {
        symbol: 'ITUB4',
        side: 'BUY',
        orderType: 'MARKET',
        quantity: selfHoldQty,
      },
    });
    expect(selfHoldRes.statusCode).toBe(201);
    expect(selfHoldRes.json().order.status).toBe('PENDING_COMPLIANCE_APPROVAL');

    // The officer passes the role gate (they ARE compliance) but is blocked by
    // separation of duties: they may not settle an order they own.
    const selfResolveRes = await app.inject({
      method: 'POST',
      url: `/api/compliance/overrides/${selfHoldRes.json().order.id}/resolve`,
      headers: {
        authorization: `Bearer ${officerToken}`,
        'idempotency-key': `officer-self-resolve-${runSuffix}`,
      },
      payload: { action: 'APPROVE', rationale: 'An officer must not approve their own order.' },
    });
    expect(selfResolveRes.statusCode).toBe(403);
    expect(selfResolveRes.json().error.code).toBe('FORBIDDEN');
  });
});
