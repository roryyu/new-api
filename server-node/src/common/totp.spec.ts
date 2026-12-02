import { describe, expect, it } from '@jest/globals';

import { validatePasswordAndHash } from './crypto';
import {
  hashBackupCode,
  normalizeBackupCode,
  validateBackupCode,
  validateNumericCode,
  validateTOTPCode,
} from './totp';

const RFC_SECRET = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';

describe('RFC 6238 TOTP validation', () => {
  it.each([
    [59, '287082'],
    [1_111_111_109, '081804'],
    [1_111_111_111, '050471'],
    [1_234_567_890, '005924'],
    [2_000_000_000, '279037'],
    [20_000_000_000, '353130'],
  ])('accepts the SHA-1 vector at Unix time %i', (seconds, code) => {
    expect(validateTOTPCode(RFC_SECRET, code, seconds * 1000)).toBe(true);
  });

  it('accepts one period of clock skew and rejects a code two periods away', () => {
    expect(validateTOTPCode(RFC_SECRET, '287082', 89_000)).toBe(true);
    expect(validateTOTPCode(RFC_SECRET, '287082', 119_000)).toBe(false);
  });

  it('normalizes secret case and padding and removes spaces from the code', () => {
    expect(validateTOTPCode(' gezdgnbvgy3tqojqgezdgnbvgy3tqojq ', ' 287082 ', 59_000)).toBe(true);
  });

  it('rejects malformed codes and secrets without throwing', () => {
    for (const code of ['', '12345', '1234567', '12x456', '１２３４５６']) {
      expect(validateTOTPCode(RFC_SECRET, code, 59_000)).toBe(false);
    }
    expect(validateTOTPCode('not-a-base32-secret!', '287082', 59_000)).toBe(false);
    expect(validateTOTPCode('', '287082', 59_000)).toBe(false);
  });
});

describe('verification code normalization', () => {
  it('requires six numeric characters after removing spaces', () => {
    expect(validateNumericCode(' 123 456 ')).toBe('123456');
    expect(() => validateNumericCode('12345')).toThrow('the verification code must be 6 digits');
    expect(() => validateNumericCode('12345x')).toThrow('the verification code must contain only digits');
  });

  it('validates and normalizes backup codes', () => {
    expect(validateBackupCode('abcd-1234')).toBe(true);
    expect(validateBackupCode('ABCD1234')).toBe(true);
    expect(validateBackupCode('abcd-123')).toBe(false);
    expect(validateBackupCode('abcd-12!4')).toBe(false);
    expect(normalizeBackupCode('abcd-1234')).toBe('ABCD-1234');
    expect(normalizeBackupCode('abcd1234')).toBe('ABCD-1234');
    expect(normalizeBackupCode('short')).toBe('short');
  });

  it('hashes the normalized backup code in the gateway password format', async () => {
    const hash = await hashBackupCode('abcd-1234');
    expect(hash.startsWith('$2a$')).toBe(true);
    expect(await validatePasswordAndHash('ABCD-1234', hash)).toBe(true);
    expect(await validatePasswordAndHash('abcd1234', hash)).toBe(false);
  });
});
