import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import type { INestApplication } from '@nestjs/common';
import { execFileSync } from 'node:child_process';
import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  sign,
  type KeyObject,
} from 'node:crypto';
import fs from 'node:fs';
import http, { type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { isoCBOR } from '@simplewebauthn/server/helpers';
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from '@simplewebauthn/server';

import { createApp } from '../src/app';
import { ROLE_ADMIN_USER, ROLE_COMMON_USER, ROLE_ROOT_USER } from '../src/common/constants';
import { hashAccountPassword } from '../src/common/account-password';
import { marshal, unmarshal } from '../src/common/json';
import { sysError, sysLog } from '../src/common/sys-log';
import { loadEnv } from '../src/config/env';
import { applyLanguage } from '../src/config/language';
import { DatabaseService } from '../src/db/database';
import {
  AUTH_FLOW_PURPOSE_PASSKEY_LOGIN,
  AUTH_FLOW_PURPOSE_PASSKEY_REGISTER,
  AUTH_FLOW_PURPOSE_PASSKEY_STEP_UP,
  AUTH_FLOW_PURPOSE_SECURITY_PROOF,
} from '../src/model/auth-flow';
import { USER_SESSION_STATUS_ACTIVE, USER_SESSION_STATUS_REVOKED } from '../src/model/user-session';
import {
  VERIFICATION_SCOPE_ADMIN_USER_PASSKEY_RESET,
  VERIFICATION_SCOPE_PASSKEY_DELETE,
  VERIFICATION_SCOPE_PASSKEY_REGISTER,
  VERIFICATION_SCOPE_PASSWORD_CHANGE,
} from '../src/service/security-verification';
import { logError } from '../src/logger/logger';
import { setKitDebug, setLogging, setSystemErrorLogging } from '../src/relaykit/kit/log';

const root = path.resolve(__dirname, '..');
const pgAdminDsn = process.env.TEST_PG_ADMIN_DSN ?? '';
const secret = 'e2e-passkey-login-http';
const rpId = 'example.com';
const origin = 'https://example.com';
const loginPassword = 'Correct horse battery staple';
let loginPasswordHash: string;
const tempDirs: string[] = [];

const envKeys = [
  'ANONYMOUS_REQUEST_BODY_LIMIT_KB', 'SESSION_SECRET', 'SQL_DSN', 'SQLITE_PATH',
  'LOG_SQL_DSN', 'SESSION_COOKIE_SECURE', 'SESSION_COOKIE_TRUSTED_URL', 'TRUSTED_PROXIES',
  'FRONTEND_BASE_URL', 'FRONTEND_PATH', 'FRONTEND', 'NODE_TYPE', 'DEFAULT_LANGUAGE',
  'DEBUG', 'PORT', 'HOST', 'SHUTDOWN_TIMEOUT_SECONDS', 'CRITICAL_RATE_LIMIT_ENABLE',
  'CRITICAL_RATE_LIMIT', 'CRITICAL_RATE_LIMIT_DURATION', 'USER_SESSION_ACTIVE_LIMIT',
  'USER_SESSION_ISSUANCE_LIMIT', 'USER_SESSION_ISSUANCE_WINDOW_SECONDS', 'REDIS_CONN_STRING',
];

interface Fixture {
  app: INestApplication;
  server: Server;
  baseUrl: string;
  database: DatabaseService;
  close(): Promise<void>;
}

interface Reply {
  status: number;
  text: string;
  body: any;
  headers: Record<string, string>;
  setCookies: string[];
}

interface Authenticator {
  credentialID: Buffer;
  credentialIDBase64: string;
  publicKey: Buffer;
  privateKey: KeyObject;
  userId: number;
  username: string;
}

interface AssertionOptions {
  type?: string;
  challenge?: string;
  signedOrigin?: string;
  requestOrigin?: string;
  crossOrigin?: boolean;
  userHandle?: string | null;
  counter?: number;
  up?: boolean;
  uv?: boolean;
  be?: boolean;
  bs?: boolean;
  at?: boolean;
  rpHash?: Buffer;
  rawId?: string;
  id?: string;
  badSignature?: boolean;
}

interface RegistrationOptions {
  type?: string;
  challenge?: string;
  signedOrigin?: string;
  crossOrigin?: boolean;
  up?: boolean;
  uv?: boolean;
  be?: boolean;
  bs?: boolean;
  rpHash?: Buffer;
  rawId?: string;
  id?: string;
  transports?: NonNullable<RegistrationResponseJSON['response']['transports']>;
  authenticatorAttachment?: RegistrationResponseJSON['authenticatorAttachment'];
  attestationFormat?: string;
}

function pushSchema(dialect: 'sqlite' | 'postgres', env: Record<string, string>): void {
  execFileSync(
    process.execPath,
    [path.join(root, 'scripts', 'prisma-multi-dialect.mjs'), 'push', dialect, 'main'],
    { cwd: root, env: { ...process.env, LOG_SQL_DSN: '', ...env }, stdio: 'pipe' },
  );
}

async function startFixture(
  databaseEnv: Record<string, string>,
  overrides: Record<string, string> = {},
): Promise<Fixture> {
  for (const key of envKeys) delete process.env[key];
  Object.assign(process.env, {
    SESSION_SECRET: secret,
    ANONYMOUS_REQUEST_BODY_LIMIT_KB: '16',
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
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return {
    app,
    server,
    baseUrl: `http://127.0.0.1:${port}`,
    database: app.get(DatabaseService),
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await app.close();
    },
  };
}

async function startSqliteFixture(overrides: Record<string, string> = {}): Promise<Fixture> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'na-passkey-http-'));
  tempDirs.push(dir);
  const databaseEnv = { SQL_DSN: '', SQLITE_PATH: path.join(dir, 'gateway.db') };
  pushSchema('sqlite', databaseEnv);
  return startFixture(databaseEnv, overrides);
}

async function request(
  fx: Fixture,
  urlPath: string,
  body: unknown,
  headers: Record<string, string> = { 'content-type': 'application/json', origin },
  method = 'POST',
): Promise<Reply> {
  const response = await fetch(fx.baseUrl + urlPath, {
    method,
    headers,
    body: method === 'GET' || method === 'HEAD' ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    redirect: 'manual',
  });
  const collected: Record<string, string> = {};
  response.headers.forEach((value, key) => {
    if (key !== 'set-cookie') collected[key] = value;
  });
  const text = await response.text();
  let parsed: any;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = text;
  }
  return { status: response.status, text, body: parsed, headers: collected, setCookies: response.headers.getSetCookie() };
}

function base64URL(value: Buffer | Uint8Array): string {
  return Buffer.from(value).toString('base64url');
}

async function setOption(fx: Fixture, key: string, value: string): Promise<void> {
  await fx.database.main.option.upsert({ where: { key }, create: { key, value }, update: { value } });
}

async function configurePasskey(fx: Fixture): Promise<void> {
  await setOption(fx, 'passkey.enabled', 'true');
  await setOption(fx, 'passkey.rp_id', rpId);
  await setOption(fx, 'passkey.origins', origin);
  await setOption(fx, 'passkey.legacy_rp_ids', '');
  await setOption(fx, 'passkey.allow_insecure_origin', 'false');
}

async function createAccount(fx: Fixture, status = 1, role = ROLE_COMMON_USER): Promise<{ id: number; username: string }> {
  const username = `passkey-${randomUUID()}`;
  const user = await fx.database.main.user.create({
    data: {
      username,
      password: 'unused',
      display_name: '',
      email: '',
      github_id: '',
      discord_id: '',
      oidc_id: '',
      wechat_id: '',
      telegram_id: '',
      aff_code: randomBytes(16).toString('hex'),
      linux_do_id: '',
      setting: '',
      remark: '',
      stripe_customer: '',
      status,
      role,
      auth_version: 1,
      created_at: 1,
    },
  });
  return { id: Number(user.id), username };
}

async function createCredential(
  fx: Fixture,
  user?: { id: number; username: string },
): Promise<Authenticator> {
  const account = user ?? await createAccount(fx);
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const spki = publicKey.export({ format: 'der', type: 'spki' }) as Buffer;
  const point = spki.subarray(-65);
  const cose = Buffer.from(isoCBOR.encode(new Map<number, number | Buffer>([
    [1, 2],
    [3, -7],
    [-1, 1],
    [-2, point.subarray(1, 33)],
    [-3, point.subarray(33, 65)],
  ])));
  const credentialID = randomBytes(32);
  return {
    credentialID,
    credentialIDBase64: credentialID.toString('base64'),
    publicKey: cose,
    privateKey,
    userId: account.id,
    username: account.username,
  };
}

async function createAuthenticator(
  fx: Fixture,
  signCount = 0,
  user?: { id: number; username: string },
): Promise<Authenticator> {
  const auth = await createCredential(fx, user);
  await fx.database.main.passkeyCredential.create({
    data: {
      user_id: auth.userId,
      rp_id: rpId,
      credential_id: auth.credentialIDBase64,
      public_key: auth.publicKey.toString('base64'),
      attestation_type: 'none',
      aaguid: Buffer.alloc(16).toString('base64'),
      sign_count: BigInt(signCount),
      clone_warning: false,
      user_present: false,
      user_verified: false,
      backup_eligible: false,
      backup_state: false,
      transports: '["internal"]',
      attachment: 'platform',
      created_at: new Date(),
      updated_at: new Date(),
    },
  });
  return auth;
}

async function begin(fx: Fixture, hint = '', requestOrigin = origin): Promise<any> {
  const reply = await request(fx, '/api/user/passkey/login/begin', { rp_id: hint }, {
    'content-type': 'application/json',
    origin: requestOrigin,
  });
  expect(reply.status).toBe(200);
  expect(reply.body.success).toBe(true);
  return reply.body.data;
}

async function passwordChallenge(fx: Fixture, auth: Authenticator): Promise<any> {
  await fx.database.main.user.update({
    where: { id: auth.userId },
    data: { password: loginPasswordHash },
  });
  const reply = await request(fx, '/api/user/login', {
    username: auth.username,
    password: loginPassword,
  });
  expect(reply.status).toBe(200);
  expect(reply.body).toMatchObject({ success: true, data: { require_verification: true } });
  expect(reply.setCookies).toHaveLength(0);
  return reply.body.data;
}

async function beginLoginFactor(
  fx: Fixture,
  challenge: any,
  hint = '',
  requestOrigin = origin,
): Promise<Reply> {
  return request(fx, '/api/user/login/passkey/begin', {
    flow_token: challenge.flow_token,
    rp_id: hint,
  }, {
    'content-type': 'application/json',
    origin: requestOrigin,
  });
}

async function finishLoginFactor(
  fx: Fixture,
  challenge: any,
  flow: any,
  credential: unknown,
  requestOrigin = origin,
): Promise<Reply> {
  return request(fx, '/api/user/login/passkey/finish', {
    flow_token: challenge.flow_token,
    passkey_flow_token: flow.flow_token,
    credential,
  }, {
    'content-type': 'application/json',
    origin: requestOrigin,
  });
}

function authenticatorData(options: AssertionOptions, selectedRPID: string): Buffer {
  const flags = (options.up === false ? 0 : 0x01) | (options.uv === false ? 0 : 0x04) |
    (options.be ? 0x08 : 0) | (options.bs ? 0x10 : 0) | (options.at ? 0x40 : 0);
  const counter = Buffer.alloc(4);
  counter.writeUInt32BE(options.counter ?? 1);
  const parts = [
    options.rpHash ?? createHash('sha256').update(selectedRPID).digest(),
    Buffer.from([flags]),
    counter,
  ];
  if (options.at) {
    const credentialLength = Buffer.alloc(2);
    credentialLength.writeUInt16BE(0);
    parts.push(Buffer.alloc(16), credentialLength, Buffer.from([0xa0]));
  }
  return Buffer.concat(parts);
}

function assertionJSON(
  auth: Authenticator,
  flow: any,
  options: AssertionOptions = {},
): AuthenticationResponseJSON {
  const selectedRPID: string = flow.options.publicKey.rpId;
  const authData = authenticatorData(options, selectedRPID);
  const clientData = Buffer.from(JSON.stringify({
    type: options.type ?? 'webauthn.get',
    challenge: options.challenge ?? flow.options.publicKey.challenge,
    origin: options.signedOrigin ?? origin,
    crossOrigin: options.crossOrigin ?? false,
  }));
  const signed = Buffer.concat([authData, createHash('sha256').update(clientData).digest()]);
  const signature = options.badSignature ? Buffer.alloc(64) : sign('sha256', signed, auth.privateKey);
  const rawId = options.rawId ?? base64URL(auth.credentialID);
  return {
    id: options.id ?? rawId,
    rawId,
    type: 'public-key',
    response: {
      clientDataJSON: base64URL(clientData),
      authenticatorData: base64URL(authData),
      signature: base64URL(signature),
      ...(options.userHandle === null
        ? {}
        : { userHandle: base64URL(Buffer.from(options.userHandle ?? String(auth.userId))) }),
    },
    clientExtensionResults: {},
  };
}

function registrationJSON(
  auth: Authenticator,
  flow: any,
  options: RegistrationOptions = {},
): RegistrationResponseJSON {
  const selectedRPID: string = flow.options.publicKey.rp.id;
  const flags = (options.up === false ? 0 : 0x01) | (options.uv === false ? 0 : 0x04) |
    (options.be ? 0x08 : 0) | (options.bs ? 0x10 : 0) | 0x40;
  const credentialLength = Buffer.alloc(2);
  credentialLength.writeUInt16BE(auth.credentialID.length);
  const authData = Buffer.concat([
    options.rpHash ?? createHash('sha256').update(selectedRPID).digest(),
    Buffer.from([flags]),
    Buffer.alloc(4),
    Buffer.alloc(16),
    credentialLength,
    auth.credentialID,
    auth.publicKey,
  ]);
  const clientData = Buffer.from(JSON.stringify({
    type: options.type ?? 'webauthn.create',
    challenge: options.challenge ?? flow.options.publicKey.challenge,
    origin: options.signedOrigin ?? origin,
    crossOrigin: options.crossOrigin ?? false,
  }));
  const attestationObject = Buffer.from(isoCBOR.encode(new Map<string, string | Buffer | Map<string, never>>([
    ['fmt', options.attestationFormat ?? 'none'],
    ['attStmt', new Map<string, never>()],
    ['authData', authData],
  ])));
  const rawId = options.rawId ?? base64URL(auth.credentialID);
  return {
    id: options.id ?? rawId,
    rawId,
    type: 'public-key',
    response: {
      clientDataJSON: base64URL(clientData),
      attestationObject: base64URL(attestationObject),
      transports: options.transports ?? ['internal'],
    },
    authenticatorAttachment: options.authenticatorAttachment ?? 'platform',
    clientExtensionResults: {},
  };
}

async function finish(fx: Fixture, flow: any, credential: unknown, requestOrigin = origin): Promise<Reply> {
  return request(fx, '/api/user/passkey/login/finish', { flow_token: flow.flow_token, credential }, {
    'content-type': 'application/json',
    origin: requestOrigin,
  });
}

function accountHeaders(access: string, proof = '', requestOrigin = origin): Record<string, string> {
  return {
    'content-type': 'application/json',
    origin: requestOrigin,
    authorization: `Bearer ${access}`,
    ...(proof === '' ? {} : { 'x-security-proof': proof }),
  };
}

async function signInWithPassword(
  fx: Fixture,
  account: { id: number; username: string },
): Promise<string> {
  await fx.database.main.user.update({
    where: { id: account.id },
    data: { password: loginPasswordHash },
  });
  const reply = await request(fx, '/api/user/login', {
    username: account.username,
    password: loginPassword,
  });
  expect(reply.status).toBe(200);
  expect(reply.body).toMatchObject({ success: true, data: { access_token: expect.any(String) } });
  return reply.body.data.access_token as string;
}

async function signInWithPasskey(fx: Fixture, auth: Authenticator): Promise<string> {
  const stored = await fx.database.main.passkeyCredential.findUniqueOrThrow({
    where: { credential_id: auth.credentialIDBase64 },
  });
  const flow = await begin(fx);
  const reply = await finish(fx, flow, assertionJSON(auth, flow, {
    counter: Number(stored.sign_count) + 1,
  }));
  expect(reply.status).toBe(200);
  expect(reply.body).toMatchObject({ success: true, data: { access_token: expect.any(String) } });
  return reply.body.data.access_token as string;
}

async function issuePasswordProof(fx: Fixture, access: string, scope: string, context?: unknown): Promise<any> {
  const reply = await request(fx, '/api/verify', {
    method: 'password',
    scope,
    password: loginPassword,
    ...(context === undefined ? {} : { context }),
  }, accountHeaders(access));
  expect(reply.status).toBe(200);
  expect(reply.body.success).toBe(true);
  return reply.body.data;
}

async function passkeyStatus(fx: Fixture, access: string): Promise<Reply> {
  return request(fx, '/api/user/passkey', undefined, accountHeaders(access), 'GET');
}

async function beginRegistration(fx: Fixture, access: string, proof: string): Promise<Reply> {
  return request(fx, '/api/user/passkey/register/begin', {}, accountHeaders(access, proof));
}

async function finishRegistration(fx: Fixture, access: string, flow: any, credential: unknown): Promise<Reply> {
  return request(fx, '/api/user/passkey/register/finish', {
    flow_token: flow.flow_token,
    credential,
  }, accountHeaders(access));
}

async function deletePasskey(fx: Fixture, access: string, proof: string): Promise<Reply> {
  return request(fx, '/api/user/passkey', undefined, accountHeaders(access, proof), 'DELETE');
}

async function resetPasskey(fx: Fixture, access: string, userId: number, proof = ''): Promise<Reply> {
  return request(fx, `/api/user/${userId}/reset_passkey`, undefined, accountHeaders(access, proof), 'DELETE');
}

async function beginStepUp(
  fx: Fixture,
  access: string,
  scope: string,
  hint = '',
  context?: unknown,
): Promise<Reply> {
  return request(fx, '/api/user/passkey/verify/begin', {
    scope,
    rp_id: hint,
    ...(context === undefined ? {} : { context }),
  }, accountHeaders(access));
}

async function finishStepUp(fx: Fixture, access: string, flow: any, credential: unknown): Promise<Reply> {
  return request(fx, '/api/user/passkey/verify/finish', {
    flow_token: flow.flow_token,
    credential,
  }, accountHeaders(access));
}

function decodeJWT(token: string): Record<string, any> {
  return JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
}

async function securityAudits(fx: Fixture, userId: number, action: string): Promise<any[]> {
  return fx.database.main.auditLog.findMany({
    where: { user_id: BigInt(userId), action },
    orderBy: { id: 'asc' },
  });
}

function auditParams(row: any): any {
  return typeof row.other === 'string' ? JSON.parse(row.other).op.params : row.other.op.params;
}

function auditOther(row: any): any {
  return typeof row.other === 'string' ? JSON.parse(row.other) : row.other;
}

function expectVerificationFailure(reply: Reply): void {
  expect(reply.status).toBe(200);
  expect(reply.body).toMatchObject({
    success: false,
    code: 'SECURITY_VERIFICATION_FAILED',
    message: 'Verification failed. Please try again.',
  });
}

function describePasskeyLogin(label: string, getFixture: () => Fixture | null): void {
  describe(`discoverable Passkey login over HTTP on ${label}`, () => {
    const fx = (): Fixture => {
      const fixture = getFixture();
      if (!fixture) throw new Error(`the ${label} gateway never started`);
      return fixture;
    };

    beforeEach(async () => {
      await configurePasskey(fx());
    });

    it('issues a real session after a signed discoverable assertion with mandatory UV even when 2FA is enabled', async () => {
      const auth = await createAuthenticator(fx());
      await fx().database.main.twoFA.create({
        data: {
          user_id: auth.userId,
          secret: 'JBSWY3DPEHPK3PXP',
          is_enabled: true,
          failed_attempts: 0,
          created_at: new Date(),
          updated_at: new Date(),
        },
      });
      const flow = await begin(fx());
      expect(flow.options.publicKey).toMatchObject({
        timeout: 120000,
        rpId,
        userVerification: 'required',
      });
      expect(flow.options.publicKey.allowCredentials).toBeUndefined();
      expect(Buffer.from(flow.options.publicKey.challenge, 'base64url')).toHaveLength(32);
      expect(flow.flow_token).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(flow.expires_at).toBeGreaterThan(Math.floor(Date.now() / 1000));

      const reply = await finish(fx(), flow, assertionJSON(auth, flow));
      expect(reply.status).toBe(200);
      expect(reply.body.success).toBe(true);
      expect(reply.body.data.session).toMatchObject({ current: true, login_method: 'passkey' });
      expect(reply.body.data.user.id).toBe(auth.userId);
      expect(reply.body.data.user.password).toBeUndefined();
      expect(reply.body.data.refresh_token).toBeUndefined();
      expect(reply.text).not.toContain('refreshToken');
      expect(reply.setCookies.join('\n')).toContain('HttpOnly');
      expect(reply.headers['cache-control']).toContain('no-store');

      const stored = await fx().database.main.passkeyCredential.findFirstOrThrow({
        where: { credential_id: auth.credentialIDBase64 },
      });
      expect(stored.sign_count).toBe(1n);
      expect(stored.user_present).toBe(true);
      expect(stored.user_verified).toBe(true);
      expect(stored.last_used_at).not.toBeNull();
      const sessions = await fx().database.main.userSession.findMany({ where: { user_id: auth.userId } });
      expect(sessions).toHaveLength(1);
      const authenticated = await fetch(`${fx().baseUrl}/api/user/sessions`, {
        headers: { authorization: `Bearer ${reply.body.data.access_token}` },
      });
      expect(authenticated.status).toBe(200);
      const authenticatedBody = await authenticated.json() as { success?: boolean };
      expect(authenticatedBody.success).toBe(true);
    });

    it('binds by rawId rather than a client-controlled id and consumes the flow once', async () => {
      const auth = await createAuthenticator(fx());
      const flow = await begin(fx());
      const credential = assertionJSON(auth, flow, { id: 'client-controlled-id' });
      const first = await finish(fx(), flow, credential);
      expect(first.body.success).toBe(true);
      const replay = await finish(fx(), flow, credential);
      expect(replay.body).toMatchObject({ success: false, code: 'AUTH_FLOW_INVALID' });
      expect(await fx().database.main.userSession.count({ where: { user_id: auth.userId } })).toBe(1);
    });

    it('does not consume the flow when credential decoding fails', async () => {
      const auth = await createAuthenticator(fx());
      const flow = await begin(fx());
      const malformed = await finish(fx(), flow, { type: 'public-key', rawId: '!!!' });
      expectVerificationFailure(malformed);
      expectVerificationFailure(await finish(fx(), flow, null));
      const valid = await finish(fx(), flow, assertionJSON(auth, flow));
      expect(valid.body.success).toBe(true);
    });

    it('rolls back an expired embedded ceremony so the same flow can be retried', async () => {
      const auth = await createAuthenticator(fx());
      const flow = await begin(fx());
      const row = await fx().database.main.authFlow.findFirstOrThrow({
        where: { purpose: AUTH_FLOW_PURPOSE_PASSKEY_LOGIN },
        orderBy: { id: 'desc' },
      });
      const payload = unmarshal(row.payload ?? '{}') as any;
      const original = row.payload;
      payload.session_data.expires = new Date(Date.now() - 1000).toISOString();
      await fx().database.main.authFlow.update({
        where: { id: row.id },
        data: { payload: marshal(payload) },
      });
      const expired = await finish(fx(), flow, assertionJSON(auth, flow));
      expect(expired.body).toMatchObject({ success: false, code: 'AUTH_FLOW_INVALID' });
      await fx().database.main.authFlow.update({ where: { id: row.id }, data: { payload: original } });
      const retried = await finish(fx(), flow, assertionJSON(auth, flow));
      expect(retried.body.success).toBe(true);
    });

    it.each([
      ['missing UP', { up: false }],
      ['missing UV', { uv: false }],
      ['cross-origin assertion', { crossOrigin: true }],
      ['wrong signed origin', { signedOrigin: 'https://evil.example' }],
      ['wrong RP hash', { rpHash: createHash('sha256').update('evil.example').digest() }],
      ['wrong challenge', { challenge: 'wrong-challenge' }],
      ['wrong ceremony type', { type: 'webauthn.create' }],
      ['bad signature', { badSignature: true }],
      ['missing user handle', { userHandle: null }],
      ['mismatched user handle', { userHandle: '999999999' }],
      ['alternate numeric user handle', { userHandle: 'leading-zero' }],
      ['changed backup eligibility', { be: true }],
      ['backup state without eligibility', { bs: true }],
      ['attested credential data in an assertion', { at: true }],
    ] as Array<[string, AssertionOptions]>)('rejects %s without creating a session', async (_name, options) => {
      const auth = await createAuthenticator(fx());
      const normalized = options.userHandle === 'leading-zero'
        ? { ...options, userHandle: `000${auth.userId}` }
        : options;
      const flow = await begin(fx());
      const reply = await finish(fx(), flow, assertionJSON(auth, flow, normalized));
      expectVerificationFailure(reply);
      expect(await fx().database.main.userSession.count({ where: { user_id: auth.userId } })).toBe(0);
    });

    it('checks request Origin independently and accepts canonical signed origins', async () => {
      const auth = await createAuthenticator(fx());
      const wrongRequestFlow = await begin(fx());
      const wrongRequest = await finish(
        fx(), wrongRequestFlow, assertionJSON(auth, wrongRequestFlow), 'https://evil.example',
      );
      expect(wrongRequest.body).toMatchObject({ success: false, code: 'PASSKEY_RP_ID_UNAVAILABLE' });
      expect(await fx().database.main.userSession.count({ where: { user_id: auth.userId } })).toBe(0);

      const canonicalFlow = await begin(fx());
      const canonical = await finish(fx(), canonicalFlow, assertionJSON(auth, canonicalFlow, {
        signedOrigin: 'https://EXAMPLE.com:443',
      }));
      expect(canonical.body).toMatchObject({ success: true });
    });

    it('returns the same verification failure for an unknown credential', async () => {
      const auth = await createAuthenticator(fx());
      const flow = await begin(fx());
      const reply = await finish(fx(), flow, assertionJSON(auth, flow, { rawId: base64URL(randomBytes(32)) }));
      expectVerificationFailure(reply);
      expect((await finish(fx(), flow, assertionJSON(auth, flow))).body).toMatchObject({
        success: false, code: 'AUTH_FLOW_INVALID',
      });
    });

    it('rejects a credential bound to a different RP ID', async () => {
      const auth = await createAuthenticator(fx());
      await fx().database.main.passkeyCredential.update({
        where: { credential_id: auth.credentialIDBase64 },
        data: { rp_id: 'other.example' },
      });
      const flow = await begin(fx());
      expectVerificationFailure(await finish(fx(), flow, assertionJSON(auth, flow)));
    });

    it('rejects disabled users and soft-deleted credentials', async () => {
      const disabledAuth = await createAuthenticator(fx());
      await fx().database.main.user.update({ where: { id: disabledAuth.userId }, data: { status: 2 } });
      const disabledFlow = await begin(fx());
      const disabled = await finish(fx(), disabledFlow, assertionJSON(disabledAuth, disabledFlow));
      expect(disabled).toMatchObject({ status: 401, body: { success: false, code: 'AUTH_UNAUTHORIZED' } });
      expect(await fx().database.main.userSession.count({ where: { user_id: disabledAuth.userId } })).toBe(0);

      const deletedAuth = await createAuthenticator(fx());
      await fx().database.main.passkeyCredential.update({
        where: { credential_id: deletedAuth.credentialIDBase64 },
        data: { deleted_at: new Date() },
      });
      const deletedFlow = await begin(fx());
      expectVerificationFailure(await finish(fx(), deletedFlow, assertionJSON(deletedAuth, deletedFlow)));
    });

    it('preserves the stored counter and clone warning on non-increasing counters', async () => {
      const auth = await createAuthenticator(fx(), 5);
      const firstFlow = await begin(fx());
      expect((await finish(fx(), firstFlow, assertionJSON(auth, firstFlow, { counter: 4 }))).body.success).toBe(true);
      let stored = await fx().database.main.passkeyCredential.findFirstOrThrow({
        where: { credential_id: auth.credentialIDBase64 },
      });
      expect(stored.sign_count).toBe(5n);
      expect(stored.clone_warning).toBe(true);

      const secondFlow = await begin(fx());
      expect((await finish(fx(), secondFlow, assertionJSON(auth, secondFlow, { counter: 6 }))).body.success).toBe(true);
      stored = await fx().database.main.passkeyCredential.findFirstOrThrow({
        where: { credential_id: auth.credentialIDBase64 },
      });
      expect(stored.sign_count).toBe(6n);
      expect(stored.clone_warning).toBe(true);
    });

    it('keeps counters and clone warnings monotonic under concurrent assertions', async () => {
      const auth = await createAuthenticator(fx());
      await fx().database.main.passkeyCredential.update({
        where: { credential_id: auth.credentialIDBase64 },
        data: { clone_warning: true },
      });
      const lowerFlow = await begin(fx());
      const higherFlow = await begin(fx());
      const replies = await Promise.all([
        finish(fx(), lowerFlow, assertionJSON(auth, lowerFlow, { counter: 4 })),
        finish(fx(), higherFlow, assertionJSON(auth, higherFlow, { counter: 5 })),
      ]);
      expect(replies.every((reply) => reply.body.success === true)).toBe(true);
      const stored = await fx().database.main.passkeyCredential.findFirstOrThrow({
        where: { credential_id: auth.credentialIDBase64 },
      });
      expect(stored.sign_count).toBe(5n);
      expect(stored.clone_warning).toBe(true);
    });

    it('rebuilds trust from current settings after the flow is consumed', async () => {
      const auth = await createAuthenticator(fx());
      const flow = await begin(fx());
      await setOption(fx(), 'passkey.rp_id', 'other.example');
      await setOption(fx(), 'passkey.origins', 'https://other.example');
      const reply = await finish(fx(), flow, assertionJSON(auth, flow));
      expect(reply.body).toMatchObject({ success: false, code: 'PASSKEY_RP_ID_UNAVAILABLE' });
    });

    it('keeps RP selection server-controlled and scoped to allowed origins', async () => {
      await setOption(fx(), 'passkey.legacy_rp_ids', 'Legacy.Example.net');
      await setOption(fx(), 'passkey.origins', `${origin},https://legacy.example.net`);
      const selected = await begin(fx(), 'Legacy.Example.net', 'https://legacy.example.net');
      expect(selected.options.publicKey.rpId).toBe('Legacy.Example.net');
      expect(selected.rp_ids).toEqual(['Legacy.Example.net']);
      const auth = await createAuthenticator(fx());
      await fx().database.main.passkeyCredential.update({
        where: { credential_id: auth.credentialIDBase64 },
        data: { rp_id: 'Legacy.Example.net' },
      });
      const legacyLogin = await finish(
        fx(), selected, assertionJSON(auth, selected, { signedOrigin: 'https://legacy.example.net' }),
        'https://legacy.example.net',
      );
      expect(legacyLogin.body).toMatchObject({ success: true });
      const rejected = await request(fx(), '/api/user/passkey/login/begin', { rp_id: rpId }, {
        'content-type': 'application/json', origin: 'https://legacy.example.net',
      });
      expect(rejected.body).toMatchObject({ success: false, code: 'PASSKEY_RP_ID_UNAVAILABLE' });
    });

    it('drops the whole legacy RP list when any entry has an unknown public suffix', async () => {
      await setOption(fx(), 'passkey.legacy_rp_ids', 'Legacy.Example.net,legacy.example.invalid');
      await setOption(fx(), 'passkey.origins', `${origin},https://legacy.example.net,https://legacy.example.invalid`);
      const selected = await begin(fx());
      expect(selected.options.publicKey.rpId).toBe(rpId);
      expect(selected.rp_ids).toEqual([rpId]);
      const rejected = await request(fx(), '/api/user/passkey/login/begin', { rp_id: 'Legacy.Example.net' }, {
        'content-type': 'application/json', origin: 'https://legacy.example.net',
      });
      expect(rejected.body).toMatchObject({ success: false, code: 'PASSKEY_RP_ID_UNAVAILABLE' });
    });

    it('preserves Go scheme detection when the first forwarded protocol is empty', async () => {
      await setOption(fx(), 'passkey.rp_id', 'localhost');
      await setOption(fx(), 'passkey.origins', '');
      const target = new URL('/api/user/passkey/login/begin', fx().baseUrl);
      target.hostname = 'localhost';
      const response = await fetch(target, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: `https://localhost:${target.port}`,
          'x-forwarded-proto': ',https',
        },
        body: '{}',
      });
      const body = await response.json() as any;
      expect(body).toMatchObject({ success: true, data: { options: { publicKey: { rpId: 'localhost' } } } });
    });

    it('accepts JSON regardless of Content-Type and keeps malformed JSON at HTTP 200', async () => {
      const textReply = await request(fx(), '/api/user/passkey/login/begin', '{}', {
        'content-type': 'text/plain', origin,
      });
      expect(textReply.body.success).toBe(true);
      const malformed = await request(fx(), '/api/user/passkey/login/begin', '{', {
        'content-type': 'application/json', origin,
      });
      expect(malformed).toMatchObject({
        status: 200,
        body: { success: false, message: 'Invalid Passkey verification request' },
      });
      const malformedFinish = await request(fx(), '/api/user/passkey/login/finish', '{', {
        'content-type': 'text/plain', origin,
      });
      expect(malformedFinish.body.message).toBe('Invalid Passkey verification request');
    });

    it('returns empty 413 for oversized bodies', async () => {
      const oversized = await request(fx(), '/api/user/passkey/login/begin', 'x'.repeat(17 * 1024), {
        'content-type': 'text/plain', origin,
      });
      expect(oversized).toMatchObject({ status: 413, text: '' });
    });

    it('reports disabled Passkeys without creating a flow', async () => {
      const before = await fx().database.main.authFlow.count({ where: { purpose: AUTH_FLOW_PURPOSE_PASSKEY_LOGIN } });
      await setOption(fx(), 'passkey.enabled', 'false');
      const reply = await request(fx(), '/api/user/passkey/login/begin', {}, {
        'content-type': 'application/json', origin,
      });
      expect(reply.body).toMatchObject({ success: false, message: 'Passkey authentication is disabled.' });
      expect(await fx().database.main.authFlow.count({ where: { purpose: AUTH_FLOW_PURPOSE_PASSKEY_LOGIN } })).toBe(before);
    });

    describe('account-bound Passkey login factor', () => {
      it('completes the primary password flow with only the account credential and mandatory UV', async () => {
        const auth = await createAuthenticator(fx());
        await fx().database.main.twoFA.create({
          data: {
            user_id: auth.userId,
            secret: 'JBSWY3DPEHPK3PXP',
            is_enabled: true,
            failed_attempts: 0,
            created_at: new Date(),
            updated_at: new Date(),
          },
        });
        const challenge = await passwordChallenge(fx(), auth);
        expect(challenge.methods).toEqual([
          { method: '2fa', available: true },
          { method: 'passkey', available: true },
        ]);
        const began = await beginLoginFactor(fx(), challenge);
        expect(began.body.success).toBe(true);
        const flow = began.body.data;
        expect(flow.options.publicKey).toMatchObject({
          timeout: 120000,
          rpId,
          userVerification: 'required',
          allowCredentials: [{
            id: base64URL(auth.credentialID),
            type: 'public-key',
            transports: ['internal'],
          }],
        });
        expect(flow.expires_at).toBeLessThanOrEqual(challenge.expires_at);

        const reply = await finishLoginFactor(
          fx(), challenge, flow, assertionJSON(auth, flow, { userHandle: null }),
        );
        expect(reply.status).toBe(200);
        expect(reply.body.success).toBe(true);
        expect(reply.body.data.session).toMatchObject({ current: true, login_method: 'password' });
        expect(reply.body.data.user).toMatchObject({ id: auth.userId, has_password: true });
        expect(reply.body.data.refresh_token).toBeUndefined();
        expect(reply.setCookies.join('\n')).toContain('HttpOnly');
        const flows = await fx().database.main.authFlow.findMany({ where: { user_id: auth.userId } });
        expect(flows).toHaveLength(2);
        expect(flows.every((row) => row.consumed_at !== null)).toBe(true);
        const stored = await fx().database.main.passkeyCredential.findFirstOrThrow({
          where: { credential_id: auth.credentialIDBase64 },
        });
        expect(stored.sign_count).toBe(1n);
        expect(stored.user_verified).toBe(true);
        expect(stored.last_used_at).not.toBeNull();
        const authenticated = await fetch(`${fx().baseUrl}/api/user/sessions`, {
          headers: { authorization: `Bearer ${reply.body.data.access_token}` },
        });
        expect(authenticated.status).toBe(200);
      });

      it('offers Passkey verification to passkey-only accounts when enabled', async () => {
        const auth = await createAuthenticator(fx());
        const challenge = await passwordChallenge(fx(), auth);
        expect(challenge.methods).toEqual([{ method: 'passkey', available: true }]);
      });

      it('consumes both one-time flows and rejects replay without another session', async () => {
        const auth = await createAuthenticator(fx());
        const challenge = await passwordChallenge(fx(), auth);
        const flow = (await beginLoginFactor(fx(), challenge)).body.data;
        const credential = assertionJSON(auth, flow);
        expect((await finishLoginFactor(fx(), challenge, flow, credential)).body.success).toBe(true);
        const replay = await finishLoginFactor(fx(), challenge, flow, credential);
        expect(replay.body).toMatchObject({ success: false, code: 'AUTH_FLOW_INVALID' });
        expect(await fx().database.main.userSession.count({ where: { user_id: auth.userId } })).toBe(1);
      });

      it('issues exactly one session when two ceremonies race for the same primary flow', async () => {
        const auth = await createAuthenticator(fx());
        const challenge = await passwordChallenge(fx(), auth);
        const firstFlow = (await beginLoginFactor(fx(), challenge)).body.data;
        const secondFlow = (await beginLoginFactor(fx(), challenge)).body.data;
        const replies = await Promise.all([
          finishLoginFactor(fx(), challenge, firstFlow, assertionJSON(auth, firstFlow)),
          finishLoginFactor(fx(), challenge, secondFlow, assertionJSON(auth, secondFlow)),
        ]);
        expect(replies.filter((reply) => reply.body.success)).toHaveLength(1);
        const rejected = replies.filter((reply) => !reply.body.success);
        expect(rejected).toHaveLength(1);
        expect(rejected[0]).toMatchObject({
          status: 200,
          body: { success: false, code: 'AUTH_FLOW_INVALID' },
        });
        const flows = await fx().database.main.authFlow.findMany({ where: { user_id: auth.userId } });
        expect(flows).toHaveLength(3);
        expect(flows.every((row) => row.consumed_at !== null)).toBe(true);
        expect(await fx().database.main.userSession.count({ where: { user_id: auth.userId } })).toBe(1);
        const stored = await fx().database.main.passkeyCredential.findFirstOrThrow({
          where: { credential_id: auth.credentialIDBase64 },
        });
        expect(stored.sign_count).toBe(1n);
        expect(stored.clone_warning).toBe(true);
        expect(stored.last_used_at).not.toBeNull();
      });

      it('parses the credential before consuming either flow', async () => {
        const auth = await createAuthenticator(fx());
        const challenge = await passwordChallenge(fx(), auth);
        const flow = (await beginLoginFactor(fx(), challenge)).body.data;
        expectVerificationFailure(await finishLoginFactor(fx(), challenge, flow, {
          type: 'public-key', rawId: '!!!',
        }));
        const rows = await fx().database.main.authFlow.findMany({ where: { user_id: auth.userId } });
        expect(rows).toHaveLength(2);
        expect(rows.every((row) => row.consumed_at === null)).toBe(true);
        expect((await finishLoginFactor(fx(), challenge, flow, assertionJSON(auth, flow))).body.success).toBe(true);
      });

      it('rolls back an expired embedded ceremony and permits a valid retry', async () => {
        const auth = await createAuthenticator(fx());
        const challenge = await passwordChallenge(fx(), auth);
        const flow = (await beginLoginFactor(fx(), challenge)).body.data;
        const row = await fx().database.main.authFlow.findFirstOrThrow({
          where: { user_id: auth.userId, purpose: 'login_passkey' },
        });
        const original = row.payload;
        const payload = unmarshal(original ?? '{}') as any;
        payload.session_data.expires = new Date(Date.now() - 1000).toISOString();
        await fx().database.main.authFlow.update({
          where: { id: row.id }, data: { payload: marshal(payload) },
        });
        const expired = await finishLoginFactor(fx(), challenge, flow, assertionJSON(auth, flow));
        expect(expired.body).toMatchObject({ success: false, code: 'AUTH_FLOW_INVALID' });
        expect((await fx().database.main.authFlow.findUniqueOrThrow({ where: { id: row.id } })).consumed_at).toBeNull();
        await fx().database.main.authFlow.update({ where: { id: row.id }, data: { payload: original } });
        expect((await finishLoginFactor(fx(), challenge, flow, assertionJSON(auth, flow))).body.success).toBe(true);
      });

      it('rejects a secondary flow issued to another account without consuming it', async () => {
        const first = await createAuthenticator(fx());
        const second = await createAuthenticator(fx());
        const firstChallenge = await passwordChallenge(fx(), first);
        const secondChallenge = await passwordChallenge(fx(), second);
        const secondFlow = (await beginLoginFactor(fx(), secondChallenge)).body.data;
        const rejected = await finishLoginFactor(
          fx(), firstChallenge, secondFlow, assertionJSON(second, secondFlow),
        );
        expect(rejected.body).toMatchObject({ success: false, code: 'AUTH_FLOW_INVALID' });
        const rows = await fx().database.main.authFlow.findMany({
          where: { purpose: 'login_passkey', user_id: second.userId },
        });
        expect(rows).toHaveLength(1);
        expect(rows[0].consumed_at).toBeNull();
        expect(await fx().database.main.userSession.count({
          where: { user_id: { in: [first.userId, second.userId] } },
        })).toBe(0);
      });

      it('consumes but rejects a ceremony rebound to a different primary flow for the same account', async () => {
        const auth = await createAuthenticator(fx());
        const firstChallenge = await passwordChallenge(fx(), auth);
        const secondChallenge = await passwordChallenge(fx(), auth);
        const flow = (await beginLoginFactor(fx(), firstChallenge)).body.data;
        const rejected = await finishLoginFactor(
          fx(), secondChallenge, flow, assertionJSON(auth, flow),
        );
        expect(rejected.body).toMatchObject({ success: false, code: 'AUTH_FLOW_INVALID' });
        const secondary = await fx().database.main.authFlow.findFirstOrThrow({
          where: { user_id: auth.userId, purpose: 'login_passkey' },
        });
        const primary = await fx().database.main.authFlow.findFirstOrThrow({
          where: { user_id: auth.userId, purpose: 'login_verification' },
          orderBy: { id: 'desc' },
        });
        expect(secondary.consumed_at).not.toBeNull();
        expect(primary.consumed_at).toBeNull();
        expect(await fx().database.main.userSession.count({ where: { user_id: auth.userId } })).toBe(0);
      });

      it('rejects an auth-version change before consuming the secondary ceremony', async () => {
        const auth = await createAuthenticator(fx());
        const challenge = await passwordChallenge(fx(), auth);
        const flow = (await beginLoginFactor(fx(), challenge)).body.data;
        await fx().database.main.user.update({
          where: { id: auth.userId }, data: { auth_version: { increment: 1 } },
        });
        const rejected = await finishLoginFactor(fx(), challenge, flow, assertionJSON(auth, flow));
        expect(rejected).toMatchObject({ status: 401, body: { code: 'AUTH_UNAUTHORIZED' } });
        const secondary = await fx().database.main.authFlow.findFirstOrThrow({
          where: { user_id: auth.userId, purpose: 'login_passkey' },
        });
        expect(secondary.consumed_at).toBeNull();
        expect(await fx().database.main.userSession.count({ where: { user_id: auth.userId } })).toBe(0);
      });

      it('binds the assertion to the account credential after consuming the ceremony', async () => {
        const auth = await createAuthenticator(fx());
        const other = await createAuthenticator(fx());
        const challenge = await passwordChallenge(fx(), auth);
        const flow = (await beginLoginFactor(fx(), challenge)).body.data;
        const rejected = await finishLoginFactor(fx(), challenge, flow, assertionJSON(other, flow));
        expectVerificationFailure(rejected);
        const secondary = await fx().database.main.authFlow.findFirstOrThrow({
          where: { user_id: auth.userId, purpose: 'login_passkey' },
        });
        const primary = await fx().database.main.authFlow.findFirstOrThrow({
          where: { user_id: auth.userId, purpose: 'login_verification' },
        });
        expect(secondary.consumed_at).not.toBeNull();
        expect(primary.consumed_at).toBeNull();
        expect(await fx().database.main.userSession.count({ where: { user_id: auth.userId } })).toBe(0);
      });

      it('rejects forged ceremony fields and a mismatched optional user handle', async () => {
        const auth = await createAuthenticator(fx());
        const cases: [string, AssertionOptions][] = [
          ['missing UV', { uv: false }],
          ['cross-origin assertion', { crossOrigin: true }],
          ['wrong signed origin', { signedOrigin: 'https://evil.example' }],
          ['wrong challenge', { challenge: 'wrong-challenge' }],
          ['wrong RP hash', { rpHash: createHash('sha256').update('evil.example').digest() }],
          ['bad signature', { badSignature: true }],
          ['mismatched user handle', { userHandle: '999999999' }],
        ];
        for (const [, options] of cases) {
          const challenge = await passwordChallenge(fx(), auth);
          const flow = (await beginLoginFactor(fx(), challenge)).body.data;
          expectVerificationFailure(await finishLoginFactor(
            fx(), challenge, flow, assertionJSON(auth, flow, options),
          ));
          const rows = await fx().database.main.authFlow.findMany({
            where: { user_id: auth.userId }, orderBy: { id: 'desc' },
          });
          const primary = rows.find((row) => row.purpose === 'login_verification');
          expect(primary?.consumed_at).toBeNull();
        }
        expect(await fx().database.main.userSession.count({ where: { user_id: auth.userId } })).toBe(0);
      });

      it('rechecks method availability and enrollment without spending the primary flow', async () => {
        const auth = await createAuthenticator(fx());
        const challenge = await passwordChallenge(fx(), auth);
        await setOption(fx(), 'passkey.enabled', 'false');
        const disabled = await beginLoginFactor(fx(), challenge);
        expect(disabled.body).toMatchObject({ success: false, code: 'SECURITY_METHOD_UNAVAILABLE' });
        await setOption(fx(), 'passkey.enabled', 'true');
        await fx().database.main.passkeyCredential.update({
          where: { credential_id: auth.credentialIDBase64 }, data: { deleted_at: new Date() },
        });
        const missing = await beginLoginFactor(fx(), challenge);
        expect(missing.body).toMatchObject({ success: false, code: 'SECURITY_PROOF_METHOD_MISMATCH' });
        const primary = await fx().database.main.authFlow.findFirstOrThrow({
          where: { user_id: auth.userId, purpose: 'login_verification' },
        });
        expect(primary.consumed_at).toBeNull();
        expect(await fx().database.main.authFlow.count({
          where: { purpose: 'login_passkey', user_id: auth.userId },
        })).toBe(0);
      });

      it('keeps the credential RP authoritative and revalidates current trust settings', async () => {
        await setOption(fx(), 'passkey.legacy_rp_ids', 'Legacy.Example.net');
        await setOption(fx(), 'passkey.origins', `${origin},https://legacy.example.net`);
        const auth = await createAuthenticator(fx());
        const challenge = await passwordChallenge(fx(), auth);
        const began = await beginLoginFactor(fx(), challenge, 'Legacy.Example.net');
        const flow = began.body.data;
        expect(flow.options.publicKey.rpId).toBe(rpId);
        expect(flow.rp_ids).toEqual([rpId]);
        await setOption(fx(), 'passkey.rp_id', 'other.example');
        await setOption(fx(), 'passkey.origins', 'https://other.example');
        const rejected = await finishLoginFactor(fx(), challenge, flow, assertionJSON(auth, flow));
        expect(rejected.body).toMatchObject({ success: false, code: 'PASSKEY_RP_ID_UNAVAILABLE' });
        const secondary = await fx().database.main.authFlow.findFirstOrThrow({
          where: { user_id: auth.userId, purpose: 'login_passkey' },
        });
        expect(secondary.consumed_at).not.toBeNull();
      });

      it('keeps raw JSON body handling and empty size-limit failures', async () => {
        const auth = await createAuthenticator(fx());
        const challenge = await passwordChallenge(fx(), auth);
        const text = await request(fx(), '/api/user/login/passkey/begin', JSON.stringify({
          flow_token: challenge.flow_token,
        }), { 'content-type': 'text/plain', origin });
        expect(text.body.success).toBe(true);
        const malformedBegin = await request(fx(), '/api/user/login/passkey/begin', '{', {
          'content-type': 'application/json', origin,
        });
        expect(malformedBegin.body).toMatchObject({ success: false, message: 'Invalid parameters' });
        const malformedFinish = await request(fx(), '/api/user/login/passkey/finish', '{', {
          'content-type': 'text/plain', origin,
        });
        expect(malformedFinish.body).toMatchObject({ success: false, message: 'Invalid parameters' });
        for (const urlPath of ['/api/user/login/passkey/begin', '/api/user/login/passkey/finish']) {
          const oversized = await request(fx(), urlPath, 'x'.repeat(17 * 1024), {
            'content-type': 'text/plain', origin,
          });
          expect(oversized).toMatchObject({ status: 413, text: '' });
        }
      });
    });

    describe('authenticated Passkey account lifecycle', () => {
      it('registers a signed credential, preserves null status, rotates the session, and writes a safe audit', async () => {
        const account = await createAccount(fx());
        await fx().database.main.user.update({
          where: { id: account.id },
          data: { display_name: '\u3000  Passkey Display  \u00a0' },
        });
        const access = await signInWithPassword(fx(), account);
        expect((await passkeyStatus(fx(), access)).body.data).toEqual({ enabled: false });
        const proof = await issuePasswordProof(fx(), access, VERIFICATION_SCOPE_PASSKEY_REGISTER);
        const began = await beginRegistration(fx(), access, proof.proof_token);
        expect(began.status).toBe(200);
        expect(began.body.success).toBe(true);
        expect(began.headers['cache-control']).toBe('no-store');
        const flow = began.body.data;
        expect(flow.options.publicKey).toMatchObject({
          rp: { id: rpId },
          timeout: 120000,
          user: {
            id: base64URL(Buffer.from(String(account.id), 'ascii')),
            name: account.username,
            displayName: 'Passkey Display',
          },
          authenticatorSelection: {
            residentKey: 'required',
            userVerification: 'required',
          },
        });
        expect(flow.options.publicKey.excludeCredentials).toEqual([]);
        expect(flow.rp_ids).toBeUndefined();
        const flowRow = await fx().database.main.authFlow.findFirstOrThrow({
          where: { user_id: account.id, purpose: AUTH_FLOW_PURPOSE_PASSKEY_REGISTER },
        });
        const payload = unmarshal(flowRow.payload ?? '{}') as any;
        expect(payload.session_data.user_id).toBe(Buffer.from(String(account.id), 'ascii').toString('base64'));
        expect(payload.session_data.userVerification).toBe('required');
        expect(payload.security.authorization).toMatchObject({
          proof_id: expect.any(Number),
          user_id: account.id,
          session_id: decodeJWT(access).sid,
          auth_version: 1,
          session_version: 1,
          scope: VERIFICATION_SCOPE_PASSKEY_REGISTER,
          method: 'password',
        });
        const ceremonyExpires = Math.floor(Date.parse(payload.session_data.expires) / 1000);
        expect(flow.expires_at - ceremonyExpires).toBeGreaterThanOrEqual(179);
        expect(flow.expires_at - ceremonyExpires).toBeLessThanOrEqual(180);

        const malformed = await finishRegistration(fx(), access, flow, { type: 'public-key', rawId: '!!!' });
        expectVerificationFailure(malformed);
        expect((await fx().database.main.authFlow.findUniqueOrThrow({ where: { id: flowRow.id } })).consumed_at).toBeNull();

        const auth = await createCredential(fx(), account);
        const finished = await finishRegistration(fx(), access, flow, registrationJSON(auth, flow));
        expect(finished.status).toBe(200);
        expect(finished.body).toMatchObject({
          success: true,
          message: 'Passkey registered successfully',
          data: {
            access_token: expect.any(String),
            token_type: expect.any(String),
            session: { current: true, login_method: 'password' },
          },
        });
        expect(finished.body.data.refresh_token).toBeUndefined();
        expect(finished.setCookies).toHaveLength(0);
        const rotatedAccess = finished.body.data.access_token as string;
        expect(decodeJWT(rotatedAccess)).toMatchObject({ sid: decodeJWT(access).sid, uv: 2, sv: 2 });

        const stored = await fx().database.main.passkeyCredential.findFirstOrThrow({
          where: { user_id: account.id },
        });
        expect(stored).toMatchObject({
          credential_id: auth.credentialIDBase64,
          public_key: auth.publicKey.toString('base64'),
          attestation_type: 'none',
          aaguid: Buffer.alloc(16).toString('base64'),
          sign_count: 0n,
          user_present: true,
          user_verified: true,
          backup_eligible: false,
          backup_state: false,
          transports: '["internal"]',
          attachment: 'platform',
          rp_id: rpId,
          last_used_at: null,
        });
        expect((await passkeyStatus(fx(), rotatedAccess)).body.data).toEqual({ enabled: true, last_used_at: null });
        expect((await passkeyStatus(fx(), access)).status).toBe(401);
        const sessions = await fx().database.main.userSession.findMany({ where: { user_id: account.id } });
        expect(sessions).toHaveLength(1);
        expect(sessions[0]).toMatchObject({
          sid: decodeJWT(access).sid,
          status: USER_SESSION_STATUS_ACTIVE,
          user_auth_version: 2n,
          version: 2n,
        });
        const audits = await securityAudits(fx(), account.id, 'user.passkey_register');
        expect(audits).toHaveLength(1);
        expect(audits[0]).toMatchObject({
          category: 'security',
          action: 'user.passkey_register',
          status: 200n,
          success: true,
          content: 'Registered a passkey',
        });
        expect(auditParams(audits[0])).toEqual({});
        const auditText = JSON.stringify(audits, (_, value) => typeof value === 'bigint' ? value.toString() : value);
        expect(auditText).not.toContain(proof.proof_token);
        expect(auditText).not.toContain(rotatedAccess);
        expect(auditText).not.toContain(auth.credentialIDBase64);
      });

      it('requires the proof before registration and does not spend it while Passkeys are disabled', async () => {
        const account = await createAccount(fx());
        const access = await signInWithPassword(fx(), account);
        const missing = await beginRegistration(fx(), access, '');
        expect(missing).toMatchObject({ status: 403, body: { code: 'SECURITY_PROOF_REQUIRED' } });
        const wrongScope = await issuePasswordProof(fx(), access, VERIFICATION_SCOPE_PASSWORD_CHANGE);
        const mismatch = await beginRegistration(fx(), access, wrongScope.proof_token);
        expect(mismatch).toMatchObject({ status: 403, body: { code: 'SECURITY_PROOF_SCOPE_MISMATCH' } });
        const proof = await issuePasswordProof(fx(), access, VERIFICATION_SCOPE_PASSKEY_REGISTER);
        const proofRow = await fx().database.main.authFlow.findFirstOrThrow({
          where: { user_id: account.id, purpose: AUTH_FLOW_PURPOSE_SECURITY_PROOF },
          orderBy: { id: 'desc' },
        });
        await setOption(fx(), 'passkey.enabled', 'false');
        const disabled = await beginRegistration(fx(), access, proof.proof_token);
        expect(disabled.body).toMatchObject({ success: false, message: 'Passkey authentication is disabled.' });
        expect((await fx().database.main.authFlow.findUniqueOrThrow({ where: { id: proofRow.id } })).consumed_at).toBeNull();
        expect(await fx().database.main.authFlow.count({
          where: { user_id: account.id, purpose: AUTH_FLOW_PURPOSE_PASSKEY_REGISTER },
        })).toBe(0);
        await setOption(fx(), 'passkey.enabled', 'true');
        expect((await beginRegistration(fx(), access, proof.proof_token)).body.success).toBe(true);
        const replay = await beginRegistration(fx(), access, proof.proof_token);
        expect(replay).toMatchObject({ status: 403, body: { code: 'SECURITY_PROOF_CONSUMED' } });
        expect(await fx().database.main.authFlow.count({
          where: { user_id: account.id, purpose: AUTH_FLOW_PURPOSE_PASSKEY_REGISTER },
        })).toBe(1);
      });

      it('replaces an existing credential only for the issuing session and revokes other sessions', async () => {
        const existing = await createAuthenticator(fx());
        const account = { id: existing.userId, username: existing.username };
        const access = await signInWithPasskey(fx(), existing);
        const otherAccess = await signInWithPasskey(fx(), existing);
        const verificationFlow = await beginStepUp(fx(), access, VERIFICATION_SCOPE_PASSKEY_REGISTER);
        expect(verificationFlow.body).toMatchObject({ success: true });
        const verified = await finishStepUp(
          fx(), access, verificationFlow.body.data, assertionJSON(existing, verificationFlow.body.data),
        );
        expect(verified.body.success).toBe(true);
        const proof = verified.body.data;
        const began = await beginRegistration(fx(), access, proof.proof_token);
        expect(began.body).toMatchObject({ success: true });
        const flow = began.body.data;
        expect(flow.options.publicKey.excludeCredentials).toEqual([{
          id: base64URL(existing.credentialID),
          type: 'public-key',
          transports: ['internal'],
        }]);
        const replacement = await createCredential(fx(), account);
        const crossSession = await finishRegistration(fx(), otherAccess, flow, registrationJSON(replacement, flow));
        expect(crossSession.body).toMatchObject({ success: false, code: 'AUTH_FLOW_INVALID' });
        const flowRow = await fx().database.main.authFlow.findFirstOrThrow({
          where: { user_id: account.id, purpose: AUTH_FLOW_PURPOSE_PASSKEY_REGISTER },
        });
        expect(flowRow.consumed_at).toBeNull();

        const finished = await finishRegistration(fx(), access, flow, registrationJSON(replacement, flow));
        expect(finished.body.success).toBe(true);
        const rotatedAccess = finished.body.data.access_token as string;
        expect(await fx().database.main.passkeyCredential.findFirst({
          where: { credential_id: existing.credentialIDBase64 },
        })).toBeNull();
        expect(await fx().database.main.passkeyCredential.findFirst({
          where: { credential_id: replacement.credentialIDBase64 },
        })).not.toBeNull();
        expect((await passkeyStatus(fx(), access)).status).toBe(401);
        expect((await passkeyStatus(fx(), otherAccess)).status).toBe(401);
        expect((await passkeyStatus(fx(), rotatedAccess)).body.success).toBe(true);
        const sessions = await fx().database.main.userSession.findMany({
          where: { user_id: account.id }, orderBy: { created_at: 'asc' },
        });
        expect(sessions).toHaveLength(2);
        expect(sessions.filter((session) => session.status === USER_SESSION_STATUS_ACTIVE)).toHaveLength(1);
        expect(sessions.find((session) => session.status === USER_SESSION_STATUS_ACTIVE)).toMatchObject({
          sid: decodeJWT(access).sid,
          user_auth_version: 2n,
          version: 2n,
        });
        expect(sessions.find((session) => session.status === USER_SESSION_STATUS_REVOKED)).toMatchObject({
          revoked_reason: 'passkey_registered',
        });
        expect(await securityAudits(fx(), account.id, 'user.passkey_register')).toHaveLength(1);
      });

      it('rejects forged registration ceremonies without persisting a credential or advancing auth state', async () => {
        const account = await createAccount(fx());
        const access = await signInWithPassword(fx(), account);
        const auth = await createCredential(fx(), account);
        const cases: Array<[string, RegistrationOptions]> = [
          ['missing UP', { up: false }],
          ['missing UV', { uv: false }],
          ['wrong challenge', { challenge: 'wrong-challenge' }],
          ['wrong signed origin', { signedOrigin: 'https://evil.example' }],
          ['wrong RP hash', { rpHash: createHash('sha256').update('evil.example').digest() }],
          ['cross-origin creation', { crossOrigin: true }],
          ['wrong ceremony type', { type: 'webauthn.get' }],
          ['packed attestation without a statement', { attestationFormat: 'packed' }],
        ];
        for (const [, options] of cases) {
          const proof = await issuePasswordProof(fx(), access, VERIFICATION_SCOPE_PASSKEY_REGISTER);
          const began = await beginRegistration(fx(), access, proof.proof_token);
          expect(began.body.success).toBe(true);
          expectVerificationFailure(await finishRegistration(
            fx(), access, began.body.data, registrationJSON(auth, began.body.data, options),
          ));
          expect(await fx().database.main.passkeyCredential.count({ where: { user_id: account.id } })).toBe(0);
          expect((await fx().database.main.user.findUniqueOrThrow({ where: { id: account.id } })).auth_version).toBe(1n);
        }
        const proof = await issuePasswordProof(fx(), access, VERIFICATION_SCOPE_PASSKEY_REGISTER);
        const began = await beginRegistration(fx(), access, proof.proof_token);
        expect((await finishRegistration(fx(), access, began.body.data, registrationJSON(auth, began.body.data))).body.success).toBe(true);
      });

      it('rechecks proof-method availability before deletion and rotates only the current session', async () => {
        const auth = await createAuthenticator(fx(), 7);
        const account = { id: auth.userId, username: auth.username };
        const access = await signInWithPasskey(fx(), auth);
        const otherAccess = await signInWithPasskey(fx(), auth);
        const verificationFlow = await beginStepUp(fx(), access, VERIFICATION_SCOPE_PASSKEY_DELETE);
        expect(verificationFlow.body).toMatchObject({ success: true });
        const verified = await finishStepUp(
          fx(), access, verificationFlow.body.data, assertionJSON(auth, verificationFlow.body.data),
        );
        expect(verified.body.success).toBe(true);
        const proof = verified.body.data;
        const proofRow = await fx().database.main.authFlow.findFirstOrThrow({
          where: { user_id: account.id, purpose: AUTH_FLOW_PURPOSE_SECURITY_PROOF },
          orderBy: { id: 'desc' },
        });
        await setOption(fx(), 'passkey.enabled', 'false');
        const unavailable = await deletePasskey(fx(), access, proof.proof_token);
        expect(unavailable).toMatchObject({
          status: 403,
          body: { success: false, code: 'SECURITY_METHOD_UNAVAILABLE' },
        });
        expect(await fx().database.main.passkeyCredential.findFirst({
          where: { credential_id: auth.credentialIDBase64 },
        })).not.toBeNull();
        expect((await fx().database.main.user.findUniqueOrThrow({ where: { id: account.id } })).auth_version).toBe(1n);
        expect((await fx().database.main.authFlow.findUniqueOrThrow({ where: { id: proofRow.id } })).consumed_at).toBeNull();
        await setOption(fx(), 'passkey.enabled', 'true');
        const deleted = await deletePasskey(fx(), access, proof.proof_token);
        expect(deleted.body).toMatchObject({
          success: true,
          message: 'Passkey removed successfully',
          data: { access_token: expect.any(String), session: { current: true } },
        });
        expect(deleted.body.data.refresh_token).toBeUndefined();
        expect(deleted.setCookies).toHaveLength(0);
        const rotatedAccess = deleted.body.data.access_token as string;
        expect(await fx().database.main.passkeyCredential.findFirst({
          where: { user_id: account.id },
        })).toBeNull();
        expect((await passkeyStatus(fx(), rotatedAccess)).body.data).toEqual({ enabled: false });
        expect((await passkeyStatus(fx(), access)).status).toBe(401);
        expect((await passkeyStatus(fx(), otherAccess)).status).toBe(401);
        const sessions = await fx().database.main.userSession.findMany({
          where: { user_id: account.id }, orderBy: { created_at: 'asc' },
        });
        expect(sessions.filter((session) => session.status === USER_SESSION_STATUS_ACTIVE)).toHaveLength(1);
        expect(sessions.find((session) => session.status === USER_SESSION_STATUS_ACTIVE)).toMatchObject({
          sid: decodeJWT(access).sid,
          user_auth_version: 2n,
          version: 2n,
        });
        expect(sessions.find((session) => session.status === USER_SESSION_STATUS_REVOKED)).toMatchObject({
          revoked_reason: 'passkey_deleted',
        });
        const audits = await securityAudits(fx(), account.id, 'user.passkey_delete');
        expect(audits).toHaveLength(1);
        expect(audits[0]).toMatchObject({ content: 'Deleted a passkey', success: true, status: 200n });
        expect(auditParams(audits[0])).toEqual({});
      });

      it('completes a Passkey step-up proof and uses it for deletion without a refresh cookie', async () => {
        const auth = await createAuthenticator(fx());
        const account = { id: auth.userId, username: auth.username };
        const access = await signInWithPasskey(fx(), auth);
        const otherAccess = await signInWithPasskey(fx(), auth);
        const began = await beginStepUp(fx(), access, VERIFICATION_SCOPE_PASSKEY_DELETE);
        expect(began.body).toMatchObject({ success: true });
        const flow = began.body.data;
        expect(flow.options.publicKey).toMatchObject({
          rpId,
          timeout: 120000,
          userVerification: 'required',
          allowCredentials: [{ id: base64URL(auth.credentialID), type: 'public-key', transports: ['internal'] }],
        });
        expect(flow.rp_ids).toEqual([rpId]);
        const flowRow = await fx().database.main.authFlow.findFirstOrThrow({
          where: { user_id: account.id, purpose: AUTH_FLOW_PURPOSE_PASSKEY_STEP_UP },
        });
        const crossSession = await finishStepUp(fx(), otherAccess, flow, assertionJSON(auth, flow));
        expect(crossSession.body).toMatchObject({ success: false, code: 'AUTH_FLOW_INVALID' });
        const malformed = await finishStepUp(fx(), access, flow, { type: 'public-key', rawId: '!!!' });
        expectVerificationFailure(malformed);
        expect((await fx().database.main.authFlow.findUniqueOrThrow({ where: { id: flowRow.id } })).consumed_at).toBeNull();

        const verified = await finishStepUp(fx(), access, flow, assertionJSON(auth, flow, { counter: 3 }));
        expect(verified.body.success).toBe(true);
        const proof = verified.body.data;
        expect(proof).toMatchObject({ method: 'passkey', scope: VERIFICATION_SCOPE_PASSKEY_DELETE });
        const claims = decodeJWT(proof.proof_token);
        expect(claims.exp - claims.iat).toBe(60);
        expect(claims.sid).toBe(decodeJWT(access).sid);
        expect((await finishStepUp(fx(), access, flow, assertionJSON(auth, flow))).body).toMatchObject({
          success: false, code: 'AUTH_FLOW_INVALID',
        });
        const stored = await fx().database.main.passkeyCredential.findFirstOrThrow({
          where: { credential_id: auth.credentialIDBase64 },
        });
        expect(stored).toMatchObject({ sign_count: 3n, user_present: true, user_verified: true });
        expect(stored.last_used_at).not.toBeNull();
        const verifyAudits = await securityAudits(fx(), account.id, 'user.security_verify');
        expect(verifyAudits).toHaveLength(1);
        expect(verifyAudits[0]).toMatchObject({ content: 'Completed security verification', success: true });
        expect(auditParams(verifyAudits[0])).toEqual({
          method: 'passkey', scope: VERIFICATION_SCOPE_PASSKEY_DELETE,
        });
        expect(JSON.stringify(verifyAudits, (_, value) => typeof value === 'bigint' ? value.toString() : value))
          .not.toContain(proof.proof_token);

        const deleted = await deletePasskey(fx(), access, proof.proof_token);
        expect(deleted.body.success).toBe(true);
        expect(deleted.setCookies).toHaveLength(0);
        expect((await passkeyStatus(fx(), deleted.body.data.access_token)).body.data).toEqual({ enabled: false });
        expect(await securityAudits(fx(), account.id, 'user.passkey_delete')).toHaveLength(1);
      });

      it('rejects forged step-up assertions and rolls back an expired embedded ceremony', async () => {
        const auth = await createAuthenticator(fx());
        const account = { id: auth.userId, username: auth.username };
        const access = await signInWithPasskey(fx(), auth);
        const cases: Array<[string, AssertionOptions]> = [
          ['missing UV', { uv: false }],
          ['wrong challenge', { challenge: 'wrong-challenge' }],
          ['wrong signed origin', { signedOrigin: 'https://evil.example' }],
          ['wrong RP hash', { rpHash: createHash('sha256').update('evil.example').digest() }],
          ['bad signature', { badSignature: true }],
          ['mismatched user handle', { userHandle: '999999999' }],
        ];
        for (const [, options] of cases) {
          const began = await beginStepUp(fx(), access, VERIFICATION_SCOPE_PASSKEY_DELETE);
          expect(began.body).toMatchObject({ success: true });
          expectVerificationFailure(await finishStepUp(
            fx(), access, began.body.data, assertionJSON(auth, began.body.data, options),
          ));
        }
        expect(await fx().database.main.authFlow.count({
          where: { user_id: account.id, purpose: AUTH_FLOW_PURPOSE_SECURITY_PROOF },
        })).toBe(0);

        const began = await beginStepUp(fx(), access, VERIFICATION_SCOPE_PASSKEY_DELETE);
        const flow = began.body.data;
        const row = await fx().database.main.authFlow.findFirstOrThrow({
          where: { user_id: account.id, purpose: AUTH_FLOW_PURPOSE_PASSKEY_STEP_UP },
          orderBy: { id: 'desc' },
        });
        const original = row.payload;
        const payload = unmarshal(original ?? '{}') as any;
        payload.session_data.expires = new Date(Date.now() - 1000).toISOString();
        await fx().database.main.authFlow.update({
          where: { id: row.id }, data: { payload: marshal(payload) },
        });
        const expired = await finishStepUp(fx(), access, flow, assertionJSON(auth, flow));
        expect(expired.body).toMatchObject({ success: false, code: 'AUTH_FLOW_INVALID' });
        expect((await fx().database.main.authFlow.findUniqueOrThrow({ where: { id: row.id } })).consumed_at).toBeNull();
        await fx().database.main.authFlow.update({ where: { id: row.id }, data: { payload: original } });
        expect((await finishStepUp(fx(), access, flow, assertionJSON(auth, flow))).body.success).toBe(true);
      });

      it('honors a server-controlled legacy RP hint for step-up while keeping the credential RP binding', async () => {
        const legacyOrigin = 'https://legacy.example.net';
        await setOption(fx(), 'passkey.legacy_rp_ids', 'Legacy.Example.net');
        await setOption(fx(), 'passkey.origins', `${origin},${legacyOrigin}`);
        const auth = await createAuthenticator(fx());
        const access = await signInWithPasskey(fx(), auth);
        await fx().database.main.passkeyCredential.update({
          where: { credential_id: auth.credentialIDBase64 },
          data: { rp_id: 'Legacy.Example.net' },
        });
        const began = await request(fx(), '/api/user/passkey/verify/begin', {
          scope: VERIFICATION_SCOPE_PASSKEY_DELETE,
          rp_id: 'Legacy.Example.net',
        }, accountHeaders(access, '', legacyOrigin));
        expect(began.body).toMatchObject({
          success: true,
          data: { options: { publicKey: { rpId: 'Legacy.Example.net' } }, rp_ids: ['Legacy.Example.net'] },
        });
        const rejected = await beginStepUp(fx(), access, VERIFICATION_SCOPE_PASSKEY_DELETE, rpId);
        expect(rejected.body).toMatchObject({ success: false, code: 'PASSKEY_RP_ID_UNAVAILABLE' });
      });

      it('requires dashboard authentication on every account lifecycle route', async () => {
        const calls: Array<[string, string, unknown]> = [
          ['GET', '/api/user/passkey', undefined],
          ['POST', '/api/user/passkey/register/begin', {}],
          ['POST', '/api/user/passkey/register/finish', {}],
          ['POST', '/api/user/passkey/verify/begin', {}],
          ['POST', '/api/user/passkey/verify/finish', {}],
          ['DELETE', '/api/user/passkey', undefined],
        ];
        for (const [method, urlPath, body] of calls) {
          const reply = await request(fx(), urlPath, body, { 'content-type': 'application/json', origin }, method);
          expect(reply.status).toBe(401);
          expect(reply.headers['cache-control']).toContain('no-store');
        }
      });

      describe('administrative Passkey reset', () => {
        it('resets a managed credential while Passkeys are disabled and writes an operator audit', async () => {
          const admin = await createAccount(fx(), 1, ROLE_ADMIN_USER);
          const adminAccess = await signInWithPassword(fx(), admin);
          const target = await createAuthenticator(fx());
          const targetAccess = await signInWithPasskey(fx(), target);
          const otherTargetAccess = await signInWithPasskey(fx(), target);
          const proof = await issuePasswordProof(fx(), adminAccess, VERIFICATION_SCOPE_ADMIN_USER_PASSKEY_RESET, {
            user_id: target.userId,
          });
          const proofRow = await fx().database.main.authFlow.findFirstOrThrow({
            where: { user_id: admin.id, purpose: AUTH_FLOW_PURPOSE_SECURITY_PROOF },
            orderBy: { id: 'desc' },
          });
          await setOption(fx(), 'passkey.enabled', 'false');

          const reply = await resetPasskey(fx(), adminAccess, target.userId, proof.proof_token);
          expect(reply).toMatchObject({
            status: 200,
            body: { success: true, message: 'Passkey reset successfully', data: null },
          });
          expect(reply.setCookies).toHaveLength(0);
          expect(await fx().database.main.passkeyCredential.findFirst({
            where: { user_id: target.userId },
          })).toBeNull();
          expect((await fx().database.main.user.findUniqueOrThrow({
            where: { id: target.userId },
          })).auth_version).toBe(2n);
          const targetSessions = await fx().database.main.userSession.findMany({
            where: { user_id: target.userId }, orderBy: { created_at: 'asc' },
          });
          expect(targetSessions).toHaveLength(2);
          expect(targetSessions.every((session) => session.status === USER_SESSION_STATUS_REVOKED)).toBe(true);
          expect(targetSessions.every((session) => session.revoked_reason === 'admin_passkey_reset')).toBe(true);
          expect((await passkeyStatus(fx(), targetAccess)).status).toBe(401);
          expect((await passkeyStatus(fx(), otherTargetAccess)).status).toBe(401);
          expect((await fx().database.main.userSession.findFirstOrThrow({
            where: { sid: decodeJWT(adminAccess).sid },
          })).status).toBe(USER_SESSION_STATUS_ACTIVE);
          expect((await fx().database.main.authFlow.findUniqueOrThrow({
            where: { id: proofRow.id },
          })).consumed_at).not.toBeNull();

          const audits = await securityAudits(fx(), admin.id, 'user.reset_passkey');
          expect(audits).toHaveLength(1);
          expect(audits[0]).toMatchObject({
            user_id: BigInt(admin.id),
            username: admin.username,
            actor_role: BigInt(ROLE_ADMIN_USER),
            category: 'operation',
            action: 'user.reset_passkey',
            content: 'Reset the user passkey',
            method: 'DELETE',
            route: '/api/user/:id/reset_passkey',
            status: 200n,
            success: true,
          });
          expect(auditParams(audits[0])).toEqual({
            username: target.username,
            id: target.userId,
            verification_method: 'password',
            target_user_id: target.userId,
          });
          expect(auditOther(audits[0]).admin_info).toEqual({
            admin_id: admin.id,
            admin_username: admin.username,
            admin_role: ROLE_ADMIN_USER,
            auth_method: 'session',
          });
          const auditText = JSON.stringify(audits, (_, value) => typeof value === 'bigint' ? value.toString() : value);
          expect(auditText).not.toContain(proof.proof_token);
          expect(auditText).not.toContain(adminAccess);
          expect(auditText).not.toContain(targetAccess);
          expect(auditText).not.toContain(target.credentialIDBase64);
          expect(await resetPasskey(fx(), adminAccess, target.userId, proof.proof_token)).toMatchObject({
            status: 403, body: { code: 'SECURITY_PROOF_CONSUMED' },
          });
        });

        it('rejects a proof for another target without consuming it or changing either credential', async () => {
          const admin = await createAccount(fx(), 1, ROLE_ADMIN_USER);
          const adminAccess = await signInWithPassword(fx(), admin);
          const first = await createAuthenticator(fx());
          const second = await createAuthenticator(fx());
          const proof = await issuePasswordProof(fx(), adminAccess, VERIFICATION_SCOPE_ADMIN_USER_PASSKEY_RESET, {
            user_id: first.userId,
          });
          const proofRow = await fx().database.main.authFlow.findFirstOrThrow({
            where: { user_id: admin.id, purpose: AUTH_FLOW_PURPOSE_SECURITY_PROOF },
            orderBy: { id: 'desc' },
          });

          const mismatch = await resetPasskey(fx(), adminAccess, second.userId, proof.proof_token);
          expect(mismatch).toMatchObject({
            status: 403, body: { code: 'SECURITY_PROOF_CONTEXT_MISMATCH' },
          });
          expect((await fx().database.main.authFlow.findUniqueOrThrow({
            where: { id: proofRow.id },
          })).consumed_at).toBeNull();
          expect(await fx().database.main.passkeyCredential.count({
            where: { user_id: { in: [first.userId, second.userId] } },
          })).toBe(2);
          expect((await resetPasskey(fx(), adminAccess, first.userId, proof.proof_token)).body.success).toBe(true);
          expect(await fx().database.main.passkeyCredential.findFirst({
            where: { user_id: second.userId },
          })).not.toBeNull();
        });

        it('checks the role hierarchy before proof consumption and permits root self-management', async () => {
          const member = await createAccount(fx());
          const memberAccess = await signInWithPassword(fx(), member);
          const memberTarget = await createAuthenticator(fx());
          expect(await resetPasskey(fx(), memberAccess, memberTarget.userId)).toMatchObject({
            status: 403, body: { code: 'AUTH_INSUFFICIENT_PRIVILEGE' },
          });
          expect(await fx().database.main.passkeyCredential.findFirst({
            where: { user_id: memberTarget.userId },
          })).not.toBeNull();

          const admin = await createAccount(fx(), 1, ROLE_ADMIN_USER);
          const adminAccess = await signInWithPassword(fx(), admin);
          const peer = await createAccount(fx(), 1, ROLE_ADMIN_USER);
          const peerTarget = await createAuthenticator(fx(), 0, peer);
          const rootTargetAccount = await createAccount(fx(), 1, ROLE_ROOT_USER);
          const rootTarget = await createAuthenticator(fx(), 0, rootTargetAccount);
          for (const target of [peerTarget, rootTarget]) {
            const proof = await issuePasswordProof(fx(), adminAccess, VERIFICATION_SCOPE_ADMIN_USER_PASSKEY_RESET, {
              user_id: target.userId,
            });
            const proofRow = await fx().database.main.authFlow.findFirstOrThrow({
              where: { user_id: admin.id, purpose: AUTH_FLOW_PURPOSE_SECURITY_PROOF },
              orderBy: { id: 'desc' },
            });
            expect(await resetPasskey(fx(), adminAccess, target.userId, proof.proof_token)).toMatchObject({
              status: 200, body: { success: false, message: 'no permission' },
            });
            expect((await fx().database.main.authFlow.findUniqueOrThrow({
              where: { id: proofRow.id },
            })).consumed_at).toBeNull();
            expect(await fx().database.main.passkeyCredential.findFirst({
              where: { user_id: target.userId },
            })).not.toBeNull();
          }
          expect(await request(fx(), '/api/user/not-a-number/reset_passkey', undefined, accountHeaders(adminAccess), 'DELETE'))
            .toMatchObject({ status: 200, body: { success: false, message: 'Invalid user ID' } });

          const root = await createAccount(fx(), 1, ROLE_ROOT_USER);
          const rootAccess = await signInWithPassword(fx(), root);
          const rootCredential = await createAuthenticator(fx(), 0, root);
          const verificationFlow = await beginStepUp(
            fx(), rootAccess, VERIFICATION_SCOPE_ADMIN_USER_PASSKEY_RESET, '', { user_id: root.id },
          );
          expect(verificationFlow.body.success).toBe(true);
          const verified = await finishStepUp(
            fx(), rootAccess, verificationFlow.body.data, assertionJSON(rootCredential, verificationFlow.body.data),
          );
          expect(verified.body.success).toBe(true);
          const proof = verified.body.data;
          expect((await resetPasskey(fx(), rootAccess, root.id, proof.proof_token)).body).toMatchObject({
            success: true, message: 'Passkey reset successfully', data: null,
          });
          expect(await fx().database.main.passkeyCredential.findFirst({
            where: { user_id: root.id },
          })).toBeNull();
          const audits = await securityAudits(fx(), root.id, 'user.reset_passkey');
          expect(audits).toHaveLength(1);
          expect(auditParams(audits[0])).toEqual({
            username: root.username,
            id: root.id,
            verification_method: 'passkey',
          });
          expect(auditOther(audits[0]).admin_info).toMatchObject({
            admin_id: root.id, admin_role: ROLE_ROOT_USER,
          });
          expect((await fx().database.main.userSession.findFirstOrThrow({
            where: { sid: decodeJWT(rootAccess).sid },
          })).status).toBe(USER_SESSION_STATUS_REVOKED);
        });

        it('consumes the proof but leaves auth state unchanged when the target has no Passkey', async () => {
          const admin = await createAccount(fx(), 1, ROLE_ADMIN_USER);
          const adminAccess = await signInWithPassword(fx(), admin);
          const target = await createAccount(fx());
          const proof = await issuePasswordProof(fx(), adminAccess, VERIFICATION_SCOPE_ADMIN_USER_PASSKEY_RESET, {
            user_id: target.id,
          });
          const proofRow = await fx().database.main.authFlow.findFirstOrThrow({
            where: { user_id: admin.id, purpose: AUTH_FLOW_PURPOSE_SECURITY_PROOF },
            orderBy: { id: 'desc' },
          });

          const reply = await resetPasskey(fx(), adminAccess, target.id, proof.proof_token);
          expect(reply).toMatchObject({
            status: 200, body: { success: false, message: 'No Passkey is registered.' },
          });
          expect(reply.body.code).toBeUndefined();
          expect((await fx().database.main.authFlow.findUniqueOrThrow({
            where: { id: proofRow.id },
          })).consumed_at).not.toBeNull();
          expect((await fx().database.main.user.findUniqueOrThrow({
            where: { id: target.id },
          })).auth_version).toBe(1n);
          // `middleware/audit.go:123` — the handler records no target-attributed
          // audit here; AdminAuth's fallback still traces the failed admin write.
          expect(await securityAudits(fx(), target.id, 'user.reset_passkey')).toHaveLength(0);
          const fallback = await securityAudits(fx(), admin.id, 'user.reset_passkey');
          expect(fallback).toHaveLength(1);
          expect(fallback[0].success).toBe(false);
          expect(auditParams(fallback[0])).toEqual({});
          expect(await resetPasskey(fx(), adminAccess, target.id, proof.proof_token)).toMatchObject({
            status: 403, body: { code: 'SECURITY_PROOF_CONSUMED' },
          });
        });
      });
    });
  });
}

let sqlite: Fixture | null = null;

beforeAll(async () => {
  loginPasswordHash = await hashAccountPassword(loginPassword);
  sqlite = await startSqliteFixture();
}, 300_000);

afterAll(async () => {
  await sqlite?.close();
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

describePasskeyLogin('SQLite', () => sqlite);

describe('discoverable Passkey critical rate limit over HTTP on SQLite', () => {
  it('returns empty 429 with Retry-After on all Passkey login routes after the limit', async () => {
    const limited = await startSqliteFixture({ CRITICAL_RATE_LIMIT: '1' });
    try {
      await configurePasskey(limited);
      expect((await begin(limited)).flow_token).toMatch(/^[A-Za-z0-9_-]{43}$/);
      for (const urlPath of [
        '/api/user/login/passkey/begin',
        '/api/user/login/passkey/finish',
        '/api/user/passkey/login/begin',
        '/api/user/passkey/login/finish',
      ]) {
        const rejected = await request(limited, urlPath, {}, {
          'content-type': 'application/json', origin,
        });
        expect(rejected).toMatchObject({ status: 429, text: '' });
        expect(Number(rejected.headers['retry-after'])).toBeGreaterThan(0);
      }
    } finally {
      await limited.close();
    }
  });
});

if (pgAdminDsn === '') {
  console.warn('TEST_PG_ADMIN_DSN is not set: Passkey login was NOT verified over HTTP on PostgreSQL');
} else {
  const scratch = `na_passkey_http_${process.pid}_${randomUUID().slice(0, 8)}`;
  let postgres: Fixture | null = null;
  let createdDatabase = false;

  beforeAll(async () => {
    const { Client } = await import('pg');
    const admin = new Client({ connectionString: pgAdminDsn });
    await admin.connect();
    try {
      await admin.query(`CREATE DATABASE ${JSON.stringify(scratch)}`);
      createdDatabase = true;
    } finally {
      await admin.end();
    }
    const url = new URL(pgAdminDsn);
    url.pathname = `/${scratch}`;
    const databaseEnv = { SQL_DSN: url.toString(), SQLITE_PATH: '' };
    pushSchema('postgres', databaseEnv);
    postgres = await startFixture(databaseEnv);
  }, 300_000);

  afterAll(async () => {
    await postgres?.close();
    if (!createdDatabase) return;
    const { Client } = await import('pg');
    const admin = new Client({ connectionString: pgAdminDsn });
    await admin.connect();
    try {
      await admin.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1', [scratch]);
      await admin.query(`DROP DATABASE IF EXISTS ${JSON.stringify(scratch)}`);
    } finally {
      await admin.end();
    }
  }, 120_000);

  describePasskeyLogin('PostgreSQL', () => postgres);
}
