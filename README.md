# Aegis FinTech — Digital Banking & Stock Market Study Case

A full-stack **Banking & Capital Markets Platform** built as a software engineering and software architecture study case. Designed strictly around the **Selective Complexity Budget (`AGENTS.md`)** and **Spec-Driven Development (`SPEC.md`)**.

---

## 1. What You Will Learn & Practice Here

| Engineering Pillar | Where to Study It in the Codebase |
| :--- | :--- |
| **Double-Entry Bookkeeping (`∑ DEBIT = ∑ CREDIT`)** | [`apps/api/src/domain/ledger/post-ledger-transaction.ts`](./apps/api/src/domain/ledger/post-ledger-transaction.ts) |
| **Integer Minor-Unit Arithmetic (`BIGINT` cents & Basis Points)** | [`packages/shared/src/money.ts`](./packages/shared/src/money.ts) & [`apps/api/src/domain/money/financial-math.ts`](./apps/api/src/domain/money/financial-math.ts) |
| **Concurrency Control (`SELECT ... FOR UPDATE`) & Deadlock Avoidance (`ORDER BY id ASC`)** | [`apps/api/src/domain/ledger/post-ledger-transaction.ts`](./apps/api/src/domain/ledger/post-ledger-transaction.ts) & [`docs/adr/003-concurrency-locks-and-idempotency.md`](./docs/adr/003-concurrency-locks-and-idempotency.md) |
| **Idempotency Keys (`Idempotency-Key` + Transactional Advisory Lock + Payload Hash)** | [`apps/api/src/core/idempotency.ts`](./apps/api/src/core/idempotency.ts) |
| **Stock Order Book Escrow & Weighted Average Cost (`Preço Médio`)** | [`apps/api/src/modules/market/engine.ts`](./apps/api/src/modules/market/engine.ts) & [`apps/api/src/modules/trading/routes.ts`](./apps/api/src/modules/trading/routes.ts) |
| **Real PostgreSQL Concurrency & Race-Condition Attack Tests** | [`apps/api/tests/integration/banking-and-market.integration.test.ts`](./apps/api/tests/integration/banking-and-market.integration.test.ts) |
| **Storage-Layer Invariants & Append-Only Reversals** | [`apps/api/src/db/migrate.ts`](./apps/api/src/db/migrate.ts) (triggers/constraints) & [`apps/api/src/domain/ledger/reverse-ledger-transaction.ts`](./apps/api/src/domain/ledger/reverse-ledger-transaction.ts) — [ADR-005](./docs/adr/005-storage-layer-invariants-and-reversals.md) |
| **Bi-Temporal Ledger (`effective_at`/`recorded_at`) & Reconciliation Worker** | [`apps/api/src/domain/ledger/balance-as-of.ts`](./apps/api/src/domain/ledger/balance-as-of.ts) & [`apps/api/src/domain/reconciliation/reconcile.ts`](./apps/api/src/domain/reconciliation/reconcile.ts) — [ADR-006](./docs/adr/006-bitemporal-ledger-and-reconciliation.md) |
| **Guarded Order State Machine, Finite Compliance Holds & Fee Attribution** | [`apps/api/src/modules/trading/order-state-machine.ts`](./apps/api/src/modules/trading/order-state-machine.ts) & [`apps/api/src/modules/trading/hold-expiry.ts`](./apps/api/src/modules/trading/hold-expiry.ts) — [ADR-007](./docs/adr/007-guarded-order-state-machine-and-fee-attribution.md) |
| **API Security Posture (FAPI 2.0 delta, documented)** | [ADR-008](./docs/adr/008-api-security-posture-fapi-delta.md) |
| **Tamper-Evident Hash Chain, Transactional Outbox & Observability** | [`apps/api/src/domain/ledger/verify-chain.ts`](./apps/api/src/domain/ledger/verify-chain.ts) & [`apps/api/src/domain/outbox/relay.ts`](./apps/api/src/domain/outbox/relay.ts) — [ADR-009](./docs/adr/009-hash-chain-outbox-and-observability.md) |

---

## 2. Quick Start

```bash
# 1. Install dependencies across all workspaces (@aegis/shared, @aegis/api, @aegis/web)
npm install

# 2. Start PostgreSQL 17 via Docker Compose
npm run db:up

# 3. Push schema and seed Demo Users (Alice & Bob) + Stock Market Assets
npm run db:push
npm run db:seed

# 4. Run Turborepo typecheck, build, and Unit + Real PostgreSQL Integration Tests
npm run typecheck
npm run build
npm test

# 5. Start the API (port 3333) and Web UI (port 5173) concurrently via Turborepo
npm run dev
```

### SOTA Hardening (ADR-005 → ADR-009)

The study case was hardened against current core-banking reference models:
storage-layer ledger invariants with append-only reversals, bi-temporal
timestamps with a reconciliation worker and break register, guarded order
state machines with finite compliance holds and explicit fee attribution, a
tamper-evident SHA-256 hash chain over the ledger, a transactional outbox with
SSE fan-out, correlation IDs, and `/metrics`. Each phase ships with negative
tests asserting exact SQLSTATEs — see `docs/adr/005` through `009`.

### Pre-Seeded Demo Accounts

- **Alice Silva:** `alice@aegis.bank` / `password123` (Account `1001-1`)
- **Bob Santos:** `bob@aegis.bank` / `password123` (Account `1002-9`)
*(You can switch between Alice and Bob with a single click in the top navigation bar!)*
