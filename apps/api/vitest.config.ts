import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // ADR-009 / test-infra: seed the shared dev database exactly once before
    // parallel workers start — see tests/global-setup.ts
    globalSetup: ['./tests/global-setup.ts'],
    // ADR-011: per-file OIDC issuer — starts BEFORE the test file's module
    // graph evaluates so statically-imported src modules see the issuer URL
    // when env.ts parses (tests/setup-oidc.ts).
    setupFiles: ['./tests/setup-oidc.ts'],
    // ADR-010: hermetic test environment — tests never depend on the
    // developer's .env. SEED_DEMO_DATA enables the Alice/Bob fixtures that
    // integration suites use as counterparties (production never seeds them).
    env: {
      NODE_ENV: 'test',
      DATABASE_URL: 'postgresql://aegis:aegis_dev_password@localhost:5432/aegis_fintech',
      SEED_DEMO_DATA: 'true',
      // Empty = in-process rate-limit store: tests stay hermetic regardless
      // of the developer's .env (loadDotEnvIfNeeded never overrides a defined key).
      REDIS_URL: '',
      // Empty/unset = legacy-only auth mode: the OIDC/JWKS path stays dormant
      // so the suite never needs a running Keycloak (ADR-011 strangler).
      KEYCLOAK_URL: '',
      // Empty = telemetry disabled (ADR-012 12a): the dormant path is what the
      // suite exercises, so it never needs a running OTLP collector — and a
      // developer .env that enables telemetry cannot leak into the hermetic run.
      OTEL_EXPORTER_OTLP_ENDPOINT: '',
    },
  },
});