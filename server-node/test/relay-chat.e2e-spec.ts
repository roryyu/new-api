import { INestApplication } from '@nestjs/common';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, request as httpRequest, type IncomingMessage, type Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterAll, afterEach, beforeAll, describe, expect, it } from '@jest/globals';
import { Client } from 'pg';

import { createApp } from '../src/app';
import { marshal, unmarshal } from '../src/common/json';
import { loadEnv } from '../src/config/env';
import { DatabaseService } from '../src/db/database';
import { MAX_QUOTA } from '../src/common/quota-math';
import { count } from '../src/tokenkit/tokenizer';

const root = path.resolve(__dirname, '..');
const originalEnv = { ...process.env };
const pgAdminDsn = process.env.TEST_PG_ADMIN_DSN ?? '';
const pgDatabase = `na_chat_relay_${process.pid}_${randomUUID().slice(0, 8)}`;
const upstreamSecret = 'local-upstream-secret';
const azureModels = [
  'azure-chat',
  'azure-completion',
  'azure-responses',
  'azure-compact',
  'azure-embedding',
  'azure-image',
  'azure-image-edit',
  'azure-edit',
  'azure-moderation',
  'azure-rerank',
  'azure-speech',
  'azure-transcription',
  'azure-translation',
];
const azureModelMapping = Object.fromEntries(azureModels.map((model) => [
  model,
  model === 'azure-chat' ? 'gpt-4.1' : model === 'azure-responses' ? 'gpt-4o-responses' : model.slice('azure-'.length),
]));
const moonshotModels = [
  'moonshot-chat',
  'moonshot-chat-other',
  'moonshot-completion',
  'moonshot-responses',
  'moonshot-rerank',
  'moonshot-embedding',
  'moonshot-cache-choice',
  'moonshot-stream-cache',
];
const moonshotModelMapping = {
  'moonshot-chat': 'kimi-k2.6',
  'moonshot-chat-other': 'kimi-k2.5',
  'moonshot-completion': 'kimi-k2.6',
  'moonshot-responses': 'kimi-k3',
  'moonshot-rerank': 'reranker',
  'moonshot-embedding': 'embedding',
  'moonshot-cache-choice': 'kimi-k2.6-cache-choice',
  'moonshot-stream-cache': 'kimi-k2.6-stream-cache',
};
const xaiModels = [
  'xai-chat',
  'xai-completion',
  'xai-search',
  'xai-mini',
  'xai-responses',
  'xai-image',
  'xai-stream',
  'xai-stream-estimate',
];
const xaiModelMapping = {
  'xai-chat': 'grok-4',
  'xai-completion': 'grok-4',
  'xai-search': 'grok-4-search',
  'xai-mini': 'grok-3-mini-high',
  'xai-responses': 'grok-4-responses',
  'xai-image': 'grok-imagine-image',
  'xai-stream': 'grok-4-stream',
  'xai-stream-estimate': 'grok-4-stream-estimate',
};
const xinferenceModels = ['xinference-chat', 'xinference-rerank', 'xinference-embedding'];
const submodelModels = ['submodel-chat', 'submodel-completion', 'submodel-stream'];
const jinaModels = ['jina-embedding', 'jina-rerank'];
const openRouterModels = [
  'openrouter-chat',
  'openrouter-completion',
  'openrouter-enterprise',
  'openrouter-enterprise-fail',
  'openrouter-text-estimate',
  'openrouter-stream-fallback',
  'openrouter-stream-estimate',
];
const openRouterModelMapping = {
  'openrouter-chat': 'gpt-5@effort:high',
  'openrouter-completion': 'openai/gpt-4o-mini',
  'openrouter-enterprise': 'openai/gpt-5:enterprise',
  'openrouter-enterprise-fail': 'openai/gpt-5:enterprise-fail',
  'openrouter-text-estimate': 'openai/gpt-4o-mini:text-estimate',
  'openrouter-stream-fallback': 'openai/gpt-4o-mini:fallback',
  'openrouter-stream-estimate': 'openai/gpt-4o-mini:estimate',
};
const models = [
  'gpt-4o',
  'gpt-4o-mini',
  'gpt-5',
  ...xaiModels,
  ...xinferenceModels,
  ...submodelModels,
  ...jinaModels,
  ...openRouterModels,
  'deepseek-relay',
  'gpt-4o-fail',
  'gpt-4o-retry',
  'gpt-4o-custom-retry',
  'gpt-4o-priority-retry',
  'gpt-4o-gateway-timeout',
  'gpt-4o-bad-json',
  'gpt-4o-cross-retry',
  'gpt-4o-cut',
  'gpt-4o-hold',
  'relay-clamp',
  'gpt-4o-responses',
  'gpt-4o-responses-fail',
  'gpt-4o-responses-cut',
  'gpt-4o-responses-estimate',
  'gpt-4o-responses-failed-stream',
  'gpt-4o-compact',
  'gpt-4o-compact-mapped',
  'gpt-4o-compact-estimate',
  'gpt-4o-compact-fixed',
  'gpt-4o-compact-fail',
  'gpt-4o-edit',
  'gpt-4o-edit-estimate',
  'gpt-4o-edit-fail',
  'gpt-4o-embedding',
  'gpt-4o-embedding-fail',
  'gpt-4o-embedding-estimate',
  'gpt-image-1',
  'image-fixed',
  'image-fixed-fail',
  'image-fixed-one',
  'image-fixed-object',
  'image-fixed-split',
  'image-fixed-empty',
  'image-fixed-many',
  'image-token',
  'image-expr',
  'image-expr-one',
  'image-expr-flat',
  'image-stream',
  'image-stream-cut',
  'image-stream-over',
  'dall-e-2',
  'dall-e-3',
  'tts-1',
  'tts-stream',
  'tts-stream-cut',
  'tts-fallback',
  'tts-fail',
  'whisper-1',
  'whisper-usage',
  'whisper-fail',
  'audio-fixed',
  'audio-fixed-fail',
  'gpt-4o-completion',
  'gpt-4o-completion-estimate',
  'gpt-4o-completion-fail',
  'text-moderation-latest',
  'rerank-model',
  'siliconflow-chat',
  'siliconflow-embedding',
  'siliconflow-rerank',
  'siliconflow-rerank-invalid',
  'siliconflow-rerank-negative',
  'siliconflow-image',
  'siliconflow-image-one',
  'siliconflow-image-empty',
  'siliconflow-image-over',
  ...moonshotModels,
  ...azureModels,
];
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
let responsesUserId = 0;
let responsesTokenId = 0;
let embeddingUserId = 0;
let embeddingTokenId = 0;
let imageUserId = 0;
let imageTokenId = 0;
let audioUserId = 0;
let audioTokenId = 0;
let coreUserId = 0;
let coreTokenId = 0;
let channelId = 0;
let deepseekChannelId = 0;
let siliconFlowChannelId = 0;
let moonshotChannelId = 0;
let xaiChannelId = 0;
let xinferenceChannelId = 0;
let submodelChannelId = 0;
let jinaChannelId = 0;
let openRouterChannelId = 0;
let azureChannelId = 0;
const upstreamRequests: Array<{ path: string; body: Record<string, unknown> }> = [];
const upstreamRequestHeaders: Array<Record<string, string>> = [];
const upstreamRawRequests: Array<{ path: string; body: string; headers: Record<string, string> }> = [];
let upstreamGate: { entered: Promise<void>; wait: Promise<void>; markEntered: () => void } | null = null;

const emptyUser = {
  username: 'relay-user',
  password: 'x',
  display_name: '',
  email: '',
  github_id: '',
  discord_id: '',
  oidc_id: '',
  wechat_id: '',
  telegram_id: '',
  aff_code: 'relay-e2e-aff',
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

async function postChat(key: string, model: string, stream = false, acceptLanguage = 'en') {
  const response = await fetch(`${origin}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${key}`,
      'content-type': 'application/json',
      'accept-language': acceptLanguage,
    },
    body: marshal({ model, messages: [{ role: 'user', content: 'hi' }], stream }),
  });
  return { response, body: await response.text() };
}

async function postChatRequest(key: string, body: Record<string, unknown>) {
  const response = await fetch(`${origin}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: marshal(body),
  });
  return { response, body: await response.text() };
}

async function postResponses(key: string, model: string, stream = false, fields: Record<string, unknown> = {}) {
  const response = await fetch(`${origin}/v1/responses`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: marshal({ model, input: 'hi', stream, ...fields }),
  });
  return { response, body: await response.text() };
}

/**
 * fetch (undici) always sends a wildcard Accept header, which the gateway
 * forwards just like the original forwards the client Accept. node:http sends no Accept
 * at all, so this exercises the adaptor's own default Accept header (see Codex).
 */
function postResponsesWithoutAccept(key: string, model: string, fields: Record<string, unknown> = {}): Promise<{ status: number; body: string; requestId: string }> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(`${origin}/v1/responses`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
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
    request.end(marshal({ model, input: 'hi', stream: false, ...fields }));
  });
}

async function postCompact(key: string, model: string, fields: Record<string, unknown> = {}) {
  const response = await fetch(`${origin}/v1/responses/compact`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: marshal({ model, ...fields }),
  });
  return { response, body: await response.text() };
}

async function postEmbeddings(key: string, model: string, fields: Record<string, unknown> = {}) {
  const response = await fetch(`${origin}/v1/embeddings`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: marshal({ model, input: ['hello', 'world'], ...fields }),
  });
  return { response, body: await response.text() };
}

async function postImages(key: string, model: string, fields: Record<string, unknown> = {}) {
  const response = await fetch(`${origin}/v1/images/generations`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: marshal({ model, prompt: 'a cat', ...fields }),
  });
  return { response, body: await response.text() };
}

async function postTextEndpoint(
  key: string,
  endpoint: 'completions' | 'moderations' | 'edits' | 'rerank',
  body: Record<string, unknown>,
) {
  const response = await fetch(`${origin}/v1/${endpoint}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: marshal(body),
  });
  return { response, body: await response.text() };
}

async function postRawTool(
  endpoint: 'alpha/search' | 'tools/search' | 'tools/fetch',
  body: string,
  key = 'skrawtoolse2e',
) {
  const response = await fetch(`${origin}/v1/${endpoint}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body,
  });
  return { response, body: await response.text() };
}

async function postImageEdit(
  key: string,
  model: string,
  fields: Record<string, string> = {},
  files: Array<[string, Buffer, string, string?]> = [['image', Buffer.from('image-bytes'), 'application/octet-stream', 'input.png']],
) {
  const form = new FormData();
  form.set('model', model);
  for (const [name, value] of Object.entries(fields)) form.set(name, value);
  for (const [name, bytes, type, filename = name] of files) {
    form.append(name, new Blob([new Uint8Array(bytes)], { type }), filename);
  }
  const response = await fetch(`${origin}/v1/images/edits`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}` },
    body: form,
  });
  return { response, body: await response.text() };
}

async function postSpeech(key: string, model: string, fields: Record<string, unknown> = {}) {
  const response = await fetch(`${origin}/v1/audio/speech`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: marshal({ model, input: 'hello', voice: 'alloy', ...fields }),
  });
  return { response, body: Buffer.from(await response.arrayBuffer()) };
}

async function postAudioForm(
  key: string,
  endpoint: 'transcriptions' | 'translations',
  model: string,
  files: Array<[string, Buffer, string]> = [['sample.wav', wavBuffer(), 'audio/wav']],
  fields: Record<string, string> = {},
) {
  const form = new FormData();
  form.set('model', model);
  for (const [name, value] of Object.entries(fields)) form.set(name, value);
  for (const [name, bytes, type] of files) form.append('file', new Blob([new Uint8Array(bytes)], { type }), name);
  const response = await fetch(`${origin}/v1/audio/${endpoint}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}` },
    body: form,
  });
  return { response, body: await response.text() };
}

async function abortImageStream(key: string, model: string, n: number): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const request = httpRequest(`${origin}/v1/images/generations`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    }, (response: IncomingMessage) => {
      resolve(response.headers['x-oneapi-request-id'] as string);
      response.once('data', () => request.destroy());
    });
    request.on('error', reject);
    request.end(marshal({ model, prompt: 'a cat', n, stream: true }));
  });
}

async function accountState(id = userId, keyId = tokenId, ownerChannelId = channelId) {
  const [user, token, channel] = await Promise.all([
    database.main.user.findUniqueOrThrow({ where: { id } }),
    database.main.token.findUniqueOrThrow({ where: { id: keyId } }),
    database.main.channel.findUniqueOrThrow({ where: { id: ownerChannelId } }),
  ]);
  return { user, token, channel };
}

async function configureRateLimit(
  totalCount: number,
  successCount: number,
  groups: Record<string, [number, number]> = {},
): Promise<void> {
  const values = {
    ModelRequestRateLimitEnabled: 'true',
    ModelRequestRateLimitDurationMinutes: '1',
    ModelRequestRateLimitCount: String(totalCount),
    ModelRequestRateLimitSuccessCount: String(successCount),
    ModelRequestRateLimitGroup: marshal(groups),
  };
  for (const [key, value] of Object.entries(values)) {
    await database.main.option.upsert({
      where: { key },
      create: { key, value },
      update: { value },
    });
  }
}

async function configureRetry(times: number, statusCodes?: string): Promise<void> {
  const values = [
    { key: 'RetryTimes', value: String(times) },
    ...(statusCodes === undefined ? [] : [{ key: 'AutomaticRetryStatusCodes', value: statusCodes }]),
  ];
  for (const value of values) {
    await database.main.option.upsert({
      where: { key: value.key },
      create: value,
      update: { value: value.value },
    });
  }
}

async function createRateLimitIdentity(name: string, key: string, tokenGroup = 'default', userGroup = 'default') {
  const user = await database.main.user.create({
    data: { ...emptyUser, username: name, aff_code: `${name}-aff`, group: userGroup, quota: 1_000_000n },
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
      remain_quota: 1_000_000n,
      unlimited_quota: false,
      model_limits_enabled: false,
      model_limits: '',
      group: tokenGroup,
      cross_group_retry: false,
      auto_groups: '',
      allow_user_quota_query: false,
    },
  });
  return token;
}

async function waitForConsumeLog(requestId: string) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const row = await database.main.log.findFirst({ where: { request_id: requestId, type: 2n } });
    if (row !== null) return row;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`consume log ${requestId} was not written`);
}

describe('the real chat relay', () => {
  beforeAll(async () => {
    directory = mkdtempSync(path.join(tmpdir(), 'new-api-relay-e2e-'));
    const sqlitePath = path.join(directory, 'relay.db');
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
      SESSION_SECRET: 'relay-e2e-secret',
      SQL_DSN: sqlDsn,
      LOG_SQL_DSN: '',
      SQLITE_PATH: sqlitePath,
      REDIS_CONN_STRING: '',
      AZURE_DEFAULT_API_VERSION: '2025-04-01-preview',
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
      const rawBody = Buffer.concat(chunks);
      const pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
      const audioSpeech = pathname.endsWith('/audio/speech');
      const audioTranscription = pathname.endsWith('/audio/transcriptions') || pathname.includes('/audio-native/');
      const audioTranslation = pathname.endsWith('/audio/translations');
      const imageEdit = pathname.endsWith('/images/edits');
      let request: { model?: string; stream?: boolean; stream_format?: string; response_format?: string } & Record<string, unknown>;
      if (audioSpeech) {
        request = unmarshal(rawBody.toString('utf8')) as typeof request;
      } else if (audioTranscription || audioTranslation || imageEdit) {
        const form = await new Response(rawBody, { headers: { 'content-type': req.headers['content-type'] ?? '' } }).formData();
        const fileNames = imageEdit ? ['image', 'image[]', 'mask', 'markup'] : ['file'];
        const files: Array<{ field: string; name: string; type: string; bytes: string }> = [];
        for (const field of fileNames) {
          for (const value of form.getAll(field)) {
            if (!(value instanceof File)) continue;
            files.push({
              field,
              name: value.name,
              type: value.type,
              bytes: Buffer.from(await value.arrayBuffer()).toString('base64'),
            });
          }
        }
        request = {
          model: typeof form.get('model') === 'string' ? form.get('model') as string : undefined,
          language: typeof form.get('language') === 'string' ? form.get('language') as string : undefined,
          response_format: typeof form.get('response_format') === 'string' ? form.get('response_format') as string : undefined,
          prompt: typeof form.get('prompt') === 'string' ? form.get('prompt') as string : undefined,
          n: typeof form.get('n') === 'string' ? form.get('n') as string : undefined,
          stream: form.get('stream') === 'true',
          files,
          ...(imageEdit ? {} : { fileCount: files.length, firstFile: files[0]?.name ?? '' }),
        };
      } else {
        request = unmarshal(rawBody.toString('utf8')) as { model?: string; stream?: boolean } & Record<string, unknown>;
      }
      upstreamRequests.push({ path: req.url ?? '', body: request });
      upstreamRequestHeaders.push(Object.fromEntries(
        Object.entries(req.headers)
          .filter((entry): entry is [string, string] => typeof entry[1] === 'string')
          .map(([name, value]) => [name, value]),
      ));
      const alphaSearch = pathname.endsWith('/alpha/search') || pathname.includes('/alpha/') || pathname.includes('/alpha-native/');
      const toolsSearch = pathname.endsWith('/tools/search');
      const toolsFetch = pathname.endsWith('/tools/fetch');
      if (alphaSearch || toolsSearch || toolsFetch) {
        upstreamRawRequests.push({
          path: req.url ?? '',
          body: rawBody.toString('utf8'),
          headers: Object.fromEntries(
            Object.entries(req.headers)
              .filter((entry): entry is [string, string] => typeof entry[1] === 'string')
              .map(([name, value]) => [name, value]),
          ),
        });
        res.setHeader('x-request-id', 'local-upstream-request');
        if (request.id === 'alpha-error') {
          res.writeHead(429, { 'content-type': 'application/json' });
          res.end(marshal({ error: { message: `alpha rejected ${upstreamSecret}` } }));
          return;
        }
        if ((toolsSearch || toolsFetch) && request.query === 'error') {
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end(marshal({ error: { message: `tool rejected ${upstreamSecret}` } }));
          return;
        }
        if (request.id === 'alpha-arbitrary' || request.query === 'invalid') {
          res.writeHead(200, { 'content-type': 'text/plain' });
          res.end('not-json\n{"results":[]}');
          return;
        }
        if (request.stream === true) {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.end('data: {"id":"alpha-stream"}\n\n');
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        if (toolsFetch) {
          res.end(request.query === 'empty' ? '{ "content": "" }' : '{ "content": "page body" }');
        } else {
          res.end(request.query === 'empty' ? '{ "results": [] }' : '{  "results": [{"title":"result"}] }');
        }
        return;
      }
      const responses = pathname.endsWith('/responses') || pathname.includes('/responses-native/');
      const compact = pathname.endsWith('/responses/compact');
      const edits = pathname.endsWith('/edits');
      const embeddings = pathname.endsWith('/embeddings');
      const completions = pathname.endsWith('/completions') && !pathname.endsWith('/chat/completions');
      const moderations = pathname.endsWith('/moderations');
      const rerank = pathname.endsWith('/rerank') || pathname.includes('/rerank-native/');
      const images = pathname.endsWith('/images/generations') || imageEdit;
      res.setHeader('x-request-id', 'local-upstream-request');
      if (pathname.startsWith('/openrouter/')) {
        if (request.stream === true) {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          if (request.model === 'openai/gpt-4o-mini:fallback') {
            res.write(`data: ${marshal({
              id: 'chatcmpl-openrouter',
              model: request.model,
              choices: [{ index: 0, delta: { content: 'hello' }, finish_reason: null }],
            })}\n\n`);
            res.write(`data: ${marshal({
              id: 'chatcmpl-openrouter',
              model: request.model,
              choices: [],
              usage: { prompt_tokens: 7, completion_tokens: 2, total_tokens: 9 },
            })}\n\n`);
            res.write(`data: ${marshal({
              id: 'chatcmpl-openrouter',
              model: request.model,
              choices: [],
              usage: {},
            })}\n\n`);
          } else {
            res.write(`data: ${marshal({
              id: 'chatcmpl-openrouter',
              model: request.model,
              choices: [{
                index: 0,
                delta: {
                  tool_calls: [
                    { index: 0, function: { name: 'lookup', arguments: '{}' } },
                    { index: 1, function: { name: 'lookup', arguments: '{}' } },
                  ],
                },
                finish_reason: null,
              }],
            })}\n\n`);
          }
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }
        const chat = pathname.endsWith('/chat/completions');
        const estimate = request.model === 'openai/gpt-4o-mini:text-estimate';
        const payload = {
          id: chat ? 'chatcmpl-openrouter' : 'cmpl-openrouter',
          object: chat ? 'chat.completion' : 'text_completion',
          created: 123,
          model: request.model,
          choices: chat
            ? [{
              index: 0,
              message: {
                role: 'assistant',
                content: 'hello',
                ...(estimate ? { reasoning_content: 'think' } : {}),
              },
              finish_reason: 'stop',
            }]
            : [{ index: 0, text: 'hello', finish_reason: 'stop' }],
          usage: estimate
            ? { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }
            : { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
        };
        res.writeHead(200, { 'content-type': 'application/json' });
        if (request.model === 'openai/gpt-5:enterprise-fail') {
          res.end(marshal({ success: false, error: { message: 'enterprise rejected' } }));
        } else if (request.model === 'openai/gpt-5:enterprise') {
          res.end(marshal({ success: true, data: payload }));
        } else {
          res.end(marshal(payload));
        }
        return;
      }
      if (request.model === 'codex-responses-fail') {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(marshal({ error: { message: `codex rejected ${req.headers.authorization} ${req.headers['chatgpt-account-id']}` } }));
        return;
      }
      if (request.model === 'deepseek-chat-fail') {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(marshal({ error: { message: `deepseek rejected ${req.headers.authorization}` } }));
        return;
      }
      if (request.model === 'gpt-4o-hold' && upstreamGate !== null) {
        const gate = upstreamGate;
        gate.markEntered();
        await gate.wait;
      }
      if (request.model === 'gpt-4o-retry' &&
        upstreamRequests.filter((entry) => entry.body.model === 'gpt-4o-retry').length === 1) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(marshal({ error: { message: 'retry once' } }));
        return;
      }
      if (request.model === 'gpt-4o-custom-retry' &&
        upstreamRequests.filter((entry) => entry.body.model === 'gpt-4o-custom-retry').length === 1) {
        res.writeHead(418, { 'content-type': 'application/json' });
        res.end(marshal({ error: { message: 'custom retry status' } }));
        return;
      }
      if (request.model === 'gpt-4o-gateway-timeout') {
        res.writeHead(504, { 'content-type': 'application/json' });
        res.end(marshal({ error: { message: 'gateway timeout' } }));
        return;
      }
      if (request.model === 'gpt-4o-bad-json') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{invalid-json');
        return;
      }
      if (request.model === 'gpt-4o-cross-retry' && !pathname.startsWith('/vip/')) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(marshal({ error: { message: 'default group failure' } }));
        return;
      }
      if (request.model === 'gpt-4o-priority-retry' && !pathname.startsWith('/secondary/')) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(marshal({ error: { message: 'primary channel failure' } }));
        return;
      }
      if (
        request.model === 'gpt-4o-fail' ||
        request.model === 'gpt-4o-completion-fail' ||
        request.model === 'gpt-4o-compact-fail' ||
        request.model === 'gpt-4o-edit-fail' ||
        request.model === 'gpt-4o-embedding-fail' ||
        request.model === 'image-fixed-fail' ||
        request.model === 'tts-fail' ||
        request.model === 'whisper-fail' ||
        request.model === 'audio-fixed-fail'
      ) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(marshal({ error: { message: `local failure ${upstreamSecret}` } }));
        return;
      }
      if (audioSpeech) {
        if (request.stream_format === 'sse') {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write(`data: ${marshal({
            type: 'speech.audio.delta',
            audio: 'YQ==',
            usage: {
              input_tokens: 4,
              output_tokens: 8,
              total_tokens: 12,
              input_tokens_details: { text_tokens: 4 },
              output_tokens_details: { audio_tokens: 8 },
            },
          })}\n\n`);
          if (request.model === 'tts-stream-cut') setTimeout(() => res.destroy(), 100);
          else {
            res.write('data: [DONE]\n\n');
            res.end();
          }
          return;
        }
        const audio = request.model === 'tts-fallback'
          ? Buffer.alloc(2_500)
          : request.response_format === 'pcm' ? Buffer.alloc(48_000) : wavBuffer();
        res.writeHead(200, { 'content-type': request.response_format === 'pcm' ? 'audio/pcm' : 'audio/wav' });
        res.end(audio);
        return;
      }
      if (audioTranscription || audioTranslation) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(marshal({
          text: 'hello',
          ...(request.model === 'whisper-usage'
            ? { usage: { prompt_tokens: 12, completion_tokens: 0, total_tokens: 12 } }
            : {}),
        }));
        return;
      }
      if (images) {
        const usage = {
          input_tokens: 10,
          output_tokens: 4,
          total_tokens: 14,
          input_tokens_details: { text_tokens: 7, image_tokens: 3 },
          output_tokens_details: { image_tokens: 4 },
        };
        if (request.stream === true && request.model?.startsWith('image-stream') === true) {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          const completed = request.model === 'image-stream-over' ? 4 : request.model === 'image-stream' ? 2 : 1;
          const events = Array.from({ length: completed }, (_, index) =>
            `data: ${marshal({
              type: imageEdit ? 'image_edit.completed' : 'image_generation.completed',
              created_at: 123,
              b64_json: `aW1hZ2Ut${index}`,
              usage,
            })}\n\n`,
          ).join('');
          res.write(events);
          if (request.model === 'image-stream') {
            res.write('data: [DONE]\n\n');
            res.end();
          } else {
            setTimeout(() => res.destroy(), 100);
          }
          return;
        }

        const requested = typeof request.batch_size === 'number'
          ? request.batch_size
          : typeof request.n === 'number'
            ? request.n
            : typeof request.n === 'string' && /^\d+$/.test(request.n) ? Number(request.n) : 1;
        let data: unknown = Array.from({ length: requested }, (_, index) => ({ url: `https://img.example/${index}.png` }));
        if (request.model === 'image-fixed-one' || request.model === 'image-expr-one' || request.model === 'siliconflow-image-one') {
          data = [{ url: 'https://img.example/one.png' }];
        }
        if (request.model === 'siliconflow-image-empty') data = [{ revised_prompt: 'no payload' }];
        if (request.model === 'siliconflow-image-over') {
          data = Array.from({ length: 5 }, (_, index) => ({ url: `https://img.example/over-${index}.png` }));
        }
        if (request.model === 'image-fixed-object') data = { url: 'https://img.example/object.png' };
        if (request.model === 'image-fixed-split') {
          data = [{ url: 'https://img.example/split.png' }, { b64_json: 'aW1hZ2U=' }, { revised_prompt: 'empty' }];
        }
        if (request.model === 'image-fixed-empty') data = [{ revised_prompt: 'empty' }];
        if (request.model === 'image-fixed-many') {
          data = [{ url: 'https://img.example/1.png' }, { url: 'https://img.example/2.png' }];
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(marshal({ created: 123, data, usage }));
        return;
      }
      if (rerank) {
        res.writeHead(200, { 'content-type': 'application/json' });
        if (pathname.includes('/rerank-native/sglang/')) {
          res.end(marshal([{ index: 1, score: 0.9, document: 'ignored', meta_info: { prompt_tokens: 5 } }]));
          return;
        }
        if (request.model?.startsWith('xinference-') === true) {
          res.end(marshal({
            results: [
              { index: 0, relevance_score: 0.9, document: '', ignored: true },
              { index: 1, relevance_score: 0.2, document: { text: 'second' } },
            ],
            ignored: true,
          }));
          return;
        }
        if (request.model?.startsWith('siliconflow-') === true) {
          res.end(marshal({
            results: [
              { index: 0, relevance_score: 0.9, document: { text: 'first' }, ignored: true },
              { index: 1, relevance_score: 0.2 },
            ],
            meta: {
              tokens: {
                input_tokens: request.model === 'siliconflow-rerank-invalid'
                  ? 'invalid'
                  : request.model === 'siliconflow-rerank-negative' ? -1 : 12,
                output_tokens: 3,
              },
            },
            usage: { prompt_tokens: 999, completion_tokens: 999, total_tokens: 1998 },
            ignored: true,
          }));
          return;
        }
        res.end(marshal({
          model: request.model,
          results: [
            { index: 0, relevance_score: 0.9, document: { text: 'first' }, ignored: true },
            { index: 1, relevance_score: 0.2 },
          ],
          usage: { prompt_tokens: 999, completion_tokens: 0, total_tokens: 14, ignored: true },
          ignored: true,
        }));
        return;
      }
      if (moderations) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(marshal({
          id: 'modr-local',
          model: request.model,
          results: [{ flagged: false, categories: { hate: false }, category_scores: { hate: 0.01 } }],
          usage: { prompt_tokens: 10, completion_tokens: 0, total_tokens: 10 },
        }));
        return;
      }
      if (completions) {
        if (request.stream === true) {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write(`data: ${marshal({
            id: 'cmpl-local',
            model: request.model,
            choices: [{ index: 0, text: 'hello', finish_reason: null }],
            ...(request.model === 'gpt-4o-completion-estimate' ? {} : { usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 } }),
          })}\n\n`);
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(marshal({
          id: 'cmpl-local',
          object: 'text_completion',
          created: 123,
          model: request.model,
          choices: [{ index: 0, text: 'hello', finish_reason: 'stop' }],
          usage: request.model === 'gpt-4o-completion-estimate'
            ? { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }
            : { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
        }));
        return;
      }
      if (compact) {
        const output = [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'hello' }] }];
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(marshal({
          id: 'cmp-local',
          object: 'response.compaction',
          output,
          ...(request.model === 'gpt-4o-compact-estimate' || request.model === 'gpt-4o-compact-fixed'
            ? {}
            : { usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 } }),
        }));
        return;
      }
      if (responses) {
        const azureResponses = request.model === 'gpt-4o-responses' && typeof req.headers['api-key'] === 'string';
        const output = azureResponses
          ? [{ type: 'web_search_call' }, { type: 'web_search_call' }, { type: 'web_search_call' }]
          : [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'hello' }] }];
        const toolUsage = azureResponses ? { tool_usage: { web_search: { num_requests: 5.9 } } } : {};
        const usage = {
          input_tokens: 10,
          output_tokens: 4,
          total_tokens: 14,
          ...(request.model === 'grok-4-responses'
            ? { server_side_tool_usage_details: { web_search_calls: 2, x_posts_fetched: 4, x_users_fetched: 3 } }
            : {}),
        };
        if (request.model === 'gpt-4o-responses-fail') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(marshal({ status: 'failed', error: { message: `local failure ${upstreamSecret}` } }));
          return;
        }
        if (request.stream === true) {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          if (request.model === 'gpt-4o-responses-failed-stream') {
            res.write(`data: ${marshal({ type: 'response.created', response: { model: request.model } })}\n\n`);
            res.write(`data: ${marshal({ type: 'response.failed', response: { status: 'failed', output: [] } })}\n\n`);
            res.end();
            return;
          }
          if (request.model === 'gpt-4o-responses-cut') {
            res.write(`data: ${marshal({ type: 'response.output_text.delta', delta: 'hello' })}\n\n`);
            setTimeout(() => res.destroy(), 20);
            return;
          }
          if (request.model !== 'gpt-4o-responses-estimate') {
            res.write(`data: ${marshal({ type: 'response.output_text.delta', delta: 'hello' })}\n\n`);
          }
          res.write(`data: ${marshal({
            type: 'response.completed',
            response: {
              status: 'completed',
              output,
              ...toolUsage,
              ...(request.model === 'gpt-4o-responses-estimate' ? {} : { usage }),
            },
          })}\n\n`);
          res.end();
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(marshal({
          id: 'resp-local',
          status: 'completed',
          model: request.model,
          output,
          ...toolUsage,
          ...(request.model === 'gpt-4o-responses-estimate' ? {} : { usage }),
        }));
        return;
      }
      if (embeddings) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(marshal({
          object: 'list',
          data: [{ object: 'embedding', index: 0, embedding: [0.1, 0.2] }],
          model: request.model,
          ...(request.model === 'gpt-4o-embedding-estimate'
            ? {}
            : { usage: { prompt_tokens: 10, total_tokens: 10 } }),
        }));
        return;
      }
      if (edits) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(marshal({
          object: 'edit',
          choices: [{ index: 0, text: 'hello', finish_reason: 'stop' }],
          usage: request.model === 'gpt-4o-edit-estimate'
            ? { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }
            : { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
        }));
        return;
      }
      if (request.stream === true) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const cacheChoice = request.model === 'kimi-k2.6-stream-cache';
        const xaiEstimate = request.model === 'grok-4-stream-estimate';
        const chunk = {
          id: 'chatcmpl-local',
          choices: [{
            index: 0,
            delta: xaiEstimate
              ? { tool_calls: [
                { function: { name: 'lookup', arguments: '{}' } },
                { function: { name: 'lookup', arguments: '{}' } },
              ] }
              : { content: 'hello' },
            finish_reason: null,
            ...(cacheChoice ? { usage: { cached_tokens: 7 } } : {}),
          }],
          ...(xaiEstimate ? {} : {
            usage: {
              prompt_tokens: 10,
              completion_tokens: request.model?.startsWith('grok-') ? 99 : 4,
              total_tokens: 14,
              ...(request.model?.startsWith('grok-') ? { completion_tokens_details: { reasoning_tokens: 3 } } : {}),
              ...(cacheChoice ? { cached_tokens: 6, prompt_cache_hit_tokens: 5 } : {}),
            },
          }),
        };
        res.write(`data: ${marshal(chunk)}\n\n`);
        if (request.model === 'gpt-4o-cut') {
          setTimeout(() => res.destroy(), 20);
        } else {
          res.write('data: [DONE]\n\n');
          res.end();
        }
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      const cacheChoice = request.model === 'kimi-k2.6-cache-choice';
      res.end(marshal({
        id: 'chatcmpl-local',
        choices: [{
          index: 0,
          message: { role: 'assistant', content: 'hello' },
          finish_reason: 'stop',
          ...(cacheChoice ? { usage: { cached_tokens: 7 } } : {}),
        }],
        usage: {
          prompt_tokens: 10,
          completion_tokens: request.model === 'relay-clamp' ? MAX_QUOTA : request.model?.startsWith('grok-') ? 99 : 4,
          total_tokens: request.model === 'relay-clamp' ? MAX_QUOTA + 10 : 14,
          ...(request.model?.startsWith('grok-') ? { completion_tokens_details: { reasoning_tokens: 3 } } : {}),
          ...(cacheChoice ? { cached_tokens: 6, prompt_cache_hit_tokens: 5 } : {}),
        },
      }));
    });
    upstreamOrigin = await listen(upstream);

    const { app: nestApp, expressApp } = await createApp(loadEnv());
    app = nestApp;
    database = app.get(DatabaseService);
    gateway = createServer(expressApp as never);
    origin = await listen(gateway);

    const user = await database.main.user.create({ data: { ...emptyUser, quota: 100_000n } });
    userId = user.id;
    const token = await database.main.token.create({
      data: {
        user_id: userId,
        key: 'skrelaye2ekey',
        status: 1,
        name: 'relay-e2e',
        created_time: 1n,
        accessed_time: 1n,
        expired_time: -1n,
        remain_quota: 100_000n,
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
    const responsesToken = await createRateLimitIdentity('responses-user', 'skresponsese2e');
    responsesUserId = responsesToken.user_id;
    responsesTokenId = responsesToken.id;
    const embeddingToken = await createRateLimitIdentity('embedding-user', 'skembeddinge2e');
    embeddingUserId = embeddingToken.user_id;
    embeddingTokenId = embeddingToken.id;
    const imageToken = await createRateLimitIdentity('image-user', 'skimagee2e');
    imageUserId = imageToken.user_id;
    imageTokenId = imageToken.id;
    const audioToken = await createRateLimitIdentity('audio-user', 'skaudioe2e');
    audioUserId = audioToken.user_id;
    audioTokenId = audioToken.id;
    const coreToken = await createRateLimitIdentity('core-user', 'skcoree2e');
    coreUserId = coreToken.user_id;
    coreTokenId = coreToken.id;
    const channel = await database.main.channel.create({
      data: {
        type: 1,
        key: upstreamSecret,
        name: 'local-upstream',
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
        model_mapping: marshal({ 'gpt-5': 'gpt-5.4@effort:low@temperature:0.7@topp:0.8' }),
        settings: '{}',
      },
    });
    channelId = channel.id;
    await database.main.ability.createMany({
      data: ['default', 'vip', 'svip'].flatMap((group) =>
        models.filter((model) =>
          model !== 'deepseek-relay' &&
          model !== 'gpt-4o-cross-retry' &&
          // The priority-retry test owns this model with its own channels; a
          // core-channel ability here would randomly win the lower-priority
          // retry leg.
          model !== 'gpt-4o-priority-retry' &&
          !model.startsWith('siliconflow-') &&
          !model.startsWith('moonshot-') &&
          !model.startsWith('xai-') &&
          !model.startsWith('xinference-') &&
          !model.startsWith('submodel-') &&
          !model.startsWith('jina-') &&
          !model.startsWith('openrouter-') &&
          !model.startsWith('azure-'),
        ).map((model) => ({ group, model, channel_id: channelId, enabled: true })),
      ),
    });
    const deepseekChannel = await database.main.channel.create({
      data: {
        type: 43,
        key: upstreamSecret,
        name: 'deepseek-reasoning-upstream',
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
        model_mapping: marshal({ 'deepseek-relay': 'deepseek-v4-flash' }),
        settings: '{}',
      },
    });
    deepseekChannelId = deepseekChannel.id;
    await database.main.ability.createMany({
      data: ['default', 'vip', 'svip'].map((group) => ({ group, model: 'deepseek-relay', channel_id: deepseekChannelId, enabled: true })),
    });
    const siliconFlowChannel = await database.main.channel.create({
      data: {
        type: 40,
        key: upstreamSecret,
        name: 'siliconflow-upstream',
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
        settings: '{}',
      },
    });
    siliconFlowChannelId = siliconFlowChannel.id;
    await database.main.ability.createMany({
      data: ['default', 'vip', 'svip'].flatMap((group) =>
        models.filter((model) => model.startsWith('siliconflow-')).map((model) => ({ group, model, channel_id: siliconFlowChannelId, enabled: true })),
      ),
    });
    const moonshotChannel = await database.main.channel.create({
      data: {
        type: 25,
        key: 'moonshot-upstream-secret',
        name: 'moonshot-upstream',
        created_time: 1n,
        test_time: 0n,
        response_time: 0,
        base_url: `${upstreamOrigin}/moonshot/`,
        balance: 0,
        balance_updated_time: 0n,
        other: '{}',
        models: '',
        other_info: '',
        channel_info: {},
        model_mapping: marshal(moonshotModelMapping),
        settings: '{}',
      },
    });
    moonshotChannelId = moonshotChannel.id;
    await database.main.ability.createMany({
      data: ['default', 'vip', 'svip'].flatMap((group) =>
        moonshotModels.map((model) => ({ group, model, channel_id: moonshotChannelId, enabled: true })),
      ),
    });
    const xaiChannel = await database.main.channel.create({
      data: {
        type: 48,
        key: 'xai-upstream-secret',
        name: 'xai-upstream',
        created_time: 1n,
        test_time: 0n,
        response_time: 0,
        base_url: `${upstreamOrigin}/xai/`,
        balance: 0,
        balance_updated_time: 0n,
        other: '{}',
        models: '',
        other_info: '',
        channel_info: {},
        model_mapping: marshal(xaiModelMapping),
        settings: '{}',
      },
    });
    xaiChannelId = xaiChannel.id;
    await database.main.ability.createMany({
      data: ['default', 'vip', 'svip'].flatMap((group) =>
        xaiModels.map((model) => ({ group, model, channel_id: xaiChannelId, enabled: true })),
      ),
    });
    const openaiCompatibleChannelIds: Record<string, number> = {};
    const openaiCompatibleChannels = [
      {
        type: 47,
        prefix: 'xinference',
        key: 'xinference-upstream-secret',
        models: xinferenceModels,
        headerOverride: { Authorization: 'Bearer override', 'X-Xinference': 'yes' },
      },
      {
        type: 53,
        prefix: 'submodel',
        key: 'submodel-upstream-secret',
        models: submodelModels,
        headerOverride: { Authorization: 'Bearer override' },
      },
      {
        type: 38,
        prefix: 'jina',
        key: 'jina-upstream-secret',
        models: jinaModels,
        headerOverride: { Authorization: 'Bearer override' },
      },
    ];
    for (const definition of openaiCompatibleChannels) {
      const channel = await database.main.channel.create({
        data: {
          type: definition.type,
          key: definition.key,
          name: `${definition.prefix}-upstream`,
          created_time: 1n,
          test_time: 0n,
          response_time: 0,
          base_url: `${upstreamOrigin}/${definition.prefix}`,
          balance: 0,
          balance_updated_time: 0n,
          other: '{}',
          models: '',
          other_info: '',
          channel_info: {},
          model_mapping: marshal(Object.fromEntries(definition.models.map((model) => [model, `${model}-upstream`]))),
          header_override: marshal(definition.headerOverride),
          settings: '{}',
        },
      });
      openaiCompatibleChannelIds[definition.prefix] = channel.id;
      await database.main.ability.createMany({
        data: ['default', 'vip', 'svip'].flatMap((group) =>
          definition.models.map((model) => ({ group, model, channel_id: channel.id, enabled: true })),
        ),
      });
    }
    xinferenceChannelId = openaiCompatibleChannelIds.xinference;
    submodelChannelId = openaiCompatibleChannelIds.submodel;
    jinaChannelId = openaiCompatibleChannelIds.jina;
    const openRouterChannel = await database.main.channel.create({
      data: {
        type: 20,
        key: 'openrouter-upstream-secret',
        name: 'openrouter-upstream',
        created_time: 1n,
        test_time: 0n,
        response_time: 0,
        base_url: `${upstreamOrigin}/openrouter/`,
        balance: 0,
        balance_updated_time: 0n,
        other: '{}',
        models: '',
        other_info: '',
        channel_info: {},
        model_mapping: marshal(openRouterModelMapping),
        header_override: marshal({ 'X-OpenRouter-Title': 'Custom E2E' }),
        settings: '{}',
      },
    });
    openRouterChannelId = openRouterChannel.id;
    await database.main.ability.createMany({
      data: ['default', 'vip', 'svip'].flatMap((group) =>
        openRouterModels.map((model) => ({ group, model, channel_id: openRouterChannelId, enabled: true })),
      ),
    });
    const azureChannel = await database.main.channel.create({
      data: {
        type: 3,
        key: upstreamSecret,
        name: 'azure-upstream',
        created_time: BigInt(Date.parse('2025-05-10T00:00:00Z') / 1000),
        test_time: 0n,
        response_time: 0,
        base_url: upstreamOrigin,
        balance: 0,
        balance_updated_time: 0n,
        other: '2025-04-01-preview',
        models: '',
        other_info: '',
        channel_info: {},
        model_mapping: marshal(azureModelMapping),
        settings: '{}',
      },
    });
    azureChannelId = azureChannel.id;
    await database.main.ability.createMany({
      data: ['default', 'vip', 'svip'].flatMap((group) =>
        azureModels.map((model) => ({ group, model, channel_id: azureChannelId, enabled: true })),
      ),
    });
    await database.main.option.create({
      data: {
        key: 'ModelRatio',
        value: marshal(Object.fromEntries(models.map((model) => [model, model === 'relay-clamp' ? 10_000 : 1.25]))),
      },
    });
    const fixedImageModels = [
      'gpt-image-1',
      'image-fixed',
      'image-fixed-fail',
      'image-fixed-one',
      'image-fixed-object',
      'image-fixed-split',
      'image-fixed-empty',
      'image-fixed-many',
      'image-stream',
      'image-stream-cut',
      'image-stream-over',
      'dall-e-2',
      'dall-e-3',
      'audio-fixed',
      'audio-fixed-fail',
      'gpt-4o-compact-fixed',
      'siliconflow-image',
      'siliconflow-image-one',
      'siliconflow-image-empty',
      'siliconflow-image-over',
    ];
    await database.main.option.createMany({
      data: [
        {
          key: 'ModelPrice',
          value: marshal(Object.fromEntries(fixedImageModels.map((model) => [model, 0.02]))),
        },
        {
          key: 'billing_setting.billing_mode',
          value: marshal({ 'image-expr': 'tiered_expr', 'image-expr-one': 'tiered_expr', 'image-expr-flat': 'tiered_expr' }),
        },
        {
          key: 'billing_setting.billing_expr',
          value: marshal({
            'image-expr': 'tier("image", fixed(0.01)) * image_count',
            'image-expr-one': 'tier("image", fixed(0.01)) * image_count',
            'image-expr-flat': 'tier("request", fixed(0.01))',
          }),
        },
        { key: 'CacheRatio', value: marshal({ 'moonshot-cache-choice': 0.5, 'moonshot-stream-cache': 0.5 }) },
        { key: 'AudioRatio', value: marshal({ 'tts-stream': 2, 'tts-stream-cut': 2 }) },
        { key: 'AudioCompletionRatio', value: marshal({ 'tts-stream': 3, 'tts-stream-cut': 3 }) },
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
    upstreamRequestHeaders.length = 0;
    await database.main.channel.update({
      where: { id: channelId },
      data: { model_mapping: marshal({ 'gpt-5': 'gpt-5.4@effort:low@temperature:0.7@topp:0.8' }) },
    });
    await database.main.channel.update({
      where: { id: deepseekChannelId },
      data: { model_mapping: marshal({ 'deepseek-relay': 'deepseek-v4-flash' }), setting: '{}' },
    });
    await database.main.channel.update({
      where: { id: siliconFlowChannelId },
      data: { model_mapping: '{}', setting: '{}' },
    });
    await database.main.channel.update({
      where: { id: moonshotChannelId },
      data: { model_mapping: marshal(moonshotModelMapping), setting: '{}', settings: '{}', header_override: '{}' },
    });
    await database.main.channel.update({
      where: { id: openRouterChannelId },
      data: {
        model_mapping: marshal(openRouterModelMapping),
        settings: '{}',
        header_override: marshal({ 'X-OpenRouter-Title': 'Custom E2E' }),
      },
    });
    await database.main.channel.update({
      where: { id: azureChannelId },
      data: {
        model_mapping: marshal(azureModelMapping),
        other: '2025-04-01-preview',
        settings: '{}',
        created_time: BigInt(Date.parse('2025-05-10T00:00:00Z') / 1000),
      },
    });
    await database.main.option.upsert({
      where: { key: 'global' },
      create: { key: 'global', value: '{}' },
      update: { value: '{}' },
    });
    await database.main.option.upsert({
      where: { key: 'ModelRequestRateLimitEnabled' },
      create: { key: 'ModelRequestRateLimitEnabled', value: 'false' },
      update: { value: 'false' },
    });
  });

  it('rejects an invalid relay token without reaching upstream', async () => {
    const { response, body } = await postChat('sk-not-a-real-token', 'gpt-4o');
    expect(response.status).toBe(401);
    expect(unmarshal(body)).toEqual({
      error: { message: 'Invalid token', type: 'invalid_request_error', param: '', code: 'invalid_api_key' },
    });
  });

  it('settles a non-stream response by actual minus reserved quota and records its log', async () => {
    const before = await accountState();
    const { response, body } = await postChat('skrelaye2ekey', 'gpt-4o');
    expect(response.status).toBe(200);
    expect(response.headers.get('x-upstream-request-id')).toBe('local-upstream-request');
    expect((unmarshal(body) as { choices: Array<{ message: { content: string } }> }).choices[0].message.content).toBe('hello');

    const after = await accountState();
    expect(before.user.quota - after.user.quota).toBe(33n);
    expect(after.user.used_quota - before.user.used_quota).toBe(33n);
    expect(after.user.request_count - before.user.request_count).toBe(1);
    expect(before.token.remain_quota - after.token.remain_quota).toBe(33n);
    expect(after.token.used_quota - before.token.used_quota).toBe(33n);
    expect(after.channel.used_quota - before.channel.used_quota).toBe(33n);

    const row = await waitForConsumeLog(response.headers.get('x-oneapi-request-id') ?? '');
    expect(row).toMatchObject({
      user_id: BigInt(userId),
      token_id: BigInt(tokenId),
      channel_id: BigInt(channelId),
      type: 2n,
      model_name: 'gpt-4o',
      quota: 33n,
      prompt_tokens: 10n,
      completion_tokens: 4n,
      is_stream: false,
      upstream_request_id: 'local-upstream-request',
      ip: '',
    });
  });

  it('forwards a complete SSE response and settles its captured usage', async () => {
    const before = await accountState();
    const { response, body } = await postChat('skrelaye2ekey', 'gpt-4o-mini', true);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    expect(body).toContain('"content":"hello"');
    expect(body).toContain('data: [DONE]');

    const after = await accountState();
    expect(before.user.quota - after.user.quota).toBe(33n);
    const row = await waitForConsumeLog(response.headers.get('x-oneapi-request-id') ?? '');
    expect(row).toMatchObject({ quota: 33n, prompt_tokens: 10n, completion_tokens: 4n, is_stream: true });
  });

  it('applies mapped chat modifiers over origin controls and bills the decorated origin model', async () => {
    const model = 'gpt-5@thinking:adaptive@temperature:0.1@topp:0.3';
    const { response } = await postChatRequest('skrelaye2ekey', {
      model,
      messages: [{ role: 'user', content: 'hi' }],
      temperature: 1,
      top_p: 1,
      reasoning: { effort: 'max', summary: 'auto' },
      reasoning_effort: 'max',
    });
    expect(response.status).toBe(200);
    expect(upstreamRequests).toHaveLength(1);
    expect(upstreamRequests[0].body).toMatchObject({
      model: 'gpt-5.4',
      temperature: 0.7,
      top_p: 0.8,
      reasoning_effort: 'low',
      reasoning: { summary: 'auto' },
    });
    expect(upstreamRequests[0].body.reasoning).not.toHaveProperty('effort');
    const row = await waitForConsumeLog(response.headers.get('x-oneapi-request-id') ?? '');
    expect(row).toMatchObject({ model_name: model, quota: 53n });
  });

  it('parses legacy OpenAI effort suffixes before channel mapping', async () => {
    await database.main.channel.update({
      where: { id: channelId },
      data: { model_mapping: marshal({ 'gpt-5': 'gpt-5.4' }) },
    });
    const { response } = await postChatRequest('skrelaye2ekey', {
      model: 'gpt-5-high',
      messages: [{ role: 'user', content: 'hi' }],
      reasoning_effort: 'low',
    });
    expect(response.status).toBe(200);
    expect(upstreamRequests[0].body).toMatchObject({ model: 'gpt-5.4', reasoning_effort: 'high' });
    const row = await waitForConsumeLog(response.headers.get('x-oneapi-request-id') ?? '');
    expect(row).toMatchObject({ model_name: 'gpt-5-high', quota: 53n });
  });

  it('rewrites Responses reasoning while preserving unrelated reasoning members', async () => {
    const model = 'gpt-5@thinking:adaptive@effort:high@temperature:0@topp:0.9';
    const { response } = await postResponses('skresponsese2e', model, false, {
      reasoning: { effort: 'max', summary: 'auto', custom: true },
    });
    expect(response.status).toBe(200);
    expect(upstreamRequests.at(-1)?.body).toMatchObject({
      model: 'gpt-5.4',
      temperature: 0.7,
      top_p: 0.8,
      reasoning: { effort: 'low', summary: 'auto', custom: true },
    });
    const row = await waitForConsumeLog(response.headers.get('x-oneapi-request-id') ?? '');
    expect(row).toMatchObject({ model_name: model, quota: 53n });
  });

  it('converts mapped DeepSeek suffixes for OpenAI chat without discarding unrelated reasoning', async () => {
    for (const fixture of [
      { suffix: '-none', thinking: 'disabled', effort: '' },
      { suffix: '-low', thinking: 'enabled', effort: 'low' },
      { suffix: '-max', thinking: 'enabled', effort: 'max' },
    ]) {
      await database.main.channel.update({
        where: { id: deepseekChannelId },
        data: { model_mapping: marshal({ 'deepseek-relay': `deepseek-v4-flash${fixture.suffix}` }) },
      });
      const { response } = await postChatRequest('skrelaye2ekey', {
        model: 'deepseek-relay',
        messages: [{ role: 'user', content: 'hi' }],
        reasoning: { exclude: true },
      });
      expect(response.status).toBe(200);
      expect(upstreamRequests.at(-1)?.body).toMatchObject({
        model: 'deepseek-v4-flash',
        thinking: { type: fixture.thinking },
        reasoning: { exclude: true },
      });
      if (fixture.effort === '') expect(upstreamRequests.at(-1)?.body).not.toHaveProperty('reasoning_effort');
      else expect(upstreamRequests.at(-1)?.body).toHaveProperty('reasoning_effort', fixture.effort);
      const row = await waitForConsumeLog(response.headers.get('x-oneapi-request-id') ?? '');
      expect(row).toMatchObject({ model_name: 'deepseek-relay', quota: 18n });
    }
  });

  it('normalizes explicit DeepSeek chat effort and removes conflicting OpenRouter reasoning', async () => {
    const model = 'deepseek-relay@thinking:adaptive@effort:xhigh';
    const { response } = await postChatRequest('skrelaye2ekey', {
      model,
      messages: [{ role: 'user', content: 'hi' }],
      reasoning: { effort: 'low', exclude: true },
    });
    expect(response.status).toBe(200);
    expect(upstreamRequests[0].body).toMatchObject({
      model: 'deepseek-v4-flash',
      thinking: { type: 'enabled' },
      reasoning_effort: 'xhigh',
    });
    expect(upstreamRequests[0].body).not.toHaveProperty('reasoning');
    const row = await waitForConsumeLog(response.headers.get('x-oneapi-request-id') ?? '');
    expect(row).toMatchObject({ model_name: model, quota: 18n });
  });

  it('lets explicit disabled intent override a DeepSeek Responses suffix', async () => {
    await database.main.channel.update({
      where: { id: deepseekChannelId },
      data: { model_mapping: marshal({ 'deepseek-relay': 'deepseek-v4-flash-max' }) },
    });
    const model = 'deepseek-relay@effort:none';
    const { response } = await postResponses('skresponsese2e', model, false, {
      reasoning: { effort: 'high', summary: 'auto' },
    });
    expect(response.status).toBe(200);
    expect(upstreamRequests.at(-1)?.body).toMatchObject({
      model: 'deepseek-v4-flash',
      reasoning: { effort: 'none', summary: 'auto' },
    });
    const row = await waitForConsumeLog(response.headers.get('x-oneapi-request-id') ?? '');
    expect(row).toMatchObject({ model_name: model, quota: 18n });
  });

  it('rolls back the wallet reservation when the limited token cannot cover it', async () => {
    const limitedUser = await database.main.user.create({
      data: { ...emptyUser, username: 'limited-user', aff_code: 'limited-e2e-aff', quota: 100_000n },
    });
    const limitedToken = await database.main.token.create({
      data: {
        user_id: limitedUser.id,
        key: 'sklimitede2ekey',
        status: 1,
        name: 'limited',
        created_time: 1n,
        accessed_time: 1n,
        expired_time: -1n,
        remain_quota: 1n,
        unlimited_quota: false,
        model_limits_enabled: false,
        model_limits: '',
        group: 'default',
        cross_group_retry: false,
        auto_groups: '',
        allow_user_quota_query: false,
      },
    });
    const { response, body } = await postChat(limitedToken.key, 'relay-clamp');
    expect(response.status).toBe(403);
    expect((unmarshal(body) as { error: { code: string } }).error.code).toBe('insufficient_quota');
    const stored = await database.main.user.findUniqueOrThrow({ where: { id: limitedUser.id } });
    expect(stored.quota).toBe(100_000n);
    expect(stored.used_quota).toBe(0n);
  });

  it('refunds a reservation when upstream rejects before the response starts', async () => {
    const before = await accountState();
    const { response, body } = await postChat('skrelaye2ekey', 'gpt-4o-fail');
    expect(response.status).toBe(500);
    expect(body).toContain('[REDACTED]');
    expect(body).not.toContain(upstreamSecret);
    const after = await accountState();
    expect(after.user.quota).toBe(before.user.quota);
    expect(after.user.used_quota).toBe(before.user.used_quota);
    expect(after.token.remain_quota).toBe(before.token.remain_quota);
    expect(after.token.used_quota).toBe(before.token.used_quota);
    expect(await database.main.log.count({ where: { request_id: response.headers.get('x-oneapi-request-id') ?? '' } })).toBe(0);
  });

  it('retries a failed attempt and settles only the successful reservation', async () => {
    await configureRetry(1);
    const before = await accountState();
    try {
      const { response } = await postChat('skrelaye2ekey', 'gpt-4o-retry');
      expect(response.status).toBe(200);
      expect(upstreamRequests).toHaveLength(2);
      const row = await waitForConsumeLog(response.headers.get('x-oneapi-request-id') ?? '');
      expect(row).toMatchObject({ quota: 33n, prompt_tokens: 10n, completion_tokens: 4n });
      const after = await accountState();
      expect(before.user.quota - after.user.quota).toBe(33n);
      expect(after.user.used_quota - before.user.used_quota).toBe(33n);
      expect(before.token.remain_quota - after.token.remain_quota).toBe(33n);
      expect(after.user.request_count - before.user.request_count).toBe(1);
      expect(after.channel.used_quota - before.channel.used_quota).toBe(33n);
      expect(await database.main.log.count({ where: { request_id: response.headers.get('x-oneapi-request-id') ?? '' } })).toBe(1);
    } finally {
      await database.main.option.deleteMany({ where: { key: { in: ['RetryTimes', 'AutomaticRetryStatusCodes'] } } });
    }
  });

  it('retries a custom configured status code', async () => {
    await configureRetry(1, '418');
    const before = await accountState();
    try {
      const { response } = await postChat('skrelaye2ekey', 'gpt-4o-custom-retry');
      expect(response.status).toBe(200);
      expect(upstreamRequests).toHaveLength(2);
      const row = await waitForConsumeLog(response.headers.get('x-oneapi-request-id') ?? '');
      expect(row).toMatchObject({ quota: 33n, prompt_tokens: 10n, completion_tokens: 4n });
      const after = await accountState();
      expect(before.user.quota - after.user.quota).toBe(33n);
      expect(before.token.remain_quota - after.token.remain_quota).toBe(33n);
      expect(await database.main.log.count({ where: { request_id: response.headers.get('x-oneapi-request-id') ?? '' } })).toBe(1);
    } finally {
      await database.main.option.deleteMany({ where: { key: { in: ['RetryTimes', 'AutomaticRetryStatusCodes'] } } });
    }
  });

  it('stops at the retry budget and refunds every failed attempt', async () => {
    await configureRetry(2);
    const before = await accountState();
    try {
      const { response } = await postChat('skrelaye2ekey', 'gpt-4o-fail');
      expect(response.status).toBe(500);
      expect(upstreamRequests).toHaveLength(3);
      const after = await accountState();
      expect(after.user.quota).toBe(before.user.quota);
      expect(after.user.used_quota).toBe(before.user.used_quota);
      expect(after.token.remain_quota).toBe(before.token.remain_quota);
      expect(after.token.used_quota).toBe(before.token.used_quota);
      expect(await database.main.log.count({ where: { request_id: response.headers.get('x-oneapi-request-id') ?? '' } })).toBe(0);
    } finally {
      await database.main.option.deleteMany({ where: { key: { in: ['RetryTimes', 'AutomaticRetryStatusCodes'] } } });
    }
  });

  it.each([
    { model: 'gpt-4o-gateway-timeout', status: 504, code: 'upstream_error' },
    { model: 'gpt-4o-bad-json', status: 502, code: 'bad_response_body' },
  ])('does not retry $model', async ({ model, status, code }) => {
    await configureRetry(2);
    const before = await accountState();
    try {
      const { response, body } = await postChat('skrelaye2ekey', model);
      expect(response.status).toBe(status);
      expect(unmarshal(body)).toMatchObject({ error: { code } });
      expect(upstreamRequests).toHaveLength(1);
      const after = await accountState();
      expect(after.user.quota).toBe(before.user.quota);
      expect(after.token.remain_quota).toBe(before.token.remain_quota);
    } finally {
      await database.main.option.deleteMany({ where: { key: { in: ['RetryTimes', 'AutomaticRetryStatusCodes'] } } });
    }
  });

  it('does not retry an administrator-pinned channel', async () => {
    const token = await createRateLimitIdentity('pinned-retry', 'skpinnedretry');
    await database.main.user.update({ where: { id: token.user_id }, data: { role: 10 } });
    await configureRetry(2);
    try {
      const { response } = await postChat(`${token.key}-${channelId}`, 'gpt-4o-retry');
      expect(response.status).toBe(500);
      expect(upstreamRequests).toHaveLength(1);
    } finally {
      await database.main.option.deleteMany({ where: { key: { in: ['RetryTimes', 'AutomaticRetryStatusCodes'] } } });
    }
  });

  it('retries into the next lower-priority channel', async () => {
    const channels = [];
    for (const [name, priority] of [['primary', 10n], ['secondary', 0n]] as const) {
      channels.push(await database.main.channel.create({
        data: {
          type: 1,
          key: upstreamSecret,
          name: `priority-retry-${name}`,
          created_time: 1n,
          test_time: 0n,
          response_time: 0,
          base_url: `${upstreamOrigin}/${name}`,
          balance: 0,
          balance_updated_time: 0n,
          other: '{}',
          models: '',
          other_info: '',
          channel_info: {},
          model_mapping: '',
          settings: '{}',
        },
      }));
    }
    await database.main.ability.createMany({
      data: channels.map((channel, index) => ({
        group: 'default',
        model: 'gpt-4o-priority-retry',
        channel_id: channel.id,
        enabled: true,
        priority: index === 0 ? 10n : 0n,
        weight: 0n,
      })),
    });
    await configureRetry(1);
    try {
      const { response } = await postChat('skrelaye2ekey', 'gpt-4o-priority-retry');
      expect(response.status).toBe(200);
      expect(upstreamRequests).toHaveLength(2);
      expect(upstreamRequests[0].path.startsWith('/primary/')).toBe(true);
      expect(upstreamRequests[1].path.startsWith('/secondary/')).toBe(true);
      const row = await waitForConsumeLog(response.headers.get('x-oneapi-request-id') ?? '');
      expect(row).toMatchObject({ channel_id: BigInt(channels[1].id), quota: 33n });
      const [primary, secondary] = await Promise.all([
        database.main.channel.findUniqueOrThrow({ where: { id: channels[0].id } }),
        database.main.channel.findUniqueOrThrow({ where: { id: channels[1].id } }),
      ]);
      expect(primary.used_quota).toBe(0n);
      expect(secondary.used_quota).toBe(33n);
    } finally {
      await database.main.option.deleteMany({ where: { key: { in: ['RetryTimes', 'AutomaticRetryStatusCodes'] } } });
      await database.main.ability.deleteMany({ where: { model: 'gpt-4o-priority-retry' } });
      await database.main.channel.deleteMany({ where: { id: { in: channels.map((channel) => channel.id) } } });
    }
  });

  it.each([
    { suffix: 'off', crossGroupRetry: false, status: 500, calls: 2 },
    { suffix: 'on', crossGroupRetry: true, status: 200, calls: 3 },
  ])('applies auto-group retry budgets when cross_group_retry=$crossGroupRetry', async ({ suffix, crossGroupRetry, status, calls }) => {
    const token = await createRateLimitIdentity(`cross-retry-${suffix}`, `skcrossretry${suffix}`, 'auto');
    await database.main.token.update({
      where: { id: token.id },
      data: { auto_groups: marshal(['default', 'vip']), cross_group_retry: crossGroupRetry },
    });
    const channels = [];
    for (const [name, baseUrl] of [['default', upstreamOrigin], ['vip', `${upstreamOrigin}/vip`]]) {
      channels.push(await database.main.channel.create({
        data: {
          type: 1,
          key: upstreamSecret,
          name: `cross-retry-${name}`,
          created_time: 1n,
          test_time: 0n,
          response_time: 0,
          base_url: baseUrl,
          balance: 0,
          balance_updated_time: 0n,
          other: '{}',
          models: '',
          other_info: '',
          channel_info: {},
          model_mapping: '',
          settings: '{}',
        },
      }));
    }
    await database.main.ability.createMany({
      data: channels.map((channel, index) => ({
        group: index === 0 ? 'default' : 'vip',
        model: 'gpt-4o-cross-retry',
        channel_id: channel.id,
        enabled: true,
        priority: 0n,
        weight: 0n,
      })),
    });
    await configureRetry(1);
    await database.main.option.upsert({
      where: { key: 'UserUsableGroups' },
      create: { key: 'UserUsableGroups', value: marshal({ auto: 'Auto', default: 'Default', vip: 'VIP' }) },
      update: { value: marshal({ auto: 'Auto', default: 'Default', vip: 'VIP' }) },
    });
    try {
      const { response } = await postChat(token.key, 'gpt-4o-cross-retry');
      expect(response.status).toBe(status);
      expect(upstreamRequests).toHaveLength(calls);
      expect(upstreamRequests.slice(-1)[0].path.startsWith('/vip/')).toBe(crossGroupRetry);
      if (crossGroupRetry) {
        const row = await waitForConsumeLog(response.headers.get('x-oneapi-request-id') ?? '');
        expect(row).toMatchObject({ group: 'vip', quota: 33n });
      }
    } finally {
      await database.main.option.deleteMany({ where: { key: { in: ['RetryTimes', 'AutomaticRetryStatusCodes', 'UserUsableGroups'] } } });
      await database.main.ability.deleteMany({ where: { model: 'gpt-4o-cross-retry' } });
      await database.main.channel.deleteMany({ where: { id: { in: channels.map((channel) => channel.id) } } });
    }
  });

  it.each([
    { name: 'exhausted', update: { remain_quota: 0n }, status: 4 },
  ])('persists the $name token status after authentication rejects it', async ({ name, update, status }) => {
    const token = await createRateLimitIdentity(`token${name}`, `sktoken${name}`);
    await database.main.token.update({ where: { id: token.id }, data: update });
    const requestCount = upstreamRequests.length;

    const { response, body } = await postChat(token.key, 'gpt-4o');

    expect(response.status).toBe(401);
    expect(unmarshal(body)).toMatchObject({ error: { code: 'invalid_api_key' } });
    expect(upstreamRequests).toHaveLength(requestCount);
    expect(await database.main.token.findUniqueOrThrow({ where: { id: token.id } })).toMatchObject({ status });
  });

  it('bills received usage after a started stream is interrupted', async () => {
    const before = await accountState();
    const requestId = await new Promise<string>((resolve, reject) => {
      const request = httpRequest(`${origin}/v1/chat/completions`, {
        method: 'POST',
        headers: { authorization: 'Bearer skrelaye2ekey', 'content-type': 'application/json' },
      }, (response: IncomingMessage) => {
        resolve(response.headers['x-oneapi-request-id'] as string);
        response.once('data', () => request.destroy());
      });
      request.on('error', reject);
      request.end(marshal({ model: 'gpt-4o-cut', messages: [{ role: 'user', content: 'hi' }], stream: true }));
    });
    const row = await waitForConsumeLog(requestId);
    expect(row).toMatchObject({ quota: 33n, prompt_tokens: 10n, completion_tokens: 4n, is_stream: true });
    const after = await accountState();
    expect(before.user.quota - after.user.quota).toBe(33n);
    expect(before.token.remain_quota - after.token.remain_quota).toBe(33n);
  });

  it('clamps an oversized settlement and stores the audit only in admin metadata', async () => {
    const before = await accountState();
    const { response } = await postChat('skrelaye2ekey', 'relay-clamp');
    expect(response.status).toBe(200);
    const row = await waitForConsumeLog(response.headers.get('x-oneapi-request-id') ?? '');
    expect(row.quota).toBe(BigInt(MAX_QUOTA));
    const other = unmarshal(row.other) as {
      quota_saturation?: unknown;
      admin_info: { quota_saturation: { kind: string; clamped: number } };
    };
    expect(other.quota_saturation).toBeUndefined();
    expect(other.admin_info.quota_saturation).toMatchObject({ kind: 'overflow', clamped: MAX_QUOTA });
    const after = await accountState();
    expect(before.user.quota - after.user.quota).toBe(BigInt(MAX_QUOTA));
    expect(before.token.remain_quota - after.token.remain_quota).toBe(BigInt(MAX_QUOTA));
  });

  it('validates Responses input and max_output_tokens before contacting upstream', async () => {
    const before = await accountState(responsesUserId, responsesTokenId);
    const missingInput = await fetch(`${origin}/v1/responses`, {
      method: 'POST',
      headers: { authorization: 'Bearer skresponsese2e', 'content-type': 'application/json' },
      body: marshal({ model: 'gpt-4o-responses' }),
    });
    expect(missingInput.status).toBe(400);
    expect(unmarshal(await missingInput.text())).toMatchObject({ error: { param: 'input' } });

    const oversized = await postResponses('skresponsese2e', 'gpt-4o-responses', false, {
      max_output_tokens: 1_073_741_824,
    });
    expect(oversized.response.status).toBe(400);
    expect(unmarshal(oversized.body)).toMatchObject({ error: { param: 'max_output_tokens' } });
    const after = await accountState(responsesUserId, responsesTokenId);
    expect(after.user.quota).toBe(before.user.quota);
    expect(after.user.used_quota).toBe(before.user.used_quota);
  });

  it('relays and settles a non-stream Responses response', async () => {
    const before = await accountState(responsesUserId, responsesTokenId);
    const { response, body } = await postResponses('skresponsese2e', 'gpt-4o-responses');
    expect(response.status).toBe(200);
    expect(response.headers.get('x-upstream-request-id')).toBe('local-upstream-request');
    expect(unmarshal(body)).toMatchObject({
      status: 'completed',
      output: [{ content: [{ type: 'output_text', text: 'hello' }] }],
    });

    const after = await accountState(responsesUserId, responsesTokenId);
    expect(before.user.quota - after.user.quota).toBe(33n);
    expect(before.token.remain_quota - after.token.remain_quota).toBe(33n);
    const row = await waitForConsumeLog(response.headers.get('x-oneapi-request-id') ?? '');
    expect(row).toMatchObject({
      quota: 33n,
      prompt_tokens: 10n,
      completion_tokens: 4n,
      is_stream: false,
      model_name: 'gpt-4o-responses',
    });
  });

  it('forwards Responses SSE and settles terminal response usage', async () => {
    const before = await accountState(responsesUserId, responsesTokenId);
    const { response, body } = await postResponses('skresponsese2e', 'gpt-4o-responses', true);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    expect(body).toContain('response.output_text.delta');
    expect(body).toContain('response.completed');

    const after = await accountState(responsesUserId, responsesTokenId);
    expect(before.user.quota - after.user.quota).toBe(33n);
    const row = await waitForConsumeLog(response.headers.get('x-oneapi-request-id') ?? '');
    expect(row).toMatchObject({ quota: 33n, prompt_tokens: 10n, completion_tokens: 4n, is_stream: true });
  });

  it('refunds a Responses reservation when HTTP 200 carries a failed response', async () => {
    const before = await accountState(responsesUserId, responsesTokenId);
    const { response, body } = await postResponses('skresponsese2e', 'gpt-4o-responses-fail');
    expect(response.status).toBe(502);
    expect(body).toContain('[REDACTED]');
    expect(body).not.toContain(upstreamSecret);
    const after = await accountState(responsesUserId, responsesTokenId);
    expect(after.user.quota).toBe(before.user.quota);
    expect(after.user.used_quota).toBe(before.user.used_quota);
    expect(after.token.remain_quota).toBe(before.token.remain_quota);
    expect(after.token.used_quota).toBe(before.token.used_quota);
  });

  it('estimates Responses usage after a started stream is interrupted', async () => {
    const before = await accountState(responsesUserId, responsesTokenId);
    const requestId = await new Promise<string>((resolve, reject) => {
      const request = httpRequest(`${origin}/v1/responses`, {
        method: 'POST',
        headers: { authorization: 'Bearer skresponsese2e', 'content-type': 'application/json' },
      }, (response: IncomingMessage) => {
        resolve(response.headers['x-oneapi-request-id'] as string);
        response.once('data', () => request.destroy());
      });
      request.on('error', reject);
      request.end(marshal({ model: 'gpt-4o-responses-cut', input: 'hi', stream: true }));
    });
    const row = await waitForConsumeLog(requestId);
    expect(row.prompt_tokens).toBe(BigInt(count('gpt-4o', 'hi')));
    expect(row.completion_tokens).toBe(BigInt(count('gpt-4o', 'hello')));
    expect(row.quota).toBeGreaterThan(0n);
    const after = await accountState(responsesUserId, responsesTokenId);
    expect(before.user.quota - after.user.quota).toBe(row.quota);
  });

  it('uses terminal Responses output when upstream omits usage', async () => {
    const { response } = await postResponses('skresponsese2e', 'gpt-4o-responses-estimate');
    expect(response.status).toBe(200);
    const row = await waitForConsumeLog(response.headers.get('x-oneapi-request-id') ?? '');
    expect(row.prompt_tokens).toBe(BigInt(count('gpt-4o', 'hi')));
    expect(row.completion_tokens).toBe(BigInt(count('gpt-4o', 'hello')));
  });

  it('does not consume the success window for a failed Responses stream', async () => {
    const token = await createRateLimitIdentity('rate-responses', 'skrateresponses');
    await configureRateLimit(0, 1);
    expect((await postResponses(token.key, 'gpt-4o-responses-failed-stream', true)).response.status).toBe(200);
    expect((await postResponses(token.key, 'gpt-4o-responses')).response.status).toBe(200);
    expect((await postResponses(token.key, 'gpt-4o-responses')).response.status).toBe(429);
  });

  it('validates Embeddings input and dimensions before contacting upstream', async () => {
    const before = await accountState(embeddingUserId, embeddingTokenId);
    const requestCount = upstreamRequests.length;
    const missingInput = await fetch(`${origin}/v1/embeddings`, {
      method: 'POST',
      headers: { authorization: 'Bearer skembeddinge2e', 'content-type': 'application/json' },
      body: marshal({ model: 'gpt-4o-embedding' }),
    });
    expect(missingInput.status).toBe(400);
    expect(unmarshal(await missingInput.text())).toMatchObject({ error: { param: 'input' } });

    const { response, body } = await postEmbeddings('skembeddinge2e', 'gpt-4o-embedding', { dimensions: 1.5 });
    expect(response.status).toBe(400);
    expect(unmarshal(body)).toMatchObject({ error: { param: 'dimensions' } });
    expect(upstreamRequests).toHaveLength(requestCount);
    const after = await accountState(embeddingUserId, embeddingTokenId);
    expect(after.user.quota).toBe(before.user.quota);
    expect(after.user.used_quota).toBe(before.user.used_quota);
  });

  it('relays a non-stream Embeddings request and settles actual prompt usage', async () => {
    const before = await accountState(embeddingUserId, embeddingTokenId);
    const { response, body } = await postEmbeddings('skembeddinge2e', 'gpt-4o-embedding', {
      input: ['hello', 'world'],
      encoding_format: 'float',
      dimensions: 0,
      user: 'embedding-e2e',
      seed: 0,
      temperature: 0,
      top_p: 0,
      frequency_penalty: 0,
      presence_penalty: 0,
      stream: true,
      undeclared: 'discard',
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('application/json');
    expect(unmarshal(body)).toMatchObject({
      object: 'list',
      data: [{ object: 'embedding', index: 0, embedding: [0.1, 0.2] }],
      usage: { prompt_tokens: 10, total_tokens: 10 },
    });
    expect(upstreamRequests.at(-1)).toEqual({
      path: '/v1/embeddings',
      body: {
        model: 'gpt-4o-embedding',
        input: ['hello', 'world'],
        encoding_format: 'float',
        dimensions: 0,
        user: 'embedding-e2e',
        seed: 0,
        temperature: 0,
        top_p: 0,
        frequency_penalty: 0,
        presence_penalty: 0,
      },
    });

    const after = await accountState(embeddingUserId, embeddingTokenId);
    expect(before.user.quota - after.user.quota).toBe(13n);
    expect(after.user.used_quota - before.user.used_quota).toBe(13n);
    expect(after.user.request_count - before.user.request_count).toBe(1);
    expect(before.token.remain_quota - after.token.remain_quota).toBe(13n);
    expect(after.token.used_quota - before.token.used_quota).toBe(13n);
    expect(after.channel.used_quota - before.channel.used_quota).toBe(13n);
    const row = await waitForConsumeLog(response.headers.get('x-oneapi-request-id') ?? '');
    expect(row).toMatchObject({
      model_name: 'gpt-4o-embedding',
      quota: 13n,
      prompt_tokens: 10n,
      completion_tokens: 0n,
      is_stream: false,
    });
  });

  it('estimates Embeddings prompt usage when upstream omits usage', async () => {
    const input = 'hello embeddings';
    const promptTokens = count('gpt-4o-embedding', input);
    const { response, body } = await postEmbeddings('skembeddinge2e', 'gpt-4o-embedding-estimate', { input });
    expect(response.status).toBe(200);
    expect((unmarshal(body) as { usage?: unknown }).usage).toBeUndefined();
    const row = await waitForConsumeLog(response.headers.get('x-oneapi-request-id') ?? '');
    expect(row.prompt_tokens).toBe(BigInt(promptTokens));
    expect(row.completion_tokens).toBe(0n);
    expect(row.quota).toBe(BigInt(Math.round(promptTokens * 1.25)));
  });

  it('validates compact and text edits requests before contacting upstream', async () => {
    const before = await accountState(coreUserId, coreTokenId);
    const requestCount = upstreamRequests.length;
    const invalidCompact = await fetch(`${origin}/v1/responses/compact`, {
      method: 'POST',
      headers: { authorization: 'Bearer skcoree2e', 'content-type': 'application/json' },
      body: marshal({ input: 'hi' }),
    });
    expect(invalidCompact.status).toBe(400);
    for (const body of [
      { model: 'gpt-4o-edit', input: 'source' },
      { model: 'gpt-4o-edit', instruction: '', input: 'source' },
      { model: 'gpt-4o-edit', instruction: 7, input: 'source' },
      { model: 'gpt-4o-edit', instruction: 'fix', input: 'source', max_tokens: 1_073_741_824 },
    ]) {
      const { response } = await postTextEndpoint('skcoree2e', 'edits', body);
      expect(response.status).toBe(400);
    }
    expect(upstreamRequests).toHaveLength(requestCount);
    const after = await accountState(coreUserId, coreTokenId);
    expect(after.user.quota).toBe(before.user.quota);
    expect(after.token.remain_quota).toBe(before.token.remain_quota);
  });

  it('relays compact without streaming and forwards only its documented fields', async () => {
    const before = await accountState(coreUserId, coreTokenId);
    const { response, body } = await postCompact('skcoree2e', 'gpt-4o-compact', {
      input: [{ type: 'message', content: 'summarize' }],
      instructions: 'Be brief.',
      previous_response_id: 'resp-previous',
      parallel_tool_calls: false,
      service_tier: 'priority',
      prompt_cache_key: 'cache-key',
      prompt_cache_options: { ttl: '24h' },
      prompt_cache_retention: '24h',
      tools: [{ type: 'web_search' }],
      reasoning: { effort: 'low' },
      text: { format: { type: 'text' } },
      stream: true,
      future_field: 'discard',
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('application/json');
    expect(unmarshal(body)).toMatchObject({ id: 'cmp-local', object: 'response.compaction' });
    expect(upstreamRequests.at(-1)).toEqual({
      path: '/v1/responses/compact',
      body: {
        model: 'gpt-4o-compact',
        input: [{ type: 'message', content: 'summarize' }],
        instructions: 'Be brief.',
        previous_response_id: 'resp-previous',
        parallel_tool_calls: false,
        prompt_cache_key: 'cache-key',
        prompt_cache_options: { ttl: '24h' },
        prompt_cache_retention: '24h',
        // service_tier is forwarded by the compact DTO but stripped by
        // RemoveDisabledFields unless the channel allows it.
      },
    });
    const after = await accountState(coreUserId, coreTokenId);
    expect(before.user.quota - after.user.quota).toBe(33n);
    const row = await waitForConsumeLog(response.headers.get('x-oneapi-request-id') ?? '');
    expect(row).toMatchObject({
      model_name: 'gpt-4o-compact',
      quota: 33n,
      prompt_tokens: 10n,
      completion_tokens: 4n,
      is_stream: false,
    });
  });

  it('maps the compact upstream model while billing the requested model', async () => {
    await database.main.channel.update({ where: { id: channelId }, data: { model_mapping: marshal({ 'gpt-4o-compact-mapped': 'gpt-4o-compact' }) } });
    try {
      const before = await accountState(coreUserId, coreTokenId);
      const { response } = await postCompact('skcoree2e', 'gpt-4o-compact-mapped', { input: 'hi' });
      expect(response.status).toBe(200);
      expect(upstreamRequests.at(-1)).toMatchObject({ path: '/v1/responses/compact', body: { model: 'gpt-4o-compact' } });
      const after = await accountState(coreUserId, coreTokenId);
      expect(before.user.quota - after.user.quota).toBe(33n);
      const row = await waitForConsumeLog(response.headers.get('x-oneapi-request-id') ?? '');
      expect(row).toMatchObject({ model_name: 'gpt-4o-compact-mapped', quota: 33n });
    } finally {
      await database.main.channel.update({ where: { id: channelId }, data: { model_mapping: '' } });
    }
  });

  it('records zero compact usage instead of estimating when upstream omits it', async () => {
    // The original calculateTextQuotaSummary trusts the (non-nil, zero) usage from the
    // compaction handler and never estimates from the raw instructions/input,
    // so an omitted usage block bills nothing for a per-token model.
    const before = await accountState(coreUserId, coreTokenId);
    const { response } = await postCompact('skcoree2e', 'gpt-4o-compact-estimate', {
      instructions: 'Be brief.',
      input: 'summarize this',
    });
    expect(response.status).toBe(200);
    const after = await accountState(coreUserId, coreTokenId);
    const row = await waitForConsumeLog(response.headers.get('x-oneapi-request-id') ?? '');
    expect(row).toMatchObject({ prompt_tokens: 0n, completion_tokens: 0n });
    expect(before.user.quota - after.user.quota).toBe(0n);
    expect(row.quota).toBe(0n);
  });

  it('charges fixed-price compact requests even when upstream omits usage', async () => {
    const before = await accountState(coreUserId, coreTokenId);
    const { response } = await postCompact('skcoree2e', 'gpt-4o-compact-fixed', { input: 'hi' });
    expect(response.status).toBe(200);
    const after = await accountState(coreUserId, coreTokenId);
    expect(before.user.quota - after.user.quota).toBe(10_000n);
    const row = await waitForConsumeLog(response.headers.get('x-oneapi-request-id') ?? '');
    expect(row).toMatchObject({ model_name: 'gpt-4o-compact-fixed', quota: 10_000n });
  });

  it('refunds an Embeddings reservation when upstream rejects', async () => {
    const before = await accountState(embeddingUserId, embeddingTokenId);
    const { response, body } = await postEmbeddings('skembeddinge2e', 'gpt-4o-embedding-fail');
    expect(response.status).toBe(500);
    expect(body).toContain('[REDACTED]');
    expect(body).not.toContain(upstreamSecret);
    const after = await accountState(embeddingUserId, embeddingTokenId);
    expect(after.user.quota).toBe(before.user.quota);
    expect(after.user.used_quota).toBe(before.user.used_quota);
    expect(after.token.remain_quota).toBe(before.token.remain_quota);
    expect(after.token.used_quota).toBe(before.token.used_quota);
    expect(await database.main.log.count({ where: { request_id: response.headers.get('x-oneapi-request-id') ?? '' } })).toBe(0);
  });

  it('does not consume the Embeddings success window for an upstream failure', async () => {
    const token = await createRateLimitIdentity('rate-embedding', 'skrateembedding');
    await configureRateLimit(0, 1);
    expect((await postEmbeddings(token.key, 'gpt-4o-embedding-fail')).response.status).toBe(500);
    expect((await postEmbeddings(token.key, 'gpt-4o-embedding')).response.status).toBe(200);
    expect((await postEmbeddings(token.key, 'gpt-4o-embedding')).response.status).toBe(429);
  });

  it('validates completions, moderations, and rerank before contacting upstream', async () => {
    const before = await accountState(coreUserId, coreTokenId);
    const requestCount = upstreamRequests.length;
    const invalidRequests: Array<['completions' | 'moderations' | 'rerank', Record<string, unknown>]> = [
      ['completions', { model: 'gpt-4o-completion', prompt: '' }],
      ['completions', { model: 'gpt-4o-completion', prompt: 'hi', max_tokens: 1_073_741_824 }],
      ['completions', { model: 'gpt-4o-completion', prompt: 'hi', n: 129 }],
      ['moderations', { model: 'text-moderation-latest' }],
      ['moderations', { model: 'text-moderation-latest', input: '' }],
      ['rerank', { model: 'rerank-model', query: '', documents: ['first'] }],
      ['rerank', { model: 'rerank-model', query: 'query', documents: [] }],
    ];
    for (const [endpoint, body] of invalidRequests) {
      const { response } = await postTextEndpoint('skcoree2e', endpoint, body);
      expect(response.status).toBe(400);
    }
    expect(upstreamRequests).toHaveLength(requestCount);
    const after = await accountState(coreUserId, coreTokenId);
    expect(after.user.quota).toBe(before.user.quota);
    expect(after.user.used_quota).toBe(before.user.used_quota);
    expect(after.token.remain_quota).toBe(before.token.remain_quota);
    expect(after.token.used_quota).toBe(before.token.used_quota);
  });

  it('relays legacy completions with explicit zero values and settles actual usage', async () => {
    const before = await accountState(coreUserId, coreTokenId);
    const { response, body } = await postTextEndpoint('skcoree2e', 'completions', {
      model: 'gpt-4o-completion',
      prompt: ['hi', 'there'],
      max_tokens: 0,
      n: 0,
      temperature: 0,
      logprobs: false,
      stream: false,
      undeclared: 'discard',
    });
    expect(response.status).toBe(200);
    expect(unmarshal(body)).toMatchObject({ choices: [{ text: 'hello' }], usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 } });
    expect(upstreamRequests.at(-1)).toEqual({
      path: '/v1/completions',
      body: {
        model: 'gpt-4o-completion',
        prompt: ['hi', 'there'],
        max_tokens: 0,
        n: 0,
        temperature: 0,
        logprobs: false,
        stream: false,
      },
    });
    const after = await accountState(coreUserId, coreTokenId);
    expect(before.user.quota - after.user.quota).toBe(33n);
    expect(before.token.remain_quota - after.token.remain_quota).toBe(33n);
    const row = await waitForConsumeLog(response.headers.get('x-oneapi-request-id') ?? '');
    expect(row).toMatchObject({
      model_name: 'gpt-4o-completion',
      quota: 33n,
      prompt_tokens: 10n,
      completion_tokens: 4n,
      is_stream: false,
    });
  });

  it('patches zero-prompt completion usage and estimates legacy SSE text usage', async () => {
    const promptTokens = count('gpt-4o-completion-estimate', 'hi') + 3;
    const before = await accountState(coreUserId, coreTokenId);
    const completed = await postTextEndpoint('skcoree2e', 'completions', {
      model: 'gpt-4o-completion-estimate',
      prompt: 'hi',
    });
    expect(completed.response.status).toBe(200);
    expect(unmarshal(completed.body)).toMatchObject({
      choices: [{ text: 'hello' }],
      usage: { prompt_tokens: promptTokens, completion_tokens: 0, total_tokens: promptTokens },
    });
    const completedRow = await waitForConsumeLog(completed.response.headers.get('x-oneapi-request-id') ?? '');
    expect(completedRow).toMatchObject({ prompt_tokens: BigInt(promptTokens), completion_tokens: 0n });

    const streamed = await postTextEndpoint('skcoree2e', 'completions', {
      model: 'gpt-4o-completion-estimate',
      prompt: 'hi',
      stream: true,
    });
    expect(streamed.response.status).toBe(200);
    expect(streamed.response.headers.get('content-type')).toContain('text/event-stream');
    expect(streamed.body).toContain('"text":"hello"');
    expect(streamed.body).toContain('data: [DONE]');
    const completionTokens = count('gpt-4o-completion-estimate', 'hello');
    const streamedRow = await waitForConsumeLog(streamed.response.headers.get('x-oneapi-request-id') ?? '');
    expect(streamedRow).toMatchObject({
      prompt_tokens: BigInt(promptTokens),
      completion_tokens: BigInt(completionTokens),
      is_stream: true,
    });
    const after = await accountState(coreUserId, coreTokenId);
    expect(before.user.quota - after.user.quota).toBe(completedRow.quota + streamedRow.quota);
  });

  it('defaults moderation model and settles its prompt usage', async () => {
    const before = await accountState(coreUserId, coreTokenId);
    const { response, body } = await postTextEndpoint('skcoree2e', 'moderations', { input: 'hello' });
    expect(response.status).toBe(200);
    expect(unmarshal(body)).toMatchObject({
      model: 'text-moderation-latest',
      results: [{ flagged: false }],
      usage: { prompt_tokens: 10, completion_tokens: 0, total_tokens: 10 },
    });
    expect(upstreamRequests.at(-1)).toMatchObject({
      path: '/v1/moderations',
      body: { model: 'text-moderation-latest', input: 'hello' },
    });
    const after = await accountState(coreUserId, coreTokenId);
    expect(before.user.quota - after.user.quota).toBe(13n);
    const row = await waitForConsumeLog(response.headers.get('x-oneapi-request-id') ?? '');
    expect(row).toMatchObject({ model_name: 'text-moderation-latest', quota: 13n, prompt_tokens: 10n, completion_tokens: 0n });
  });

  it('normalizes rerank responses and bills total tokens as prompt tokens', async () => {
    const before = await accountState(coreUserId, coreTokenId);
    const { response, body } = await postTextEndpoint('skcoree2e', 'rerank', {
      model: 'rerank-model',
      query: 'query',
      documents: ['first', { text: 'second' }],
      top_n: 0,
      return_documents: false,
    });
    expect(response.status).toBe(200);
    expect(unmarshal(body)).toEqual({
      results: [
        { index: 0, relevance_score: 0.9, document: { text: 'first' } },
        { index: 1, relevance_score: 0.2 },
      ],
      usage: expect.objectContaining({ prompt_tokens: 14, completion_tokens: 0, total_tokens: 14 }),
    });
    expect(upstreamRequests.at(-1)).toEqual({
      path: '/v1/rerank',
      body: {
        model: 'rerank-model',
        query: 'query',
        documents: ['first', { text: 'second' }],
        top_n: 0,
        return_documents: false,
      },
    });
    const after = await accountState(coreUserId, coreTokenId);
    expect(before.user.quota - after.user.quota).toBe(18n);
    const row = await waitForConsumeLog(response.headers.get('x-oneapi-request-id') ?? '');
    expect(row).toMatchObject({ model_name: 'rerank-model', quota: 18n, prompt_tokens: 14n, completion_tokens: 0n });
  });

  it('applies Azure API-version overrides, dot stripping, and original-model billing', async () => {
    const cutoff = BigInt(Date.parse('2025-05-10T00:00:00Z') / 1000);
    await database.main.channel.update({
      where: { id: azureChannelId },
      data: { created_time: cutoff - 1n, other: 'channel-version' },
    });
    const before = await accountState(coreUserId, coreTokenId, azureChannelId);
    const response = await fetch(`${origin}/v1/chat/completions?api-version=client-version`, {
      method: 'POST',
      headers: { authorization: 'Bearer skcoree2e', 'content-type': 'application/json' },
      body: marshal({
        model: 'azure-chat',
        messages: [{ role: 'user', content: 'hi' }],
        stream: false,
        temperature: 0,
        logprobs: false,
      }),
    });
    expect(response.status).toBe(200);
    expect(upstreamRequests.at(-1)).toEqual({
      path: '/openai/deployments/gpt-41/chat/completions?api-version=client-version',
      body: {
        model: 'gpt-4.1',
        messages: [{ role: 'user', content: 'hi' }],
        stream: false,
        temperature: 0,
        logprobs: false,
      },
    });
    expect(upstreamRequestHeaders.at(-1)).toMatchObject({ 'api-key': upstreamSecret });
    expect(upstreamRequestHeaders.at(-1)?.authorization).toBeUndefined();
    const after = await accountState(coreUserId, coreTokenId, azureChannelId);
    expect(before.user.quota - after.user.quota).toBe(18n);
    expect(after.channel.used_quota - before.channel.used_quota).toBe(18n);
    const row = await waitForConsumeLog(response.headers.get('x-oneapi-request-id') ?? '');
    expect(row).toMatchObject({ model_name: 'azure-chat', channel_id: BigInt(azureChannelId), quota: 18n });

    await database.main.channel.update({
      where: { id: azureChannelId },
      data: { created_time: cutoff, other: '' },
    });
    const fallback = await postChat('skcoree2e', 'azure-chat');
    expect(fallback.response.status).toBe(200);
    expect(upstreamRequests.at(-1)?.path).toBe('/openai/deployments/gpt-4.1/chat/completions?api-version=2025-04-01-preview');
  });

  it('routes every supported Azure OpenAI endpoint through its original-compatible path', async () => {
    const cases: Array<{ send: () => Promise<{ response: Response }>; path: string }> = [
      {
        send: () => postTextEndpoint('skcoree2e', 'completions', { model: 'azure-completion', prompt: 'hi', max_tokens: 0, n: 0 }),
        path: '/openai/deployments/completion/completions?api-version=2025-04-01-preview',
      },
      {
        send: () => postResponses('skcoree2e', 'azure-responses'),
        path: '/openai/v1/responses?api-version=preview',
      },
      {
        send: () => postCompact('skcoree2e', 'azure-compact', { input: 'hi' }),
        path: '/openai/v1/responses/compact?api-version=preview',
      },
      {
        send: () => postEmbeddings('skcoree2e', 'azure-embedding'),
        path: '/openai/deployments/embedding/embeddings?api-version=2025-04-01-preview',
      },
      {
        send: () => postImages('skcoree2e', 'azure-image'),
        path: '/openai/deployments/image/images/generations?api-version=2025-04-01-preview',
      },
      {
        send: () => postImageEdit('skcoree2e', 'azure-image-edit'),
        path: '/openai/deployments/image-edit/images/edits?api-version=2025-04-01-preview',
      },
      {
        send: () => postTextEndpoint('skcoree2e', 'edits', { model: 'azure-edit', input: 'hi', instruction: 'fix' }),
        path: '/openai/deployments/edit/edits?api-version=2025-04-01-preview',
      },
      {
        send: () => postTextEndpoint('skcoree2e', 'moderations', { model: 'azure-moderation', input: 'hi' }),
        path: '/openai/deployments/moderation/moderations?api-version=2025-04-01-preview',
      },
      {
        send: () => postTextEndpoint('skcoree2e', 'rerank', { model: 'azure-rerank', query: 'q', documents: ['first'] }),
        path: '/openai/deployments/rerank/rerank?api-version=2025-04-01-preview',
      },
      {
        send: () => postSpeech('skcoree2e', 'azure-speech'),
        path: '/openai/deployments/speech/audio/speech?api-version=2025-04-01-preview',
      },
      {
        send: () => postAudioForm('skcoree2e', 'transcriptions', 'azure-transcription'),
        path: '/openai/deployments/transcription/audio/transcriptions?api-version=2025-04-01-preview',
      },
      {
        send: () => postAudioForm('skcoree2e', 'translations', 'azure-translation'),
        path: '/openai/deployments/translation/audio/translations?api-version=2025-04-01-preview',
      },
    ];
    for (const testCase of cases) {
      const { response } = await testCase.send();
      expect(response.status).toBe(200);
      expect(upstreamRequests.at(-1)?.path).toBe(testCase.path);
      expect(upstreamRequestHeaders.at(-1)).toMatchObject({ 'api-key': upstreamSecret });
      expect(upstreamRequestHeaders.at(-1)?.authorization).toBeUndefined();
    }

    const requestCount = upstreamRequests.length;
    for (const endpoint of ['alpha/search', 'tools/search', 'tools/fetch'] as const) {
      const { response } = await postRawTool(endpoint, marshal({ model: 'azure-chat' }), 'skcoree2e');
      expect(response.status).toBe(503);
    }
    expect(upstreamRequests).toHaveLength(requestCount);
  });

  it('bills Azure Responses Bing requests for JSON and SSE but not compact', async () => {
    const before = await accountState(coreUserId, coreTokenId, azureChannelId);
    const completed = await postResponses('skcoree2e', 'azure-responses');
    expect(completed.response.status).toBe(200);
    expect(upstreamRequests.at(-1)?.path).toBe('/openai/v1/responses?api-version=preview');
    const completedRow = await waitForConsumeLog(completed.response.headers.get('x-oneapi-request-id') ?? '');
    expect(completedRow).toMatchObject({ model_name: 'azure-responses', quota: 35_018n, prompt_tokens: 10n, completion_tokens: 4n });
    expect(unmarshal(completedRow.other)).toMatchObject({
      tool_surcharges: [{ name: 'bing_web_search', count: 5, price: 14 }],
    });

    const streamed = await postResponses('skcoree2e', 'azure-responses', true);
    expect(streamed.response.status).toBe(200);
    expect(streamed.body).toContain('response.completed');
    const streamedRow = await waitForConsumeLog(streamed.response.headers.get('x-oneapi-request-id') ?? '');
    expect(streamedRow).toMatchObject({ model_name: 'azure-responses', quota: 35_018n, is_stream: true });
    expect(unmarshal(streamedRow.other)).toMatchObject({
      tool_surcharges: [{ name: 'bing_web_search', count: 5, price: 14 }],
    });

    const compact = await postCompact('skcoree2e', 'azure-compact', { input: 'hi' });
    expect(compact.response.status).toBe(200);
    const compactRow = await waitForConsumeLog(compact.response.headers.get('x-oneapi-request-id') ?? '');
    expect(compactRow).toMatchObject({ model_name: 'azure-compact', quota: 18n });
    expect(unmarshal(compactRow.other)).not.toHaveProperty('tool_surcharges');
    const after = await accountState(coreUserId, coreTokenId, azureChannelId);
    expect(before.user.quota - after.user.quota).toBe(70_054n);
  });

  it('routes Moonshot OpenAI endpoints and preserves K2.6 temperature semantics', async () => {
    const before = await accountState(coreUserId, coreTokenId, moonshotChannelId);
    const cases: Array<{
      send: () => Promise<{ response: Response }>;
      path: string;
      body: Record<string, unknown>;
    }> = [
      {
        send: () => postChatRequest('skcoree2e', {
          model: 'moonshot-chat',
          messages: [{ role: 'user', content: 'hi' }],
          temperature: 0.7,
          stream: false,
        }),
        path: '/moonshot/v1/chat/completions',
        body: { model: 'kimi-k2.6', temperature: 1 },
      },
      {
        send: () => postChatRequest('skcoree2e', { model: 'moonshot-chat', messages: [{ role: 'user', content: 'hi' }] }),
        path: '/moonshot/v1/chat/completions',
        body: { model: 'kimi-k2.6' },
      },
      {
        send: () => postChatRequest('skcoree2e', {
          model: 'moonshot-chat-other',
          messages: [{ role: 'user', content: 'hi' }],
          temperature: 0.7,
        }),
        path: '/moonshot/v1/chat/completions',
        body: { model: 'kimi-k2.5', temperature: 0.7 },
      },
      {
        send: () => postTextEndpoint('skcoree2e', 'completions', {
          model: 'moonshot-completion',
          prompt: 'hi',
          temperature: 0,
          max_tokens: 0,
          n: 0,
        }),
        path: '/moonshot/v1/completions',
        body: { model: 'kimi-k2.6', temperature: 1, max_tokens: 0, n: 0 },
      },
      {
        send: () => postResponses('skcoree2e', 'moonshot-responses', false, { temperature: 0.7 }),
        path: '/moonshot/v1/responses',
        body: { model: 'kimi-k3', temperature: 0.7 },
      },
      {
        send: () => postTextEndpoint('skcoree2e', 'rerank', {
          model: 'moonshot-rerank',
          query: 'query',
          documents: ['first'],
          top_n: 0,
          return_documents: false,
        }),
        path: '/moonshot/v1/rerank',
        body: { model: 'reranker', top_n: 0, return_documents: false },
      },
      {
        send: () => postEmbeddings('skcoree2e', 'moonshot-embedding', { dimensions: 0 }),
        path: '/moonshot/v1/embeddings',
        body: { model: 'embedding', dimensions: 0 },
      },
    ];
    for (const testCase of cases) {
      const { response } = await testCase.send();
      expect(response.status).toBe(200);
      expect(upstreamRequests.at(-1)).toMatchObject({ path: testCase.path, body: testCase.body });
      expect(upstreamRequestHeaders.at(-1)).toMatchObject({ authorization: 'Bearer moonshot-upstream-secret' });
      expect(upstreamRequestHeaders.at(-1)?.['api-key']).toBeUndefined();
    }
    expect(upstreamRequests[1].body).not.toHaveProperty('temperature');
    const firstRow = await waitForConsumeLog(
      (await postChat('skcoree2e', 'moonshot-chat')).response.headers.get('x-oneapi-request-id') ?? '',
    );
    expect(firstRow).toMatchObject({ model_name: 'moonshot-chat', channel_id: BigInt(moonshotChannelId), quota: 18n });
    const after = await accountState(coreUserId, coreTokenId, moonshotChannelId);
    expect(after.user.quota).toBeLessThan(before.user.quota);

    const requestCount = upstreamRequests.length;
    for (const request of [
      () => postCompact('skcoree2e', 'moonshot-chat'),
      () => postImages('skcoree2e', 'moonshot-chat'),
      () => postTextEndpoint('skcoree2e', 'moderations', { model: 'moonshot-chat', input: 'hi' }),
      () => postSpeech('skcoree2e', 'moonshot-chat'),
    ]) {
      expect((await request()).response.status).toBe(503);
    }
    expect(upstreamRequests).toHaveLength(requestCount);
  });

  it('bills Moonshot choice-level cached tokens for JSON and SSE', async () => {
    const before = await accountState(coreUserId, coreTokenId, moonshotChannelId);
    const completed = await postChat('skcoree2e', 'moonshot-cache-choice');
    expect(completed.response.status).toBe(200);
    const completedRow = await waitForConsumeLog(completed.response.headers.get('x-oneapi-request-id') ?? '');
    expect(completedRow).toMatchObject({
      model_name: 'moonshot-cache-choice',
      quota: 13n,
      prompt_tokens: 10n,
      completion_tokens: 4n,
    });

    const streamed = await postChat('skcoree2e', 'moonshot-stream-cache', true);
    expect(streamed.response.status).toBe(200);
    expect(streamed.body).toContain('data: [DONE]');
    const streamedRow = await waitForConsumeLog(streamed.response.headers.get('x-oneapi-request-id') ?? '');
    expect(streamedRow).toMatchObject({ model_name: 'moonshot-stream-cache', quota: 13n, is_stream: true });
    const after = await accountState(coreUserId, coreTokenId, moonshotChannelId);
    expect(before.user.quota - after.user.quota).toBe(26n);
  });

  it('routes xAI chat, Responses, and image generation with provider-specific request conversion', async () => {
    const cases: Array<{
      send: () => Promise<{ response: Response }>;
      path: string;
      body: Record<string, unknown>;
    }> = [
      {
        send: () => postChat('skcoree2e', 'xai-search'),
        path: '/xai/v1/chat/completions',
        body: { model: 'grok-4', search_parameters: { mode: 'on' } },
      },
      {
        send: () => postChatRequest('skcoree2e', {
          model: 'xai-mini',
          messages: [{ role: 'user', content: 'hi' }],
          max_tokens: 64,
        }),
        path: '/xai/v1/chat/completions',
        body: { model: 'grok-3-mini', max_completion_tokens: 64, reasoning_effort: 'high' },
      },
      {
        send: () => postTextEndpoint('skcoree2e', 'completions', { model: 'xai-completion', prompt: 'hi', max_tokens: 64 }),
        path: '/xai/v1/completions',
        body: { model: 'grok-4', prompt: 'hi', max_tokens: 64 },
      },
      {
        send: () => postResponses('skcoree2e', 'xai-responses'),
        path: '/xai/v1/responses',
        body: { model: 'grok-4-responses' },
      },
      {
        send: () => postImages('skcoree2e', 'xai-image', { n: 2, size: 'large', quality: 'hd', style: 'vivid', user: 'u' }),
        path: '/xai/v1/images/generations',
        body: { model: 'grok-imagine-image', prompt: 'a cat', n: 2 },
      },
    ];
    for (const testCase of cases) {
      const { response } = await testCase.send();
      expect(response.status).toBe(200);
      expect(upstreamRequests.at(-1)).toMatchObject({ path: testCase.path, body: testCase.body });
      expect(upstreamRequestHeaders.at(-1)).toMatchObject({ authorization: 'Bearer xai-upstream-secret' });
      expect(upstreamRequestHeaders.at(-1)?.['api-key']).toBeUndefined();
    }
    expect(upstreamRequests.at(-1)?.body).not.toHaveProperty('size');
    expect(upstreamRequests.at(-1)?.body).not.toHaveProperty('quality');
    expect(upstreamRequests.at(-1)?.body).not.toHaveProperty('style');
    expect(upstreamRequests.at(-1)?.body).not.toHaveProperty('user');

    const requestCount = upstreamRequests.length;
    const unsupported: Array<[string, () => Promise<{ response: Response; body: string }>]> = [
      ['compact', () => postCompact('skcoree2e', 'xai-chat')],
      ['embeddings', () => postEmbeddings('skcoree2e', 'xai-chat')],
      ['moderations', () => postTextEndpoint('skcoree2e', 'moderations', { model: 'xai-chat', input: 'hi' })],
    ];
    for (const [endpoint, send] of unsupported) {
      const { response, body } = await send();
      if (response.status !== 503) throw new Error(`${endpoint}: ${response.status} ${body}`);
    }
    expect(upstreamRequests).toHaveLength(requestCount);
  });

  it('normalizes xAI usage and bills Responses server-side tools for JSON and SSE', async () => {
    const before = await accountState(coreUserId, coreTokenId, xaiChannelId);
    const completed = await postChat('skcoree2e', 'xai-chat');
    expect(completed.response.status).toBe(200);
    expect(unmarshal(completed.body)).toMatchObject({
      usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14, completion_tokens_details: { reasoning_tokens: 3, text_tokens: 1 } },
    });
    const completedRow = await waitForConsumeLog(completed.response.headers.get('x-oneapi-request-id') ?? '');
    expect(completedRow).toMatchObject({ model_name: 'xai-chat', channel_id: BigInt(xaiChannelId), quota: 18n, prompt_tokens: 10n, completion_tokens: 4n });

    const streamed = await postChat('skcoree2e', 'xai-stream', true);
    expect(streamed.response.status).toBe(200);
    expect(streamed.body).toContain('data: [DONE]');
    expect(upstreamRequests.at(-1)?.body.stream_options).toEqual({ include_usage: true });
    const streamedRow = await waitForConsumeLog(streamed.response.headers.get('x-oneapi-request-id') ?? '');
    expect(streamedRow).toMatchObject({ model_name: 'xai-stream', quota: 18n, is_stream: true, completion_tokens: 4n });

    for (const stream of [false, true]) {
      const response = await postResponses('skcoree2e', 'xai-responses', stream);
      expect(response.response.status).toBe(200);
      const row = await waitForConsumeLog(response.response.headers.get('x-oneapi-request-id') ?? '');
      expect(row).toMatchObject({ model_name: 'xai-responses', quota: 35_018n, is_stream: stream });
      expect(unmarshal(row.other)).toMatchObject({
        tool_surcharges: [
          { name: 'web_search', count: 2, price: 10 },
          { name: 'x_search_posts', count: 4, price: 5 },
          { name: 'x_search_profiles', count: 3, price: 10 },
        ],
      });
    }
    const after = await accountState(coreUserId, coreTokenId, xaiChannelId);
    expect(before.user.quota - after.user.quota).toBe(70_072n);
  });

  it('estimates missing xAI stream usage including tool-call overhead', async () => {
    const before = await accountState(coreUserId, coreTokenId, xaiChannelId);
    const streamed = await postChat('skcoree2e', 'xai-stream-estimate', true);
    expect(streamed.response.status).toBe(200);
    const row = await waitForConsumeLog(streamed.response.headers.get('x-oneapi-request-id') ?? '');
    const expectedCompletionTokens = count('grok-4-stream-estimate', 'lookup{}lookup{}') + 14;
    expect(row).toMatchObject({
      model_name: 'xai-stream-estimate',
      prompt_tokens: 2n,
      completion_tokens: BigInt(expectedCompletionTokens),
      is_stream: true,
    });
    const after = await accountState(coreUserId, coreTokenId, xaiChannelId);
    expect(before.user.quota - after.user.quota).toBe(row.quota);
  });

  it('relays Xinference, Submodel, and Jina through their OpenAI-compatible contracts', async () => {
    const xinferenceChat = await postChatRequest('skcoree2e', {
      model: 'xinference-chat',
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(xinferenceChat.response.status).toBe(200);
    expect(upstreamRequests.at(-1)).toMatchObject({
      path: '/xinference/v1/chat/completions',
      body: { model: 'xinference-chat-upstream' },
    });
    expect(upstreamRequestHeaders.at(-1)).toMatchObject({ authorization: 'Bearer override', 'x-xinference': 'yes' });

    const xinferenceRerank = await postTextEndpoint('skcoree2e', 'rerank', {
      model: 'xinference-rerank',
      query: 'query',
      documents: ['first', { text: 'second' }],
      return_documents: true,
    });
    const estimatedPromptTokens = count('xinference-rerank', 'first\nmap[text:second]\nquery');
    expect(xinferenceRerank.response.status).toBe(200);
    expect(unmarshal(xinferenceRerank.body)).toMatchObject({
      results: [
        { index: 0, relevance_score: 0.9, document: 'first' },
        { index: 1, relevance_score: 0.2, document: { text: 'second' } },
      ],
      usage: { prompt_tokens: estimatedPromptTokens, completion_tokens: 0, total_tokens: estimatedPromptTokens },
    });
    expect(upstreamRequests.at(-1)).toMatchObject({ path: '/xinference/v1/rerank' });
    const xinferenceRerankRow = await waitForConsumeLog(
      xinferenceRerank.response.headers.get('x-oneapi-request-id') ?? '',
    );
    expect(xinferenceRerankRow).toMatchObject({
      channel_id: BigInt(xinferenceChannelId),
      model_name: 'xinference-rerank',
      prompt_tokens: BigInt(estimatedPromptTokens),
      completion_tokens: 0n,
    });

    const xinferenceEmbedding = await postEmbeddings('skcoree2e', 'xinference-embedding');
    expect(xinferenceEmbedding.response.status).toBe(200);
    expect(upstreamRequests.at(-1)).toMatchObject({
      path: '/xinference/v1/embeddings',
      body: { model: 'xinference-embedding-upstream' },
    });

    const submodelChat = await postChatRequest('skcoree2e', {
      model: 'submodel-chat',
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(submodelChat.response.status).toBe(200);
    expect(upstreamRequests.at(-1)).toMatchObject({
      path: '/submodel/v1/chat/completions',
      body: { model: 'submodel-chat-upstream' },
    });
    expect(upstreamRequestHeaders.at(-1)?.authorization).toBe('Bearer override');

    const submodelCompletion = await postTextEndpoint('skcoree2e', 'completions', {
      model: 'submodel-completion',
      prompt: 'hi',
    });
    expect(submodelCompletion.response.status).toBe(200);
    expect(upstreamRequests.at(-1)).toMatchObject({
      path: '/submodel/v1/completions',
      body: { model: 'submodel-completion-upstream', prompt: 'hi' },
    });
    expect(upstreamRequestHeaders.at(-1)?.authorization).toBe('Bearer override');

    const submodelStream = await postChat('skcoree2e', 'submodel-stream', true);
    expect(submodelStream.response.status).toBe(200);
    expect(submodelStream.body).toContain('data: [DONE]');
    expect(upstreamRequests.at(-1)).toMatchObject({
      path: '/submodel/v1/chat/completions',
      body: { model: 'submodel-stream-upstream', stream: true, stream_options: { include_usage: true } },
    });

    const jinaEmbedding = await postEmbeddings('skcoree2e', 'jina-embedding', {
      encoding_format: 'float',
      dimensions: 0,
    });
    expect(jinaEmbedding.response.status).toBe(200);
    expect(upstreamRequests.at(-1)).toMatchObject({
      path: '/jina/v1/embeddings',
      body: { model: 'jina-embedding-upstream', input: ['hello', 'world'], dimensions: 0 },
    });
    expect(upstreamRequests.at(-1)?.body).not.toHaveProperty('encoding_format');
    expect(upstreamRequestHeaders.at(-1)?.authorization).toBe('Bearer override');

    const jinaRerank = await postTextEndpoint('skcoree2e', 'rerank', {
      model: 'jina-rerank',
      query: 'query',
      documents: ['first'],
    });
    expect(jinaRerank.response.status).toBe(200);
    expect(upstreamRequests.at(-1)).toMatchObject({
      path: '/jina/v1/rerank',
      body: { model: 'jina-rerank-upstream', query: 'query', documents: ['first'] },
    });
    expect(upstreamRequestHeaders.at(-1)?.authorization).toBe('Bearer override');

    const requestCount = upstreamRequests.length;
    // The gateway selects the channel by model/group and lets the adaptor answer, so
    // these surface as conversion/URL errors instead of model_not_found.
    const unsupported: Array<[string, Record<string, unknown>, number, Record<string, unknown>]> = [
      ['responses', { model: 'submodel-chat', input: 'hi' }, 500, {
        message: 'submodel channel: endpoint not supported', type: 'new_api_error', param: '', code: 'convert_request_failed',
      }],
      ['embeddings', { model: 'submodel-chat', input: ['hi'] }, 500, {
        message: 'submodel channel: endpoint not supported', type: 'new_api_error', param: '', code: 'convert_request_failed',
      }],
      ['responses/compact', { model: 'xinference-chat', input: 'hi' }, 400, {
        message: 'unsupported endpoint "/v1/responses/compact" for api type 26',
        type: 'new_api_error', param: '', code: 'invalid_request',
      }],
      ['chat/completions', { model: 'jina-rerank', messages: [{ role: 'user', content: 'hi' }] }, 500, {
        message: 'get request url failed: invalid relay mode', type: 'do_request_failed', param: '', code: 'do_request_failed',
      }],
    ];
    for (const [endpoint, body, status, error] of unsupported) {
      const response = await fetch(`${origin}/v1/${endpoint}`, {
        method: 'POST',
        headers: { authorization: 'Bearer skcoree2e', 'content-type': 'application/json' },
        body: marshal(body),
      });
      expect(response.status).toBe(status);
      expect(unmarshal(await response.text())).toMatchObject({ error });
    }
    expect(upstreamRequests).toHaveLength(requestCount);
  });

  it('relays OpenRouter Chat and Completions with native reasoning, headers, and usage controls', async () => {
    const chat = await postChatRequest('skcoree2e', {
      model: 'openrouter-chat',
      messages: [
        { role: 'system', content: 'hello' },
        { role: 'user', content: 'next' },
      ],
      reasoning_effort: 'low',
      reasoning: { exclude: false, format: { type: 'json_schema' } },
      max_tokens: 64,
      temperature: 0.2,
      top_p: 0.8,
      logprobs: true,
      usage: {},
      stream_options: { include_obfuscation: false },
    });
    expect(chat.response.status).toBe(200);
    expect(upstreamRequests.at(-1)).toMatchObject({
      path: '/openrouter/v1/chat/completions',
      body: {
        model: 'gpt-5',
        messages: [
          { role: 'developer', content: 'hello' },
          { role: 'user', content: 'next' },
        ],
        reasoning: { enabled: true, effort: 'high', exclude: false, format: { type: 'json_schema' } },
        max_completion_tokens: 64,
        usage: {},
      },
    });
    expect(upstreamRequests.at(-1)?.body).not.toHaveProperty('reasoning_effort');
    expect(upstreamRequests.at(-1)?.body).not.toHaveProperty('stream_options');
    expect(upstreamRequests.at(-1)?.body).not.toHaveProperty('max_tokens');
    expect(upstreamRequests.at(-1)?.body).not.toHaveProperty('temperature');
    expect(upstreamRequests.at(-1)?.body).not.toHaveProperty('top_p');
    expect(upstreamRequests.at(-1)?.body).not.toHaveProperty('logprobs');
    expect(upstreamRequestHeaders.at(-1)).toMatchObject({
      authorization: 'Bearer openrouter-upstream-secret',
      'http-referer': 'https://www.newapi.ai',
      'x-openrouter-title': 'Custom E2E',
    });

    await database.main.channel.update({
      where: { id: openRouterChannelId },
      data: { header_override: marshal({ Authorization: 'Bearer override', 'X-OpenRouter-Title': 'Override E2E' }) },
    });
    const completion = await postTextEndpoint('skcoree2e', 'completions', {
      model: 'openrouter-completion',
      prompt: 'hi',
      max_tokens: 64,
      stream_options: { include_usage: true },
    });
    expect(completion.response.status).toBe(200);
    expect(upstreamRequests.at(-1)).toMatchObject({
      path: '/openrouter/v1/completions',
      body: {
        model: 'openai/gpt-4o-mini',
        prompt: 'hi',
        max_tokens: 64,
        usage: { include: true },
      },
    });
    expect(upstreamRequests.at(-1)?.body).not.toHaveProperty('stream_options');
    expect(upstreamRequestHeaders.at(-1)).toMatchObject({
      authorization: 'Bearer override',
      'http-referer': 'https://www.newapi.ai',
      'x-openrouter-title': 'Override E2E',
    });
  });

  it('unwraps OpenRouter Enterprise responses and estimates missing non-stream text usage', async () => {
    await database.main.channel.update({
      where: { id: openRouterChannelId },
      data: { settings: marshal({ openrouter_enterprise: true }) },
    });
    const enterprise = await postChat('skcoree2e', 'openrouter-enterprise');
    expect(enterprise.response.status).toBe(200);
    const enterprisePayload = unmarshal(enterprise.body) as Record<string, unknown>;
    expect(enterprisePayload).toMatchObject({
      id: 'chatcmpl-openrouter',
      choices: [{ message: { role: 'assistant', content: 'hello' } }],
      usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
    });
    expect(enterprisePayload).not.toHaveProperty('success');
    expect(enterprisePayload).not.toHaveProperty('data');
    const enterpriseRow = await waitForConsumeLog(enterprise.response.headers.get('x-oneapi-request-id') ?? '');
    expect(enterpriseRow).toMatchObject({
      channel_id: BigInt(openRouterChannelId),
      model_name: 'openrouter-enterprise',
      prompt_tokens: 10n,
      completion_tokens: 4n,
    });

    const rejected = await postChat('skcoree2e', 'openrouter-enterprise-fail');
    expect(rejected.response.status).toBe(502);
    expect(unmarshal(rejected.body)).toMatchObject({
      error: { message: 'OpenRouter enterprise response success=false', code: 'upstream_error' },
    });

    await database.main.channel.update({
      where: { id: openRouterChannelId },
      data: { settings: '{}' },
    });
    const estimate = await postChat('skcoree2e', 'openrouter-text-estimate');
    expect(estimate.response.status).toBe(200);
    const expectedPromptTokens = count('openrouter-text-estimate', 'hi');
    const expectedCompletionTokens = count('openai/gpt-4o-mini:text-estimate', 'hellothink');
    expect(unmarshal(estimate.body)).toMatchObject({
      usage: {
        prompt_tokens: expectedPromptTokens,
        completion_tokens: expectedCompletionTokens,
        total_tokens: expectedPromptTokens + expectedCompletionTokens,
      },
    });
    const estimateRow = await waitForConsumeLog(estimate.response.headers.get('x-oneapi-request-id') ?? '');
    expect(estimateRow).toMatchObject({
      channel_id: BigInt(openRouterChannelId),
      model_name: 'openrouter-text-estimate',
      prompt_tokens: BigInt(expectedPromptTokens),
      completion_tokens: BigInt(expectedCompletionTokens),
    });
  });

  it('settles OpenRouter stream usage fallback and tool estimates while rejecting unsupported endpoints', async () => {
    const before = await accountState(coreUserId, coreTokenId, openRouterChannelId);
    const fallback = await postChat('skcoree2e', 'openrouter-stream-fallback', true);
    expect(fallback.response.status).toBe(200);
    expect(fallback.body).toContain('data: [DONE]');
    expect(fallback.body).toContain('"prompt_tokens":7,"completion_tokens":2,"total_tokens":9');
    expect(upstreamRequests.at(-1)).toMatchObject({
      path: '/openrouter/v1/chat/completions',
      body: { model: 'openai/gpt-4o-mini:fallback', stream: true, usage: { include: true } },
    });
    expect(upstreamRequests.at(-1)?.body).not.toHaveProperty('stream_options');
    const fallbackRow = await waitForConsumeLog(fallback.response.headers.get('x-oneapi-request-id') ?? '');
    expect(fallbackRow).toMatchObject({
      model_name: 'openrouter-stream-fallback',
      prompt_tokens: 7n,
      completion_tokens: 2n,
      is_stream: true,
    });

    const estimate = await postChat('skcoree2e', 'openrouter-stream-estimate', true);
    expect(estimate.response.status).toBe(200);
    const expectedPromptTokens = count('openrouter-stream-estimate', 'hi');
    const expectedCompletionTokens = count('openai/gpt-4o-mini:estimate', 'lookup{}lookup{}') + 14;
    const estimateRow = await waitForConsumeLog(estimate.response.headers.get('x-oneapi-request-id') ?? '');
    expect(estimateRow).toMatchObject({
      model_name: 'openrouter-stream-estimate',
      prompt_tokens: BigInt(expectedPromptTokens),
      completion_tokens: BigInt(expectedCompletionTokens),
      is_stream: true,
    });
    const after = await accountState(coreUserId, coreTokenId, openRouterChannelId);
    expect(before.user.quota - after.user.quota).toBe(fallbackRow.quota + estimateRow.quota);

    const requestCount = upstreamRequests.length;
    const invalid = await postChatRequest('skcoree2e', {
      model: 'openrouter-chat',
      messages: [{ role: 'user', content: 'hi' }],
      reasoning: { enabled: 'yes' },
    });
    expect(invalid.response.status).toBe(400);
    expect(unmarshal(invalid.body)).toMatchObject({
      error: { message: 'OpenAI reasoning.enabled must be a boolean', param: 'reasoning', code: 'invalid_request' },
    });
    const unsupported = [
      () => postResponses('skcoree2e', 'openrouter-chat'),
      () => postCompact('skcoree2e', 'openrouter-chat'),
      () => postEmbeddings('skcoree2e', 'openrouter-chat'),
      () => postTextEndpoint('skcoree2e', 'rerank', { model: 'openrouter-chat', query: 'hi', documents: ['hello'] }),
      () => postImages('skcoree2e', 'openrouter-chat'),
      () => postSpeech('skcoree2e', 'openrouter-chat'),
    ];
    for (const send of unsupported) {
      expect((await send()).response.status).toBe(503);
    }
    expect(upstreamRequests).toHaveLength(requestCount);
  });

  it('relays SiliconFlow chat and fills empty FIM messages', async () => {
    const normal = await postChat('skcoree2e', 'siliconflow-chat');
    expect(normal.response.status).toBe(200);
    expect(upstreamRequests.at(-1)).toMatchObject({
      path: '/v1/chat/completions',
      body: { model: 'siliconflow-chat', messages: [{ role: 'user', content: 'hi' }] },
    });

    const fimRequests = [
      { model: 'siliconflow-chat', messages: [], prefix: 'before', suffix: 'after' },
      { model: 'siliconflow-chat', prefix: '' },
      { model: 'siliconflow-chat', messages: null, suffix: '' },
      { model: 'siliconflow-chat', prefix: 0, suffix: false },
    ];
    for (const request of fimRequests) {
      const { response } = await postChatRequest('skcoree2e', request);
      expect(response.status).toBe(200);
      expect(upstreamRequests.at(-1)?.body.messages).toEqual([{ role: 'user', content: '' }]);
    }

    const completion = await postTextEndpoint('skcoree2e', 'completions', {
      model: 'siliconflow-chat',
      prompt: 'hi',
      prefix: 0,
      suffix: false,
    });
    expect(completion.response.status).toBe(200);
    expect(upstreamRequests.at(-1)).toMatchObject({
      path: '/v1/completions',
      body: { prompt: 'hi', prefix: 0, suffix: false, messages: [{ role: 'user', content: '' }] },
    });

    const requestCount = upstreamRequests.length;
    expect((await postChatRequest('skcoree2e', { model: 'siliconflow-chat', messages: [] })).response.status).toBe(400);
    expect(upstreamRequests).toHaveLength(requestCount);
  });

  it('relays SiliconFlow Embeddings without dropping explicit zero values', async () => {
    const { response, body } = await postEmbeddings('skcoree2e', 'siliconflow-embedding', {
      input: ['hello', 'world'],
      encoding_format: 'float',
      dimensions: 0,
    });
    expect(response.status).toBe(200);
    expect(unmarshal(body)).toMatchObject({ model: 'siliconflow-embedding', data: [{ embedding: [0.1, 0.2] }] });
    expect(upstreamRequests.at(-1)).toEqual({
      path: '/v1/embeddings',
      body: {
        model: 'siliconflow-embedding',
        input: ['hello', 'world'],
        encoding_format: 'float',
        dimensions: 0,
      },
    });
    const row = await waitForConsumeLog(response.headers.get('x-oneapi-request-id') ?? '');
    expect(row).toMatchObject({
      channel_id: BigInt(siliconFlowChannelId),
      model_name: 'siliconflow-embedding',
      quota: 13n,
      prompt_tokens: 10n,
      completion_tokens: 0n,
    });
  });

  it('normalizes SiliconFlow Rerank meta tokens and refunds invalid usage', async () => {
    const { response, body } = await postTextEndpoint('skcoree2e', 'rerank', {
      model: 'siliconflow-rerank',
      query: 'query',
      documents: ['first', { text: 'second' }],
      top_n: 0,
      return_documents: false,
    });
    expect(response.status).toBe(200);
    expect(unmarshal(body)).toEqual({
      results: [
        { index: 0, relevance_score: 0.9, document: { text: 'first' } },
        { index: 1, relevance_score: 0.2 },
      ],
      usage: expect.objectContaining({ prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 }),
    });
    expect(upstreamRequests.at(-1)).toEqual({
      path: '/v1/rerank',
      body: {
        model: 'siliconflow-rerank',
        query: 'query',
        documents: ['first', { text: 'second' }],
        top_n: 0,
        return_documents: false,
      },
    });
    const row = await waitForConsumeLog(response.headers.get('x-oneapi-request-id') ?? '');
    expect(row).toMatchObject({
      channel_id: BigInt(siliconFlowChannelId),
      model_name: 'siliconflow-rerank',
      quota: 19n,
      prompt_tokens: 12n,
      completion_tokens: 3n,
    });

    for (const model of ['siliconflow-rerank-invalid', 'siliconflow-rerank-negative']) {
      const beforeInvalid = await accountState(coreUserId, coreTokenId, siliconFlowChannelId);
      const invalid = await postTextEndpoint('skcoree2e', 'rerank', {
        model,
        query: 'query',
        documents: ['first'],
      });
      expect(invalid.response.status).toBe(502);
      const afterInvalid = await accountState(coreUserId, coreTokenId, siliconFlowChannelId);
      expect(afterInvalid.user.quota).toBe(beforeInvalid.user.quota);
      expect(afterInvalid.token.remain_quota).toBe(beforeInvalid.token.remain_quota);
      expect(await database.main.log.count({ where: { request_id: invalid.response.headers.get('x-oneapi-request-id') ?? '' } })).toBe(0);
    }
  });

  it('matches the original endpoint support for SiliconFlow Responses, Moderations and Edits', async () => {
    // The gateway selects the SiliconFlow channel and lets the adaptor answer: its
    // ConvertOpenAIResponsesRequest is unimplemented (500), while moderations
    // and edits are forwarded. (Node's /v1/edits is a working text endpoint,
    // unlike the original's, which 400s on an internal DTO mismatch.)
    const invalidResponses = await fetch(`${origin}/v1/responses`, {
      method: 'POST',
      headers: { authorization: 'Bearer skcoree2e', 'content-type': 'application/json' },
      body: marshal({ model: 'siliconflow-chat', input: 'hi' }),
    });
    expect(invalidResponses.status).toBe(500);
    expect(unmarshal(await invalidResponses.text())).toMatchObject({
      error: { message: 'not implemented', type: 'new_api_error', param: '', code: 'convert_request_failed' },
    });

    const moderations = await fetch(`${origin}/v1/moderations`, {
      method: 'POST',
      headers: { authorization: 'Bearer skcoree2e', 'content-type': 'application/json' },
      body: marshal({ model: 'siliconflow-chat', input: 'hi' }),
    });
    expect(moderations.status).toBe(200);
    expect(upstreamRequests.at(-1)).toMatchObject({ path: '/v1/moderations' });

    const edits = await fetch(`${origin}/v1/edits`, {
      method: 'POST',
      headers: { authorization: 'Bearer skcoree2e', 'content-type': 'application/json' },
      body: marshal({ model: 'siliconflow-chat', input: 'hi', instruction: 'fix' }),
    });
    expect(edits.status).toBe(200);
    expect(upstreamRequests.at(-1)).toMatchObject({ path: '/v1/edits' });
  });

  it('converts SiliconFlow image fields before reservation and bills the original model', async () => {
    await database.main.channel.update({
      where: { id: siliconFlowChannelId },
      data: { model_mapping: marshal({ 'siliconflow-image': 'sf-image-upstream' }) },
    });
    const before = await accountState(imageUserId, imageTokenId, siliconFlowChannelId);
    const { response, body } = await postImages('skimagee2e', 'siliconflow-image', {
      n: 1,
      size: '1024x1024',
      quality: 'hd',
      response_format: 'b64_json',
      stream: false,
      batch_size: 3,
      image_size: '2048x2048',
      negative_prompt: 'blur',
      seed: 0,
      num_inference_steps: 20,
      guidance_scale: 7.5,
      cfg: 0,
      image2: 'data:image/png;base64,YTI=',
      image3: 'data:image/png;base64,YTM=',
      undeclared: 'discard',
    });
    expect(response.status).toBe(200);
    expect(unmarshal(body)).toMatchObject({ data: [{ url: expect.any(String) }, { url: expect.any(String) }, { url: expect.any(String) }] });
    expect(upstreamRequests.at(-1)).toEqual({
      path: '/v1/images/generations',
      body: {
        model: 'sf-image-upstream',
        prompt: 'a cat',
        negative_prompt: 'blur',
        image_size: '2048x2048',
        batch_size: 3,
        num_inference_steps: 20,
        guidance_scale: 7.5,
        image2: 'data:image/png;base64,YTI=',
        image3: 'data:image/png;base64,YTM=',
      },
    });
    const after = await accountState(imageUserId, imageTokenId, siliconFlowChannelId);
    expect(before.user.quota - after.user.quota).toBe(30_000n);
    expect(after.channel.used_quota - before.channel.used_quota).toBe(30_000n);
    const row = await waitForConsumeLog(response.headers.get('x-oneapi-request-id') ?? '');
    expect(row).toMatchObject({ channel_id: BigInt(siliconFlowChannelId), model_name: 'siliconflow-image', quota: 30_000n });
    expect(unmarshal(row.other)).toMatchObject({ image_count: 3, model_price: 0.02 });
  });

  it('matches SiliconFlow invalid-extra fallback and validates the final batch size', async () => {
    const fallback = await postImages('skcoree2e', 'siliconflow-image', {
      n: 2,
      size: '1024x1024',
      batch_size: '3',
      image_size: '2048x2048',
      negative_prompt: 'discard',
      seed: 7,
    });
    expect(fallback.response.status).toBe(200);
    expect(upstreamRequests.at(-1)?.body).toEqual({
      model: 'siliconflow-image',
      prompt: 'a cat',
      image_size: '1024x1024',
      batch_size: 2,
    });

    const before = await accountState(coreUserId, coreTokenId, siliconFlowChannelId);
    const requestCount = upstreamRequests.length;
    const oversized = await postImages('skcoree2e', 'siliconflow-image', { batch_size: 129 });
    expect(oversized.response.status).toBe(400);
    expect(unmarshal(oversized.body)).toMatchObject({ error: { param: 'batch_size' } });
    expect(upstreamRequests).toHaveLength(requestCount);

    const limited = await createRateLimitIdentity('siliconflow-limited', 'sksiliconflowlimited');
    await database.main.token.update({ where: { id: limited.id }, data: { remain_quota: 25_000n } });
    const limitedBefore = await accountState(limited.user_id, limited.id, siliconFlowChannelId);
    const insufficient = await postImages(limited.key, 'siliconflow-image', { n: 1, batch_size: 3 });
    expect(insufficient.response.status).toBe(403);
    expect(unmarshal(insufficient.body)).toMatchObject({ error: { code: 'insufficient_quota' } });
    expect(upstreamRequests).toHaveLength(requestCount);
    const after = await accountState(coreUserId, coreTokenId, siliconFlowChannelId);
    expect(after.user.quota).toBe(before.user.quota);
    const limitedAfter = await accountState(limited.user_id, limited.id, siliconFlowChannelId);
    expect(limitedAfter.user.quota).toBe(limitedBefore.user.quota);
    expect(limitedAfter.token.remain_quota).toBe(25_000n);
  });

  it('settles SiliconFlow images from payloads with a reserved-count fallback', async () => {
    const cases = [
      { model: 'siliconflow-image-one', quota: 10_000n, imageCount: 1 },
      { model: 'siliconflow-image-empty', quota: 30_000n, imageCount: 3 },
      { model: 'siliconflow-image-over', quota: 50_000n, imageCount: 5 },
    ];
    for (const testCase of cases) {
      const before = await accountState(imageUserId, imageTokenId, siliconFlowChannelId);
      const { response } = await postImages('skimagee2e', testCase.model, { n: 1, batch_size: 3 });
      expect(response.status).toBe(200);
      const row = await waitForConsumeLog(response.headers.get('x-oneapi-request-id') ?? '');
      expect(row.quota).toBe(testCase.quota);
      expect(unmarshal(row.other)).toMatchObject({ image_count: testCase.imageCount });
      const after = await accountState(imageUserId, imageTokenId, siliconFlowChannelId);
      expect(before.user.quota - after.user.quota).toBe(testCase.quota);
    }
  });

  it('converts SiliconFlow JSON images to SSE and settles completed payloads', async () => {
    const before = await accountState(imageUserId, imageTokenId, siliconFlowChannelId);
    const { response, body } = await postImages('skimagee2e', 'siliconflow-image-one', {
      n: 1,
      batch_size: 3,
      stream: true,
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    expect(body.match(/event: image_generation\.completed/g)).toHaveLength(1);
    expect(body).toContain('data: [DONE]');
    expect(upstreamRequests.at(-1)?.body).toEqual({ model: 'siliconflow-image-one', prompt: 'a cat', batch_size: 3 });
    const row = await waitForConsumeLog(response.headers.get('x-oneapi-request-id') ?? '');
    expect(row).toMatchObject({ quota: 10_000n, is_stream: true });
    expect(unmarshal(row.other)).toMatchObject({ image_count: 1 });
    const after = await accountState(imageUserId, imageTokenId, siliconFlowChannelId);
    expect(before.user.quota - after.user.quota).toBe(10_000n);
  });

  it('relays text edits and preserves explicit zero and false values', async () => {
    const before = await accountState(coreUserId, coreTokenId);
    const { response, body } = await postTextEndpoint('skcoree2e', 'edits', {
      model: 'gpt-4o-edit',
      instruction: 'Fix the grammar',
      input: 'source text',
      max_tokens: 0,
      temperature: 0,
      logprobs: false,
      stream: false,
      undeclared: 'discard',
    });
    expect(response.status).toBe(200);
    expect(unmarshal(body)).toMatchObject({ object: 'edit', choices: [{ text: 'hello' }] });
    expect(upstreamRequests.at(-1)).toEqual({
      path: '/v1/edits',
      body: {
        model: 'gpt-4o-edit',
        instruction: 'Fix the grammar',
        input: 'source text',
        max_tokens: 0,
        temperature: 0,
        logprobs: false,
        stream: false,
      },
    });
    const after = await accountState(coreUserId, coreTokenId);
    expect(before.user.quota - after.user.quota).toBe(33n);
    const row = await waitForConsumeLog(response.headers.get('x-oneapi-request-id') ?? '');
    expect(row).toMatchObject({ model_name: 'gpt-4o-edit', quota: 33n, prompt_tokens: 10n, completion_tokens: 4n });
  });

  it('patches zero usage for text edits with the original token estimate', async () => {
    const promptTokens = count('gpt-4o-edit-estimate', 'source text') + 3;
    // The gateway estimates edits from choices[].message.content, so top-level text does not contribute.
    const completionTokens = 0;
    const { response, body } = await postTextEndpoint('skcoree2e', 'edits', {
      model: 'gpt-4o-edit-estimate',
      instruction: 'Fix the grammar',
      input: 'source text',
    });
    expect(response.status).toBe(200);
    expect(unmarshal(body)).toMatchObject({
      choices: [{ text: 'hello' }],
      usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens, total_tokens: promptTokens + completionTokens },
    });
    const row = await waitForConsumeLog(response.headers.get('x-oneapi-request-id') ?? '');
    expect(row).toMatchObject({ prompt_tokens: BigInt(promptTokens), completion_tokens: BigInt(completionTokens) });
  });

  it('refunds compact and text edits reservations when upstream rejects', async () => {
    for (const invoke of [
      () => postCompact('skcoree2e', 'gpt-4o-compact-fail', { input: 'hi' }),
      () => postTextEndpoint('skcoree2e', 'edits', { model: 'gpt-4o-edit-fail', instruction: 'fix', input: 'source' }),
    ]) {
      const before = await accountState(coreUserId, coreTokenId);
      const { response, body } = await invoke();
      expect(response.status).toBe(500);
      expect(body).toContain('[REDACTED]');
      expect(body).not.toContain(upstreamSecret);
      const after = await accountState(coreUserId, coreTokenId);
      expect(after.user.quota).toBe(before.user.quota);
      expect(after.user.used_quota).toBe(before.user.used_quota);
      expect(after.token.remain_quota).toBe(before.token.remain_quota);
      expect(after.token.used_quota).toBe(before.token.used_quota);
      expect(await database.main.log.count({ where: { request_id: response.headers.get('x-oneapi-request-id') ?? '' } })).toBe(0);
    }
  });

  it('refunds a completions reservation when upstream rejects', async () => {
    const before = await accountState(coreUserId, coreTokenId);
    const { response, body } = await postTextEndpoint('skcoree2e', 'completions', {
      model: 'gpt-4o-completion-fail',
      prompt: 'hi',
    });
    expect(response.status).toBe(500);
    expect(body).toContain('[REDACTED]');
    expect(body).not.toContain(upstreamSecret);
    const after = await accountState(coreUserId, coreTokenId);
    expect(after.user.quota).toBe(before.user.quota);
    expect(after.user.used_quota).toBe(before.user.used_quota);
    expect(after.token.remain_quota).toBe(before.token.remain_quota);
    expect(after.token.used_quota).toBe(before.token.used_quota);
    expect(await database.main.log.count({ where: { request_id: response.headers.get('x-oneapi-request-id') ?? '' } })).toBe(0);
  });

  it('validates image quantities and legacy parameters before contacting upstream', async () => {
    const before = await accountState(imageUserId, imageTokenId);
    const requestCount = upstreamRequests.length;
    const invalidBodies = [
      { prompt: 'a cat' },
      { model: 'image-fixed', prompt: 'a cat', n: 129 },
      { model: 'image-fixed', prompt: 'a cat', n: -1 },
      { model: 'image-fixed', prompt: 'a cat', n: 1.5 },
      { model: 'image-fixed', prompt: 'a cat', parameters: { n: 129 } },
      { model: 'image-fixed', prompt: 'a cat', parameters: { n: -1 } },
      { model: 'image-fixed', prompt: 'a cat', stream: 'true' },
      { model: 'image-fixed', prompt: 'a cat', size: '1024×1024' },
      { model: 'dall-e-3', prompt: 'a cat', size: '512x512' },
    ];
    for (const body of invalidBodies) {
      const response = await fetch(`${origin}/v1/images/generations`, {
        method: 'POST',
        headers: { authorization: 'Bearer skimagee2e', 'content-type': 'application/json' },
        body: marshal(body),
      });
      expect(response.status).toBe(400);
    }
    expect(upstreamRequests).toHaveLength(requestCount);
    const after = await accountState(imageUserId, imageTokenId);
    expect(after.user.quota).toBe(before.user.quota);
    expect(after.user.used_quota).toBe(before.user.used_quota);
    expect(after.token.remain_quota).toBe(before.token.remain_quota);
  });

  it('validates multipart image edits before reserving quota', async () => {
    const before = await accountState(imageUserId, imageTokenId);
    const requestCount = upstreamRequests.length;
    const missingImage = new FormData();
    missingImage.set('model', 'image-fixed');
    const missingResponse = await fetch(`${origin}/v1/images/edits`, {
      method: 'POST',
      headers: { authorization: 'Bearer skimagee2e' },
      body: missingImage,
    });
    expect(missingResponse.status).toBe(400);
    expect(unmarshal(await missingResponse.text())).toMatchObject({ error: { param: 'image' } });

    expect((await postImageEdit('skimagee2e', 'image-fixed', { n: '129' })).response.status).toBe(400);
    expect((await postImageEdit('skimagee2e', 'image-fixed', { stream: 'invalid' })).response.status).toBe(400);
    expect(upstreamRequests).toHaveLength(requestCount);
    const after = await accountState(imageUserId, imageTokenId);
    expect(after.user.quota).toBe(before.user.quota);
    expect(after.user.used_quota).toBe(before.user.used_quota);
    expect(after.token.remain_quota).toBe(before.token.remain_quota);
    expect(after.token.used_quota).toBe(before.token.used_quota);
  });

  it('forwards multipart image edits intact and bills returned images', async () => {
    const before = await accountState(imageUserId, imageTokenId);
    const first = Buffer.from([0, 1, 2, 255]);
    const second = Buffer.from([3, 4, 5, 254]);
    const mask = Buffer.from('mask-bytes');
    const markup = Buffer.from('markup-bytes');
    const { response, body } = await postImageEdit(
      'skimagee2e',
      'image-fixed',
      { prompt: 'edit these images', n: '2', stream: 'false' },
      [
        ['image[]', first, 'application/octet-stream', 'first.jpg'],
        ['image[]', second, 'application/octet-stream', 'second.webp'],
        ['mask', mask, 'application/octet-stream', 'mask.png'],
        ['markup', markup, 'application/octet-stream', 'markup.webp'],
      ],
    );
    expect(response.status).toBe(200);
    expect(unmarshal(body)).toMatchObject({ data: [{ url: expect.any(String) }, { url: expect.any(String) }] });
    expect(upstreamRequests.at(-1)).toEqual({
      path: '/v1/images/edits',
      body: {
        model: 'image-fixed',
        prompt: 'edit these images',
        n: '2',
        stream: false,
        files: [
          { field: 'image[]', name: 'first.jpg', type: 'image/jpeg', bytes: first.toString('base64') },
          { field: 'image[]', name: 'second.webp', type: 'image/webp', bytes: second.toString('base64') },
          { field: 'mask', name: 'mask.png', type: 'image/png', bytes: mask.toString('base64') },
          { field: 'markup', name: 'markup.webp', type: 'image/webp', bytes: markup.toString('base64') },
        ],
      },
    });
    const after = await accountState(imageUserId, imageTokenId);
    expect(before.user.quota - after.user.quota).toBe(20_000n);
    expect(before.token.remain_quota - after.token.remain_quota).toBe(20_000n);
    const row = await waitForConsumeLog(response.headers.get('x-oneapi-request-id') ?? '');
    expect(row).toMatchObject({ quota: 20_000n, prompt_tokens: 10n, completion_tokens: 4n, is_stream: false });
    expect(unmarshal(row.other)).toMatchObject({ image_count: 2, model_price: 0.02 });
  });

  it('prefers the standard image field and preserves the original-compatible image MIME detection', async () => {
    const preferred = Buffer.from('preferred-image');
    const { response } = await postImageEdit('skimagee2e', 'image-fixed', {}, [
      ['image', preferred, 'application/octet-stream', 'preferred.jp2'],
      ['image[]', Buffer.from('ignored-image'), 'application/octet-stream', 'ignored.png'],
      ['image[0]', Buffer.from('also-ignored'), 'application/octet-stream', 'also-ignored.webp'],
    ]);
    expect(response.status).toBe(200);
    expect(upstreamRequests.at(-1)?.body.files).toEqual([
      { field: 'image', name: 'preferred.jp2', type: 'image/jpeg', bytes: preferred.toString('base64') },
    ]);
  });

  it('converts JSON image-edit responses to edit completion SSE events', async () => {
    const before = await accountState(imageUserId, imageTokenId);
    const { response, body } = await postImageEdit('skimagee2e', 'image-fixed', { stream: 'true' });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    expect(body.match(/event: image_edit\.completed/g)).toHaveLength(1);
    expect(body).not.toContain('image_generation.completed');
    expect(body).toContain('data: [DONE]');
    const row = await waitForConsumeLog(response.headers.get('x-oneapi-request-id') ?? '');
    expect(row).toMatchObject({ quota: 10_000n, is_stream: true });
    expect(unmarshal(row.other)).toMatchObject({ image_count: 1 });
    const after = await accountState(imageUserId, imageTokenId);
    expect(before.user.quota - after.user.quota).toBe(10_000n);
  });

  it('refunds a multipart image-edit reservation when upstream rejects', async () => {
    const before = await accountState(imageUserId, imageTokenId);
    const { response, body } = await postImageEdit('skimagee2e', 'image-fixed-fail');
    expect(response.status).toBe(500);
    expect(body).toContain('[REDACTED]');
    expect(body).not.toContain(upstreamSecret);
    const after = await accountState(imageUserId, imageTokenId);
    expect(after.user.quota).toBe(before.user.quota);
    expect(after.user.used_quota).toBe(before.user.used_quota);
    expect(after.token.remain_quota).toBe(before.token.remain_quota);
    expect(after.token.used_quota).toBe(before.token.used_quota);
    expect(await database.main.log.count({ where: { request_id: response.headers.get('x-oneapi-request-id') ?? '' } })).toBe(0);
  });

  it('reserves and settles fixed-price images by the top-level count', async () => {
    const before = await accountState(imageUserId, imageTokenId);
    const { response, body } = await postImages('skimagee2e', 'image-fixed', {
      n: 3,
      stream: false,
      background: 'transparent',
      output_compression: 0,
      parameters: { n: 8, prompt_extend: false },
      undeclared: 'discard',
    });
    expect(response.status).toBe(200);
    expect(unmarshal(body)).toMatchObject({ data: [{ url: expect.any(String) }, { url: expect.any(String) }, { url: expect.any(String) }] });
    expect(upstreamRequests.at(-1)).toEqual({
      path: '/v1/images/generations',
      body: {
        model: 'image-fixed',
        prompt: 'a cat',
        n: 3,
        stream: false,
        background: 'transparent',
        output_compression: 0,
      },
    });

    const after = await accountState(imageUserId, imageTokenId);
    expect(before.user.quota - after.user.quota).toBe(30_000n);
    expect(before.token.remain_quota - after.token.remain_quota).toBe(30_000n);
    const row = await waitForConsumeLog(response.headers.get('x-oneapi-request-id') ?? '');
    expect(row).toMatchObject({ quota: 30_000n, prompt_tokens: 10n, completion_tokens: 4n, is_stream: false });
    expect(row.content).toBe('Quality standard, Image count 3');
    expect(unmarshal(row.other)).toMatchObject({
      image_count: 3,
      model_price: 0.02,
      content_parts: [
        { key: 'Quality {{quality}}', params: { quality: 'standard' } },
        { key: 'Image count {{count}}', params: { count: 3 } },
      ],
    });
  });

  it('rejects a fixed-price image request when its full count cannot be reserved', async () => {
    const limited = await createRateLimitIdentity('image-limited', 'skimagelimited');
    await database.main.token.update({ where: { id: limited.id }, data: { remain_quota: 25_000n } });
    const before = await accountState(limited.user_id, limited.id);
    const requestCount = upstreamRequests.length;
    const { response, body } = await postImages(limited.key, 'image-fixed', { n: 3 });
    expect(response.status).toBe(403);
    expect(unmarshal(body)).toMatchObject({ error: { code: 'insufficient_quota' } });
    expect(upstreamRequests).toHaveLength(requestCount);
    const after = await accountState(limited.user_id, limited.id);
    expect(after.user.quota).toBe(before.user.quota);
    expect(after.user.used_quota).toBe(before.user.used_quota);
    expect(after.token.remain_quota).toBe(25_000n);
  });

  it('settles object, split, payload-less, and higher-count image responses safely', async () => {
    const cases = [
      { model: 'image-fixed-object', n: 2, quota: 10_000n, imageCount: 1 },
      { model: 'image-fixed-split', n: 2, quota: 10_000n, imageCount: 1 },
      { model: 'image-fixed-empty', n: 2, quota: 20_000n, imageCount: 2 },
      { model: 'image-fixed-many', n: 1, quota: 20_000n, imageCount: 2 },
    ];
    for (const testCase of cases) {
      const before = await accountState(imageUserId, imageTokenId);
      const { response } = await postImages('skimagee2e', testCase.model, { n: testCase.n });
      expect(response.status).toBe(200);
      const row = await waitForConsumeLog(response.headers.get('x-oneapi-request-id') ?? '');
      expect(row.quota).toBe(testCase.quota);
      expect(unmarshal(row.other)).toMatchObject({ image_count: testCase.imageCount });
      const after = await accountState(imageUserId, imageTokenId);
      expect(before.user.quota - after.user.quota).toBe(testCase.quota);
      expect(before.token.remain_quota - after.token.remain_quota).toBe(testCase.quota);
    }
  });

  it('applies DALL·E size pricing and gpt-image-1 request defaults', async () => {
    const dalle = await postImages('skimagee2e', 'dall-e-2', { n: 2, size: '512x512' });
    expect(dalle.response.status).toBe(200);
    expect(upstreamRequests.at(-1)?.body).toMatchObject({ n: 2, size: '512x512' });
    const dalleRow = await waitForConsumeLog(dalle.response.headers.get('x-oneapi-request-id') ?? '');
    expect(dalleRow.quota).toBe(9_000n);

    const gptImage = await postImages('skimagee2e', 'gpt-image-1', { n: 0 });
    expect(gptImage.response.status).toBe(200);
    expect(upstreamRequests.at(-1)?.body).toMatchObject({ n: 1, quality: 'auto' });
    const gptImageRow = await waitForConsumeLog(gptImage.response.headers.get('x-oneapi-request-id') ?? '');
    expect(gptImageRow.quota).toBe(10_000n);
  });

  it('keeps image count separate from legacy token pricing', async () => {
    const before = await accountState(imageUserId, imageTokenId);
    const { response } = await postImages('skimagee2e', 'image-token', { n: 5 });
    expect(response.status).toBe(200);
    const row = await waitForConsumeLog(response.headers.get('x-oneapi-request-id') ?? '');
    expect(row).toMatchObject({ quota: 18n, prompt_tokens: 10n, completion_tokens: 4n });
    expect(unmarshal(row.other)).toMatchObject({ image_count: 5, billing_mode: 'ratio' });
    const after = await accountState(imageUserId, imageTokenId);
    expect(before.user.quota - after.user.quota).toBe(18n);
  });

  it('acquires image quantity only for expressions that reference image_count', async () => {
    const cases = [
      { model: 'image-expr', n: 3, quota: 15_000n, imageCount: 3 },
      { model: 'image-expr-flat', n: 3, quota: 5_000n, imageCount: 3 },
      { model: 'image-expr-one', n: 3, quota: 5_000n, imageCount: 1 },
    ];
    for (const testCase of cases) {
      const { response } = await postImages('skimagee2e', testCase.model, { n: testCase.n });
      expect(response.status).toBe(200);
      const row = await waitForConsumeLog(response.headers.get('x-oneapi-request-id') ?? '');
      expect(row.quota).toBe(testCase.quota);
      expect(unmarshal(row.other)).toMatchObject({ billing_mode: 'tiered_expr', image_count: testCase.imageCount });
    }
  });

  it('uses the selected auto group ratio before reserving image billing', async () => {
    const token = await createRateLimitIdentity('image-auto', 'skimageauto', 'auto');
    await database.main.token.update({ where: { id: token.id }, data: { auto_groups: marshal(['vip']) } });
    await database.main.option.upsert({
      where: { key: 'GroupRatio' },
      create: { key: 'GroupRatio', value: marshal({ default: 1, vip: 2, svip: 3 }) },
      update: { value: marshal({ default: 1, vip: 2, svip: 3 }) },
    });
    await database.main.option.upsert({
      where: { key: 'UserUsableGroups' },
      create: { key: 'UserUsableGroups', value: marshal({ auto: 'Auto group', default: 'Default group', vip: 'VIP group' }) },
      update: { value: marshal({ auto: 'Auto group', default: 'Default group', vip: 'VIP group' }) },
    });
    try {
      const before = await accountState(token.user_id, token.id);
      const { response } = await postImages(token.key, 'image-fixed', { n: 1 });
      expect(response.status).toBe(200);
      const row = await waitForConsumeLog(response.headers.get('x-oneapi-request-id') ?? '');
      expect(row).toMatchObject({ group: 'vip', quota: 20_000n });
      expect(unmarshal(row.other)).toMatchObject({ group_ratio: 2, user_group_ratio: 2 });
      const after = await accountState(token.user_id, token.id);
      expect(before.user.quota - after.user.quota).toBe(20_000n);
    } finally {
      await database.main.option.deleteMany({ where: { key: { in: ['GroupRatio', 'UserUsableGroups'] } } });
    }
  });

  it('refunds an image reservation when upstream rejects', async () => {
    const before = await accountState(imageUserId, imageTokenId);
    const { response, body } = await postImages('skimagee2e', 'image-fixed-fail', { n: 3 });
    expect(response.status).toBe(500);
    expect(body).toContain('[REDACTED]');
    expect(body).not.toContain(upstreamSecret);
    const after = await accountState(imageUserId, imageTokenId);
    expect(after.user.quota).toBe(before.user.quota);
    expect(after.user.used_quota).toBe(before.user.used_quota);
    expect(after.token.remain_quota).toBe(before.token.remain_quota);
    expect(after.token.used_quota).toBe(before.token.used_quota);
    expect(await database.main.log.count({ where: { request_id: response.headers.get('x-oneapi-request-id') ?? '' } })).toBe(0);
  });

  it('lowers a completed image stream to its actual completion count', async () => {
    const before = await accountState(imageUserId, imageTokenId);
    const { response, body } = await postImages('skimagee2e', 'image-stream', { n: 3, stream: true });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    expect(body.match(/image_generation\.completed/g)).toHaveLength(2);
    expect(body).toContain('data: [DONE]');
    const row = await waitForConsumeLog(response.headers.get('x-oneapi-request-id') ?? '');
    expect(row).toMatchObject({ quota: 20_000n, prompt_tokens: 10n, completion_tokens: 4n, is_stream: true });
    expect(unmarshal(row.other)).toMatchObject({ image_count: 2 });
    const after = await accountState(imageUserId, imageTokenId);
    expect(before.user.quota - after.user.quota).toBe(20_000n);
  });

  it('does not lower image billing when the client aborts an unfinished stream', async () => {
    const before = await accountState(imageUserId, imageTokenId);
    const requestId = await abortImageStream('skimagee2e', 'image-stream-cut', 3);
    const row = await waitForConsumeLog(requestId);
    expect(row).toMatchObject({ quota: 30_000n, is_stream: true });
    expect(unmarshal(row.other)).toMatchObject({ image_count: 3 });
    const after = await accountState(imageUserId, imageTokenId);
    expect(before.user.quota - after.user.quota).toBe(30_000n);
  });

  it('raises image billing when completed events exceed the request before an abort', async () => {
    const before = await accountState(imageUserId, imageTokenId);
    const requestId = await abortImageStream('skimagee2e', 'image-stream-over', 3);
    const row = await waitForConsumeLog(requestId);
    expect(row).toMatchObject({ quota: 40_000n, is_stream: true });
    expect(unmarshal(row.other)).toMatchObject({ image_count: 4 });
    const after = await accountState(imageUserId, imageTokenId);
    expect(before.user.quota - after.user.quota).toBe(40_000n);
  });

  it('converts JSON image responses to SSE without losing split payloads', async () => {
    const { response, body } = await postImages('skimagee2e', 'image-fixed-split', { n: 2, stream: true });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    expect(body.match(/event: image_generation\.completed/g)).toHaveLength(2);
    expect(body).toContain('https://img.example/split.png');
    expect(body).toContain('aW1hZ2U=');
    expect(body).not.toContain('no payload');
    expect(body).toContain('data: [DONE]');
    const row = await waitForConsumeLog(response.headers.get('x-oneapi-request-id') ?? '');
    expect(row).toMatchObject({ quota: 10_000n, is_stream: true });
    expect(unmarshal(row.other)).toMatchObject({ image_count: 1 });
  });

  it('relays speech and bills text plus duration-derived audio tokens', async () => {
    const before = await accountState(audioUserId, audioTokenId);
    const { response, body } = await postSpeech('skaudioe2e', 'tts-stream', { response_format: 'wav' });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('audio/wav');
    expect(body.equals(wavBuffer())).toBe(true);
    const row = await waitForConsumeLog(response.headers.get('x-oneapi-request-id') ?? '');
    expect(row).toMatchObject({ quota: 254n, prompt_tokens: 5n, completion_tokens: 33n, is_stream: false });
    const after = await accountState(audioUserId, audioTokenId);
    expect(before.user.quota - after.user.quota).toBe(254n);
  });

  it('derives PCM speech duration from 24 kHz mono 16-bit samples', async () => {
    const { response, body } = await postSpeech('skaudioe2e', 'tts-stream', { response_format: 'pcm' });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('audio/pcm');
    expect(body).toHaveLength(48_000);
    const row = await waitForConsumeLog(response.headers.get('x-oneapi-request-id') ?? '');
    expect(row).toMatchObject({ quota: 134n, prompt_tokens: 5n, completion_tokens: 17n });
  });

  it('falls back to decimal kilobytes when returned speech has no readable duration', async () => {
    const { response, body } = await postSpeech('skaudioe2e', 'tts-fallback', { response_format: 'wav' });
    expect(response.status).toBe(200);
    expect(body).toHaveLength(2_500);
    const row = await waitForConsumeLog(response.headers.get('x-oneapi-request-id') ?? '');
    expect(row).toMatchObject({ quota: 10n, prompt_tokens: 5n, completion_tokens: 3n });
  });

  it('settles speech SSE from upstream usage details', async () => {
    const before = await accountState(audioUserId, audioTokenId);
    const { response, body } = await postSpeech('skaudioe2e', 'tts-stream', { stream_format: 'sse' });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    expect(body.toString('utf8')).toContain('speech.audio.delta');
    expect(body.toString('utf8')).toContain('data: [DONE]');
    const row = await waitForConsumeLog(response.headers.get('x-oneapi-request-id') ?? '');
    expect(row).toMatchObject({ quota: 65n, prompt_tokens: 4n, completion_tokens: 8n, is_stream: true });
    const after = await accountState(audioUserId, audioTokenId);
    expect(before.user.quota - after.user.quota).toBe(65n);
  });

  it('settles received speech usage after the client aborts the SSE stream', async () => {
    const requestId = await new Promise<string>((resolve, reject) => {
      const request = httpRequest(`${origin}/v1/audio/speech`, {
        method: 'POST',
        headers: { authorization: 'Bearer skaudioe2e', 'content-type': 'application/json' },
      }, (response: IncomingMessage) => {
        resolve(response.headers['x-oneapi-request-id'] as string);
        response.once('data', () => request.destroy());
      });
      request.on('error', reject);
      request.end(marshal({ model: 'tts-stream-cut', input: 'hello', voice: 'alloy', stream_format: 'sse' }));
    });
    const row = await waitForConsumeLog(requestId);
    expect(row).toMatchObject({ quota: 65n, prompt_tokens: 4n, completion_tokens: 8n, is_stream: true });
  });

  it('estimates every transcription file but forwards only the first file', async () => {
    const before = await accountState(audioUserId, audioTokenId);
    const { response, body } = await postAudioForm('skaudioe2e', 'transcriptions', 'whisper-1', [
      ['first.wav', wavBuffer(), 'audio/wav'],
      ['second.wav', wavBuffer(), 'audio/wav'],
    ]);
    expect(response.status).toBe(200);
    expect(unmarshal(body)).toMatchObject({ text: 'hello' });
    const forwarded = upstreamRequests.at(-1);
    expect(forwarded).toMatchObject({
      path: '/v1/audio/transcriptions',
      body: { model: 'whisper-1', fileCount: 1, firstFile: 'first.wav' },
    });
    const row = await waitForConsumeLog(response.headers.get('x-oneapi-request-id') ?? '');
    expect(row).toMatchObject({ quota: 83n, prompt_tokens: 66n, completion_tokens: 0n });
    const after = await accountState(audioUserId, audioTokenId);
    expect(before.user.quota - after.user.quota).toBe(83n);
  });

  it('uses upstream transcription usage when it is present', async () => {
    const { response } = await postAudioForm('skaudioe2e', 'transcriptions', 'whisper-usage');
    expect(response.status).toBe(200);
    const row = await waitForConsumeLog(response.headers.get('x-oneapi-request-id') ?? '');
    expect(row).toMatchObject({ quota: 15n, prompt_tokens: 12n, completion_tokens: 0n });
  });

  it('relays translation with the default JSON format and fixed request pricing', async () => {
    const before = await accountState(audioUserId, audioTokenId);
    const { response, body } = await postAudioForm('skaudioe2e', 'translations', 'audio-fixed');
    expect(response.status).toBe(200);
    expect(unmarshal(body)).toMatchObject({ text: 'hello' });
    expect(upstreamRequests.at(-1)).toMatchObject({
      path: '/v1/audio/translations',
      body: { model: 'audio-fixed', fileCount: 1 },
    });
    const row = await waitForConsumeLog(response.headers.get('x-oneapi-request-id') ?? '');
    expect(row).toMatchObject({ quota: 10_000n });
    const after = await accountState(audioUserId, audioTokenId);
    expect(before.user.quota - after.user.quota).toBe(10_000n);
  });

  it('rejects missing files and unreadable audio before reservation or upstream', async () => {
    const before = await accountState(audioUserId, audioTokenId);
    const requestCount = upstreamRequests.length;
    const missing = await postAudioForm('skaudioe2e', 'transcriptions', 'whisper-1', []);
    expect(missing.response.status).toBe(400);
    expect(unmarshal(missing.body)).toMatchObject({ error: { param: 'file' } });
    const invalid = await postAudioForm('skaudioe2e', 'transcriptions', 'whisper-1', [
      ['invalid.wav', Buffer.from('not audio'), 'audio/wav'],
    ]);
    expect(invalid.response.status).toBe(400);
    expect(unmarshal(invalid.body)).toMatchObject({ error: { param: 'file' } });
    expect(upstreamRequests).toHaveLength(requestCount);
    const after = await accountState(audioUserId, audioTokenId);
    expect(after.user.quota).toBe(before.user.quota);
    expect(after.user.used_quota).toBe(before.user.used_quota);
    expect(after.token.remain_quota).toBe(before.token.remain_quota);
  });

  it('refunds speech and transcription reservations when upstream rejects', async () => {
    const before = await accountState(audioUserId, audioTokenId);
    const speech = await postSpeech('skaudioe2e', 'tts-fail');
    expect(speech.response.status).toBe(500);
    expect(speech.body.toString('utf8')).toContain('[REDACTED]');
    const transcription = await postAudioForm('skaudioe2e', 'transcriptions', 'whisper-fail');
    expect(transcription.response.status).toBe(500);
    expect(transcription.body).toContain('[REDACTED]');
    const after = await accountState(audioUserId, audioTokenId);
    expect(after.user.quota).toBe(before.user.quota);
    expect(after.user.used_quota).toBe(before.user.used_quota);
    expect(after.token.remain_quota).toBe(before.token.remain_quota);
    expect(after.token.used_quota).toBe(before.token.used_quota);
  });

  it('enforces the total request window with the original 429 error shape', async () => {
    const token = await createRateLimitIdentity('rate-total', 'skratetotal');
    await configureRateLimit(1, 0);
    expect((await postChat(token.key, 'gpt-4o')).response.status).toBe(200);
    const { response, body } = await postChat(token.key, 'gpt-4o');
    expect(response.status).toBe(429);
    expect(unmarshal(body)).toEqual({
      error: {
        message: 'You have reached the total request limit: maximum 1 requests in 1 minutes, including failed attempts. Please check that your requests are correct',
        type: 'new_api_error',
        param: '',
        code: '',
      },
    });
  });

  it('does not consume the success window when an upstream request fails', async () => {
    const token = await createRateLimitIdentity('rate-success', 'skratesuccess');
    await configureRateLimit(0, 1);
    expect((await postChat(token.key, 'gpt-4o-fail')).response.status).toBe(500);
    expect((await postChat(token.key, 'gpt-4o')).response.status).toBe(200);
    expect((await postChat(token.key, 'gpt-4o')).response.status).toBe(429);
  });

  it('releases the success slot after a started stream fails', async () => {
    const token = await createRateLimitIdentity('rate-stream', 'skratestream');
    await configureRateLimit(0, 1);
    expect((await postChat(token.key, 'gpt-4o-cut', true)).response.status).toBe(200);
    expect((await postChat(token.key, 'gpt-4o')).response.status).toBe(200);
    expect((await postChat(token.key, 'gpt-4o')).response.status).toBe(429);
  });

  it('counts configured groups independently and keeps the global fallback', async () => {
    const defaultToken = await createRateLimitIdentity('rate-default', 'skratedefault');
    const vipToken = await createRateLimitIdentity('rate-vip', 'skratevip', 'vip');
    const fallbackToken = await createRateLimitIdentity('rate-fallback', 'skratefallback', '', 'svip');
    await configureRateLimit(1, 0, { default: [1, 0], vip: [1, 0] });

    expect((await postChat(defaultToken.key, 'gpt-4o')).response.status).toBe(200);
    expect((await postChat(defaultToken.key, 'gpt-4o')).response.status).toBe(429);
    expect((await postChat(vipToken.key, 'gpt-4o')).response.status).toBe(200);
    expect((await postChat(vipToken.key, 'gpt-4o')).response.status).toBe(429);
    expect((await postChat(fallbackToken.key, 'gpt-4o')).response.status).toBe(200);
    expect((await postChat(fallbackToken.key, 'gpt-4o')).response.status).toBe(429);
  });

  it('reserves a success slot while the first request is still in flight', async () => {
    const token = await createRateLimitIdentity('rate-concurrent', 'skrateconcurrent');
    await configureRateLimit(0, 1);
    let markEntered!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolve) => { markEntered = resolve; });
    const wait = new Promise<void>((resolve) => { release = resolve; });
    upstreamGate = { entered, wait, markEntered };
    const first = postChat(token.key, 'gpt-4o-hold');
    let firstStatus = 0;
    try {
      await entered;
      expect((await postChat(token.key, 'gpt-4o')).response.status).toBe(429);
      upstreamGate = null;
      release();
      firstStatus = (await first).response.status;
    } finally {
      upstreamGate = null;
      release();
      await first;
    }
    expect(firstStatus).toBe(200);
    expect((await postChat(token.key, 'gpt-4o')).response.status).toBe(429);
  });

  describe('raw Alpha search and DeepSeek tools relay', () => {
    const baseKey = 'skrawtoolse2e';
    const newApiKey = 'skrawnewapi';
    const advancedKey = 'skrawadvanced';
    const alphaModels = [
      'alpha-base',
      'alpha-mapped',
      'alpha-newapi',
      'alpha-codex',
      'alpha-advanced',
      'alpha-openai-only',
    ];
    let baseUserId = 0;
    let baseTokenId = 0;
    let baseChannelId = 0;

    async function createRawChannel(name: string, type: number, settings = '{}', key = upstreamSecret, mapping = '') {
      const channel = await database.main.channel.create({
        data: {
          type,
          key,
          name,
          model_mapping: mapping,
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
          settings,
        },
      });
      return channel;
    }

    beforeAll(async () => {
      const baseToken = await createRateLimitIdentity('raw-tools-user', baseKey);
      baseUserId = baseToken.user_id;
      baseTokenId = baseToken.id;
      await createRateLimitIdentity('raw-newapi-user', newApiKey, 'raw-newapi', 'raw-newapi');
      await createRateLimitIdentity('raw-advanced-user', advancedKey, 'raw-advanced', 'raw-advanced');
      await database.main.option.upsert({
        where: { key: 'GroupRatio' },
        create: { key: 'GroupRatio', value: marshal({ default: 1, vip: 1, svip: 1, 'raw-newapi': 1, 'raw-advanced': 1 }) },
        update: { value: marshal({ default: 1, vip: 1, svip: 1, 'raw-newapi': 1, 'raw-advanced': 1 }) },
      });
      const ratioOption = await database.main.option.findUniqueOrThrow({ where: { key: 'ModelRatio' } });
      const ratios = unmarshal(ratioOption.value) as Record<string, unknown>;
      for (const model of alphaModels) ratios[model] = 1.25;
      await database.main.option.update({ where: { key: 'ModelRatio' }, data: { value: marshal(ratios) } });

      const sub2api = await createRawChannel(
        'raw-sub2api',
        59,
        '{}',
        upstreamSecret,
        marshal({ 'alpha-mapped': 'alpha-upstream' }),
      );
      baseChannelId = sub2api.id;
      const newapi = await createRawChannel(
        'raw-newapi',
        60,
        '{}',
        upstreamSecret,
        marshal({ 'deepseek-search': 'deepseek-upstream', 'deepseek-fetch': 'fetch-upstream' }),
      );
      const codex = await createRawChannel(
        'raw-codex',
        57,
        '{}',
        marshal({ access_token: 'codex-access-token', account_id: 'codex-account', type: 'codex' }),
      );
      const advanced = await createRawChannel('raw-advanced', 58, marshal({
        advanced_custom: {
          advanced_routes: [
            {
              incoming_path: '/v1/alpha/search',
              upstream_path: '/custom/alpha/{model}',
              converter: 'none',
              models: ['alpha-advanced'],
              auth: { type: 'header', name: 'x-provider-key', value: 'prefix-{api_key}' },
            },
            {
              incoming_path: '/v1/tools/search',
              upstream_path: '/custom/tools/search',
              converter: 'none',
              models: ['deepseek-search'],
              auth: { type: 'query', name: 'api_key', value: '{api_key}' },
            },
            {
              incoming_path: '/v1/tools/fetch',
              upstream_path: '/custom/tools/fetch',
              converter: 'none',
              models: ['deepseek-fetch'],
              auth: { type: 'query', name: 'api_key', value: '{api_key}' },
            },
          ],
        },
      }), 'advanced-secret');
      const deepseek = await createRawChannel('raw-deepseek', 43);
      await database.main.ability.createMany({
        data: [
          { group: 'default', model: 'alpha-base', channel_id: sub2api.id, enabled: true },
          { group: 'default', model: 'alpha-mapped', channel_id: sub2api.id, enabled: true },
          { group: 'default', model: 'alpha-newapi', channel_id: newapi.id, enabled: true },
          { group: 'default', model: 'alpha-codex', channel_id: codex.id, enabled: true },
          { group: 'default', model: 'alpha-advanced', channel_id: advanced.id, enabled: true },
          { group: 'default', model: 'alpha-openai-only', channel_id: channelId, enabled: true },
          { group: 'default', model: 'deepseek-search', channel_id: deepseek.id, enabled: true },
          { group: 'default', model: 'deepseek-fetch', channel_id: deepseek.id, enabled: true },
          { group: 'raw-newapi', model: 'deepseek-search', channel_id: newapi.id, enabled: true },
          { group: 'raw-newapi', model: 'deepseek-fetch', channel_id: newapi.id, enabled: true },
          { group: 'raw-advanced', model: 'deepseek-search', channel_id: advanced.id, enabled: true },
          { group: 'raw-advanced', model: 'deepseek-fetch', channel_id: advanced.id, enabled: true },
        ],
      });
    }, 120_000);

    it('preserves Alpha request and response bytes, never streams, and bills one preview search', async () => {
      const before = await accountState(baseUserId, baseTokenId, baseChannelId);
      const requestBody = ' { "model" : "alpha-base", "stream":true, "unknown":{"a":1,"a":2} } \n';
      const { response, body } = await postRawTool('alpha/search', requestBody);
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toBe('text/event-stream');
      expect(body).toBe('data: {"id":"alpha-stream"}\n\n');
      expect(upstreamRawRequests.at(-1)).toMatchObject({
        path: '/v1/alpha/search',
        body: requestBody,
        headers: { authorization: `Bearer ${upstreamSecret}` },
      });
      const after = await accountState(baseUserId, baseTokenId, baseChannelId);
      expect(before.user.quota - after.user.quota).toBe(5_000n);
      expect(before.token.remain_quota - after.token.remain_quota).toBe(5_000n);
      expect(after.channel.used_quota - before.channel.used_quota).toBe(5_000n);
      expect(after.user.request_count - before.user.request_count).toBe(1);
      const row = await waitForConsumeLog(response.headers.get('x-oneapi-request-id') ?? '');
      expect(row).toMatchObject({
        model_name: 'alpha-base',
        quota: 5_000n,
        prompt_tokens: 0n,
        completion_tokens: 0n,
        is_stream: false,
      });
      expect(unmarshal(row.other)).toMatchObject({
        tool_surcharges: [{ name: 'web_search_preview', count: 1, price: 10 }],
      });
    });

    it('passes an arbitrary successful Alpha body through and still bills it', async () => {
      const { response, body } = await postRawTool(
        'alpha/search',
        marshal({ model: 'alpha-base', id: 'alpha-arbitrary' }),
      );
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toBe('text/plain');
      expect(body).toBe('not-json\n{"results":[]}');
    });

    it('maps only the Alpha model and keeps the original model for billing', async () => {
      const { response } = await postRawTool(
        'alpha/search',
        marshal({ model: 'alpha-mapped', input: 'hello', future: { keep: true } }),
      );
      expect(response.status).toBe(200);
      expect(unmarshal(upstreamRawRequests.at(-1)?.body ?? '')).toEqual({
        model: 'alpha-upstream',
        input: 'hello',
        future: { keep: true },
      });
      const row = await waitForConsumeLog(response.headers.get('x-oneapi-request-id') ?? '');
      expect(row.model_name).toBe('alpha-mapped');
      expect(unmarshal(row.other)).toMatchObject({
        is_model_mapped: true,
        upstream_model_name: 'alpha-upstream',
      });
    });

    it.each([
      ['alpha-newapi', '/v1/alpha/search'],
      ['alpha-codex', '/backend-api/codex/alpha/search'],
      ['alpha-advanced', '/custom/alpha/alpha-advanced'],
    ])('uses the %s channel URL and authentication contract', async (model, expectedPath) => {
      const { response } = await postRawTool('alpha/search', marshal({ model }));
      expect(response.status).toBe(200);
      const upstreamRequest = upstreamRawRequests.at(-1);
      expect(new URL(upstreamRequest?.path ?? '/', 'http://localhost').pathname).toBe(expectedPath);
      if (model === 'alpha-codex') {
        expect(upstreamRequest?.headers).toMatchObject({
          authorization: 'Bearer codex-access-token',
          'chatgpt-account-id': 'codex-account',
          'openai-beta': 'responses=experimental',
          originator: 'codex_cli_rs',
        });
      } else if (model === 'alpha-advanced') {
        expect(upstreamRequest?.headers['x-provider-key']).toBe('prefix-advanced-secret');
      } else {
        expect(upstreamRequest?.headers.authorization).toBe(`Bearer ${upstreamSecret}`);
      }
    });

    it('does not select an OpenAI-only channel for Alpha search', async () => {
      const count = upstreamRawRequests.length;
      const { response } = await postRawTool('alpha/search', marshal({ model: 'alpha-openai-only' }));
      expect(response.status).toBe(503);
      expect(upstreamRawRequests).toHaveLength(count);
    });

    it('preserves an Alpha upstream error status, redacts its key, and refunds', async () => {
      const before = await accountState(baseUserId, baseTokenId, baseChannelId);
      const { response, body } = await postRawTool(
        'alpha/search',
        marshal({ model: 'alpha-base', id: 'alpha-error' }),
      );
      expect(response.status).toBe(429);
      expect(body).not.toContain(upstreamSecret);
      const after = await accountState(baseUserId, baseTokenId, baseChannelId);
      expect(after.user.quota).toBe(before.user.quota);
      expect(after.token.remain_quota).toBe(before.token.remain_quota);
      expect(after.user.request_count).toBe(before.user.request_count);
    });

    it('forwards DeepSeek bytes without injecting a model and bills the routing name once', async () => {
      const before = await accountState(baseUserId, baseTokenId, baseChannelId);
      const requestBody = ' { "model":"client-ignored", "query":"deepseek", "future":{"x":1} } ';
      const { response, body } = await postRawTool('tools/search', requestBody);
      expect(response.status).toBe(200);
      expect(body).toBe('{  "results": [{"title":"result"}] }');
      expect(upstreamRawRequests.at(-1)).toMatchObject({
        path: '/v1/tools/search',
        body: requestBody,
        headers: { authorization: `Bearer ${upstreamSecret}` },
      });
      const after = await accountState(baseUserId, baseTokenId, baseChannelId);
      expect(before.user.quota - after.user.quota).toBe(375n);
      expect(before.token.remain_quota - after.token.remain_quota).toBe(375n);
      const row = await waitForConsumeLog(response.headers.get('x-oneapi-request-id') ?? '');
      expect(row).toMatchObject({ model_name: 'deepseek-search', quota: 375n, prompt_tokens: 0n });
    });

    it('bills DeepSeek Fetch only when content is non-empty', async () => {
      const before = await accountState(baseUserId, baseTokenId, baseChannelId);
      const { response } = await postRawTool('tools/fetch', marshal({ url: 'https://example.com/' }));
      expect(response.status).toBe(200);
      const after = await accountState(baseUserId, baseTokenId, baseChannelId);
      expect(before.user.quota - after.user.quota).toBe(375n);
    });

    it.each([
      ['tools/search', 'empty'],
      ['tools/fetch', 'empty'],
      ['tools/search', 'invalid'],
    ] as const)('refunds %s when a successful %s response is not billable', async (endpoint, query) => {
      const before = await accountState(baseUserId, baseTokenId, baseChannelId);
      const { response, body } = await postRawTool(endpoint, marshal({ query }));
      expect(response.status).toBe(200);
      if (query === 'invalid') expect(body).toBe('not-json\n{"results":[]}');
      const after = await accountState(baseUserId, baseTokenId, baseChannelId);
      expect(after.user.quota).toBe(before.user.quota);
      expect(after.token.remain_quota).toBe(before.token.remain_quota);
      expect(after.user.request_count).toBe(before.user.request_count);
      expect(await database.main.log.findFirst({
        where: { request_id: response.headers.get('x-oneapi-request-id') ?? '', type: 2n },
      })).toBeNull();
    });

    it('preserves DeepSeek upstream errors and releases the reservation', async () => {
      const before = await accountState(baseUserId, baseTokenId, baseChannelId);
      const { response, body } = await postRawTool('tools/search', marshal({ query: 'error' }));
      expect(response.status).toBe(404);
      expect(body).not.toContain(upstreamSecret);
      const after = await accountState(baseUserId, baseTokenId, baseChannelId);
      expect(after.user.quota).toBe(before.user.quota);
      expect(after.user.request_count).toBe(before.user.request_count);
    });

    it('maps DeepSeek tools on NewAPI while retaining route-based billing', async () => {
      const token = await database.main.token.findUniqueOrThrow({ where: { key: newApiKey } });
      const channel = await database.main.channel.findFirstOrThrow({ where: { name: 'raw-newapi' } });
      const { response } = await postRawTool('tools/search', marshal({ query: 'ok' }), newApiKey);
      expect(response.status).toBe(200);
      expect(unmarshal(upstreamRawRequests.at(-1)?.body ?? '')).toEqual({
        query: 'ok',
        model: 'deepseek-upstream',
      });
      const row = await waitForConsumeLog(response.headers.get('x-oneapi-request-id') ?? '');
      expect(row).toMatchObject({ model_name: 'deepseek-search', quota: 375n, channel_id: BigInt(channel.id) });
      const after = await accountState(token.user_id, token.id, channel.id);
      expect(after.user.quota).toBe(999_625n);
    });

    it('uses Advanced Custom tool routes and query authentication', async () => {
      const { response } = await postRawTool('tools/search', marshal({ query: 'ok' }), advancedKey);
      expect(response.status).toBe(200);
      const upstreamRequest = upstreamRawRequests.at(-1);
      const url = new URL(upstreamRequest?.path ?? '/', 'http://localhost');
      expect(url.pathname).toBe('/custom/tools/search');
      expect(url.searchParams.get('api_key')).toBe('advanced-secret');
      expect(upstreamRequest?.headers.authorization).toBeUndefined();
    });

    it('validates Alpha model but leaves DeepSeek query and URL validation to upstream', async () => {
      const count = upstreamRawRequests.length;
      expect((await postRawTool('alpha/search', '{}')).response.status).toBe(400);
      expect((await postRawTool('alpha/search', marshal({ model: 7 }))).response.status).toBe(400);
      expect(upstreamRawRequests).toHaveLength(count);
      expect((await postRawTool('tools/search', '{}')).response.status).toBe(200);
      expect((await postRawTool('tools/fetch', '{}')).response.status).toBe(200);
    });
  });

  describe('generic OpenAI-compatible channels', () => {
    const key = 'skgenericchannels';
    const specs = [
      { type: 8, name: 'custom', key: 'custom-secret', model: 'generic-custom', mapped: 'custom-upstream', basePath: '/custom/{model}/{model}/chat/completions' },
      { type: 19, name: '360', key: '360-secret', model: 'generic-360', mapped: '360-upstream', basePath: '/360' },
      { type: 31, name: 'lingyiwanwu', key: 'lingyiwanwu-secret', model: 'generic-lingyiwanwu', mapped: 'lingyiwanwu-upstream', basePath: '/lingyiwanwu' },
    ];

    beforeAll(async () => {
      const token = await createRateLimitIdentity('generic-channel-user', key, 'generic-group', 'generic-group');
      const ratioOption = await database.main.option.findUniqueOrThrow({ where: { key: 'ModelRatio' } });
      const ratios = unmarshal(ratioOption.value) as Record<string, unknown>;
      for (const spec of specs) ratios[spec.model] = 1.25;
      await database.main.option.update({ where: { key: 'ModelRatio' }, data: { value: marshal(ratios) } });
      const groupOption = await database.main.option.findUnique({ where: { key: 'GroupRatio' } });
      const groupRatios = groupOption === null ? {} : unmarshal(groupOption.value) as Record<string, unknown>;
      groupRatios['generic-group'] = 1;
      await database.main.option.upsert({
        where: { key: 'GroupRatio' },
        create: { key: 'GroupRatio', value: marshal(groupRatios) },
        update: { value: marshal(groupRatios) },
      });
      for (const spec of specs) {
        const channel = await database.main.channel.create({
          data: {
            type: spec.type,
            key: spec.key,
            name: `generic-${spec.name}`,
            created_time: 1n,
            test_time: 0n,
            response_time: 0,
            base_url: `${upstreamOrigin}${spec.basePath}`,
            balance: 0,
            balance_updated_time: 0n,
            other: '{}',
            models: '',
            other_info: '',
            channel_info: {},
            model_mapping: marshal({ [spec.model]: spec.mapped }),
            settings: '{}',
          },
        });
        await database.main.ability.create({
          data: { group: 'generic-group', model: spec.model, channel_id: channel.id, enabled: true },
        });
      }
      expect(token.status).toBe(1);
    });

    it('preserves Custom full-URL routing and generic 360/LingYiWanWu forwarding', async () => {
      for (const spec of specs) {
        const { response, body } = await postChat(key, spec.model);
        expect(response.status).toBe(200);
        expect(unmarshal(body)).toMatchObject({
          choices: [expect.objectContaining({ message: expect.objectContaining({ content: 'hello' }) })],
        });
        expect(upstreamRequests.at(-1)).toEqual({
          path: spec.type === 8
            ? `/custom/${spec.mapped}/${spec.mapped}/chat/completions`
            : `/${spec.name}/v1/chat/completions`,
          body: expect.objectContaining({ model: spec.mapped }),
        });
        expect(upstreamRequestHeaders.at(-1)?.authorization).toBe(`Bearer ${spec.key}`);
        const row = await waitForConsumeLog(response.headers.get('x-oneapi-request-id') ?? '');
        expect(row).toMatchObject({ model_name: spec.model, prompt_tokens: 10n, completion_tokens: 4n });
      }
    });

    it('does not select Custom channels for raw tool endpoints', async () => {
      const count = upstreamRequests.length;
      const { response } = await postRawTool('tools/search', marshal({ query: 'ok' }), key);
      expect(response.status).toBe(503);
      expect(upstreamRequests).toHaveLength(count);
    });
  });

  describe('Advanced Custom channel types', () => {
    const key = 'skadvancedcustom';
    const specs = [
      { type: 58, name: 'advanced', model: 'advanced-chat', mapped: 'advanced-upstream', alpha: 'advanced-alpha' },
      { type: 62, name: 'vllm', model: 'vllm-chat', mapped: 'vllm-upstream', alpha: 'vllm-alpha' },
      { type: 63, name: 'sglang', model: 'sglang-chat', mapped: 'sglang-upstream', alpha: 'sglang-alpha' },
    ];

    beforeAll(async () => {
      const token = await createRateLimitIdentity('advanced-custom-user', key, 'advanced-group', 'advanced-group');
      const ratioOption = await database.main.option.findUniqueOrThrow({ where: { key: 'ModelRatio' } });
      const ratios = unmarshal(ratioOption.value) as Record<string, unknown>;
      for (const spec of specs) {
        ratios[spec.model] = 1;
        ratios[spec.alpha] = 1;
      }
      ratios['advanced-unmatched'] = 1;
      ratios['advanced-converter'] = 1;
      ratios['advanced-response-converter'] = 1;
      ratios['sglang-rerank'] = 1;
      await database.main.option.update({ where: { key: 'ModelRatio' }, data: { value: marshal(ratios) } });
      const groupOption = await database.main.option.findUnique({ where: { key: 'GroupRatio' } });
      const groupRatios = groupOption === null ? {} : unmarshal(groupOption.value) as Record<string, unknown>;
      groupRatios['advanced-group'] = 1;
      await database.main.option.upsert({
        where: { key: 'GroupRatio' },
        create: { key: 'GroupRatio', value: marshal(groupRatios) },
        update: { value: marshal(groupRatios) },
      });
      for (const spec of specs) {
        const upstreamKey = `${spec.name}-secret`;
        const auth = spec.type === 58
          ? { type: 'header', name: 'x-provider-key', value: 'prefix-{api_key}' }
          : spec.type === 62 ? { type: 'query', name: 'api_key', value: '{api_key}' } : undefined;
        const routes: Array<Record<string, unknown>> = [
          {
            incoming_path: '/v1/chat/completions',
            upstream_path: '/wrong/{model}',
            models: ['other-model'],
          },
          {
            incoming_path: '/v1/chat/completions',
            upstream_path: `/typed/${spec.name}/{model}/chat/completions`,
            models: [spec.model],
            ...(auth === undefined ? {} : { auth }),
          },
          {
            incoming_path: '/v1/responses',
            upstream_path: `/responses-native/${spec.name}/{model}`,
            models: [spec.model],
            ...(auth === undefined ? {} : { auth }),
          },
          {
            incoming_path: '/v1/audio/transcriptions',
            upstream_path: `/audio-native/${spec.name}/{model}`,
            models: [spec.model],
            ...(auth === undefined ? {} : { auth }),
          },
          {
            incoming_path: '/v1/alpha/search',
            upstream_path: `/alpha-native/${spec.name}/{model}`,
            models: [spec.alpha],
            ...(auth === undefined ? {} : { auth }),
          },
        ];
        if (spec.type === 63) {
          routes.push({
            incoming_path: '/v1/rerank',
            upstream_path: `/rerank-native/${spec.name}/{model}`,
            models: ['sglang-rerank'],
            converter: 'jina_rerank_to_sglang',
          });
        }
        if (spec.type === 58) {
          routes.push(
            {
              incoming_path: '/v1/chat/completions',
              upstream_path: `/responses-native/${spec.name}-converter/{model}`,
              models: ['advanced-converter'],
              converter: 'openai_chat_completions_to_openai_responses',
            },
            {
              incoming_path: '/v1/responses',
              upstream_path: `/typed/${spec.name}-response-converter/{model}/chat/completions`,
              models: ['advanced-response-converter'],
              converter: 'openai_responses_to_openai_chat_completions',
            },
          );
        }
        const channel = await database.main.channel.create({
          data: {
            type: spec.type,
            key: upstreamKey,
            name: `advanced-${spec.name}`,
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
            model_mapping: marshal({
              [spec.model]: spec.mapped,
              [spec.alpha]: `${spec.mapped}-alpha`,
              ...(spec.type === 58 ? {
                'advanced-converter': spec.mapped,
                'advanced-response-converter': spec.mapped,
              } : {}),
              ...(spec.type === 63 ? { 'sglang-rerank': `${spec.mapped}-reranker` } : {}),
            }),
            settings: marshal({ advanced_custom: { advanced_routes: routes } }),
          },
        });
        await database.main.ability.create({
          data: { group: 'advanced-group', model: spec.model, channel_id: channel.id, enabled: true },
        });
        await database.main.ability.create({
          data: { group: 'advanced-group', model: spec.alpha, channel_id: channel.id, enabled: true },
        });
        if (spec.type === 63) {
          await database.main.ability.create({
            data: { group: 'advanced-group', model: 'sglang-rerank', channel_id: channel.id, enabled: true },
          });
        }
        if (spec.type === 58) {
          await database.main.ability.createMany({
            data: ['advanced-unmatched', 'advanced-converter', 'advanced-response-converter'].map((model) => ({
              group: 'advanced-group', model, channel_id: channel.id, enabled: true,
            })),
          });
        }
      }
      expect(token.status).toBe(1);
    });

    it('routes typed, form, Responses, and raw requests using original models and route auth', async () => {
      for (const spec of specs) {
        const query = spec.type === 62 ? `?api_key=${spec.name}-secret` : '';
        const { response, body } = await postChat(key, spec.model);
        expect(response.status).toBe(200);
        expect(unmarshal(body)).toMatchObject({
          choices: [expect.objectContaining({ message: expect.objectContaining({ content: 'hello' }) })],
        });
        expect(upstreamRequests.at(-1)).toEqual({
          path: `/typed/${spec.name}/${spec.mapped}/chat/completions${query}`,
          body: expect.objectContaining({ model: spec.mapped }),
        });
        if (spec.type === 58) expect(upstreamRequestHeaders.at(-1)?.['x-provider-key']).toBe(`prefix-${spec.name}-secret`);
        else expect(upstreamRequestHeaders.at(-1)?.authorization).toBe(spec.type === 62 ? undefined : `Bearer ${spec.name}-secret`);
        const row = await waitForConsumeLog(response.headers.get('x-oneapi-request-id') ?? '');
        expect(row).toMatchObject({ model_name: spec.model, prompt_tokens: 10n, completion_tokens: 4n });

        const responses = await postResponses(key, spec.model);
        expect(responses.response.status).toBe(200);
        expect(unmarshal(responses.body)).toMatchObject({
          status: 'completed',
          output: [expect.objectContaining({ type: 'message' })],
        });
        expect(upstreamRequests.at(-1)?.path).toBe(`/responses-native/${spec.name}/${spec.mapped}${query}`);

        const audio = await postAudioForm(key, 'transcriptions', spec.model);
        expect(audio.response.status).toBe(200);
        expect(unmarshal(audio.body)).toMatchObject({ text: 'hello' });
        expect(upstreamRequests.at(-1)).toMatchObject({
          path: `/audio-native/${spec.name}/${spec.mapped}${query}`,
          body: { model: spec.mapped, fileCount: 1, firstFile: 'sample.wav' },
        });

        const alpha = await postRawTool('alpha/search', marshal({ model: spec.alpha, query: 'lookup' }), key);
        expect(alpha.response.status).toBe(200);
        expect(unmarshal(alpha.body)).toMatchObject({ results: [{ title: 'result' }] });
        expect(upstreamRawRequests.at(-1)?.path).toBe(`/alpha-native/${spec.name}/${spec.mapped}-alpha${query}`);
        expect(unmarshal(upstreamRawRequests.at(-1)?.body ?? '{}')).toMatchObject({ model: `${spec.mapped}-alpha` });
      }
    });

    it('converts Chat requests and Responses replies without changing the billed model', async () => {
      const { response, body } = await postChat(key, 'advanced-converter');
      expect(response.status).toBe(200);
      expect(unmarshal(body)).toMatchObject({
        id: 'resp-local', object: 'chat.completion',
        choices: [{ message: { role: 'assistant', content: 'hello' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
      });
      expect(upstreamRequests.at(-1)).toMatchObject({
        path: '/responses-native/advanced-converter/advanced-upstream',
        body: { model: 'advanced-upstream', input: [{ role: 'user', content: 'hi' }], stream: false },
      });
      const row = await waitForConsumeLog(response.headers.get('x-oneapi-request-id') ?? '');
      expect(row).toMatchObject({ model_name: 'advanced-converter', prompt_tokens: 10n, completion_tokens: 4n });
    });

    it('converts Responses requests and Chat replies without changing the billed model', async () => {
      const { response, body } = await postResponses(key, 'advanced-response-converter');
      expect(response.status).toBe(200);
      expect(unmarshal(body)).toMatchObject({
        id: 'chatcmpl-local', object: 'response', status: 'completed',
        output: [expect.objectContaining({ type: 'message', content: [expect.objectContaining({ text: 'hello' })] })],
        usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 },
      });
      expect(upstreamRequests.at(-1)).toMatchObject({
        path: '/typed/advanced-response-converter/advanced-upstream/chat/completions',
        body: { model: 'advanced-upstream', messages: [{ role: 'user', content: 'hi' }], stream: false },
      });
      const row = await waitForConsumeLog(response.headers.get('x-oneapi-request-id') ?? '');
      expect(row).toMatchObject({ model_name: 'advanced-response-converter', prompt_tokens: 10n, completion_tokens: 4n });
    });

    it('converts streams in both directions and settles upstream usage', async () => {
      const chat = await postChat(key, 'advanced-converter', true);
      expect(chat.response.status).toBe(200);
      expect(chat.body).toContain('chat.completion.chunk');
      expect(chat.body).toContain('"content":"hello"');
      expect(chat.body).toContain('data: [DONE]');
      expect(chat.body).not.toContain('response.output_text.delta');
      const chatRow = await waitForConsumeLog(chat.response.headers.get('x-oneapi-request-id') ?? '');
      expect(chatRow).toMatchObject({ model_name: 'advanced-converter', prompt_tokens: 10n, completion_tokens: 4n, is_stream: true });

      const responses = await postResponses(key, 'advanced-response-converter', true);
      expect(responses.response.status).toBe(200);
      expect(responses.body).toContain('response.created');
      expect(responses.body).toContain('response.output_text.delta');
      expect(responses.body).toContain('response.completed');
      expect(responses.body).not.toContain('data: [DONE]');
      const responsesRow = await waitForConsumeLog(responses.response.headers.get('x-oneapi-request-id') ?? '');
      expect(responsesRow).toMatchObject({ model_name: 'advanced-response-converter', prompt_tokens: 10n, completion_tokens: 4n, is_stream: true });
    });

    it('converts SGLang rerank arrays and bills the full prompt estimate', async () => {
      const estimatedPromptTokens = count('sglang-rerank', 'first\nmap[text:second]\nquery');
      const { response, body } = await postTextEndpoint(key, 'rerank', {
        model: 'sglang-rerank',
        query: 'query',
        documents: ['first', { text: 'second' }],
        top_n: 1,
        return_documents: true,
      });
      expect(response.status).toBe(200);
      expect(unmarshal(body)).toMatchObject({
        results: [{ index: 1, relevance_score: 0.9, document: { text: { text: 'second' } } }],
        usage: { prompt_tokens: estimatedPromptTokens, completion_tokens: 0, total_tokens: estimatedPromptTokens },
      });
      expect(upstreamRequests.at(-1)).toMatchObject({
        path: '/rerank-native/sglang/sglang-upstream-reranker',
        body: {
          model: 'sglang-upstream-reranker', query: 'query', documents: ['first', { text: 'second' }],
          top_n: 1, return_documents: true,
        },
      });
      const row = await waitForConsumeLog(response.headers.get('x-oneapi-request-id') ?? '');
      expect(row).toMatchObject({
        model_name: 'sglang-rerank', prompt_tokens: BigInt(estimatedPromptTokens), completion_tokens: 0n,
      });
    });

    it('rejects unmatched routes before contacting upstream', async () => {
      const requestCount = upstreamRequests.length;
      const unmatched = await postChat(key, 'advanced-unmatched');
      expect(unmatched.response.status).toBe(503);
      expect(unmarshal(unmatched.body)).toMatchObject({ error: { message: `No available channel for model advanced-unmatched` } });
      expect(upstreamRequests).toHaveLength(requestCount);
    });
  });

  describe('channel-specific OpenAI-compatible relay', () => {
    const key = 'skchannelspecific';
    const codexAccessToken = 'codex-ordinary-access-token';
    const codexAccountId = 'codex-ordinary-account';
    const modelNames = [
      'codex-responses',
      'codex-responses-stream',
      'codex-responses-fail',
      'codex-compact',
      'codex-chat-only',
      'codex-system-responses',
      'codex-system-compact',
      'codex-invalid-key',
      'deepseek-chat',
      'deepseek-completions',
      'deepseek-responses',
      'deepseek-chat-fail',
      'deepseek-compact-only',
      'deepseek-embedding-only',
      'newapi-chat',
      'newapi-chat-mapped',
      'newapi-compact',
      'newapi-rerank-only',
      'sub2api-embedding',
      'sub2api-responses',
      'sub2api-audio-only',
    ];
    let baseUserId = 0;
    let baseTokenId = 0;
    let codexChannelId = 0;
    let deepseekChannelId = 0;
    let newapiChannelId = 0;
    let sub2apiChannelId = 0;

    beforeAll(async () => {
      const token = await createRateLimitIdentity('channel-specific-user', key);
      baseUserId = token.user_id;
      baseTokenId = token.id;
      const groupOption = await database.main.option.findUnique({ where: { key: 'GroupRatio' } });
      const groupRatios = groupOption === null ? {} : unmarshal(groupOption.value) as Record<string, unknown>;
      groupRatios['default'] = 1;
      await database.main.option.upsert({
        where: { key: 'GroupRatio' },
        create: { key: 'GroupRatio', value: marshal(groupRatios) },
        update: { value: marshal(groupRatios) },
      });
      const ratioOption = await database.main.option.findUniqueOrThrow({ where: { key: 'ModelRatio' } });
      const ratios = unmarshal(ratioOption.value) as Record<string, unknown>;
      for (const model of modelNames) ratios[model] = 1.25;
      await database.main.option.update({ where: { key: 'ModelRatio' }, data: { value: marshal(ratios) } });

      const specs = [
        {
          name: 'ordinary-codex',
          type: 57,
          channelKey: marshal({ access_token: codexAccessToken, account_id: codexAccountId }),
          settings: '{}',
          mapping: marshal({ 'codex-responses': 'codex-upstream' }),
          basePath: '',
          models: ['codex-responses', 'codex-responses-stream', 'codex-responses-fail', 'codex-compact', 'codex-chat-only'],
        },
        {
          name: 'ordinary-codex-system',
          type: 57,
          channelKey: marshal({ access_token: codexAccessToken, account_id: codexAccountId }),
          settings: marshal({ system_prompt: 'Codex system', system_prompt_override: true }),
          mapping: '',
          basePath: '',
          models: ['codex-system-responses', 'codex-system-compact'],
        },
        {
          name: 'ordinary-codex-invalid',
          type: 57,
          channelKey: 'not-json',
          settings: '{}',
          mapping: '',
          basePath: '',
          models: ['codex-invalid-key'],
        },
        {
          name: 'ordinary-deepseek',
          type: 43,
          channelKey: 'deepseek-secret',
          settings: marshal({ system_prompt: 'DeepSeek system', system_prompt_override: true }),
          mapping: marshal({ 'deepseek-chat': 'deepseek-upstream' }),
          basePath: '',
          models: [
            'deepseek-chat',
            'deepseek-completions',
            'deepseek-responses',
            'deepseek-chat-fail',
            'deepseek-compact-only',
            'deepseek-embedding-only',
          ],
        },
        {
          name: 'ordinary-newapi',
          type: 60,
          channelKey: 'newapi-secret',
          settings: marshal({ system_prompt: 'Must not be injected', system_prompt_override: true }),
          mapping: marshal({ 'newapi-chat-mapped': 'newapi-upstream' }),
          basePath: '/gateway',
          models: ['newapi-chat', 'newapi-chat-mapped', 'newapi-compact', 'newapi-rerank-only'],
        },
        {
          name: 'ordinary-sub2api',
          type: 59,
          channelKey: 'sub2api-secret',
          settings: '{}',
          mapping: '',
          basePath: '',
          models: ['sub2api-embedding', 'sub2api-responses', 'sub2api-audio-only'],
        },
      ];
      for (const spec of specs) {
        const channel = await database.main.channel.create({
          data: {
            type: spec.type,
            key: spec.channelKey,
            name: spec.name,
            model_mapping: spec.mapping,
            created_time: 1n,
            test_time: 0n,
            response_time: 0,
            base_url: `${upstreamOrigin}${spec.basePath}`,
            balance: 0,
            balance_updated_time: 0n,
            other: '{}',
            models: '',
            other_info: '',
            channel_info: {},
            setting: spec.settings,
            settings: '{}',
          },
        });
        await database.main.ability.createMany({
          data: spec.models.map((model) => ({ group: 'default', model, channel_id: channel.id, enabled: true })),
        });
        if (spec.name === 'ordinary-codex') codexChannelId = channel.id;
        else if (spec.name === 'ordinary-deepseek') deepseekChannelId = channel.id;
        else if (spec.name === 'ordinary-newapi') newapiChannelId = channel.id;
        else if (spec.name === 'ordinary-sub2api') sub2apiChannelId = channel.id;
      }
    });

    it('applies the Codex Responses URL, OAuth headers and request normalization', async () => {
      const before = await accountState(baseUserId, baseTokenId, codexChannelId);
      const { status, body, requestId } = await postResponsesWithoutAccept(key, 'codex-responses', {
        max_output_tokens: 128,
        temperature: 0,
        frequency_penalty: 0.5,
        presence_penalty: 0.25,
        store: true,
        metadata: { source: 'codex-test' },
      });
      expect(status).toBe(200);
      expect(unmarshal(body)).toMatchObject({ status: 'completed' });
      expect(upstreamRequests.at(-1)).toEqual({
        path: '/backend-api/codex/responses',
        body: {
          model: 'codex-upstream',
          input: 'hi',
          stream: false,
          instructions: '',
          store: false,
          metadata: { source: 'codex-test' },
        },
      });
      expect(upstreamRequestHeaders.at(-1)).toMatchObject({
        authorization: `Bearer ${codexAccessToken}`,
        'chatgpt-account-id': codexAccountId,
        'openai-beta': 'responses=experimental',
        originator: 'codex_cli_rs',
        'content-type': 'application/json',
        accept: 'application/json',
      });
      const after = await accountState(baseUserId, baseTokenId, codexChannelId);
      const row = await waitForConsumeLog(requestId);
      expect(row).toMatchObject({ model_name: 'codex-responses', channel_id: BigInt(codexChannelId), prompt_tokens: 10n, completion_tokens: 4n });
      expect(before.user.quota - after.user.quota).toBe(row.quota);
      expect(before.token.remain_quota - after.token.remain_quota).toBe(row.quota);
    });

    it('streams Codex Responses with the Codex Accept header', async () => {
      const { response, body } = await postResponses(key, 'codex-responses-stream', true);
      expect(response.status).toBe(200);
      expect(body).toContain('response.completed');
      expect(upstreamRequests.at(-1)).toMatchObject({
        path: '/backend-api/codex/responses',
        body: { model: 'codex-responses-stream', stream: true, instructions: '', store: false },
      });
      expect(upstreamRequestHeaders.at(-1)?.accept).toBe('text/event-stream');
    });

    it('uses the Codex compact route without regular Responses mutations', async () => {
      const { response } = await postCompact(key, 'codex-compact', { input: 'summarize', instructions: '' });
      expect(response.status).toBe(200);
      expect(upstreamRequests.at(-1)).toEqual({
        path: '/backend-api/codex/responses/compact',
        body: { model: 'codex-compact', input: 'summarize', instructions: '' },
      });
    });

    it('applies Codex system prompts to regular and compact requests', async () => {
      const regular = await postResponses(key, 'codex-system-responses', false, { instructions: '  existing  ' });
      expect(regular.response.status).toBe(200);
      expect(upstreamRequests.at(-1)?.body).toMatchObject({
        instructions: 'Codex system\n  existing  ',
        store: false,
      });
      const compact = await postCompact(key, 'codex-system-compact', { input: 'summarize', instructions: '   ' });
      expect(compact.response.status).toBe(200);
      expect(upstreamRequests.at(-1)).toEqual({
        path: '/backend-api/codex/responses/compact',
        body: { model: 'codex-system-compact', input: 'summarize', instructions: 'Codex system' },
      });
    });

    it('refunds invalid Codex credentials without contacting upstream', async () => {
      const before = await accountState(baseUserId, baseTokenId, codexChannelId);
      const requestCount = upstreamRequests.length;
      const { response } = await postResponses(key, 'codex-invalid-key');
      expect(response.status).toBe(400);
      expect(upstreamRequests).toHaveLength(requestCount);
      const after = await accountState(baseUserId, baseTokenId, codexChannelId);
      expect(after.user.quota).toBe(before.user.quota);
      expect(after.token.remain_quota).toBe(before.token.remain_quota);
    });

    it('redacts Codex OAuth credentials and refunds upstream rejection', async () => {
      const before = await accountState(baseUserId, baseTokenId, codexChannelId);
      const { response, body } = await postResponses(key, 'codex-responses-fail');
      expect(response.status).toBe(401);
      expect(body).toContain('[REDACTED]');
      expect(body).not.toContain(codexAccessToken);
      expect(body).not.toContain(codexAccountId);
      const after = await accountState(baseUserId, baseTokenId, codexChannelId);
      expect(after.user.quota).toBe(before.user.quota);
      expect(after.token.remain_quota).toBe(before.token.remain_quota);
    });

    it('does not select Codex for chat completions', async () => {
      const requestCount = upstreamRequests.length;
      expect((await postChat(key, 'codex-chat-only')).response.status).toBe(503);
      expect(upstreamRequests).toHaveLength(requestCount);
    });

    it('applies DeepSeek URLs, model mapping, role and system-prompt conversion', async () => {
      const { response } = await postChat(key, 'deepseek-chat');
      expect(response.status).toBe(200);
      expect(upstreamRequests.at(-1)).toMatchObject({
        path: '/v1/chat/completions',
        body: {
          model: 'deepseek-upstream',
          messages: [
          { role: 'system', content: 'DeepSeek system' },
          { role: 'user', content: 'hi' },
        ],
        },
      });
      expect(upstreamRequestHeaders.at(-1)?.authorization).toBe('Bearer deepseek-secret');

      const custom = await fetch(`${origin}/v1/chat/completions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
        body: marshal({
          model: 'deepseek-chat',
          messages: [
            { role: 'system', content: 'client system' },
            { role: 'developer', content: 'client developer' },
            { role: 'user', content: 'hi' },
          ],
        }),
      });
      expect(custom.status).toBe(200);
      expect(upstreamRequests.at(-1)?.body.messages).toEqual([
        { role: 'system', content: 'DeepSeek system\nclient system' },
        { role: 'system', content: 'client developer' },
        { role: 'user', content: 'hi' },
      ]);
    });

    it('uses DeepSeek beta completions and non-v1 Responses routes', async () => {
      const completions = await postTextEndpoint(key, 'completions', {
        model: 'deepseek-completions',
        prompt: 'hi',
        max_tokens: 0,
        stream: false,
      });
      expect(completions.response.status).toBe(200);
      expect(upstreamRequests.at(-1)).toEqual({
        path: '/beta/completions',
        body: { model: 'deepseek-completions', prompt: 'hi', max_tokens: 0, stream: false },
      });
      const responses = await postResponses(key, 'deepseek-responses');
      expect(responses.response.status).toBe(200);
      expect(upstreamRequests.at(-1)).toMatchObject({
        path: '/responses',
        body: { model: 'deepseek-responses', input: 'hi', stream: false },
      });
    });

    it('refunds DeepSeek upstream failures and redacts its key', async () => {
      const before = await accountState(baseUserId, baseTokenId, deepseekChannelId);
      const { response, body } = await postChat(key, 'deepseek-chat-fail');
      expect(response.status).toBe(500);
      expect(body).toContain('[REDACTED]');
      expect(body).not.toContain('deepseek-secret');
      const after = await accountState(baseUserId, baseTokenId, deepseekChannelId);
      expect(after.user.quota).toBe(before.user.quota);
      expect(after.token.remain_quota).toBe(before.token.remain_quota);
    });

    it('forwards NewAPI chat and compact requests to the incoming API path', async () => {
      const before = await accountState(baseUserId, baseTokenId, newapiChannelId);
      const chat = await fetch(`${origin}/v1/chat/completions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
        body: marshal({
          model: 'newapi-chat-mapped',
          messages: [{ role: 'user', content: 'hi' }],
          temperature: 0,
          stream: false,
        }),
      });
      expect(chat.status).toBe(200);
      expect(upstreamRequests.at(-1)).toEqual({
        path: '/gateway/v1/chat/completions',
        body: { model: 'newapi-upstream', messages: [{ role: 'user', content: 'hi' }], temperature: 0, stream: false },
      });
      expect(upstreamRequestHeaders.at(-1)?.authorization).toBe('Bearer newapi-secret');
      const row = await waitForConsumeLog(chat.headers.get('x-oneapi-request-id') ?? '');
      expect(row).toMatchObject({ model_name: 'newapi-chat-mapped', channel_id: BigInt(newapiChannelId) });
      const after = await accountState(baseUserId, baseTokenId, newapiChannelId);
      expect(before.user.quota - after.user.quota).toBe(row.quota);

      const compact = await postCompact(key, 'newapi-compact', { input: 'summarize' });
      expect(compact.response.status).toBe(200);
      expect(upstreamRequests.at(-1)).toEqual({
        path: '/gateway/v1/responses/compact',
        body: { model: 'newapi-compact', input: 'summarize' },
      });
    });

    it('uses Sub2API authentication for embeddings and Responses', async () => {
      const embedding = await postEmbeddings(key, 'sub2api-embedding');
      expect(embedding.response.status).toBe(200);
      expect(upstreamRequests.at(-1)).toMatchObject({
        path: '/v1/embeddings',
        body: { model: 'sub2api-embedding', input: ['hello', 'world'] },
      });
      expect(upstreamRequestHeaders.at(-1)?.authorization).toBe('Bearer sub2api-secret');
      const responses = await postResponses(key, 'sub2api-responses');
      expect(responses.response.status).toBe(200);
      expect(upstreamRequests.at(-1)?.path).toBe('/v1/responses');
      expect(upstreamRequestHeaders.at(-1)?.authorization).toBe('Bearer sub2api-secret');
    });

    it('does not select incompatible channel types for unsupported endpoints', async () => {
      const requestCount = upstreamRequests.length;
      expect((await postCompact(key, 'deepseek-compact-only', { input: 'summarize' })).response.status).toBe(503);
      expect((await postEmbeddings(key, 'deepseek-embedding-only')).response.status).toBe(503);
      expect((await postTextEndpoint(key, 'rerank', {
        model: 'newapi-rerank-only',
        query: 'query',
        documents: ['first'],
      })).response.status).toBe(503);
      expect((await postSpeech(key, 'sub2api-audio-only')).response.status).toBe(503);
      expect(upstreamRequests).toHaveLength(requestCount);
    });
  });

  describe('model discovery', () => {
    const customModels = [
      'model-list-priced',
      'model-list-unpriced',
      'model-list-accepted',
      'model-list-hidden',
      'model-list-owner',
      'model-list-null-priority',
      'model-list-advanced',
      'model-list-empty-endpoint',
      'model-list-vllm',
      'o3-pro',
      'gpt-4o-mini-high',
    ];
    const pricedModels = customModels.filter((model) =>
      !['model-list-unpriced', 'model-list-accepted', 'model-list-hidden'].includes(model),
    );
    const baseKey = 'skmodellistbase';
    const autoKey = 'skmodellistauto';
    const limitedKey = 'skmodellistlimited';
    const acceptKey = 'skmodellistaccept';
    let ownerChannelId = 0;
    let advancedChannelId = 0;
    let emptyEndpointChannelId = 0;
    let vllmChannelId = 0;

    async function getModel(path: string, headers: Record<string, string> = {}) {
      const response = await fetch(`${origin}${path}`, { headers });
      return { response, body: unmarshal(await response.text()) as Record<string, unknown> };
    }

    function entries(body: Record<string, unknown>): Array<Record<string, unknown>> {
      return body['data'] as Array<Record<string, unknown>>;
    }

    beforeAll(async () => {
      const identities = [
        { key: baseKey, group: 'default', autoGroups: '', limits: '', setting: '{}' },
        { key: autoKey, group: 'auto', autoGroups: marshal(['vip', 'default']), limits: '', setting: '{}' },
        {
          key: limitedKey,
          group: 'vip',
          autoGroups: '',
          limits: 'gpt-4o,gpt-4o-mini,dall-e-3,model-list-priced,model-list-unpriced',
          setting: '{}',
        },
        {
          key: acceptKey,
          group: 'default',
          autoGroups: '',
          limits: '',
          setting: marshal({ accept_unset_model_ratio_model: true }),
        },
      ];
      for (const identity of identities) {
        const user = await database.main.user.create({
          data: {
            ...emptyUser,
            username: identity.key,
            aff_code: `${identity.key}-aff`,
            setting: identity.setting,
            quota: 100_000n,
          },
        });
        await database.main.token.create({
          data: {
            user_id: user.id,
            key: identity.key,
            status: 1,
            name: identity.key,
            created_time: 1n,
            accessed_time: 1n,
            expired_time: -1n,
            remain_quota: 100_000n,
            unlimited_quota: false,
            model_limits_enabled: identity.limits !== '',
            model_limits: identity.limits,
            group: identity.group,
            cross_group_retry: false,
            auto_groups: identity.autoGroups,
            allow_user_quota_query: false,
          },
        });
      }

      const channelSpecs = [
        { type: 43, status: 1, priority: 5n, weight: 1n, settings: '{}' },
        { type: 14, status: 1, priority: 5n, weight: 10n, settings: '{}' },
        { type: 24, status: 2, priority: 100n, weight: 100n, settings: '{}' },
        {
          type: 58,
          status: 1,
          priority: 0n,
          weight: 0n,
          settings: marshal({
            advanced_custom: {
              advanced_routes: [
                { incoming_path: '/v1/messages', upstream_path: '/v1/messages', converter: 'none', models: ['model-list-owner'] },
                { incoming_path: '/v1/images/generations', upstream_path: '/v1/images/generations', converter: 'none', models: ['model-list-owner'] },
                { incoming_path: '/v1/messages', upstream_path: '/v1/messages', converter: 'none', models: ['model-list-advanced'] },
              ],
            },
          }),
        },
        {
          type: 58,
          status: 1,
          priority: 0n,
          weight: 0n,
          settings: marshal({
            advanced_custom: {
              advanced_routes: [
                { incoming_path: '/v1/models', upstream_path: '/v1/models', converter: 'none', models: [] },
              ],
            },
          }),
        },
        { type: 62, status: 1, priority: 0n, weight: 0n, settings: '{}' },
      ];
      const channelIds: number[] = [];
      for (const spec of channelSpecs) {
        const channel = await database.main.channel.create({
          data: {
            ...spec,
            key: upstreamSecret,
            name: `model-list-channel-${channelIds.length}`,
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
          },
        });
        channelIds.push(channel.id);
      }
      [ownerChannelId, , , advancedChannelId, emptyEndpointChannelId, vllmChannelId] = channelIds;

      const primaryModels = [
        'model-list-priced',
        'model-list-unpriced',
        'model-list-accepted',
        'model-list-hidden',
        'o3-pro',
        'gpt-4o-mini-high',
      ];
      await database.main.ability.createMany({
        data: ['default', 'vip'].flatMap((group) =>
          primaryModels.map((model) => ({ group, model, channel_id: channelId, enabled: true })),
        ),
      });
      await database.main.ability.createMany({
        data: ['default', 'vip'].flatMap((group) => [
          { group, model: 'model-list-owner', channel_id: ownerChannelId, enabled: true, priority: 5n, weight: 1n },
          { group, model: 'model-list-owner', channel_id: channelIds[1], enabled: true, priority: 5n, weight: 10n },
          { group, model: 'model-list-owner', channel_id: channelIds[2], enabled: true, priority: 100n, weight: 100n },
          { group, model: 'model-list-owner', channel_id: advancedChannelId, enabled: true, priority: 0n, weight: 0n },
          { group, model: 'model-list-null-priority', channel_id: ownerChannelId, enabled: true, priority: null, weight: 10n },
          { group, model: 'model-list-null-priority', channel_id: channelIds[1], enabled: true, priority: 0n, weight: 1n },
          { group, model: 'model-list-advanced', channel_id: advancedChannelId, enabled: true },
          { group, model: 'model-list-empty-endpoint', channel_id: emptyEndpointChannelId, enabled: true },
          { group, model: 'model-list-vllm', channel_id: vllmChannelId, enabled: true },
        ]),
      });
      await database.main.model.create({
        data: {
          model_name: 'model-list-owner',
          description: '',
          icon: '',
          tags: '',
          vendor_id: 0,
          endpoints: marshal({ 'custom-endpoint': '/custom' }),
          status: 1,
          sync_official: 0,
          created_time: 1n,
          updated_time: 1n,
          name_rule: 0,
        },
      });

      for (const [key, additions] of [
        ['ModelRatio', Object.fromEntries(pricedModels.map((model) => [model, 1.25]))],
        ['billing_setting.billing_mode', {}],
        ['billing_setting.billing_expr', {}],
      ] as Array<[string, Record<string, unknown>]>) {
        const existing = await database.main.option.findUnique({ where: { key } });
        const values = existing === null ? {} : unmarshal(existing.value) as Record<string, unknown>;
        await database.main.option.upsert({
          where: { key },
          create: { key, value: marshal({ ...values, ...additions }) },
          update: { value: marshal({ ...values, ...additions }) },
        });
      }
      await database.main.option.upsert({
        where: { key: 'UserUsableGroups' },
        create: { key: 'UserUsableGroups', value: marshal({ default: 'Default group', vip: 'VIP group', auto: 'Auto group' }) },
        update: { value: marshal({ default: 'Default group', vip: 'VIP group', auto: 'Auto group' }) },
      });
      await database.main.option.upsert({
        where: { key: 'SelfUseModeEnabled' },
        create: { key: 'SelfUseModeEnabled', value: 'false' },
        update: { value: 'false' },
      });
    }, 120_000);

    it('lists enabled models with billing visibility and inferred endpoints', async () => {
      const { response, body } = await getModel('/v1/models', { authorization: `Bearer ${baseKey}` });
      expect(response.status).toBe(200);
      expect(body['success']).toBe(true);
      expect(body['object']).toBe('list');
      const listed = entries(body);
      expect(listed.map((model) => model['id'])).toContain('model-list-priced');
      expect(listed.map((model) => model['id'])).not.toContain('model-list-unpriced');
      expect(listed.find((model) => model['id'] === 'gpt-4o')).toEqual({
        id: 'gpt-4o',
        object: 'model',
        created: 1626777600,
        owned_by: 'openai',
        supported_endpoint_types: ['openai'],
      });
      expect(listed.find((model) => model['id'] === 'dall-e-3')?.['supported_endpoint_types']).toEqual([
        'image-generation',
        'openai',
      ]);
      expect(listed.find((model) => model['id'] === 'o3-pro')?.['supported_endpoint_types']).toEqual(['openai-response']);
    });

    it('honors user and self-use billing overrides', async () => {
      const accepted = await getModel('/v1/models', { authorization: `Bearer ${acceptKey}` });
      expect(entries(accepted.body).map((model) => model['id'])).toContain('model-list-unpriced');
      await database.main.option.update({ where: { key: 'SelfUseModeEnabled' }, data: { value: 'true' } });
      try {
        const selfUse = await getModel('/v1/models', { authorization: `Bearer ${baseKey}` });
        expect(entries(selfUse.body).map((model) => model['id'])).toContain('model-list-hidden');
      } finally {
        await database.main.option.update({ where: { key: 'SelfUseModeEnabled' }, data: { value: 'false' } });
      }
    });

    it('applies token limits, routing aliases, and ordered auto groups', async () => {
      const limited = await getModel('/v1/models', { authorization: `Bearer ${limitedKey}` });
      expect(entries(limited.body).map((model) => model['id']).sort()).toEqual([
        'dall-e-3',
        'gpt-4o',
        'gpt-4o-mini',
        'gpt-4o-mini-high',
        'model-list-priced',
      ]);
      const automatic = await getModel('/v1/models', { authorization: `Bearer ${autoKey}` });
      const ids = entries(automatic.body).map((model) => model['id']);
      expect(ids.filter((id) => id === 'gpt-4o')).toHaveLength(1);
      expect(ids.indexOf('gpt-4o')).toBeLessThan(ids.indexOf('model-list-priced'));
    });

    it('selects preferred owners and aggregates native, custom, and metadata endpoints', async () => {
      const { body } = await getModel('/v1/models', { authorization: `Bearer ${baseKey}` });
      const listed = entries(body);
      expect(listed.find((model) => model['id'] === 'model-list-owner')).toMatchObject({
        owned_by: 'claude',
        supported_endpoint_types: [
          'openai',
          'openai-response',
          'anthropic',
          'gemini',
          'image-generation',
          'custom-endpoint',
        ],
      });
      expect(listed.find((model) => model['id'] === 'model-list-null-priority')).toMatchObject({
        owned_by: 'deepseek',
        supported_endpoint_types: ['openai', 'openai-response', 'anthropic'],
      });
      expect(listed.find((model) => model['id'] === 'model-list-advanced')?.['supported_endpoint_types']).toEqual(['anthropic']);
      expect(listed.find((model) => model['id'] === 'model-list-empty-endpoint')?.['supported_endpoint_types']).toEqual([]);
      expect(listed.find((model) => model['id'] === 'model-list-vllm')?.['supported_endpoint_types']).toEqual([
        'openai',
        'openai-response',
        'embeddings',
        'anthropic',
      ]);
    });

    it('uses the OpenAI, Anthropic, and Gemini list response contracts', async () => {
      const authorization = `Bearer ${limitedKey}`;
      const openAI = await getModel('/v1/models', { authorization });
      expect(openAI.body['object']).toBe('list');
      const anthropic = await getModel('/v1/models', {
        authorization,
        'x-api-key': limitedKey,
        'anthropic-version': '2023-06-01',
      });
      expect(anthropic.response.status).toBe(200);
      expect(anthropic.body['has_more']).toBe(false);
      expect(anthropic.body['first_id']).toBe(entries(anthropic.body)[0]['id']);
      expect(anthropic.body['last_id']).toBe(entries(anthropic.body).at(-1)?.['id']);
      expect(entries(anthropic.body)[0]).toEqual({
        id: entries(anthropic.body)[0]['id'],
        created_at: '2021-07-20T10:40:00Z',
        display_name: entries(anthropic.body)[0]['id'],
        type: 'model',
      });
      const gemini = await getModel('/v1beta/models', { authorization });
      expect(gemini.body['nextPageToken']).toBeNull();
      expect((gemini.body['models'] as Array<Record<string, unknown>>)[0]).toEqual({
        name: entries(openAI.body)[0]['id'],
        baseModelId: null,
        version: null,
        displayName: entries(openAI.body)[0]['id'],
        description: null,
        inputTokenLimit: null,
        outputTokenLimit: null,
        supportedGenerationMethods: null,
        thinking: null,
        temperature: null,
        maxTemperature: null,
        topP: null,
        topK: null,
      });
      const compatibility = await getModel('/v1beta/openai/models', { authorization });
      expect(compatibility.body['success']).toBe(true);
      expect(compatibility.body['object']).toBe('list');
    });

    it('retrieves static models independently of routing and returns HTTP 200 for unknown models', async () => {
      const authorization = `Bearer ${baseKey}`;
      const staticModel = await getModel('/v1/models/gpt-4o', { authorization });
      expect(staticModel.response.status).toBe(200);
      expect(staticModel.body).toEqual({
        id: 'gpt-4o',
        object: 'model',
        created: 1626777600,
        owned_by: 'openai',
        supported_endpoint_types: null,
      });
      for (const [model, owner] of [
        ['black-forest-labs/flux-1.1-pro', 'replicate'],
        ['deepseek-search', 'deepseek'],
        ['nova-pro-v1:0', 'aws'],
      ]) {
        const retrieved = await getModel(`/v1/models/${encodeURIComponent(model)}`, { authorization });
        expect(retrieved.body['owned_by']).toBe(owner);
      }
      const anthropic = await getModel('/v1/models/gpt-4o', {
        authorization,
        'x-api-key': baseKey,
        'anthropic-version': '2023-06-01',
      });
      expect(anthropic.body).toEqual({
        id: 'gpt-4o',
        created_at: '2021-07-20T10:40:00Z',
        display_name: 'gpt-4o',
        type: 'model',
      });
      const unknown = await getModel('/v1/models/model-list-priced', { authorization });
      expect(unknown.response.status).toBe(200);
      expect(unknown.body).toEqual({
        error: {
          message: "The model 'model-list-priced' does not exist",
          type: 'invalid_request_error',
          param: 'model',
          code: 'model_not_found',
        },
      });
    });

    it('accepts alternate model credentials with the original-compatible precedence', async () => {
      const cases: Array<[string, Record<string, string>, number]> = [
        ['/v1/models', {}, 401],
        ['/v1/models', { 'x-api-key': baseKey }, 200],
        ['/v1/models?key=invalid', { authorization: `Bearer ${baseKey}` }, 401],
        ['/v1/models?key=invalid', { 'x-api-key': baseKey, authorization: `Bearer ${baseKey}` }, 401],
        [`/v1/models?key=invalid`, { authorization: `Bearer ${baseKey}`, 'x-goog-api-key': baseKey }, 200],
        [`/v1/models?key=${baseKey}`, { 'x-goog-api-key': 'invalid' }, 401],
        ['/v1beta/models', { 'x-api-key': baseKey }, 401],
        [`/v1beta/models?key=${baseKey}`, {}, 200],
        ['/v1beta/openai/models', { authorization: `Bearer ${baseKey}` }, 200],
      ];
      for (const [path, headers, status] of cases) {
        const result = await getModel(path, headers);
        expect(result.response.status).toBe(status);
      }
      const google = await getModel('/v1/models', { 'x-goog-api-key': baseKey });
      expect(google.body['models']).toBeDefined();
      expect(google.body['success']).toBeUndefined();
      const query = await getModel(`/v1/models?key=${baseKey}`);
      expect(query.body['models']).toBeDefined();
    });
  });
});

function wavBuffer(): Buffer {
  const sampleRate = 8_000;
  const sampleCount = 10_000;
  const dataSize = sampleCount * 2;
  const buffer = Buffer.alloc(44 + dataSize);
  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write('WAVE', 8);
  buffer.write('fmt ', 12);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36);
  buffer.writeUInt32LE(dataSize, 40);
  return buffer;
}
