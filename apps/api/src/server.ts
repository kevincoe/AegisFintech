import { env } from './config/env.js';
import { buildApp } from './app.js';
import { seedDatabase } from './db/seed.js';
import { startMarketTicker } from './modules/market/engine.js';
import { runReconciliation } from './domain/reconciliation/reconcile.js';
import { sweepExpiredComplianceHolds } from './modules/trading/hold-expiry.js';
import { relayOutboxEvents } from './domain/outbox/relay.js';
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

/**
 * ADR-006: periodic reconciliation worker — folds the immutable ledger and
 * compares it against materialized balances (drift detection) plus the global
 * closed-loop zero-sum tripwire. Runs at boot and on a fixed interval.
 */
function runReconciliationSafely(): void {
  runReconciliation()
    .then((summary) => {
      if (summary.breaksOpened > 0 || summary.breaksResolved > 0) {
        console.log(
          `🔍 Reconciliation: ${summary.accountsChecked} accounts checked, ` +
            `${summary.breaksOpened} break(s) opened, ${summary.breaksResolved} resolved, ` +
            `${summary.openBreaksTotal} open.`
        );
      }
    })
    .catch((err) => console.error('❌ Reconciliation run failed:', err));
}

/**
 * ADR-007: compliance hold expiry sweeper — cancels PENDING_COMPLIANCE_APPROVAL
 * orders whose `hold_expires_at` lapsed and releases their cash/share escrow.
 */
function runHoldSweepSafely(): void {
  sweepExpiredComplianceHolds()
    .then((sweep) => {
      if (sweep.expiredCount > 0) {
        console.log(`⏳ Hold sweeper expired ${sweep.expiredCount} compliance hold(s).`);
      }
    })
    .catch((err) => console.error('❌ Compliance hold sweep failed:', err));
}

/**
 * ADR-009: transactional outbox relay — publishes atomically-written events
 * to in-process consumers (at-least-once; consumers dedupe on event id).
 */
function runOutboxRelaySafely(): void {
  relayOutboxEvents()
    .then((published) => {
      if (published > 0) {
        console.log(`📤 Outbox relay published ${published} event(s).`);
      }
    })
    .catch((err) => console.error('❌ Outbox relay failed:', err));
}

async function bootstrap() {
  await seedDatabase();
  const app = await buildApp({ logger: true });

  startMarketTicker(env.MARKET_TICK_INTERVAL_MS);

  runHoldSweepSafely();
  setInterval(runHoldSweepSafely, 30_000);

  runOutboxRelaySafely();
  setInterval(runOutboxRelaySafely, env.OUTBOX_RELAY_INTERVAL_MS);

  runReconciliationSafely();
  setInterval(runReconciliationSafely, env.RECONCILIATION_INTERVAL_MS);

  runRetentionSweep();
  setInterval(runRetentionSweep, 3_600_000);

  await app.listen({ port: env.PORT, host: '0.0.0.0' });
  console.log(`🚀 Aegis FinTech API running on http://localhost:${env.PORT}`);
}

bootstrap().catch((err) => {
  console.error('❌ Failed to start Aegis FinTech API:', err);
  process.exit(1);
});