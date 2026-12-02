/**
 * `relaykit/dto/openai_response.go` — the response DTO behaviour against Go.
 *
 * `token_count_meta_test.go` is not transcribed here: every case in it exercises
 * a request type (`GeneralOpenAIRequest`, `OpenAIResponsesRequest`,
 * `ClaudeRequest`, `GeminiChatRequest`, `EmbeddingRequest`), and no declaration
 * in `openai_response.go` has a `GetTokenCountMeta`. The cache-count cases come
 * from `usage_merge_test.go` and `billing_usage_test.go`, whose assertions are
 * about the methods ported below rather than their JSON decode.
 */

import { formatGoValue } from '../kit/go-format';
import type { OpenAiError } from '../types/error';
import {
  asOpenAiError,
  BuildInCallFunctionCall,
  BuildInCallToolUse,
  BuildInCallWebSearchCall,
  BuildInCallFileSearchCall,
  BuildInToolFileSearch,
  BuildInToolGoogleSearch,
  BuildInToolImageGeneration,
  BuildInToolWebSearch,
  BuildInToolWebSearchPreview,
  cacheCreationTokensTotal,
  cacheWrite12hTokens,
  clearToolCalls,
  cloneInputTokenDetails,
  copyChatStreamResponse,
  getDeltaContentString,
  getDeltaReasoningContent,
  getFirstToolCall,
  getOpenAiError,
  getResponsesResponseOpenAiError,
  getSimpleResponseOpenAiError,
  getSystemFingerprint,
  hasCachedTokens,
  hasCacheWriteTokens,
  isChatStreamFinished,
  isChatStreamToolCall,
  marshalResponsesOutput,
  normalizeResponsesWebSearchAction,
  responsesArgumentsString,
  responsesOutputArgumentsString,
  ResponsesOutputTypeImageGenerationCall,
  ResponsesOutputTypeItemAdded,
  ResponsesOutputTypeItemDone,
  setDeltaContentString,
  setDeltaReasoningContent,
  setSystemFingerprint,
  setToolCallIndex,
  type ChatCompletionsStreamResponse,
  type ChatCompletionsStreamResponseChoiceDelta,
  type InputTokenDetails,
  type OpenAIResponsesResponse,
  type ResponsesOutput,
  type SimpleResponse,
  type ToolCallResponse,
} from './openai-response';

/** Go's zero value for `dto.InputTokenDetails`. */
const emptyInputDetails: InputTokenDetails = {
  cachedTokens: 0,
  cachedCreationTokens: 0,
  cacheWriteTokens: 0,
  textTokens: 0,
  audioTokens: 0,
  imageTokens: 0,
  cacheCreationInputTokens: 0,
};

function inputDetails(overrides: Partial<InputTokenDetails>): InputTokenDetails {
  return { ...emptyInputDetails, ...overrides };
}

function delta(overrides: Partial<ChatCompletionsStreamResponseChoiceDelta>): ChatCompletionsStreamResponseChoiceDelta {
  return { role: '', ...overrides };
}

/** A chunk with one choice whose delta carries the given tool calls. */
function streamWithToolCalls(toolCalls: ToolCallResponse[]): ChatCompletionsStreamResponse {
  return {
    id: 'c',
    object: 'chat.completion.chunk',
    created: 0,
    model: '',
    choices: [{ index: 0, delta: delta({ toolCalls }), finishReason: undefined }],
  };
}

function toolCall(overrides: Partial<ToolCallResponse>): ToolCallResponse {
  return { id: '', type: 'function', function: { description: '', name: '', arguments: '' }, ...overrides };
}

function output(overrides: Partial<ResponsesOutput>): ResponsesOutput {
  return {
    type: '',
    id: '',
    status: '',
    role: '',
    content: [],
    quality: '',
    size: '',
    result: '',
    callId: '',
    name: '',
    namespace: '',
    containerId: '',
    serverLabel: '',
    approvalRequestId: '',
    ...overrides,
  };
}

describe('protocol constants', () => {
  it('carry the exact wire values', () => {
    expect(ResponsesOutputTypeImageGenerationCall).toBe('image_generation_call');
    expect(ResponsesOutputTypeItemAdded).toBe('response.output_item.added');
    expect(ResponsesOutputTypeItemDone).toBe('response.output_item.done');
    expect(BuildInToolWebSearchPreview).toBe('web_search_preview');
    expect(BuildInToolWebSearch).toBe('web_search');
    expect(BuildInToolFileSearch).toBe('file_search');
    expect(BuildInToolGoogleSearch).toBe('google_search');
    expect(BuildInToolImageGeneration).toBe('image_generation');
    expect(BuildInCallWebSearchCall).toBe('web_search_call');
    expect(BuildInCallFileSearchCall).toBe('file_search_call');
    expect(BuildInCallFunctionCall).toBe('function_call');
    expect(BuildInCallToolUse).toBe('tool_use');
  });
});

describe('delta content accessors', () => {
  // openai_response.go:105-110 — a nil Content answers "".
  it.each([
    { name: 'absent', content: undefined, expected: '' },
    { name: 'explicit null', content: null, expected: '' },
    { name: 'empty string', content: '', expected: '' },
    { name: 'text', content: 'hello', expected: 'hello' },
  ])('GetContentString returns $expected for $name', ({ content, expected }) => {
    expect(getDeltaContentString(delta({ content }))).toBe(expected);
  });

  it('SetContentString stores the value so an empty string stays present', () => {
    const part = delta({});
    setDeltaContentString(part, '');
    expect(part.content).toBe('');
  });

  // openai_response.go:112-120 — reasoning_content wins over reasoning.
  it.each([
    { name: 'both absent', reasoningContent: undefined, reasoning: undefined, expected: '' },
    { name: 'both null', reasoningContent: null, reasoning: null, expected: '' },
    { name: 'reasoning_content only', reasoningContent: 'a', reasoning: undefined, expected: 'a' },
    { name: 'reasoning only', reasoningContent: undefined, reasoning: 'b', expected: 'b' },
    { name: 'both set prefers reasoning_content', reasoningContent: 'a', reasoning: 'b', expected: 'a' },
    { name: 'empty reasoning_content still wins', reasoningContent: '', reasoning: 'b', expected: '' },
    {
      name: 'null reasoning_content falls through',
      reasoningContent: null,
      reasoning: 'b',
      expected: 'b',
    },
  ])('GetReasoningContent returns $expected for $name', ({ reasoningContent, reasoning, expected }) => {
    expect(getDeltaReasoningContent(delta({ reasoningContent, reasoning }))).toBe(expected);
  });

  it('SetReasoningContent leaves reasoning untouched (openai_response.go:122-125)', () => {
    const part = delta({ reasoning: 'old' });
    setDeltaReasoningContent(part, 'new');
    expect(part.reasoningContent).toBe('new');
    expect(part.reasoning).toBe('old');
  });
});

describe('ToolCallResponse.SetIndex', () => {
  it('stores the index, including zero', () => {
    const call = toolCall({ id: 'c1', function: { description: '', name: 'f', arguments: '{}' } });
    expect(call.index).toBeUndefined();
    setToolCallIndex(call, 0);
    expect(call.index).toBe(0);
  });
});

describe('ChatCompletionsStreamResponse predicates', () => {
  // openai_response.go:157-162.
  it.each([
    { name: 'no choices', choices: [], expected: false },
    { name: 'absent finish reason', choices: [{ finishReason: undefined }], expected: false },
    { name: 'null finish reason', choices: [{ finishReason: null }], expected: false },
    { name: 'empty finish reason', choices: [{ finishReason: '' }], expected: false },
    { name: 'stop', choices: [{ finishReason: 'stop' }], expected: true },
  ])('IsFinished is $expected when $name', ({ choices, expected }) => {
    const response: ChatCompletionsStreamResponse = {
      id: '',
      object: '',
      created: 0,
      model: '',
      choices: choices.map((item) => ({
        index: 0,
        delta: delta({}),
        finishReason: item.finishReason as string | null | undefined,
      })),
    };
    expect(isChatStreamFinished(response)).toBe(expected);
  });

  // openai_response.go:164-169 — only the first choice is looked at.
  it.each([
    { name: 'no choices', first: undefined, second: [toolCall({})], expected: false },
    { name: 'empty tool calls', first: [], second: undefined, expected: false },
    { name: 'first choice has a call', first: [toolCall({})], second: undefined, expected: true },
    { name: 'only the second choice has calls', first: [], second: [toolCall({})], expected: false },
  ])('IsToolCall is $expected when $name', ({ first, second, expected }) => {
    const response: ChatCompletionsStreamResponse = {
      id: '',
      object: '',
      created: 0,
      model: '',
      choices: [
        { index: 0, delta: delta({ toolCalls: first }), finishReason: undefined },
        { index: 1, delta: delta({ toolCalls: second }), finishReason: undefined },
      ],
    };
    expect(isChatStreamToolCall(response)).toBe(expected);
  });

  it('GetFirstToolCall answers the first call or null', () => {
    const first = toolCall({ id: 'a', function: { description: '', name: 'a', arguments: '' } });
    expect(getFirstToolCall(streamWithToolCalls([first, toolCall({ id: 'b' })]))).toBe(first);
    expect(getFirstToolCall(streamWithToolCalls([]))).toBeNull();
    const empty: ChatCompletionsStreamResponse = {
      id: '',
      object: '',
      created: 0,
      model: '',
      choices: [],
    };
    expect(getFirstToolCall(empty)).toBeNull();
  });

  // openai_response.go:178-189 — id, type and function name reset on every choice.
  it('ClearToolCalls blanks identity fields and keeps arguments and index', () => {
    const response = streamWithToolCalls([
      toolCall({ index: 0, id: 'c1', function: { description: 'd', name: 'read', arguments: '{"p":1}' } }),
      toolCall({ index: 1, id: 'c2', type: null, function: { description: '', name: 'write', arguments: '' } }),
    ]);
    clearToolCalls(response);
    expect(response.choices[0].delta.toolCalls).toEqual([
      { index: 0, id: '', type: null, function: { description: 'd', name: '', arguments: '{"p":1}' } },
      { index: 1, id: '', type: null, function: { description: '', name: '', arguments: '' } },
    ]);
  });

  it('ClearToolCalls does nothing without a tool call (openai_response.go:179-181)', () => {
    const response: ChatCompletionsStreamResponse = {
      id: '',
      object: '',
      created: 0,
      model: '',
      choices: [{ index: 0, delta: delta({ toolCalls: [] }), finishReason: undefined }],
    };
    clearToolCalls(response);
    expect(response.choices[0].delta.toolCalls).toEqual([]);
  });

  // openai_response.go:191-203 — a new slice that shares each choice.
  it('Copy shares the choices and resets only the top-level fields', () => {
    const original: ChatCompletionsStreamResponse = {
      id: 'chatcmpl-1',
      object: 'chat.completion.chunk',
      created: 1700,
      model: 'gpt-4o',
      systemFingerprint: 'fp',
      choices: [{ index: 0, delta: delta({ content: 'hi' }), finishReason: undefined }],
      usage: null,
    };
    const copy = copyChatStreamResponse(original);
    expect(copy).toEqual(original);
    expect(copy.choices).not.toBe(original.choices);
    expect(copy.choices[0]).toBe(original.choices[0]);
    expect(copy.usage).toBe(null);

    copy.choices[0].delta.content = 'bye';
    expect(original.choices[0].delta.content).toBe('bye');
  });

  it.each([
    { name: 'absent', fingerprint: undefined, expected: '' },
    { name: 'null', fingerprint: null, expected: '' },
    { name: 'empty', fingerprint: '', expected: '' },
    { name: 'set', fingerprint: 'fp', expected: 'fp' },
  ])('GetSystemFingerprint returns $expected when $name', ({ fingerprint, expected }) => {
    const response: ChatCompletionsStreamResponse = {
      id: '',
      object: '',
      created: 0,
      model: '',
      systemFingerprint: fingerprint,
      choices: [],
    };
    expect(getSystemFingerprint(response)).toBe(expected);
  });

  it('SetSystemFingerprint stores an empty string as present', () => {
    const response: ChatCompletionsStreamResponse = { id: '', object: '', created: 0, model: '', choices: [] };
    setSystemFingerprint(response, '');
    expect(response.systemFingerprint).toBe('');
    expect(getSystemFingerprint(response)).toBe('');
  });
});

describe('cache token totals', () => {
  // usage_merge_test.go:300-335 plus the negative clamp of openai_response.go:338-344.
  it.each([
    { name: 'all zero', details: inputDetails({}), expected: 0 },
    { name: 'cache write only', details: inputDetails({ cacheWriteTokens: 250 }), expected: 250 },
    { name: 'cached creation only', details: inputDetails({ cachedCreationTokens: 300 }), expected: 300 },
    {
      name: 'creation input beats cached creation',
      details: inputDetails({ cachedCreationTokens: 300, cacheCreationInputTokens: 400 }),
      expected: 400,
    },
    {
      name: 'negative scalar ignored beside cache write',
      details: inputDetails({ cacheWriteTokens: 80, cacheCreationInputTokens: -1 }),
      expected: 80,
    },
    { name: 'only negative scalar', details: inputDetails({ cacheCreationInputTokens: -5 }), expected: 0 },
    {
      name: 'largest of three wins',
      details: inputDetails({ cacheWriteTokens: 10, cachedCreationTokens: 90, cacheCreationInputTokens: 50 }),
      expected: 90,
    },
  ])('CacheCreationTokensTotal is $expected for $name', ({ details, expected }) => {
    expect(cacheCreationTokensTotal(details)).toBe(expected);
  });

  // billing_usage_test.go:105-107 — the split never bills past the write total.
  it.each([
    { name: 'no split reported', details: inputDetails({ cacheWriteTokens: 7000 }), expected: 0 },
    {
      name: 'split inside the total',
      details: inputDetails({
        cacheWriteTokens: 7000,
        cacheWriteTokensDetails: { ttl30mTokens: 3000, ttl12hTokens: 4000 },
      }),
      expected: 4000,
    },
    {
      name: 'split above the total is capped',
      details: inputDetails({ cacheWriteTokens: 7000, cacheWriteTokensDetails: { ttl30mTokens: 0, ttl12hTokens: 9000 } }),
      expected: 7000,
    },
    {
      name: 'negative split clamps to zero',
      details: inputDetails({ cacheWriteTokens: 7000, cacheWriteTokensDetails: { ttl30mTokens: 0, ttl12hTokens: -1 } }),
      expected: 0,
    },
    {
      name: 'bounded by the larger creation total, not cache write alone',
      details: inputDetails({
        cacheWriteTokens: 100,
        cacheCreationInputTokens: 500,
        cacheWriteTokensDetails: { ttl30mTokens: 0, ttl12hTokens: 300 },
      }),
      expected: 300,
    },
  ])('CacheWrite12hTokens is $expected for $name', ({ details, expected }) => {
    expect(cacheWrite12hTokens(details)).toBe(expected);
  });
});

describe('details presence and cloning', () => {
  // openai_response.go:289-291.
  it.each([
    { name: 'nil', details: null, expected: false },
    { name: 'both zero', details: { ttl30mTokens: 0, ttl12hTokens: 0 }, expected: false },
    { name: '30m set', details: { ttl30mTokens: 5, ttl12hTokens: 0 }, expected: true },
    { name: '12h set', details: { ttl30mTokens: 0, ttl12hTokens: 5 }, expected: true },
    { name: 'negative counts', details: { ttl30mTokens: -1, ttl12hTokens: 0 }, expected: true },
  ])('HasTokens for cache writes is $expected when $name', ({ details, expected }) => {
    expect(hasCacheWriteTokens(details)).toBe(expected);
  });

  // openai_response.go:301-304 — a reported zero is not a token count.
  it.each([
    { name: 'nil', details: null, expected: false },
    { name: 'all absent', details: {}, expected: false },
    { name: 'all explicitly zero', details: { textTokens: 0, imageTokens: 0, audioTokens: 0 }, expected: false },
    { name: 'text reported', details: { textTokens: 1 }, expected: true },
    { name: 'image reported', details: { imageTokens: 1 }, expected: true },
    { name: 'audio reported', details: { audioTokens: 1 }, expected: true },
    { name: 'null member is unreported', details: { textTokens: null, imageTokens: 4 }, expected: true },
  ])('HasTokens for cached tokens is $expected when $name', ({ details, expected }) => {
    expect(hasCachedTokens(details)).toBe(expected);
  });

  // openai_response.go:307-329 — the nested details become separate objects.
  it('Clone detaches the nested details but keeps scalars', () => {
    const original = inputDetails({
      cachedTokens: 1200,
      cachedTokensDetails: { textTokens: 100, imageTokens: 0 },
      cacheWriteTokensDetails: { ttl30mTokens: 3000, ttl12hTokens: 4000 },
    });
    const cloned = cloneInputTokenDetails(original);
    expect(cloned).toEqual(original);
    expect(cloned).not.toBe(original);
    expect(cloned.cachedTokensDetails).not.toBe(original.cachedTokensDetails);
    expect(cloned.cacheWriteTokensDetails).not.toBe(original.cacheWriteTokensDetails);

    original.cacheWriteTokensDetails!.ttl12hTokens = 99;
    expect(cloned.cacheWriteTokensDetails!.ttl12hTokens).toBe(4000);
  });

  it('Clone keeps an absent detail absent and a null detail null', () => {
    const absent = cloneInputTokenDetails(inputDetails({}));
    expect(absent.cachedTokensDetails).toBeUndefined();
    expect(absent.cacheWriteTokensDetails).toBeUndefined();

    const nulls = cloneInputTokenDetails(inputDetails({ cachedTokensDetails: null, cacheWriteTokensDetails: null }));
    expect(nulls.cachedTokensDetails).toBeNull();
    expect(nulls.cacheWriteTokensDetails).toBeNull();
  });
});

describe('ResponsesOutput marshalling', () => {
  // openai_response.go:433-446.
  it('custom_tool_call sends only its schema, with input defaulted to ""', () => {
    expect(
      marshalResponsesOutput(
        output({
          type: 'custom_tool_call',
          id: 'ct_1',
          status: 'completed',
          callId: 'c2',
          name: 'apply_patch',
          namespace: 'ns',
          input: '"*** Begin Patch"',
          // Fields that must not leak.
          role: 'assistant',
          arguments: '{"a":1}',
          code: 'x',
        }),
      ),
    ).toEqual({
      type: 'custom_tool_call',
      id: 'ct_1',
      status: 'completed',
      call_id: 'c2',
      name: 'apply_patch',
      namespace: 'ns',
      input: '"*** Begin Patch"',
    });

    expect(marshalResponsesOutput(output({ type: 'custom_tool_call', name: 'patch' })).input).toBe('');
  });

  it('custom_tool_call omits the optional members Go tags omitempty', () => {
    expect(marshalResponsesOutput(output({ type: 'custom_tool_call', callId: 'c', name: 'n' }))).toEqual({
      type: 'custom_tool_call',
      call_id: 'c',
      name: 'n',
      input: '',
    });
  });

  // openai_response.go:447-453.
  it('web_search_call keeps only id, status and action', () => {
    expect(
      marshalResponsesOutput(
        output({ type: 'web_search_call', id: 'ws_1', status: 'completed', action: { type: 'search', query: 'q' }, name: 'leak' }),
      ),
    ).toEqual({
      type: 'web_search_call',
      id: 'ws_1',
      status: 'completed',
      action: { type: 'search', query: 'q' },
    });
    expect(marshalResponsesOutput(output({ type: 'web_search_call', id: 'ws_1' }))).toEqual({
      type: 'web_search_call',
      id: 'ws_1',
    });
  });

  // openai_response.go:454-475 — arguments has no omitempty, so nil becomes null.
  it('mcp_call sends arguments always and the rest only when set', () => {
    expect(
      marshalResponsesOutput(
        output({
          type: 'mcp_call',
          id: 'mc_1',
          name: 'lookup',
          serverLabel: 'srv',
          status: 'completed',
          output: '"ok"',
          itemError: { message: 'boom' },
          approvalRequestId: 'apr_1',
        }),
      ),
    ).toEqual({
      type: 'mcp_call',
      id: 'mc_1',
      name: 'lookup',
      server_label: 'srv',
      arguments: null,
      status: 'completed',
      output: '"ok"',
      error: { message: 'boom' },
      approval_request_id: 'apr_1',
    });

    expect(marshalResponsesOutput(output({ type: 'mcp_call', id: 'mc_1' }))).toEqual({
      type: 'mcp_call',
      id: 'mc_1',
      name: '',
      server_label: '',
      arguments: null,
    });
  });

  // openai_response.go:476-485 — summary is required on a reasoning item.
  it('reasoning keeps every field and forces summary to be present', () => {
    const bare = output({ type: 'reasoning', id: 'rs_1' });
    expect(marshalResponsesOutput(bare).summary).toEqual([]);

    const withSummary = output({ type: 'reasoning', id: 'rs_1', summary: [{ type: 'summary_text', text: 'because' }] });
    expect(marshalResponsesOutput(withSummary).summary).toEqual([{ type: 'summary_text', text: 'because' }]);
    expect(marshalResponsesOutput(withSummary).id).toBe('rs_1');
    expect(marshalResponsesOutput(withSummary).type).toBe('reasoning');
  });

  it('an unknown type keeps the whole item, renamed error included', () => {
    const item = output({ type: 'function_call', id: 'fc_1', name: 'read', arguments: '{"p":1}', itemError: null });
    const body = marshalResponsesOutput(item);
    expect(body.type).toBe('function_call');
    expect(body.id).toBe('fc_1');
    expect(body.name).toBe('read');
    expect(body.arguments).toBe('{"p":1}');
    // Go has no bytes for a `null` error member, so the key is absent here; the
    // field table emits the tag's value only when the raw message was non-empty.
    expect('error' in body).toBe(false);
    expect('itemError' in body).toBe(false);

    const errored = marshalResponsesOutput(output({ type: 'function_call', itemError: { message: 'boom' } }));
    expect(errored.error).toEqual({ message: 'boom' });

    // The alias branch keeps the non-omitempty fields and drops the empty
    // optional ones; the field table owns that final per-tag decision.
    const image = marshalResponsesOutput(output({ type: 'image_generation_call' }));
    expect(image.type).toBe('image_generation_call');
    expect(image.id).toBe('');
    expect(image.content).toEqual([]);
    expect('arguments' in image).toBe(false);
    expect('error' in image).toBe(false);
  });
});

describe('NormalizeResponsesWebSearchAction', () => {
  // openai_response.go:517-519 — a missing discriminator is inferred.
  it.each([
    { name: 'query only', raw: { query: 'cats' }, expected: { type: 'search', query: 'cats' } },
    { name: 'queries only', raw: { queries: ['a', 'b'] }, expected: { type: 'search', queries: ['a', 'b'] } },
    {
      name: 'explicit search keeps sources',
      raw: { type: 'search', query: ' q ', sources: [{ url: 'u' }] },
      expected: { type: 'search', query: 'q', sources: [{ url: 'u' }] },
    },
    {
      name: 'blank type and whitespace query still infer search',
      raw: { type: '  ', query: '  hi  ' },
      expected: { type: 'search', query: 'hi' },
    },
    {
      name: 'queries are trimmed',
      raw: { type: 'search', queries: [' a ', ' b '] },
      expected: { type: 'search', queries: ['a', 'b'] },
    },
  ])('canonicalizes $name', ({ raw, expected }) => {
    expect(normalizeResponsesWebSearchAction(raw)).toEqual(expected);
  });

  // openai_response.go:536-552.
  it.each([
    { name: 'open_page', raw: { type: 'open_page', url: ' https://e.com ' }, expected: { type: 'open_page', url: 'https://e.com' } },
    { name: 'find is rewritten to find_in_page', raw: { type: 'find', url: 'u', pattern: 'p' }, expected: { type: 'find_in_page', url: 'u', pattern: 'p' } },
    { name: 'find_in_page keeps its type', raw: { type: 'find_in_page', url: 'u', pattern: 'p' }, expected: { type: 'find_in_page', url: 'u', pattern: 'p' } },
  ])('accepts $name', ({ raw, expected }) => {
    expect(normalizeResponsesWebSearchAction(raw)).toEqual(expected);
  });

  it.each([
    { name: 'search without a query', raw: { type: 'search' }, message: 'Responses web-search action search requires query or queries' },
    { name: 'empty sources kind', raw: { type: 'search', query: 'q', sources: 'nope' }, message: 'Responses web-search action sources must be an array' },
    { name: 'open_page without url', raw: { type: 'open_page' }, message: 'Responses web-search action open_page requires url' },
    { name: 'find without pattern', raw: { type: 'find', url: 'u' }, message: 'Responses web-search action find requires url and pattern' },
    { name: 'find_in_page without url', raw: { type: 'find_in_page', pattern: 'p' }, message: 'Responses web-search action find_in_page requires url and pattern' },
    { name: 'unknown type', raw: { type: 'other' }, message: 'unsupported Responses web-search action type other' },
    { name: 'nothing at all', raw: {}, message: 'unsupported Responses web-search action type ' },
    { name: 'empty query list', raw: { queries: [] }, message: 'unsupported Responses web-search action type ' },
  ])('rejects $name like Go', ({ raw, message }) => {
    expect(() => normalizeResponsesWebSearchAction(raw)).toThrow(message);
  });

  it('rejects an empty entry in queries (openai_response.go:513-515)', () => {
    expect(() => normalizeResponsesWebSearchAction({ queries: ['a', '  '] })).toThrow(
      'Responses web-search action queries[1] must not be empty',
    );
  });

  it('accepts sources that is null or absent (openai_response.go:527)', () => {
    expect(normalizeResponsesWebSearchAction({ query: 'q', sources: null })).toEqual({ type: 'search', query: 'q' });
    expect(normalizeResponsesWebSearchAction({ query: 'q', sources: [] })).toEqual({
      type: 'search',
      query: 'q',
      sources: [],
    });
  });

  it('fails when queries is not a list of strings, as Go cannot unmarshal it', () => {
    expect(() => normalizeResponsesWebSearchAction({ query: 'q', queries: 'one' })).toThrow(
      'json: cannot unmarshal string into Go value of type []string',
    );
    expect(() => normalizeResponsesWebSearchAction({ queries: [1] })).toThrow(
      'json: cannot unmarshal number into Go value of type string',
    );
  });
});

describe('arguments string readers', () => {
  // openai_response.go:564-574 over kitutil.JsonRawMessageToString.
  it.each([
    { name: 'absent', args: undefined, expected: '' },
    { name: 'null', args: null, expected: '' },
    { name: 'object', args: { path: 'main.go' }, expected: '{"path":"main.go"}' },
    { name: 'number', args: 42, expected: '42' },
    { name: 'array', args: [1, 2], expected: '[1,2]' },
  ])('ResponsesArgumentsString returns $expected for $name', ({ args, expected }) => {
    expect(responsesArgumentsString(args)).toBe(expected);
  });

  it('a string argument value is taken as its content, not its JSON text', () => {
    expect(responsesArgumentsString('{"raw":true}')).toBe('{"raw":true}');
    expect(responsesArgumentsString('plain')).toBe('plain');
  });

  it('ResponsesOutput.ArgumentsString answers "" for a nil item', () => {
    expect(responsesOutputArgumentsString(null)).toBe('');
    expect(responsesOutputArgumentsString(undefined)).toBe('');
    expect(responsesOutputArgumentsString(output({ arguments: { a: 1 } }))).toBe('{"a":1}');
  });
});

describe('GetOpenAIError', () => {
  // openai_response.go:636-639.
  it.each([
    { name: 'undefined', value: undefined },
    { name: 'null', value: null },
  ])('returns nil for $value', ({ value }) => {
    expect(getOpenAiError(value)).toBeNull();
  });

  it('takes a concrete OpenAI error value as itself', () => {
    const err: OpenAiError = { message: 'upstream', type: 'rate_limit', param: 'p', code: 429, metadata: { a: 1 } };
    expect(getOpenAiError(asOpenAiError(err))).toEqual(err);
  });

  it('copies the four members of a decoded map and ignores wrong types', () => {
    // openai_response.go:646-661 — each member is asserted separately.
    expect(getOpenAiError({ type: 'invalid_request_error', message: 'bad', param: 'n', code: 'x' })).toEqual({
      type: 'invalid_request_error',
      message: 'bad',
      param: 'n',
      code: 'x',
    });
    expect(getOpenAiError({ message: 7, type: true })).toEqual({ type: '', message: '', param: '', code: null });
    expect(getOpenAiError({ code: null })).toEqual({ type: '', message: '', param: '', code: null });
    expect(getOpenAiError({ code: { inner: 1 } })).toEqual({ type: '', message: '', param: '', code: { inner: 1 } });
  });

  it('turns a bare string into an error of type error (openai_response.go:662-667)', () => {
    expect(getOpenAiError('quota exceeded')).toEqual({ type: 'error', message: 'quota exceeded', param: '', code: '' });
  });

  it.each([
    { name: 'number', value: 500, message: '500' },
    { name: 'boolean', value: true, message: 'true' },
    { name: 'array', value: ['a', { b: 1 }], message: '[a map[b:1]]' },
  ])('falls back to unknown_error for a $value', ({ value, message }) => {
    // openai_response.go:668-673 — the `%v` text of the value.
    expect(getOpenAiError(value)).toEqual({ type: 'unknown_error', message, param: '', code: '' });
    expect(formatGoValue(value)).toBe(message);
  });

  it('reads the error member through the response accessors', () => {
    const simple = { promptTokens: 0, error: 'no key' } as SimpleResponse;
    expect(getSimpleResponseOpenAiError(simple)).toEqual({ type: 'error', message: 'no key', param: '', code: '' });

    const responses = { error: { type: 'server_error', message: 'oops' } } as unknown as OpenAIResponsesResponse;
    expect(getResponsesResponseOpenAiError(responses)).toEqual({
      type: 'server_error',
      message: 'oops',
      param: '',
      code: null,
    });

    expect(getResponsesResponseOpenAiError({} as OpenAIResponsesResponse)).toBeNull();
  });
});
