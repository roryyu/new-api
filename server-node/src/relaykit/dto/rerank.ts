/**
 * `relaykit/dto/rerank.go` — the /v1/rerank request and response.
 *
 * Documents are `any` in Go, so the billed prompt text is each one printed with
 * `fmt.Sprintf("%v")` — Go's map/slice form (`map[k:v]`, `[a b]`), not JSON —
 * followed by the query when it is non-empty, joined with `\n`. That text is what
 * token counting prices, so both the order and the rendering are accounting rules.
 */

import { formatGoValue } from '../kit/go-format';
import type { TokenCountMeta } from '../types/request-meta';
import type { Usage } from './openai-response';

/** `dto.RerankRequest`. */
export class RerankRequest {
  documents: unknown[] = [];
  query = '';
  model = '';
  top_n?: number;
  return_documents?: boolean;
  max_chunk_per_doc?: number;
  overlap_tokens?: number;

  /** Go's `IsStream(c *http.Request)` ignores its argument; rerank is never streamed. */
  isStream(): boolean {
    return false;
  }

  getTokenCountMeta(): TokenCountMeta {
    const texts: string[] = [];
    for (const document of this.documents) texts.push(formatGoValue(document));
    if (this.query !== '') texts.push(this.query);
    return { combineText: texts.join('\n') };
  }

  setModelName(modelName: string): void {
    if (modelName !== '') this.model = modelName;
  }

  /** `GetReturnDocuments`: an omitted flag means do not echo the documents back. */
  getReturnDocuments(): boolean {
    return this.return_documents ?? false;
  }
}

/**
 * `RerankRequest` as Go's decoder leaves it. A member whose JSON kind cannot
 * reach the field's type keeps the Go zero value there rather than failing,
 * because nothing in relaykit reports the decode error — the host validator only
 * reads `query` and `documents` back afterwards (`relay/helper/valid_request.go`).
 */
export function parseRerankRequest(body: unknown): RerankRequest {
  const request = new RerankRequest();
  if (!isRecord(body)) return request;
  if (Array.isArray(body.documents)) request.documents = body.documents as unknown[];
  if (typeof body.query === 'string') request.query = body.query;
  if (typeof body.model === 'string') request.model = body.model;
  request.top_n = readIntPointer(body.top_n);
  request.max_chunk_per_doc = readIntPointer(body.max_chunk_per_doc);
  request.overlap_tokens = readIntPointer(body.overlap_tokens);
  if (typeof body.return_documents === 'boolean') request.return_documents = body.return_documents;
  return request;
}

export function marshalRerankRequest(request: RerankRequest): Record<string, unknown> {
  const value: Record<string, unknown> = {
    documents: request.documents,
    query: request.query,
    model: request.model,
  };
  if (request.top_n !== undefined) value.top_n = request.top_n;
  if (request.return_documents !== undefined) value.return_documents = request.return_documents;
  if (request.max_chunk_per_doc !== undefined) value.max_chunk_per_doc = request.max_chunk_per_doc;
  if (request.overlap_tokens !== undefined) value.overlap_tokens = request.overlap_tokens;
  return value;
}

/** `dto.RerankResponseResult`. */
export interface RerankResponseResult {
  document?: unknown;
  index: number;
  relevance_score: number;
}

/** `dto.RerankDocument`. */
export interface RerankDocument {
  text: unknown;
}

/** `dto.RerankResponse` — Go embeds `Usage`, which TypeScript has no analogue for. */
export interface RerankResponse {
  results: RerankResponseResult[];
  usage: Usage;
}

/**
 * A Go `*int` member. Absent or `null` leaves the pointer nil. Go's `literalStore`
 * reads a number literal through `strconv.ParseInt` on the literal text, so a
 * fraction like `1.5` and a literal outside the int64 range both fail and leave
 * the pointer nil (decode.go:1013), and a string literal fails on its kind because
 * the field has no `,string` tag. A failed conversion is saved by the decoder and
 * reported after the whole body is read, so relaykit keeps the zero value here —
 * and `relay/helper/valid_request.go:85` discards that error, keeping whatever the
 * field already held. The bound still matters because these counts feed chunking
 * and the prompt estimate.
 */
function readIntPointer(value: unknown): number | undefined {
  if (!Number.isInteger(value)) return undefined;
  return Math.abs(value as number) > INT64_MAX_BOUND ? undefined : (value as number);
}

const INT64_MAX_BOUND = 9223372036854775807;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
