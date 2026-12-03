/**
 * The browser-login password encryption state, ported from
 *
 * When `PASSWORD_LOGIN_ENCRYPTION_ENABLED` is on, the client encrypts the password
 * before it leaves the browser, so the plaintext never crosses the wire, never
 * lands in an access log, and never reaches a relay. Two envelope formats share one
 * verifier:
 *
 * - v1: base64 RSA-OAEP(SHA-256) of the password itself, limited by a 2048-bit key
 *   to 245 bytes, which a long multi-byte password exceeds.
 * - v2: `v2.<wrappedKey>.<nonce>.<ciphertext>` — a fresh AES-256 key wrapped with
 *   RSA-OAEP under the `password-v2` label and the password under AES-256-GCM with
 *   `password-v2:<keyID>` as additional authenticated data. That AAD is what stops
 *   a ciphertext from being replayed against a different server key.
 *
 * Every malformed input, wrong key id, failed unwrap and failed tag check returns
 * the same public error, so a caller cannot probe which stage rejected it.
 */

import {
  constants,
  createDecipheriv,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  privateDecrypt,
  sign,
  verify,
  type KeyObject,
} from 'node:crypto';

import { MAX_ACCOUNT_PASSWORD_LENGTH } from './account-password';
import { sha256Raw } from './crypto';

/** `common.passwordEncryptionKeyBits`. */
const KEY_BITS = 2048;

/** `common.ErrPasswordEncryptionInvalid` — the one public failure of this module. */
export class PasswordEncryptionError extends Error {
  constructor() {
    super('password encryption payload is invalid');
    this.name = 'PasswordEncryptionError';
  }
}

/** `common.passwordEncryptionState`. */
const state: {
  privateKey: ReturnType<typeof createPrivateKey> | null;
  publicKeyPem: string;
  keyId: string;
} = { privateKey: null, publicKeyPem: '', keyId: '' };

/**
 * `common.GeneratePasswordEncryptionPrivateKey`: a PKCS#8 PEM RSA-2048 key. The
 * caller persists it; `model.LoginEncryptionKey` owns the storage side.
 */
export function generatePasswordEncryptionPrivateKey(): string {
  return generateKeyPairSync('rsa', {
    modulusLength: KEY_BITS,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  }).privateKey;
}

/** A PKCS#8 private key PEM, with only whitespace allowed around it. */
const PKCS8_PEM = /^[\t ]*\r?\n?-----BEGIN PRIVATE KEY-----[\s\S]*?-----END PRIVATE KEY-----[\t ]*\r?\n?$/;

/**
 * `common.LoadPasswordEncryptionPrivateKey`: a persisted key is validated before it
 * replaces the one request handlers read, so a corrupt row cannot take a working
 * gateway down. The label must be exactly `PRIVATE KEY` and only whitespace may
 * follow it, which is what the original implementation's `pem.Decode` plus its `rest` check require.
 */
export function loadPasswordEncryptionPrivateKey(privateKeyPem: string): void {
  if (!PKCS8_PEM.test(privateKeyPem)) {
    throw new Error('password encryption key is not valid PKCS#8 PEM');
  }
  let privateKey: ReturnType<typeof createPrivateKey>;
  try {
    privateKey = createPrivateKey({ key: privateKeyPem, format: 'pem' });
  } catch (error) {
    throw new Error(`parse password encryption key: ${(error as Error).message}`);
  }
  if (privateKey.asymmetricKeyType !== 'rsa') {
    throw new Error('password encryption key is not RSA');
  }
  const modulusLength = privateKey.asymmetricKeyDetails?.modulusLength ?? 0;
  if (modulusLength < KEY_BITS) {
    throw new Error(`password encryption key must be at least ${KEY_BITS} bits`);
  }
  assertKeyPairUsable(privateKey);
  // A private KeyObject exports only PKCS#1/PKCS#8, so the public half comes from
  // its `publicKey`, which is what `x509.MarshalPKIXPublicKey` hands the original implementation back.
  const publicKey = createPublicKey(privateKey);
  const publicDer = publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
  state.privateKey = privateKey;
  state.publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }) as string;
  // keyID is the hex of the first 16 bytes of SHA-256 over the SPKI DER, so a
  // client can name the key it encrypted under and a swap is detectable.
  state.keyId = sha256Raw(publicDer).subarray(0, 16).toString('hex');
}

/**
 * `common.PasswordEncryptionPublicKey`: the active key id and SPKI PEM handed to
 * the browser. Both are empty until a key is loaded, which is how the client
 * learns that password encryption is not available.
 */
export function passwordEncryptionPublicKey(): { keyId: string; publicKeyPem: string } {
  return { keyId: state.keyId, publicKeyPem: state.publicKeyPem };
}

/** `common.DecryptPassword`: RSA-OAEP ciphertext (v1) or a v2 envelope. */
export function decryptPassword(ciphertextBase64: string, keyId: string): string {
  const privateKey = state.privateKey;
  if (privateKey === null || keyId === '' || keyId !== state.keyId) {
    throw new PasswordEncryptionError();
  }
  const keySize = (privateKey.asymmetricKeyDetails?.modulusLength ?? 0) / 8;
  if (ciphertextBase64.startsWith('v2.')) return decryptV2(privateKey, keySize, keyId, ciphertextBase64);
  const ciphertext = decodeStdBase64(ciphertextBase64, false);
  if (ciphertext === null || ciphertext.length !== keySize) throw new PasswordEncryptionError();
  // v1 carries the password itself, so the label is absent, as in the original implementation's nil.
  const plaintext = oaepDecrypt(privateKey, ciphertext);
  if (plaintext === null || plaintext.length === 0) throw new PasswordEncryptionError();
  return plaintext.toString('utf8');
}

function decryptV2(privateKey: KeyObject, keySize: number, keyId: string, envelope: string): string {
  // The envelope is four base64 segments, so the bound is what a 512-byte password
  // plus fixed overhead needs; anything larger is a crafted payload.
  if (envelope.length > 4096) throw new PasswordEncryptionError();
  const parts = envelope.split('.');
  if (parts.length !== 4) throw new PasswordEncryptionError();
  const wrappedKey = decodeStdBase64(parts[1], true);
  if (wrappedKey === null || wrappedKey.length !== keySize) throw new PasswordEncryptionError();
  const nonce = decodeStdBase64(parts[2], true);
  if (nonce === null || nonce.length !== 12) throw new PasswordEncryptionError();
  const ciphertext = decodeStdBase64(parts[3], true);
  // GCM's 16-byte tag is always present, and an empty password is not a login.
  const maxPlaintext = MAX_ACCOUNT_PASSWORD_LENGTH * 4;
  if (ciphertext === null || ciphertext.length <= 16 || ciphertext.length > maxPlaintext + 16) {
    throw new PasswordEncryptionError();
  }
  const key = oaepDecrypt(privateKey, wrappedKey, 'password-v2');
  if (key === null || key.length !== 32) throw new PasswordEncryptionError();
  const decipher = createDecipheriv('aes-256-gcm', key, nonce);
  // The key id inside the AAD is what binds this envelope to one server key.
  decipher.setAAD(Buffer.from(`password-v2:${keyId}`, 'utf8'));
  decipher.setAuthTag(ciphertext.subarray(ciphertext.length - 16));
  let plaintext: Buffer;
  try {
    plaintext = Buffer.concat([decipher.update(ciphertext.subarray(0, ciphertext.length - 16)), decipher.final()]);
  } catch {
    throw new PasswordEncryptionError();
  }
  return plaintext.toString('utf8');
}

/** `rsa.DecryptOAEP(sha256.New(), ...)` reduced to a null on any failure. */
function oaepDecrypt(privateKey: KeyObject, ciphertext: Buffer, label?: string): Buffer | null {
  try {
    return privateDecrypt(
      {
        key: privateKey,
        padding: constants.RSA_PKCS1_OAEP_PADDING,
        oaepHash: 'sha256',
        ...(label === undefined ? {} : { oaepLabel: label }),
      },
      ciphertext,
    );
  } catch {
    return null;
  }
}

/**
 * `base64.StdEncoding` with and without `.Strict()`. Both reject characters
 * outside the alphabet and a length that is not a whole group; only strict mode
 * also rejects a tail whose unused bits are set, which is the check the v2
 * envelope needs so a caller cannot smuggle a variant encoding of the same bytes.
 */
function decodeStdBase64(value: string, strict: boolean): Buffer | null {
  if (value.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) return null;
  const decoded = Buffer.from(value, 'base64');
  if (strict && decoded.toString('base64') !== value) return null;
  return decoded;
}

/**
 * The equivalent of the original implementation's `privateKey.Validate`: a key that cannot complete a
 * signature round trip must not be published under a key id, because clients would
 * encrypt toward a key whose private half is broken.
 */
function assertKeyPairUsable(privateKey: KeyObject): void {
  const probe = Buffer.from('password encryption key check');
  try {
    const signature = sign('sha256', probe, privateKey);
    if (!verify('sha256', probe, createPublicKey(privateKey), signature)) {
      throw new Error('signature round trip failed');
    }
  } catch (error) {
    throw new Error(`validate password encryption key: ${(error as Error).message}`);
  }
}
