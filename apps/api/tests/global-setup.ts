/**
 * Vitest global setup — runs ONCE before any test worker starts.
 *
 * This is the SINGLE seed point for the shared test database (ADR-010).
 * Per-suite seedDatabase() calls were removed: parallel workers racing
 * through the CRM seed's check-then-insert path caused transient
 * conflicts (a latent race — surfacing after the productization cleanup
 * shifted suite timings). One seed, before workers, no race.
 */

// Hermetic env for the seed: demo customers (Alice/Bob) are test fixtures.
// Set BEFORE the dynamic import so env.ts's parse observes them regardless
// of vitest test.env ordering — and so a developer .env can never leak
// test-relevant toggles into the suite.
process.env.NODE_ENV ??= 'test';
process.env.SEED_DEMO_DATA ??= 'true';
// Hermetic rate limiting: empty REDIS_URL = in-process limiter store.
process.env.REDIS_URL ??= '';
// Hermetic auth: empty KEYCLOAK_URL = legacy-only mode (no JWKS fetches,
// no Keycloak dependency — ADR-011 strangler keeps the suite hermetic).
process.env.KEYCLOAK_URL ??= '';
// Hermetic telemetry: empty OTEL endpoint = dormant path (no collector needed,
// ADR-012 12a). A developer .env that enables telemetry cannot leak in.
process.env.OTEL_EXPORTER_OTLP_ENDPOINT ??= '';

export async function setup(): Promise<void> {
  const { seedDatabase } = await import('../src/db/seed.js');
  const { queryClient } = await import('../src/db/index.js');
  await seedDatabase();
  await queryClient.end();
}