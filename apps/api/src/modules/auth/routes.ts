import type { FastifyInstance } from 'fastify';
import { eq, asc } from 'drizzle-orm';
import { db } from '../../db/index.js';
import { accounts, users } from '../../db/schema.js';
import { AppError } from '../../core/errors.js';
import { requireAuth } from '../../core/auth.js';

/**
 * ADR-011 — Auth module after the strangler migration.
 *
 * Authentication (sign-in, registration, MFA, sessions, revocation) is the
 * IdP's job: the SPA authenticates through Keycloak (authorization-code +
 * PKCE) and requireAuth verifies tokens against the realm JWKS. What remains
 * here is the session-introspection endpoint the SPA consumes after login.
 *
 * The app-side register/login/logout endpoints — and the HS256/scrypt/jti
 * machinery behind them — were removed wholesale in the final Phase 1c
 * commit. Brute-force protection on the credential surface is now the IdP's
 * (Keycloak lockouts / brute-force detection), not this API's.
 */
export async function authRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/auth/me', { preHandler: [requireAuth] }, async (request) => {
    const userId = request.authUser!.id;
    const [user] = await db.select().from(users).where(eq(users.id, userId)).limit(1);
    if (!user) {
      throw new AppError('UNAUTHORIZED', 'Session user no longer exists', 401);
    }

    const userAccounts = await db
      .select()
      .from(accounts)
      .where(eq(accounts.userId, user.id))
      .orderBy(asc(accounts.currency));

    const checkingAccounts = userAccounts.filter((a) => a.accountType === 'CHECKING');

    return {
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        documentNumber: user.documentNumber,
        accountNumber: checkingAccounts[0]?.accountNumber ?? '',
      },
      accounts: checkingAccounts.map((a) => ({
        id: a.id,
        accountNumber: a.accountNumber,
        currency: a.currency,
        balanceCents: a.balanceCents,
        lockedBalanceCents: a.lockedBalanceCents,
        availableBalanceCents: a.balanceCents - a.lockedBalanceCents,
      })),
    };
  });
}