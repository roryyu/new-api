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
 * The model-pricing and Waffo Pancake option routes against a real gateway and
 * a real SQLite database: `controller/model_pricing_config.go` and the admin
 * configuration half of `controller/topup_waffo_pancake.go`, both registered by
 * `router/api-router.go` under the root-only `optionRoute` group.
 *
 * The conversion assertions pin the exact expression text, because a billing
 * expression is persisted verbatim and any rendering drift silently re-prices a
 * model. They are written from `model/model_pricing_conversion.go`: a ratio of
 * 2 with `common.QuotaPerUnit = 500000` is USD 4 per million tokens, so the base
 * lane is `p * 4` and a completion ratio of 3 is `c * 12`; a cache-write mode of
 * `none` with `ImageRatio = 1` folds the cache read into `p` and drops `img`,
 * and a `ModelPrice` becomes the fixed-request tier.
 *
 * Deliberately not here: nothing reaches the network, so the Pancake catalog,
 * pair and plan-product probes are covered only through their credential
 * resolution and refusal paths; `save` is the one Pancake route that writes
 * options and is exercised end to end.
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

import { createApp } from '../src/app';
import { hashAccountPassword } from '../src/common/account-password';
import { ROLE_ADMIN_USER, ROLE_COMMON_USER, ROLE_ROOT_USER, USER_STATUS_ENABLED } from '../src/common/constants';
import { loadEnv } from '../src/config/env';
import { applyLanguage } from '../src/config/language';
import { DatabaseService } from '../src/db/database';
import { logError } from '../src/logger/logger';
import { setKitDebug, setLogging, setSystemErrorLogging } from '../src/relaykit/kit/log';
import { sysError, sysLog } from '../src/common/sys-log';
import { AuthSessionService } from '../src/service/auth-session';

const root = path.resolve(__dirname, '..');
const SECRET = 'e2e-option-model-pricing';
const PASSWORD = 'Correct horse battery staple';
const LOGIN_CONTEXT = { ip: '203.0.113.21', userAgent: 'Option-Model-Pricing-E2E' };

/** The `gateway`-model rows and the pricing drafts the checks below exchange. */
const RATIO_MODEL = 'e2e-ratio-model';
const FIXED_MODEL = 'e2e-fixed-model';
const VIDEO_MODEL = 'e2e-video-model';
const PATCH_MODEL = 'e2e-patch-model';
const STALE_MODEL = 'e2e-stale-model';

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

async function startFixture(): Promise<Fixture> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'na-model-pricing-'));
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
let rootAccess = '';

beforeAll(async () => {
  const passwordHash = await hashAccountPassword(PASSWORD);
  fixture = await startFixture();
  const created = await db().main.user.create({
    data: {
      username: `root-${randomBytes(4).toString('hex')}`,
      password: passwordHash,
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
      created_at: Math.floor(Date.now() / 1000),
      role: ROLE_ROOT_USER,
      status: USER_STATUS_ENABLED,
      group: 'default',
    },
  });
  const bundle = await (fixture as Fixture).auth.createLoginSession(Number(created.id), 'password', LOGIN_CONTEXT);
  rootAccess = bundle.access_token;

  // The deterministic pricing fixture: two legacy prices, one video-capable
  // model metadata row and one provider price whose plugin is gone.
  await putOption('ModelRatio', JSON.stringify({ [RATIO_MODEL]: 2 }));
  await putOption('ModelPrice', JSON.stringify({ [FIXED_MODEL]: 0.04, [VIDEO_MODEL]: 0.01 }));
  await putOption('billing_setting.plugin_billing_expr', JSON.stringify({ [`gone-plugin::${STALE_MODEL}`]: 'tier("base", u("seconds") * 1)' }));
  const now = BigInt(Math.floor(Date.now() / 1000));
  await db().main.model.create({
    data: {
      model_name: VIDEO_MODEL,
      description: '',
      icon: '',
      tags: '',
      vendor_id: 0,
      endpoints: JSON.stringify(['openai-video']),
      status: 1,
      sync_official: 1,
      created_time: now,
      updated_time: now,
      name_rule: 0,
    },
  });
}, 300_000);

afterAll(async () => {
  await fixture?.close();
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
}, 120_000);

const db = (): DatabaseService => {
  if (!fixture) throw new Error('the model-pricing gateway never started');
  return fixture.database;
};

async function putOption(key: string, value: string): Promise<void> {
  await db().main.option.upsert({ where: { key }, create: { key, value }, update: { value } });
}

async function readOption(key: string): Promise<string> {
  const row = await db().main.option.findUnique({ where: { key }, select: { value: true } });
  return row?.value ?? '';
}

async function request(method: string, urlPath: string, init: { body?: unknown } = {}): Promise<Reply> {
  return rawRequest(method, urlPath, rootAccess, init);
}

async function rawRequest(
  method: string,
  urlPath: string,
  access: string,
  init: { body?: unknown } = {},
): Promise<Reply> {
  const headers: Record<string, string> = { authorization: `Bearer ${access}` };
  let body: string | undefined;
  if (init.body !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(init.body);
  }
  const response = await fetch((fixture ?? { origin: '' }).origin + urlPath, {
    method,
    headers,
    body,
    redirect: 'manual',
  });
  const text = await response.text();
  let parsed: any;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = text;
  }
  return { status: response.status, text, body: parsed };
}

describe('model pricing option routes', () => {
  it('serves the pricing snapshot and refuses an operator who is not root', async () => {
    const reply = await request('GET', `/api/option/model_pricing?model=${RATIO_MODEL}`);
    expect(reply.status).toBe(200);
    expect(reply.body.success).toBe(true);
    expect(typeof reply.body.data.empty_version).toBe('string');
    expect(reply.body.data.entries).toHaveLength(1);
    const [entry] = reply.body.data.entries;
    expect(entry.model_name).toBe(RATIO_MODEL);
    expect(entry.configured).toEqual({ ModelRatio: 2 });
    expect(entry.effective.ModelRatio).toBe(2);
    expect(entry.cache_write_mode).toBe('none');
    expect(entry.billing_details).toEqual({});
    expect(entry.version).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.parse(reply.body.data.options.ModelRatio)).toEqual({ [RATIO_MODEL]: 2 });
    expect(typeof reply.body.data.options['billing_setting.billing_mode']).toBe('string');

    const passwordHash = await hashAccountPassword(PASSWORD);
    const admin = await db().main.user.create({
      data: {
        username: `admin-${randomBytes(4).toString('hex')}`,
        password: passwordHash,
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
        created_at: Math.floor(Date.now() / 1000),
        role: ROLE_ADMIN_USER,
        status: USER_STATUS_ENABLED,
        group: 'default',
      },
    });
    const bundle = await (fixture as Fixture).auth.createLoginSession(Number(admin.id), 'password', LOGIN_CONTEXT);
    const forbidden = await rawRequest('GET', '/api/option/model_pricing', bundle.access_token);
    expect(forbidden.status).toBe(403);
  });

  it('persists a versioned pricing draft and refuses a stale version', async () => {
    const before = await request('GET', '/api/option/model_pricing');
    expect(before.status).toBe(200);
    const emptyVersion = before.body.data.empty_version as string;

    const saved = await request('PATCH', '/api/option/model_pricing', {
      body: { changes: [{ model_name: PATCH_MODEL, expected_version: emptyVersion, pricing: { ModelRatio: 7 } }] },
    });
    expect(saved.status).toBe(200);
    expect(saved.body.success).toBe(true);
    expect(saved.body.data).toEqual({ updated_models: [PATCH_MODEL] });
    expect(JSON.parse(await readOption('ModelRatio'))).toEqual({ [RATIO_MODEL]: 2, [PATCH_MODEL]: 7 });

    const after = await request('GET', `/api/option/model_pricing?model=${PATCH_MODEL}`);
    expect(after.body.data.entries[0].configured).toEqual({ ModelRatio: 7 });

    const stale = await request('PATCH', '/api/option/model_pricing', {
      body: { changes: [{ model_name: PATCH_MODEL, expected_version: emptyVersion, pricing: { ModelRatio: 9 } }] },
    });
    expect(stale.status).toBe(409);
    expect(stale.body.success).toBe(false);
    expect(stale.body.message).toBe(`model pricing changed; reload before saving: ${PATCH_MODEL}`);
    expect(JSON.parse(await readOption('ModelRatio'))[PATCH_MODEL]).toBe(7);

    const duplicate = await request('PATCH', '/api/option/model_pricing', {
      body: {
        changes: [
          { model_name: PATCH_MODEL, expected_version: after.body.data.entries[0].version, pricing: { ModelRatio: 5 } },
          { model_name: PATCH_MODEL, expected_version: after.body.data.entries[0].version, pricing: { ModelRatio: 6 } },
        ],
      },
    });
    expect(duplicate.status).toBe(400);
    expect(duplicate.body.message).toBe('duplicate model pricing change');

    const audit = await db().main.auditLog.findFirst({ where: { action: 'model.pricing.update' }, orderBy: { id: 'desc' } });
    expect(audit).not.toBeNull();
    const other = typeof audit?.other === 'string' ? JSON.parse(audit.other) : audit?.other;
    expect((other as { op: { params: { models: string[] } } }).op.params.models).toEqual([PATCH_MODEL]);

    // A committed pricing write bumps the option sync topic for the other nodes.
    const sync = await db().main.systemTask.findFirst({ where: { type: 'sync_options' }, orderBy: { id: 'desc' } });
    expect(sync).not.toBeNull();
  });

  it('lists a provider price whose plugin is gone as stale', async () => {
    const reply = await request('GET', '/api/option/model_pricing/issues');
    expect(reply.status).toBe(200);
    expect(reply.body.success).toBe(true);
    const issue = (reply.body.data as any[]).find((row) => row.model_name === STALE_MODEL);
    expect(issue).toEqual({
      model_name: STALE_MODEL,
      plugin_key: 'gone-plugin',
      plugin_name: 'gone-plugin',
      reason: 'stale',
    });
  });

  it('converts legacy ratios to Go-rendered expressions', async () => {
    const ratio = await request('POST', '/api/option/model_pricing/convert', {
      body: {
        model_name: RATIO_MODEL,
        pricing: { ModelRatio: 2, CompletionRatio: 3, CacheRatio: 1, ImageRatio: 1 },
      },
    });
    expect(ratio.status).toBe(200);
    expect(ratio.body.success).toBe(true);
    expect(ratio.body.data.expression).toBe('tier("base", p * 4 + c * 12)');
    expect(ratio.body.data.cache_write_mode).toBe('none');
    expect(ratio.body.data.billing_details).toEqual({});
    expect(ratio.body.data.effective.ModelRatio).toBe(2);

    const fixed = await request('POST', '/api/option/model_pricing/convert', {
      body: { model_name: FIXED_MODEL, pricing: { ModelPrice: 0.04 } },
    });
    expect(fixed.body.data.expression).toBe('tier("request", fixed(0.04))');
    expect(fixed.body.data.cache_write_mode).toBeUndefined();

    const video = await request('POST', '/api/option/model_pricing/convert', {
      body: { model_name: VIDEO_MODEL, pricing: { ModelPrice: 0.01 } },
    });
    expect(video.status).toBe(200);
    expect(video.body.success).toBe(true);
    expect(video.body.data.expression).toBeUndefined();
    expect(video.body.data.unsupported_reason).toBe('Video pricing must be converted manually.');

    const modelless = await request('POST', '/api/option/model_pricing/convert', {
      body: { model_name: 'e2e-unknown-model', pricing: {} },
    });
    expect(modelless.status).toBe(200);
    expect(modelless.body.success).toBe(true);
    expect(modelless.body.data.unsupported_reason).toBe('Configure an input price before converting this model.');

    const missingDraft = await request('POST', '/api/option/model_pricing/convert', { body: { model_name: RATIO_MODEL } });
    expect(missingDraft.body.message).toBe('pricing draft is required');

    const badField = await request('POST', '/api/option/model_pricing/convert', {
      body: { model_name: RATIO_MODEL, pricing: { NotAPricingKey: 1 } },
    });
    expect(badField.body.message).toBe('unsupported pricing field: NotAPricingKey');
  });

  it('previews an unsaved draft without persisting it', async () => {
    const before = await readOption('ModelRatio');
    const reply = await request('POST', '/api/option/model_pricing/preview', {
      body: { model_name: RATIO_MODEL, pricing: { ModelRatio: 2, CompletionRatio: 3, CacheRatio: 1, ImageRatio: 1 } },
    });
    expect(reply.status).toBe(200);
    expect(reply.body.success).toBe(true);
    expect(reply.body.data.effective.ModelRatio).toBe(2);
    expect(reply.body.data.cache_write_mode).toBe('none');
    expect(reply.body.data.billing_details).toEqual({});
    expect(reply.body.data.expression).toBeUndefined();
    expect(await readOption('ModelRatio')).toBe(before);
  });
});

describe('waffo pancake option routes', () => {
  it('refuses an unbound gateway and an incomplete save before writing anything', async () => {
    const catalog = await request('GET', '/api/option/waffo-pancake/catalog');
    expect(catalog.status).toBe(200);
    expect(catalog.body.message).toBe('error');
    expect(catalog.body.data).toBe('Waffo Pancake credentials are not configured');
    expect(catalog.body.message_key).toBe('Waffo Pancake credentials are not configured');

    const pair = await request('POST', '/api/option/waffo-pancake/pair', { body: {} });
    expect(pair.body.message).toBe('error');
    expect(pair.body.data).toBe('Waffo Pancake credentials are not configured');

    const planProduct = await request('POST', '/api/option/waffo-pancake/subscription-product', { body: { name: ' ', amount: '1' } });
    expect(planProduct.body.data).toBe('Plan name cannot be empty');

    const options = await request('GET', '/api/option/waffo-pancake/subscription-product-options');
    expect(options.body.data).toBe('Waffo Pancake is not fully configured. Complete the gateway binding in payment settings first.');

    const incomplete = await request('POST', '/api/option/waffo-pancake/save', {
      body: { merchant_id: 'merchant-1', private_key: 'private-1', store_id: '', product_id: '' },
    });
    expect(incomplete.body.message).toBe('error');
    expect(incomplete.body.data).toBe('Failed to save configuration');
    expect(await readOption('WaffoPancakeMerchantID')).toBe('');
  });

  it('saves the five operator-controlled fields and reads them back', async () => {
    const saved = await request('POST', '/api/option/waffo-pancake/save', {
      body: {
        merchant_id: ' merchant-1 ',
        private_key: 'private-1',
        return_url: 'https://gateway.test/return',
        store_id: ' store-1 ',
        product_id: ' product-1 ',
      },
    });
    expect(saved.status).toBe(200);
    expect(saved.body.message).toBe('success');
    expect(saved.body.data).toEqual({ product_id: 'product-1', store_id: 'store-1' });
    expect(await readOption('WaffoPancakeMerchantID')).toBe('merchant-1');
    expect(await readOption('WaffoPancakePrivateKey')).toBe('private-1');
    expect(await readOption('WaffoPancakeReturnURL')).toBe('https://gateway.test/return');
    expect(await readOption('WaffoPancakeStoreID')).toBe('store-1');
    expect(await readOption('WaffoPancakeProductID')).toBe('product-1');

    // A blank private key keeps the stored one, so the probe creds still resolve.
    const kept = await request('POST', '/api/option/waffo-pancake/save', {
      body: { merchant_id: 'merchant-2', private_key: '', store_id: 'store-2', product_id: 'product-2' },
    });
    expect(kept.body.data).toEqual({ product_id: 'product-2', store_id: 'store-2' });
    expect(await readOption('WaffoPancakeMerchantID')).toBe('merchant-2');
    expect(await readOption('WaffoPancakePrivateKey')).toBe('private-1');

    const planProduct = await request('POST', '/api/option/waffo-pancake/subscription-product', { body: { name: 'Pro' } });
    expect(planProduct.body.message).toBe('error');
    expect(planProduct.body.data).toBe('Plan price cannot be empty');
  });
});
