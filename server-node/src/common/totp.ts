import { createHmac, randomBytes, randomInt } from 'node:crypto';

import { hmacEqual, password2Hash } from './crypto';

export const BACKUP_CODE_LENGTH = 8;
export const BACKUP_CODE_COUNT = 4;
export const MAX_FAIL_ATTEMPTS = 5;
export const LOCKOUT_DURATION_SECONDS = 300;

const TOTP_PERIOD_SECONDS = 30;
const TOTP_DIGITS = 6;
/** `otp.SecretSize` — pquerna's default 20 bytes, the entropy of a TOTP secret. */
const TOTP_SECRET_BYTES = 20;
const BACKUP_CODE_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export class VerificationCodeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'VerificationCodeError';
  }
}

export function validateTOTPCode(secret: string, code: string, at = Date.now()): boolean {
  const cleaned = code.replaceAll(' ', '');
  if (!/^\d{6}$/.test(cleaned)) return false;
  const key = decodeBase32Secret(secret);
  if (key === null) return false;

  const counter = Math.floor(at / 1000 / TOTP_PERIOD_SECONDS);
  for (const step of [counter - 1, counter, counter + 1]) {
    if (step < 0) continue;
    const expected = generateTOTPAtStep(key, step);
    if (hmacEqual(cleaned, expected)) return true;
  }
  return false;
}

export function validateNumericCode(code: string): string {
  const cleaned = code.replaceAll(' ', '');
  if (cleaned.length !== TOTP_DIGITS) {
    throw new VerificationCodeError('the verification code must be 6 digits');
  }
  if (!/^(?:\d{6}|[+-]\d{5})$/.test(cleaned)) {
    throw new VerificationCodeError('the verification code must contain only digits');
  }
  return cleaned;
}

export function validateBackupCode(code: string): boolean {
  const cleaned = code.replaceAll('-', '').toUpperCase();
  return cleaned.length === BACKUP_CODE_LENGTH && [...cleaned].every(
    (character) => BACKUP_CODE_ALPHABET.includes(character),
  );
}

export function normalizeBackupCode(code: string): string {
  const cleaned = code.replaceAll('-', '').toUpperCase();
  if (cleaned.length !== BACKUP_CODE_LENGTH) return code;
  return `${cleaned.slice(0, 4)}-${cleaned.slice(4)}`;
}

export function hashBackupCode(code: string): Promise<string> {
  return password2Hash(normalizeBackupCode(code));
}

/**
 * `common/totp.go:50` `GenerateBackupCodes` — `BackupCodeCount` codes of
 * `BackupCodeLength` characters from `A-Z0-9`, written as `XXXX-XXXX`. The
 * plaintext is returned once to the caller and only its bcrypt hash is stored, so
 * this randomness is the entire strength of the factor.
 */
export function generateBackupCodes(): string[] {
  return Array.from({ length: BACKUP_CODE_COUNT }, () => {
    const characters = Array.from(
      { length: BACKUP_CODE_LENGTH },
      () => BACKUP_CODE_ALPHABET.charAt(randomInt(BACKUP_CODE_ALPHABET.length)),
    ).join('');
    return `${characters.slice(0, 4)}-${characters.slice(4)}`;
  });
}

/**
 * `common/totp.go:26` `GenerateTOTPSecret`, reduced to the value the gateway
 * keeps: `otp.Key.Secret()` is the unpadded base32 of a 20-byte key, which is
 * what `two_fas.secret` stores verbatim and what `validateTOTPCode` decodes
 * again. The issuer and account name Go passes here only decorate the key's own
 * URL, which this port builds in `generateQRCodeData` instead.
 */
export function generateTOTPSecret(): string {
  return encodeBase32(randomBytes(TOTP_SECRET_BYTES));
}

/**
 * `common/totp.go:146` `GenerateQRCodeData`. Go interpolates the label without
 * percent-encoding it, and authenticator apps accept the spaces and parentheses
 * as written, so the URI stays byte-identical to the gateway's.
 */
export function generateQRCodeData(secret: string, username: string, issuer: string): string {
  return `otpauth://totp/${issuer}:${username} (${issuer})?secret=${secret}&issuer=${issuer}&digits=6&period=${TOTP_PERIOD_SECONDS}`;
}

/** RFC 4648 base32 without padding, the exact alphabet `decodeBase32Secret` reads. */
function encodeBase32(bytes: Buffer): string {
  let buffer = 0;
  let bits = 0;
  let output = '';
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      output += BASE32_ALPHABET.charAt((buffer >>> bits) & 0x1f);
    }
  }
  if (bits > 0) output += BASE32_ALPHABET.charAt((buffer << (5 - bits)) & 0x1f);
  return output;
}

function decodeBase32Secret(secret: string): Buffer | null {
  const normalized = secret.trim().toUpperCase();
  if (normalized === '') return null;
  const padded = normalized.padEnd(Math.ceil(normalized.length / 8) * 8, '=');
  if (!/^[A-Z2-7]+={0,6}$/.test(padded)) return null;

  const unpadded = padded.replace(/=+$/, '');
  if ([1, 3, 6].includes(unpadded.length % 8)) return null;
  const bytes: number[] = [];
  let buffer = 0;
  let bits = 0;
  for (const character of unpadded) {
    buffer = (buffer << 5) | BASE32_ALPHABET.indexOf(character);
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((buffer >>> bits) & 0xff);
      buffer &= (1 << bits) - 1;
    }
  }
  if (buffer !== 0) return null;
  return Buffer.from(bytes);
}

function generateTOTPAtStep(key: Buffer, step: number): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const digest = createHmac('sha1', key).update(counter).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const binary = digest.readUInt32BE(offset) & 0x7fffffff;
  return String(binary % 10 ** TOTP_DIGITS).padStart(TOTP_DIGITS, '0');
}
