import { eq } from 'drizzle-orm';
import { db } from '../../src/db/index.js';
import { assets } from '../../src/db/schema.js';
import { matchOpenLimitOrdersForSymbol } from '../../src/modules/market/engine.js';

/**
 * Deterministic price control for integration tests.
 *
 * ADR-010: the public `/api/market/set-price` debug knob was removed with the
 * study artifacts — a price-manipulation endpoint has no place in a production
 * banking API. Tests drive the market engine in-process instead: update the
 * asset quote, then run limit-order matching, exactly as the matching engine
 * does on every simulated tick. Returns the number of orders filled.
 */
export async function setPriceDeterministically(
  symbol: string,
  priceCents: number
): Promise<number> {
  return db.transaction(async (tx) => {
    const [asset] = await tx
      .select()
      .from(assets)
      .where(eq(assets.symbol, symbol))
      .limit(1);

    if (!asset) {
      throw new Error(`Asset ${symbol} not found`);
    }

    await tx
      .update(assets)
      .set({
        currentPriceCents: priceCents,
        highPriceCents: Math.max(asset.highPriceCents, priceCents),
        lowPriceCents: Math.min(asset.lowPriceCents, priceCents),
        updatedAt: new Date(),
      })
      .where(eq(assets.symbol, symbol));

    return matchOpenLimitOrdersForSymbol(tx, symbol, priceCents);
  });
}