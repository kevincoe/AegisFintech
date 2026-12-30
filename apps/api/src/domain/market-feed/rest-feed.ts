import { AppError } from '../../core/errors.js';
import type { CurrencyCode } from '@aegis/shared';
import type { MarketDataFeed, MarketQuote } from './feed.js';

/**
 * RestFeed — ADR-010 §1 / ADR-014 (Phase 2a): the real-feed seam, as a STUB
 * with an injected transport (same pattern as PspSandboxRail).
 *
 * Endpoint shapes mirror a typical market-data REST API (GET /quotes,
 * GET /quotes/:symbol); the exact vendor contract + transport wiring is
 * go-live configuration work. Contract tests drive this class through
 * `FeedTransport` with canned responses — no network.
 */

export interface FeedTransportResponse {
  status: number;
  body: unknown;
}

export interface FeedTransport {
  /** Injected HTTP surface — the real adapter wires fetch; tests wire a fake. */
  request(path: string): Promise<FeedTransportResponse>;
}

export interface RestFeedConfig {
  baseUrl: string;
  apiKey: string;
  transport: FeedTransport;
}

function toQuote(body: unknown, fallbackSymbol?: string): MarketQuote {
  const data = body as {
    symbol?: string;
    priceCents?: number;
    currency?: string;
    highCents?: number;
    lowCents?: number;
    updatedAt?: string;
  };
  if (
    data.priceCents === undefined ||
    data.currency === undefined ||
    data.highCents === undefined ||
    data.lowCents === undefined ||
    data.updatedAt === undefined
  ) {
    throw new AppError('FEED_UNAVAILABLE', 'Market feed returned a malformed quote.', 502);
  }
  return {
    symbol: data.symbol ?? fallbackSymbol ?? '',
    priceCents: data.priceCents,
    currency: data.currency as CurrencyCode,
    highCents: data.highCents,
    lowCents: data.lowCents,
    updatedAt: data.updatedAt,
  };
}

export class RestFeed implements MarketDataFeed {
  readonly name = 'rest-polling';

  constructor(private readonly config: RestFeedConfig) {}

  async quote(symbol: string): Promise<MarketQuote | null> {
    const res = await this.config.transport.request(`/quotes/${encodeURIComponent(symbol)}`);
    if (res.status === 404) return null;
    if (res.status < 200 || res.status >= 300) {
      throw new AppError('FEED_UNAVAILABLE', `Market feed request failed (${res.status}).`, 502);
    }
    return toQuote(res.body, symbol);
  }

  async listQuotes(): Promise<MarketQuote[]> {
    const res = await this.config.transport.request('/quotes');
    if (res.status < 200 || res.status >= 300) {
      throw new AppError('FEED_UNAVAILABLE', `Market feed request failed (${res.status}).`, 502);
    }
    const body = res.body as unknown[];
    if (!Array.isArray(body)) {
      throw new AppError('FEED_UNAVAILABLE', 'Market feed returned a malformed quote list.', 502);
    }
    return body.map((item) => toQuote(item));
  }
}

/** Real-transport wiring for go-live (fetch-based); tests inject a fake. */
export function createFeedFetchTransport(baseUrl: string, apiKey: string): FeedTransport {
  return {
    async request(path) {
      const res = await fetch(`${baseUrl.replace(/\/$/, '')}${path}`, {
        headers: { Authorization: `Bearer ${apiKey}` },
      });
      return { status: res.status, body: await res.json().catch(() => null) };
    },
  };
}