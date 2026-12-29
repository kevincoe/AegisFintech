import { describe, expect, it } from 'vitest';
import { context, trace } from '@opentelemetry/api';
import { StackContextManager, TracerProvider } from '@opentelemetry/sdk-trace';
import {
  getTelemetry,
  initTelemetry,
  otlpUrl,
  otelLogMixin,
} from '../../src/core/telemetry.js';

/**
 * ADR-012 Phase 12a — telemetry bootstrap, hermetic (no collector).
 *
 * 12a registers the SDK pipeline but emits NO spans (instrumentation lands in
 * 12b). These tests prove the dormant/dev guarantee: with no OTLP endpoint
 * configured (the hermetic test env pins OTEL_EXPORTER_OTLP_ENDPOINT=''),
 * initTelemetry returns a disabled handle whose forceFlush is a safe no-op —
 * so `npm run dev` and the suite never require a running collector, and a
 * developer .env that enables telemetry cannot leak into the run.
 *
 * The enabled path (SDK start + OTLP exporters) is exercised behaviorally in
 * 12b via OTel's in-memory span exporter — no collector required there either.
 */
describe('ADR-012 — telemetry bootstrap (12a, dormant path)', () => {
  it('is disabled when no OTLP endpoint is configured (dev/test)', () => {
    const telemetry = initTelemetry();
    expect(telemetry.isEnabled).toBe(false);
  });

  it('forceFlush is a safe no-op when disabled', async () => {
    const telemetry = initTelemetry();
    await expect(telemetry.forceFlush()).resolves.toBeUndefined();
  });

  it('is idempotent — repeated calls return the same handle', () => {
    const first = initTelemetry();
    const second = initTelemetry();
    expect(second).toBe(first);
  });

  it('builds OTLP HTTP URLs from the base endpoint (spec /v1 paths)', () => {
    expect(otlpUrl('http://localhost:4318', 'traces')).toBe('http://localhost:4318/v1/traces');
    expect(otlpUrl('http://localhost:4318', 'metrics')).toBe('http://localhost:4318/v1/metrics');
    // A trailing slash on the base is normalized (no double slash).
    expect(otlpUrl('http://localhost:4318/', 'traces')).toBe('http://localhost:4318/v1/traces');
  });
});

describe('ADR-012 — Phase 12b: log-correlation mixin + telemetry handle', () => {
  // The global API starts with a NoopContextManager (context.with is a
  // passthrough), so the mixin would never see an active span. NodeSDK
  // registers a real one at start(); the unit test registers sdk-trace's
  // StackContextManager to get genuine propagation without booting an SDK.
  context.setGlobalContextManager(new StackContextManager());

  it('otelLogMixin attaches the active span ids (trace_id/span_id)', () => {
    const provider = new TracerProvider();
    const span = provider.getTracer('unit').startSpan('mixin-probe');

    // Mirrors what @fastify/otel does for a whole request dispatch: the span
    // is the active context, so the pino mixin picks it up on every line.
    context.with(trace.setSpan(context.active(), span), () => {
      expect(otelLogMixin()).toEqual({
        trace_id: span.spanContext().traceId,
        span_id: span.spanContext().spanId,
      });
    });

    span.end();
  });

  it('otelLogMixin is empty when no span is active (dormant / non-request logs)', () => {
    expect(otelLogMixin()).toEqual({});
  });

  it('getTelemetry exposes the handle initTelemetry registered (dormant in hermetic env)', () => {
    const telemetry = initTelemetry();
    expect(getTelemetry()).toBe(telemetry);
    // The hermetic env pins OTEL_EXPORTER_OTLP_ENDPOINT='' — the handle is
    // the dormant one, so app.ts wires no mixin and log output is unchanged.
    expect(getTelemetry()?.isEnabled).toBe(false);
  });
});