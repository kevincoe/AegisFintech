import { describe, expect, it } from 'vitest';
import {
  detectPixKeyType,
  generateEvpKey,
  isEvpFormat,
  isValidCpf,
  isValidEmail,
  isValidPhone,
  maskCpf,
  normalizeCpf,
  normalizeEmail,
  normalizePhone,
  validatePixKey,
} from '../../src/domain/rail/pix-keys.js';

/**
 * ADR-014 Phase 2a — PIX key rules, hermetic (pure functions, no I/O).
 *
 * The CPF check-digit tests use the real mod-11 algorithm (Receita Federal
 * weights) with well-known valid vectors — a wrong implementation fails here
 * rather than in production key registration.
 */
describe('ADR-014 — PIX key validation (pix-keys)', () => {
  describe('CPF', () => {
    it('accepts well-formed CPFs (check digits verified)', () => {
      // Classic valid vectors: 529.982.247-25 and 111.444.777-35.
      expect(isValidCpf('529.982.247-25')).toBe(true);
      expect(isValidCpf('52998224725')).toBe(true);
      expect(isValidCpf('111.444.777-35')).toBe(true);
      expect(isValidCpf('11144477735')).toBe(true);
    });

    it('rejects bad check digits, wrong lengths, and repeated digits', () => {
      expect(isValidCpf('529.982.247-26')).toBe(false); // wrong final check digit
      expect(isValidCpf('111.111.111-11')).toBe(false); // all-identical is never valid
      expect(isValidCpf('12345678901')).toBe(false); // wrong check digits
      expect(isValidCpf('1234567890')).toBe(false); // 10 digits
      expect(isValidCpf('123456789012')).toBe(false); // 12 digits
      expect(isValidCpf('')).toBe(false);
    });

    it('normalizes punctuation away', () => {
      expect(normalizeCpf('529.982.247-25')).toBe('52998224725');
      expect(normalizeCpf(' 529 982 247 25 ')).toBe('52998224725');
    });

    it('masks for the confirmation UX (middle group only)', () => {
      expect(maskCpf('529.982.247-25')).toBe('***.982.247-**');
      expect(maskCpf('12345')).toBe('***'); // non-CPF documents mask fully
    });
  });

  describe('EMAIL', () => {
    it('validates + lowercases', () => {
      expect(isValidEmail('user@aegis.bank')).toBe(true);
      expect(isValidEmail(' User@Aegis.Bank ')).toBe(true);
      expect(isValidEmail('user@aegis')).toBe(false); // no TLD dot
      expect(isValidEmail('user-at-aegis.bank')).toBe(false); // no @
      expect(isValidEmail('')).toBe(false);
      expect(normalizeEmail(' User@Aegis.Bank ')).toBe('user@aegis.bank');
    });
  });

  describe('PHONE', () => {
    it('validates BR mobile numbers (with or without country code)', () => {
      expect(isValidPhone('+5511999999999')).toBe(true);
      expect(isValidPhone('11999999999')).toBe(true);
      expect(isValidPhone('(11) 98888-7777')).toBe(true);
      expect(isValidPhone('+551188888888')).toBe(false); // 8-digit number
      expect(isValidPhone('+14155552671')).toBe(false); // not BR
      expect(isValidPhone('12345')).toBe(false);
    });

    it('normalizes to E.164-style +55DDDnumber', () => {
      expect(normalizePhone('+5511999999999')).toBe('+5511999999999');
      expect(normalizePhone('11999999999')).toBe('+5511999999999');
      expect(normalizePhone('(11) 98888-7777')).toBe('+5511988887777');
      expect(normalizePhone('nope')).toBeNull();
    });
  });

  describe('EVP', () => {
    it('recognizes UUID format + generates distinct random keys', () => {
      expect(isEvpFormat('550e8400-e29b-41d4-a716-446655440000')).toBe(true);
      expect(isEvpFormat('550E8400-E29B-41D4-A716-446655440000')).toBe(true); // case-insensitive
      expect(isEvpFormat('not-a-uuid')).toBe(false);
      const key = generateEvpKey();
      expect(isEvpFormat(key)).toBe(true);
      expect(generateEvpKey()).not.toBe(key);
    });
  });

  describe('detectPixKeyType', () => {
    it('detects by shape', () => {
      expect(detectPixKeyType('user@aegis.bank')).toBe('EMAIL');
      expect(detectPixKeyType('+5511999999999')).toBe('PHONE');
      expect(detectPixKeyType('5511999999999')).toBe('PHONE');
      expect(detectPixKeyType('529.982.247-25')).toBe('CPF');
      expect(detectPixKeyType('52998224725')).toBe('CPF');
      expect(detectPixKeyType('550e8400-e29b-41d4-a716-446655440000')).toBe('EVP');
      expect(detectPixKeyType('hello world')).toBeNull();
      expect(detectPixKeyType('1002-1')).toBeNull(); // account numbers are not keys
    });
  });

  describe('validatePixKey', () => {
    it('validates + normalizes each type', () => {
      expect(validatePixKey('CPF', '529.982.247-25')).toEqual({ valid: true, normalized: '52998224725' });
      expect(validatePixKey('EMAIL', ' User@Aegis.Bank ')).toEqual({
        valid: true,
        normalized: 'user@aegis.bank',
      });
      expect(validatePixKey('PHONE', '(11) 98888-7777')).toEqual({
        valid: true,
        normalized: '+5511988887777',
      });
      expect(validatePixKey('EVP', '550e8400-e29b-41d4-a716-446655440000')).toEqual({
        valid: true,
        normalized: '550e8400-e29b-41d4-a716-446655440000',
      });
    });

    it('surfaces specific errors', () => {
      const cpf = validatePixKey('CPF', '111.111.111-11');
      expect(cpf.valid).toBe(false);
      expect(cpf.error).toMatch(/CPF/i);
      expect(validatePixKey('EMAIL', 'nope').valid).toBe(false);
      expect(validatePixKey('PHONE', '12345').valid).toBe(false);
      expect(validatePixKey('EVP', 'custom-string').valid).toBe(false);
    });
  });
});