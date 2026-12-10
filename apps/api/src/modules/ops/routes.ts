import type { FastifyInstance } from 'fastify';
import { desc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../../db/index.js';
import { accounts, reconciliationBreaks } from '../../db/schema.js';
import { AppError } from '../../core/errors.js';
import { requireAuth } from '../../core/auth.js';
import { runReconciliation } from '../../domain/reconciliation/reconcile.js';

const ResolveBreakInputSchema = z.object({
  note: z.string().trim().min(3, 'A resolution note of at least 3 characters is required').max(300),
});

/**
 * Operations & Audit surface (ADR-006).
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
   */
  app.post('/api/ops/reconciliation/run', { preHandler: [requireAuth] }, async () => {
    return runReconciliation();
  });

  /**
   * GET /api/ops/reconciliation/breaks
   * Lists reconciliation breaks (audit register). Optional `?status=OPEN|RESOLVED` filter.
   */
  app.get('/api/ops/reconciliation/breaks', { preHandler: [requireAuth] }, async (request) => {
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
    { preHandler: [requireAuth] },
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
}