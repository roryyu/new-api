/*
Copyright (C) 2023-2026 QuantumNous

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as
published by the Free Software Foundation, either version 3 of the
License, or (at your option) any later version.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
GNU Affero General Public License for more details.

You should have received a copy of the GNU Affero General Public License
along with this program. If not, see <https://www.gnu.org/licenses/>.

For commercial licensing, please contact support@quantumnous.com
*/
/**
 * End-to-end verification of the ported session routes as served traffic.
 *
 * Nothing is stubbed: the application `src/app.ts` builds, the `main.go`
 * middleware chain, a socket on 127.0.0.1, a real database behind Prisma, and
 * `fetch` are all the ones a browser would meet. Password login is exercised over
 * HTTP, including Argon2id and historical bcrypt rows, the v1/v2 browser password
 * envelopes, anti-enumeration answers, and refresh/logout of a login-issued
 * session. Direct session creation remains only a fixture for the older session
 * contract tests.
 *
 * What is asserted, and why each line is here:
 *
 * - the refresh contract: rotation, same-successor handling during the grace
 *   window, later whole-family revocation, the `X-Auth-Session` constraint,
 *   `no-store`, and the console payload shape;
 * - the authentication gate on the session-manager routes, including the bypass
 *   attempts a forged or borrowed credential represents (OWASP ASVS V3.2/V3.4,
 *   V5.1, V6.4): a foreign account's session id, a token signed by another
 *   server, an expired token, a relay key, a personal access token this port
 *   cannot verify, a banned account, a guest, and a row that is not a usable
 *   identity;
 * - that a refusal revokes nothing and changes no state, which is what makes the
 *   refusals safe to return at all;
 * - the cross-origin gate in front of the two cookie-driven routes (V3.2 CSRF for
 *   a cookie credential), including that it runs only when
 *   `SESSION_COOKIE_SECURE=true` and never emits CORS headers;
 * - that neither a response body nor a log line carries a password, refresh
 *   secret or access token, while success/failure audit and access lines retain
 *   enough non-secret context to investigate (V7.2/V7.3, V6.4, V16.2.5/V16.3.1).
 *
 * CriticalRateLimit and Turnstile are asserted through the real login and
 * verification routes, including shared IP buckets, parser ordering and the
 * Cloudflare siteverify contract. TOTP and backup-code challenges are exercised
 * end to end; Passkey login-factor ceremonies are covered by the dedicated
 * Passkey HTTP suite.
 *
 * SQLite runs always. PostgreSQL runs when `TEST_PG_ADMIN_DSN` is set; MySQL is
 * not reachable from this run and is recorded as unverified. Encryption and
 * log-secrecy checks run once, on SQLite, because they exercise HTTP/crypto
 * rather than SQL.
 */

import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { INestApplication } from '@nestjs/common';
import { execFileSync } from 'node:child_process';
import {
  constants,
  createCipheriv,
  createHash,
  createHmac,
  createPublicKey,
  publicEncrypt,
  randomBytes,
  randomUUID,
} from 'node:crypto';
import fs from 'node:fs';
import http, { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';

import * as jose from 'jose';

import type { Prisma } from '../generated/sqlite';

import { createApp } from '../src/app';
import { hashAccountPassword } from '../src/common/account-password';
import { password2Hash } from '../src/common/bcrypt';
import { loadEnv } from '../src/config/env';
import { applyLanguage } from '../src/config/language';
import { sysError, sysLog } from '../src/common/sys-log';
import { setLogWriters, type GoWriter } from '../src/common/log-writer';
import { logError } from '../src/logger/logger';
import { setKitDebug, setLogging, setSystemErrorLogging } from '../src/relaykit/kit/log';
import { DatabaseService } from '../src/db/database';
import { AUTH_VERSION_VALUE } from '../src/middleware/dashboard-auth';
import * as twoFAStore from '../src/model/twofa';
import {
  USER_SESSION_STATUS_ACTIVE,
  USER_SESSION_STATUS_REVOKED,
  getUserSessionBySID,
} from '../src/model/user-session';
import {
  AuthSessionService,
  REFRESH_COOKIE_NAME,
  SESSION_HINT_COOKIE_NAME,
  type AuthBundle,
} from '../src/service/auth-session';
import { authSigningKey, parseAccessToken } from '../src/service/auth-token';
import { LoginVerificationService } from '../src/service/login-verification';

const root = path.resolve(__dirname, '..');
const pgAdminDsn = process.env.TEST_PG_ADMIN_DSN ?? '';

/** One secret for every gateway in this file, so a token is portable between them. */
const SECRET = 'e2e-auth-session-http';
const LOGIN_PASSWORD = 'Correct horse battery staple';
const LOGIN_FAILURE = 'Username or password is incorrect, or user has been banned';
const TOTP_SECRET = 'JBSWY3DPEHPK3PXP';
// The RFC/otpauth example secret decodes to these ten bytes.
const TOTP_KEY = Buffer.from([0x48, 0x65, 0x6c, 0x6c, 0x6f, 0x21, 0xde, 0xad, 0xbe, 0xef]);
let argonHash: string;

/** The browser-side facts a session is issued from, as the login controller passes them. */
const LOGIN_CONTEXT = { ip: '203.0.113.9', userAgent: 'E2E-Agent' };

/** `service/auth_token.go:24-27`: the issuer and audience a Go-issued token carries. */
const ISSUER = 'new-api';
const AUDIENCE = 'new-api-dashboard';

const EMPTY_USER = {
  username: 'placeholder',
  password: 'x',
  display_name: '',
  email: '',
  github_id: '',
  discord_id: '',
  oidc_id: '',
  wechat_id: '',
  telegram_id: '',
  aff_code: '',
  linux_do_id: '',
  setting: '',
  remark: '',
  stripe_customer: '',
  created_at: 1,
};

function seedUser(
  username: string,
  overrides: Partial<Prisma.UserUncheckedCreateInput> = {},
): Prisma.UserUncheckedCreateInput {
  return { ...EMPTY_USER, aff_code: randomBytes(16).toString('hex'), ...overrides, username };
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

interface Fixture {
  app: INestApplication;
  server: Server;
  origin: string;
  database: DatabaseService;
  auth: AuthSessionService;
  verification: LoginVerificationService;
  close(): Promise<void>;
}

/** A live session as the browser holds it: an access token and a cookie value. */
interface SignedIn {
  userId: number;
  username: string;
  sid: string;
  access: string;
  refresh: string;
  bundle: AuthBundle;
}

const ENV_KEYS = [
  'ANONYMOUS_REQUEST_BODY_LIMIT_KB',
  'SESSION_SECRET',
  'ACCOUNT_PASSWORD_HASH_ALGORITHM',
  'PASSWORD_LOGIN_ENCRYPTION_ENABLED',
  'SQL_DSN',
  'SQLITE_PATH',
  'LOG_SQL_DSN',
  'SESSION_COOKIE_SECURE',
  'SESSION_COOKIE_TRUSTED_URL',
  'TRUSTED_PROXIES',
  'FRONTEND_BASE_URL',
  'FRONTEND_PATH',
  'FRONTEND',
  'NODE_TYPE',
  'DEFAULT_LANGUAGE',
  'DEBUG',
  'PORT',
  'HOST',
  'SHUTDOWN_TIMEOUT_SECONDS',
  'CRITICAL_RATE_LIMIT_ENABLE',
  'CRITICAL_RATE_LIMIT',
  'CRITICAL_RATE_LIMIT_DURATION',
  'USER_SESSION_ACTIVE_LIMIT',
  'USER_SESSION_ISSUANCE_LIMIT',
  'USER_SESSION_ISSUANCE_WINDOW_SECONDS',
  'REDIS_CONN_STRING',
];

function pushSchema(dialect: 'sqlite' | 'postgres', env: Record<string, string>): void {
  execFileSync(
    process.execPath,
    [path.join(root, 'scripts', 'prisma-multi-dialect.mjs'), 'push', dialect, 'main'],
    { cwd: root, env: { ...process.env, LOG_SQL_DSN: '', ...env }, stdio: 'pipe' },
  );
}

/**
 * A gateway with its own environment. `AuthModule.configure()` and
 * `DatabaseService` each read `loadEnv()`, so the variables set here are what the
 * running server enforces — including `SESSION_COOKIE_SECURE`, which decides
 * whether the origin gate exists at all.
 */
async function startFixture(
  databaseEnv: Record<string, string>,
  overrides: Record<string, string> = {},
): Promise<Fixture> {
  for (const key of ENV_KEYS) delete process.env[key];
  Object.assign(process.env, {
    SESSION_SECRET: SECRET,
    ANONYMOUS_REQUEST_BODY_LIMIT_KB: '512',
    LOG_SQL_DSN: '',
    CRITICAL_RATE_LIMIT_ENABLE: 'true',
    CRITICAL_RATE_LIMIT: '10000',
    CRITICAL_RATE_LIMIT_DURATION: '1200',
    USER_SESSION_ACTIVE_LIMIT: '50',
    USER_SESSION_ISSUANCE_LIMIT: '100',
    USER_SESSION_ISSUANCE_WINDOW_SECONDS: '86400',
    REDIS_CONN_STRING: '',
    ...databaseEnv,
    ...overrides,
  });
  const env = loadEnv();

  applyLanguage(env.defaultLanguage);
  setLogging(sysLog, (message) => logError(null, message));
  setSystemErrorLogging(sysError);
  setKitDebug(env.server.debug);

  const { app, expressApp } = await createApp(env);
  const server = new http.Server(expressApp as never);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  return {
    app,
    server,
    origin: `http://127.0.0.1:${port}`,
    database: app.get(DatabaseService),
    auth: app.get(AuthSessionService),
    verification: app.get(LoginVerificationService),
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await app.close();
    },
  };
}

const tempDirs: string[] = [];

async function startSqliteFixture(overrides: Record<string, string> = {}): Promise<Fixture> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'na-auth-http-'));
  tempDirs.push(dir);
  const databaseEnv = { SQL_DSN: '', SQLITE_PATH: path.join(dir, 'gateway.db') };
  pushSchema('sqlite', databaseEnv);
  return startFixture(databaseEnv, overrides);
}

interface Reply {
  status: number;
  text: string;
  body: any;
  headers: Record<string, string>;
  /** Every raw `Set-Cookie` value, including attributes such as `HttpOnly`. */
  setCookies: string[];
  /** The `Set-Cookie` values this response sent, keyed by cookie name. */
  cookies: Map<string, string>;
}

/**
 * The request a browser makes: `Authorization` for a scripted call, the HttpOnly
 * refresh cookie for a cookie-driven one. Nothing else is attached, because a
 * cookie a page could not send must not appear in the test either.
 */
async function request(
  fx: Fixture,
  method: string,
  urlPath: string,
  init: { access?: string; refresh?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<Reply> {
  const headers: Record<string, string> = { ...init.headers };
  if (init.access !== undefined) headers['authorization'] = `Bearer ${init.access}`;
  if (init.refresh !== undefined) headers['cookie'] = `${REFRESH_COOKIE_NAME}=${init.refresh}`;
  const response = await fetch(fx.origin + urlPath, {
    method,
    headers,
    body: init.body,
    redirect: 'manual',
  });
  const collected: Record<string, string> = {};
  response.headers.forEach((value, key) => {
    collected[key] = key === 'set-cookie' ? '' : value;
  });
  const setCookies = response.headers.getSetCookie();
  const cookies = new Map<string, string>();
  for (const header of setCookies) {
    const [pair] = header.split(';');
    const separator = pair.indexOf('=');
    cookies.set(pair.slice(0, separator).trim(), decodeURIComponent(pair.slice(separator + 1)));
  }
  const text = await response.text();
  let body: any;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: response.status, text, body, headers: collected, setCookies, cookies };
}

/** The JSON request the shipped browser sends to the native Nest login route. */
function postLogin(fx: Fixture, body: unknown): Promise<Reply> {
  return request(fx, 'POST', '/api/user/login', {
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function postVerification(
  fx: Fixture,
  flowToken: string,
  code: string,
  method?: string,
  path = '/api/user/login/verify',
): Promise<Reply> {
  return request(fx, 'POST', path, {
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ flow_token: flowToken, code, ...(method === undefined ? {} : { method }) }),
  });
}

function generateTOTPAtStep(step: number): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const digest = createHmac('sha1', TOTP_KEY).update(counter).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const binary = digest.readUInt32BE(offset) & 0x7fffffff;
  return String(binary % 1_000_000).padStart(6, '0');
}

function totpCode(at = Date.now()): string {
  return generateTOTPAtStep(Math.floor(at / 1000 / 30));
}

function invalidTotpCode(at = Date.now()): string {
  const step = Math.floor(at / 1000 / 30);
  const accepted = new Set([step - 1, step, step + 1].map(generateTOTPAtStep));
  let candidate = Number(totpCode(at)) + 1;
  while (accepted.has(String(candidate % 1_000_000).padStart(6, '0'))) candidate += 1;
  return String(candidate % 1_000_000).padStart(6, '0');
}

function interceptSiteverify(
  handler: (url: string, init: RequestInit) => Promise<Response>,
): { calls: { url: string; init: RequestInit }[]; restore(): void } {
  const original = globalThis.fetch;
  const calls: { url: string; init: RequestInit }[] = [];
  globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url !== 'https://challenges.cloudflare.com/turnstile/v0/siteverify') {
      return original(input, init);
    }
    calls.push({ url, init: init ?? {} });
    return handler(url, init ?? {});
  };
  return { calls, restore: () => { globalThis.fetch = original; } };
}

/** The secret half of a refresh token, which must never leave the cookie. */
function secretOf(token: string): string {
  return token.split('.')[1] ?? '';
}

function encryptLoginV1(publicKey: ReturnType<typeof createPublicKey>, password: string): string {
  return publicEncrypt({
    key: publicKey,
    padding: constants.RSA_PKCS1_OAEP_PADDING,
    oaepHash: 'sha256',
  }, Buffer.from(password, 'utf8')).toString('base64');
}

function encryptLoginV2(
  publicKey: ReturnType<typeof createPublicKey>,
  keyId: string,
  password: string,
): string {
  const key = randomBytes(32);
  const nonce = randomBytes(12);
  const wrapped = publicEncrypt({
    key: publicKey,
    padding: constants.RSA_PKCS1_OAEP_PADDING,
    oaepHash: 'sha256',
    oaepLabel: Buffer.from('password-v2', 'utf8'),
  }, key).toString('base64');
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.from(`password-v2:${keyId}`, 'utf8'));
  const encrypted = Buffer.concat([cipher.update(password, 'utf8'), cipher.final()]);
  return `v2.${wrapped}.${nonce.toString('base64')}.${Buffer.concat([encrypted, cipher.getAuthTag()]).toString('base64')}`;
}

/**
 * A JWT in the gateway's own claim shape, so the only thing wrong with it is the
 * property the case names: its key, its lifetime, or the identity it claims.
 */
async function forgeToken(
  claims: { sub: number; sid: string; uv: number; sv: number; iat: number; exp: number },
  key: Uint8Array,
): Promise<string> {
  return new jose.SignJWT({ token_use: 'access', sid: claims.sid, uv: claims.uv, sv: claims.sv })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setIssuer(ISSUER)
    .setAudience([AUDIENCE])
    .setSubject(String(claims.sub))
    .setIssuedAt(claims.iat)
    .setNotBefore(claims.iat - 5)
    .setExpirationTime(claims.exp)
    .setJti(randomUUID())
    .sign(key);
}

function describeSessionHttp(label: string, getFixture: () => Fixture | null): void {
  describe(`the session routes over HTTP on ${label}`, () => {
    const fx = (): Fixture => {
      const fixture = getFixture();
      if (!fixture) throw new Error(`the ${label} gateway never started`);
      return fixture;
    };

    let userSeq = 7_200_000;

    beforeAll(async () => {
      argonHash = await hashAccountPassword(LOGIN_PASSWORD);
    }, 60_000);

    async function accountAs(
      username: string,
      overrides: Partial<Prisma.UserUncheckedCreateInput> = {},
    ): Promise<{ userId: number; username: string }> {
      const created = await fx().database.main.user.create({ data: seedUser(username, overrides) });
      return { userId: Number(created.id), username };
    }

    async function account(
      name: string,
      overrides: Partial<Prisma.UserUncheckedCreateInput> = {},
    ): Promise<{ userId: number; username: string }> {
      userSeq += 1;
      return accountAs(`${name}-${userSeq}`, overrides);
    }

    /**
     * The state a successful login leaves behind: a session row and the two
     * artifacts the browser was handed. `controller.Login` is not ported yet and
     * calls exactly this service method when it is.
     */
    async function signIn(userId: number, username: string): Promise<SignedIn> {
      const bundle = await fx().auth.createLoginSession(userId, 'password', LOGIN_CONTEXT);
      return {
        userId,
        username,
        sid: bundle.session.sid,
        access: bundle.access_token,
        refresh: bundle.refreshToken,
        bundle,
      };
    }

    async function signedIn(name: string): Promise<SignedIn> {
      const { userId, username } = await account(name);
      return signIn(userId, username);
    }

    async function totpAccount(name: string): Promise<{ userId: number; username: string }> {
      const created = await account(name, { password: argonHash });
      const timestamp = new Date();
      await fx().database.main.twoFA.create({
        data: {
          user_id: created.userId,
          secret: TOTP_SECRET,
          is_enabled: true,
          created_at: timestamp,
          updated_at: timestamp,
        },
      });
      return created;
    }

    async function addPasskey(userId: number): Promise<void> {
      const timestamp = new Date();
      await fx().database.main.passkeyCredential.create({
        data: {
          user_id: userId,
          rp_id: 'localhost',
          credential_id: `credential-${userId}`,
          public_key: 'not-consumed-by-password-login',
          attestation_type: 'none',
          aaguid: '00000000-0000-0000-0000-000000000000',
          clone_warning: false,
          user_present: true,
          user_verified: true,
          backup_eligible: false,
          backup_state: false,
          transports: '[]',
          attachment: 'platform',
          created_at: timestamp,
          updated_at: timestamp,
        },
      });
    }

    async function challenge(username: string): Promise<Reply> {
      return postLogin(fx(), { username, password: LOGIN_PASSWORD });
    }

    it('answers a refresh with no usable cookie as an unauthorized refresh', async () => {
      const missing = await request(fx(), 'POST', '/api/user/auth/refresh');
      expect(missing.status).toBe(401);
      expect(missing.body).toEqual({
        success: false,
        code: 'AUTH_UNAUTHORIZED',
        message: 'Unauthorized',
      });
      // A response that carries a credential must not be cacheable or held in a
      // back/forward cache.
      expect(missing.headers['cache-control']).toBe('no-store');
      expect([...missing.cookies.keys()].sort()).toEqual(
        [REFRESH_COOKIE_NAME, SESSION_HINT_COOKIE_NAME].sort(),
      );
      expect(missing.cookies.get(REFRESH_COOKIE_NAME)).toBe('');

      // A value that is not a refresh token is the same answer: no session of
      // anyone's is touched by it.
      const junk = await request(fx(), 'POST', '/api/user/auth/refresh', {
        refresh: 'not-a-refresh-token',
      });
      expect(junk.status).toBe(401);
      expect(junk.body.code).toBe('AUTH_UNAUTHORIZED');
    });

    it('shares the successor during refresh grace and revokes after grace closes', async () => {
      const { userId, username, sid, refresh } = await signedIn('rotate');

      const reply = await request(fx(), 'POST', '/api/user/auth/refresh', {
        refresh,
        headers: { 'x-auth-session': sid },
      });
      expect(reply.status).toBe(200);
      expect(reply.headers['cache-control']).toBe('no-store');
      expect(reply.body.success).toBe(true);
      expect(reply.body.message).toBe('');

      const data = reply.body.data;
      expect(data.token_type).toBe('Bearer');
      expect(data.access_expires_at).toBeGreaterThan(nowSeconds());
      expect(data.session.sid).toBe(sid);
      expect(data.session.current).toBe(true);
      expect(data.user.id).toBe(userId);
      expect(data.user.username).toBe(username);
      expect(data.user.role).toBe(1);
      expect(data.user.has_password).toBe(true);
      expect(data.user.permissions).toEqual({
        sidebar_settings: true,
        sidebar_modules: { admin: false },
        // `buildSelfUserData` adds the capability matrix so the console shows the
        // same denied actions it computes server-side; every entry is false here
        // because this account holds the common-user role.
        admin_permissions: {
          audit: { read: false },
          channel: { operate: false, read: false, secret_view: false, sensitive_write: false, write: false },
          task_plugin: { bind: false },
        },
      });
      expect(Object.keys(data.user)).not.toContain('password');

      // The token the console stores really is this gateway's, for this session.
      const row = await getUserSessionBySID(fx().database.main, sid);
      expect(await parseAccessToken(data.access_token)).toEqual({
        userId,
        sessionId: sid,
        userAuthVersion: Number(row.userAuthVersion),
        sessionVersion: Number(row.version),
      });

      const rotated = reply.cookies.get(REFRESH_COOKIE_NAME);
      expect(rotated).toBeDefined();
      expect(rotated).not.toBe(refresh);
      expect(rotated).toMatch(/^[0-9a-f-]{36}\.[A-Za-z0-9]{64}$/);
      // The credential travels only in the cookie header.
      expect(reply.text).not.toContain(secretOf(refresh));
      expect(reply.text).not.toContain(secretOf(rotated!));

      const afterFirstRotation = await getUserSessionBySID(fx().database.main, sid);
      expect(afterFirstRotation.previousRefreshHash).not.toBe('');
      expect(afterFirstRotation.previousValidUntil).toBeGreaterThan(nowSeconds());

      const race = await request(fx(), 'POST', '/api/user/auth/refresh', { refresh });
      expect(race.status).toBe(200);
      expect(race.cookies.get(REFRESH_COOKIE_NAME)).toBe(rotated);
      expect(race.body.data.user.id).toBe(userId);
      expect((await getUserSessionBySID(fx().database.main, sid)).status).toBe(USER_SESSION_STATUS_ACTIVE);

      await fx().database.main.userSession.update({
        where: { sid },
        data: { previous_valid_until: BigInt(nowSeconds() - 1) },
      });
      const replay = await request(fx(), 'POST', '/api/user/auth/refresh', { refresh });
      expect(replay.status).toBe(401);
      expect(replay.body).toEqual({
        success: false,
        code: 'AUTH_SESSION_REVOKED',
        message: 'Unauthorized',
      });
      expect(replay.text).not.toContain('access_token');
      expect(replay.cookies.get(REFRESH_COOKIE_NAME)).toBe('');
      const afterReplay = await getUserSessionBySID(fx().database.main, sid);
      expect(afterReplay.status).toBe(USER_SESSION_STATUS_REVOKED);
      expect(afterReplay.revokedReason).toBe('refresh_reuse');

      const currentToken = await request(fx(), 'POST', '/api/user/auth/refresh', { refresh: rotated });
      expect(currentToken.status).toBe(401);
      expect(currentToken.body.code).toBe('AUTH_SESSION_REVOKED');
      expect(currentToken.text).not.toContain('access_token');
      const issuedAccess = await request(fx(), 'GET', '/api/user/sessions', { access: data.access_token });
      expect(issuedAccess.status).toBe(401);
      expect(issuedAccess.body.code).toBe('AUTH_SESSION_REVOKED');
    });

    it('uses the full user validated before rotation instead of rereading after the cookie', async () => {
      const signed = await signedIn('refresh-user-snapshot');
      const original = fx().auth.refreshLoginSession.bind(fx().auth);
      const spy = jest.spyOn(fx().auth, 'refreshLoginSession').mockImplementationOnce(async (...args) => {
        const result = await original(...args);
        await fx().database.main.user.update({
          where: { id: signed.userId },
          data: { deleted_at: new Date() },
        });
        return result;
      });
      try {
        const reply = await request(fx(), 'POST', '/api/user/auth/refresh', { refresh: signed.refresh });
        expect(reply.status).toBe(200);
        expect(reply.body.data.user).toMatchObject({ id: signed.userId, username: signed.username });
        expect(reply.cookies.has(REFRESH_COOKIE_NAME)).toBe(true);
      } finally {
        spy.mockRestore();
      }
    });

    it('treats a session id that contradicts the cookie as a mix, not a refresh', async () => {
      const { sid, refresh } = await signedIn('mix');
      const reply = await request(fx(), 'POST', '/api/user/auth/refresh', {
        refresh,
        headers: { 'x-auth-session': randomUUID() },
      });
      expect(reply.status).toBe(409);
      expect(reply.body).toEqual({ success: false, code: 'AUTH_SESSION_MISMATCH', message: 'Conflict' });
      // The refusal is not a revocation, and the cookie is still usable, because
      // a stale header must not log the user out.
      const row = await getUserSessionBySID(fx().database.main, sid);
      expect(row.status).toBe(USER_SESSION_STATUS_ACTIVE);
      expect(row.previousRefreshHash).toBe('');
      expect(reply.cookies.has(REFRESH_COOKIE_NAME)).toBe(false);
    });

    it('answers a session that expired as revoked and clears the cookie', async () => {
      const { sid, refresh } = await signedIn('expired');
      await fx().database.main.userSession.update({
        where: { sid },
        data: { expires_at: BigInt(nowSeconds() - 1) },
      });
      const reply = await request(fx(), 'POST', '/api/user/auth/refresh', { refresh });
      expect(reply.status).toBe(401);
      expect(reply.body).toEqual({ success: false, code: 'AUTH_SESSION_REVOKED', message: 'Unauthorized' });
      expect(reply.cookies.get(REFRESH_COOKIE_NAME)).toBe('');
    });

    it('drops a revoked account when its session refreshes', async () => {
      const { userId, sid, refresh } = await signedIn('banned-refresh');
      await fx().database.main.user.update({ where: { id: userId }, data: { status: 2 } });

      const reply = await request(fx(), 'POST', '/api/user/auth/refresh', { refresh });
      expect(reply.status).toBe(401);
      expect(reply.body.code).toBe('AUTH_SESSION_REVOKED');
      // Banning is enforced on the server: the session is revoked rather than
      // merely refused, so it cannot come back if the account is re-enabled.
      const row = await getUserSessionBySID(fx().database.main, sid);
      expect(row.status).toBe(USER_SESSION_STATUS_REVOKED);
      expect(row.revokedReason).toBe('user_security_changed');
    });

    it('refuses every credential that is not a live session of this gateway', async () => {
      const live = await signedIn('gate');
      const foreign = await signedIn('gate-victim');
      const banned = await signedIn('gate-banned');
      await fx().database.main.user.update({ where: { id: banned.userId }, data: { status: 2 } });
      const guest = await signedIn('gate-guest');
      await fx().database.main.user.update({ where: { id: guest.userId }, data: { role: 0 } });
      // A row whose username is blank is not a usable identity, whatever a
      // validly signed token says about it.
      const unusable = await accountAs('   ');
      const unusableSession = await fx().auth.createLoginSession(unusable.userId, 'password', LOGIN_CONTEXT);
      const revoked = await signedIn('gate-revoked');
      await fx().auth.revokeByRefreshToken(revoked.refresh, '', 'logout');

      const now = nowSeconds();
      const row = await getUserSessionBySID(fx().database.main, live.sid);
      const identity = {
        sub: live.userId,
        sid: live.sid,
        uv: Number(row.userAuthVersion),
        sv: Number(row.version),
        iat: now,
        exp: now + 900,
      };
      const expiredToken = await forgeToken(
        { ...identity, iat: now - 900, exp: now - 600 },
        authSigningKey('access'),
      );
      // Right claims, wrong key: only this deployment's secret can vouch for them.
      const foreignKeyToken = await forgeToken(
        identity,
        new TextEncoder().encode('e2e-a-different-server-secret'),
      );
      // A valid signature over another account's id and this session's id: the
      // row decides who the session belongs to, not the claim.
      const swappedToken = await forgeToken(
        { ...identity, sub: foreign.userId },
        authSigningKey('access'),
      );

      const cases: [string, string | undefined, number, string, string][] = [
        ['no credential at all', undefined, 401, 'AUTH_UNAUTHORIZED', 'Unauthorized, invalid access token'],
        ['a relay key', 'sk-live-e2e-not-a-dashboard-token', 401, 'AUTH_UNAUTHORIZED', 'Unauthorized, invalid access token'],
        ['a personal access token this port cannot verify', 'nap_e2e_not_ported_yet', 401, 'AUTH_UNAUTHORIZED', 'Unauthorized, invalid access token'],
        ['a token signed by someone else', foreignKeyToken, 401, 'AUTH_UNAUTHORIZED', 'Unauthorized, invalid access token'],
        ['an expired access token', expiredToken, 401, 'AUTH_TOKEN_EXPIRED', 'Unauthorized, not logged in and no access token provided'],
        ['a session that was logged out', revoked.access, 401, 'AUTH_SESSION_REVOKED', 'Unauthorized, not logged in and no access token provided'],
        ['a banned account', banned.access, 401, 'AUTH_SESSION_REVOKED', 'Unauthorized, not logged in and no access token provided'],
        ["another account's id inside a live session", swappedToken, 401, 'AUTH_SESSION_REVOKED', 'Unauthorized, not logged in and no access token provided'],
      ];
      for (const [name, value, status, code, message] of cases) {
        const reply = await request(fx(), 'GET', '/api/user/sessions', {
          headers: value === undefined ? {} : { authorization: `Bearer ${value}` },
        });
        expect([name, reply.status]).toEqual([name, status]);
        expect([name, reply.body]).toEqual([
          name,
          { success: false, message, message_key: message, code },
        ]);
        expect([name, reply.headers['auth-version']]).toEqual([name, undefined]);
      }
      // A gate refusal revokes nothing: the account whose session id was quoted
      // in a forged token is still signed in.
      expect((await getUserSessionBySID(fx().database.main, foreign.sid)).status).toBe(
        USER_SESSION_STATUS_ACTIVE,
      );

      // A guest may hold a session but not manage sessions: the role floor is
      // checked on the server, after the credential.
      const guestReply = await request(fx(), 'GET', '/api/user/sessions', { access: guest.access });
      expect(guestReply.status).toBe(403);
      expect(guestReply.body.code).toBe('AUTH_INSUFFICIENT_PRIVILEGE');

      // An empty username is not a usable identity whatever the token says.
      const unusableReply = await request(fx(), 'GET', '/api/user/sessions', {
        access: unusableSession.access_token,
      });
      expect(unusableReply.status).toBe(401);
      expect(unusableReply.body.code).toBe('AUTH_USER_INVALID');

      // The same credential that was refused above is accepted on its own route,
      // so the refusals above were about the credential and not about the path.
      const ok = await request(fx(), 'GET', '/api/user/sessions', { access: live.access });
      expect(ok.status).toBe(200);
      expect(ok.headers['auth-version']).toBe(AUTH_VERSION_VALUE);
      // `selfRoute.Use(DisableCache())`: the session-manager routes carry the
      // full no-cache set, while the cookie routes answer `no-store` alone
      // because the handler states it after the middleware.
      expect(ok.headers['cache-control']).toBe('no-store, no-cache, must-revalidate, private, max-age=0');
      expect(ok.headers['pragma']).toBe('no-cache');
      expect(ok.headers['expires']).toBe('0');
    });

    it('lists only the sessions of the account behind the credential', async () => {
      const mine = await signedIn('list-mine');
      const second = await signIn(mine.userId, mine.username);
      const theirs = await signedIn('list-theirs');

      const reply = await request(fx(), 'GET', '/api/user/sessions', { access: mine.access });
      expect(reply.status).toBe(200);
      const listed: any[] = reply.body.data;
      expect(listed.map((session) => session.sid).sort()).toEqual([mine.sid, second.sid].sort());
      expect(listed.map((session) => session.sid)).not.toContain(theirs.sid);
      // The session the caller is using is named as such, first in the list.
      expect(listed[0].sid).toBe(mine.sid);
      expect(listed[0].current).toBe(true);
      expect(Object.keys(listed[0]).sort()).toEqual([
        'created_at',
        'current',
        'expires_at',
        'ip',
        'last_active_at',
        'login_method',
        'sid',
        'user_agent',
      ]);
      // What the list shows is where the sign-in happened, and never why a
      // session died or whose account it is.
      expect(listed[0].ip).toBe(LOGIN_CONTEXT.ip);
      expect(listed[0].user_agent).toBe(LOGIN_CONTEXT.userAgent);
      expect(listed[0].login_method).toBe('password');
      expect(JSON.stringify(reply.body)).not.toContain('revoked');

      // A refresh answers with the client that made it, but the row keeps the
      // address the sign-in came from: Go restamps the response, not the record,
      // so the account page reports where each session started.
      const refreshed = await request(fx(), 'POST', '/api/user/auth/refresh', {
        refresh: second.refresh,
        headers: { 'user-agent': 'E2E-Refresh/1.0' },
      });
      expect(refreshed.status).toBe(200);
      expect(refreshed.body.data.session.ip).toBe('127.0.0.1');
      expect(refreshed.body.data.session.user_agent).toBe('E2E-Refresh/1.0');
      const after = await request(fx(), 'GET', '/api/user/sessions', { access: mine.access });
      const stored = after.body.data.find((session: { sid: string }) => session.sid === second.sid);
      expect(stored.ip).toBe(LOGIN_CONTEXT.ip);
      expect(stored.user_agent).toBe(LOGIN_CONTEXT.userAgent);
      expect(Number(stored.last_active_at)).toBeGreaterThanOrEqual(nowSeconds() - 1);
    });

    it('revokes a session of this account and refuses another account', async () => {
      const mine = await signedIn('delete-mine');
      const other = await signIn(mine.userId, mine.username);
      const theirs = await signedIn('delete-theirs');

      const foreign = await request(fx(), 'DELETE', `/api/user/sessions/${theirs.sid}`, {
        access: mine.access,
      });
      expect(foreign.status).toBe(404);
      expect(foreign.body).toEqual({
        success: false,
        code: 'AUTH_SESSION_NOT_FOUND',
        message: 'session not found',
      });
      // The answer is the same as "does not exist", and the victim is untouched.
      expect((await getUserSessionBySID(fx().database.main, theirs.sid)).status).toBe(
        USER_SESSION_STATUS_ACTIVE,
      );

      const blank = await request(fx(), 'DELETE', '/api/user/sessions/%20', { access: mine.access });
      expect(blank.status).toBe(400);
      expect(blank.body).toEqual({
        success: false,
        code: 'AUTH_SESSION_ID_REQUIRED',
        message: 'session id is required',
      });

      const gone = await request(fx(), 'DELETE', `/api/user/sessions/${other.sid}`, {
        access: mine.access,
      });
      expect(gone.status).toBe(200);
      expect(gone.body.data).toEqual({ revoked_sid: other.sid, current: false });
      const otherRow = await getUserSessionBySID(fx().database.main, other.sid);
      expect(otherRow.status).toBe(USER_SESSION_STATUS_REVOKED);
      expect(otherRow.revokedReason).toBe('user_revoked');
      // A revoked session answers nothing, however it is presented.
      expect((await request(fx(), 'POST', '/api/user/auth/refresh', { refresh: other.refresh })).status).toBe(
        401,
      );

      const current = await request(fx(), 'DELETE', `/api/user/sessions/${mine.sid}`, {
        access: mine.access,
        refresh: mine.refresh,
      });
      expect(current.body.data).toEqual({ revoked_sid: mine.sid, current: true });
      // Signing out of the session in use clears the cookie that names it.
      expect(current.cookies.get(REFRESH_COOKIE_NAME)).toBe('');
    });

    it('revokes every other session and keeps the one that asked', async () => {
      const keeping = await signedIn('others-keep');
      const first = await signIn(keeping.userId, keeping.username);
      const second = await signIn(keeping.userId, keeping.username);
      const unrelated = await signedIn('others-unrelated');

      const reply = await request(fx(), 'POST', '/api/user/sessions/revoke-others', {
        access: keeping.access,
      });
      expect(reply.status).toBe(200);
      expect(reply.body.data).toEqual({ revoked_count: 2 });
      for (const sid of [first.sid, second.sid]) {
        const row = await getUserSessionBySID(fx().database.main, sid);
        expect(row.status).toBe(USER_SESSION_STATUS_REVOKED);
        expect(row.revokedReason).toBe('user_revoked_others');
      }
      expect((await getUserSessionBySID(fx().database.main, keeping.sid)).status).toBe(
        USER_SESSION_STATUS_ACTIVE,
      );
      // The sweep is scoped to the account: another user's session survives it.
      expect((await getUserSessionBySID(fx().database.main, unrelated.sid)).status).toBe(
        USER_SESSION_STATUS_ACTIVE,
      );
    });

    it('logs out whichever credential the client has, and never the other one', async () => {
      // The cookie alone is enough: a browser holding only the HttpOnly cookie
      // signs out of the session it names.
      const cookieOnly = await signedIn('logout-cookie');
      const byCookie = await request(fx(), 'POST', '/api/user/auth/logout', {
        refresh: cookieOnly.refresh,
      });
      expect(byCookie.status).toBe(200);
      expect(byCookie.body).toEqual({ success: true, message: '' });
      expect(byCookie.cookies.get(REFRESH_COOKIE_NAME)).toBe('');
      expect(byCookie.cookies.get(SESSION_HINT_COOKIE_NAME)).toBe('');
      const cookieRow = await getUserSessionBySID(fx().database.main, cookieOnly.sid);
      expect(cookieRow.status).toBe(USER_SESSION_STATUS_REVOKED);
      expect(cookieRow.revokedReason).toBe('logout');
      expect((await request(fx(), 'POST', '/api/user/auth/refresh', { refresh: cookieOnly.refresh })).body.code).toBe(
        'AUTH_SESSION_REVOKED',
      );

      // A token and the cookie that names the same session: both are handled.
      const both = await signedIn('logout-both');
      const byBoth = await request(fx(), 'POST', '/api/user/auth/logout', {
        access: both.access,
        refresh: both.refresh,
      });
      expect(byBoth.body.data).toEqual({ revoked_sid: both.sid, cookie_cleared: true });

      // A token with a cookie from a different session revokes only what the
      // token proves, and says so rather than claiming the cookie is gone.
      const tokenUser = await signedIn('logout-token');
      const otherCookie = await signIn(tokenUser.userId, tokenUser.username);
      const byToken = await request(fx(), 'POST', '/api/user/auth/logout', {
        access: tokenUser.access,
        refresh: otherCookie.refresh,
      });
      expect(byToken.body.data).toEqual({ revoked_sid: tokenUser.sid, cookie_cleared: false });
      expect((await getUserSessionBySID(fx().database.main, otherCookie.sid)).status).toBe(
        USER_SESSION_STATUS_ACTIVE,
      );
      expect(byToken.cookies.has(REFRESH_COOKIE_NAME)).toBe(false);

      // A header that contradicts the cookie stops the logout before it revokes
      // anything, because the two cannot both be the caller's intent.
      const contradicted = await signedIn('logout-mix');
      const mix = await request(fx(), 'POST', '/api/user/auth/logout', {
        refresh: contradicted.refresh,
        headers: { 'x-auth-session': randomUUID() },
      });
      expect(mix.status).toBe(409);
      expect(mix.body.code).toBe('AUTH_SESSION_MISMATCH');
      expect((await getUserSessionBySID(fx().database.main, contradicted.sid)).status).toBe(
        USER_SESSION_STATUS_ACTIVE,
      );

      // An unparseable token with a real cookie still signs out through the
      // cookie, which is what an unsigned or stale `Authorization` deserves.
      const garbage = await signedIn('logout-garbage');
      const byGarbage = await request(fx(), 'POST', '/api/user/auth/logout', {
        access: 'not-a-jwt',
        refresh: garbage.refresh,
      });
      expect(byGarbage.status).toBe(200);
      expect((await getUserSessionBySID(fx().database.main, garbage.sid)).status).toBe(
        USER_SESSION_STATUS_REVOKED,
      );

      // Nothing to revoke is a success: a failed logout that reports an error
      // would tell an attacker which cookies are live.
      const anonymous = await request(fx(), 'POST', '/api/user/auth/logout');
      expect(anonymous.status).toBe(200);
      expect(anonymous.body).toEqual({ success: true, message: '' });
      expect(anonymous.cookies.get(REFRESH_COOKIE_NAME)).toBe('');
    });

    it('logs in with Argon2id, issues the browser session, and refreshes then logs it out', async () => {
      const username = `login-ok-${userSeq += 1}`;
      const { userId } = await accountAs(username, { password: argonHash });
      const before = nowSeconds();
      const reply = await postLogin(fx(), { username: `  ${username}  `, password: LOGIN_PASSWORD });

      expect(reply.status).toBe(200);
      expect(reply.headers['cache-control']).toBe('no-store');
      expect(reply.body.success).toBe(true);
      expect(reply.body.message).toBe('');
      const data = reply.body.data;
      expect(data.token_type).toBe('Bearer');
      expect(data.access_expires_at).toBeGreaterThan(before);
      expect(data.session.login_method).toBe('password');
      expect(data.session.current).toBe(true);
      expect(data.user.id).toBe(userId);
      expect(data.user.username).toBe(username);
      expect(data.user.has_password).toBe(true);
      expect(Object.keys(data.user)).not.toContain('password');
      expect(Object.keys(data.user)).not.toContain('access_token');
      expect(reply.text).not.toContain(LOGIN_PASSWORD);

      const refresh = reply.cookies.get(REFRESH_COOKIE_NAME);
      expect(refresh).toMatch(/^[0-9a-f-]{36}\.[A-Za-z0-9]{64}$/);
      expect(reply.text).not.toContain(refresh);
      expect(reply.text).not.toContain(secretOf(refresh!));
      const refreshHeader = reply.setCookies.find((value) => value.startsWith(`${REFRESH_COOKIE_NAME}=`));
      expect(refreshHeader).toContain('HttpOnly');
      expect(refreshHeader).toContain('SameSite=Strict');
      expect(refreshHeader).toContain('Path=/api/user/auth');

      const row = await getUserSessionBySID(fx().database.main, data.session.sid);
      expect(row.status).toBe(USER_SESSION_STATUS_ACTIVE);
      expect(row.refreshHash).not.toBe(secretOf(refresh!));
      expect(await parseAccessToken(data.access_token)).toEqual({
        userId,
        sessionId: data.session.sid,
        userAuthVersion: Number(row.userAuthVersion),
        sessionVersion: Number(row.version),
      });
      const stored = await fx().database.main.user.findUniqueOrThrow({ where: { id: userId } });
      expect(Number(stored.last_login_at)).toBeGreaterThanOrEqual(before);

      const rotated = await request(fx(), 'POST', '/api/user/auth/refresh', { refresh });
      expect(rotated.status).toBe(200);
      expect(rotated.body.data.session.sid).toBe(data.session.sid);
      const nextRefresh = rotated.cookies.get(REFRESH_COOKIE_NAME);
      const loggedOut = await request(fx(), 'POST', '/api/user/auth/logout', { refresh: nextRefresh });
      expect(loggedOut.status).toBe(200);
      expect(loggedOut.cookies.get(REFRESH_COOKIE_NAME)).toBe('');
      expect((await getUserSessionBySID(fx().database.main, data.session.sid)).status).toBe(
        USER_SESSION_STATUS_REVOKED,
      );
    });

    it('accepts a historical bcrypt hash by email and preserves password whitespace', async () => {
      const password = '  Legacy Password  ';
      const hash = await password2Hash(password);
      const username = `login-bcrypt-${userSeq += 1}`;
      const email = `login-bcrypt-${userSeq}@example.test`;
      const { userId } = await accountAs(username, { password: hash, email });
      const reply = await postLogin(fx(), { username: email, password });
      expect(reply.status).toBe(200);
      expect(reply.body.data.user.id).toBe(userId);
      expect(reply.body.data.user.username).toBe(username);
      expect((await fx().database.main.user.findUniqueOrThrow({ where: { id: userId } })).password).toBe(hash);

      const normalized = await postLogin(fx(), { username: email, password: password.trim() });
      expect(normalized.body).toEqual({
        success: false,
        message: LOGIN_FAILURE,
        message_key: LOGIN_FAILURE,
      });
    });

    it('rejects a cross-site form login without creating the attacker session', async () => {
      const username = `login-form-${userSeq += 1}`;
      const { userId } = await accountAs(username, { password: argonHash });
      const before = await fx().database.main.userSession.count({ where: { user_id: userId } });
      const attack = await request(fx(), 'POST', '/api/user/login', {
        headers: {
          'content-type': 'application/x-www-form-urlencoded; charset=UTF-8',
          origin: 'https://attacker.example',
        },
        body: new URLSearchParams({ username, password: LOGIN_PASSWORD }).toString(),
      });
      expect(attack.status).toBe(415);
      expect(attack.body).toEqual({
        success: false,
        code: 'AUTH_UNSUPPORTED_MEDIA_TYPE',
        message: 'Unsupported Media Type',
      });
      expect(attack.headers['cache-control']).toBe('no-store');
      expect(attack.cookies.size).toBe(0);
      expect(attack.text).not.toContain('access_token');
      expect(await fx().database.main.userSession.count({ where: { user_id: userId } })).toBe(before);

      // A normal JSON client, including a charset parameter, still logs in.
      const json = await request(fx(), 'POST', '/api/user/login', {
        headers: { 'content-type': 'application/json; charset=utf-8' },
        body: JSON.stringify({ username, password: LOGIN_PASSWORD }),
      });
      expect(json.status).toBe(200);
      expect(json.body.success).toBe(true);
      expect(json.cookies.has(REFRESH_COOKIE_NAME)).toBe(true);
    });

    it('gives wrong-password, disabled, deleted and missing accounts one indistinguishable refusal', async () => {
      const wrong = await account('login-wrong', { password: argonHash });
      const disabled = await account('login-disabled', { password: argonHash, status: 2 });
      const deleted = await account('login-deleted', { password: argonHash, deleted_at: new Date() });
      const noPassword = await account('login-no-password', { password: '' });
      const attempts = [
        { username: wrong.username, password: 'not the password' },
        { username: disabled.username, password: LOGIN_PASSWORD },
        { username: deleted.username, password: LOGIN_PASSWORD },
        { username: noPassword.username, password: LOGIN_PASSWORD },
        { username: `missing-${userSeq += 1}`, password: LOGIN_PASSWORD },
      ];
      const sessionsBefore = await fx().database.main.userSession.count();
      const replies: Reply[] = [];
      for (const attempt of attempts) replies.push(await postLogin(fx(), attempt));

      for (const reply of replies) {
        expect(reply.status).toBe(200);
        expect(reply.headers['cache-control']).toBe('no-store');
        expect(reply.body).toEqual({
          success: false,
          message: LOGIN_FAILURE,
          message_key: LOGIN_FAILURE,
        });
        expect(reply.cookies.size).toBe(0);
        expect(reply.text).not.toContain('access_token');
      }
      expect(await fx().database.main.userSession.count()).toBe(sessionsBefore);
      for (const account of [wrong, disabled, deleted, noPassword]) {
        const stored = await fx().database.main.user.findUniqueOrThrow({ where: { id: account.userId } });
        expect(stored.last_login_at).toBe(0n);
      }
      // No elapsed-time assertion: the fixed dummy Argon2id verification protects
      // the missing-account work factor without making CI timing flaky.
    });

    it('rejects malformed, oversized and non-JSON login input before issuing state', async () => {
      const username = `login-invalid-${userSeq += 1}`;
      await accountAs(username, { password: argonHash });
      const invalidBodies: unknown[] = [
        [],
        {},
        { username, password: 42 },
        { username, password: false },
        { username: '', password: LOGIN_PASSWORD },
        { username, password: '' },
        { username: 'x'.repeat(257), password: LOGIN_PASSWORD },
        { username, password: 'x'.repeat(513) },
      ];
      const before = await fx().database.main.userSession.count();
      for (const body of invalidBodies) {
        const reply = await postLogin(fx(), body);
        expect(reply.status).toBe(200);
        expect(reply.body).toEqual({
          success: false,
          message: 'Invalid parameters',
          message_key: 'Invalid parameters',
        });
        expect(reply.cookies.size).toBe(0);
      }
      const simpleCrossOrigin = await request(fx(), 'POST', '/api/user/login', {
        headers: { 'content-type': 'text/plain', origin: 'https://attacker.example' },
        body: JSON.stringify({ username, password: LOGIN_PASSWORD }),
      });
      expect(simpleCrossOrigin.status).toBe(415);
      expect(simpleCrossOrigin.body.code).toBe('AUTH_UNSUPPORTED_MEDIA_TYPE');
      const missingType = await request(fx(), 'POST', '/api/user/login', {
        body: JSON.stringify({ username, password: LOGIN_PASSWORD }),
      });
      expect(missingType.status).toBe(415);
      expect(missingType.body.code).toBe('AUTH_UNSUPPORTED_MEDIA_TYPE');
      expect(await fx().database.main.userSession.count()).toBe(before);
    });

    it('honors the persisted password-login switch and reports encryption disabled', async () => {
      const username = `login-disabled-setting-${userSeq += 1}`;
      const { userId } = await accountAs(username, { password: argonHash });
      const key = await request(fx(), 'GET', '/api/user/login/encryption-key');
      expect(key.status).toBe(200);
      expect(key.body).toEqual({ success: true, message: '', data: { enabled: false } });
      expect(key.headers['cache-control']).toBe('no-store');

      await fx().database.main.option.create({ data: { key: 'PasswordLoginEnabled', value: 'false' } });
      try {
        const reply = await postLogin(fx(), { username, password: LOGIN_PASSWORD });
        expect(reply.status).toBe(200);
        expect(reply.body).toEqual({
          success: false,
          message: 'Password login has been disabled by administrator',
          message_key: 'Password login has been disabled by administrator',
        });
        expect(reply.cookies.size).toBe(0);
        expect(await fx().database.main.userSession.count({ where: { user_id: userId } })).toBe(0);
      } finally {
        await fx().database.main.option.delete({ where: { key: 'PasswordLoginEnabled' } });
      }
    });

    it('rejects cross-site form verification on both aliases without consuming the challenge', async () => {
      const totp = await totpAccount('login-verification-form');
      const challengeReply = await challenge(totp.username);
      const token = challengeReply.body.data.flow_token as string;
      const flow = await fx().database.main.authFlow.findFirstOrThrow({
        where: { user_id: totp.userId, purpose: 'login_verification' },
      });
      for (const path of ['/api/user/login/verify', '/api/user/login/2fa']) {
        const attack = await request(fx(), 'POST', path, {
          headers: {
            'content-type': 'application/x-www-form-urlencoded; charset=UTF-8',
            origin: 'https://attacker.example',
          },
          body: new URLSearchParams({ flow_token: token, code: totpCode() }).toString(),
        });
        expect(attack.status).toBe(415);
        expect(attack.body).toEqual({
          success: false,
          code: 'AUTH_UNSUPPORTED_MEDIA_TYPE',
          message: 'Unsupported Media Type',
        });
        expect(attack.headers['cache-control']).toBe('no-store');
        expect(attack.cookies.size).toBe(0);
      }
      expect((await fx().database.main.authFlow.findUniqueOrThrow({ where: { id: flow.id } })).consumed_at).toBeNull();
      expect(await fx().database.main.userSession.count({ where: { user_id: totp.userId } })).toBe(0);
    });

    it('issues a hashed one-time challenge and completes TOTP login through the 2fa alias', async () => {
      const totp = await totpAccount('login-totp-success');
      await addPasskey(totp.userId);
      const before = Date.now();
      const reply = await challenge(totp.username);
      const data = reply.body.data as {
        require_verification: boolean;
        flow_token: string;
        expires_at: number;
        methods: { method: string; available: boolean; reason?: string }[];
      };
      expect(reply.status).toBe(200);
      expect(reply.headers['cache-control']).toBe('no-store');
      expect(reply.cookies.size).toBe(0);
      expect(reply.body.success).toBe(true);
      expect(data.require_verification).toBe(true);
      expect(data.flow_token).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(data.expires_at).toBeGreaterThanOrEqual(Math.floor((before + 299_000) / 1000));
      expect(data.expires_at).toBeLessThanOrEqual(Math.floor((Date.now() + 300_000) / 1000));
      expect(data.methods).toEqual([
        { method: '2fa', available: true },
        { method: 'passkey', available: false, reason: 'Passkey authentication is disabled.' },
      ]);
      expect(await fx().database.main.userSession.count({ where: { user_id: totp.userId } })).toBe(0);
      expect((await fx().database.main.user.findUniqueOrThrow({ where: { id: totp.userId } })).last_login_at).toBe(0n);

      const flow = await fx().database.main.authFlow.findFirstOrThrow({
        where: { user_id: totp.userId, purpose: 'login_verification' },
      });
      expect(flow.token_hash).toHaveLength(64);
      expect(flow.token_hash).not.toBe(data.flow_token);
      expect(flow.payload).toBe('{"auth_version":1,"login_method":"password"}');
      expect(flow.expires_at.getTime()).toBeGreaterThanOrEqual(data.expires_at * 1000);
      expect(flow.expires_at.getTime()).toBeLessThan(data.expires_at * 1000 + 1000);
      expect(flow.consumed_at).toBeNull();

      const mismatch = await postVerification(fx(), data.flow_token, totpCode(), 'passkey');
      expect(mismatch.body).toEqual({
        success: false,
        code: 'SECURITY_PROOF_METHOD_MISMATCH',
        message: 'This verification method is not allowed for this action.',
        message_key: 'This verification method is not allowed for this action.',
      });
      expect((await fx().database.main.twoFA.findUniqueOrThrow({ where: { user_id: totp.userId } })).failed_attempts).toBe(0);

      const code = totpCode();
      const succeeded = await postVerification(
        fx(), data.flow_token, `${code.slice(0, 2)} ${code.slice(2)}`, undefined, '/api/user/login/2fa',
      );
      expect(succeeded.status).toBe(200);
      expect(succeeded.body.success).toBe(true);
      expect(succeeded.body.data.session.login_method).toBe('password');
      expect(succeeded.cookies.get(REFRESH_COOKIE_NAME)).toBeTruthy();
      expect(await parseAccessToken(succeeded.body.data.access_token)).toEqual({
        userId: totp.userId,
        sessionId: succeeded.body.data.session.sid,
        userAuthVersion: 1,
        sessionVersion: 1,
      });
      expect(await fx().database.main.userSession.count({ where: { user_id: totp.userId } })).toBe(1);
      expect((await fx().database.main.user.findUniqueOrThrow({ where: { id: totp.userId } })).last_login_at).toBeGreaterThan(0n);
      const used = await fx().database.main.twoFA.findUniqueOrThrow({ where: { user_id: totp.userId } });
      expect(used.failed_attempts).toBe(0);
      expect(used.locked_until).toBeNull();
      expect(used.last_used_at).not.toBeNull();
      expect((await fx().database.main.authFlow.findUniqueOrThrow({ where: { id: flow.id } })).consumed_at).not.toBeNull();

      const replay = await postVerification(fx(), data.flow_token, code);
      expect(replay.body).toEqual({
        success: false,
        code: 'AUTH_FLOW_INVALID',
        message: 'Verification flow expired',
        message_key: 'Verification flow expired',
      });
      expect(await fx().database.main.userSession.count({ where: { user_id: totp.userId } })).toBe(1);
    });

    it('propagates TWOFA_NOT_ENABLED when the factor disappears after policy validation', async () => {
      const totp = await totpAccount('login-totp-disappeared');
      const reply = await challenge(totp.username);
      const token = reply.body.data.flow_token as string;
      const spy = jest.spyOn(twoFAStore, 'getTwoFAByUserId').mockResolvedValueOnce(null);
      try {
        const disappeared = await postVerification(fx(), token, totpCode());
        expect(disappeared.status).toBe(200);
        expect(disappeared.body).toEqual({
          success: false,
          code: 'TWOFA_NOT_ENABLED',
          message: 'Two-factor authentication is not enabled.',
          message_key: 'Two-factor authentication is not enabled.',
        });
      } finally {
        spy.mockRestore();
      }
      expect(await fx().database.main.userSession.count({ where: { user_id: totp.userId } })).toBe(0);
    });

    it('validates the full user before writing a verified-login refresh cookie', async () => {
      const totp = await totpAccount('login-verification-user-snapshot');
      const reply = await challenge(totp.username);
      const token = reply.body.data.flow_token as string;
      const original = fx().verification.verifyLoginCode.bind(fx().verification);
      const spy = jest.spyOn(fx().verification, 'verifyLoginCode').mockImplementationOnce(async (...args) => {
        const bundle = await original(...args);
        await fx().database.main.user.update({
          where: { id: totp.userId },
          data: { deleted_at: new Date() },
        });
        return bundle;
      });
      try {
        const failed = await postVerification(fx(), token, totpCode());
        expect(failed.status).toBe(401);
        expect(failed.body).toEqual({ success: false, code: 'AUTH_UNAUTHORIZED', message: 'Unauthorized' });
        expect(failed.cookies.size).toBe(0);
      } finally {
        spy.mockRestore();
      }
    });

    it('counts each malformed or incorrect code once and enforces a non-extending lockout', async () => {
      const totp = await totpAccount('login-totp-lockout');
      const reply = await challenge(totp.username);
      const token = reply.body.data.flow_token as string;
      const flow = await fx().database.main.authFlow.findFirstOrThrow({
        where: { user_id: totp.userId, purpose: 'login_verification' },
      });
      const codes = ['malformed!', invalidTotpCode(), 'bad-input!', '12345x', '------'];
      for (const [index, code] of codes.entries()) {
        const failed = await postVerification(fx(), token, code);
        expect(failed.body).toEqual({
          success: false,
          code: 'SECURITY_VERIFICATION_FAILED',
          message: 'Verification failed. Please try again.',
          message_key: 'Verification failed. Please try again.',
        });
        const state = await fx().database.main.twoFA.findUniqueOrThrow({ where: { user_id: totp.userId } });
        expect(state.failed_attempts).toBe(index + 1);
        expect((await fx().database.main.authFlow.findUniqueOrThrow({ where: { id: flow.id } })).consumed_at).toBeNull();
      }

      const locked = await fx().database.main.twoFA.findUniqueOrThrow({ where: { user_id: totp.userId } });
      expect(locked.failed_attempts).toBe(5);
      expect(locked.locked_until!.getTime()).toBeGreaterThan(Date.now());
      const blocked = await postVerification(fx(), token, totpCode());
      expect(blocked.body).toEqual({
        success: false,
        code: 'SECURITY_METHOD_UNAVAILABLE',
        message: 'This verification method is currently unavailable.',
        message_key: 'This verification method is currently unavailable.',
      });
      const unchanged = await fx().database.main.twoFA.findUniqueOrThrow({ where: { user_id: totp.userId } });
      expect(unchanged.locked_until).toEqual(locked.locked_until);
      expect(unchanged.failed_attempts).toBe(5);

      await fx().database.main.twoFA.update({
        where: { user_id: totp.userId },
        data: { locked_until: new Date(Date.now() - 1000) },
      });
      const afterExpiry = await postVerification(fx(), token, 'malformed!');
      expect(afterExpiry.body.code).toBe('SECURITY_VERIFICATION_FAILED');
      const reset = await fx().database.main.twoFA.findUniqueOrThrow({ where: { user_id: totp.userId } });
      expect(reset.failed_attempts).toBe(1);
      expect(reset.locked_until).toBeNull();
      expect(await fx().database.main.userSession.count({ where: { user_id: totp.userId } })).toBe(0);
    });

    it('normalizes backup codes and spends each code only once', async () => {
      const totp = await totpAccount('login-backup-code');
      const backup = await fx().database.main.twoFABackupCode.create({
        data: {
          user_id: totp.userId,
          code_hash: await password2Hash('ABCD-EFGH'),
          is_used: false,
          created_at: new Date(),
        },
      });
      const reply = await challenge(totp.username);
      const succeeded = await postVerification(fx(), reply.body.data.flow_token, 'abcdefgh');
      expect(succeeded.body.success).toBe(true);
      const used = await fx().database.main.twoFABackupCode.findUniqueOrThrow({ where: { id: backup.id } });
      expect(used.is_used).toBe(true);
      expect(used.used_at).not.toBeNull();
      const state = await fx().database.main.twoFA.findUniqueOrThrow({ where: { user_id: totp.userId } });
      expect(state.failed_attempts).toBe(0);
      expect(state.locked_until).toBeNull();
      expect(state.last_used_at).not.toBeNull();

      const second = await challenge(totp.username);
      const replay = await postVerification(fx(), second.body.data.flow_token, 'ABCD-EFGH');
      expect(replay.body.code).toBe('SECURITY_VERIFICATION_FAILED');
      expect((await fx().database.main.twoFA.findUniqueOrThrow({ where: { user_id: totp.userId } })).failed_attempts).toBe(1);
      expect(await fx().database.main.userSession.count({ where: { user_id: totp.userId } })).toBe(1);
    });

    it('rejects unknown and expired flows before checking the verification code', async () => {
      const totp = await totpAccount('login-flow-expiry');
      const reply = await challenge(totp.username);
      const token = reply.body.data.flow_token as string;
      const expected = {
        success: false,
        code: 'AUTH_FLOW_INVALID',
        message: 'Verification flow expired',
        message_key: 'Verification flow expired',
      };
      const unknown = await postVerification(fx(), randomBytes(32).toString('base64url'), totpCode());
      expect(unknown.body).toEqual(expected);
      const flow = await fx().database.main.authFlow.findFirstOrThrow({
        where: { user_id: totp.userId, purpose: 'login_verification' },
      });
      await fx().database.main.authFlow.update({
        where: { id: flow.id },
        data: { expires_at: new Date(Date.now() - 1000) },
      });
      const expired = await postVerification(fx(), token, totpCode());
      expect(expired.body).toEqual(expected);
      const state = await fx().database.main.twoFA.findUniqueOrThrow({ where: { user_id: totp.userId } });
      expect(state.failed_attempts).toBe(0);
      expect(state.last_used_at).toBeNull();
      expect((await fx().database.main.authFlow.findUniqueOrThrow({ where: { id: flow.id } })).consumed_at).toBeNull();
      expect(await fx().database.main.userSession.count({ where: { user_id: totp.userId } })).toBe(0);
    });

    it('rejects disabled accounts and auth-version changes with plain 401 bodies', async () => {
      const totp = await totpAccount('login-account-changed');
      const reply = await challenge(totp.username);
      const token = reply.body.data.flow_token as string;
      const flow = await fx().database.main.authFlow.findFirstOrThrow({
        where: { user_id: totp.userId, purpose: 'login_verification' },
      });
      const expected = { success: false, code: 'AUTH_UNAUTHORIZED', message: 'Unauthorized' };
      await fx().database.main.user.update({
        where: { id: totp.userId },
        data: { status: 2 },
      });
      const disabled = await postVerification(fx(), token, totpCode());
      expect(disabled.status).toBe(401);
      expect(disabled.body).toEqual(expected);
      await fx().database.main.user.update({
        where: { id: totp.userId },
        data: { status: 1, auth_version: { increment: 1 } },
      });
      const changed = await postVerification(fx(), token, totpCode());
      expect(changed.status).toBe(401);
      expect(changed.body).toEqual(expected);
      expect((await fx().database.main.authFlow.findUniqueOrThrow({ where: { id: flow.id } })).consumed_at).toBeNull();
      expect((await fx().database.main.twoFA.findUniqueOrThrow({ where: { user_id: totp.userId } })).last_used_at).toBeNull();
      expect(await fx().database.main.userSession.count({ where: { user_id: totp.userId } })).toBe(0);
    });

    it('refuses passkey-only and newly locked accounts without issuing a challenge', async () => {
      const passkey = await account('login-passkey-only', { password: argonHash });
      await addPasskey(passkey.userId);
      const passkeyReply = await challenge(passkey.username);
      expect(passkeyReply.body).toEqual({
        success: false,
        code: 'SECURITY_METHOD_UNAVAILABLE',
        message: 'This verification method is currently unavailable.',
        message_key: 'This verification method is currently unavailable.',
      });
      expect(passkeyReply.cookies.size).toBe(0);
      expect(await fx().database.main.authFlow.count({ where: { user_id: passkey.userId } })).toBe(0);

      const locked = await totpAccount('login-totp-already-locked');
      await fx().database.main.twoFA.update({
        where: { user_id: locked.userId },
        data: { failed_attempts: 5, locked_until: new Date(Date.now() + 300_000) },
      });
      const lockedReply = await challenge(locked.username);
      expect(lockedReply.body).toEqual(passkeyReply.body);
      expect(await fx().database.main.authFlow.count({ where: { user_id: locked.userId } })).toBe(0);
      expect(await fx().database.main.userSession.count({ where: { user_id: passkey.userId } })).toBe(0);
      expect(await fx().database.main.userSession.count({ where: { user_id: locked.userId } })).toBe(0);
    });

    it('rolls back flow consumption when active or issuance session caps reject completion', async () => {
      const now = nowSeconds();
      const rows = (userId: number, count: number, expiresAt: number) => Array.from({ length: count }, (_, index) => ({
        sid: `cap-${userId}-${index}`,
        user_id: userId,
        version: 1n,
        user_auth_version: 1n,
        status: USER_SESSION_STATUS_ACTIVE,
        refresh_hash: createHash('sha256').update(`cap-${userId}-${index}`).digest('hex'),
        previous_refresh_hash: '',
        previous_valid_until: 0n,
        login_method: 'password',
        ip: '',
        user_agent: '',
        created_at: BigInt(now),
        last_active_at: BigInt(now),
        expires_at: BigInt(expiresAt),
        revoked_at: 0n,
        revoked_reason: '',
      }));

      const active = await totpAccount('login-active-session-cap');
      await fx().database.main.userSession.createMany({ data: rows(active.userId, 50, now + 3600) });
      const activeChallenge = await challenge(active.username);
      const activeReply = await postVerification(fx(), activeChallenge.body.data.flow_token, totpCode());
      expect(activeReply.status).toBe(409);
      expect(activeReply.body).toEqual({ success: false, code: 'AUTH_SESSION_LIMIT', message: 'Conflict' });
      const activeFlow = await fx().database.main.authFlow.findFirstOrThrow({
        where: { user_id: active.userId, purpose: 'login_verification' },
      });
      expect(activeFlow.consumed_at).toBeNull();
      expect(await fx().database.main.userSession.count({ where: { user_id: active.userId } })).toBe(50);

      const issuance = await totpAccount('login-issuance-session-cap');
      await fx().database.main.userSession.createMany({ data: rows(issuance.userId, 100, now - 1) });
      const issuanceChallenge = await challenge(issuance.username);
      const issuanceReply = await postVerification(fx(), issuanceChallenge.body.data.flow_token, totpCode());
      expect(issuanceReply.status).toBe(429);
      expect(issuanceReply.body).toEqual({
        success: false,
        code: 'AUTH_SESSION_ISSUANCE_LIMIT',
        message: 'Too Many Requests',
      });
      const issuanceFlow = await fx().database.main.authFlow.findFirstOrThrow({
        where: { user_id: issuance.userId, purpose: 'login_verification' },
      });
      expect(issuanceFlow.consumed_at).toBeNull();
      expect(await fx().database.main.userSession.count({ where: { user_id: issuance.userId } })).toBe(100);
    }, 30_000);

    it('allows exactly one concurrent verification to consume a flow', async () => {
      const totp = await totpAccount('login-concurrent-verification');
      const reply = await challenge(totp.username);
      const token = reply.body.data.flow_token as string;
      const code = totpCode();
      const replies = await Promise.all([
        postVerification(fx(), token, code),
        postVerification(fx(), token, code),
      ]);
      expect(replies.filter((item) => item.body.success === true)).toHaveLength(1);
      const refused = replies.filter((item) => item.body.success === false);
      expect(refused).toHaveLength(1);
      expect(refused[0].body.code).toBe('AUTH_FLOW_INVALID');
      expect(await fx().database.main.userSession.count({ where: { user_id: totp.userId } })).toBe(1);
      const flow = await fx().database.main.authFlow.findFirstOrThrow({
        where: { user_id: totp.userId, purpose: 'login_verification' },
      });
      expect(flow.consumed_at).not.toBeNull();
    });

    it('validates verification request shapes before touching a flow', async () => {
      const flowsBefore = await fx().database.main.authFlow.count({ where: { purpose: 'login_verification' } });
      const sessionsBefore = await fx().database.main.userSession.count();
      const invalid = [
        [],
        { flow_token: 1, code: '123456' },
        { flow_token: 'token', code: {} },
        { flow_token: 'token', code: '123456', method: false },
        { flow_token: '', code: '123456' },
        { flow_token: 'token', code: '' },
      ];
      for (const body of invalid) {
        const reply = await request(fx(), 'POST', '/api/user/login/verify', {
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
        expect(reply.body).toEqual({
          success: false,
          message: 'Invalid parameters',
          message_key: 'Invalid parameters',
        });
        expect(reply.cookies.size).toBe(0);
      }
      expect(await fx().database.main.authFlow.count({ where: { purpose: 'login_verification' } })).toBe(flowsBefore);
      expect(await fx().database.main.userSession.count()).toBe(sessionsBefore);
    });
  });
}

let sqlite: Fixture | null = null;
let sqliteSecure: Fixture | null = null;
let sqliteEncrypted: Fixture | null = null;
let sqliteLimited: Fixture | null = null;
let sqliteUnlimited: Fixture | null = null;
let pg: Fixture | null = null;
let pgDatabaseName = '';

beforeAll(async () => {
  sqlite = await startSqliteFixture();
  // The mode that turns the origin gate on: `Secure` cookies and therefore a
  // browser that can be told which origin may drive the cookie routes.
  sqliteSecure = await startSqliteFixture({
    SESSION_COOKIE_SECURE: 'true',
    SESSION_COOKIE_TRUSTED_URL: 'https://console.example.com',
  });
  sqliteEncrypted = await startSqliteFixture({ PASSWORD_LOGIN_ENCRYPTION_ENABLED: 'true' });
  sqliteLimited = await startSqliteFixture({
    CRITICAL_RATE_LIMIT: '2',
    TRUSTED_PROXIES: '127.0.0.1',
  });
  sqliteUnlimited = await startSqliteFixture({ CRITICAL_RATE_LIMIT_ENABLE: 'false' });
}, 240_000);

afterAll(async () => {
  await sqlite?.close();
  await sqliteSecure?.close();
  await sqliteEncrypted?.close();
  await sqliteLimited?.close();
  await sqliteUnlimited?.close();
  await pg?.close();
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

describeSessionHttp('SQLite', () => sqlite);

describe('critical rate limiting over HTTP', () => {
  const limited = (): Fixture => {
    if (!sqliteLimited) throw new Error('the rate-limited SQLite gateway never started');
    return sqliteLimited;
  };
  const unlimited = (): Fixture => {
    if (!sqliteUnlimited) throw new Error('the unlimited SQLite gateway never started');
    return sqliteUnlimited;
  };
  const forwarded = (ip: string): Record<string, string> => ({ 'x-forwarded-for': ip });

  beforeAll(async () => {
    argonHash ??= await hashAccountPassword(LOGIN_PASSWORD);
  }, 60_000);

  it('counts failed logins and blocks the handler before it can issue a session', async () => {
    const username = `rate-limit-login-${randomUUID()}`;
    const created = await limited().database.main.user.create({
      data: seedUser(username, { password: argonHash }),
    });
    const userId = Number(created.id);
    const headers = forwarded('198.51.100.11');
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const failure = await request(limited(), 'POST', '/api/user/login', {
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({ username, password: 'wrong-password-secret' }),
      });
      expect(failure.status).toBe(200);
      expect(failure.body.message).toBe(LOGIN_FAILURE);
    }

    const blocked = await request(limited(), 'POST', '/api/user/login', {
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ username, password: LOGIN_PASSWORD }),
    });
    expect(blocked.status).toBe(429);
    expect(blocked.text).toBe('');
    expect(blocked.headers['retry-after']).toBe('1200');
    expect(blocked.cookies.size).toBe(0);
    expect(await limited().database.main.userSession.count({ where: { user_id: userId } })).toBe(0);

    const key = await request(limited(), 'GET', '/api/user/login/encryption-key', { headers });
    expect(key.status).toBe(200);
    expect(key.headers['cache-control']).toBe('no-store');
  });

  it('shares the IP bucket across login, refresh and logout while isolating other clients', async () => {
    const headers = forwarded('198.51.100.12');
    const refresh = await request(limited(), 'POST', '/api/user/auth/refresh', { headers });
    expect(refresh.status).toBe(401);
    const logout = await request(limited(), 'POST', '/api/user/auth/logout', { headers });
    expect(logout.status).toBe(200);

    const blocked = await request(limited(), 'POST', '/api/user/auth/refresh', { headers });
    expect(blocked.status).toBe(429);
    expect(blocked.text).toBe('');
    expect(blocked.headers['retry-after']).toBe('1200');
    expect(blocked.cookies.size).toBe(0);

    const login = await request(limited(), 'POST', '/api/user/login', {
      headers: { ...forwarded('198.51.100.13'), 'content-type': 'application/json' },
      body: '{}',
    });
    expect(login.status).toBe(200);
    expect(login.body.message).toBe('Invalid parameters');
  });

  it('uses X-Real-IP for a trusted proxy when X-Forwarded-For is absent', async () => {
    const headers = { 'x-real-ip': '198.51.100.20' };
    expect((await request(limited(), 'POST', '/api/user/auth/refresh', { headers })).status).toBe(401);
    expect((await request(limited(), 'POST', '/api/user/auth/logout', { headers })).status).toBe(200);

    const blocked = await request(limited(), 'POST', '/api/user/auth/refresh', { headers });
    expect(blocked.status).toBe(429);
    expect(blocked.text).toBe('');
    expect(blocked.headers['retry-after']).toBe('1200');
  });

  it('shares one bucket across equivalent IPv6 and IPv4-mapped spellings', async () => {
    const ipv6Expanded = forwarded('2001:0DB8:0:0:0:0:0:21');
    const ipv6Compressed = forwarded('2001:db8::21');
    expect((await request(limited(), 'POST', '/api/user/auth/refresh', { headers: ipv6Expanded })).status)
      .toBe(401);
    expect((await request(limited(), 'POST', '/api/user/auth/logout', { headers: ipv6Compressed })).status)
      .toBe(200);
    expect((await request(limited(), 'POST', '/api/user/auth/refresh', { headers: ipv6Expanded })).status)
      .toBe(429);
    expect((await request(limited(), 'POST', '/api/user/auth/refresh', { headers: forwarded('2001:db8::22') })).status)
      .toBe(401);

    const mappedDotted = forwarded('::ffff:198.51.100.22');
    const mappedHex = forwarded('0:0:0:0:0:FFFF:C633:6416');
    expect((await request(limited(), 'POST', '/api/user/auth/refresh', { headers: mappedDotted })).status)
      .toBe(401);
    expect((await request(limited(), 'POST', '/api/user/auth/logout', { headers: mappedHex })).status)
      .toBe(200);
    expect((await request(limited(), 'POST', '/api/user/auth/refresh', { headers: mappedDotted })).status)
      .toBe(429);
  });

  it('returns the empty 429 before malformed or oversized JSON reaches the body parser', async () => {
    for (const [ip, body] of [
      ['198.51.100.30', '{"username":'],
      ['198.51.100.31', JSON.stringify({ username: 'x'.repeat(110_000) })],
    ] as const) {
      const headers = forwarded(ip);
      expect((await request(limited(), 'POST', '/api/user/auth/refresh', { headers })).status).toBe(401);
      expect((await request(limited(), 'POST', '/api/user/auth/refresh', { headers })).status).toBe(401);

      const blocked = await request(limited(), 'POST', '/api/user/login', {
        headers: { ...headers, 'content-type': 'application/json' },
        body,
      });
      expect(blocked.status).toBe(429);
      expect(blocked.text).toBe('');
      expect(blocked.headers['retry-after']).toBe('1200');
    }

    const parsed = await request(limited(), 'POST', '/api/user/login', {
      headers: { ...forwarded('198.51.100.32'), 'content-type': 'application/json' },
      body: '{"username":',
    });
    expect(parsed.status).toBe(400);
  });

  it('shares the login bucket across both verification aliases before parsing their bodies', async () => {
    for (const [ip, body] of [
      ['198.51.100.33', '{"flow_token":'],
      ['198.51.100.34', JSON.stringify({ flow_token: 'x'.repeat(110_000), code: '123456' })],
    ] as const) {
      const headers = forwarded(ip);
      for (const route of ['/api/user/login/2fa', '/api/user/login/verify']) {
        const reply = await request(limited(), 'POST', route, {
          headers: { ...headers, 'content-type': 'application/json' },
          body: JSON.stringify({ flow_token: 'unknown-flow', code: '123456' }),
        });
        expect(reply.status).toBe(200);
        expect(reply.body.code).toBe('AUTH_FLOW_INVALID');
      }
      const blocked = await request(limited(), 'POST', '/api/user/login/2fa', {
        headers: { ...headers, 'content-type': 'application/json' },
        body,
      });
      expect(blocked.status).toBe(429);
      expect(blocked.text).toBe('');
      expect(blocked.headers['retry-after']).toBe('1200');
    }
  });

  it('admits exactly the configured number of concurrent requests', async () => {
    const headers = forwarded('198.51.100.14');
    const replies = await Promise.all(Array.from({ length: 6 }, () =>
      request(limited(), 'POST', '/api/user/auth/refresh', { headers })
    ));
    expect(replies.filter((reply) => reply.status === 401)).toHaveLength(2);
    expect(replies.filter((reply) => reply.status === 429)).toHaveLength(4);
    for (const reply of replies.filter((item) => item.status === 429)) {
      expect(reply.text).toBe('');
      expect(reply.headers['retry-after']).toBe('1200');
    }
  });

  it('honors CRITICAL_RATE_LIMIT_ENABLE=false', async () => {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const reply = await postLogin(unlimited(), {});
      expect(reply.status).toBe(200);
      expect(reply.body.message).toBe('Invalid parameters');
    }
  });
});

describe('Turnstile protection on the real login route', () => {
  const fx = (): Fixture => {
    if (!sqlite) throw new Error('the SQLite gateway never started');
    return sqlite;
  };
  const secret = 'turnstile-secret-that-must-not-be-logged';
  const token = 'turnstile-token-that-must-not-be-logged';
  let userId: number;
  let username: string;

  beforeAll(async () => {
    argonHash ??= await hashAccountPassword(LOGIN_PASSWORD);
    username = `login-turnstile-${randomUUID()}`;
    const created = await fx().database.main.user.create({
      data: seedUser(username, { password: argonHash }),
    });
    userId = Number(created.id);
    await fx().database.main.option.createMany({
      data: [
        { key: 'TurnstileCheckEnabled', value: 'true' },
        { key: 'TurnstileSecretKey', value: secret },
      ],
    });
  }, 60_000);

  afterAll(async () => {
    await fx().database.main.option.deleteMany({
      where: { key: { in: ['TurnstileCheckEnabled', 'TurnstileSecretKey'] } },
    });
  });

  it('does not call siteverify or require a token when the persisted switch is off', async () => {
    await fx().database.main.option.update({
      where: { key: 'TurnstileCheckEnabled' },
      data: { value: 'false' },
    });
    const intercepted = interceptSiteverify(async () => {
      throw new Error('siteverify must not be called');
    });
    try {
      const reply = await postLogin(fx(), {});
      expect(reply.status).toBe(200);
      expect(reply.body.message).toBe('Invalid parameters');
      expect(intercepted.calls).toHaveLength(0);
    } finally {
      intercepted.restore();
      await fx().database.main.option.update({
        where: { key: 'TurnstileCheckEnabled' },
        data: { value: 'true' },
      });
    }
  });

  it('does not apply Turnstile to either login verification alias', async () => {
    const intercepted = interceptSiteverify(async () => {
      throw new Error('siteverify must not be called for a verification challenge');
    });
    try {
      for (const route of ['/api/user/login/2fa', '/api/user/login/verify']) {
        const reply = await request(fx(), 'POST', route, {
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ flow_token: 'unknown-flow', code: '123456' }),
        });
        expect(reply.status).toBe(200);
        expect(reply.body.code).toBe('AUTH_FLOW_INVALID');
      }
      expect(intercepted.calls).toHaveLength(0);
    } finally {
      intercepted.restore();
    }
  });

  it('rejects a missing token before password authentication or siteverify', async () => {
    const intercepted = interceptSiteverify(async () => {
      throw new Error('siteverify must not be called');
    });
    try {
      const reply = await postLogin(fx(), { username, password: LOGIN_PASSWORD });
      expect(reply.status).toBe(200);
      expect(reply.body).toEqual({
        success: false,
        message: 'Turnstile token is empty',
        message_key: 'Turnstile token is empty',
      });
      expect(reply.headers['cache-control']).toContain('no-store');
      expect(reply.cookies.size).toBe(0);
      expect(intercepted.calls).toHaveLength(0);
      expect(await fx().database.main.userSession.count({ where: { user_id: userId } })).toBe(0);
    } finally {
      intercepted.restore();
    }
  });

  it('posts the secret, token and canonical client IP before issuing a session', async () => {
    const intercepted = interceptSiteverify(async () =>
      new Response(JSON.stringify({ success: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    try {
      const reply = await request(fx(), 'POST', `/api/user/login?turnstile=${encodeURIComponent(token)}`, {
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username, password: LOGIN_PASSWORD }),
      });
      expect(reply.status).toBe(200);
      expect(reply.body.success).toBe(true);
      expect(reply.cookies.has(REFRESH_COOKIE_NAME)).toBe(true);
      expect(intercepted.calls).toHaveLength(1);
      const call = intercepted.calls[0]!;
      expect(call.url).toBe('https://challenges.cloudflare.com/turnstile/v0/siteverify');
      expect(call.init.method).toBe('POST');
      expect(new URLSearchParams(String(call.init.body))).toEqual(new URLSearchParams({
        secret,
        response: token,
        remoteip: '127.0.0.1',
      }));
      expect(reply.text).not.toContain(secret);
      expect(reply.text).not.toContain(token);
    } finally {
      intercepted.restore();
    }
  });

  it('fails closed when Cloudflare rejects the token', async () => {
    const intercepted = interceptSiteverify(async () =>
      new Response(JSON.stringify({ success: false, 'error-codes': ['invalid-input-response'] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    const before = await fx().database.main.userSession.count({ where: { user_id: userId } });
    try {
      const reply = await request(fx(), 'POST', `/api/user/login?turnstile=${encodeURIComponent(token)}`, {
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username, password: LOGIN_PASSWORD }),
      });
      expect(reply.status).toBe(200);
      expect(reply.body).toEqual({
        success: false,
        message: 'Turnstile verification failed, please refresh and try again!',
        message_key: 'Turnstile verification failed, please refresh and try again!',
      });
      expect(reply.cookies.size).toBe(0);
      expect(await fx().database.main.userSession.count({ where: { user_id: userId } })).toBe(before);
    } finally {
      intercepted.restore();
    }
  });

  it('returns a safe service error for network and malformed responses without logging credentials', async () => {
    const logged: string[] = [];
    setLogWriters(
      { write: (text) => logged.push(text) },
      { write: (text) => logged.push(text) },
    );
    try {
      for (const handler of [
        async () => { throw new TypeError('fetch failed'); },
        async () => new Response('not-json', { status: 200 }),
      ]) {
        const intercepted = interceptSiteverify(handler);
        try {
          const reply = await request(fx(), 'POST', `/api/user/login?turnstile=${encodeURIComponent(token)}`, {
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ username, password: LOGIN_PASSWORD }),
          });
          expect(reply.status).toBe(200);
          expect(reply.body).toEqual({
            success: false,
            message: 'Turnstile verification service is unavailable',
          });
          expect(reply.cookies.size).toBe(0);
        } finally {
          intercepted.restore();
        }
      }
      const written = logged.join('\n');
      expect(written).toContain('Turnstile verification request failed');
      expect(written).not.toContain(secret);
      expect(written).not.toContain(token);
      expect(written).toContain('turnstile=%2A%2A%2Amasked%2A%2A%2A');
      expect(written).not.toContain(LOGIN_PASSWORD);
    } finally {
      setLogWriters(
        { write: (text) => process.stdout.write(text) },
        { write: (text) => process.stderr.write(text) },
      );
    }
  });

  it('uses the anonymous body limit after rate limiting and before siteverify', async () => {
    const intercepted = interceptSiteverify(async () =>
      new Response(JSON.stringify({ success: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    try {
      const withinLimit = await request(fx(), 'POST', `/api/user/login?turnstile=${encodeURIComponent(token)}`, {
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'x'.repeat(110_000), password: LOGIN_PASSWORD }),
      });
      expect(withinLimit.status).toBe(200);
      expect(withinLimit.body.message).toBe('Invalid parameters');
      expect(intercepted.calls).toHaveLength(1);

      const oversized = await request(fx(), 'POST', `/api/user/login?turnstile=${encodeURIComponent(token)}`, {
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'x'.repeat(600_000), password: LOGIN_PASSWORD }),
      });
      expect(oversized).toMatchObject({ status: 413, body: '' });
      expect(intercepted.calls).toHaveLength(1);
    } finally {
      intercepted.restore();
    }
  });
});

/** The browser password-envelope path, including the persisted server key. */
describe('password login with PASSWORD_LOGIN_ENCRYPTION_ENABLED=true', () => {
  const fx = (): Fixture => {
    if (!sqliteEncrypted) throw new Error('the encrypted-login gateway never started');
    return sqliteEncrypted;
  };
  let userSeq = 7_400_000;

  beforeAll(async () => {
    argonHash ??= await hashAccountPassword(LOGIN_PASSWORD);
  }, 60_000);

  async function account(name: string): Promise<{ userId: number; username: string }> {
    userSeq += 1;
    const username = `${name}-${userSeq}`;
    const created = await fx().database.main.user.create({
      data: seedUser(username, { password: argonHash }),
    });
    return { userId: Number(created.id), username };
  }

  it('publishes the persisted active key and accepts both v1 and v2 envelopes', async () => {
    const keyReply = await request(fx(), 'GET', '/api/user/login/encryption-key');
    expect(keyReply.status).toBe(200);
    expect(keyReply.headers['cache-control']).toBe('no-store');
    expect(keyReply.body.success).toBe(true);
    expect(keyReply.body.data.enabled).toBe(true);
    expect(keyReply.body.data.kid).toMatch(/^[0-9a-f]{32}$/);
    const publicKey = createPublicKey(keyReply.body.data.public_key);
    const storedKey = await fx().database.main.loginEncryptionKey.findUniqueOrThrow({
      where: { slot: 'active' },
    });
    const publicDer = createPublicKey(storedKey.private_key_pem).export({ type: 'spki', format: 'der' });
    expect(createHash('sha256').update(publicDer).digest('hex').slice(0, 32)).toBe(keyReply.body.data.kid);
    expect(keyReply.text).not.toContain(storedKey.private_key_pem);
    expect(keyReply.text).not.toContain('PRIVATE KEY');

    for (const version of ['v1', 'v2'] as const) {
      const { userId, username } = await account(`encrypted-${version}`);
      const password_encrypted = version === 'v1'
        ? encryptLoginV1(publicKey, LOGIN_PASSWORD)
        : encryptLoginV2(publicKey, keyReply.body.data.kid, LOGIN_PASSWORD);
      const reply = await postLogin(fx(), {
        username,
        password_encrypted,
        encryption_key_id: keyReply.body.data.kid,
      });
      expect(reply.status).toBe(200);
      expect(reply.body.success).toBe(true);
      expect(reply.body.data.user.id).toBe(userId);
      expect(reply.cookies.has(REFRESH_COOKIE_NAME)).toBe(true);
      expect(reply.text).not.toContain(LOGIN_PASSWORD);
      expect(reply.text).not.toContain(password_encrypted);
    }
  });

  it('rejects plaintext, wrong keys and tampered envelopes without a session', async () => {
    const keyReply = await request(fx(), 'GET', '/api/user/login/encryption-key');
    const publicKey = createPublicKey(keyReply.body.data.public_key);
    const keyId = keyReply.body.data.kid as string;
    const { userId, username } = await account('encrypted-refused');
    const valid = encryptLoginV2(publicKey, keyId, LOGIN_PASSWORD);
    const tampered = `${valid.slice(0, -1)}${valid.endsWith('A') ? 'B' : 'A'}`;
    const refused: [unknown, string][] = [
      [{ username, password: LOGIN_PASSWORD }, 'Invalid parameters'],
      [{ username, password_encrypted: valid }, 'Invalid parameters'],
      [{ username, password_encrypted: 'not-base64', encryption_key_id: keyId }, LOGIN_FAILURE],
      [{ username, password_encrypted: valid, encryption_key_id: '0'.repeat(32) }, LOGIN_FAILURE],
      [{ username, password_encrypted: tampered, encryption_key_id: keyId }, LOGIN_FAILURE],
      [{ username, password_encrypted: 'x'.repeat(4097), encryption_key_id: keyId }, 'Invalid parameters'],
    ];
    for (const [body, message] of refused) {
      const reply = await postLogin(fx(), body);
      expect(reply.status).toBe(200);
      expect(reply.body).toEqual({ success: false, message, message_key: message });
      expect(reply.cookies.size).toBe(0);
    }
    expect(await fx().database.main.userSession.count({ where: { user_id: userId } })).toBe(0);
    expect((await fx().database.main.user.findUniqueOrThrow({ where: { id: userId } })).last_login_at).toBe(0n);
  });
});

/**
 * The cross-origin gate, in the mode that has it. It is asserted here rather than
 * as a unit test because the property that matters is which real request the
 * running gateway refuses before its handler runs.
 */
describe('the session cookie origin guard with SESSION_COOKIE_SECURE=true', () => {
  const fx = (): Fixture => {
    if (!sqliteSecure) throw new Error('the secure gateway never started');
    return sqliteSecure;
  };
  const plain = (): Fixture => {
    if (!sqlite) throw new Error('the SQLite gateway never started');
    return sqlite;
  };

  let userSeq = 7_600_000;

  async function sessionIn(fixture: Fixture): Promise<SignedIn> {
    userSeq += 1;
    const username = `origin-${userSeq}`;
    const created = await fixture.database.main.user.create({ data: seedUser(username) });
    const userId = Number(created.id);
    const bundle = await fixture.auth.createLoginSession(userId, 'password', LOGIN_CONTEXT);
    return {
      userId,
      username,
      sid: bundle.session.sid,
      access: bundle.access_token,
      refresh: bundle.refreshToken,
      bundle,
    };
  }

  it('refuses a foreign origin before the cookie is touched', async () => {
    const login = await sessionIn(fx());
    const foreign = await request(fx(), 'POST', '/api/user/auth/refresh', {
      refresh: login.refresh,
      headers: { origin: 'https://evil.example' },
    });
    expect(foreign.status).toBe(403);
    expect(foreign.body).toEqual({
      success: false,
      code: 'AUTH_ORIGIN_FORBIDDEN',
      message: 'request origin is not allowed',
    });
    // Nothing here tells a foreign page what would have been allowed.
    expect(foreign.headers['access-control-allow-origin']).toBeUndefined();
    // And the refusal rotates nothing: the session is exactly as it was.
    expect((await getUserSessionBySID(fx().database.main, login.sid)).status).toBe(
      USER_SESSION_STATUS_ACTIVE,
    );
    expect((await getUserSessionBySID(fx().database.main, login.sid)).previousRefreshHash).toBe('');

    // The same gate stands in front of logout, which is the destructive half.
    const logout = await request(fx(), 'POST', '/api/user/auth/logout', {
      refresh: login.refresh,
      headers: { origin: 'https://evil.example' },
    });
    expect(logout.status).toBe(403);
    expect((await getUserSessionBySID(fx().database.main, login.sid)).status).toBe(
      USER_SESSION_STATUS_ACTIVE,
    );

    // A request with no browser identity at all is refused too: a raw POST from
    // a script outside a page is not evidence of a same-origin user.
    expect((await request(fx(), 'POST', '/api/user/auth/refresh', { refresh: login.refresh })).status).toBe(
      403,
    );
  });

  it('accepts the request origin, a Referer fallback, and a listed trusted origin', async () => {
    const own = new URL(fx().origin);
    const sameOrigin = await sessionIn(fx());
    const byOrigin = await request(fx(), 'POST', '/api/user/auth/refresh', {
      refresh: sameOrigin.refresh,
      headers: { origin: fx().origin },
    });
    expect(byOrigin.status).toBe(200);

    const byReferer = await request(fx(), 'POST', '/api/user/auth/refresh', {
      refresh: byOrigin.cookies.get(REFRESH_COOKIE_NAME),
      headers: { referer: `${fx().origin}/pricing` },
    });
    expect(byReferer.status).toBe(200);

    // `SESSION_COOKIE_TRUSTED_URL` is how an operator behind a TLS terminator
    // states the public origin, since the socket here is plain http.
    const trusted = await sessionIn(fx());
    expect(own.protocol).toBe('http:');
    const byTrusted = await request(fx(), 'POST', '/api/user/auth/refresh', {
      refresh: trusted.refresh,
      headers: { origin: 'https://console.example.com' },
    });
    expect(byTrusted.status).toBe(200);

    // A malformed or ambiguous origin is refused, not guessed.
    const rejected: [string, Record<string, string>][] = [
      ['two origins folded into one header', { origin: `${fx().origin}, https://evil.example` }],
      ['a userinfo referer', { referer: 'https://a@evil.example/page' }],
      ['a path in the origin', { origin: `${fx().origin}/pricing` }],
      ['a wildcard', { origin: '*' }],
      ['an empty origin', { origin: '' }],
    ];
    for (const [name, headers] of rejected) {
      const reply = await request(fx(), 'POST', '/api/user/auth/refresh', {
        refresh: trusted.refresh,
        headers,
      });
      expect([name, reply.status]).toEqual([name, 403]);
    }
  });

  it('gates only the cookie routes, and not at all without Secure', async () => {
    // `Authorization` is a header a foreign page cannot set on a simple request
    // and is not a credential the browser attaches by itself, so the route that
    // reads it is not the route this guard exists for.
    const login = await sessionIn(fx());
    const listed = await request(fx(), 'GET', '/api/user/sessions', {
      access: login.access,
      headers: { origin: 'https://evil.example' },
    });
    expect(listed.status).toBe(200);

    // Without `SESSION_COOKIE_SECURE` the guard does not run, which is Go's
    // documented choice for a local gateway on a changing port. The port keeps it
    // and records it as a real difference between the two modes.
    const insecure = await signedInPlain();
    const foreignOnInsecure = await request(plain(), 'POST', '/api/user/auth/refresh', {
      refresh: insecure.refresh,
      headers: { origin: 'https://evil.example' },
    });
    expect(foreignOnInsecure.status).toBe(200);
    expect(foreignOnInsecure.cookies.get(REFRESH_COOKIE_NAME)).toBeDefined();
    expect(foreignOnInsecure.cookies.get(REFRESH_COOKIE_NAME)).not.toBe(insecure.refresh);
  });

  async function signedInPlain(): Promise<SignedIn> {
    userSeq += 1;
    const username = `insecure-${userSeq}`;
    const created = await plain().database.main.user.create({ data: seedUser(username) });
    const userId = Number(created.id);
    const bundle = await plain().auth.createLoginSession(userId, 'password', LOGIN_CONTEXT);
    return {
      userId,
      username,
      sid: bundle.session.sid,
      access: bundle.access_token,
      refresh: bundle.refreshToken,
      bundle,
    };
  }
});

/**
 * The other half of the OWASP session requirements: what the gateway writes down
 * when a session request fails. A line an operator can act on, and never a
 * credential.
 */
describe('what the gateway writes down when a session request fails', () => {
  let logged: { stdout: string[]; stderr: string[] } = { stdout: [], stderr: [] };
  const secrets: string[] = [];
  const fx = (): Fixture => {
    if (!sqlite) throw new Error('the SQLite gateway never started');
    return sqlite;
  };
  const encryptedFx = (): Fixture => {
    if (!sqliteEncrypted) throw new Error('the encrypted-login gateway never started');
    return sqliteEncrypted;
  };

  beforeAll(() => {
    logged = { stdout: [], stderr: [] };
    const make = (sink: string[], target: NodeJS.WritableStream): GoWriter => ({
      write: (text) => {
        sink.push(text);
        target.write(text);
      },
    });
    setLogWriters(make(logged.stdout, process.stdout), make(logged.stderr, process.stderr));
  });

  it('keeps every form of the credential out of both the body and the log', async () => {
    const fixture = fx();
    const created = await fixture.database.main.user.create({
      data: seedUser(`audit-${randomBytes(4).toString('hex')}`),
    });
    const userId = Number(created.id);
    const live = await fixture.auth.createLoginSession(userId, 'password', LOGIN_CONTEXT);
    const other = await fixture.auth.createLoginSession(userId, 'password', LOGIN_CONTEXT);
    secrets.push(live.refreshToken, secretOf(live.refreshToken), live.access_token);
    secrets.push(other.refreshToken, secretOf(other.refreshToken), other.access_token);

    // Expired row, stolen replay, contradictory header, an unmanged sid, and a
    // credential that is not this gateway's.
    await fixture.database.main.userSession.update({
      where: { sid: live.session.sid },
      data: { expires_at: BigInt(nowSeconds() - 1) },
    });
    const failures: Promise<Reply>[] = [
      request(fixture, 'POST', '/api/user/auth/refresh', { refresh: live.refreshToken }),
      request(fixture, 'POST', '/api/user/auth/refresh', {
        refresh: other.refreshToken,
        headers: { 'x-auth-session': randomUUID() },
      }),
      request(fixture, 'POST', '/api/user/auth/logout', {
        refresh: other.refreshToken,
        headers: { 'x-auth-session': randomUUID() },
      }),
      request(fixture, 'DELETE', `/api/user/sessions/${randomUUID()}`, {
        access: other.access_token,
      }),
      request(fixture, 'GET', '/api/user/sessions', {
        headers: { authorization: 'Bearer nap_e2e_not_ported_yet' },
      }),
      request(fixture, 'GET', '/api/user/sessions'),
    ];
    const replies = await Promise.all(failures);
    // One of these is a genuine 500-free mix-up; none may echo a credential.
    for (const reply of replies) {
      for (const secret of secrets) expect(reply.text).not.toContain(secret);
    }

    // The access line still says which route failed and with what status, which
    // is what an investigator needs; the credential rode in a header the line
    // never prints.
    await new Promise((resolve) => setImmediate(resolve));
    const written = logged.stdout.join('') + logged.stderr.join('');
    for (const secret of secrets) {
      expect(written).not.toContain(secret);
    }
    expect(written).toContain('| 401 |');
    expect(written).toContain('POST /api/user/auth/refresh');
    expect(written).toContain('GET /api/user/sessions');
  });

  it('audits plaintext login success and failure without passwords or usable tokens', async () => {
    const fixture = fx();
    const password = `Audit password ${randomUUID()}`;
    const wrongPassword = `Wrong audit password ${randomUUID()}`;
    const username = `login-audit-${randomBytes(4).toString('hex')}`;
    const created = await fixture.database.main.user.create({
      data: seedUser(username, { password: await hashAccountPassword(password) }),
    });
    secrets.push(password, wrongPassword);
    const failed = await postLogin(fixture, { username, password: wrongPassword });
    const succeeded = await postLogin(fixture, { username, password });
    expect(failed.body.success).toBe(false);
    expect(succeeded.body.success).toBe(true);
    const refresh = succeeded.cookies.get(REFRESH_COOKIE_NAME)!;
    secrets.push(refresh, secretOf(refresh), succeeded.body.data.access_token);
    expect(failed.text).not.toContain(password);
    expect(failed.text).not.toContain(wrongPassword);
    expect(succeeded.text).not.toContain(password);
    expect(succeeded.text).not.toContain(refresh);
    expect(succeeded.text).not.toContain(secretOf(refresh));

    await new Promise((resolve) => setImmediate(resolve));
    const written = logged.stdout.join('') + logged.stderr.join('');
    for (const secret of secrets) expect(written).not.toContain(secret);
    expect(written).toContain('login authentication failed');
    expect(written).toContain('login authentication succeeded');
    expect(written).toContain(failed.headers['x-oneapi-request-id']);
    expect(written).toContain(succeeded.headers['x-oneapi-request-id']);
    expect(written).toContain('POST /api/user/login');
  });

  it('keeps TOTP secrets, codes, flow tokens, and issued credentials out of logs', async () => {
    const fixture = fx();
    const username = `totp-audit-${randomBytes(4).toString('hex')}`;
    const created = await fixture.database.main.user.create({
      data: seedUser(username, { password: await hashAccountPassword(LOGIN_PASSWORD) }),
    });
    const timestamp = new Date();
    await fixture.database.main.twoFA.create({
      data: {
        user_id: Number(created.id),
        secret: TOTP_SECRET,
        is_enabled: true,
        created_at: timestamp,
        updated_at: timestamp,
      },
    });
    const challenge = await postLogin(fixture, { username, password: LOGIN_PASSWORD });
    expect(challenge.body.success).toBe(true);
    const flowToken = challenge.body.data.flow_token as string;
    const wrongCode = invalidTotpCode();
    const validCode = totpCode();
    const failed = await postVerification(fixture, flowToken, wrongCode);
    const succeeded = await postVerification(fixture, flowToken, validCode);
    expect(failed.body.code).toBe('SECURITY_VERIFICATION_FAILED');
    expect(succeeded.body.success).toBe(true);
    const refresh = succeeded.cookies.get(REFRESH_COOKIE_NAME)!;
    const bodySecrets = [TOTP_SECRET, flowToken, wrongCode, validCode, refresh, secretOf(refresh)];
    secrets.push(...bodySecrets, succeeded.body.data.access_token);
    for (const secret of bodySecrets) {
      expect(failed.text).not.toContain(secret);
      expect(succeeded.text).not.toContain(secret);
    }
    expect(challenge.text).not.toContain(TOTP_SECRET);
    expect(challenge.text).not.toContain(validCode);

    await new Promise((resolve) => setImmediate(resolve));
    const written = logged.stdout.join('') + logged.stderr.join('');
    for (const secret of secrets) expect(written).not.toContain(secret);
    expect(written).toContain('login authentication failed');
    expect(written).toContain('login authentication succeeded');
    expect(written).toContain('POST /api/user/login/verify');
    expect(written).toContain(`user_id=${Number(created.id)}`);
  });

  it('keeps encrypted password envelopes out of login audit and access logs', async () => {
    const fixture = encryptedFx();
    const password = `Encrypted audit password ${randomUUID()}`;
    const username = `encrypted-audit-${randomBytes(4).toString('hex')}`;
    const created = await fixture.database.main.user.create({
      data: seedUser(username, { password: await hashAccountPassword(password) }),
    });
    const keyReply = await request(fixture, 'GET', '/api/user/login/encryption-key');
    const publicKey = createPublicKey(keyReply.body.data.public_key);
    const keyId = keyReply.body.data.kid as string;
    const valid = encryptLoginV2(publicKey, keyId, password);
    const tampered = `${valid.slice(0, -1)}${valid.endsWith('A') ? 'B' : 'A'}`;
    secrets.push(password, valid, tampered);
    const failed = await postLogin(fixture, {
      username,
      password_encrypted: tampered,
      encryption_key_id: keyId,
    });
    const succeeded = await postLogin(fixture, {
      username,
      password_encrypted: valid,
      encryption_key_id: keyId,
    });
    expect(failed.body.success).toBe(false);
    expect(succeeded.body.success).toBe(true);
    const refresh = succeeded.cookies.get(REFRESH_COOKIE_NAME)!;
    secrets.push(refresh, secretOf(refresh), succeeded.body.data.access_token);

    await new Promise((resolve) => setImmediate(resolve));
    const written = logged.stdout.join('') + logged.stderr.join('');
    for (const secret of secrets) expect(written).not.toContain(secret);
    expect(written).toContain('login authentication failed');
    expect(written).toContain('login authentication succeeded');
    expect(written).toContain(`user_id=${Number(created.id)}`);
  });

  afterAll(() => {
    setLogWriters(
      { write: (text) => process.stdout.write(text) },
      { write: (text) => process.stderr.write(text) },
    );
  });
});

if (pgAdminDsn === '') {
  console.warn(
    'TEST_PG_ADMIN_DSN is not set: the session routes were NOT verified over HTTP on PostgreSQL in this run',
  );
} else {
  const scratch = `na_auth_http_${process.pid}_${randomUUID().slice(0, 8)}`;
  function scratchDsn(): string {
    const url = new URL(pgAdminDsn);
    url.pathname = `/${scratch}`;
    return url.toString();
  }

  beforeAll(async () => {
    const { Client } = await import('pg');
    const admin = new Client({ connectionString: pgAdminDsn });
    await admin.connect();
    try {
      await admin.query(`CREATE DATABASE ${JSON.stringify(scratch)}`);
      pgDatabaseName = scratch;
    } finally {
      await admin.end();
    }
    const databaseEnv = { SQL_DSN: scratchDsn(), SQLITE_PATH: '' };
    pushSchema('postgres', databaseEnv);
    pg = await startFixture(databaseEnv);
  }, 300_000);

  afterAll(async () => {
    if (pgDatabaseName === '') return;
    const { Client } = await import('pg');
    const admin = new Client({ connectionString: pgAdminDsn });
    await admin.connect();
    try {
      await admin.query(
        'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1',
        [pgDatabaseName],
      );
      await admin.query(`DROP DATABASE IF EXISTS ${JSON.stringify(pgDatabaseName)}`);
    } finally {
      await admin.end();
    }
  }, 120_000);

  describeSessionHttp('PostgreSQL', () => pg);
}
