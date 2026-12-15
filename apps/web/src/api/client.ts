import type { CurrencyCode } from '@aegis/shared';

export interface LedgerEntryItem {
  id: string;
  accountId: string;
  accountNumber: string;
  accountLabel: string;
  direction: 'DEBIT' | 'CREDIT';
  amountCents: number;
  currency: CurrencyCode;
  balanceAfterCents: number;
}

export interface LedgerReceiptData {
  transactionId: string;
  category: string;
  description: string;
  createdAt: string;
  lockOrderApplied: string[];
  entries: LedgerEntryItem[];
}

let authToken: string | null = localStorage.getItem('aegis_auth_token');

export function setAuthToken(token: string | null): void {
  authToken = token;
  if (token) {
    localStorage.setItem('aegis_auth_token', token);
  } else {
    localStorage.removeItem('aegis_auth_token');
  }
}

export function getAuthToken(): string | null {
  return authToken;
}

export function generateIdempotencyKey(prefix = 'ui'): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

export async function apiRequest<T>(
  path: string,
  options?: {
    method?: 'GET' | 'POST' | 'PUT' | 'DELETE';
    body?: unknown;
    idempotencyKey?: string;
  }
): Promise<T> {
  const method = options?.method ?? 'GET';
  const headers: Record<string, string> = {};

  if (authToken) {
    headers['Authorization'] = `Bearer ${authToken}`;
  }
  if (options?.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  if (options?.idempotencyKey) {
    headers['Idempotency-Key'] = options.idempotencyKey;
  }

  const response = await fetch(path, {
    method,
    headers,
    credentials: 'include',
    body: options?.body !== undefined ? JSON.stringify(options.body) : undefined,
  });

  const data = await response.json().catch(() => ({}));

  if (!response.ok) {
    const err = new Error(data?.error?.message ?? `HTTP Error ${response.status}`) as Error & {
      code?: string;
      statusCode?: number;
    };
    err.code = data?.error?.code;
    err.statusCode = response.status;
    throw err;
  }

  return data as T;
}
