# ADR-014: Banking Core Productionization (Phase 2)

## Status

Accepted — incrementally shipped (Phase 2a landed; 2b–2e pending).
Supersedes nothing; implements ADR-010 §1/§2/§7 and resolves the product
decisions ADR-013 parked. Numbering note: ADR-010's phase plan mapped
Phase 3 → ADR-014 and Phase 4 → ADR-015; with this ADR taking 014, those
shift to **ADR-015 (Phase 3)** and **ADR-016 (Phase 4)**.

## Context

Phase 1 delivered the production foundation (OIDC identity, fail-fast config,
Redis, health/graceful shutdown, Docker/compose profiles, CI/CD, OTel 12a/12b).
The banking domain core survived hardening intact: double-entry ledger +
tamper-evident hash chain, idempotency, reconciliation, outbox, order state
machine, suitability engine. What is missing for ADR-010 §7's banking/trading/
compliance definitions of done:

- **Adapter seams**: `MoneyRailAdapter` / `MarketDataFeed` existed nowhere —
  transfers settled directly via the ledger primitive; the market engine was
  directly wired. ADR-010 §1 requires provider-agnostic seams so going live is
  "a configuration and contract-test exercise, not a rewrite".
- **PIX-style key addressing**: recipients resolved by e-mail/document/account
  number only; no BACEN key types (CPF/EMAIL/PHONE/EVP), no Davam-style lookup.
- **KYC onboarding**: JIT provisioning defaults everyone to `TIER_2_STANDARD`;
  document collection was explicitly deferred ("Phase 2 KYC"); tier daily
  limits were encoded in the CRM route but never enforced on transfers.
- **AML/sanctions**: PEP fields existed on `kyc_profiles`; no screening adapter,
  no structuring/velocity monitoring, no case queue.
- **Order book**: limit orders matched at full quantity against the random-walk
  price; no price-time-priority book, no partial fills, no market-maker.
- **Regulatory reporting**: fee attribution existed inside fill postings
  (ADR-007); no fee-attribution reports or regulatory statements.

## Decision

### 1. Adapter seams (Phase 2a — shipped)

- `MoneyRailAdapter` (`apps/api/src/domain/rail/adapter.ts`): the
  instant-payment rail as a provider-agnostic contract — `resolveAddress`,
  `settle`, `reverse`. `SimulatedRail` settles internally via the ledger (the
  current behavior, extracted verbatim); `PspSandboxRail` (Asaas-style stub)
  submits to an external rail behind an injected `RailTransport`.
- `MarketDataFeed` (`apps/api/src/domain/market-feed/feed.ts`): the
  quotes surface; `SimulatedFeed` is the feed-facing face of the existing
  random-walk engine (the engine stays the simulation core); `RestFeed` is the
  real-feed seam stub with the same injected-transport pattern.
- Provider selection is configuration: `RAIL_PROVIDER` /
  `MARKET_FEED_PROVIDER` (default `simulated`). A non-default provider without
  credentials **crashes boot** (env.ts post-parse guard) — seams are
  config-selectable only when keys exist (ADR-010 §1).
- Contract tests drive both stubs through fake transports (no network, no
  keys) and the simulated implementations against real PostgreSQL — when a
  real adapter lands, the same contract holds; only the transport changes.

### 2. Execution model: transactional rails keep guarantees at the route level

The money path's atomicity + idempotency guarantees (ADR-003/005) live in the
route's `executeIdempotent` transaction — they must not move under the adapter.
Transactional rails (`SimulatedRail`) settle **inside the caller's transaction**
(`RailSettleContext.tx`); PSP rails ignore the context (submission is an
external API call) and return async receipts (`settled: false` + external id) —
the ledger effect lands when the rail confirms (webhook/polling flow is
go-live work, Phase 4/ops).

### 3. PIX key rules (BACEN-shaped)

- Key types: `CPF`, `EMAIL`, `PHONE`, `EVP` (server-generated random UUID).
- Normalization (what gets stored/compared): CPF digits-only with the real
  mod-11 check-digit algorithm; e-mail lowercased; phone E.164-style
  `+55DDDnumber` (country code required — an 11-digit string is CPF-shaped by
  rule, a documented simplification); EVP a UUID.
- **Globally unique per value** (one key, one owner — BACEN rule). Deletion is
  a deactivation (`status`), preserving ownership history; re-registering your
  own inactive key reactivates it.
- CPF keys must match the holder's registered document when one is on file
  (users onboarded without a document may register any CPF-shaped key — the
  document is collected via the onboarding flow, Phase 2b).
- Resolution precedence: PIX key first, then legacy identifiers (e-mail /
  document / account number) — the p2p path and the resolve surface agree
  because both go through the rail adapter.
- **Privacy** (§1.4.4): the resolve endpoint (`POST /api/pix/resolve`,
  Davam-style confirmation UX) returns holder name + masked document
  (`***.456.789-**`) only — never the account number. Regression-tested.

### 4. Product decisions (locked with the product owner)

These resolve the items ADR-013 parked as open product decisions:

1. **`PUT /api/crm/kyc`** (currently requireAuth-only — any customer could set
   their own tier/PEP status/daily limit): **replaced** in Phase 2b — direct
   tier-setting becomes staff-only (`requireRole`), and the self-service KYC
   onboarding flow (documents → verification → tier progression) becomes the
   customer path. Closes the self-elevation hole structurally.
2. **`GET /api/crm/overview`** auto-provisioning a VERIFIED KYC profile:
   **removed** — the overview shows the real profile; onboarding drives the
   tier. (JIT provisioning's `TIER_2_STANDARD` default flips to
   `TIER_0_UNVERIFIED` in 2b — verify → progress, per ADR-010 §2.)
3. **Roles on `/api/auth/me` + CRM reach**: the API exposes realm roles so the
   SPA can gate staff surfaces; CRM routes stay server-gated (`requireRole`).
4. **Order-book liquidity (2d)**: **house market-maker** — simulated house
   quotes (deterministic spread) on both sides; users cross against the book.
5. **PIX addressing (2a)**: keys + account numbers — key management
   (register/list/deactivate) ships with resolution; transfers accept keys.
6. **Regulatory reporting scope (2e)**: fee-attribution reports + account/
   transaction statements + simulated BACEN/CVM-style reports behind the same
   adapter-seam pattern.

### 5. Increments

| # | Workstream | Status |
|---|------------|--------|
| 2a | Adapter seams (rail + feed), PIX keys, behavior-neutral transfer refactor | **shipped** |
| 2b | KYC onboarding + tier-limit enforcement + ADR-013 resolutions (items 1–3) | pending |
| 2c | AML/sanctions screening adapter + structuring/velocity monitoring + case queue | pending |
| 2d | Order book (price-time priority, partial fills, house market-maker) | pending |
| 2e | Regulatory reporting (fee attribution + statements + simulated reports) | pending |

## Phase 2a shipped record

- `domain/rail/`: `adapter.ts` (contract), `pix-keys.ts` (validation/
  normalization/detection — pure), `simulated-rail.ts` (ledger settlement +
  resolution precedence), `psp-sandbox-rail.ts` (stub + injected transport),
  `factory.ts`.
- `domain/market-feed/`: `feed.ts`, `simulated-feed.ts`, `rest-feed.ts`
  (stub), `factory.ts`. The 2d order book is the first consumer; 2a ships the
  seam + contract tests, not the consumer.
- `pix_keys` table (migration + schema), `modules/pix/routes.ts`
  (register/list/deactivate/resolve), p2p transfer refactored onto the rail
  adapter (response contract byte-identical — `ledgerReceipt` keeps its exact
  pre-seam shape), `RAIL_*` / `MARKET_FEED_*` env contract + boot guards.
- Evidence: typecheck 3/3 · suite **108/108 (14 files), two consecutive
  runs** · build 3/3. The refactor is behavior-neutral: every pre-existing
  p2p idempotency/ledger/banking test passes unchanged through the adapter.
- New tests: `unit/pix-keys.test.ts` (real mod-11 CPF vectors),
  `unit/provider-stubs.test.ts` (stub conformance via fake transports),
  `integration/rail-adapter.integration.test.ts` (resolution precedence,
  balanced postings, self-transfer, key ownership, EVP lifecycle + privacy
  regression, append-only reversal), `integration/market-feed.integration.test.ts`.

## Honest logs (AGENTS.md §2.3)

- Mid-build, the rail contract test used a **hardcoded CPF** in the persistent
  shared dev DB — the first run passed, the second collided on
  `users_document_idx`. Fixed with a run-unique valid CPF generator (random
  body + computed mod-11 check digits). The generator itself initially had a
  bug (the second check digit indexed the 9-digit body instead of the
  10-digit candidate → `NaN` suffix → malformed CPF); caught by the suite,
  fixed, and now guarded by an `isValidCpf` sanity assert in the test.
- One full-suite run showed transient **banking-suite failures under parallel
  load** (JIT-provisioning 500s) while the banking suite passed in isolation
  and both post-fix runs were green. Under observation; the likely mechanism
  is the latent race below.

## Carry-forward / risks

1. **Account-number collision race (latent, production-relevant)**: JIT
   provisioning generates account numbers from a random 81,000-value space
   (`randomInt(1000,10000)-randomInt(1,10)`); concurrent signups can collide
   on `accounts_number_currency_idx` → 500. Phase 2b hardening: widen the
   space and/or retry with a fresh prefix on SQLSTATE 23505 (structural fix,
   not a band-aid), plus a regression test driving concurrent provisioning.
2. **PII redaction boundary** (ADR-012 12c): `url.path` carries the full
   request URL including query string — the redaction processor must scrub
   query values (or normalize via the plugin's `requestHook`).
3. **Hook-span volume** (ADR-012 12f): `instrumentHooks` defaults on; probe
   `ignorePaths` + sampling land with the sampling policy.
4. **PSP go-live**: exact vendor contract + confirmation flow (webhook/
   polling) + ledger catch-up postings — configuration + contract-test work
   when keys/licenses exist (Phase 4/ops boundary).
5. Image-size optimization, TLS/LB + browser-facing Keycloak routing, VM
   deploy automation (ADR-010 §4 / Phase 4).

## Consequences

**Positive:** the money path is now provider-agnostic by construction — the
ledger, hash chain, idempotency, and reconciliation machinery survive any rail
swap intact; PIX-style addressing is a real product surface with privacy
regression tests; the stub seams make go-live a configuration exercise.

**Trade-offs:** the simulated rail remains the default (no real value moves
until licensing + provider contracts exist — Zone 1 honesty, ADR-010 §1);
`MarketDataFeed` ships ahead of its first consumer (2d) — the seam is
contract-tested so the consumer lands against a proven interface; the phone-key
country-code requirement is a documented simplification (CPF-shape rule).