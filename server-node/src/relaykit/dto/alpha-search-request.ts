/**
 * `relaykit/dto/alpha_search_request.go` — the Codex standalone web search
 * request.
 *
 * `rawBody` is the original JSON, kept so unknown fields are forwarded intact
 * and counted as the text they are.
 */

import { jsonText } from '../kit/json';
import { TokenType, type TokenCountMeta } from '../types/request-meta';

/** `dto.AlphaSearchRequest`. */
export class AlphaSearchRequest {
  model = '';
  id = '';
  /** `*bool`, `json:"stream,omitempty"`: absent unless the client sent a boolean. */
  stream?: boolean;
  /**
   * The original body bytes, what reaches the provider and what token counting
   * reads. Go tags this `json:"-"` (`alpha_search_request.go:16`), so it is
   * filled by the validator from the request storage rather than decoded —
   * `relay/helper/valid_request.go:163-171`.
   */
  rawBody = '';

  getTokenCountMeta(): TokenCountMeta {
    // Go: alpha_search_request.go:19-28. An empty RawBody has no bytes to
    // count, which is the same result an empty string gives.
    return { combineText: this.rawBody, tokenType: TokenType.Tokenizer };
  }

  /** Go's `IsStream(c *http.Request)` ignores its argument, stream field aside. */
  isStream(): boolean {
    return false;
  }

  setModelName(modelName: string): void {
    if (modelName !== '') this.model = modelName;
  }
}

/**
 * `AlphaSearchRequest` as Go's decoder and the validator leave it
 * (`relay/helper/valid_request.go:155-173`): only the declared members come from
 * the body, a member of a kind the struct cannot hold is dropped because
 * encoding/json skips it and keeps decoding, and `rawBody` is the whole original
 * JSON — every unknown field included, since that is what
 * `relay/alpha_search_handler.go:56` forwards. The host validator adds the
 * `model is required` check separately.
 */
export function parseAlphaSearchRequest(body: unknown): AlphaSearchRequest {
  const request = new AlphaSearchRequest();
  if (!isRecord(body)) return request;
  if (typeof body.model === 'string') request.model = body.model;
  if (typeof body.id === 'string') request.id = body.id;
  // `*bool`: only a JSON boolean reaches it; null leaves the pointer nil.
  if (typeof body.stream === 'boolean') request.stream = body.stream;
  request.rawBody = jsonText(body);
  return request;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
