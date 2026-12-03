/**
 * The bcrypt half of password storage, ported from.
 *
 * This is the historical format: the original implementation wrote login passwords with
 * `bcrypt.GenerateFromPassword(password, bcrypt.DefaultCost)` until Argon2id
 * became the default, and it is still what MFA backup codes and email
 * verification codes use, because those readers call `CompareHashAndPassword`
 * directly.
 *
 * The salt prefix is rewritten to `$2a$` because `bcryptjs` emits `$2b$` while
 * The original implementation's `x/crypto/bcrypt` emits `$2a$`. The version byte only decides whether the
 * NUL terminator joins the key, so both compute the same digest: a hash written
 * here verifies in the original implementation gateway and vice versa, which is what a rolling
 * migration between the two processes needs.
 */

import bcrypt from 'bcryptjs';

/** `bcrypt.DefaultCost`, the cost the original implementation's `GenerateFromPassword` asks for. */
const DEFAULT_COST = 10;

/** bcrypt silently truncates longer input; authentication must reject it first. */
const MAX_PASSWORD_BYTES = 72;

/** `common.Password2Hash` — a `$2a$` hash at bcrypt's default cost. */
export function password2Hash(password: string): Promise<string> {
  return bcrypt.hash(password, saltSync(DEFAULT_COST));
}

/** `common.Password2Hash`, synchronous form for seed rows and repair jobs. */
export function password2HashSync(password: string): string {
  return bcrypt.hashSync(password, saltSync(DEFAULT_COST));
}

/** `bcrypt.CompareHashAndPassword` reduced to the boolean the original implementation's caller keeps. */
export async function validateBcryptPassword(password: string, hash: string): Promise<boolean> {
  if (Buffer.byteLength(password, 'utf8') > MAX_PASSWORD_BYTES) return false;
  try {
    return await bcrypt.compare(password, hash);
  } catch {
    // A malformed stored value is a failed login, the outcome the original implementation reaches when the
    // comparison returns an error.
    return false;
  }
}

/** `bcrypt.CompareHashAndPassword`, synchronous form. */
export function validateBcryptPasswordSync(password: string, hash: string): boolean {
  if (Buffer.byteLength(password, 'utf8') > MAX_PASSWORD_BYTES) return false;
  try {
    return bcrypt.compareSync(password, hash);
  } catch {
    return false;
  }
}

function saltSync(rounds: number): string {
  const salt = bcrypt.genSaltSync(rounds);
  return salt.startsWith('$2b$') ? `$2a$${salt.slice(4)}` : salt;
}
