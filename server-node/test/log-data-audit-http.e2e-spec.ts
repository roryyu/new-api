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
 * The usage-log, quota-data and audit read routes against a real gateway and a
 * real SQLite database: `controller/log.go`, `controller/usedata.go` and
 * `controller/access_token.go:345` `GetAuditLogs`.
 *
 * These routes are pure reads whose whole contract is which rows a caller may
 * see and how they are bucketed, so they run through the real Nest routing, the
 * real session guards, the real `TokenAuthReadOnly` gate and Prisma — never a
 * stubbed query layer. The invariant that matters is account isolation: every
 * self route is checked with a second account's rows present in the same table,
 * and a self route that answers with them fails the suite. The aggregate shapes
 * are checked against hand-computed numbers on a deterministic fixture.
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
  TOKEN_STATUS_DISABLED,
  TOKEN_STATUS_ENABLED,
  USER_STATUS_DISABLED,
  USER_STATUS_ENABLED,
} from '../src/common/constants';
import { LOG_TYPE_CONSUME } from '../src/service/consume-log';
import { loadEnv } from '../src/config/env';
import { applyLanguage } from '../src/config/language';
import { DatabaseService } from '../src/db/database';
import { logError } from '../src/logger/logger';
import { setKitDebug, setLogging, setSystemErrorLogging } from '../src/relaykit/kit/log';
import { sysError, sysLog } from '../src/common/sys-log';
import { AuthSessionService } from '../src/service/auth-session';

const root = path.resolve(__dirname, '..');
const SECRET = 'e2e-log-data-audit';
const PASSWORD = 'Correct horse battery staple';
const LOGIN_CONTEXT = { ip: '203.0.113.12', userAgent: 'Log-Data-Audit-E2E' };
const HOUR_SECONDS = 3600;
/** `model/log.go:89` `LogTypeError` — the only non-consume type the stat query keeps out. */
const LOG_TYPE_ERROR = 5;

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
let passwordHash = '';

async function startFixture(): Promise<Fixture> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'na-log-data-audit-'));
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
  if (!fixture) throw new Error('the log/data/audit gateway never started');
  return fixture.database;
};

async function request(
  method: string,
  urlPath: string,
  init: { access?: string; body?: unknown } = {},
): Promise<Reply> {
  const headers: Record<string, string> = {};
  if (init.access !== undefined) headers['authorization'] = init.access;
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

/** A signed-in account of the requested role on a live dashboard session. */
async function account(role: number): Promise<SignedIn> {
  const username = `ld-${role}-${randomBytes(4).toString('hex')}`;
  const created = await db().main.user.create({
    data: {
      username,
      password: passwordHash,
      role,
      status: USER_STATUS_ENABLED,
      group: 'default',
      display_name: '',
      email: '',
      github_id: '',
      discord_id: '',
      oidc_id: '',
      wechat_id: '',
      telegram_id: '',
      linux_do_id: '',
      setting: '',
      remark: '',
      stripe_customer: '',
      aff_code: randomBytes(16).toString('hex'),
      created_at: Math.floor(Date.now() / 1000),
    },
  });
  const userId = Number(created.id);
  const bundle = await (fixture as Fixture).auth.createLoginSession(userId, 'password', LOGIN_CONTEXT);
  return { userId, username, access: bundle.access_token };
}

/** One usage-log row; `type`/`username`/`model_name` are the filters under test. */
async function seedLog(userId: number, username: string, overrides: Partial<Prisma.LogUncheckedCreateInput> = {}): Promise<number> {
  const row = await db().main.log.create({
    data: {
      user_id: userId,
      username,
      created_at: Math.floor(Date.now() / 1000),
      type: LOG_TYPE_CONSUME,
      content: 'e2e log',
      model_name: 'e2e-model',
      token_name: 'e2e-token',
      quota: 7,
      prompt_tokens: 100,
      completion_tokens: 50,
      use_time: 1,
      is_stream: false,
      channel_id: 0,
      token_id: 0,
      group: 'default',
      ip: '203.0.113.12',
      request_id: randomBytes(8).toString('hex'),
      upstream_request_id: '',
      other: '{}',
      ...overrides,
    },
    select: { id: true },
  });
  return Number(row.id);
}

/** A relay API token; both read-only token gates authenticate with its `key`. */
async function seedToken(userId: number, overrides: Partial<Prisma.TokenUncheckedCreateInput> = {}): Promise<{ id: number; key: string }> {
  const key = randomBytes(12).toString('hex');
  const now = Math.floor(Date.now() / 1000);
  const row = await db().main.token.create({
    data: {
      user_id: userId,
      key,
      status: TOKEN_STATUS_ENABLED,
      name: `e2e-token-${randomBytes(4).toString('hex')}`,
      created_time: now,
      accessed_time: now,
      expired_time: -1,
      remain_quota: 0,
      unlimited_quota: true,
      model_limits_enabled: false,
      model_limits: '',
      allow_ips: '',
      used_quota: 0,
      group: 'default',
      cross_group_retry: false,
      auto_groups: '',
      allow_user_quota_query: false,
      ...overrides,
    },
    select: { id: true },
  });
  return { id: Number(row.id), key };
}

/** One `quota_data` bucket row; the writer stores hour-truncated `created_at`. */
async function seedQuota(userId: number, username: string, overrides: Partial<Prisma.QuotaDataUncheckedCreateInput>): Promise<void> {
  await db().main.quotaData.create({
    data: {
      user_id: userId,
      username,
      model_name: 'e2e-quota-model',
      created_at: currentHourBucket(),
      use_group: 'default',
      token_id: 0,
      channel_id: 0,
      node_name: '',
      token_used: 0,
      count: 1,
      quota: 0,
      cache_read_tokens: 0,
      cache_creation_tokens: 0,
      ...overrides,
    },
  });
}

/** One audit row owned by an account, written directly so the fixture is deterministic. */
async function seedAudit(userId: number, username: string): Promise<void> {
  await db().main.auditLog.create({
    data: {
      event_id: randomBytes(16).toString('hex'),
      user_id: userId,
      username,
      actor_role: ROLE_ADMIN_USER,
      created_at: Math.floor(Date.now() / 1000),
      category: 'security',
      action: 'e2e.audit',
      token_ref: '',
      auth_method: 'password',
      ip: '203.0.113.12',
      user_agent: LOGIN_CONTEXT.userAgent,
      method: 'GET',
      route: '/api/audit/self',
      status: 200,
      success: true,
      request_id: randomBytes(8).toString('hex'),
      content: 'e2e audit row',
      other: {},
    },
  });
}

/** `LogQuotaData` truncates to the hour, so the fixture uses the same bucket. */
function currentHourBucket(): number {
  return Math.floor(Date.now() / 1000 / HOUR_SECONDS) * HOUR_SECONDS;
}

describe('usage log reads', () => {
  // `router/api-router.go:332-372` puts AdminAuth/UserAuth on each of these
  // routes, so an anonymous request must never reach a listing handler.
  it('refuses an anonymous caller on every protected log and data route', async () => {
    for (const urlPath of [
      '/api/log/', '/api/log/stat', '/api/log/search', '/api/log/export',
      '/api/log/self', '/api/log/self/stat', '/api/log/self/search', '/api/log/self/export',
      '/api/data/', '/api/data/users', '/api/data/self', '/api/data/flow', '/api/data/flow/self',
    ]) {
      const reply = await request('GET', urlPath);
      expect([urlPath, reply.status]).toEqual([urlPath, 401]);
      expect([urlPath, reply.body.success]).toEqual([urlPath, false]);
    }
  });


  it('pages the admin list and honours the type and model filters', async () => {
    const admin = await account(ROLE_ADMIN_USER);
    const model = `paged-${randomBytes(4).toString('hex')}`;
    // Sequential so the ids ascend with the fixture order the ordering relies on.
    const ids: number[] = [];
    ids.push(await seedLog(admin.userId, admin.username, { model_name: model }));
    ids.push(await seedLog(admin.userId, admin.username, { model_name: model, type: LOG_TYPE_ERROR, quota: 0 }));
    ids.push(await seedLog(admin.userId, admin.username, { model_name: model }));
    ids.push(await seedLog(admin.userId, admin.username, { model_name: model }));

    const firstPage = await request('GET', `/api/log/?p=1&page_size=2&username=${admin.username}&model_name=${model}`, { access: `Bearer ${admin.access}` });
    expect(firstPage.status).toBe(200);
    expect(firstPage.body.success).toBe(true);
    expect(firstPage.body.data.page).toBe(1);
    expect(firstPage.body.data.page_size).toBe(2);
    expect(firstPage.body.data.total).toBe(4);
    // `logs.created_at desc, logs.id desc`: newest first within the same second.
    expect(firstPage.body.data.items.map((item: any) => item.id)).toEqual([ids[3], ids[2]]);
    expect(firstPage.body.data.items[0].username).toBe(admin.username);
    // The admin projection keeps the channel column that the user view blanks.
    expect(firstPage.body.data.items[0]).toHaveProperty('channel_name');

    const secondPage = await request('GET', `/api/log/?p=2&ps=2&username=${admin.username}&model_name=${model}`, { access: `Bearer ${admin.access}` });
    expect(secondPage.body.data.items.map((item: any) => item.id)).toEqual([ids[1], ids[0]]);

    const errorsOnly = await request('GET', `/api/log/?username=${admin.username}&model_name=${model}&type=${LOG_TYPE_ERROR}`, { access: `Bearer ${admin.access}` });
    expect(errorsOnly.body.data.total).toBe(1);
    expect(errorsOnly.body.data.items[0].id).toBe(ids[1]);

    const missingModel = await request('GET', `/api/log/?username=${admin.username}&model_name=no-such-model-${randomBytes(4).toString('hex')}`, { access: `Bearer ${admin.access}` });
    expect(missingModel.body.data.total).toBe(0);
    expect(missingModel.body.data.items).toEqual([]);
  });

  it('never shows another account rows on a self route', async () => {
    const owner = await account(ROLE_COMMON_USER);
    const intruder = await account(ROLE_COMMON_USER);
    const model = `scoped-${randomBytes(4).toString('hex')}`;
    await seedLog(owner.userId, owner.username, { model_name: model });
    await seedLog(intruder.userId, intruder.username, { model_name: model });

    const reply = await request('GET', `/api/log/self?model_name=${model}&user_id=${intruder.userId}&username=${intruder.username}`, { access: `Bearer ${owner.access}` });
    expect(reply.status).toBe(200);
    expect(reply.body.success).toBe(true);
    expect(reply.body.data.total).toBe(1);
    expect(reply.body.data.items).toHaveLength(1);
    expect(reply.body.data.items[0].user_id).toBe(owner.userId);
    // A user view is stripped of the channel name and renumbered from 1.
    expect(reply.body.data.items[0].channel_name).toBe('');
    expect(reply.body.data.items[0].id).toBe(1);
  });

  it('reports the exact quota of a deterministic range on both stat routes', async () => {
    const admin = await account(ROLE_ADMIN_USER);
    const self = await account(ROLE_COMMON_USER);
    // Outside the fixed 60-second rpm/tpm window, so only the range sum moves.
    const createdAt = Math.floor(Date.now() / 1000) - 24 * HOUR_SECONDS;
    const model = `stat-${randomBytes(4).toString('hex')}`;
    await Promise.all([
      seedLog(admin.userId, admin.username, { model_name: model, quota: 1000, created_at: createdAt }),
      seedLog(admin.userId, admin.username, { model_name: model, quota: 250, created_at: createdAt }),
      seedLog(admin.userId, admin.username, { model_name: model, quota: 5, created_at: createdAt, type: LOG_TYPE_ERROR }),
      seedLog(self.userId, self.username, { model_name: model, quota: 40, created_at: createdAt }),
    ]);

    const adminStat = await request('GET', `/api/log/stat?model_name=${model}&start_timestamp=${createdAt}&end_timestamp=${createdAt}`, { access: `Bearer ${admin.access}` });
    expect(adminStat.status).toBe(200);
    // `model/log.go:730` always restricts the sum to consume rows, and an
    // empty `username` leaves the administrator unrestricted across accounts.
    expect(adminStat.body.data).toEqual({ quota: 1290, rpm: 0, tpm: 0 });

    const selfStat = await request('GET', `/api/log/self/stat?model_name=${model}&start_timestamp=${createdAt}&end_timestamp=${createdAt}`, { access: `Bearer ${self.access}` });
    expect(selfStat.body.data).toEqual({ quota: 40, rpm: 0, tpm: 0 });
  });

  it('refuses a self range longer than the log limit', async () => {
    const self = await account(ROLE_COMMON_USER);
    const now = Math.floor(Date.now() / 1000);
    const reply = await request('GET', `/api/log/self?start_timestamp=${now - 400 * 24 * HOUR_SECONDS}&end_timestamp=${now}`, { access: `Bearer ${self.access}` });
    expect(reply.status).toBe(200);
    expect(reply.body.success).toBe(false);
    expect(reply.body.message_key).toBe('The time range cannot exceed {{days}} days');
    expect(reply.body.message_params).toEqual({ days: 365 });
  });

  it('streams the self export as NDJSON with a final result line', async () => {
    const self = await account(ROLE_COMMON_USER);
    const other = await account(ROLE_COMMON_USER);
    const model = `export-${randomBytes(4).toString('hex')}`;
    await seedLog(self.userId, self.username, { model_name: model });
    await seedLog(self.userId, self.username, { model_name: model });
    await seedLog(other.userId, other.username, { model_name: model });

    const reply = await request('GET', `/api/log/self/export?model_name=${model}`, { access: `Bearer ${self.access}` });
    expect(reply.status).toBe(200);
    const lines = reply.text.trimEnd().split('\n');
    expect(lines).toHaveLength(3);
    const rows = lines.slice(0, 2).map((line) => JSON.parse(line));
    expect(rows.every((row) => row.user_id === self.userId)).toBe(true);
    expect(rows.map((row) => row.id)).toEqual([1, 2]);
    // The trailing object is the API response, so its keys are the map order.
    expect(JSON.parse(lines[2])).toEqual({ data: { count: 2 }, message: '', success: true });
  });

  it('reads only its own token history through the read-only token gate', async () => {
    const owner = await account(ROLE_COMMON_USER);
    const token = await seedToken(owner.userId, { name: 'e2e-history' });
    const tokenKey = token.key;
    const model = `token-${randomBytes(4).toString('hex')}`;
    const own = await seedLog(owner.userId, owner.username, { model_name: model, token_id: token.id });
    await seedLog(owner.userId, owner.username, { model_name: model, token_id: 0 });

    const reply = await request('GET', '/api/log/token', { access: `Bearer sk-${tokenKey}` });
    expect(reply.status).toBe(200);
    expect(reply.body.success).toBe(true);
    // `GetLogByTokenId` selects by token id alone and `formatUserLogs` renumbers
    // from 1, so neither the other token's row nor the database id reaches here.
    expect(reply.body.data).toHaveLength(1);
    expect(reply.body.data[0].id).toBe(1);
    expect(reply.body.data[0].model_name).toBe(model);
    expect(reply.body.data[0].user_id).toBe(owner.userId);

    await db().main.token.update({ where: { id: token.id }, data: { status: TOKEN_STATUS_DISABLED } });
    const refused = await request('GET', '/api/log/token', { access: `Bearer sk-${tokenKey}` });
    expect(refused.status).toBe(401);
    expect(refused.body.success).toBe(false);
    expect(refused.body.message).not.toContain(tokenKey);

    const unknown = await request('GET', '/api/log/token', { access: `Bearer sk-${randomBytes(12).toString('hex')}` });
    expect(unknown.status).toBe(401);
    expect(unknown.body.success).toBe(false);

    const none = await fetch(`${(fixture as Fixture).origin}/api/log/token`);
    expect(none.status).toBe(401);
    expect(none.headers.get('access-control-allow-origin')).toBe('*');
  });
  it('reads the same relay token through the usage gate and refuses it when disabled', async () => {
    const owner = await account(ROLE_COMMON_USER);
    const token = await seedToken(owner.userId, {
      remain_quota: 500,
      used_quota: 250,
      allow_user_quota_query: true,
    });

    const reply = await request('GET', '/api/usage/token/', { access: `Bearer sk-${token.key}` });
    expect(reply.status).toBe(200);
    expect(reply.body.code).toBe(true);
    expect(reply.body.data).toMatchObject({
      object: 'token_usage',
      total_granted: 750,
      total_used: 250,
      total_available: 500,
      unlimited_quota: true,
      expires_at: 0,
    });
    expect(reply.body.message).not.toContain(token.key);

    // The `TokenAuthReadOnly` gate in front of the handler is what denies a
    // disabled token or an unknown key with a 401; the handler's own lookup would
    // otherwise answer a 200 failure envelope.
    await db().main.token.update({ where: { id: token.id }, data: { status: TOKEN_STATUS_DISABLED } });
    const refused = await request('GET', '/api/usage/token/', { access: `Bearer sk-${token.key}` });
    expect(refused.status).toBe(401);
    expect(refused.body.success).toBe(false);

    const unknown = await request('GET', '/api/usage/token/', { access: `Bearer sk-${randomBytes(12).toString('hex')}` });
    expect(unknown.status).toBe(401);

    // A banned owner is refused with 403 only after the token itself passes, so
    // restore the token before changing the account state.
    await db().main.token.update({ where: { id: token.id }, data: { status: TOKEN_STATUS_ENABLED } });
    const banned = await db().main.user.update({ where: { id: owner.userId }, data: { status: USER_STATUS_DISABLED }, select: { id: true } });
    expect(banned.id).toBe(owner.userId);
    const denied = await request('GET', '/api/usage/token/', { access: `Bearer sk-${token.key}` });
    expect(denied.status).toBe(403);
  });
});

describe('quota data reads', () => {
  it('buckets the dashboard data and keeps the self buckets to one account', async () => {
    const admin = await account(ROLE_ADMIN_USER);
    const self = await account(ROLE_COMMON_USER);
    const bucket = currentHourBucket();
    const model = `bucket-${randomBytes(4).toString('hex')}`;
    await Promise.all([
      seedQuota(self.userId, self.username, { model_name: model, token_id: 11, channel_id: 3, token_used: 20, count: 2, quota: 300 }),
      seedQuota(self.userId, self.username, { model_name: model, token_id: 11, channel_id: 3, token_used: 10, count: 1, quota: 100 }),
      seedQuota(admin.userId, admin.username, { model_name: model, token_id: 12, channel_id: 4, token_used: 5, count: 1, quota: 50 }),
    ]);

    const selfBuckets = await request('GET', `/api/data/self?start_timestamp=${bucket}&end_timestamp=${bucket}`, { access: `Bearer ${self.access}` });
    expect(selfBuckets.status).toBe(200);
    expect(selfBuckets.body.success).toBe(true);
    expect(selfBuckets.body.data).toHaveLength(1);
    expect(selfBuckets.body.data[0]).toMatchObject({
      user_id: self.userId,
      username: self.username,
      model_name: model,
      created_at: bucket,
      token_used: 30,
      count: 3,
      quota: 400,
    });

    const flowSelf = await request('GET', `/api/data/flow/self?start_timestamp=${bucket}&end_timestamp=${bucket}`, { access: `Bearer ${self.access}` });
    expect(flowSelf.body.data).toHaveLength(1);
    expect(flowSelf.body.data[0]).toMatchObject({ token_id: 11, use_group: 'default', model_name: model, count: 3, quota: 400 });
    // A user must not read the account or node columns of the root flow view.
    expect(flowSelf.body.data[0].username).toBeUndefined();
    expect(flowSelf.body.data[0].user_id).toBeUndefined();

    const byUser = await request('GET', `/api/data/users?start_timestamp=${bucket}&end_timestamp=${bucket}`, { access: `Bearer ${admin.access}` });
    const forSelf = byUser.body.data.filter((row: any) => row.username === self.username);
    expect(forSelf).toHaveLength(1);
    expect(forSelf[0]).toMatchObject({ created_at: bucket, count: 3, quota: 400 });
    // `GetQuotaDataGroupByUser` selects only username and created_at.
    expect(forSelf[0].model_name).toBe('');

    // A missing end bound is read as 0, so Go's inclusive range matches nothing.
    const empty = await request('GET', `/api/data/?start_timestamp=${bucket}`, { access: `Bearer ${admin.access}` });
    expect(empty.body.data).toEqual([]);

    const badFlow = await request('GET', '/api/data/flow/self?start_timestamp=0&end_timestamp=1', { access: `Bearer ${self.access}` });
    expect(badFlow.body).toEqual({ success: false, message: 'invalid start_timestamp' });
  });
});

describe('audit reads', () => {
  it('scopes the self audit list to the caller and validates its filters', async () => {
    const owner = await account(ROLE_COMMON_USER);
    const intruder = await account(ROLE_COMMON_USER);
    await seedAudit(owner.userId, owner.username);
    await seedAudit(intruder.userId, intruder.username);

    const reply = await request('GET', `/api/audit/self?username=${intruder.username}&p=1&page_size=10`, { access: `Bearer ${owner.access}` });
    expect(reply.status).toBe(200);
    expect(reply.body.success).toBe(true);
    expect(reply.body.data.total).toBe(1);
    expect(reply.body.data.items).toHaveLength(1);
    expect(reply.body.data.items[0].user_id).toBe(owner.userId);
    expect(reply.body.data.items[0].action).toBe('e2e.audit');
    expect(reply.text).not.toContain(passwordHash);

    const badPage = await request('GET', '/api/audit/self?page_size=-1', { access: `Bearer ${owner.access}` });
    expect(badPage.body).toEqual({ success: false, message: 'Invalid audit pagination' });

    const badCategory = await request('GET', '/api/audit/self?category=nope', { access: `Bearer ${owner.access}` });
    expect(badCategory.body).toEqual({ success: false, message: 'Invalid audit filters' });

    const badRange = await request('GET', `/api/audit/self?start_timestamp=200&end_timestamp=100`, { access: `Bearer ${owner.access}` });
    expect(badRange.body).toEqual({ success: false, message: 'Invalid audit time range' });

    const anonymous = await request('GET', '/api/audit/self');
    expect(anonymous.status).toBe(401);
  });

  it('answers the admin audit route only for a caller with audit:read', async () => {
    const root = await account(ROLE_ROOT_USER);
    const common = await account(ROLE_COMMON_USER);
    await seedAudit(root.userId, root.username);

    const reply = await request('GET', '/api/audit?page_size=100', { access: `Bearer ${root.access}` });
    expect(reply.status).toBe(200);
    expect(reply.body.success).toBe(true);
    expect(reply.body.data.items.some((row: any) => row.user_id === root.userId)).toBe(true);

    // A regular account cannot reach the deployment-wide audit table at all.
    const refused = await request('GET', '/api/audit', { access: `Bearer ${common.access}` });
    expect(refused.status).toBe(403);
    expect(refused.body.success).toBe(false);
  });
});
