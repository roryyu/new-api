/**
 * The /responses/compact response envelope.
 *
 * `created_at` is the original implementation's lenient `IntValue`, so a provider that answers `"1768488160"`
 * or `1768488160.9` still yields a usable timestamp, and `error` goes through the
 * same dynamic reading as every other OpenAI-format response.
 */

import type { OpenAiError } from '../types/error';
import { getOpenAiError, type Usage } from './openai-response';
import { toIntValue } from './values';

/** `dto.OpenAIResponsesCompactionResponse`. */
export interface OpenAIResponsesCompactionResponse {
  id: string;
  object: string;
  /** `IntValue`: an int, a float truncated toward zero, or a numeric string. */
  created_at: number;
  /** `json.RawMessage`: the parsed value. */
  output?: unknown;
  usage?: Usage | null;
  /** `any`, `omitempty`. */
  error?: unknown;
}

/** `GetOpenAIError`. */
export function getResponsesCompactionOpenAiError(
  response: OpenAIResponsesCompactionResponse,
): OpenAiError | null {
  return getOpenAiError(response.error);
}

/** Validate the concrete fields that the original implementation's typed decoder rejects before forwarding. */
export function validateOpenAIResponsesCompactionResponse(body: unknown): void {
  if (body === null) return;
  if (!isRecord(body)) throw new TypeError('compaction response must be an object');
  validateString(body.id);
  validateString(body.object);
  if (body.created_at !== undefined && body.created_at !== null) toIntValue(body.created_at);
  validateUsage(body.usage, new Set());
}

function validateUsage(value: unknown, seen: Set<object>): void {
  const usage = validateRecord(value, 'usage', seen);
  if (usage === null) return;
  for (const field of [
    'prompt_tokens',
    'completion_tokens',
    'total_tokens',
    'prompt_cache_hit_tokens',
    'input_tokens',
    'output_tokens',
    'claude_cache_creation_5_m_tokens',
    'claude_cache_creation_1_h_tokens',
  ]) {
    validateInteger(usage[field]);
  }
  validateString(usage.usage_semantic);
  validateString(usage.usage_source);
  validateInputTokenDetails(usage.prompt_tokens_details, seen);
  validateInputTokenDetails(usage.input_tokens_details, seen);
  validateOutputTokenDetails(usage.completion_tokens_details, seen);
  validateOutputTokenDetails(usage.output_tokens_details, seen);
  validateBillingUsage(usage.billing_usage, seen);
}

function validateInputTokenDetails(value: unknown, seen: Set<object>): void {
  const details = validateRecord(value, 'input token details', seen);
  if (details === null) return;
  for (const field of [
    'cached_tokens',
    'cached_creation_tokens',
    'cache_write_tokens',
    'text_tokens',
    'audio_tokens',
    'image_tokens',
    'cache_creation_input_tokens',
  ]) {
    validateInteger(details[field]);
  }
  validateCachedTokenDetails(details.cached_tokens_details, seen);
  validateCacheWriteTokenDetails(details.cache_write_tokens_details, seen);
}

function validateCachedTokenDetails(value: unknown, seen: Set<object>): void {
  const details = validateRecord(value, 'cached token details', seen);
  if (details === null) return;
  for (const field of ['text_tokens', 'image_tokens', 'audio_tokens']) validateInteger(details[field]);
}

function validateCacheWriteTokenDetails(value: unknown, seen: Set<object>): void {
  const details = validateRecord(value, 'cache write token details', seen);
  if (details === null) return;
  validateInteger(details.ttl_30m_tokens);
  validateInteger(details.ttl_12h_tokens);
}

function validateOutputTokenDetails(value: unknown, seen: Set<object>): void {
  const details = validateRecord(value, 'output token details', seen);
  if (details === null) return;
  for (const field of ['text_tokens', 'audio_tokens', 'image_tokens', 'reasoning_tokens']) {
    validateInteger(details[field]);
  }
}

function validateBillingUsage(value: unknown, seen: Set<object>): void {
  const usage = validateRecord(value, 'billing usage', seen);
  if (usage === null) return;
  validateString(usage.source);
  validateString(usage.semantic);
  validateBoolean(usage.estimated);
  validateUsage(usage.openai_usage, seen);
  validateClaudeUsage(usage.claude_usage, seen);
  validateGeminiUsageMetadata(usage.gemini_usage_metadata, seen);
}

function validateClaudeUsage(value: unknown, seen: Set<object>): void {
  const usage = validateRecord(value, 'claude usage', seen);
  if (usage === null) return;
  for (const field of [
    'input_tokens',
    'cache_creation_input_tokens',
    'cache_read_input_tokens',
    'output_tokens',
    'claude_cache_creation_5_m_tokens',
    'claude_cache_creation_1_h_tokens',
  ]) {
    validateInteger(usage[field]);
  }
  const cacheCreation = validateRecord(usage.cache_creation, 'claude cache creation usage', seen);
  if (cacheCreation !== null) {
    validateInteger(cacheCreation.ephemeral_5m_input_tokens);
    validateInteger(cacheCreation.ephemeral_1h_input_tokens);
  }
  const serverToolUse = validateRecord(usage.server_tool_use, 'claude server tool use', seen);
  if (serverToolUse !== null) {
    for (const field of ['web_search_requests', 'web_fetch_requests', 'code_execution_requests', 'tool_search_requests']) {
      validateInteger(serverToolUse[field]);
    }
  }
  validateBillingUsage(usage.billing_usage, seen);
}

function validateGeminiUsageMetadata(value: unknown, seen: Set<object>): void {
  const usage = validateRecord(value, 'gemini usage metadata', seen);
  if (usage === null) return;
  for (const field of [
    'promptTokenCount',
    'toolUsePromptTokenCount',
    'candidatesTokenCount',
    'totalTokenCount',
    'thoughtsTokenCount',
    'cachedContentTokenCount',
  ]) {
    validateInteger(usage[field]);
  }
  for (const field of ['promptTokensDetails', 'toolUsePromptTokensDetails', 'candidatesTokensDetails']) {
    const details = usage[field];
    if (details === undefined || details === null) continue;
    if (!Array.isArray(details)) throw new TypeError('gemini token details must be an array');
    for (const item of details) {
      const detail = validateRecord(item, 'gemini token details', seen);
      if (detail === null) continue;
      validateString(detail.modality);
      validateInteger(detail.tokenCount);
    }
  }
  validateBillingUsage(usage.billing_usage, seen);
}

function validateRecord(value: unknown, name: string, seen: Set<object>): Record<string, unknown> | null {
  if (value === undefined || value === null) return null;
  if (!isRecord(value)) throw new TypeError(`${name} must be an object`);
  if (seen.has(value)) return null;
  seen.add(value);
  return value;
}

function validateString(value: unknown): void {
  if (value !== undefined && value !== null && typeof value !== 'string') {
    throw new TypeError('expected string');
  }
}

function validateBoolean(value: unknown): void {
  if (value !== undefined && value !== null && typeof value !== 'boolean') {
    throw new TypeError('expected boolean');
  }
}

function validateInteger(value: unknown): void {
  if (value === undefined || value === null) return;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < -(2 ** 63) || value >= 2 ** 63) {
    throw new TypeError('expected integer');
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** `OpenAIResponsesCompactionResponse` from a body read as JSON. */
export function parseOpenAIResponsesCompactionResponse(body: unknown): OpenAIResponsesCompactionResponse {
  const source = typeof body === 'object' && body !== null && !Array.isArray(body) ? body : {};
  const member = source as Record<string, unknown>;
  const response: OpenAIResponsesCompactionResponse = {
    id: typeof member.id === 'string' ? member.id : '',
    object: typeof member.object === 'string' ? member.object : '',
    // A value the original implementation's IntValue rejects leaves the field at its zero value, because
    // encoding/json keeps decoding past a type error and reports it afterwards.
    created_at: safeIntValue(member.created_at),
    output: member.output,
    usage: member.usage as Usage | null | undefined,
    error: member.error,
  };
  return response;
}

function safeIntValue(value: unknown): number {
  try {
    return toIntValue(value);
  } catch {
    return 0;
  }
}
