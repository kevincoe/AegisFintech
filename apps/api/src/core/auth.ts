import type { FastifyReply, FastifyRequest } from 'fastify';
import { AppError } from './errors.js';
import { provisionOidcUser, verifyOidcToken } from './identity.js';

/**
 * ADR-011 — Authentication after the strangler migration.
 *
 * The API is an OIDC resource server, full stop: tokens are verified against
 * the IdP's JWKS (RS256, issuer-pinned, fail-closed — core/identity.ts) and
 * the bank profile is JIT-provisioned on first login. The hand-rolled HS256
 * path (signJwt/verifyJwt, scrypt hashing, the jti blocklist, the app-side
 * login/register endpoints) was retired wholesale in the final Phase 1c
 * commit — the IdP owns credentials, sessions, MFA, and revocation.
 */

declare module 'fastify' {
  interface FastifyRequest {
    authUser?: {
      id: string;
      email: string;
      name: string;
      /**
       * Authorized roles from `realm_access.roles` (empty for plain
       * customers). AGENTS.md Zone 1 gates on this via requireRole.
       */
      roles: string[];
    };
  }
}

/**
 * Extracts the bearer token from the Authorization header. (The legacy
 * `aegis_token` HttpOnly cookie path was retired with the legacy auth —
 * ADR-011: the IdP owns sessions; nothing sets app cookies anymore.)
 */
function extractToken(request: FastifyRequest): string | undefined {
  const authHeader = request.headers.authorization;
  if (authHeader?.startsWith('Bearer ')) {
    return authHeader.slice(7).trim();
  }
  return undefined;
}

/**
 * Fastify preHandler hook: authenticates via the IdP. Any verification
 * problem (bad signature, wrong issuer, expiry, unreachable JWKS) is a 401 —
 * the resource server fails closed, never degrades to "accept anyway".
 */
export async function requireAuth(request: FastifyRequest, _reply: FastifyReply): Promise<void> {
  const token = extractToken(request);

  if (!token) {
    throw new AppError('UNAUTHORIZED', 'Authentication required. Please sign in.', 401);
  }

  const claims = await verifyOidcToken(token);
  const profile = await provisionOidcUser(claims);

  request.authUser = {
    id: profile.id,
    email: profile.email,
    name: profile.name,
    roles: claims.roles,
  };
  // Session revocation is the IdP's job (end-session / token lifetime) —
  // there is no app-side blocklist anymore (ADR-011).
}

/**
 * ADR-011 — role gate factory for privileged surfaces (AGENTS.md Zone 1).
 * Must run AFTER requireAuth in the preHandler chain. Ops/compliance/admin
 * routes require a staff role; plain customers carry none.
 */
export function requireRole(...requiredRoles: string[]) {
  return async (request: FastifyRequest, _reply: FastifyReply): Promise<void> => {
    const user = request.authUser;
    if (!user) {
      // Defensive: requireAuth must precede this in the chain.
      throw new AppError('UNAUTHORIZED', 'Authentication required.', 401);
    }
    if (!requiredRoles.some((role) => user.roles.includes(role))) {
      throw new AppError('FORBIDDEN', 'This action requires elevated privileges.', 403);
    }
  };
}