import { startTestOidcIssuer, type TestOidcIssuer } from './helpers/test-oidc.js';

/**
 * ADR-011 — per-test-file OIDC setup (vitest setupFile).
 *
 * Starts the local test issuer and points KEYCLOAK_URL at it BEFORE the test
 * file's module graph evaluates. This ordering is load-bearing: env.ts parses
 * ONCE per module registry, and statically-imported src modules (domain
 * helpers, db layer) pull it in at collection time — they must see the
 * issuer URL, not the hermetic '' pin. Vitest evaluates setupFiles before the
 * test file module, so the ordering holds regardless of import order.
 *
 * One issuer per test file (fresh module registry per file): the ephemeral
 * port keeps parallel workers collision-free.
 */
const issuer: TestOidcIssuer = await startTestOidcIssuer();
process.env.KEYCLOAK_URL = issuer.url;

export function getTestOidcIssuer(): TestOidcIssuer {
  return issuer;
}

export async function stopTestOidcIssuer(): Promise<void> {
  await issuer.stop();
}