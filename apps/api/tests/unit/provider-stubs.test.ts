import { describe, expect, it } from 'vitest';
import { AppError } from '../../src/core/errors.js';
import {
  PspSandboxRail,
  type RailTransport,
  type RailTransportResponse,
} from '../../src/domain/rail/psp-sandbox-rail.js';
import { RestFeed, type FeedTransport } from '../../src/domain/market-feed/rest-feed.js';
import type {
  RailAddressResolution,
  RailReverseRequest,
  RailSettleRequest,
  RailSettleContext,
} from '../../src/domain/rail/adapter.js';

/**
 * ADR-014 Phase 2a — provider-stub contract tests (ADR-010 §1).
 *
 * The PSP-sandbox rail and the REST feed stub are driven through INJECTED
 * transports with canned responses — no network, no keys. This is the
 * "contract-test exercise" the ADR names: when a real adapter lands, the same
 * interface contract holds; only the transport changes.
 */

async function expectAppError(
  run: () => Promise<unknown>,
  code: string,
  statusCode: number
): Promise<void> {
  try {
    await run();
  } catch (err) {
    expect(err).toBeInstanceOf(AppError);
    const appError = err as AppError;
    expect(appError.code).toBe(code);
    expect(appError.statusCode).toBe(statusCode);
    return;
  }
  throw new Error(`Expected AppError ${code} (${statusCode}), but the call succeeded.`);
}

const dummyContext: RailSettleContext = { tx: undefined as unknown as RailSettleContext['tx'] };

const settlementTarget: RailAddressResolution = {
  accountId: 'acc-target',
  accountNumber: '1002-1',
  holderName: 'Bob Santos',
  userId: 'user-bob',
  resolutionMethod: 'PIX_KEY',
};

function settleRequest(overrides: Partial<RailSettleRequest> = {}): RailSettleRequest {
  return {
    fromAccountId: 'acc-sender',
    to: settlementTarget,
    amountCents: 12_345,
    currency: 'BRL',
    description: 'Contract-test Pix Transfer',
    idempotencyKey: 'idem-1',
    ...overrides,
  };
}

describe('ADR-014 — PspSandboxRail (PSP seam stub, fake transport)', () => {
  function fakeRail(responses: RailTransportResponse[]): {
    rail: PspSandboxRail;
    calls: Array<{ path: string; init: { method: 'GET' | 'POST'; body?: unknown } }>;
  } {
    const calls: Array<{ path: string; init: { method: 'GET' | 'POST'; body?: unknown } }> = [];
    const transport: RailTransport = {
      async request(path, init) {
        calls.push({ path, init });
        return responses.shift() ?? { status: 200, body: null };
      },
    };
    return {
      rail: new PspSandboxRail({ baseUrl: 'https://sandbox.psp.example', apiKey: 'test-key', transport }),
      calls,
    };
  }

  it('submits a payment and returns an async receipt (never settles synchronously)', async () => {
    const { rail, calls } = fakeRail([{ status: 201, body: { id: 'pay_123', status: 'PENDING' } }]);

    const receipt = await rail.settle(settleRequest(), dummyContext);

    expect(receipt.settled).toBe(false);
    expect(receipt).toMatchObject({ settled: false, externalId: 'pay_123', status: 'SUBMITTED' });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.path).toBe('/v3/pix/payments');
    expect(calls[0]!.init.method).toBe('POST');
    const body = calls[0]!.init.body as Record<string, unknown>;
    expect(body.amount).toBe(123.45); // cents → major units
    expect(body.creditorAccountId).toBe('acc-target');
    expect(body.externalId).toBe('idem-1'); // idempotency rides to the rail
  });

  it('fails closed with RAIL_UNAVAILABLE when the rail errors', async () => {
    const { rail } = fakeRail([{ status: 500, body: { error: 'boom' } }]);
    await expectAppError(() => rail.settle(settleRequest(), dummyContext), 'RAIL_UNAVAILABLE', 502);
  });

  it('resolves keys through the rail (PIX_KEY method + masked document)', async () => {
    const { rail, calls } = fakeRail([
      {
        status: 200,
        body: {
          account: {
            id: 'acc-1',
            number: '1002-1',
            holderName: 'Bob Santos',
            userId: 'user-bob',
            document: '52998224725',
          },
        },
      },
    ]);

    const resolution = await rail.resolveAddress({
      identifier: 'bob@aegis.bank',
      currency: 'BRL',
    });

    expect(resolution).toEqual({
      accountId: 'acc-1',
      accountNumber: '1002-1',
      holderName: 'Bob Santos',
      userId: 'user-bob',
      resolutionMethod: 'PIX_KEY',
      maskedDocument: '***.982.247-**',
    });
    expect(calls[0]!.path).toBe('/v3/pix/keys/bob%40aegis.bank');
  });

  it('maps a rail 404 to NOT_FOUND with the legacy message shape', async () => {
    const { rail } = fakeRail([{ status: 404, body: {} }]);
    await expectAppError(
      () => rail.resolveAddress({ identifier: 'nobody@nowhere', currency: 'BRL' }),
      'NOT_FOUND',
      404
    );
  });

  it('submits refunds by external id; rejects reversal without one', async () => {
    const { rail, calls } = fakeRail([{ status: 200, body: { id: 'ref_1' } }]);

    const request: RailReverseRequest = { externalId: 'pay_123', reason: 'MED reversal' };
    const receipt = await rail.reverse(request, dummyContext);

    expect(receipt).toMatchObject({ settled: false, externalId: 'pay_123', status: 'REFUND_SUBMITTED' });
    expect(calls[0]!.path).toBe('/v3/pix/payments/pay_123/refund');

    await expectAppError(
      () => rail.reverse({ reason: 'no external id' }, dummyContext),
      'VALIDATION_ERROR',
      400
    );
  });

  it('identifies itself', () => {
    expect(fakeRail([]).rail.name).toBe('psp-sandbox');
  });
});

describe('ADR-014 — RestFeed (market-data seam stub, fake transport)', () => {
  function fakeFeed(
    responses: Array<{ status: number; body: unknown }>
  ): {
    feed: RestFeed;
    calls: string[];
  } {
    const calls: string[] = [];
    const queue = [...responses];
    const transport: FeedTransport = {
      async request(path) {
        calls.push(path);
        return queue.shift() ?? { status: 200, body: null };
      },
    };
    return {
      feed: new RestFeed({ baseUrl: 'https://feed.example', apiKey: 'test-key', transport }),
      calls,
    };
  }

  it('quotes a listed symbol', async () => {
    const { feed, calls } = fakeFeed([
      {
        status: 200,
        body: {
          symbol: 'PETR4',
          priceCents: 3850,
          currency: 'BRL',
          highCents: 3890,
          lowCents: 3780,
          updatedAt: '2026-12-30T00:00:00.000Z',
        },
      },
    ]);

    const quote = await feed.quote('PETR4');

    expect(quote).toEqual({
      symbol: 'PETR4',
      priceCents: 3850,
      currency: 'BRL',
      highCents: 3890,
      lowCents: 3780,
      updatedAt: '2026-12-30T00:00:00.000Z',
    });
    expect(calls).toEqual(['/quotes/PETR4']);
  });

  it('null for an unlisted symbol; FEED_UNAVAILABLE on transport errors', async () => {
    const { feed } = fakeFeed([{ status: 404, body: {} }, { status: 500, body: {} }]);
    expect(await feed.quote('NOPE4')).toBeNull();
    await expectAppError(() => feed.quote('PETR4'), 'FEED_UNAVAILABLE', 502);
  });

  it('lists quotes; rejects malformed payloads', async () => {
    const { feed } = fakeFeed([
      { status: 200, body: [{ symbol: 'PETR4', priceCents: 1, currency: 'BRL', highCents: 2, lowCents: 1, updatedAt: 'x' }] },
      { status: 200, body: { notAnArray: true } },
    ]);

    const quotes = await feed.listQuotes();
    expect(quotes).toHaveLength(1);
    expect(quotes[0]!.symbol).toBe('PETR4');

    await expectAppError(() => feed.listQuotes(), 'FEED_UNAVAILABLE', 502);
  });

  it('identifies itself', () => {
    expect(fakeFeed([]).feed.name).toBe('rest-polling');
  });
});