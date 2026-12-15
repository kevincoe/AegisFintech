import { scrypt, randomBytes, timingSafeEqual, createHmac, randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { eq } from 'drizzle-orm';
import { env } from '../config/env.js';
import { db } from '../db/index.js';
import { revokedJtis, users } from '../db/schema.js';
import { AppError } from './errors.js';
import { provisionOidcUser, verifyOidcToken } from './identity.js';

const scryptAsync = promisify(scrypt);

/**
 * Hashes a plaintext password using Node's native `crypto.scrypt` with a 16-byte cryptographic salt.
 * (AGENTS.md §2.3: Native crypto avoids C++ native addon build issues while maintaining OWASP security).
 */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16).toString('hex');
  const derivedKey = (await scryptAsync(password, salt, 64)) as Buffer;
  return `${salt}:${derivedKey.toString('hex')}`;
}

export async function verifyPassword(password: string, storedHash: string): Promise<boolean> {
  const [salt, keyHex] = storedHash.split(':');
  if (!salt || !keyHex) return false;
  const keyBuffer = Buffer.from(keyHex, 'hex');
  const derivedKey = (await scryptAsync(password, salt, 64)) as Buffer;
  if (keyBuffer.length !== derivedKey.length) return false;
  return timingSafeEqual(keyBuffer, derivedKey);
}

export interface JwtPayload {
  sub: string; // userId
  email: string;
  name: string;
  jti: string; // unique token id — enables genuine revocation on logout (ADR-005)
  iat: number;
  exp: number;
}

/**
 * Signs a compact HS256 JWT using native `crypto.createHmac`.
 */
export function signJwt(user: { id: string; email: string; name: string }, ttlSeconds = 86400 * 7): string {
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const payloadObj: JwtPayload = {
    sub: user.id,
    email: user.email,
    name: user.name,
    jti: randomUUID(),
    iat: now,
    exp: now + ttlSeconds,
  };
  const payload = Buffer.from(JSON.stringify(payloadObj)).toString('base64url');
  const signature = createHmac('sha256', env.JWT_SECRET)
    .update(`${header}.${payload}`)
    .digest('base64url');
  return `${header}.${payload}.${signature}`;
}

export function verifyJwt(token: string): JwtPayload {
  const parts = token.split('.');
  if (parts.length !== 3) {
    throw new AppError('UNAUTHORIZED', 'Malformed authentication token', 401);
  }
  const [header, payload, signature] = parts as [string, string, string];
  const expectedSig = createHmac('sha256', env.JWT_SECRET)
    .update(`${header}.${payload}`)
    .digest('base64url');

  const sigBuf = Buffer.from(signature);
  const expectedBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expectedBuf.length || !timingSafeEqual(sigBuf, expectedBuf)) {
    throw new AppError('UNAUTHORIZED', 'Invalid token signature', 401);
  }

  const decoded = JSON.parse(Buffer.from(payload, 'base64url').toString('utf-8')) as JwtPayload;
  const now = Math.floor(Date.now() / 1000);
  if (decoded.exp < now) {
    throw new AppError('UNAUTHORIZED', 'Authentication token expired', 401);
  }
  return decoded;
}

declare module 'fastify' {
  interface FastifyRequest {
    authUser?: {
      id: string;
      email: string;
      name: string;
      /**
       * ADR-011: authorized roles. OIDC identities carry realm roles from
       * `realm_access.roles`; legacy identities carry the staff `role` from
       * the users table (empty for plain customers).
       */
      roles: string[];
    };
    /**
     * Verified session id (jti) stashed by requireAuth — LEGACY path only
     * (OIDC revocation is the IdP's job). Handlers that need to act on "the
     * session the caller is authenticated with" (logout) read this instead of
     * re-extracting the token from user-controlled input.
     */
    authJti?: string;
  }
}

/**
 * Extracts the bearer token from the Authorization header or the legacy
 * `aegis_token` HttpOnly cookie.
 */
function extractToken(request: FastifyRequest): string | undefined {
  const authHeader = request.headers.authorization;
  if (authHeader?.startsWith('Bearer ')) {
    return authHeader.slice(7).trim();
  }
  if (request.cookies?.aegis_token) {
    return request.cookies.aegis_token;
  }
  return undefined;
}

/**
 * Reads the `alg` from a JWT JOSE header WITHOUT verifying anything — used
 * ONLY to route the token to the correct verification path (ADR-011 dual-
 * accept). Routing on an unverified header is safe because BOTH paths fully
 * verify before any claim is trusted, and they share no secret: an HS256-
 * signed token can only reach the legacy HMAC path (which requires
 * JWT_SECRET), an RS256 token can only reach JWKS verification (which
 * requires the IdP's public keys). Alg-confusion is structurally impossible.
 */
function peekTokenAlg(token: string): string | null {
  const headerPart = token.split('.')[0];
  if (!headerPart) return null;
  try {
    const header = JSON.parse(Buffer.from(headerPart, 'base64url').toString('utf-8')) as {
      alg?: unknown;
    };
    return typeof header.alg === 'string' ? header.alg : null;
  } catch {
    return null;
  }
}

/**
 * Fastify preHandler hook that authenticates via Bearer header or `aegis_token`
 * HttpOnly cookie. ADR-011 (strangler): DUAL-ACCEPT — HS256 tokens verify
 * through the legacy path (HMAC + jti blocklist); any other alg verifies as an
 * OIDC access token against the IdP's JWKS (core/identity.ts) with JIT bank-
 * profile provisioning. The legacy path is retired in the final Phase 1c
 * commit; until then both are first-class.
 */
export async function requireAuth(request: FastifyRequest, _reply: FastifyReply): Promise<void> {
  const token = extractToken(request);

  if (!token) {
    throw new AppError('UNAUTHORIZED', 'Authentication required. Please log in.', 401);
  }

  if (peekTokenAlg(token) === 'HS256') {
    await requireLegacyAuth(request, token);
    return;
  }

  // Non-HS256: OIDC access token — JWKS verification + JIT provisioning.
  // When KEYCLOAK_URL is unconfigured (hermetic tests), verifyOidcToken
  // rejects; the suite only ever presents legacy tokens.
  const claims = await verifyOidcToken(token);
  const profile = await provisionOidcUser(claims);

  request.authUser = {
    id: profile.id,
    email: profile.email,
    name: profile.name,
    roles: claims.roles,
  };
  // No authJti on this path: OIDC session revocation is the IdP's job
  // (end-session / token lifetime) — the legacy jti blocklist does not apply.
}

/**
 * Legacy HS256 verification path (ADR-005 revocability invariant + ADR-011
 * strangler window). Retired wholesale in the final Phase 1c commit.
 */
async function requireLegacyAuth(request: FastifyRequest, token: string): Promise<void> {
  const payload = verifyJwt(token);

  // ADR-005 (Phase 1) + revocability invariant: every session token MUST carry
  // a `jti` so logout can genuinely blacklist it. A token without one cannot be
  // revoked — reject it outright (the client re-authenticates and receives a
  // revocable token). This makes "every authenticated session is blacklistable"
  // an enforced invariant, and lets downstream handlers (logout) trust
  // request.authJti as the framework-verified session id.
  if (!payload.jti) {
    throw new AppError('UNAUTHORIZED', 'This token is not revocable. Please log in again.', 401);
  }

  const [revoked] = await db
    .select({ jti: revokedJtis.jti })
    .from(revokedJtis)
    .where(eq(revokedJtis.jti, payload.jti))
    .limit(1);

  if (revoked) {
    throw new AppError('UNAUTHORIZED', 'This session has been revoked. Please log in again.', 401);
  }

  // Legacy staff role: read from the users table PER REQUEST so role changes
  // take effect immediately (the token is a 7-day artifact; roles are live
  // state). Temporary during the strangler window — the OIDC path carries
  // roles in realm_access, and this lookup dies with the legacy path.
  const [row] = await db
    .select({ role: users.role })
    .from(users)
    .where(eq(users.id, payload.sub))
    .limit(1);

  request.authUser = {
    id: payload.sub,
    email: payload.email,
    name: payload.name,
    roles: row?.role ? [row.role] : [],
  };
  request.authJti = payload.jti;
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
