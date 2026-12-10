# ADR-008: API Security Posture — FAPI 2.0 Delta (Documented, Deliberately Not Implemented)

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