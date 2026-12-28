import type { FastifyInstance } from 'fastify';
import { env } from './config/env.js';
import { buildApp } from './app.js';
import { seedDatabase } from './db/seed.js';
import { queryClient } from './db/index.js';
import { startMarketTicker, stopMarketTicker } from './modules/market/engine.js';
import { runReconciliation } from './domain/reconciliation/reconcile.js';
import { sweepExpiredComplianceHolds } from './modules/trading/hold-expiry.js';
import { relayOutboxEvents } from './domain/outbox/relay.js';
import { closeOutboxEventPublisher } from './domain/outbox/publisher.js';
import { purgeExpiredIdempotencyRecords } from './core/retention.js';
import { initTelemetry, type Telemetry } from './core/telemetry.js';

/**
 * ADR-005: hourly retention sweep — idempotency keys honor a finite window
 * (IDEMPOTENCY_TTL_HOURS). (ADR-011: the revocation sweep went with the
 * legacy jti blocklist — OIDC session revocation is the IdP's job.)
 */
function runRetentionSweep(): void {
  purgeExpiredIdempotencyRecords()
    .then((purged) => {
      if (purged > 0) {
        console.log(`🧹 Retention sweep purged ${purged} expired idempotency record(s).`);
      }
    })
    .catch((err) => console.error('❌ Idempotency retention sweep failed:', err));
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

// ============================================================================
// Graceful shutdown (ADR-010/011 operational baseline): SIGTERM/SIGINT stop
// the schedulers, drain in-flight HTTP requests (app.close), run onClose hooks
// (Redis quit), and close the PostgreSQL pool — no request or transaction is
// orphaned by a deploy.
// ============================================================================
const scheduledTasks: NodeJS.Timeout[] = [];
let app: FastifyInstance | null = null;
let telemetry: Telemetry | null = null;
let shuttingDown = false;

function schedule(task: () => void, intervalMs: number): void {
  scheduledTasks.push(setInterval(task, intervalMs));
}

async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`⏳ ${signal} received — draining connections…`);

  for (const timer of scheduledTasks) {
    clearInterval(timer);
  }
  stopMarketTicker();

  try {
    await app?.close(); // drains in-flight requests; onClose hooks close Redis
    await closeOutboxEventPublisher(); // closes the outbox broker bridge
    // ADR-012 §9: flush buffered telemetry AFTER drain + relay stop, so the
    // last spans describe a fully-closed process (never a half-closed one).
    await telemetry?.forceFlush();
    await queryClient.end(); // closes the PostgreSQL pool
    console.log('✅ Graceful shutdown complete.');
    process.exit(0);
  } catch (err) {
    console.error('❌ Error during shutdown:', err);
    process.exit(1);
  }
}

async function bootstrap(): Promise<void> {
  // ADR-012 §9: register the telemetry SDK before any work, so the pipeline is
  // live before the first request. No-op (dormant) when no endpoint is set.
  telemetry = initTelemetry();

  await seedDatabase();
  const instance = await buildApp({ logger: true });
  app = instance;

  startMarketTicker(env.MARKET_TICK_INTERVAL_MS);

  runHoldSweepSafely();
  schedule(runHoldSweepSafely, 30_000);

  runOutboxRelaySafely();
  schedule(runOutboxRelaySafely, env.OUTBOX_RELAY_INTERVAL_MS);

  runReconciliationSafely();
  schedule(runReconciliationSafely, env.RECONCILIATION_INTERVAL_MS);

  runRetentionSweep();
  schedule(runRetentionSweep, 3_600_000);

  await instance.listen({ port: env.PORT, host: '0.0.0.0' });
  console.log(`🚀 Aegis FinTech API running on http://localhost:${env.PORT}`);
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));

bootstrap().catch((err) => {
  console.error('❌ Failed to start Aegis FinTech API:', err);
  process.exit(1);
});