# ADR-009: Operational Hardening — Tamper-Evident Hash Chain, Transactional Outbox & Observability

> **Historical record** — written during the study-case era. Framing superseded
> by [ADR-010](./010-platform-direction.md); the technical decisions herein remain
> valid unless explicitly replaced by a later production ADR.

## Status

Accepted (Phase 4 — SOTA Hardening)

## Context

Three production concerns round out the banking-core study case, each chosen
because it teaches a pillar without adding ceremony (Zone 2 test):

1. **Tamper evidence.** The compliance audit log already carried an
   HMAC-SHA256 fingerprint (SEC 17a-4 style), but the ledger itself relied
   solely on triggers + zero-sum checks. SOTA ledger designs add hash-linked
   records so any forged, reordered, or altered posting is cryptographically
   detectable.
2. **Dual-write hazard.** Balance changes had no event channel for downstream
   consumers (notifications, monitoring, reconciliation tooling). Writing the
   state change and "announcing" it as two operations is the classic lost-event
   bug; SOTA mandates the **transactional outbox**.
3. **Observability.** A banking API needs correlation IDs across logs and
   minimal metrics; production SLOs start with posting volume, break counts,
   and fill rates.

Full event sourcing / CQRS was explicitly **rejected**: the ledger is already
the append-only source of truth (ADR-002/005/006), and rebuilding projections
from it is the reconciliation worker's job (ADR-006). An outbox + in-process
relay demonstrates the pattern at study-case scale.

## Decision

### 1. Tamper-Evident Hash Chain (`domain/ledger/verify-chain.ts`)

- `ledger_transactions` gains `seq_no` (monotonic insertion sequence),
  `prev_hash`, and `record_hash`.
- `postLedgerTransaction` acquires `pg_advisory_xact_lock(hashtext('aegis_ledger_hash_chain'))`
  **after** all account row locks (consistent lock order: accounts → chain ⇒
  no deadlocks), assigns `seq_no = MAX(seq_no)+1`, reads the chain head, and
  computes `record_hash = SHA-256(prev_hash || canonical_payload)`.
- **Why `seq_no` and not `created_at`:** `created_at` reflects transaction
  START time; under concurrency two postings can commit out of clock order,
  producing false verification failures. The chain lock serializes assignment,
  making `seq_no` a strict insertion order.
- **Canonical payload:** scalar fields only (`seqNo`, `id`, `category`,
  `description`, `reversesId`, normalized `effectiveAt`/`recordedAt` ISO
  strings, `idempotencyKey`). JSONB `metadata` is deliberately excluded —
  PostgreSQL normalizes jsonb key order, so re-serializing a stored row is not
  guaranteed byte-identical to the writer's JSON. Metadata tampering remains
  impossible regardless: the ADR-005 triggers reject every UPDATE/DELETE.
- **Legacy rows** (NULL `record_hash`, pre-chain) are skipped and counted;
  the chain starts at GENESIS (`'0'×64`) with the first chained row. Their
  integrity is still enforced by the append-only + zero-sum triggers.
- Verification: `GET /api/ops/ledger/verify-chain` walks the chain and returns
  `{ valid, checkedRows, legacyRowsSkipped, firstBrokenAt }` pinpointing the
  first broken link or mismatched hash. A negative test forges a row with a
  bogus `record_hash` **inside a transaction holding the chain lock** (so no
  concurrent writer can interleave) and asserts detection — then rolls back.
- **Lock-ordering contract:** the chain lock is always the LAST lock a
  transaction takes — involved account row locks (`SELECT … FOR UPDATE`,
  sorted) come first. Any transaction that writes `ledger_entries` while
  holding the chain lock (the forged-row probe included) MUST lock the
  referenced account rows before the chain lock; inverting that order creates
  a deadlock cycle with concurrent `postLedgerTransaction` writers (proven
  empirically under parallel test load — SQLSTATE 40P01 — and fixed).

### 2. Transactional Outbox (`domain/outbox/relay.ts`)

- `outbox_events` table; **step 8** of `postLedgerTransaction` inserts
  `ledger.transaction.posted` **in the same ACID transaction** as the posting
  — a rolled-back posting provably leaves no event behind (tested).
- Relay: polls unpublished events (boot + every `OUTBOX_RELAY_INTERVAL_MS`,
  default 5s), fans out to in-process subscribers (SSE via
  `GET /api/events/stream`), and marks rows published with a **guarded
  update** (`WHERE published_at IS NULL` — concurrent relays cannot
  double-publish).
- Semantics are honestly **at-least-once**: consumers dedupe on event id —
  the same discipline brokers demand. Production would replace the poller with
  CDC (Debezium tailing the WAL) or a broker bridge; the pattern that matters
  (atomic write + idempotent consumption) is identical.

### 3. Observability

- **Correlation IDs:** Fastify `genReqId` adopts inbound `x-request-id`
  (≤128 chars) or mints a UUID; an `onRequest` hook echoes it on every
  response; pino automatically includes `request.id` in request-scoped logs.
- **Metrics:** dependency-free Prometheus text exposition at `GET /metrics`
  (auth required; production would network-gate it). Counters: ledger
  postings by category, HTTP requests by method/route/status, market ticks,
  limit-order fills, reconciliation runs/breaks. In-process only — counters
  are operational signals, never financial records.

## Consequences

- **Positive:** forged/reordered ledger rows are cryptographically detectable
  (proven by negative test); no dual-write hazard between postings and their
  events; every log line and response is correlatable; SLO-grade counters
  exist without a single new dependency.
- **Trade-offs:** the advisory chain lock serializes posting hash computation
  globally (fine at study-case scale; production shards chains per account or
  per partition). The relay adds one polling query per interval. Hash-chain
  verification is O(rows) — a snapshots/head-cache strategy is the documented
  production path. FAPI 2.0 posture delta is deliberately documented, not
  implemented (ADR-008).
