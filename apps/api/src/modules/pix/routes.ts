import type { FastifyInstance } from 'fastify';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { PixResolveInputSchema, RegisterPixKeyInputSchema, type PixKeyType } from '@aegis/shared';
import { db } from '../../db/index.js';
import { accounts, pixKeys, users } from '../../db/schema.js';
import { AppError } from '../../core/errors.js';
import { requireAuth } from '../../core/auth.js';
import { getRailAdapter } from '../../domain/rail/factory.js';
import { detectPixKeyType, generateEvpKey, validatePixKey } from '../../domain/rail/pix-keys.js';

/**
 * PIX key management + Davam-style resolution (ADR-014 Phase 2a).
 *
 * BACEN key types: CPF, e-mail, phone (+55), EVP (server-generated random
 * UUID). Keys are globally unique per value (one key, one owner); deletion is
 * a deactivation (status) — ownership history is preserved, and re-registering
 * your own inactive key reactivates it. Resolution goes through the configured
 * money rail adapter (domain/rail), so the p2p transfer path and this surface
 * agree on what resolves.
 */

function toKeyResponse(key: typeof pixKeys.$inferSelect): {
  id: string;
  keyType: string;
  keyValue: string;
  status: string;
  accountId: string | null;
  createdAt: string;
} {
  return {
    id: key.id,
    keyType: key.keyType,
    keyValue: key.keyValue,
    status: key.status,
    accountId: key.accountId,
    createdAt: key.createdAt.toISOString(),
  };
}

export async function pixRoutes(app: FastifyInstance): Promise<void> {
  /**
   * POST /api/pix/keys — register a PIX key.
   * Type is the explicit hint, else auto-detected from the value's shape;
   * keyType=EVP without a value mints a random UUID key. CPF keys must match
   * the holder's registered document when one is on file.
   */
  app.post('/api/pix/keys', { preHandler: [requireAuth] }, async (request, reply) => {
    const userId = request.authUser!.id;
    const body = RegisterPixKeyInputSchema.parse(request.body);

    // 1. Resolve the key type + raw value.
    let keyType: PixKeyType | undefined = body.keyType;
    let rawValue = body.keyValue;
    if (keyType === 'EVP' && (rawValue === undefined || rawValue.length === 0)) {
      rawValue = generateEvpKey();
    }
    if (keyType === undefined) {
      if (rawValue === undefined) {
        throw new AppError(
          'VALIDATION_ERROR',
          'keyValue is required (or use keyType=EVP to generate a random key).',
          400
        );
      }
      const detected = detectPixKeyType(rawValue);
      if (detected === null) {
        throw new AppError(
          'VALIDATION_ERROR',
          'Could not detect PIX key type from the value (expected CPF, e-mail, +55 phone, or EVP UUID).',
          400
        );
      }
      keyType = detected;
    }

    // 2. Validate + normalize (what gets stored/compared).
    const validated = validatePixKey(keyType, rawValue ?? '');
    if (!validated.valid || validated.normalized === undefined) {
      throw new AppError('VALIDATION_ERROR', validated.error ?? 'Invalid PIX key.', 400);
    }
    const normalized = validated.normalized;

    // 3. A bound account must belong to the requester.
    if (body.accountId !== undefined) {
      const [account] = await db
        .select()
        .from(accounts)
        .where(and(eq(accounts.id, body.accountId), eq(accounts.userId, userId)))
        .limit(1);
      if (!account) throw new AppError('NOT_FOUND', 'Account not found.', 404);
    }

    // 4. CPF ownership: when a document is on file, the CPF key must match it.
    //    (Users onboarded without a document yet may register any CPF-shaped
    //    key — the document is collected via the onboarding flow, Phase 2b.)
    if (keyType === 'CPF') {
      const [user] = await db.select().from(users).where(eq(users.id, userId)).limit(1);
      const docDigits = user?.documentNumber?.replace(/\D/g, '') ?? '';
      if (docDigits.length === 11 && docDigits !== normalized) {
        throw new AppError('FORBIDDEN', 'CPF key must match your registered document number.', 403);
      }
    }

    // 5. Globally unique per value (BACEN: one key, one owner).
    const [existing] = await db.select().from(pixKeys).where(eq(pixKeys.keyValue, normalized)).limit(1);
    if (existing) {
      if (existing.userId !== userId) {
        throw new AppError('CONFLICT', 'PIX key already registered to another account.', 409);
      }
      if (existing.status === 'ACTIVE') {
        throw new AppError('CONFLICT', 'You already have this PIX key registered.', 409);
      }
      // Reactivate your own deactivated key (ownership history preserved).
      const [reactivated] = await db
        .update(pixKeys)
        .set({
          status: 'ACTIVE',
          keyType,
          accountId: body.accountId ?? existing.accountId,
          updatedAt: new Date(),
        })
        .where(eq(pixKeys.id, existing.id))
        .returning();
      if (!reactivated) {
        throw new AppError('INTERNAL_ERROR', 'Failed to reactivate PIX key.', 500);
      }
      return reply.status(200).send({ key: toKeyResponse(reactivated) });
    }

    const [created] = await db
      .insert(pixKeys)
      .values({
        userId,
        keyValue: normalized,
        keyType,
        accountId: body.accountId ?? null,
        status: 'ACTIVE',
      })
      .returning();
    if (!created) {
      throw new AppError('INTERNAL_ERROR', 'Failed to register PIX key.', 500);
    }

    return reply.status(201).send({ key: toKeyResponse(created) });
  });

  /** GET /api/pix/keys — list your PIX keys. */
  app.get('/api/pix/keys', { preHandler: [requireAuth] }, async (request) => {
    const userId = request.authUser!.id;
    const rows = await db.select().from(pixKeys).where(eq(pixKeys.userId, userId));
    return { keys: rows.map(toKeyResponse) };
  });

  /**
   * DELETE /api/pix/keys/:id — deactivate a key (PIX preserves ownership
   * history; the row stays, status flips to INACTIVE). Idempotent.
   */
  app.delete('/api/pix/keys/:id', { preHandler: [requireAuth] }, async (request, reply) => {
    const userId = request.authUser!.id;
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);

    const [key] = await db
      .select()
      .from(pixKeys)
      .where(and(eq(pixKeys.id, id), eq(pixKeys.userId, userId)))
      .limit(1);
    if (!key) throw new AppError('NOT_FOUND', 'PIX key not found.', 404);

    if (key.status === 'ACTIVE') {
      await db
        .update(pixKeys)
        .set({ status: 'INACTIVE', updatedAt: new Date() })
        .where(eq(pixKeys.id, key.id));
    }

    return reply.status(204).send();
  });

  /**
   * POST /api/pix/resolve — Davam-style lookup for the sender's confirmation
   * UX. Privacy: returns the holder name + masked document ONLY — never the
   * account number (the transfer path resolves internally through the rail).
   */
  app.post('/api/pix/resolve', { preHandler: [requireAuth] }, async (request) => {
    const body = PixResolveInputSchema.parse(request.body);
    const rail = getRailAdapter();
    const resolution = await rail.resolveAddress({ identifier: body.key, currency: 'BRL' });
    return {
      holderName: resolution.holderName,
      maskedDocument: resolution.maskedDocument ?? null,
      resolutionMethod: resolution.resolutionMethod,
    };
  });
}