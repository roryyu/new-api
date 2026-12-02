/**
 * Tests for `openai-responses-compaction-request.ts`, port of
 * `relaykit/dto/openai_responses_compaction_request.go`.
 *
 * The money path is `GetTokenCountMeta` (lines 29-40): only `instructions` then
 * `input` become prompt text, appended only when their raw bytes are non-empty
 * and joined with `\n`. A JSON string keeps its quotes because Go reads the raw
 * bytes, not the decoded string. The estimate — and the pre-consume built from
 * it — covers a member the client sent as `null` but nothing else. The Codex-parity
 * members (`tools`, `reasoning`, `text`) are parsed for client compatibility and
 * intentionally not forwarded upstream by `relay/responses_handler.go:21-35`, so
 * what this port must get right is which values land on the DTO.
 */

import {
  OpenAIResponsesCompactionRequest,
  marshalOpenAIResponsesCompactionRequest,
  parseOpenAIResponsesCompactionRequest,
} from './openai-responses-compaction-request';

function compactFromJson(json: string): OpenAIResponsesCompactionRequest {
  return parseOpenAIResponsesCompactionRequest(JSON.parse(json));
}

/** The upstream body of the documented subset `relay/responses_handler.go:26-35` copies over. */
function forwardedWire(request: OpenAIResponsesCompactionRequest): Record<string, unknown> {
  return marshalOpenAIResponsesCompactionRequest(request);
}

describe('OpenAIResponsesCompactionRequest.getTokenCountMeta', () => {
  it.each([
    [
      'both members',
      `{"instructions":"Be brief.","input":[{"type":"message","content":"show main.go"}]}`,
      '"Be brief."\n[{"type":"message","content":"show main.go"}]',
    ],
    [
      'only instructions',
      `{"instructions":"Be brief."}`,
      '"Be brief."',
    ],
    [
      'only input',
      `{"input":"summarize this"}`,
      '"summarize this"',
    ],
    [
      'neither member',
      `{"model":"gpt-5.1-codex-mini"}`,
      '',
    ],
    [
      'instructions before an empty array input, whose bytes still count',
      `{"instructions":"Be brief.","input":[]}`,
      '"Be brief."\n[]',
    ],
  ] as [string, string, string][])('joins %s in Go order with a newline', (_name, json, want) => {
    // Go: parts = append(parts, string(Instructions)) then string(Input), and
    // strings.Join(parts, "\n") at openai_responses_compaction_request.go:30-39.
    expect(compactFromJson(json).getTokenCountMeta().combineText).toBe(want);
  });

  it.each([
    ['a JSON string', '"Be brief."', '"Be brief."'],
    ['an explicit null', 'null', 'null'],
    ['the number zero', '0', '0'],
    ['false', 'false', 'false'],
  ] as [string, string, string][])('counts an instructions member of %s by its raw bytes', (_name, literal, want) => {
    // Go: a json.RawMessage keeps the bytes it saw, so len() > 0 even for
    // `null` and `0`; only an absent member contributes nothing
    // (openai_responses_compaction_request.go:31-33).
    const meta = compactFromJson(`{"instructions":${literal}}`).getTokenCountMeta();
    expect(meta.combineText).toBe(want);
    // The estimate carries no token type: Go leaves TokenType at its zero value
    // here, unlike the raw-body requests that force TokenTypeTokenizer.
    expect(meta.tokenType).toBeUndefined();
  });

  it('counts only instructions and input, never the other members', () => {
    // Go: the two `if` blocks read only Instructions and Input; tools, text and
    // the cache members stay outside the estimate.
    const request = compactFromJson(
      `{"tools":[{"type":"web_search"}],"text":{"format":{"type":"text"}},"prompt_cache_key":"pk-1","service_tier":"priority"}`,
    );
    expect(request.getTokenCountMeta().combineText).toBe('');
  });
});

describe('parseOpenAIResponsesCompactionRequest', () => {
  it('drops a member the struct does not declare', () => {
    // Go: decoding into a struct ignores unknown JSON members entirely.
    const request = compactFromJson(`{"model":"m","session_id":"s-1","future_field":{"nested":true}}`);
    expect(request.model).toBe('m');
    expect(Object.hasOwn(request, 'session_id')).toBe(false);
  });

  it('leaves a member of the wrong JSON kind at its Go zero value instead of throwing', () => {
    // Go: encoding/json skips a mismatched member and keeps decoding the rest,
    // so a number model is dropped rather than aborting the request.
    const request = compactFromJson(`{"model":7,"previous_response_id":9,"service_tier":true}`);
    expect(request.model).toBe('');
    expect(request.previous_response_id).toBe('');
    expect(request.service_tier).toBe('');
  });

  it('forwards every Codex-parity member untouched', () => {
    // Go: those fields are json.RawMessage, so the bytes travel to whatever
    // reads them; relay/responses_handler.go:26-35 deliberately forwards only
    // the documented subset.
    const request = compactFromJson(
      `{"previous_response_id":"resp_1","service_tier":"priority","tools":[{"type":"web_search"}],` +
        `"parallel_tool_calls":false,"prompt_cache_key":"pk-1","prompt_cache_options":{"ttl":"24h"},` +
        `"prompt_cache_retention":"24h","text":{"format":{"type":"text"}}}`,
    );
    expect(request.previous_response_id).toBe('resp_1');
    expect(request.service_tier).toBe('priority');
    expect(request.tools).toEqual([{ type: 'web_search' }]);
    expect(request.parallel_tool_calls).toBe(false);
    expect(request.prompt_cache_key).toBe('pk-1');
    expect(request.prompt_cache_options).toEqual({ ttl: '24h' });
    expect(request.prompt_cache_retention).toBe('24h');
    expect(request.text).toEqual({ format: { type: 'text' } });
  });

  it('decodes reasoning through its declared struct, keeping only the four members', () => {
    // Go: dto.Reasoning (openai_request.go:1218-1223) declares effort and
    // summary as strings and mode and context as json.RawMessage.
    const request = compactFromJson(`{"reasoning":{"effort":"low","summary":"auto","mode":3,"context":"auto","extra":1}}`);
    expect(request.reasoning).toEqual({ effort: 'low', summary: 'auto', mode: 3, context: 'auto' });
  });

  it('leaves reasoning unset when the JSON cannot reach the pointer', () => {
    // Go: a *Reasoning read from a string or an array stays nil.
    expect(compactFromJson(`{"reasoning":"high"}`).reasoning).toBeUndefined();
    expect(compactFromJson(`{"reasoning":[]}`).reasoning).toBeUndefined();
    expect(compactFromJson(`{"reasoning":null}`).reasoning).toBeUndefined();
  });

  it('sends only the documented compact members upstream, and keeps an explicit false among them', () => {
    // Go: relay/responses_handler.go:26-35 copies Model, Input, Instructions,
    // PreviousResponseID, ParallelToolCalls, ServiceTier and the three prompt
    // cache fields into a dto.OpenAIResponsesRequest; tools, reasoning and text
    // are parsed for client compatibility but intentionally not forwarded. A
    // `parallel_tool_calls` of false must still be there, because Go reads it
    // through json.RawMessage rather than a *bool.
    const request = compactFromJson(
      `{"model":"gpt-5.1-codex-mini","input":"summarize","previous_response_id":"resp_1",` +
        `"parallel_tool_calls":false,"service_tier":"priority","prompt_cache_key":"pk-1",` +
        `"tools":[{"type":"web_search"}],"reasoning":{"effort":"low"},"text":{"format":{"type":"text"}}}`,
    );
    expect(forwardedWire(request)).toEqual({
      model: 'gpt-5.1-codex-mini',
      input: 'summarize',
      previous_response_id: 'resp_1',
      parallel_tool_calls: false,
      service_tier: 'priority',
      prompt_cache_key: 'pk-1',
    });
  });

  it('never streams and keeps the client model on an empty mapping', () => {
    // Go: IsStream returns false (openai_responses_compaction_request.go:42-44)
    // and SetModelName ignores an empty name (lines 46-50), which is how
    // helper.ModelMappedHelper leaves the requested model alone.
    const request = compactFromJson(`{"model":"gpt-5.1-codex-mini","stream":true}`);
    expect(request.isStream()).toBe(false);
    request.setModelName('');
    expect(request.model).toBe('gpt-5.1-codex-mini');
    request.setModelName('gpt-5.1-codex');
    expect(request.model).toBe('gpt-5.1-codex');
  });
});
