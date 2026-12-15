import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createHmac, randomBytes } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { buildApp } from '../../src/app.js';
import { env } from '../../src/config/env.js';
import { db, queryClient } from '../../src/db/index.js';
import { users } from '../../src/db/schema.js';

/**
 * CodeQL alert remediation (PR #2):
 *
 * - #7 / #8 (js/missing-rate-limiting): every route that performs expensive
 *   work now carries a budget — a global per-IP cap (300/min) plus per-route
 *   caps on the auth brute-force surfaces, the O(rows) chain-verification
 *   audit, SSE connection churn, reconciliation runs, and /metrics.
 * - #9 (js/user-controlled-bypass): logout is now authenticated (requireAuth)
 *   and the jti revocation write is tied to the authenticated principal —
 *   a caller can only ever revoke their OWN session.
 *
 * Each test builds a DEDICATED app instance: the in-memory limiter lives per
 * app, and all inject calls share 127.0.0.1 — a fresh instance keeps one
 * test's budget consumption from polluting another's assertions.
 */
describe('Aegis FinTech — Rate Limiting & Logout Hardening (CodeQL #7/#8/#9)', () => {
  beforeAll(async () => {
  });

  afterAll(async () => {
    await queryClient.end();
  });

  it('1. login brute-force surface is capped: 10 attempts/min per IP, then 429 + retry-after', async () => {
    const app = await buildApp({ logger: false });
    await app.ready();
    try {
      let lastWithinBudget = 0;
      for (let i = 0; i < 10; i++) {
        const res = await app.inject({
          method: 'POST',
          url: '/api/auth/login',
          payload: { email: 'alice@aegis.bank', password: 'definitely-wrong' },
        });
        lastWithinBudget = res.statusCode;
      }
      // Within budget: rejected for bad credentials, never rate-limited.
      expect(lastWithinBudget).toBe(401);

      const blocked = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { email: 'alice@aegis.bank', password: 'definitely-wrong' },
      });
      expect(blocked.statusCode).toBe(429);
      expect(blocked.headers['retry-after']).toBeDefined();
      expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
    } finally {
      await app.close();
    }
  });

  it('2. the O(rows) verify-chain audit is capped: 10 runs/min per IP, then 429', async () => {
    const app = await buildApp({ logger: false });
    await app.ready();
    try {
      const rand = randomBytes(4).toString('hex');
      const randDocNum = String(parseInt(rand.slice(0, 6), 16)).padStart(8, '0');
      const reg = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: {
          name: 'Chain Auditor',
          email: `chain.auditor.${rand}@aegis.bank`,
          documentNumber: `977${randDocNum}`,
          password: 'password123',
        },
      });
      expect(reg.statusCode).toBe(201);
      const token = reg.json().token as string;
      // ADR-011: the ops surface is role-gated — promote this fixture user to
      // the staff ops role (the legacy auth path reads users.role per request).
      await db.update(users).set({ role: 'ops' }).where(eq(users.id, reg.json().user.id));

      let firstValid: unknown;
      for (let i = 0; i < 10; i++) {
        const res = await app.inject({
          method: 'GET',
          url: '/api/ops/ledger/verify-chain',
          headers: { authorization: `Bearer ${token}` },
        });
        expect(res.statusCode).toBe(200);
        if (i === 0) firstValid = res.json().valid;
      }
      expect(firstValid).toBe(true);

      const blocked = await app.inject({
        method: 'GET',
        url: '/api/ops/ledger/verify-chain',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(blocked.statusCode).toBe(429);
      expect(blocked.headers['retry-after']).toBeDefined();
    } finally {
      await app.close();
    }
  });

  it('3. per-route budgets are isolated: exhausting login does not exhaust verify-chain', async () => {
    const app = await buildApp({ logger: false });
    await app.ready();
    try {
      const login = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { email: 'alice@aegis.bank', password: 'password123' },
      });
      expect(login.statusCode).toBe(200);
      const token = login.json().token as string;

      // Burn the login budget completely (10 allowed + 1 blocked = 11).
      for (let i = 0; i < 11; i++) {
        await app.inject({
          method: 'POST',
          url: '/api/auth/login',
          payload: { email: 'alice@aegis.bank', password: 'definitely-wrong' },
        });
      }
      const loginBlocked = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { email: 'alice@aegis.bank', password: 'password123' },
      });
      expect(loginBlocked.statusCode).toBe(429);

      // The verify-chain route has its OWN store (per-route child store) —
      // still fully available even though login is exhausted.
      const chain = await app.inject({
        method: 'GET',
        url: '/api/ops/ledger/verify-chain',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(chain.statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });

  it('4. logout requires authentication (CodeQL #9: no anonymous revocation writes)', async () => {
    const app = await buildApp({ logger: false });
    await app.ready();
    try {
      const anon = await app.inject({ method: 'POST', url: '/api/auth/logout' });
      expect(anon.statusCode).toBe(401);

      const garbage = await app.inject({
        method: 'POST',
        url: '/api/auth/logout',
        headers: { authorization: 'Bearer not.a.real.token' },
      });
      expect(garbage.statusCode).toBe(401);
    } finally {
      await app.close();
    }
  });

  it('5. logout revokes only the caller’s own session — cross-user revocation is impossible', async () => {
    const app = await buildApp({ logger: false });
    await app.ready();
    try {
      const aliceRes = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { email: 'alice@aegis.bank', password: 'password123' },
      });
      const bobRes = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { email: 'bob@aegis.bank', password: 'password123' },
      });
      expect(aliceRes.statusCode).toBe(200);
      expect(bobRes.statusCode).toBe(200);
      const aliceToken = aliceRes.json().token as string;
      const bobToken = bobRes.json().token as string;

      // Both sessions start valid.
      const aliceBefore = await app.inject({
        method: 'GET',
        url: '/api/auth/me',
        headers: { authorization: `Bearer ${aliceToken}` },
      });
      expect(aliceBefore.statusCode).toBe(200);

      // Bob logs out with his own Bearer token.
      const logout = await app.inject({
        method: 'POST',
        url: '/api/auth/logout',
        headers: { authorization: `Bearer ${bobToken}` },
      });
      expect(logout.statusCode).toBe(200);

      // Bob's presented jti is genuinely revoked (ADR-005 semantics preserved).
      const bobAfter = await app.inject({
        method: 'GET',
        url: '/api/auth/me',
        headers: { authorization: `Bearer ${bobToken}` },
      });
      expect(bobAfter.statusCode).toBe(401);

      // Alice's session is untouched: the revocation write is tied to the
      // authenticated principal (payload.sub === request.authUser.id), never
      // steered at another user’s jti by presented-token trickery.
      const aliceAfter = await app.inject({
        method: 'GET',
        url: '/api/auth/me',
        headers: { authorization: `Bearer ${aliceToken}` },
      });
      expect(aliceAfter.statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });

  it('6. revocability is a mandatory invariant: a signed token WITHOUT jti is rejected (401)', async () => {
    const app = await buildApp({ logger: false });
    await app.ready();
    try {
      // Hand-craft a validly-signed HS256 token lacking the `jti` claim — the
      // legacy shape. requireAuth must reject it: a session that cannot be
      // blacklisted is not an acceptable authenticated session (ADR-005 +
      // CodeQL #10 remediation).
      const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
      const now = Math.floor(Date.now() / 1000);
      const payload = Buffer.from(
        JSON.stringify({
          sub: 'legacy-user-id',
          email: 'legacy@aegis.bank',
          name: 'Legacy Session',
          iat: now,
          exp: now + 3600,
        })
      ).toString('base64url');
      const signature = createHmac('sha256', env.JWT_SECRET)
        .update(`${header}.${payload}`)
        .digest('base64url');
      const legacyToken = `${header}.${payload}.${signature}`;

      const me = await app.inject({
        method: 'GET',
        url: '/api/auth/me',
        headers: { authorization: `Bearer ${legacyToken}` },
      });
      expect(me.statusCode).toBe(401);

      const logout = await app.inject({
        method: 'POST',
        url: '/api/auth/logout',
        headers: { authorization: `Bearer ${legacyToken}` },
      });
      expect(logout.statusCode).toBe(401);
    } finally {
      await app.close();
    }
  });
});