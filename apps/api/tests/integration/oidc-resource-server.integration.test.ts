import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomBytes, randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { createOidcSuiteContext, type OidcSuiteContext } from '../helpers/oidc-suite.js';

/**
 * ADR-011 — OIDC resource server: JWKS verification, JIT provisioning, the
 * email-link bridge, and role gating — proven against a LOCAL test issuer
 * (hermetic: no Keycloak dependency). Real Keycloak is proven by the live
 * smoke (compose + `npm run kc:bootstrap`), not by this suite.
 *
 * After the legacy-auth retirement (Phase 1c-4) the API is OIDC-only — the
 * dual-accept window is closed, and every identity here is an OIDC identity.
 */
describe('Aegis FinTech — ADR-011 OIDC Resource Server', () => {
  let ctx: OidcSuiteContext;

  const rand = randomBytes(4).toString('hex');
  const bridgeEmail = `oidc.bridge.${rand}@aegis.bank`;
  let bridgeProfileId = '';

  beforeAll(async () => {
    ctx = await createOidcSuiteContext();
  });

  afterAll(async () => {
    await ctx?.close();
  });

  it('1. First OIDC login JIT-provisions the bank profile (accounts + welcome capital)', async () => {
    const sub = randomUUID();
    const email = `oidc.jit.${rand}@aegis.bank`;
    const token = await ctx.mintToken({ sub, email, name: 'JIT Customer' });

    const res = await ctx.app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.user.email).toBe(email);
    // OIDC identities arrive without a document number — it is collected via
    // the onboarding/complete endpoint (Phase 2 KYC).
    expect(body.user.documentNumber).toBeNull();
    // Full provisioning ran: BRL/USD/EUR checking accounts + welcome capital.
    expect(body.accounts).toHaveLength(3);

    const [row] = await ctx.db.select().from(ctx.users).where(eq(ctx.users.externalId, sub));
    expect(row).toBeDefined();
    expect(row!.documentNumber).toBeNull();
  });

  it('2. A second request reuses the profile (no duplicate provisioning)', async () => {
    const sub = randomUUID();
    const email = `oidc.twice.${rand}@aegis.bank`;
    const token = await ctx.mintToken({ sub, email });

    const first = await ctx.app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: `Bearer ${token}` },
    });
    const second = await ctx.app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(200);
    expect(second.json().user.id).toBe(first.json().user.id);

    const rows = await ctx.db.select().from(ctx.users).where(eq(ctx.users.email, email));
    expect(rows).toHaveLength(1);
  });

  it('3. A pre-migration bank row with the same email is linked to the IdP identity', async () => {
    // Simulate a legacy (pre-migration) bank profile: the register endpoint is
    // gone, but the email-link bridge must still absorb existing rows — that
    // is exactly how production migrates its user base.
    const [legacy] = await ctx.db
      .insert(ctx.users)
      .values({
        name: 'Bridge Customer',
        email: bridgeEmail,
        documentNumber: `977${String(parseInt(rand.slice(0, 6), 16)).padStart(8, '0')}`,
      })
      .returning();
    bridgeProfileId = legacy!.id;

    // Same email, NEW IdP subject — the existing bank profile must absorb the
    // OIDC identity (link by email), not create a second profile.
    const token = await ctx.mintToken({
      sub: randomUUID(),
      email: bridgeEmail,
      name: 'Bridge Customer',
    });
    const res = await ctx.app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().user.id).toBe(bridgeProfileId);

    const [row] = await ctx.db
      .select()
      .from(ctx.users)
      .where(eq(ctx.users.id, bridgeProfileId));
    expect(row!.externalId).not.toBeNull();
    // The legacy profile data (document number) survives the link untouched.
    expect(row!.documentNumber).not.toBeNull();
  });

  it('4. An email already linked to a DIFFERENT IdP identity is refused (no takeover)', async () => {
    // bridgeEmail is now linked to the subject minted in test 3 — a token
    // claiming the same email with a different subject must not bridge in.
    const token = await ctx.mintToken({ sub: randomUUID(), email: bridgeEmail });
    const res = await ctx.app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.statusCode).toBe(401);
  });

  it('5. Role gating: plain customers get 403 on the ops surface; staff roles pass', async () => {
    const plain = await ctx.mintToken({
      sub: randomUUID(),
      email: `oidc.plain.${rand}@aegis.bank`,
    });
    const forbidden = await ctx.app.inject({
      method: 'GET',
      url: '/api/ops/ledger/verify-chain',
      headers: { authorization: `Bearer ${plain}` },
    });
    expect(forbidden.statusCode).toBe(403);

    const ops = await ctx.mintToken({
      sub: randomUUID(),
      email: `oidc.ops.${rand}@aegis.bank`,
      roles: ['ops'],
    });
    const allowed = await ctx.app.inject({
      method: 'GET',
      url: '/api/ops/ledger/verify-chain',
      headers: { authorization: `Bearer ${ops}` },
    });
    expect(allowed.statusCode).toBe(200);
    expect(allowed.json().valid).toBe(true);

    const admin = await ctx.mintToken({
      sub: randomUUID(),
      email: `oidc.admin.${rand}@aegis.bank`,
      roles: ['admin'],
    });
    const adminRes = await ctx.app.inject({
      method: 'GET',
      url: '/api/ops/reconciliation/breaks',
      headers: { authorization: `Bearer ${admin}` },
    });
    expect(adminRes.statusCode).toBe(200);
  });

  it('6. Wrong issuer and expired tokens are rejected (fail closed)', async () => {
    const wrongIssuer = await ctx.mintToken({
      sub: randomUUID(),
      email: `oidc.evil.${rand}@aegis.bank`,
      issuer: 'http://127.0.0.1:1/realms/evil',
    });
    const evil = await ctx.app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: `Bearer ${wrongIssuer}` },
    });
    expect(evil.statusCode).toBe(401);

    const expired = await ctx.mintToken({
      sub: randomUUID(),
      email: `oidc.expired.${rand}@aegis.bank`,
      expiresIn: -30,
    });
    const expiredRes = await ctx.app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: `Bearer ${expired}` },
    });
    expect(expiredRes.statusCode).toBe(401);
  });
});