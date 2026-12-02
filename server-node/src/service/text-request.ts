import { marshal } from '../common/json';
import { DEEPSEEK_FETCH_MODEL, DEEPSEEK_SEARCH_MODEL, MAX_TOKENS_LIMIT } from '../common/constants';
import { MAX_QUOTA } from '../common/quota-math';
import { invalidRequest } from '../relay/errors';
import { parseAlphaSearchRequest } from '../relaykit/dto/alpha-search-request';
import {
  GeneralOpenAIRequest,
  marshalGeneralOpenAIRequest,
  parseGeneralOpenAIRequest,
} from '../relaykit/dto/openai-request';
import { marshalRerankRequest, parseRerankRequest } from '../relaykit/dto/rerank';
import { FileType } from '../relaykit/types/request-meta';
import { count } from '../tokenkit/tokenizer';
import { imageTokens } from '../tokenkit/image';

const MAX_RESULT_COUNT = 128;

export interface ParsedTextRequest {
  request: Record<string, unknown>;
  model: string;
  isStream: boolean;
}

export interface ParsedRerankRequest extends ParsedTextRequest {
  documents: unknown[];
}

export type RawToolEndpoint = 'alpha/search' | 'tools/search' | 'tools/fetch';

export interface ParsedRawToolRequest extends ParsedTextRequest {
  rawBody: string;
}

export function parseGeneralTextGatewayRequest(
  value: unknown,
  endpoint: 'completions' | 'moderations' | 'edits',
): ParsedTextRequest {
  if (!isRecord(value)) throw invalidRequest('Request body must be a JSON object');
  if (value.model !== undefined && value.model !== null && typeof value.model !== 'string') {
    throw invalidRequest('model must be a string', 'model');
  }
  if (value.stream !== undefined && value.stream !== null && typeof value.stream !== 'boolean') {
    throw invalidRequest('stream must be a boolean', 'stream');
  }
  for (const field of ['max_tokens', 'max_completion_tokens', 'min_tokens']) {
    const raw = value[field];
    if (raw === undefined || raw === null) continue;
    if (!Number.isSafeInteger(raw) || (raw as number) < 0 || (raw as number) > MAX_TOKENS_LIMIT) {
      throw invalidRequest(field === 'min_tokens' ? 'min_tokens is invalid' : 'max_tokens is invalid', field);
    }
  }
  const n = value.n;
  if (n !== undefined && n !== null && (!Number.isSafeInteger(n) || (n as number) < 0 || (n as number) > MAX_RESULT_COUNT)) {
    throw invalidRequest('n is invalid', 'n');
  }

  let request: GeneralOpenAIRequest;
  try {
    request = parseGeneralOpenAIRequest(marshal(value));
  } catch (error) {
    throw invalidRequest(error instanceof Error ? error.message : 'Invalid text request');
  }
  if (endpoint === 'moderations' && request.model === '') request.model = 'text-moderation-latest';
  if (request.model === '') throw invalidRequest('model is required', 'model');
  if (endpoint === 'edits') {
    if (value.instruction !== undefined && typeof value.instruction !== 'string') {
      throw invalidRequest('instruction must be a string', 'instruction');
    }
    if (typeof request.instruction !== 'string' || request.instruction === '') {
      throw invalidRequest('field instruction is required', 'instruction');
    }
  }
  if (request.web_search_options !== undefined) {
    const size = request.web_search_options.search_context_size ?? '';
    if (size === '') request.web_search_options.search_context_size = 'medium';
    else if (size !== 'high' && size !== 'medium' && size !== 'low') {
      throw invalidRequest('invalid search_context_size, must be one of: high, medium, low', 'web_search_options');
    }
  }
  if (endpoint === 'completions' && request.prompt === '') {
    throw invalidRequest('field prompt is required', 'prompt');
  }
  if (endpoint === 'moderations' && (request.input === undefined || request.input === null || request.input === '')) {
    throw invalidRequest('field input is required', 'input');
  }
  return {
    request: marshalGeneralOpenAIRequest(request),
    model: request.model,
    isStream: request.isStream(),
  };
}

export function estimateGeneralTextPromptTokens(model: string, request: Record<string, unknown>): number {
  const dto = parseGeneralOpenAIRequest(marshal(request));
  const meta = dto.getTokenCountMeta();
  let tokens = count(model, meta.combineText ?? '');
  tokens += (meta.toolsCount ?? 0) * 8;
  tokens += (meta.messagesCount ?? 0) * 3;
  tokens += (meta.nameCount ?? 0) * 3;
  tokens += 3;
  for (const file of meta.files ?? []) {
    if (file.fileType === FileType.Image) tokens += imageTokens(model, { detail: file.detail ?? '' });
    else if (file.fileType === FileType.Audio) tokens += 256;
    else if (file.fileType === FileType.Video) tokens += 8192;
    else tokens += 4096;
  }
  return Math.min(MAX_QUOTA, tokens);
}

export function parseRawToolGatewayRequest(
  value: unknown,
  rawBody: string,
  endpoint: RawToolEndpoint,
): ParsedRawToolRequest {
  if (!isRecord(value)) throw invalidRequest('Request body must be a JSON object');
  if (rawBody.trim() === '') throw invalidRequest('request body is empty');
  if (endpoint === 'alpha/search') {
    const request = parseAlphaSearchRequest(value);
    request.rawBody = rawBody;
    if (request.model === '') throw invalidRequest('model is required', 'model');
    return { request: value, rawBody, model: request.model, isStream: false };
  }
  return {
    request: value,
    rawBody,
    model: endpoint === 'tools/search' ? DEEPSEEK_SEARCH_MODEL : DEEPSEEK_FETCH_MODEL,
    isStream: false,
  };
}

export function parseRerankGatewayRequest(value: unknown): ParsedRerankRequest {
  if (!isRecord(value)) throw invalidRequest('Request body must be a JSON object');
  const request = parseRerankRequest(value);
  if (request.query === '') throw invalidRequest('query is empty', 'query');
  if (request.documents.length === 0) throw invalidRequest('documents is empty', 'documents');
  if (request.model === '') throw invalidRequest('model is required', 'model');
  return {
    request: marshalRerankRequest(request),
    model: request.model,
    isStream: false,
    documents: request.documents,
  };
}

export function estimateRerankPromptTokens(model: string, request: Record<string, unknown>): number {
  return Math.min(MAX_QUOTA, count(model, parseRerankRequest(request).getTokenCountMeta().combineText ?? ''));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
