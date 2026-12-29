import { NodeSDK, type NodeSDKConfiguration } from '@opentelemetry/sdk-node';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-http';
import { PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';
import { env } from '../config/env.js';

/**
 * ADR-012 — Phase 12a: OpenTelemetry SDK bootstrap.
 *
 * ZERO behavior change: this registers the Node SDK with service resource
 * attributes and env-gated OTLP HTTP exporters, but registers NO
 * instrumentation yet (@fastify/otel lands in 12b), so no spans are emitted.
 * The pipeline is plumbed and dormant — `forceFlush` is wired into graceful
 * shutdown (ADR-012 §9) so buffered telemetry survives a deploy.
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