# Aegis FinTech — Retail Neobank & Brokerage Platform

A production-grade **retail neobank + brokerage**: deposit accounts, instant
(Pix) payments, savings, FX, and stock trading on a single platform serving many
retail customers. Engineered under a **Selective Complexity Budget**
([`AGENTS.md`](./AGENTS.md)) and **spec-driven development**
([`SPEC.md`](./SPEC.md)); every architecture decision is recorded as an ADR in
[`docs/adr/`](./docs/adr).

> **Direction ([ADR-010](./docs/adr/010-platform-direction.md)).** Aegis evolved
> from a teaching monolith into a production fintech. Money rails, market data,
> KYC and screening run on **production-grade simulations behind real-adapter
> seams** — real providers plug in via configuration and the domain core never
> knows which implementation is active. Identity is **Keycloak OIDC**
> ([ADR-011](./docs/adr/011-keycloak-oidc-strangler-migration.md)); observability
> is **OpenTelemetry** ([ADR-012](./docs/adr/012-opentelemetry-observability.md)).

---

## Architecture & Engineering Reference

Where the rigor lives — the invariants and mechanisms that keep a financial
system correct, and the code and ADR that encode each. Negative tests assert
exact SQLSTATEs and race-condition attacks against real PostgreSQL
(`apps/api/tests/`).

| Concern | Where it lives |
| :--- | :--- |
| **Double-entry bookkeeping (`Σ DEBIT = Σ CREDIT`)** | [`post-ledger-transaction.ts`](./apps/api/src/domain/ledger/post-ledger-transaction.ts) — [ADR-002](./docs/adr/002-double-entry-ledger-and-integer-money.md) |
| **Integer minor-unit arithmetic (BIGINT cents & basis points)** | [`money.ts`](./packages/shared/src/money.ts) & [`financial-math.ts`](./apps/api/src/domain/money/financial-math.ts) |
| **Concurrency control (`SELECT ... FOR UPDATE`, sorted lock order) & deadlock avoidance** | [`post-ledger-transaction.ts`](./apps/api/src/domain/ledger/post-ledger-transaction.ts) — [ADR-003](./docs/adr/003-concurrency-locks-and-idempotency.md) |
| **Idempotency (`Idempotency-Key` + advisory lock + payload hash)** | [`idempotency.ts`](./apps/api/src/core/idempotency.ts) |
| **Storage-layer invariants & append-only reversals** | [`migrate.ts`](./apps/api/src/db/migrate.ts) (triggers/constraints) — [ADR-005](./docs/adr/005-storage-layer-invariants-and-reversals.md) |
| **Bi-temporal ledger & reconciliation worker** | [`balance-as-of.ts`](./apps/api/src/domain/ledger/balance-as-of.ts) & [`reconcile.ts`](./apps/api/src/domain/reconciliation/reconcile.ts) — [ADR-006](./docs/adr/006-bitemporal-ledger-and-reconciliation.md) |
| **Guarded order state machine, finite compliance holds, fee attribution** | [`order-state-machine.ts`](./apps/api/src/modules/trading/order-state-machine.ts) — [ADR-007](./docs/adr/007-guarded-order-state-machine-and-fee-attribution.md) |
| **Tamper-evident hash chain & transactional outbox** | [`verify-chain.ts`](./apps/api/src/domain/ledger/verify-chain.ts) & [`relay.ts`](./apps/api/src/domain/outbox/relay.ts) — [ADR-009](./docs/adr/009-hash-chain-outbox-and-observability.md) |
| **Identity: OIDC resource server (JWKS RS256, issuer-pinned, fail-closed)** | [`identity.ts`](./apps/api/src/core/identity.ts) & [`auth.ts`](./apps/api/src/core/auth.ts) — [ADR-011](./docs/adr/011-keycloak-oidc-strangler-migration.md) |
| **Observability: OpenTelemetry (dormant until an endpoint is configured)** | [`telemetry.ts`](./apps/api/src/core/telemetry.ts) — [ADR-012](./docs/adr/012-opentelemetry-observability.md) |
| **Staff-only compliance controls & separation of duties** | [`crm/routes.ts`](./apps/api/src/modules/crm/routes.ts) — [ADR-013](./docs/adr/013-crm-compliance-access-control.md) |

---

## Quick Start

```bash
# 1. Install dependencies across all workspaces (@aegis/shared, @aegis/api, @aegis/web)
npm install

# 2. Start the infrastructure stack via Docker Compose (PostgreSQL 17, Redis, Keycloak)
npm run db:up

# 3. Provision the OIDC realm (clients, roles, dev fixture identities)
AEGIS_BOOTSTRAP_DEMO_USERS=true npm run kc:bootstrap

# 4. Push schema and seed bank-profile fixtures (Alice & Bob) + Stock Market Assets
npm run db:push
npm run db:seed

# 5. Run Turborepo typecheck, build, and Unit + Real PostgreSQL Integration Tests
npm run typecheck
npm run build
npm test

# 6. Start the API (port 3333) and Web UI (port 5173) concurrently via Turborepo
npm run dev
```

---

## Security & Compliance Posture

- **Identity ([ADR-011](./docs/adr/011-keycloak-oidc-strangler-migration.md)).**
  Keycloak is the OIDC provider; the API is a resource server (JWKS RS256,
  issuer-pinned, fail-closed) and the SPA uses authorization-code + PKCE. There
  is no hand-rolled authentication — MFA, sessions, password policy, and
  revocation live in the IdP.
- **Privileged surfaces (Zone 1, [ADR-013](./docs/adr/013-crm-compliance-access-control.md)).**
  Operations and compliance controls are gated by `requireRole`; customers
  operate only on their own, ownership-scoped data. Supervisory compliance
  sign-offs enforce separation of duties (an officer may not approve an order
  they own).
- **Money integrity.** Double-entry ledger, integer cents, pessimistic locking
  in a deterministic order, idempotency keys, finite compliance holds, and a
  tamper-evident SHA-256 hash chain over the ledger.

---

## Dev Fixture Identities (Keycloak OIDC)

Authentication runs through Keycloak (ADR-011): the SPA's **Sign In** button
starts the authorization-code + PKCE flow against the `aegis` realm — MFA,
sessions, and password policy live in the IdP. The dev bootstrap
(`AEGIS_BOOTSTRAP_DEMO_USERS=true npm run kc:bootstrap`) provisions the fixture
identities:

- **Alice Silva:** `alice@aegis.bank` / `password123` (Account `1001-1`, realm roles `advisor` + `ops`)
- **Bob Santos:** `bob@aegis.bank` / `password123` (Account `1002-9`)

The first OIDC login JIT-provisions the bank profile (multi-currency accounts +
welcome capital); pre-existing rows are linked by email (anti-takeover guard: a
linked email refuses a different IdP subject). The document number is collected
later via the onboarding/complete endpoint (Phase 2 KYC).
