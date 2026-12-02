import assert from 'node:assert/strict';
import { unmarshal } from '../../common/json';
import { chatRequestToClaude } from './claude-openai';
import {
  claudeResponseToGemini,
  claudeToChatStreamConverter,
  claudeToGeminiStreamConverter,
  claudeRequestToGemini,
  geminiRequestToClaude,
  geminiResponseToClaude,
  geminiToClaudeStreamConverter,
  responsesRequestToClaude,
} from './claude-cross-protocol';

function events(value: string): Record<string, unknown>[] {
  return value.split(/(?:\r?\n\r?\n|\r\r)/)
    .filter((frame) => frame !== '' && !frame.includes('data: [DONE]'))
    .map((frame) => {
    const data = frame.split(/\r?\n|\r/).find((line) => line.startsWith('data: '));
    assert(data !== undefined, 'SSE frame must contain data');
    const payload = data.slice('data: '.length);
    const parsed: unknown = unmarshal(payload);
    assert(typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed));
    return parsed as Record<string, unknown>;
  });
}

function claudeStream(id: string): string[] {
  return [
    `event: message_start\ndata: ${JSON.stringify({
      type: 'message_start',
      message: {
        id, type: 'message', role: 'assistant', model: 'claude-sonnet-4', content: [],
        usage: { input_tokens: 11, output_tokens: 0 },
      },
    })}`,
    `event: content_block_start\ndata: ${JSON.stringify({
      type: 'content_block_start', index: 0,
      content_block: { type: 'tool_use', id: 'call_1', name: 'weather', input: {} },
    })}`,
    `event: content_block_delta\ndata: ${JSON.stringify({
      type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"city":"Paris"}' },
    })}`,
    `event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}`,
    `event: message_delta\ndata: ${JSON.stringify({
      type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 7 },
    })}`,
    `event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}`,
  ];
}

describe('Claude cross-protocol conversion', () => {
  it('converts Responses directly to Claude with tools, media, custom calls and trailing-history rules', async () => {
    const converted = await responsesRequestToClaude({
      model: 'claude-sonnet-4',
      max_output_tokens: 256,
      temperature: 0,
      top_p: 0,
      stream: false,
      instructions: 'Be concise.',
      tools: [{ type: 'function', name: 'weather', description: 'Lookup', parameters: { properties: { city: { type: 'string' } } } }],
      tool_choice: { type: 'function', name: 'weather' },
      parallel_tool_calls: false,
      input: [
        { role: 'user', content: [{ type: 'input_image', image_url: 'data:image/png;base64,aGVsbG8=' }] },
        { type: 'function_call', call_id: 'call_1', name: 'weather', arguments: '{"city":"Paris"}' },
        { type: 'custom_tool_call', call_id: 'call_2', namespace: 'custom', name: 'echo', input: 'raw' },
        {
          type: 'function_call_output', call_id: 'call_1',
          output: [
            { type: 'output_text', text: 'Sunny' },
            { type: 'input_file', file_data: 'data:application/pdf;base64,JVBERg==' },
          ],
        },
        { role: 'assistant', content: [{ type: 'output_text', text: 'Old prefill' }] },
      ],
    });

    assert.deepEqual(converted.system, [{ type: 'text', text: 'Be concise.' }]);
    assert.equal(converted.temperature, 0);
    assert.equal(converted.top_p, 0);
    assert.equal(converted.stream, undefined);
    assert.equal(converted.max_tokens, 256);
    assert.deepEqual(converted.tool_choice, { type: 'tool', name: 'weather', disable_parallel_tool_use: true });
    assert.deepEqual(converted.tools, [{
      name: 'weather', description: 'Lookup',
      input_schema: { type: 'object', properties: { city: { type: 'string' } } },
    }]);
    assert.deepEqual(converted.messages, [
      { role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aGVsbG8=' } }] },
      { role: 'assistant', content: [
        { type: 'tool_use', id: 'call_1', name: 'weather', input: { city: 'Paris' } },
        { type: 'tool_use', id: 'call_2', name: 'custom__echo', input: { input: 'raw' } },
      ] },
      { role: 'user', content: [{
        type: 'tool_result', tool_use_id: 'call_1', content: [
          { type: 'text', text: 'Sunny' },
          { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERg==' } },
        ],
      }] },
    ]);
  });

  it('rejects stateful Responses fields and missing max tokens', async () => {
    await assert.rejects(responsesRequestToClaude({
      model: 'claude-sonnet-4', max_output_tokens: 10, input: 'Hi', previous_response_id: 'resp_1',
    }), /stateful fields/);
    await assert.rejects(responsesRequestToClaude({
      model: 'claude-sonnet-4', input: 'Hi',
    }), /max_tokens is required/);
  });

  it('uses host default max tokens after reasoning adaptation for every client-to-Claude request bridge', async () => {
    assert.equal(chatRequestToClaude({ model: 'claude-sonnet-4', messages: [] }, 'claude-sonnet-4', 4321).max_tokens, 4321);
    assert.equal(chatRequestToClaude({ model: 'claude-sonnet-4', max_tokens: 17, messages: [] }, 'claude-sonnet-4', 4321).max_tokens, 17);
    assert.equal((await responsesRequestToClaude({
      model: 'claude-sonnet-4', input: 'Hi',
    }, { defaultMaxTokens: 4321 })).max_tokens, 4321);
    assert.equal(geminiRequestToClaude({
      contents: [{ role: 'user', parts: [{ text: 'Hi' }] }],
    }, 'claude-sonnet-4', 4321).max_tokens, 4321);
    assert.equal(geminiRequestToClaude({
      contents: [{ role: 'user', parts: [{ text: 'Hi' }] }],
    }, 'claude-sonnet-4', 4321, true).stream, true);
    assert.throws(() => chatRequestToClaude({ model: 'claude-sonnet-4', messages: [] }, 'claude-sonnet-4'), /max_tokens is required/);
  });

  it('accepts JSON text documents and rejects malformed media without disclosing its source', async () => {
    const converted = await responsesRequestToClaude({
      model: 'claude-sonnet-4', max_output_tokens: 32,
      input: [{ role: 'user', content: [{
        type: 'input_file', file_data: 'data:application/json;base64,eyJvayI6dHJ1ZX0=',
      }] }],
    });
    assert.deepEqual(converted.messages, [{ role: 'user', content: [{
      type: 'document', source: { type: 'text', media_type: 'text/plain', data: '{"ok":true}' },
    }] }]);
    for (const fileData of [
      'data:application/json;base64,not-base64!',
      'data:application/json;base64,/w==',
      'data:application/pdf;base64,not-base64!',
    ]) {
      await assert.rejects(responsesRequestToClaude({
        model: 'claude-sonnet-4', max_output_tokens: 32,
        input: [{ role: 'user', content: [{ type: 'input_file', file_data: fileData }] }],
      }), (error: unknown) => {
        assert(error instanceof Error);
        assert.equal(error.message, 'get file data failed');
        return true;
      });
    }
    await assert.rejects(responsesRequestToClaude({
      model: 'claude-sonnet-4', max_output_tokens: 32,
      input: [{ role: 'user', content: [{
        type: 'input_file', file_url: 'https://user:secret@example.com/private.pdf',
      }] }],
    }), (error: unknown) => {
      assert(error instanceof Error);
      assert(!error.message.includes('secret'));
      assert(!error.message.includes('example.com'));
      return true;
    });
  });

  it('round-trips Claude and Gemini requests through Chat without leaking internal DTO field names', () => {
    const claude = {
      model: 'gemini-2.5-pro', max_tokens: 128,
      system: [{ type: 'text', text: 'Be brief.' }],
      tools: [{ name: 'weather', input_schema: { type: 'object', properties: {} } }],
      messages: [
        { role: 'assistant', content: [{ type: 'tool_use', id: 'call_1', name: 'weather', input: { city: 'Paris' } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_1', content: 'Sunny' }] },
      ],
    };
    const gemini = claudeRequestToGemini(claude, claude.model);
    assert.deepEqual(gemini.systemInstruction, { parts: [{ text: 'Be brief.' }] });
    assert.deepEqual(gemini.contents, [
      { role: 'model', parts: [{ functionCall: { id: 'call_1', name: 'weather', args: { city: 'Paris' } } }] },
      { role: 'user', parts: [{ functionResponse: {
        id: 'call_1', name: 'weather', response: { content: 'Sunny' },
      } }] },
    ]);
    const roundTrip = geminiRequestToClaude(gemini, 'claude-sonnet-4');
    assert.equal(roundTrip.max_tokens, 128);
    assert.deepEqual(roundTrip.tools, [{ name: 'weather', input_schema: { type: 'object', properties: {} } }]);
    assert.deepEqual(roundTrip.messages, [
      { role: 'user', content: [{ type: 'text', text: '...' }] },
      { role: 'assistant', content: [
        { type: 'text', text: '...' },
        { type: 'tool_use', id: 'call_1', name: 'weather', input: { city: 'Paris' } },
      ] },
      { role: 'user', content: [{
        type: 'tool_result', tool_use_id: 'call_1', content: '{"content":"Sunny"}',
      }] },
    ]);
  });

  it('preserves usage and tool shapes in both nonstream response bridges', () => {
    const claude = {
      id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-sonnet-4', stop_reason: 'tool_use',
      content: [{ type: 'tool_use', id: 'call_1', name: 'weather', input: { city: 'Paris' } }],
      usage: { input_tokens: 10, output_tokens: 4, cache_read_input_tokens: 3 },
    };
    const gemini = claudeResponseToGemini(claude, { model: 'gemini-2.5-pro' }) as {
      candidates: { content: { parts: { functionCall: { name: string; args: unknown } }[] } }[];
      usageMetadata: { promptTokenCount: number; candidatesTokenCount: number; cachedContentTokenCount: number };
    };
    assert.deepEqual(gemini.candidates[0].content.parts[0].functionCall, { id: 'call_1', name: 'weather', args: { city: 'Paris' } });
    assert.equal(gemini.usageMetadata.promptTokenCount, 13);
    assert.equal(gemini.usageMetadata.candidatesTokenCount, 4);
    assert.equal(gemini.usageMetadata.cachedContentTokenCount, 3);

    const back = geminiResponseToClaude(gemini as unknown as Record<string, unknown>, { model: 'claude-sonnet-4' });
    assert.deepEqual(back.content, claude.content);
    const backUsage = back.usage as Record<string, unknown>;
    assert.equal(backUsage.input_tokens, 10);
    assert.equal(backUsage.output_tokens, 4);
    assert.equal(backUsage.cache_read_input_tokens, 3);
    assert.equal(backUsage.cache_creation_input_tokens, 0);
    assert.deepEqual((backUsage.billing_usage as Record<string, unknown>).claude_usage, {
      input_tokens: 10, output_tokens: 4, cache_read_input_tokens: 3, cache_creation_input_tokens: 0,
      claude_cache_creation_5_m_tokens: 0, claude_cache_creation_1_h_tokens: 0,
    });
  });

  it('emits the OpenAI done marker only for direct Claude to Chat streams', () => {
    const direct = claudeToChatStreamConverter();
    const output = claudeStream('msg_1').map((frame) => direct.convert(`${frame}\n\n`)).join('') + direct.finish();
    assert(output.endsWith('data: [DONE]\n\n'));
    assert.equal(direct.finish(), '');
    assert(events(output).some((frame) => frame.object === 'chat.completion.chunk'));
  });

  it('finalizes chained Claude to Gemini tool streams at EOF exactly once', () => {
    const converter = claudeToGeminiStreamConverter('gemini-2.5-pro');
    const output = claudeStream('msg_1').map((frame) => converter.convert(`${frame}\n\n`)).join('') + converter.finish();
    const converted = events(output);
    const calls = converted.flatMap((frame) => {
      const candidates = frame.candidates as { content: { parts: { functionCall?: { name: string; args: unknown } }[] } }[] | undefined;
      return candidates?.flatMap((candidate) => candidate.content.parts.flatMap((part) => part.functionCall === undefined ? [] : [part.functionCall])) ?? [];
    });
    assert.deepEqual(calls, [{ id: 'call_1', name: 'weather', args: { city: 'Paris' } }]);
    assert.equal(converter.finish(), '');
  });

  it('consumes trailing Gemini usage before finalizing the Claude stream', () => {
    const converter = geminiToClaudeStreamConverter('claude-sonnet-4', 21);
    const frames = [
      { candidates: [{ content: { role: 'model', parts: [{ text: 'Hi' }] }, finishReason: 'STOP' }] },
      { usageMetadata: { promptTokenCount: 21, candidatesTokenCount: 2, totalTokenCount: 23 } },
    ];
    const output = frames.map((frame) => converter.convert(`data: ${JSON.stringify(frame)}\n\n`)).join('') + converter.finish();
    const converted = events(output);
    assert.deepEqual(converted.filter((frame) => frame.type === 'message_stop'), [{ type: 'message_stop' }]);
    const terminal = converted.find((frame) => frame.type === 'message_delta');
    const usage = terminal?.usage as Record<string, unknown>;
    assert.equal(usage.input_tokens, 21);
    assert.equal(usage.output_tokens, 2);
    assert.equal(usage.cache_read_input_tokens, 0);
    assert.equal(usage.cache_creation_input_tokens, 0);
    assert.deepEqual((usage.billing_usage as Record<string, unknown>).gemini_usage_metadata, {
      promptTokenCount: 21, candidatesTokenCount: 2, totalTokenCount: 23,
      cachedContentTokenCount: 0, thoughtsTokenCount: 0, toolUsePromptTokenCount: 0,
      promptTokensDetails: [], candidatesTokensDetails: [], toolUsePromptTokensDetails: [],
    });
  });
});
