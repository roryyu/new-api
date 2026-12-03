/**
 * Account password storage, ported from.
 *
 * Login passwords are stored as Argon2id with the parameters the original implementation writes —
 * `m=19456,t=2,p=1`, a 16-byte salt, a 32-byte key — in the PHC string layout
 * `$argon2id$v=19$<parameters>$<salt>$<key>`, with salt and key in
 * `base64.RawStdEncoding` (RFC 4648 alphabet, no padding). Node's built-in
 * `crypto.argon2Sync` computes the same function as the original implementation's `argon2.IDKey`, so a
 * database migrated from the original implementation gateway authenticates in either process.
 *
 * `hashAccountPassword` reads `ACCOUNT_PASSWORD_HASH_ALGORITHM` at call time
 * rather than from the startup environment, mirroring the original implementation's `os.Getenv` inside this
 * function: it is the operator's staged rollout switch and may be set after the
 * process started.
 */

import { argon2Sync, randomBytes, timingSafeEqual } from 'node:crypto';

import { password2Hash } from './bcrypt';

/** `common.MinAccountPasswordLength` / `common.MaxAccountPasswordLength`. */
export const MIN_ACCOUNT_PASSWORD_LENGTH = 8;
export const MAX_ACCOUNT_PASSWORD_LENGTH = 128;

/** `common.accountPasswordMemory` / `Time` / `SaltBytes` / `KeyBytes`, plus the threads the original implementation passes. */
const ARGON2_MEMORY_KIB = 19 * 1024;
const ARGON2_TIME = 2;
const ARGON2_PARALLELISM = 1;
const ARGON2_SALT_BYTES = 16;
const ARGON2_KEY_BYTES = 32;

/** The parameter section the original implementation's `fmt.Sprintf` writes, and the only one readers accept. */
const ARGON2_PARAMETERS = `m=${ARGON2_MEMORY_KIB},t=${ARGON2_TIME},p=${ARGON2_PARALLELISM}`;

/** `common.ErrAccountPasswordLength`. */
export class AccountPasswordLengthError extends Error {
  constructor() {
    super('Password must contain between 8 and 128 characters.');
    this.name = 'AccountPasswordLengthError';
  }
}

/** `common.ErrAccountPasswordSame`. */
export class AccountPasswordSameError extends Error {
  constructor() {
    super('New password must be different from current password');
    this.name = 'AccountPasswordSameError';
  }
}

/** `common.ErrPasswordLegacyLimit`. */
export class PasswordLegacyLimitError extends Error {
  constructor() {
    super('Long passwords are unavailable until the password storage upgrade is complete.');
    this.name = 'PasswordLegacyLimitError';
  }
}

/**
 * `common.ValidateNewAccountPassword`: applies only when a user chooses a
 * password. Authentication keeps accepting historical passwords without this
 * policy, and passwords are never normalized — surrounding whitespace is content.
 * The limit counts runes, so a multi-byte password is measured by characters.
 */
export function validateNewAccountPassword(password: string): void {
  const runes = [...password].length;
  if (
    !isUtf8(password) ||
    runes < MIN_ACCOUNT_PASSWORD_LENGTH ||
    runes > MAX_ACCOUNT_PASSWORD_LENGTH
  ) {
    throw new AccountPasswordLengthError();
  }
}

/**
 * `common.HashAccountPassword` — for account passwords, not MFA backup codes. The
 * temporary bcrypt mode lets an operator roll the dual-format readers out to every
 * node before enabling Argon2id writes; existing rows are never rewritten in bulk.
 */
export async function hashAccountPassword(password: string): Promise<string> {
  validateNewAccountPassword(password);
  switch (process.env.ACCOUNT_PASSWORD_HASH_ALGORITHM ?? '') {
    case 'bcrypt':
      // bcrypt's key schedule stops at 72 bytes; a longer password is refused
      // rather than silently truncated into a weaker digest.
      if (Buffer.byteLength(password, 'utf8') > 72) throw new PasswordLegacyLimitError();
      return password2Hash(password);
    case '':
    case 'argon2id':
      break;
    default:
      throw new Error('Unsupported account password hashing configuration.');
  }
  const salt = randomBytes(ARGON2_SALT_BYTES);
  const key = argon2id(password, salt, ARGON2_KEY_BYTES);
  return `$argon2id$v=19$${ARGON2_PARAMETERS}$${encodeRawStd(salt)}$${encodeRawStd(key)}`;
}

/**
 * `common.validateArgon2AccountPassword`. Plaintext and encoded lengths are bounded
 * before the memory-hard KDF runs, and only the exact version/parameter section
 * this application writes is accepted, so a stored value cannot ask for cheaper
 * parameters.
 */
export function validateArgon2AccountPassword(password: string, encoded: string): boolean {
  if (Buffer.byteLength(password, 'utf8') > MAX_ACCOUNT_PASSWORD_LENGTH * 4) return false;
  if (encoded.length > 256) return false;
  const parts = encoded.split('$');
  if (
    parts.length !== 6 ||
    parts[0] !== '' ||
    parts[1] !== 'argon2id' ||
    parts[2] !== 'v=19' ||
    parts[3] !== ARGON2_PARAMETERS
  ) {
    return false;
  }
  const salt = decodeRawStd(parts[4]);
  if (salt === null || salt.length !== ARGON2_SALT_BYTES) return false;
  const expected = decodeRawStd(parts[5]);
  if (expected === null || expected.length !== ARGON2_KEY_BYTES) return false;
  return timingSafeEqual(argon2id(password, salt, ARGON2_KEY_BYTES), expected);
}

/** `argon2.IDKey([]byte(password), salt, time, memory, threads, keyLen)`. */
function argon2id(password: string, salt: Buffer, keyLength: number): Buffer {
  return argon2Sync('argon2id', {
    message: Buffer.from(password, 'utf8'),
    nonce: salt,
    tagLength: keyLength,
    memory: ARGON2_MEMORY_KIB,
    passes: ARGON2_TIME,
    parallelism: ARGON2_PARALLELISM,
  });
}

/** `base64.RawStdEncoding.EncodeToString`: RFC 4648 alphabet, padding removed. */
function encodeRawStd(data: Buffer): string {
  return data.toString('base64').replace(/=+$/, '');
}

/**
 * `base64.RawStdEncoding.Strict().DecodeString`: rejects padding, characters
 * outside the alphabet, and a tail whose bytes do not re-encode to the same
 * string. Returns null instead of throwing, so the caller sees a mismatch.
 */
function decodeRawStd(value: string): Buffer | null {
  if (value.includes('=') || /[^A-Za-z0-9+/]/.test(value) || value.length % 4 === 1) return null;
  const decoded = Buffer.from(value, 'base64');
  return encodeRawStd(decoded) === value ? decoded : null;
}

/** The original implementation's `utf8.ValidString`: a lone surrogate has no UTF-8 encoding. */
function isUtf8(value: string): boolean {
  return !/\p{Surrogate}/u.test(value);
}
