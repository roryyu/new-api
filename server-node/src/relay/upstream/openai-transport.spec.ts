import { lookup } from 'node:dns/promises';
import { createServer } from 'node:http';
import type { ClientRequest, IncomingHttpHeaders, IncomingMessage, RequestListener } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { LookupFunction } from 'node:net';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';

import { unmarshal } from '../../common/json';
import {
  CHANNEL_TYPE_360,
  CHANNEL_TYPE_ADVANCED_CUSTOM,
  CHANNEL_TYPE_ALI,
  CHANNEL_TYPE_CUSTOM,
  CHANNEL_TYPE_LINGYIWANWU,
  CHANNEL_TYPE_OPENROUTER,
  CHANNEL_TYPE_SGLANG,
  CHANNEL_TYPE_VLLM,
} from '../../common/constants';
import { parseOpenAIUsage } from '../../service/billing-usage';
import { count } from '../../tokenkit/tokenizer';
import { OpenAIUpstreamService } from './openai-transport';

jest.mock('@nestjs/common', () => ({
  Injectable: () => () => undefined,
  Optional: () => () => undefined,
}));
jest.mock('node:dns/promises', () => ({ lookup: jest.fn() }));
jest.mock('node:https', () => ({ request: jest.fn() }));

describe('OpenAIUpstreamService', () => {
  const service = new OpenAIUpstreamService();
  const lookupMock = lookup as unknown as jest.Mock;
  const httpsRequestMock = httpsRequest as unknown as jest.Mock;
  const mediaService = service as unknown as {
    resolveRemoteMedia(source: string, mimeType: string, signal: AbortSignal): Promise<{ data: string; mimeType: string }>;
  };

  afterEach(() => {
    lookupMock.mockReset();
    httpsRequestMock.mockReset();
  });

  it('forwards a mapped non-streaming request and parses its response', async () => {
    let capturedUrl = '';
    let capturedHeaders: IncomingHttpHeaders = {};
    let capturedBody: Record<string, unknown> = {};
    const upstreamBody = JSON.stringify({
      choices: [{ message: { content: 'hello' } }],
      usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 },
    });

    await withServer(
      (request, response) => {
        capturedUrl = request.url ?? '';
        capturedHeaders = request.headers;
        readJsonRequest(request, (body) => {
          capturedBody = body;
          response.writeHead(200, { 'content-type': 'application/json', 'x-request-id': 'request-1' });
          response.end(upstreamBody);
        });
      },
      async (baseUrl) => {
        const result = await service.forward(
          {
            base_url: `${baseUrl}/proxy/`,
            key: 'secret-key',
            header_override: JSON.stringify({ 'X-Test': 'enabled', Host: 'evil.example' }),
            param_override: null,
          },
          'mapped-model',
          { model: 'original-model', stream: false, temperature: 0, n: 0, logprobs: false },
          new AbortController().signal,
          'chat/completions',
          0,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          { clientHeaders: { 'content-type': 'application/json', accept: 'application/json' } },
        );

        expect(capturedUrl).toBe('/proxy/v1/chat/completions');
        expect(capturedHeaders.authorization).toBe('Bearer secret-key');
        expect(capturedHeaders['content-type']).toBe('application/json');
        expect(capturedHeaders.accept).toBe('application/json');
        expect(capturedHeaders['x-test']).toBe('enabled');
        expect(capturedHeaders.host).not.toBe('evil.example');
        expect(capturedBody).toEqual({
          model: 'mapped-model',
          stream: false,
          temperature: 0,
          n: 0,
          logprobs: false,
        });
        expect(result.status).toBe(200);
        expect(result.body).toEqual(Buffer.from(upstreamBody));
        expect(result.stream).toBeNull();
        expect(result.getUsage()).toEqual({ prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 });
        expect(result.getResponseText()).toBe('hello');
        expect(result.upstreamRequestId).toBe('request-1');
      },
    );
  });

  it('uses the complete Custom URL with every model placeholder replaced', async () => {
    let capturedUrl = '';
    let capturedBody: Record<string, unknown> = {};
    await withServer(
      (request, response) => {
        capturedUrl = request.url ?? '';
        readJsonRequest(request, (body) => {
          capturedBody = body;
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify({
            choices: [{ message: { content: 'custom' } }],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
          }));
        });
      },
      async (baseUrl) => {
        const result = await service.forward(
          {
            type: CHANNEL_TYPE_CUSTOM,
            base_url: `${baseUrl}/custom/{model}/{model}/chat/completions?route={model}`,
            key: 'custom-secret',
            header_override: null,
            param_override: null,
          },
          'upstream-custom',
          { model: 'client-custom', messages: [] },
          new AbortController().signal,
          'embeddings',
        );
        expect(result.status).toBe(200);
        expect(capturedUrl).toBe('/custom/upstream-custom/upstream-custom/chat/completions?route=upstream-custom');
        expect(capturedBody).toEqual({ model: 'upstream-custom', messages: [] });
      },
    );
  });

  it('uses provider defaults for 360 and LingYiWanWu OpenAI-compatible routes', async () => {
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(
      JSON.stringify({ choices: [], usage: { prompt_tokens: 1, completion_tokens: 0, total_tokens: 1 } }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    ));
    try {
      for (const [type, expected] of [
        [CHANNEL_TYPE_360, 'https://api.360.cn/v1/chat/completions'],
        [CHANNEL_TYPE_LINGYIWANWU, 'https://api.lingyiwanwu.com/v1/chat/completions'],
      ] as const) {
        await service.forward(
          { type, base_url: '', key: 'secret', header_override: null, param_override: null },
          'upstream-model',
          { model: 'client-model', messages: [] },
          new AbortController().signal,
        );
        expect(fetchSpy.mock.calls.at(-1)?.[0]).toBe(expected);
      }
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it.each([
    {
      type: CHANNEL_TYPE_ADVANCED_CUSTOM,
      auth: { type: 'header', name: 'x-provider-key', value: 'prefix-{api_key}' },
      expectedAuth: { 'x-provider-key': 'prefix-secret' },
    },
    {
      type: CHANNEL_TYPE_VLLM,
      auth: { type: 'query', name: 'api_key', value: '{api_key}' },
      expectedAuth: {},
    },
    {
      type: CHANNEL_TYPE_SGLANG,
      auth: undefined,
      expectedAuth: { authorization: 'Bearer secret' },
    },
  ])('routes Advanced Custom channel type $type by original model and route auth', async ({ type, auth, expectedAuth }) => {
    let capturedUrl = '';
    let capturedHeaders: IncomingHttpHeaders = {};
    let capturedBody: Record<string, unknown> = {};
    await withServer(
      (request, response) => {
        capturedUrl = request.url ?? '';
        capturedHeaders = request.headers;
        readJsonRequest(request, (body) => {
          capturedBody = body;
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify({
            choices: [{ message: { content: 'advanced' } }],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
          }));
        });
      },
      async (baseUrl) => {
        const result = await service.forward(
          {
            type,
            base_url: `${baseUrl}/gateway/`,
            key: 'secret',
            header_override: null,
            param_override: null,
            settings: JSON.stringify({
              advanced_custom: {
                advanced_routes: [
                  { incoming_path: '/v1/chat/completions', upstream_path: '/wrong', models: ['other-model'] },
                  {
                    incoming_path: '/v1/chat/completions',
                    upstream_path: '/typed/{model}',
                    models: ['client-model'],
                    ...(auth === undefined ? {} : { auth }),
                  },
                ],
              },
            }),
          },
          'upstream-model',
          { model: 'upstream-model', messages: [] },
          new AbortController().signal,
          'chat/completions',
          0,
          false,
          undefined,
          'client-model',
        );
        expect(result.status).toBe(200);
        const url = new URL(capturedUrl, 'http://localhost');
        expect(url.pathname).toBe('/gateway/typed/upstream-model');
        expect(url.searchParams.get('api_key')).toBe(type === CHANNEL_TYPE_VLLM ? 'secret' : null);
        expect(capturedHeaders).toMatchObject(expectedAuth);
        if (type !== CHANNEL_TYPE_SGLANG) expect(capturedHeaders.authorization).toBeUndefined();
        expect(capturedBody).toEqual({ model: 'upstream-model', messages: [] });
      },
    );
  });

  it('accepts an absolute Advanced Custom upstream URL without a channel base URL', async () => {
    let capturedUrl = '';
    await withServer(
      (request, response) => {
        capturedUrl = request.url ?? '';
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ choices: [], usage: { prompt_tokens: 1, completion_tokens: 0, total_tokens: 1 } }));
      },
      async (baseUrl) => {
        await service.forward(
          {
            type: CHANNEL_TYPE_ADVANCED_CUSTOM,
            base_url: '',
            key: 'secret',
            header_override: null,
            param_override: null,
            settings: JSON.stringify({
              advanced_custom: {
                advanced_routes: [{
                  incoming_path: '/v1/chat/completions',
                  upstream_path: `${baseUrl}/absolute/{model}`,
                  models: ['client-model'],
                }],
              },
            }),
          },
          'upstream-model',
          { model: 'client-model', messages: [] },
          new AbortController().signal,
          'chat/completions',
          0,
          false,
          undefined,
          'client-model',
        );
        expect(capturedUrl).toBe('/absolute/upstream-model');
      },
    );
  });

  it.each([
    {
      converter: 'openai_chat_completions_to_openai_responses',
      endpoint: 'chat/completions' as const,
      upstreamPath: '/responses',
      request: { model: 'client-model', messages: [{ role: 'user', content: 'hello' }] },
      upstream: {
        id: 'resp_up', created_at: 123, model: 'upstream-model', status: 'completed',
        output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'world' }] }],
        usage: { input_tokens: 2, output_tokens: 3, total_tokens: 5 },
      },
      expectedBody: { model: 'upstream-model', input: [{ role: 'user', content: 'hello' }], stream: false },
      expectedResponse: { id: 'resp_up', object: 'chat.completion', choices: [expect.objectContaining({ message: expect.objectContaining({ content: 'world' }) })] },
      expectedUsage: { input_tokens: 2, output_tokens: 3, total_tokens: 5 },
    },
    {
      converter: 'openai_responses_to_openai_chat_completions',
      endpoint: 'responses' as const,
      upstreamPath: '/chat',
      request: { model: 'client-model', input: 'hello' },
      upstream: {
        id: 'chatcmpl_up', created: 123, model: 'upstream-model',
        choices: [{ message: { content: 'world' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 },
      },
      expectedBody: { model: 'upstream-model', messages: [{ role: 'user', content: 'hello' }], stream: false },
      expectedResponse: { id: 'chatcmpl_up', object: 'response', status: 'completed', output: [expect.objectContaining({ type: 'message' })] },
      expectedUsage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 },
    },
  ])('converts non-streaming Advanced Custom traffic for $converter', async (testCase) => {
    let capturedUrl = '';
    let capturedBody: Record<string, unknown> = {};
    await withServer(
      (request, response) => {
        capturedUrl = request.url ?? '';
        readJsonRequest(request, (body) => {
          capturedBody = body;
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify(testCase.upstream));
        });
      },
      async (baseUrl) => {
        const result = await service.forward(
          {
            type: CHANNEL_TYPE_ADVANCED_CUSTOM,
            base_url: baseUrl,
            key: 'secret',
            header_override: null,
            param_override: null,
            settings: JSON.stringify({
              advanced_custom: {
                advanced_routes: [{
                  incoming_path: `/v1/${testCase.endpoint}`,
                  upstream_path: testCase.upstreamPath,
                  converter: testCase.converter,
                  models: ['client-model'],
                }],
              },
            }),
          },
          'upstream-model',
          testCase.request,
          new AbortController().signal,
          testCase.endpoint,
          0,
          false,
          undefined,
          'client-model',
        );

        expect(capturedUrl).toBe(testCase.upstreamPath);
        expect(capturedBody).toEqual(testCase.expectedBody);
        expect(unmarshal(result.body!.toString('utf8'))).toMatchObject(testCase.expectedResponse);
        expect(result.getUsage()).toEqual(testCase.expectedUsage);
        expect(result.getResponseText()).toBe('world');
        expect(result.getRawUsage!()).toEqual(testCase.upstream.usage);
      },
    );
  });

  it('rejects unmatched models and unimplemented Advanced Custom converters before fetch', async () => {
    const fetchSpy = jest.spyOn(globalThis, 'fetch');
    try {
      const channel = {
        type: CHANNEL_TYPE_VLLM,
        base_url: 'https://upstream.example',
        key: 'secret',
        header_override: null,
        param_override: null,
        settings: JSON.stringify({
          advanced_custom: {
            advanced_routes: [{
              incoming_path: '/v1/chat/completions',
              upstream_path: '/typed',
              models: ['other-model'],
            }],
          },
        }),
      };
      await expect(service.forward(
        channel,
        'upstream-model',
        { model: 'client-model', messages: [] },
        new AbortController().signal,
        'chat/completions',
        0,
        false,
        undefined,
        'client-model',
      )).rejects.toThrow('does not support request path');
      await expect(service.forward(
        {
          ...channel,
          settings: JSON.stringify({
            advanced_custom: {
              advanced_routes: [{
                incoming_path: '/v1/chat/completions',
                upstream_path: '/responses',
                converter: 'openai_chat_completions_to_anthropic_messages',
                models: ['client-model'],
              }],
            },
          }),
        },
        'upstream-model',
        { model: 'client-model', messages: [] },
        new AbortController().signal,
        'chat/completions',
        0,
        false,
        undefined,
        'client-model',
      )).rejects.toThrow('converter openai_chat_completions_to_anthropic_messages is not implemented');
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('preserves zero completion usage when patching legacy completion prompt tokens', async () => {
    await withServer(
      (_request, response) => {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({
          choices: [{ text: 'hello' }],
          usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
        }));
      },
      async (baseUrl) => {
        const result = await service.forward(
          { base_url: baseUrl, key: 'secret-key', header_override: null, param_override: null },
          'gpt-4o-completion',
          { model: 'original', prompt: 'hi', stream: false },
          new AbortController().signal,
          'completions',
          7,
        );
        expect(unmarshal(result.body?.toString('utf8') ?? '{}')).toMatchObject({
          choices: [{ text: 'hello' }],
          usage: { prompt_tokens: 7, completion_tokens: 0, total_tokens: 7 },
        });
        expect(result.getUsage()).toMatchObject({ prompt_tokens: 7, completion_tokens: 0, total_tokens: 7 });
      },
    );
  });

  it('forwards embeddings to the non-streaming endpoint and captures usage', async () => {
    let capturedUrl = '';
    let capturedBody: Record<string, unknown> = {};
    const upstreamBody = JSON.stringify({
      object: 'list',
      data: [{ object: 'embedding', index: 0, embedding: [0.1, 0.2] }],
      usage: { prompt_tokens: 10, total_tokens: 10 },
    });

    await withServer(
      (request, response) => {
        capturedUrl = request.url ?? '';
        readJsonRequest(request, (body) => {
          capturedBody = body;
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(upstreamBody);
        });
      },
      async (baseUrl) => {
        const result = await service.forward(
          { base_url: baseUrl, key: 'secret-key', header_override: null, param_override: null },
          'mapped-embedding',
          { model: 'original-embedding', input: ['hello', 'world'], dimensions: 0 },
          new AbortController().signal,
          'embeddings',
        );

        expect(capturedUrl).toBe('/v1/embeddings');
        expect(capturedBody).toEqual({ model: 'mapped-embedding', input: ['hello', 'world'], dimensions: 0 });
        expect(result.stream).toBeNull();
        expect(result.body).toEqual(Buffer.from(upstreamBody));
        expect(result.getUsage()).toEqual({ prompt_tokens: 10, total_tokens: 10 });
      },
    );
  });

  it('counts OpenAI image payloads instead of data entries', async () => {
    const cases = [
      { model: 'object', data: { url: 'https://img.example/1.png', b64_json: 'aW1hZ2U=' }, expected: 1 },
      {
        model: 'split',
        data: [{ url: 'https://img.example/1.png' }, { b64_json: 'aW1hZ2U=' }, { revised_prompt: 'empty' }],
        expected: 1,
      },
      { model: 'empty', data: [{ revised_prompt: 'empty' }], expected: 0 },
      { model: 'oversized', data: Array.from({ length: 129 }, (_, index) => ({ url: `https://img.example/${index}.png` })), expected: 0 },
    ];

    await withServer(
      (request, response) => {
        readJsonRequest(request, (body) => {
          const testCase = cases.find((candidate) => candidate.model === body.model);
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ created: 123, data: testCase?.data }));
        });
      },
      async (baseUrl) => {
        for (const testCase of cases) {
          const result = await service.forward(
            { base_url: baseUrl, key: 'secret-key', header_override: null, param_override: null },
            testCase.model,
            { model: testCase.model, prompt: 'a cat', n: 2 },
            new AbortController().signal,
            'images/generations',
          );
          expect(result.getImageCount()).toBe(testCase.expected);
          expect(result.getStreamFinished()).toBe(false);
        }
      },
    );
  });

  it('converts a JSON image response to SSE for a streaming request', async () => {
    let capturedUrl = '';
    await withServer(
      (request, response) => {
        capturedUrl = request.url ?? '';
        request.resume();
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({
          created: 123,
          data: [
            { url: 'https://img.example/1.png', revised_prompt: 'first' },
            { b64_json: 'aW1hZ2U=' },
            { revised_prompt: 'no payload' },
          ],
          usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 },
        }));
      },
      async (baseUrl) => {
        const result = await service.forward(
          { base_url: baseUrl, key: 'secret-key', header_override: null, param_override: null },
          'image-model',
          { model: 'image-model', prompt: 'a cat', stream: true },
          new AbortController().signal,
          'images/generations',
        );
        const chunks: Buffer[] = [];
        for await (const chunk of result.stream ?? []) chunks.push(Buffer.from(chunk));
        const body = Buffer.concat(chunks).toString('utf8');

        expect(capturedUrl).toBe('/v1/images/generations');
        expect(result.headers['content-type']).toBe('text/event-stream');
        expect(body.match(/event: image_generation\.completed/g)).toHaveLength(2);
        expect(body).toContain('"created_at":123');
        expect(body).toContain('"revised_prompt":"first"');
        expect(body).not.toContain('no payload');
        expect(body).toContain('data: [DONE]');
        expect(result.getImageCount()).toBe(1);
        expect(result.getStreamFinished()).toBe(true);
        expect(result.getUsage()).toEqual({ input_tokens: 10, output_tokens: 4, total_tokens: 14 });
      },
    );
  });

  it('observes image SSE completion events and terminal usage', async () => {
    const raw = Buffer.from(
      `data: ${JSON.stringify({ type: 'image_generation.completed', b64_json: 'aW1hZ2U=' })}\n\n` +
        `data: ${JSON.stringify({
          type: 'image_edit.completed',
          b64_json: 'ZW1pdA==',
          usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 },
        })}\n\n` +
        'data: [DONE]\n\n',
    );
    await withServer(
      (_request, response) => {
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        let offset = 0;
        const writeNext = (): void => {
          if (offset >= raw.length) {
            response.end();
            return;
          }
          response.write(raw.subarray(offset, offset + 11));
          offset += 11;
          setImmediate(writeNext);
        };
        writeNext();
      },
      async (baseUrl) => {
        const result = await service.forward(
          { base_url: baseUrl, key: 'secret-key', header_override: null, param_override: null },
          'image-model',
          { model: 'image-model', prompt: 'a cat', stream: true },
          new AbortController().signal,
          'images/generations',
        );
        const chunks: Buffer[] = [];
        for await (const chunk of result.stream ?? []) chunks.push(Buffer.from(chunk));
        expect(Buffer.concat(chunks)).toEqual(raw);
        expect(result.getImageCount()).toBe(2);
        expect(result.getStreamFinished()).toBe(true);
        expect(result.getUsage()).toEqual({ input_tokens: 10, output_tokens: 4, total_tokens: 14 });
      },
    );
  });

  it('preserves chunked SSE bytes and collects the last non-empty usage across boundaries', async () => {
    const trailing = 'data: {"choices":[{"delta":{"content":"!"}}]}\n\n';
    const raw = Buffer.from(
      ': keepalive\r\n' +
        'data: {"choices":[{"delta":{"reasoning_content":"thinking"}}],\r\n' +
        'data: "usage":{"prompt_tokens":1}}\r\n\r\n' +
        'data: {"choices":[{"delta":{"content":"answer"}}]}\n\n' +
        'data: {"choices":[],"usage":{}}\n\n' +
        'data: {"choices":[],"usage":{"prompt_tokens":4,"completion_tokens":5,"total_tokens":9}}\r\n\r\n' +
        'data: [DONE]\r\n\r\n' +
        trailing,
    );
    let capturedAccept = '';

    await withServer(
      (request, response) => {
        capturedAccept = request.headers.accept ?? '';
        request.resume();
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        let offset = 0;
        const writeNext = (): void => {
          if (offset >= raw.length) {
            response.end();
            return;
          }
          response.write(raw.subarray(offset, offset + 7));
          offset += 7;
          setImmediate(writeNext);
        };
        writeNext();
      },
      async (baseUrl) => {
        const result = await service.forward(
          { base_url: `${baseUrl}/v1/`, key: 'secret-key', header_override: null, param_override: null },
          'mapped-model',
          { model: 'original-model', stream: true },
          new AbortController().signal,
        );
        const chunks: Buffer[] = [];
        for await (const chunk of result.stream ?? []) chunks.push(Buffer.from(chunk));

        expect(capturedAccept).toBe('text/event-stream');
        expect(result.body).toBeNull();
        // The scanner stops at [DONE] (relay/helper/stream_scanner.go:320-324),
        // so bytes the upstream sends after the terminal event are not forwarded.
        expect(Buffer.concat(chunks)).toEqual(raw.subarray(0, raw.length - Buffer.byteLength(trailing)));
        expect(result.getUsage()).toEqual({ prompt_tokens: 4, completion_tokens: 5, total_tokens: 9 });
        expect(result.getResponseText()).toBe('thinkinganswer');
      },
    );
  });

  it('forwards speech JSON and preserves the binary audio response', async () => {
    const audio = Buffer.from([1, 2, 3, 4]);
    let capturedUrl = '';
    let capturedBody: Record<string, unknown> = {};
    await withServer(
      (request, response) => {
        capturedUrl = request.url ?? '';
        readJsonRequest(request, (body) => {
          capturedBody = body;
          response.writeHead(200, { 'content-type': 'audio/pcm', 'x-request-id': 'audio-request' });
          response.end(audio);
        });
      },
      async (baseUrl) => {
        const result = await service.forwardForm(
          { base_url: baseUrl, key: 'secret-key', header_override: null, param_override: null },
          'mapped-tts',
          { request: { model: 'tts-1', input: 'hello', voice: 'alloy', response_format: 'pcm' }, form: null },
          new AbortController().signal,
          'audio/speech',
          false,
        );
        expect(capturedUrl).toBe('/v1/audio/speech');
        expect(capturedBody).toEqual({
          model: 'mapped-tts',
          input: 'hello',
          voice: 'alloy',
          response_format: 'pcm',
        });
        expect(result.body).toEqual(audio);
        expect(result.headers['content-type']).toBe('audio/pcm');
        expect(result.upstreamRequestId).toBe('audio-request');
      },
    );
  });

  it('rebuilds transcription multipart with scalar fields and only the first file', async () => {
    let capturedBody = '';
    let capturedType = '';
    const upstreamBody = JSON.stringify({
      text: 'hello',
      usage: { prompt_tokens: 12, completion_tokens: 0, total_tokens: 12 },
    });
    await withServer(
      (request, response) => {
        capturedType = request.headers['content-type'] ?? '';
        const chunks: Buffer[] = [];
        request.on('data', (chunk: Buffer) => chunks.push(chunk));
        request.on('end', () => {
          capturedBody = Buffer.concat(chunks).toString('utf8');
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(upstreamBody);
        });
      },
      async (baseUrl) => {
        const form = new FormData();
        form.set('model', 'original-model');
        form.set('language', 'en');
        form.set('response_format', 'json');
        form.append('file', new Blob(['first-audio'], { type: 'audio/wav' }), 'first.wav');
        form.append('file', new Blob(['second-audio'], { type: 'audio/wav' }), 'second.wav');
        const result = await service.forwardForm(
          { base_url: baseUrl, key: 'secret-key', header_override: null, param_override: null },
          'mapped-stt',
          { request: {}, form },
          new AbortController().signal,
          'audio/transcriptions',
          false,
        );
        expect(capturedType).toMatch(/^multipart\/form-data; boundary=/);
        expect(capturedBody.match(/name="model"/g)).toHaveLength(1);
        expect(capturedBody).toContain('mapped-stt');
        expect(capturedBody).not.toContain('original-model');
        expect(capturedBody).toContain('name="language"');
        expect(capturedBody).toContain('name="response_format"');
        expect(capturedBody.match(/name="file"/g)).toHaveLength(1);
        expect(capturedBody).toContain('first-audio');
        expect(capturedBody).not.toContain('second-audio');
        expect(result.body).toEqual(Buffer.from(upstreamBody));
        expect(result.getUsage()).toEqual({ prompt_tokens: 12, completion_tokens: 0, total_tokens: 12 });
      },
    );
  });

  it('observes audio SSE usage and terminal completion', async () => {
    const raw = Buffer.from(
      `data: ${JSON.stringify({ type: 'speech.audio.delta', audio: 'YQ==' })}\n\n` +
        `data: ${JSON.stringify({ usage: { input_tokens: 4, output_tokens: 8, total_tokens: 12 } })}\n\n` +
        'data: [DONE]\n\n',
    );
    let capturedAccept = '';
    await withServer(
      (request, response) => {
        capturedAccept = request.headers.accept ?? '';
        request.resume();
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        response.end(raw);
      },
      async (baseUrl) => {
        const result = await service.forwardForm(
          { base_url: baseUrl, key: 'secret-key', header_override: null, param_override: null },
          'tts-1',
          { request: { model: 'tts-1', input: 'hello', stream_format: 'sse' }, form: null },
          new AbortController().signal,
          'audio/speech',
          true,
        );
        const chunks: Buffer[] = [];
        for await (const chunk of result.stream ?? []) chunks.push(Buffer.from(chunk));
        expect(capturedAccept).toBe('text/event-stream');
        expect(Buffer.concat(chunks)).toEqual(raw);
        expect(result.getUsage()).toEqual({ input_tokens: 4, output_tokens: 8, total_tokens: 12 });
        expect(result.getStreamFinished()).toBe(true);
      },
    );
  });

  it('uses Azure deployment routes, API-key authentication, and the model-dot cutoff', async () => {
    const requests: Array<{ url: string; headers: IncomingHttpHeaders; body: Record<string, unknown> }> = [];
    const cutoff = BigInt(Date.parse('2025-05-10T00:00:00Z') / 1000);
    const cases = [
      {
        createdTime: cutoff - 1n,
        endpoint: 'chat/completions',
        model: 'gpt-4.1',
        apiVersion: undefined,
        path: '/proxy/openai/deployments/gpt-41/chat/completions?api-version=channel-version',
      },
      {
        createdTime: cutoff,
        endpoint: 'chat/completions',
        model: 'gpt-4.1',
        apiVersion: 'client-version',
        path: '/proxy/openai/deployments/gpt-4.1/chat/completions?api-version=client-version',
      },
      {
        createdTime: cutoff + 1n,
        endpoint: 'embeddings',
        model: 'text-embedding-3-small',
        apiVersion: undefined,
        path: '/proxy/openai/deployments/text-embedding-3-small/embeddings?api-version=channel-version',
      },
    ] as const;

    await withServer(
      (request, response) => {
        readJsonRequest(request, (body) => {
          requests.push({ url: request.url ?? '', headers: request.headers, body });
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ choices: [], usage: { prompt_tokens: 1, completion_tokens: 0, total_tokens: 1 } }));
        });
      },
      async (baseUrl) => {
        for (const testCase of cases) {
          await service.forward(
            {
              type: 3,
              base_url: `${baseUrl}/proxy/`,
              key: 'azure-secret',
              header_override: null,
              param_override: null,
              other: 'channel-version',
              created_time: testCase.createdTime,
            },
            testCase.model,
            { model: 'original-model', stream: false, temperature: 0, logprobs: false },
            new AbortController().signal,
            testCase.endpoint,
            0,
            false,
            testCase.apiVersion,
          );
        }
      },
    );

    expect(requests.map((request) => request.url)).toEqual(cases.map((testCase) => testCase.path));
    for (const request of requests) {
      expect(request.headers['api-key']).toBe('azure-secret');
      expect(request.headers.authorization).toBeUndefined();
      expect(request.body).toMatchObject({ stream: false, temperature: 0, logprobs: false });
    }
  });

  it('uses Azure Responses and compact routes with vendor version overrides', async () => {
    const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
    await withServer(
      (request, response) => {
        readJsonRequest(request, (body) => {
          requests.push({ url: request.url ?? '', body });
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ status: 'completed', output: [], usage: { input_tokens: 1, output_tokens: 1 } }));
        });
      },
      async (baseUrl) => {
        const channel = {
          type: 3,
          base_url: `${baseUrl}/proxy/`,
          key: 'azure-secret',
          header_override: null,
          param_override: null,
          other: 'ordinary-version',
          created_time: BigInt(Date.parse('2025-05-10T00:00:00Z') / 1000),
        };
        await service.forward(channel, 'gpt-4.1', { model: 'original', stream: false }, new AbortController().signal, 'responses');
        await service.forward(
          { ...channel, settings: JSON.stringify({ azure_responses_version: 'responses-version' }) },
          'gpt-4.1',
          { model: 'original', stream: false },
          new AbortController().signal,
          'responses/compact',
        );
        await service.forward(
          { ...channel, base_url: `${baseUrl}/cognitiveservices.azure.com/proxy/` },
          'gpt-4.1',
          { model: 'original', stream: false },
          new AbortController().signal,
          'responses',
          0,
          false,
          'client-version',
        );
      },
    );

    expect(requests).toEqual([
      {
        url: '/proxy/openai/v1/responses?api-version=preview',
        body: { model: 'gpt-4.1', stream: false },
      },
      {
        url: '/proxy/openai/v1/responses/compact?api-version=responses-version',
        body: { model: 'gpt-4.1', stream: false },
      },
      {
        url: '/cognitiveservices.azure.com/proxy/openai/responses?api-version=client-version',
        body: { model: 'gpt-4.1', stream: false },
      },
    ]);
  });

  it('captures Azure Bing request counts without billing protocol search items', async () => {
    const payload = {
      status: 'completed',
      output: [{ type: 'web_search_call' }, { type: 'web_search_call' }, { type: 'web_search_call' }],
      tool_usage: { web_search: { num_requests: 5.9 } },
      usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 },
    };
    await withServer(
      (request, response) => {
        request.resume();
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify(payload));
      },
      async (baseUrl) => {
        const result = await service.forward(
          {
            type: 3,
            base_url: baseUrl,
            key: 'azure-secret',
            header_override: null,
            param_override: null,
            other: '2025-04-01-preview',
            created_time: BigInt(Date.parse('2025-05-10T00:00:00Z') / 1000),
          },
          'gpt-4.1',
          { model: 'original', stream: false },
          new AbortController().signal,
          'responses',
        );
        expect(result.getToolCounts()).toEqual(new Map([
          ['bing_web_search', 5],
          ['web_search', 0],
          ['web_search_preview', 0],
        ]));
      },
    );

    const terminal = {
      type: 'response.completed',
      response: {
        status: 'completed',
        output: [],
        tool_usage: { web_search: { num_requests: 'invalid' } },
        usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 },
      },
    };
    await withServer(
      (request, response) => {
        request.resume();
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        response.end(`data: ${JSON.stringify(terminal)}\n\n`);
      },
      async (baseUrl) => {
        const result = await service.forward(
          {
            type: 3,
            base_url: baseUrl,
            key: 'azure-secret',
            header_override: null,
            param_override: null,
            other: '2025-04-01-preview',
            created_time: BigInt(Date.parse('2025-05-10T00:00:00Z') / 1000),
          },
          'gpt-4.1',
          { model: 'original', stream: true },
          new AbortController().signal,
          'responses',
        );
        for await (const _chunk of result.stream ?? []) {}
        expect(result.getToolCounts()).toEqual(new Map([
          ['bing_web_search', 0],
          ['web_search', 0],
          ['web_search_preview', 0],
        ]));
      },
    );
  });

  it('applies Azure deployment routing and authentication to multipart audio', async () => {
    let capturedUrl = '';
    let capturedHeaders: IncomingHttpHeaders = {};
    let capturedBody = '';
    await withServer(
      (request, response) => {
        capturedUrl = request.url ?? '';
        capturedHeaders = request.headers;
        const chunks: Buffer[] = [];
        request.on('data', (chunk: Buffer) => chunks.push(chunk));
        request.on('end', () => {
          capturedBody = Buffer.concat(chunks).toString('utf8');
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ text: 'hello' }));
        });
      },
      async (baseUrl) => {
        const form = new FormData();
        form.set('model', 'original');
        form.append('file', new Blob(['audio'], { type: 'audio/wav' }), 'sample.wav');
        await service.forwardForm(
          {
            type: 3,
            base_url: baseUrl,
            key: 'azure-secret',
            header_override: null,
            param_override: null,
            other: '2025-04-01-preview',
            created_time: BigInt(Date.parse('2025-05-10T00:00:00Z') / 1000),
          },
          'whisper-1',
          { request: {}, form },
          new AbortController().signal,
          'audio/transcriptions',
          false,
        );
      },
    );
    expect(capturedUrl).toBe('/openai/deployments/whisper-1/audio/transcriptions?api-version=2025-04-01-preview');
    expect(capturedHeaders['api-key']).toBe('azure-secret');
    expect(capturedHeaders.authorization).toBeUndefined();
    expect(capturedBody).toContain('name="model"');
    expect(capturedBody).toContain('whisper-1');
  });

  it('redacts Azure API keys after header overrides', async () => {
    await withServer(
      (request, response) => {
        request.resume();
        response.writeHead(401, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: { message: 'rejected azure-secret override-secret' } }));
      },
      async (baseUrl) => {
        const rejected = service.forward(
          {
            type: 3,
            base_url: baseUrl,
            key: 'azure-secret',
            header_override: JSON.stringify({ 'api-key': 'override-secret' }),
            param_override: null,
            other: '2025-04-01-preview',
            created_time: 1n,
          },
          'gpt-4.1',
          { stream: false },
          new AbortController().signal,
        );
        await expect(rejected).rejects.toThrow('rejected [REDACTED] [REDACTED]');
      },
    );
  });

  it('routes supported Moonshot endpoints and applies K2.6 temperature rules', async () => {
    const requests: Array<{ path: string; body: Record<string, unknown> }> = [];
    const cases = [
      { endpoint: 'chat/completions', model: 'KIMI-K2.6', request: { temperature: 0.7 }, temperature: 1 },
      { endpoint: 'chat/completions', model: 'kimi-k2.6', request: {}, temperature: undefined },
      { endpoint: 'chat/completions', model: 'kimi-k2.5', request: { temperature: 0.7 }, temperature: 0.7 },
      { endpoint: 'completions', model: 'kimi-k2.6', request: { prompt: 'hi', temperature: 0 }, temperature: 1 },
      { endpoint: 'responses', model: 'kimi-k2.6', request: { input: 'hi', temperature: 0.7 }, temperature: 0.7 },
      { endpoint: 'rerank', model: 'rerank-model', request: { query: 'hi', documents: ['hello'] }, temperature: undefined },
      { endpoint: 'embeddings', model: 'embedding-model', request: { input: 'hi' }, temperature: undefined },
    ] as const;

    await withServer(
      (request, response) => {
        readJsonRequest(request, (body) => {
          requests.push({ path: request.url ?? '', body });
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ choices: [], results: [], usage: { prompt_tokens: 1, total_tokens: 1 } }));
        });
      },
      async (baseUrl) => {
        for (const testCase of cases) {
          await service.forward(
            { type: 25, base_url: `${baseUrl}/moonshot/`, key: 'moonshot-secret', header_override: null, param_override: null },
            testCase.model,
            { model: 'original-model', stream: false, ...testCase.request },
            new AbortController().signal,
            testCase.endpoint,
          );
        }
      },
    );

    expect(requests.map((request) => request.path)).toEqual([
      '/moonshot/v1/chat/completions',
      '/moonshot/v1/chat/completions',
      '/moonshot/v1/chat/completions',
      '/moonshot/v1/completions',
      '/moonshot/v1/responses',
      '/moonshot/v1/rerank',
      '/moonshot/v1/embeddings',
    ]);
    for (const [index, testCase] of cases.entries()) {
      expect(requests[index].body.model).toBe(testCase.model);
      if (testCase.temperature === undefined) expect(requests[index].body).not.toHaveProperty('temperature');
      else expect(requests[index].body.temperature).toBe(testCase.temperature);
    }
  });

  it('uses the Kimi coding-plan Chat URL only for OpenAI chat relay formats', async () => {
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(
      JSON.stringify({ choices: [], usage: { prompt_tokens: 1, total_tokens: 1 } }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    ));
    const channel = { type: 25, base_url: 'kimi-coding-plan', key: 'moonshot-secret', header_override: null, param_override: null };
    try {
      for (const endpoint of ['chat/completions', 'completions'] as const) {
        await service.forward(
          channel,
          'kimi-k2.6',
          { model: 'original-model', temperature: 0.7 },
          new AbortController().signal,
          endpoint,
        );
      }
      expect(fetchSpy.mock.calls.map(([url]) => url)).toEqual([
        'https://api.kimi.com/coding/v1/chat/completions',
        'https://api.kimi.com/coding/v1/chat/completions',
      ]);
      for (const endpoint of ['responses', 'rerank', 'embeddings'] as const) {
        await expect(service.forward(
          channel,
          'kimi-k2.6',
          { model: 'original-model' },
          new AbortController().signal,
          endpoint,
        )).rejects.toThrow('Invalid upstream base URL');
      }
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('uses the default Moonshot base URL when the channel leaves it empty', async () => {
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(
      JSON.stringify({ choices: [], usage: { prompt_tokens: 1, total_tokens: 1 } }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    ));
    try {
      await service.forward(
        { type: 25, base_url: null, key: 'moonshot-secret', header_override: null, param_override: null },
        'kimi-k2.6',
        { model: 'original-model' },
        new AbortController().signal,
      );
      expect(fetchSpy).toHaveBeenCalledWith(
        'https://api.moonshot.cn/v1/chat/completions',
        expect.objectContaining({ headers: expect.any(Headers) }),
      );
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('normalizes Moonshot cached tokens with Go precedence for JSON and SSE', async () => {
    const cases = [
      {
        usage: {
          prompt_tokens: 10,
          prompt_tokens_details: { cached_tokens: 9 },
          input_tokens_details: { cached_tokens: 8 },
          cached_tokens: 6,
          prompt_cache_hit_tokens: 5,
        },
        choices: [{ usage: { cached_tokens: 7 } }],
        expected: 9,
      },
      {
        usage: { prompt_tokens: 10, input_tokens_details: { cached_tokens: 8 }, cached_tokens: 6 },
        choices: [{ usage: { cached_tokens: 7 } }],
        expected: 8,
      },
      {
        usage: { prompt_tokens: 10, cached_tokens: 6, prompt_cache_hit_tokens: 5 },
        choices: [{ usage: { cached_tokens: 0 } }, { usage: { cached_tokens: 7 } }],
        expected: 7,
      },
      {
        usage: { prompt_tokens: 10, cached_tokens: 6, prompt_cache_hit_tokens: 5 },
        choices: [],
        expected: 6,
      },
      { usage: { prompt_tokens: 10, prompt_cache_hit_tokens: 5 }, choices: [], expected: 5 },
      { usage: { prompt_tokens: 10 }, choices: [], expected: 0 },
    ];

    await withServer(
      (request, response) => {
        readJsonRequest(request, (body) => {
          const testCase = cases[Number(body.model)];
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ choices: testCase?.choices ?? [], usage: testCase?.usage }));
        });
      },
      async (baseUrl) => {
        for (const [index, testCase] of cases.entries()) {
          const result = await service.forward(
            { type: 25, base_url: baseUrl, key: 'moonshot-secret', header_override: null, param_override: null },
            String(index),
            { model: 'original-model' },
            new AbortController().signal,
          );
          expect(parseOpenAIUsage(result.getUsage())?.promptTokensDetails.cachedTokens).toBe(testCase.expected);
        }
      },
    );

    const events = [
      { choices: [{ delta: { content: 'hi' }, usage: { cached_tokens: 7 } }] },
      { choices: [], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } },
    ];
    await withServer(
      (request, response) => {
        request.resume();
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        response.end(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('') + 'data: [DONE]\n\n');
      },
      async (baseUrl) => {
        const result = await service.forward(
          { type: 25, base_url: baseUrl, key: 'moonshot-secret', header_override: null, param_override: null },
          'kimi-k2.6',
          { model: 'original-model', stream: true },
          new AbortController().signal,
        );
        for await (const _chunk of result.stream ?? []) {}
        expect(parseOpenAIUsage(result.getUsage())?.promptTokensDetails.cachedTokens).toBe(7);
      },
    );
  });

  it('routes Xinference, Submodel, and Jina with provider-specific request handling', async () => {
    const requests: Array<{ path: string; body: Record<string, unknown>; authorization: string | undefined }> = [];
    await withServer(
      (request, response) => {
        readJsonRequest(request, (body) => {
          requests.push({ path: request.url ?? '', body, authorization: request.headers.authorization });
          if (request.url?.endsWith('/rerank') === true) {
            response.writeHead(200, { 'content-type': 'application/json' });
            response.end(JSON.stringify({
              results: [{ index: 0, relevance_score: 0.9, document: { text: 'first' }, ignored: true }],
              usage: { prompt_tokens: 999, completion_tokens: 0, total_tokens: 14 },
            }));
          } else if (request.url?.endsWith('/embeddings') === true) {
            response.writeHead(200, { 'content-type': 'application/json' });
            response.end(JSON.stringify({
              object: 'list',
              data: [{ object: 'embedding', index: 0, embedding: [0.1, 0.2] }],
              usage: { prompt_tokens: 10, total_tokens: 10 },
            }));
          } else if (body.stream === true) {
            response.writeHead(200, { 'content-type': 'text/event-stream' });
            response.end('data: {"choices":[{"delta":{"content":"hello"}}],"usage":{"prompt_tokens":2,"completion_tokens":1,"total_tokens":3}}\n\ndata: [DONE]\n\n');
          } else {
            response.writeHead(200, { 'content-type': 'application/json' });
            response.end(JSON.stringify({ choices: [], usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 } }));
          }
        });
      },
      async (baseUrl) => {
        await service.forward(
          { type: 47, base_url: `${baseUrl}/xinference`, key: 'xinference-secret', header_override: JSON.stringify({ Authorization: 'Bearer override' }), param_override: null },
          'xinference-chat',
          { model: 'original' },
          new AbortController().signal,
        );
        const submodel = await service.forward(
          { type: 53, base_url: `${baseUrl}/submodel`, key: 'submodel-secret', header_override: JSON.stringify({ Authorization: 'Bearer override' }), param_override: null },
          'submodel-chat',
          { model: 'original', stream: true, stream_options: { include_obfuscation: false } },
          new AbortController().signal,
        );
        for await (const _chunk of submodel.stream ?? []) {}
        await service.forward(
          { type: 38, base_url: `${baseUrl}/jina`, key: 'jina-secret', header_override: JSON.stringify({ Authorization: 'Bearer override' }), param_override: null },
          'jina-embedding',
          { model: 'original', input: ['hello'], encoding_format: 'float', dimensions: 0 },
          new AbortController().signal,
          'embeddings',
        );
        await service.forward(
          { type: 38, base_url: `${baseUrl}/jina`, key: 'jina-secret', header_override: null, param_override: null },
          'jina-rerank',
          { model: 'original', query: 'q', documents: ['first'] },
          new AbortController().signal,
          'rerank',
        );
      },
    );
    expect(requests.map((request) => request.path)).toEqual([
      '/xinference/v1/chat/completions',
      '/submodel/v1/chat/completions',
      '/jina/v1/embeddings',
      '/jina/v1/rerank',
    ]);
    expect(requests[0].authorization).toBe('Bearer override');
    expect(requests[1]).toMatchObject({
      authorization: 'Bearer override',
      body: { model: 'submodel-chat', stream: true, stream_options: { include_usage: true } },
    });
    expect(requests[2]).toMatchObject({
      authorization: 'Bearer override',
      body: { model: 'jina-embedding', input: ['hello'], dimensions: 0 },
    });
    expect(requests[2].body).not.toHaveProperty('encoding_format');
    expect(requests[3].authorization).toBe('Bearer jina-secret');
  });

  it('normalizes Xinference rerank documents and estimated usage', async () => {
    const upstreamBody = {
      results: [
        { index: 0, relevance_score: 0.9, document: '', ignored: true },
        { index: 1, relevance_score: 0.2, document: { text: 'second' } },
      ],
    };
    await withServer(
      (_request, response) => {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify(upstreamBody));
      },
      async (baseUrl) => {
        for (const returnDocuments of [false, true]) {
          const result = await service.forward(
            { type: 47, base_url: baseUrl, key: 'xinference-secret', header_override: null, param_override: null },
            'xinference-rerank',
            { model: 'original', query: 'q', documents: ['first', 'second'], return_documents: returnDocuments },
            new AbortController().signal,
            'rerank',
            7,
          );
          const expectedResults: Array<{ index: number; relevance_score: number; document?: unknown }> = [
            { index: 0, relevance_score: 0.9 },
            { index: 1, relevance_score: 0.2 },
          ];
          if (returnDocuments) {
            expectedResults[0].document = 'first';
            expectedResults[1].document = { text: 'second' };
          }
          expect(unmarshal(result.body?.toString('utf8') ?? '{}')).toMatchObject({
            results: expectedResults,
            usage: { prompt_tokens: 7, completion_tokens: 0, total_tokens: 7 },
          });
          expect(result.getUsage()).toMatchObject({ prompt_tokens: 7, completion_tokens: 0, total_tokens: 7 });
        }
      },
    );
  });

  it('routes OpenRouter with default headers, native usage, enterprise unwrapping, and text usage fallback', async () => {
    const requests: Array<{
      path: string;
      headers: IncomingHttpHeaders;
      body: Record<string, unknown>;
    }> = [];
    await withServer(
      (request, response) => {
        readJsonRequest(request, (body) => {
          requests.push({ path: request.url ?? '', headers: request.headers, body });
          response.writeHead(200, { 'content-type': 'application/json' });
          if (body.model === 'enterprise-failure') {
            response.end(JSON.stringify({ success: false, data: { error: { message: 'denied' } } }));
            return;
          }
          const payload = {
            choices: [{ message: { content: 'answer', reasoning_content: 'thinking' } }],
            usage: body.model === 'enterprise'
              ? { prompt_tokens: 4, completion_tokens: 3, total_tokens: 7 }
              : { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
          };
          response.end(JSON.stringify(body.model === 'enterprise' ? { success: true, data: payload } : payload));
        });
      },
      async (baseUrl) => {
        const channel = {
          type: CHANNEL_TYPE_OPENROUTER,
          base_url: `${baseUrl}/openrouter/`,
          key: 'openrouter-secret',
          header_override: null,
          param_override: null,
        };
        const first = await service.forward(
          channel,
          'openrouter-chat',
          { model: 'original', stream: false, stream_options: { include_usage: false } },
          new AbortController().signal,
          'chat/completions',
          7,
        );
        const second = await service.forward(
          {
            ...channel,
            header_override: JSON.stringify({
              Authorization: 'Bearer override',
              'HTTP-Referer': 'https://override.example',
              'X-OpenRouter-Title': 'Override title',
            }),
            param_override: null,
          },
          'openrouter-override',
          { model: 'original', usage: {} },
          new AbortController().signal,
          'chat/completions',
          7,
        );
        const enterprise = await service.forward(
          { ...channel, settings: JSON.stringify({ openrouter_enterprise: true }) },
          'enterprise',
          { model: 'original' },
          new AbortController().signal,
          'chat/completions',
          7,
        );
        await expect(service.forward(
          { ...channel, settings: JSON.stringify({ openrouter_enterprise: true }) },
          'enterprise-failure',
          { model: 'original' },
          new AbortController().signal,
        )).rejects.toThrow('OpenRouter enterprise response success=false');

        expect(requests.map((request) => request.path)).toEqual([
          '/openrouter/v1/chat/completions',
          '/openrouter/v1/chat/completions',
          '/openrouter/v1/chat/completions',
          '/openrouter/v1/chat/completions',
        ]);
        expect(requests[0].headers).toMatchObject({
          authorization: 'Bearer openrouter-secret',
          'http-referer': 'https://www.newapi.ai',
          'x-openrouter-title': 'New API',
        });
        expect(requests[0].body).toEqual({
          model: 'openrouter-chat',
          stream: false,
          usage: { include: true },
        });
        expect(requests[1].headers).toMatchObject({
          authorization: 'Bearer override',
          'http-referer': 'https://override.example',
          'x-openrouter-title': 'Override title',
        });
        expect(requests[1].body).toEqual({ model: 'openrouter-override', usage: {} });
        const expectedCompletion = count('openrouter-chat', 'thinkinganswer');
        expect(unmarshal(first.body?.toString('utf8') ?? '{}')).toMatchObject({
          choices: [{ message: { content: 'answer', reasoning_content: 'thinking' } }],
          usage: { prompt_tokens: 7, completion_tokens: expectedCompletion, total_tokens: 7 + expectedCompletion },
        });
        expect(first.getUsage()).toMatchObject({
          prompt_tokens: 7,
          completion_tokens: expectedCompletion,
          total_tokens: 7 + expectedCompletion,
        });
        expect(unmarshal(enterprise.body?.toString('utf8') ?? '{}')).toMatchObject({
          choices: [{ message: { content: 'answer' } }],
          usage: { prompt_tokens: 4, completion_tokens: 3, total_tokens: 7 },
        });
        expect(enterprise.getUsage()).toEqual({ prompt_tokens: 4, completion_tokens: 3, total_tokens: 7 });
      },
    );
  });

  it('uses the default OpenRouter URL and rejects responses/compact before fetch', async () => {
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(
      JSON.stringify({ choices: [], usage: { prompt_tokens: 1, completion_tokens: 0, total_tokens: 1 } }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    ));
    try {
      await service.forward(
        { type: CHANNEL_TYPE_OPENROUTER, base_url: '', key: 'secret', header_override: null, param_override: null },
        'openai/gpt-5',
        { model: 'original' },
        new AbortController().signal,
      );
      expect(fetchSpy.mock.calls[0][0]).toBe('https://openrouter.ai/api/v1/chat/completions');
      // Go only gates responses/compact by api type (relay/responses_request.go:26);
      // every other endpoint on an OpenAI-shaped channel is forwarded as-is.
      await expect(service.forward(
        { type: CHANNEL_TYPE_OPENROUTER, base_url: 'https://openrouter.ai/api', key: 'secret', header_override: null, param_override: null },
        'openai/gpt-5',
        { model: 'original' },
        new AbortController().signal,
        'responses/compact',
      )).rejects.toThrow('unsupported endpoint "/v1/responses/compact" for api type 25');
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('uses OpenRouter stream usage and falls back to the penultimate valid usage snapshot', async () => {
    const bodies: Record<string, unknown>[] = [];
    const streams: Record<string, string> = {
      fallback:
        'data: {"choices":[{"delta":{"content":"hello"}}]}\n\n' +
        'data: {"choices":[],"usage":{"prompt_tokens":7,"completion_tokens":2,"total_tokens":9}}\n\n' +
        'data: {"choices":[],"usage":{}}\n\n' +
        'data: [DONE]\n\n',
      last:
        'data: {"choices":[],"usage":{"prompt_tokens":7,"completion_tokens":2,"total_tokens":9}}\n\n' +
        'data: {"choices":[],"usage":{"prompt_tokens":8,"completion_tokens":3,"total_tokens":11}}\n\n' +
        'data: [DONE]\n\n',
      missing:
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"lookup","arguments":"{}"}}]}}]}\n\n' +
        'data: [DONE]\n\n',
    };
    await withServer(
      (request, response) => {
        readJsonRequest(request, (body) => {
          bodies.push(body);
          response.writeHead(200, { 'content-type': 'text/event-stream' });
          response.end(streams[String(body.model)]);
        });
      },
      async (baseUrl) => {
        const results = new Map<string, Awaited<ReturnType<OpenAIUpstreamService['forward']>>>();
        for (const model of Object.keys(streams)) {
          const result = await service.forward(
            { type: CHANNEL_TYPE_OPENROUTER, base_url: baseUrl, key: 'secret', header_override: null, param_override: null },
            model,
            { model: 'original', stream: true, stream_options: { include_obfuscation: false } },
            new AbortController().signal,
          );
          const chunks: Buffer[] = [];
          for await (const chunk of result.stream ?? []) chunks.push(Buffer.from(chunk));
          expect(Buffer.concat(chunks).toString('utf8')).toBe(streams[model]);
          results.set(model, result);
        }
        expect(bodies).toEqual(Object.keys(streams).map((model) => ({
          model,
          stream: true,
          usage: { include: true },
        })));
        expect(results.get('fallback')?.getUsage()).toEqual({ prompt_tokens: 7, completion_tokens: 2, total_tokens: 9 });
        expect(results.get('last')?.getUsage()).toEqual({ prompt_tokens: 8, completion_tokens: 3, total_tokens: 11 });
        expect(results.get('missing')?.getUsage()).toBeNull();
        expect(results.get('missing')?.getToolCallCount?.()).toBe(1);
        expect(results.get('missing')?.getResponseText()).toBe('lookup{}');
      },
    );
  });

  it('routes Ali text endpoints with DashScope headers and request normalization', async () => {
    const requests: Array<{ path: string; headers: IncomingHttpHeaders; body: Record<string, unknown> }> = [];
    await withServer(
      (request, response) => {
        readJsonRequest(request, (body) => {
          requests.push({ path: request.url ?? '', headers: request.headers, body });
          response.writeHead(200, { 'content-type': 'application/json' });
          if (request.url?.endsWith('/responses') === true) {
            response.end(JSON.stringify({
              status: 'completed',
              output: [],
              usage: { input_tokens: 4, output_tokens: 2, total_tokens: 6 },
            }));
            return;
          }
          response.end(JSON.stringify({
            choices: [{ message: { content: 'answer', reasoning_content: 'thinking' } }],
            usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
          }));
        });
      },
      async (baseUrl) => {
        const channel = {
          type: CHANNEL_TYPE_ALI,
          base_url: `${baseUrl}/dashscope/`,
          key: 'ali-secret',
          other: 'task-plugin',
          header_override: JSON.stringify({ Authorization: 'Bearer override', 'X-DashScope-SSE': 'disabled' }),
          param_override: null,
        };
        const cases = [
          { model: 'provider/QWEN3-MAX', endpoint: 'chat/completions' as const, request: { thinking_budget: 0, top_p: 0 }, thinking: 0, topP: 0.01 },
          { model: 'qwq-plus', endpoint: 'completions' as const, request: { thinking_budget: 128, top_p: 1 }, thinking: 128, topP: 0.99 },
          { model: 'deepseek-v4', endpoint: 'chat/completions' as const, request: { thinking_budget: 64 }, thinking: undefined, topP: undefined },
          { model: 'qwen3-max', endpoint: 'chat/completions' as const, request: {}, thinking: undefined, topP: undefined },
        ];
        for (const testCase of cases) {
          await service.forward(
            channel,
            testCase.model,
            { model: 'original', ...testCase.request },
            new AbortController().signal,
            testCase.endpoint,
            7,
          );
        }
        await service.forward(
          channel,
          'qwen-plus',
          { model: 'original', stream: true, stream_options: { include_obfuscation: false }, messages: [] },
          new AbortController().signal,
          'chat/completions',
          7,
        );
        await service.forward(
          channel,
          'qwen-plus',
          { model: 'original', input: 'hi' },
          new AbortController().signal,
          'responses',
          7,
        );

        expect(requests.map((request) => request.path)).toEqual([
          '/dashscope/compatible-mode/v1/chat/completions',
          '/dashscope/compatible-mode/v1/completions',
          '/dashscope/compatible-mode/v1/chat/completions',
          '/dashscope/compatible-mode/v1/chat/completions',
          '/dashscope/compatible-mode/v1/chat/completions',
          '/dashscope/compatible-mode/v1/responses',
        ]);
        for (const request of requests) {
          expect(request.headers).toMatchObject({
            authorization: 'Bearer override',
            'x-dashscope-plugin': 'task-plugin',
          });
        }
        expect(requests[0].body).toMatchObject({ model: 'provider/QWEN3-MAX', thinking_budget: 0, top_p: 0.01 });
        expect(requests[1].body).toMatchObject({ model: 'qwq-plus', thinking_budget: 128, top_p: 0.99 });
        expect(requests[2].body).not.toHaveProperty('thinking_budget');
        expect(requests[2].body).not.toHaveProperty('top_p');
        expect(requests[3].body).not.toHaveProperty('thinking_budget');
        expect(requests[4]).toMatchObject({
          headers: { 'x-dashscope-sse': 'disabled' },
          body: { stream_options: { include_usage: true } },
        });
        expect(requests[5].body).toEqual({ model: 'qwen-plus', input: 'hi' });
      },
    );
  });

  it('uses the default Ali URL and rejects unsupported endpoints before fetch', async () => {
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(
      JSON.stringify({ choices: [], usage: { prompt_tokens: 1, total_tokens: 1 } }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    ));
    try {
      await service.forward(
        { type: CHANNEL_TYPE_ALI, base_url: '', key: 'secret', header_override: null, param_override: null },
        'qwen-plus',
        { model: 'original' },
        new AbortController().signal,
      );
      expect(fetchSpy.mock.calls[0][0]).toBe('https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions');
      for (const endpoint of ['edits', 'moderations'] as const) {
        await service.forward(
          { type: CHANNEL_TYPE_ALI, base_url: 'https://dashscope.aliyuncs.com', key: 'secret', header_override: null, param_override: null },
          'qwen-plus',
          { model: 'original' },
          new AbortController().signal,
          endpoint,
        );
      }
      expect(fetchSpy.mock.calls.slice(1).map(([url]) => url)).toEqual([
        'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions',
        'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions',
      ]);
      for (const endpoint of ['responses/compact', 'images/generations', 'audio/speech'] as const) {
        await expect(service.forward(
          { type: CHANNEL_TYPE_ALI, base_url: 'https://dashscope.aliyuncs.com', key: 'secret', header_override: null, param_override: null },
          'qwen-plus',
          { model: 'original' },
          new AbortController().signal,
          endpoint,
        )).rejects.toThrow('channel does not support this endpoint');
      }
      expect(fetchSpy).toHaveBeenCalledTimes(3);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('converts Ali multimodal embeddings and normalizes both native usage layouts', async () => {
    const requests: Array<{ path: string; body: Record<string, unknown> }> = [];
    await withServer(
      (request, response) => {
        readJsonRequest(request, (body) => {
          requests.push({ path: request.url ?? '', body });
          response.writeHead(200, { 'content-type': 'application/json' });
          if (body.model === 'tongyi-embedding-vision') {
            response.end(JSON.stringify({
              output: { embeddings: [{ index: 0, embedding: [0.1, 0.2] }] },
              usage: {
                input_tokens: 12,
                output_tokens: 99,
                total_tokens: 111,
                image_tokens: 99,
                input_tokens_details: { text_tokens: 7, image_tokens: 5 },
              },
            }));
          } else if (body.model === 'multimodal-embedding-v1') {
            response.end(JSON.stringify({
              output: { embeddings: [] },
              usage: { input_tokens: 3, output_tokens: 99, total_tokens: 102, image_tokens: 4 },
            }));
          } else {
            response.end(JSON.stringify({ output: { embeddings: [] }, usage: {} }));
          }
        });
      },
      async (baseUrl) => {
        const channel = { type: CHANNEL_TYPE_ALI, base_url: baseUrl, key: 'secret', header_override: null, param_override: null };
        const mixed = await service.forward(
          channel,
          'qwen2.5-vl-embedding',
          {
            model: 'original',
            input: [
              'hello',
              { type: 'text', text: 'caption' },
              { type: 'image_url', image_url: { url: 'https://img.example/1.png', detail: 'high' } },
              { type: 'video_url', video_url: { url: 'https://img.example/1.mp4' } },
            ],
            dimensions: 0,
            encoding_format: 'float',
          },
          new AbortController().signal,
          'embeddings',
          17,
        );
        const vision = await service.forward(
          channel,
          'tongyi-embedding-vision',
          { model: 'original', input: 'hello' },
          new AbortController().signal,
          'embeddings',
          17,
        );
        const fallback = await service.forward(
          channel,
          'multimodal-embedding-v1',
          { model: 'original', input: 'hello' },
          new AbortController().signal,
          'embeddings',
          17,
        );
        const estimated = await service.forward(
          channel,
          'qwen3-vl-embedding',
          { model: 'original', input: 'hello' },
          new AbortController().signal,
          'embeddings',
          17,
        );

        expect(requests.every((request) => request.path === '/api/v1/services/embeddings/multimodal-embedding/multimodal-embedding')).toBe(true);
        expect(requests[0].body).toEqual({
          model: 'qwen2.5-vl-embedding',
          input: {
            contents: [
              { text: 'hello' },
              { text: 'caption' },
              { image: 'https://img.example/1.png' },
              { video: 'https://img.example/1.mp4' },
            ],
          },
          parameters: { dimension: 0 },
        });
        expect(requests[1].body).not.toHaveProperty('parameters');
        expect(unmarshal(vision.body?.toString('utf8') ?? '{}')).toMatchObject({
          object: 'list',
          model: 'tongyi-embedding-vision',
          usage: {
            prompt_tokens: 12,
            completion_tokens: 0,
            total_tokens: 12,
            prompt_tokens_details: { text_tokens: 7, image_tokens: 5 },
          },
        });
        expect(unmarshal(fallback.body?.toString('utf8') ?? '{}')).toMatchObject({
          usage: {
            prompt_tokens: 7,
            completion_tokens: 0,
            total_tokens: 7,
            prompt_tokens_details: { text_tokens: 3, image_tokens: 4 },
          },
        });
        expect(unmarshal(estimated.body?.toString('utf8') ?? '{}')).toMatchObject({
          usage: { prompt_tokens: 17, completion_tokens: 0, total_tokens: 17 },
        });
        expect(mixed.getUsage()).toMatchObject({ prompt_tokens: 17, total_tokens: 17 });
      },
    );
  });

  it('rejects invalid Ali multimodal input and HTTP 200 native error bodies', async () => {
    await withServer(
      (_request, response) => {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ code: 'InvalidParameter', message: 'bad input', request_id: 'req-1' }));
      },
      async (baseUrl) => {
        const channel = { type: CHANNEL_TYPE_ALI, base_url: baseUrl, key: 'secret', header_override: null, param_override: null };
        for (const input of [
          [],
          { text: 'hello' },
          [{ text: 'missing type' }],
          [{ type: 'audio_url', audio_url: { url: 'https://img.example/1.mp3' } }],
          [{ type: 'image_url', image_url: {} }],
          [{ type: 'video_url', video_url: { url: '' } }],
        ]) {
          await expect(service.forward(
            channel,
            'qwen-vl-embedding',
            { model: 'original', input },
            new AbortController().signal,
            'embeddings',
          )).rejects.toMatchObject({ status: 400 });
        }
        await expect(service.forward(
          channel,
          'qwen-vl-embedding',
          { model: 'original', input: 'hello' },
          new AbortController().signal,
          'embeddings',
        )).rejects.toMatchObject({ status: 500, error: { code: 'InvalidParameter', message: 'bad input' } });
      },
    );
  });

  it('converts SGLang rerank arrays and rejects malformed results', async () => {
    const requests: Array<Record<string, unknown>> = [];
    const bodies = [
      [{ index: 1, score: 0.9, meta_info: { prompt_tokens: 5 } }],
      [{ index: 2, score: 1 }],
    ];
    await withServer(
      (request, response) => {
        readJsonRequest(request, (body) => {
          requests.push(body);
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify(bodies[requests.length - 1]));
        });
      },
      async (baseUrl) => {
        const channel = {
          type: CHANNEL_TYPE_SGLANG,
          base_url: baseUrl,
          key: 'secret',
          header_override: null,
          param_override: null,
          settings: JSON.stringify({
            advanced_custom: {
              advanced_routes: [{
                incoming_path: '/v1/rerank',
                upstream_path: '/v1/rerank',
                models: ['rerank-original'],
                converter: 'jina_rerank_to_sglang',
              }],
            },
          }),
        };
        const result = await service.forward(
          channel,
          'upstream-reranker',
          { model: 'rerank-original', query: 'q', documents: ['first', { text: 'second' }], return_documents: true },
          new AbortController().signal,
          'rerank',
          7,
          false,
          undefined,
          'rerank-original',
        );
        expect(requests).toEqual([{
          model: 'upstream-reranker', query: 'q', documents: ['first', { text: 'second' }], return_documents: true,
        }]);
        expect(unmarshal(result.body!.toString('utf8'))).toMatchObject({
          results: [{ index: 1, relevance_score: 0.9, document: { text: { text: 'second' } } }],
          usage: { prompt_tokens: 7, completion_tokens: 0, total_tokens: 7 },
        });
        expect(result.getUsage()).toMatchObject({ prompt_tokens: 7, completion_tokens: 0, total_tokens: 7 });
        await expect(service.forward(
          channel,
          'upstream-reranker',
          { model: 'rerank-original', query: 'q', documents: ['first'] },
          new AbortController().signal,
          'rerank',
          7,
          false,
          undefined,
          'rerank-original',
        )).rejects.toMatchObject({ status: 502, message: 'Invalid SGLang rerank result' });
      },
    );
  });

  it('normalizes Ali compatible embeddings and native rerank requests and usage', async () => {
    const requests: Array<{ path: string; body: Record<string, unknown> }> = [];
    await withServer(
      (request, response) => {
        readJsonRequest(request, (body) => {
          requests.push({ path: request.url ?? '', body });
          response.writeHead(200, { 'content-type': 'application/json' });
          if (request.url?.endsWith('/text-rerank/text-rerank') === true) {
            response.end(JSON.stringify({
              output: { results: [{ index: 0, relevance_score: 0.9, document: { text: 'first' } }] },
              usage: { input_tokens: 3, output_tokens: 99, total_tokens: 14 },
            }));
          } else {
            response.end(JSON.stringify({
              object: 'list',
              data: [],
              usage: { prompt_tokens: 0, completion_tokens: 99, total_tokens: 99 },
            }));
          }
        });
      },
      async (baseUrl) => {
        const channel = { type: CHANNEL_TYPE_ALI, base_url: baseUrl, key: 'secret', header_override: null, param_override: null };
        const embedding = await service.forward(
          channel,
          'text-embedding-v4',
          { model: 'original', input: ['hello'], dimensions: 0 },
          new AbortController().signal,
          'embeddings',
          7,
        );
        await service.forward(
          channel,
          'gte-rerank',
          { model: 'original', query: 'q', documents: ['first'], max_chunk_per_doc: 2, overlap_tokens: 1 },
          new AbortController().signal,
          'rerank',
        );
        const rerank = await service.forward(
          channel,
          'gte-rerank',
          { model: 'original', query: 'q', documents: ['first'], top_n: 0, return_documents: false },
          new AbortController().signal,
          'rerank',
        );

        expect(requests.map((request) => request.path)).toEqual([
          '/compatible-mode/v1/embeddings',
          '/api/v1/services/rerank/text-rerank/text-rerank',
          '/api/v1/services/rerank/text-rerank/text-rerank',
        ]);
        expect(requests[0].body).toEqual({ model: 'text-embedding-v4', input: ['hello'], dimensions: 0 });
        expect(requests[1].body).toEqual({
          model: 'gte-rerank',
          input: { query: 'q', documents: ['first'] },
          parameters: { return_documents: true },
        });
        expect(requests[2].body.parameters).toEqual({ return_documents: false, top_n: 0 });
        expect(unmarshal(embedding.body?.toString('utf8') ?? '{}')).toMatchObject({
          usage: { prompt_tokens: 7, completion_tokens: 99, total_tokens: 106 },
        });
        expect(unmarshal(rerank.body?.toString('utf8') ?? '{}')).toMatchObject({
          results: [{ index: 0, relevance_score: 0.9, document: { text: 'first' } }],
          usage: { prompt_tokens: 14, completion_tokens: 0, total_tokens: 14 },
        });
        expect(rerank.getUsage()).toMatchObject({ prompt_tokens: 14, completion_tokens: 0, total_tokens: 14 });
      },
    );
  });

  it('captures Ali Responses web-search counts for JSON and SSE without protocol search charges', async () => {
    const payload = {
      status: 'completed',
      output: [{ type: 'web_search_call' }],
      usage: { input_tokens: 4, output_tokens: 2, total_tokens: 6, x_tools: { web_search: { count: 3.9 } } },
    };
    await withServer(
      (request, response) => {
        request.resume();
        const streaming = request.headers.accept === 'text/event-stream';
        response.writeHead(200, { 'content-type': streaming ? 'text/event-stream' : 'application/json' });
        response.end(streaming
          ? `data: ${JSON.stringify({ type: 'response.completed', response: payload })}\n\ndata: [DONE]\n\n`
          : JSON.stringify(payload));
      },
      async (baseUrl) => {
        const channel = { type: CHANNEL_TYPE_ALI, base_url: baseUrl, key: 'secret', header_override: null, param_override: null };
        const json = await service.forward(
          channel,
          'qwen-plus',
          { model: 'original', input: 'hi', tools: [{ type: 'web_search' }] },
          new AbortController().signal,
          'responses',
        );
        const stream = await service.forward(
          channel,
          'qwen-plus',
          { model: 'original', input: 'hi', stream: true, tools: [{ type: 'web_search' }] },
          new AbortController().signal,
          'responses',
        );
        for await (const _chunk of stream.stream ?? []) {}
        const expected = new Map([
          ['search_strategy_agent', 3],
          ['web_search', 0],
          ['web_search_preview', 0],
        ]);
        expect(json.getToolCounts()).toEqual(expected);
        expect(stream.getToolCounts()).toEqual(expected);
      },
    );
  });

  it('routes xAI endpoints with Bearer auth and crops image generation fields', async () => {
    const requests: Array<{ path: string; body: Record<string, unknown>; authorization: string | undefined }> = [];
    await withServer(
      (request, response) => {
        readJsonRequest(request, (body) => {
          requests.push({ path: request.url ?? '', body, authorization: request.headers.authorization });
          response.writeHead(200, { 'content-type': 'application/json' });
          if (request.url?.endsWith('/images/generations') === true) {
            response.end(JSON.stringify({ created: 1, data: [{ url: 'https://img.example/one.png' }] }));
          } else if (request.url?.endsWith('/responses') === true) {
            response.end(JSON.stringify({ output: [], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } }));
          } else {
            response.end(JSON.stringify({ choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
          }
        });
      },
      async (baseUrl) => {
        const channel = {
          type: 48,
          base_url: `${baseUrl}/xai/`,
          key: 'xai-secret',
          header_override: JSON.stringify({ Authorization: 'Bearer override-secret', 'X-Test': 'enabled' }),
          param_override: null,
        };
        for (const endpoint of ['chat/completions', 'completions', 'responses'] as const) {
          await service.forward(channel, 'grok-4', { model: 'original' }, new AbortController().signal, endpoint);
        }
        await service.forward(
          channel,
          'grok-imagine-image',
          { model: 'original', prompt: 'cat', n: 2, response_format: 'url', size: 'large', quality: 'hd', style: 'vivid', user: 'u', extra_fields: {} },
          new AbortController().signal,
          'images/generations',
        );
      },
    );
    expect(requests.map((request) => request.path)).toEqual([
      '/xai/v1/chat/completions',
      '/xai/v1/completions',
      '/xai/v1/responses',
      '/xai/v1/images/generations',
    ]);
    expect(requests.every((request) => request.authorization === 'Bearer override-secret')).toBe(true);
    expect(requests[3].body).toEqual({ model: 'grok-imagine-image', prompt: 'cat', n: 2, response_format: 'url' });
  });

  it('uses the default xAI URL and rejects responses/compact before fetch', async () => {
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(
      JSON.stringify({ choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    ));
    try {
      await service.forward(
        { type: 48, base_url: '', key: 'xai-secret', header_override: null, param_override: null },
        'grok-4',
        { model: 'original' },
        new AbortController().signal,
      );
      expect(fetchSpy.mock.calls[0][0]).toBe('https://api.x.ai/v1/chat/completions');
      // xAI forwards the original request path (relay/channel/xai/adaptor.go:57).
      for (const endpoint of ['edits', 'moderations', 'images/generations'] as const) {
        await service.forward(
          { type: 48, base_url: 'https://api.x.ai', key: 'xai-secret', header_override: null, param_override: null },
          'grok-4',
          { model: 'original' },
          new AbortController().signal,
          endpoint,
        );
      }
      expect(fetchSpy.mock.calls.slice(1).map(([url]) => url)).toEqual([
        'https://api.x.ai/v1/edits',
        'https://api.x.ai/v1/moderations',
        'https://api.x.ai/v1/images/generations',
      ]);
      // xAI maps to api type 27, which Go excludes from SupportsResponsesCompact.
      await expect(service.forward(
        { type: 48, base_url: 'https://api.x.ai', key: 'xai-secret', header_override: null, param_override: null },
        'grok-4',
        { model: 'original' },
        new AbortController().signal,
        'responses/compact',
      )).rejects.toThrow('unsupported endpoint "/v1/responses/compact" for api type 27');
      expect(fetchSpy).toHaveBeenCalledTimes(4);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('normalizes xAI text usage and captures Responses server-side tool usage for JSON and SSE', async () => {
    const textUsage = {
      prompt_tokens: 10,
      completion_tokens: 99,
      total_tokens: 14,
      completion_tokens_details: { reasoning_tokens: 3, accepted_prediction_tokens: 1 },
    };
    const toolDetails = { web_search_calls: 2.9, x_posts_fetched: 4, x_users_fetched: 3 };
    await withServer(
      (request, response) => {
        readJsonRequest(request, (body) => {
          const responses = typeof body.model === 'string' && body.model.startsWith('responses');
          if (body.stream === true) {
            response.writeHead(200, { 'content-type': 'text/event-stream' });
            const event = responses
              ? { type: 'response.completed', response: { output: [], usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14, server_side_tool_usage_details: toolDetails } } }
              : { choices: [], usage: textUsage };
            response.end(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`);
            return;
          }
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify(responses
            ? { output: [], usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14, server_side_tool_usage_details: toolDetails } }
            : { choices: [], usage: textUsage }));
        });
      },
      async (baseUrl) => {
        for (const model of ['chat', 'chat-stream', 'responses', 'responses-stream']) {
          const stream = model.endsWith('-stream');
          const result = await service.forward(
            { type: 48, base_url: baseUrl, key: 'xai-secret', header_override: null, param_override: null },
            model,
            { model: 'original', stream },
            new AbortController().signal,
            model.startsWith('responses') ? 'responses' : 'chat/completions',
          );
          const chunks: Buffer[] = [];
          for await (const chunk of result.stream ?? []) chunks.push(Buffer.from(chunk));
          if (model.startsWith('responses')) {
            expect(Object.fromEntries(result.getToolCounts() ?? [])).toEqual({
              web_search: 2,
              web_search_preview: 0,
              x_search_posts: 4,
              x_search_profiles: 3,
            });
          } else {
            expect(result.getUsage()).toEqual({
              ...textUsage,
              completion_tokens: 4,
              completion_tokens_details: { reasoning_tokens: 3, accepted_prediction_tokens: 1, text_tokens: 1 },
            });
            if (!stream) {
              expect(unmarshal(result.body?.toString('utf8') ?? '{}')).toMatchObject({ usage: result.getUsage() });
            } else {
              const sse = Buffer.concat(chunks).toString('utf8');
              const usageEvent = sse.split('\n\n').find((event) => event.includes('"usage"'));
              expect(usageEvent?.startsWith('data: ')).toBe(true);
              expect(unmarshal(usageEvent?.slice('data: '.length) ?? '{}')).toMatchObject({ usage: result.getUsage() });
              expect(sse).toContain('data: [DONE]\n\n');
            }
          }
        }
      },
    );
  });

  it('requests usage chunks for xAI and Moonshot text streams', async () => {
    const bodies: Record<string, unknown>[] = [];
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response('data: [DONE]\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } });
    });
    try {
      for (const type of [48, 25]) {
        const result = await service.forward(
          { type, base_url: 'https://upstream.example', key: 'secret', header_override: null, param_override: null },
          type === 48 ? 'grok-4' : 'kimi-k2.6',
          { model: 'original', stream: true, stream_options: { include_obfuscation: false } },
          new AbortController().signal,
        );
        for await (const _chunk of result.stream ?? []) {}
      }
      expect(bodies).toEqual([
        { model: 'grok-4', stream: true, stream_options: { include_usage: true } },
        { model: 'kimi-k2.6', stream: true, stream_options: { include_usage: true } },
      ]);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('pins remote media connections to the validated public DNS answer', async () => {
    lookupMock.mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    let pinnedLookup: LookupFunction | undefined;
    httpsRequestMock.mockImplementation((_target: URL, options: { lookup: LookupFunction }, callback: (response: IncomingMessage) => void) => {
      pinnedLookup = options.lookup;
      const response = Readable.from([bytes]) as unknown as IncomingMessage;
      response.statusCode = 200;
      response.headers = { 'content-type': 'application/octet-stream' };
      callback(response);
      const request = new EventEmitter() as ClientRequest;
      request.end = jest.fn(() => request);
      return request;
    });

    await expect(mediaService.resolveRemoteMedia(
      'https://media.example/image', 'image/jpeg', new AbortController().signal,
    )).resolves.toEqual({ data: bytes.toString('base64'), mimeType: 'image/png' });
    const callback = jest.fn();
    pinnedLookup?.('media.example', { all: true }, callback);
    expect(callback).toHaveBeenCalledWith(null, [{ address: '93.184.216.34', family: 4 }]);
  });

  it('rejects credential URLs, private addresses and non-public DNS answers for remote media', async () => {
    for (const source of [
      'file:///etc/passwd',
      'https://user:secret@example.com/image',
      'http://127.0.0.1/image',
      'http://169.254.169.254/latest/meta-data',
      'http://[::1]/image',
      'http://[2001:db8::1]/image',
      'http://[2002:7f00:1::]/image',
      'http://[3fff::1]/image',
    ]) {
      await expect(mediaService.resolveRemoteMedia(source, '', new AbortController().signal))
        .rejects.toThrow('remote media could not be loaded');
    }
    lookupMock.mockResolvedValue([
      { address: '93.184.216.34', family: 4 },
      { address: '10.0.0.1', family: 4 },
    ]);
    await expect(mediaService.resolveRemoteMedia('https://media.example/image', '', new AbortController().signal))
      .rejects.toThrow('remote media could not be loaded');
    expect(httpsRequestMock).not.toHaveBeenCalled();
  });

  it('revalidates remote media redirects and enforces the download limit before reading', async () => {
    lookupMock.mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
    httpsRequestMock.mockImplementationOnce((_target: URL, _options: unknown, callback: (response: IncomingMessage) => void) => {
      const response = Readable.from([]) as unknown as IncomingMessage;
      response.statusCode = 302;
      response.headers = { location: 'http://127.0.0.1/private' };
      callback(response);
      const request = new EventEmitter() as ClientRequest;
      request.end = jest.fn(() => request);
      return request;
    });
    await expect(mediaService.resolveRemoteMedia('https://media.example/image', '', new AbortController().signal))
      .rejects.toThrow('remote media could not be loaded');
    expect(httpsRequestMock).toHaveBeenCalledTimes(1);

    httpsRequestMock.mockImplementationOnce((_target: URL, _options: unknown, callback: (response: IncomingMessage) => void) => {
      const response = Readable.from([]) as unknown as IncomingMessage;
      response.statusCode = 200;
      response.headers = { 'content-length': String(64 * 1024 * 1024 + 1) };
      callback(response);
      const request = new EventEmitter() as ClientRequest;
      request.end = jest.fn(() => request);
      return request;
    });
    await expect(mediaService.resolveRemoteMedia('https://media.example/image', '', new AbortController().signal))
      .rejects.toThrow('remote media could not be loaded');
  });

  it('maps upstream statuses and messages without exposing credentials', async () => {
    let capturedAuthorization = '';

    await withServer(
      (request, response) => {
        capturedAuthorization = request.headers.authorization ?? '';
        readJsonRequest(request, (body) => {
          response.writeHead(body.model === 'missing-message' ? 503 : 429, {
            'content-type': 'application/json',
          });
          if (body.model === 'missing-message') {
            response.end('{"error":{}}');
            return;
          }
          response.end(
            JSON.stringify({
              error: { message: 'channel-secret rejected; Authorization Bearer override-secret' },
            }),
          );
        });
      },
      async (baseUrl) => {
        const channel = {
          base_url: baseUrl,
          key: 'channel-secret',
          header_override: JSON.stringify({ Authorization: 'Bearer override-secret' }),
          param_override: null,
        };

        const rejectedRequest = service.forward(
          channel,
          'mapped-model',
          { stream: false },
          new AbortController().signal,
        );
        await expect(rejectedRequest).rejects.toMatchObject({ status: 429 });
        await expect(rejectedRequest).rejects.toThrow('[REDACTED] rejected; Authorization [REDACTED]');
        expect(capturedAuthorization).toBe('Bearer override-secret');

        const missingMessageRequest = service.forward(
          channel,
          'missing-message',
          { stream: false },
          new AbortController().signal,
        );
        await expect(missingMessageRequest).rejects.toMatchObject({ status: 503 });
        await expect(missingMessageRequest).rejects.toThrow('Upstream request failed with status 503');
      },
    );
  });
});

async function withServer(
  handler: RequestListener,
  run: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server = createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  try {
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('Missing test server address');
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error) reject(error);
        else resolve();
      });
      server.closeAllConnections();
    });
  }
}

function readJsonRequest(
  request: IncomingMessage,
  onBody: (body: Record<string, unknown>) => void,
): void {
  const chunks: Buffer[] = [];
  request.on('data', (chunk: Buffer) => {
    chunks.push(chunk);
  });
  request.on('end', () => {
    onBody(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>);
  });
}
