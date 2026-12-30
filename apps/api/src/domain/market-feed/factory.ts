import { env } from '../../config/env.js';
import type { MarketDataFeed } from './feed.js';
import { SimulatedFeed } from './simulated-feed.js';
import { RestFeed, createFeedFetchTransport } from './rest-feed.js';

let feed: MarketDataFeed | null = null;

/**
 * The configured market data feed (ADR-010 §1). The env guard
 * (config/env.ts) fail-fasts at boot when MARKET_FEED_PROVIDER is `rest`
 * without credentials, so the REST branch always has them when reached.
 */
export function getMarketFeed(): MarketDataFeed {
  if (feed !== null) return feed;

  if (env.MARKET_FEED_PROVIDER === 'rest') {
    const baseUrl = env.MARKET_FEED_BASE_URL ?? '';
    const apiKey = env.MARKET_FEED_API_KEY ?? '';
    feed = new RestFeed({ baseUrl, apiKey, transport: createFeedFetchTransport(baseUrl, apiKey) });
  } else {
    feed = new SimulatedFeed();
  }

  return feed;
}