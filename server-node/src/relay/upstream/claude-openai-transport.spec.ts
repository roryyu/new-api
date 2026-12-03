import { CHANNEL_TYPE_ALI } from '../../common/constants';
import { unmarshal } from '../../common/json';
import { MAX_QUOTA } from '../../common/quota-math';
import { count } from '../../tokenkit/tokenizer';
import { ClaudeOpenAIUpstreamService } from './claude-openai-transport';
import { OpenAIUpstreamService } from './openai-transport';

jest.mock('@nestjs/common', () => ({
  Injectable: () => () => undefined,
  Optional: () => () => undefined,
}));

describe('ClaudeOpenAIUpstreamService', () => {
  const service = new ClaudeOpenAIUpstreamService(new OpenAIUpstreamService());
  const channel = {
    type: CHANNEL_TYPE_ALI,
    base_url: 'https://dashscope.aliyuncs.com',
    key: 'ali-secret',
    header_override: JSON.stringify({ Authorization: 'Bearer overridden', 'X-DashScope-Plugin': 'orders' }),
    param_override: null,
  };

  afterEach(() => jest.restoreAllMocks());

  it('converts a forced hosted search to Chat and returns Claude JSON with OpenAI billing usage', async () => {
    let capturedBody: Record<string, unknown> = {};
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      capturedBody = unmarshal(String(init?.body)) as Record<string, unknown>;
      return jsonResponse({
        id: 'chatcmpl-1',
        model: 'custom-chat',
        choices: [{
          finish_reason: 'tool_calls',
          message: {
            reasoning_content: 'checking',
            content: 'done',
            tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'lookup_order', arguments: '{"id":1}' } }],
          },
        }],
        usage: {
          prompt_tokens: 5,
          completion_tokens: 7,
          total_tokens: 12,
          prompt_tokens_details: { cached_tokens: 2 },
        },
      });
    });

    const result = await service.forward(channel, {
      model: 'custom-chat',
      max_tokens: 32,
      temperature: 0,
      stream: false,
      messages: [{ role: 'user', content: 'find my order' }],
      tools: [
        { name: 'lookup_order', description: 'Lookup', input_schema: { type: 'object' } },
        {
          type: 'web_search_20250305',
          name: 'web_search',
          allowed_domains: ['example.com'],
        },
      ],
      tool_choice: { type: 'tool', name: 'web_search' },
    }, 'custom-chat-thinking', new AbortController().signal, 9);

    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe('https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions');
    const headers = new Headers(init?.headers);
    // The original implementation applies the channel header override after the adaptor's auth header
    // ( DoApiRequest), so the override wins.
    expect(headers.get('authorization')).toBe('Bearer overridden');
    expect(headers.get('x-dashscope-plugin')).toBe('orders');
    expect(headers.get('x-dashscope-sse')).toBeNull();
    expect(capturedBody).toMatchObject({
      model: 'custom-chat-thinking',
      max_tokens: 32,
      temperature: 0,
      stream: false,
      enable_search: true,
      search_options: { forced_search: true, assigned_site_list: ['example.com'] },
      tools: [{ type: 'function', function: { name: 'lookup_order' } }],
    });
    expect(capturedBody).not.toHaveProperty('tool_choice');
    expect(unmarshal(result.body!.toString('utf8'))).toMatchObject({
      type: 'message',
      model: 'custom-chat',
      content: [
        { type: 'thinking', thinking: 'checking' },
        { type: 'text', text: 'done' },
        { type: 'tool_use', name: 'lookup_order', input: { id: 1 } },
      ],
      stop_reason: 'tool_use',
      usage: { input_tokens: 3, output_tokens: 7, cache_read_input_tokens: 2 },
    });
    expect(result.finalizeUsage('custom-chat', 9)).toMatchObject({
      promptTokens: 5,
      completionTokens: 7,
      totalTokens: 12,
    });
    expect(result.getToolCounts?.()).toEqual(new Map([
      ['lookup_order', 1],
      ['search_strategy_turbo', 1],
    ]));
  });

  it('saturates raw token overflows and carries the clamp into settlement', async () => {
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse({
      choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
      usage: {
        prompt_tokens: 3_000_000_000,
        completion_tokens: 4,
        total_tokens: 3_000_000_004,
        prompt_tokens_details: { cached_tokens: 4_000_000_000 },
        billing_usage: { openai_usage: { input_tokens: 5_000_000_000, output_tokens: 6 } },
      },
    }));

    const result = await service.forward(
      channel,
      { model: 'custom-chat', max_tokens: 32, messages: [{ role: 'user', content: 'hi' }] },
      'custom-chat',
      new AbortController().signal,
      8,
    );
    const usage = result.finalizeUsage('custom-chat', 8);
    expect(usage.promptTokens).toBe(MAX_QUOTA);
    expect(usage.promptTokensDetails.cachedTokens).toBe(MAX_QUOTA);
    expect(usage.billingUsage?.openaiUsage?.inputTokens).toBe(MAX_QUOTA);
    expect(result.getUsageClamp()).toMatchObject({ kind: 'overflow', op: 'OpenAIUsage.prompt_tokens' });
    expect(unmarshal(result.body!.toString('utf8'))).toMatchObject({
      usage: { input_tokens: 0, output_tokens: 4, cache_read_input_tokens: MAX_QUOTA },
    });
  });

  it('uses the original implementation non-streaming fallback without charging tool names as text', async () => {
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse({
      choices: [{
        finish_reason: 'tool_calls',
        message: {
          content: 'hello',
          reasoning_content: 'think',
          tool_calls: [{ id: 'call_1', function: { name: 'a_very_long_tool_name', arguments: '{"long":"argument"}' } }],
        },
      }],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    }));

    const result = await service.forward(
      channel,
      { model: 'custom-chat', max_tokens: 32, messages: [{ role: 'user', content: 'hi' }] },
      'custom-chat',
      new AbortController().signal,
      9,
    );
    expect(result.finalizeUsage('custom-chat', 9)).toMatchObject({
      promptTokens: 9,
      completionTokens: count('custom-chat', 'hellothink'),
      totalTokens: 9 + count('custom-chat', 'hellothink'),
    });
  });

  it('waits for a usage-only frame after a zero-usage finish frame and terminates once', async () => {
    const frames = [
      { id: 'chatcmpl-stream', model: 'custom-chat', choices: [{ delta: { role: 'assistant' } }], usage: { prompt_tokens: 4, completion_tokens: 0, total_tokens: 4 } },
      { id: 'chatcmpl-stream', model: 'custom-chat', choices: [{ delta: { content: 'hello' } }] },
      { id: 'chatcmpl-stream', model: 'custom-chat', choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } },
      { id: 'chatcmpl-stream', model: 'custom-chat', choices: [], usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 } },
    ];
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(sseResponse(frames));

    const result = await service.forward(
      channel,
      { model: 'custom-chat', max_tokens: 32, stream: true, messages: [{ role: 'user', content: 'hi' }] },
      'custom-chat',
      new AbortController().signal,
      4,
    );
    const events = parseClaudeEvents(await collect(result.stream));
    expect(events.filter((event) => event.type === 'message_start')).toHaveLength(1);
    expect(events.filter((event) => event.type === 'message_stop')).toHaveLength(1);
    expect(events.find((event) => event.type === 'message_start')).toMatchObject({
      message: { usage: { input_tokens: 4, output_tokens: 0 } },
    });
    expect(events.find((event) => event.type === 'message_delta')).toMatchObject({
      delta: { stop_reason: 'end_turn' },
      usage: { output_tokens: 2 },
    });
    expect(result.finalizeUsage('custom-chat', 4)).toMatchObject({ promptTokens: 4, completionTokens: 2, totalTokens: 6 });
    expect(result.getStreamFinished()).toBe(true);
  });

  it('finalizes an unterminated stream with text, reasoning, tool arguments and per-chunk tool fallback', async () => {
    const frames = [
      { id: 'chatcmpl-stream', model: 'custom-chat', choices: [{ delta: { content: 'hi' } }] },
      { id: 'chatcmpl-stream', model: 'custom-chat', choices: [{ delta: { reasoning_content: 'why' } }] },
      { id: 'chatcmpl-stream', model: 'custom-chat', choices: [{ delta: { tool_calls: [
        { index: 0, id: 'call_1', function: { name: 'alpha', arguments: '{' } },
        { index: 1, id: 'call_2', function: { name: 'beta', arguments: '{}' } },
      ] } }] },
      { id: 'chatcmpl-stream', model: 'custom-chat', choices: [{ delta: { tool_calls: [
        { index: 0, function: { arguments: '}' } },
      ] }, finish_reason: 'tool_calls' }] },
    ];
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(sseResponse(frames, false));

    const result = await service.forward(
      channel,
      { model: 'custom-chat', max_tokens: 32, stream: true, messages: [{ role: 'user', content: 'hi' }] },
      'custom-chat',
      new AbortController().signal,
      11,
    );
    const output = await collect(result.stream);
    const events = parseClaudeEvents(output);
    expect(events.filter((event) => event.type === 'message_stop')).toHaveLength(1);
    expect(result.finalizeUsage('custom-chat', 11)).toMatchObject({
      promptTokens: 11,
      completionTokens: count('custom-chat', 'hiwhyalpha{beta{}') + 14,
    });
    expect(result.getToolCounts?.()).toEqual(new Map([['alpha', 1], ['beta', 1]]));
    expect(result.getStreamFinished()).toBe(true);
  });

  it('returns a generic Claude error for a non-SSE stream without leaking the upstream body', async () => {
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse({ secret: 'upstream-sensitive-body' }));

    const result = await service.forward(
      channel,
      { model: 'custom-chat', max_tokens: 32, stream: true, messages: [{ role: 'user', content: 'hi' }] },
      'custom-chat',
      new AbortController().signal,
      3,
    );
    const output = await collect(result.stream);
    const events = parseClaudeEvents(output);
    expect(events).toEqual([{
      type: 'error',
      error: { type: 'api_error', message: 'Invalid upstream stream response' },
    }]);
    expect(output).not.toContain('upstream-sensitive-body');
    expect(result.getOutcome().failed).toBe(true);
  });
});

function jsonResponse(payload: unknown): Response {
  return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } });
}

function sseResponse(frames: unknown[], done = true): Response {
  const body = frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join('') + (done ? 'data: [DONE]\n\n' : '');
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

async function collect(stream: AsyncIterable<Uint8Array> | null): Promise<string> {
  let output = '';
  for await (const chunk of stream ?? []) output += Buffer.from(chunk).toString('utf8');
  return output;
}

function parseClaudeEvents(output: string): Record<string, any>[] {
  return output.split(/\r?\n\r?\n/).flatMap((event) => {
    const data = event.split(/\r?\n/).find((line) => line.startsWith('data: '));
    return data === undefined ? [] : [unmarshal(data.slice(6)) as Record<string, any>];
  });
}
