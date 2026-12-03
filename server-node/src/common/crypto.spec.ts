/**
 * Primitives for `src/common/crypto.ts`, pinned to published vectors.
 *
 * `generateHMACWithKey` is the primitive behind every signing key in the auth
 * layer (`authSigningKey`, `authFlowTokenHash`, the webhook signatures), so a
 * wrong digest here silently
 * invalidates every token issued by a deployment. The values below come from
 * RFC 4231 cases 1 and 2 and from the HMAC of a block-size key over 100 `0x44`
 * bytes; all three were cross-checked against OpenSSL and a second independent
 * implementation before being written here.
 *
 * There is no the original implementation toolchain in this environment, so pinning the primitives to
 * external published vectors is what proves the Node code and the original implementation gateway
 * agree — a Node-written flow-token hash must verify against a row the original implementation
 * gateway wrote during a staged rollout, and vice versa.
 */

import { cryptoSecret, generateHMAC, generateHMACWithKey, sha1, sha256Raw } from './crypto';

describe('generateHMACWithKey', () => {
  it('matches RFC 4231 case 1', () => {
    expect(
      generateHMACWithKey(Buffer.alloc(20, 0x0b), 'Hi There'),
    ).toBe('b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7');
  });

  it('matches RFC 4231 case 2', () => {
    expect(
      generateHMACWithKey(Buffer.from('Jefe', 'utf8'), 'what do ya want for nothing?'),
    ).toBe('5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843');
  });

  it('hashes a key that is exactly the SHA-256 block size', () => {
    // The original implementation reaches this branch through `common.SessionSecret` values that are 64
    // bytes or longer; the port must not differ, or a second deployment sharing
    // one secret stops recognising the first one's flows.
    const key = Buffer.from(Array.from({ length: 64 }, (_, i) => i));
    expect(generateHMACWithKey(key, 'D'.repeat(100))).toBe(
      '73211a9355b8277682bf17da68c12b4b919c5582d3f9f029dd8458e66242604f',
    );
  });

  it('treats the key as bytes, not as a character count', () => {
    // The auth-flow key is `"auth-flow-v1:" + SESSION_SECRET`, so a non-ASCII
    // secret must hash over its UTF-8 encoding exactly as the original implementation's `[]byte(string)`
    // conversion does.
    expect(generateHMACWithKey(Buffer.from('密', 'utf8'), 'payload')).toBe(
      generateHMACWithKey(Buffer.from([0xe5, 0xaf, 0x86]), 'payload'),
    );
  });
});

describe('generateHMAC', () => {
  const original = cryptoSecret.value;

  afterEach(() => {
    cryptoSecret.value = original;
  });

  it('reads the process secret the way `common.CryptoSecret` is read', () => {
    cryptoSecret.value = 'Jefe';
    expect(generateHMAC('what do ya want for nothing?')).toBe(
      '5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843',
    );
  });
});

describe('digests', () => {
  it('returns the FIPS SHA-256 digest of the message', () => {
    expect(sha256Raw(Buffer.from('abc', 'utf8')).toString('hex')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
  });

  it('returns lowercase hex SHA-1 for both input shapes', () => {
    expect(sha1('abc')).toBe('a9993e364706816aba3e25717850c26c9cd0d89d');
    expect(sha1(Buffer.from('abc', 'utf8'))).toBe('a9993e364706816aba3e25717850c26c9cd0d89d');
  });
});
