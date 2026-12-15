import { eq } from 'drizzle-orm';
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';
import { env } from '../config/env.js';
import { db } from '../db/index.js';
import { users } from '../db/schema.js';
import { AppError } from './errors.js';
import { createUserWithAccounts } from '../domain/onboarding/provision-user.js';

/**
 * ADR-011 — OIDC resource-server verification (Keycloak) + JIT provisioning.
 *
 * The API becomes a resource server: access tokens are verified against the
 * IdP's JWKS (RS256, issuer-pinned) with `jose` — no shared secret, no
 * hand-rolled crypto. During the strangler migration this module runs
 * ALONGSIDE the legacy HS256 path (core/auth.ts); the legacy path is retired
 * in the final Phase 1c commit.
 *
 * Fail-closed posture: any verification problem (bad signature, wrong
 * issuer, expired, unreachable JWKS) is a 401 — a resource server never
 * degrades to "accept anyway" when its IdP is unreachable.
 */
export interface OidcClaims {
  /** IdP subject — the stable identity link (users.externalId). */
  sub: string;
  email: string;
  name: string;
  /** Realm roles from `realm_access.roles` (empty for plain customers). */
  roles: string[];
  azp?: string;
}

let remoteJwks: JWTVerifyGetKey | null = null;

function getRemoteJwks(): JWTVerifyGetKey {
  if (!env.KEYCLOAK_URL) {
    // Hermetic/test mode: OIDC verification is not configured for this
    // deployment. Callers treat this as "reject non-legacy tokens".
    throw new AppError(
      'UNAUTHORIZED',
      'OIDC verification is not configured for this deployment.',
      401
    );
  }
  remoteJwks ??= createRemoteJWKSet(
    new URL(`${env.KEYCLOAK_URL}/protocol/openid-connect/certs`)
  );
  return remoteJwks;
}

/**
 * Verifies an OIDC access token: RS256 signature via JWKS, issuer pinned to
 * the configured realm, and (optionally) the token bound to a single client
 * via the `azp` claim. Never throws non-AppError.
 */
export async function verifyOidcToken(token: string): Promise<OidcClaims> {
  let payload: Record<string, unknown>;
  try {
    const verified = await jwtVerify(token, getRemoteJwks(), {
      algorithms: ['RS256'],
      issuer: env.KEYCLOAK_URL,
    });
    payload = verified.payload as Record<string, unknown>;
  } catch {
    // Signature/issuer/expiry/KWKS-fetch failures all collapse to 401: the
    // client cannot distinguish them and neither should an attacker.
    throw new AppError('UNAUTHORIZED', 'Invalid or expired authentication token.', 401);
  }

  const sub = typeof payload.sub === 'string' ? payload.sub : undefined;
  const email = typeof payload.email === 'string' ? payload.email : undefined;
  if (!sub || !email) {
    throw new AppError('UNAUTHORIZED', 'Token is missing required claims (sub, email).', 401);
  }

  const azp = typeof payload.azp === 'string' ? payload.azp : undefined;
  if (env.KEYCLOAK_CLIENT_ID && azp !== env.KEYCLOAK_CLIENT_ID) {
    throw new AppError('UNAUTHORIZED', 'Token was issued to a different client.', 401);
  }

  const rawRoles = (payload.realm_access as { roles?: unknown } | undefined)?.roles;
  const roles = Array.isArray(rawRoles)
    ? rawRoles.filter((role): role is string => typeof role === 'string')
    : [];

  const preferredUsername =
    typeof payload.preferred_username === 'string' ? payload.preferred_username : undefined;
  const name =
    (typeof payload.name === 'string' && payload.name.length > 0 ? payload.name : undefined) ??
    preferredUsername ??
    email.split('@')[0]!;

  return { sub, email, name, roles, azp };
}

/**
 * Resolves the bank profile for an OIDC identity (users table), linking or
 * JIT-provisioning as needed. Returns the profile row's id/email/name.
 *
 * Link order (strangler-safe):
 *   1. by externalId (IdP subject) — the steady state after first login;
 *   2. by email — a legacy (or other) row with the same email gets linked to
 *      the IdP identity, UNLESS it is already linked to a DIFFERENT subject
 *      (identity conflict → 401; two IdP identities may not share a bank
 *      profile without an explicit admin action);
 *   3. neither — first login: JIT-provision the full profile (accounts +
 *      welcome capital + KYC/suitability defaults) via the domain
 *      provisioning flow. Concurrent first-logins race on the unique
 *      indexes; the loser falls back to the lookup path (retry-once).
 */
export async function provisionOidcUser(claims: OidcClaims): Promise<{
  id: string;
  email: string;
  name: string;
}> {
  const existing = await resolveLinkedUser(claims);
  if (existing) return existing;

  try {
    const { user } = await db.transaction((tx) =>
      createUserWithAccounts(tx, {
        name: claims.name,
        email: claims.email,
        externalId: claims.sub,
        // documentNumber/password intentionally absent: OIDC identities carry
        // no local credentials. The document number is collected via the
        // onboarding/complete endpoint (Phase 2 KYC).
      })
    );
    return { id: user.id, email: user.email, name: user.name };
  } catch (error) {
    // Lost a concurrent-provisioning race (unique index) or a check-then-
    // insert CONFLICT — the winner's row is now visible; resolve by link.
    const raced = await resolveLinkedUser(claims);
    if (raced) return raced;
    throw error;
  }
}

async function resolveLinkedUser(claims: OidcClaims): Promise<{
  id: string;
  email: string;
  name: string;
} | null> {
  const [byExternalId] = await db
    .select()
    .from(users)
    .where(eq(users.externalId, claims.sub))
    .limit(1);
  if (byExternalId) {
    return { id: byExternalId.id, email: byExternalId.email, name: byExternalId.name };
  }

  const [byEmail] = await db
    .select()
    .from(users)
    .where(eq(users.email, claims.email))
    .limit(1);
  if (!byEmail) return null;

  if (byEmail.externalId && byEmail.externalId !== claims.sub) {
    // The email is already claimed by a different IdP identity — refuse to
    // bridge two subjects into one bank profile (account-takeover vector).
    throw new AppError(
      'UNAUTHORIZED',
      'This email is linked to a different identity. Contact support.',
      401
    );
  }

  await db.update(users).set({ externalId: claims.sub }).where(eq(users.id, byEmail.id));
  return { id: byEmail.id, email: byEmail.email, name: byEmail.name };
}