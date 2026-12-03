/**
 * Password-storage regressions for `bcrypt.ts`, `account-password.ts` and
 * `crypto.ts`.
 *
 * Published vectors pin the primitives: the Argon2id tag of RFC 9106 section 5.3
 * and the bcrypt digest published for `abc123xyz` at cost 12. Node's
 * `crypto.argon2` and `bcryptjs` must reproduce both byte for byte, because the original implementation's
 * `argon2.IDKey` and `bcrypt.CompareHashAndPassword` do.
 *
 * The case tables come from the original implementation's own
 * `TestSecurityAccountPasswordPolicyAndHashCompatibility`
 */

import { argon2Sync } from 'node:crypto';

import {
  AccountPasswordLengthError,
  PasswordLegacyLimitError,
  hashAccountPassword,
  validateArgon2AccountPassword,
  validateNewAccountPassword,
} from './account-password';
import {
  password2HashSync,
  validateBcryptPassword,
  validateBcryptPasswordSync,
} from './bcrypt';
import { validatePasswordAndHash, validatePasswordAndHashSync } from './crypto';

/** RFC 9106 section 5.3 inputs, verbatim from the published vector. */
function rfc9106Argon2idTag(): string {
  return argon2Sync('argon2id', {
    message: Buffer.alloc(32, 0x01),
    nonce: Buffer.alloc(16, 0x02),
    secret: Buffer.alloc(8, 0x03),
    associatedData: Buffer.alloc(12, 0x04),
    tagLength: 32,
    memory: 32,
    passes: 3,
    parallelism: 4,
  }).toString('hex');
}

it('reproduces the RFC 9106 5.3 Argon2id tag', () => {
  expect(rfc9106Argon2idTag()).toBe(
    '0d640df58d78766c08c037a34a8b53c9d01ef0452d75b65eb52520e96b01e659',
  );
});

it('reproduces the published bcrypt digest through the original implementation $2a$ prefix', () => {
  expect(
    validateBcryptPasswordSync(
      'abc123xyz',
      '$2a$12$R9h/cIPz0gi.URNNX3kh2OPST9/PgBkqquzi.Ss7KIUgO2t0jWMUW',
    ),
  ).toBe(true);
});

it('writes $2a$ account hashes at bcrypt cost 10 that verify', () => {
  const hash = password2HashSync('password123');
  expect(hash).toMatch(/^\$2a\$10\$[./A-Za-z0-9]{53}$/);
  expect(validateBcryptPasswordSync('password123', hash)).toBe(true);
  expect(validateBcryptPasswordSync('password124', hash)).toBe(false);
});

it('rejects bcrypt plaintext over 72 UTF-8 bytes instead of verifying a truncated prefix', async () => {
  const cases = [
    { stored: 'x'.repeat(72), presented: 'x'.repeat(72), valid: true },
    { stored: 'x'.repeat(72), presented: 'x'.repeat(73), valid: false },
    { stored: 'é'.repeat(36), presented: 'é'.repeat(36), valid: true },
    { stored: 'é'.repeat(36), presented: `${'é'.repeat(36)}a`, valid: false },
    { stored: '界'.repeat(24), presented: `${'界'.repeat(24)}suffix`, valid: false },
  ];
  for (const { stored, presented, valid } of cases) {
    const hash = password2HashSync(stored);
    expect(Buffer.byteLength(stored, 'utf8')).toBe(72);
    expect(validateBcryptPasswordSync(presented, hash)).toBe(valid);
    await expect(validateBcryptPassword(presented, hash)).resolves.toBe(valid);
    await expect(validatePasswordAndHash(presented, hash)).resolves.toBe(valid);
  }

  // The bcrypt limit does not become the account-password limit for Argon2id.
  const longPassword = '界🔒 '.repeat(40);
  const argonHash = await hashAccountPassword(longPassword);
  expect(Buffer.byteLength(longPassword, 'utf8')).toBeGreaterThan(72);
  await expect(validatePasswordAndHash(longPassword, argonHash)).resolves.toBe(true);
});

describe('account password policy', () => {
  // The table the original test asserts, copied verbatim.
  const cases: { name: string; password: string; valid: boolean }[] = [
    { name: 'common password accepted', password: 'password123', valid: true },
    { name: 'short', password: 'seven77', valid: false },
    { name: 'too long', password: '界'.repeat(129), valid: false },
    { name: 'long Unicode', password: '界🔒 '.repeat(40), valid: true },
    { name: 'whitespace preserved', password: '    phrase with whitespace    ', valid: true },
  ];

  it.each(cases)('$name', async ({ password, valid }) => {
    if (!valid) {
      expect(() => validateNewAccountPassword(password)).toThrow(AccountPasswordLengthError);
      await expect(hashAccountPassword(password)).rejects.toThrow(AccountPasswordLengthError);
      return;
    }
    const hash = await hashAccountPassword(password);
    expect(hash).toMatch(
      /^\$argon2id\$v=19\$m=19456,t=2,p=1\$[A-Za-z0-9+/]{22}\$[A-Za-z0-9+/]{43}$/,
    );
    expect(validatePasswordAndHashSync(password, hash)).toBe(true);
    expect(validatePasswordAndHashSync(`${password}x`, hash)).toBe(false);
  });
});

describe('argon2id reader strictness', () => {
  const salt = Buffer.from(Array.from({ length: 16 }, (_, i) => i))
    .toString('base64')
    .replace(/=+$/, '');
  const key = 'A'.repeat(43);

  it('accepts only the version, parameters and encodings this application writes', () => {
    // The original implementation rejects the first three in The rest are the
    // cheaper-work and smuggled-encoding shapes a tampered row could try: a stored
    // value must never choose its own cost parameters.
    for (const invalid of [
      '$argon2id$',
      '$argon2id$v=19$m=4294967295,t=2,p=1$bad$bad',
      '$argon2id$v=19$m=19456,t=2,p=1$bad$bad',
      `$argon2id$v=19$m=65536,t=2,p=1$${salt}$${key}`,
      `$argon2id$v=19$m=19456,t=2,p=2$${salt}$${key}`,
      `$argon2id$v=19$m=19456,t=3,p=1$${salt}$${key}`,
      `$argon2i$v=19$m=19456,t=2,p=1$${salt}$${key}`,
      `$argon2id$v=16$m=19456,t=2,p=1$${salt}$${key}`,
      `$argon2id$v=19$m=19456,t=2,p=1$${salt}=$${key}`,
      `$argon2id$v=19$m=19456,t=2,p=1$${salt}$${key}-`,
      `$argon2id$v=19$m=19456,t=2,p=1$${salt.slice(0, 21)}$${key}`,
    ]) {
      expect(validatePasswordAndHashSync('example-password', invalid)).toBe(false);
    }
  });

  it('recomputes the stored key with the parameters the original implementation writes', async () => {
    // Pins writer and reader to m=19456,t=2,p=1, a 16-byte salt, a 32-byte key and
    // RawStd base64: the key is recomputed here from the salt inside the string the
    // writer produced, using the primitive directly.
    const password = 'correct horse battery staple';
    const hash = await hashAccountPassword(password);
    const [, , , parameters, storedSalt, storedKey] = hash.split('$');
    expect(parameters).toBe('m=19456,t=2,p=1');
    const recomputed = argon2Sync('argon2id', {
      message: Buffer.from(password, 'utf8'),
      nonce: Buffer.from(storedSalt, 'base64'),
      tagLength: 32,
      memory: 19456,
      passes: 2,
      parallelism: 1,
    })
      .toString('base64')
      .replace(/=+$/, '');
    expect(recomputed).toBe(storedKey);
    expect(validateArgon2AccountPassword(password, hash)).toBe(true);
  });
});

it('keeps authenticating historical bcrypt passwords below the new policy', () => {
  const legacy = password2HashSync('123456');
  expect(validatePasswordAndHashSync('123456', legacy)).toBe(true);
  expect(validatePasswordAndHashSync('12345', legacy)).toBe(false);
});

describe('ACCOUNT_PASSWORD_HASH_ALGORITHM', () => {
  const original = process.env.ACCOUNT_PASSWORD_HASH_ALGORITHM;

  afterEach(() => {
    if (original === undefined) delete process.env.ACCOUNT_PASSWORD_HASH_ALGORITHM;
    else process.env.ACCOUNT_PASSWORD_HASH_ALGORITHM = original;
  });

  it('writes bcrypt only while the rollout switch says so, refusing over-length', async () => {
    process.env.ACCOUNT_PASSWORD_HASH_ALGORITHM = 'bcrypt';
    expect(await hashAccountPassword('password123')).toMatch(/^\$2a\$10\$/);
    // bcrypt's schedule stops at 72 bytes, so 73 is refused, not truncated.
    await expect(hashAccountPassword('x'.repeat(73))).rejects.toThrow(PasswordLegacyLimitError);
  });

  it('fails rather than falling back on an unsupported value', async () => {
    process.env.ACCOUNT_PASSWORD_HASH_ALGORITHM = 'scrypt';
    await expect(hashAccountPassword('password123')).rejects.toThrow(
      'Unsupported account password hashing configuration.',
    );
  });

  it('is read per call, so an operator can flip it without a restart', async () => {
    process.env.ACCOUNT_PASSWORD_HASH_ALGORITHM = 'bcrypt';
    expect(await hashAccountPassword('password123')).toMatch(/^\$2a\$/);
    delete process.env.ACCOUNT_PASSWORD_HASH_ALGORITHM;
    expect(await hashAccountPassword('password123')).toMatch(/^\$argon2id\$/);
  });
});
