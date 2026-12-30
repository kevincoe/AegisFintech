import { z } from 'zod';
import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * Loads `.env` from workspace root if present using native Node capabilities
 * (AGENTS.md §2.3: Dependency Economy — no need for `dotenv` package).
 */
function loadDotEnvIfNeeded(): void {
  const candidates = [
    resolve(process.cwd(), '.env'),
    resolve(process.cwd(), '../../.env'),
  ];
  for (const envPath of candidates) {
    if (existsSync(envPath)) {
      const content = readFileSync(envPath, 'utf-8');
      for (const rawLine of content.split('\n')) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#')) continue;
        const eqIdx = line.indexOf('=');
        if (eqIdx === -1) continue;
        const key = line.slice(0, eqIdx).trim();
        const val = line.slice(eqIdx + 1).trim();
        if (process.env[key] === undefined) {
          process.env[key] = val;
        }
      }
      break;
    }
  }
}

loadDotEnvIfNeeded();

// ADR-010 / production constitution: secrets fail fast. In production there
// are NO defaults for security-relevant configuration — missing or weak
// values crash boot. Development/test keep documented local conveniences.
const isProduction = process.env.NODE_ENV === 'production';

const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3333),
  DATABASE_URL: isProduction
    ? z.url('DATABASE_URL must be a valid PostgreSQL connection string')
    : z
        .url('DATABASE_URL must be a valid PostgreSQL connection string')
        .default('postgresql://aegis:aegis_dev_password@localhost:5432/aegis_fintech'),
  // ADR-011: no JWT signing secret — the IdP owns signing; the API verifies
  // via JWKS (RS256). The hand-rolled HS256 secret was retired with the
  // legacy auth path.
  // ADR-010/011: Redis for the rate-limit store (+ future broker bridge).
  // Mandatory in production (multi-instance correctness); optional in dev —
  // unset falls back to the in-process limiter (hermetic tests).
  REDIS_URL: isProduction
    ? z.string().min(1, 'REDIS_URL is mandatory in production')
    : z.string().optional(),
  // ADR-011: Keycloak OIDC issuer. The API is an OIDC resource server — it
  // verifies access tokens against this realm's JWKS (RS256, issuer-pinned,
  // fail-closed; core/identity.ts). Mandatory in production (no default) so a
  // misconfigured deployment fails boot rather than 401-ing every request.
  // Unset/empty in dev/test leaves OIDC verification unconfigured (hermetic
  // tests stay Keycloak-free; authenticated requests fail closed with 401).
  KEYCLOAK_URL: isProduction
    ? z.url('KEYCLOAK_URL is mandatory in production (no default)')
    : z
        .union([z.literal(''), z.url()])
        .optional()
        .transform((value) => (value && value.length > 0 ? value : undefined)),
  // Expected `azp` (authorized party) for Keycloak access tokens — the client
  // the SPA/tests authenticate through. Unset = accept any client of the realm.
  KEYCLOAK_CLIENT_ID: z
    .union([z.literal(''), z.string().min(1)])
    .optional()
    .transform((value) => (value && value.length > 0 ? value : undefined)),
  CORS_ORIGIN: isProduction
    ? z.string().min(1, 'CORS_ORIGIN is mandatory in production (comma-separated allowlist)')
    : z.string().default('http://localhost:5173'),
  // ADR-010 §4 (Phase 1d): trust X-Forwarded-* headers from the reverse proxy
  // in front of the API (the production topology serves the SPA via nginx,
  // which proxies /api — see infra/docker/nginx.conf). Without this, request.ip
  // is the proxy container's address and EVERY client shares one rate-limit
  // bucket. Only enable when the API is reachable exclusively through the
  // proxy: a directly-exposed API with this on lets clients spoof XFF and
  // bypass per-IP limits. Default false = fail-closed (dev/test connect
  // directly). Parsed as an explicit enum — never Boolean(string), which would
  // turn the literal 'false' into true.
  TRUST_PROXY: z
    .enum(['true', 'false'])
    .default('false')
    .transform((value) => value === 'true'),
  // ADR-010: demo customers (Alice/Bob fixtures) are test/dev infrastructure
  // only — production never seeds them. Integration tests enable this via
  // vitest's hermetic env.
  SEED_DEMO_DATA: z
    .enum(['true', 'false'])
    .default('false')
    .transform((value) => value === 'true'),
  MARKET_TICK_INTERVAL_MS: z.coerce.number().int().min(500).default(2500),
  // ADR-005: Idempotency keys are a finite-window contract (Stripe uses 24h, settlement APIs 48h).
  // Records older than this window are purged so keys stop acting as permanent deduplication.
  IDEMPOTENCY_TTL_HOURS: z.coerce.number().int().min(1).default(24),
  // ADR-006: how often the reconciliation worker folds the immutable ledger and
  // compares it against materialized balances (drift detection).
  RECONCILIATION_INTERVAL_MS: z.coerce.number().int().min(1000).default(60_000),
  // ADR-007: compliance holds (PENDING_COMPLIANCE_APPROVAL) are finite — orders
  // awaiting supervisory sign-off beyond this window are auto-cancelled and their
  // escrow released by the hold-expiry sweeper.
  COMPLIANCE_HOLD_TTL_HOURS: z.coerce.number().int().min(1).default(24),
  // ADR-009: how often the transactional outbox relay publishes pending events.
  OUTBOX_RELAY_INTERVAL_MS: z.coerce.number().int().min(500).default(5_000),
  // ==========================================================================
  // ADR-012 (Phase 12a) — OpenTelemetry observability configuration.
  //
  // Failure behavior (ADR-012 §8): INVALID values crash boot (zod fail-fast);
  // an ABSENT endpoint disables export in dev/test (one boot warning from
  // core/telemetry.ts) but is a boot ERROR in production — telemetry is
  // mandatory there, so the endpoint has no default in prod.
  // ==========================================================================
  OTEL_SERVICE_NAME: z.string().min(1).default('aegis-api'),
  OTEL_EXPORTER_OTLP_ENDPOINT: isProduction
    ? z.url('OTEL_EXPORTER_OTLP_ENDPOINT is mandatory in production (no default)')
    : z
        .union([z.literal(''), z.url()])
        .optional()
        .transform((value) => (value && value.length > 0 ? value : undefined)),
  // Per-signal gates: the endpoint is the master switch; these disable a single
  // signal. Both default ON when an endpoint is present. Invalid values crash.
  OTEL_TRACES_ENABLED: z
    .enum(['true', 'false'])
    .default('true')
    .transform((value) => value === 'true'),
  OTEL_METRICS_ENABLED: z
    .enum(['true', 'false'])
    .default('true')
    .transform((value) => value === 'true'),
  // Head-sampling ratio, validated here (fail-fast). The sampler + money-path
  // policy (ADR-012 §5) is wired in Phase 12f — 12a emits no spans, so the
  // SDK default sampler stands for now.
  OTEL_TRACES_SAMPLER_RATIO: z.coerce.number().min(0).max(1).default(1),
  // ==========================================================================
  // ADR-014 (Phase 2a) — Money rail + market data feed provider seams.
  //
  // simulated = default (internal ledger settlement / random-walk engine).
  // psp-sandbox / rest = external provider seams: config-selectable only when
  // keys exist (ADR-010 §1) — the post-parse guard below fail-fasts at boot
  // when a provider is selected without credentials. Going live is a
  // configuration + contract-test exercise, not a rewrite.
  // ==========================================================================
  RAIL_PROVIDER: z.enum(['simulated', 'psp-sandbox']).default('simulated'),
  RAIL_PSP_BASE_URL: z
    .union([z.literal(''), z.url()])
    .optional()
    .transform((value) => (value && value.length > 0 ? value : undefined)),
  RAIL_PSP_API_KEY: z.string().min(1).optional(),
  MARKET_FEED_PROVIDER: z.enum(['simulated', 'rest']).default('simulated'),
  MARKET_FEED_BASE_URL: z
    .union([z.literal(''), z.url()])
    .optional()
    .transform((value) => (value && value.length > 0 ? value : undefined)),
  MARKET_FEED_API_KEY: z.string().min(1).optional(),
});

const parsed = EnvSchema.safeParse(process.env);
if (!parsed.success) {
  console.error('❌ Invalid environment configuration:', parsed.error.flatten().fieldErrors);
  process.exit(1);
}

// ADR-014 (Phase 2a): provider seams are config-selectable only when keys
// exist (ADR-010 §1) — selecting one without credentials crashes boot instead
// of failing on the first request.
if (
  parsed.data.RAIL_PROVIDER === 'psp-sandbox' &&
  (!parsed.data.RAIL_PSP_BASE_URL || !parsed.data.RAIL_PSP_API_KEY)
) {
  console.error(
    '❌ RAIL_PROVIDER=psp-sandbox requires RAIL_PSP_BASE_URL + RAIL_PSP_API_KEY ' +
      '(ADR-010 §1: PSP seams are config-selectable only when keys exist).'
  );
  process.exit(1);
}
if (
  parsed.data.MARKET_FEED_PROVIDER === 'rest' &&
  (!parsed.data.MARKET_FEED_BASE_URL || !parsed.data.MARKET_FEED_API_KEY)
) {
  console.error(
    '❌ MARKET_FEED_PROVIDER=rest requires MARKET_FEED_BASE_URL + MARKET_FEED_API_KEY ' +
      '(ADR-010 §1: feed seams are config-selectable only when keys exist).'
  );
  process.exit(1);
}

export const env = parsed.data;
