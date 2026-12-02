/**
 * The `common` crypto helpers the gateway calls by name, ported from
 * `common/crypto.go` and `common/hash.go`.
 *
 * `generateHMACWithKey` is the primitive behind every auth signing key
 * (`service/auth_token.go`) and every webhook signature; `sha256Raw` is the one
 * behind the login-encryption key id (`common/password_crypto.go`).
 * `validatePasswordAndHash` is the dual-format reader: an Argon2id row is
 * recognized by its prefix and everything else is bcrypt, which is what lets a
 * database written by the Go gateway keep authenticating during a staged rollout.
 */

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

import { validateArgon2AccountPassword } from './account-password';
import { validateBcryptPassword, validateBcryptPasswordSync } from './bcrypt';

export { password2Hash, password2HashSync } from './bcrypt';

/** `common.CryptoSecret` — the secret `generateHMAC` uses (`common/init.go:64`). */
export const cryptoSecret = { value: '' };

/** `common.Sha256Raw` — the raw 32-byte SHA-256 digest. */
export function sha256Raw(data: Uint8Array): Buffer {
  return createHash('sha256').update(data).digest();
}

/** `common.Sha1` — lowercase hex SHA-1. */
export function sha1(data: Uint8Array | string): string {
  return createHash('sha1').update(data).digest('hex');
}

/** `common.GenerateHMACWithKey`: hex HMAC-SHA256 over `data` under a raw key. */
export function generateHMACWithKey(key: Uint8Array, data: string): string {
  return createHmac('sha256', key).update(data, 'utf8').digest('hex');
}

/**
 * `common.keyChars` (`common/utils.go:204`), the alphabet of every generated
 * credential the gateway hands out.
 */
const KEY_CHARS = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';

/**
 * `common.GenerateRandomCharsKey` (`common/utils.go:206`): `length` characters
 * drawn from `KEY_CHARS`. Go takes each character from `crand.Int(reader, 62)`,
 * which rejects the values that would bias the modulo; the rejection limit here
 * is the same idea — 248 is the largest multiple of 62 a byte can hold, so bytes
 * at or above it are redrawn and the remaining distribution is exactly uniform.
 */
export function generateRandomCharsKey(length: number): string {
  if (length <= 0) return '';
  const limit = 248;
  let out = '';
  while (out.length < length) {
    for (const byte of randomBytes(length)) {
      if (byte >= limit) continue;
      out += KEY_CHARS[byte % KEY_CHARS.length];
      if (out.length === length) break;
    }
  }
  return out;
}

/** `common.GenerateHMAC`: the same MAC under `common.CryptoSecret`. */
export function generateHMAC(data: string): string {
  return generateHMACWithKey(Buffer.from(cryptoSecret.value, 'utf8'), data);
}

/**
 * `hmac.Equal` over two UTF-8 strings: constant time when the lengths match, and
 * plainly unequal when they do not, which is why the length check leaks nothing.
 */
export function hmacEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

/** `common.ValidatePasswordAndHash`. */
export async function validatePasswordAndHash(password: string, hash: string): Promise<boolean> {
  if (hash.startsWith('$argon2id$')) return validateArgon2AccountPassword(password, hash);
  return validateBcryptPassword(password, hash);
}

/** `common.ValidatePasswordAndHash`, synchronous form. */
export function validatePasswordAndHashSync(password: string, hash: string): boolean {
  if (hash.startsWith('$argon2id$')) return validateArgon2AccountPassword(password, hash);
  return validateBcryptPasswordSync(password, hash);
}
