import { marshal, unmarshal } from '../common/json';
import { MAX_QUOTA } from '../common/quota-math';
import { invalidRequest } from '../relay/errors';
import {
  MAX_IMAGE_N,
  ImageRequest,
  marshalImageRequest,
  parseImageRequest,
} from '../relaykit/dto/openai-image';
import { normalizeLegacyDalleImageRequest } from '../relaykit/dto/legacy-dalle-image';
import { count } from '../tokenkit/tokenizer';

export interface ParsedImageRequest {
  request: Record<string, unknown>;
  model: string;
  isStream: boolean;
  imageCount: number;
  imagePriceRatio: number;
  extra: Record<string, unknown>;
  form?: FormData | null;
}

export function parseImageGatewayRequest(value: unknown, multipart = false): ParsedImageRequest {
  if (!isRecord(value)) throw invalidRequest('Request body must be a JSON object');
  let request: ImageRequest;
  try {
    request = parseImageRequest(value);
  } catch (error) {
    throw invalidRequest(error instanceof Error ? error.message : 'Invalid image request');
  }
  for (const field of ['model', 'prompt', 'size', 'quality', 'response_format']) {
    const raw = value[field];
    if (raw !== undefined && raw !== null && typeof raw !== 'string') {
      throw invalidRequest(`${field} must be a string`, field);
    }
  }
  if (request.model === '') throw invalidRequest('model is required', 'model');
  if (request.size.includes('×')) {
    throw invalidRequest("size an unexpected error occurred in the parameter, please use 'x' instead of the multiplication sign '×'", 'size');
  }
  if (!multipart) {
    try {
      normalizeLegacyDalleImageRequest(request);
    } catch (error) {
      throw invalidRequest(error instanceof Error ? error.message : 'Invalid image request');
    }
  }
  if (request.model === 'gpt-image-1' && request.quality === '') request.quality = multipart ? 'standard' : 'auto';
  if (request.n === undefined || request.n === 0) request.n = 1;

  if (Object.hasOwn(request.extra, 'parameters')) {
    const raw = request.extra.parameters;
    if (raw !== null) {
      if (!isRecord(raw)) throw invalidRequest('invalid image parameters', 'parameters');
      const n = raw.n;
      if (n !== undefined && n !== null && (!Number.isSafeInteger(n) || (n as number) < 0 || (n as number) > MAX_IMAGE_N)) {
        throw invalidRequest(`parameters.n must be an integer between 0 and ${MAX_IMAGE_N}`, 'parameters');
      }
      if (raw.prompt_extend !== undefined && raw.prompt_extend !== null && typeof raw.prompt_extend !== 'boolean') {
        throw invalidRequest('parameters.prompt_extend must be a boolean', 'parameters');
      }
      request.billing_parameters = {
        ...(n !== undefined && n !== null ? { n: n as number } : {}),
        ...(raw.prompt_extend !== undefined && raw.prompt_extend !== null
          ? { prompt_extend: raw.prompt_extend as boolean }
          : {}),
      };
    }
  }

  let imageCount: number;
  try {
    imageCount = request.imageCount(false);
  } catch (error) {
    throw invalidRequest(error instanceof Error ? error.message : 'Invalid image count', 'n');
  }
  const meta = request.getTokenCountMeta();
  return {
    request: marshalImageRequest(request),
    model: request.model,
    isStream: request.isStream(),
    imageCount,
    imagePriceRatio: meta.imagePriceRatio ?? 1,
    extra: request.extra,
  };
}

export async function parseImageEditGatewayRequest(
  body: unknown,
  contentType: string | undefined,
): Promise<ParsedImageRequest> {
  if (!Buffer.isBuffer(body)) return parseImageGatewayRequest(body);
  const header = contentType?.split(';', 1)[0].trim().toLowerCase() ?? '';
  if (header !== 'multipart/form-data' || !contentType?.toLowerCase().includes('boundary=')) {
    throw invalidRequest('multipart/form-data with an image is required', 'image');
  }

  let form: FormData;
  try {
    form = await new Response(new Uint8Array(body), {
      headers: { 'content-type': contentType },
    }).formData();
  } catch {
    throw invalidRequest('invalid multipart form data', 'image');
  }

  const fields: Record<string, unknown> = {};
  const imageFiles: File[] = [];
  for (const [name, value] of form.entries()) {
    if (value instanceof File) {
      if (isImageEditField(name)) imageFiles.push(value);
      continue;
    }
    if (!Object.hasOwn(fields, name)) fields[name] = value;
  }
  if (imageFiles.length === 0) throw invalidRequest('image is required', 'image');

  if (typeof fields.n === 'string') {
    if (!/^[+-]?\d+$/.test(fields.n)) throw invalidRequest('n is invalid', 'n');
    fields.n = Number(fields.n);
  }
  if (typeof fields.stream === 'string') {
    let stream: boolean;
    switch (fields.stream) {
      case '1': case 't': case 'T': case 'TRUE': case 'true': case 'True':
        stream = true;
        break;
      case '0': case 'f': case 'F': case 'FALSE': case 'false': case 'False':
        stream = false;
        break;
      default:
        throw invalidRequest('invalid stream value', 'stream');
    }
    fields.stream = stream;
  }
  if (typeof fields.watermark === 'string') fields.watermark = fields.watermark === 'true';
  if (typeof fields.parameters === 'string') {
    if (fields.parameters === '') delete fields.parameters;
    else {
      try {
        fields.parameters = unmarshal(fields.parameters);
      } catch {
        throw invalidRequest('invalid image parameters', 'parameters');
      }
    }
  }
  return { ...parseImageGatewayRequest(fields, true), form };
}

function isImageEditField(name: string): boolean {
  return name === 'image' || name === 'image[]' || name.startsWith('image[');
}

export function estimateImagePromptTokens(model: string, request: Record<string, unknown>): number {
  const prompt = parseImageRequest(request).prompt;
  return Math.min(MAX_QUOTA, count(model, prompt));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
