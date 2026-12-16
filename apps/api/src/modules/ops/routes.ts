import type { FastifyInstance } from 'fastify';
import { desc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../../db/index.js';
import { accounts, reconciliationBreaks } from '../../db/schema.js';
import { AppError } from '../../core/errors.js';
import { requireAuth, requireRole } from '../../core/auth.js';
import { runReconciliation } from '../../domain/reconciliation/reconcile.js';
import { renderMetrics } from '../../core/metrics.js';
import { verifyLedgerHashChain } from '../../domain/ledger/verify-chain.js';
import { subscribeToOutbox } from '../../domain/outbox/relay.js';

const ResolveBreakInputSchema = z.object({
  note: z.string().trim().min(3, 'A resolution note of at least 3 characters is required').max(300),
});

/**
 * Operations & Audit surface (ADR-006).
 *
 * ADR-011: the whole surface is role-gated — OIDC identities need an `ops` or
 * `admin` realm role; legacy identities need the staff `role` column (plain
 * customers carry none and get 403 here).
 *
 * Reconciliation is a separate concern from the money path: the worker folds
 * the immutable ledger and compares it against materialized balances, opening
 * auditable break records when they diverge. These routes expose the worker
 * (manual trigger), the break register, and the resolution flow.
 */
export async function opsRoutes(app: FastifyInstance): Promise<void> {
  /**
   * POST /api/ops/reconciliation/run
   * Manually triggers the reconciliation worker (also runs on an interval in server.ts).
   * CodeQL js/missing-rate-limiting: the worker folds the ENTIRE ledger — the
   * tightest budget on the surface (10 runs/min per IP is already generous).
   */
  app.post(
    '/api/ops/reconciliation/run',
    { preHandler: [requireAuth, requireRole('ops', 'admin')], config: { rateLimit: { max: 10, timeWindow: '1 minute' } } },
    async () => {
      return runReconciliation();
    }
  );

  /**
   * GET /api/ops/reconciliation/breaks
   * Lists reconciliation breaks (audit register). Optional `?status=OPEN|RESOLVED` filter.
   */
  app.get(
    '/api/ops/reconciliation/breaks',
    { preHandler: [requireAuth, requireRole('ops', 'admin')], config: { rateLimit: { max: 60, timeWindow: '1 minute' } } },
    async (request) => {
    const { status } = request.query as { status?: 'OPEN' | 'RESOLVED' };

    const rows = await db
      .select({
        id: reconciliationBreaks.id,
        accountId: reconciliationBreaks.accountId,
        accountNumber: accounts.accountNumber,
        currency: reconciliationBreaks.currency,
        checkType: reconciliationBreaks.checkType,
        expectedBalanceCents: reconciliationBreaks.expectedBalanceCents,
        foldedBalanceCents: reconciliationBreaks.foldedBalanceCents,
        deltaCents: reconciliationBreaks.deltaCents,
        status: reconciliationBreaks.status,
        details: reconciliationBreaks.details,
        createdAt: reconciliationBreaks.createdAt,
        resolvedAt: reconciliationBreaks.resolvedAt,
        resolutionNote: reconciliationBreaks.resolutionNote,
      })
      .from(reconciliationBreaks)
      .leftJoin(accounts, eq(reconciliationBreaks.accountId, accounts.id))
      .where(status ? eq(reconciliationBreaks.status, status) : undefined)
      .orderBy(desc(reconciliationBreaks.createdAt))
      .limit(100);

    return {
      breaks: rows.map((row) => ({
        ...row,
        createdAt: row.createdAt.toISOString(),
        resolvedAt: row.resolvedAt ? row.resolvedAt.toISOString() : null,
      })),
    };
  });

  /**
   * POST /api/ops/reconciliation/breaks/:breakId/resolve
   * Closes a break manually with an auditable resolution note.
   */
  app.post(
    '/api/ops/reconciliation/breaks/:breakId/resolve',
    { preHandler: [requireAuth, requireRole('ops', 'admin')], config: { rateLimit: { max: 30, timeWindow: '1 minute' } } },
    async (request) => {
      const { breakId } = request.params as { breakId: string };
      const body = ResolveBreakInputSchema.parse(request.body);

      const [breakRow] = await db
        .select()
        .from(reconciliationBreaks)
        .where(eq(reconciliationBreaks.id, breakId))
        .limit(1);

      if (!breakRow) {
        throw new AppError('NOT_FOUND', 'Reconciliation break not found.', 404);
      }
      if (breakRow.status === 'RESOLVED') {
        throw new AppError('CONFLICT', 'This break is already resolved.', 409);
      }

      const [resolved] = await db
        .update(reconciliationBreaks)
        .set({
          status: 'RESOLVED',
          resolvedAt: new Date(),
          resolutionNote: body.note,
        })
        .where(eq(reconciliationBreaks.id, breakId))
        .returning();

      return { break: resolved };
    }
  );

  /**
   * GET /metrics — Prometheus text exposition (ADR-009).
   * Auth required; production would place it behind a network policy instead.
   * CodeQL js/missing-rate-limiting: rendering iterates every counter label
   * set — capped so a flood cannot amplify into CPU burn.
   */
  app.get(
    '/metrics',
    { preHandler: [requireAuth, requireRole('ops', 'admin')], config: { rateLimit: { max: 30, timeWindow: '1 minute' } } },
    async (_request, reply) => {
      return reply
        .header('content-type', 'text/plain; version=0.0.4; charset=utf-8')
        .send(renderMetrics());
    }
  );

  /**
   * GET /api/ops/ledger/verify-chain
   * ADR-009 tamper-evidence audit: walks the SHA-256 hash chain over
   * ledger_transactions and pinpoints any forged, reordered, or altered row.
   * CodeQL js/missing-rate-limiting (alert #8): the walk is O(rows) over the
   * whole ledger — the most expensive route on the API. Tight cap per IP.
   */
  app.get(
    '/api/ops/ledger/verify-chain',
    { preHandler: [requireAuth, requireRole('ops', 'admin')], config: { rateLimit: { max: 10, timeWindow: '1 minute' } } },
    async () => {
      return verifyLedgerHashChain();
    }
  );

  /**
   * GET /api/events/stream
   * SSE fan-out of transactional outbox events (ADR-009). Consumers are
   * at-least-once — dedupe on event id, exactly like any broker consumer.
   * CodeQL js/missing-rate-limiting: each stream pins a socket + subscriber
   * — connection churn is capped hard (5 new streams/min per IP).
   */
  app.get(
    '/api/events/stream',
    { preHandler: [requireAuth, requireRole('ops', 'admin')], config: { rateLimit: { max: 5, timeWindow: '1 minute' } } },
    async (request, reply) => {
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });

    reply.raw.write(
      `data: ${JSON.stringify({ connected: true, timestamp: new Date().toISOString() })}\n\n`
    );

    const unsubscribe = subscribeToOutbox((event) => {
      try {
        reply.raw.write(
          `data: ${JSON.stringify({
            eventType: event.eventType,
            aggregateType: event.aggregateType,
            aggregateId: event.aggregateId,
            payload: event.payload,
            createdAt: event.createdAt.toISOString(),
          })}\n\n`
        );
      } catch {
        // Client disconnected — the 'close' handler below unsubscribes
      }
    });

    request.raw.on('close', () => unsubscribe());
  });
}