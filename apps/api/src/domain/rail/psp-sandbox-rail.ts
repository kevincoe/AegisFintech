import { AppError } from '../../core/errors.js';
import { maskCpf } from './pix-keys.js';
import type {
  MoneyRailAdapter,
  RailAddress,
  RailAddressResolution,
  RailReverseReceipt,
  RailReverseRequest,
  RailSettleContext,
  RailSettleReceipt,
  RailSettleRequest,
} from './adapter.js';

/**
 * PspSandboxRail — ADR-010 §1 / ADR-014 (Phase 2a): the PSP-sandbox seam
 * (Asaas-style), as a STUB with an injected transport.
 *
 * Settlement model: submit the payment to the external rail, return an async
 * receipt (`settled: false` + external id) — the ledger effect lands when the
 * rail confirms (webhook/polling flow is go-live work). The endpoint shapes
 * mirror a sandbox PSP API; the exact vendor contract + real transport wiring
 * is configuration work at go-live (the ADR's "configuration and contract-test
 * exercise, not a rewrite"), so contract tests drive this class through
 * `RailTransport` with canned responses — no network, no keys.
 */

export interface RailTransportResponse {
  status: number;
  body: unknown;
}

export interface RailTransport {
  /** Injected HTTP surface — the real adapter wires fetch; tests wire a fake. */
  request(path: string, init: { method: 'GET' | 'POST'; body?: unknown }): Promise<RailTransportResponse>;
}

export interface PspSandboxRailConfig {
  baseUrl: string;
  apiKey: string;
  transport: RailTransport;
}

export class PspSandboxRail implements MoneyRailAdapter {
  readonly name = 'psp-sandbox';

  constructor(private readonly config: PspSandboxRailConfig) {}

  async resolveAddress(address: RailAddress): Promise<RailAddressResolution> {
    const res = await this.config.transport.request(
      `/v3/pix/keys/${encodeURIComponent(address.identifier)}`,
      { method: 'GET' }
    );

    if (res.status === 404) {
      throw new AppError(
        'NOT_FOUND',
        `Recipient "${address.identifier}" not found with an active ${address.currency} account.`,
        404
      );
    }
    if (res.status < 200 || res.status >= 300) {
      throw new AppError('RAIL_UNAVAILABLE', `PSP key resolution failed (${res.status}).`, 502);
    }

    const data = res.body as {
      account?: {
        id?: string;
        number?: string;
        holderName?: string;
        userId?: string | null;
        document?: string | null;
      };
    };
    const account = data.account;
    if (account?.id === undefined || account.number === undefined || account.holderName === undefined) {
      throw new AppError('RAIL_UNAVAILABLE', 'PSP key resolution returned a malformed account.', 502);
    }

    return {
      accountId: account.id,
      accountNumber: account.number,
      holderName: account.holderName,
      userId: account.userId ?? null,
      resolutionMethod: 'PIX_KEY',
      maskedDocument: account.document ? maskCpf(account.document) : undefined,
    };
  }

  async settle(request: RailSettleRequest, _context: RailSettleContext): Promise<RailSettleReceipt> {
    const res = await this.config.transport.request('/v3/pix/payments', {
      method: 'POST',
      body: {
        amount: request.amountCents / 100,
        currency: request.currency,
        debtorAccountId: request.fromAccountId,
        creditorAccountId: request.to.accountId,
        description: request.description,
        externalId: request.idempotencyKey,
        metadata: request.metadata ?? {},
      },
    });

    if (res.status < 200 || res.status >= 300) {
      throw new AppError('RAIL_UNAVAILABLE', `PSP payment submission failed (${res.status}).`, 502);
    }

    const data = res.body as { id?: string };
    if (data.id === undefined) {
      throw new AppError('RAIL_UNAVAILABLE', 'PSP payment submission returned no payment id.', 502);
    }

    // Async receipt: the rail settles externally; our ledger catches up on
    // confirmation (go-live flow).
    return { settled: false, externalId: data.id, status: 'SUBMITTED' };
  }

  async reverse(
    request: RailReverseRequest,
    _context: RailSettleContext
  ): Promise<RailReverseReceipt> {
    if (request.externalId === undefined) {
      throw new AppError('VALIDATION_ERROR', 'PSP reversal requires the external payment id.', 400);
    }

    const res = await this.config.transport.request(
      `/v3/pix/payments/${encodeURIComponent(request.externalId)}/refund`,
      { method: 'POST', body: { reason: request.reason } }
    );

    if (res.status < 200 || res.status >= 300) {
      throw new AppError('RAIL_UNAVAILABLE', `PSP refund submission failed (${res.status}).`, 502);
    }

    return { settled: false, externalId: request.externalId, status: 'REFUND_SUBMITTED' };
  }
}

/** Real-transport wiring for go-live (fetch-based); tests inject a fake. */
export function createFetchTransport(baseUrl: string, apiKey: string): RailTransport {
  return {
    async request(path, init) {
      const res = await fetch(`${baseUrl.replace(/\/$/, '')}${path}`, {
        method: init.method,
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      });
      return { status: res.status, body: await res.json().catch(() => null) };
    },
  };
}