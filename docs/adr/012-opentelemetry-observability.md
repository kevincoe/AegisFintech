# ADR-012: Observability — OpenTelemetry Implementation (Traces, Metrics, OTLP)

## Status

Proposed (planning only — no telemetry code shipped yet)

Implements **ADR-010 §6** ("OpenTelemetry SDK in the API (traces + metrics via
OTLP); the in-process `/metrics` counters bootstrap into Prometheus
exposition. Compose carries the observability stack"). Discharges the mandate in
`AGENTS.md` §1.4 ("OpenTelemetry traces + metrics exported via OTLP; in-process
counters are a bootstrap, not the destination") and the Operations row of
ADR-010 §7 ("OTel telemetry").

Amends **ADR-009 §3**, which stands as the record: its in-process counters stay
valid and reachable, and this ADR adds the export path on top rather than
replacing them.

## Context

ADR-009 §3 shipped a dependency-free observability bootstrap: `genReqId`
correlation IDs adopting inbound `x-request-id`, an `onRequest` echo hook,
pino request-scoped logging, and hand-rolled Prometheus text exposition at
`GET /metrics` backed by `core/metrics.ts`. That was the right call for a
study case, and ADR-009 says so explicitly ("ADR-010: these bootstrap the
production observability path").

What it cannot give a production bank:

1. **Cross-service causality.** Counters and correlation IDs answer "did it
   happen"; they cannot answer "which call caused it". The posting path crosses
   an HTTP boundary, a pessimistic row lock, an advisory chain lock, and an
   outbox poll — exactly the shape where on-call engineers need a span tree.
2. **A standard wire format.** In-process counters die with the process. ADR-009
   already concedes they "may drift on process restart, by design"; OTLP is the
   durable destination.
3. **The mandate.** `AGENTS.md` §1.4 is not aspirational — it is a constitution
   clause. Today the repository has **zero** OTel references, so this is a
   documented gap, not a missing nicety.

Two constraints shape everything below: ADR-010 §6 already fixed the direction
(this ADR decides *how*, not *whether*), and ADR-011's strangler discipline
("the tree stays green at every commit") means this lands in phases, not a
big bang.

## Decision

### 1. Libraries and version pinning

Use the maintained SDK and the official Fastify instrumentation. Hand-rolling
span plumbing is forbidden by `AGENTS.md` §1.3 (security/infrastructure
primitives come from maintained libraries).

| Package | Line | Why |
| :--- | :--- | :--- |
| `@opentelemetry/api` | `1.10.x` | Peer anchor — `@fastify/otel` AND `sdk-node` both peer `>=1.10.0 <1.11.0` |
| `@fastify/otel` | `1.0.x` | Official auto-instrumentation (`fastify/otel`), reached 1.0 |
| `@opentelemetry/sdk-node` | `0.303.x` | Node SDK bootstrap |
| `@opentelemetry/resources` | `3.2.x` | Service resource attributes |
| `@opentelemetry/sdk-trace` | `3.2.x` | Provider/processor wiring (pulled by sdk-node — NOT `sdk-trace-node`, see 12a note) |
| `@opentelemetry/sdk-metrics` | `3.2.x` | Meter provider |
| `@opentelemetry/exporter-trace-otlp-http` | `0.303.x` | OTLP push |
| `@opentelemetry/exporter-metrics-otlp-http` | `0.303.x` | OTLP push |
| `@opentelemetry/instrumentation-http` | `0.303.x` | Inbound HTTP spans |

**The version lines are deliberately split** (`api` 1.x, `sdk-node`/exporters
0.x, `resources`/`sdk-metrics`/`sdk-trace` 3.x). That is normal for OTel JS,
but it makes floating carets across lines a real hazard: a transitive bump can
silently pull a mismatched SDK generation.

Gate: install with exact pins, then require a clean `npm ls @opentelemetry/api
@opentelemetry/core` (no peer/invalid warnings) before any telemetry code
lands. Do not "fix" a peer warning by loosening a caret.

Also verify at install time that `@fastify/otel` is exercised against **Fastify
5** in this repo. It is an official `fastify/` org package but declares no
`fastify` peer range (only `engines.node >=22.15.0` and the `api` peer), so
compatibility is implied, not guaranteed by metadata.

**As installed (Phase 12a) — the anchor and the correction.** `api@1.10.0` is
the peer anchor: `@fastify/otel@1.0.3` and `sdk-node@0.303.0` both peer
`>=1.10.0 <1.11.0`, so nothing below 1.10 or at 1.11 resolves. This table's
original `sdk-trace-node 2.12.x` row was **wrong** (corrected above):
`sdk-trace-node` tops out at 2.12.2, peers `api <1.10.0` (incompatible with the
anchor) and drags `core@2.12.2` — a second conflict. The 0.303.x generation
uses `sdk-trace@3.2.0`, pulled transitively by `sdk-node@0.303.0` (which also
pins `core`/`resources`/`sdk-metrics`/`context-async-hooks` to `3.2.0`). Exact
set installed, no carets: `api@1.10.0`, `sdk-node@0.303.0`, `resources@3.2.0`,
`sdk-metrics@3.2.0`, `exporter-trace-otlp-http@0.303.0`,
`exporter-metrics-otlp-http@0.303.0`, `instrumentation-http@0.303.0`,
`@fastify/otel@1.0.3`. Gate result: `npm ls @opentelemetry/api
@opentelemetry/core` clean — both fully `deduped` (api@1.10.0, core@3.2.0), no
invalid/UNMET peers in the tree. `@fastify/otel` + `instrumentation-http` are
installed but NOT registered in 12a (that is 12b); the peer matrix is validated
now so 12b is pure wiring.

### 2. Node runtime prerequisite (already satisfied)

`@fastify/otel` requires Node `>=22.15.0`. The root `engines` field now reads
`>=24.0.0` with `.nvmrc` pinned to `24`, and `SPEC.md` already documented
Node.js 24 — so the prerequisite is met and, more importantly, *enforced*
rather than incidental. `@types/node` intentionally stays on the `24.x` line to
match the runtime major; do not float it to `26.x`.

### 3. Correlation IDs survive; trace context joins them

ADR-009 established `x-request-id` as an external contract: clients send it,
ops quote it, responses echo it. **Replacing it with W3C `traceparent` would be
a breaking change to a published contract**, so it stays.

Instead the two systems are made joinable:

- Accept an inbound `traceparent` when present; otherwise start a root span.
  Fastify's request lifecycle owns the span.
- Attach `trace_id` and `span_id` to **every** pino log line via the request
  scope, so any log line quoted by an on-call engineer resolves to a span, and
  any span resolves back to the `x-request-id` the client already has.
- Emit `traceparent` on responses so callers can chain into downstream work.

The correlation contract is therefore additive, not a migration.

### 4. PII and financial-data redaction (Zone 1)

This is the highest-risk part of the work and the reason telemetry cannot be
wired up casually. `AGENTS.md` §0.1 and §1.1 make customer data a Zone 1
concern; a span attribute stream is a *new* egress path for exactly the data
the ledger holds.

Rule: **allowlist, never blocklist.** Span attributes are limited to
non-identifying operational fields —

- route **template** (`http.route`, e.g. `/api/transfers/:id`), never the raw
  URL or path parameters;
- HTTP method, status code, route, duration, retry/outbox flags;
- coarse domain enums: currency code, account *type*, order *state*.

Explicitly **never** attached: account numbers, `document_number` (CPF/CNPJ),
emails, free-text descriptions/memos, monetary amounts, tokens, `Idempotency-Key`
values, or full request/response bodies. Fastify's `http.route` template is the
safe primitive here precisely because it is parameterized rather than raw.

A redacting attribute processor is applied at the exporter boundary as
defense-in-depth, so a future contributor cannot leak a field by adding one
attribute and forgetting the policy.

### 5. Sampling: never sample away the money path

Head sampling at a flat ratio would discard the spans most needed during an
incident or audit. Policy:

- Errors and financial mutations (ledger posting, reversals, order placement,
  settlement) are **always recorded**.
- High-volume read paths may be sampled (`parentbased_traceidratio`, low ratio
  in production).
- Tail-based sampling belongs at the **collector**, not in-process: the API
  cannot know an outcome is interesting until the response is complete.

### 6. Metric cardinality: a fintech-specific trap

`incrementCounter` in `core/metrics.ts` accepts arbitrary label maps, which is
harmless in-process but catastrophic as OTLP metrics: **`account_id`,
`document_number`, `order_id`, or any per-customer value must never become a
metric label.** Cardinality grows unboundedly and takes the metrics backend
down.

Approved label sets stay coarse (`route`, `method`, `status_code`, `currency`,
`category`). Existing counters keyed on customer identifiers are re-labelled or
dropped during the migration, and a cardinality check is added to the
observability tests.

### 7. Metrics: dual-run, then converge

`GET /metrics` is an existing operational surface (auth-gated per ADR-009), so
it is not removed. Sequence:

1. OTLP metric export runs **alongside** the existing registry (dual-run).
2. Verify parity between the two for one release.
3. Converge on OTel as the source of truth, keeping `/metrics` served by the
   Prometheus exporter for scrapers that already point at it.

ADR-009's caveat holds throughout: **counters are operational signals, never
financial records.** No reconciliation or balance assertion may ever read from
the metrics pipeline.

### 8. Configuration and failure behavior

New environment variables (documented in `.env.example`, no secret defaults):

- `OTEL_SERVICE_NAME`, `OTEL_EXPORTER_OTLP_ENDPOINT`
- `OTEL_TRACES_SAMPLER_RATIO`
- `OTEL_METRICS_ENABLED`, `OTEL_TRACES_ENABLED`

Failure behavior follows `AGENTS.md` §1.3, with one deliberate distinction:

- **Invalid** telemetry configuration crashes boot (fail fast, like every other
  secret/env contract).
- **Absent** configuration disables export and logs a single warning at boot —
  so `npm run dev` does not require a running collector. Dev convenience must
  not become a production foot-gun: staging/prod treat an absent endpoint as a
  boot error.
- A collector being **down at runtime** must never fail a request or crash the
  process. Export is fire-and-forget with an internal drop counter, so
  telemetry loss is visible as telemetry loss rather than as lost transactions.

### 9. Shutdown: flush or lose

Spans buffered at deploy time are silently dropped unless flushed. `forceFlush`
is wired into the existing graceful-shutdown `onClose` path (ADR-010 §6 /
Zone 1.3), ordered so it runs **after** in-flight requests drain and the outbox
relay stops — otherwise the last spans describe a half-closed process.

### 10. Local stack

Per ADR-010 §6, Compose gains an OTLP collector, Prometheus, and Grafana. These
live behind a **named compose profile** so the default `npm run db:up` path
stays fast and does not require the observability stack to be up.

## Migration plan

Each phase lands with green `npm run typecheck && npm test`, per `AGENTS.md` §2.1.

1. **Phase 12a — SDK bootstrap, zero behavior change. ✅ DONE.** Add pinned
   deps; register the Node SDK with service resource attributes; env-gated OTLP
   exporters; `forceFlush` on shutdown. No spans emitted yet.
   *Gate: clean `npm ls` peer check (Decision 1).* — PASSED: api@1.10.0 +
   core@3.2.0 fully deduped, zero invalid/UNMET peers (see Decision 1's "As
   installed" note — the original `sdk-trace-node 2.12.x` row was incompatible
   and is corrected). Shipped: `core/telemetry.ts` (dormant unless
   `OTEL_EXPORTER_OTLP_ENDPOINT` is set; one warning when absent), the OTEL_*
   env contract (fail-fast invalid; endpoint mandatory in production), and
   `forceFlush` ordered after drain + relay stop in graceful shutdown. Live
   smoke: a telemetry-enabled instance boots, serves /health + /ready, and
   shuts down cleanly against an unreachable collector.
2. **Phase 12b — Fastify auto-instrumentation. ✅ DONE.** Register
   `@fastify/otel` **before** route definitions (its documented requirement);
   attach `traceparent` handling and `trace_id`/`span_id` to logs.
   `x-request-id` contract untouched. *Gate: hermetic suite against the
   in-memory exporter (no collector), per the testing strategy below.* —
   Shipped: `@fastify/otel` registered through the NodeSDK instrumentation
   list with `registerOnInitialization: true` — Fastify 5 publishes the
   `fastify.initialization` diagnostics channel inside the `Fastify()`
   factory, so the plugin binds before `buildApp` registers a single route;
   the "before routes" requirement is satisfied by construction (no
   hand-registration in app.ts). The W3C trace-context + baggage propagator
   is pinned explicitly (`createTracePropagator`; sdk-node@0.303.0 already
   defaults to this composite — explicit per the pinning discipline, stable
   across upgrades). Instrumentation is gated on `OTEL_TRACES_ENABLED`; the
   test-only dep `@opentelemetry/sdk-trace` (exact `3.2.0`) backs the
   in-memory exporter. `trace_id`/`span_id` join every log line via the pino
   mixin `otelLogMixin`, wired only when telemetry is enabled — dormant log
   output is byte-identical to 12a, and `x-request-id` (header in, header
   out, `reqId` in logs) is untouched. Proven by: a ledger-posting SERVER
   span with valid trace context; an inbound `traceparent` CONTINUING the
   trace; a span-attribute PII redaction scan (security regression); mixin
   unit tests; and a live smoke where a sent `traceparent` reappeared as the
   log line's `trace_id` beside `reqId`. **Carry-forward:** `url.path`
   carries the FULL request URL including the query string — the 12c
   redaction processor must scrub query values (or normalize `url.path` via
   the plugin's `requestHook`); hook-level spans are on by default
   (`instrumentHooks`) — probe-path `ignorePaths` and volume controls land
   with 12f sampling.
3. **Phase 12c — PII redaction processor + security regression tests.** The
   allowlist and the redaction boundary land *with* the tests that prove them,
   not after. Mandatory per `AGENTS.md` §1.4.4.
4. **Phase 12d — Metrics dual-run.** OTel counters beside the existing
   registry; cardinality guard tests; parity check.
5. **Phase 12e — Compose observability stack** behind a profile; dashboards and
   SLO alerts on posting volume, reconciliation breaks, and fill rates
   (ADR-009 §3 named these as the starting SLOs).
6. **Phase 12f — Sampling policy + load-test baselines** at the serialization
   points (hash-chain lock, account row locks), as `AGENTS.md` §1.4.4 requires
   before any scale claim is published.

## Testing strategy

`AGENTS.md` §1.4.4 forbids tests that merely assert a mock was called as
configured, so telemetry is verified against observable output, using OTel's
in-memory span exporter — **no collector required**, keeping the suite hermetic
like the rest of the tests.

Assertions worth having:

- A ledger-posting request produces a span with the expected name/kind and a
  valid trace context.
- An inbound `traceparent` continues the trace rather than starting a new one.
- **Redaction:** across every emitted span attribute *and* log record, no
  account number, document number, email, or amount appears. This is a security
  regression test, not a nice-to-have.
- Cardinality: metric label sets stay within the approved bounded set.
- `forceFlush` drains buffered spans during shutdown.

## Consequences

**Positive:** cross-service causality on the posting path; a standard wire
format that survives process restart; the `AGENTS.md` §1.4 mandate discharged;
correlation and tracing made mutually searchable without breaking the
`x-request-id` contract; PII policy enforced at the exporter boundary rather
than by convention.

**Trade-offs and costs:**

- Eight new dependencies. Permitted under `AGENTS.md` §1.3 — telemetry is not a
  security primitive being hand-rolled, and the alternative (own span plumbing)
  is exactly what the constitution forbids.
- Split OTel version lines are a standing upgrade hazard; the exact-pin plus
  `npm ls` gate is the mitigation, and it must be re-checked on every bump.
- Real CPU/memory overhead on the request path, worst at the serialization
  points that already serialize globally (ADR-009's advisory chain lock). Phase
  12f exists to measure this rather than assume it.
- Cardinality is a genuine outage risk in a multi-tenant banking workload
  (Decision 6); the guard is a test, and a test can be weakened.
- Dual-run metrics (Decision 7) means two sources of truth for one release
  cycle. Acceptable because ADR-009 already establishes counters are
  non-authoritative.

**Explicitly out of scope:** distributed tracing across a broker boundary (the
outbox relay's consumer side), frontend/RUM telemetry, and any change to the
`x-request-id` contract.