/**
 * `relaykit/dto/embedding.go` — the /v1/embeddings request and response.
 *
 * `getTokenCountMeta` is the billing-critical part: an embedding input may mix
 * bare strings with chat-style parts, and Go counts a text part as text and an
 * image or video part as a file, exactly like chat message content. The order of
 * the combined text and the `\n` join are therefore part of the number charged.
 *
 * Accepted divergence, shared with `openai-request.ts`: `input` is `any`, so the
 * readers work on the parsed JSON value rather than the bytes it arrived as.
 */

import { FileType, newFileMeta, newImageFileMeta, type FileMeta, type TokenCountMeta } from '../types/request-meta';
import { marshalDto, type DtoField } from './marshal';
import { ContentType, MediaContent, MessageImageUrl, MessageVideoUrl } from './openai-request';
import type { Usage } from './openai-response';

/** `dto.EmbeddingOptions` — the ollama-style sampling options. */
export interface EmbeddingOptions {
  seed?: number;
  temperature?: number;
  top_k?: number;
  top_p?: number;
  frequency_penalty?: number;
  presence_penalty?: number;
  num_predict?: number;
  num_ctx?: number;
}

/** `dto.EmbeddingRequest`. */
export class EmbeddingRequest {
  model = '';
  /** `any` in Go: a string, a list of strings, or a list of chat-style parts. */
  input?: unknown;
  encoding_format = '';
  dimensions?: number;
  user = '';
  seed?: number;
  temperature?: number;
  top_p?: number;
  frequency_penalty?: number;
  presence_penalty?: number;

  /**
   * `GetTokenCountMeta` (embedding.go:35-67): the bare strings first, then the
   * text of each chat-style part, with image and video parts collected as files.
   */
  getTokenCountMeta(): TokenCountMeta {
    const texts = this.parseInput();
    const files: FileMeta[] = [];
    for (const item of listInputItems(this.input)) {
      // Go drops a member before Any2Type when it is not an object, and drops the
      // part too when the conversion itself fails, so only a member that reads
      // back as a MediaContent contributes anything.
      const part = decodeEmbeddingInputPart(item);
      if (part === null) continue;
      switch (part.type) {
        case ContentType.Text:
          texts.push(part.text);
          break;
        case ContentType.ImageUrl: {
          const source = part.toFileSource();
          if (source === null) break;
          files.push(newImageFileMeta(source, part.getImageMedia()?.detail ?? ''));
          break;
        }
        case ContentType.VideoUrl: {
          const source = part.toFileSource();
          if (source !== null) files.push(newFileMeta(FileType.Video, source));
          break;
        }
      }
    }
    return { combineText: texts.join('\n'), files };
  }

  /** Go's `IsStream(c *http.Request)` ignores its argument; embeddings are never streamed. */
  isStream(): boolean {
    return false;
  }

  setModelName(modelName: string): void {
    if (modelName !== '') this.model = modelName;
  }

  /** `ParseInput`: only bare strings count, and a non-string member is skipped. */
  parseInput(): string[] {
    if (this.input === undefined || this.input === null) return [];
    if (typeof this.input === 'string') return [this.input];
    if (!Array.isArray(this.input)) return [];
    const inputs: string[] = [];
    for (const item of this.input as unknown[]) {
      if (typeof item === 'string') inputs.push(item);
    }
    return inputs;
  }
}

/** The Go tags of embedding.go:23-32, in struct order. */
const EMBEDDING_REQUEST_FIELDS: readonly DtoField[] = [
  { key: 'model', field: 'model', omit: 'value' }, // :23 — string, no omitempty
  // :24 — `any` with no omitempty, so a nil interface writes `"input": null`.
  { key: 'input', field: 'input', omit: 'required' },
  { key: 'encoding_format', field: 'encoding_format', omit: 'zero' }, // :25
  { key: 'dimensions', field: 'dimensions', omit: 'ptr' }, // :26 — *int
  { key: 'user', field: 'user', omit: 'zero' }, // :27
  { key: 'seed', field: 'seed', omit: 'ptr' }, // :28 — *float64
  { key: 'temperature', field: 'temperature', omit: 'ptr' }, // :29
  { key: 'top_p', field: 'top_p', omit: 'ptr' }, // :30
  { key: 'frequency_penalty', field: 'frequency_penalty', omit: 'ptr' }, // :31
  { key: 'presence_penalty', field: 'presence_penalty', omit: 'ptr' }, // :32
];

/**
 * `common.Unmarshal` into `dto.EmbeddingRequest`.
 *
 * A declared member whose JSON kind cannot reach its field type is left at the Go
 * zero value, the same leniency the other request ports apply: Go saves the
 * `UnmarshalTypeError` and reports it after the body is read, and
 * `relay/helper/valid_request.go` is the layer that turns it into a 400.
 */
export function parseEmbeddingRequest(body: unknown): EmbeddingRequest {
  const request = new EmbeddingRequest();
  if (!isRecord(body)) return request;

  request.model = readText(body, 'model');
  // `any` accepts every kind; a JSON null leaves the interface nil, as absent does.
  if (Object.hasOwn(body, 'input') && body.input !== null) request.input = body.input;
  request.encoding_format = readText(body, 'encoding_format');
  request.dimensions = readIntPointer(body['dimensions']);
  request.user = readText(body, 'user');
  request.seed = readNumberPointer(body['seed']);
  request.temperature = readNumberPointer(body['temperature']);
  request.top_p = readNumberPointer(body['top_p']);
  request.frequency_penalty = readNumberPointer(body['frequency_penalty']);
  request.presence_penalty = readNumberPointer(body['presence_penalty']);
  return request;
}

/** The outbound `/v1/embeddings` body: declared fields only, in struct order. */
export function marshalEmbeddingRequest(request: EmbeddingRequest): Record<string, unknown> {
  return marshalDto(EMBEDDING_REQUEST_FIELDS, request as unknown as Record<string, unknown>);
}

/** `r.Input.([]any)`: a list has members, any other shape has none. */
function listInputItems(input: unknown): unknown[] {
  return Array.isArray(input) ? (input as unknown[]) : [];
}

/**
 * `kitutil.Any2Type[MediaContent]`: Go marshals the member and reads it back into
 * `MediaContent`, which succeeds only for an object. That round trip writes every
 * declared key, so a JSON `null` in a media sub-object becomes that struct's zero
 * value instead of staying absent, and a non-string scalar becomes "".
 */
function decodeEmbeddingInputPart(value: unknown): MediaContent | null {
  // embedding.go:42 asserts `item.(map[string]any)` first, so only a decoded JSON
  // object is a part. A MediaContent built in memory by a converter is a struct
  // value and contributes nothing, which is why this is not a plain isRecord test.
  if (!isDecodedObject(value)) return null;
  const part = new MediaContent({
    type: typeof value.type === 'string' ? value.type : '',
    text: typeof value.text === 'string' ? value.text : '',
  });
  if (value.image_url !== undefined && value.image_url !== null) {
    part.image_url = isRecord(value.image_url)
      ? new MessageImageUrl({
          url: typeof value.image_url.url === 'string' ? value.image_url.url : '',
          detail: typeof value.image_url.detail === 'string' ? value.image_url.detail : '',
          mimeType: typeof value.image_url.mime_type === 'string' ? value.image_url.mime_type : '',
        })
      : new MessageImageUrl();
  }
  if (value.video_url !== undefined && value.video_url !== null) {
    part.video_url = isRecord(value.video_url)
      ? new MessageVideoUrl({ url: typeof value.video_url.url === 'string' ? value.video_url.url : '' })
      : new MessageVideoUrl();
  }
  return part;
}

function readText(source: Record<string, unknown>, key: string): string {
  const value = source[key];
  return typeof value === 'string' ? value : '';
}

const INT64_MAX = 9223372036854775807;

/**
 * `*int`: absent or `null` leaves the pointer nil, and so does any other kind —
 * Go reads the literal through `strconv.ParseInt`, so `1.5` and `"5"` both fail
 * (`encoding/json` decode.go:1013) without reaching the field. A literal outside
 * the int64 range fails the conversion the same way.
 */
function readIntPointer(value: unknown): number | undefined {
  if (!Number.isInteger(value)) return undefined;
  return Math.abs(value as number) > INT64_MAX ? undefined : (value as number);
}

/** `*float64`: only a finite JSON number reaches the pointer. */
function readNumberPointer(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** A value `encoding/json` decoded as an object, not a struct it was handed. */
function isDecodedObject(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** `dto.EmbeddingResponseItem`. */
export interface EmbeddingResponseItem {
  object: string;
  index: number;
  embedding: number[];
}

/** `dto.EmbeddingResponse` — Go embeds `Usage`, which TypeScript has no analogue for. */
export interface EmbeddingResponse {
  object: string;
  data: EmbeddingResponseItem[];
  model: string;
  usage: Usage;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
