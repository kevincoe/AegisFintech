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

*Numbering note (ADR-014 amendment): Phase 2 records land in ADR-014 (banking
core productionization); the Phase 3/4 ADRs above shift to ADR-015 and
ADR-016 respectively.*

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
---

## Amendment — Phase 1d implementation record (deployment + CI/CD)

Phase 1d lands §4 (production Dockerfiles, Compose profiles) plus the CI/CD
and dependency-hygiene surface. Decisions taken during implementation, with
their rationale — this section is the record, not a rewrite of §4:

1. **API runtime model: TS-native, deliberately.** The monorepo runs
   TypeScript natively (`dev` = `tsx watch`, `start` = `node --import tsx`)
   and `@aegis/shared` resolves to TS SOURCE (`main: src/index.ts`). A
   compiled-JS image would require changing how every consumer resolves the
   shared package (ripple: web dev flow, turbo graph) — which §4 does not
   mandate. The image therefore ships source + tsx (promoted to a production
   dependency) behind a pruned `npm ci --omit=dev` tree, with the monorepo
   typecheck as the build gate: the image runs exactly what `npm start`
   runs. Multi-stage, pruned deps, non-root (`USER node`), exec-form CMD so
   node is PID 1 and SIGTERM reaches the graceful-shutdown path directly
   (ADR-012 §9 ordering preserved). Trade-off accepted: the image carries
   TS source and the dependency layer includes the web workspace's prod deps
   (~592 MB total) — a workspace-scoped install or a compile/bundle step is
   the documented future optimization, not a production prerequisite.
2. **Web topology: nginx single origin.** Vite build baked into
   `nginx:1.29-alpine` (pinned) serving `dist/` with SPA fallback, an
   SSE-friendly (`proxy_buffering off`, long read timeouts — ADR-009 event
   stream) same-origin `/api` proxy, and baseline security headers. The
   SPA's `fetch()` calls are relative — no `VITE_API_URL` exists — so
   production is one origin and the proxy target lives in infra config
   (nginx.conf), exactly where the §4 k8s-ready seam puts it: an Ingress
   replaces this layer, not a code change. `VITE_KEYCLOAK_*` is baked at
   build time (Vite semantics) and passed per environment as build args.
3. **`TRUST_PROXY` env flag.** Behind a reverse proxy, `request.ip` is the
   proxy's address unless `X-Forwarded-*` is trusted — every client would
   share one rate-limit bucket. The flag is fail-closed (default `false`,
   parsed as an explicit enum — never `Boolean(string)`, which would turn
   the literal `'false'` into `true`) and is set to `true` only by the
   compose `api` service, where the API is host-unexposed and nginx is the
   only origin. A directly-exposed API must keep it off (XFF spoofing =
   per-IP limit bypass).
4. **Compose profiles, verified semantics.** Default `up` = postgres +
   redis. `npm run db:up` starts postgres + redis + the dev Keycloak by
   EXPLICIT SERVICE NAME (explicit names bypass profile gating — verified
   empirically), preserving the host-side dev flow with zero behavior
   change. `--profile dev` adds source-mounted `api-dev`/`web-dev` (watch
   mode, Vite HMR over host mounts; the dev proxy target is the env-seam
   `API_PROXY_TARGET`, defaulting to the historical localhost value).
   `--profile staging|prod` runs the built images plus a production
   Keycloak (`start` mode — real migrations, no dev-mode shortcuts —
   Postgres-backed via the one-shot `keycloak-db-init`, health-gated) and
   the one-shot in-network `keycloak-bootstrap` (realm/clients/roles, no
   demo users). The dev Keycloak is profile-gated so the production stack
   never carries a dev-mode IdP with a default admin password on host
   ports; production Keycloak is host-unexposed (browser OIDC + TLS belong
   to the edge/LB — Phase 4). The full chain was smoke-verified:
   browser → nginx → `/api` → API (health, `x-request-id` passthrough,
   inbound `traceparent` continuing the trace through the proxy), realm
   bootstrap in-network, telemetry-enabled API boot.
5. **Secrets fail fast where they belong.** staging/prod require
   `CORS_ORIGIN` + `KEYCLOAK_ADMIN_PASSWORD` via compose `:?` interpolation
   (evaluated at parse time — it gates every compose command, so both are
   documented in `.env.example` with dev values); the OTLP endpoint stays
   mandatory in production via env.ts (ADR-012). No new secret defaults.
6. **CI/CD + dependency hygiene.** `ci.yml`: typecheck + the hermetic suite
   (PostgreSQL service container only — the suite starts its own OIDC
   issuer per file, telemetry stays dormant, the limiter runs in-process) +
   build, on every PR and main; gitleaks secret scanning (complements
   GitHub native scanning on the public repo); CodeQL unchanged.
   Dependabot: weekly, grouped minor/patch npm PRs; `@opentelemetry/*` and
   `@fastify/otel` are IGNORED — the ADR-012 exact-pin set upgrades only as
   deliberate, peer-matrix-validated phase work.
7. **Phase 4 carry-forward:** TLS termination + LB routing for the
   browser-facing Keycloak; VM deploy automation; the image-size
   optimization from (1). pgbouncer remains deliberately deferred (§4:
   postgres.js prepared statements + transaction-scoped advisory locks).
