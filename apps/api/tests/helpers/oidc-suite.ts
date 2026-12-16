import type { TestOidcIssuer } from './test-oidc.js';
import { getTestOidcIssuer, stopTestOidcIssuer } from '../setup-oidc.js';

/**
 * ADR-011 — shared OIDC suite context for the integration tests.
 *
 * After the legacy-auth retirement (Phase 1c-4) EVERY authenticated test
 * identity is an OIDC identity: mint a token with the local test issuer, and
 * the first authenticated request JIT-provisions the bank profile (accounts +
 * welcome capital + KYC/suitability defaults) exactly like a real first
 * login. `activate` performs that first request.
 *
 * The app module graph is imported DYNAMICALLY after KEYCLOAK_URL is pointed
 * at the test issuer — vitest isolates the module registry per test file, so
 * the hermetic pin of any other suite is untouched.
 */
export interface OidcSuiteContext {
  issuer: TestOidcIssuer;
  app: import('fastify').FastifyInstance;
  db: typeof import('../../src/db/index.js').db;
  queryClient: typeof import('../../src/db/index.js').queryClient;
  users: typeof import('../../src/db/schema.js').users;
  /** Mint an RS256 access token (the test issuer's local key). */
  mintToken: TestOidcIssuer['mintToken'];
  /**
   * A FRESH app instance — for tests that need an isolated rate-limit store
   * (the in-memory limiter lives per app; budgets must not leak between
   * tests sharing 127.0.0.1).
   */
  createApp: () => Promise<import('fastify').FastifyInstance>;
  /**
   * First authenticated request — JIT-provisions the identity's bank profile
   * (idempotent: subsequent calls just re-resolve the link).
   */
  activate: (token: string) => Promise<void>;
  /** Tear down app + DB pool + issuer. */
  close: () => Promise<void>;
}

export async function createOidcSuiteContext(): Promise<OidcSuiteContext> {
  // The issuer is started by the per-file setupFile (tests/setup-oidc.ts)
  // BEFORE this module graph evaluates — KEYCLOAK_URL already points at it;
  // re-assert defensively for module-registry ordering.
  const issuer = getTestOidcIssuer();
  process.env.KEYCLOAK_URL = issuer.url;

  const { buildApp } = await import('../../src/app.js');
  const { db, queryClient } = await import('../../src/db/index.js');
  const { users } = await import('../../src/db/schema.js');

  const app = await buildApp({ logger: false });
  await app.ready();

  return {
    issuer,
    app,
    db,
    queryClient,
    users,
    mintToken: (options) => issuer.mintToken(options),
    createApp: async () => {
      const fresh = await buildApp({ logger: false });
      await fresh.ready();
      return fresh;
    },
    activate: async (token) => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/auth/me',
        headers: { authorization: `Bearer ${token}` },
      });
      if (res.statusCode !== 200) {
        throw new Error(`OIDC activation failed (${res.statusCode}): ${res.body}`);
      }
    },
    close: async () => {
      await app.close();
      await queryClient.end();
      await stopTestOidcIssuer();
    },
  };
}