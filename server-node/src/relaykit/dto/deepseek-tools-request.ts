/**
 * `relaykit/dto/deepseek_tools_request.go` — a DeepSeek Search or Fetch API
 * request (`/v1/tools/search`, `/v1/tools/fetch`).
 *
 * The body names no model, so `model` is only the routing name, and the whole
 * body travels as `rawBody` so unknown fields reach the provider untouched.
 * Counting the raw body as the text is what makes the estimate cover fields the
 * gateway does not model.
 */

import { jsonText } from '../kit/json';
import { TokenType, type TokenCountMeta } from '../types/request-meta';

/** `dto.DeepSeekToolsRequest`. */
export class DeepSeekToolsRequest {
  /** `string`, `json:"model,omitempty"`: the body names no model, so this is
   * only the routing name filled by `SetModelName`. */
  model = '';
  /**
   * The original body bytes, forwarded to `/v1/tools/*` as they arrived. Go
   * tags this `json:"-"` (`deepseek_tools_request.go:16`); the validator fills
   * it from the request storage and rejects an empty one before that
   * (`relay/helper/valid_request.go:182-193`).
   */
  rawBody = '';

  getTokenCountMeta(): TokenCountMeta {
    // Go: deepseek_tools_request.go:19-24 — string(RawBody) with no length
    // check, unlike the alpha search request.
    return { combineText: this.rawBody, tokenType: TokenType.Tokenizer };
  }

  /** Go's `IsStream(c *http.Request)` ignores its argument. */
  isStream(): boolean {
    return false;
  }

  setModelName(modelName: string): void {
    if (modelName !== '') this.model = modelName;
  }
}

/**
 * `DeepSeekToolsRequest` as Go's decoder and the validator leave it
 * (`relay/helper/valid_request.go:177-195`): a `model` of the wrong kind is
 * dropped because encoding/json skips it, and `rawBody` is the whole original
 * JSON so fields the gateway never models still reach DeepSeek. An empty body
 * is the case the validator turns into `request body is empty`; here it simply
 * leaves no bytes to count.
 */
export function parseDeepSeekToolsRequest(body: unknown): DeepSeekToolsRequest {
  const request = new DeepSeekToolsRequest();
  if (!isRecord(body)) return request;
  if (typeof body.model === 'string') request.model = body.model;
  request.rawBody = jsonText(body);
  return request;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
