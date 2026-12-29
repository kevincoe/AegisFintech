import { describe, expect, it } from 'vitest';
import { initTelemetry, otlpUrl } from '../../src/core/telemetry.js';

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