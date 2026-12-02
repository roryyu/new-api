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
 * The administrative user routes against a real gateway and a real SQLite
 * database: `controller/user.go` (list, search, get, create, update, delete,
 * manage), `controller/user_quota.go:13` and the admin binding routes of
 * `controller/custom_oauth.go`, ported from
 * `controller/admin_user_verification_test.go` and `controller/user_manage_test.go`.
 *
 * These are the step-up controls required by OWASP ASVS V2/V3 and the
 * Authentication Cheat Sheet, so they run the code that decides them rather than
 * a stand-in: the real `SecurityVerificationService` mints and consumes proofs,
 * the real middleware chain authorises the request, and every assertion reads
 * committed rows. A refusal is only proven when the targeted account is
 * unchanged afterwards and no verification flow row was created — that pairing
 * is what distinguishes "checked before the write" from "checked after it".
 *
 * Deliberately not here: the personal-access-token variants of these routes
 * (`user:write` can prove, `user:read` cannot) are covered by
 * `test/security-verification-http.e2e-spec.ts`, and the Redis auth-cache
 * publication that follows an auth-version bump is still pending in the cache
 * lane, so nothing here asserts on it.
 */

import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http, { type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';

import type { INestApplication } from '@nestjs/common';

import type { Prisma } from '../generated/sqlite';
import { createApp } from '../src/app';
import { hashAccountPassword } from '../src/common/account-password';
import {
  ROLE_ADMIN_USER,
  ROLE_COMMON_USER,
  ROLE_ROOT_USER,
  USER_STATUS_DISABLED,
  USER_STATUS_ENABLED,
} from '../src/common/constants';
import { MAX_WALLET_QUOTA } from '../src/common/quota-math';
import { loadEnv } from '../src/config/env';
import { applyLanguage } from '../src/config/language';
import { DatabaseService } from '../src/db/database';
import { logError } from '../src/logger/logger';
import { setKitDebug, setLogging, setSystemErrorLogging } from '../src/relaykit/kit/log';
import { sysError, sysLog } from '../src/common/sys-log';
import { USER_SESSION_STATUS_ACTIVE } from '../src/model/user-session';
import { AuthSessionService } from '../src/service/auth-session';
import { parseAccessToken } from '../src/service/auth-token';
import {
  VERIFICATION_SCOPE_ADMIN_USER_BINDING_CLEAR,
  VERIFICATION_SCOPE_ADMIN_USER_CREATE,
  VERIFICATION_SCOPE_ADMIN_USER_DELETE,
  VERIFICATION_SCOPE_ADMIN_USER_MANAGE,
  VERIFICATION_SCOPE_ADMIN_USER_UPDATE,
} from '../src/service/security-verification';

const root = path.resolve(__dirname, '..');
const SECRET = 'e2e-user-admin-http';
const PASSWORD = 'Correct horse battery staple';
const LOGIN_CONTEXT = { ip: '203.0.113.11', userAgent: 'User-Admin-E2E' };
const NOW_SECONDS = (): number => Math.floor(Date.now() / 1000);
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
  origin: string;
  database: DatabaseService;
  auth: AuthSessionService;
  close(): Promise<void>;
}

interface SignedIn {
  userId: number;
  username: string;
  access: string;
}

interface Reply {
  status: number;
  text: string;
  body: any;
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

const tempDirs: string[] = [];

async function startFixture(): Promise<Fixture> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'na-user-admin-'));
  tempDirs.push(dir);
  const databaseEnv = { SQL_DSN: '', SQLITE_PATH: path.join(dir, 'gateway.db') };
  execFileSync(process.execPath, [path.join(root, 'scripts', 'prisma-multi-dialect.mjs'), 'push', 'sqlite', 'main'], {
    cwd: root,
    env: { ...process.env, LOG_SQL_DSN: '', ...databaseEnv },
    stdio: 'pipe',
  });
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
  });
  const env = loadEnv();
  applyLanguage(env.defaultLanguage);
  setLogging(sysLog, (message) => logError(null, message));
  setSystemErrorLogging(sysError);
  setKitDebug(env.server.debug);

  const { app, expressApp } = await createApp(env);
  const server = new http.Server(expressApp as never);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address() as AddressInfo;
  return {
    app,
    server,
    origin: `http://127.0.0.1:${address.port}`,
    database: app.get(DatabaseService),
    auth: app.get(AuthSessionService),
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await app.close();
    },
  };
}

let fixture: Fixture | null = null;

beforeAll(async () => {
  passwordHash = await hashAccountPassword(PASSWORD);
  fixture = await startFixture();
}, 300_000);

afterAll(async () => {
  await fixture?.close();
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
}, 120_000);

const db = (): DatabaseService => {
  if (!fixture) throw new Error('the user-admin gateway never started');
  return fixture.database;
};

async function request(
  method: string,
  urlPath: string,
  init: { access?: string; proof?: string; body?: unknown } = {},
): Promise<Reply> {
  const headers: Record<string, string> = {};
  if (init.access !== undefined) headers['authorization'] = `Bearer ${init.access}`;
  if (init.proof !== undefined) headers['x-security-proof'] = init.proof;
  let body: string | undefined;
  if (init.body !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(init.body);
  }
  const response = await fetch((fixture ?? { origin: '' }).origin + urlPath, { method, headers, body, redirect: 'manual' });
  const text = await response.text();
  let parsed: any;
  try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: response.status, text, body: parsed };
}

/** A signed-in operator of the requested role on a live dashboard session. */
async function operator(role: number): Promise<SignedIn> {
  const username = `op-${role}-${randomBytes(4).toString('hex')}`;
  const created = await db().main.user.create({
    data: seedUser(username, { password: passwordHash, role, status: USER_STATUS_ENABLED, group: 'default' }),
  });
  const userId = Number(created.id);
  const bundle = await (fixture as Fixture).auth.createLoginSession(userId, 'password', LOGIN_CONTEXT);
  return { userId, username, access: bundle.access_token };
}

/** A common user with one built-in GitHub binding and one custom OAuth binding. */
async function managedUser(): Promise<SignedIn> {
  const username = `managed-${randomBytes(5).toString('hex')}`;
  const created = await db().main.user.create({
    data: seedUser(username, {
      password: passwordHash,
      role: ROLE_COMMON_USER,
      status: USER_STATUS_ENABLED,
      group: 'default',
      github_id: 'managed-github',
    }),
  });
  const userId = Number(created.id);
  await db().main.userOAuthBinding.create({
    data: { user_id: userId, provider_id: 7, provider_user_id: `provider-user-${userId}`, created_at: new Date() },
  });
  return { userId, username, access: '' };
}

/**
 * A proof token for `scope`/`context`, minted through the real `/api/verify`
 * with the operator's password, exactly as the console does.
 */
async function issueProof(signed: SignedIn, scope: string, context?: unknown): Promise<string> {
  const reply = await request('POST', '/api/verify', {
    access: signed.access,
    body: { method: 'password', scope, ...(context === undefined ? {} : { context }), password: PASSWORD },
  });
  expect(reply.status).toBe(200);
  if (!reply.body.success) throw new Error(reply.text);
  return reply.body.data.proof_token as string;
}

async function snapshot(userId: number): Promise<Record<string, unknown>> {
  const row = await db().main.user.findFirst({
    where: { id: userId },
    select: { role: true, status: true, deleted_at: true, github_id: true, display_name: true, auth_version: true, password: true },
  });
  if (!row) throw new Error(`user ${userId} is gone`);
  return row as Record<string, unknown>;
}

async function lastAudit(action: string): Promise<Record<string, any>> {
  const row = await db().main.auditLog.findFirst({ where: { action }, orderBy: { id: 'desc' } });
  if (!row) throw new Error(`no audit row for ${action}`);
  return row as unknown as Record<string, any>;
}

/** Audit rows carry BigInt columns, which plain `JSON.stringify` cannot encode. */
function serialize(row: unknown): string {
  return JSON.stringify(row, (_key, value) => (typeof value === 'bigint' ? value.toString() : value));
}

/** The structured operation params of an audit row, which carry no secrets. */
function auditParams(row: Record<string, any>): Record<string, any> {
  const other = typeof row.other === 'string' ? JSON.parse(row.other) : row.other;
  const params = (other as { op?: { params?: Record<string, any> } })?.op?.params;
  if (!params) throw new Error('audit row has no structured operation params');
  return params;
}

describe('admin user step-up proof enforcement', () => {
  it('refuses every privileged user mutation before it changes anything', async () => {
    const admin = await operator(ROLE_ROOT_USER);
    const cases: {
      name: string;
      method: string;
      path: (userId: number) => string;
      body?: (userId: number, username: string) => unknown;
    }[] = [
      { name: 'hard delete', method: 'DELETE', path: (id) => `/api/user/${id}` },
      { name: 'manage disable', method: 'POST', path: () => '/api/user/manage', body: (id) => ({ id, action: 'disable' }) },
      { name: 'manage promote', method: 'POST', path: () => '/api/user/manage', body: (id) => ({ id, action: 'promote' }) },
      { name: 'manage delete', method: 'POST', path: () => '/api/user/manage', body: (id) => ({ id, action: 'delete' }) },
      {
        name: 'password reset', method: 'PUT', path: () => '/api/user',
        body: (id, username) => ({ id, username, password: 'replacement-password' }),
      },
      {
        name: 'admin permission matrix', method: 'PUT', path: () => '/api/user',
        body: (id, username) => ({ id, username, display_name: 'Renamed', admin_permissions: {} }),
      },
      { name: 'built-in binding clear', method: 'DELETE', path: (id) => `/api/user/${id}/bindings/github` },
      { name: 'custom oauth unbind', method: 'DELETE', path: (id) => `/api/user/${id}/oauth/bindings/7` },
    ];
    for (const testCase of cases) {
      const target = await managedUser();
      const before = await snapshot(target.userId);
      const bindingsBefore = await db().main.userOAuthBinding.count({ where: { user_id: target.userId } });
      const flowsBefore = await db().main.authFlow.count();
      const reply = await request(testCase.method, testCase.path(target.userId), {
        access: admin.access,
        body: testCase.body?.(target.userId, target.username),
      });
      expect([testCase.name, reply.status, reply.body.code]).toEqual([testCase.name, 403, 'SECURITY_PROOF_REQUIRED']);
      expect([testCase.name, await snapshot(target.userId)]).toEqual([testCase.name, before]);
      expect([testCase.name, await db().main.userOAuthBinding.count({ where: { user_id: target.userId } })])
        .toEqual([testCase.name, bindingsBefore]);
      // Reaching the verifier would have created a flow row; none may exist,
      // otherwise the check ran after the write instead of before it.
      expect([testCase.name, await db().main.authFlow.count() - flowsBefore]).toEqual([testCase.name, 0]);
    }
  });

  it('refuses to create an administrator without a proof and creates nothing', async () => {
    const admin = await operator(ROLE_ROOT_USER);
    const username = `new-admin-${randomBytes(4).toString('hex')}`;
    const reply = await request('POST', '/api/user', { access: admin.access, body: { username, password: 'administrator-password-1', role: ROLE_ADMIN_USER } });
    expect([reply.status, reply.body.code]).toEqual([403, 'SECURITY_PROOF_REQUIRED']);
    expect(await db().main.user.count({ where: { username } })).toBe(0);
  });

  it('binds the proof to the target and action and accepts it once', async () => {
    const admin = await operator(ROLE_ROOT_USER);
    const target = await managedUser();
    const other = await managedUser();
    const proof = await issueProof(admin, VERIFICATION_SCOPE_ADMIN_USER_MANAGE, { user_id: target.userId, action: 'disable' });

    const mismatches: { name: string; method: string; path: string; body?: unknown; code: string }[] = [
      { name: 'different action', method: 'POST', path: '/api/user/manage', body: { id: target.userId, action: 'enable' }, code: 'SECURITY_PROOF_CONTEXT_MISMATCH' },
      { name: 'different user', method: 'POST', path: '/api/user/manage', body: { id: other.userId, action: 'disable' }, code: 'SECURITY_PROOF_CONTEXT_MISMATCH' },
      { name: 'different scope', method: 'DELETE', path: `/api/user/${target.userId}`, code: 'SECURITY_PROOF_SCOPE_MISMATCH' },
    ];
    for (const mismatch of mismatches) {
      const reply = await request(mismatch.method, mismatch.path, { access: admin.access, proof, body: mismatch.body });
      expect([mismatch.name, reply.status, reply.body.code]).toEqual([mismatch.name, 403, mismatch.code]);
    }
    expect((await snapshot(target.userId))['status']).toBe(USER_STATUS_ENABLED);
    expect((await snapshot(other.userId))['status']).toBe(USER_STATUS_ENABLED);

    const accepted = await request('POST', '/api/user/manage', { access: admin.access, proof, body: { id: target.userId, action: 'disable' } });
    expect(accepted.body.success).toBe(true);
    expect((await snapshot(target.userId))['status']).toBe(USER_STATUS_DISABLED);

    const audit = await lastAudit('user.manage');
    const params = auditParams(audit);
    expect(params['action']).toBe('disable');
    expect(params['verification_method']).toBe('password');
    expect(params['target_user_id']).toBe(target.userId);
    expect(serialize(audit)).not.toContain(proof);

    const replay = await request('POST', '/api/user/manage', { access: admin.access, proof, body: { id: target.userId, action: 'disable' } });
    expect([replay.status, replay.body.code]).toEqual([403, 'SECURITY_PROOF_CONSUMED']);
    expect((await snapshot(target.userId))['status']).toBe(USER_STATUS_DISABLED);
  });

  it('keeps a custom OAuth binding proof from clearing a built-in binding', async () => {
    const admin = await operator(ROLE_ROOT_USER);
    const target = await managedUser();
    const proof = await issueProof(admin, VERIFICATION_SCOPE_ADMIN_USER_BINDING_CLEAR, { user_id: target.userId, provider_id: 7 });

    const wrongShape = await request('DELETE', `/api/user/${target.userId}/bindings/github`, { access: admin.access, proof });
    expect([wrongShape.status, wrongShape.body.code]).toEqual([403, 'SECURITY_PROOF_CONTEXT_MISMATCH']);
    expect((await snapshot(target.userId))['github_id']).toBe('managed-github');

    const accepted = await request('DELETE', `/api/user/${target.userId}/oauth/bindings/7`, { access: admin.access, proof });
    expect(accepted.body).toEqual({ success: true, message: 'success' });
    expect(await db().main.userOAuthBinding.count({ where: { user_id: target.userId } })).toBe(0);
    expect(auditParams(await lastAudit('user.binding_clear'))['provider_id']).toBe(7);

    const builtIn = await request('DELETE', `/api/user/${target.userId}/bindings/github`, {
      access: admin.access,
      proof: await issueProof(admin, VERIFICATION_SCOPE_ADMIN_USER_BINDING_CLEAR, { user_id: target.userId, binding_type: 'github' }),
    });
    expect(builtIn.body).toEqual({ success: true, message: 'success' });
    expect((await snapshot(target.userId))['github_id']).toBe('');
  });

  it('revokes the managed account sessions when its password is reset', async () => {
    const admin = await operator(ROLE_ROOT_USER);
    const target = await managedUser();
    const victim = await (fixture as Fixture).auth.createLoginSession(target.userId, 'password', LOGIN_CONTEXT);
    const identity = await parseAccessToken(victim.access_token);
    expect((await db().main.userSession.findFirst({ where: { sid: identity.sessionId }, select: { status: true } }))?.status)
      .toBe(USER_SESSION_STATUS_ACTIVE);

    const reply = await request('PUT', '/api/user', {
      access: admin.access,
      proof: await issueProof(admin, VERIFICATION_SCOPE_ADMIN_USER_UPDATE, { user_id: target.userId }),
      body: { id: target.userId, username: target.username, password: 'replacement-password' },
    });
    expect(reply.body.success).toBe(true);
    const session = await db().main.userSession.findFirst({ where: { sid: identity.sessionId }, select: { status: true, revoked_reason: true } });
    expect(session?.status).not.toBe(USER_SESSION_STATUS_ACTIVE);
    expect(session?.revoked_reason).toBe('admin_user_update');
    const stored = await snapshot(target.userId);
    expect(stored['password']).not.toBe(passwordHash);
  });

  it('hard-deletes an account and leaves no authentication material behind', async () => {
    const admin = await operator(ROLE_ROOT_USER);
    const target = await managedUser();
    await db().main.twoFA.create({
      data: { user_id: target.userId, secret: 'JBSWY3DPEHPK3PXP', is_enabled: true, created_at: new Date(), updated_at: new Date() },
    });
    await db().main.userAccessToken.create({
      data: {
        user_id: target.userId, name: 'e2e', token_hash: randomBytes(32).toString('hex'), token_hint: 'abcd',
        scopes: 'user:read', expires_at: BigInt(0), last_used_at: BigInt(0), last_used_ip: '', created_at: BigInt(NOW_SECONDS()),
      },
    });
    const reply = await request('DELETE', `/api/user/${target.userId}`, {
      access: admin.access,
      proof: await issueProof(admin, VERIFICATION_SCOPE_ADMIN_USER_DELETE, { user_id: target.userId }),
    });
    expect(reply.body.success).toBe(true);
    expect(await db().main.user.count({ where: { id: target.userId } })).toBe(0);
    expect(await db().main.twoFA.count({ where: { user_id: target.userId } })).toBe(0);
    expect(await db().main.userOAuthBinding.count({ where: { user_id: target.userId } })).toBe(0);
    expect(await db().main.userSession.count({ where: { user_id: target.userId } })).toBe(0);

    const params = auditParams(await lastAudit('user.delete'));
    expect(params['username']).toBe(target.username);
    expect(params['verification_method']).toBe('password');
    expect(params['revoked_access_tokens']).toBe(1);
  });

  it('refuses an account at the operator level before spending the proof', async () => {
    const admin = await operator(ROLE_ROOT_USER);
    const peer = await operator(ROLE_ROOT_USER);
    const proof = await issueProof(admin, VERIFICATION_SCOPE_ADMIN_USER_DELETE, { user_id: peer.userId });
    // Minting the proof is the one flow row this test expects; the refused
    // delete must not consume or create another.
    const flowsBefore = await db().main.authFlow.count();
    const reply = await request('DELETE', `/api/user/${peer.userId}`, { access: admin.access, proof });
    expect(reply.body).toMatchObject({ success: false, message_key: 'No permission to update users of same or higher permission level' });
    expect(await db().main.user.count({ where: { id: peer.userId } })).toBe(1);
    expect(await db().main.authFlow.count()).toBe(flowsBefore);
  });

  it('applies the promotion, demotion and super-administrator role rules', async () => {
    const admin = await operator(ROLE_ROOT_USER);
    const target = await managedUser();

    const promoted = await request('POST', '/api/user/manage', {
      access: admin.access,
      proof: await issueProof(admin, VERIFICATION_SCOPE_ADMIN_USER_MANAGE, { user_id: target.userId, action: 'promote' }),
      body: { id: target.userId, action: 'promote' },
    });
    expect(promoted.body.success).toBe(true);
    const afterPromote = await snapshot(target.userId);
    expect(afterPromote['role']).toBe(ROLE_ADMIN_USER);
    expect(Number(afterPromote['auth_version'])).toBeGreaterThan(1);

    const alreadyAdmin = await request('POST', '/api/user/manage', { access: admin.access, body: { id: target.userId, action: 'promote' } });
    expect(alreadyAdmin.body.message_key).toBe('This user is already an administrator');

    const demoted = await request('POST', '/api/user/manage', {
      access: admin.access,
      proof: await issueProof(admin, VERIFICATION_SCOPE_ADMIN_USER_MANAGE, { user_id: target.userId, action: 'demote' }),
      body: { id: target.userId, action: 'demote' },
    });
    expect(demoted.body.success).toBe(true);
    expect((await snapshot(target.userId))['role']).toBe(ROLE_COMMON_USER);
    expect(await db().main.casbinRule.count({ where: { ptype: 'p', v0: `user:${target.userId}` } })).toBe(0);
    expect((await db().main.userSession.findMany({ where: { user_id: target.userId }, select: { revoked_reason: true } }))
      .every((row) => row.revoked_reason === 'admin_demote')).toBe(true);

    const superAdmin = await operator(ROLE_ROOT_USER);
    for (const [action, message] of [['demote', 'Cannot demote super administrator user'], ['disable', 'Cannot disable super administrator user'], ['delete', 'Cannot delete super administrator account']] as const) {
      const reply = await request('POST', '/api/user/manage', { access: admin.access, body: { id: superAdmin.userId, action } });
      expect([action, reply.body.message_key]).toEqual([action, message]);
    }
    const alreadyCommon = await request('POST', '/api/user/manage', { access: admin.access, body: { id: target.userId, action: 'demote' } });
    expect(alreadyCommon.body.message_key).toBe('This user is already a common user');
    const unknown = await request('POST', '/api/user/manage', { access: admin.access, body: { id: 999_999, action: 'disable' } });
    expect(unknown.body.message_key).toBe('User does not exist');
    const unknownAction = await request('POST', '/api/user/manage', { access: admin.access, body: { id: target.userId, action: 'freeze' } });
    expect(unknownAction.body.message_key).toBe('Invalid parameters');
  });

  it('lets an ordinary administrator edit without a proof', async () => {
    const admin = await operator(ROLE_ADMIN_USER);
    const target = await managedUser();
    const reply = await request('PUT', '/api/user', {
      access: admin.access,
      body: { id: target.userId, username: target.username, display_name: 'Renamed', group: 'default' },
    });
    expect(reply.body.success).toBe(true);
    const stored = await snapshot(target.userId);
    expect(stored['display_name']).toBe('Renamed');
    expect(stored['password']).toBe(passwordHash);
  });

  it('rejects a non-standard role without creating the account', async () => {
    const admin = await operator(ROLE_ROOT_USER);
    for (const [index, role] of [5, -1, 99].entries()) {
      const username = `odd-role-${index}-${randomBytes(4).toString('hex')}`;
      const reply = await request('POST', '/api/user', { access: admin.access, body: { username, password: 'member-password-1', role } });
      expect([role, reply.status, reply.body.success]).toEqual([role, 200, false]);
      expect(reply.body.message_key).toBe('Invalid parameters');
      expect(reply.body.code).toBeUndefined();
      expect(await db().main.user.count({ where: { username } })).toBe(0);
    }
  });

  it('refuses a target the operator cannot reach on every admin route', async () => {
    const admin = await operator(ROLE_ADMIN_USER);
    const peer = await operator(ROLE_ADMIN_USER);
    const cases: { name: string; method: string; path: string; body?: unknown; key: string }[] = [
      { name: 'get', method: 'GET', path: `/api/user/${peer.userId}`, key: 'No permission to access users of same or higher level' },
      { name: 'manage', method: 'POST', path: '/api/user/manage', body: { id: peer.userId, action: 'disable' }, key: 'No permission to update users of same or higher permission level' },
      { name: 'update', method: 'PUT', path: '/api/user', body: { id: peer.userId, username: peer.username, display_name: 'x' }, key: 'No permission to update users of same or higher permission level' },
      { name: 'delete', method: 'DELETE', path: `/api/user/${peer.userId}`, key: 'No permission to update users of same or higher permission level' },
      { name: 'oauth bindings', method: 'GET', path: `/api/user/${peer.userId}/oauth/bindings`, key: '' },
      { name: 'create at own level', method: 'POST', path: '/api/user', body: { username: `equal-${randomBytes(3).toString('hex')}`, password: 'member-password-1', role: ROLE_ADMIN_USER }, key: 'Cannot create users with permission level equal to or higher than yourself' },
    ];
    for (const testCase of cases) {
      const reply = await request(testCase.method, testCase.path, { access: admin.access, body: testCase.body });
      expect([testCase.name, reply.body.success]).toEqual([testCase.name, false]);
      if (testCase.key === '') {
        expect([testCase.name, reply.body.message]).toEqual([testCase.name, 'no permission']);
      } else {
        expect([testCase.name, reply.body.message_key]).toEqual([testCase.name, testCase.key]);
      }
    }
    expect(await db().main.user.count({ where: { id: peer.userId } })).toBe(1);
  });
});

describe('admin user quota adjustment', () => {
  it('applies each quota mode without a proof', async () => {
    const admin = await operator(ROLE_ROOT_USER);
    const target = await managedUser();
    const applied: { mode: string; value: number; before: number; after: number }[] = [
      { mode: 'add', value: 100, before: 0, after: 100 },
      { mode: 'subtract', value: 40, before: 100, after: 60 },
      { mode: 'override', value: 250, before: 60, after: 250 },
    ];
    for (const testCase of applied) {
      await db().main.user.updateMany({ where: { id: target.userId }, data: { quota: BigInt(testCase.before) } });
      const reply = await request('POST', '/api/user/manage', { access: admin.access, body: { id: target.userId, action: 'add_quota', mode: testCase.mode, value: testCase.value } });
      expect([testCase.mode, reply.body.success]).toEqual([testCase.mode, true]);
      const quota = await db().main.user.findFirst({ where: { id: target.userId }, select: { quota: true } });
      expect([testCase.mode, Number(quota?.quota)]).toEqual([testCase.mode, testCase.after]);
    }
    const override = auditParams(await lastAudit('user.quota_override'));
    expect(override['from']).toBe(60);
    expect(override['to']).toBe(250);
    const add = auditParams(await lastAudit('user.quota_add'));
    expect(add['quota']).toBe(100);
    expect(add['target_user_id']).toBe(target.userId);
  });

  it('refuses an out-of-range quota and leaves the balance alone', async () => {
    const admin = await operator(ROLE_ROOT_USER);
    const target = await managedUser();
    const cases: { mode: string; value: number; key: string; reason: string }[] = [
      { mode: 'add', value: 0, key: 'Quota change amount cannot be zero', reason: 'invalid_parameters' },
      { mode: 'subtract', value: -5, key: 'Quota change amount cannot be zero', reason: 'invalid_parameters' },
      { mode: 'multiply', value: 10, key: 'Invalid parameters', reason: 'invalid_parameters' },
      { mode: 'override', value: MAX_WALLET_QUOTA + 1, key: 'Wallet quota limit exceeded', reason: 'quota_limit_exceeded' },
    ];
    for (const testCase of cases) {
      await db().main.user.updateMany({ where: { id: target.userId }, data: { quota: BigInt(250) } });
      const reply = await request('POST', '/api/user/manage', { access: admin.access, body: { id: target.userId, action: 'add_quota', mode: testCase.mode, value: testCase.value } });
      expect([testCase.mode, testCase.value, reply.body.message_key]).toEqual([testCase.mode, testCase.value, testCase.key]);
      const quota = await db().main.user.findFirst({ where: { id: target.userId }, select: { quota: true } });
      expect(Number(quota?.quota)).toBe(250);
    }
    expect(auditParams(await lastAudit('user.quota_override'))['failure_reason']).toBe('quota_limit_exceeded');
    expect(auditParams(await lastAudit('generic'))['failure_reason']).toBe('invalid_parameters');
  });

  it('never lets an administrator adjust an equal or higher account', async () => {
    const admin = await operator(ROLE_ADMIN_USER);
    const peer = await operator(ROLE_ADMIN_USER);
    const reply = await request('POST', '/api/user/manage', { access: admin.access, body: { id: peer.userId, action: 'add_quota', mode: 'add', value: 100 } });
    expect(reply.body.message_key).toBe('No permission to update users of same or higher permission level');
    expect(auditParams(await lastAudit('user.quota_add'))['failure_reason']).toBe('permission_denied');
    const quota = await db().main.user.findFirst({ where: { id: peer.userId }, select: { quota: true } });
    expect(Number(quota?.quota)).toBe(0);
  });

  it('records a successful adjustment as a user-visible top-up log', async () => {
    const admin = await operator(ROLE_ROOT_USER);
    const target = await managedUser();
    const reply = await request('POST', '/api/user/manage', { access: admin.access, body: { id: target.userId, action: 'add_quota', mode: 'add', value: 500 } });
    expect(reply.body.success).toBe(true);
    const row = await db().main.log.findFirst({ where: { user_id: BigInt(target.userId), type: BigInt(1) }, orderBy: { id: 'desc' } });
    expect(row?.content).toContain('Increased user quota by');
    expect(row?.other).toContain('admin_id');
  });

  it('answers a missing quota target instead of charging nobody', async () => {
    const admin = await operator(ROLE_ROOT_USER);
    const reply = await request('POST', '/api/user/manage', { access: admin.access, body: { id: 999_999, action: 'add_quota', mode: 'override', value: 10 } });
    expect(reply.body.message_key).toBe('User does not exist');
    expect(auditParams(await lastAudit('user.quota_override'))['failure_reason']).toBe('target_not_found');
  });
});

describe('admin user listing', () => {
  it('sorts before paginating and keeps the id tie-breaker', async () => {
    const admin = await operator(ROLE_ROOT_USER);
    // Quotas far above any other account this file leaves behind, so the first
    // page is determined by these four rows alone. Two of them tie on purpose.
    const seeded: number[] = [900_000_300, 900_000_200, 900_000_100, 900_000_200];
    const ids: number[] = [];
    for (const [index, quota] of seeded.entries()) {
      const row = await db().main.user.create({
        data: seedUser(`listed-${index}-${randomBytes(4).toString('hex')}`, { role: ROLE_COMMON_USER, status: USER_STATUS_ENABLED, quota: BigInt(quota) }),
      });
      ids.push(Number(row.id));
    }
    const reply = await request('GET', '/api/user?page=1&page_size=2&sort_by=quota&sort_order=desc', { access: admin.access });
    expect(reply.body.success).toBe(true);
    expect(reply.body.data.page).toBe(1);
    expect(reply.body.data.page_size).toBe(2);
    expect(reply.body.data.total).toBeGreaterThanOrEqual(4);
    const items = reply.body.data.items as Record<string, any>[];
    expect(items.map((item) => item.quota as number)).toEqual([900_000_300, 900_000_200]);
    // The tied quota is ordered by the protected id tie-breaker, newest first.
    expect(items[1].id).toBe(Math.max(ids[1], ids[3]));
    // An unknown sort column falls back to `id desc` as a pair, so a leftover
    // `sort_order=asc` cannot flip the page order.
    const fallback = await request('GET', '/api/user?page=1&page_size=2&sort_by=password&sort_order=asc', { access: admin.access });
    const fallbackIds = fallback.body.data.items.map((item: Record<string, any>) => item.id as number);
    expect(fallbackIds).toEqual([...fallbackIds].sort((a, b) => b - a));
    for (const item of reply.body.data.items) expect(item.password).toBe('');
  });

  it('searches by keyword, id, role and the deleted-only status', async () => {
    const admin = await operator(ROLE_ROOT_USER);
    const needle = `needle-${randomBytes(4).toString('hex')}`;
    const created = await db().main.user.create({
      data: seedUser(needle, { role: ROLE_COMMON_USER, status: USER_STATUS_ENABLED, group: 'default', email: `${needle}@example.com` }),
    });
    const byKeyword = await request('GET', `/api/user/search?keyword=${needle}`, { access: admin.access });
    expect(byKeyword.body.data.items.map((item: Record<string, any>) => item.id)).toEqual([Number(created.id)]);
    // A numeric keyword also matches the id column, so Go's `id = ? OR ... LIKE`
    // shape means other accounts may appear through their names; the row must be
    // there, and a number nobody holds must return nothing.
    const byId = await request('GET', `/api/user/search?keyword=${Number(created.id)}`, { access: admin.access });
    expect(byId.body.data.items.map((item: Record<string, any>) => item.id)).toContain(Number(created.id));
    const noSuchId = await request('GET', '/api/user/search?keyword=99999999', { access: admin.access });
    expect(noSuchId.body.data.total).toBe(0);
    const byRole = await request('GET', `/api/user/search?keyword=${needle}&role=${ROLE_ADMIN_USER}`, { access: admin.access });
    expect(byRole.body.data.total).toBe(0);
    const deletedOnly = await request('GET', `/api/user/search?keyword=${needle}&status=-1`, { access: admin.access });
    expect(deletedOnly.body.data.total).toBe(0);

    await request('POST', '/api/user/manage', {
      access: admin.access,
      proof: await issueProof(admin, VERIFICATION_SCOPE_ADMIN_USER_DELETE, { user_id: Number(created.id) }),
      body: { id: Number(created.id), action: 'delete' },
    });
    const softDeleted = await db().main.user.findFirst({ where: { id: Number(created.id) }, select: { deleted_at: true } });
    expect(softDeleted?.deleted_at).not.toBeNull();
    const afterDelete = await request('GET', `/api/user/search?keyword=${needle}&status=-1`, { access: admin.access });
    expect(afterDelete.body.data.total).toBe(1);
    // Go searches with `Unscoped()`, so without a status filter a soft-deleted
    // account is still listed — only `status=-1` / a real status narrows it.
    const normal = await request('GET', `/api/user/search?keyword=${needle}`, { access: admin.access });
    expect(normal.body.data.total).toBe(1);
  });

  it('answers a malformed top-up search pattern before querying', async () => {
    const admin = await operator(ROLE_ROOT_USER);
    const cases: [string, string][] = [
      ['%%a', 'The search pattern cannot contain consecutive % wildcards'],
      ['%a%', 'Fuzzy search keywords must be at least 2 characters long'],
    ];
    for (const [keyword, messageKey] of cases) {
      const reply = await request('GET', `/api/user/topup?keyword=${encodeURIComponent(keyword)}`, { access: admin.access });
      expect([keyword, reply.body.message_key]).toEqual([keyword, messageKey]);
    }
    const listed = await request('GET', '/api/user/topup?page=1&page_size=10', { access: admin.access });
    expect(listed.body).toMatchObject({ success: true, data: { page: 1, page_size: 10, total: 0, items: [] } });
  });

  it('reports one account with its admin capabilities and no secrets', async () => {
    const admin = await operator(ROLE_ROOT_USER);
    const target = await managedUser();
    const reply = await request('GET', `/api/user/${target.userId}`, { access: admin.access });
    expect(reply.body.success).toBe(true);
    expect(reply.body.data.id).toBe(target.userId);
    expect(reply.body.data.password).toBe('');
    expect(reply.body.data.github_id).toBe('managed-github');
    expect(reply.body.data.admin_permissions).toEqual(expect.any(Object));
    const badId = await request('GET', '/api/user/not-a-number', { access: admin.access });
    expect(badId.body.message).toContain('strconv.Atoi');
    // Go forwards gorm's error verbatim, so this answer has no translatable key.
    const missing = await request('GET', '/api/user/999999', { access: admin.access });
    expect([missing.body.success, missing.body.message]).toEqual([false, 'record not found']);
    expect(missing.body.message_key).toBeUndefined();
  });

  it('lists custom OAuth bindings for a managed account', async () => {
    const admin = await operator(ROLE_ROOT_USER);
    const target = await managedUser();
    const orphaned = await request('GET', `/api/user/${target.userId}/oauth/bindings`, { access: admin.access });
    expect(orphaned.body).toEqual({ success: true, message: '', data: [] });

    const created = await db().main.customOAuthProvider.create({
      data: {
        name: 'E2E Provider', slug: `e2e-${randomBytes(3).toString('hex')}`, icon: '', client_id: 'cid', client_secret: 'csecret',
        authorization_endpoint: '/auth', token_endpoint: '/token', user_info_endpoint: '/me', well_known: '',
        access_policy: '', access_denied_message: '', created_at: new Date(), updated_at: new Date(),
      },
    });
    await db().main.userOAuthBinding.updateMany({ where: { user_id: target.userId }, data: { provider_id: Number(created.id) } });
    const listed = await request('GET', `/api/user/${target.userId}/oauth/bindings`, { access: admin.access });
    expect(listed.body.data).toHaveLength(1);
    expect(listed.body.data[0]).toMatchObject({ provider_id: Number(created.id), provider_name: 'E2E Provider' });
    expect(JSON.stringify(listed.body)).not.toContain('csecret');
    const badId = await request('DELETE', '/api/user/abc/oauth/bindings/7', { access: admin.access });
    expect(badId.body.message).toBe('invalid user id');
  });

  it('creates a common user with the operator default quota and audits it', async () => {
    const admin = await operator(ROLE_ROOT_USER);
    const username = `member-${randomBytes(4).toString('hex')}`;
    const reply = await request('POST', '/api/user', { access: admin.access, body: { username, password: 'member-password-1', role: ROLE_COMMON_USER } });
    expect(reply.body.success).toBe(true);
    const created = await db().main.user.findFirst({ where: { username }, select: { role: true, status: true, display_name: true, quota: true } });
    expect(created).toMatchObject({ role: ROLE_COMMON_USER, status: USER_STATUS_ENABLED, display_name: username });
    expect(Number(created?.quota)).toBeGreaterThanOrEqual(0);
    const params = auditParams(await lastAudit('user.create'));
    expect(params['username']).toBe(username);
    expect(params['role']).toBe(ROLE_COMMON_USER);
    expect(params['verification_method']).toBeUndefined();

    // Granting the administrator privilege is a risk action, so creating one is
    // audited with the verification method that authorised it.
    const adminName = `padmin-${randomBytes(4).toString('hex')}`;
    const proved = await request('POST', '/api/user', {
      access: admin.access,
      proof: await issueProof(admin, VERIFICATION_SCOPE_ADMIN_USER_CREATE, { role: ROLE_ADMIN_USER }),
      body: { username: adminName, password: 'administrator-password-1', role: ROLE_ADMIN_USER, email: `${adminName}@example.com` },
    });
    expect(proved.body.success).toBe(true);
    const createParams = auditParams(await lastAudit('user.create'));
    expect(createParams['verification_method']).toBe('password');
    expect(createParams['role']).toBe(ROLE_ADMIN_USER);
    expect(serialize(await lastAudit('user.create'))).not.toContain('administrator-password-1');
  });
});

/**
 * Gin prefers a static route over `/api/user/:id`; Express matches middleware by
 * URL shape, so the admin chain declared for that pattern also receives requests
 * for the static siblings owned by other modules. The gate must stand aside for
 * them instead of setting their privilege floor.
 */
describe('admin user route pattern versus static /api/user siblings', () => {
  it('leaves each static sibling on the chain its own module declares', async () => {
    const common = await operator(ROLE_COMMON_USER);
    const admin = await operator(ROLE_ADMIN_USER);

    // `router/api-router.go:91` — GET /api/user/groups carries no auth middleware.
    const anonymousGroups = await request('GET', '/api/user/groups');
    expect(anonymousGroups.status).toBe(200);
    expect(anonymousGroups.body.success).toBe(true);

    for (const urlPath of ['/api/user/self', '/api/user/models', '/api/user/aff', '/api/user/sessions', '/api/user/passkey']) {
      const reply = await request('GET', urlPath, { access: common.access });
      expect([urlPath, reply.status, reply.body.success]).toEqual([urlPath, 200, true]);
    }
    expect((await request('GET', '/api/user/self', { access: common.access })).body.data.id).toBe(common.userId);

    // The sibling's own chain still answers an anonymous request.
    expect((await request('GET', '/api/user/self')).status).toBe(401);

    // The parameterised route keeps its admin floor for a common user.
    expect((await request('GET', `/api/user/${admin.userId}`, { access: common.access })).status).toBe(403);
    const read = await request('GET', `/api/user/${common.userId}`, { access: admin.access });
    expect(read.body.success).toBe(true);
    expect(read.body.data.username).toBe(common.username);
  });
});
