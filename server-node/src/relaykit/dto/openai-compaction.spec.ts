/**
 * Tests for `openai-compaction.ts`, port of `relaykit/dto/openai_compaction.go`.
 *
 * `relay/channel/openai/relay_responses_compact.go:19-46` is the only reader of
 * this envelope and it does two things with it: stop and forward the status when
 * `GetOpenAIError()` reports a typed error, and copy `usage.input_tokens`,
 * `output_tokens`, `total_tokens` plus `input_tokens_details.cached_tokens` and
 * `cache_write_tokens` into the `dto.Usage` that settles the request. So the
 * lenient `created_at`, the kinds of `error` that count as an error at all, and
 * which usage keys carry the billed counts are what these cases pin.
 */

import type { OpenAiError } from '../types/error';
import { cacheCreationTokensTotal, type InputTokenDetails, type Usage } from './openai-response';
import { getResponsesCompactionOpenAiError, parseOpenAIResponsesCompactionResponse } from './openai-compaction';
import { marshalUsage, usageFromJson } from './usage-merge';

/** A Responses-format usage as the provider's JSON decodes into `*dto.Usage`. */
const WIRE_USAGE: Usage = usageFromJson({
  input_tokens: 1200,
  output_tokens: 40,
  total_tokens: 1240,
  input_tokens_details: { cached_tokens: 900, cache_write_tokens: 300 },
});

function compact(body: Record<string, unknown>) {
  return parseOpenAIResponsesCompactionResponse(body);
}

describe('OpenAIResponsesCompactionResponse.created_at', () => {
  it.each([
    ['an integer', 1768488160, 1768488160],
    ['a float', 1768488160.9, 1768488160],
    ['scientific notation', 1.76848816e9, 1768488160],
    ['a numeric string', '1768488160', 1768488160],
    ['a signed string', '-5', -5],
    ['a plus-signed string', '+5', 5],
  ] as [string, unknown, number][])('reads %s through IntValue', (_name, value, want) => {
    // Go: values.go:34-55 tries int, then float64 truncated by int(f), then
    // strconv.Atoi on a string.
    expect(compact({ created_at: value }).created_at).toBe(want);
  });

  it.each([
    ['absent', undefined],
    ['null', null],
    ['true', true],
    ['an object', { seconds: 1 }],
    ['an array', [1]],
    ['not an integer', 'not-a-number'],
    ['a decimal string', '1.5'],
    ['an out-of-range string', '99999999999999999999'],
  ] as [string, unknown][])('leaves the timestamp at zero for %s instead of throwing', (_name, value) => {
    // Go: IntValue.UnmarshalJSON returns an error but encoding/json has already
    // left the int untouched, and the handler ignores created_at entirely — so
    // a body with an unreadable timestamp must still reach the client with its
    // usage billed rather than fail inside the DTO.
    expect(compact({ created_at: value }).created_at).toBe(0);
  });

  it('truncates toward zero rather than rounding', () => {
    // Go: IntValue(int(f)) at values.go:42 is C-style truncation.
    expect(compact({ created_at: -42.9 }).created_at).toBe(-42);
  });

  it('takes id and object as strings only', () => {
    // Go: plain string fields (openai_compaction.go:10-11); a number or null
    // leaves the empty string.
    const response = compact({ id: 7, object: null });
    expect(response.id).toBe('');
    expect(response.object).toBe('');
  });
});

describe('getResponsesCompactionOpenAiError', () => {
  it.each([
    ['absent', undefined],
    ['null', null],
  ] as [string, unknown][])('reports no error for an error member that is %s', (_name, value) => {
    // Go: openai_compaction.go:18-20 hands the `any` field to GetOpenAIError,
    // which returns nil for an untyped nil (openai_response.go:637-639). A JSON
    // null decodes into exactly that nil, so "error": null must not be treated
    // as a failure — relay_responses_compact.go:27 checks `oaiError.Type != ""`
    // before forwarding the status.
    expect(getResponsesCompactionOpenAiError(compact({ error: value }))).toBeNull();
  });

  it.each([
    ['zero', 0],
    ['the empty string', ''],
    ['false', false],
  ] as [string, unknown][])('still reports an error when the member is %s, because a non-nil any is never nil in Go', (_name, value) => {
    expect(getResponsesCompactionOpenAiError(compact({ error: value }))).not.toBeNull();
  });

  it('reads each member of an error object only when it fits, and copies code whatever its type', () => {
    // Go: the map[string]any case at openai_response.go:646-661 — param stays
    // empty when it is null rather than a string, and a present code is copied
    // as-is, including null.
    const response = compact({
      error: { message: 'failed to fetch URL', type: 'not_found_error', param: null, code: 'invalid_request_error' },
    });
    expect(getResponsesCompactionOpenAiError(response)).toEqual({
      message: 'failed to fetch URL',
      type: 'not_found_error',
      param: '',
      code: 'invalid_request_error',
    });
    expect(getResponsesCompactionOpenAiError(compact({ error: { message: 7, code: null } }))).toEqual({
      message: '',
      type: '',
      param: '',
      code: null,
    });
  });

  it.each([
    ['a bare string', 'quota exceeded', { message: 'quota exceeded', type: 'error', param: '', code: '' }],
    ['a number', 500, { message: '500', type: 'unknown_error', param: '', code: '' }],
    ['true', true, { message: 'true', type: 'unknown_error', param: '', code: '' }],
    ['an array', ['a', 'b'], { message: '[a b]', type: 'unknown_error', param: '', code: '' }],
  ] as [string, unknown, OpenAiError][])('reads %s as its own text', (_name, value, want) => {
    // Go: the string case (openai_response.go:662-667) types it "error", the
    // default case (lines 668-673) formats the value with %v and types it
    // "unknown_error".
    expect(getResponsesCompactionOpenAiError(compact({ error: value }))).toEqual(want);
  });
});

describe('the compaction envelope the handler bills from', () => {
  it('keeps output exactly as the provider sent it', () => {
    // Go: Output is json.RawMessage (openai_compaction.go:13) and
    // relay_responses_compact.go:30 copies the original body to the client, so
    // nothing here may reshape or drop part of it. An explicit null is raw
    // bytes, not an absent member.
    const output = [{ type: 'compaction', content: 'summary', tokens: 3 }];
    expect(compact({ id: 'cmp_1', output }).output).toEqual(output);
    expect(compact({ output: null }).output).toBeNull();
    expect(compact({}).output).toBeUndefined();
  });

  it.each([
    ['absent', undefined],
    ['null', null],
  ] as [string, unknown][])('leaves usage unset when it is %s, which Go bills as all zeros', (_name, value) => {
    // Go: Usage is *Usage (openai_compaction.go:14); relay_responses_compact.go:34
    // only copies fields when the pointer is non-nil, so the returned dto.Usage
    // stays zero and no token cost lands.
    const response = compact(value === undefined ? {} : { usage: value });
    expect(response.usage ?? null).toBeNull();
    expect(marshalUsage(usageFromJson(null)).total_tokens).toBe(0);
  });

  it('carries the Responses counts and cache details the handler copies into the settled usage', () => {
    // Go: relay_responses_compact.go:35-45 reads InputTokens, OutputTokens,
    // TotalTokens and InputTokensDetails.CachedTokens / CacheWriteTokens off
    // the decoded *dto.Usage. The envelope holds that pointer as-is, so the
    // wire keys input_tokens, output_tokens, total_tokens and
    // input_tokens_details.cached_tokens / cache_write_tokens are what a
    // compact call is billed from — nothing here may rename or drop them.
    const response = compact({ id: 'cmp_1', usage: WIRE_USAGE });
    expect(response.usage).toBe(WIRE_USAGE);
    expect(marshalUsage(WIRE_USAGE)).toEqual({
      prompt_tokens: 0,
      completion_tokens: 0,
      total_tokens: 1240,
      input_tokens: 1200,
      output_tokens: 40,
      claude_cache_creation_5_m_tokens: 0,
      claude_cache_creation_1_h_tokens: 0,
      prompt_tokens_details: { cached_tokens: 0, text_tokens: 0, audio_tokens: 0, image_tokens: 0 },
      completion_tokens_details: { text_tokens: 0, audio_tokens: 0, image_tokens: 0, reasoning_tokens: 0 },
      input_tokens_details: {
        cached_tokens: 900,
        text_tokens: 0,
        audio_tokens: 0,
        image_tokens: 0,
        cache_write_tokens: 300,
      },
    });

    const details = WIRE_USAGE.inputTokensDetails as InputTokenDetails;
    expect(details.cachedTokens).toBe(900);
    // The cache-write count is what the cache-creation price multiplies, taken
    // as the largest of the three reported forms (openai_response.go:372-376).
    expect(cacheCreationTokensTotal(details)).toBe(300);
  });
});
