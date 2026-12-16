# ADR-006: Bi-Temporal Ledger Timestamps & Reconciliation as a Separate Concern

> **Historical record** — written during the study-case era. Framing superseded
> by [ADR-010](./010-platform-direction.md); the technical decisions herein remain
> valid unless explicitly replaced by a later production ADR.

## Status

Accepted (Phase 2 — SOTA Hardening)

## Context

The state-of-the-art reference models for core banking (Formance's layered
reference model, the Fintech bitemporal patterns, and reconciliation-at-scale
engineering guides) converge on two requirements Aegis was missing:

1. **Bi-temporality.** A single `created_at` column cannot answer the two
   questions examiners actually ask:
   - *As-of (valid time):* "What was the **corrected** balance on date V?"
   - *As-was (transaction time):* "What did we **believe** the balance was on
     date V, as of knowledge date T?"
   Without two time axes, late-arriving corrections and cut-off reconciliation
   silently corrupt historical reports.

2. **Reconciliation as a separate concern.** Aegis stored a materialized
   `balance_cents` column updated inside every ledger transaction (a projection,
   per the MongoDB/BIAN sub-ledger pattern) — but nothing ever *verified* the
   projection against the immutable history it claims to represent. SOTA is
   explicit: "a stored running total can fall out of sync with actual history";
   reconciliation must be a parallel, stateless worker with break records,
   classifications, and owners — not an afterthought.

## Decision

1. **Two time axes on every posting** (`ledger_transactions`):
   - `effective_at` — when the movement economically took place (value date).
     `postLedgerTransaction` accepts an optional `effectiveAt` so backdated
     corrections land in the cut-off where they belong; defaults to now().
   - `recorded_at` — when the system learned about it (knowledge time).
   - Semantic caveat: rows created before this ADR received `NOW()` for both
     columns (pre-ADR-006 history has no backdated value dates). The
     append-only triggers (ADR-005) do not fire on `ALTER TABLE ADD COLUMN`,
     so the migration is safe.
2. **Point-in-time balance fold** — `domain/ledger/balance-as-of.ts` reconstructs
   any account's balance at date V purely from immutable entries (CREDIT +,
   DEBIT −, per the ADR-002 convention), never from the materialized column.
   `GET /api/accounts/statement?asOf=<ISO>` exposes the as-of statement view
   and surfaces both timestamps for the Engineering X-Ray inspector.
3. **Reconciliation worker** — `domain/reconciliation/reconcile.ts` runs two
   checks and records results as audit rows in `reconciliation_breaks`:
   - `MATERIALIZED_DRIFT`: fold every account's entries vs. `balance_cents`;
     mismatch → OPEN break carrying expected/folded/delta; re-alignment
     auto-resolves it.
   - `GLOBAL_ZERO_SUM`: the closed-loop invariant (signed sum of ALL entries per
     currency = 0). Because the ledger is append-only at the storage layer
     (ADR-005), a violation is only reachable through privilege escalation —
     the check is the tripwire that would catch it.
   The worker runs at boot and on `RECONCILIATION_INTERVAL_MS` (default 60s)
   in `server.ts`, and is manually triggerable via the ops surface:
   `POST /api/ops/reconciliation/run`, `GET /api/ops/reconciliation/breaks`,
   `POST /api/ops/reconciliation/breaks/:id/resolve` (strict OPEN → RESOLVED
   lifecycle with an auditable resolution note; re-resolve → 409).
4. **Breaks are records, not exceptions.** Every break carries account,
   currency, check type, expected/folded/delta cents, JSONB details, and a
   status lifecycle — the minimum-viable exception record from the
   reconciliation guides (source references, classification, owner note,
   resolution timestamp).

## Consequences

- **Positive:** point-in-time balances are reconstructable and reproducible;
  drift between projection and history is detected within one interval and
  tracked to resolution; the closed-loop invariant has an automated tripwire.
- **Trade-offs:** the fold comparison is O(entries) per run — fine at study-case
  scale; production would use per-account snapshots (`balance(account,T) =
  snapshot ⊕ fold(postings after snapshot)`) or incremental folding. The
  GLOBAL_ZERO_SUM negative path is deliberately untestable through the app
  (append-only makes it unreachable) — that unreachability *is* the defense.
