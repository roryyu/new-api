/**
 * Tests for `alpha-search-request.ts`.
 *
 * The DTO declares only `model`, `id` and `stream`, so everything that reaches
 * the provider travels in `rawBody`: forwards
 * those bytes to `buildAlphaSearchRequestBody`, which returns them unchanged
 * unless the model was mapped. These cases
 * pin the three facts that call site depends on — the routing name, the raw
 * bytes counted as the prompt text, and the empty-name guard that keeps the
 * client model when a mapping is absent.
 */

import { TokenType } from '../types/request-meta';
import { AlphaSearchRequest, parseAlphaSearchRequest } from './alpha-search-request';

function alphaFromJson(json: string): AlphaSearchRequest {
  return parseAlphaSearchRequest(JSON.parse(json));
}

describe('AlphaSearchRequest', () => {
  it('forwards and counts the whole original body, unknown fields included', () => {
    // The original implementation: fills RawBody from the request storage, so
    // every member reaches the estimate and the handler, and
    // makes CombineText string(RawBody) with
    // TokenTypeTokenizer.
    const body = `{"model":"gpt-5.1","input":[{"role":"user","content":"hi"}],"future_field":{"nested":true}}`;
    const request = alphaFromJson(body);
    expect(request.rawBody).toBe(body);
    expect(request.getTokenCountMeta()).toEqual({
      combineText: body,
      tokenType: TokenType.Tokenizer,
    });
  });

  it.each([
    ['an empty object', '{}'],
    ['a whitespace-only body', ' {"model":"gpt-5.1"}  '],
  ] as [string, string][])('normalises %s to the compact JSON form', (_name, json) => {
    // The accepted byte-level divergence of this port: relaykit holds the
    // parsed value, so layout is lost while the forwarded content is not
    // (`marshal.ts` header, `openai-responses-compaction-request.ts:66-70`).
    expect(alphaFromJson(json).rawBody).toBe(JSON.stringify(JSON.parse(json)));
  });

  it('keeps only the declared members on the DTO', () => {
    // The original implementation: AlphaSearchRequest declares model, id and stream
    //; everything else lives only in RawBody.
    const request = alphaFromJson(`{"model":"gpt-5.1","id":"req_1","stream":true,"commands":{"search_query":[{"q":"weather"}]}}`);
    expect(request.model).toBe('gpt-5.1');
    expect(request.id).toBe('req_1');
    expect(request.stream).toBe(true);
    expect(Object.hasOwn(request, 'commands')).toBe(false);
  });

  it('reads a stream flag only when it is a boolean', () => {
    // The original implementation: *bool reads true/false; null leaves the pointer nil and a number or
    // string is skipped by encoding/json. IsStream ignores all of it anyway.
    expect(alphaFromJson(`{"model":"m","stream":false}`).stream).toBe(false);
    expect(alphaFromJson(`{"model":"m","stream":null}`).stream).toBeUndefined();
    expect(alphaFromJson(`{"model":"m","stream":"yes"}`).stream).toBeUndefined();
  });

  it('drops a model of the wrong kind, which the validator then rejects', () => {
    // The original implementation: returns "model is required" for the zero
    // value that a mismatched member leaves behind.
    expect(alphaFromJson(`{"model":7}`).model).toBe('');
  });

  it('counts nothing for the empty body the handler refuses to forward', () => {
    // The original implementation: len(r.RawBody) > 0 at and an empty body
    // never reaches a DTO with bytes in it — rejects
    // "model is required" while rejects
    // "empty alpha search request body".
    const request = new AlphaSearchRequest();
    expect(request.rawBody).toBe('');
    expect(request.getTokenCountMeta()).toEqual({ combineText: '', tokenType: TokenType.Tokenizer });
  });

  it.each([
    ['the client model', '', 'gpt-5.1'],
    ['a mapped model', 'gpt-5.1-mapped', 'gpt-5.1-mapped'],
  ] as [string, string, string][])('keeps %s as the routing name', (_name, modelName, want) => {
    // The original implementation: SetModelName at skips an empty name,
    // so helper.ModelMappedHelper leaves the
    // parsed model alone when no mapping applies.
    const request = alphaFromJson(`{"model":"gpt-5.1"}`);
    request.setModelName(modelName);
    expect(request.model).toBe(want);
  });

  it('never reports a stream for the alpha search endpoint', () => {
    // The original implementation: IsStream at returns false whatever the
    // request carries, including an explicit "stream":true.
    expect(alphaFromJson(`{"model":"gpt-5.1","stream":true}`).isStream()).toBe(false);
    expect(alphaFromJson(`{"model":"gpt-5.1"}`).isStream()).toBe(false);
  });
});
