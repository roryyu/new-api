import { MAX_QUOTA } from '../common/quota-math';
import { invalidRequest } from '../relay/errors';
import {
  marshalEmbeddingRequest,
  parseEmbeddingRequest as parseEmbeddingDto,
} from '../relaykit/dto/embedding';
import { FileType } from '../relaykit/types/request-meta';
import { imageTokens } from '../tokenkit/image';
import { count } from '../tokenkit/tokenizer';

export interface ParsedEmbeddingRequest {
  request: Record<string, unknown>;
  model: string;
  isStream: false;
}

export function parseEmbeddingGatewayRequest(value: unknown): ParsedEmbeddingRequest {
  if (!isRecord(value)) throw invalidRequest('Request body must be a JSON object');
  if (typeof value.model !== 'string' || value.model.trim() === '') {
    throw invalidRequest('Model is required', 'model');
  }
  if (value.input === undefined || value.input === null) {
    throw invalidRequest('Input is required', 'input');
  }
  for (const field of ['encoding_format', 'user']) {
    if (value[field] !== undefined && value[field] !== null && typeof value[field] !== 'string') {
      throw invalidRequest(`${field} must be a string`, field);
    }
  }
  const dimensions = value.dimensions;
  if (dimensions !== undefined && dimensions !== null && (!Number.isSafeInteger(dimensions) || (dimensions as number) < 0)) {
    throw invalidRequest('dimensions is invalid', 'dimensions');
  }
  for (const field of ['seed', 'temperature', 'top_p', 'frequency_penalty', 'presence_penalty']) {
    const raw = value[field];
    if (raw !== undefined && raw !== null && (typeof raw !== 'number' || !Number.isFinite(raw))) {
      throw invalidRequest(`${field} is invalid`, field);
    }
  }
  return {
    request: marshalEmbeddingRequest(parseEmbeddingDto(value)),
    model: value.model,
    isStream: false,
  };
}

export function estimateEmbeddingPromptTokens(model: string, request: Record<string, unknown>): number {
  const meta = parseEmbeddingDto(request).getTokenCountMeta();
  let mediaTokens = 0;
  for (const file of meta.files ?? []) {
    switch (file.fileType) {
      case FileType.Image:
        mediaTokens += imageTokens(model, { detail: file.detail ?? '' });
        break;
      case FileType.Audio:
        mediaTokens += 256;
        break;
      case FileType.Video:
        mediaTokens += 8192;
        break;
      default:
        mediaTokens += 4096;
        break;
    }
  }
  return Math.min(MAX_QUOTA, count(model, meta.combineText ?? '') + mediaTokens);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
