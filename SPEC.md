# SPEC.md — Architectural Contract: Aegis FinTech

## 1. Consolidated Tech Stack

- **Monorepo:** `Turborepo` + `npm workspaces` (`packages/shared`, `apps/api`, `apps/web`)
- **Runtime:** `Node.js 24` (pinned via `.nvmrc` + `engines`)
- **Shared Contracts (`@aegis/shared`):** `TypeScript` (strict) + `Zod` schemas + Integer Cents (`BIGINT` / `number`) utilities
- **Backend (`@aegis/api`):** `Fastify 5` + `Drizzle ORM` + `PostgreSQL 17` + the `postgres` driver + `Vitest` (hermetic unit + real-PostgreSQL integration suites)
- **Frontend (`@aegis/web`):** `React 19` + `Vite` + `@tanstack/react-query` + `Tailwind CSS v4` + `lucide-react`
- **Identity:** self-hosted `Keycloak` (OIDC) — the API is a resource server, the SPA uses authorization-code + PKCE ([ADR-011](./docs/adr/011-keycloak-oidc-strangler-migration.md))
- **Observability:** `OpenTelemetry` over OTLP HTTP — dormant until an endpoint is configured ([ADR-012](./docs/adr/012-opentelemetry-observability.md))

> Toolchain versions track each workspace's `package.json`. The production
> dependency pass (Node 24 engines, TypeScript 7, Zod 4, Vite 8, Fastify 5.12,
> Drizzle 0.45, postgres 4, Vitest 5) lands in the companion dependency PR.

## 2. Directory Structure

```text
AegisFintech/
├── AGENTS.md                     # engineering constitution (Selective Complexity Budget)
├── SPEC.md                       # this contract
├── turbo.json
├── docker-compose.yml            # PostgreSQL 17 + Redis + Keycloak
├── infra/keycloak/               # idempotent realm bootstrap (npm run kc:bootstrap)
├── docs/
│   ├── adr/                      # 001–013 architecture decision records
│   └── …                         # CRM / UX research & architecture plans
├── packages/shared/src/          # money.ts, schemas/, index.ts
├── apps/api/src/
│   ├── config/env.ts             # fail-fast env schema (Zod)
│   ├── core/                     # errors, auth, identity (OIDC), idempotency,
│   │                             #   retention, metrics, telemetry
│   ├── db/                       # index, schema, seed, migrate (ensureSchema)
│   ├── domain/
│   │   ├── money/financial-math.ts
│   │   ├── ledger/               # post / reverse / balance-as-of / verify-chain / system-accounts
│   │   ├── onboarding/           # JIT bank-profile provisioning
│   │   ├── outbox/relay.ts
│   │   └── reconciliation/reconcile.ts
│   └── modules/
│       ├── auth/                 # OIDC session introspection (/api/auth/me)
│       ├── accounts/  transfers/  savings/  fx/
│       ├── market/  trading/     # engine, compliance-engine, order-state-machine
│       ├── ledger/  ops/         # privileged ops surface (requireRole)
│       └── crm/                  # CRM & compliance controls (ADR-013)
└── apps/web/src/
    ├── api/client.ts
    ├── components/               # AppShell, ConfirmationModal, SkeletonRows, ToastBanner
    └── features/                 # auth, dashboard, transfers, savings, fx, trading, crm
```

## 3. Complexity Budget Map

- **Maximum Rigor (Zone 1 — `AGENTS.md` §1):**
  - `domain/ledger/post-ledger-transaction.ts`: double-entry (`Σ DEBIT == Σ CREDIT`), `SELECT ... FOR UPDATE` in sorted `account_id ASC` order, atomic balance updates.
  - `domain/money/financial-math.ts`: integer minor-unit (`cents`) math, basis points (`bps`), weighted-average stock price, compound interest.
  - `core/idempotency.ts`: `Idempotency-Key` + SHA-256 request fingerprint inside PostgreSQL.
  - `core/identity.ts` / `core/auth.ts`: OIDC resource server — JWKS RS256 verification (issuer-pinned, fail-closed), JIT bank-profile provisioning, and `requireRole` gates for privileged surfaces ([ADR-011](./docs/adr/011-keycloak-oidc-strangler-migration.md) / [ADR-013](./docs/adr/013-crm-compliance-access-control.md)). **No hand-rolled auth.**
  - `modules/crm/routes.ts`: staff-only compliance controls (Gate 2 restricted list, Gate 4 supervisory sign-off) with separation of duties ([ADR-013](./docs/adr/013-crm-compliance-access-control.md)).
- **Zero Ceremony (Zone 2 — KISS):**
  - Read endpoints (`GET /api/accounts/summary`, `GET /api/accounts/statement`, `GET /api/trading/portfolio`) query Drizzle directly in the vertical slice — no pass-through repositories or mappers.

## 4. Architecture Decision Records

`docs/adr/` is the memory (`AGENTS.md` §2.2). Historical records (001–009) are
the study-case-era evolution, kept as the record; production decisions live in
ADR-010 onward:

- **ADR-010** — platform direction: study case → production fintech; simulation behind real-adapter seams; retail neobank + brokerage shape.
- **ADR-011** — Keycloak OIDC and the strangler migration from hand-rolled JWTs.
- **ADR-012** — OpenTelemetry observability (phased 12a–12f).
- **ADR-013** — CRM & compliance surface: staff-only access control + separation of duties.
