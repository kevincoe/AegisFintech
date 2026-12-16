# ADR-010: Platform Direction — From Study Case to Production Fintech SaaS

## Status

Accepted (Phase 0 — Productization)

## Context

Aegis FinTech began as a study case: a teaching monolith exercising ledger
invariants, concurrency, compliance, and operational hardening. That phase
succeeded and is complete (ADRs 001–009, merged via PR #2). The project now
transforms into a **production retail neobank + brokerage SaaS**: deposit
accounts, instant payments, savings, FX, and stock trading for retail
customers, delivered as a deployable service.

Four platform decisions shape everything that follows. This ADR records them,
the adapter architecture they imply, and the per-domain definition of done.

## Decision

### 1. Money & market model: production-grade simulation with real-adapter seams

Live money and live market execution require licenses (BACEN/CVM), chartered
bank partnerships, and exchange agreements — none of which code can substitute
for. The platform therefore runs **simulated money and market data by default**,
with every external dependency behind an **adapter interface**:

- `MoneyRailAdapter` — instant-payment rails (PIX-style). Simulated rail
  (internal ledger settlement, the current behavior) by default; PSP-sandbox
  implementations (e.g. Asaas) selectable by configuration when keys exist.
- `MarketDataFeed` — quotes/candles. The existing random-walk engine becomes
  `SimulatedFeed` behind the interface; real-feed adapters (B3 via provider,
  Alpha Vantage, …) plug in the same way.
- KYC verification and sanctions/PEP screening get the same treatment
  (simulated registries + provider seams).

**Why this is not "fake"**: it is the standard bootstrap pattern for licensed
financial products — the domain core is provider-agnostic, so going live is a
configuration and contract-test exercise, not a rewrite. The ledger, hash
chain, reconciliation, idempotency, and state-machine machinery built during
hardening is provider-agnostic by construction and survives intact.

### 2. Product shape: retail neobank + brokerage (single platform)

One platform, many retail customers: self-service signup → identity
verification → KYC tier progression → accounts, instant payments, savings,
FX, and trading. BaaS/white-label multi-tenancy (other institutions as
customers) is **explicitly out of scope**; where tenant-awareness is free
(e.g. data-model naming, no hardcoded single-tenant assumptions), it is
preserved, but no tenancy machinery is built (Zone 2).

### 3. Study & debug artifacts: full removal

Removed from product paths (decision: full removal, not env-gating):

- Demo users (Alice/Bob), `/api/auth/demo-users`, the demo-user switcher UI
- `/api/market/set-price` and `/api/market/tick` (price-manipulation knobs);
  deterministic test pricing moves to in-process engine functions, not HTTP
- The Engineering X-Ray drawer and didactic UI surfaces
- Didactic comment banners ("DIDACTIC SUMMARY", "study case" framing)
- Hardcoded default secrets (notably the study-case JWT secret) — configuration
  now fails fast

**Retained as production tooling, behind ops roles**: reconciliation worker +
break register, hash-chain audit, `/metrics`, SSE event stream, retention
purge. These are real operational capabilities, role-gated (see §5).

Test fixtures (seeded users, seeded prices) remain — they are test
infrastructure, gated behind an explicit dev/test flag, never present in prod.

### 4. Deployment: Docker Compose → cloud VM, k8s-ready seam

Production-grade multi-stage Dockerfiles (API + web), Compose profiles for
`dev` / `staging` / `prod`, deploy to a cloud VM. The application code carries
**no Compose-specific coupling** (no hardcoded service discovery, no volume
assumptions), so a Kubernetes migration is an infra re-platform, not a code
change. **pgbouncer is deliberately deferred**: postgres.js relies on prepared
statements and transaction-scoped advisory locks (the hash chain), which
transaction-pooling mode breaks; app-side pooling (current, `max: 20`) is
correct at this scale and the scale path is documented, not guessed.

### 5. Identity: Keycloak OIDC; the API becomes a resource server

The study-era hand-rolled HS256 JWT + scrypt + jti blocklist is retired
(ADR-008 already declared it a teaching artifact; this ADR implements the
production path ADR-008 enumerated):

- **Keycloak** (self-hosted in Compose — no vendor lock-in) is the OIDC
  provider: registration, login, MFA (TOTP + WebAuthn passkeys), sessions,
  token revocation.
- The API verifies access tokens via **JWKS** (key rotation for free) and maps
  realm roles/claims onto `request.authUser` + authorization checks. Customer
  signup provisions the Keycloak user via the Admin API and creates the bank
  customer profile atomically.
- The SPA runs the **authorization-code + PKCE** flow with silent renew.
- Roles (customer / advisor / ops / compliance / admin) come from verified
  claims; ops endpoints require the ops role.
- The `revoked_jtis` table and logout-blacklist machinery are superseded by
  Keycloak token/session revocation (the ADR-005 *semantics* — logout
  genuinely invalidates — are preserved, implemented by the IdP).

### 6. Stateful seams & observability

- **Redis** joins the stack: `@fastify/rate-limit` Redis store (multi-instance
  correctness), app-level pub/sub, cache.
- The transactional outbox relay grows a **broker-bridge interface**; the first
  implementation is Redis Streams, with a Debezium/Kafka seam documented for
  later. At-least-once semantics and consumer-side dedupe are unchanged.
- **OpenTelemetry** SDK in the API (traces + metrics via OTLP); the in-process
  `/metrics` counters bootstrap into Prometheus exposition. Compose carries the
  observability stack (collector + Prometheus + Grafana).

### 7. Per-domain definition of done

| Domain | "Done" means |
|---|---|
| Identity | OIDC login + MFA + session management; zero hand-rolled crypto; security regression suite green |
| Banking | Self-service onboarding with KYC tiers; PIX-style rail adapter (sim + PSP seam); instant-payment flows with idempotency + reversals productized |
| Trading | Order book with price-time priority + partial fills; market-data adapter (sim + real seam); fee attribution + regulatory statements |
| Compliance | Sanctions/PEP screening adapter; AML monitoring (structuring/velocity) with case queue; audit-everything |
| Operations | Health/readiness probes, graceful shutdown, OTel telemetry, backup/DR drills, load-test baselines at the serialization points |

## Phase plan

1. **Phase 1 — Productization foundation**: artifact removal, fail-fast
   secrets, Redis + rate-limit store, health/graceful shutdown, Keycloak OIDC,
   production Dockerfiles + Compose profiles + CI/CD, OTel wiring. (ADR-011.)
2. **Phase 2 — Banking core → production grade**: money-rail + market-data
   adapters, order book, AML/sanctions screening, KYC onboarding, regulatory
   reporting. (ADR-012, ADR-013.)
3. **Phase 3 — Retail polish & product surface**: onboarding UX, i18n
   (pt-BR/EN), a11y, OpenAPI docs, API versioning, support/dispute flows.
   (ADR-014.)
4. **Phase 4 — Ops & excellence**: k6 load tests, chaos + DR drills, SLOs +
   alerting + runbooks, ledger partitioning, dependency governance.
   (ADR-015.)

Each phase ships green (`typecheck` + full suite + smoke), with an ADR and
updated docs — the cadence that carried the hardening program.

## Consequences

- **Positive:** a coherent product direction with honest boundaries (no
  license cosplay); the hardening investment becomes the production core;
  real providers are a configuration change, not a rewrite.
- **Trade-offs:** simulated money/market means no real value moves until
  licensing + provider contracts exist — accepted and documented (Zone 1
  honesty over cargo-cult compliance). Keycloak adds operational weight (a
  JVM service in the stack) — accepted for standards-based identity over
  bespoke auth maintenance. Full artifact removal loses the instant-demo
  affordance — test fixtures cover the development need instead.