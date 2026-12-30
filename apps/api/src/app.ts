import Fastify, { type FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { Redis } from 'ioredis';
import cors from '@fastify/cors';
import rateLimit from '@fastify/rate-limit';
import { env } from './config/env.js';
import { db } from './db/index.js';
import { globalErrorHandler } from './core/errors.js';
import { getTelemetry, otelLogMixin } from './core/telemetry.js';
import { incrementCounter } from './core/metrics.js';
import { authRoutes } from './modules/auth/routes.js';
import { accountRoutes } from './modules/accounts/routes.js';
import { transferRoutes } from './modules/transfers/routes.js';
import { savingsRoutes } from './modules/savings/routes.js';
import { fxRoutes } from './modules/fx/routes.js';
import { tradingRoutes } from './modules/trading/routes.js';
import { crmRoutes } from './modules/crm/routes.js';
import { ledgerRoutes } from './modules/ledger/routes.js';
import { opsRoutes } from './modules/ops/routes.js';
import { pixRoutes } from './modules/pix/routes.js';

declare module 'fastify' {
  interface FastifyInstance {
    /**
     * Redis client backing the rate-limit store (ADR-010/011). `null` when
     * REDIS_URL is unset (dev/test fall back to the in-process limiter).
     * Closed by the onClose hook — graceful shutdown drains it.
     */
    redis: Redis | null;
  }
}

export async function buildApp(options?: { logger?: boolean }): Promise<FastifyInstance> {
  // ADR-012 §12b — when the OTel SDK is live, every log line emitted during a
  // request dispatch carries trace_id/span_id: @fastify/otel activates the
  // request span for the whole dispatch and the pino mixin below reads it.
  // Dormant telemetry (no endpoint) => no mixin => log lines are byte-identical
  // to the pre-12b output. server.ts runs initTelemetry() before buildApp(),
  // so the handle is always resolved by this point in the real boot order.
  const loggerEnabled = options?.logger ?? env.NODE_ENV === 'development';
  const telemetryEnabled = getTelemetry()?.isEnabled ?? false;

  const app = Fastify({
    // ADR-010 §4 (Phase 1d): behind the nginx reverse proxy, request.ip is
    // the proxy container's address unless X-Forwarded-* is trusted — the
    // rate limiter would share one bucket across all clients. Fail-closed
    // (default false); only set in topologies where the API is reachable
    // exclusively through the proxy. See env.ts TRUST_PROXY.
    trustProxy: env.TRUST_PROXY,
    logger: loggerEnabled ? (telemetryEnabled ? { mixin: otelLogMixin } : true) : false,
    // ADR-009: correlation ID — adopt the inbound x-request-id or mint one.
    // pino automatically includes request.id in every request-scoped log line.
    // ADR-012 §12b: the trace context JOINS this contract — x-request-id is
    // untouched (header in, header out, id in logs); trace_id/span_id are
    // additive fields for correlating with the span timeline.
    genReqId: (request) => {
      const incoming = request.headers['x-request-id'];
      return typeof incoming === 'string' && incoming.length > 0 && incoming.length <= 128
        ? incoming
        : randomUUID();
    },
  });

  // ADR-009: correlation header on every response + per-route HTTP counters
  app.addHook('onRequest', async (request, reply) => {
    reply.header('x-request-id', request.id);
  });

  app.addHook('onResponse', async (request, reply) => {
    incrementCounter('aegis_http_requests_total', {
      method: request.method,
      route: request.routeOptions?.url ?? 'unmatched',
      status: reply.statusCode,
    });
  });

  // ADR-005 (Phase 1 hardening): strict CORS allowlist. Reflecting ANY origin (`origin: true`)
  // on credentialed requests is a cross-site attack vector — the allowlist comes from the
  // validated CORS_ORIGIN env var (comma-separated list of trusted origins).
  await app.register(cors, {
    origin: env.CORS_ORIGIN.split(',')
      .map((origin) => origin.trim())
      .filter(Boolean),
    credentials: true,
  });

  // Note: the @fastify/cookie registration was retired with the legacy auth
  // path (ADR-011) — the IdP owns sessions; nothing sets app cookies anymore.

  // CodeQL js/missing-rate-limiting (alerts #7/#8) — global per-IP rate limit.
  // A banking API is a DoS target: every handler that touches PostgreSQL gets
  // a budget before it can spend database time. Expensive routes (hash-chain
  // verification, SSE, brute-force surfaces like login) tighten this further
  // per-route via `{ config: { rateLimit: { max, timeWindow } } }` route
  // options; the 429 response carries a `retry-after` header.
  // ADR-010/011: Redis-backed rate limiting when REDIS_URL is configured —
  // multi-instance correctness (a per-process in-memory store defeats the
  // cap behind a load balancer). Dev/test without REDIS_URL keep the
  // in-memory store (hermetic tests, zero infrastructure). The client is
  // closed by the onClose hook, so app.close() drains it cleanly.
  let redisClient: Redis | null = null;
  const rateLimitOptions: { max: number; timeWindow: string; redis?: Redis } = {
    max: 300,
    timeWindow: '1 minute',
  };
  if (env.REDIS_URL && env.REDIS_URL.length > 0) {
    redisClient = new Redis(env.REDIS_URL, {
      maxRetriesPerRequest: null,
      enableReadyCheck: true,
    });
    redisClient.on('error', (err) => {
      // Never crash the API on a Redis blip — log and let the plugin's
      // store errors surface per-request (fail-visible, not fail-silent).
      app.log.warn({ err }, 'Redis connection error (rate-limit store)');
    });
    rateLimitOptions.redis = redisClient;
  }
  app.decorate('redis', redisClient);
  app.addHook('onClose', async () => {
    await redisClient?.quit();
  });

  await app.register(rateLimit, rateLimitOptions);

  app.setErrorHandler(globalErrorHandler);

  // Liveness: the process is up. Readiness: dependencies reachable (DB, plus
  // Redis when configured) — orchestrators gate traffic on /ready, not /health.
  app.get('/health', async () => ({
    status: 'ok',
    service: 'aegis-fintech-api',
    timestamp: new Date().toISOString(),
  }));

  app.get('/ready', async (_request, reply) => {
    const checks: Record<string, 'ok' | 'fail'> = {};

    try {
      await db.execute(sql`SELECT 1`);
      checks.database = 'ok';
    } catch {
      checks.database = 'fail';
    }

    if (redisClient) {
      try {
        const pong = await redisClient.ping();
        checks.redis = pong === 'PONG' ? 'ok' : 'fail';
      } catch {
        checks.redis = 'fail';
      }
    }

    const healthy = Object.values(checks).every((state) => state === 'ok');
    return reply
      .status(healthy ? 200 : 503)
      .send({ status: healthy ? 'ok' : 'degraded', checks });
  });

  app.get('/api/health', async () => ({
    status: 'ok',
    service: 'aegis-fintech-api',
    timestamp: new Date().toISOString(),
  }));

  // Register Vertical Slice Feature Modules
  await app.register(authRoutes);
  await app.register(accountRoutes);
  await app.register(transferRoutes);
  await app.register(savingsRoutes);
  await app.register(fxRoutes);
  await app.register(tradingRoutes);
  await app.register(crmRoutes);
  await app.register(ledgerRoutes);
  await app.register(opsRoutes);
  await app.register(pixRoutes);

  return app;
}
