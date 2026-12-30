import { beforeAll, describe, expect, it } from 'vitest';
import { SimulatedFeed } from '../../src/domain/market-feed/simulated-feed.js';
import { getMarketFeed } from '../../src/domain/market-feed/factory.js';
import { ensureDefaultAssets } from '../../src/modules/market/engine.js';

/**
 * ADR-014 Phase 2a — SimulatedFeed contract (against real PostgreSQL).
 *
 * The feed-facing face of the simulated market: listed-asset quotes read from
 * the assets table the random-walk engine maintains. The same contract a real
 * feed adapter (RestFeed seam) must honor — going live is configuration +
 * contract tests (ADR-010 §1). The Phase 2d order book (house market-maker)
 * is the first consumer.
 */
describe('ADR-014 — MarketDataFeed (simulated) contract', () => {
  const feed = new SimulatedFeed();

  beforeAll(async () => {
    // Idempotent (ON CONFLICT DO NOTHING) — guarantees the listed set exists
    // regardless of which suite ran first.
    await ensureDefaultAssets();
  });

  it('factory returns the simulated feed by default (hermetic env)', () => {
    expect(getMarketFeed()).toBeInstanceOf(SimulatedFeed);
    expect(getMarketFeed().name).toBe('simulated-random-walk');
  });

  it('quotes a listed asset with a coherent, valid quote', async () => {
    const quote = await feed.quote('PETR4');

    expect(quote).not.toBeNull();
    expect(quote!.symbol).toBe('PETR4');
    expect(quote!.currency).toBe('BRL');
    expect(quote!.priceCents).toBeGreaterThan(0);
    expect(quote!.highCents).toBeGreaterThanOrEqual(quote!.lowCents);
    expect(Number.isNaN(Date.parse(quote!.updatedAt))).toBe(false);
  });

  it('returns null for an unlisted symbol', async () => {
    expect(await feed.quote('NOPE4')).toBeNull();
  });

  it('lists all listed quotes ascending', async () => {
    const quotes = await feed.listQuotes();

    expect(quotes.length).toBeGreaterThanOrEqual(7);
    expect(quotes.map((q) => q.symbol)).toContain('PETR4');
    const symbols = quotes.map((q) => q.symbol);
    expect(symbols).toEqual([...symbols].sort());
  });
});