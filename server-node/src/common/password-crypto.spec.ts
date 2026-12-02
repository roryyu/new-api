/**
 * Login password encryption regressions for `password-crypto.ts`.
 *
 * The envelopes are built here the way the browser and
 * `TestSecurityAccountEncryptedLongPasswordLogin`
 * (`controller/security_account_test.go:544`) build them upstream: RSA-OAEP with
 * SHA-256, the `password-v2` label on the wrapped key, AES-256-GCM with
 * `password-v2:<keyID>` as additional authenticated data, and the four segments
 * joined with `.` after padded standard base64. Round-tripping those proves the
 * Node gateway decrypts what a Go-fronted client already sends.
 *
 * The rejection cases are the bypass attempts this layer has to close: a stale or
 * foreign key id, a downgraded or truncated envelope, a tampered tag, and a
 * non-canonical base64 segment.
 */

import {
  constants,
  createCipheriv,
  createPublicKey,
  generateKeyPairSync,
  publicEncrypt,
  randomBytes,
} from 'node:crypto';

import {
  PasswordEncryptionError,
  decryptPassword,
  generatePasswordEncryptionPrivateKey,
  loadPasswordEncryptionPrivateKey,
  passwordEncryptionPublicKey,
} from './password-crypto';

/** A 2048-bit key, so the suite does not pay for a fresh generation per case. */
const KEY_PEM = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
}).privateKey;

function oaep(plaintext: Buffer, label?: string): Buffer {
  const { publicKeyPem, keyId } = encryptAgainst();
  return publicEncrypt(
    {
      key: createPublicKey(publicKeyPem),
      padding: constants.RSA_PKCS1_OAEP_PADDING,
      oaepHash: 'sha256',
      ...(label === undefined ? {} : { oaepLabel: label }),
    },
    plaintext,
  );
}

/** The active key, as the client sees it. */
function encryptAgainst(): { publicKeyPem: string; keyId: string } {
  const { keyId, publicKeyPem } = passwordEncryptionPublicKey();
  return { publicKeyPem, keyId };
}

beforeEach(() => {
  loadPasswordEncryptionPrivateKey(KEY_PEM);
});

/** The v2 envelope, segment for segment as `EncryptPasswordV2` builds it. */
function v2Envelope(password: string): string {
  const { keyId } = encryptAgainst();
  const key = randomBytes(32);
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.from(`password-v2:${keyId}`, 'utf8'));
  const ciphertext = Buffer.concat([
    cipher.update(password, 'utf8'),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
  return [
    'v2',
    oaep(key, 'password-v2').toString('base64'),
    nonce.toString('base64'),
    ciphertext.toString('base64'),
  ].join('.');
}

it('generates a PKCS#8 key the loader accepts', () => {
  const pem = generatePasswordEncryptionPrivateKey();
  expect(pem).toMatch('-----BEGIN PRIVATE KEY-----');
  loadPasswordEncryptionPrivateKey(pem);
  const { keyId, publicKeyPem } = passwordEncryptionPublicKey();
  expect(keyId).toMatch(/^[0-9a-f]{32}$/);
  expect(publicKeyPem).toMatch('-----BEGIN PUBLIC KEY-----');
});

it('decrypts the v1 RSA-OAEP payload the browser sends', () => {
  const { keyId } = encryptAgainst();
  const password = 'hunter2-plain-bcrypt-era';
  expect(decryptPassword(oaep(Buffer.from(password, 'utf8')).toString('base64'), keyId)).toBe(
    password,
  );
});

it('decrypts a v2 envelope holding a long Unicode password', () => {
  // 100 U+1F510 is 400 bytes: beyond v1's 245-byte ceiling, inside the 512 bound.
  const password = '\u{1F510}'.repeat(100);
  expect(decryptPassword(v2Envelope(password), encryptAgainst().keyId)).toBe(password);
});

it('rejects an envelope bound to a different server key', () => {
  const password = 'replay-attempt-password';
  const envelope = v2Envelope(password);
  loadPasswordEncryptionPrivateKey(
    generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    }).privateKey,
  );
  // The new key is active and its own id is presented, so only the AAD binding that
  // carries the original key id can stop this.
  expect(() => decryptPassword(envelope, encryptAgainst().keyId)).toThrow(
    PasswordEncryptionError,
  );
});

it('rejects a payload that does not carry the active key id', () => {
  const envelope = v2Envelope('some-other-password');
  const ciphertext = oaep(Buffer.from('aaaaaaaa', 'utf8')).toString('base64');
  for (const keyId of ['', '0'.repeat(32), envelope.slice(0, 0)]) {
    expect(() => decryptPassword(ciphertext, keyId)).toThrow(PasswordEncryptionError);
  }
});

it('rejects a tampered tag, a truncated envelope and a smuggled encoding', () => {
  const { keyId } = encryptAgainst();
  const envelope = v2Envelope('password-that-must-fail!');
  const [marker, wrapped, nonce, payload] = envelope.split('.');

  const flipped = Buffer.from(payload, 'base64');
  flipped[flipped.length - 1] ^= 0xff;
  const base64Alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const lastDataIndex = payload.indexOf('=') - 1;
  const nonCanonicalPayload = `${payload.slice(0, lastDataIndex)}${
    base64Alphabet[base64Alphabet.indexOf(payload[lastDataIndex]) | 1]
  }${payload.slice(lastDataIndex + 1)}`;
  expect(Buffer.from(nonCanonicalPayload, 'base64')).toEqual(Buffer.from(payload, 'base64'));
  expect(nonCanonicalPayload).not.toBe(payload);
  const mutations: [string, string][] = [
    // The GCM tag no longer opens the ciphertext.
    ['tampered tag', [marker, wrapped, nonce, flipped.toString('base64')].join('.')],
    // One segment short, so there is no tag to verify.
    ['truncated envelope', [marker, wrapped, nonce].join('.')],
    // The wrapped key is not a whole RSA block.
    ['short wrapped key', ['v2', wrapped.slice(0, 200), nonce, payload].join('.')],
    // A nonce that is not the 12 bytes AES-GCM requires.
    ['bad nonce', ['v2', wrapped, Buffer.alloc(8).toString('base64'), payload].join('.')],
    // Ciphertext with nothing but a tag: an empty password is not a login.
    ['empty plaintext', ['v2', wrapped, nonce, Buffer.alloc(16).toString('base64')].join('.')],
    // The same bytes re-encoded so the tail bits are no longer zero.
    ['non-canonical base64', [marker, wrapped, nonce, nonCanonicalPayload].join('.')],
    // A v2 envelope with a segment that is not base64 at all.
    ['invalid alphabet', ['v2', '!!!!', nonce, payload].join('.')],
    // Beyond the bound a 512-byte password plus fixed overhead can need.
    ['oversized envelope', `v2.${'A'.repeat(5000)}`],
  ];
  for (const [, value] of mutations) {
    expect(() => decryptPassword(value, keyId)).toThrow(PasswordEncryptionError);
  }
});

describe('key loading refuses material that would break clients silently', () => {
  it('rejects a PKCS#1 labelled key', () => {
    const pkcs1 = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    }).privateKey;
    expect(() => loadPasswordEncryptionPrivateKey(pkcs1)).toThrow(
      'password encryption key is not valid PKCS#8 PEM',
    );
  });

  it('rejects trailing content after the key', () => {
    expect(() => loadPasswordEncryptionPrivateKey(`${KEY_PEM}trailing`)).toThrow(
      'password encryption key is not valid PKCS#8 PEM',
    );
  });

  it('rejects a key below 2048 bits', () => {
    const weak = generateKeyPairSync('rsa', {
      modulusLength: 1024,
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    }).privateKey;
    expect(() => loadPasswordEncryptionPrivateKey(weak)).toThrow(
      'password encryption key must be at least 2048 bits',
    );
  });

  it('rejects a non-RSA key', () => {
    const ec = generateKeyPairSync('ec', {
      namedCurve: 'prime256v1',
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    }).privateKey;
    expect(() => loadPasswordEncryptionPrivateKey(ec)).toThrow(
      'password encryption key is not RSA',
    );
  });
});
