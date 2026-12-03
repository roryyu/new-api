/**
 * Tests for `deepseek-tools-request.ts`.
 *
 * `/v1/tools/search` and `/v1/tools/fetch` bodies name no model: the routing
 * names `deepseek-search` / `deepseek-fetch` come from the endpoint, and the
 * whole body travels as `rawBody` so fields the gateway never models still
 * reach DeepSeek (reuses `buildAlphaSearchRequestBody`, which returns those
 * bytes unchanged when no mapping applies). `TestDeepSeekToolsHelper` asserts
 * that the upstream sees
 * exactly the client bytes; these cases pin the DTO half of that contract —
 * what token counting is handed and which name it is priced under.
 */

import { TokenType } from '../types/request-meta';
import { DeepSeekToolsRequest, parseDeepSeekToolsRequest } from './deepseek-tools-request';

const SEARCH_BODY = `{"query":"deepseek","count":2,"future_field":{"nested":true}}`;
const FETCH_BODY = `{"url":"https://example.com/"}`;

function toolsFromJson(json: string): DeepSeekToolsRequest {
  return parseDeepSeekToolsRequest(JSON.parse(json));
}

describe('DeepSeekToolsRequest', () => {
  it.each([
    ['/v1/tools/search', SEARCH_BODY],
    ['/v1/tools/fetch', FETCH_BODY],
  ] as [string, string][])('counts the %s body verbatim, unknown fields included', (_path, body) => {
    // The original implementation: — CombineText is string(RawBody), so
    // `count` and `future_field` are billed even though the struct has no field
    // for them. fills RawBody from the
    // request storage only after rejecting an empty one.
    expect(toolsFromJson(body).getTokenCountMeta()).toEqual({
      combineText: body,
      tokenType: TokenType.Tokenizer,
    });
  });

  it('counts nothing for the empty body the validator rejects', () => {
    // The original implementation: returns "request body is empty", so a DTO
    // built without raw bytes never reaches the handler; its estimate is "".
    const request = new DeepSeekToolsRequest();
    expect(request.getTokenCountMeta()).toEqual({ combineText: '', tokenType: TokenType.Tokenizer });
  });

  it('leaves a number model at the zero value while still forwarding its bytes', () => {
    // The original implementation: encoding/json skips a member whose kind cannot reach a string field
    // and keeps decoding, and RawBody is the storage bytes rather than the
    // struct, so the provider still receives what the client sent.
    const request = toolsFromJson(`{"model":7,"query":"deepseek"}`);
    expect(request.model).toBe('');
    expect(request.rawBody).toBe(`{"model":7,"query":"deepseek"}`);
  });

  it.each([
    ['deepseek-search', 'deepseek-search'],
    ['deepseek-fetch', 'deepseek-fetch'],
    ['', ''],
  ] as [string, string][])('prices the call under the routing name set to %s', (modelName, want) => {
    // The original `SetModelName` ignores an empty name and gives the two
    // routing names the endpoint resolves to; `TestDeepSeekToolsHelper` requires
    // `helper.ModelPriceHelper` to price them out of the box.
    const request = toolsFromJson(SEARCH_BODY);
    request.setModelName(modelName);
    expect(request.model).toBe(want);
  });

  it('never streams, whatever the body says', () => {
    // The original implementation: IsStream at always returns false.
    expect(toolsFromJson(`{"query":"x","stream":true}`).isStream()).toBe(false);
  });
});
