import { marshalBillingUsage, newClaudeMessagesBillingUsage } from '../dto/billing-usage';
import { ClaudeUsage } from '../dto/claude';
import { usageFromJson } from '../dto/usage-merge';
import {
  ANTHROPIC_MESSAGES_TO_OPENAI_CHAT,
  CLAUDE_MESSAGES_TO_OPENAI_RESPONSES,
  ClaudeStreamConverter,
  ClaudeToChatStreamConverter,
  OPENAI_CHAT_TO_ANTHROPIC_MESSAGES,
  ResponsesToClaudeStreamConverter,
  chatRequestToClaude,
  claudeRequestToResponses,
  claudeResponseToOpenAIChat,
  claudeResponseToOpenAIResponses,
  claudeUsageFromOpenAI,
  convertClaudeRequestToOpenAIChat,
  openAIResponseToClaude,
  responsesResponseToClaude,
} from './claude-openai';

function claudeRequest(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    model: 'qwen-plus',
    max_tokens: 128,
    messages: [{ role: 'user', content: 'Weather?' }],
    ...extra,
  };
}

function parseClaudeSse(value: string): Record<string, unknown>[] {
  return value.split('\n\n').filter((frame) => frame !== '').map((frame) => {
    expect(frame).toMatch(/^event: /);
    const data = frame.split('\n').find((line) => line.startsWith('data: '));
    return JSON.parse(data!.slice('data: '.length));
  });
}

function responsesEvent(value: Record<string, unknown>): string {
  return JSON.stringify(value);
}

describe('Claude to Ali Chat conversion', () => {
  it('extracts tools before base conversion and preserves tool history and explicit zero fields', () => {
    const result = convertClaudeRequestToOpenAIChat(claudeRequest({
      temperature: 0,
      top_p: 0,
      top_k: 0,
      stream: false,
      stop_sequences: ['END'],
      system: [{ type: 'text', text: 'Be brief.' }],
      tools: [{ name: 'weather', description: 'Lookup weather', input_schema: { type: 'object' }, strict: false }],
      tool_choice: { type: 'tool', name: 'weather', disable_parallel_tool_use: true },
      messages: [
        {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'checking' },
            { type: 'text', text: 'One moment', cache_control: { type: 'ephemeral' } },
            { type: 'tool_use', id: 'call_1', name: 'weather', input: { city: 'Paris' } },
          ],
        },
        {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'call_1', content: [{ type: 'text', text: 'Sunny' }] },
            { type: 'server_tool_use', id: 'srv_1', name: 'web_search', input: {} },
            { type: 'web_search_tool_result', tool_use_id: 'srv_1', content: [] },
          ],
        },
      ],
    }), 'qwen-plus');

    expect(result.request).toMatchObject({
      model: 'qwen-plus',
      max_tokens: 128,
      temperature: 0,
      top_p: 0,
      top_k: 0,
      stream: false,
      stop: 'END',
      tool_choice: { type: 'function', function: { name: 'weather' } },
      parallel_tool_calls: false,
    });
    expect(result.request.tools).toEqual([{
      type: 'function',
      function: {
        name: 'weather',
        description: 'Lookup weather',
        parameters: { type: 'object' },
        strict: false,
      },
    }]);
    expect(result.request.messages).toEqual([
      { role: 'system', content: 'Be brief.' },
      {
        role: 'assistant',
        content: [{ type: 'text', text: 'One moment', cache_control: { type: 'ephemeral' } }],
        tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'weather', arguments: '{"city":"Paris"}' } }],
      },
      { role: 'tool', name: 'weather', tool_call_id: 'call_1', content: 'Sunny' },
    ]);
    expect(result.diagnostics).toContain('unsupported_hosted_history: OpenAI Chat Completions cannot preserve Claude hosted-tool history');
  });

  it('moves tool-result images to the following user message and stringifies unsupported content once', () => {
    const result = convertClaudeRequestToOpenAIChat(claudeRequest({
      messages: [
        {
          role: 'user',
          content: [{
            type: 'tool_result',
            tool_use_id: 'call_1',
            content: [{ type: 'image', source: { type: 'url', url: 'https://example.com/cat.png' } }],
          }],
        },
        {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'call_2', content: [{ type: 'search_result', id: 'x' }] }],
        },
      ],
    }), 'qwen-plus');

    expect(result.request.messages).toEqual([
      {
        role: 'tool', name: '', tool_call_id: 'call_1', content: '[image]',
      },
      {
        role: 'user',
        content: [{ type: 'image_url', image_url: { url: 'https://example.com/cat.png' } }],
      },
      { role: 'tool', name: '', tool_call_id: 'call_2', content: '[{"type":"search_result","id":"x"}]' },
    ]);
  });

  it('encodes hosted search and bills a forced search as one turbo call', () => {
    const result = convertClaudeRequestToOpenAIChat(claudeRequest({
      tools: [
        { name: 'weather', input_schema: { type: 'object' } },
        { type: 'web_search_20250305', name: 'web_search', allowed_domains: ['a.example'], max_uses: 2 },
      ],
      tool_choice: { type: 'tool', name: 'web_search', disable_parallel_tool_use: true },
    }), 'qwen-plus');

    expect(result.request.enable_search).toBe(true);
    expect(result.request.search_options).toEqual({ forced_search: true, assigned_site_list: ['a.example'] });
    expect(result.request.tool_choice).toBeUndefined();
    expect(result.request.parallel_tool_calls).toBe(false);
    expect(result.request.tools).toHaveLength(1);
    expect(result.inferredToolCounts.get('search_strategy_turbo')).toBe(1);
    expect(result.diagnostics).toContain('unsupported_search_limit: DashScope web search cannot preserve max_uses');
    expect(result.diagnostics).toContain('implicit_search_choice: Chat Completions expresses hosted search through web_search_options instead of tool_choice');
  });

  it('drops oversized domain filters and omits tool controls when no function reaches Chat', () => {
    const result = convertClaudeRequestToOpenAIChat(claudeRequest({
      tools: [{
        type: 'web_search_20250305',
        name: 'web_search',
        allowed_domains: Array.from({ length: 26 }, (_, index) => `d${index}.example`),
      }],
      tool_choice: { type: 'auto', disable_parallel_tool_use: true },
    }), 'qwen-plus');

    expect(result.request.search_options).toBeUndefined();
    expect(result.request.tool_choice).toBeUndefined();
    expect(result.request.parallel_tool_calls).toBeUndefined();
    expect(result.diagnostics).toContain('unsupported_domain_filter: DashScope assigned_site_list accepts at most 25 sites; the domain filter was dropped');
    expect(result.diagnostics).toContain('tool_choice_without_tools: the target request has no function tools, so tool_choice and parallel_tool_calls were omitted');
  });

  it.each([
    [{ type: 'web_search_20250305', name: 'other' }, /name must be/],
    [{ type: 'web_search_20250305', name: 'web_search', max_uses: null }, /max_uses/],
    [{ type: 'web_search_20250305', name: 'web_search', max_uses: 1.5 }, /max_uses/],
    [{ type: 'web_search_20250305', name: 'web_search', allowed_domains: ['a'], blocked_domains: ['b'] }, /mutually exclusive/],
    [{ type: 'web_search_bad', name: 'web_search' }, /invalid Claude web-search/],
  ])('rejects invalid hosted tool %#', (tool, error) => {
    expect(() => convertClaudeRequestToOpenAIChat(claudeRequest({ tools: [tool] }), 'qwen-plus')).toThrow(error);
  });

  it('does not pass through opaque tool choice and resolves Claude reasoning defaults', () => {
    const result = convertClaudeRequestToOpenAIChat(claudeRequest({
      model: 'claude-opus-5',
      thinking: { type: 'enabled', budget_tokens: -2 },
      tools: [{ name: 'weather', input_schema: { type: 'object' } }],
      tool_choice: { type: 'future_choice' },
    }), 'claude-opus-5-thinking');

    expect(result.request.reasoning_effort).toBe('high');
    expect(result.request.model).toBe('claude-opus-5-thinking');
    expect(result.request.tool_choice).toBeUndefined();
    expect(result.diagnostics).toContain('reasoning_budget_adjusted: thinking budget -2 is below -1; using the dynamic budget -1');
    expect(result.diagnostics).toContain('unsupported_tool_choice: Chat Completions cannot represent the source hosted tool choice');
  });
});

describe('Claude to OpenAI response conversion', () => {
  it.each([
    ['end_turn', 'stop'],
    ['stop_sequence', 'stop'],
    ['max_tokens', 'length'],
    ['pause_turn', 'length'],
    ['tool_use', 'tool_calls'],
    ['refusal', 'content_filter'],
    ['provider_reason', 'provider_reason'],
  ])('maps Claude finish reason %s to %s', (stopReason, finishReason) => {
    const response = claudeResponseToOpenAIChat({
      id: 'msg_1',
      model: 'claude-upstream',
      stop_reason: stopReason,
      content: [{ type: 'text', text: 'Hello' }],
    }, 'fallback', 123, { model: 'client-model' });

    expect(response).toMatchObject({
      id: 'msg_1',
      object: 'chat.completion',
      created: 123,
      model: 'client-model',
      choices: [{
        index: 0,
        message: { role: 'assistant', content: 'Hello' },
        finish_reason: finishReason,
      }],
    });
  });

  it('preserves thinking, multiple tools and rune-based citation offsets across text blocks', () => {
    const response = claudeResponseToOpenAIChat({
      id: 'msg_tools',
      stop_reason: 'tool_use',
      content: [
        { type: 'thinking', thinking: 'Think' },
        {
          type: 'text', text: '😀 café',
          citations: [{
            type: 'web_search_result_location', url: ' https://example.com/a ', title: ' A ',
            cited_text: 'café', encrypted_index: 'encrypted_a',
          }],
        },
        { type: 'tool_use', id: 'toolu_1', name: 'weather', input: { city: 'Paris' } },
        {
          type: 'text', text: ' done',
          citations: [{ type: 'web_search_result_location', url: 'https://example.com/b', cited_text: 'done' }],
        },
        { type: 'thinking', thinking: 'Again' },
        { type: 'tool_use', id: 'toolu_2', name: 'clock', input: null },
      ],
    });

    expect(response.choices).toEqual([{
      index: 0,
      message: {
        role: 'assistant',
        content: '😀 café done',
        reasoning_content: 'ThinkAgain',
        annotations: [
          {
            type: 'url_citation',
            url_citation: {
              url: 'https://example.com/a', title: 'A', cited_text: 'café',
              start_index: 2, end_index: 6, encrypted_index: 'encrypted_a',
            },
          },
          {
            type: 'url_citation',
            url_citation: {
              url: 'https://example.com/b', cited_text: 'done', start_index: 7, end_index: 11,
            },
          },
        ],
        tool_calls: [
          { id: 'toolu_1', type: 'function', function: { name: 'weather', arguments: '{"city":"Paris"}' } },
          { id: 'toolu_2', type: 'function', function: { name: 'clock', arguments: 'null' } },
        ],
      },
      finish_reason: 'tool_calls',
    }]);
  });

  it.each([
    { name: 'missing', input: undefined, expected: 'null' },
    { name: 'null', input: null, expected: 'null' },
    { name: 'object', input: { city: 'Paris' }, expected: '{"city":"Paris"}' },
    { name: 'array', input: [1, 'Paris'], expected: '[1,"Paris"]' },
    { name: 'string', input: 'Paris', expected: '"Paris"' },
    { name: 'unmarshalable', input: () => undefined, expected: '' },
  ])('serializes $name tool input without fabricating an id', ({ input, expected }) => {
    const block: Record<string, unknown> = { type: 'tool_use', name: 'weather' };
    if (input !== undefined) block.input = input;
    const response = claudeResponseToOpenAIChat({ content: [block], stop_reason: 'tool_use' });

    expect(response.choices).toEqual([{
      index: 0,
      message: {
        role: 'assistant',
        content: '',
        tool_calls: [{ type: 'function', function: { name: 'weather', arguments: expected } }],
      },
      finish_reason: 'tool_calls',
    }]);
  });

  it('expands Claude cache usage and preserves an authoritative BillingUsage sidecar', () => {
    const billingNative = new ClaudeUsage();
    billingNative.inputTokens = 41;
    billingNative.outputTokens = 12;
    billingNative.cacheReadInputTokens = 4;
    billingNative.cacheCreationInputTokens = 9;
    billingNative.cacheCreation = { ephemeral5mInputTokens: 9, ephemeral1hInputTokens: 0 };
    const response = claudeResponseToOpenAIChat({
      content: [{ type: 'text', text: 'Done' }],
      usage: {
        input_tokens: 10,
        output_tokens: 7,
        cache_read_input_tokens: 3,
        cache_creation_input_tokens: 8,
        cache_creation: { ephemeral_5m_input_tokens: 5, ephemeral_1h_input_tokens: 2 },
        billing_usage: marshalBillingUsage(newClaudeMessagesBillingUsage(billingNative)),
      },
    });

    expect(response.usage).toMatchObject({
      prompt_tokens: 21,
      completion_tokens: 7,
      total_tokens: 28,
      input_tokens: 21,
      output_tokens: 0,
      prompt_tokens_details: {
        cached_tokens: 3,
        cached_creation_tokens: 8,
        cache_write_tokens: 8,
      },
      claude_cache_creation_5_m_tokens: 6,
      claude_cache_creation_1_h_tokens: 2,
      usage_semantic: 'openai',
      usage_source: 'anthropic',
      billing_usage: {
        source: 'claude_messages',
        semantic: 'anthropic',
        claude_usage: {
          input_tokens: 41,
          output_tokens: 12,
          cache_read_input_tokens: 4,
          cache_creation_input_tokens: 9,
          cache_creation: { ephemeral_5m_input_tokens: 9 },
        },
      },
    });
  });

  it('uses flat cache TTL fields and a prompt estimate only when native usage is absent', () => {
    const response = claudeResponseToOpenAIChat({
      content: [],
      usage: {
        input_tokens: 5,
        output_tokens: 2,
        cache_creation_input_tokens: 9,
        claude_cache_creation_5_m_tokens: 4,
        claude_cache_creation_1_h_tokens: 3,
      },
    }, '', 0, { promptTokens: 99 });
    expect(response.usage).toMatchObject({
      prompt_tokens: 14,
      completion_tokens: 2,
      total_tokens: 16,
      prompt_tokens_details: { cache_write_tokens: 9 },
      claude_cache_creation_5_m_tokens: 6,
      claude_cache_creation_1_h_tokens: 3,
    });

    const fallback = claudeResponseToOpenAIChat({ content: [] }, '', 0, { promptTokens: 12 });
    expect(fallback.usage).toMatchObject({ prompt_tokens: 12, total_tokens: 0 });
    const explicitZero = claudeResponseToOpenAIChat({ content: [], usage: { input_tokens: 0 } }, '', 0, { promptTokens: 12 });
    expect(explicitZero.usage).toMatchObject({ prompt_tokens: 0, total_tokens: 0 });
  });

  it('bridges through Chat with stable Responses items, argument strings and usage sidecars', () => {
    const native = new ClaudeUsage();
    native.inputTokens = 10;
    native.outputTokens = 4;
    native.cacheReadInputTokens = 2;
    native.cacheCreationInputTokens = 3;
    native.cacheCreation = { ephemeral5mInputTokens: 2, ephemeral1hInputTokens: 1 };
    const response = claudeResponseToOpenAIResponses({
      id: 'msg_resp',
      model: 'claude-upstream',
      stop_reason: 'tool_use',
      content: [
        { type: 'thinking', thinking: 'Need weather' },
        { type: 'text', text: 'Checking' },
        { type: 'tool_use', id: 'toolu_resp', name: 'weather', input: { city: 'Paris' } },
        { type: 'tool_use', id: 'toolu_clock', name: 'clock', input: null },
      ],
      usage: {
        input_tokens: 10,
        output_tokens: 4,
        cache_read_input_tokens: 2,
        cache_creation_input_tokens: 3,
        cache_creation: { ephemeral_5m_input_tokens: 2, ephemeral_1h_input_tokens: 1 },
        billing_usage: marshalBillingUsage(newClaudeMessagesBillingUsage(native)),
      },
    }, 'fallback', 456, { model: 'client-model' });

    expect(response).toMatchObject({
      id: 'msg_resp',
      object: 'response',
      created_at: 456,
      status: 'completed',
      model: 'client-model',
    });
    expect(response.output).toEqual([
      {
        type: 'reasoning', id: 'msg_resp_reasoning_0', status: 'completed',
        summary: [{ type: 'summary_text', text: 'Need weather' }],
      },
      {
        type: 'message', id: 'msg_resp_msg_0', status: 'completed', role: 'assistant',
        content: [{ type: 'output_text', text: 'Checking', annotations: [] }],
      },
      {
        type: 'function_call', id: 'toolu_resp', call_id: 'toolu_resp', status: 'completed',
        name: 'weather', arguments: '{"city":"Paris"}',
      },
      {
        type: 'function_call', id: 'toolu_clock', call_id: 'toolu_clock', status: 'completed',
        name: 'clock', arguments: 'null',
      },
    ]);
    expect(response.usage).toMatchObject({
      input_tokens: 15,
      output_tokens: 4,
      total_tokens: 19,
      input_tokens_details: {
        cached_tokens: 2,
        cached_creation_tokens: 3,
        cache_write_tokens: 3,
      },
      claude_cache_creation_5_m_tokens: 2,
      claude_cache_creation_1_h_tokens: 1,
      usage_semantic: 'openai',
      usage_source: 'anthropic',
      billing_usage: {
        source: 'claude_messages',
        semantic: 'anthropic',
        claude_usage: { input_tokens: 10, output_tokens: 4 },
      },
    });
  });

  it('preserves refusal semantics through the Responses bridge', () => {
    const response = claudeResponseToOpenAIResponses({
      content: [{ type: 'text', text: 'Cannot comply' }],
      stop_reason: 'refusal',
    });

    expect(response).toMatchObject({
      status: 'incomplete',
      incomplete_details: { reason: 'content_filter' },
      output: [{
        type: 'message', status: 'incomplete',
        content: [{ type: 'output_text', text: 'Cannot comply' }],
      }],
    });
  });
});

describe('OpenAI to Claude response conversion', () => {
  it('converts choices, citations and cache usage without double encoding tool arguments', () => {
    const usage = usageFromJson({
      prompt_tokens: 100,
      completion_tokens: 20,
      prompt_tokens_details: { cached_tokens: 30, cached_creation_tokens: 10 },
      claude_cache_creation_1_h_tokens: 4,
    });
    const response = openAIResponseToClaude({
      id: 'chatcmpl_1',
      model: 'qwen-plus',
      choices: [{
        finish_reason: 'tool_calls',
        message: {
          reasoning_content: 'Thinking',
          content: 'Weather is sunny.',
          annotations: [{
            type: 'url_citation',
            url_citation: { url: ' https://example.com ', title: ' Weather ', start_index: 0, end_index: 7 },
          }],
          tool_calls: [{ id: 'call_1', function: { name: 'weather', arguments: '{"city":"Paris"}' } }],
        },
      }],
    }, usage);

    expect(response.stop_reason).toBe('tool_use');
    expect(response.content).toEqual([
      { type: 'thinking', thinking: 'Thinking' },
      {
        type: 'text',
        text: 'Weather is sunny.',
        citations: [{
          type: 'web_search_result_location',
          url: 'https://example.com',
          title: 'Weather',
          cited_text: 'Weather',
        }],
      },
      { type: 'tool_use', id: 'call_1', name: 'weather', input: { city: 'Paris' } },
    ]);
    expect(response.usage).toMatchObject({
      input_tokens: 60,
      output_tokens: 20,
      cache_read_input_tokens: 30,
      cache_creation_input_tokens: 10,
      cache_creation: { ephemeral_5m_input_tokens: 6, ephemeral_1h_input_tokens: 4 },
    });
  });

  it('preserves a non-zero Anthropic sidecar without aliasing it', () => {
    const native = new ClaudeUsage();
    native.inputTokens = 11;
    native.outputTokens = 7;
    const usage = usageFromJson({
      prompt_tokens: 999,
      completion_tokens: 999,
      billing_usage: marshalBillingUsage(newClaudeMessagesBillingUsage(native)),
    });
    const converted = claudeUsageFromOpenAI(usage)!;

    expect(converted.inputTokens).toBe(11);
    expect(converted.outputTokens).toBe(7);
    expect(converted.billingUsage?.claudeUsage).not.toBe(native);
    converted.inputTokens = 1;
    expect(native.inputTokens).toBe(11);
  });

  it('starts once on empty chunks, keeps real first-frame usage and ends with message_stop', () => {
    const converter = new ClaudeStreamConverter(123);
    const startEvents = converter.write({ id: 'chatcmpl_1', model: 'qwen-plus', choices: [] });
    expect(startEvents).toHaveLength(1);
    expect(startEvents[0]).toMatchObject({
      type: 'message_start',
      message: {
        id: 'chatcmpl_1', type: 'message', role: 'assistant', model: 'qwen-plus', content: [],
        usage: {
          input_tokens: 123, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0,
          claude_cache_creation_5_m_tokens: 0, claude_cache_creation_1_h_tokens: 0,
        },
      },
    });

    const events = converter.write({
      id: 'chatcmpl_1',
      model: 'qwen-plus',
      choices: [{ delta: { content: 'Hi' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 2 },
    });
    expect(events.filter((event) => event.type === 'message_start')).toHaveLength(0);
    expect(events.map((event) => event.type)).toEqual([
      'content_block_start', 'content_block_delta', 'content_block_stop', 'message_delta', 'message_stop',
    ]);
    expect(events.at(-2)).toMatchObject({ delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 10, output_tokens: 2 } });
    expect(converter.finish()).toEqual([]);
  });

  it('waits for a usage-only chunk after finish_reason', () => {
    const converter = new ClaudeStreamConverter(50);
    converter.write({ id: 'chatcmpl_1', model: 'qwen-plus', choices: [{ delta: { content: 'Hi' }, finish_reason: 'stop' }] });
    const events = converter.write({ choices: [], usage: { prompt_tokens: 9, completion_tokens: 3 } });

    expect(events.map((event) => event.type)).toEqual(['content_block_stop', 'message_delta', 'message_stop']);
    expect(events[1]).toMatchObject({ usage: { input_tokens: 9, output_tokens: 3 } });
  });

  it('assembles fragmented parallel tool calls and counts actual tool names', () => {
    const converter = new ClaudeStreamConverter(50);
    converter.write({
      id: 'chatcmpl_1', model: 'qwen-plus',
      choices: [{ delta: { tool_calls: [
        { index: 0, id: 'call_1', function: { name: 'weather', arguments: '{"city":' } },
        { index: 1, function: { name: 'clock', arguments: '{' } },
      ] } }],
    });
    const events = [
      ...converter.write({
        choices: [{ delta: { tool_calls: [
          { index: 0, function: { arguments: '"Paris"}' } },
          { index: 1, id: 'call_2', function: { arguments: '"zone":"UTC"}' } },
        ] }, finish_reason: 'tool_calls' }],
        usage: { prompt_tokens: 10, completion_tokens: 8 },
      }),
      ...converter.finish(),
    ];

    expect(events.some((event) => event.type === 'content_block_start' && event.index === 1 &&
      (event.content_block as Record<string, unknown>).id === 'call_2')).toBe(true);
    expect(events.filter((event) => event.type === 'content_block_stop').map((event) => event.index)).toEqual([0, 1]);
    expect(events.at(-1)?.type).toBe('message_stop');
    expect(converter.getToolCounts()).toEqual(new Map([['weather', 1], ['clock', 1]]));
  });

  it('keeps Claude block indexes dense and accepts a usage-only choice tail', () => {
    const converter = new ClaudeStreamConverter(50);
    const events = [
      ...converter.write({
        id: 'chatcmpl_1', model: 'claude-sonnet-4-5',
        choices: [{ delta: { reasoning_content: 'Think' } }],
      }),
      ...converter.write({
        choices: [{ delta: { content: 'Checking' } }],
      }),
      ...converter.write({
        choices: [{ delta: { tool_calls: [
          { index: 4, id: 'call_1', function: { name: 'weather', arguments: '{"city":' } },
          { index: 9, function: { name: 'clock', arguments: '{' } },
        ] }, finish_reason: 'tool_calls' }],
      }),
      ...converter.write({
        choices: [{ delta: {}, finish_reason: null }],
        usage: { prompt_tokens: 10, completion_tokens: 8 },
      }),
      ...converter.finish(),
    ];

    expect(events.filter((event) => event.type === 'content_block_start' &&
      (event.content_block as Record<string, unknown>).type === 'tool_use').map((event) => event.index)).toEqual([2, 3]);
    expect(events.filter((event) => event.type === 'content_block_stop').map((event) => event.index)).toEqual([0, 1, 2, 3]);
    expect(events.filter((event) => event.type === 'message_delta')).toHaveLength(1);
    expect(events.filter((event) => event.type === 'message_stop')).toHaveLength(1);
    expect(events.at(-2)).toMatchObject({ usage: { input_tokens: 10, output_tokens: 8 } });
  });

  it('maps sparse Claude tool block indexes to dense Chat tool indexes', () => {
    const converter = new ClaudeToChatStreamConverter();
    converter.write({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
    converter.write({ type: 'content_block_start', index: 1, content_block: { type: 'thinking', thinking: '' } });
    expect(converter.write({
      type: 'content_block_start', index: 2,
      content_block: { type: 'server_tool_use', id: 'srv_1', name: 'web_search', input: {} },
    })).toEqual([]);

    const first = converter.write({
      type: 'content_block_start', index: 7,
      content_block: { type: 'tool_use', id: 'call_1', name: 'weather', input: {} },
    });
    const firstDelta = converter.write({
      type: 'content_block_delta', index: 7, delta: { type: 'input_json_delta', partial_json: '{"city":"Paris"}' },
    });
    const second = converter.write({
      type: 'content_block_start', index: 9,
      content_block: { type: 'tool_use', id: 'call_2', name: 'clock', input: {} },
    });
    const secondDelta = converter.write({
      type: 'content_block_delta', index: 9, delta: { type: 'input_json_delta', partial_json: '{"zone":"UTC"}' },
    });
    const terminal = converter.write({
      type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { input_tokens: 1, output_tokens: 2 },
    });

    expect(first[0].choices).toMatchObject([{ delta: { tool_calls: [{ index: 0, id: 'call_1' }] } }]);
    expect(firstDelta[0].choices).toMatchObject([{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"city":"Paris"}' } }] } }]);
    expect(second[0].choices).toMatchObject([{ delta: { tool_calls: [{ index: 1, id: 'call_2' }] } }]);
    expect(secondDelta[0].choices).toMatchObject([{ delta: { tool_calls: [{ index: 1, function: { arguments: '{"zone":"UTC"}' } }] } }]);
    expect(terminal[0].choices).toMatchObject([{ finish_reason: 'tool_calls' }]);
    expect(converter.finish()).toEqual([]);
  });
});

describe('Advanced Custom request conversion', () => {
  it('exports the registered converter identifiers', () => {
    expect(ANTHROPIC_MESSAGES_TO_OPENAI_CHAT).toBe('anthropic_messages_to_openai_chat_completions');
    expect(OPENAI_CHAT_TO_ANTHROPIC_MESSAGES).toBe('openai_chat_completions_to_anthropic_messages');
    expect(CLAUDE_MESSAGES_TO_OPENAI_RESPONSES).toBe('claude_messages_to_openai_responses');
  });

  it('converts Chat requests to Claude with tool history, inline media and aligned limits', () => {
    const result = chatRequestToClaude({
      model: 'claude-sonnet-4-5',
      max_completion_tokens: 512,
      max_tokens: 999,
      temperature: 0,
      top_p: 1,
      stream: true,
      tools: [{
        type: 'function',
        function: { name: 'weather', parameters: { type: 'object', properties: { city: { type: 'string' } } } },
      }],
      tool_choice: { type: 'function', function: { name: 'weather' } },
      parallel_tool_calls: false,
      messages: [
        { role: 'developer', content: 'Be brief' },
        { role: 'system', content: 'Cite sources' },
        {
          role: 'assistant', content: '',
          tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'weather', arguments: '{"city":"Paris"}' } }],
        },
        { role: 'tool', tool_call_id: 'call_1', content: 'Sunny' },
        {
          role: 'tool', tool_call_id: 'call_2',
          content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,aW1hZ2U=' } }],
        },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Continue' },
            { type: 'file', file: { filename: 'note.txt', file_data: 'data:text/plain;base64,SGVsbG8=' } },
          ],
        },
      ],
    }, 'claude-sonnet-4-5');

    expect(result).toMatchObject({
      model: 'claude-sonnet-4-5',
      max_tokens: 512,
      temperature: 0,
      top_p: 1,
      stream: true,
      tools: [{ name: 'weather', input_schema: { type: 'object', properties: { city: { type: 'string' } } } }],
      tool_choice: { type: 'tool', name: 'weather', disable_parallel_tool_use: true },
      system: [{ type: 'text', text: 'Be brief Cite sources' }],
    });
    expect(result.thinking).toBeUndefined();
    expect(result.messages).toEqual([
      { role: 'user', content: [{ type: 'text', text: '...' }] },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: '...' },
          { type: 'tool_use', id: 'call_1', name: 'weather', input: { city: 'Paris' } },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'call_1', content: 'Sunny' },
          {
            type: 'tool_result', tool_use_id: 'call_2',
            content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aW1hZ2U=' } }],
          },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Continue' },
          { type: 'document', source: { type: 'text', media_type: 'text/plain', data: 'Hello' } },
        ],
      },
    ]);
  });

  it('renders Chat reasoning through Claude thinking and constrains sampling', () => {
    const result = chatRequestToClaude({
      model: 'claude-sonnet-4-5',
      max_tokens: 4096,
      reasoning_effort: 'high',
      temperature: 0.5,
      top_k: 10,
      messages: [{ role: 'user', content: 'Think first' }],
    }, 'claude-sonnet-4-5');

    expect(result.thinking).toEqual({ type: 'enabled', budget_tokens: 3276 });
    expect(result.temperature).toBeUndefined();
    expect(result.top_k).toBeUndefined();
    expect(result.max_tokens).toBe(4096);
  });

  it('pivots Claude requests to Responses without fabricating hosted tools', () => {
    const result = claudeRequestToResponses(claudeRequest({
      model: 'claude-opus-4-5',
      max_tokens: undefined,
      max_tokens_to_sample: 2048,
      stream: false,
      system: [{ type: 'text', text: 'First' }, { type: 'text', text: 'Second' }],
      metadata: { ticket: 'weather' },
      service_tier: 'priority',
      thinking: { type: 'enabled', budget_tokens: 1024, display: 'omitted' },
      output_config: { effort: 'high' },
      tools: [
        { name: 'weather', description: 'Lookup', input_schema: { type: 'object' }, strict: false },
        { type: 'web_search_20250305', name: 'web_search', max_uses: 2 },
      ],
      tool_choice: { type: 'tool', name: 'weather', disable_parallel_tool_use: true },
      messages: [
        {
          role: 'assistant',
          content: [
            { type: 'text', text: 'Checking' },
            { type: 'tool_use', id: 'call_1', name: 'weather', input: { city: 'Paris' } },
          ],
        },
        {
          role: 'user',
          content: [{
            type: 'tool_result', tool_use_id: 'call_1',
            content: [
              { type: 'text', text: 'Sunny' },
              { type: 'image', source: { type: 'url', url: 'https://example.com/sun.png' } },
            ],
          }],
        },
      ],
    }), 'claude-opus-4-5-thinking');

    expect(result).toMatchObject({
      model: 'claude-opus-4-5-thinking',
      max_output_tokens: 2048,
      stream: false,
      instructions: 'FirstSecond',
      metadata: { ticket: 'weather' },
      service_tier: 'priority',
      reasoning: { effort: 'high' },
      tools: [{
        type: 'function', name: 'weather', description: 'Lookup', parameters: { type: 'object' }, strict: false,
      }],
      tool_choice: { type: 'function', name: 'weather' },
      parallel_tool_calls: false,
      input: [
        { role: 'assistant', content: [{ type: 'output_text', text: 'Checking' }] },
        { type: 'function_call', call_id: 'call_1', name: 'weather', arguments: '{"city":"Paris"}' },
        {
          type: 'function_call_output', call_id: 'call_1',
          output: [
            { type: 'input_text', text: 'Sunny' },
            { type: 'input_image', image_url: 'https://example.com/sun.png', detail: 'auto' },
          ],
        },
      ],
    });
    expect(result.enable_search).toBeUndefined();
    expect(result.reasoning).toEqual({ effort: 'high' });
  });
});

describe('OpenAI Responses to Claude conversion', () => {
  it('converts ordered output, citations, invalid arguments and Responses billing usage', () => {
    const response = responsesResponseToClaude({
      id: '',
      model: 'gpt-5',
      status: 'incomplete',
      incomplete_details: { reason: 'content_filter' },
      output: [
        {
          type: 'reasoning', id: 'rs_1',
          content: [{ type: 'reasoning_text', text: 'Think' }],
          summary: [{ type: 'summary_text', text: 'Ignored summary' }],
        },
        {
          type: 'message', role: 'assistant', id: 'msg_1',
          content: [
            {
              type: 'output_text', text: 'Hello',
              annotations: [{
                type: 'url_citation',
                url_citation: { url: 'https://example.com', title: 'Example', start_index: 0, end_index: 5 },
              }],
            },
            { type: 'output_text', text: ' world' },
          ],
        },
        { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'weather', arguments: '{"city":"Paris"}' },
        { type: 'custom_tool_call', id: 'fc_2', call_id: 'call_2', name: 'custom', arguments: '{bad' },
        { type: 'web_search_call', id: 'ws_1' },
      ],
      usage: {
        input_tokens: 100,
        output_tokens: 20,
        total_tokens: 120,
        input_tokens_details: { cached_tokens: 30, cached_creation_tokens: 10 },
        output_tokens_details: { reasoning_tokens: 5 },
        claude_cache_creation_1_h_tokens: 4,
      },
    }, 'resp_fallback');

    expect(response.id).toBe('resp_fallback');
    expect(response.stop_reason).toBe('refusal');
    expect(response.content).toEqual([
      { type: 'thinking', thinking: 'Think' },
      {
        type: 'text', text: 'Hello',
        citations: [{
          type: 'web_search_result_location', url: 'https://example.com', title: 'Example', cited_text: 'Hello',
        }],
      },
      { type: 'text', text: ' world' },
      { type: 'tool_use', id: 'call_1', name: 'weather', input: { city: 'Paris' } },
      { type: 'tool_use', id: 'call_2', name: 'custom', input: { input: '{bad' } },
    ]);
    expect(response.usage).toMatchObject({
      input_tokens: 60,
      output_tokens: 20,
      cache_read_input_tokens: 30,
      cache_creation_input_tokens: 10,
      cache_creation: { ephemeral_5m_input_tokens: 6, ephemeral_1h_input_tokens: 4 },
      billing_usage: {
        source: 'oai_responses',
        semantic: 'openai',
        openai_usage: { input_tokens: 100, output_tokens: 20 },
      },
    });
  });

  it('merges Responses tool deltas and completed snapshots once before a single terminal sequence', () => {
    const converter = new ResponsesToClaudeStreamConverter(77);
    const tool = {
      type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'weather', arguments: '{"city":"Paris"}',
    };
    const message = {
      type: 'message', id: 'msg_1', role: 'assistant',
      content: [{ type: 'output_text', text: 'Done' }],
    };
    const events: Record<string, unknown>[] = [];
    const convert = (value: Record<string, unknown>) => events.push(...parseClaudeSse(converter.convert(responsesEvent(value))));

    convert({
      type: 'response.created',
      response: {
        id: 'resp_1', model: 'gpt-5',
        usage: { input_tokens: 100, output_tokens: 0, input_tokens_details: { cached_tokens: 20 } },
      },
    });
    convert({ type: 'response.output_item.added', output_index: 5, item: { ...tool, arguments: '' } });
    convert({ type: 'response.function_call_arguments.delta', output_index: 5, item_id: 'fc_1', delta: '{"city":' });
    convert({ type: 'response.function_call_arguments.delta', item_id: 'fc_1', delta: '"Paris"}' });
    convert({ type: 'response.output_text.delta', output_index: 6, item_id: 'msg_1', content_index: 0, delta: 'Do' });
    convert({ type: 'response.function_call_arguments.done', output_index: 5, arguments: '{"city":"Paris"}' });
    convert({ type: 'response.output_item.done', output_index: 5, item: tool });
    convert({
      type: 'response.completed',
      response: {
        id: 'resp_1', model: 'gpt-5', status: 'completed', output: [tool, message],
        usage: {
          input_tokens: 100, output_tokens: 12, total_tokens: 112,
          input_tokens_details: { cached_tokens: 20, cached_creation_tokens: 10 },
          claude_cache_creation_1_h_tokens: 4,
        },
      },
    });

    expect(events[0]).toMatchObject({
      type: 'message_start',
      message: {
        id: 'resp_1', model: 'gpt-5',
        usage: { input_tokens: 80, cache_read_input_tokens: 20, billing_usage: { source: 'oai_responses' } },
      },
    });
    expect(events.filter((event) => event.type === 'content_block_start').map((event) => event.index)).toEqual([0, 1]);
    expect(events.filter((event) => event.type === 'content_block_delta' && event.index === 0)
      .map((event) => (event.delta as Record<string, unknown>).partial_json).join('')).toBe('{"city":"Paris"}');
    expect(events.filter((event) => event.type === 'content_block_delta' && event.index === 1)
      .map((event) => (event.delta as Record<string, unknown>).text).join('')).toBe('Done');
    expect(events.filter((event) => event.type === 'content_block_stop').map((event) => event.index)).toEqual([0, 1]);
    expect(events.filter((event) => event.type === 'message_delta')).toHaveLength(1);
    expect(events.filter((event) => event.type === 'message_stop')).toHaveLength(1);
    expect(events.at(-2)).toMatchObject({
      delta: { stop_reason: 'tool_use' },
      usage: {
        input_tokens: 70,
        output_tokens: 12,
        cache_read_input_tokens: 20,
        cache_creation_input_tokens: 10,
        cache_creation: { ephemeral_5m_input_tokens: 6, ephemeral_1h_input_tokens: 4 },
        billing_usage: { source: 'oai_responses', openai_usage: { input_tokens: 100, output_tokens: 12 } },
      },
    });
    expect(events.at(-1)?.type).toBe('message_stop');
    expect(converter.convert(responsesEvent({ type: 'response.completed', response: { output: [] } }))).toBe('');
    expect(converter.finish()).toBe('');
  });

  it('finalizes an unfinished Responses stream at EOF exactly once', () => {
    const converter = new ResponsesToClaudeStreamConverter(42);
    const events = parseClaudeSse(converter.convert(responsesEvent({
      type: 'response.output_text.delta', output_index: 3, item_id: 'msg_1', delta: 'Hello',
    })));
    const finalEvents = parseClaudeSse(converter.finish());

    expect(events[0]).toMatchObject({ type: 'message_start', message: { usage: { input_tokens: 42 } } });
    expect(events.filter((event) => event.type === 'content_block_start').map((event) => event.index)).toEqual([0]);
    expect(finalEvents.map((event) => event.type)).toEqual(['content_block_stop', 'message_delta', 'message_stop']);
    expect(finalEvents[1]).toMatchObject({ delta: { stop_reason: 'end_turn' } });
    expect(converter.finish()).toBe('');
  });
});
