import { CHANNEL_TYPE_ALI } from '../../common/constants';
import { ClaudeUpstreamService } from './claude-transport';

jest.mock('@nestjs/common', () => ({ Injectable: () => () => undefined, Optional: () => () => undefined }));

describe('ClaudeUpstreamService Moonshot adapter', () => {
  it('uses the Kimi coding-plan path and Bearer auth without Anthropic defaults', async () => {
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(
      JSON.stringify({
        id: 'msg-moonshot',
        type: 'message',
        role: 'assistant',
        model: 'kimi-k2.6',
        content: [{ type: 'text', text: 'ok' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 1, output_tokens: 1 },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    ));
    try {
      await new ClaudeUpstreamService().forward(
        { type: 25, base_url: 'kimi-coding-plan', key: 'moonshot-secret', header_override: null, param_override: null },
        { model: 'kimi-k2.6', max_tokens: 32, messages: [{ role: 'user', content: 'hi' }] },
        new AbortController().signal,
        {
          betaQuery: true,
          anthropicBeta: ['client-beta'],
          anthropicVersion: '2024-10-22',
          modelHeaders: { 'x-model-only': ['configured'] },
          patchMessageDeltaUsage: true,
        },
      );
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const [url, init] = fetchSpy.mock.calls[0];
      expect(url).toBe('https://api.kimi.com/coding/v1/messages');
      const headers = new Headers(init?.headers);
      expect(headers.get('authorization')).toBe('Bearer moonshot-secret');
      expect(headers.get('x-api-key')).toBeNull();
      expect(headers.get('anthropic-version')).toBeNull();
      expect(headers.get('anthropic-beta')).toBeNull();
      expect(headers.get('x-model-only')).toBeNull();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('uses the default Moonshot Anthropic URL when the channel leaves it empty', async () => {
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(
      JSON.stringify({
        id: 'msg-moonshot',
        type: 'message',
        role: 'assistant',
        model: 'kimi-k2.6',
        content: [{ type: 'text', text: 'ok' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 1, output_tokens: 1 },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    ));
    try {
      await new ClaudeUpstreamService().forward(
        { type: 25, base_url: null, key: 'moonshot-secret', header_override: null, param_override: null },
        { model: 'kimi-k2.6', max_tokens: 32, messages: [{ role: 'user', content: 'hi' }] },
        new AbortController().signal,
        {
          betaQuery: false,
          anthropicBeta: [],
          anthropicVersion: '2023-06-01',
          modelHeaders: {},
          patchMessageDeltaUsage: true,
        },
      );
      expect(fetchSpy).toHaveBeenCalledWith(
        'https://api.moonshot.cn/anthropic/v1/messages',
        expect.objectContaining({ headers: expect.any(Headers) }),
      );
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

describe('ClaudeUpstreamService Ali adapter', () => {
  const options = {
    betaQuery: true,
    anthropicBeta: ['client-beta'],
    anthropicVersion: '2023-06-01',
    modelHeaders: {},
    patchMessageDeltaUsage: true,
  };

  it('uses the Anthropic-compatible path and reports ordinary tools plus server search usage', async () => {
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(
      JSON.stringify({
        id: 'msg-ali',
        type: 'message',
        role: 'assistant',
        model: 'qwen3-max',
        content: [
          { type: 'web_search_tool_result', content: [{ type: 'web_search_result', url: 'https://example.com' }] },
          { type: 'tool_use', id: 'toolu_1', name: 'lookup_order', input: { id: '1' } },
        ],
        stop_reason: 'tool_use',
        usage: {
          input_tokens: 10,
          output_tokens: 4,
          server_tool_use: { web_search_requests: 2 },
        },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    ));
    try {
      const result = await new ClaudeUpstreamService().forward(
        { type: CHANNEL_TYPE_ALI, base_url: 'https://dashscope.aliyuncs.com', key: 'ali-secret', header_override: null, param_override: null },
        { model: 'qwen3-max', max_tokens: 32, stream: false, messages: [{ role: 'user', content: 'hi' }] },
        new AbortController().signal,
        options,
      );
      const [url, init] = fetchSpy.mock.calls[0];
      expect(url).toBe('https://dashscope.aliyuncs.com/apps/anthropic/v1/messages');
      const headers = new Headers(init?.headers);
      expect(headers.get('authorization')).toBe('Bearer ali-secret');
      expect(headers.get('x-api-key')).toBeNull();
      expect(headers.get('anthropic-version')).toBeNull();
      expect(result.getToolCounts?.()).toEqual(new Map([
        ['lookup_order', 1],
        ['search_strategy_agent', 2],
      ]));
      expect(result.finalizeUsage('qwen3-max', 7)).toMatchObject({ promptTokens: 10, completionTokens: 4, totalTokens: 14 });
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('falls back to streamed search-result blocks when server usage omits the count', async () => {
    const events = [
      { type: 'message_start', message: { usage: { input_tokens: 6, output_tokens: 0 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_1', name: 'lookup_order', input: {} } },
      { type: 'content_block_start', index: 1, content_block: { type: 'web_search_tool_result', content: [{ url: 'https://example.com' }] } },
      { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 4 } },
      { type: 'message_stop' },
    ];
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(
      events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''),
      { status: 200, headers: { 'content-type': 'text/event-stream' } },
    ));
    try {
      const result = await new ClaudeUpstreamService().forward(
        { type: CHANNEL_TYPE_ALI, base_url: 'https://dashscope.aliyuncs.com', key: 'ali-secret', header_override: null, param_override: null },
        { model: 'qwen3-max', max_tokens: 32, stream: true, messages: [{ role: 'user', content: 'hi' }] },
        new AbortController().signal,
        options,
      );
      for await (const _chunk of result.stream ?? []) {}
      expect(result.getToolCounts?.()).toEqual(new Map([
        ['lookup_order', 1],
        ['search_strategy_agent', 1],
      ]));
      expect(result.getStreamFinished()).toBe(true);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('redacts authorization values from upstream errors', async () => {
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(
      JSON.stringify({ error: { type: 'api_error', message: 'authorization rejected: Bearer ali-secret' } }),
      { status: 401, headers: { 'content-type': 'application/json' } },
    ));
    try {
      await expect(new ClaudeUpstreamService().forward(
        { type: CHANNEL_TYPE_ALI, base_url: 'https://dashscope.aliyuncs.com', key: 'ali-secret', header_override: null, param_override: null },
        { model: 'qwen3-max', max_tokens: 32, messages: [{ role: 'user', content: 'hi' }] },
        new AbortController().signal,
        options,
      )).rejects.toThrow('authorization rejected: Bearer [REDACTED]');
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
