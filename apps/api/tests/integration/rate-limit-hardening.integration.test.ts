import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import { createOidcSuiteContext, type OidcSuiteContext } from '../helpers/oidc-suite.js';

/**
 * CodeQL remediation (PR #2):
 *
 * - #7 / #8 (js/missing-rate-limiting): every route that performs expensive
 *   work carries a budget — a global per-IP cap (300/min) plus per-route caps
 *   on the O(rows) chain-verification audit, SSE connection churn,
 *   reconciliation runs, and /metrics. The 429 response carries a
 *   `retry-after` header.
 * - #9 / #10 (js/user-controlled-bypass): the logout surface these alerts
 *   flagged no longer exists — ADR-011 moved session revocation to the IdP
 *   (Keycloak end-session); there is no app-side revocation write to steer.
 *
 * Each test builds a DEDICATED app instance: the in-memory limiter lives per
 * app, and all inject calls share 127.0.0.1 — a fresh instance keeps one
 * test's budget consumption from polluting another's assertions.
 *
 * ADR-011: identities are OIDC — the ops surface requires the `ops` realm
 * role, which these fixture tokens carry. Brute-force protection on the
 * credential surface is the IdP's now (Keycloak lockouts), not this API's.
 */
describe('Aegis FinTech — Rate Limiting Hardening (CodeQL #7/#8)', () => {
  let ctx: OidcSuiteContext;
  let staffToken = '';

  beforeAll(async () => {
    ctx = await createOidcSuiteContext();
    staffToken = await ctx.mintToken({
      sub: randomUUID(),
      // Unique per run — a fixed email would collide with the previous run's
      // linked identity (the anti-takeover guard refuses re-links).
      email: `rate.limit.${randomUUID()}@aegis.bank`,
      name: 'Rate Limit Auditor',
      roles: ['ops'],
    });
    await ctx.activate(staffToken);
  });

  afterAll(async () => {
    await ctx?.close();
  });

  it('1. the O(rows) verify-chain audit is capped: 10 runs/min per IP, then 429 + retry-after', async () => {
    const app = await ctx.createApp();
    try {
      let firstValid: unknown;
      for (let i = 0; i < 10; i++) {
        const res = await app.inject({
          method: 'GET',
          url: '/api/ops/ledger/verify-chain',
          headers: { authorization: `Bearer ${staffToken}` },
        });
        expect(res.statusCode).toBe(200);
        if (i === 0) firstValid = res.json().valid;
      }
      expect(firstValid).toBe(true);

      const blocked = await app.inject({
        method: 'GET',
        url: '/api/ops/ledger/verify-chain',
        headers: { authorization: `Bearer ${staffToken}` },
      });
      expect(blocked.statusCode).toBe(429);
      expect(blocked.headers['retry-after']).toBeDefined();
      expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
    } finally {
      await app.close();
    }
  });

  it('2. per-route budgets are isolated: exhausting verify-chain does not exhaust /metrics', async () => {
    const app = await ctx.createApp();
    try {
      // Burn the verify-chain budget completely (10 allowed + 1 blocked = 11).
      for (let i = 0; i < 11; i++) {
        await app.inject({
          method: 'GET',
          url: '/api/ops/ledger/verify-chain',
          headers: { authorization: `Bearer ${staffToken}` },
        });
      }
      const chainBlocked = await app.inject({
        method: 'GET',
        url: '/api/ops/ledger/verify-chain',
        headers: { authorization: `Bearer ${staffToken}` },
      });
      expect(chainBlocked.statusCode).toBe(429);

      // The /metrics route has its OWN child store — still fully available.
      const metrics = await app.inject({
        method: 'GET',
        url: '/metrics',
        headers: { authorization: `Bearer ${staffToken}` },
      });
      expect(metrics.statusCode).toBe(200);
      expect(metrics.headers['content-type']).toContain('text/plain');
    } finally {
      await app.close();
    }
  });

  it('3. unauthenticated requests are rejected before any budget is spent', async () => {
    const app = await ctx.createApp();
    try {
      const me = await app.inject({ method: 'GET', url: '/api/auth/me' });
      expect(me.statusCode).toBe(401);

      const chain = await app.inject({
        method: 'GET',
        url: '/api/ops/ledger/verify-chain',
      });
      expect(chain.statusCode).toBe(401);

      // Garbage bearer tokens fail closed too (JWKS verification rejects them).
      const garbage = await app.inject({
        method: 'GET',
        url: '/api/auth/me',
        headers: { authorization: 'Bearer not.a.real.token' },
      });
      expect(garbage.statusCode).toBe(401);
    } finally {
      await app.close();
    }
  });
});