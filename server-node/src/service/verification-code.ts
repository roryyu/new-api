/**
 * Port of `common/verification.go` — the in-memory, single-use-by-convention
 * store for emailed codes (registration verification and password reset).
 *
 * The map is process-local exactly like Go's `verificationMap`: it is bounded by
 * `verificationMapMaxSize`, pruned only while inserting, and a code is valid for
 * `VerificationValidMinutes`. Codes are the leading characters of a v4 UUID, so
 * `length === 0` yields the full 32-character token that the password-reset link
 * uses while registration keeps the 6-character code shown in the email.
 */

import { randomUUID, timingSafeEqual } from 'node:crypto';

/** `common.VerificationValidMinutes` (`common/verification.go:26`). */
export const VERIFICATION_VALID_MINUTES = 10;

/** `common.EmailVerificationPurpose` / `common.PasswordResetPurpose`. */
export const EMAIL_VERIFICATION_PURPOSE = 'v';
export const PASSWORD_RESET_PURPOSE = 'r';

/** `common/verification.go:24` `verificationMapMaxSize`. */
const VERIFICATION_MAP_MAX_SIZE = 10;

interface VerificationValue {
  code: string;
  at: number;
}

const verificationMap = new Map<string, VerificationValue>();

function purposeKey(key: string, purpose: string): string {
  return purpose + key;
}

function isValid(entry: VerificationValue, now: number): boolean {
  return now - entry.at < VERIFICATION_VALID_MINUTES * 60_000;
}

/** `common/verification.go:28` `GenerateVerificationCode`. */
export function generateVerificationCode(length: number): string {
  const code = randomUUID().replaceAll('-', '');
  return length === 0 ? code : code.slice(0, length);
}

/** `common/verification.go:36` `RegisterVerificationCodeWithKey`. */
export function registerVerificationCodeWithKey(key: string, code: string, purpose: string): void {
  const now = Date.now();
  verificationMap.set(purposeKey(key, purpose), { code, at: now });
  if (verificationMap.size > VERIFICATION_MAP_MAX_SIZE) {
    for (const [mapKey, entry] of verificationMap) {
      if (!isValid(entry, now)) verificationMap.delete(mapKey);
    }
  }
}

/**
 * `common/verification.go:48` `VerifyCodeWithKey`. The comparison is constant
 * time; Go's `==` is not, and these values are chosen by a CSPRNG, so the change
 * is invisible to clients.
 */
export function verifyCodeWithKey(key: string, code: string, purpose: string): boolean {
  const entry = verificationMap.get(purposeKey(key, purpose));
  if (entry === undefined || !isValid(entry, Date.now())) return false;
  const stored = Buffer.from(entry.code);
  const provided = Buffer.from(code);
  return stored.length === provided.length && timingSafeEqual(stored, provided);
}

/** `common/verification.go:59` `DeleteKey` — retires a code after it is used. */
export function deleteVerificationKey(key: string, purpose: string): void {
  verificationMap.delete(purposeKey(key, purpose));
}
