import { context, trace } from '@opentelemetry/api';
import { NodeSDK, type NodeSDKConfiguration } from '@opentelemetry/sdk-node';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-http';
import { PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';
import {
  CompositePropagator,
  W3CTraceContextPropagator,
  W3CBaggagePropagator,
} from '@opentelemetry/core';
import { FastifyOtelInstrumentation } from '@fastify/otel';
import { env } from '../config/env.js';

/**
 * ADR-012 — Phases 12a–12b: OpenTelemetry SDK bootstrap + Fastify
 * auto-instrumentation.
 *
 * 12a registered the SDK pipeline (resource + env-gated OTLP exporters); 12b
 * wires @fastify/otel (through the SDK's instrumentation list) and pins the
 * W3C trace-context + baggage propagator, so with an endpoint configured every
 * request produces spans, an inbound `traceparent` continues the trace, and
 * log lines carry trace_id/span_id (the mixin below) — trace context JOINS,
 * never replaces, the x-request-id correlation (ADR-012 §3). The module stays
 * dormant — zero behavior change — when OTEL_EXPORTER_OTLP_ENDPOINT is absent:
 * no SDK, no instrumentation, no spans, no mixin. `forceFlush` is wired into
 * graceful shutdown (ADR-012 §9) so buffered telemetry survives a deploy.
 *
 * Failure behavior (ADR-012 §8):
 *   - INVALID config crashes boot — enforced upstream by env.ts (zod fail-fast),
 *     so this module never sees a malformed value.
 *   - ABSENT endpoint disables export with a single boot warning (dev/test);
 *     production makes the endpoint mandatory, so that branch is dev/test-only.
 *   - A collector that is down at runtime never fails a request: OTLP exporters
 *     are fire-and-forget (export errors are logged by the SDK, never thrown
 *     into the request path). Telemetry loss shows up as telemetry loss.
 */
export interface Telemetry {
  /** True when the SDK is registered and exporting to an OTLP endpoint. */
  isEnabled: boolean;
  /**
   * Flush buffered spans/metrics and stop the SDK. Ordered into graceful
   * shutdown AFTER request drain + outbox relay stop (ADR-012 §9), so the last
   * spans describe a fully-closed process. Safe no-op when disabled.
   */
  forceFlush(): Promise<void>;
}

let telemetry: Telemetry | null = null;

/**
 * OTLP HTTP endpoint URLs. `OTEL_EXPORTER_OTLP_ENDPOINT` is the BASE (e.g.
 * http://localhost:4318); the OTLP HTTP spec serves traces at /v1/traces and
 * metrics at /v1/metrics. The 0.303.x exporters use an explicit `url` option
 * VERBATIM (they only append the resource path when resolving from the
 * environment), so the full path is built here from the validated base.
 *
 * Exported for unit testing (the /v1 path semantics are a real gotcha).
 */
export function otlpUrl(base: string, signal: 'traces' | 'metrics'): string {
  return `${base.replace(/\/$/, '')}/v1/${signal}`;
}

/**
 * ADR-012 §3 — W3C trace-context + baggage propagator. sdk-node@0.303.0
 * already defaults to this exact composite, but the ADR's pinning discipline
 * wants deterministic, upgrade-stable wiring: an explicit propagator survives
 * an SDK upgrade that might change the default. Without a propagator an
 * inbound `traceparent` would not continue the trace and outbound calls would
 * not inject it.
 *
 * Exported for the hermetic 12b suite (tests build their own NodeSDK against
 * an in-memory exporter and reuse the PRODUCTION wiring — they pin what ships,
 * not a lookalike).
 */
export function createTracePropagator(): CompositePropagator {
  return new CompositePropagator({
    propagators: [new W3CTraceContextPropagator(), new W3CBaggagePropagator()],
  });
}

/**
 * ADR-012 Phase 12b — Fastify auto-instrumentation. `registerOnInitialization`
 * binds the plugin to every Fastify instance through the
 * `fastify.initialization` diagnostics channel: Fastify 5 publishes that
 * channel synchronously inside the `Fastify()` factory — BEFORE any route is
 * registered — so the routes defined in buildApp are instrumented with no
 * hand-registration in app.ts. The plugin's documented "register before route
 * definitions" requirement is satisfied by construction, and the binding rides
 * the same SDK lifecycle that owns the exporters.
 *
 * Exported for the hermetic 12b suite (same reason as createTracePropagator).
 */
export function createFastifyInstrumentation(): FastifyOtelInstrumentation {
  return new FastifyOtelInstrumentation({ registerOnInitialization: true });
}

/**
 * ADR-012 Phase 12b — pino mixin attaching the active span's ids to every log
 * line. @fastify/otel activates the request span for the whole dispatch
 * (context.with), so request-scoped logs — and anything they await — carry
 * trace_id/span_id and join the trace. Returns {} when no span is active; the
 * mixin is only wired into the logger when telemetry is enabled (app.ts), so
 * dormant deployments never pay for it and non-request log lines (boot,
 * shutdown) simply get no trace fields.
 */
export function otelLogMixin(): Record<string, string> {
  const span = trace.getSpan(context.active());
  if (span == null) return {};
  const { traceId, spanId } = span.spanContext();
  return { trace_id: traceId, span_id: spanId };
}

/** The telemetry handle registered by initTelemetry; null before boot. */
export function getTelemetry(): Telemetry | null {
  return telemetry;
}

/**
 * Registers the Node SDK (when an endpoint is configured) and returns the
 * telemetry handle. Idempotent — repeated calls return the same handle.
 */
export function initTelemetry(): Telemetry {
  if (telemetry) return telemetry;

  const endpoint = env.OTEL_EXPORTER_OTLP_ENDPOINT;
  if (!endpoint) {
    // Dev/test: no endpoint configured — one warning, dormant handle. (In
    // production env.ts makes the endpoint mandatory, so this never happens.)
    console.warn(
      '⚠️  Telemetry disabled — OTEL_EXPORTER_OTLP_ENDPOINT is not set. ' +
        'Set it to enable OTLP export (ADR-012).'
    );
    telemetry = { isEnabled: false, forceFlush: async () => {} };
    return telemetry;
  }

  const config: Partial<NodeSDKConfiguration> = {
    resource: resourceFromAttributes({ 'service.name': env.OTEL_SERVICE_NAME }),
    // ADR-012 §3 — trace context JOINs (never replaces) the x-request-id
    // correlation: an inbound `traceparent` continues the trace and outbound
    // calls inject it. Pinned explicitly rather than leaning on the SDK
    // default (see createTracePropagator) — deterministic across upgrades.
    textMapPropagator: createTracePropagator(),
    // ADR-012 Phase 12b — Fastify auto-instrumentation, registered through the
    // SDK so the tracer provider is wired by the same lifecycle that owns the
    // exporters. Gated on OTEL_TRACES_ENABLED: traces off => no spans => the
    // plugin (and its per-request work) stays out of the hot path.
    instrumentations: env.OTEL_TRACES_ENABLED ? [createFastifyInstrumentation()] : [],
  };

  // Per-signal gates (ADR-012 §8): the endpoint is the master switch; these
  // disable a single signal. Both default ON when an endpoint is present.
  //
  // OTEL_TRACES_SAMPLER_RATIO is validated in env.ts (fail-fast) but NOT wired
  // here: 12a emits no spans, and the sampler + money-path policy (ADR-012 §5)
  // lands in Phase 12f. The SDK default sampler stands until then.
  if (env.OTEL_TRACES_ENABLED) {
    config.traceExporter = new OTLPTraceExporter({ url: otlpUrl(endpoint, 'traces') });
  }
  if (env.OTEL_METRICS_ENABLED) {
    config.metricReaders = [
      new PeriodicExportingMetricReader({
        exporter: new OTLPMetricExporter({ url: otlpUrl(endpoint, 'metrics') }),
      }),
    ];
  }

  const sdk = new NodeSDK(config);
  sdk.start();
  console.log(
    `📊 Telemetry enabled — OTLP export to ${endpoint} ` +
      `(traces: ${env.OTEL_TRACES_ENABLED ? 'on' : 'off'}, ` +
      `metrics: ${env.OTEL_METRICS_ENABLED ? 'on' : 'off'}).`
  );

  telemetry = {
    isEnabled: true,
    forceFlush: async () => {
      // shutdown() flushes buffered spans/metrics through the exporters, then
      // stops the providers. Fire-and-forget safe: a down collector logs but
      // never throws into the shutdown path.
      await sdk.shutdown();
    },
  };
  return telemetry;
}