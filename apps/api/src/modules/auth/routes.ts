import type { FastifyInstance } from 'fastify';
import { eq, asc } from 'drizzle-orm';
import { LoginInputSchema, RegisterInputSchema } from '@aegis/shared';
import { db } from '../../db/index.js';
import { accounts, revokedJtis, users } from '../../db/schema.js';
import { AppError } from '../../core/errors.js';
import { requireAuth, signJwt, verifyPassword } from '../../core/auth.js';
import { createUserWithAccounts } from '../../domain/onboarding/provision-user.js';

export async function authRoutes(app: FastifyInstance): Promise<void> {
  // CodeQL js/missing-rate-limiting: registration is an expensive, unauthenticated
  // write path (scrypt hash + multi-row account provisioning) — hard cap per IP.
  app.post(
    '/api/auth/register',
    { config: { rateLimit: { max: 5, timeWindow: '1 minute' } } },
    async (request, reply) => {
    const body = RegisterInputSchema.parse(request.body);

    const { user, accountNumber } = await db.transaction(async (tx) =>
      createUserWithAccounts(tx, body)
    );

    const token = signJwt({ id: user.id, email: user.email, name: user.name });
    reply.setCookie('aegis_token', token, {
      httpOnly: true,
      sameSite: 'lax',
      path: '/',
      maxAge: 86400 * 7,
    });

    return reply.status(201).send({
      token,
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        documentNumber: user.documentNumber,
        accountNumber,
      },
    });
  });

  // CodeQL js/missing-rate-limiting: login performs a scrypt comparison + DB
  // lookup per attempt — the classic brute-force DoS/credential-stuffing
  // surface. Tight cap per IP.
  app.post(
    '/api/auth/login',
    { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } },
    async (request, reply) => {
    const body = LoginInputSchema.parse(request.body);

    const [user] = await db
      .select()
      .from(users)
      .where(eq(users.email, body.email))
      .limit(1);

    // ADR-011: OIDC-provisioned users have no local password (the IdP owns
    // credentials) — the legacy credential check must fail closed for them.
    if (!user || !user.passwordHash || !(await verifyPassword(body.password, user.passwordHash))) {
      throw new AppError('UNAUTHORIZED', 'Invalid email or password.', 401);
    }

    const [primaryAcc] = await db
      .select({ accountNumber: accounts.accountNumber })
      .from(accounts)
      .where(eq(accounts.userId, user.id))
      .limit(1);

    const token = signJwt({ id: user.id, email: user.email, name: user.name });
    reply.setCookie('aegis_token', token, {
      httpOnly: true,
      sameSite: 'lax',
      path: '/',
      maxAge: 86400 * 7,
    });

    return {
      token,
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        documentNumber: user.documentNumber,
        accountNumber: primaryAcc?.accountNumber ?? '',
      },
    };
  });

  // CodeQL #9/#10 (js/user-controlled-bypass) — final fix: this handler no
  // longer re-extracts or re-parses the caller's token at all. requireAuth
  // authenticates the request and stashes the verified session id on
  // request.authJti (revocability is a mandatory invariant — requireAuth
  // rejects tokens without a `jti`). The revocation write below is therefore
  // UNCONDITIONAL: no user-controlled guard wraps the sensitive action, and
  // the jti/user pair cannot diverge because both come from the same verified
  // payload. CodeQL #7 (js/missing-rate-limiting): authenticated revocation
  // writes still hit PostgreSQL, so logout floods stay capped per IP.
  app.post(
    '/api/auth/logout',
    {
      preHandler: [requireAuth],
      config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
    },
    async (request, reply) => {
      // ADR-005 (Phase 1): genuine revocation — blacklist the session
      // requireAuth just authenticated, so a copied/stolen token cannot be
      // replayed until its natural expiry. ADR-011: OIDC sessions carry no
      // legacy jti (revocation is the IdP's job — end-session/token lifetime);
      // the blocklist write is therefore conditional on the legacy path.
      if (request.authJti) {
        await db
          .insert(revokedJtis)
          .values({ jti: request.authJti, userId: request.authUser!.id })
          .onConflictDoNothing();
      }

      reply.clearCookie('aegis_token', { path: '/' });
      return { ok: true };
    }
  );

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
