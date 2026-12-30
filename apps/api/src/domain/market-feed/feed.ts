import type { CurrencyCode } from '@aegis/shared';

/**
 * MarketDataFeed — ADR-010 §1 / ADR-014 (Phase 2a).
 *
 * The quotes/candles surface the trading domain consumes. The existing
 * random-walk engine (modules/market/engine.ts) stays the simulation core —
 * ticker stepping, limit-order matching, SSE broadcast — and SimulatedFeed is
 * its feed-facing face (listed-asset prices). Real feeds (B3 via provider,
 * Alpha Vantage, …) plug in beside it via configuration: going live is a
 * configuration + contract-test exercise (ADR-010 §1).
 *
 * The Phase 2d order book (house market-maker) is the first consumer; 2a
 * ships the seam + contract tests, not the consumer.
 */

export interface MarketQuote {
  symbol: string;
  priceCents: number;
  currency: CurrencyCode;
  highCents: number;
  lowCents: number;
  updatedAt: string;
}

export interface MarketDataFeed {
  readonly name: string;
  /** Current quote for one symbol; null when the symbol is not listed. */
  quote(symbol: string): Promise<MarketQuote | null>;
  /** All listed quotes (ascending symbol). */
  listQuotes(): Promise<MarketQuote[]>;
}