import { asc, eq } from 'drizzle-orm';
import type { CurrencyCode } from '@aegis/shared';
import { db } from '../../db/index.js';
import { assets } from '../../db/schema.js';
import type { MarketDataFeed, MarketQuote } from './feed.js';

function toQuote(row: typeof assets.$inferSelect): MarketQuote {
  return {
    symbol: row.symbol,
    priceCents: row.currentPriceCents,
    currency: row.currency as CurrencyCode,
    highCents: row.highPriceCents,
    lowCents: row.lowPriceCents,
    updatedAt: row.updatedAt.toISOString(),
  };
}

/**
 * SimulatedFeed — the feed-facing face of the simulated market (ADR-014
 * Phase 2a). Reads listed-asset prices from the assets table the random-walk
 * engine (modules/market/engine.ts) maintains. The engine remains the
 * simulation core; this adapter only exposes the quote surface.
 */
export class SimulatedFeed implements MarketDataFeed {
  readonly name = 'simulated-random-walk';

  async quote(symbol: string): Promise<MarketQuote | null> {
    const [row] = await db.select().from(assets).where(eq(assets.symbol, symbol)).limit(1);
    return row !== undefined ? toQuote(row) : null;
  }

  async listQuotes(): Promise<MarketQuote[]> {
    const rows = await db.select().from(assets).orderBy(asc(assets.symbol));
    return rows.map(toQuote);
  }
}