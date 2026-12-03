/**
 * The Gemini native protocol DTOs.
 *
 * Two things about this file drive everything else:
 *
 * - the original implementation accepts both camelCase and snake_case for most fields, because the
 *   gateway fronts both the native Gemini JSON and bodies converted from other
 *   protocols. The snake branches below are not aliases that may be dropped: a
 *   client sending `max_output_tokens` must still get that value upstream.
 * - `getTokenCountMeta` output is the text actually billed, so the collection
 *   order and the `\n` join are an accounting invariant rather than formatting.
 *
 * Wire keys come from the field tables the orchestrator owns, so nothing here
 * serialises itself and no table is declared. Where the original implementation keeps raw bytes in a
 * `json.RawMessage`, this port keeps the parsed value (`unknown`), which is why
 * "is present" checks read as `!== undefined` or `!== null`.
 */

import { jsonText } from '../kit/json';
import type { FileSource } from '../types/file-source';
import { newFileSourceFromData } from '../types/file-source';
import type { FileMeta, FileType, TokenCountMeta } from '../types/request-meta';
import { FileType as FileTypeConst } from '../types/request-meta';
import type { BillingUsage } from './billing-usage';
import { billingUsageFrom } from './usage-merge';

/** `dto.GeminiChatRequest`. */
export interface GeminiChatRequest {
  /** For batch requests. */
  requests?: GeminiChatRequest[];
  contents: GeminiChatContent[] | null;
  safetySettings?: GeminiChatSafetySettings[];
  generationConfig: GeminiChatGenerationConfig;
  tools?: unknown;
  toolConfig?: ToolConfig;
  systemInstructions?: GeminiChatContent;
  cachedContent?: string;
  continuationToken?: unknown;
}

/** `dto.ToolConfig`. */
export interface ToolConfig {
  functionCallingConfig?: FunctionCallingConfig;
  retrievalConfig?: RetrievalConfig;
  includeServerSideToolInvocations?: boolean;
}

/** `dto.FunctionCallingConfig`. */
export interface FunctionCallingConfig {
  mode?: FunctionCallingConfigMode;
  allowedFunctionNames?: string[];
  streamFunctionCallArguments?: boolean;
}

/** `dto.FunctionCallingConfigMode` — a free-form string. */
export type FunctionCallingConfigMode = string;

/** `dto.RetrievalConfig`. */
export interface RetrievalConfig {
  latLng?: LatLng;
  languageCode?: string;
}

/** `dto.LatLng`. */
export interface LatLng {
  latitude?: number;
  longitude?: number;
}

/** `dto.MediaResolution` — a level name such as `MEDIA_RESOLUTION_HIGH`. */
export type MediaResolution = string;

/** `dto.GeminiThinkingConfig`. */
export interface GeminiThinkingConfig {
  includeThoughts?: boolean;
  thinkingBudget?: number;
  // TODO Conflict with thinkingBudget.
  thinkingLevel?: string;
}

/** `dto.GeminiInlineData`. */
export interface GeminiInlineData {
  mimeType: string;
  data: string;
}

/** `dto.FunctionCall`. */
export interface FunctionCall {
  /** Optional in the Gemini protocol; identifies the matching function response. */
  id?: string;
  functionName: string;
  /** `any`: whatever JSON the model produced for args. */
  arguments: any;
  partialArgs?: GeminiPartialArg[];
  willContinue?: boolean;
}

/** `dto.GeminiPartialArg`. */
export interface GeminiPartialArg {
  jsonPath: string;
  numberValue?: number;
  stringValue?: string;
  boolValue?: boolean;
  nullValue?: unknown;
  willContinue?: boolean;
}

/** `dto.GeminiFunctionResponse`. */
export interface GeminiFunctionResponse {
  name: string;
  /** `map[string]any`. */
  response: Record<string, any>;
  willContinue?: unknown;
  scheduling?: unknown;
  parts?: unknown;
  id?: unknown;
}

/** `dto.GeminiPartExecutableCode`. */
export interface GeminiPartExecutableCode {
  language?: string;
  code?: string;
}

/** `dto.GeminiPartCodeExecutionResult`. */
export interface GeminiPartCodeExecutionResult {
  outcome?: string;
  output?: string;
}

/** `dto.GeminiFileData`. */
export interface GeminiFileData {
  mimeType?: string;
  fileUri?: string;
}

/** `dto.GeminiPart`. */
export interface GeminiPart {
  text?: string;
  thought?: boolean;
  inlineData?: GeminiInlineData;
  functionCall?: FunctionCall;
  thoughtSignature?: unknown;
  functionResponse?: GeminiFunctionResponse;
  /** Optional. Media resolution for the input media. */
  mediaResolution?: unknown;
  mediaProcessing?: unknown;
  videoMetadata?: unknown;
  fileData?: GeminiFileData;
  executableCode?: GeminiPartExecutableCode;
  codeExecutionResult?: GeminiPartCodeExecutionResult;
}

/** `dto.GeminiChatContent`. */
export interface GeminiChatContent {
  role?: string;
  parts: GeminiPart[] | null;
}

/** `dto.GeminiChatSafetySettings`. */
export interface GeminiChatSafetySettings {
  category: string;
  threshold: string;
}

/** `dto.GeminiChatTool`. */
export interface GeminiChatTool {
  /** `any`. */
  googleSearch?: any;
  /** `any`. */
  googleSearchRetrieval?: any;
  googleMaps?: unknown;
  enterpriseWebSearch?: unknown;
  /** `any`. */
  codeExecution?: any;
  /** `any`: one declaration or an array of them. */
  functionDeclarations?: any;
  /** `any`. */
  urlContext?: any;
  fileSearch?: unknown;
  computerUse?: unknown;
  retrieval?: unknown;
}

/** `dto.GeminiChatGenerationConfig`. */
export interface GeminiChatGenerationConfig {
  temperature?: number;
  topP?: number;
  topK?: number;
  maxOutputTokens?: number;
  candidateCount?: number;
  stopSequences?: string[];
  responseMimeType?: string;
  /** `any`. */
  responseSchema?: any;
  responseJsonSchema?: unknown;
  presencePenalty?: number;
  frequencyPenalty?: number;
  responseLogprobs?: boolean;
  logprobs?: number;
  enableEnhancedCivicAnswers?: boolean;
  mediaResolution?: MediaResolution;
  mediaProcessing?: unknown;
  seed?: number;
  responseModalities?: string[];
  thinkingConfig?: GeminiThinkingConfig;
  /** Flexible speech config. */
  speechConfig?: unknown;
  /** Flexible image config. */
  imageConfig?: unknown;
}

/** `dto.GeminiChatCandidate`. */
export interface GeminiChatCandidate {
  content: GeminiChatContent;
  finishReason?: string;
  continuationToken?: unknown;
  index: number;
  safetyRatings: GeminiChatSafetyRating[];
  groundingMetadata?: GeminiGroundingMetadata;
}

/** `dto.GeminiGroundingMetadata`. */
export interface GeminiGroundingMetadata {
  webSearchQueries?: string[];
  imageSearchQueries?: string[];
  retrievalQueries?: string[];
  groundingChunks?: unknown;
  groundingSupports?: unknown;
  searchEntryPoint?: unknown;
  retrievalMetadata?: unknown;
  sourceFlaggingUris?: unknown;
  googleMapsWidgetContextToken?: string;
}

/** `dto.GeminiChatSafetyRating`. */
export interface GeminiChatSafetyRating {
  category: string;
  probability: string;
}

/** `dto.GeminiChatPromptFeedback`. */
export interface GeminiChatPromptFeedback {
  safetyRatings: GeminiChatSafetyRating[];
  blockReason?: string;
}

/** `dto.GeminiUsageMetadata`. */export interface GeminiUsageMetadata {
  promptTokenCount: number;
  toolUsePromptTokenCount: number;
  candidatesTokenCount: number;
  totalTokenCount: number;
  thoughtsTokenCount: number;
  cachedContentTokenCount: number;
  promptTokensDetails: GeminiPromptTokensDetails[];
  toolUsePromptTokensDetails: GeminiPromptTokensDetails[];
  candidatesTokensDetails: GeminiPromptTokensDetails[];
  billingUsage?: BillingUsage;
}

/** `dto.GeminiPromptTokensDetails`. */
export interface GeminiPromptTokensDetails {
  modality: string;
  tokenCount: number;
}

/** `dto.GeminiChatResponse`. */
export interface GeminiChatResponse {
  candidates: GeminiChatCandidate[];
  promptFeedback?: GeminiChatPromptFeedback;
  usageMetadata: GeminiUsageMetadata;
  /**
   * `HasUsageMetadata` — the original implementation excludes it from the protocol with `json:"-"` and
   * records whether the provider sent `usageMetadata` at all, which is what
   * lets a zero-token answer stay distinguishable from a missing one.
   */
  hasUsageMetadata?: boolean;
}

/** `dto.GeminiImageRequest`. */
export interface GeminiImageRequest {
  instances: GeminiImageInstance[];
  parameters: GeminiImageParameters;
}

/** `dto.GeminiImageInstance`. */
export interface GeminiImageInstance {
  prompt: string;
}

/** `dto.GeminiImageParameters`. */
export interface GeminiImageParameters {
  sampleCount?: number;
  aspectRatio?: string;
  personGeneration?: string;
  imageSize?: string;
}

/** `dto.GeminiImageResponse`. */
export interface GeminiImageResponse {
  predictions: GeminiImagePrediction[];
}

/** `dto.GeminiImagePrediction`. */
export interface GeminiImagePrediction {
  mimeType: string;
  bytesBase64Encoded: string;
  raiFilteredReason?: string;
  /** `any`. */
  safetyAttributes?: any;
}

/** `dto.GeminiEmbeddingRequest`. */
export interface GeminiEmbeddingRequest {
  model?: string;
  content: GeminiChatContent;
  taskType?: string;
  title?: string;
  outputDimensionality?: number;
}

/** `dto.GeminiBatchEmbeddingRequest`. */
export interface GeminiBatchEmbeddingRequest {
  requests: GeminiEmbeddingRequest[] | null;
}

/** `dto.GeminiEmbeddingResponse`. */
export interface GeminiEmbeddingResponse {
  embedding: ContentEmbedding;
  usageMetadata?: GeminiEmbeddingUsageMetadata;
}

/** `dto.GeminiBatchEmbeddingResponse`. */
export interface GeminiBatchEmbeddingResponse {
  embeddings: ContentEmbedding[];
  usageMetadata?: GeminiEmbeddingUsageMetadata;
}

/** `dto.GeminiEmbeddingUsageMetadata`. */
export interface GeminiEmbeddingUsageMetadata {
  promptTokenCount: number;
  promptTokenDetails?: GeminiPromptTokensDetails[];
}

/** `dto.ContentEmbedding`. */
export interface ContentEmbedding {
  values: number[];
}

// ---------------------------------------------------------------------------
// Construction from a parsed body
// ---------------------------------------------------------------------------

/**
 * Whether a member counts as present. The original implementation's custom unmarshalers test the kind
 * they decode into — non-nil for a pointer, non-empty for a string, length for a
 * slice or `json.RawMessage` — so callers pass the check that matches the field.
 */
function has(value: unknown): boolean {
  return value !== undefined && value !== null;
}

/** `GeminiChatRequest.UnmarshalJSON`. */
export function geminiChatRequestFrom(body: unknown): GeminiChatRequest {
  const source = asRecord(body);
  const request: GeminiChatRequest = {
    contents: requiredArray(source.contents, geminiChatContentFrom),
    generationConfig: geminiGenerationConfigFrom(source.generationConfig),
  };
  if (has(source.requests)) request.requests = mapArray(source.requests, geminiChatRequestFrom);
  if (has(source.safetySettings)) {
    request.safetySettings = mapArray(source.safetySettings, geminiSafetySettingsFrom);
  }
  if (source.tools !== undefined) request.tools = source.tools;
  if (has(source.toolConfig)) request.toolConfig = toolConfigFrom(source.toolConfig);
  // Prioritize snake_case if present. A JSON null is a nil pointer to the original implementation, so it
  // does not count and the camelCase sibling is used instead.
  const systemInstruction = objectOf(has(source.system_instruction) ? source.system_instruction : source.systemInstruction);
  if (systemInstruction !== null) request.systemInstructions = geminiChatContentFrom(systemInstruction);
  if (typeof source.cachedContent === 'string') request.cachedContent = source.cachedContent;
  const continuationToken = has(source.continuation_token) ? source.continuation_token : source.continuationToken;
  if (continuationToken !== undefined) request.continuationToken = continuationToken;
  return request;
}

/** `ToolConfig` has no snake_case aliases, so this is a plain read. */
function toolConfigFrom(body: unknown): ToolConfig {
  const source = asRecord(body);
  const config: ToolConfig = {};
  if (has(source.functionCallingConfig)) {
    config.functionCallingConfig = functionCallingConfigFrom(source.functionCallingConfig);
  }
  if (has(source.retrievalConfig)) config.retrievalConfig = retrievalConfigFrom(source.retrievalConfig);
  if (typeof source.includeServerSideToolInvocations === 'boolean') {
    config.includeServerSideToolInvocations = source.includeServerSideToolInvocations;
  }
  return config;
}

function functionCallingConfigFrom(body: unknown): FunctionCallingConfig {
  const source = asRecord(body);
  const config: FunctionCallingConfig = {};
  if (typeof source.mode === 'string') config.mode = source.mode;
  if (Array.isArray(source.allowedFunctionNames)) {
    config.allowedFunctionNames = source.allowedFunctionNames.map((name) => String(name));
  }
  if (typeof source.streamFunctionCallArguments === 'boolean') {
    config.streamFunctionCallArguments = source.streamFunctionCallArguments;
  }
  return config;
}

function retrievalConfigFrom(body: unknown): RetrievalConfig {
  const source = asRecord(body);
  const config: RetrievalConfig = {};
  if (has(source.latLng)) config.latLng = latLngFrom(source.latLng);
  if (typeof source.languageCode === 'string') config.languageCode = source.languageCode;
  return config;
}

function latLngFrom(body: unknown): LatLng {
  const source = asRecord(body);
  const result: LatLng = {};
  if (typeof source.latitude === 'number') result.latitude = source.latitude;
  if (typeof source.longitude === 'number') result.longitude = source.longitude;
  return result;
}

/** `GeminiThinkingConfig.UnmarshalJSON`. */
export function geminiThinkingConfigFrom(body: unknown): GeminiThinkingConfig {
  const source = asRecord(body);
  const config: GeminiThinkingConfig = {};
  if (typeof source.include_thoughts === 'boolean') config.includeThoughts = source.include_thoughts;
  else if (typeof source.includeThoughts === 'boolean') config.includeThoughts = source.includeThoughts;
  if (hasNumber(source.thinking_budget)) config.thinkingBudget = source.thinking_budget;
  else if (hasNumber(source.thinkingBudget)) config.thinkingBudget = source.thinkingBudget;
  // A snake empty string leaves the camel value alone, matching the original implementation's!= "" test.
  if (isNonEmptyString(source.thinking_level)) config.thinkingLevel = source.thinking_level;
  else if (typeof source.thinkingLevel === 'string') config.thinkingLevel = source.thinkingLevel;
  return config;
}

/** `GeminiInlineData.UnmarshalJSON`. */
export function geminiInlineDataFrom(body: unknown): GeminiInlineData {
  const source = asRecord(body);
  // Prioritize snake_case if present, fall back to camelCase.
  let mimeType = '';
  if (typeof source.mime_type === 'string' && source.mime_type !== '') mimeType = source.mime_type;
  else if (typeof source.mimeType === 'string') mimeType = source.mimeType;
  return { mimeType, data: typeof source.data === 'string' ? source.data : '' };
}

/** `GeminiPart.UnmarshalJSON`. */
export function geminiPartFrom(body: unknown): GeminiPart {
  const source = asRecord(body);
  const part: GeminiPart = {};
  if (typeof source.text === 'string') part.text = source.text;
  if (typeof source.thought === 'boolean') part.thought = source.thought;
  // Prioritize snake_case for InlineData if present; a null is a nil pointer.
  const inlineData = objectOf(has(source.inline_data) ? source.inline_data : source.inlineData);
  if (inlineData !== null) part.inlineData = geminiInlineDataFrom(inlineData);
  if (has(source.functionCall)) part.functionCall = functionCallFrom(source.functionCall);
  if (source.thoughtSignature !== undefined) part.thoughtSignature = source.thoughtSignature;
  if (has(source.functionResponse)) part.functionResponse = functionResponseFrom(source.functionResponse);
  for (const key of ['mediaResolution', 'mediaProcessing', 'videoMetadata'] as const) {
    if (source[key] !== undefined) part[key] = source[key];
  }
  // media_processing is a snake alias only checked for presence.
  if (source.media_processing !== undefined) part.mediaProcessing = source.media_processing;
  if (has(source.fileData)) part.fileData = fileDataFrom(source.fileData);
  if (has(source.executableCode)) part.executableCode = executableCodeFrom(source.executableCode);
  if (has(source.codeExecutionResult)) part.codeExecutionResult = codeExecutionResultFrom(source.codeExecutionResult);
  return part;
}

function functionCallFrom(body: unknown): FunctionCall {
  const source = asRecord(body);
  const call: FunctionCall = {
    functionName: typeof source.name === 'string' ? source.name : '',
    // `any`: absent becomes undefined, an explicit null stays null.
    arguments: source.args,
  };
  if (typeof source.id === 'string') call.id = source.id;
  if (Array.isArray(source.partialArgs)) call.partialArgs = source.partialArgs.map(geminiPartialArgFrom);
  if (typeof source.willContinue === 'boolean') call.willContinue = source.willContinue;
  return call;
}

function geminiPartialArgFrom(body: unknown): GeminiPartialArg {
  const source = asRecord(body);
  const arg: GeminiPartialArg = { jsonPath: typeof source.jsonPath === 'string' ? source.jsonPath : '' };
  if (hasNumber(source.numberValue)) arg.numberValue = source.numberValue;
  if (typeof source.stringValue === 'string') arg.stringValue = source.stringValue;
  if (typeof source.boolValue === 'boolean') arg.boolValue = source.boolValue;
  if (source.nullValue !== undefined) arg.nullValue = source.nullValue;
  if (typeof source.willContinue === 'boolean') arg.willContinue = source.willContinue;
  return arg;
}

function functionResponseFrom(body: unknown): GeminiFunctionResponse {
  const source = asRecord(body);
  const response: GeminiFunctionResponse = {
    name: typeof source.name === 'string' ? source.name : '',
    response: objectOf(source.response) ?? {},
  };
  for (const key of ['willContinue', 'scheduling', 'parts', 'id'] as const) {
    if (source[key] !== undefined) response[key] = source[key];
  }
  return response;
}

function fileDataFrom(body: unknown): GeminiFileData {
  const source = asRecord(body);
  const data: GeminiFileData = {};
  if (typeof source.mimeType === 'string') data.mimeType = source.mimeType;
  if (typeof source.fileUri === 'string') data.fileUri = source.fileUri;
  return data;
}

function executableCodeFrom(body: unknown): GeminiPartExecutableCode {
  const source = asRecord(body);
  const code: GeminiPartExecutableCode = {};
  if (typeof source.language === 'string') code.language = source.language;
  if (typeof source.code === 'string') code.code = source.code;
  return code;
}

function codeExecutionResultFrom(body: unknown): GeminiPartCodeExecutionResult {
  const source = asRecord(body);
  const result: GeminiPartCodeExecutionResult = {};
  if (typeof source.outcome === 'string') result.outcome = source.outcome;
  if (typeof source.output === 'string') result.output = source.output;
  return result;
}

function geminiChatContentFrom(body: unknown): GeminiChatContent {
  const source = asRecord(body);
  const content: GeminiChatContent = { parts: requiredArray(source.parts, geminiPartFrom) };
  if (typeof source.role === 'string') content.role = source.role;
  return content;
}

function geminiSafetySettingsFrom(body: unknown): GeminiChatSafetySettings {
  const source = asRecord(body);
  return {
    category: typeof source.category === 'string' ? source.category : '',
    threshold: typeof source.threshold === 'string' ? source.threshold : '',
  };
}

/** `GeminiChatGenerationConfig.UnmarshalJSON`. */
export function geminiGenerationConfigFrom(body: unknown): GeminiChatGenerationConfig {
  const source = asRecord(body);
  const config: GeminiChatGenerationConfig = {};
  // Prioritize snake_case if present.
  if (hasNumber(source.temperature)) config.temperature = source.temperature;
  if (hasNumber(source.top_p)) config.topP = source.top_p;
  else if (hasNumber(source.topP)) config.topP = source.topP;
  if (hasNumber(source.top_k)) config.topK = source.top_k;
  else if (hasNumber(source.topK)) config.topK = source.topK;
  if (hasNumber(source.max_output_tokens)) config.maxOutputTokens = source.max_output_tokens;
  else if (hasNumber(source.maxOutputTokens)) config.maxOutputTokens = source.maxOutputTokens;
  if (hasNumber(source.candidate_count)) config.candidateCount = source.candidate_count;
  else if (hasNumber(source.candidateCount)) config.candidateCount = source.candidateCount;
  if (hasNumber(source.seed)) config.seed = source.seed;
  if (hasNumber(source.logprobs)) config.logprobs = source.logprobs;
  if (Array.isArray(source.stop_sequences) && source.stop_sequences.length > 0) {
    config.stopSequences = source.stop_sequences.map((item) => String(item));
  } else if (Array.isArray(source.stopSequences) && source.stopSequences.length > 0) {
    config.stopSequences = source.stopSequences.map((item) => String(item));
  }
  if (isNonEmptyString(source.response_mime_type)) config.responseMimeType = source.response_mime_type;
  else if (isNonEmptyString(source.responseMimeType)) config.responseMimeType = source.responseMimeType;
  if (has(source.response_schema)) config.responseSchema = source.response_schema;
  else if (has(source.responseSchema)) config.responseSchema = source.responseSchema;
  if (has(source.response_json_schema)) config.responseJsonSchema = source.response_json_schema;
  else if (has(source.responseJsonSchema)) config.responseJsonSchema = source.responseJsonSchema;
  if (hasNumber(source.presence_penalty)) config.presencePenalty = source.presence_penalty;
  else if (hasNumber(source.presencePenalty)) config.presencePenalty = source.presencePenalty;
  if (hasNumber(source.frequency_penalty)) config.frequencyPenalty = source.frequency_penalty;
  else if (hasNumber(source.frequency_penalty)) config.frequencyPenalty = source.frequency_penalty;
  if (typeof source.response_logprobs === 'boolean') config.responseLogprobs = source.response_logprobs;
  else if (typeof source.responseLogprobs === 'boolean') config.responseLogprobs = source.responseLogprobs;
  if (typeof source.enable_enhanced_civic_answers === 'boolean') {
    config.enableEnhancedCivicAnswers = source.enable_enhanced_civic_answers;
  } else if (typeof source.enableEnhancedCivicAnswers === 'boolean') {
    config.enableEnhancedCivicAnswers = source.enableEnhancedCivicAnswers;
  }
  if (isNonEmptyString(source.media_resolution)) config.mediaResolution = source.media_resolution;
  else if (isNonEmptyString(source.mediaResolution)) config.mediaResolution = source.mediaResolution;
  if (has(source.media_processing)) config.mediaProcessing = source.media_processing;
  else if (has(source.mediaProcessing)) config.mediaProcessing = source.mediaProcessing;
  if (isArrayNotEmpty(source.response_modalities)) {
    config.responseModalities = source.response_modalities.map((item) => String(item));
  } else if (isArrayNotEmpty(source.responseModalities)) {
    config.responseModalities = source.responseModalities.map((item) => String(item));
  }
  if (has(source.thinking_config)) config.thinkingConfig = geminiThinkingConfigFrom(source.thinking_config);
  else if (has(source.thinkingConfig)) config.thinkingConfig = geminiThinkingConfigFrom(source.thinkingConfig);
  if (has(source.speech_config)) config.speechConfig = source.speech_config;
  else if (has(source.speechConfig)) config.speechConfig = source.speechConfig;
  if (has(source.image_config)) config.imageConfig = source.image_config;
  else if (has(source.imageConfig)) config.imageConfig = source.imageConfig;
  return config;
}

function geminiChatCandidateFrom(body: unknown): GeminiChatCandidate {
  const source = asRecord(body);
  const candidate: GeminiChatCandidate = {
    content: geminiChatContentFrom(source.content),
    index: typeof source.index === 'number' ? source.index : 0,
    safetyRatings: mapArray(source.safetyRatings, geminiSafetyRatingFrom),
  };
  // FinishReason is a *string without omitempty: an explicit null is kept.
  if (source.finishReason === null || typeof source.finishReason === 'string') {
    candidate.finishReason = source.finishReason ?? undefined;
  }
  if (source.continuationToken !== undefined) candidate.continuationToken = source.continuationToken;
  if (has(source.groundingMetadata)) candidate.groundingMetadata = groundingMetadataFrom(source.groundingMetadata);
  return candidate;
}

function groundingMetadataFrom(body: unknown): GeminiGroundingMetadata {
  const source = asRecord(body);
  const metadata: GeminiGroundingMetadata = {};
  for (const key of ['webSearchQueries', 'imageSearchQueries', 'retrievalQueries'] as const) {
    if (Array.isArray(source[key])) metadata[key] = source[key].map((item) => String(item));
  }
  for (const key of [
    'groundingChunks',
    'groundingSupports',
    'searchEntryPoint',
    'retrievalMetadata',
    'sourceFlaggingUris',
  ] as const) {
    if (source[key] !== undefined) metadata[key] = source[key];
  }
  if (isNonEmptyString(source.googleMapsWidgetContextToken)) {
    metadata.googleMapsWidgetContextToken = source.googleMapsWidgetContextToken;
  }
  return metadata;
}

function geminiSafetyRatingFrom(body: unknown): GeminiChatSafetyRating {
  const source = asRecord(body);
  return {
    category: typeof source.category === 'string' ? source.category : '',
    probability: typeof source.probability === 'string' ? source.probability : '',
  };
}

function geminiPromptFeedbackFrom(body: unknown): GeminiChatPromptFeedback {
  const source = asRecord(body);
  const feedback: GeminiChatPromptFeedback = {
    safetyRatings: mapArray(source.safetyRatings, geminiSafetyRatingFrom),
  };
  if (source.blockReason === null || typeof source.blockReason === 'string') {
    feedback.blockReason = source.blockReason ?? undefined;
  }
  return feedback;
}

function geminiPromptTokensDetailsFrom(body: unknown): GeminiPromptTokensDetails {
  const source = asRecord(body);
  return {
    modality: typeof source.modality === 'string' ? source.modality : '',
    tokenCount: typeof source.tokenCount === 'number' ? source.tokenCount : 0,
  };
}

/**
 * `zeroedGeminiUsageMetadata` — the original implementation leaves a nil slice as nil after unmarshalling
 * and ranges over it happily; the arrays are materialised so callers can iterate
 * without a nil check.
 */
function geminiUsageMetadataFrom(body: unknown): GeminiUsageMetadata {
  const source = asRecord(body);
  return {
    promptTokenCount: intField(source.promptTokenCount),
    toolUsePromptTokenCount: intField(source.toolUsePromptTokenCount),
    candidatesTokenCount: intField(source.candidatesTokenCount),
    totalTokenCount: intField(source.totalTokenCount),
    thoughtsTokenCount: intField(source.thoughtsTokenCount),
    cachedContentTokenCount: intField(source.cachedContentTokenCount),
    promptTokensDetails: mapArray(source.promptTokensDetails, geminiPromptTokensDetailsFrom),
    toolUsePromptTokensDetails: mapArray(source.toolUsePromptTokensDetails, geminiPromptTokensDetailsFrom),
    candidatesTokensDetails: mapArray(source.candidatesTokensDetails, geminiPromptTokensDetailsFrom),
    ...(has(source.billing_usage) ? { billingUsage: billingUsageFrom(source.billing_usage) } : {}),
  };
}

/**
 * `GeminiChatResponse.UnmarshalJSON`: record whether
 * `usageMetadata` was sent while keeping the field itself always populated.
 */
export function geminiChatResponseFrom(body: unknown): GeminiChatResponse {
  const source = asRecord(body);
  return {
    candidates: mapArray(source.candidates, geminiChatCandidateFrom),
    ...(has(source.promptFeedback) ? { promptFeedback: geminiPromptFeedbackFrom(source.promptFeedback) } : {}),
    usageMetadata: has(source.usageMetadata)
      ? geminiUsageMetadataFrom(source.usageMetadata)
      : geminiUsageMetadataFrom(undefined),
    hasUsageMetadata: has(source.usageMetadata),
  };
}

/** `GeminiEmbeddingRequest` plus its `SetModelName` applied eagerly. */
export function geminiEmbeddingRequestFrom(body: unknown): GeminiEmbeddingRequest {
  const source = asRecord(body);
  const request: GeminiEmbeddingRequest = {
    content: geminiChatContentFrom(source.content),
    model: typeof source.model === 'string' ? source.model : '',
    taskType: typeof source.taskType === 'string' ? source.taskType : '',
    title: typeof source.title === 'string' ? source.title : '',
    outputDimensionality: intField(source.outputDimensionality),
  };
  return request;
}

/**
 * `GeminiBatchEmbeddingRequest`: the original implementation declares `requests` as `[]*GeminiEmbeddingRequest`,
 * so each item is a pointer and a JSON null stays null until `getTokenCountMeta`
 * dereferences it. That would panic; here it throws instead.
 */
export function geminiBatchEmbeddingRequestFrom(body: unknown): GeminiBatchEmbeddingRequest {
  const source = asRecord(body);
  const items = Array.isArray(source.requests) ? source.requests : null;
  return {
    requests: items?.map(
      (item) => (item === null ? (null as unknown as GeminiEmbeddingRequest) : geminiEmbeddingRequestFrom(item)),
    ) ?? null,
  };
}

// ---------------------------------------------------------------------------
// Behaviour
// ---------------------------------------------------------------------------

/**
 * `GeminiChatRequest.GetTokenCountMeta`. The combined text
 * decides the billed prompt count, so the collection order below is the original implementation's:
 * system instruction, then per content and per part the text, the function call
 * name and arguments, the function response name and sorted values, then the
 * media, and finally the raw tools.
 */
export function geminiChatRequestGetTokenCountMeta(request: GeminiChatRequest): TokenCountMeta {
  const files: FileMeta[] = [];
  let maxTokens = 0;
  if (request.generationConfig.maxOutputTokens !== undefined && request.generationConfig.maxOutputTokens > 0) {
    maxTokens = Math.trunc(request.generationConfig.maxOutputTokens);
  }

  const inputTexts: string[] = [];
  if (request.systemInstructions !== undefined) {
    for (const part of request.systemInstructions.parts ?? []) {
      if (part.text !== undefined && part.text !== '') inputTexts.push(part.text);
    }
  }
  for (const content of request.contents ?? []) {
    for (const part of content.parts ?? []) {
      if (part.text !== undefined && part.text !== '') inputTexts.push(part.text);
      // Function calls and responses replayed in agent loops are part of the prompt.
      if (part.functionCall !== undefined) {
        inputTexts.push(part.functionCall.functionName, jsonText(part.functionCall.arguments));
      }
      const mediaParts: GeminiPart[] = [part];
      if (part.functionResponse !== undefined) {
        inputTexts.push(part.functionResponse.name);
        // Count tool output as the text the model reads, not JSON-escaped.
        for (const key of Object.keys(part.functionResponse.response).sort()) {
          const value = part.functionResponse.response[key];
          if (typeof value === 'string') {
            inputTexts.push(value);
            continue;
          }
          inputTexts.push(jsonText(value));
        }
        // Multimodal function responses carry media such as agent screenshots.
        if (Array.isArray(part.functionResponse.parts)) mediaParts.push(...part.functionResponse.parts.map(geminiPartFrom));
      }
      for (const media of mediaParts) {
        const source = geminiInlineDataToFileSource(media.inlineData);
        if (source === null) continue;
        const mimeType = media.inlineData?.mimeType ?? '';
        let fileType: FileType;
        if (mimeType.startsWith('image/')) fileType = FileTypeConst.Image;
        else if (mimeType.startsWith('audio/')) fileType = FileTypeConst.Audio;
        else if (mimeType.startsWith('video/')) fileType = FileTypeConst.Video;
        else fileType = FileTypeConst.File;
        // Image cost depends on the media resolution; a part's own level
        // overrides the request-wide one.
        let detail = request.generationConfig.mediaResolution ?? '';
        const level = objectOf(media.mediaResolution)?.level;
        if (typeof level === 'string' && level !== '') detail = level;
        files.push({ fileType, source, detail });
      }
    }
  }
  if (request.tools !== undefined && request.tools !== null) inputTexts.push(jsonText(request.tools));

  return {
    combineText: inputTexts.join('\n'),
    files,
    maxTokens,
  };
}

/**
 * `GeminiChatRequest.IsStream`. The original implementation ignores the receiver and
 * reads only the request URL, so the first parameter is optional and unused
 * rather than an HTTP type, and the second is the URL string instead of a
 * `*http.Request`. A missing url matches the original implementation's `c == nil` early return.
 */
export function geminiChatRequestIsStream(_request?: GeminiChatRequest, url?: string): boolean {
  if (url === undefined) return false;
  const queryAt = url.indexOf('?');
  const path = queryAt === -1 ? url : url.slice(0, queryAt);
  const query = queryAt === -1 ? '' : url.slice(queryAt + 1);
  if (queryParam(query, 'alt') === 'sse') return true;
  // Native Gemini API uses URL action to indicate streaming:
  // /v1beta/models/{model}:streamGenerateContent
  return path.includes('streamGenerateContent');
}

/** `GeminiChatRequest.SetModelName`: Gemini has no model field, so nothing happens. */
export function geminiChatRequestSetModelName(_request: GeminiChatRequest, _modelName: string): void {
  // Intentionally empty, as.
}

/** `GeminiChatTool` reading from the raw `tools` member, both shapes accepted. */
export function geminiChatRequestGetTools(request: GeminiChatRequest): GeminiChatTool[] {
  const tools = request.tools;
  if (tools === undefined || tools === null) return [];
  if (Array.isArray(tools)) return tools.map(geminiChatToolFrom);
  if (typeof tools === 'object') return [geminiChatToolFrom(tools)];
  return [];
}

function geminiChatToolFrom(body: unknown): GeminiChatTool {
  const source = asRecord(body);
  const tool: GeminiChatTool = {};
  for (const key of [
    'googleSearch',
    'googleSearchRetrieval',
    'googleMaps',
    'enterpriseWebSearch',
    'codeExecution',
    'functionDeclarations',
    'urlContext',
    'fileSearch',
    'computerUse',
    'retrieval',
  ] as const) {
    if (source[key] !== undefined) tool[key] = source[key];
  }
  return tool;
}

/**
 * `GeminiChatRequest.SetTools`: the original implementation writes `[]` when the list is empty so the
 * field survives marshalling, and otherwise the serialised tools.
 */
export function geminiChatRequestSetTools(request: GeminiChatRequest, tools: GeminiChatTool[]): void {
  request.tools = tools.length === 0 ? [] : tools;
}

/** `GeminiThinkingConfig.SetThinkingBudget`. */
export function geminiThinkingConfigSetThinkingBudget(config: GeminiThinkingConfig, budget: number): void {
  config.thinkingBudget = budget;
}

/** `GeminiInlineData.ToFileSource`: inline data with no payload is no source at all. */
export function geminiInlineDataToFileSource(data: GeminiInlineData | undefined | null): FileSource | null {
  if (data === undefined || data === null || data.data === '') return null;
  return newFileSourceFromData(data.data, data.mimeType);
}

/** `GeminiChatResponse.GetUsageMetadata`. */
export function geminiChatResponseGetUsageMetadata(
  response: GeminiChatResponse | null | undefined,
): GeminiUsageMetadata | null {
  if (response === null || response === undefined) return null;
  if (response.hasUsageMetadata === true || hasGeminiUsageMetadataTokens(response.usageMetadata)) {
    return response.usageMetadata;
  }
  return null;
}

/**
 * `dto.HasGeminiUsageMetadataTokens`: any non-zero
 * scalar count or any detail line with a non-zero count makes the usage real.
 */
export function hasGeminiUsageMetadataTokens(metadata: GeminiUsageMetadata | null | undefined): boolean {
  if (metadata === null || metadata === undefined) return false;
  if (
    metadata.promptTokenCount !== 0 ||
    metadata.toolUsePromptTokenCount !== 0 ||
    metadata.candidatesTokenCount !== 0 ||
    metadata.totalTokenCount !== 0 ||
    metadata.thoughtsTokenCount !== 0 ||
    metadata.cachedContentTokenCount !== 0
  ) {
    return true;
  }
  for (const details of [
    metadata.promptTokensDetails,
    metadata.toolUsePromptTokensDetails,
    metadata.candidatesTokensDetails,
  ]) {
    for (const detail of details ?? []) {
      if (detail.tokenCount !== 0) return true;
    }
  }
  return false;
}

/** `GeminiEmbeddingRequest.IsStream`: embeddings are never streamed. */
export function geminiEmbeddingRequestIsStream(): boolean {
  return false;
}

/** `GeminiEmbeddingRequest.GetTokenCountMeta`. */
export function geminiEmbeddingRequestGetTokenCountMeta(request: GeminiEmbeddingRequest): TokenCountMeta {
  const inputTexts: string[] = [];
  for (const part of request.content.parts ?? []) {
    if (part.text !== undefined && part.text !== '') inputTexts.push(part.text);
  }
  return { combineText: inputTexts.join('\n') };
}

/** `GeminiEmbeddingRequest.SetModelName`: an empty name leaves the current one. */
export function geminiEmbeddingRequestSetModelName(request: GeminiEmbeddingRequest, modelName: string): void {
  if (modelName !== '') request.model = modelName;
}

/** `GeminiBatchEmbeddingRequest.IsStream`: batches are never streamed. */
export function geminiBatchEmbeddingRequestIsStream(): boolean {
  return false;
}

/** `GeminiBatchEmbeddingRequest.GetTokenCountMeta`. */
export function geminiBatchEmbeddingRequestGetTokenCountMeta(request: GeminiBatchEmbeddingRequest): TokenCountMeta {
  const inputTexts: string[] = [];
  for (const item of request.requests ?? []) {
    const meta = geminiEmbeddingRequestGetTokenCountMeta(item);
    if (meta.combineText !== undefined && meta.combineText !== '') inputTexts.push(meta.combineText);
  }
  return { combineText: inputTexts.join('\n') };
}

/** `GeminiBatchEmbeddingRequest.SetModelName` fans out to every sub-request. */
export function geminiBatchEmbeddingRequestSetModelName(request: GeminiBatchEmbeddingRequest, modelName: string): void {
  if (modelName === '') return;
  for (const item of request.requests ?? []) geminiEmbeddingRequestSetModelName(item, modelName);
}

/** `GeminiEmbeddingUsageMetadata.GeminiUsageMetadata`. */
export function geminiEmbeddingUsageToGeminiUsageMetadata(
  metadata: GeminiEmbeddingUsageMetadata | null | undefined,
): GeminiUsageMetadata | null {
  if (metadata === null || metadata === undefined || metadata.promptTokenCount <= 0) return null;
  return {
    promptTokenCount: metadata.promptTokenCount,
    toolUsePromptTokenCount: 0,
    candidatesTokenCount: 0,
    totalTokenCount: metadata.promptTokenCount,
    thoughtsTokenCount: 0,
    cachedContentTokenCount: 0,
    promptTokensDetails: metadata.promptTokenDetails ?? [],
    toolUsePromptTokensDetails: [],
    candidatesTokensDetails: [],
  };
}

// ---------------------------------------------------------------------------
// Reading helpers
// ---------------------------------------------------------------------------

/** The original implementation decodes a non-object body into the zero struct rather than failing. */
function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) return value as Record<string, unknown>;
  return {};
}

/** Same check, but null and a non-object give null instead of an empty object. */
function objectOf(value: unknown): Record<string, unknown> | null {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) return value as Record<string, unknown>;
  return null;
}

/**
 * `json.Number` handling: the original implementation parses every JSON number into a float64-backed
 * value, so an integer field read from a body is just a number here.
 */
function intField(value: unknown): number {
  return typeof value === 'number' ? Math.trunc(value) : 0;
}

function hasNumber(value: unknown): value is number {
  return typeof value === 'number';
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value !== '';
}

function isArrayNotEmpty(value: unknown): value is unknown[] {
  return Array.isArray(value) && value.length > 0;
}

/** Absent or not-an-array becomes the empty slice; the original implementation's nil slice iterates fine. */
function mapArray<T>(value: unknown, fn: (item: unknown) => T): T[] {
  if (!Array.isArray(value)) return [];
  return value.map((item) => fn(item));
}

function requiredArray<T>(value: unknown, fn: (item: unknown) => T): T[] | null {
  if (!Array.isArray(value)) return null;
  return value.map((item) => fn(item));
}

/** `net/url.Query().Get` for the one key `IsStream` reads. */
function queryParam(rawQuery: string, key: string): string | null {
  for (const pair of rawQuery.split('&')) {
    if (pair === '') continue;
    const equalAt = pair.indexOf('=');
    const pairKey = equalAt === -1 ? pair : pair.slice(0, equalAt);
    if (decodeURIComponent(pairKey.replace(/\+/g, ' ')) !== key) continue;
    const value = equalAt === -1 ? '' : pair.slice(equalAt + 1);
    return decodeURIComponent(value.replace(/\+/g, ' '));
  }
  return null;
}
