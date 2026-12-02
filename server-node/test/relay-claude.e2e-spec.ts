import { INestApplication } from '@nestjs/common';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, request as httpRequest, type Server, type ServerResponse } from 'node:http';
import { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterAll, afterEach, beforeAll, describe, expect, it } from '@jest/globals';
import { Client } from 'pg';

import { createApp } from '../src/app';
import { MAX_QUOTA } from '../src/common/quota-math';
import { marshal, unmarshal } from '../src/common/json';
import { loadEnv } from '../src/config/env';
import { DatabaseService } from '../src/db/database';
import { count } from '../src/tokenkit/tokenizer';

const root = path.resolve(__dirname, '..');
const originalEnv = { ...process.env };
const pgAdminDsn = process.env.TEST_PG_ADMIN_DSN ?? '';
const pgDatabase = `na_claude_relay_${process.pid}_${randomUUID().slice(0, 8)}`;
const upstreamSecret = 'claude-upstream-secret';
const compatibleSecrets = {
  deepseek: 'claude-deepseek-secret',
  moonshot: 'claude-moonshot-secret',
  newapi: 'claude-newapi-secret',
  sub2api: 'claude-sub2api-secret',
  ali: 'claude-ali-secret',
};
const relayKey = 'skclaudee2e';
const initialQuota = 1_000_000_000_000n;
const models = [
  'claude-test',
  'claude-zero',
  'claude-cache',
  'claude-cache-only',
  'claude-stream',
  'claude-large-stream',
  'claude-cut',
  'claude-fallback',
  'claude-negative',
  'claude-overflow',
  'claude-authoritative',
  'claude-tiered',
  'claude-fail',
  'claude-retry',
  'claude-invalid-json',
  'claude-hold',
  'claude-abort-stream',
];
const upstreamModels = Object.fromEntries(models.map((model) => [model, `${model}-upstream`]));
const modelMapping = marshal(upstreamModels);
const compatibleModelMapping = {
  'claude-deepseek': 'deepseek-chat-upstream',
  'claude-moonshot': 'kimi-k2.6',
  'claude-moonshot-stream': 'kimi-k2.6-stream',
  'claude-newapi': 'newapi-chat-upstream',
  'claude-sub2api': 'sub2api-chat-upstream',
  'claude-deepseek-stream': 'deepseek-stream-upstream',
  'claude-deepseek-fail': 'deepseek-fail-upstream',
  'claude-ali-native': 'qwen3-max',
  'claude-ali-native-stream': 'qwen3-max-stream',
  'claude-ali-converted': 'custom-chat-upstream',
  'claude-ali-converted-stream': 'custom-chat-stream-upstream',
};
const aliModelMapping = {
  'claude-ali-native': 'qwen3-max',
  'claude-ali-native-stream': 'qwen3-max-stream',
  'claude-ali-converted': 'custom-chat-upstream',
  'claude-ali-converted-stream': 'custom-chat-stream-upstream',
};
const pricedModels = [...models, ...Object.keys(compatibleModelMapping)];

interface CapturedRequest {
  path: string;
  headers: Record<string, string | string[] | undefined>;
  body: Record<string, unknown>;
}

interface Gate {
  entered: Promise<void>;
  wait: Promise<void>;
  markEntered: () => void;
  release: () => void;
}

let directory = '';
let app: INestApplication;
let gateway: Server;
let upstream: Server;
let origin = '';
let upstreamOrigin = '';
let database: DatabaseService;
let pgAdmin: Client | null = null;
let userId = 0;
let tokenId = 0;
let channelId = 0;
let aliChannelId = 0;
let compatibleChannelIds: Record<'deepseek' | 'moonshot' | 'newapi' | 'sub2api', number> = {
  deepseek: 0,
  moonshot: 0,
  newapi: 0,
  sub2api: 0,
};
let upstreamGate: Gate | null = null;
const upstreamRequests: CapturedRequest[] = [];

const emptyUser = {
  username: 'claude-relay-user',
  password: 'x',
  display_name: '',
  email: '',
  github_id: '',
  discord_id: '',
  oidc_id: '',
  wechat_id: '',
  telegram_id: '',
  aff_code: 'claude-relay-aff',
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

function postgresDsn(): string {
  const url = new URL(pgAdminDsn);
  url.pathname = `/${pgDatabase}`;
  return url.toString();
}

function createGate(): Gate {
  let markEntered = (): void => {};
  let release = (): void => {};
  const entered = new Promise<void>((resolve) => { markEntered = resolve; });
  const wait = new Promise<void>((resolve) => { release = resolve; });
  return { entered, wait, markEntered, release: release };
}

function cacheUsage(inputTokens = 10, outputTokens = 7, cacheReadInputTokens = 4) {
  return {
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    cache_read_input_tokens: cacheReadInputTokens,
    cache_creation_input_tokens: 6,
    cache_creation: {
      ephemeral_5m_input_tokens: 5,
      ephemeral_1h_input_tokens: 1,
    },
  };
}

function sse(type: string, payload: Record<string, unknown>): string {
  return `event: ${type}\ndata: ${marshal(payload)}\n\n`;
}

function sendSse(res: ServerResponse, events: string[]): void {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.write(events.join(''));
  res.end();
}

async function postClaude(
  model: string,
  fields: Record<string, unknown> = {},
  key = relayKey,
  query = '',
) {
  const response = await fetch(`${origin}/v1/messages${query}`, {
    method: 'POST',
    headers: { 'x-api-key': key, 'content-type': 'application/json' },
    body: marshal({ model, messages: [{ role: 'user', content: 'hi' }], max_tokens: 32, ...fields }),
  });
  const body = await response.text();
  return { response, body, requestId: response.headers.get('x-oneapi-request-id') ?? '' };
}

async function postClaudeBody(value: unknown, key = relayKey) {
  const response = await fetch(`${origin}/v1/messages`, {
    method: 'POST',
    headers: { 'x-api-key': key, 'content-type': 'application/json' },
    body: marshal(value),
  });
  return { response, body: await response.text() };
}

function postClaudeWithRepeatedBeta(value: unknown): Promise<{ status: number; body: string; requestId: string }> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(`${origin}/v1/messages?beta=true`, {
      method: 'POST',
      headers: {
        'x-api-key': relayKey,
        'content-type': 'application/json',
        'anthropic-version': '2024-10-22',
        'anthropic-beta': ['client-a', 'client-b'],
      },
    }, (response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('end', () => resolve({
        status: response.statusCode ?? 0,
        body: Buffer.concat(chunks).toString('utf8'),
        requestId: String(response.headers['x-oneapi-request-id'] ?? ''),
      }));
    });
    request.on('error', reject);
    request.end(marshal(value));
  });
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

async function configureRateLimit(totalCount: number, successCount: number): Promise<void> {
  const values = {
    ModelRequestRateLimitEnabled: 'true',
    ModelRequestRateLimitDurationMinutes: '1',
    ModelRequestRateLimitCount: String(totalCount),
    ModelRequestRateLimitSuccessCount: String(successCount),
    ModelRequestRateLimitGroup: '{}',
  };
  for (const [key, value] of Object.entries(values)) {
    await database.main.option.upsert({ where: { key }, create: { key, value }, update: { value } });
  }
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

async function waitForRefund(id: number, keyId: number, quota: bigint, tokenQuota: bigint): Promise<void> {
  for (let attempt = 0; attempt < 300; attempt += 1) {
    const state = await accountState(id, keyId);
    if (state.user.quota === quota && state.token.remain_quota === tokenQuota) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('relay reservation was not refunded');
}

function logOther(row: { other: string }): Record<string, any> {
  return unmarshal(row.other) as Record<string, any>;
}

describe('the native Claude relay', () => {
  beforeAll(async () => {
    directory = mkdtempSync(path.join(tmpdir(), 'new-api-claude-e2e-'));
    const sqlitePath = path.join(directory, 'claude.db');
    let dialect = 'sqlite';
    let sqlDsn = '';
    if (pgAdminDsn !== '') {
      dialect = 'postgres';
      pgAdmin = new Client({ connectionString: pgAdminDsn });
      await pgAdmin.connect();
      await pgAdmin.query(`CREATE DATABASE ${JSON.stringify(pgDatabase)}`);
      sqlDsn = postgresDsn();
    }
    Object.assign(process.env, {
      SESSION_SECRET: 'claude-e2e-secret',
      SQL_DSN: sqlDsn,
      LOG_SQL_DSN: '',
      SQLITE_PATH: sqlitePath,
      REDIS_CONN_STRING: '',
      TRUSTED_PROXIES: '',
      NODE_TYPE: 'master',
    });
    execFileSync(process.execPath, [path.join(root, 'scripts', 'prisma-multi-dialect.mjs'), 'push', dialect, 'main'], {
      cwd: root,
      env: { ...process.env, SQL_DSN: sqlDsn, SQLITE_PATH: sqlitePath },
      stdio: 'pipe',
    });

    upstream = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = unmarshal(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      upstreamRequests.push({ path: req.url ?? '', headers: req.headers, body });
      res.setHeader('x-request-id', 'claude-local-request');
      const model = body.model;
      if (model === 'claude-hold-upstream' && upstreamGate !== null) {
        const gate = upstreamGate;
        gate.markEntered();
        await gate.wait;
      }
      if (model === 'claude-retry-upstream' &&
        upstreamRequests.filter((entry) => entry.body.model === 'claude-retry-upstream').length === 1) {
        res.writeHead(429, { 'content-type': 'application/json' });
        res.end(marshal({ error: { type: 'rate_limit_error', message: 'retry once' } }));
        return;
      }
      if (model === 'claude-fail-upstream' || model === 'deepseek-fail-upstream') {
        const secret = model === 'deepseek-fail-upstream' ? compatibleSecrets.deepseek : upstreamSecret;
        res.writeHead(429, { 'content-type': 'application/json' });
        res.end(marshal({ error: { type: 'rate_limit_error', message: `upstream rejected ${secret}` } }));
        return;
      }
      if (model === 'claude-invalid-json-upstream') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{not-json');
        return;
      }
      if (model === 'qwen3-max') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(marshal({
          id: 'msg_ali_native',
          type: 'message',
          role: 'assistant',
          model,
          content: [
            { type: 'text', text: 'ali-native' },
            ...Array.from({ length: 4 }, (_, index) => ({
              type: 'tool_use', id: `toolu_ali_${index}`, name: 'lookup_order', input: { id: String(index) },
            })),
            { type: 'web_search_tool_result', content: [{ type: 'web_search_result', url: 'https://example.com' }] },
          ],
          stop_reason: 'tool_use',
          usage: {
            input_tokens: 10,
            output_tokens: 4,
            server_tool_use: { web_search_requests: 2 },
          },
        }));
        return;
      }
      if (model === 'qwen3-max-stream') {
        sendSse(res, [
          sse('message_start', {
            type: 'message_start',
            message: {
              id: 'msg_ali_native_stream', type: 'message', role: 'assistant', model, content: [],
              usage: { input_tokens: 10, output_tokens: 1 },
            },
          }),
          sse('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_ali_stream', name: 'lookup_order', input: {} } }),
          sse('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"id":"1"}' } }),
          sse('content_block_start', { type: 'content_block_start', index: 1, content_block: { type: 'web_search_tool_result', content: [{ url: 'https://example.com' }] } }),
          sse('content_block_stop', { type: 'content_block_stop', index: 1 }),
          sse('message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 4, server_tool_use: { web_search_requests: 2 } } }),
          sse('message_stop', { type: 'message_stop' }),
        ]);
        return;
      }
      if (model === 'custom-chat-upstream') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(marshal({
          id: 'chatcmpl_ali_converted',
          object: 'chat.completion',
          created: 1,
          model,
          choices: [{
            index: 0,
            message: {
              role: 'assistant',
              content: 'ali-converted',
              reasoning_content: 'checked',
              tool_calls: [{ id: 'call_ali_1', type: 'function', function: { name: 'lookup_order', arguments: '{"id":"1"}' } }],
            },
            finish_reason: 'tool_calls',
          }],
          usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
        }));
        return;
      }
      if (model === 'custom-chat-stream-upstream') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const frames = [
          { choices: [{ index: 0, delta: { role: 'assistant', content: 'ali-' } }] },
          { choices: [{ index: 0, delta: { content: 'stream', tool_calls: [{ index: 0, id: 'call_ali_stream', type: 'function', function: { name: 'lookup_order', arguments: '{"id":' } }] } }] },
          { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"1"}' } }] }, finish_reason: 'tool_calls' }] },
          { choices: [], usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 } },
        ];
        res.end(frames.map((frame) => `data: ${marshal({ id: 'chatcmpl_ali_stream', object: 'chat.completion.chunk', created: 1, model, ...frame })}\n\n`).join('') + 'data: [DONE]\n\n');
        return;
      }
      if (
        model === 'claude-stream-upstream' ||
        model === 'claude-stream' ||
        model === 'deepseek-stream-upstream' ||
        model === 'kimi-k2.6-stream'
      ) {
        sendSse(res, [
          sse('message_start', {
            type: 'message_start',
            message: {
              id: 'msg_local',
              type: 'message',
              role: 'assistant',
              model,
              content: [],
              usage: {
                input_tokens: 10,
                output_tokens: 1,
                cache_read_input_tokens: 4,
                cache_creation_input_tokens: 6,
                cache_creation: { ephemeral_5m_input_tokens: 2, ephemeral_1h_input_tokens: 1 },
              },
            },
          }),
          sse('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tool_1', name: 'lookup', input: {} } }),
          sse('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"q":"x"}' } }),
          sse('message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 7 } }),
          sse('message_stop', { type: 'message_stop' }),
        ]);
        return;
      }
      if (model === 'claude-large-stream-upstream') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(sse('message_start', { type: 'message_start', message: { usage: { input_tokens: 10, output_tokens: 4 } } }));
        for (let index = 0; index < 80; index += 1) {
          res.write(sse('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'x'.repeat(16_384) } }));
        }
        res.end(sse('message_delta', { type: 'message_delta', usage: { output_tokens: 4 } }) + sse('message_stop', { type: 'message_stop' }));
        return;
      }
      if (model === 'claude-cut-upstream') {
        sendSse(res, [
          sse('message_start', { type: 'message_start', message: { usage: { input_tokens: 10, output_tokens: 1 } } }),
          sse('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'cut' } }),
        ]);
        return;
      }
      if (model === 'claude-fallback-upstream') {
        sendSse(res, [
          sse('message_start', { type: 'message_start', message: { usage: { input_tokens: 0, output_tokens: 0 } } }),
          sse('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hello' } }),
          sse('content_block_start', { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'tool_2', name: 'lookup', input: {} } }),
          sse('message_delta', { type: 'message_delta', usage: { output_tokens: 0 } }),
          sse('message_stop', { type: 'message_stop' }),
        ]);
        return;
      }
      if (model === 'claude-abort-stream-upstream') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(sse('message_start', { type: 'message_start', message: { usage: { input_tokens: 10, output_tokens: 1 } } }));
        if (upstreamGate !== null) {
          const gate = upstreamGate;
          gate.markEntered();
          await gate.wait;
        }
        res.end(sse('message_delta', { type: 'message_delta', usage: { output_tokens: 4 } }) + sse('message_stop', { type: 'message_stop' }));
        return;
      }

      let usage: Record<string, unknown> = { input_tokens: 10, output_tokens: 4 };
      if (model === 'claude-cache-upstream' || model === 'claude-tiered-upstream') usage = cacheUsage();
      if (model === 'claude-cache-only-upstream') usage = cacheUsage(0, 0);
      if (model === 'claude-negative-upstream') {
        usage = { input_tokens: -5, output_tokens: 4, cache_read_input_tokens: 4 };
      }
      if (model === 'claude-overflow-upstream') {
        usage = { input_tokens: 10, output_tokens: MAX_QUOTA + 10 };
      }
      if (model === 'claude-authoritative-upstream') {
        usage = {
          input_tokens: 1,
          output_tokens: 1,
          billing_usage: {
            source: 'claude_messages',
            semantic: 'anthropic',
            claude_usage: cacheUsage(),
          },
        };
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(marshal({ id: 'msg_local', type: 'message', role: 'assistant', model, content: [], usage }));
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
        name: 'claude-relay',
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
        type: 14,
        key: upstreamSecret,
        name: 'claude-upstream',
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
    const compatibleChannels = [
      {
        name: 'deepseek',
        type: 43,
        key: compatibleSecrets.deepseek,
        baseUrl: `${upstreamOrigin}/deepseek/`,
        models: ['claude-deepseek', 'claude-deepseek-stream', 'claude-deepseek-fail'],
        systemPrompt: 'deepseek-system',
      },
      {
        name: 'moonshot',
        type: 25,
        key: compatibleSecrets.moonshot,
        baseUrl: `${upstreamOrigin}/moonshot/`,
        models: ['claude-moonshot', 'claude-moonshot-stream'],
        systemPrompt: 'moonshot-system',
      },
      {
        name: 'newapi',
        type: 60,
        key: compatibleSecrets.newapi,
        baseUrl: `${upstreamOrigin}/gateway/newapi`,
        models: ['claude-newapi'],
        systemPrompt: 'newapi-system',
      },
      {
        name: 'sub2api',
        type: 59,
        key: compatibleSecrets.sub2api,
        baseUrl: `${upstreamOrigin}/gateway/sub2api`,
        models: ['claude-sub2api'],
        systemPrompt: 'sub2api-system',
      },
    ] as const;
    for (const fixture of compatibleChannels) {
      const compatible = await database.main.channel.create({
        data: {
          type: fixture.type,
          key: fixture.key,
          name: `claude-${fixture.name}-upstream`,
          created_time: 1n,
          test_time: 0n,
          response_time: 0,
          base_url: fixture.baseUrl,
          balance: 0,
          balance_updated_time: 0n,
          other: '{}',
          models: '',
          other_info: '',
          channel_info: {},
          model_mapping: marshal(compatibleModelMapping),
          setting: marshal({ system_prompt: fixture.systemPrompt, system_prompt_override: true }),
          settings: marshal({ claude_beta_query: true }),
          header_override: '{}',
        },
      });
      compatibleChannelIds[fixture.name] = compatible.id;
      await database.main.ability.createMany({
        data: fixture.models.map((model) => ({ group: 'default', model, channel_id: compatible.id, enabled: true })),
      });
    }
    const aliChannel = await database.main.channel.create({
      data: {
        type: 17,
        key: compatibleSecrets.ali,
        name: 'claude-ali-upstream',
        created_time: 1n,
        test_time: 0n,
        response_time: 0,
        base_url: `${upstreamOrigin}/ali/`,
        balance: 0,
        balance_updated_time: 0n,
        other: '{}',
        models: '',
        other_info: '',
        channel_info: {},
        model_mapping: marshal(aliModelMapping),
        setting: '{}',
        settings: '{}',
        header_override: '{}',
      },
    });
    aliChannelId = aliChannel.id;
    await database.main.ability.createMany({
      data: Object.keys(aliModelMapping).map((model) => ({ group: 'default', model, channel_id: aliChannelId, enabled: true })),
    });
    const openAIChannel = await database.main.channel.create({
      data: {
        type: 1,
        key: 'claude-openai-secret',
        name: 'claude-openai-only-upstream',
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
        model_mapping: '{}',
        setting: '{}',
        settings: '{}',
        header_override: '{}',
      },
    });
    await database.main.ability.create({
      data: { group: 'default', model: 'claude-openai-only', channel_id: openAIChannel.id, enabled: true },
    });
    await database.main.option.createMany({
      data: [
        { key: 'ModelRatio', value: marshal(Object.fromEntries(pricedModels.map((model) => [model, 2]))) },
        { key: 'CompletionRatio', value: marshal(Object.fromEntries(pricedModels.map((model) => [model, 3]))) },
        { key: 'CacheRatio', value: marshal(Object.fromEntries(pricedModels.map((model) => [model, 0.5]))) },
        { key: 'CreateCacheRatio', value: marshal(Object.fromEntries(pricedModels.map((model) => [model, 1.25]))) },
        { key: 'claude', value: marshal({ default_max_tokens: { default: 8192 }, model_headers_settings: {} }) },
      ],
    });
  }, 120_000);

  afterAll(async () => {
    gateway?.closeAllConnections();
    upstream?.closeAllConnections();
    if (gateway) await new Promise<void>((resolve) => gateway.close(() => resolve()));
    if (upstream) await new Promise<void>((resolve) => upstream.close(() => resolve()));
    await app?.close();
    if (pgAdmin !== null) {
      await pgAdmin.query(`DROP DATABASE IF EXISTS ${JSON.stringify(pgDatabase)}`);
      await pgAdmin.end();
      pgAdmin = null;
    }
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
    await database.main.channel.update({
      where: { id: compatibleChannelIds.deepseek },
      data: { model_mapping: marshal(compatibleModelMapping), setting: marshal({ system_prompt: 'deepseek-system', system_prompt_override: true }) },
    });
    await database.main.channel.update({
      where: { id: compatibleChannelIds.moonshot },
      data: {
        model_mapping: marshal(compatibleModelMapping),
        setting: marshal({ system_prompt: 'moonshot-system', system_prompt_override: true }),
        settings: '{}',
        header_override: '{}',
      },
    });
    await database.main.channel.update({
      where: { id: aliChannelId },
      data: { model_mapping: marshal(aliModelMapping), setting: '{}', settings: '{}', header_override: '{}' },
    });
    await database.main.option.upsert({
      where: { key: 'tool_price_setting.prices' },
      create: { key: 'tool_price_setting.prices', value: '{}' },
      update: { value: '{}' },
    });
    await database.main.option.upsert({
      where: { key: 'global' },
      create: { key: 'global', value: '{}' },
      update: { value: '{}' },
    });
    await database.main.option.upsert({
      where: { key: 'ModelRatio' },
      create: { key: 'ModelRatio', value: marshal(Object.fromEntries(pricedModels.map((model) => [model, 2]))) },
      update: { value: marshal(Object.fromEntries(pricedModels.map((model) => [model, 2]))) },
    });
    await database.main.option.upsert({
      where: { key: 'claude' },
      create: { key: 'claude', value: marshal({ default_max_tokens: { default: 8192 }, model_headers_settings: {} }) },
      update: { value: marshal({ default_max_tokens: { default: 8192 }, model_headers_settings: {} }) },
    });
    await database.main.option.upsert({
      where: { key: 'ModelRequestRateLimitEnabled' },
      create: { key: 'ModelRequestRateLimitEnabled', value: 'false' },
      update: { value: 'false' },
    });
    await database.main.option.upsert({
      where: { key: 'billing_setting.billing_mode' },
      create: { key: 'billing_setting.billing_mode', value: '{}' },
      update: { value: '{}' },
    });
  });

  it('authenticates with x-api-key and rejects invalid requests before upstream', async () => {
    const before = await accountState();
    const unauthorized = await postClaudeBody({ model: 'claude-test', messages: [{ role: 'user', content: 'hi' }] }, 'sk-missing');
    expect(unauthorized.response.status).toBe(401);
    expect(unmarshal(unauthorized.body)).toEqual({
      type: 'error',
      error: { type: 'invalid_api_key', message: 'Invalid token' },
    });

    for (const value of [
      {},
      { model: 'claude-test', messages: [] },
      { model: 'claude-test', messages: [{ role: 'user', content: 'hi' }], max_tokens: -1 },
      { model: 'claude-test', messages: [{ role: 'user', content: 'hi' }], max_tokens: 1.5 },
      { model: 'claude-test', messages: [{ role: 'user', content: 'hi' }], max_tokens: 1_073_741_824 },
      { model: 'claude-test', messages: [{ role: 'user', content: 'hi' }], max_tokens_to_sample: -1 },
      { model: 'claude-test', messages: [{ role: 'user', content: 'hi' }], stream: 'true' },
    ]) {
      const result = await postClaudeBody(value);
      expect(result.response.status).toBe(400);
      expect(unmarshal(result.body)).toMatchObject({ type: 'error', error: { type: 'invalid_request' } });
    }
    const missing = await postClaude('claude-missing');
    expect(missing.response.status).toBe(503);
    expect(unmarshal(missing.body)).toMatchObject({ type: 'error', error: { type: 'model_not_found' } });
    expect(upstreamRequests).toHaveLength(0);
    expect(await accountState()).toEqual(before);
  });

  it('maps the model and applies defaults, system prompts, headers, and typed field filtering', async () => {
    await database.main.channel.update({
      where: { id: channelId },
      data: {
        setting: marshal({ system_prompt: 'configured', system_prompt_override: true }),
        settings: '{}',
      },
    });
    await database.main.option.update({
      where: { key: 'claude' },
      data: {
        value: marshal({
          default_max_tokens: { 'claude-test-upstream': 1234, default: 8192 },
          model_headers_settings: {
            'claude-test': {
              'anthropic-beta': ['configured', 'client-a'],
              'x-extra': [' yes '],
            },
          },
        }),
      },
    });
    const tools = [{ name: 'lookup', description: 'look up', input_schema: { type: 'object', custom: true } }];
    const result = await postClaudeWithRepeatedBeta({
      model: 'claude-test',
      messages: [{ role: 'user', content: 'hi' }],
      max_tokens: 0,
      temperature: 0,
      system: ' existing ',
      stream: false,
      tools,
      thinking: { type: 'enabled', budget_tokens: 1024, display: 'summarized', custom: 'kept' },
      service_tier: 'priority_only',
      inference_geo: 'us',
      speed: 'fast',
      unknown_top_level: 'dropped',
    });
    expect({ status: result.status, body: result.body }).toMatchObject({ status: 200 });
    expect(upstreamRequests).toHaveLength(1);
    const captured = upstreamRequests[0];
    expect(new URL(captured.path, upstreamOrigin).pathname).toBe('/v1/messages');
    expect(new URL(captured.path, upstreamOrigin).searchParams.get('beta')).toBe('true');
    expect(captured.headers['x-api-key']).toBe(upstreamSecret);
    expect(captured.headers.authorization).toBe(`Bearer ${upstreamSecret}`);
    expect(captured.headers['anthropic-version']).toBe('2024-10-22');
    expect(captured.headers['anthropic-beta']).toBe('client-a,client-b,configured');
    expect(captured.headers['x-extra']).toBe('yes');
    expect(captured.body).toMatchObject({
      model: 'claude-test-upstream',
      max_tokens: 1234,
      temperature: 0,
      system: 'configured\nexisting',
      stream: false,
      tools,
      thinking: { type: 'enabled', budget_tokens: 1024, display: 'summarized', custom: 'kept' },
    });
    expect(captured.body).not.toHaveProperty('service_tier');
    expect(captured.body).not.toHaveProperty('inference_geo');
    expect(captured.body).not.toHaveProperty('speed');
    expect(captured.body).not.toHaveProperty('unknown_top_level');
  });

  it('uses the configured fallback when max_tokens is absent or zero', async () => {
    await database.main.option.update({
      where: { key: 'claude' },
      data: { value: marshal({ default_max_tokens: { default: 4096 }, model_headers_settings: {} }) },
    });
    for (const maxTokens of [undefined, 0]) {
      const fields: Record<string, unknown> = { max_tokens: maxTokens };
      const result = await postClaude('claude-zero', fields);
      expect(result.response.status).toBe(200);
    }
    expect(upstreamRequests.map((entry) => entry.body.max_tokens)).toEqual([4096, 4096]);
  });

  it('preserves the raw body and unpatched stream semantics for channel pass-through', async () => {
    await database.main.channel.update({
      where: { id: channelId },
      data: {
        setting: marshal({ pass_through_body_enabled: true, system_prompt: 'ignored', system_prompt_override: true }),
        settings: marshal({ claude_beta_query: true, allow_service_tier: true }),
      },
    });
    const request = {
      model: 'claude-test',
      messages: [{ role: 'user', content: 'hi' }],
      max_tokens: 0,
      system: 'original',
      service_tier: 'priority_only',
      unknown_top_level: 'preserved',
      stream: true,
    };
    const result = await postClaude('claude-test', request);
    expect(result.response.status).toBe(200);
    const captured = upstreamRequests[0];
    expect(new URL(captured.path, upstreamOrigin).searchParams.get('beta')).toBe('true');
    expect(captured.body).toEqual(request);
  });

  it('settles native non-stream cache usage with the Claude TTL formula', async () => {
    const before = await accountState();
    const result = await postClaude('claude-cache');
    expect(result.response.status).toBe(200);
    expect(unmarshal(result.body)).toMatchObject({ type: 'message', usage: cacheUsage() });
    const after = await accountState();
    expect(before.user.quota - after.user.quota).toBe(83n);
    expect(before.token.remain_quota - after.token.remain_quota).toBe(83n);
    const row = await waitForLog(result.requestId);
    expect(row).toMatchObject({ quota: 83n, prompt_tokens: 10n, completion_tokens: 7n, is_stream: false });
    expect(logOther(row)).toMatchObject({ cache_tokens: 4, cache_write_tokens: 6, is_model_mapped: true });
  });

  it('bills cache-only Claude usage even when input and output totals are zero', async () => {
    const before = await accountState();
    const result = await postClaude('claude-cache-only');
    expect(result.response.status).toBe(200);
    const after = await accountState();
    expect(before.user.quota - after.user.quota).toBe(21n);
    const row = await waitForLog(result.requestId);
    expect(row).toMatchObject({ quota: 21n, prompt_tokens: 0n, completion_tokens: 0n });
  });

  it('normalizes SSE, patches message_delta usage, and settles cumulative output once', async () => {
    const result = await postClaude('claude-stream', { stream: true });
    expect(result.response.status).toBe(200);
    expect(result.response.headers.get('content-type')).toContain('text/event-stream');
    expect(result.body).toContain('event: message_start\ndata: ');
    expect(result.body).toContain('event: message_stop\ndata: ');
    const deltaEvent = result.body.split('\n\n').find((event) => event.startsWith('event: message_delta\n'));
    expect(deltaEvent).toBeDefined();
    const deltaData = unmarshal(deltaEvent!.split('\ndata: ')[1]) as { usage: Record<string, unknown> };
    expect(deltaData.usage).toEqual({
      output_tokens: 7,
      input_tokens: 10,
      cache_read_input_tokens: 4,
      cache_creation_input_tokens: 6,
      cache_creation: { ephemeral_5m_input_tokens: 5, ephemeral_1h_input_tokens: 1 },
    });
    const row = await waitForLog(result.requestId);
    expect(row).toMatchObject({ quota: 83n, prompt_tokens: 10n, completion_tokens: 7n, is_stream: true });
  });

  it('does not patch message_delta usage during pass-through', async () => {
    await database.main.channel.update({
      where: { id: channelId },
      data: { setting: marshal({ pass_through_body_enabled: true }) },
    });
    const result = await postClaude('claude-stream', { stream: true });
    expect(result.response.status).toBe(200);
    const deltaEvent = result.body.split('\n\n').find((event) => event.startsWith('event: message_delta\n'));
    const deltaData = unmarshal(deltaEvent!.split('\ndata: ')[1]) as { usage: Record<string, unknown> };
    expect(deltaData.usage).toEqual({ output_tokens: 7 });
  });

  it('estimates missing stream input, text, and interrupted tool usage', async () => {
    const result = await postClaude('claude-fallback', { stream: true });
    expect(result.response.status).toBe(200);
    const row = await waitForLog(result.requestId);
    expect(row.prompt_tokens).toBe(BigInt(count('claude-fallback', 'user\nhi')));
    expect(row.completion_tokens).toBe(BigInt(count('claude-fallback-upstream', 'hellolookup') + 40));
    expect(row.quota).toBeGreaterThan(0n);
  });

  it('uses authoritative provider-native billing usage instead of misleading outer counts', async () => {
    const before = await accountState();
    const result = await postClaude('claude-authoritative');
    expect(result.response.status).toBe(200);
    const after = await accountState();
    expect(before.user.quota - after.user.quota).toBe(83n);
    const row = await waitForLog(result.requestId);
    expect(row).toMatchObject({ quota: 83n, prompt_tokens: 10n, completion_tokens: 7n });
  });

  it('passes Claude cache split semantics into tiered expression settlement', async () => {
    await database.main.option.upsert({
      where: { key: 'billing_setting.billing_mode' },
      create: { key: 'billing_setting.billing_mode', value: marshal({ 'claude-tiered': 'tiered_expr' }) },
      update: { value: marshal({ 'claude-tiered': 'tiered_expr' }) },
    });
    await database.main.option.upsert({
      where: { key: 'billing_setting.billing_expr' },
      create: {
        key: 'billing_setting.billing_expr',
        value: marshal({ 'claude-tiered': 'tier("default", p * 4 + cr * 1 + cc * 5 + cc1h * 8 + c * 6)' }),
      },
      update: {
        value: marshal({ 'claude-tiered': 'tier("default", p * 4 + cr * 1 + cc * 5 + cc1h * 8 + c * 6)' }),
      },
    });
    const result = await postClaude('claude-tiered');
    expect(result.response.status).toBe(200);
    const row = await waitForLog(result.requestId);
    expect(row).toMatchObject({ quota: 60n, prompt_tokens: 10n, completion_tokens: 7n });
    expect(logOther(row)).toMatchObject({ billing_mode: 'tiered_expr', matched_tier: 'default' });
  });

  it('clamps negative native usage and records an underflow audit', async () => {
    const result = await postClaude('claude-negative');
    expect(result.response.status).toBe(200);
    const row = await waitForLog(result.requestId);
    expect(row).toMatchObject({ quota: 28n, prompt_tokens: 0n, completion_tokens: 4n });
    expect(logOther(row).admin_info.quota_saturation).toMatchObject({
      op: 'ClaudeUsage.input_tokens',
      kind: 'underflow',
      original: -5,
      clamped: 0,
    });
  });

  it('saturates overflowing native usage and the resulting charge', async () => {
    const result = await postClaude('claude-overflow');
    expect(result.response.status).toBe(200);
    const row = await waitForLog(result.requestId);
    expect(row).toMatchObject({ quota: BigInt(MAX_QUOTA), completion_tokens: BigInt(MAX_QUOTA) });
    expect(logOther(row).admin_info.quota_saturation).toMatchObject({
      op: 'ClaudeUsage.output_tokens',
      kind: 'overflow',
      clamped: MAX_QUOTA,
    });
  });

  it('refunds upstream rejection and redacts the channel secret', async () => {
    const before = await accountState();
    const result = await postClaude('claude-fail');
    expect(result.response.status).toBe(429);
    const payload = unmarshal(result.body) as { type: string; error: { type: string; message: string } };
    expect(payload).toEqual({
      type: 'error',
      error: { type: 'rate_limit_error', message: 'upstream rejected [REDACTED]' },
    });
    expect(result.body).not.toContain(upstreamSecret);
    expect(await accountState()).toEqual(before);
    expect(await database.main.log.count({ where: { request_id: result.requestId, type: 2n } })).toBe(0);
  });

  it('refunds a malformed successful upstream response without retrying', async () => {
    await configureRetry(2);
    const before = await accountState();
    const result = await postClaude('claude-invalid-json');
    expect(result.response.status).toBe(502);
    expect(unmarshal(result.body)).toMatchObject({
      type: 'error',
      error: { type: 'bad_response_body' },
    });
    expect(upstreamRequests).toHaveLength(1);
    expect(await accountState()).toEqual(before);
  });

  it('retries a failed attempt and settles only the successful reservation', async () => {
    await configureRetry(1);
    const before = await accountState();
    const result = await postClaude('claude-retry');
    expect(result.response.status).toBe(200);
    expect(upstreamRequests).toHaveLength(2);
    const row = await waitForLog(result.requestId);
    expect(row).toMatchObject({ quota: 44n, prompt_tokens: 10n, completion_tokens: 4n });
    const after = await accountState();
    expect(before.user.quota - after.user.quota).toBe(44n);
    expect(before.token.remain_quota - after.token.remain_quota).toBe(44n);
    expect(after.user.request_count - before.user.request_count).toBe(1);
    expect(await database.main.log.count({ where: { request_id: result.requestId, type: 2n } })).toBe(1);
  });

  it('stops at the retry budget and refunds every failed attempt', async () => {
    await configureRetry(2);
    const before = await accountState();
    const result = await postClaude('claude-fail');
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
    const identity = await createIdentity('claude-pinned-retry', 'skclaudepinnedretry');
    await database.main.user.update({ where: { id: identity.user.id }, data: { role: 10 } });
    await configureRetry(2);
    const before = await accountState(identity.user.id, identity.token.id);
    const result = await postClaude('claude-retry', {}, `${identity.token.key}-${channelId}`);
    expect(result.response.status).toBe(429);
    expect(upstreamRequests).toHaveLength(1);
    const after = await accountState(identity.user.id, identity.token.id);
    expect(after.user.quota).toBe(before.user.quota);
    expect(after.token.remain_quota).toBe(before.token.remain_quota);
  });

  it('does not retry or consume the success rate-limit window for a stream missing message_stop', async () => {
    const identity = await createIdentity('claude-rate-user', 'skclauderate');
    await configureRateLimit(10, 1);
    await configureRetry(2);
    const cut = await postClaude('claude-cut', { stream: true }, identity.token.key);
    expect(cut.response.status).toBe(200);
    expect(cut.body).not.toContain('event: message_stop');
    expect(upstreamRequests).toHaveLength(1);
    await waitForLog(cut.requestId);

    const firstSuccess = await postClaude('claude-test', {}, identity.token.key);
    expect(firstSuccess.response.status).toBe(200);
    const limited = await postClaude('claude-test', {}, identity.token.key);
    expect(limited.response.status).toBe(429);
    expect(unmarshal(limited.body)).toMatchObject({ type: 'error', error: { message: expect.stringContaining('1') } });
  });

  it('refunds when the client aborts before upstream response headers', async () => {
    const before = await accountState();
    upstreamGate = createGate();
    const gate = upstreamGate;
    const request = httpRequest(`${origin}/v1/messages`, {
      method: 'POST',
      headers: { 'x-api-key': relayKey, 'content-type': 'application/json' },
    });
    const aborted = new Promise<void>((resolve) => {
      request.once('error', () => resolve());
      request.once('close', () => resolve());
    });
    request.end(marshal({ model: 'claude-hold', messages: [{ role: 'user', content: 'hi' }], max_tokens: 32 }));
    await gate.entered;
    request.destroy();
    await aborted;
    await waitForRefund(userId, tokenId, before.user.quota, before.token.remain_quota);
    upstreamGate = null;
    gate.release();
  });

  it('settles an aborted stream and removes its pending success reservation', async () => {
    upstreamGate = createGate();
    const gate = upstreamGate;
    const response = await fetch(`${origin}/v1/messages`, {
      method: 'POST',
      headers: { 'x-api-key': relayKey, 'content-type': 'application/json' },
      body: marshal({ model: 'claude-abort-stream', messages: [{ role: 'user', content: 'hi' }], max_tokens: 32, stream: true }),
    });
    const reader = response.body!.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    await gate.entered;
    await reader.cancel();
    upstreamGate = null;
    gate.release();
    await waitForLog(response.headers.get('x-oneapi-request-id') ?? '');
  });

  it('drains a large upstream stream without truncating the terminal event', async () => {
    const result = await postClaude('claude-large-stream', { stream: true });
    expect(result.response.status).toBe(200);
    expect(result.body.length).toBeGreaterThan(1_000_000);
    expect(result.body).toContain('event: message_stop\ndata: ');
    const row = await waitForLog(result.requestId);
    expect(row).toMatchObject({ quota: 44n, prompt_tokens: 10n, completion_tokens: 4n, is_stream: true });
  });

  describe('Claude-compatible channels', () => {
    it('uses DeepSeek Anthropic URL and Bearer auth without Claude-specific default headers', async () => {
      await database.main.option.update({
        where: { key: 'claude' },
        data: {
          value: marshal({
            default_max_tokens: { default: 8192 },
            model_headers_settings: {
              'claude-deepseek': { 'anthropic-beta': ['model-only'], 'x-model-only': ['deepseek'] },
            },
          }),
        },
      });
      const result = await postClaudeWithRepeatedBeta({ model: 'claude-deepseek', messages: [{ role: 'user', content: 'hi' }] });
      expect(result.status).toBe(200);
      expect(upstreamRequests).toHaveLength(1);
      const captured = upstreamRequests[0];
      const url = new URL(captured.path, upstreamOrigin);
      expect(url.pathname).toBe('/deepseek/anthropic/v1/messages');
      expect(url.searchParams.has('beta')).toBe(false);
      expect(captured.headers.authorization).toBe(`Bearer ${compatibleSecrets.deepseek}`);
      expect(captured.headers['x-api-key']).toBeUndefined();
      expect(captured.headers['anthropic-version']).toBeUndefined();
      expect(captured.headers['anthropic-beta']).toBeUndefined();
      expect(captured.headers['x-model-only']).toBeUndefined();
      expect(captured.body).toMatchObject({
        model: 'deepseek-chat-upstream',
        max_tokens: 8192,
        system: 'deepseek-system',
      });
    });

    it('uses Moonshot Anthropic paths and Bearer-only auth for JSON and SSE', async () => {
      await database.main.option.update({
        where: { key: 'claude' },
        data: {
          value: marshal({
            default_max_tokens: { default: 8192 },
            model_headers_settings: {
              'claude-moonshot': { 'anthropic-beta': ['model-only'], 'x-model-only': ['moonshot'] },
            },
          }),
        },
      });
      const before = await accountState();
      const completed = await postClaudeWithRepeatedBeta({
        model: 'claude-moonshot',
        messages: [{ role: 'user', content: 'hi' }],
      });
      expect(completed.status).toBe(200);
      expect(upstreamRequests).toHaveLength(1);
      const captured = upstreamRequests[0];
      const url = new URL(captured.path, upstreamOrigin);
      expect(url.pathname).toBe('/moonshot/anthropic/v1/messages');
      expect(url.searchParams.has('beta')).toBe(false);
      expect(captured.headers.authorization).toBe(`Bearer ${compatibleSecrets.moonshot}`);
      expect(captured.headers['x-api-key']).toBeUndefined();
      expect(captured.headers['anthropic-version']).toBeUndefined();
      expect(captured.headers['anthropic-beta']).toBeUndefined();
      expect(captured.headers['x-model-only']).toBeUndefined();
      expect(captured.body).toMatchObject({ model: 'kimi-k2.6', system: 'moonshot-system' });
      const completedRow = await waitForLog(completed.requestId);
      expect(completedRow).toMatchObject({ model_name: 'claude-moonshot', quota: 44n });

      const streamed = await postClaude('claude-moonshot-stream', { stream: true });
      expect(streamed.response.status).toBe(200);
      expect(streamed.body).toContain('event: message_stop\ndata: ');
      expect(new URL(upstreamRequests.at(-1)!.path, upstreamOrigin).pathname).toBe('/moonshot/anthropic/v1/messages');
      const streamedRow = await waitForLog(streamed.requestId);
      expect(streamedRow).toMatchObject({ model_name: 'claude-moonshot-stream', quota: 83n, is_stream: true });
      const after = await accountState();
      expect(before.user.quota - after.user.quota).toBe(127n);
    });

    it('applies Moonshot header overrides after Bearer-only defaults', async () => {
      await database.main.channel.update({
        where: { id: compatibleChannelIds.moonshot },
        data: {
          header_override: marshal({
            Authorization: 'Bearer overridden',
            'x-api-key': 'overridden-key',
            'anthropic-version': 'overridden-version',
            'anthropic-beta': 'overridden-beta',
          }),
        },
      });
      const result = await postClaude('claude-moonshot');
      expect(result.response.status).toBe(200);
      expect(upstreamRequests[0].headers).toMatchObject({
        authorization: 'Bearer overridden',
        'x-api-key': 'overridden-key',
        'anthropic-version': 'overridden-version',
        'anthropic-beta': 'overridden-beta',
      });
    });

    it('converts mapped DeepSeek V4 suffixes while billing the original model', async () => {
      for (const fixture of [
        { suffix: '-none', thinking: 'disabled', effort: '' },
        { suffix: '-low', thinking: 'enabled', effort: 'low' },
        { suffix: '-max', thinking: 'enabled', effort: 'max' },
      ]) {
        await database.main.channel.update({
          where: { id: compatibleChannelIds.deepseek },
          data: { model_mapping: marshal({ 'claude-deepseek': `deepseek-v4-flash${fixture.suffix}` }) },
        });
        const result = await postClaude('claude-deepseek');
        expect(result.response.status).toBe(200);
        expect(upstreamRequests.at(-1)?.body).toMatchObject({
          model: 'deepseek-v4-flash',
          max_tokens: 32,
          thinking: { type: fixture.thinking },
        });
        if (fixture.effort === '') expect(upstreamRequests.at(-1)?.body).not.toHaveProperty('output_config');
        else expect(upstreamRequests.at(-1)?.body).toHaveProperty('output_config.effort', fixture.effort);
        const row = await waitForLog(result.requestId);
        expect(row).toMatchObject({ model_name: 'claude-deepseek', quota: 44n });
      }
    });

    it('applies mapped reasoning controls over origin controls without raising DeepSeek max_tokens', async () => {
      await database.main.channel.update({
        where: { id: compatibleChannelIds.deepseek },
        data: {
          model_mapping: marshal({
            'claude-deepseek': 'deepseek-v4-flash@effort:low@temperature:0.7@topp:0.8',
          }),
        },
      });
      const model = 'claude-deepseek@thinking:2048@temperature:0.1@topp:0.3';
      const result = await postClaude(model, {
        temperature: 1,
        top_p: 1,
        thinking: { type: 'enabled', budget_tokens: 64 },
        output_config: { effort: 'max' },
      });
      expect(result.response.status).toBe(200);
      expect(upstreamRequests).toHaveLength(1);
      expect(upstreamRequests[0].body).toMatchObject({
        model: 'deepseek-v4-flash',
        max_tokens: 32,
        temperature: 0.7,
        top_p: 0.8,
        thinking: { type: 'enabled' },
        output_config: { effort: 'low' },
      });
      const row = await waitForLog(result.requestId);
      expect(row).toMatchObject({ model_name: model, quota: 44n });
    });

    it('refunds invalid model modifiers before forwarding upstream', async () => {
      const before = await accountState();
      const result = await postClaude('claude-deepseek@thinking:-2');
      expect(result.response.status).toBe(400);
      expect(unmarshal(result.body)).toMatchObject({
        type: 'error',
        error: { type: 'invalid_request' },
      });
      expect(upstreamRequests).toHaveLength(0);
      expect(await accountState()).toEqual(before);
    });

    it('keeps blacklisted raw model names and their explicit price opaque', async () => {
      const model = 'claude-deepseek@effort:low';
      await database.main.option.update({
        where: { key: 'global' },
        data: { value: marshal({ thinking_model_blacklist: [model] }) },
      });
      const ratios = unmarshal((await database.main.option.findUniqueOrThrow({ where: { key: 'ModelRatio' } })).value) as Record<string, number>;
      await database.main.option.update({
        where: { key: 'ModelRatio' },
        data: { value: marshal({ ...ratios, [model]: 5 }) },
      });
      await database.main.channel.update({
        where: { id: compatibleChannelIds.deepseek },
        data: { model_mapping: marshal({ [model]: 'deepseek-v4-flash-max' }) },
      });
      const result = await postClaude(model, { thinking: { type: 'enabled', budget_tokens: 64 } });
      expect(result.response.status).toBe(200);
      expect(upstreamRequests[0].body).toMatchObject({
        model: 'deepseek-v4-flash-max',
        thinking: { type: 'enabled', budget_tokens: 64 },
      });
      expect(upstreamRequests[0].body).not.toHaveProperty('output_config');
      const row = await waitForLog(result.requestId);
      expect(row).toMatchObject({ model_name: model, quota: 70n });
    });

    it('bypasses modifier processing for channel body pass-through', async () => {
      await database.main.channel.update({
        where: { id: compatibleChannelIds.deepseek },
        data: { model_mapping: '{}', setting: marshal({ pass_through_body_enabled: true }) },
      });
      const request = {
        model: 'claude-deepseek@effort:high@temperature:0.2',
        messages: [{ role: 'user', content: 'hi' }],
        max_tokens: 32,
        thinking: { type: 'enabled', budget_tokens: 64 },
        output_config: { effort: 'max' },
        unknown_top_level: 'preserved',
      };
      const result = await postClaude(request.model, request);
      expect(result.response.status).toBe(200);
      expect(upstreamRequests[0].body).toEqual(request);
      const row = await waitForLog(result.requestId);
      expect(row).toMatchObject({ model_name: request.model, quota: 44n });
    });

    it('uses configured base paths and auth for NewAPI and Sub2API, forwarding the request query but not Claude beta headers', async () => {
      await database.main.option.update({
        where: { key: 'claude' },
        data: {
          value: marshal({
            default_max_tokens: { default: 8192 },
            model_headers_settings: {
              'claude-newapi': { 'x-model-only': ['newapi'] },
              'claude-sub2api': { 'x-model-only': ['sub2api'] },
            },
          }),
        },
      });
      for (const fixture of [
        { model: 'claude-newapi', path: '/gateway/newapi/v1/messages', secret: compatibleSecrets.newapi, system: 'newapi-system' },
        { model: 'claude-sub2api', path: '/gateway/sub2api/v1/messages', secret: compatibleSecrets.sub2api, system: 'sub2api-system' },
      ]) {
        const result = await postClaudeWithRepeatedBeta({ model: fixture.model, messages: [{ role: 'user', content: 'hi' }] });
        expect(result.status).toBe(200);
        const captured = upstreamRequests.at(-1)!;
        const url = new URL(captured.path, upstreamOrigin);
        expect(url.pathname).toBe(fixture.path);
        // Go's RelayInfo.RequestURLPath is c.Request.URL.String(), so the original
        // ?beta=true query is carried through for NewAPI/Sub2API channel types.
        expect(url.searchParams.get('beta')).toBe('true');
        expect(captured.headers.authorization).toBe(`Bearer ${fixture.secret}`);
        expect(captured.headers['x-api-key']).toBe(fixture.secret);
        expect(captured.headers['anthropic-version']).toBe('2024-10-22');
        expect(captured.headers['anthropic-beta']).toBeUndefined();
        expect(captured.headers['x-model-only']).toBeUndefined();
        expect(captured.body).toMatchObject({ system: fixture.system });
      }
      expect(upstreamRequests).toHaveLength(2);
    });

    it('applies channel header overrides after adapter auth and model headers', async () => {
      await database.main.channel.update({
        where: { id: compatibleChannelIds.newapi },
        data: {
          header_override: marshal({
            Authorization: 'Bearer overridden',
            'x-api-key': 'overridden-key',
            'anthropic-version': 'overridden-version',
            'anthropic-beta': 'overridden-beta',
          }),
        },
      });
      try {
        const result = await postClaudeWithRepeatedBeta({ model: 'claude-newapi', messages: [{ role: 'user', content: 'hi' }] });
        expect(result.status).toBe(200);
        const captured = upstreamRequests[0];
        expect(captured.headers.authorization).toBe('Bearer overridden');
        expect(captured.headers['x-api-key']).toBe('overridden-key');
        expect(captured.headers['anthropic-version']).toBe('overridden-version');
        expect(captured.headers['anthropic-beta']).toBe('overridden-beta');
      } finally {
        await database.main.channel.update({ where: { id: compatibleChannelIds.newapi }, data: { header_override: '{}' } });
      }
    });

    it('selects compatible channels from auto groups', async () => {
      const identity = await createIdentity('claude-auto-user', 'skclaudeauto');
      await database.main.option.upsert({
        where: { key: 'UserUsableGroups' },
        create: { key: 'UserUsableGroups', value: marshal({ auto: 'Auto group', default: 'Default group' }) },
        update: { value: marshal({ auto: 'Auto group', default: 'Default group' }) },
      });
      await database.main.token.update({
        where: { id: identity.token.id },
        data: { group: 'auto', auto_groups: marshal(['default']) },
      });
      try {
        const result = await postClaude('claude-sub2api', {}, identity.token.key);
        expect(result.response.status).toBe(200);
        expect(new URL(upstreamRequests[0].path, upstreamOrigin).pathname).toBe('/gateway/sub2api/v1/messages');
      } finally {
        await database.main.option.deleteMany({ where: { key: 'UserUsableGroups' } });
      }
    });

    it('does not select an OpenAI-only channel for Claude Messages', async () => {
      const result = await postClaude('claude-openai-only');
      expect(result.response.status).toBe(503);
      expect(unmarshal(result.body)).toMatchObject({ type: 'error', error: { type: 'model_not_found' } });
      expect(upstreamRequests).toHaveLength(0);
    });

    it('settles DeepSeek Claude SSE with the shared native usage path', async () => {
      const result = await postClaude('claude-deepseek-stream', { stream: true });
      expect(result.response.status).toBe(200);
      expect(result.response.headers.get('content-type')).toContain('text/event-stream');
      expect(result.body).toContain('event: message_stop\ndata: ');
      const row = await waitForLog(result.requestId);
      expect(row).toMatchObject({ quota: 83n, prompt_tokens: 10n, completion_tokens: 7n, is_stream: true });
    });

    it('refunds DeepSeek upstream rejection and redacts its channel secret', async () => {
      const before = await accountState();
      const result = await postClaude('claude-deepseek-fail');
      expect(result.response.status).toBe(429);
      expect(unmarshal(result.body)).toEqual({
        type: 'error',
        error: { type: 'rate_limit_error', message: 'upstream rejected [REDACTED]' },
      });
      expect(result.body).not.toContain(compatibleSecrets.deepseek);
      expect(await accountState()).toEqual(before);
      expect(await database.main.log.count({ where: { request_id: result.requestId, type: 2n } })).toBe(0);
    });
  });

  describe('Ali Claude dual routing', () => {
    const webSearchTool = {
      name: 'web_search',
      type: 'web_search_20250305',
      allowed_domains: ['example.com', 'example.org'],
    };
    const lookupTool = {
      name: 'lookup_order',
      input_schema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    };

    it('uses native Messages for compatible models and settles search plus ordinary tool calls', async () => {
      await database.main.option.upsert({
        where: { key: 'tool_price_setting.prices' },
        create: { key: 'tool_price_setting.prices', value: marshal({ lookup_order: 5 }) },
        update: { value: marshal({ lookup_order: 5 }) },
      });
      const result = await postClaude('claude-ali-native', {
        system: 'ali-system',
        tools: [webSearchTool, lookupTool],
      });
      expect(result.response.status).toBe(200);
      expect(upstreamRequests).toHaveLength(1);
      const captured = upstreamRequests[0];
      const url = new URL(captured.path, upstreamOrigin);
      expect(url.pathname).toBe('/ali/apps/anthropic/v1/messages');
      expect(url.searchParams.has('beta')).toBe(false);
      expect(captured.headers.authorization).toBe(`Bearer ${compatibleSecrets.ali}`);
      expect(captured.headers['x-api-key']).toBeUndefined();
      expect(captured.headers['anthropic-version']).toBeUndefined();
      expect(captured.headers['x-dashscope-sse']).toBeUndefined();
      expect(captured.body.model).toBe('qwen3-max');
      expect(captured.body.system).toEqual([
        { type: 'text', text: 'x-anthropic-billing-header: cc_entrypoint=cli;' },
        { type: 'text', text: 'ali-system' },
      ]);
      const payload = unmarshal(result.body) as { content: Array<{ type: string }> };
      expect(payload.content.filter((block) => block.type === 'tool_use')).toHaveLength(4);
      const row = await waitForLog(result.requestId);
      expect(row).toMatchObject({ model_name: 'claude-ali-native', prompt_tokens: 10n, completion_tokens: 4n, is_stream: false });
      expect(logOther(row).tool_surcharges).toEqual(expect.arrayContaining([
        { name: 'lookup_order', count: 4, price: 5 },
        { name: 'search_strategy_agent', count: 2, price: 4 },
      ]));

      const streamed = await postClaude('claude-ali-native-stream', {
        stream: true,
        tools: [webSearchTool, lookupTool],
      });
      expect(streamed.response.status).toBe(200);
      expect(streamed.body).toContain('event: message_stop\ndata: ');
      const streamedRequest = upstreamRequests.at(-1)!;
      const streamedUrl = new URL(streamedRequest.path, upstreamOrigin);
      expect(streamedUrl.pathname).toBe('/ali/apps/anthropic/v1/messages');
      expect(streamedRequest.headers['x-dashscope-sse']).toBe('enable');
      expect(streamedRequest.body.system).toEqual([
        { type: 'text', text: 'x-anthropic-billing-header: cc_entrypoint=cli;' },
      ]);
      const streamedRow = await waitForLog(streamed.requestId);
      expect(streamedRow).toMatchObject({ model_name: 'claude-ali-native-stream', prompt_tokens: 10n, completion_tokens: 4n, is_stream: true });
      expect(logOther(streamedRow).tool_surcharges).toEqual(expect.arrayContaining([
        { name: 'lookup_order', count: 1, price: 5 },
        { name: 'search_strategy_agent', count: 2, price: 4 },
      ]));
    });

    it('converts non-compatible models to Chat and restores Claude JSON and SSE with tool billing', async () => {
      await database.main.option.upsert({
        where: { key: 'tool_price_setting.prices' },
        create: { key: 'tool_price_setting.prices', value: marshal({ lookup_order: 5 }) },
        update: { value: marshal({ lookup_order: 5 }) },
      });
      const result = await postClaude('claude-ali-converted', {
        tools: [webSearchTool, lookupTool],
        tool_choice: { type: 'tool', name: 'web_search', disable_parallel_tool_use: true },
      });
      expect(result.response.status).toBe(200);
      expect(upstreamRequests).toHaveLength(1);
      const captured = upstreamRequests[0];
      const url = new URL(captured.path, upstreamOrigin);
      expect(url.pathname).toBe('/ali/compatible-mode/v1/chat/completions');
      expect(captured.headers.authorization).toBe(`Bearer ${compatibleSecrets.ali}`);
      expect(captured.body).toMatchObject({
        model: 'custom-chat-upstream',
        enable_search: true,
        search_options: { forced_search: true, assigned_site_list: ['example.com', 'example.org'] },
        parallel_tool_calls: false,
        tools: [{ type: 'function', function: { name: 'lookup_order' } }],
      });
      expect(captured.body).not.toHaveProperty('tool_choice');
      const payload = unmarshal(result.body) as {
        type: string;
        model: string;
        content: Array<{ type: string; text?: string; name?: string; input?: unknown }>;
        usage: { input_tokens: number; output_tokens: number };
      };
      expect(payload).toMatchObject({
        type: 'message',
        model: 'custom-chat-upstream',
        usage: { input_tokens: 10, output_tokens: 4 },
      });
      expect(payload.content).toEqual(expect.arrayContaining([
        { type: 'text', text: 'ali-converted' },
        expect.objectContaining({ type: 'tool_use', name: 'lookup_order', input: { id: '1' } }),
      ]));
      const row = await waitForLog(result.requestId);
      expect(row).toMatchObject({ model_name: 'claude-ali-converted', prompt_tokens: 10n, completion_tokens: 4n, is_stream: false });
      expect(logOther(row).tool_surcharges).toEqual(expect.arrayContaining([
        { name: 'lookup_order', count: 1, price: 5 },
        { name: 'search_strategy_turbo', count: 1, price: 3 },
      ]));

      const streamed = await postClaude('claude-ali-converted-stream', {
        stream: true,
        tools: [webSearchTool, lookupTool],
        tool_choice: { type: 'tool', name: 'web_search', disable_parallel_tool_use: true },
      });
      expect(streamed.response.status).toBe(200);
      expect(streamed.body.match(/event: message_start/g)).toHaveLength(1);
      expect(streamed.body.match(/event: message_stop/g)).toHaveLength(1);
      expect(streamed.body).toContain('"type":"tool_use"');
      const streamedRequest = upstreamRequests.at(-1)!;
      expect(new URL(streamedRequest.path, upstreamOrigin).pathname).toBe('/ali/compatible-mode/v1/chat/completions');
      expect(streamedRequest.headers['x-dashscope-sse']).toBe('enable');
      expect(streamedRequest.body).toMatchObject({
        model: 'custom-chat-stream-upstream',
        stream: true,
        stream_options: { include_usage: true },
        enable_search: true,
        search_options: { forced_search: true, assigned_site_list: ['example.com', 'example.org'] },
      });
      const streamedRow = await waitForLog(streamed.requestId);
      expect(streamedRow).toMatchObject({ model_name: 'claude-ali-converted-stream', prompt_tokens: 10n, completion_tokens: 4n, is_stream: true });
      expect(logOther(streamedRow).tool_surcharges).toEqual(expect.arrayContaining([
        { name: 'lookup_order', count: 1, price: 5 },
        { name: 'search_strategy_turbo', count: 1, price: 3 },
      ]));
    });
  });
});
