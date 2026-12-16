# ADR-011: Identity — Keycloak OIDC & the Strangler Migration from Hand-Rolled JWTs

## Status

Accepted (Phase 1c — Productization Foundation)

## Context

Aegis self-managed identity in the study-case era: HS256 JWTs signed with a
shared symmetric secret, scrypt password hashes, a `revoked_jtis` blocklist for
logout revocation, and hand-written login/register endpoints (the ADR-008
teaching posture). A production retail bank needs a real identity provider:
MFA (TOTP/WebAuthn), session management, password reset, token rotation, and
auditable authentication events — none of which a bank should hand-roll.

The platform shape is fixed by ADR-010: one API + one SPA serving many retail
customers (BaaS/white-label out of scope). Identity therefore needs a
multi-tenant-capable IdP with realm/role modeling, not a user table with a
password column.

## Decision

### 1. Self-hosted Keycloak as the OIDC provider

- Dev: `quay.io/keycloak/keycloak:26.4` in compose (`start-dev`), management
  probes enabled. Production re-platforms with `start`, an external database,
  TLS, and `KC_HOSTNAME` (Phase 1d/ops) — the app never couples to the dev
  topology.
- Realm `aegis`; clients: `aegis-web` (public SPA, authorization-code + PKCE
  S256) and `aegis-test-harness` (confidential, direct access grants — used by
  integration tests and the live smoke to mint user tokens; the SPA never
  uses it). Realm roles: `advisor`, `ops`, `compliance`, `admin`.
- Provisioning is an **idempotent Admin-API script** (`npm run kc:bootstrap`,
  `infra/keycloak/bootstrap-realm.mjs`) — create-only-what-is-missing, safe to
  re-run. Hand-written realm JSON drifts; Terraform is a later ops concern.
  KC 26 quirks discovered and documented in the script: the realm
  representation rejects legacy fields (`loginWithEmail`,
  `registrationEnabled`) with a stream-read 400, and client secrets are set
  through the client-representation PUT (there is no PUT `/client-secret`).

### 2. The API becomes a resource server

- `jose` JWKS verification: RS256 only (algorithm whitelist), issuer pinned to
  the configured realm, optional `azp` client binding. **Fail closed**: bad
  signature, wrong issuer, expiry, or unreachable JWKS are all 401 — a
  resource server never degrades to "accept anyway".
- `KEYCLOAK_URL` env var configures the issuer; unset/empty = legacy-only mode
  (what the hermetic test suite runs). Production makes it mandatory when the
  legacy path is retired.
- The hand-rolled HS256 signing/verification and scrypt hashing are retained
  ONLY during the migration window and are deleted wholesale in the final
  Phase 1c commit.

### 3. Strangler migration — the tree stays green at every commit

`requireAuth` dual-accepts, routing on the token's JOSE header `alg`:

- `HS256` → legacy path (HMAC verify + `jti` mandatory + blocklist check).
- any other alg → OIDC path (JWKS verify + JIT provisioning).

Routing on an unverified header is safe because both paths fully verify before
any claim is trusted, and they share no secret: an HS256-signed token can only
reach the HMAC path (which needs `JWT_SECRET`), an RS256 token can only reach
JWKS verification (which needs the IdP's public keys). Alg-confusion is
structurally impossible. Legacy acceptance is removed in the final 1c commit
(the big bang), not eroded feature-by-feature.

### 4. JIT bank-profile provisioning on first authenticated request

- `users` grows `external_id` (the IdP subject — unique when set) and `role`
  (legacy staff role); `document_number` and `password_hash` become nullable:
  OIDC identities carry no local credentials (the IdP owns them), and the
  document number is collected later via the `onboarding/complete` endpoint
  (Phase 2 KYC).
- First OIDC login resolves the profile in order: by `external_id` → by email
  (link the existing/legacy row to the IdP identity) → JIT-provision the full
  profile (multi-currency accounts + welcome capital + KYC/suitability
  defaults) through the same domain provisioning flow the register endpoint
  uses. Concurrent first-logins race on the unique indexes; the loser
  re-resolves by link.
- **Anti-takeover guard**: an email already linked to a DIFFERENT IdP subject
  is refused (401) — two subjects may not share one bank profile without an
  explicit admin action.

### 5. Roles and the ops surface

- OIDC identities carry roles in `realm_access.roles`; legacy identities carry
  the staff `role` column, read per request (role changes take effect
  immediately — the token is a 7-day artifact; this lookup dies with the
  legacy path).
- `requireRole(...)` gates the ops surface (`ops`/`admin`): reconciliation
  runs, break register + resolution, ledger chain verification, `/metrics`,
  SSE fan-out. Plain customers (no role) get 403. AGENTS.md Zone 1 enforced.

### 6. Tests stay hermetic — no Keycloak in the suite

`tests/helpers/test-oidc.ts` runs a LOCAL test OIDC issuer (ephemeral port,
JWKS endpoint, RS256 tokens minted with a locally generated key). The OIDC
suite points `KEYCLOAK_URL` at it via dynamic import (vitest isolates module
registries per file, so every other suite keeps the hermetic legacy-only
pin). Real Keycloak is proven by the live smoke (compose + `kc:bootstrap` +
token mint + API call), not by unit tests — the suite never depends on it.

### 7. Revocation

OIDC sessions are revoked by the IdP (end-session, token lifetime, refresh
policy). The legacy `revoked_jtis` blocklist applies to legacy tokens only;
the logout route's revocation write is conditional on the legacy path.

## Consequences

**Positive:** MFA, sessions, password reset, and auth audit become the IdP's
job; no shared secret on the OIDC path; real role gating; the migration is
reversible and green at every step; tests prove the resource-server behavior
without infrastructure.

**Costs:** Keycloak joins the operational surface (dev compose now; production
hardening Phase 1d/ops). The dual-accept window runs two auth paths — bounded
by the 1c-4 removal commit. JIT provisioning costs one indexed lookup per
authenticated OIDC request (cache if it ever gets hot).

**Deferred:** auth-path telemetry/OpenTelemetry (consistent with ADR-010's
deferral); Keycloak production topology (external DB, TLS, hostname);
Terraform/ops provisioning.

## Migration plan

| Step | Scope | State |
|------|-------|-------|
| 1c-1 | Keycloak compose service + idempotent realm bootstrap + env | done |
| 1c-2 | Resource server (JWKS), dual-accept, JIT provisioning, role gating | done |
| 1c-3 | SPA: keycloak-js authorization-code + PKCE S256 | done |
| 1c-4 | Legacy removal: signJwt/verifyJwt/scrypt, `revoked_jtis`, app login/register; logout → IdP end-session | done |

## Legacy retirement (1c-4)

The dual-accept window closed in one commit. Removed wholesale:

- HS256 `signJwt`/`verifyJwt` and scrypt `hashPassword`/`verifyPassword` — no
  shared secret and no hand-rolled password crypto exists anymore.
- The jti blocklist (`revoked_jtis` table, its retention sweep, and the
  logout route's revocation write). Session revocation is the IdP's.
- App-side `/api/auth/login`, `/api/auth/register`, `/api/auth/logout` — only
  `/api/auth/me` (session introspection) remains. Brute-force protection on
  the credential surface is the IdP's (Keycloak lockouts); the API's rate-limit
  budgets cover the expensive business surface.
- `JWT_SECRET` env var (the fail-fast constitution's mandatory secret is moot
  — there is nothing left to sign), `@fastify/cookie` (nothing sets cookies),
  the `users.password_hash` + `users.role` columns (IdP owns credentials;
  roles live in `realm_access`), and the shared register/login zod schemas.
- Migrations are idempotent drops: `DROP TABLE IF EXISTS revoked_jtis`,
  `DROP COLUMN IF EXISTS password_hash` / `role`.

Test infrastructure note: the suites are fully OIDC-native. A per-file
setupFile (`tests/setup-oidc.ts`) starts the local test issuer and pins
`KEYCLOAK_URL` BEFORE the test module graph evaluates — load-bearing, because
`env.ts` parses once per module registry and statically-imported src modules
must see the issuer URL.