import { MAX_TOKENS_LIMIT } from '../common/constants';
import { MAX_QUOTA } from '../common/quota-math';
import { invalidRequest } from '../relay/errors';
import { OpenAIResponsesRequest } from '../relaykit/dto/openai-request';
import {
  marshalOpenAIResponsesCompactionRequest,
  parseOpenAIResponsesCompactionRequest,
} from '../relaykit/dto/openai-responses-compaction-request';
import { FileType } from '../relaykit/types/request-meta';
import { imageTokens } from '../tokenkit/image';
import { count } from '../tokenkit/tokenizer';


export interface ParsedResponsesRequest {
  request: Record<string, unknown>;
  model: string;
  isStream: boolean;
}

export function parseResponsesRequest(value: unknown): ParsedResponsesRequest {
  if (!isRecord(value)) throw invalidRequest('Request body must be a JSON object');
  if (typeof value.model !== 'string' || value.model.trim() === '') {
    throw invalidRequest('Model is required', 'model');
  }
  if (value.input === undefined || value.input === null) {
    throw invalidRequest('Input is required', 'input');
  }
  if (value.stream !== undefined && typeof value.stream !== 'boolean') {
    throw invalidRequest('stream must be a boolean', 'stream');
  }
  for (const field of ['max_output_tokens', 'max_tool_calls']) {
    const raw = value[field];
    if (raw === undefined || raw === null) continue;
    if (!Number.isSafeInteger(raw) || (raw as number) < 0 || (raw as number) > MAX_TOKENS_LIMIT) {
      throw invalidRequest(`${field} is invalid`, field);
    }
  }
  return { request: value, model: value.model, isStream: value.stream === true };
}

export function parseResponsesCompactRequest(value: unknown): ParsedResponsesRequest {
  if (!isRecord(value)) throw invalidRequest('Request body must be a JSON object');
  const request = parseOpenAIResponsesCompactionRequest(value);
  if (request.model === '') throw invalidRequest('Model is required', 'model');
  return {
    request: marshalOpenAIResponsesCompactionRequest(request),
    model: request.model,
    isStream: false,
  };
}

export function estimateResponsesCompactPromptTokens(model: string, request: Record<string, unknown>): number {
  const dto = parseOpenAIResponsesCompactionRequest(request);
  return Math.min(MAX_QUOTA, count(model, dto.getTokenCountMeta().combineText ?? ''));
}

export function estimateResponsesPromptTokens(model: string, request: Record<string, unknown>): number {
  const dto = Object.assign(new OpenAIResponsesRequest(), request);
  const meta = dto.getTokenCountMeta();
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
