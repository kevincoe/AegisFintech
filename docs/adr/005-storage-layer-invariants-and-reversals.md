# ADR-005: Storage-Layer Ledger Invariants, Append-Only Reversals & Finite Idempotency Windows

> **Historical record** — written during the study-case era. Framing superseded
> by [ADR-010](./010-platform-direction.md); the technical decisions herein remain
> valid unless explicitly replaced by a later production ADR. The token-revocation
> decision below (`revoked_jtis` jti blocklist) was explicitly replaced by
> [ADR-011](./011-keycloak-oidc-strangler-migration.md) — OIDC; revocation is the IdP's.

## Status

Accepted (Phase 1 — SOTA Hardening)

## Context

The original Aegis ledger enforced its invariants in **application code**
(`assertBalancedPostings`, `CURRENCY_MISMATCH` checks, append-only convention).
Current reference models for core banking (Formance's 4-layer core banking
reference model and the PostgreSQL ledger enforcement patterns) converge on a
stronger rule: **invariants must be enforced by the storage layer**, because a
migration script, an admin tool, or a bug in a second service will eventually
write outside the application boundary. Application-layer checks leave race
windows and can simply be bypassed.

Three additional gaps were identified against the state of the art:

1. **No correction path.** The ledger was append-only *by convention*, but there
   was no sanctioned way to correct a wrong posting — the only options would be
   forbidden `UPDATE`s or a new offsetting transfer with no linkage. SOTA
   invariant: *never edit or delete a posting; corrections are reversal postings
   that stay linked to the original.*
2. **Cosmetic logout.** `POST /api/auth/logout` only cleared the cookie; a
   copied token remained replayable for its full 7-day lifetime (no `jti`
   revocation).
3. **Infinite idempotency keys.** Idempotency records lived forever, turning
   keys into permanent deduplication. SOTA (Stripe, Open Finance Brasil, IETF
   idempotency draft) treats keys as a **finite-window contract** (24h typical,
   48h for settlement) with documented expiry.

## Decision

1. **Storage-layer invariants (PostgreSQL, applied idempotently in `migrate.ts`):**
   - **Sum-to-zero per currency at COMMIT** — `ledger_entries_balanced`, a
     `DEFERRABLE INITIALLY DEFERRED` constraint trigger (entries stream in one
     row at a time, so the check must run at commit). Violations raise SQLSTATE
     `23514`.
   - **No empty transactions** — `ledger_tx_has_entries` deferred constraint
     trigger rejects a committed header with zero entries.
   - **Append-only history** — `BEFORE UPDATE / DELETE / TRUNCATE` triggers on
     both ledger tables reject every mutation with SQLSTATE `23514` and a hint
     pointing to the reversal path.
   - **Cross-currency postings structurally impossible** — composite FK
     `(account_id, currency) REFERENCES accounts (id, currency)` backed by a
     unique index on `accounts (id, currency)`; violations raise `23503` with
     no trigger code involved.
2. **Append-only correction via REVERSAL postings.** New `REVERSAL` ledger
   category, `ledger_transactions.reverses_id` self-FK with a **partial unique
   index** (at most one reversal per original), and
   `domain/ledger/reverse-ledger-transaction.ts` which loads the original
   entries, flips every direction, and re-posts through the full
   `postLedgerTransaction` pipeline (balance validation, locks, idempotency).
   A reversal can never itself be reversed. The HTTP surface is
   `POST /api/ledger/transactions/:id/reverse` (Idempotency-Key required,
   party-scoped ownership gate: the requester must own ALL user-owned accounts
   involved; system-only transactions are not user-reversible).
   **Production note:** this endpoint would sit behind an explicit
   operations/compliance role with dual control; the study case exposes the
   party-scoped version so the mechanism is exercisable end-to-end.
3. **Genuine token revocation.** JWTs now carry a `jti` claim; logout inserts
   it into `revoked_jtis` and `requireAuth` rejects revoked jtis. Legacy tokens
   without `jti` skip the check (backward compatible).
4. **Finite idempotency window.** `IDEMPOTENCY_TTL_HOURS` (default 24) bounds
   how long a key can be replayed; `core/retention.ts` purges expired
   idempotency records and revocation records older than the token lifetime,
   swept hourly by `server.ts`. Clients must treat the key window as documented,
   not infinite.
5. **Strict CORS allowlist.** `origin: true` + `credentials: true` reflected
   ANY origin on credentialed requests (a cross-site attack vector); origins now
   come from the validated, comma-separated `CORS_ORIGIN` env var. Cookies
   remain `httpOnly` + `SameSite=Lax` for CSRF defence in depth.

## Consequences

- **Positive:** a bad write fails at COMMIT instead of corrupting the books;
  corrections are permanent, linked, auditable events; stolen tokens die on
  logout; the negative-test suite (`tests/integration/ledger-invariants.integration.test.ts`)
  proves every invariant by asserting exact SQLSTATEs.
- **Trade-off:** deferred constraint triggers add one small aggregate query per
  inserted entry row at commit time — negligible for 2–4-entry transactions.
  The party-scoped reversal gate is deliberately simpler than a production ops
  role model (documented above). Trigger-based immutability stops mistakes;
  production deployments should additionally revoke `UPDATE/DELETE` privileges
  on the ledger tables from the application role so triggers cannot be disabled.
