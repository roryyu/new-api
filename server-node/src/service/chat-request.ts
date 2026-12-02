import { MAX_TOKENS_LIMIT } from '../common/constants';
import { marshal } from '../common/json';
import { MAX_QUOTA } from '../common/quota-math';
import { invalidRequest } from '../relay/errors';
import { count } from '../tokenkit/tokenizer';
import { imageTokens } from '../tokenkit/image';

const MAX_IMAGE_COUNT = 128;

export interface ParsedChatRequest {
  request: Record<string, unknown>;
  model: string;
  messages: Record<string, unknown>[];
  isStream: boolean;
}

export function parseChatRequest(value: unknown): ParsedChatRequest {
  if (!isRecord(value)) throw invalidRequest('Request body must be a JSON object');
  if (typeof value.model !== 'string' || value.model.trim() === '') {
    throw invalidRequest('Model is required', 'model');
  }
  const messages = value.messages ?? [];
  if (!Array.isArray(messages) || !messages.every(isRecord)) {
    throw invalidRequest('Messages must be an array', 'messages');
  }
  if (messages.length === 0 && value.prefix == null && value.suffix == null) {
    throw invalidRequest('Messages must be a non-empty array', 'messages');
  }
  if (value.stream !== undefined && typeof value.stream !== 'boolean') {
    throw invalidRequest('stream must be a boolean', 'stream');
  }
  for (const field of ['max_tokens', 'max_completion_tokens', 'max_output_tokens', 'min_tokens']) {
    const raw = value[field];
    if (raw === undefined || raw === null) continue;
    if (!Number.isSafeInteger(raw) || (raw as number) < 0 || (raw as number) > MAX_TOKENS_LIMIT) {
      throw invalidRequest(`${field} is invalid`, field);
    }
  }
  const n = value.n;
  if (n !== undefined && n !== null && (!Number.isSafeInteger(n) || (n as number) < 0 || (n as number) > MAX_IMAGE_COUNT)) {
    throw invalidRequest('n is invalid', 'n');
  }
  return {
    request: value,
    model: value.model,
    messages,
    isStream: value.stream === true,
  };
}

export function estimateChatPromptTokens(model: string, request: Record<string, unknown>): number {
  const textParts: string[] = [];
  let imageCount = 0;
  let imageCost = 0;
  collectMessages(request.messages, model, textParts, (detail) => {
    imageCount += 1;
    imageCost += imageTokens(model, { detail });
  });
  if (request.tools !== undefined) textParts.push(marshal(request.tools));
  if (request.tool_choice !== undefined) textParts.push(marshal(request.tool_choice));
  if (request.response_format !== undefined) textParts.push(marshal(request.response_format));
  return Math.min(MAX_QUOTA, count(model, textParts.join('\n')) + imageCost + (imageCount > 0 ? 3 * imageCount : 0));
}

function collectMessages(
  value: unknown,
  model: string,
  textParts: string[],
  addImage: (detail: string) => void,
): void {
  if (!Array.isArray(value)) return;
  for (const message of value) {
    if (!isRecord(message)) continue;
    collectContent(message.content, model, textParts, addImage);
    if (typeof message.name === 'string') textParts.push(message.name);
    if (message.tool_calls !== undefined) textParts.push(marshal(message.tool_calls));
    if (typeof message.tool_call_id === 'string') textParts.push(message.tool_call_id);
  }
}

function collectContent(
  value: unknown,
  model: string,
  textParts: string[],
  addImage: (detail: string) => void,
): void {
  if (typeof value === 'string') {
    textParts.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const part of value) collectContent(part, model, textParts, addImage);
    return;
  }
  if (!isRecord(value)) return;
  if (value.type === 'image_url' || value.type === 'input_image') {
    const image = isRecord(value.image_url) ? value.image_url : value;
    addImage(typeof image.detail === 'string' ? image.detail : '');
    return;
  }
  if (typeof value.text === 'string') textParts.push(value.text);
  if (value.input_text !== undefined) collectContent(value.input_text, model, textParts, addImage);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
