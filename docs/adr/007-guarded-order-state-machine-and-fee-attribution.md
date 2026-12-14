# ADR-007: Guarded Order State Machine, Finite Compliance Holds & Explicit Fee Attribution

> **Historical record** — written during the study-case era. Framing superseded
> by [ADR-010](./010-platform-direction.md); the technical decisions herein remain
> valid unless explicitly replaced by a later production ADR.

## Status

Accepted (Phase 3 — SOTA Hardening)

## Context

SOTA payment/exchange lifecycle designs (Payments Mastery's state-machine
patterns, Slash-style durable lifecycle workflows, card-network authorization
rules) converge on three requirements the original Aegis trading module was
missing:

1. **Unguarded status writes.** Order status changes were plain
   `UPDATE trade_orders SET status = ...` after an application-level check —
   a read-then-write race window. Two concurrent cancels could both release
   escrow (double-release), and a late event could silently overwrite a
   terminal state.
2. **Infinite holds.** A Gate 4 order stuck in `PENDING_COMPLIANCE_APPROVAL`
   locked cash/shares forever. Card networks never allow this: authorizations
   carry `capture_before` deadlines and platforms run schedulers to release
   lapsed holds.
3. **Implicit fee revenue.** Brokerage fees were silently absorbed inside
   `SYS-MARKET-CLEARING` (buys credited gross+fee to clearing; sells debited
   only net). The zero-sum loop held, but fee income was not *attributable* —
   an auditor could not answer "how much fee revenue did the broker book?"
   without reconstructing it from trade metadata.

## Decision

1. **Guarded state machine** (`modules/trading/order-state-machine.ts`):
   every status change goes through `transitionOrder()`, which
   - acquires `SELECT ... FOR UPDATE` on the order row (serializes concurrent
     transitions),
   - guards the current status against the lifecycle's legal `fromStatuses`
     (else **409 INVALID_ORDER_STATE** — concurrent writers can never both win),
   - applies a conditional `UPDATE ... WHERE status = <current> RETURNING`,
   - appends a row to the **append-only** `order_status_history` table (from,
     to, event source — `CLIENT` / `SYSTEM_TICKER` / `COMPLIANCE_OFFICER` /
     `HOLD_EXPIRY_SWEEPER` / `SEED` — trigger, reason) **in the same ACID
     transaction**. Storage-layer `BEFORE UPDATE/DELETE/TRUNCATE` triggers
     (SQLSTATE `23514`) make the history immutable, mirroring the ledger.
   Wired into: order creation (all three paths), client cancel, limit-order
   fills in the matching engine, and all three supervisory resolution outcomes
   (APPROVE→FILLED, APPROVE→OPEN, REJECT→CANCELLED). `FILLED` and `CANCELLED`
   are terminal — no legal transition out.
2. **Finite compliance holds.** `trade_orders.hold_expires_at` is set when an
   order enters `PENDING_COMPLIANCE_APPROVAL` (+`COMPLIANCE_HOLD_TTL_HOURS`,
   default 24h). `sweepExpiredComplianceHolds()` runs at boot and every 30s:
   per expired hold it releases the cash/share escrow, performs the guarded
   `PENDING → CANCELLED` transition (source `HOLD_EXPIRY_SWEEPER`), and marks
   the pending override `EXPIRED` — each in its own transaction, so one bad
   hold never blocks the sweep and a racing supervisory decision can never
   double-release escrow. OPEN limit orders deliberately remain good-til-
   cancelled (exchange convention); only compliance holds expire.
3. **Explicit fee attribution.** New system account role `SYS-FEES-REVENUE`
   per currency. All trade settlements (immediate fills, limit fills,
   supervisory settlements, seed trade) now post **three legs**:
   - BUY: user DEBIT gross+fee → clearing CREDIT gross + **fees CREDIT fee**
   - SELL: clearing DEBIT gross → user CREDIT (gross−fee) + **fees CREDIT fee**
   The zero-sum invariant is unchanged, but fee income is now a queryable,
   auditable account balance instead of a residual inside clearing.
4. **Rounding & precision policy** (documented at the top of
   `domain/money/financial-math.ts`): integer cents + basis points everywhere;
   exactly one HALF-UP rounding point per derived value; `calculateCompoundYield`
   is the single deliberate `Math.pow` exception (rounded once into integer
   cents, posted through the ledger like any movement); weighted-average price
   uses BigInt floor division; the `mode: 'number'` safe-integer ceiling
   (~2^53−1 cents) is documented with the production `mode: 'bigint'` path.

## Consequences

- **Positive:** concurrent cancels admit exactly one winner (proven by test);
  every order lifecycle is reconstructable from history ("it's FILLED" is no
  longer enough — the path, trigger, and reason are on record); lapsed holds
  self-heal instead of locking client funds forever; fee revenue is directly
  auditable.
- **Trade-offs:** one extra history row + one row lock per transition —
  negligible versus the correctness gain. The 30s sweeper interval is a
  documented constant (holds expire on hour scales, not seconds). Production
  would add a `capture_before`-style alerting channel before expiry; the study
  case releases silently but auditably.
