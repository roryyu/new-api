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
 * The wallet top-up HTTP lane against a real gateway and a real SQLite
 * database: `controller/topup.go` (`GetTopUpInfo`, `RequestEpay`, `EpayNotify`)
 * and the availability gates of
 * `controller/payment_webhook_availability.go`, registered by
 * `router/api-router.go:66-135`.
 *
 * A credit is money, so every assertion reads committed rows through the same
 * Prisma client the gateway uses. The four things this file exists to prove are
 * the ones that cannot be recovered after release:
 *
 * 1. An authentic callback credits the wallet exactly once (`TRADE_SUCCESS` →
 *    `pending` → `success` plus the quota increment in one transaction).
 * 2. Replaying that callback credits nothing, because the row is no longer
 *    `pending` when the second transaction takes the row lock.
 * 3. A callback that fails authenticity — a broken signature or another
 *    merchant's `pid` (commit 1a395c76a) — credits nothing and leaves the order
 *    `pending`, so the gateway never trusts an unverified body.
 * 4. An out-of-range amount is refused before an order row exists, so no
 *    unverifiable pending row is left behind.
 */

import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { execFileSync } from 'node:child_process';
import { createSign, generateKeyPairSync, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http, { type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';

import type { INestApplication } from '@nestjs/common';

import { createApp } from '../src/app';
import { hashAccountPassword } from '../src/common/account-password';
import { ROLE_COMMON_USER, USER_STATUS_ENABLED, quotaPerUnit } from '../src/common/constants';
import { loadEnv } from '../src/config/env';
import { applyLanguage } from '../src/config/language';
import { DatabaseService } from '../src/db/database';
import { logError } from '../src/logger/logger';
import { setKitDebug, setLogging, setSystemErrorLogging } from '../src/relaykit/kit/log';
import { sysError, sysLog } from '../src/common/sys-log';
import { AuthSessionService } from '../src/service/auth-session';
import { OptionSyncService } from '../src/service/option-sync';

const root = path.resolve(__dirname, '..');
const SECRET = 'e2e-topup-payment-http';
const PASSWORD = 'Correct horse battery staple';
const LOGIN_CONTEXT = { ip: '203.0.113.21', userAgent: 'Topup-Payment-E2E' };
const PARTNER_ID = 'PID-E2E';
const MIN_TOPUP = 10;

let passwordHash = '';
let platformPrivateKey = '';
let platformPublicKey = '';

interface Fixture {
  app: INestApplication;
  server: Server;
  origin: string;
  database: DatabaseService;
  auth: AuthSessionService;
  close(): Promise<void>;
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'na-topup-'));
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
  const { privateKey, publicKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  platformPrivateKey = privateKey;
  platformPublicKey = publicKey;
  passwordHash = await hashAccountPassword(PASSWORD);
  fixture = await startFixture();
  await configureEpay();
}, 300_000);

afterAll(async () => {
  await fixture?.close();
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
}, 120_000);

const db = (): DatabaseService => {
  if (!fixture) throw new Error('the top-up gateway never started');
  return fixture.database;
};

/** `controller/payment_webhook_availability.go`'s Epay gates, in RSA mode. */
async function configureEpay(): Promise<void> {
  const options: Record<string, string> = {
    PayAddress: 'https://epay.invalid.test',
    EpayId: PARTNER_ID,
    EpayKey: '',
    Price: '1',
    MinTopUp: String(MIN_TOPUP),
    PayMethods: JSON.stringify([{ name: '支付宝', icon: 'SiAlipay', type: 'alipay' }]),
    'payment_setting.compliance_confirmed': 'true',
    'payment_setting.compliance_terms_version': 'v1',
    'payment_setting.epay_sign_type': 'RSA',
    'payment_setting.epay_merchant_private_key': platformPrivateKey,
    'payment_setting.epay_platform_public_key': platformPublicKey,
  };
  for (const [key, value] of Object.entries(options)) {
    await db().main.option.upsert({ where: { key }, create: { key, value }, update: { value } });
  }
  await fixture!.app.get(OptionSyncService).loadOptionsFromDatabase();
}

async function request(
  method: string,
  urlPath: string,
  init: { access?: string; body?: unknown; form?: URLSearchParams } = {},
): Promise<Reply> {
  const headers: Record<string, string> = {};
  if (init.access !== undefined) headers['authorization'] = `Bearer ${init.access}`;
  let body: string | undefined;
  if (init.form !== undefined) {
    headers['content-type'] = 'application/x-www-form-urlencoded';
    body = init.form.toString();
  } else if (init.body !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(init.body);
  }
  const response = await fetch((fixture ?? { origin: '' }).origin + urlPath, { method, headers, body, redirect: 'manual' });
  const text = await response.text();
  let parsed: any;
  try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: response.status, text, body: parsed };
}

/** A signed-in common user with an empty wallet. */
async function topuper(): Promise<{ userId: number; access: string }> {
  const username = `topup-${randomBytes(4).toString('hex')}`;
  const created = await db().main.user.create({
    data: {
      username,
      password: passwordHash,
      display_name: '',
      email: `${username}@example.test`,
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
      role: ROLE_COMMON_USER,
      status: USER_STATUS_ENABLED,
      group: 'default',
      quota: BigInt(0),
      used_quota: BigInt(0),
      request_count: 0,
      created_at: Math.floor(Date.now() / 1000),
    },
  });
  const userId = Number(created.id);
  const bundle = await (fixture as Fixture).auth.createLoginSession(userId, 'password', LOGIN_CONTEXT);
  return { userId, access: bundle.access_token };
}

async function walletQuota(userId: number): Promise<bigint> {
  const user = await db().main.user.findUniqueOrThrow({ where: { id: userId }, select: { quota: true } });
  return user.quota;
}

/** go-epay `rsaSignContent` + `Sign`: the exact bytes the platform signs. */
function epayRsaSign(params: Record<string, string>): string {
  const content = Object.entries(params)
    .filter(([key, value]) => key !== 'sign' && key !== 'sign_type' && value.trim() !== '')
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, value]) => `${key}=${value}`)
    .join('&');
  const signer = createSign('RSA-SHA256');
  signer.update(content, 'utf8');
  return signer.sign(platformPrivateKey, 'base64');
}

/** An epay `TRADE_SUCCESS` callback body for `tradeNo`, signed by the platform. */
function epayNotifyForm(tradeNo: string, overrides: Record<string, string> = {}): URLSearchParams {
  const params: Record<string, string> = {
    pid: PARTNER_ID,
    trade_no: `PLATFORM-${randomBytes(4).toString('hex')}`,
    out_trade_no: tradeNo,
    type: 'alipay',
    trade_status: 'TRADE_SUCCESS',
    money: '10.00',
    name: `TUC${MIN_TOPUP}`,
    timestamp: String(Math.floor(Date.now() / 1000)),
    sign_type: 'RSA',
    ...overrides,
  };
  params['sign'] = epayRsaSign(params);
  return new URLSearchParams(params);
}

/** Create one pending epay order through the real self-service route. */
async function createOrder(signed: SignedIn): Promise<string> {
  const reply = await request('POST', '/api/user/pay', {
    access: signed.access,
    body: { amount: MIN_TOPUP, payment_method: 'alipay' },
  });
  expect(reply.status).toBe(200);
  expect(reply.body['message']).toBe('success');
  const tradeNo = String(reply.body['data']['out_trade_no']);
  expect(tradeNo).toMatch(new RegExp(`^USR${signed.userId}NO`));
  return tradeNo;
}

interface SignedIn {
  userId: number;
  access: string;
}

async function pendingOrder(): Promise<{ signed: SignedIn; tradeNo: string }> {
  const signed = await topuper();
  const tradeNo = await createOrder(signed);
  return { signed, tradeNo };
}

describe('top-up payment HTTP lane', () => {
  describe('GET /api/user/topup/info', () => {
    it('answers with Go\'s payload keys and the configured gates', async () => {
      const signed = await topuper();
      const reply = await request('GET', '/api/user/topup/info', { access: signed.access });
      expect(reply.status).toBe(200);
      expect(reply.body['success']).toBe(true);
      const data = reply.body['data'];
      expect(Object.keys(data).sort()).toEqual([
        'amount_options',
        'creem_products',
        'discount',
        'enable_creem_topup',
        'enable_online_topup',
        'enable_redemption',
        'enable_stripe_topup',
        'enable_waffo_pancake_topup',
        'enable_waffo_topup',
        'min_topup',
        'pay_methods',
        'payment_compliance_confirmed',
        'payment_compliance_terms_version',
        'stripe_min_topup',
        'topup_link',
        'waffo_min_topup',
        'waffo_pancake_min_topup',
        'waffo_pay_methods',
      ]);
      expect(data['enable_online_topup']).toBe(true);
      expect(data['enable_stripe_topup']).toBe(false);
      expect(data['enable_creem_topup']).toBe(false);
      expect(data['enable_waffo_topup']).toBe(false);
      expect(data['enable_waffo_pancake_topup']).toBe(false);
      expect(data['enable_redemption']).toBe(true);
      expect(data['payment_compliance_confirmed']).toBe(true);
      expect(data['payment_compliance_terms_version']).toBe('v1');
      expect(data['min_topup']).toBe(MIN_TOPUP);
      // Disabled providers report null rather than an empty list, as Go does.
      expect(data['waffo_pay_methods']).toBeNull();
      expect(data['pay_methods']).toEqual([{ name: '支付宝', icon: 'SiAlipay', type: 'alipay' }]);
    });

    it('requires a dashboard session', async () => {
      const reply = await request('GET', '/api/user/topup/info');
      expect(reply.status).toBe(401);
      expect(reply.body['success']).toBe(false);
    });
  });

  describe('POST /api/user/pay', () => {
    it('refuses an amount below the minimum before creating any order row', async () => {
      const signed = await topuper();
      const reply = await request('POST', '/api/user/pay', {
        access: signed.access,
        body: { amount: MIN_TOPUP - 1, payment_method: 'alipay' },
      });
      expect(reply.status).toBe(200);
      expect(reply.body['message']).toBe('error');
      expect(reply.body['message_key']).toBe('Top-up amount cannot be less than {{min}}');
      expect(reply.body['message_params']).toEqual({ min: MIN_TOPUP });
      expect(await db().main.topUp.count({ where: { user_id: BigInt(signed.userId) } })).toBe(0);
    });

    it('refuses an amount above the wallet ceiling before creating any order row', async () => {
      const signed = await topuper();
      // The ceiling is MAX_WALLET_QUOTA tokens; one unit over it must be refused.
      const overTheCeiling = Math.floor(Number.MAX_SAFE_INTEGER / quotaPerUnit.value) + 1024;
      const reply = await request('POST', '/api/user/pay', {
        access: signed.access,
        body: { amount: overTheCeiling, payment_method: 'alipay' },
      });
      expect(reply.status).toBe(200);
      expect(reply.body['message']).toBe('error');
      expect(await db().main.topUp.count({ where: { user_id: BigInt(signed.userId) } })).toBe(0);
    });

    it('refuses an unconfigured payment method before creating any order row', async () => {
      const signed = await topuper();
      const reply = await request('POST', '/api/user/pay', {
        access: signed.access,
        body: { amount: MIN_TOPUP, payment_method: 'wechat' },
      });
      expect(reply.body['message']).toBe('error');
      expect(reply.body['message_key']).toBe('Payment method does not exist');
      expect(await db().main.topUp.count({ where: { user_id: BigInt(signed.userId) } })).toBe(0);
    });

    it('creates one pending epay order', async () => {
      const signed = await topuper();
      const tradeNo = await createOrder(signed);
      const row = await db().main.topUp.findFirstOrThrow({ where: { trade_no: tradeNo } });
      expect(row.status).toBe('pending');
      expect(row.payment_provider).toBe('epay');
      expect(row.payment_method).toBe('alipay');
      expect(row.amount).toBe(BigInt(MIN_TOPUP));
      expect(row.user_id).toBe(BigInt(signed.userId));
    });
  });

  describe('POST /api/user/epay/notify', () => {
    it('credits the wallet exactly once for a correctly signed TRADE_SUCCESS', async () => {
      const { signed, tradeNo } = await pendingOrder();
      const form = epayNotifyForm(tradeNo);
      const reply = await request('POST', '/api/user/epay/notify', { form });
      expect(reply.status).toBe(200);
      expect(reply.text).toBe('success');

      const expected = BigInt(MIN_TOPUP * quotaPerUnit.value);
      expect(await walletQuota(signed.userId)).toBe(expected);
      const row = await db().main.topUp.findFirstOrThrow({ where: { trade_no: tradeNo } });
      expect(row.status).toBe('success');
      expect(row.complete_time > BigInt(0)).toBe(true);
    });

    it('credits nothing when the same callback is replayed', async () => {
      const { signed, tradeNo } = await pendingOrder();
      const form = epayNotifyForm(tradeNo);
      expect(await request('POST', '/api/user/epay/notify', { form })).toMatchObject({ text: 'success' });
      const afterFirst = await walletQuota(signed.userId);

      const replay = await request('POST', '/api/user/epay/notify', { form });
      expect(replay.text).toBe('success');
      expect(await walletQuota(signed.userId)).toBe(afterFirst);
      const row = await db().main.topUp.findFirstOrThrow({ where: { trade_no: tradeNo } });
      expect(row.status).toBe('success');
      expect(await db().main.topUp.count({ where: { trade_no: tradeNo } })).toBe(1);
    });

    it('credits nothing and keeps the order pending when the signature is wrong', async () => {
      const { signed, tradeNo } = await pendingOrder();
      const form = epayNotifyForm(tradeNo);
      form.set('sign', randomBytes(64).toString('base64'));
      const reply = await request('POST', '/api/user/epay/notify', { form });
      expect(reply.status).toBe(200);
      expect(reply.text).toBe('fail');
      expect(await walletQuota(signed.userId)).toBe(BigInt(0));
      const row = await db().main.topUp.findFirstOrThrow({ where: { trade_no: tradeNo } });
      expect(row.status).toBe('pending');
      expect(row.complete_time).toBe(BigInt(0));
    });

    it('credits nothing when a validly signed callback names another merchant pid', async () => {
      const { signed, tradeNo } = await pendingOrder();
      // The signature is genuine over the tampered body: only the partner-id
      // binding can catch it, which is what commit 1a395c76a added.
      const form = epayNotifyForm(tradeNo, { pid: 'PID-ATTACKER' });
      const reply = await request('POST', '/api/user/epay/notify', { form });
      expect(reply.status).toBe(200);
      expect(reply.text).toBe('fail');
      expect(await walletQuota(signed.userId)).toBe(BigInt(0));
      const row = await db().main.topUp.findFirstOrThrow({ where: { trade_no: tradeNo } });
      expect(row.status).toBe('pending');
    });

    it('rejects an unsigned body that renames the order after signing', async () => {
      const { signed, tradeNo } = await pendingOrder();
      const form = epayNotifyForm(tradeNo);
      // A signature covers the sorted parameter string, so swapping the order
      // number for another user's breaks it rather than redirecting the credit.
      form.set('out_trade_no', `USR${signed.userId}NOZZZZZZ000000`);
      const reply = await request('POST', '/api/user/epay/notify', { form });
      expect(reply.text).toBe('fail');
      expect(await walletQuota(signed.userId)).toBe(BigInt(0));
      const row = await db().main.topUp.findFirstOrThrow({ where: { trade_no: tradeNo } });
      expect(row.status).toBe('pending');
    });

    it('answers success without crediting for a non-success trade status', async () => {
      const { signed, tradeNo } = await pendingOrder();
      const form = epayNotifyForm(tradeNo, { trade_status: 'TRADE_CLOSED' });
      const reply = await request('POST', '/api/user/epay/notify', { form });
      expect(reply.text).toBe('success');
      expect(await walletQuota(signed.userId)).toBe(BigInt(0));
      expect((await db().main.topUp.findFirstOrThrow({ where: { trade_no: tradeNo } })).status).toBe('pending');
    });

    it('accepts the same callback over GET, where Gin reads the URL query', async () => {
      const { signed, tradeNo } = await pendingOrder();
      const form = epayNotifyForm(tradeNo);
      const reply = await request('GET', `/api/user/epay/notify?${form.toString()}`);
      expect(reply.text).toBe('success');
      expect(await walletQuota(signed.userId)).toBe(BigInt(MIN_TOPUP * quotaPerUnit.value));
    });

    it('fails closed for an empty parameter set', async () => {
      const reply = await request('GET', '/api/user/epay/notify');
      expect(reply.text).toBe('fail');
    });
  });

  describe('the webhook gate', () => {
    it('refuses every callback once the merchant is unconfigured', async () => {
      await db().main.option.update({ where: { key: 'EpayId' }, data: { value: '' } });
      await fixture!.app.get(OptionSyncService).loadOptionsFromDatabase();
      const reply = await request('GET', '/api/user/epay/notify');
      expect(reply.text).toBe('fail');
      await db().main.option.update({ where: { key: 'EpayId' }, data: { value: PARTNER_ID } });
      await fixture!.app.get(OptionSyncService).loadOptionsFromDatabase();
    });
  });
});
