import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { execFileSync } from 'node:child_process';
import { constants, createHmac, createPublicKey, publicEncrypt, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http, { type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { INestApplication } from '@nestjs/common';
import express from 'express';

import type { Prisma } from '../generated/sqlite';
import { createApp } from '../src/app';
import { hashAccountPassword } from '../src/common/account-password';
import { apiSuccess } from '../src/common/api-response';
import { hashBackupCode } from '../src/common/totp';
import { ROLE_ADMIN_USER, ROLE_COMMON_USER, ROLE_ROOT_USER } from '../src/common/constants';
import { loadEnv } from '../src/config/env';
import { applyLanguage } from '../src/config/language';
import { DatabaseService } from '../src/db/database';
import { setLogWriters, type GoWriter } from '../src/common/log-writer';
import { logError } from '../src/logger/logger';
import { setKitDebug, setLogging, setSystemErrorLogging } from '../src/relaykit/kit/log';
import { sysError, sysLog } from '../src/common/sys-log';
import { AUTH_FLOW_PURPOSE_SECURITY_PROOF, AuthFlowInvalidError, authFlowTokenHash, type AuthSessionIdentity } from '../src/model/auth-flow';
import { USER_SESSION_STATUS_REVOKED } from '../src/model/user-session';
import { UserSessionInactiveError } from '../src/model/session-errors';
import { getSecurityAuthorization, createRequireSecurityProof } from '../src/middleware/secure-verification';
import { AuthSessionService, LoginSessionRevokedError } from '../src/service/auth-session';
import { AuthTokenInvalidError, parseAccessToken, ProofMethodError, ProofScopeError } from '../src/service/auth-token';
import {
  SecurityActionForbiddenError,
  SecurityContextInvalidError,
  SecurityVerificationService,
  VERIFICATION_SCOPE_ACCOUNT_BIND,
  VERIFICATION_SCOPE_ACCOUNT_DELETE,
  VERIFICATION_SCOPE_ACCOUNT_UNBIND,
  VERIFICATION_SCOPE_ACCESS_TOKEN_GENERATE,
  VERIFICATION_SCOPE_ACCESS_TOKEN_REVOKE,
  VERIFICATION_SCOPE_ACCESS_TOKEN_UPDATE,
  VERIFICATION_SCOPE_ADMIN_USER_BINDING_CLEAR,
  VERIFICATION_SCOPE_ADMIN_USER_CREATE,
  VERIFICATION_SCOPE_ADMIN_USER_DELETE,
  VERIFICATION_SCOPE_ADMIN_USER_MANAGE,
  VERIFICATION_SCOPE_ADMIN_USER_UPDATE,
  VERIFICATION_SCOPE_CHANNEL_KEY_READ,
  VERIFICATION_SCOPE_PASSKEY_DELETE,
  VERIFICATION_SCOPE_PASSKEY_REGISTER,
  VERIFICATION_SCOPE_PASSWORD_CHANGE,
  VERIFICATION_SCOPE_PASSWORD_SET,
  VERIFICATION_SCOPE_2FA_BACKUP_CODES,
  VERIFICATION_SCOPE_2FA_DISABLE,
  VERIFICATION_METHOD_PASSWORD,
} from '../src/service/security-verification';

const root = path.resolve(__dirname, '..');
const pgAdminDsn = process.env.TEST_PG_ADMIN_DSN ?? '';
const SECRET = 'e2e-security-verification-http';
const PASSWORD = 'Correct horse battery staple';
const TOTP_SECRET = 'JBSWY3DPEHPK3PXP';
const TOTP_KEY = Buffer.from([0x48, 0x65, 0x6c, 0x6c, 0x6f, 0x21, 0xde, 0xad, 0xbe, 0xef]);
const LOGIN_CONTEXT = { ip: '203.0.113.9', userAgent: 'Security-Verification-E2E' };
let passwordHash = '';

const EMPTY_USER = {
  username: 'placeholder',
  password: '',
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

function seedUser(username: string, overrides: Partial<Prisma.UserUncheckedCreateInput> = {}): Prisma.UserUncheckedCreateInput {
  return { ...EMPTY_USER, aff_code: randomBytes(16).toString('hex'), ...overrides, username };
}

interface Fixture {
  app: INestApplication;
  server: Server;
  proofServer: Server;
  origin: string;
  proofOrigin: string;
  database: DatabaseService;
  auth: AuthSessionService;
  security: SecurityVerificationService;
  close(): Promise<void>;
}

interface SignedIn {
  userId: number;
  username: string;
  access: string;
  identity: AuthSessionIdentity;
}

interface Reply {
  status: number;
  text: string;
  body: any;
  headers: Record<string, string>;
}

const ENV_KEYS = [
  'ANONYMOUS_REQUEST_BODY_LIMIT_KB', 'SESSION_SECRET', 'ACCOUNT_PASSWORD_HASH_ALGORITHM',
  'PASSWORD_LOGIN_ENCRYPTION_ENABLED', 'SQL_DSN', 'SQLITE_PATH', 'LOG_SQL_DSN',
  'SESSION_COOKIE_SECURE', 'SESSION_COOKIE_TRUSTED_URL', 'TRUSTED_PROXIES',
  'FRONTEND_BASE_URL', 'FRONTEND_PATH', 'FRONTEND', 'NODE_TYPE', 'DEFAULT_LANGUAGE',
  'DEBUG', 'PORT', 'HOST', 'SHUTDOWN_TIMEOUT_SECONDS', 'CRITICAL_RATE_LIMIT_ENABLE',
  'CRITICAL_RATE_LIMIT', 'CRITICAL_RATE_LIMIT_DURATION', 'USER_SESSION_ACTIVE_LIMIT',
  'USER_SESSION_ISSUANCE_LIMIT', 'USER_SESSION_ISSUANCE_WINDOW_SECONDS', 'REDIS_CONN_STRING',
];

function pushSchema(dialect: 'sqlite' | 'postgres', env: Record<string, string>): void {
  execFileSync(process.execPath, [path.join(root, 'scripts', 'prisma-multi-dialect.mjs'), 'push', dialect, 'main'], {
    cwd: root,
    env: { ...process.env, LOG_SQL_DSN: '', ...env },
    stdio: 'pipe',
  });
}

async function listen(server: Server): Promise<{ origin: string; close(): Promise<void> }> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return {
    origin: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function startFixture(databaseEnv: Record<string, string>, overrides: Record<string, string> = {}): Promise<Fixture> {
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
  const listener = await listen(server);
  const database = app.get(DatabaseService);
  const auth = app.get(AuthSessionService);
  const security = app.get(SecurityVerificationService);

  const proofApp = express();
  proofApp.use(async (req, res, next) => {
    try {
      const raw = req.get('authorization')?.replace(/^Bearer\s+/i, '') ?? '';
      const identity = await parseAccessToken(raw);
      await auth.validateLoginSession(identity);
      res.locals['auth_identity'] = identity;
      next();
    } catch {
      res.status(401).end();
    }
  });
  proofApp.get('/proof/empty', createRequireSecurityProof(security, { scope: VERIFICATION_SCOPE_PASSWORD_CHANGE }), (req, res) => {
    const authorization = getSecurityAuthorization(res)!;
    apiSuccess(res, { proof_id: authorization.proofId, scope: authorization.scope });
  });
  proofApp.get('/proof/user/:user_id', async (req, res, next) => {
    await createRequireSecurityProof(security, {
      scope: VERIFICATION_SCOPE_ADMIN_USER_UPDATE,
      context: { user_id: Number(req.params.user_id) },
    })(req, res, next);
  }, (req, res) => {
    const authorization = getSecurityAuthorization(res)!;
    apiSuccess(res, { proof_id: authorization.proofId, scope: authorization.scope });
  });
  proofApp.get('/proof/password-change', createRequireSecurityProof(security, { scope: VERIFICATION_SCOPE_PASSWORD_CHANGE }), (req, res) => {
    const authorization = getSecurityAuthorization(res)!;
    apiSuccess(res, { proof_id: authorization.proofId, scope: authorization.scope });
  });
  const proofServer = new http.Server(proofApp);
  const proofListener = await listen(proofServer);
  return {
    app,
    server,
    proofServer,
    origin: listener.origin,
    proofOrigin: proofListener.origin,
    database,
    auth,
    security,
    close: async () => {
      await listener.close();
      await proofListener.close();
      await app.close();
    },
  };
}

const tempDirs: string[] = [];

async function startSqliteFixture(overrides: Record<string, string> = {}): Promise<Fixture> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'na-security-verify-'));
  tempDirs.push(dir);
  const databaseEnv = { SQL_DSN: '', SQLITE_PATH: path.join(dir, 'gateway.db') };
  pushSchema('sqlite', databaseEnv);
  return startFixture(databaseEnv, overrides);
}

async function request(
  fx: Fixture,
  method: string,
  urlPath: string,
  init: { access?: string; headers?: Record<string, string>; body?: string; proof?: boolean } = {},
): Promise<Reply> {
  const headers: Record<string, string> = { ...init.headers };
  if (init.access !== undefined) headers['authorization'] = `Bearer ${init.access}`;
  const response = await fetch((init.proof ? fx.proofOrigin : fx.origin) + urlPath, {
    method,
    headers,
    body: init.body,
    redirect: 'manual',
  });
  const collected: Record<string, string> = {};
  response.headers.forEach((value, key) => { collected[key] = value; });
  const text = await response.text();
  let body: any;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: response.status, text, body, headers: collected };
}

function postVerify(fx: Fixture, signed: SignedIn, body: unknown): Promise<Reply> {
  return request(fx, 'POST', '/api/verify', {
    access: signed.access,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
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

function totpCode(): string {
  return generateTOTPAtStep(Math.floor(Date.now() / 1000 / 30));
}

function invalidTotpCode(): string {
  const step = Math.floor(Date.now() / 1000 / 30);
  const accepted = new Set([step - 1, step, step + 1].map(generateTOTPAtStep));
  let candidate = Number(totpCode()) + 1;
  while (accepted.has(String(candidate % 1_000_000).padStart(6, '0'))) candidate += 1;
  return String(candidate % 1_000_000).padStart(6, '0');
}

function decode(token: string): Record<string, any> {
  return JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
}

function proofFlowHash(proof: Record<string, any>): string {
  return authFlowTokenHash(decode(proof.proof_token).jti as string);
}

function goJson(value: unknown): string {
  const json = JSON.stringify(value);
  if (json === undefined) throw new Error('value is not JSON serializable');
  return json
    .replace(/&/g, '\\u0026')
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function goContextHash(scope: string, context: unknown): string {
  const payload = goJson({ scope, context });
  const key = createHmac('sha256', Buffer.from(SECRET, 'utf8'))
    .update('new-api/auth/verification-context/v1').digest();
  return createHmac('sha256', key).update(payload, 'utf8').digest('hex');
}

function describeVerification(label: string, getFixture: () => Fixture | null): void {
  describe(`security verification on ${label}`, () => {
    const fx = (): Fixture => {
      const fixture = getFixture();
      if (!fixture) throw new Error(`the ${label} gateway never started`);
      return fixture;
    };

    async function account(name: string, overrides: Partial<Prisma.UserUncheckedCreateInput> = {}): Promise<{ userId: number; username: string }> {
      const created = await fx().database.main.user.create({
        data: seedUser(`${name}-${randomBytes(5).toString('hex')}`, overrides),
      });
      return { userId: Number(created.id), username: created.username };
    }

    async function signIn(userId: number, username: string): Promise<SignedIn> {
      const bundle = await fx().auth.createLoginSession(userId, 'password', LOGIN_CONTEXT);
      return { userId, username, access: bundle.access_token, identity: await parseAccessToken(bundle.access_token) };
    }

    async function signedIn(name = 'proof', overrides: Partial<Prisma.UserUncheckedCreateInput> = {}): Promise<SignedIn> {
      const created = await account(name, { password: passwordHash, ...overrides });
      return signIn(created.userId, created.username);
    }

    async function totpAccount(name = 'totp'): Promise<SignedIn> {
      const signed = await signedIn(name);
      const timestamp = new Date();
      await fx().database.main.twoFA.create({
        data: {
          user_id: signed.userId,
          secret: TOTP_SECRET,
          is_enabled: true,
          created_at: timestamp,
          updated_at: timestamp,
        },
      });
      return signed;
    }

    async function setOption(key: string, value: string): Promise<void> {
      await fx().database.main.option.upsert({
        where: { key },
        create: { key, value },
        update: { value },
      });
    }

    async function issue(
      signed: SignedIn,
      scope: string,
      context?: unknown,
      method = 'password',
      code?: string,
    ): Promise<Record<string, any>> {
      const reply = await postVerify(fx(), signed, {
        method,
        scope,
        ...(context === undefined ? {} : { context }),
        ...(method === 'password' ? { password: PASSWORD } : {}),
        ...(code === undefined ? {} : { code }),
      });
      expect(reply.status).toBe(200);
      if (!reply.body.success) throw new Error(reply.text);
      return reply.body.data;
    }

    it('requires a dashboard session and disables caching on both routes', async () => {
      const guestMethods = await request(fx(), 'GET', `/api/verify/methods?scope=${VERIFICATION_SCOPE_PASSKEY_DELETE}`);
      const guestVerify = await request(fx(), 'POST', '/api/verify', { body: '{}' });
      const patMethods = await request(fx(), 'GET', `/api/verify/methods?scope=${VERIFICATION_SCOPE_PASSKEY_DELETE}`, {
        headers: { authorization: 'Bearer nap_not_supported' },
      });
      expect(guestMethods.status).toBe(401);
      expect(guestVerify.status).toBe(401);
      expect(patMethods.status).toBe(401);
      const signed = await signedIn('auth-gate');
      const reply = await request(fx(), 'GET', `/api/verify/methods?scope=${VERIFICATION_SCOPE_PASSKEY_DELETE}`, { access: signed.access });
      expect(reply.status).toBe(200);
      expect(reply.headers['cache-control']).toBe('no-store');
    });

    it('matches Go canonical context hashes independently of the port signer', async () => {
      const vectors: { scope: string; context: unknown; normalized: unknown }[] = [
        { scope: VERIFICATION_SCOPE_PASSKEY_DELETE, context: undefined, normalized: {} },
        { scope: VERIFICATION_SCOPE_CHANNEL_KEY_READ, context: { channel_id: 7 }, normalized: { channel_id: 7 } },
        {
          scope: VERIFICATION_SCOPE_ACCESS_TOKEN_GENERATE,
          context: { scopes: [' z ', 'a&b', 'a&b'], expires_at: 0 },
          normalized: { scopes: ['a&b', 'z'], expires_at: 0 },
        },
        {
          scope: VERIFICATION_SCOPE_ACCESS_TOKEN_GENERATE,
          context: { scopes: ['\u{10000}', '\uE000'], expires_at: 1 },
          normalized: { scopes: ['\uE000', '\u{10000}'], expires_at: 1 },
        },
        {
          scope: VERIFICATION_SCOPE_ACCOUNT_BIND,
          context: { provider: ' email ', email: ' User@Example.COM ' },
          normalized: { provider: 'email', email: 'user@example.com' },
        },
        {
          scope: VERIFICATION_SCOPE_ACCOUNT_BIND,
          context: { provider: 'wechat', code: ' code-中 ' },
          normalized: { provider: 'wechat', code: 'code-中' },
        },
        {
          scope: VERIFICATION_SCOPE_ADMIN_USER_BINDING_CLEAR,
          context: { user_id: 3, binding_type: ' GitHub ' },
          normalized: { user_id: 3, binding_type: 'github' },
        },
        {
          scope: VERIFICATION_SCOPE_ACCESS_TOKEN_REVOKE,
          context: { legacy: true },
          normalized: { legacy: true },
        },
      ];
      for (const vector of vectors) {
        const binding = await fx().security.bindVerificationOperation({ scope: vector.scope, context: vector.context });
        expect(binding).toEqual({ scope: vector.scope, contextHash: goContextHash(vector.scope, vector.normalized) });
      }
    });

    it('rejects malformed, ambiguous, and non-canonical operation contexts', async () => {
      const invalid: { scope: string; context?: unknown }[] = [
        { scope: 'unknown.scope', context: {} },
        { scope: VERIFICATION_SCOPE_CHANNEL_KEY_READ, context: null },
        { scope: VERIFICATION_SCOPE_CHANNEL_KEY_READ, context: [] },
        { scope: VERIFICATION_SCOPE_CHANNEL_KEY_READ, context: { channel_id: 0 } },
        { scope: VERIFICATION_SCOPE_CHANNEL_KEY_READ, context: { channel_id: 1, extra: true } },
        { scope: VERIFICATION_SCOPE_CHANNEL_KEY_READ, context: { channel_id: 1.5 } },
        { scope: VERIFICATION_SCOPE_ACCOUNT_UNBIND, context: { provider_id: -1 } },
        { scope: VERIFICATION_SCOPE_ADMIN_USER_MANAGE, context: { user_id: 1, action: 'root' } },
        { scope: VERIFICATION_SCOPE_ADMIN_USER_CREATE, context: { role: ROLE_COMMON_USER } },
        { scope: VERIFICATION_SCOPE_ADMIN_USER_BINDING_CLEAR, context: { user_id: 1, binding_type: '', provider_id: 0 } },
        { scope: VERIFICATION_SCOPE_ADMIN_USER_BINDING_CLEAR, context: { user_id: 1, binding_type: 'github', provider_id: 2 } },
        { scope: VERIFICATION_SCOPE_ACCESS_TOKEN_GENERATE, context: { scopes: [], expires_at: 0 } },
        { scope: VERIFICATION_SCOPE_ACCESS_TOKEN_GENERATE, context: { scopes: ['é'.repeat(33)], expires_at: 0 } },
        { scope: VERIFICATION_SCOPE_ACCESS_TOKEN_GENERATE, context: { scopes: ['a'], expires_at: -1 } },
        { scope: VERIFICATION_SCOPE_ACCESS_TOKEN_UPDATE, context: { token_id: 0, scopes: ['a'] } },
        { scope: VERIFICATION_SCOPE_ACCESS_TOKEN_REVOKE, context: { token_id: 1, legacy: true } },
        { scope: VERIFICATION_SCOPE_ACCESS_TOKEN_REVOKE, context: { token_id: 0 } },
        { scope: VERIFICATION_SCOPE_PASSKEY_REGISTER, context: { extra: true } },
        { scope: VERIFICATION_SCOPE_ACCOUNT_BIND, context: { provider: 'email', email: 'a@-example.com' } },
        { scope: VERIFICATION_SCOPE_ACCOUNT_BIND, context: { provider: 'email', email: 'a@example.com', code: '' } },
        { scope: VERIFICATION_SCOPE_ACCOUNT_BIND, context: { provider: 'wechat', code: 'code', email: '' } },
        { scope: VERIFICATION_SCOPE_ACCOUNT_BIND, context: { provider: 'wechat', code: 'é'.repeat(65) } },
        { scope: VERIFICATION_SCOPE_ACCOUNT_BIND, context: { provider: 'missing', email: '' } },
      ];
      for (const operation of invalid) {
        await expect(fx().security.bindVerificationOperation(operation)).rejects.toBeInstanceOf(
          operation.scope === 'unknown.scope' ? ProofScopeError : SecurityContextInvalidError,
        );
      }
      await expect(fx().security.bindVerificationOperation({
        scope: VERIFICATION_SCOPE_ACCOUNT_BIND,
        context: { provider: 'email', email: 'user@localhost' },
      })).resolves.toBeDefined();
    });

    it('enforces role, account-state, and enrolled-factor method policy', async () => {
      const regular = await signedIn('policy');
      const admin = await signedIn('admin-policy', { role: ROLE_ADMIN_USER });
      const root = await signedIn('root-policy', { role: ROLE_ROOT_USER });
      const methods = (signed: SignedIn, scope: string) => request(
        fx(), 'GET', `/api/verify/methods?scope=${encodeURIComponent(scope)}`, { access: signed.access },
      );

      expect((await methods(regular, VERIFICATION_SCOPE_CHANNEL_KEY_READ)).body.code).toBe('SECURITY_ACTION_FORBIDDEN');
      expect((await methods(regular, VERIFICATION_SCOPE_ADMIN_USER_UPDATE)).body.code).toBe('SECURITY_ACTION_FORBIDDEN');
      expect((await methods(regular, VERIFICATION_SCOPE_ACCOUNT_DELETE)).status).toBe(200);
      expect((await methods(root, VERIFICATION_SCOPE_ACCOUNT_DELETE)).body.code).toBe('SECURITY_ACTION_FORBIDDEN');
      expect((await methods(admin, VERIFICATION_SCOPE_ADMIN_USER_UPDATE)).body.data.methods).toEqual([
        { method: 'password', available: true },
      ]);
      expect((await methods(regular, VERIFICATION_SCOPE_PASSWORD_SET)).body.code).toBe('SECURITY_ACTION_FORBIDDEN');
      expect((await methods(regular, VERIFICATION_SCOPE_2FA_DISABLE)).body.code).toBe('TWOFA_NOT_ENABLED');
      expect((await methods(regular, 'auth.login')).body.code).toBe('SECURITY_PROOF_SCOPE_MISMATCH');

      const oauthOnly = await account('oauth-only');
      const oauthSigned = await signIn(oauthOnly.userId, oauthOnly.username);
      expect((await methods(oauthSigned, VERIFICATION_SCOPE_PASSWORD_CHANGE)).body.code).toBe('SECURITY_ACTION_FORBIDDEN');
      expect((await methods(oauthSigned, VERIFICATION_SCOPE_PASSWORD_SET)).body.data.methods).toEqual([
        { method: 'oauth', available: false, reason: 'No linked OAuth provider is available.' },
      ]);
    });

    it('lists enrolled factors first and preserves disabled and locked availability', async () => {
      const signed = await totpAccount('factor-policy');
      await fx().database.main.passkeyCredential.create({
        data: {
          user_id: signed.userId,
          rp_id: 'localhost',
          credential_id: `credential-${signed.userId}`,
          public_key: 'not-used-by-requirements',
          attestation_type: 'none',
          aaguid: '00000000-0000-0000-0000-000000000000',
          clone_warning: false,
          user_present: true,
          user_verified: true,
          backup_eligible: false,
          backup_state: false,
          transports: '[]',
          attachment: 'platform',
          created_at: new Date(),
          updated_at: new Date(),
        },
      });
      await setOption('passkey.enabled', 'true');
      let reply = await request(fx(), 'GET', `/api/verify/methods?scope=${VERIFICATION_SCOPE_PASSKEY_DELETE}`, { access: signed.access });
      expect(reply.body.data.methods).toEqual([
        { method: '2fa', available: true },
        { method: 'passkey', available: true },
      ]);
      expect((await postVerify(fx(), signed, {
        method: 'passkey', scope: VERIFICATION_SCOPE_PASSKEY_DELETE,
      })).body.code).toBe('SECURITY_VERIFICATION_FLOW_REQUIRED');

      await fx().database.main.twoFA.update({
        where: { user_id: signed.userId },
        data: { failed_attempts: 5, locked_until: new Date(Date.now() + 300_000) },
      });
      await setOption('passkey.enabled', 'false');
      reply = await request(fx(), 'GET', `/api/verify/methods?scope=${VERIFICATION_SCOPE_PASSKEY_DELETE}`, { access: signed.access });
      expect(reply.body.data.methods).toEqual([
        { method: '2fa', available: false, reason: 'Two-factor authentication is temporarily locked.' },
        { method: 'passkey', available: false, reason: 'Passkey authentication is disabled.' },
      ]);
      expect((await postVerify(fx(), signed, {
        method: '2fa', scope: VERIFICATION_SCOPE_PASSKEY_DELETE, code: totpCode(),
      })).body.code).toBe('SECURITY_METHOD_UNAVAILABLE');
      await setOption('passkey.enabled', 'false');
    });

    it('marks password verification unavailable when password login is disabled', async () => {
      const signed = await signedIn('password-disabled');
      await setOption('PasswordLoginEnabled', 'false');
      try {
        const reply = await request(fx(), 'GET', `/api/verify/methods?scope=${VERIFICATION_SCOPE_PASSWORD_CHANGE}`, { access: signed.access });
        expect(reply.body.data.methods).toEqual([
          { method: 'password', available: false, reason: 'Password authentication is disabled.' },
        ]);
        expect((await postVerify(fx(), signed, {
          method: 'password', scope: VERIFICATION_SCOPE_PASSWORD_CHANGE, password: PASSWORD,
        })).body.code).toBe('SECURITY_METHOD_UNAVAILABLE');
      } finally {
        await setOption('PasswordLoginEnabled', 'true');
      }
    });

    it('enumerates only linked enabled OAuth providers without identity secrets', async () => {
      const created = await account('oauth-providers', { github_id: 'github-user', telegram_id: 'telegram-user' });
      const signed = await signIn(created.userId, created.username);
      await setOption('GitHubOAuthEnabled', 'true');
      await setOption('TelegramOAuthEnabled', 'true');
      await setOption('telegram.client_id', 'client-id');
      await setOption('telegram.client_secret', 'client-secret');
      const timestamp = new Date();
      const custom = await fx().database.main.customOAuthProvider.create({
        data: {
          name: 'Custom Provider', slug: 'custom-proof', enabled: true,
          client_id: 'custom-id', client_secret: 'custom-secret',
          authorization_endpoint: 'https://example.com/authorize',
          token_endpoint: 'https://example.com/token',
          user_info_endpoint: 'https://example.com/userinfo',
          well_known: '', access_policy: '', access_denied_message: '',
          created_at: timestamp, updated_at: timestamp,
        },
      });
      await fx().database.main.userOAuthBinding.create({
        data: { user_id: signed.userId, provider_id: custom.id, provider_user_id: 'custom-user', created_at: timestamp },
      });
      const disabled = await fx().database.main.customOAuthProvider.create({
        data: {
          name: 'Disabled Provider', slug: 'disabled-proof', enabled: false,
          client_id: 'disabled-id', client_secret: 'disabled-secret',
          authorization_endpoint: 'https://example.com/authorize',
          token_endpoint: 'https://example.com/token',
          user_info_endpoint: 'https://example.com/userinfo',
          well_known: '', access_policy: '', access_denied_message: '',
          created_at: timestamp, updated_at: timestamp,
        },
      });
      await fx().database.main.userOAuthBinding.create({
        data: { user_id: signed.userId, provider_id: disabled.id, provider_user_id: 'disabled-user', created_at: timestamp },
      });
      const reply = await request(fx(), 'GET', `/api/verify/methods?scope=${VERIFICATION_SCOPE_PASSWORD_SET}`, { access: signed.access });
      expect(reply.body.data.methods).toEqual([{ method: 'oauth', available: true }]);
      expect(reply.body.data.oauth_providers).toEqual([
        { slug: 'custom-proof', name: 'Custom Provider' },
        { slug: 'github', name: 'GitHub' },
        { slug: 'telegram', name: 'Telegram' },
      ]);
      for (const secret of ['github-user', 'telegram-user', 'custom-user', 'custom-secret', 'client-secret']) {
        expect(reply.text).not.toContain(secret);
      }
      expect((await postVerify(fx(), signed, {
        method: 'oauth', scope: VERIFICATION_SCOPE_PASSWORD_SET,
      })).body.code).toBe('SECURITY_VERIFICATION_FLOW_REQUIRED');
    });

    it('reports Telegram configuration failures for a linked Telegram identity', async () => {
      const created = await account('telegram-unconfigured', { telegram_id: 'telegram-user' });
      const signed = await signIn(created.userId, created.username);
      await setOption('TelegramOAuthEnabled', 'false');
      await setOption('telegram.client_id', '');
      await setOption('telegram.client_secret', '');
      let reply = await request(fx(), 'GET', `/api/verify/methods?scope=${VERIFICATION_SCOPE_PASSWORD_SET}`, { access: signed.access });
      expect(reply.body.data.methods[0].reason).toBe('Telegram OAuth is not configured or enabled. Please contact your administrator.');
      const timestamp = new Date();
      await fx().database.main.customOAuthProvider.create({
        data: {
          name: 'Conflict', slug: 'telegram', enabled: false,
          client_id: 'id', client_secret: 'secret',
          authorization_endpoint: 'https://example.com/authorize',
          token_endpoint: 'https://example.com/token',
          user_info_endpoint: 'https://example.com/userinfo',
          well_known: '', access_policy: '', access_denied_message: '',
          created_at: timestamp, updated_at: timestamp,
        },
      });
      reply = await request(fx(), 'GET', `/api/verify/methods?scope=${VERIFICATION_SCOPE_PASSWORD_SET}`, { access: signed.access });
      expect(reply.body.data.methods[0].reason).toBe('The telegram OAuth provider name is reserved. Ask your administrator to rename the conflicting custom provider.');
    });

    it('issues a password proof with Go-compatible claims and no reusable database token', async () => {
      const signed = await signedIn('password-proof', { role: ROLE_ADMIN_USER });
      const proof = await issue(signed, VERIFICATION_SCOPE_ADMIN_USER_CREATE, { role: ROLE_ADMIN_USER });
      expect(proof.method).toBe('password');
      expect(proof.scope).toBe(VERIFICATION_SCOPE_ADMIN_USER_CREATE);
      const claims = decode(proof.proof_token);
      expect(claims.token_use).toBe('security_proof');
      expect(claims.sid).toBe(signed.identity.sessionId);
      expect(claims.uv).toBe(signed.identity.userAuthVersion);
      expect(claims.sv).toBe(signed.identity.sessionVersion);
      expect(claims.scopes).toEqual([VERIFICATION_SCOPE_ADMIN_USER_CREATE]);
      expect(claims.context_hash).toBe(goContextHash(VERIFICATION_SCOPE_ADMIN_USER_CREATE, { role: ROLE_ADMIN_USER }));
      expect(claims.exp - claims.iat).toBe(60);
      expect(proof.expires_at).toBe(claims.exp);
      const flow = await fx().database.main.authFlow.findFirstOrThrow({ where: { token_hash: proofFlowHash(proof) } });
      expect(flow.purpose).toBe(AUTH_FLOW_PURPOSE_SECURITY_PROOF);
      expect(flow.token_hash).not.toBe(proof.proof_token);
      expect(flow.token_hash).not.toContain(claims.jti);
      expect(flow.consumed_at).toBeNull();
      const audits = await fx().database.main.$queryRawUnsafe<Array<Record<string, any>>>(
        "SELECT * FROM audit_logs WHERE action = 'user.security_verify'",
      );
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({
        user_id: BigInt(signed.userId),
        username: signed.username,
        actor_role: BigInt(ROLE_ADMIN_USER),
        category: 'security',
        action: 'user.security_verify',
        auth_method: 'session',
        method: 'POST',
        route: '/api/verify',
        status: BigInt(200),
        success: true,
        content: 'Completed security verification',
      });
      const auditOther = typeof audits[0].other === 'string' ? JSON.parse(audits[0].other) : audits[0].other;
      expect(auditOther).toEqual({
        op: { action: 'user.security_verify', params: { method: 'password', scope: VERIFICATION_SCOPE_ADMIN_USER_CREATE } },
      });
      const auditText = JSON.stringify(audits[0], (_, value) => typeof value === 'bigint' ? value.toString() : value);
      expect(auditText).not.toContain(proof.proof_token);
      expect(auditText).not.toContain(PASSWORD);
    });

    it('keeps malformed JSON and failed verification on the fixed HTTP contract', async () => {
      const signed = await signedIn('verify-errors');
      for (const body of ['', '{', 'null', '[]', '{"method":3}']) {
        const reply = await request(fx(), 'POST', '/api/verify', {
          access: signed.access,
          headers: { 'content-type': 'application/json' },
          body,
        });
        expect(reply.status).toBe(200);
        expect(reply.body).toMatchObject({ success: false, message: 'Invalid parameters' });
      }
      const before = await fx().database.main.authFlow.count({ where: { user_id: signed.userId } });
      const wrong = await postVerify(fx(), signed, {
        method: 'password', scope: VERIFICATION_SCOPE_PASSWORD_CHANGE, password: 'wrong-password',
      });
      expect(wrong.body).toMatchObject({
        success: false,
        code: 'SECURITY_VERIFICATION_FAILED',
        message: 'Verification failed. Please try again.',
      });
      const unknown = await postVerify(fx(), signed, { method: 'session', scope: VERIFICATION_SCOPE_PASSKEY_DELETE });
      expect(unknown.body.code).toBe('SECURITY_PROOF_METHOD_MISMATCH');
      expect(await fx().database.main.authFlow.count({ where: { user_id: signed.userId } })).toBe(before);
      const audits = await fx().database.main.$queryRawUnsafe<Array<Record<string, unknown>>>(
        `SELECT id FROM audit_logs WHERE action = 'user.security_verify' AND user_id = ${signed.userId}`,
      );
      expect(audits).toHaveLength(0);
    });

    it('verifies TOTP once per failure and resets usage state on success', async () => {
      const signed = await totpAccount('totp-proof');
      const bad = invalidTotpCode();
      const failed = await postVerify(fx(), signed, {
        method: '2fa', scope: VERIFICATION_SCOPE_PASSKEY_DELETE, code: bad,
      });
      expect(failed.body.code).toBe('SECURITY_VERIFICATION_FAILED');
      let state = await fx().database.main.twoFA.findUniqueOrThrow({ where: { user_id: signed.userId } });
      expect(state.failed_attempts).toBe(1);
      const good = totpCode();
      const proof = await issue(signed, VERIFICATION_SCOPE_PASSKEY_DELETE, undefined, '2fa', good);
      expect(proof.method).toBe('2fa');
      state = await fx().database.main.twoFA.findUniqueOrThrow({ where: { user_id: signed.userId } });
      expect(state.failed_attempts).toBe(0);
      expect(state.locked_until).toBeNull();
      expect(state.last_used_at).not.toBeNull();
    });

    it('spends backup codes once and rejects them for backup-code regeneration', async () => {
      const signed = await totpAccount('backup-proof');
      const backupCode = 'ABCD-EFGH';
      const backup = await fx().database.main.twoFABackupCode.create({
        data: { user_id: signed.userId, code_hash: await hashBackupCode(backupCode), is_used: false, created_at: new Date() },
      });
      const proof = await issue(signed, VERIFICATION_SCOPE_PASSKEY_DELETE, undefined, '2fa', backupCode);
      expect(proof.method).toBe('2fa');
      expect((await fx().database.main.twoFABackupCode.findUniqueOrThrow({ where: { id: backup.id } })).is_used).toBe(true);
      expect((await postVerify(fx(), signed, {
        method: '2fa', scope: VERIFICATION_SCOPE_PASSKEY_DELETE, code: backupCode,
      })).body.code).toBe('SECURITY_VERIFICATION_FAILED');

      const secondCode = 'JKLM-NPQR';
      const second = await fx().database.main.twoFABackupCode.create({
        data: { user_id: signed.userId, code_hash: await hashBackupCode(secondCode), is_used: false, created_at: new Date() },
      });
      const before = await fx().database.main.twoFA.findUniqueOrThrow({ where: { user_id: signed.userId } });
      expect((await postVerify(fx(), signed, {
        method: '2fa', scope: VERIFICATION_SCOPE_2FA_BACKUP_CODES, code: secondCode,
      })).body.code).toBe('SECURITY_VERIFICATION_FAILED');
      const after = await fx().database.main.twoFA.findUniqueOrThrow({ where: { user_id: signed.userId } });
      expect(after.failed_attempts).toBe(before.failed_attempts);
      expect((await fx().database.main.twoFABackupCode.findUniqueOrThrow({ where: { id: second.id } })).is_used).toBe(false);
      await issue(signed, VERIFICATION_SCOPE_2FA_BACKUP_CODES, undefined, '2fa', totpCode());
    });

    it('requires the proof header and maps invalid, expired, and replayed proofs', async () => {
      const signed = await signedIn('proof-gate');
      const missing = await request(fx(), 'GET', '/proof/empty', { access: signed.access, proof: true });
      expect(missing.status).toBe(403);
      expect(missing.body.code).toBe('SECURITY_PROOF_REQUIRED');
      const invalid = await request(fx(), 'GET', '/proof/empty', {
        access: signed.access, proof: true, headers: { 'x-security-proof': 'not-a-proof' },
      });
      expect(invalid.status).toBe(403);
      expect(invalid.body.code).toBe('SECURITY_PROOF_INVALID');

      const proof = await issue(signed, VERIFICATION_SCOPE_PASSWORD_CHANGE);
      const first = await request(fx(), 'GET', '/proof/empty', {
        access: signed.access, proof: true, headers: { 'x-security-proof': proof.proof_token },
      });
      expect(first.status).toBe(200);
      expect(first.body.data.proof_id).toBeGreaterThan(0);
      const replay = await request(fx(), 'GET', '/proof/empty', {
        access: signed.access, proof: true, headers: { 'x-security-proof': proof.proof_token },
      });
      expect(replay.status).toBe(403);
      expect(replay.body.code).toBe('SECURITY_PROOF_CONSUMED');

      const expiring = await issue(signed, VERIFICATION_SCOPE_PASSWORD_CHANGE);
      await fx().database.main.authFlow.updateMany({
        where: { token_hash: proofFlowHash(expiring) },
        data: { expires_at: new Date(Date.now() - 30_000) },
      });
      const expired = await request(fx(), 'GET', '/proof/empty', {
        access: signed.access, proof: true, headers: { 'x-security-proof': expiring.proof_token },
      });
      expect(expired.status).toBe(403);
      expect(expired.body.code).toBe('SECURITY_PROOF_EXPIRED');
      expect((await fx().database.main.authFlow.findFirstOrThrow({
        where: { token_hash: proofFlowHash(expiring) },
      })).consumed_at).toBeNull();
    });

    it('allows only one concurrent consumer of a proof', async () => {
      const signed = await signedIn('proof-race');
      const proof = await issue(signed, VERIFICATION_SCOPE_PASSWORD_CHANGE);
      const headers = { 'x-security-proof': proof.proof_token };
      const replies = await Promise.all([
        request(fx(), 'GET', '/proof/empty', { access: signed.access, headers, proof: true }),
        request(fx(), 'GET', '/proof/empty', { access: signed.access, headers, proof: true }),
      ]);
      expect(replies.map((reply) => reply.status).sort()).toEqual([200, 403]);
      expect(replies.find((reply) => reply.status === 403)!.body.code).toBe('SECURITY_PROOF_CONSUMED');
    });

    it('binds proof consumption to the session, user, scope, and exact context', async () => {
      const signed = await signedIn('proof-fences');
      const otherSession = await signIn(signed.userId, signed.username);
      const otherUser = await signedIn('other-fence');
      const proof = await issue(signed, VERIFICATION_SCOPE_PASSWORD_CHANGE);
      for (const access of [otherSession.access, otherUser.access]) {
        const reply = await request(fx(), 'GET', '/proof/empty', {
          access, proof: true, headers: { 'x-security-proof': proof.proof_token },
        });
        expect(reply.status).toBe(403);
        expect(reply.body.code).toBe('SECURITY_PROOF_INVALID');
      }
      const crossScope = await request(fx(), 'GET', '/proof/user/1', {
        access: signed.access, proof: true, headers: { 'x-security-proof': proof.proof_token },
      });
      expect(crossScope.status).toBe(403);
      expect(crossScope.body.code).toBe('SECURITY_PROOF_SCOPE_MISMATCH');
      expect((await fx().database.main.authFlow.findFirstOrThrow({
        where: { token_hash: proofFlowHash(proof) },
      })).consumed_at).toBeNull();

      const admin = await signedIn('context-fence', { role: ROLE_ADMIN_USER });
      const target = await account('context-target');
      const contextual = await issue(admin, VERIFICATION_SCOPE_ADMIN_USER_UPDATE, { user_id: target.userId });
      const mismatch = await request(fx(), 'GET', `/proof/user/${target.userId + 1}`, {
        access: admin.access, proof: true, headers: { 'x-security-proof': contextual.proof_token },
      });
      expect(mismatch.status).toBe(403);
      expect(mismatch.body.code).toBe('SECURITY_PROOF_CONTEXT_MISMATCH');
      expect((await fx().database.main.authFlow.findFirstOrThrow({
        where: { token_hash: proofFlowHash(contextual) },
      })).consumed_at).toBeNull();
    });

    it('revalidates sessions and method policy before consuming a proof', async () => {
      const signed = await signedIn('proof-revalidate');
      const proof = await issue(signed, VERIFICATION_SCOPE_PASSWORD_CHANGE);
      await fx().database.main.userSession.update({
        where: { sid: signed.identity.sessionId },
        data: { status: USER_SESSION_STATUS_REVOKED },
      });
      await expect(fx().security.consumeOperationProof(proof.proof_token, signed.identity, {
        scope: VERIFICATION_SCOPE_PASSWORD_CHANGE,
      })).rejects.toBeInstanceOf(LoginSessionRevokedError);
      expect((await fx().database.main.authFlow.findFirstOrThrow({
        where: { token_hash: proofFlowHash(proof) },
      })).consumed_at).toBeNull();

      const changing = await signedIn('proof-policy-change');
      const changingProof = await issue(changing, VERIFICATION_SCOPE_PASSWORD_CHANGE);
      await fx().database.main.user.update({ where: { id: changing.userId }, data: { password: '' } });
      const reply = await request(fx(), 'GET', '/proof/password-change', {
        access: changing.access, proof: true, headers: { 'x-security-proof': changingProof.proof_token },
      });
      expect(reply.status).toBe(403);
      expect(reply.body.code).toBe('SECURITY_ACTION_FORBIDDEN');
      expect((await fx().database.main.authFlow.findFirstOrThrow({
        where: { token_hash: proofFlowHash(changingProof) },
      })).consumed_at).toBeNull();
    });

    it('keeps consumed-proof authorization valid only for the same identity and operation', async () => {
      const signed = await signedIn('flow-authorization', { role: ROLE_ADMIN_USER });
      const operation = { scope: VERIFICATION_SCOPE_ADMIN_USER_UPDATE, context: { user_id: 9 } };
      const proof = await issue(signed, operation.scope, operation.context);
      const authorization = await fx().security.consumeOperationProof(proof.proof_token, signed.identity, operation);
      expect(authorization.proofId).toBeGreaterThan(0);
      await expect(fx().security.validateFlowAuthorization(signed.identity, operation, authorization)).resolves.toBeUndefined();
      await expect(fx().security.validateFlowAuthorization(signed.identity, operation, null)).rejects.toBeInstanceOf(AuthFlowInvalidError);
      await expect(fx().security.validateFlowAuthorization(signed.identity, operation, {
        ...authorization, proofId: 0,
      })).rejects.toBeInstanceOf(AuthFlowInvalidError);
      await expect(fx().security.validateFlowAuthorization(signed.identity, operation, {
        ...authorization, sessionVersion: authorization.sessionVersion + 1,
      })).rejects.toBeInstanceOf(AuthFlowInvalidError);
      await expect(fx().security.validateFlowAuthorization(signed.identity, operation, {
        ...authorization, contextHash: '0'.repeat(64),
      })).rejects.toBeInstanceOf(AuthFlowInvalidError);
      await expect(fx().security.validateFlowAuthorization(signed.identity, {
        scope: VERIFICATION_SCOPE_ADMIN_USER_UPDATE, context: { user_id: 10 },
      }, authorization)).rejects.toBeInstanceOf(AuthFlowInvalidError);
      await expect(fx().security.validateFlowAuthorization(signed.identity, {
        scope: VERIFICATION_SCOPE_ADMIN_USER_DELETE, context: { user_id: 9 },
      }, authorization)).rejects.toBeInstanceOf(AuthFlowInvalidError);
    });

    it('fails closed for PAT-backed step-up identities', async () => {
      const signed = await signedIn('pat-fence');
      const patIdentity = { ...signed.identity, sessionId: `pat:${signed.userId}` };
      // `model/user_access_token.go:267` reports every mismatch of a `pat:` shaped
      // session id as an inactive session, so the fence closes with that error
      // rather than the login-session one.
      await expect(fx().security.completeSecurityVerification(
        patIdentity,
        { scope: VERIFICATION_SCOPE_PASSWORD_SET, contextHash: '0'.repeat(64) },
        VERIFICATION_METHOD_PASSWORD,
      )).rejects.toBeInstanceOf(UserSessionInactiveError);
      await expect(fx().security.consumeOperationProof('not-a-proof', patIdentity, {
        scope: VERIFICATION_SCOPE_PASSWORD_SET,
      })).rejects.toBeInstanceOf(AuthTokenInvalidError);
    });
  });
}

let sqlite: Fixture | null = null;
let passwordHashReady = false;

beforeAll(async () => {
  passwordHash = await hashAccountPassword(PASSWORD);
  passwordHashReady = true;
  sqlite = await startSqliteFixture();
}, 300_000);

afterAll(async () => {
  await sqlite?.close();
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
  expect(passwordHashReady).toBe(true);
}, 120_000);

describeVerification('SQLite', () => sqlite);

if (pgAdminDsn === '') {
  console.warn('TEST_PG_ADMIN_DSN is not set: security verification was NOT verified on PostgreSQL in this run');
} else {
  const scratch = `na_security_verify_${process.pid}_${randomUUID().slice(0, 8)}`;
  let pg: Fixture | null = null;
  let pgSeparateLog: Fixture | null = null;
  let pgDatabaseName = '';
  let pgLogDatabaseName = '';
  const scratchDsn = (): string => {
    const url = new URL(pgAdminDsn);
    url.pathname = `/${scratch}`;
    return url.toString();
  };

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

    const logScratch = `${scratch}_log`;
    const logUrl = new URL(pgAdminDsn);
    logUrl.pathname = `/${logScratch}`;
    const logDsn = logUrl.toString();
    const logAdmin = new Client({ connectionString: pgAdminDsn });
    await logAdmin.connect();
    try {
      await logAdmin.query(`CREATE DATABASE ${JSON.stringify(logScratch)}`);
      pgLogDatabaseName = logScratch;
    } finally {
      await logAdmin.end();
    }
    execFileSync(process.execPath, [path.join(root, 'scripts', 'prisma-multi-dialect.mjs'), 'push', 'postgres', 'log'], {
      cwd: root,
      env: { ...process.env, SQL_DSN: scratchDsn(), LOG_SQL_DSN: logDsn, SQLITE_PATH: '' },
      stdio: 'pipe',
    });
    pgSeparateLog = await startFixture({ SQL_DSN: scratchDsn(), LOG_SQL_DSN: logDsn, SQLITE_PATH: '' });
  }, 300_000);

  afterAll(async () => {
    await pgSeparateLog?.close();
    await pg?.close();
    if (pgDatabaseName === '' && pgLogDatabaseName === '') return;
    const { Client } = await import('pg');
    const admin = new Client({ connectionString: pgAdminDsn });
    await admin.connect();
    try {
      for (const databaseName of [pgDatabaseName, pgLogDatabaseName]) {
        if (databaseName === '') continue;
        await admin.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1', [databaseName]);
        await admin.query(`DROP DATABASE IF EXISTS ${JSON.stringify(databaseName)}`);
      }
    } finally {
      await admin.end();
    }
  }, 120_000);

  describeVerification('PostgreSQL', () => pg);

  it('writes verification audits only to a separate PostgreSQL log database', async () => {
    if (!pgSeparateLog) throw new Error('the separate-log gateway never started');
    const user = await pgSeparateLog.database.main.user.create({
      data: seedUser(`separate-log-${randomBytes(4).toString('hex')}`, { password: passwordHash, role: ROLE_ADMIN_USER }),
    });
    const bundle = await pgSeparateLog.auth.createLoginSession(Number(user.id), 'password', LOGIN_CONTEXT);
    const signed: SignedIn = {
      userId: Number(user.id), username: user.username, access: bundle.access_token,
      identity: await parseAccessToken(bundle.access_token),
    };
    const proof = await postVerify(pgSeparateLog, signed, {
      method: 'password', scope: VERIFICATION_SCOPE_ADMIN_USER_CREATE, context: { role: ROLE_ADMIN_USER }, password: PASSWORD,
    });
    expect(proof.status).toBe(200);
    expect(proof.body.success).toBe(true);
    expect(pgSeparateLog.database.separateLogDatabase).toBe(true);
    expect(await pgSeparateLog.database.main.auditLog.count({
      where: { action: 'user.security_verify', user_id: BigInt(signed.userId) },
    })).toBe(0);
    const audits = await pgSeparateLog.database.log!.auditLog.findMany({
      where: { action: 'user.security_verify', user_id: BigInt(signed.userId) },
    });
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      username: signed.username,
      category: 'security',
      status: BigInt(200),
      success: true,
      content: 'Completed security verification',
      other: { op: { action: 'user.security_verify', params: { method: 'password', scope: VERIFICATION_SCOPE_ADMIN_USER_CREATE } } },
    });
    expect(JSON.stringify(audits[0], (_, value) => typeof value === 'bigint' ? value.toString() : value)).not.toContain(proof.body.data.proof_token);
  });
}

describe('security verification HTTP controls on SQLite', () => {
  let limited: Fixture | null = null;
  let encrypted: Fixture | null = null;
  const fx = (): Fixture => {
    if (!limited) throw new Error('the rate-limited gateway never started');
    return limited;
  };

  beforeAll(async () => {
    limited = await startSqliteFixture({
      CRITICAL_RATE_LIMIT: '2',
      CRITICAL_RATE_LIMIT_DURATION: '1200',
      TRUSTED_PROXIES: '127.0.0.1',
    });
    encrypted = await startSqliteFixture({ PASSWORD_LOGIN_ENCRYPTION_ENABLED: 'true' });
  }, 300_000);

  afterAll(async () => {
    await limited?.close();
    await encrypted?.close();
  }, 120_000);

  it('rate-limits the authenticated user before parsing and keeps users independent', async () => {
    const create = async (name: string): Promise<SignedIn> => {
      const user = await fx().database.main.user.create({ data: seedUser(name, { password: passwordHash }) });
      const bundle = await fx().auth.createLoginSession(Number(user.id), 'password', LOGIN_CONTEXT);
      return { userId: Number(user.id), username: user.username, access: bundle.access_token, identity: await parseAccessToken(bundle.access_token) };
    };
    const first = await create(`limited-${randomBytes(4).toString('hex')}`);
    const second = await create(`independent-${randomBytes(4).toString('hex')}`);
    const send = (signed: SignedIn, ip: string) => request(fx(), 'POST', '/api/verify', {
      access: signed.access,
      headers: { 'content-type': 'application/json', 'x-forwarded-for': ip },
      body: '{',
    });
    expect((await send(first, '198.51.100.1')).status).toBe(200);
    expect((await send(first, '198.51.100.2')).status).toBe(200);
    const blocked = await send(first, '198.51.100.3');
    expect(blocked.status).toBe(429);
    expect(blocked.text).toBe('');
    expect(blocked.headers['retry-after']).toBe('1200');
    expect((await send(second, '198.51.100.4')).status).toBe(200);
    const unauthenticated = await request(fx(), 'POST', '/api/verify', {
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '198.51.100.3' },
      body: '{',
    });
    expect(unauthenticated.status).toBe(401);
    const methods = await request(fx(), 'GET', `/api/verify/methods?scope=${VERIFICATION_SCOPE_PASSKEY_DELETE}`, { access: first.access });
    expect(methods.status).toBe(200);
  });

  it('accepts only a valid browser password envelope when encryption is enabled', async () => {
    if (!encrypted) throw new Error('the encrypted gateway never started');
    const encryptedFixture = encrypted;
    const user = await encryptedFixture.database.main.user.create({
      data: seedUser(`encrypted-${randomBytes(4).toString('hex')}`, { password: passwordHash }),
    });
    const bundle = await encryptedFixture.auth.createLoginSession(Number(user.id), 'password', LOGIN_CONTEXT);
    const signed: SignedIn = {
      userId: Number(user.id), username: user.username, access: bundle.access_token,
      identity: await parseAccessToken(bundle.access_token),
    };
    const keyReply = await request(encryptedFixture, 'GET', '/api/user/login/encryption-key');
    const publicKey = createPublicKey(keyReply.body.data.public_key);
    const keyId = keyReply.body.data.kid as string;
    const envelope = publicEncrypt({
      key: publicKey,
      padding: constants.RSA_PKCS1_OAEP_PADDING,
      oaepHash: 'sha256',
    }, Buffer.from(PASSWORD, 'utf8')).toString('base64');
    const tampered = `${envelope.slice(0, -1)}${envelope.endsWith('A') ? 'B' : 'A'}`;
    const verify = (passwordEncrypted: string) => request(encryptedFixture, 'POST', '/api/verify', {
      access: signed.access,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        method: 'password', scope: VERIFICATION_SCOPE_PASSWORD_CHANGE,
        password: PASSWORD, password_encrypted: passwordEncrypted, encryption_key_id: keyId,
      }),
    });
    expect((await verify(tampered)).body.code).toBe('SECURITY_VERIFICATION_FAILED');
    expect((await verify('')).body.code).toBe('SECURITY_VERIFICATION_FAILED');
    const success = await verify(envelope);
    expect(success.status).toBe(200);
    expect(success.body.success).toBe(true);
    expect(success.text).not.toContain(PASSWORD);
    expect(success.text).not.toContain(envelope);
  });

  it('keeps passwords, codes, access tokens, and proofs out of verification logs', async () => {
    const user = await fx().database.main.user.create({
      data: seedUser(`log-${randomBytes(4).toString('hex')}`, { password: passwordHash }),
    });
    const bundle = await fx().auth.createLoginSession(Number(user.id), 'password', LOGIN_CONTEXT);
    const signed: SignedIn = {
      userId: Number(user.id), username: user.username, access: bundle.access_token,
      identity: await parseAccessToken(bundle.access_token),
    };
    const stdout: string[] = [];
    const stderr: string[] = [];
    const make = (sink: string[], target: NodeJS.WritableStream): GoWriter => ({
      write: (text) => { sink.push(text); target.write(text); },
    });
    setLogWriters(make(stdout, process.stdout), make(stderr, process.stderr));
    try {
      await postVerify(fx(), signed, {
        method: 'password', scope: VERIFICATION_SCOPE_PASSWORD_CHANGE, password: 'wrong-secret',
      });
      const success = await postVerify(fx(), signed, {
        method: 'password', scope: VERIFICATION_SCOPE_PASSWORD_CHANGE, password: PASSWORD,
      });
      await new Promise((resolve) => setImmediate(resolve));
      const written = stdout.join('') + stderr.join('');
      for (const secret of [PASSWORD, 'wrong-secret', signed.access]) {
        expect(success.text).not.toContain(secret);
      }
      for (const secret of [PASSWORD, 'wrong-secret', signed.access, success.body.data.proof_token]) {
        expect(written).not.toContain(secret);
      }
      expect(written).toContain('security verification succeeded');
      expect(written).toContain(`user_id=${signed.userId}`);
    } finally {
      setLogWriters(
        { write: (text) => process.stdout.write(text) },
        { write: (text) => process.stderr.write(text) },
      );
    }
  });
});
