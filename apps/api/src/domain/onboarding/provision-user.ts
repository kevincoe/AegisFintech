import { randomInt } from 'node:crypto';
import { eq } from 'drizzle-orm';
import type { DbTransaction } from '../../db/index.js';
import {
  accounts,
  financialAccountRoles,
  kycProfiles,
  suitabilityProfiles,
  users,
} from '../../db/schema.js';
import { AppError } from '../../core/errors.js';
import { hashPassword } from '../../core/auth.js';
import { postLedgerTransaction } from '../ledger/post-ledger-transaction.js';
import { getOrCreateSystemAccount } from '../ledger/system-accounts.js';

/**
 * Provisions a new user along with their multi-currency checking accounts (BRL, USD, EUR)
 * and credits an initial welcome capital from the System Treasury so they can immediately
 * practice transfers, FX conversions, savings, and stock trading.
 *
 * ADR-011: `documentNumber` and `password` are OPTIONAL — OIDC-provisioned
 * identities (JIT on first Keycloak login) carry neither: the IdP owns
 * credentials, and the document number is collected later via the
 * onboarding/complete endpoint (Phase 2 KYC). `externalId` ties the row to
 * the IdP subject (Keycloak `sub`).
 *
 * Lives in the domain layer (moved from modules/auth/routes.ts in ADR-011)
 * so the core OIDC provisioning path can reuse it without a
 * core→modules inversion.
 */
export async function createUserWithAccounts(
  tx: DbTransaction,
  input: {
    name: string;
    email: string;
    documentNumber?: string;
    password?: string;
    externalId?: string;
    accountPrefix?: string;
    welcomeBrlCents?: number;
    welcomeUsdCents?: number;
    welcomeEurCents?: number;
  }
) {
  const existingEmail = await tx
    .select({ id: users.id })
    .from(users)
    .where(eq(users.email, input.email))
    .limit(1);

  if (existingEmail.length > 0) {
    throw new AppError('CONFLICT', 'An account with this email already exists.', 409);
  }

  if (input.documentNumber) {
    const existingDoc = await tx
      .select({ id: users.id })
      .from(users)
      .where(eq(users.documentNumber, input.documentNumber))
      .limit(1);

    if (existingDoc.length > 0) {
      throw new AppError('CONFLICT', 'An account with this document number already exists.', 409);
    }
  }

  const passwordHash = input.password ? await hashPassword(input.password) : null;

  const [user] = await tx
    .insert(users)
    .values({
      name: input.name,
      email: input.email,
      documentNumber: input.documentNumber ?? null,
      passwordHash,
      externalId: input.externalId ?? null,
    })
    .returning();

  if (!user) {
    throw new AppError('INTERNAL_ERROR', 'Failed to create user', 500);
  }

  // CodeQL js/insecure-randomness: account identifiers must not come from a
  // predictable PRNG. crypto.randomInt is Node's CSPRNG (native, zero new
  // dependencies). Distribution and format unchanged: XXXX-X.
  const prefix = input.accountPrefix ?? `${randomInt(1000, 10000)}-${randomInt(1, 10)}`;

  const createdAccounts = await tx
    .insert(accounts)
    .values([
      {
        userId: user.id,
        accountNumber: prefix,
        currency: 'BRL',
        accountType: 'CHECKING',
        label: `${user.name} Checking (BRL)`,
        balanceCents: 0,
        lockedBalanceCents: 0,
      },
      {
        userId: user.id,
        accountNumber: prefix,
        currency: 'USD',
        accountType: 'CHECKING',
        label: `${user.name} Global Account (USD)`,
        balanceCents: 0,
        lockedBalanceCents: 0,
      },
      {
        userId: user.id,
        accountNumber: prefix,
        currency: 'EUR',
        accountType: 'CHECKING',
        label: `${user.name} Global Account (EUR)`,
        balanceCents: 0,
        lockedBalanceCents: 0,
      },
    ])
    .returning();

  const brlAcc = createdAccounts.find((a) => a.currency === 'BRL')!;
  const usdAcc = createdAccounts.find((a) => a.currency === 'USD')!;
  const eurAcc = createdAccounts.find((a) => a.currency === 'EUR')!;

  const welcomeBrl = input.welcomeBrlCents ?? 2_500_000; // R$ 25.000,00
  const welcomeUsd = input.welcomeUsdCents ?? 200_000; // US$ 2,000.00
  const welcomeEur = input.welcomeEurCents ?? 50_000; // € 500,00

  const postings = [];

  if (welcomeBrl > 0) {
    const sysBrl = await getOrCreateSystemAccount(tx, 'SYS-TREASURY', 'BRL');
    postings.push(
      { accountId: sysBrl.id, direction: 'DEBIT' as const, amountCents: welcomeBrl, currency: 'BRL' as const },
      { accountId: brlAcc.id, direction: 'CREDIT' as const, amountCents: welcomeBrl, currency: 'BRL' as const }
    );
  }

  if (welcomeUsd > 0) {
    const sysUsd = await getOrCreateSystemAccount(tx, 'SYS-TREASURY', 'USD');
    postings.push(
      { accountId: sysUsd.id, direction: 'DEBIT' as const, amountCents: welcomeUsd, currency: 'USD' as const },
      { accountId: usdAcc.id, direction: 'CREDIT' as const, amountCents: welcomeUsd, currency: 'USD' as const }
    );
  }

  if (welcomeEur > 0) {
    const sysEur = await getOrCreateSystemAccount(tx, 'SYS-TREASURY', 'EUR');
    postings.push(
      { accountId: sysEur.id, direction: 'DEBIT' as const, amountCents: welcomeEur, currency: 'EUR' as const },
      { accountId: eurAcc.id, direction: 'CREDIT' as const, amountCents: welcomeEur, currency: 'EUR' as const }
    );
  }

  if (postings.length > 0) {
    await postLedgerTransaction(tx, {
      category: 'WELCOME_BONUS',
      description: 'Welcome Onboarding Capital Provisioning',
      postings,
      metadata: { onboardingUserId: user.id },
    });
  }

  // Provision default Salesforce FSC Party & Compliance records (KYC Tier 2 + Balanced Growth Suitability + Account Roles)
  const oneYearFromNow = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000);

  await tx
    .insert(kycProfiles)
    .values({
      userId: user.id,
      tier: 'TIER_2_STANDARD',
      status: 'VERIFIED',
      isPep: false,
      dailyTransferLimitCents: 5_000_000, // R$ 50.000,00 daily cap
      nextReviewDueAt: oneYearFromNow,
    })
    .onConflictDoNothing({ target: kycProfiles.userId });

  await tx.insert(suitabilityProfiles).values({
    userId: user.id,
    riskTier: 'BALANCED_GROWTH',
    score: 68,
    horizonMonths: 36,
    maxStockConcentrationBps: 2500, // 25.00% max single-stock concentration
    maxSingleTradeCents: 1_500_000, // R$ 15.000,00
    questionnaireAnswers: {
      investmentObjective: 'BALANCED_GROWTH',
      horizonMonths: 36,
      liquidityNeed: 'MEDIUM_6_TO_12M',
      experienceLevel: 'EQUITIES_AND_ETFS',
      maxDrawdownTolerancePct: 20,
    },
    expiresAt: oneYearFromNow,
  });

  await tx.insert(financialAccountRoles).values(
    createdAccounts.map((acc) => ({
      accountId: acc.id,
      userId: user.id,
      roleType: 'PRIMARY_OWNER',
      canTrade: true,
      canWithdraw: true,
    }))
  );

  return { user, accountNumber: prefix };
}