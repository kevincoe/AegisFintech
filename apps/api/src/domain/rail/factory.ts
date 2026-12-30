import { env } from '../../config/env.js';
import type { MoneyRailAdapter } from './adapter.js';
import { SimulatedRail } from './simulated-rail.js';
import { PspSandboxRail, createFetchTransport } from './psp-sandbox-rail.js';

let rail: MoneyRailAdapter | null = null;

/**
 * The configured money rail adapter (ADR-010 §1: the domain core is
 * provider-agnostic — going live is configuration, not a rewrite).
 *
 * The env guard (config/env.ts) fail-fasts at boot when RAIL_PROVIDER is
 * `psp-sandbox` without credentials, so the PSP branch always has them when
 * reached — the `?? ''` fallbacks below are unreachable by construction.
 */
export function getRailAdapter(): MoneyRailAdapter {
  if (rail !== null) return rail;

  if (env.RAIL_PROVIDER === 'psp-sandbox') {
    const baseUrl = env.RAIL_PSP_BASE_URL ?? '';
    const apiKey = env.RAIL_PSP_API_KEY ?? '';
    rail = new PspSandboxRail({ baseUrl, apiKey, transport: createFetchTransport(baseUrl, apiKey) });
  } else {
    rail = new SimulatedRail();
  }

  return rail;
}