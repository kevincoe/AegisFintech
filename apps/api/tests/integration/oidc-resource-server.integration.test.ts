import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomBytes, randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { startTestOidcIssuer, type TestOidcIssuer } from '../helpers/test-oidc.js';

/**
 * ADR-011 — OIDC resource server: JWKS verification, JIT provisioning, the
 * strangler email-link, and role gating — proven against a LOCAL test issuer
 * (hermetic: no Keycloak dependency). Real Keycloak is proven by the live
 * smoke (compose + `npm run kc:bootstrap`), not by this suite.
 *
 * The app module graph is imported DYNAMICALLY after KEYCLOAK_URL is pointed
 * at the test issuer — vitest isolates the module registry per test file, so
 * the hermetic KEYCLOAK_URL='' pin of every other suite is untouched.
 */
describe('Aegis FinTech — ADR-011 OIDC Resource Server', () => {
  let issuer: TestOidcIssuer;
  let app: import('fastify').FastifyInstance;
  let db: typeof import('../../src/db/index.js').db;
  let queryClient: typeof import('../../src/db/index.js').queryClient;
  let users: typeof import('../../src/db/schema.js').users;
  let buildApp: typeof import('../../src/app.js').buildApp;

  const rand = randomBytes(4).toString('hex');
  const bridgeEmail = `oidc.bridge.${rand}@aegis.bank`;
  let bridgeLegacyId = '';

  beforeAll(async () => {
    issuer = await startTestOidcIssuer();
    // Hermetic env pins KEYCLOAK_URL='' — override BEFORE the app module
    // graph parses env.ts (loadDotEnvIfNeeded never overrides a defined key,
    // so the developer's .env cannot leak in either).
    process.env.KEYCLOAK_URL = issuer.url;
    ({ buildApp } = await import('../../src/app.js'));
    ({ db, queryClient } = await import('../../src/db/index.js'));
    ({ users } = await import('../../src/db/schema.js'));
    app = await buildApp({ logger: false });
    await app.ready();
  });

  afterAll(async () => {
    await app?.close();
    await queryClient?.end();
    await issuer?.stop();
  });

  it('1. First OIDC login JIT-provisions the bank profile (accounts + welcome capital)', async () => {
    const sub = randomUUID();
    const email = `oidc.jit.${rand}@aegis.bank`;
    const token = await issuer.mintToken({ sub, email, name: 'JIT Customer' });

    const res = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.user.email).toBe(email);
    // OIDC identities arrive without local credentials or a document number —
    // the document number is collected via onboarding/complete (Phase 2 KYC).
    expect(body.user.documentNumber).toBeNull();
    // Full provisioning ran: BRL/USD/EUR checking accounts + welcome capital.
    expect(body.accounts).toHaveLength(3);

    const [row] = await db.select().from(users).where(eq(users.externalId, sub));
    expect(row).toBeDefined();
    expect(row!.passwordHash).toBeNull();
    expect(row!.documentNumber).toBeNull();
  });

  it('2. A second request reuses the profile (no duplicate provisioning)', async () => {
    const sub = randomUUID();
    const email = `oidc.twice.${rand}@aegis.bank`;
    const token = await issuer.mintToken({ sub, email });

    const first = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: `Bearer ${token}` },
    });
    const second = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(200);
    expect(second.json().user.id).toBe(first.json().user.id);

    const rows = await db.select().from(users).where(eq(users.email, email));
    expect(rows).toHaveLength(1);
  });

  it('3. A legacy row with the same email is linked to the IdP identity (strangler bridge)', async () => {
    const docNum = `977${String(parseInt(rand.slice(0, 6), 16)).padStart(8, '0')}`;
    const reg = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: {
        name: 'Bridge Customer',
        email: bridgeEmail,
        documentNumber: docNum,
        password: 'password123',
      },
    });
    expect(reg.statusCode).toBe(201);
    bridgeLegacyId = reg.json().user.id;

    // Same email, NEW IdP subject — the existing bank profile must absorb the
    // OIDC identity (link by email), not create a second profile.
    const token = await issuer.mintToken({ sub: randomUUID(), email: bridgeEmail, name: 'Bridge Customer' });
    const res = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().user.id).toBe(bridgeLegacyId);

    const [row] = await db.select().from(users).where(eq(users.id, bridgeLegacyId));
    expect(row!.externalId).not.toBeNull();
    // The legacy credential stays intact — the link adds the IdP subject only.
    expect(row!.passwordHash).not.toBeNull();
  });

  it('4. An email already linked to a DIFFERENT IdP identity is refused (no takeover)', async () => {
    // bridgeEmail is now linked to the subject minted in test 3 — a token
    // claiming the same email with a different subject must not bridge in.
    const token = await issuer.mintToken({ sub: randomUUID(), email: bridgeEmail });
    const res = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.statusCode).toBe(401);
  });

  it('5. Role gating: plain customers get 403 on the ops surface; staff roles pass', async () => {
    const plain = await issuer.mintToken({ sub: randomUUID(), email: `oidc.plain.${rand}@aegis.bank` });
    const forbidden = await app.inject({
      method: 'GET',
      url: '/api/ops/ledger/verify-chain',
      headers: { authorization: `Bearer ${plain}` },
    });
    expect(forbidden.statusCode).toBe(403);

    const ops = await issuer.mintToken({
      sub: randomUUID(),
      email: `oidc.ops.${rand}@aegis.bank`,
      roles: ['ops'],
    });
    const allowed = await app.inject({
      method: 'GET',
      url: '/api/ops/ledger/verify-chain',
      headers: { authorization: `Bearer ${ops}` },
    });
    expect(allowed.statusCode).toBe(200);
    expect(allowed.json().valid).toBe(true);

    const admin = await issuer.mintToken({
      sub: randomUUID(),
      email: `oidc.admin.${rand}@aegis.bank`,
      roles: ['admin'],
    });
    const adminRes = await app.inject({
      method: 'GET',
      url: '/api/ops/reconciliation/breaks',
      headers: { authorization: `Bearer ${admin}` },
    });
    expect(adminRes.statusCode).toBe(200);
  });

  it('6. Wrong issuer and expired tokens are rejected (fail closed)', async () => {
    const wrongIssuer = await issuer.mintToken({
      sub: randomUUID(),
      email: `oidc.evil.${rand}@aegis.bank`,
      issuer: 'http://127.0.0.1:1/realms/evil',
    });
    const evil = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: `Bearer ${wrongIssuer}` },
    });
    expect(evil.statusCode).toBe(401);

    const expired = await issuer.mintToken({
      sub: randomUUID(),
      email: `oidc.expired.${rand}@aegis.bank`,
      expiresIn: -30,
    });
    const expiredRes = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: `Bearer ${expired}` },
    });
    expect(expiredRes.statusCode).toBe(401);
  });

  it('7. Dual-accept: legacy HS256 tokens still work while Keycloak is configured', async () => {
    const docNum = `966${String(parseInt(rand.slice(2, 8), 16)).padStart(8, '0')}`;
    const reg = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: {
        name: 'Legacy Holdover',
        email: `oidc.legacy.${rand}@aegis.bank`,
        documentNumber: docNum,
        password: 'password123',
      },
    });
    expect(reg.statusCode).toBe(201);
    const legacyToken = reg.json().token;

    const res = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: `Bearer ${legacyToken}` },
    });
    expect(res.statusCode).toBe(200);

    // ...and legacy tokens are role-gated too: a plain customer (no staff
    // role column) cannot reach the ops surface.
    const opsRes = await app.inject({
      method: 'GET',
      url: '/api/ops/ledger/verify-chain',
      headers: { authorization: `Bearer ${legacyToken}` },
    });
    expect(opsRes.statusCode).toBe(403);
  });
});