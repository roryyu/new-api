import { INestApplication } from '@nestjs/common';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server, type ServerResponse } from 'node:http';
import { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';

import { createApp } from '../src/app';
import { marshal, unmarshal } from '../src/common/json';
import { loadEnv } from '../src/config/env';
import { DatabaseService } from '../src/db/database';

type Protocol = 'chat' | 'responses' | 'claude' | 'gemini';

interface ConverterCase {
  client: Protocol;
  upstream: Protocol;
  converter: string;
}

interface CapturedRequest {
  path: string;
  headers: Record<string, string | string[] | undefined>;
  body: Record<string, unknown>;
}

const root = path.resolve(__dirname, '..');
const originalEnv = { ...process.env };
const relayKey = 'skadvancedmatrix';
const upstreamKey = 'advanced-matrix-secret';
const initialQuota = 1_000_000_000_000n;
const expectedQuota = 44n;
const incomingPaths: Record<Protocol, string> = {
  chat: '/v1/chat/completions',
  responses: '/v1/responses',
  claude: '/v1/messages',
  gemini: '/v1beta/models/{model}:generateContent',
};
const converters: ConverterCase[] = [
  { client: 'chat', upstream: 'claude', converter: 'openai_chat_completions_to_anthropic_messages' },
  { client: 'chat', upstream: 'responses', converter: 'openai_chat_completions_to_openai_responses' },
  { client: 'chat', upstream: 'gemini', converter: 'openai_chat_completions_to_gemini_generate_content' },
  { client: 'responses', upstream: 'chat', converter: 'openai_responses_to_openai_chat_completions' },
  { client: 'responses', upstream: 'claude', converter: 'openai_responses_to_claude_messages' },
  { client: 'responses', upstream: 'gemini', converter: 'openai_responses_to_gemini_generate_content' },
  { client: 'claude', upstream: 'chat', converter: 'anthropic_messages_to_openai_chat_completions' },
  { client: 'claude', upstream: 'responses', converter: 'claude_messages_to_openai_responses' },
  { client: 'claude', upstream: 'gemini', converter: 'claude_messages_to_gemini_generate_content' },
  { client: 'gemini', upstream: 'chat', converter: 'gemini_generate_content_to_openai_chat_completions' },
  { client: 'gemini', upstream: 'responses', converter: 'gemini_generate_content_to_openai_responses' },
  { client: 'gemini', upstream: 'claude', converter: 'gemini_generate_content_to_claude_messages' },
];
const protocols: Protocol[] = ['chat', 'responses', 'claude', 'gemini'];
const models = converters.flatMap((entry) => [
  `${entry.client}-to-${entry.upstream}`,
  `${entry.client}-to-${entry.upstream}-stream`,
]);
const nativeModels = protocols.map((protocol) => `native-${protocol}`);
const nativeStreamModels = protocols.map((protocol) => `native-${protocol}-stream`);
const allModels = [...models, ...nativeModels, ...nativeStreamModels];
const upstreamModels = Object.fromEntries(allModels.map((model) => [
  model,
  `${model.startsWith('native-') ? model.slice('native-'.length).replace('-stream', '') : model.split('-to-')[1]?.replace('-stream', '')}-upstream`,
]));

let directory = '';
let app: INestApplication;
let gateway: Server;
let upstream: Server;
let origin = '';
let upstreamOrigin = '';
let database: DatabaseService;
let userId = 0;
let tokenId = 0;
const upstreamRequests: CapturedRequest[] = [];

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

function record(value: unknown): Record<string, unknown> {
  expect(value).not.toBeNull();
  expect(typeof value).toBe('object');
  expect(Array.isArray(value)).toBe(false);
  return value as Record<string, unknown>;
}

function array(value: unknown): unknown[] {
  expect(Array.isArray(value)).toBe(true);
  return value as unknown[];
}

function sse(payload: unknown): string {
  return `data: ${marshal(payload)}\n\n`;
}

function claudeSse(type: string, payload: Record<string, unknown>): string {
  return `event: ${type}\ndata: ${marshal(payload)}\n\n`;
}

function sendSse(res: ServerResponse, events: string[]): void {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.write(events.join(''));
  res.end();
}

function chatResponse(model: string): Record<string, unknown> {
  return {
    id: 'chatcmpl-matrix',
    object: 'chat.completion',
    created: 1,
    model,
    choices: [{
      index: 0,
      message: {
        role: 'assistant',
        content: 'Sunny',
        tool_calls: [{
          id: 'call_weather',
          type: 'function',
          function: { name: 'weather', arguments: '{"city":"Paris"}' },
        }],
      },
      finish_reason: 'tool_calls',
    }],
    usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
  };
}

function responsesOutput(): Record<string, unknown>[] {
  return [
    { type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Sunny' }] },
    {
      type: 'function_call',
      id: 'fc_weather',
      call_id: 'call_weather',
      name: 'weather',
      arguments: '{"city":"Paris"}',
      status: 'completed',
    },
  ];
}

function responsesResponse(model: string): Record<string, unknown> {
  return {
    id: 'resp_matrix',
    object: 'response',
    status: 'completed',
    model,
    output: responsesOutput(),
    usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 },
  };
}

function claudeResponse(model: string): Record<string, unknown> {
  return {
    id: 'msg_matrix',
    type: 'message',
    role: 'assistant',
    model,
    content: [
      { type: 'text', text: 'Sunny' },
      { type: 'tool_use', id: 'call_weather', name: 'weather', input: { city: 'Paris' } },
    ],
    stop_reason: 'tool_use',
    usage: { input_tokens: 10, output_tokens: 4 },
  };
}

function geminiResponse(): Record<string, unknown> {
  return {
    candidates: [{
      content: { role: 'model', parts: [
        { text: 'Sunny' },
        { functionCall: { id: 'call_weather', name: 'weather', args: { city: 'Paris' } } },
      ] },
      finishReason: 'TOOL_CALLS',
    }],
    usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 4, totalTokenCount: 14 },
  };
}

function chatStream(model: string): string[] {
  return [
    sse({
      id: 'chatcmpl-matrix',
      object: 'chat.completion.chunk',
      created: 1,
      model,
      choices: [{ index: 0, delta: { role: 'assistant', content: 'Sunny' }, finish_reason: null }],
    }),
    sse({
      id: 'chatcmpl-matrix',
      object: 'chat.completion.chunk',
      created: 1,
      model,
      choices: [{
        index: 0,
        delta: { tool_calls: [{ index: 0, id: 'call_weather', type: 'function', function: { name: 'weather', arguments: '{"city":"Paris"}' } }] },
        finish_reason: 'tool_calls',
      }],
      usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
    }),
    'data: [DONE]\n\n',
  ];
}

function responsesStream(model: string): string[] {
  return [
    sse({ type: 'response.created', response: { id: 'resp_matrix', model } }),
    sse({ type: 'response.output_text.delta', item_id: 'msg_matrix', output_index: 0, content_index: 0, delta: 'Sunny' }),
    sse({ type: 'response.function_call_arguments.delta', item_id: 'fc_weather', output_index: 1, delta: '{"city":"Paris"}' }),
    sse({
      type: 'response.completed',
      response: {
        id: 'resp_matrix',
        object: 'response',
        status: 'completed',
        model,
        output: responsesOutput(),
        usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 },
      },
    }),
  ];
}

function claudeStream(model: string): string[] {
  return [
    claudeSse('message_start', {
      type: 'message_start',
      message: { id: 'msg_matrix', type: 'message', role: 'assistant', model, content: [], usage: { input_tokens: 10, output_tokens: 0 } },
    }),
    claudeSse('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
    claudeSse('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Sunny' } }),
    claudeSse('content_block_stop', { type: 'content_block_stop', index: 0 }),
    claudeSse('content_block_start', {
      type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'call_weather', name: 'weather', input: {} },
    }),
    claudeSse('content_block_delta', {
      type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"city":"Paris"}' },
    }),
    claudeSse('content_block_stop', { type: 'content_block_stop', index: 1 }),
    claudeSse('message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 4 } }),
    claudeSse('message_stop', { type: 'message_stop' }),
  ];
}

function geminiStream(): string[] {
  return [
    sse({ candidates: [{ content: { role: 'model', parts: [{ text: 'Sunny' }] } }] }),
    sse({
      candidates: [{
        content: { role: 'model', parts: [{ functionCall: { id: 'call_weather', name: 'weather', args: { city: 'Paris' } } }] },
        finishReason: 'TOOL_CALLS',
      }],
      usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 4, totalTokenCount: 14 },
    }),
    sse({ usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 4, totalTokenCount: 14 } }),
  ];
}

function clientRequest(protocol: Protocol, model: string, stream: boolean): { path: string; body: Record<string, unknown> } {
  const tools = [{ type: 'function', function: { name: 'weather', description: 'Get weather', parameters: { type: 'object', properties: { city: { type: 'string' } } } } }];
  if (protocol === 'chat') {
    return {
      path: '/v1/chat/completions',
      body: { model, messages: [{ role: 'user', content: 'hi' }], tools, ...(stream ? { stream: true } : {}) },
    };
  }
  if (protocol === 'responses') {
    return {
      path: '/v1/responses',
      body: {
        model,
        input: 'hi',
        tools: [{ type: 'function', name: 'weather', description: 'Get weather', parameters: { type: 'object', properties: { city: { type: 'string' } } } }],
        ...(stream ? { stream: true } : {}),
      },
    };
  }
  if (protocol === 'claude') {
    return {
      path: '/v1/messages',
      body: {
        model,
        messages: [{ role: 'user', content: 'hi' }],
        max_tokens: 32,
        tools: [{ name: 'weather', description: 'Get weather', input_schema: { type: 'object', properties: { city: { type: 'string' } } } }],
        ...(stream ? { stream: true } : {}),
      },
    };
  }
  return {
    path: `/v1beta/models/${encodeURIComponent(model)}:${stream ? 'streamGenerateContent?alt=sse' : 'generateContent'}`,
    body: {
      contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
      tools: [{ functionDeclarations: [{ name: 'weather', description: 'Get weather', parameters: { type: 'object', properties: { city: { type: 'string' } } } }] }],
    },
  };
}

async function post(protocol: Protocol, model: string, stream: boolean, key = relayKey) {
  const request = clientRequest(protocol, model, stream);
  const response = await fetch(`${origin}${request.path}`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${key}`,
      'x-api-key': key,
      'x-goog-api-key': key,
      'content-type': 'application/json',
    },
    body: marshal(request.body),
  });
  return { response, body: await response.text(), requestId: response.headers.get('x-oneapi-request-id') ?? '' };
}

function expectOk(result: { response: { status: number }; body: string }): void {
  if (result.response.status !== 200) throw new Error(`expected 200, received ${result.response.status}: ${result.body}`);
}

async function accountState() {
  const [user, token] = await Promise.all([
    database.main.user.findUniqueOrThrow({ where: { id: userId } }),
    database.main.token.findUniqueOrThrow({ where: { id: tokenId } }),
  ]);
  return { user, token };
}

async function waitForLog(requestId: string) {
  for (let attempt = 0; attempt < 300; attempt += 1) {
    const row = await database.main.log.findFirst({ where: { request_id: requestId, type: 2n } });
    if (row !== null) return row;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`consume log ${requestId} was not written`);
}

function expectVisibleTool(protocol: Protocol, body: string): void {
  const value = record(unmarshal(body));
  if (protocol === 'chat') {
    const choice = record(array(value.choices)[0]);
    const tool = record(array(record(choice.message).tool_calls)[0]);
    expect(record(tool.function).name).toBe('weather');
    return;
  }
  if (protocol === 'responses') {
    const tool = array(value.output).map(record).find((item) => item.type === 'function_call');
    expect(tool).toMatchObject({ name: 'weather', call_id: 'call_weather', arguments: '{"city":"Paris"}' });
    return;
  }
  if (protocol === 'claude') {
    const tool = array(value.content).map(record).find((item) => item.type === 'tool_use');
    expect(tool).toMatchObject({ name: 'weather', id: 'call_weather', input: { city: 'Paris' } });
    return;
  }
  const candidate = record(array(value.candidates)[0]);
  const part = array(record(candidate.content).parts).map(record).find((item) => item.functionCall !== undefined);
  expect(record(part?.functionCall)).toMatchObject({ name: 'weather', id: 'call_weather', args: { city: 'Paris' } });
}

function expectStream(protocol: Protocol, body: string): void {
  expect(body).toContain('weather');
  if (protocol === 'chat') {
    expect(body).toContain('chat.completion.chunk');
    expect(body).toContain('data: [DONE]');
    return;
  }
  if (protocol === 'responses') {
    expect(body).toContain('response.completed');
    expect(body).not.toContain('data: [DONE]');
    return;
  }
  if (protocol === 'claude') {
    expect(body).toContain('event: message_stop');
    expect(body).toContain('input_json_delta');
    expect(body).not.toContain('data: [DONE]');
    return;
  }
  expect(body).toContain('functionCall');
  expect(body).toContain('usageMetadata');
  expect(body).not.toContain('data: [DONE]');
}

function expectUpstreamRequest(entry: ConverterCase | null, protocol: Protocol, model: string, stream: boolean): void {
  expect(upstreamRequests).toHaveLength(1);
  const captured = upstreamRequests[0];
  const mapped = upstreamModels[model];
  const target = entry?.upstream ?? protocol;
  const route = entry === null ? 'native' : 'matrix';
  const routeModel = entry === null ? protocol : entry.converter;
  let expectedPath = `/${route}/${routeModel}/${mapped}`;
  if (target === 'gemini') {
    if (stream && entry !== null && entry.client !== 'claude') expectedPath += ':streamGenerateContent?alt=sse';
    else expectedPath += stream ? ':streamGenerateContent' : ':generateContent';
  }
  expect(captured.path).toBe(expectedPath);
  expect(captured.headers['x-provider-key']).toBe(`route-${upstreamKey}`);
  expect(captured.headers.authorization).toBeUndefined();
  expect(captured.headers['x-api-key']).toBeUndefined();
  expect(captured.headers['x-goog-api-key']).toBeUndefined();
  if (target === 'gemini') {
    expect(array(captured.body.contents).length).toBeGreaterThan(0);
    expect(record(array(captured.body.tools)[0]).functionDeclarations).toBeDefined();
  } else {
    expect(captured.body.model).toBe(mapped);
    expect(record(array(captured.body.tools)[0])).toBeDefined();
  }
  if (target === 'claude') {
    expect(captured.body.max_tokens).toBe(entry === null ? 32 : 8192);
    expect(captured.headers['anthropic-version']).toBe('2023-06-01');
  }
}

async function expectSettlement(result: { requestId: string }, model: string, stream: boolean): Promise<void> {
  const after = await accountState();
  const row = await waitForLog(result.requestId);
  expect(row).toMatchObject({
    model_name: model,
    prompt_tokens: 10n,
    completion_tokens: 4n,
    quota: expectedQuota,
    is_stream: stream,
  });
  expect(after.user.quota).toBeLessThan(initialQuota);
  expect(after.token.remain_quota).toBe(after.user.quota);
}

describe('Advanced Custom cross-protocol relay', () => {
  beforeAll(async () => {
    directory = mkdtempSync(path.join(tmpdir(), 'new-api-advanced-custom-e2e-'));
    const sqlitePath = path.join(directory, 'advanced.db');
    Object.assign(process.env, {
      SESSION_SECRET: 'advanced-custom-e2e-secret',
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
      const segments = pathname.split('/');
      const target = segments[1] === 'native' ? segments[2] : segments[3]?.replace('-upstream', '');
      const model = String(body.model ?? segments.at(-1)?.split(':')[0] ?? '');
      const stream = body.stream === true || pathname.endsWith(':streamGenerateContent');
      upstreamRequests.push({ path: req.url ?? '', headers: req.headers, body });
      res.setHeader('x-request-id', 'advanced-local-request');
      if (stream) {
        if (target === 'chat') sendSse(res, chatStream(model));
        else if (target === 'responses') sendSse(res, responsesStream(model));
        else if (target === 'claude') sendSse(res, claudeStream(model));
        else sendSse(res, geminiStream());
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      if (target === 'chat') res.end(marshal(chatResponse(model)));
      else if (target === 'responses') res.end(marshal(responsesResponse(model)));
      else if (target === 'claude') res.end(marshal(claudeResponse(model)));
      else res.end(marshal(geminiResponse()));
    });
    upstreamOrigin = await listen(upstream);

    const { app: nestApp, expressApp } = await createApp(loadEnv());
    app = nestApp;
    database = app.get(DatabaseService);
    gateway = createServer(expressApp as never);
    origin = await listen(gateway);

    const user = await database.main.user.create({
      data: {
        username: 'advanced-matrix-user',
        password: 'x',
        display_name: '',
        email: '',
        github_id: '',
        discord_id: '',
        oidc_id: '',
        wechat_id: '',
        telegram_id: '',
        aff_code: 'advanced-matrix-aff',
        linux_do_id: '',
        setting: '{}',
        remark: '',
        stripe_customer: '',
        quota: initialQuota,
        created_at: 1n,
      },
    });
    userId = user.id;
    const token = await database.main.token.create({
      data: {
        user_id: userId,
        key: relayKey,
        status: 1,
        name: 'advanced-matrix',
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

    const auth = { type: 'header', name: 'x-provider-key', value: 'route-{api_key}' };
    const routes: Array<Record<string, unknown>> = [];
    for (const entry of converters) {
      for (const stream of [false, true]) {
        const model = `${entry.client}-to-${entry.upstream}${stream ? '-stream' : ''}`;
        let upstreamPath = `/matrix/${entry.converter}/{model}`;
        if (entry.upstream === 'gemini') {
          upstreamPath += stream && entry.client === 'claude' ? ':streamGenerateContent' : ':generateContent';
        }
        routes.push({ incoming_path: incomingPaths[entry.client], upstream_path: upstreamPath, models: [model], converter: entry.converter, auth });
      }
    }
    for (const protocol of protocols) {
      for (const stream of [false, true]) {
        const model = `native-${protocol}${stream ? '-stream' : ''}`;
        let upstreamPath = `/native/${protocol}/{model}`;
        if (protocol === 'gemini') upstreamPath += stream ? ':streamGenerateContent' : ':generateContent';
        routes.push({ incoming_path: incomingPaths[protocol], upstream_path: upstreamPath, models: [model], auth });
      }
    }
    const channel = await database.main.channel.create({
      data: {
        type: 58,
        key: upstreamKey,
        name: 'advanced-matrix-upstream',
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
        model_mapping: marshal(upstreamModels),
        settings: marshal({ advanced_custom: { advanced_routes: routes } }),
      },
    });
    await database.main.ability.createMany({
      data: allModels.map((model) => ({ group: 'default', model, channel_id: channel.id, enabled: true })),
    });
    await database.main.option.createMany({
      data: [
        { key: 'ModelRatio', value: marshal({ ...Object.fromEntries(allModels.map((model) => [model, 2])), ...Object.fromEntries(Object.values(upstreamModels).map((model) => [model, 100])) }) },
        { key: 'CompletionRatio', value: marshal(Object.fromEntries(allModels.map((model) => [model, 3]))) },
        { key: 'GroupRatio', value: marshal({ default: 1 }) },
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
    if (directory !== '') rmSync(directory, { recursive: true, force: true });
    process.env = { ...originalEnv };
  });

  for (const entry of converters) {
    const model = `${entry.client}-to-${entry.upstream}`;
    it(`converts ${entry.converter} responses and tools`, async () => {
      upstreamRequests.length = 0;
      const before = await accountState();
      const result = await post(entry.client, model, false);
      expectOk(result);
      expectVisibleTool(entry.client, result.body);
      expectUpstreamRequest(entry, entry.client, model, false);
      await expectSettlement(result, model, false);
      const after = await accountState();
      expect(before.user.quota - after.user.quota).toBe(expectedQuota);
      expect(before.token.remain_quota - after.token.remain_quota).toBe(expectedQuota);
    });

    it(`converts ${entry.converter} streams and tools`, async () => {
      upstreamRequests.length = 0;
      const streamModel = `${model}-stream`;
      const result = await post(entry.client, streamModel, true);
      expectOk(result);
      expect(result.response.headers.get('content-type')).toContain('text/event-stream');
      expectStream(entry.client, result.body);
      expectUpstreamRequest(entry, entry.client, streamModel, true);
      await expectSettlement(result, streamModel, true);
    });
  }

  for (const protocol of protocols) {
    it(`keeps native ${protocol} requests and responses unchanged`, async () => {
      upstreamRequests.length = 0;
      const model = `native-${protocol}`;
      const result = await post(protocol, model, false);
      expectOk(result);
      expectVisibleTool(protocol, result.body);
      expectUpstreamRequest(null, protocol, model, false);
      await expectSettlement(result, model, false);
    });

    it(`keeps native ${protocol} streams unchanged`, async () => {
      upstreamRequests.length = 0;
      const model = `native-${protocol}-stream`;
      const result = await post(protocol, model, true);
      expectOk(result);
      expectStream(protocol, result.body);
      expectUpstreamRequest(null, protocol, model, true);
      await expectSettlement(result, model, true);
    });
  }

  it('rejects invalid gateway credentials before contacting upstream', async () => {
    upstreamRequests.length = 0;
    const before = await accountState();
    for (const protocol of protocols) {
      const result = await post(protocol, `native-${protocol}`, false, 'sk-missing');
      expect(result.response.status).toBe(401);
    }
    expect(upstreamRequests).toHaveLength(0);
    expect(await accountState()).toEqual(before);
  });
});
