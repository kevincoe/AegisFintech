import { env } from './config/env.js';
import { buildApp } from './app.js';
import { seedDatabase } from './db/seed.js';
import { startMarketTicker } from './modules/market/engine.js';
import { purgeExpiredIdempotencyRecords, purgeExpiredRevocations } from './core/retention.js';

/**
 * ADR-005: hourly retention sweep — idempotency keys honor a finite window
 * (IDEMPOTENCY_TTL_HOURS) and stale revocation records are purged.
 */
function runRetentionSweep(): void {
  purgeExpiredIdempotencyRecords()
    .then((purged) => {
      if (purged > 0) {
        console.log(`🧹 Retention sweep purged ${purged} expired idempotency record(s).`);
      }
    })
    .catch((err) => console.error('❌ Idempotency retention sweep failed:', err));

  purgeExpiredRevocations().catch((err) => console.error('❌ Revocation retention sweep failed:', err));
}

async function bootstrap() {
  await seedDatabase();
  const app = await buildApp({ logger: true });

  startMarketTicker(env.MARKET_TICK_INTERVAL_MS);

  runRetentionSweep();
  setInterval(runRetentionSweep, 3_600_000);

  await app.listen({ port: env.PORT, host: '0.0.0.0' });
  console.log(`🚀 Aegis FinTech API running on http://localhost:${env.PORT}`);
}

bootstrap().catch((err) => {
  console.error('❌ Failed to start Aegis FinTech API:', err);
  process.exit(1);
});