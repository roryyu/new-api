import { INestApplication } from '@nestjs/common';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server, type ServerResponse } from 'node:http';
import { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterAll, afterEach, beforeAll, describe, expect, it } from '@jest/globals';

import { createApp } from '../src/app';
import { MAX_QUOTA } from '../src/common/quota-math';
import { marshal, unmarshal } from '../src/common/json';
import { loadEnv } from '../src/config/env';
import { DatabaseService } from '../src/db/database';
import { TOOL_PRICE_OPTION_KEY } from '../src/setting/tool-price-setting';
import { count } from '../src/tokenkit/tokenizer';

const root = path.resolve(__dirname, '..');
const originalEnv = { ...process.env };
const upstreamSecret = 'gemini-upstream-secret';
const relayKey = 'skgeminie2e';
const initialQuota = 1_000_000_000_000n;
const models = [
  'gemini-test',
  'gemini-1.0-pro',
  'gemini-usage',
  'gemini-authoritative',
  'gemini-block',
  'gemini-fail',
  'gemini-retry',
  'gemini-invalid-json',
  'gemini-stream',
  'gemini-stream-invalid',
  'gemini-cut',
  'gemini-fallback',
  'gemini-image-fallback',
  'gemini-inconsistent-total',
  'gemini-negative',
  'gemini-overflow',
  'gemini-tools',
  'gemini-embedding',
  'gemini-batch',
  'gemini-engine',
  'gemini-hold',
  'gemini-abort-stream',
];
const upstreamModels = Object.fromEntries(models.map((model) => [model, `${model}-upstream`]));
upstreamModels['gemini-1.0-pro'] = 'gemini-1.0-pro';
const modelMapping = marshal(upstreamModels);
const defaultGeminiSettings = {
  safety_settings: { default: 'OFF' },
  version_settings: { default: 'v1beta', 'gemini-1.0-pro': 'v1' },
  thinking_adapter_enabled: false,
  function_call_thought_signature_enabled: true,
  remove_function_response_id_enabled: true,
};

interface CapturedRequest {
  path: string;
  headers: Record<string, string | string[] | undefined>;
  body: Record<string, unknown>;
}

interface Gate {
  entered: Promise<void>;
  cancelled: Promise<void>;
  wait: Promise<void>;
  markEntered: () => void;
  markCancelled: () => void;
  release: () => void;
}

let directory = '';
let app: INestApplication;
let gateway: Server;
let upstream: Server;
let origin = '';
let upstreamOrigin = '';
let database: DatabaseService;
let userId = 0;
let tokenId = 0;
let channelId = 0;
let upstreamGate: Gate | null = null;
const upstreamRequests: CapturedRequest[] = [];

const emptyUser = {
  username: 'gemini-relay-user',
  password: 'x',
  display_name: '',
  email: '',
  github_id: '',
  discord_id: '',
  oidc_id: '',
  wechat_id: '',
  telegram_id: '',
  aff_code: 'gemini-relay-aff',
  linux_do_id: '',
  setting: '{}',
  remark: '',
  stripe_customer: '',
  created_at: 1n,
};

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

function createGate(): Gate {
  let markEntered = (): void => {};
  let markCancelled = (): void => {};
  let release = (): void => {};
  const entered = new Promise<void>((resolve) => { markEntered = resolve; });
  const cancelled = new Promise<void>((resolve) => { markCancelled = resolve; });
  const wait = new Promise<void>((resolve) => { release = resolve; });
  return { entered, cancelled, wait, markEntered, markCancelled, release };
}

function sse(payload: unknown, extraLines = ''): string {
  return `${extraLines}data: ${typeof payload === 'string' ? payload : marshal(payload)}\n\n`;
}

function sendSse(res: ServerResponse, events: string[]): void {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.write(events.join(''));
  res.end();
}

function candidate(parts: unknown[], finishReason?: string, groundingMetadata?: Record<string, unknown>) {
  return {
    content: { role: 'model', parts },
    ...(finishReason === undefined ? {} : { finishReason }),
    ...(groundingMetadata === undefined ? {} : { groundingMetadata }),
  };
}

function usage(overrides: Record<string, unknown> = {}) {
  return {
    promptTokenCount: 1,
    candidatesTokenCount: 1,
    totalTokenCount: 2,
    ...overrides,
  };
}

async function postGemini(
  model: string,
  fields: Record<string, unknown> = {},
  action = 'generateContent',
  key = relayKey,
  query = '',
  version = 'v1beta',
  headers: Record<string, string> = {},
) {
  const response = await fetch(`${origin}/${version}/models/${encodeURIComponent(model)}:${action}${query}`, {
    method: 'POST',
    headers: { 'x-goog-api-key': key, 'content-type': 'application/json', ...headers },
    body: marshal({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }], ...fields }),
  });
  const body = await response.text();
  return { response, body, requestId: response.headers.get('x-oneapi-request-id') ?? '' };
}

async function postGeminiBody(value: unknown, key = relayKey) {
  const response = await fetch(`${origin}/v1beta/models/gemini-test:generateContent`, {
    method: 'POST',
    headers: { 'x-goog-api-key': key, 'content-type': 'application/json' },
    body: marshal(value),
  });
  return { response, body: await response.text() };
}

async function postEngineEmbeddings(model: string, value: unknown, key = relayKey, query = '') {
  const response = await fetch(`${origin}/v1/engines/${encodeURIComponent(model)}/embeddings${query}`, {
    method: 'POST',
    headers: query.includes('key=') ? { 'content-type': 'application/json' } : { 'x-goog-api-key': key, 'content-type': 'application/json' },
    body: marshal(value),
  });
  return { response, body: await response.text(), requestId: response.headers.get('x-oneapi-request-id') ?? '' };
}

async function accountState(id = userId, keyId = tokenId) {
  const [user, token] = await Promise.all([
    database.main.user.findUniqueOrThrow({ where: { id } }),
    database.main.token.findUniqueOrThrow({ where: { id: keyId } }),
  ]);
  return { user, token };
}

async function createIdentity(name: string, key: string) {
  const user = await database.main.user.create({
    data: { ...emptyUser, username: name, aff_code: `${name}-aff`, quota: initialQuota },
  });
  const token = await database.main.token.create({
    data: {
      user_id: user.id,
      key,
      status: 1,
      name,
      created_time: 1n,
      accessed_time: 1n,
      expired_time: -1n,
      remain_quota: initialQuota,
      unlimited_quota: false,
      model_limits_enabled: false,
      model_limits: '',
      group: 'default',
      cross_group_retry: false,
      auto_groups: '',
      allow_user_quota_query: false,
    },
  });
  return { user, token };
}

async function configureRetry(times: number): Promise<void> {
  await database.main.option.upsert({
    where: { key: 'RetryTimes' },
    create: { key: 'RetryTimes', value: String(times) },
    update: { value: String(times) },
  });
}

async function waitForLog(requestId: string) {
  for (let attempt = 0; attempt < 300; attempt += 1) {
    const row = await database.main.log.findFirst({ where: { request_id: requestId, type: 2n } });
    if (row !== null) return row;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`consume log ${requestId} was not written`);
}

async function waitForRefund(quota: bigint, tokenQuota: bigint): Promise<void> {
  for (let attempt = 0; attempt < 300; attempt += 1) {
    const state = await accountState();
    if (state.user.quota === quota && state.token.remain_quota === tokenQuota) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('Gemini relay reservation was not refunded');
}

function logOther(row: { other: string }): Record<string, any> {
  return unmarshal(row.other) as Record<string, any>;
}

describe('the native Gemini relay', () => {
  beforeAll(async () => {
    directory = mkdtempSync(path.join(tmpdir(), 'new-api-gemini-e2e-'));
    const sqlitePath = path.join(directory, 'gemini.db');
    Object.assign(process.env, {
      SESSION_SECRET: 'gemini-e2e-secret',
      SQL_DSN: '',
      LOG_SQL_DSN: '',
      SQLITE_PATH: sqlitePath,
      REDIS_CONN_STRING: '',
      TRUSTED_PROXIES: '',
      NODE_TYPE: 'master',
    });
    execFileSync(process.execPath, [path.join(root, 'scripts', 'prisma-multi-dialect.mjs'), 'push', 'sqlite', 'main'], {
      cwd: root,
      env: { ...process.env, SQL_DSN: '', SQLITE_PATH: sqlitePath },
      stdio: 'pipe',
    });

    upstream = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = unmarshal(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      const pathname = decodeURIComponent(new URL(req.url ?? '/', upstreamOrigin).pathname);
      const model = pathname.match(/\/models\/([^:]+):/)?.[1] ?? '';
      upstreamRequests.push({ path: req.url ?? '', headers: req.headers, body });
      res.setHeader('x-request-id', 'gemini-local-request');

      if (model === 'gemini-hold-upstream' && upstreamGate !== null) {
        const gate = upstreamGate;
        gate.markEntered();
        await gate.wait;
      }
      if (model === 'gemini-retry-upstream' &&
        upstreamRequests.filter((entry) => entry.path.includes('/models/gemini-retry-upstream:')).length === 1) {
        res.writeHead(429, { 'content-type': 'application/json' });
        res.end(marshal({ error: { message: 'retry once' } }));
        return;
      }
      if (model === 'gemini-fail-upstream') {
        res.writeHead(429, { 'content-type': 'application/json' });
        res.end(marshal({ error: { message: `upstream rejected ${upstreamSecret}` } }));
        return;
      }
      if (model === 'gemini-invalid-json-upstream') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{not-json');
        return;
      }
      if (model === 'gemini-stream-upstream') {
        sendSse(res, [
          ': comment\n\n',
          sse({ candidates: [candidate([{ text: 'a' }])], usageMetadata: usage({
            promptTokenCount: 10,
            candidatesTokenCount: 1,
            totalTokenCount: 11,
            promptTokensDetails: [{ modality: ' text ', tokenCount: 6 }, { modality: 'AUDIO', tokenCount: 4 }],
            candidatesTokensDetails: [{ modality: 'TEXT', tokenCount: 1 }],
          }) }, 'event: update\nid: 1\n'),
          sse({ candidates: [candidate([], 'FINISH_REASON_UNSPECIFIED')], usageMetadata: usage({
            promptTokenCount: 0,
            candidatesTokenCount: 3,
            thoughtsTokenCount: 2,
            totalTokenCount: 15,
            cachedContentTokenCount: 2,
            promptTokensDetails: [{ modality: 'TEXT', tokenCount: 0 }, { modality: 'AUDIO', tokenCount: 0 }],
          }) }),
          sse({ candidates: [candidate([], 'STOP')], usageMetadata: usage({
            promptTokenCount: 0,
            candidatesTokenCount: 0,
            totalTokenCount: 0,
          }) }),
        ]);
        return;
      }
      if (model === 'gemini-stream-invalid-upstream') {
        sendSse(res, [sse({ candidates: [candidate([{ text: 'valid' }])], usageMetadata: usage() }), sse('{bad-json')]);
        return;
      }
      if (model === 'gemini-cut-upstream') {
        sendSse(res, [sse({ candidates: [candidate([{ text: 'cut' }])], usageMetadata: usage() })]);
        return;
      }
      if (model === 'gemini-abort-stream-upstream') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(sse({ candidates: [candidate([{ text: 'first' }])], usageMetadata: usage() }));
        if (upstreamGate !== null) {
          const gate = upstreamGate;
          res.once('close', gate.markCancelled);
          gate.markEntered();
          await Promise.race([gate.wait, gate.cancelled]);
          if (res.destroyed) return;
        }
        res.end(sse({ candidates: [candidate([], 'STOP')], usageMetadata: usage({ candidatesTokenCount: 4, totalTokenCount: 5 }) }));
        return;
      }
      if (model === 'gemini-embedding-upstream' || model === 'gemini-batch-upstream' || model === 'gemini-engine-upstream') {
        const tokens = model === 'gemini-batch-upstream' ? 5 : 12;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(marshal(model === 'gemini-batch-upstream'
          ? { embeddings: [{ values: [0.1, 0.2] }], usageMetadata: { promptTokenCount: tokens } }
          : { embedding: { values: [0.1, 0.2] }, usageMetadata: { promptTokenCount: tokens, promptTokenDetails: [{ modality: 'TEXT', tokenCount: tokens }] } }));
        return;
      }

      let payload: Record<string, unknown>;
      if (model === 'gemini-block-upstream') {
        payload = { candidates: [], promptFeedback: { blockReason: 'SAFETY' }, usageMetadata: usage({ candidatesTokenCount: 0, totalTokenCount: 1 }) };
      } else if (model === 'gemini-authoritative-upstream') {
        payload = {
          candidates: [candidate([{ text: 'authoritative' }], 'STOP')],
          usageMetadata: usage({
            billing_usage: {
              source: 'gemini_chat',
              semantic: 'gemini',
              gemini_usage_metadata: usage({
                promptTokenCount: 10,
                toolUsePromptTokenCount: 2,
                candidatesTokenCount: 3,
                thoughtsTokenCount: 4,
                totalTokenCount: 19,
                cachedContentTokenCount: 5,
              }),
            },
          }),
        };
      } else if (model === 'gemini-usage-upstream') {
        payload = {
          modelVersion: 'gemini-usage-upstream-001',
          candidates: [candidate([{ text: 'ok' }], 'STOP')],
          usageMetadata: usage({
            promptTokenCount: 10,
            toolUsePromptTokenCount: 2,
            candidatesTokenCount: 3,
            thoughtsTokenCount: 4,
            totalTokenCount: 19,
            cachedContentTokenCount: 5,
            promptTokensDetails: [{ modality: 'TEXT', tokenCount: 7 }, { modality: 'IMAGE', tokenCount: 3 }],
            toolUsePromptTokensDetails: [{ modality: 'AUDIO', tokenCount: 2 }],
            candidatesTokensDetails: [{ modality: 'TEXT', tokenCount: 1 }, { modality: 'IMAGE', tokenCount: 2 }],
          }),
        };
      } else if (model === 'gemini-inconsistent-total-upstream') {
        payload = { candidates: [candidate([{ text: 'derived' }], 'STOP')], usageMetadata: usage({ promptTokenCount: 10, candidatesTokenCount: 0, totalTokenCount: 15 }) };
      } else if (model === 'gemini-negative-upstream') {
        payload = { candidates: [candidate([], 'STOP')], usageMetadata: usage({ promptTokenCount: -5, candidatesTokenCount: 4, totalTokenCount: 4, cachedContentTokenCount: 4 }) };
      } else if (model === 'gemini-overflow-upstream') {
        payload = { candidates: [candidate([], 'STOP')], usageMetadata: usage({ promptTokenCount: 0, candidatesTokenCount: MAX_QUOTA + 10, totalTokenCount: 0 }) };
      } else if (model === 'gemini-image-fallback-upstream') {
        payload = { candidates: [candidate([{ inlineData: { mimeType: 'image/png', data: 'AAAA' } }], 'STOP')], usageMetadata: usage({ promptTokenCount: 0, candidatesTokenCount: 0, totalTokenCount: 0 }) };
      } else if (model === 'gemini-tools-upstream') {
        payload = {
          candidates: [candidate([
            { functionCall: { name: 'lookup_customer', args: { q: 'x' } } },
            { functionCall: { name: 'lookup_customer', args: { q: 'y' } } },
            { functionCall: { name: 'lookup_customer', args: {}, willContinue: true } },
            { functionCall: { name: 'web_fetch', args: {} } },
            { functionCall: { name: 'code_execution', args: {} } },
            { functionCall: { name: 'tool_search', args: {} } },
            { functionCall: { name: 'google_search', args: {} } },
            { functionCall: { name: 'free_fn', args: {} } },
          ], 'STOP', { webSearchQueries: [' a ', 'a', '', ' b '], imageSearchQueries: ['b'] })],
          usageMetadata: usage({ promptTokenCount: 4, candidatesTokenCount: 2, totalTokenCount: 6 }),
        };
      } else if (model === 'gemini-fallback-upstream') {
        payload = { candidates: [candidate([{ text: 'hello' }], 'STOP')] };
      } else {
        payload = { candidates: [candidate([{ text: 'ok' }], 'STOP')], usageMetadata: usage() };
      }
      const raw = JSON.stringify(payload);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(raw);
    });
    upstreamOrigin = await listen(upstream);

    const { app: nestApp, expressApp } = await createApp(loadEnv());
    app = nestApp;
    database = app.get(DatabaseService);
    gateway = createServer(expressApp as never);
    origin = await listen(gateway);

    const user = await database.main.user.create({ data: { ...emptyUser, quota: initialQuota } });
    userId = user.id;
    const token = await database.main.token.create({
      data: {
        user_id: userId,
        key: relayKey,
        status: 1,
        name: 'gemini-relay',
        created_time: 1n,
        accessed_time: 1n,
        expired_time: -1n,
        remain_quota: initialQuota,
        unlimited_quota: false,
        model_limits_enabled: false,
        model_limits: '',
        group: 'default',
        cross_group_retry: false,
        auto_groups: '',
        allow_user_quota_query: false,
      },
    });
    tokenId = token.id;
    const channel = await database.main.channel.create({
      data: {
        type: 24,
        key: upstreamSecret,
        name: 'gemini-upstream',
        created_time: 1n,
        test_time: 0n,
        response_time: 0,
        base_url: upstreamOrigin,
        balance: 0,
        balance_updated_time: 0n,
        other: '{}',
        models: '',
        other_info: '',
        channel_info: {},
        model_mapping: modelMapping,
        setting: '{}',
        settings: '{}',
        header_override: '{}',
      },
    });
    channelId = channel.id;
    await database.main.ability.createMany({
      data: models.map((model) => ({ group: 'default', model, channel_id: channelId, enabled: true })),
    });
    await database.main.option.createMany({
      data: [
        { key: 'ModelRatio', value: marshal(Object.fromEntries(models.map((model) => [model, 2]))) },
        { key: 'CompletionRatio', value: marshal(Object.fromEntries(models.map((model) => [model, 3]))) },
        { key: 'CacheRatio', value: marshal(Object.fromEntries(models.map((model) => [model, 0.5]))) },
        { key: 'CreateCacheRatio', value: marshal(Object.fromEntries(models.map((model) => [model, 1.25]))) },
        { key: 'gemini', value: marshal(defaultGeminiSettings) },
      ],
    });
  }, 120_000);

  afterAll(async () => {
    gateway?.closeAllConnections();
    upstream?.closeAllConnections();
    if (gateway) await new Promise<void>((resolve) => gateway.close(() => resolve()));
    if (upstream) await new Promise<void>((resolve) => upstream.close(() => resolve()));
    await app?.close();
    if (directory !== '') rmSync(directory, { recursive: true, force: true });
    process.env = { ...originalEnv };
  });

  afterEach(async () => {
    if (database === undefined) return;
    upstreamRequests.length = 0;
    upstreamGate = null;
    await database.main.option.deleteMany({ where: { key: { in: ['RetryTimes', 'AutomaticRetryStatusCodes'] } } });
    await database.main.channel.update({
      where: { id: channelId },
      data: { model_mapping: modelMapping, setting: '{}', settings: '{}', header_override: '{}' },
    });
    await database.main.option.upsert({
      where: { key: 'gemini' },
      create: { key: 'gemini', value: marshal(defaultGeminiSettings) },
      update: { value: marshal(defaultGeminiSettings) },
    });
    await database.main.option.upsert({
      where: { key: TOOL_PRICE_OPTION_KEY },
      create: { key: TOOL_PRICE_OPTION_KEY, value: '{}' },
      update: { value: '{}' },
    });
    await database.main.option.upsert({
      where: { key: 'billing_setting.billing_mode' },
      create: { key: 'billing_setting.billing_mode', value: '{}' },
      update: { value: '{}' },
    });
  });

  it('answers countTokens as an unmatched route and leaves predictLongRunning to the relay', async () => {
    // `router/relay-router.go:194-201`: `:countTokens` is refused before auth.
    const countTokens = await fetch(`${origin}/v1beta/models/gemini-missing:countTokens`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: marshal({ contents: [] }),
    });
    expect(countTokens.status).toBe(404);
    expect(unmarshal(await countTokens.text())).toMatchObject({ error: { code: '' } });

    // `router/relay-router.go:203-208`: `:predictLongRunning` is offered to a
    // plugin route and otherwise "stays with the relay", so with no plugin and no
    // token it reaches TokenAuth and is rejected like any other Gemini call.
    const predict = await fetch(`${origin}/v1beta/models/gemini-missing:predictLongRunning`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: marshal({}),
    });
    expect(predict.status).toBe(401);
    expect(unmarshal(await predict.text())).toMatchObject({
      error: { code: 'invalid_api_key', message: 'Invalid token' },
    });
    expect(upstreamRequests).toHaveLength(0);
  });

  it('authenticates native paths and rejects invalid requests before billing or upstream', async () => {
    const before = await accountState();
    const unauthorized = await postGeminiBody({ contents: [{ parts: [{ text: 'hi' }] }] }, 'sk-missing');
    expect(unauthorized.response.status).toBe(401);
    expect(unmarshal(unauthorized.body)).toMatchObject({ error: { code: 'invalid_api_key', message: 'Invalid token' } });

    for (const value of [
      {},
      { contents: [] },
      { contents: null },
      { contents: [{ parts: [{ text: 'hi' }] }], generationConfig: { max_output_tokens: -1 } },
      { contents: [{ parts: [{ text: 'hi' }] }], generationConfig: { maxOutputTokens: 1.5 } },
      { contents: [{ parts: [{ text: 'hi' }] }], generationConfig: { maxOutputTokens: 1_073_741_824 } },
      { contents: [{ parts: [{ text: 'hi' }] }], generationConfig: { maxOutputTokens: '1' } },
    ]) {
      const result = await postGeminiBody(value);
      expect(result.response.status).toBe(400);
      expect(unmarshal(result.body)).toMatchObject({
        error: {
          code: 'invalid_request',
          message: result.body.includes('maxOutputTokens') ? 'maxOutputTokens is invalid' : 'contents is required',
        },
      });
    }
    const missing = await postGemini('gemini-missing');
    expect(missing.response.status).toBe(503);
    expect(unmarshal(missing.body)).toMatchObject({ error: { code: 'model_not_found' } });
    expect(upstreamRequests).toHaveLength(0);
    expect(await accountState()).toEqual(before);
  });

  it('maps only the URL model, applies version and header overrides, and preserves typed zero values', async () => {
    await database.main.channel.update({
      where: { id: channelId },
      data: {
        setting: marshal({ system_prompt: 'configured', system_prompt_override: true }),
        header_override: marshal({
          'x-goog-api-key': '{api_key}-override',
          'x-extra': '{client_header:x-client}',
          host: 'forbidden.example',
        }),
      },
    });
    await database.main.option.update({
      where: { key: 'gemini' },
      data: { value: marshal({ ...defaultGeminiSettings, version_settings: { default: 'v1beta', 'gemini-test-upstream': 'v1' } }) },
    });
    const result = await postGemini('gemini-test', {
      model: 'gemini-usage',
      contents: [{ role: '', parts: [
        { text: 'hello' },
        { fileData: { fileUri: 'https://www.youtube.com/watch?v=abc' } },
      ] }],
      system_instruction: { parts: [{ text: 'existing' }, { text: '' }] },
      generationConfig: {
        max_output_tokens: 0,
        temperature: 0,
        response_logprobs: false,
        thinking_config: { include_thoughts: false, thinking_budget: 0 },
      },
      unknown_top_level: 'dropped',
    }, 'generateContent', relayKey, '', 'v1beta', { accept: 'application/json', 'x-client': 'client-value' });
    expect(result.response.status).toBe(200);
    expect(upstreamRequests).toHaveLength(1);
    const captured = upstreamRequests[0];
    expect(new URL(captured.path, upstreamOrigin).pathname).toBe('/v1/models/gemini-test-upstream:generateContent');
    expect(captured.headers['x-goog-api-key']).toBe(`${upstreamSecret}-override`);
    expect(captured.headers['x-extra']).toBe('client-value');
    expect(captured.headers['content-type']).toBe('application/json');
    expect(captured.headers.accept).toBe('application/json');
    expect(captured.headers.host).not.toBe('forbidden.example');
    expect(captured.body).not.toHaveProperty('model');
    expect(captured.body).not.toHaveProperty('unknown_top_level');
    expect(captured.body).toMatchObject({
      contents: [{ role: 'user', parts: [
        { text: 'hello' },
        { fileData: { mimeType: 'video/webm', fileUri: 'https://www.youtube.com/watch?v=abc' } },
      ] }],
      systemInstruction: { parts: [{ text: 'configured\nexisting' }, {}] },
      generationConfig: {
        maxOutputTokens: 0,
        temperature: 0,
        responseLogprobs: false,
        thinkingConfig: { includeThoughts: false, thinkingBudget: 0 },
      },
    });
  });

  it('uses the v1 default for gemini-1.0-pro and accepts query-key engine embeddings', async () => {
    const chat = await postGemini('gemini-1.0-pro', {}, 'generateContent', relayKey, '?key=' + relayKey);
    expect(chat.response.status).toBe(200);
    expect(new URL(upstreamRequests[0].path, upstreamOrigin).pathname).toBe('/v1/models/gemini-1.0-pro:generateContent');
    expect(upstreamRequests[0].headers['x-goog-api-key']).toBe(upstreamSecret);

    const engine = await postEngineEmbeddings('gemini-engine', {
      model: 'models/ignored',
      content: { role: 'user', parts: [{ text: 'embed me' }] },
    }, relayKey, '?key=' + relayKey);
    expect(engine.response.status).toBe(200);
    const captured = upstreamRequests[1];
    expect(new URL(captured.path, upstreamOrigin).pathname).toBe('/v1beta/models/gemini-engine-upstream:embedContent');
    expect(captured.body.model).toBe('models/gemini-engine-upstream');
    const row = await waitForLog(engine.requestId);
    expect(row).toMatchObject({ quota: 24n, prompt_tokens: 12n, completion_tokens: 0n, is_stream: false });
  });

  it('merges, inserts, removes, and bypasses native system instructions', async () => {
    await database.main.channel.update({
      where: { id: channelId },
      data: { setting: marshal({ system_prompt: 'configured', system_prompt_override: true }) },
    });
    const cases: Array<[Record<string, unknown>, unknown]> = [
      [{}, { parts: [{ text: 'configured' }] }],
      [{ systemInstruction: {} }, { parts: [{ text: 'configured' }] }],
      [{ systemInstruction: { parts: [{ inlineData: { mimeType: 'image/png', data: 'AA' } }] } }, { parts: [{ text: 'configured' }, { inlineData: { mimeType: 'image/png', data: 'AA' } }] }],
      [{ systemInstruction: { parts: [{ text: '' }] } }, { parts: [{ text: 'configured' }, {}] }],
    ];
    for (const [fields, expected] of cases) {
      const result = await postGemini('gemini-test', fields);
      expect(result.response.status).toBe(200);
      expect(upstreamRequests.at(-1)?.body.systemInstruction).toEqual(expected);
    }

    await database.main.channel.update({
      where: { id: channelId },
      data: { setting: marshal({ system_prompt: 'configured', system_prompt_override: false }) },
    });
    const preserved = await postGemini('gemini-test', { systemInstruction: { parts: [{ text: 'original' }] } });
    expect(preserved.response.status).toBe(200);
    expect(upstreamRequests.at(-1)?.body.systemInstruction).toEqual({ parts: [{ text: 'original' }] });

    const removed = await postGemini('gemini-test', {
      systemInstruction: { parts: [{ inlineData: { mimeType: 'image/png', data: 'AA' } }] },
    });
    expect(removed.response.status).toBe(200);
    expect(upstreamRequests.at(-1)?.body).not.toHaveProperty('systemInstruction');

    await database.main.channel.update({
      where: { id: channelId },
      data: { setting: marshal({ pass_through_body_enabled: true, system_prompt: 'ignored', system_prompt_override: true }) },
    });
    const raw = {
      model: 'body-model-is-preserved',
      contents: [{ role: '', parts: [{ text: 'raw' }] }],
      systemInstruction: { parts: [{ text: '' }] },
      generationConfig: { maxOutputTokens: 0, temperature: 0 },
      unknown_top_level: 'preserved',
    };
    const passed = await postGemini('gemini-test', raw);
    expect(passed.response.status).toBe(200);
    expect(upstreamRequests.at(-1)?.body).toEqual(raw);
  });

  it('preserves nil versus empty required slices on the native wire', async () => {
    const absent = await postGemini('gemini-test', { contents: [{}] });
    expect(absent.response.status).toBe(200);
    expect(upstreamRequests.at(-1)?.body).toMatchObject({ contents: [{ parts: null }] });

    const empty = await postGemini('gemini-test', { contents: [{ parts: [] }] });
    expect(empty.response.status).toBe(200);
    expect(upstreamRequests.at(-1)?.body).toMatchObject({ contents: [{ parts: [] }] });

    const batch = await postGemini('gemini-batch', { requests: [{}] }, 'batchEmbedContents');
    expect(batch.response.status).toBe(200);
    expect(upstreamRequests.at(-1)?.body).toEqual({ requests: [{ model: 'models/gemini-batch-upstream', content: { parts: null } }] });
  });

  it('converts Gemini usage modalities and settles cached, reasoning, and image tokens', async () => {
    const before = await accountState();
    const result = await postGemini('gemini-usage');
    expect(result.response.status).toBe(200);
    expect(unmarshal(result.body)).toMatchObject({
      modelVersion: 'gemini-usage-upstream-001',
      candidates: [{ content: { parts: [{ text: 'ok' }] } }],
      usageMetadata: { promptTokenCount: 10, toolUsePromptTokenCount: 2, totalTokenCount: 19 },
    });
    const after = await accountState();
    expect(before.user.quota - after.user.quota).toBe(61n);
    expect(before.token.remain_quota - after.token.remain_quota).toBe(61n);
    const row = await waitForLog(result.requestId);
    expect(row).toMatchObject({
      quota: 61n,
      prompt_tokens: 12n,
      completion_tokens: 7n,
      is_stream: false,
      upstream_request_id: 'gemini-local-request',
    });
    expect(logOther(row)).toMatchObject({ cache_tokens: 5, is_model_mapped: true, upstream_model_name: 'gemini-usage-upstream' });
  });

  it('uses decoded provider-native billing metadata instead of misleading outer usage', async () => {
    const before = await accountState();
    const result = await postGemini('gemini-authoritative');
    expect(result.response.status).toBe(200);
    const after = await accountState();
    expect(before.user.quota - after.user.quota).toBe(61n);
    const row = await waitForLog(result.requestId);
    expect(row).toMatchObject({ quota: 61n, prompt_tokens: 12n, completion_tokens: 7n });
  });

  it('derives missing totals and completion counts without discarding provider counts', async () => {
    const inconsistent = await postGemini('gemini-inconsistent-total');
    expect(inconsistent.response.status).toBe(200);
    const inconsistentRow = await waitForLog(inconsistent.requestId);
    expect(inconsistentRow).toMatchObject({ prompt_tokens: 10n, completion_tokens: 5n });

    const image = await postGemini('gemini-image-fallback');
    expect(image.response.status).toBe(200);
    const imageRow = await waitForLog(image.requestId);
    expect(imageRow.completion_tokens).toBe(1400n);
    expect(imageRow.quota).toBeGreaterThan(0n);
  });

  it('falls back to original-model prompt estimation and mapped-model completion estimation', async () => {
    const result = await postGemini('gemini-fallback');
    expect(result.response.status).toBe(200);
    const row = await waitForLog(result.requestId);
    expect(row.prompt_tokens).toBe(BigInt(count('gemini-fallback', 'hi')));
    expect(row.completion_tokens).toBe(BigInt(count('gemini-fallback-upstream', 'hello')));
    expect(row.quota).toBeGreaterThan(0n);
  });

  it('clamps invalid usage and records saturation without changing raw upstream JSON', async () => {
    const negative = await postGemini('gemini-negative');
    expect(negative.response.status).toBe(200);
    expect(unmarshal(negative.body)).toMatchObject({ usageMetadata: { promptTokenCount: -5 } });
    const negativeRow = await waitForLog(negative.requestId);
    expect(negativeRow.prompt_tokens).toBe(0n);
    expect(logOther(negativeRow).admin_info.quota_saturation).toMatchObject({
      op: 'GeminiUsageMetadata.promptTokenCount',
      kind: 'underflow',
    });

    const overflow = await postGemini('gemini-overflow');
    expect(overflow.response.status).toBe(200);
    const overflowRow = await waitForLog(overflow.requestId);
    expect(overflowRow.quota).toBe(BigInt(MAX_QUOTA));
    expect(logOther(overflowRow).admin_info.quota_saturation).toMatchObject({ kind: 'overflow', clamped: MAX_QUOTA });
  });

  it('records business rejections without turning them into transport failures', async () => {
    const result = await postGemini('gemini-block');
    expect(result.response.status).toBe(200);
    expect(unmarshal(result.body)).toMatchObject({ candidates: [], promptFeedback: { blockReason: 'SAFETY' } });
    const row = await waitForLog(result.requestId);
    expect(row).toMatchObject({ quota: 2n, prompt_tokens: 1n, completion_tokens: 0n });
    expect(logOther(row).admin_info.reject_reason).toBe('gemini_block_reason=SAFETY');
  });

  it('redacts upstream failures and malformed JSON and refunds the reservation', async () => {
    const before = await accountState();
    const logCount = await database.main.log.count({ where: { type: 2n } });
    const failed = await postGemini('gemini-fail');
    expect(failed.response.status).toBe(429);
    expect(failed.body).toContain('[REDACTED]');
    expect(failed.body).not.toContain(upstreamSecret);
    await waitForRefund(before.user.quota, before.token.remain_quota);

    await configureRetry(2);
    const invalid = await postGemini('gemini-invalid-json');
    expect(invalid.response.status).toBe(502);
    expect(unmarshal(invalid.body)).toMatchObject({ error: { message: 'Invalid upstream JSON response', code: 'bad_response_body' } });
    expect(upstreamRequests.filter((entry) => entry.path.includes('/models/gemini-invalid-json-upstream:'))).toHaveLength(1);
    await waitForRefund(before.user.quota, before.token.remain_quota);
    expect(await database.main.log.count({ where: { type: 2n } })).toBe(logCount);
  });

  it('retries a failed attempt and settles only the successful reservation', async () => {
    await configureRetry(1);
    const before = await accountState();
    const result = await postGemini('gemini-retry');
    expect(result.response.status).toBe(200);
    expect(upstreamRequests).toHaveLength(2);
    const row = await waitForLog(result.requestId);
    expect(row).toMatchObject({ quota: 8n, prompt_tokens: 1n, completion_tokens: 1n });
    const after = await accountState();
    expect(before.user.quota - after.user.quota).toBe(8n);
    expect(before.token.remain_quota - after.token.remain_quota).toBe(8n);
    expect(after.user.request_count - before.user.request_count).toBe(1);
    expect(await database.main.log.count({ where: { request_id: result.requestId, type: 2n } })).toBe(1);
  });

  it('stops at the retry budget and refunds every failed attempt', async () => {
    await configureRetry(2);
    const before = await accountState();
    const result = await postGemini('gemini-fail');
    expect(result.response.status).toBe(429);
    expect(upstreamRequests).toHaveLength(3);
    const after = await accountState();
    expect(after.user.quota).toBe(before.user.quota);
    expect(after.user.used_quota).toBe(before.user.used_quota);
    expect(after.token.remain_quota).toBe(before.token.remain_quota);
    expect(after.token.used_quota).toBe(before.token.used_quota);
    expect(await database.main.log.count({ where: { request_id: result.requestId, type: 2n } })).toBe(0);
  });

  it('does not retry an administrator-pinned channel', async () => {
    const identity = await createIdentity('gemini-pinned-retry', 'skgeminipinnedretry');
    await database.main.user.update({ where: { id: identity.user.id }, data: { role: 10 } });
    await configureRetry(2);
    const before = await accountState(identity.user.id, identity.token.id);
    const result = await postGemini('gemini-retry', {}, 'generateContent', `${identity.token.key}-${channelId}`);
    expect(result.response.status).toBe(429);
    expect(upstreamRequests).toHaveLength(1);
    const after = await accountState(identity.user.id, identity.token.id);
    expect(after.user.quota).toBe(before.user.quota);
    expect(after.token.remain_quota).toBe(before.token.remain_quota);
  });

  it('normalizes native SSE and merges cumulative nonzero usage across frames', async () => {
    const result = await postGemini('gemini-stream', {}, 'streamGenerateContent');
    expect(result.response.status).toBe(200);
    expect(result.response.headers.get('content-type')).toContain('text/event-stream');
    expect(result.body).not.toContain('event:');
    expect(result.body).not.toContain('id:');
    expect(result.body).not.toContain(': comment');
    const frames = result.body.split('\n\n').filter((frame) => frame !== '');
    expect(frames).toHaveLength(3);
    expect(frames.every((frame) => frame.startsWith('data: '))).toBe(true);
    const row = await waitForLog(result.requestId);
    expect(row).toMatchObject({ quota: 48n, prompt_tokens: 10n, completion_tokens: 5n, is_stream: true });
    expect(logOther(row)).toMatchObject({ cache_tokens: 2 });
  });

  it('settles valid stream frames after invalid JSON without retrying and permits premature EOF like Go', async () => {
    await configureRetry(2);
    const invalid = await postGemini('gemini-stream-invalid', {}, 'streamGenerateContent');
    expect(invalid.response.status).toBe(200);
    expect(invalid.body).toContain('data: ');
    expect(invalid.body).not.toContain('bad-json');
    expect(upstreamRequests.filter((entry) => entry.path.includes('/models/gemini-stream-invalid-upstream:'))).toHaveLength(1);
    const invalidRow = await waitForLog(invalid.requestId);
    expect(invalidRow).toMatchObject({ prompt_tokens: 1n, completion_tokens: 1n, is_stream: true });

    const cut = await postGemini('gemini-cut', {}, 'streamGenerateContent');
    expect(cut.response.status).toBe(200);
    const cutRow = await waitForLog(cut.requestId);
    expect(cutRow).toMatchObject({ prompt_tokens: 1n, completion_tokens: 1n, is_stream: true });
  });

  it('settles observed usage when the client aborts a started stream', async () => {
    upstreamGate = createGate();
    const controller = new AbortController();
    const response = await fetch(`${origin}/v1beta/models/gemini-abort-stream:streamGenerateContent`, {
      method: 'POST',
      headers: { 'x-goog-api-key': relayKey, 'content-type': 'application/json' },
      body: marshal({ contents: [{ parts: [{ text: 'hi' }] }] }),
      signal: controller.signal,
    });
    const requestId = response.headers.get('x-oneapi-request-id') ?? '';
    const reader = response.body!.getReader();
    const first = await reader.read();
    await upstreamGate.entered;
    controller.abort();
    await upstreamGate.cancelled;
    upstreamGate.release();
    expect(Buffer.from(first.value ?? []).toString()).toContain('data: ');
    const row = await waitForLog(requestId);
    expect(row).toMatchObject({ prompt_tokens: 1n, completion_tokens: 1n, is_stream: true });
  });

  it('refunds when the client aborts before upstream response headers', async () => {
    const before = await accountState();
    upstreamGate = createGate();
    const controller = new AbortController();
    const pending = fetch(`${origin}/v1beta/models/gemini-hold:generateContent`, {
      method: 'POST',
      headers: { 'x-goog-api-key': relayKey, 'content-type': 'application/json' },
      body: marshal({ contents: [{ parts: [{ text: 'hi' }] }] }),
      signal: controller.signal,
    });
    await upstreamGate.entered;
    controller.abort();
    await expect(pending).rejects.toThrow();
    upstreamGate.release();
    await waitForRefund(before.user.quota, before.token.remain_quota);
  });

  it('counts grounded searches and priced custom functions while excluding reserved and free tools', async () => {
    await database.main.option.upsert({
      where: { key: TOOL_PRICE_OPTION_KEY },
      create: { key: TOOL_PRICE_OPTION_KEY, value: marshal({ lookup_customer: 1.25, google_search_grounded_prompt: 2, web_fetch: 99, free_fn: 0 }) },
      update: { value: marshal({ lookup_customer: 1.25, google_search_grounded_prompt: 2, web_fetch: 99, free_fn: 0 }) },
    });
    const result = await postGemini('gemini-tools');
    expect(result.response.status).toBe(200);
    const row = await waitForLog(result.requestId);
    expect(row).toMatchObject({ prompt_tokens: 4n, completion_tokens: 2n, quota: 16_270n });
    expect(logOther(row).tool_surcharges).toEqual([
      { name: 'google_search', count: 2, price: 14 },
      { name: 'google_search_grounded_prompt', count: 1, price: 2 },
      { name: 'lookup_customer', count: 2, price: 1.25 },
    ]);
  });

  it('settles single and batch embeddings from native usage and maps every batch model', async () => {
    const single = await postGemini('gemini-embedding', {
      model: 'models/ignored',
      content: { parts: [{ text: 'single' }] },
    }, 'embedContent');
    expect(single.response.status).toBe(200);
    expect(upstreamRequests[0].body).toMatchObject({ model: 'models/gemini-embedding-upstream', content: { parts: [{ text: 'single' }] } });
    const singleRow = await waitForLog(single.requestId);
    expect(singleRow).toMatchObject({ prompt_tokens: 12n, completion_tokens: 0n, quota: 24n });

    const batch = await postGemini('gemini-batch', {
      requests: [
        { model: 'models/first', content: { parts: [{ text: 'one' }] } },
        { model: 'models/second', content: { parts: [{ text: 'two' }] } },
      ],
    }, 'batchEmbedContents');
    expect(batch.response.status).toBe(200);
    expect(upstreamRequests[1].body).toEqual({
      requests: [
        { model: 'models/gemini-batch-upstream', content: { parts: [{ text: 'one' }] } },
        { model: 'models/gemini-batch-upstream', content: { parts: [{ text: 'two' }] } },
      ],
    });
    const batchRow = await waitForLog(batch.requestId);
    expect(batchRow).toMatchObject({ prompt_tokens: 5n, completion_tokens: 0n, quota: 10n });
  });
});
