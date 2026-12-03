/**
 * `src/service/auth-token.ts` against its original specification.
 *
 * Two directions are checked, because a staged rollout has both:
 *
 * - A token assembled the way `go-jwt` v5.3.0 assembles one — the HMAC-derived
 *   key, the `ClaimStrings` array audience, the second-granularity numeric
 *   claims — must verify here. That direction is proven by building the compact
 *   serialization with raw `node:crypto`, without touching this port's own
 *   signing code, so a shared bug cannot certify itself.
 * - A token this port issues must carry exactly the claims the original parser reads, in
 *   the shapes it requires, and nothing else. Role, status and group are
 *   asserted absent on purpose: they belong to the session row, so revoking one
 *   takes effect immediately instead of waiting out a token's lifetime.
 *
 * The refusal cases are the ones the OWASP session guidance names as the attack
 * surface of a short-lived bearer token: signature and `alg` substitution, a
 * foreign issuer or audience, a missing lifetime claim, a future `iat`, an
 * expired token, and a proof presented as an access token. The classification
 * cases cover the failure mode `ParseDashboardAccessToken` exists for — an
 * invalid internal token must never be re-read as a relay credential.
 *
 * Proof cases run against a real SQLite database, because a proof is only
 * single-use if the `auth_flows` row says so.
 */

import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { execFileSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { loadEnv } from '../src/config/env';
import { DatabaseService } from '../src/db/database';
import { sessionSecret } from '../src/common/session-secret';
import {
  AUTH_FLOW_PURPOSE_SECURITY_PROOF,
  AuthFlowConsumedError,
  type AuthSessionIdentity,
  authFlowTokenHash,
  consumeAuthFlow,
  getAuthFlow,
} from '../src/model/auth-flow';
import {
  ACCESS_TOKEN_TTL_MS,
  AuthTokenExpiredError,
  AuthTokenInvalidError,
  ProofContextError,
  ProofScopeError,
  SECURITY_PROOF_TTL_MS,
  type VerificationBinding,
  issueAccessToken,
  issueSecurityProof,
  parseAccessToken,
  parseDashboardAccessToken,
  verifySecurityProof,
} from '../src/service/auth-token';

const root = path.resolve(__dirname, '..');
const SECRET = 'e2e-auth-token-secret';

const identity: AuthSessionIdentity = {
  userId: 42,
  sessionId: 'sess-42',
  userAuthVersion: 3,
  sessionVersion: 7,
};

const binding: VerificationBinding = {
  scope: 'account.security.reauthenticate',
  contextHash: 'a'.repeat(64),
};

/** The claims the original gateway puts in a token, at a chosen second, for a chosen purpose. */
function goClaims(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const issuedAt = Math.floor(Date.now() / 1000);
  return {
    token_use: 'access',
    sid: identity.sessionId,
    uv: identity.userAuthVersion,
    sv: identity.sessionVersion,
    iss: 'new-api',
    sub: String(identity.userId),
    aud: ['new-api-dashboard'],
    exp: issuedAt + Math.floor(ACCESS_TOKEN_TTL_MS / 1000),
    iat: issuedAt,
    nbf: issuedAt - 5,
    jti: '2b1f9c2c-2f1a-4d8e-9b3f-6d8f9a0b1c2d',
    ...overrides,
  };
}

/**
 * The signing key derivation, computed here from the
 * secret with `hmac.New(sha256.New, SessionSecret)` semantics: raw digest bytes,
 * not their hex spelling.
 */
function goSigningKey(purpose: string, secret = SECRET): Buffer {
  return createHmac('sha256', Buffer.from(secret, 'utf8'))
    .update(`new-api/auth/${purpose}/v1`)
    .digest();
}

/** The compact serialization `go-jwt` writes: base64url header, payload, MAC. */
function goToken(claims: Record<string, unknown>, purpose = 'access', secret = SECRET): string {
  const header = Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'HS256' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
  const signature = createHmac('sha256', goSigningKey(purpose, secret))
    .update(`${header}.${payload}`)
    .digest('base64url');
  return `${header}.${payload}.${signature}`;
}

/** The digest behind each JWA HMAC name. */
const DIGEST_BY_ALG: Record<string, string> = { HS384: 'sha384', HS512: 'sha512' };

/** Split a compact JWT and read both JSON parts, the way the gateway must. */
function decode(token: string): { header: Record<string, unknown>; claims: Record<string, unknown> } {
  const [header, payload] = token.split('.');
  return {
    header: JSON.parse(Buffer.from(header, 'base64url').toString('utf8')),
    claims: JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')),
  };
}

let directory = '';
let service: DatabaseService | null = null;

beforeAll(async () => {
  process.env.SESSION_SECRET = SECRET;
  process.env.SQL_DSN = '';
  process.env.LOG_SQL_DSN = '';
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'na-auth-token-'));
  const sqlitePath = path.join(directory, 'one-api.db');
  process.env.SQLITE_PATH = sqlitePath;
  execFileSync(
    process.execPath,
    [path.join(root, 'scripts', 'prisma-multi-dialect.mjs'), 'push', 'sqlite', 'main'],
    { cwd: root, env: { ...process.env, SQL_DSN: '', SQLITE_PATH: sqlitePath }, stdio: 'pipe' },
  );
  service = new DatabaseService(loadEnv());
  await service.onModuleInit();
  // `loadEnv()` is the port's `common.InitEnv`, so this is the same publication
  // a deployment performs at startup rather than a test-only assignment.
  expect(sessionSecret.value).toBe(SECRET);
}, 180_000);

afterAll(async () => {
  await service?.onModuleDestroy();
  fs.rmSync(directory, { recursive: true, force: true });
});

function database(): NonNullable<typeof service>['main'] {
  if (!service) throw new Error('the SQLite database never opened');
  return service.main;
}

describe('the dashboard access token', () => {
  it('carries the claims the original reads and nothing the session row owns', async () => {
    const { token, expiresAt } = await issueAccessToken(identity);
    const { header, claims } = decode(token);
    expect(header).toEqual({ alg: 'HS256', typ: 'JWT' });
    expect(claims).toMatchObject({
      token_use: 'access',
      sid: identity.sessionId,
      uv: identity.userAuthVersion,
      sv: identity.sessionVersion,
      iss: 'new-api',
      sub: '42',
      // `jwt.ClaimStrings` marshals as an array even for one audience.
      aud: ['new-api-dashboard'],
    });
    expect(typeof claims.exp).toBe('number');
    expect(claims.exp).toBe(expiresAt);
    expect((claims.exp as number) - (claims.iat as number)).toBe(ACCESS_TOKEN_TTL_MS / 1000);
    // The gateway writes `NotBefore` five seconds behind `IssuedAt` for clock skew.
    expect((claims.iat as number) - (claims.nbf as number)).toBe(5);
    expect(claims.jti).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    // Privilege lives in the row, never in the token.
    for (const forbidden of ['role', 'status', 'group', 'team', 'permission']) {
      expect(claims[forbidden]).toBeUndefined();
    }
  });

  it('reads a token assembled the way go-jwt assembles one', async () => {
    await expect(parseAccessToken(goToken(goClaims()))).resolves.toEqual(identity);
    // `ClaimStrings` marshals as an array, but its unmarshal also accepts the
    // single-string form RFC 7519 allows, so the port must not be stricter than
    // the gateway it replaces.
    await expect(parseAccessToken(goToken(goClaims({ aud: 'new-api-dashboard' })))).resolves.toEqual(
      identity,
    );
  });

  it('round-trips its own token through the same identity', async () => {
    const { token } = await issueAccessToken(identity);
    await expect(parseAccessToken(token)).resolves.toEqual(identity);
  });

  it('refuses an altered payload, an altered signature, and another secret', async () => {
    const token = goToken(goClaims());
    const [header, payload, signature] = token.split('.');
    const tamperedPayload = Buffer.from(
      JSON.stringify({ ...goClaims(), sid: 'sess-other' }),
    ).toString('base64url');
    await expect(parseAccessToken(`${header}.${tamperedPayload}.${signature}`)).rejects.toBeInstanceOf(
      AuthTokenInvalidError,
    );
    await expect(
      parseAccessToken(`${header}.${payload}.${signature.slice(0, -2)}AA`),
    ).rejects.toBeInstanceOf(AuthTokenInvalidError);
    // A deployment that reused someone else's secret is not this deployment.
    await expect(
      parseAccessToken(goToken(goClaims(), 'access', 'another-deployment-secret')),
    ).rejects.toBeInstanceOf(AuthTokenInvalidError);
  });

  it('refuses an unsigned token and a token that swapped its algorithm', async () => {
    // The JWA name is not the OpenSSL digest name; the forged token has to be built with the latter.
    const claims = Buffer.from(JSON.stringify(goClaims())).toString('base64url');
    const none = `${Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'none' })).toString('base64url')}.${claims}.`;
    await expect(parseAccessToken(none)).rejects.toBeInstanceOf(AuthTokenInvalidError);
    for (const alg of ['HS384', 'HS512']) {
      const header = Buffer.from(JSON.stringify({ typ: 'JWT', alg })).toString('base64url');
      const signature = createHmac(DIGEST_BY_ALG[alg], goSigningKey('access'))
        .update(`${header}.${claims}`)
        .digest('base64url');
      await expect(parseAccessToken(`${header}.${claims}.${signature}`)).rejects.toBeInstanceOf(
        AuthTokenInvalidError,
      );
    }
  });

  it('refuses a foreign issuer, a foreign audience, and a foreign token use', async () => {
    for (const overrides of [
      { iss: 'other-issuer' },
      { aud: ['other-audience'] },
      { token_use: 'refresh' },
      { token_use: undefined },
    ]) {
      const claims = goClaims(overrides);
      await expect(
        parseAccessToken(goToken({ ...claims, ...overrides })),
      ).rejects.toBeInstanceOf(AuthTokenInvalidError);
    }
  });

  it('requires every claim the original requires', async () => {
    for (const missing of ['exp', 'iat', 'nbf', 'jti', 'sid', 'uv', 'sv', 'sub']) {
      const claims = goClaims();
      delete claims[missing];
      await expect(parseAccessToken(goToken(claims))).rejects.toBeInstanceOf(AuthTokenInvalidError);
    }
  });

  it('reports an expired token as expired rather than merely invalid', async () => {
    const issuedAt = Math.floor(Date.now() / 1000);
    const expired = goToken(goClaims({ iat: issuedAt - 600, nbf: issuedAt - 605, exp: issuedAt - 100 }));
    await expect(parseAccessToken(expired)).rejects.toBeInstanceOf(AuthTokenExpiredError);
    // The five-second leeway is honoured: one second past `exp` still reads.
    const justExpired = goToken(goClaims({ exp: issuedAt - 1, nbf: issuedAt - 5 }));
    await expect(parseAccessToken(justExpired)).resolves.toEqual(identity);
  });

  it('refuses a token stamped in the future beyond the leeway', async () => {
    const issuedAt = Math.floor(Date.now() / 1000);
    await expect(
      parseAccessToken(goToken(goClaims({ iat: issuedAt + 600, nbf: issuedAt + 595 }))),
    ).rejects.toBeInstanceOf(AuthTokenInvalidError);
    await expect(
      parseAccessToken(goToken(goClaims({ iat: issuedAt + 4, nbf: issuedAt - 1 }))),
    ).resolves.toEqual(identity);
  });

  it('refuses an identity the token cannot describe', async () => {
    for (const broken of [
      { userId: 0 },
      { userId: -1 },
      { sessionId: '' },
      { userAuthVersion: 0 },
      { sessionVersion: 0 },
    ]) {
      const candidate = { ...identity, ...broken };
      await expect(issueAccessToken(candidate)).rejects.toBeInstanceOf(AuthTokenInvalidError);
    }
    // `sub` that is not a positive decimal integer is the same refusal.
    await expect(parseAccessToken(goToken(goClaims({ sub: '0' })))).rejects.toBeInstanceOf(
      AuthTokenInvalidError,
    );
    await expect(parseAccessToken(goToken(goClaims({ sub: '42x' })))).rejects.toBeInstanceOf(
      AuthTokenInvalidError,
    );
  });
});

describe('classifying a dashboard credential', () => {
  it('reports a valid dashboard token as internal', async () => {
    const { token } = await issueAccessToken(identity);
    await expect(parseDashboardAccessToken(token)).resolves.toEqual({
      identity,
      internal: true,
      error: null,
    });
  });

  it('keeps an invalid dashboard token internal instead of releasing it', async () => {
    // The claims say it is ours before the signature is even looked at, which is
    // what stops an expired or forged dashboard JWT from being tried as a
    // personal access token or a relay key.
    for (const token of [
      goToken(goClaims({ exp: Math.floor(Date.now() / 1000) - 600 })),
      goToken(goClaims(), 'access', 'someone-elses-secret'),
      goToken(goClaims({ token_use: 'security_proof', scopes: [binding.scope] })),
    ]) {
      const outcome = await parseDashboardAccessToken(token);
      expect(outcome.internal).toBe(true);
      expect(outcome.identity).toBeNull();
      expect(outcome.error).toBeInstanceOf(Error);
    }
  });

  it('leaves a credential that is not ours to the path that reads it', async () => {
    for (const foreign of [
      '',
      '   ',
      'nap_0123456789abcdef0123456789abcdef',
      'sk-0123456789abcdef',
      'not.a.jwt',
      goToken(goClaims({ iss: 'other' })),
      goToken(goClaims({ aud: ['other'] })),
      goToken(goClaims({ token_use: 'refresh' })),
    ]) {
      await expect(parseDashboardAccessToken(foreign)).resolves.toEqual({
        identity: null,
        internal: false,
        error: null,
      });
    }
  });
});

describe('the security proof', () => {
  it('records the flow row and returns its token as the proof id', async () => {
    const db = database();
    const { token, expiresAt } = await issueSecurityProof(db, identity, 'totp', binding);
    const claims = decode(token).claims;
    expect(claims).toMatchObject({
      token_use: 'security_proof',
      method: 'totp',
      scopes: [binding.scope],
      context_hash: binding.contextHash,
      sid: identity.sessionId,
      uv: identity.userAuthVersion,
      sv: identity.sessionVersion,
    });
    expect(claims.exp).toBe(expiresAt);
    // The row is the server's record of the proof; the token carries its id.
    const proofId = String(claims.jti);
    const row = await db.authFlow.findFirst({ where: { token_hash: authFlowTokenHash(proofId) } });
    expect(row).not.toBeNull();
    expect(row?.purpose).toBe(AUTH_FLOW_PURPOSE_SECURITY_PROOF);
    expect(row?.user_id).toBe(identity.userId);
    expect(row?.session_id).toBe(identity.sessionId);
    expect(row?.consumed_at).toBeNull();
    expect(row?.expires_at.getTime()).toBe(expiresAt * 1000);
    // A whole second, so the row and the claim never disagree about the deadline.
    expect(expiresAt * 1000 - Date.now()).toBeLessThanOrEqual(SECURITY_PROOF_TTL_MS);
    await expect(
      db.authFlow.count({ where: { token_hash: authFlowTokenHash(token) } }),
    ).resolves.toBe(0);
  });

  it('is spent exactly once, by the flow row', async () => {
    const db = database();
    const { token } = await issueSecurityProof(db, identity, 'passkey', binding);
    const proofId = String(decode(token).claims.jti);
    const match = {
      purpose: AUTH_FLOW_PURPOSE_SECURITY_PROOF,
      userId: identity.userId,
      sessionId: identity.sessionId,
    };
    await getAuthFlow(db, proofId, match);
    await consumeAuthFlow(db, proofId, match);
    await expect(consumeAuthFlow(db, proofId, match)).rejects.toBeInstanceOf(AuthFlowConsumedError);
    // The JWT is stateless and still verifies: single use is the row's job, which
    // is why `ConsumeOperationProof` consumes before the caller acts and never
    // restores the proof when that action fails.
    await expect(verifySecurityProof(token, identity, binding)).resolves.toMatchObject({
      jti: proofId,
    });
  });

  it('verifies only for the operation, session and context it was minted for', async () => {
    const db = database();
    const { token } = await issueSecurityProof(db, identity, 'password', binding);
    await expect(verifySecurityProof(token, identity, binding)).resolves.toMatchObject({
      method: 'password',
      scopes: [binding.scope],
    });
    // The method is the caller's comparison, carried in the claims it reads.
    const claims = await verifySecurityProof(token, identity, binding);
    expect(claims.method).toBe('password');

    for (const other of [
      { binding: { ...binding, scope: 'account.email.change' }, error: ProofScopeError },
      { binding: { ...binding, scope: '' }, error: ProofScopeError },
      { binding: { ...binding, contextHash: 'b'.repeat(64) }, error: ProofContextError },
      { binding: { ...binding, contextHash: 'b'.repeat(32) }, error: ProofContextError },
      { binding: { ...binding, contextHash: '' }, error: ProofContextError },
    ]) {
      await expect(
        verifySecurityProof(token, identity, other.binding),
      ).rejects.toBeInstanceOf(other.error);
    }
    // A proof that carries no context is refused before any comparison, so it
    // cannot satisfy a caller whose binding is also empty.
    const contextless = goToken(
      goClaims({
        token_use: 'security_proof',
        method: 'password',
        scopes: [binding.scope],
        context_hash: '',
      }),
      'security_proof',
    );
    await expect(
      verifySecurityProof(contextless, identity, { ...binding, contextHash: '' }),
    ).rejects.toBeInstanceOf(AuthTokenInvalidError);
    for (const otherIdentity of [
      { ...identity, userId: 43 },
      { ...identity, sessionId: 'sess-other' },
      { ...identity, userAuthVersion: 4 },
      { ...identity, sessionVersion: 8 },
    ]) {
      await expect(verifySecurityProof(token, otherIdentity, binding)).rejects.toBeInstanceOf(
        AuthTokenInvalidError,
      );
    }
    // A scope list with more than one entry is not this proof's scope either.
    const widened = goToken(
      goClaims({
        token_use: 'security_proof',
        method: 'password',
        scopes: [binding.scope, 'account.password.change'],
        context_hash: binding.contextHash,
      }),
      'security_proof',
    );
    await expect(verifySecurityProof(widened, identity, binding)).rejects.toBeInstanceOf(
      ProofScopeError,
    );
  });

  it('refuses a proof presented as an access token and the reverse', async () => {
    const db = database();
    const { token: proof } = await issueSecurityProof(db, identity, 'totp', binding);
    await expect(parseAccessToken(proof)).rejects.toBeInstanceOf(AuthTokenInvalidError);
    const { token: access } = await issueAccessToken(identity);
    await expect(verifySecurityProof(access, identity, binding)).rejects.toBeInstanceOf(
      AuthTokenInvalidError,
    );
    // A proof signed with the access key is refused even with valid claims,
    // because the two purposes never share a signing key.
    const mislabeled = goToken(
      goClaims({ token_use: 'security_proof', scopes: [binding.scope], context_hash: binding.contextHash }),
      'access',
    );
    await expect(verifySecurityProof(mislabeled, identity, binding)).rejects.toBeInstanceOf(
      AuthTokenInvalidError,
    );
  });

  it('writes no row for a proof it will not issue', async () => {
    const db = database();
    const before = await db.authFlow.count({ where: { purpose: AUTH_FLOW_PURPOSE_SECURITY_PROOF } });
    for (const broken of [
      { method: '  ', binding },
      { method: 'totp', binding: { ...binding, scope: '' } },
      { method: 'totp', binding: { ...binding, contextHash: '' } },
    ]) {
      await expect(
        issueSecurityProof(db, identity, broken.method, broken.binding),
      ).rejects.toBeInstanceOf(AuthTokenInvalidError);
    }
    for (const broken of [
      { userId: 0 },
      { sessionId: '' },
      { userAuthVersion: 0 },
      { sessionVersion: 0 },
    ]) {
      await expect(
        issueSecurityProof(db, { ...identity, ...broken }, 'totp', binding),
      ).rejects.toBeInstanceOf(AuthTokenInvalidError);
    }
    await expect(
      db.authFlow.count({ where: { purpose: AUTH_FLOW_PURPOSE_SECURITY_PROOF } }),
    ).resolves.toBe(before);
  });
});
