# ADR-008: API Security Posture — FAPI 2.0 Delta (Documented, Deliberately Not Implemented)

> **Historical record** — written during the study-case era. Framing superseded
> by [ADR-010](./010-platform-direction.md); the technical decisions herein remain
> valid unless explicitly replaced by a later production ADR. The authentication
> posture herein (hand-rolled HS256 JWTs) was explicitly replaced by
> [ADR-011](./011-keycloak-oidc-strangler-migration.md) — the API is now an OIDC resource server.

## Status

Accepted (Phase 4 — SOTA Hardening, documentation-only decision)

## Context

FAPI 2.0 (OpenID Foundation, Final February 2025) is the de facto security
profile for **high-value open banking APIs**: OAuth 2.0 + sender-constrained
access tokens (DPoP RFC 9449 or mTLS RFC 8705), `private_key_jwt` or mTLS
client authentication, Pushed Authorization Requests (PAR RFC 9126), PKCE
S256, strict redirect-URI handling, and a formal conformance/certification
program. RFC 9700 (OAuth Security BCP) is its baseline companion.

Aegis must decide — and document — where its security posture stops and why.
This is a Zone 1 (security) × Zone 2 (dependency economy) boundary decision.

## Current Posture (what Aegis already does)

- Passwords: native `crypto.scrypt` with per-user salt + `timingSafeEqual`.
- Tokens: hand-rolled HS256 JWTs with `jti` claims and a **genuine revocation
  list** (logout blacklists the jti — ADR-005); Bearer or HttpOnly
  `SameSite=Lax` cookie delivery.
- CORS: strict allowlist from validated `CORS_ORIGIN` (no origin reflection —
  ADR-005).
- Boundaries: Zod validation on every input; parameterized SQL only; no
  stack traces or secrets in error responses.
- Authorization: resource-level ownership checks (anti-IDOR) on every
  user-scoped route; party gates on ledger inspection/reversal.
- Financial mutations: mandatory `Idempotency-Key` contract with payload
  fingerprinting, advisory-lock serialization, and 409-on-reuse-different-
  payload (ADR-005) — aligned with Stripe/Open Finance Brasil/IETF-draft norms.
- CI: CodeQL security-extended scans (javascript-typescript + actions).

## Decision: do NOT implement FAPI 2.0 — and why

FAPI exists to protect ecosystems where **untrusted third-party clients**
(TPPs) access user data and initiate payments over public networks. Aegis is a
**single trusted first-party SPA + first-party API** study case:

1. There is no third-party client ecosystem, so `private_key_jwt`/PAR/DPoP
   sender-constraint machinery would add ceremony without an attacker model
   to defend (AGENTS.md Zone 2: no abstraction without a third repeat).
2. Full FAPI conformance requires an OAuth/OIDC provider plus a certification
   program — orders of magnitude beyond a study case, for zero learning gain
   on the pillars this repo exists to teach (ledger, concurrency, compliance).
3. The controls that matter for a first-party SPA are already present and
   tested (strict CORS, HttpOnly+SameSite cookies, jti revocation, idempotency
   contract, anti-IDOR).

## Production Path (what WOULD change)

- Replace the hand-rolled JWT with an OAuth 2.1/OIDC provider (Keycloak,
  Hydra, or managed) running the **FAPI 2.0 security profile**: authorization
  code + PKCE S256 + PAR, sender-constrained tokens (DPoP for the SPA; mTLS
  for server-to-server), `private_key_jwt` client auth where applicable.
- Run the OpenID Foundation FAPI conformance suite against the deployment.
- Keep everything built here orthogonal to that swap: the Idempotency-Key
  contract, ledger invariants, and ops surface are transport-agnostic.

## Consequences

- **Positive:** the security boundary is explicit, documented, and justified
  by an attacker-model argument instead of cargo-cult compliance; the study
  case stays lean.
- **Trade-off:** hand-rolled crypto is a teaching artifact, not a production
  recommendation — documented loudly here so nobody ships it. The delta to a
  FAPI-conformant deployment is fully enumerated above.

## Addendum: Rate Limiting & Authenticated Logout (CodeQL remediation)

The CI security scan (CodeQL, `security-extended`) flagged three findings on
the hardening branch, all now fixed:

### 1. Missing rate limiting — `js/missing-rate-limiting` (alerts #7, #8)

**Finding:** handlers that touch PostgreSQL (logout, `GET
/api/ops/ledger/verify-chain`, reconciliation run, SSE stream, `/metrics`)
had no request budget, enabling denial-of-service by request flood.

**Fix:** the official `@fastify/rate-limit` plugin (Fastify's own security
plugin — idiomatic over hand-rolling) registered globally in `app.ts` before
route registration: **300 requests/min per IP** as the safety net, with
per-route budgets via route options (`{ config: { rateLimit: { max,
timeWindow } } }` — the plugin gives each configured route its own isolated
counter store):

| Surface | Budget | Rationale |
|---|---|---|
| `POST /api/auth/register` | 5/min | scrypt + multi-row provisioning, unauthenticated |
| `POST /api/auth/login` | 10/min | brute-force / credential-stuffing surface |
| `POST /api/auth/logout` | 30/min | authenticated revocation write |
| `GET /api/ops/ledger/verify-chain` | 10/min | O(rows) full-chain SHA-256 walk |
| `POST /api/ops/reconciliation/run` | 10/min | folds the entire ledger |
| `POST /api/ops/reconciliation/breaks/:id/resolve` | 30/min | audited write |
| `GET /api/ops/reconciliation/breaks` | 60/min | register listing |
| `GET /metrics` | 30/min | label-set render |
| `GET /api/events/stream` | 5/min | each SSE stream pins a socket |
| `POST /api/ledger/transactions/:id/reverse` | 30/min | financial mutation |
| everything else | 300/min | global default |

429 responses carry `retry-after` (plugin default). In-memory store is
sufficient for one instance; production would use the plugin's Redis store
for multi-replica consistency — the per-route option surface is identical.

### 2. User-controlled bypass of security check — `js/user-controlled-bypass` (alerts #9, #10)

**Finding:** `POST /api/auth/logout` guarded its sensitive revocation write
with `if (token)` — a purely user-controlled condition on an unauthenticated
route. Anyone could POST any token string and drive the blacklist-write path.

**Fix — two iterations, because the query flags the *pattern*, not just the
vulnerability:**

1. *First attempt (alert #9):* added `preHandler: [requireAuth]` plus an
   ownership check (`payload.sub === request.authUser!.id`). Semantically
   sound — but the handler still re-extracted the caller's token from the
   header/cookie and guarded the write with the user-controlled `if (token)`,
   so the query fired again (alert #10).
2. *Final fix (alert #10):* the re-extraction is gone entirely.
   - `requireAuth` stashes the verified session id on `request.authJti`.
   - Revocability becomes a **mandatory invariant**: `requireAuth` rejects any
     token without a `jti` claim (401 — the client re-authenticates), so every
     authenticated session is blacklistable.
   - The logout handler's revocation write is now **unconditional** — no
     user-controlled guard wraps the sensitive action, and the jti/user pair
     cannot diverge because both come from the same verified payload.

Web-client compatibility is preserved: `requireAuth` accepts both the Bearer
header and the `aegis_token` HttpOnly cookie, and the SPA sends both (its
`.catch(() => {})` swallows the 401 edge on already-expired tokens).

**Tests:** `tests/integration/rate-limit-and-logout-hardening.integration.test.ts`
proves the caps (429 + `retry-after` after the budget, per-route isolation),
anonymous/garbage/jti-less logout rejection (401), and that a logout revokes
only the caller's own jti while another user's session survives.
