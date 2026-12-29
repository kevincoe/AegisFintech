import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { randomBytes, randomUUID } from 'node:crypto';
import { SpanKind } from '@opentelemetry/api';
import { NodeSDK } from '@opentelemetry/sdk-node';
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  type ReadableSpan,
} from '@opentelemetry/sdk-trace';
import { createOidcSuiteContext, type OidcSuiteContext } from '../helpers/oidc-suite.js';
import { createFastifyInstrumentation, createTracePropagator } from '../../src/core/telemetry.js';

/**
 * ADR-012 Phase 12b — Fastify auto-instrumentation, hermetic.
 *
 * The suite builds its OWN NodeSDK against OTel's in-memory span exporter —
 * no collector, no OTLP endpoint (ADR-012 testing strategy) — and reuses the
 * PRODUCTION wiring (createTracePropagator + createFastifyInstrumentation),
 * so the test pins what ships, not a lookalike. The SDK starts BEFORE
 * createOidcSuiteContext(): `registerOnInitialization` binds @fastify/otel via
 * the `fastify.initialization` diagnostics channel, which Fastify 5 publishes
 * synchronously inside the Fastify() factory — before buildApp registers a
 * single route. That is the plugin's documented "register before routes"
 * requirement, satisfied by construction.
 *
 * Assertions follow the ADR's testing strategy:
 *  - a ledger-posting request produces a span with the expected name/kind and
 *    a valid trace context;
 *  - an inbound `traceparent` CONTINUES the trace rather than starting a new
 *    one;
 *  - redaction regression (AGENTS.md §1.4.4): no PII from the posting request
 *    (recipient email, amount, free-text description) appears in ANY span
 *    attribute. The full allowlist boundary — query strings via `url.path`,
 *    log records — is Phase 12c, which lands the redaction processor WITH the
 *    tests that prove it.
 *
 * Test-infra notes (sdk-trace@3.2.0): SimpleSpanProcessor takes an OPTIONS
 * BAG (`{ exporter }`), exports only sampled spans, and exports asynchronously
 * — flush before reading. InMemorySpanExporter CLEARS its buffer on shutdown,
 * so assertions must run while the SDK is live (shutdown happens in afterAll).
 */
describe('ADR-012 — Phase 12b Fastify auto-instrumentation (in-memory exporter)', () => {
  let sdk: NodeSDK;
  let exporter: InMemorySpanExporter;
  let processor: SimpleSpanProcessor;
  let ctx: OidcSuiteContext;
  let app: FastifyInstance;
  let senderToken = '';
  let recipientEmail = '';
  let rand = '';

  /** Flush the processor's pending async exports, then read the exporter. */
  async function flushSpans(): Promise<ReadableSpan[]> {
    await processor.forceFlush();
    return exporter.getFinishedSpans();
  }

  /** The per-request span the plugin names 'request' for an instrumented route. */
  function requestSpan(spans: ReadableSpan[], route: string): ReadableSpan {
    const matches = spans.filter(
      (span) => span.name === 'request' && span.attributes['http.route'] === route,
    );
    expect(matches.length, `expected exactly one request span for ${route}`).toBe(1);
    return matches[0]!;
  }

  beforeAll(async () => {
    rand = randomBytes(4).toString('hex');
    exporter = new InMemorySpanExporter();
    processor = new SimpleSpanProcessor({ exporter });
    sdk = new NodeSDK({
      autoDetectResources: false,
      spanProcessors: [processor],
      metricReaders: [],
      logRecordProcessors: [],
      textMapPropagator: createTracePropagator(),
      instrumentations: [createFastifyInstrumentation()],
    });
    sdk.start();

    // The SDK must be live BEFORE buildApp so the diagnostics channel binds
    // the plugin before route registration.
    ctx = await createOidcSuiteContext();
    app = ctx.app;

    // OIDC identities — the first authenticated request JIT-provisions each
    // bank profile (accounts + welcome capital), exactly like a first login.
    senderToken = await ctx.mintToken({
      sub: randomUUID(),
      email: `tracer.sender.${rand}@aegis.bank`,
      name: 'Tracing Sender',
    });
    await ctx.activate(senderToken);

    recipientEmail = `tracer.recipient.${rand}@aegis.bank`;
    const recipientToken = await ctx.mintToken({
      sub: randomUUID(),
      email: recipientEmail,
      name: 'Tracing Recipient',
    });
    await ctx.activate(recipientToken);

    // Drop the setup spans (activation JIT requests) so each test reads only
    // its own request's spans.
    exporter.reset();
  });

  afterAll(async () => {
    await ctx.close();
    await sdk.shutdown();
  });

  beforeEach(() => {
    exporter.reset();
  });

  it('a ledger-posting request produces a SERVER span with a valid trace context', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/transfers/p2p',
      headers: {
        authorization: `Bearer ${senderToken}`,
        'idempotency-key': `idemp-otel-span-${rand}`,
      },
      payload: {
        recipientIdentifier: recipientEmail,
        currency: 'BRL',
        amountCents: 12_345,
        description: 'OTel span probe',
      },
    });
    expect(res.statusCode).toBe(201);

    const span = requestSpan(await flushSpans(), '/api/transfers/p2p');

    // Standalone Fastify usage (no upstream HTTP instrumentation) keeps the
    // request span a SERVER span — the plugin's documented kind semantics.
    expect(span.kind).toBe(SpanKind.SERVER);
    expect(span.attributes['http.request.method']).toBe('POST');
    expect(span.attributes['http.response.status_code']).toBe(201);

    const spanContext = span.spanContext();
    expect(spanContext.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(spanContext.spanId).toMatch(/^[0-9a-f]{16}$/);
    expect(spanContext.traceId).not.toMatch(/^0{32}$/);
  });

  it('an inbound traceparent continues the trace instead of starting a new one', async () => {
    const upstreamTraceId = randomBytes(16).toString('hex');
    const upstreamSpanId = randomBytes(8).toString('hex');

    const res = await app.inject({
      method: 'GET',
      url: '/health',
      headers: { traceparent: `00-${upstreamTraceId}-${upstreamSpanId}-01` },
    });
    expect(res.statusCode).toBe(200);

    const span = requestSpan(await flushSpans(), '/health');
    // CONTINUED: the emitted span carries the INBOUND trace id — not a freshly
    // minted one. This is what the W3C propagator (createTracePropagator)
    // buys: without it the plugin would start a new trace per request and
    // cross-service causality (ADR-012 §3) would be lost at the edge.
    expect(span.spanContext().traceId).toBe(upstreamTraceId);
  });

  it('span attributes never carry PII from the request (security regression, AGENTS.md §1.4.4)', async () => {
    const amountCents = 12_345;
    const description = `PII-probe-${rand}`;
    const res = await app.inject({
      method: 'POST',
      url: '/api/transfers/p2p',
      headers: {
        authorization: `Bearer ${senderToken}`,
        'idempotency-key': `idemp-otel-redact-${rand}`,
      },
      payload: {
        recipientIdentifier: recipientEmail,
        currency: 'BRL',
        amountCents,
        description,
      },
    });
    expect(res.statusCode).toBe(201);

    const spans = await flushSpans();
    expect(spans.length).toBeGreaterThan(0);

    // Scan ONLY the attribute maps: trace/span ids live in spanContext(), not
    // in attributes, so hex strings cannot false-positive the digit scans.
    // Nothing from the request may surface as a span attribute: no recipient
    // email, no amount, no free-text description. (Query-string PII via
    // `url.path` is the 12c redaction boundary — see the file docblock.)
    const serialized = JSON.stringify(spans.map((span) => span.attributes));
    expect(serialized).not.toContain(recipientEmail);
    expect(serialized).not.toContain(String(amountCents));
    expect(serialized).not.toContain(description);
  });
});