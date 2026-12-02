import { marshalDto, type DtoField } from './marshal';
import type {
  FunctionCallingConfig,
  GeminiBatchEmbeddingRequest,
  GeminiChatContent,
  GeminiChatGenerationConfig,
  GeminiChatRequest,
  GeminiChatSafetySettings,
  GeminiEmbeddingRequest,
  GeminiFileData,
  GeminiFunctionResponse,
  GeminiInlineData,
  GeminiPart,
  GeminiPartCodeExecutionResult,
  GeminiPartExecutableCode,
  GeminiThinkingConfig,
  LatLng,
  RetrievalConfig,
  ToolConfig,
} from './gemini';

const THINKING_FIELDS: readonly DtoField[] = [
  { key: 'includeThoughts', field: 'includeThoughts', omit: 'ptr' },
  { key: 'thinkingBudget', field: 'thinkingBudget', omit: 'ptr' },
  { key: 'thinkingLevel', field: 'thinkingLevel', omit: 'zero' },
];

const LAT_LNG_FIELDS: readonly DtoField[] = [
  { key: 'latitude', field: 'latitude', omit: 'ptr' },
  { key: 'longitude', field: 'longitude', omit: 'ptr' },
];

const RETRIEVAL_FIELDS: readonly DtoField[] = [
  { key: 'latLng', field: 'latLng', omit: 'ptr', dto: LAT_LNG_FIELDS },
  { key: 'languageCode', field: 'languageCode', omit: 'zero' },
];

const FUNCTION_CALLING_FIELDS: readonly DtoField[] = [
  { key: 'mode', field: 'mode', omit: 'zero' },
  { key: 'allowedFunctionNames', field: 'allowedFunctionNames', omit: 'empty' },
  { key: 'streamFunctionCallArguments', field: 'streamFunctionCallArguments', omit: 'ptr' },
];

const TOOL_CONFIG_FIELDS: readonly DtoField[] = [
  { key: 'functionCallingConfig', field: 'functionCallingConfig', omit: 'ptr', dto: FUNCTION_CALLING_FIELDS },
  { key: 'retrievalConfig', field: 'retrievalConfig', omit: 'ptr', dto: RETRIEVAL_FIELDS },
  { key: 'includeServerSideToolInvocations', field: 'includeServerSideToolInvocations', omit: 'ptr' },
];

const GENERATION_CONFIG_FIELDS: readonly DtoField[] = [
  { key: 'temperature', field: 'temperature', omit: 'ptr' },
  { key: 'topP', field: 'topP', omit: 'ptr' },
  { key: 'topK', field: 'topK', omit: 'ptr' },
  { key: 'maxOutputTokens', field: 'maxOutputTokens', omit: 'ptr' },
  { key: 'candidateCount', field: 'candidateCount', omit: 'ptr' },
  { key: 'stopSequences', field: 'stopSequences', omit: 'empty' },
  { key: 'responseMimeType', field: 'responseMimeType', omit: 'zero' },
  { key: 'responseSchema', field: 'responseSchema', omit: 'ptr' },
  { key: 'responseJsonSchema', field: 'responseJsonSchema', omit: 'nil' },
  { key: 'presencePenalty', field: 'presencePenalty', omit: 'ptr' },
  { key: 'frequencyPenalty', field: 'frequencyPenalty', omit: 'ptr' },
  { key: 'responseLogprobs', field: 'responseLogprobs', omit: 'ptr' },
  { key: 'logprobs', field: 'logprobs', omit: 'ptr' },
  { key: 'enableEnhancedCivicAnswers', field: 'enableEnhancedCivicAnswers', omit: 'ptr' },
  { key: 'mediaResolution', field: 'mediaResolution', omit: 'zero' },
  { key: 'mediaProcessing', field: 'mediaProcessing', omit: 'nil' },
  { key: 'seed', field: 'seed', omit: 'ptr' },
  { key: 'responseModalities', field: 'responseModalities', omit: 'empty' },
  { key: 'thinkingConfig', field: 'thinkingConfig', omit: 'ptr', dto: THINKING_FIELDS },
  { key: 'speechConfig', field: 'speechConfig', omit: 'nil' },
  { key: 'imageConfig', field: 'imageConfig', omit: 'nil' },
];

const INLINE_DATA_FIELDS: readonly DtoField[] = [
  { key: 'mimeType', field: 'mimeType', omit: 'value' },
  { key: 'data', field: 'data', omit: 'value' },
];

const PARTIAL_ARG_FIELDS: readonly DtoField[] = [
  { key: 'jsonPath', field: 'jsonPath', omit: 'value' },
  { key: 'numberValue', field: 'numberValue', omit: 'ptr' },
  { key: 'stringValue', field: 'stringValue', omit: 'ptr' },
  { key: 'boolValue', field: 'boolValue', omit: 'ptr' },
  { key: 'nullValue', field: 'nullValue', omit: 'nil' },
  { key: 'willContinue', field: 'willContinue', omit: 'ptr' },
];

const FUNCTION_CALL_FIELDS: readonly DtoField[] = [
  { key: 'id', field: 'id', omit: 'zero' },
  { key: 'name', field: 'functionName', omit: 'value' },
  { key: 'args', field: 'arguments', omit: 'required' },
  { key: 'partialArgs', field: 'partialArgs', omit: 'empty', dto: PARTIAL_ARG_FIELDS },
  { key: 'willContinue', field: 'willContinue', omit: 'ptr' },
];

const FUNCTION_RESPONSE_FIELDS: readonly DtoField[] = [
  { key: 'name', field: 'name', omit: 'value' },
  { key: 'response', field: 'response', omit: 'value' },
  { key: 'willContinue', field: 'willContinue', omit: 'nil' },
  { key: 'scheduling', field: 'scheduling', omit: 'nil' },
  { key: 'parts', field: 'parts', omit: 'nil' },
  { key: 'id', field: 'id', omit: 'nil' },
];

const FILE_DATA_FIELDS: readonly DtoField[] = [
  { key: 'mimeType', field: 'mimeType', omit: 'zero' },
  { key: 'fileUri', field: 'fileUri', omit: 'zero' },
];

const EXECUTABLE_CODE_FIELDS: readonly DtoField[] = [
  { key: 'language', field: 'language', omit: 'zero' },
  { key: 'code', field: 'code', omit: 'zero' },
];

const CODE_EXECUTION_RESULT_FIELDS: readonly DtoField[] = [
  { key: 'outcome', field: 'outcome', omit: 'zero' },
  { key: 'output', field: 'output', omit: 'zero' },
];

const PART_FIELDS: readonly DtoField[] = [
  { key: 'text', field: 'text', omit: 'zero' },
  { key: 'thought', field: 'thought', omit: 'zero' },
  { key: 'inlineData', field: 'inlineData', omit: 'ptr', dto: INLINE_DATA_FIELDS },
  { key: 'functionCall', field: 'functionCall', omit: 'ptr', dto: FUNCTION_CALL_FIELDS },
  { key: 'thoughtSignature', field: 'thoughtSignature', omit: 'nil' },
  { key: 'functionResponse', field: 'functionResponse', omit: 'ptr', dto: FUNCTION_RESPONSE_FIELDS },
  { key: 'mediaResolution', field: 'mediaResolution', omit: 'nil' },
  { key: 'mediaProcessing', field: 'mediaProcessing', omit: 'nil' },
  { key: 'videoMetadata', field: 'videoMetadata', omit: 'nil' },
  { key: 'fileData', field: 'fileData', omit: 'ptr', dto: FILE_DATA_FIELDS },
  { key: 'executableCode', field: 'executableCode', omit: 'ptr', dto: EXECUTABLE_CODE_FIELDS },
  { key: 'codeExecutionResult', field: 'codeExecutionResult', omit: 'ptr', dto: CODE_EXECUTION_RESULT_FIELDS },
];

const CONTENT_FIELDS: readonly DtoField[] = [
  { key: 'role', field: 'role', omit: 'zero' },
  { key: 'parts', field: 'parts', omit: 'list', dto: PART_FIELDS },
];

const SAFETY_SETTINGS_FIELDS: readonly DtoField[] = [
  { key: 'category', field: 'category', omit: 'value' },
  { key: 'threshold', field: 'threshold', omit: 'value' },
];

const REQUEST_FIELDS: DtoField[] = [];
REQUEST_FIELDS.push({ key: 'requests', field: 'requests', omit: 'empty', dto: REQUEST_FIELDS });
REQUEST_FIELDS.push(
  { key: 'contents', field: 'contents', omit: 'list', dto: CONTENT_FIELDS },
  { key: 'safetySettings', field: 'safetySettings', omit: 'empty', dto: SAFETY_SETTINGS_FIELDS },
  { key: 'generationConfig', field: 'generationConfig', omit: 'value', dto: GENERATION_CONFIG_FIELDS },
  { key: 'tools', field: 'tools', omit: 'nil' },
  { key: 'toolConfig', field: 'toolConfig', omit: 'ptr', dto: TOOL_CONFIG_FIELDS },
  { key: 'systemInstruction', field: 'systemInstructions', omit: 'ptr', dto: CONTENT_FIELDS },
  { key: 'cachedContent', field: 'cachedContent', omit: 'zero' },
  { key: 'continuationToken', field: 'continuationToken', omit: 'nil' },
);

const EMBEDDING_REQUEST_FIELDS: readonly DtoField[] = [
  { key: 'model', field: 'model', omit: 'zero' },
  { key: 'content', field: 'content', omit: 'value', dto: CONTENT_FIELDS },
  { key: 'taskType', field: 'taskType', omit: 'zero' },
  { key: 'title', field: 'title', omit: 'zero' },
  { key: 'outputDimensionality', field: 'outputDimensionality', omit: 'zero' },
];

const BATCH_EMBEDDING_REQUEST_FIELDS: readonly DtoField[] = [
  { key: 'requests', field: 'requests', omit: 'list', dto: EMBEDDING_REQUEST_FIELDS },
];

export function marshalGeminiChatRequest(request: GeminiChatRequest): Record<string, unknown> {
  return marshalDto(REQUEST_FIELDS, request as unknown as Record<string, unknown>);
}

export function marshalGeminiEmbeddingRequest(request: GeminiEmbeddingRequest): Record<string, unknown> {
  return marshalDto(EMBEDDING_REQUEST_FIELDS, request as unknown as Record<string, unknown>);
}

export function marshalGeminiBatchEmbeddingRequest(request: GeminiBatchEmbeddingRequest): Record<string, unknown> {
  return marshalDto(BATCH_EMBEDDING_REQUEST_FIELDS, request as unknown as Record<string, unknown>);
}

export type {
  FunctionCallingConfig,
  GeminiChatContent,
  GeminiChatGenerationConfig,
  GeminiChatRequest,
  GeminiChatSafetySettings,
  GeminiFileData,
  GeminiFunctionResponse,
  GeminiInlineData,
  GeminiPart,
  GeminiPartCodeExecutionResult,
  GeminiPartExecutableCode,
  GeminiThinkingConfig,
  LatLng,
  RetrievalConfig,
  ToolConfig,
};
