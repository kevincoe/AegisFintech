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

const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3333),
  DATABASE_URL: z
    .string()
    .url('DATABASE_URL must be a valid PostgreSQL connection string')
    .default('postgresql://aegis:aegis_dev_password@localhost:5432/aegis_fintech'),
  JWT_SECRET: z
    .string()
    .min(16, 'JWT_SECRET must be at least 16 characters long')
    .default('aegis-fintech-study-case-super-secret-jwt-key-2026'),
  CORS_ORIGIN: z.string().default('http://localhost:5173'),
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
});

const parsed = EnvSchema.safeParse(process.env);
if (!parsed.success) {
  console.error('❌ Invalid environment configuration:', parsed.error.flatten().fieldErrors);
  process.exit(1);
}

export const env = parsed.data;
