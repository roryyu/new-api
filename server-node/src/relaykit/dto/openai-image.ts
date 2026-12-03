/**
 * The image generation request and response.
 *
 * Two things make this DTO more than a data bag. `n` is a billing multiplier,
 * so its bound is a money invariant: the original implementation reads it as `*uint`, which rejects a
 * negative or fractional literal during decoding, and `imageCount` then caps the
 * resolved value at `MaxImageN`. And the unknown-members rule (`UnmarshalJSON`
 * collects what the struct does not declare into `Extra`) is what lets a caller
 * pass an upstream's private parameter through — while `MarshalJSON` deliberately
 * does NOT merge `Extra` back in, so a re-marshalled request carries only the
 * declared fields.
 */

import { cannotUnmarshal } from './values';
import type { TokenCountMeta } from '../types/request-meta';
import { marshalDto, type DtoField } from './marshal';
import { legacyDallePriceRatio } from './legacy-dalle-image';

/** `MaxImageN`: without this bound a huge `n` overflows quota into a negative charge. */
export const MAX_IMAGE_N = 128;

/** The original implementation's `uint` ceiling; `imageCount` caps far below it, the decoder stops at this. */
const MAX_UINT = 18446744073709551615;

/** `dto.ImageBillingParameters` — only the provider scalars request validation reads. */
export interface ImageBillingParameters {
  n?: number;
  prompt_extend?: boolean;
}

/** `dto.ImageRequest`. */
export class ImageRequest {
  model = '';
  prompt = '';
  /** `*uint` */
  n?: number;
  size = '';
  quality = '';
  response_format = '';
  /** `*bool` */
  stream?: boolean;
  watermark?: boolean;
  /** `json.RawMessage` fields, each holding the parsed value. */
  style?: unknown;
  user?: unknown;
  extra_fields?: unknown;
  background?: unknown;
  moderation?: unknown;
  output_format?: unknown;
  output_compression?: unknown;
  partial_images?: unknown;
  images?: unknown;
  mask?: unknown;
  input_fidelity?: unknown;
  complexity?: unknown;
  markup?: unknown;
  svg?: unknown;
  frame_count?: unknown;
  frame_duration_ms?: unknown;
  /** zhipu 4v */
  watermark_enabled?: unknown;
  user_id?: unknown;
  image?: unknown;
  /** Members the struct does not declare. Never serialized, see `MarshalJSON`. */
  extra: Record<string, unknown> = {};
  billing_parameters?: ImageBillingParameters;

  /**
   * `ImageCount`: the validated request quantity. A top-level zero keeps its
   * legacy default of one; an explicit provider count must be positive.
   */
  imageCount(useProviderParameters: boolean): number {
    let count = this.n !== undefined && this.n !== 0 ? this.n : 1;
    if (count > MAX_IMAGE_N) {
      throw new Error(`n must be an integer between 1 and ${MAX_IMAGE_N}`);
    }
    const provided = this.billing_parameters?.n;
    if (provided !== undefined) {
      if (provided > MAX_IMAGE_N || (useProviderParameters && provided === 0)) {
        throw new Error(`parameters.n must be an integer between 1 and ${MAX_IMAGE_N}`);
      }
      if (useProviderParameters) count = provided;
    }
    return count;
  }

  /** `GetTokenCountMeta`: `n` stays a separate billing dimension from the size/quality ratio. */
  getTokenCountMeta(): TokenCountMeta {
    const imageN = this.n !== undefined && this.n > 0 ? this.n : 1;
    return {
      combineText: this.prompt,
      maxTokens: 1584,
      imagePriceRatio: legacyDallePriceRatio(this),
      billingRatios: { n: imageN },
    };
  }

  /** `IsStream`: the original implementation reads the request argument for no purpose, so this port takes none. */
  isStream(): boolean {
    return this.stream === true;
  }

  /** `SetModelName`: an empty name leaves the client's model alone. */
  setModelName(modelName: string): void {
    if (modelName !== '') this.model = modelName;
  }
}

/**
 * The `json.RawMessage` members in the original implementation's struct order, split where the `*bool`
 * fields sit between them so the table below keeps that order.
 */
const IMAGE_RAW_BEFORE_STREAM = [
  'style',
  'user',
  'extra_fields',
  'background',
  'moderation',
  'output_format',
  'output_compression',
  'partial_images',
] as const;

const IMAGE_RAW_BEFORE_WATERMARK = [
  'images',
  'mask',
  'input_fidelity',
  'complexity',
  'markup',
  'svg',
  'frame_count',
  'frame_duration_ms',
] as const;

/** zhipu 4v */
const IMAGE_RAW_TAIL = ['watermark_enabled', 'user_id', 'image'] as const;

const IMAGE_RAW_KEYS = [...IMAGE_RAW_BEFORE_STREAM, ...IMAGE_RAW_BEFORE_WATERMARK, ...IMAGE_RAW_TAIL] as const;

const rawFields = (names: readonly string[]): readonly DtoField[] =>
  names.map((key) => ({ key, field: key, omit: 'nil' as const }));

const IMAGE_REQUEST_FIELDS: readonly DtoField[] = [
  { key: 'model', field: 'model', omit: 'value' },
  { key: 'prompt', field: 'prompt', omit: 'value' },
  { key: 'n', field: 'n', omit: 'ptr' },
  { key: 'size', field: 'size', omit: 'zero' },
  { key: 'quality', field: 'quality', omit: 'zero' },
  { key: 'response_format', field: 'response_format', omit: 'zero' },
  ...rawFields(IMAGE_RAW_BEFORE_STREAM),
  { key: 'stream', field: 'stream', omit: 'ptr' },
  ...rawFields(IMAGE_RAW_BEFORE_WATERMARK),
  { key: 'watermark', field: 'watermark', omit: 'ptr' },
  ...rawFields(IMAGE_RAW_TAIL),
  { key: '-', field: 'extra', omit: 'never' },
  { key: '-', field: 'billing_parameters', omit: 'never' },
];

/**
 * `UnmarshalJSON`, split into the two passes the original implementation makes: the declared members are
 * decoded into the struct, and everything else lands in `Extra`.
 *
 * A declared member whose type disagrees with its field is left at the original implementation zero
 * value here, where the original implementation's decoder saves an `UnmarshalTypeError` and fails the
 * whole request. `n` and the two `*bool` fields are the exception because they
 * are charged and streamed respectively, so they keep the original implementation's rejection of a value
 * its `uint` and `bool` cannot hold.
 */
export function parseImageRequest(body: unknown): ImageRequest {
  const request = new ImageRequest();
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return request;
  const source = body as Record<string, unknown>;

  request.model = readText(source, 'model');
  request.prompt = readText(source, 'prompt');
  request.size = readText(source, 'size');
  request.quality = readText(source, 'quality');
  request.response_format = readText(source, 'response_format');
  request.n = readCount(source['n']);
  request.stream = readFlag(source['stream']);
  request.watermark = readFlag(source['watermark']);
  for (const key of IMAGE_RAW_KEYS) {
    if (Object.hasOwn(source, key)) request[key] = source[key];
  }

  const known = new Set<string>(IMAGE_REQUEST_FIELDS.map((entry) => entry.key));
  request.extra = {};
  for (const key of Object.keys(source)) {
    if (!known.has(key)) request.extra[key] = source[key];
  }
  return request;
}

function readText(source: Record<string, unknown>, key: string): string {
  const value = source[key];
  return typeof value === 'string' ? value : '';
}

/**
 * `*uint`: absent or `null` is a nil pointer, and nothing else decodes. The original implementation's
 * `literalStore` reports a numeric literal that `strconv.ParseUint` rejects with
 * the literal in the text, and any other kind by its own name.
 */
function readCount(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number') throw cannotUnmarshal(value, 'uint');
  if (!Number.isInteger(value) || value < 0 || value > MAX_UINT) {
    throw new TypeError(`json: cannot unmarshal number ${String(value)} into Go value of type uint`);
  }
  return value;
}

/**
 * `*bool`: only a JSON `true`/`false` decodes. A number or a string reaches
 * The original implementation's `default` branch and is an error, so `"stream": "true"` is rejected
 * rather than read leniently the way `dto.BoolValue` would read it.
 */
function readFlag(value: unknown): boolean | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'boolean') throw cannotUnmarshal(value, 'bool');
  return value;
}

/** `MarshalJSON`: declared fields only, in struct order. */
export function marshalImageRequest(request: ImageRequest): Record<string, unknown> {
  return marshalDto(IMAGE_REQUEST_FIELDS, request as unknown as Record<string, unknown>);
}

/** `dto.ImageData`. */
export interface ImageData {
  url: string;
  b64_json: string;
  revised_prompt: string;
}

/** `dto.ImageResponse`. */
export interface ImageResponse {
  /** A nil slice is `data: null` on the wire, hence the optional field. */
  data?: ImageData[];
  created: number;
  /** `json.RawMessage`: the parsed value. */
  metadata?: unknown;
}

const IMAGE_RESPONSE_FIELDS: readonly DtoField[] = [
  { key: 'data', field: 'data', omit: 'list' },
  { key: 'created', field: 'created', omit: 'value' },
  { key: 'metadata', field: 'metadata', omit: 'nil' },
];

/**
 * `MarshalJSON` for an image response. `ImageData`'s properties already are its
 * wire keys, so the rows travel through `marshalDto` unchanged.
 */
export function marshalImageResponse(response: ImageResponse): Record<string, unknown> {
  return marshalDto(IMAGE_RESPONSE_FIELDS, response as unknown as Record<string, unknown>);
}
