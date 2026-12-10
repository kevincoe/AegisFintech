import Fastify, { type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import cookie from '@fastify/cookie';
import { env } from './config/env.js';
import { globalErrorHandler } from './core/errors.js';
import { authRoutes } from './modules/auth/routes.js';
import { accountRoutes } from './modules/accounts/routes.js';
import { transferRoutes } from './modules/transfers/routes.js';
import { savingsRoutes } from './modules/savings/routes.js';
import { fxRoutes } from './modules/fx/routes.js';
import { tradingRoutes } from './modules/trading/routes.js';
import { crmRoutes } from './modules/crm/routes.js';
import { ledgerRoutes } from './modules/ledger/routes.js';
import { opsRoutes } from './modules/ops/routes.js';

export async function buildApp(options?: { logger?: boolean }): Promise<FastifyInstance> {
  const app = Fastify({
    logger: options?.logger ?? env.NODE_ENV === 'development',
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

  await app.register(cookie, {
    secret: env.JWT_SECRET,
  });

  app.setErrorHandler(globalErrorHandler);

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

  return app;
}
