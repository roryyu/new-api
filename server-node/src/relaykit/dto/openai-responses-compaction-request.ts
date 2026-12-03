/**
 * The /responses/compact
 * request.
 *
 * Codex compact request parity (openai/codex commits 53d5972 and 5d6f23a): every
 * optional member is a `json.RawMessage`, so the gateway forwards what the client
 * sent without re-shaping it, and only `instructions` then `input` are counted as
 * prompt text — in that order, joined with `\n`, which is the number billed.
 */

import { jsonText } from '../kit/json';
import type { TokenCountMeta } from '../types/request-meta';
import { OpenAIResponsesRequest, marshalOpenAIResponsesRequest, type Reasoning } from './openai-request';

/** `dto.OpenAIResponsesCompactionRequest`. */
export class OpenAIResponsesCompactionRequest {
  model = '';
  /** `json.RawMessage` members: the parsed value. */
  input?: unknown;
  instructions?: unknown;
  previous_response_id = '';
  tools?: unknown;
  parallel_tool_calls?: unknown;
  reasoning?: Reasoning;
  service_tier = '';
  prompt_cache_key?: unknown;
  prompt_cache_options?: unknown;
  prompt_cache_retention?: unknown;
  text?: unknown;

  /** `GetTokenCountMeta`: the original implementation appends each present member's raw JSON bytes. */
  getTokenCountMeta(): TokenCountMeta {
    const parts: string[] = [];
    for (const value of [this.instructions, this.input]) {
      if (!hasRawBytes(value)) continue;
      parts.push(jsonText(value));
    }
    return { combineText: parts.join('\n') };
  }

  /** The original implementation's `IsStream(c *http.Request)` ignores its argument; compaction is never streamed. */
  isStream(): boolean {
    return false;
  }

  setModelName(modelName: string): void {
    if (modelName !== '') this.model = modelName;
  }
}

const COMPACTION_RAW_KEYS = [
  'input',
  'instructions',
  'tools',
  'parallel_tool_calls',
  'prompt_cache_key',
  'prompt_cache_options',
  'prompt_cache_retention',
  'text',
] as const;

/** The documented compact subset converted to `dto.OpenAIResponsesRequest`. */
export function marshalOpenAIResponsesCompactionRequest(
  request: OpenAIResponsesCompactionRequest,
): Record<string, unknown> {
  const responses = new OpenAIResponsesRequest();
  responses.model = request.model;
  responses.input = request.input;
  responses.instructions = request.instructions;
  responses.previous_response_id = request.previous_response_id;
  responses.parallel_tool_calls = request.parallel_tool_calls;
  responses.service_tier = request.service_tier;
  responses.prompt_cache_key = request.prompt_cache_key;
  responses.prompt_cache_options = request.prompt_cache_options;
  responses.prompt_cache_retention = request.prompt_cache_retention;
  return marshalOpenAIResponsesRequest(responses);
}

/**
 * `OpenAIResponsesCompactionRequest` as the original implementation's decoder leaves it. A `json.RawMessage`
 * member keeps its bytes whatever their shape, so `null` stays four bytes and still
 * counts toward the estimate; the struct-typed fields fall back to their zero value
 * when the JSON kind cannot reach them, since nothing in relaykit reports the decode
 * error. The host validator adds the `model is required` check separately.
 */
export function parseOpenAIResponsesCompactionRequest(
  body: unknown,
): OpenAIResponsesCompactionRequest {
  const request = new OpenAIResponsesCompactionRequest();
  if (!isRecord(body)) return request;
  if (typeof body.model === 'string') request.model = body.model;
  if (typeof body.previous_response_id === 'string') request.previous_response_id = body.previous_response_id;
  if (typeof body.service_tier === 'string') request.service_tier = body.service_tier;
  // The original implementation decodes *Reasoning lazily, so an array or scalar leaves the pointer nil.
  if (isRecord(body.reasoning)) request.reasoning = decodeReasoning(body.reasoning);
  for (const key of COMPACTION_RAW_KEYS) {
    if (body[key] !== undefined) request[key] = body[key];
  }
  return request;
}

/** `dto.Reasoning`: `mode` and `context` are raw members, `effort` and `summary` strings. */
function decodeReasoning(source: Record<string, unknown>): Reasoning {
  const reasoning: Reasoning = {};
  if (typeof source.effort === 'string') reasoning.effort = source.effort;
  if (typeof source.summary === 'string') reasoning.summary = source.summary;
  if (source.mode !== undefined) reasoning.mode = source.mode;
  if (source.context !== undefined) reasoning.context = source.context;
  return reasoning;
}

/** `json.RawMessage` length as the original implementation measures it: only an absent member has no bytes. */
function hasRawBytes(value: unknown): boolean {
  return value !== undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
