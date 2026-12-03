/**
 * The OpenAI-format response DTOs.
 *
 * These are the shapes a provider answers with, plus the predicates and
 * accessors the relay reads off them. Field names follow the house convention
 * (`PromptTokens` becomes `promptTokens`); the wire keys live in the field
 * tables written separately, so nothing here serialises itself.
 *
 * A `json.RawMessage` or `any` field holds the parsed JSON value: `undefined`
 * means the provider omitted it and an explicit `null` means it sent null, the
 * distinction the original implementation keeps by leaving a nil pointer or a nil `any`. An embedded
 * struct (`Usage`, `Message`) is flattened into the interface or typed by its
 * own declaration, because TypeScript has no embedding.
 */

import { formatGoValue } from '../kit/go-format';
import { jsonType, memberToString, objectMember } from '../kit/json';
import type { OpenAiError } from '../types/error';
// Owned by sibling DTOs: `BillingUsage` (`billing-usage.ts`) and the request-side
// types the original implementation embeds or references here, used through their camelCase port names.
import type { BillingUsage } from './billing-usage';
import type { Message, Reasoning } from './openai-request';

/** `ResponsesOutputTypeImageGenerationCall`. */
export const ResponsesOutputTypeImageGenerationCall = 'image_generation_call';

/** `dto.SimpleResponse` — the embedded `Usage` is spread inline. */
export interface SimpleResponse extends Usage {
  /** `any`. */
  error?: unknown;
}

/** `SimpleResponse.GetOpenAIError`. */
export function getSimpleResponseOpenAiError(response: SimpleResponse): OpenAiError | null {
  return getOpenAiError(response.error);
}

/** `dto.TextResponse`. */
export interface TextResponse extends Usage {
  id: string;
  object: string;
  created: number;
  model: string;
  choices: OpenAITextResponseChoice[];
}

/** `dto.OpenAITextResponseChoice` — `message` is the request-side `Message`. */
export interface OpenAITextResponseChoice {
  index: number;
  message: Message;
  finishReason: string;
}

/** `dto.OpenAITextResponse`. */
export interface OpenAITextResponse extends Usage {
  id: string;
  model: string;
  object: string;
  /** `any`: a number for OpenAI, a string for some providers. */
  created?: unknown;
  choices: OpenAITextResponseChoice[];
  /** `any`, `omitempty`. */
  error?: unknown;
}

/** `OpenAITextResponse.GetOpenAIError`. */
export function getOpenAiTextResponseOpenAiError(response: OpenAITextResponse): OpenAiError | null {
  return getOpenAiError(response.error);
}

/** `dto.OpenAIEmbeddingResponseItem`. */
export interface OpenAIEmbeddingResponseItem {
  object: string;
  index: number;
  embedding: number[];
}

/** `dto.OpenAIEmbeddingResponse`. */
export interface OpenAIEmbeddingResponse extends Usage {
  object: string;
  data: OpenAIEmbeddingResponseItem[];
  model: string;
}

/** `dto.FlexibleEmbeddingResponseItem` — `embedding` is `any`. */
export interface FlexibleEmbeddingResponseItem {
  object: string;
  index: number;
  embedding?: unknown;
}

/** `dto.FlexibleEmbeddingResponse`. */
export interface FlexibleEmbeddingResponse {
  object: string;
  data: FlexibleEmbeddingResponseItem[];
  model: string;
  usage: Usage;
}

/** `dto.ChatCompletionsStreamResponseChoice`. */
export interface ChatCompletionsStreamResponseChoice {
  delta: ChatCompletionsStreamResponseChoiceDelta;
  /** `*any`: the box keeps a present-but-null value apart from an absent one. */
  logprobs?: { value: unknown } | null;
  finishReason?: string | null;
  index: number;
}

/** `dto.ChatCompletionsStreamResponseChoiceDelta`. */
export interface ChatCompletionsStreamResponseChoiceDelta {
  content?: string | null;
  reasoningContent?: string | null;
  reasoning?: string | null;
  role: string;
  toolCalls?: ToolCallResponse[];
  /**
   * `json.RawMessage`. An OpenAI-compatible streaming extension supported
   * by providers such as OpenRouter, kept so streaming URL citations survive a
   * Claude round-trip.
   */
  annotations?: unknown;
}

/** `ChatCompletionsStreamResponseChoiceDelta.SetContentString`. */
export function setDeltaContentString(delta: ChatCompletionsStreamResponseChoiceDelta, content: string): void {
  delta.content = content;
}

/** `ChatCompletionsStreamResponseChoiceDelta.GetContentString`. */
export function getDeltaContentString(delta: ChatCompletionsStreamResponseChoiceDelta): string {
  if (delta.content === undefined || delta.content === null) return '';
  return delta.content;
}

/** `ChatCompletionsStreamResponseChoiceDelta.GetReasoningContent`. */
export function getDeltaReasoningContent(delta: ChatCompletionsStreamResponseChoiceDelta): string {
  const { reasoningContent, reasoning } = delta;
  if (isNil(reasoningContent) && isNil(reasoning)) return '';
  // A present-but-empty reasoning_content still answers "", as the original implementation's nil check does.
  if (!isNil(reasoningContent)) return reasoningContent;
  return reasoning as string;
}

/** `ChatCompletionsStreamResponseChoiceDelta.SetReasoningContent`. */
export function setDeltaReasoningContent(delta: ChatCompletionsStreamResponseChoiceDelta, content: string): void {
  delta.reasoningContent = content;
}

/** `dto.ToolCallResponse`. */
export interface ToolCallResponse {
  /** Absent only outside a chat completion chunk object, where the original implementation leaves it nil. */
  index?: number;
  id: string;
  /** `any`. */
  type?: unknown;
  function: FunctionResponse;
}

/** `ToolCallResponse.SetIndex`. */
export function setToolCallIndex(call: ToolCallResponse, index: number): void {
  call.index = index;
}

/** `dto.FunctionResponse`. */
export interface FunctionResponse {
  description: string;
  name: string;
  /** `any`, the request-side field. */
  parameters?: unknown;
  /** The response-side field: the arguments as the provider wrote them. */
  arguments: string;
}

/** `dto.ChatCompletionsStreamResponse`. */
export interface ChatCompletionsStreamResponse {
  id: string;
  object: string;
  created: number;
  model: string;
  systemFingerprint?: string | null;
  choices: ChatCompletionsStreamResponseChoice[];
  usage?: Usage | null;
}

/** `ChatCompletionsStreamResponse.IsFinished`. */
export function isChatStreamFinished(response: ChatCompletionsStreamResponse): boolean {
  if (response.choices.length === 0) return false;
  const finishReason = response.choices[0].finishReason;
  return finishReason !== undefined && finishReason !== null && finishReason !== '';
}

/** `ChatCompletionsStreamResponse.IsToolCall`. */
export function isChatStreamToolCall(response: ChatCompletionsStreamResponse): boolean {
  if (response.choices.length === 0) return false;
  return (response.choices[0].delta.toolCalls?.length ?? 0) > 0;
}

/** `ChatCompletionsStreamResponse.GetFirstToolCall`. */
export function getFirstToolCall(response: ChatCompletionsStreamResponse): ToolCallResponse | null {
  if (!isChatStreamToolCall(response)) return null;
  return response.choices[0].delta.toolCalls![0];
}

/** `ChatCompletionsStreamResponse.ClearToolCalls`. */
export function clearToolCalls(response: ChatCompletionsStreamResponse): void {
  if (!isChatStreamToolCall(response)) return;
  for (const choice of response.choices) {
    for (const call of choice.delta.toolCalls!) {
      call.id = '';
      call.type = null;
      call.function.name = '';
    }
  }
}

/**
 * `ChatCompletionsStreamResponse.Copy` — the original implementation copies the choices slice and shares
 * every choice, so the nested delta and its tool calls stay the same objects.
 */
export function copyChatStreamResponse(response: ChatCompletionsStreamResponse): ChatCompletionsStreamResponse {
  return {
    id: response.id,
    object: response.object,
    created: response.created,
    model: response.model,
    systemFingerprint: response.systemFingerprint,
    choices: [...response.choices],
    usage: response.usage,
  };
}

/** `ChatCompletionsStreamResponse.GetSystemFingerprint`. */
export function getSystemFingerprint(response: ChatCompletionsStreamResponse): string {
  if (isNil(response.systemFingerprint)) return '';
  return response.systemFingerprint as string;
}

/** `ChatCompletionsStreamResponse.SetSystemFingerprint`. */
export function setSystemFingerprint(response: ChatCompletionsStreamResponse, fingerprint: string): void {
  response.systemFingerprint = fingerprint;
}

/** `dto.ChatCompletionsStreamResponseSimple`. */
export interface ChatCompletionsStreamResponseSimple {
  choices: ChatCompletionsStreamResponseChoice[];
  usage?: Usage | null;
}

/** `dto.CompletionsStreamResponse`. */
export interface CompletionsStreamResponse {
  choices: { text: string; finishReason: string }[];
}

/** `dto.Usage`. */
export interface Usage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  promptCacheHitTokens: number;
  usageSemantic: string;
  usageSource: string;
  billingUsage?: BillingUsage | null;
  promptTokensDetails: InputTokenDetails;
  completionTokenDetails: OutputTokenDetails;
  inputTokens: number;
  outputTokens: number;
  inputTokensDetails?: InputTokenDetails | null;
  outputTokensDetails?: OutputTokenDetails | null;
  // claude cache 1h
  claudeCacheCreation5mTokens: number;
  claudeCacheCreation1hTokens: number;
  /** `any` — the OpenRouter cost field. */
  cost?: unknown;
}

/** `dto.OpenAIVideoResponse`. */
export interface OpenAIVideoResponse {
  id: string;
  object: string;
  bytes: number;
  createdAt: number;
  expiresAt: number;
  filename: string;
  purpose: string;
}

/** `dto.InputTokenDetails`. */
export interface InputTokenDetails {
  cachedTokens: number;
  cachedTokensDetails?: CachedTokenDetails | null;
  cachedCreationTokens: number;
  /**
   * OpenAI's native cache-write count, reported as
   * `prompt_tokens_details.cache_write_tokens` (Chat Completions) or
   * `input_tokens_details.cache_write_tokens` (Responses). Billed at the
   * cache-creation price.
   */
  cacheWriteTokens: number;
  /** Splits `cacheWriteTokens` by cache lifetime. */
  cacheWriteTokensDetails?: CacheWriteTokenDetails | null;
  textTokens: number;
  audioTokens: number;
  imageTokens: number;
  /**
   * Already included in `prompt_tokens`. Billing takes the larger of this,
   * `cacheWriteTokens` and `cachedCreationTokens`, never their sum.
   */
  cacheCreationInputTokens: number;
}

/**
 * `dto.CacheWriteTokenDetails` — OpenAI's split of cache writes by lifetime.
 * The two counts do not overlap and sum to `cache_write_tokens`.
 */
export interface CacheWriteTokenDetails {
  ttl30mTokens: number;
  ttl12hTokens: number;
}

/** `CacheWriteTokenDetails.HasTokens`, including the original implementation's answer for a nil receiver. */
export function hasCacheWriteTokens(details: CacheWriteTokenDetails | null | undefined): boolean {
  if (isNil(details)) return false;
  return details.ttl30mTokens !== 0 || details.ttl12hTokens !== 0;
}

/**
 * `dto.CachedTokenDetails` — subsets of `cached_tokens`. The pointers separate
 * an unreported modality from an explicitly reported zero.
 */
export interface CachedTokenDetails {
  textTokens?: number | null;
  imageTokens?: number | null;
  audioTokens?: number | null;
}

/** `CachedTokenDetails.HasTokens`, including the original implementation's answer for a nil receiver. */
export function hasCachedTokens(details: CachedTokenDetails | null | undefined): boolean {
  if (isNil(details)) return false;
  return (
    hasReportedTokens(details.textTokens) ||
    hasReportedTokens(details.imageTokens) ||
    hasReportedTokens(details.audioTokens)
  );
}

function hasReportedTokens(value: number | null | undefined): boolean {
  return !isNil(value) && value !== 0;
}

/** `InputTokenDetails.Clone` — the nested details become fresh objects. */
export function cloneInputTokenDetails(details: InputTokenDetails): InputTokenDetails {
  const cloned: InputTokenDetails = { ...details };
  if (!isNil(cloned.cachedTokensDetails)) {
    // The original implementation copies each pointer field too, so no count is shared with the original.
    cloned.cachedTokensDetails = { ...cloned.cachedTokensDetails };
  }
  if (!isNil(cloned.cacheWriteTokensDetails)) {
    cloned.cacheWriteTokensDetails = { ...cloned.cacheWriteTokensDetails };
  }
  return cloned;
}

/**
 * `InputTokenDetails.CacheCreationTokensTotal` — the cache-write count whichever
 * field the upstream reported it in. Claude-derived conversions populate
 * `cachedCreationTokens`, OpenAI reports `cacheWriteTokens`, and OpenAI-compatible
 * explicit cache reports `cacheCreationInputTokens`; all bill at the
 * cache-creation price. The larger value wins so the same tokens are never
 * double-counted, and a negative upstream value clamps to zero so it cannot
 * lower a charge.
 */
export function cacheCreationTokensTotal(details: InputTokenDetails): number {
  const total = Math.max(details.cacheWriteTokens, details.cachedCreationTokens, details.cacheCreationInputTokens);
  if (total < 0) return 0;
  return total;
}

/**
 * `InputTokenDetails.CacheWrite12hTokens` — the 12-hour subset of the cache
 * writes, bounded by the total so it never bills more writes than were reported.
 */
export function cacheWrite12hTokens(details: InputTokenDetails): number {
  const parts = details.cacheWriteTokensDetails;
  if (isNil(parts)) return 0;
  return Math.min(Math.max(parts.ttl12hTokens, 0), cacheCreationTokensTotal(details));
}

/** `dto.OutputTokenDetails`. */
export interface OutputTokenDetails {
  textTokens: number;
  audioTokens: number;
  imageTokens: number;
  reasoningTokens: number;
}

/** `dto.OpenAIResponsesResponse`. */
export interface OpenAIResponsesResponse {
  id: string;
  object: string;
  /** `IntValue`: an int, a float truncated toward zero, or a numeric string. */
  createdAt: number;
  status?: unknown;
  /** `any`, `omitempty`. */
  error?: unknown;
  incompleteDetails?: IncompleteDetails | null;
  instructions?: unknown;
  maxOutputTokens: number;
  model: string;
  output: ResponsesOutput[];
  parallelToolCalls: boolean;
  previousResponseId?: unknown;
  reasoning?: Reasoning | null;
  store: boolean;
  temperature: number;
  toolChoice?: unknown;
  tools: Record<string, unknown>[];
  topP: number;
  truncation?: unknown;
  usage?: Usage | null;
  user?: unknown;
  metadata?: unknown;
}

/** `OpenAIResponsesResponse.GetOpenAIError`. */
export function getResponsesResponseOpenAiError(response: OpenAIResponsesResponse): OpenAiError | null {
  return getOpenAiError(response.error);
}

/** `dto.IncompleteDetails`. */
export interface IncompleteDetails {
  reason: string;
}

/** `dto.ResponsesOutput`. */
export interface ResponsesOutput {
  type: string;
  id: string;
  status: string;
  role: string;
  content: ResponsesOutputContent[];
  summary?: ResponsesReasoningSummaryPart[];
  quality: string;
  size: string;
  result: string;
  callId: string;
  name: string;
  namespace: string;
  arguments?: unknown;
  input?: unknown;
  action?: unknown;
  queries?: unknown;
  results?: unknown;
  sources?: unknown;
  code?: unknown;
  outputs?: unknown;
  containerId: string;
  pendingSafetyChecks?: unknown;
  caller?: unknown;
  serverLabel: string;
  output?: unknown;
  /** Wire key `error`, renamed to keep it apart from a protocol error. */
  itemError?: unknown;
  approvalRequestId: string;
  mcpTools?: unknown;
}

/**
 * `ResponsesOutput.MarshalJSON` — hosted-tool variants stay inside their
 * protocol-specific schemas, because the fields of messages, images and function
 * calls must not leak into `web_search_call`, `mcp_call` or `custom_tool_call`.
 * The keys are the original implementation's tags: these bodies come from anonymous structs inside the
 * marshaler rather than the orchestrator's field tables. The default and
 * `reasoning` branches cover the original implementation's type alias, which keeps every field; a value
 * with no bytes is left out there as the original implementation omits an empty `json.RawMessage`, so
 * those branches still need the field table to apply `omitempty` per type.
 */
export function marshalResponsesOutput(output: ResponsesOutput): Record<string, unknown> {
  switch (output.type) {
    case 'custom_tool_call': {
      let input = output.input;
      // The original implementation substitutes the empty JSON string when no raw bytes came through.
      if (isEmptyRaw(input)) input = '';
      const body: Record<string, unknown> = {
        type: output.type,
        call_id: output.callId,
        name: output.name,
        input,
      };
      if (output.id !== '') body.id = output.id;
      if (output.status !== '') body.status = output.status;
      if (output.namespace !== '') body.namespace = output.namespace;
      return body;
    }
    case 'web_search_call': {
      const body: Record<string, unknown> = { type: output.type, id: output.id };
      if (output.status !== '') body.status = output.status;
      if (!isEmptyRaw(output.action)) body.action = output.action;
      return body;
    }
    case 'mcp_call': {
      const body: Record<string, unknown> = {
        type: output.type,
        id: output.id,
        name: output.name,
        server_label: output.serverLabel,
        arguments: isEmptyRaw(output.arguments) ? null : output.arguments,
      };
      if (output.status !== '') body.status = output.status;
      if (!isEmptyRaw(output.output)) body.output = output.output;
      if (!isEmptyRaw(output.itemError)) body.error = output.itemError;
      if (output.approvalRequestId !== '') body.approval_request_id = output.approvalRequestId;
      return body;
    }
    default: {
      const body: Record<string, unknown> = { ...output };
      delete body.itemError;
      if (!isEmptyRaw(output.itemError)) body.error = output.itemError;
      // summary is required on a reasoning item, even before any summary text exists.
      if (output.type === 'reasoning' && (output.summary === undefined || output.summary.length === 0)) {
        body.summary = [];
      }
      return body;
    }
  }
}

/**
 * `NormalizeResponsesWebSearchAction` — validate and canonicalize the Responses
 * `web_search_call` action union. Claude emits `{ query }`; the Responses form
 * additionally requires a discriminator. The result uses wire keys, since the original implementation
 * builds it from anonymous structs whose tags are the only shape left.
 */
export function normalizeResponsesWebSearchAction(raw: unknown): Record<string, unknown> {
  const query = trimMember(raw, 'query');
  const url = trimMember(raw, 'url');
  const pattern = trimMember(raw, 'pattern');
  const sources = objectMember(raw, 'sources');
  const queries = readQueries(raw);
  let type = trimMember(raw, 'type');
  if (type === '' && (query !== '' || queries.length > 0)) type = 'search';

  switch (type) {
    case 'search': {
      if (query === '' && queries.length === 0) {
        throw new Error(`Responses web-search action ${type} requires query or queries`);
      }
      if (!isEmptyRaw(sources) && jsonType(sources) !== 'array') {
        throw new Error('Responses web-search action sources must be an array');
      }
      const canonical: Record<string, unknown> = { type };
      if (query !== '') canonical.query = query;
      if (queries.length > 0) canonical.queries = queries;
      if (!isEmptyRaw(sources)) canonical.sources = sources;
      return canonical;
    }
    case 'open_page':
      if (url === '') throw new Error(`Responses web-search action ${type} requires url`);
      return { type, url };
    case 'find':
    case 'find_in_page':
      if (url === '' || pattern === '') {
        throw new Error(`Responses web-search action ${type} requires url and pattern`);
      }
      return { type: 'find_in_page', url, pattern };
    default:
      throw new Error(`unsupported Responses web-search action type ${type}`);
  }
}

function trimMember(body: unknown, key: string): string {
  return memberToString(body, key).trim();
}

/**
 * The original implementation decodes `queries` into `[]string`, so a non-string element fails the whole
 * unmarshal before any trimming happens; an absent member stays nil, which
 * re-marshals as absent. An entry that trims to nothing is rejected at its index
 */
function readQueries(body: unknown): string[] {
  const value = objectMember(body, 'queries');
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    throw new TypeError(`json: cannot unmarshal ${jsonType(value)} into Go value of type []string`);
  }
  return value.map((item, index) => {
    if (typeof item !== 'string') {
      throw new TypeError(`json: cannot unmarshal ${jsonType(item)} into Go value of type string`);
    }
    const trimmed = item.trim();
    if (trimmed === '') throw new Error(`Responses web-search action queries[${index}] must not be empty`);
    return trimmed;
  });
}

/** `ResponsesOutput.ArgumentsString`. */
export function responsesOutputArgumentsString(output: ResponsesOutput | null | undefined): string {
  if (isNil(output)) return '';
  return responsesArgumentsString(output.arguments);
}

/** `ResponsesArgumentsString`. */
export function responsesArgumentsString(arguments_: unknown): string {
  return memberToString({ arguments: arguments_ }, 'arguments');
}

/** `dto.ResponsesOutputContent` — the annotation elements are `any`. */
export interface ResponsesOutputContent {
  type: string;
  text: string;
  annotations: unknown[];
}

/** `dto.ResponsesReasoningSummaryPart`. */
export interface ResponsesReasoningSummaryPart {
  type: string;
  text: string;
}

/** `dto.BuildInTool*`. */
export const BuildInToolWebSearchPreview = 'web_search_preview';
export const BuildInToolWebSearch = 'web_search';
export const BuildInToolFileSearch = 'file_search';
export const BuildInToolGoogleSearch = 'google_search';
export const BuildInToolImageGeneration = 'image_generation';

/** `dto.BuildInCall*`. */
export const BuildInCallWebSearchCall = 'web_search_call';
export const BuildInCallFileSearchCall = 'file_search_call';
export const BuildInCallFunctionCall = 'function_call';
export const BuildInCallToolUse = 'tool_use';

/** `dto.ResponsesOutputTypeItem*`. */
export const ResponsesOutputTypeItemAdded = 'response.output_item.added';
export const ResponsesOutputTypeItemDone = 'response.output_item.done';

/** `dto.ResponsesStreamResponse` — a /v1/responses streaming event. */
export interface ResponsesStreamResponse {
  type: string;
  response?: OpenAIResponsesResponse | null;
  code: string;
  message: string;
  param: string;
  delta: string;
  arguments?: string | null;
  input?: string | null;
  name: string;
  text?: string | null;
  item?: ResponsesOutput | null;
  sequenceNumber?: number | null;
  annotation?: unknown;
  annotationIndex?: number | null;
  obfuscation: string;
  // - response.function_call_arguments.delta
  // - response.function_call_arguments.done
  // - response.custom_tool_call_input.delta
  // - response.custom_tool_call_input.done
  outputIndex?: number | null;
  contentIndex?: number | null;
  summaryIndex?: number | null;
  itemId: string;
  part?: ResponsesReasoningSummaryPart | null;
}

/** `GetOpenAIError` — pull an OpenAI error out of a dynamically typed field. */
export function getOpenAiError(errorField: unknown): OpenAiError | null {
  if (errorField === undefined || errorField === null) return null;

  // The original implementation's first two cases match a value or pointer of the concrete
  // `types.OpenAIError` type, which only code built it can carry; a body parsed
  // from JSON is always a map. `asOpenAiError` marks such a value.
  if (isRecord(errorField) && errorField.__openAiError === true) {
    const copied: OpenAiError = {
      message: typeof errorField.message === 'string' ? errorField.message : '',
      type: typeof errorField.type === 'string' ? errorField.type : '',
      param: typeof errorField.param === 'string' ? errorField.param : '',
      code: Object.hasOwn(errorField, 'code') ? errorField.code : null,
    };
    if (errorField.metadata !== undefined) copied.metadata = errorField.metadata;
    return copied;
  }

  if (typeof errorField === 'string') {
    return { message: errorField, type: 'error', param: '', code: '' };
  }

  if (isRecord(errorField)) {
    // A body decoded from JSON: each member is taken only when it fits, and a
    // present `code` of any kind is copied as-is, including null.
    return {
      message: typeof errorField.message === 'string' ? errorField.message : '',
      type: typeof errorField.type === 'string' ? errorField.type : '',
      param: typeof errorField.param === 'string' ? errorField.param : '',
      code: Object.hasOwn(errorField, 'code') ? errorField.code : null,
    };
  }

  return { message: formatGoValue(errorField), type: 'unknown_error', param: '', code: '' };
}

/**
 * Tag an `OpenAiError` built in code so `getOpenAiError` reads it as the original implementation's
 * concrete `types.OpenAIError` instead of an unknown value.
 */
export function asOpenAiError(error: OpenAiError): OpenAiError {
  return { ...error, __openAiError: true } as OpenAiError;
}

/** The original implementation's `len(raw) == 0`: an absent field and JSON `null` both count as empty bytes. */
function isEmptyRaw(value: unknown): boolean {
  return value === undefined || value === null;
}

function isNil<T>(value: T | null | undefined): value is null | undefined {
  return value === null || value === undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
