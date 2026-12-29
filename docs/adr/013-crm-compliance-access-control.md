# ADR-013: CRM & Compliance Surface — Staff-Only Access Control & Separation of Duties

## Status

Accepted (production-readiness audit; banking-core hardening)

## Context

The CRM & Compliance module (`apps/api/src/modules/crm/`, added in `d56f5cd`)
introduced a Salesforce-FSC-inspired "Client 360" workspace: household rollups,
KYC tier & PEP surveillance, a 5-dimension suitability profiler, an advisor
interaction timeline, a Gate 2 restricted-securities list, and a Gate 4
supervisory compliance queue. It was the first substantial feature landed
**outside the per-phase ADR discipline** (`AGENTS.md` §2.1 / §3 require an ADR
for every architecture decision), and the production-readiness audit found its
access-control posture below the constitution's Zone 1 bar.

The audit's central finding: the compliance-critical endpoints were gated by
`requireAuth` alone — **any authenticated customer** could call them:

- `POST /api/compliance/restricted-securities` — add or lift a Gate 2 blackout.
  The list is **global** (keyed by symbol, not user) and is enforced on every
  customer's trading path, so a customer lifting a restriction affects *all*
  customers.
- `POST /api/compliance/overrides/:orderId/resolve` — the "Supervisory
  Compliance Officer" sign-off that APPROVEs/REJECTs orders held in
  `PENDING_COMPLIANCE_APPROVAL` and settles them through the ledger. The handler
  took `officerId = request.authUser.id` with **no role check and no
  owner≠officer separation** — a customer could approve a held order, defeating
  ADR-007's finite compliance holds and moving money.

By contrast the `ops` surface already gates every route with
`requireRole('ops', 'admin')`. The customer-facing modules (accounts, transfers,
savings, FX, trading, ledger) are correctly `requireAuth`-only because they are
ownership-scoped self-service; CRM was the outlier, and not all of its endpoints
are ownership-scoped.

## Decision

### 1. Privileged-surface role model

`AGENTS.md` Zone 1 gates privileged surfaces on `requireRole` (roles live in
`realm_access` per ADR-011; plain customers carry none). The realm roles are
`advisor`, `ops`, `compliance`, `admin`. The CRM & Compliance access model:

- **Customer self-service** (`requireAuth`, ownership-scoped): the caller's own
  overview, suitability questionnaire, and interaction/life-event notes, all
  scoped to `request.authUser.id`. No elevated privilege, no cross-user reach.
- **Back-office compliance controls** (`requireAuth` +
  `requireRole('compliance', 'ops', 'admin')`): the Gate 2 restricted-securities
  list and the Gate 4 supervisory override queue. These are staff functions with
  global or money-moving impact; front-office `advisor` and plain customers are
  excluded.

### 2. Gate 2 restricted-securities list is staff-only

`POST /api/compliance/restricted-securities` now requires a staff role. The list
is a global trading control — a customer must never be able to add or lift a
blackout. `addedBy` now records the staff actor.

### 3. Gate 4 supervisory sign-off is staff-only + separation of duties

`POST /api/compliance/overrides/:orderId/resolve` now requires a staff role,
**and** the handler enforces separation of duties: the officer resolving an
override may not be the order's owner (`order.userId === officerId` → 403). A
compliance hold exists so an *independent* officer reviews it; self-approval of
one's own order defeats the control even for staff.

### 4. Security regression tests land with the fix

`AGENTS.md` §1 (Pragmatic Testing Policy) mandates security regression tests for
every auth/permission/data-exposure change. `banking-and-market.integration.test.ts`
test 12 asserts, against real PostgreSQL + the test issuer:

- a customer gets **403** on `restricted-securities` and on `override resolve`;
- a staff officer who **owns** a held order gets **403** resolving their own
  (separation of duties);
- tests 9/10 were re-pointed so Gate 2 / Gate 4 *setup* comes from a staff
  officer token, not a customer — the suite no longer encodes the hole.

## Open items — product decisions deliberately NOT taken here

These are audit findings that need a product call. This ADR fixes the
unambiguous security holes and records the rest rather than guessing:

1. **`PUT /api/crm/kyc` is a self-scoped tier setter.** It sets the *caller's*
   KYC tier and the UI frames it as "Simulate KYC Tier (Test Gate 1 Block)".
   The tier's `dailyTransferLimitCents` is **not enforced** on transfers (only
   set at onboarding), so self-assignment has no enforced money impact — but it
   is a didactic surface, and role-gating it is incoherent (a staff token would
   set the *staff member's* own tier, not a client's). The production shape is
   either a staff-managed **client** KYC endpoint (target `userId`) or removal
   of the simulation surface. Decision pending.
2. **`GET /api/crm/overview` auto-provisions a VERIFIED KYC profile** on read —
   redundant with onboarding provisioning, which already creates TIER_2/VERIFIED.
   A read endpoint with a write side-effect; revisit.
3. **The CRM workspace + nav tab are reachable by every authenticated customer**,
   and `/api/auth/me` does not expose roles — so the SPA cannot yet gate the
   surface. Gating it end-to-end (roles in `/api/auth/me` + a role-aware nav)
   is a frontend change that should follow decision (1).
4. **Didactic framing** ("Simulate KYC Tier", "Salesforce FSC", "Concurrency
   Lab") conflicts with ADR-010 §3 (full removal of study/debug artifacts).
   Sweep once the surface's audience is settled.

## Consequences

- The compliance-critical CRM endpoints are no longer reachable by customers or
  front-office advisors; the global Gate 2 list and the money-moving Gate 4
  queue are staff-only, with separation of duties on sign-off.
- The integration suite proves the boundary and no longer sets compliance state
  as a customer.
- The CRM surface's *audience* (customer self-service vs staff workspace) and
  its didactic framing remain open product decisions, recorded above — the
  security boundary is fixed regardless of how those land.
