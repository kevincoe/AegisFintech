import { randomUUID } from 'node:crypto';
import type { PixKeyType } from '@aegis/shared';

/**
 * PIX key validation/normalization/detection (ADR-014 Phase 2a).
 *
 * Pure domain functions — no I/O. Normalization rules (what gets STORED and
 * compared, so a key resolves regardless of how it was typed):
 *   CPF   — digits only (dots/dashes stripped), mod-11 check digits verified
 *           (the real Receita Federal algorithm)
 *   EMAIL — trimmed + lowercased
 *   PHONE — E.164-style `+55DDDnumber` (country code REQUIRED: an 11-digit
 *           string is ambiguous between CPF and a phone without country code,
 *           and PIX resolves it as CPF — documented simplification)
 *   EVP   — server-generated UUID (BACEN random key)
 */

export interface PixKeyValidationResult {
  valid: boolean;
  normalized?: string;
  error?: string;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const EVP_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** BR mobile: optional 55 + DDD ([1-9][0-9]) + 9-digit number starting with 9. */
const PHONE_RE = /^(?:55)?([1-9][0-9])9[0-9]{8}$/;

export function normalizeCpf(raw: string): string {
  return raw.replace(/\D/g, '');
}

/**
 * CPF check digits — the mod-11 algorithm (weights 10..2 over the first 9
 * digits; weights 11..2 over the first 10; remainder < 2 => check digit 0).
 */
export function isValidCpf(raw: string): boolean {
  const digits = normalizeCpf(raw);
  if (digits.length !== 11) return false;
  if (/^(\d)\1{10}$/.test(digits)) return false; // all-identical sequences are never valid

  const checkDigit = (count: number, weightStart: number): number => {
    let sum = 0;
    for (let i = 0; i < count; i++) sum += Number(digits[i]) * (weightStart - i);
    const remainder = sum % 11;
    return remainder < 2 ? 0 : 11 - remainder;
  };

  return checkDigit(9, 10) === Number(digits[9]) && checkDigit(10, 11) === Number(digits[10]);
}

export function normalizeEmail(raw: string): string {
  return raw.trim().toLowerCase();
}

export function isValidEmail(raw: string): boolean {
  return EMAIL_RE.test(normalizeEmail(raw));
}

export function isValidPhone(raw: string): boolean {
  return PHONE_RE.test(raw.replace(/\D/g, ''));
}

/** Normalize to `+55DDDnumber` (E.164-style); returns null when invalid. */
export function normalizePhone(raw: string): string | null {
  const digits = raw.replace(/\D/g, '');
  if (!PHONE_RE.test(digits)) return null;
  const local = digits.length === 13 && digits.startsWith('55') ? digits.slice(2) : digits;
  return `+55${local}`;
}

export function isEvpFormat(raw: string): boolean {
  return EVP_RE.test(raw.trim());
}

/** BACEN EVP (random key) — a server-generated UUID. */
export function generateEvpKey(): string {
  return randomUUID();
}

/**
 * Auto-detect the key type from the value's shape. Order matters:
 * e-mail (`@`) is unambiguous; a 13-digit 55-prefixed string is a phone;
 * an 11-digit string is a CPF CANDIDATE (shape only — `validatePixKey`
 * surfaces check-digit errors with a specific message rather than
 * mis-detecting); a UUID is an EVP.
 */
export function detectPixKeyType(raw: string): PixKeyType | null {
  const trimmed = raw.trim();
  if (trimmed.includes('@')) return 'EMAIL';
  const digits = trimmed.replace(/\D/g, '');
  if (digits.length === 13 && digits.startsWith('55') && PHONE_RE.test(digits)) return 'PHONE';
  if (digits.length === 11) return 'CPF';
  if (isEvpFormat(trimmed)) return 'EVP';
  return null;
}

/** Validate + normalize one key. `normalized` is what gets stored/compared. */
export function validatePixKey(keyType: PixKeyType, raw: string): PixKeyValidationResult {
  switch (keyType) {
    case 'CPF': {
      const digits = normalizeCpf(raw);
      if (!isValidCpf(digits)) {
        return { valid: false, error: 'Invalid CPF (format or check digits).' };
      }
      return { valid: true, normalized: digits };
    }
    case 'EMAIL': {
      const email = normalizeEmail(raw);
      if (!isValidEmail(email)) return { valid: false, error: 'Invalid e-mail address.' };
      return { valid: true, normalized: email };
    }
    case 'PHONE': {
      const normalized = normalizePhone(raw);
      if (normalized === null) {
        return {
          valid: false,
          error: 'Invalid Brazilian phone number (expected +55 DDD 9-digit mobile).',
        };
      }
      return { valid: true, normalized };
    }
    case 'EVP': {
      if (!isEvpFormat(raw)) {
        return { valid: false, error: 'EVP keys are server-generated UUIDs.' };
      }
      return { valid: true, normalized: raw.trim().toLowerCase() };
    }
  }
}

/**
 * Privacy mask for the confirmation UX (Davam-style): show the middle group
 * only — `***.456.789-**`. Non-CPF documents (CNPJ, short values) mask fully.
 */
export function maskCpf(raw: string): string {
  const digits = normalizeCpf(raw);
  if (digits.length !== 11) return '***';
  return `***.${digits.slice(3, 6)}.${digits.slice(6, 9)}-**`;
}