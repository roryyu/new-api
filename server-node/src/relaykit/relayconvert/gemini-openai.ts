import { randomUUID } from 'node:crypto';
import {
  cloneBillingUsage,
  cloneGeminiUsageMetadata,
  emptyUsage,
  marshalBillingUsage,
  newGeminiChatBillingUsage,
  newOpenAIChatBillingUsage,
  newOpenAIResponsesBillingUsage,
} from '../dto/billing-usage';
import {
  geminiChatRequestFrom,
  geminiChatResponseFrom,
  type FunctionCall,
  type GeminiChatCandidate,
  type GeminiChatContent,
  type GeminiChatRequest,
  type GeminiGroundingMetadata,
  type GeminiPart,
  type GeminiPromptTokensDetails,
  type GeminiUsageMetadata,
} from '../dto/gemini';
import type { Usage } from '../dto/openai-response';
import {
  geminiUsageMetadataFrom,
  marshalUsage,
  normalizeGeminiModality,
  usageFromJson,
} from '../dto/usage-merge';
import {
  ReasoningMode,
  effectiveEffort,
  reasoningIntentFromOpenAiChat,
  reasoningIntentFromOpenAiResponses,
  type ReasoningIntent,
} from './reasoning';
import {
  applyGeminiThinkingConfig,
  reasoningIntentFromGemini,
  resolveGeminiDefault,
  type GeminiReasoningDiagnostic,
  type GeminiThinkingSettings,
} from './gemini-reasoning';
import {
  ChatToResponsesStreamConverter,
  ResponsesToChatStreamConverter,
  chatRequestToResponses,
  chatResponseToResponses,
  responsesResponseToChat,
} from './openai-responses';

type JsonObject = Record<string, unknown>;

export const OPENAI_RESPONSES_TO_GEMINI = 'openai_responses_to_gemini_generate_content';
export const GEMINI_TO_OPENAI_CHAT = 'gemini_generate_content_to_openai_chat_completions';
export const OPENAI_CHAT_TO_GEMINI = 'openai_chat_completions_to_gemini_generate_content';
export const GEMINI_TO_OPENAI_RESPONSES = 'gemini_generate_content_to_openai_responses';

export interface GeminiOpenAIReasoningOptions {
  source?: JsonObject;
  suffixIntent?: ReasoningIntent;
  hasThinking?: boolean;
  preserveSuffix?: boolean;
  settings?: GeminiThinkingSettings;
  diagnostics?: GeminiReasoningDiagnostic[];
}

export interface GeminiOpenAIConversionOptions {
  /** Gemini requests do not carry a model; transport supplies the upstream model. */
  model?: string;
  stream?: boolean;
  /** Enables the Gemini 3 thought-signature compatibility value. */
  functionCallThoughtSignatureEnabled?: boolean;
  /** Prompt estimate used only when a non-stream Gemini response has no usage. */
  promptTokens?: number;
  supportsImagine?: boolean;
  supportsJSONSchema?: boolean;
  /** Pure converters cannot fetch URLs. Transport may supply a synchronous resolver. */
  resolveMedia?: (source: string, mimeType?: string) => { data: string; mimeType: string } | null;
  reasoning?: GeminiOpenAIReasoningOptions;
}

const THOUGHT_SIGNATURE_BYPASS = 'context_engineering_is_the_way_to_go';
const MAX_PARTIAL_ARRAY_INDEX = 4095;
const SUPPORTED_MIME_TYPES = new Set([
  'image/png', 'image/jpeg', 'image/jpg', 'image/webp', 'image/heic', 'image/heif', 'image/gif', 'image/avif',
  'text/plain', 'text/html', 'text/css', 'text/javascript', 'text/x-typescript', 'text/csv', 'text/markdown',
  'text/x-python', 'text/xml', 'text/rtf', 'application/x-javascript', 'application/x-typescript',
  'application/x-python-code', 'application/json', 'application/x-ipynb+json', 'application/rtf', 'application/pdf',
]);
const SCHEMA_FIELDS = new Set([
  'anyOf', 'default', 'description', 'enum', 'example', 'format', 'items', 'maxItems', 'maxLength', 'maxProperties',
  'maximum', 'minItems', 'minLength', 'minProperties', 'minimum', 'nullable', 'pattern', 'properties',
  'propertyOrdering', 'required', 'title', 'type',
]);

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function trimmed(value: unknown): string {
  return text(value).trim();
}

function numberValue(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function intValue(value: unknown, fallback = 0): number {
  return Math.trunc(numberValue(value, fallback));
}

function hasOwn(value: JsonObject, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function wireFunctionCall(id: string, name: string, args: unknown): JsonObject {
  return { ...(id === '' ? {} : { id }), name, args };
}

function member(value: JsonObject, ...keys: string[]): unknown {
  for (const key of keys) {
    if (hasOwn(value, key)) return value[key];
  }
  return undefined;
}

function cloneJson<T>(value: T): T {
  return value === undefined ? value : JSON.parse(JSON.stringify(value)) as T;
}

function jsonString(value: unknown): string {
  return value === undefined || value === null ? '' : typeof value === 'string' ? value : JSON.stringify(value);
}

function parseJson(value: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return value;
  }
}

function objectValue(value: unknown, fallbackKey: string): JsonObject {
  if (isObject(value)) return cloneJson(value);
  if (typeof value === 'string') {
    const parsed = parseJson(value);
    if (isObject(parsed)) return parsed;
    if (Array.isArray(parsed)) return { [fallbackKey]: parsed };
    return { [fallbackKey]: value };
  }
  return value === null || value === undefined ? {} : { [fallbackKey]: value };
}

function toolOutputValue(value: unknown): JsonObject {
  if (isObject(value)) return cloneJson(value);
  if (typeof value === 'string') {
    const parsed = parseJson(value);
    if (isObject(parsed)) return parsed;
    if (Array.isArray(parsed)) return { result: parsed };
    return { content: value };
  }
  return Array.isArray(value) ? { result: cloneJson(value) } : { content: value ?? '' };
}

function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((part) => isObject(part) && ['text', 'input_text', 'output_text'].includes(text(part.type))
    ? text(part.text)
    : '').join('');
}

function mediaParts(content: unknown): JsonObject[] {
  if (!Array.isArray(content)) return [];
  return content.filter(isObject);
}

function utf8Length(value: string): number {
  return new TextEncoder().encode(value).length;
}

function utf8Slice(value: string, start: number, end: number): string | null {
  if (start < 0 || end < start || end > utf8Length(value)) return null;
  const bytes = new TextEncoder().encode(value);
  const slice = bytes.slice(start, end);
  const decoded = new TextDecoder().decode(slice);
  return utf8Length(decoded) === end - start ? decoded : null;
}

function runeCount(value: string): number {
  return Array.from(value).length;
}

function cleanSchema(value: unknown, depth = 0): unknown {
  if (!isObject(value)) return cloneJson(value);
  const out: JsonObject = {};
  for (const [key, item] of Object.entries(value)) {
    if (!SCHEMA_FIELDS.has(key)) continue;
    if (key === 'properties' && isObject(item)) {
      const properties: JsonObject = {};
      for (const [name, property] of Object.entries(item)) properties[name] = cleanSchema(property, depth + 1);
      out[key] = properties;
    } else if (key === 'items') {
      out[key] = Array.isArray(item) ? cleanSchema(item[0], depth + 1) : cleanSchema(item, depth + 1);
    } else if (key === 'anyOf' && Array.isArray(item)) {
      out[key] = item.map((entry) => cleanSchema(entry, depth + 1));
    } else {
      out[key] = cloneJson(item);
    }
  }
  if (depth >= 64) {
    delete out.properties;
    delete out.items;
    delete out.anyOf;
  }
  if (typeof out.type === 'string') {
    const type = out.type.toLowerCase();
    if (type !== '' && type !== 'type_unspecified') out.type = type;
    else delete out.type;
  }
  if (Array.isArray(out.enum)) out.enum = out.enum.filter((entry) => typeof entry === 'string');
  if (out.nullable === true && typeof out.type === 'string') out.type = [out.type, 'null'];
  return out;
}

function cleanFunctionParameters(value: unknown): unknown {
  if (isObject(value) && isObject(value.properties) && Object.keys(value.properties).length === 0) return undefined;
  return cleanSchema(value);
}

function cleanResponseSchema(value: unknown, depth = 0): unknown {
  if (!isObject(value) || depth >= 5) return cloneJson(value);
  const out = cloneJson(value);
  delete out.title;
  delete out.$schema;
  if (out.type === 'object') {
    delete out.additionalProperties;
    if (isObject(out.properties)) {
      for (const [key, item] of Object.entries(out.properties)) out.properties[key] = cleanResponseSchema(item, depth + 1);
    }
    for (const key of ['allOf', 'anyOf', 'oneOf']) {
      if (Array.isArray(out[key])) out[key] = out[key].map((item: unknown) => cleanResponseSchema(item, depth + 1));
    }
  } else if (out.type === 'array' && isObject(out.items)) {
    out.items = cleanResponseSchema(out.items, depth + 1);
  }
  return out;
}

function schemaMisfits(value: unknown, depth = 0, found = new Set<string>()): boolean {
  if (depth > 64) return true;
  if (!isObject(value)) return typeof value === 'boolean';
  for (const [key, item] of Object.entries(value)) {
    if (!SCHEMA_FIELDS.has(key) && key !== 'additionalProperties' && key !== '$schema') found.add(key);
    if (key === 'type' && Array.isArray(item)) found.add('type arrays');
    if (key === 'enum' && Array.isArray(item) && item.some((entry) => typeof entry !== 'string')) found.add('non-string enum values');
    if (key === 'items' && Array.isArray(item)) found.add('tuple items');
    if (key === 'properties' && isObject(item)) {
      for (const property of Object.values(item)) schemaMisfits(property, depth + 1, found);
    } else if (key === 'items' && !Array.isArray(item)) schemaMisfits(item, depth + 1, found);
    else if (key === 'anyOf' && Array.isArray(item)) {
      for (const entry of item) schemaMisfits(entry, depth + 1, found);
    }
  }
  return found.size > 0;
}

function applyResponseSchema(config: JsonObject, schema: unknown, supportsJSONSchema: boolean): void {
  if (schema === undefined) return;
  if (supportsJSONSchema && schemaMisfits(schema)) config.responseJsonSchema = cloneJson(schema);
  else config.responseSchema = cleanResponseSchema(schema);
}

function toolChoiceConfig(choice: unknown): JsonObject | undefined {
  if (typeof choice === 'string') {
    return { functionCallingConfig: { mode: choice === 'none' ? 'NONE' : choice === 'required' ? 'ANY' : 'AUTO' } };
  }
  if (!isObject(choice) || choice.type !== 'function') return undefined;
  const fn = isObject(choice.function) ? choice.function : {};
  const name = trimmed(choice.name) || trimmed(fn.name);
  return { functionCallingConfig: { mode: 'ANY', ...(name === '' ? {} : { allowedFunctionNames: [name] }) } };
}

function stopSequences(value: unknown): string[] {
  if (typeof value === 'string') return value === '' ? [] : [value];
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === 'string' && entry !== '');
}

function baseModel(value: string): string {
  return value.toLowerCase().replace(/^models\//, '').split('@')[0];
}

function applyConvertedGeminiReasoning(
  request: JsonObject,
  model: string,
  sourceIntent: ReasoningIntent,
  options: GeminiOpenAIConversionOptions,
): void {
  const reasoning = options.reasoning;
  const suffixIntent = reasoning?.suffixIntent ?? { mode: ReasoningMode.Unset, effort: '' };
  applyGeminiThinkingConfig(
    request,
    model,
    suffixIntent,
    reasoning?.hasThinking === true,
    reasoning?.settings ?? { thinkingAdapterBudgetTokensPercentage: 0.6 },
    {
      sourceIntent,
      suffixIntent,
      preserveSuffix: reasoning?.preserveSuffix,
      diagnostics: reasoning?.diagnostics,
    },
  );
}

function parseDataUri(value: string): { mimeType: string; data: string } | null {
  const match = /^data:([^;,]+)(?:;[^,]*)?;base64,(.*)$/is.exec(value);
  return match === null ? null : { mimeType: match[1].toLowerCase(), data: match[2] };
}

function isSupportedMimeType(mimeType: string): boolean {
  const mime = mimeType.toLowerCase();
  return SUPPORTED_MIME_TYPES.has(mime) || mime.startsWith('audio/') || mime.startsWith('video/');
}

function sourceToInline(
  source: string,
  mimeType: string,
  options: GeminiOpenAIConversionOptions,
): { inlineData?: JsonObject; fileData?: JsonObject } {
  const dataUri = parseDataUri(source);
  if (dataUri !== null) {
    const mime = dataUri.mimeType || mimeType.toLowerCase();
    if (!isSupportedMimeType(mime)) throw new Error(`mime type is not supported by Gemini: '${mime}'`);
    return { inlineData: { mimeType: mime, data: dataUri.data } };
  }
  if (options.resolveMedia !== undefined) {
    const resolved = options.resolveMedia(source, mimeType);
    if (resolved === null || !isSupportedMimeType(resolved.mimeType)) {
      throw new Error(`get file data from '${source}' failed or returned an unsupported mime type`);
    }
    return { inlineData: { mimeType: resolved.mimeType, data: resolved.data } };
  }
  if (/^https?:\/\//.test(source) && mimeType.toLowerCase().startsWith('image/')) {
    return { fileData: { mimeType, fileUri: source } };
  }
  if (mimeType !== '' && isSupportedMimeType(mimeType)) return { inlineData: { mimeType, data: source } };
  throw new Error(`get file data from '${source}' failed: remote media requires resolveMedia`);
}

function chatPartToGemini(part: JsonObject, options: GeminiOpenAIConversionOptions): GeminiPart[] {
  switch (part.type) {
    case 'text': {
      if (typeof part.text !== 'string' || part.text === '') return [];
      const parts: GeminiPart[] = [];
      const pattern = /!\[[^\]]*\]\((data:[^)]+)\)/g;
      let offset = 0;
      let match: RegExpExecArray | null;
      while ((match = pattern.exec(part.text)) !== null) {
        if (match.index > offset) parts.push({ text: part.text.slice(offset, match.index) });
        const inline = sourceToInline(match[1], '', options);
        if (inline.inlineData !== undefined) {
          const converted: GeminiPart = { inlineData: inline.inlineData as { mimeType: string; data: string } };
          if (options.functionCallThoughtSignatureEnabled) converted.thoughtSignature = THOUGHT_SIGNATURE_BYPASS;
          parts.push(converted);
        }
        offset = match.index + match[0].length;
      }
      if (offset === 0) return [{ text: part.text }];
      if (offset < part.text.length) parts.push({ text: part.text.slice(offset) });
      return parts;
    }
    case 'image_url': {
      const image = isObject(part.image_url) ? part.image_url : {};
      const url = text(image.url) || text(part.image_url);
      const mime = text(image.mime_type) || text(part.mime_type) || 'image/png';
      if (url === '') return [];
      const converted = sourceToInline(url, mime, options);
      return [{ ...converted } as GeminiPart];
    }
    case 'input_audio': {
      const audio = isObject(part.input_audio) ? part.input_audio : {};
      const data = text(audio.data);
      if (data === '') return [];
      const format = text(audio.format);
      const converted = sourceToInline(data, format === '' ? '' : `audio/${format}`, options);
      return [{ ...converted } as GeminiPart];
    }
    case 'file': {
      const file = isObject(part.file) ? part.file : {};
      const data = text(file.file_data);
      const id = text(file.file_id);
      if (data === '' && id === '') return [];
      const converted = sourceToInline(data || id, text(file.mime_type) || text(part.mime_type), options);
      return [{ ...converted } as GeminiPart];
    }
    case 'video_url': {
      const video = isObject(part.video_url) ? part.video_url : {};
      const url = text(video.url) || text(part.video_url);
      if (url === '') return [];
      const converted = sourceToInline(url, text(part.mime_type), options);
      return [{ ...converted } as GeminiPart];
    }
    default:
      return [];
  }
}

function responsesPartToGemini(part: JsonObject, options: GeminiOpenAIConversionOptions): GeminiPart[] {
  switch (part.type) {
    case 'input_text':
    case 'output_text':
    case 'text':
      return text(part.text) === '' ? [] : [{ text: text(part.text) }];
    case 'input_image':
    case 'input_file':
    case 'input_audio':
    case 'input_video': {
      let source = '';
      let mime = text(part.mime_type);
      const key = part.type === 'input_image' ? 'image_url'
        : part.type === 'input_file' ? 'file'
          : part.type === 'input_audio' ? 'input_audio' : 'video_url';
      const raw = part[key];
      if (typeof raw === 'string') source = raw;
      else if (isObject(raw)) {
        mime ||= text(raw.mime_type);
        source = text(raw.url) || text(raw.file_data) || text(raw.file_url) || text(raw.data);
        if (part.type === 'input_file' && source === '') source = text(raw.file_id);
        if (part.type === 'input_audio' && mime === '') {
          const format = text(raw.format);
          if (format !== '') mime = `audio/${format}`;
        }
      }
      if (source === '') return [];
      const converted = sourceToInline(source, mime, options);
      return [{ ...converted } as GeminiPart];
    }
    default:
      return [];
  }
}

function responsesContentToGemini(content: unknown, options: GeminiOpenAIConversionOptions): GeminiPart[] {
  if (typeof content === 'string') return content === '' ? [] : [{ text: content }];
  if (!Array.isArray(content)) return [];
  return content.flatMap((part) => typeof part === 'string'
    ? [{ text: part }]
    : isObject(part) ? responsesPartToGemini(part, options) : []);
}

function appendGeminiPart(request: GeminiChatRequest, role: string, part: GeminiPart): void {
  const contents = request.contents ?? [];
  request.contents = contents;
  const last = contents.at(-1);
  if (last === undefined || last.role !== role) {
    contents.push({ role, parts: [part] });
    return;
  }
  const parts = last.parts ?? [];
  last.parts = parts;
  let index = parts.length;
  if (role === 'model' && part.functionCall !== undefined) {
    index = 0;
    while (index < parts.length && parts[index].functionCall !== undefined) index += 1;
  } else if (part.functionResponse !== undefined) {
    for (let i = parts.length - 1; i >= 0; i -= 1) {
      if (parts[i].functionResponse !== undefined) {
        index = i + 1;
        break;
      }
    }
  }
  parts.splice(index, 0, part);
}

function validateResponsesStatefulFields(request: JsonObject): void {
  const unsupported = ['conversation', 'previous_response_id', 'prompt', 'context_management'].filter((field) => {
    if (!hasOwn(request, field) || request[field] === undefined || request[field] === null) return false;
    return field !== 'previous_response_id' || trimmed(request[field]) !== '';
  });
  if (unsupported.length > 0) {
    throw new Error(`responses to chat conversion does not support stateful fields: ${unsupported.join(', ')}`);
  }
}

export function responsesRequestToGemini(
  source: JsonObject,
  options: GeminiOpenAIConversionOptions = {},
): JsonObject {
  if (!isObject(source)) throw new Error('request is nil');
  if (trimmed(source.model) === '') throw new Error('model is required');
  validateResponsesStatefulFields(source);
  const model = options.model || text(source.model);
  const config: JsonObject = {};
  for (const key of ['temperature', 'topP', 'maxOutputTokens'] as const) {
    const value = member(source, key, key === 'topP' ? 'top_p' : key === 'maxOutputTokens' ? 'max_output_tokens' : key);
    if (value !== undefined && value !== null) config[key] = value;
  }
  if (options.supportsImagine) config.responseModalities = ['TEXT', 'IMAGE'];
  const responseFormat = source.text;
  if (isObject(responseFormat)) {
    const format = isObject(responseFormat.format) ? responseFormat.format : responseFormat;
    if (['json_schema', 'json_object'].includes(text(format.type))) {
      config.responseMimeType = 'application/json';
      const schema = format.schema ?? (isObject(format.json_schema) ? format.json_schema.schema : undefined);
      applyResponseSchema(config, schema, options.supportsJSONSchema === true);
    }
  }
  const functions: JsonObject[] = [];
  for (const rawTool of Array.isArray(source.tools) ? source.tools : []) {
    if (!isObject(rawTool) || rawTool.type !== 'function') continue;
    const name = trimmed(rawTool.name);
    if (name === '') continue;
    const fn: JsonObject = { name };
    if (typeof rawTool.description === 'string') fn.description = rawTool.description;
    const parameters = cleanFunctionParameters(rawTool.parameters);
    if (parameters !== undefined) fn.parameters = parameters;
    functions.push(fn);
  }
  const request: GeminiChatRequest = { contents: [], generationConfig: config as GeminiChatRequest['generationConfig'] };
  applyConvertedGeminiReasoning(
    request as unknown as JsonObject,
    model,
    reasoningIntentFromOpenAiResponses(options.reasoning?.source ?? source),
    options,
  );
  if (functions.length > 0) request.tools = [{ functionDeclarations: functions }];
  const toolConfig = toolChoiceConfig(source.tool_choice);
  if (toolConfig !== undefined) request.toolConfig = toolConfig as GeminiChatRequest['toolConfig'];

  const system: string[] = [];
  if (typeof source.instructions === 'string' && source.instructions.trim() !== '') system.push(source.instructions);
  const input = typeof source.input === 'string' ? [{ role: 'user', content: source.input }] : source.input;
  if (input !== undefined && input !== null && !Array.isArray(input)) throw new Error('unsupported responses input type');
  const callNames = new Map<string, string>();
  const toolMediaInResponse = !baseModel(model).startsWith('gemini-1.') && !baseModel(model).startsWith('gemini-2.');
  for (const rawItem of Array.isArray(input) ? input : []) {
    if (!isObject(rawItem)) continue;
    const type = text(rawItem.type);
    if (type === 'function_call' || type === 'custom_tool_call') {
      const name = trimmed(rawItem.name);
      if (name === '') throw new Error(`${type} item is missing name`);
      const callID = trimmed(rawItem.call_id) || trimmed(rawItem.id);
      const args = type === 'custom_tool_call'
        ? { input: jsonString(rawItem.input) }
        : objectValue(rawItem.arguments, 'arguments');
      const part = { functionCall: wireFunctionCall(callID, name, args) } as unknown as GeminiPart;
      if (options.functionCallThoughtSignatureEnabled) part.thoughtSignature = THOUGHT_SIGNATURE_BYPASS;
      if (callID !== '') callNames.set(callID, name);
      appendGeminiPart(request, 'model', part);
      continue;
    }
    if (type === 'function_call_output' || type === 'custom_tool_call_output') {
      const callID = trimmed(rawItem.call_id) || trimmed(rawItem.id);
      const name = trimmed(rawItem.name) || callNames.get(callID) || '';
      let output: JsonObject;
      let media: GeminiPart[] = [];
      if (Array.isArray(rawItem.output) && rawItem.output.length > 0 && rawItem.output.every((part) =>
        isObject(part) && ['input_text', 'output_text', 'text', 'input_image', 'input_file', 'input_audio', 'input_video'].includes(text(part.type)))) {
        const texts: string[] = [];
        const labels: string[] = [];
        for (const rawPart of rawItem.output) {
          const part = rawPart as JsonObject;
          if (['input_text', 'output_text', 'text'].includes(text(part.type))) {
            if (text(part.text) !== '') texts.push(text(part.text));
          } else {
            const kind = text(part.type).replace(/^input_/, '');
            const label = `[${kind}]`;
            if (!labels.includes(label)) labels.push(label);
            const allowed = toolMediaInResponse && (kind === 'image' || kind === 'file');
            if (allowed) media.push(...responsesPartToGemini(part, options));
          }
        }
        output = texts.length > 0 ? toolOutputValue(texts.join('\n'))
          : media.length > 0 ? {} : toolOutputValue(labels.join(' '));
      } else {
        output = toolOutputValue(rawItem.output);
      }
      const response: JsonObject = { name, response: output };
      if (toolMediaInResponse && media.length > 0) response.parts = media;
      if (callID !== '') response.id = callID;
      appendGeminiPart(request, 'user', { functionResponse: response as unknown as GeminiPart['functionResponse'] });
      if (!toolMediaInResponse && media.length > 0) {
        const last = request.contents!.at(-1)!;
        last.parts!.push(...media);
      }
      continue;
    }
    const role = ['assistant', 'model'].includes(trimmed(rawItem.role)) ? 'model'
      : ['system', 'developer'].includes(trimmed(rawItem.role)) ? 'system' : 'user';
    const parts = responsesContentToGemini(rawItem.content, options);
    if (role === 'system') {
      for (const part of parts) if (part.text !== undefined && part.text !== '') system.push(part.text);
    } else if (parts.length > 0) {
      request.contents!.push({ role, parts });
    }
  }
  const contents = request.contents ?? [];
  let end = contents.length;
  while (end > 0) {
    const content = contents[end - 1];
    if (content.role !== 'model' || (content.parts ?? []).some((part) => part.functionCall !== undefined)) break;
    end -= 1;
  }
  if (end < contents.length && end > 0 && contents[end - 1].role === 'user') request.contents = contents.slice(0, end);
  if (system.length > 0) (request as unknown as JsonObject).systemInstruction = { parts: [{ text: system.join('\n') }] };
  return request as unknown as JsonObject;
}

function geminiMediaToChat(part: GeminiPart): JsonObject | null {
  if (part.inlineData !== undefined) {
    const mime = text(part.inlineData.mimeType).toLowerCase().replace('image/jpg', 'image/jpeg');
    if (['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(mime)) {
      return { type: 'image_url', image_url: { url: `data:${mime};base64,${text(part.inlineData.data)}`, detail: 'auto' } };
    }
    if (mime === 'application/pdf') {
      return { type: 'file', file: { filename: 'document.pdf', file_data: `data:application/pdf;base64,${text(part.inlineData.data)}` } };
    }
    if (mime.startsWith('text/') || ['application/json', 'application/xml', 'application/javascript'].includes(mime)) {
      const decoded = new TextDecoder().decode(Buffer.from(text(part.inlineData.data), 'base64'));
      return { type: 'text', text: decoded };
    }
    if (['audio/wav', 'audio/x-wav', 'audio/wave'].includes(mime)) {
      return { type: 'input_audio', input_audio: { data: text(part.inlineData.data), format: 'wav' } };
    }
    if (['audio/mp3', 'audio/mpeg'].includes(mime)) {
      return { type: 'input_audio', input_audio: { data: text(part.inlineData.data), format: 'mp3' } };
    }
    return null;
  }
  if (part.fileData !== undefined) {
    const mime = text(part.fileData.mimeType).trim().toLowerCase().replace('image/jpg', 'image/jpeg');
    if (mime !== '' && !['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(mime)) return null;
    return { type: 'image_url', image_url: { url: text(part.fileData.fileUri), detail: 'auto' } };
  }
  return null;
}

class GeminiFunctionHistory {
  private readonly reserved = new Set<string>();
  private readonly pending: Array<{ id: string; name: string }> = [];
  private next = 1;

  constructor(contents: GeminiChatContent[]) {
    for (const content of contents) {
      for (const part of content.parts ?? []) {
        if (text(part.functionCall?.id) !== '') this.reserved.add(text(part.functionCall!.id));
        if (part.functionResponse !== undefined && text(part.functionResponse.id) !== '') this.reserved.add(text(part.functionResponse.id));
      }
    }
  }

  add(call: FunctionCall): string {
    const id = text(call.id) || this.fallback();
    this.pending.push({ id, name: call.functionName });
    return id;
  }

  match(response: GeminiPart['functionResponse']): string {
    const explicit = text(response?.id);
    if (explicit !== '') {
      const index = this.pending.findIndex((call) => call.id === explicit);
      if (index >= 0) this.pending.splice(index, 1);
      return explicit;
    }
    const index = this.pending.findIndex((call) => text(response?.name) === '' || call.name === response!.name);
    if (index < 0) return this.fallback();
    return this.pending.splice(index, 1)[0].id;
  }

  private fallback(): string {
    let id: string;
    do {
      id = `call_${this.next++}`;
    } while (this.reserved.has(id));
    this.reserved.add(id);
    return id;
  }
}

export function geminiRequestToOpenAIChat(
  source: JsonObject,
  options: GeminiOpenAIConversionOptions = {},
): JsonObject {
  if (!isObject(source)) throw new Error('request is nil');
  const parsedRequest = geminiChatRequestFrom(source);
  const generation = parsedRequest.generationConfig as unknown as JsonObject;
  const model = options.model || '';
  const out: JsonObject = { model, messages: [], stream: options.stream === true };
  const nativeConfig = isObject(generation.thinkingConfig)
    ? generation.thinkingConfig
    : isObject(generation.thinking_config) ? generation.thinking_config : undefined;
  const nativeIntent = reasoningIntentFromGemini({
    generationConfig: nativeConfig === undefined ? {} : { thinkingConfig: nativeConfig },
  });
  const intent = resolveGeminiDefault(options.model || text(source.model), nativeIntent);
  const effort = effectiveEffort(intent);
  if (effort !== '') out.reasoning_effort = effort;
  const contents = parsedRequest.contents ?? [];
  const history = new GeminiFunctionHistory(contents);
  const messages: JsonObject[] = [];
  for (const content of contents) {
    const message: JsonObject = { role: content.role === 'model' ? 'assistant' : content.role === 'function' ? 'function' : content.role === 'user' ? 'user' : 'user' };
    const media: JsonObject[] = [];
    const tools: JsonObject[] = [];
    const thoughts: string[] = [];
    for (const rawPart of content.parts ?? []) {
      const part = rawPart as GeminiPart;
      if (typeof part.text === 'string' && part.text !== '') {
        if (part.thought === true) thoughts.push(part.text);
        else media.push({ type: 'text', text: part.text });
      } else if (part.inlineData !== undefined || part.fileData !== undefined) {
        const converted = geminiMediaToChat(part);
        if (converted !== null) media.push(converted);
      } else if (part.functionCall !== undefined) {
        tools.push({
          id: history.add(part.functionCall), type: 'function',
          function: { name: part.functionCall.functionName, arguments: jsonString(part.functionCall.arguments) },
        });
      } else if (part.functionResponse !== undefined) {
        messages.push({
          role: 'tool', tool_call_id: history.match(part.functionResponse),
          content: JSON.stringify(part.functionResponse.response ?? {}),
        });
      }
    }
    if (tools.length > 0) message.tool_calls = tools;
    if (media.length === 1 && media[0].type === 'text') message.content = media[0].text;
    else if (media.length > 0) message.content = media;
    if (thoughts.length > 0) message.reasoning_content = thoughts.join('\n');
    if (media.length > 0 || tools.length > 0 || thoughts.length > 0) messages.push(message);
  }
  const systemInstructions = parsedRequest.systemInstructions;
  if (systemInstructions !== undefined && Array.isArray(systemInstructions.parts)) {
    const systemText = systemInstructions.parts.map((part) => text(part.text)).filter((value) => value !== '').join('\n');
    if (systemText !== '') messages.unshift({ role: 'system', content: systemText });
  }
  out.messages = messages;
  for (const [target, keys] of [
    ['temperature', ['temperature']], ['top_p', ['topP', 'top_p']], ['top_k', ['topK', 'top_k']],
    ['max_tokens', ['maxOutputTokens', 'max_output_tokens']],
  ] as const) {
    const value = member(generation, ...keys);
    if (value !== undefined && value !== null) out[target] = value;
  }
  const stops = stopSequences(generation.stopSequences ?? generation.stop_sequences);
  if (stops.length > 0) out.stop = stops.slice(0, 4);
  const count = generation.candidateCount ?? generation.candidate_count;
  if (count !== undefined && count !== null) out.n = count;
  const functions: JsonObject[] = [];
  for (const rawTool of Array.isArray(source.tools) ? source.tools : []) {
    if (!isObject(rawTool)) continue;
    const declarations = rawTool.functionDeclarations ?? rawTool.function_declarations;
    for (const declaration of Array.isArray(declarations) ? declarations : isObject(declarations) ? [declarations] : []) {
      if (!isObject(declaration)) continue;
      const fn: JsonObject = { name: declaration.name };
      if (declaration.description !== undefined) fn.description = declaration.description;
      if (declaration.parameters !== undefined) fn.parameters = declaration.parameters;
      functions.push({ type: 'function', function: fn });
    }
  }
  if (functions.length > 0) out.tools = functions;
  return out;
}

export function geminiRequestToOpenAIResponses(
  source: JsonObject,
  options: GeminiOpenAIConversionOptions = {},
): JsonObject {
  return chatRequestToResponses(geminiRequestToOpenAIChat(source, options));
}

function applyGoogleExtensions(request: JsonObject, config: JsonObject): void {
  const extra = sourceExtraBody(request.extra_body ?? request.extraBody);
  if (!isObject(extra.google)) return;
  const google = extra.google;
  if (hasOwn(google, 'thinkingConfig')) throw new Error('extra_body.google.thinkingConfig is not supported, use extra_body.google.thinking_config instead');
  if (hasOwn(google, 'imageConfig')) throw new Error('extra_body.google.imageConfig is not supported, use extra_body.google.image_config instead');
  if (isObject(google.thinking_config)) {
    const thinking = google.thinking_config;
    if (hasOwn(thinking, 'thinkingBudget')) throw new Error('extra_body.google.thinking_config.thinkingBudget is not supported, use extra_body.google.thinking_config.thinking_budget instead');
    const converted: JsonObject = {};
    if (hasOwn(thinking, 'thinking_budget')) {
      if (!Number.isSafeInteger(thinking.thinking_budget)) throw new Error('extra_body.google.thinking_config.thinking_budget must be an integer');
      converted.thinkingBudget = thinking.thinking_budget;
    }
    if (hasOwn(thinking, 'include_thoughts')) {
      if (typeof thinking.include_thoughts !== 'boolean') throw new Error('extra_body.google.thinking_config.include_thoughts must be a boolean');
      converted.includeThoughts = thinking.include_thoughts;
    }
    if (hasOwn(thinking, 'thinking_level')) {
      if (typeof thinking.thinking_level !== 'string') throw new Error('extra_body.google.thinking_config.thinking_level must be a string');
      converted.thinkingLevel = thinking.thinking_level;
    }
    if (Object.keys(converted).length > 0) config.thinkingConfig = converted;
  }
  if (isObject(google.image_config)) {
    const image = google.image_config;
    if (hasOwn(image, 'aspectRatio')) throw new Error('extra_body.google.image_config.aspectRatio is not supported, use extra_body.google.image_config.aspect_ratio instead');
    if (hasOwn(image, 'imageSize')) throw new Error('extra_body.google.image_config.imageSize is not supported, use extra_body.google.image_config.image_size instead');
    const converted: JsonObject = {};
    if (hasOwn(image, 'aspect_ratio')) converted.aspectRatio = image.aspect_ratio;
    if (hasOwn(image, 'image_size')) converted.imageSize = image.image_size;
    if (Object.keys(converted).length > 0) config.imageConfig = converted;
  }
}

function sourceExtraBody(value: unknown): JsonObject {
  if (isObject(value)) return value;
  if (typeof value === 'string') {
    const parsed = parseJson(value);
    if (isObject(parsed)) return parsed;
  }
  return {};
}

export function openAIChatRequestToGemini(
  source: JsonObject,
  options: GeminiOpenAIConversionOptions = {},
): JsonObject {
  if (!isObject(source)) throw new Error('request is nil');
  const config: JsonObject = {};
  if (source.temperature !== undefined && source.temperature !== null) config.temperature = source.temperature;
  if (source.top_p !== undefined && source.top_p !== null) config.topP = source.top_p;
  const maxTokens = source.max_completion_tokens ?? source.max_tokens;
  if (maxTokens !== undefined && maxTokens !== null) config.maxOutputTokens = maxTokens;
  if (source.seed !== undefined && source.seed !== null) config.seed = source.seed;
  if (options.supportsImagine) config.responseModalities = ['TEXT', 'IMAGE'];
  const stops = stopSequences(source.stop);
  if (stops.length > 0) config.stopSequences = stops.slice(0, 5);
  applyGoogleExtensions(source, config);
  const model = options.model || text(source.model);

  const functions: JsonObject[] = [];
  for (const rawTool of Array.isArray(source.tools) ? source.tools : []) {
    if (!isObject(rawTool) || rawTool.type !== 'function' || !isObject(rawTool.function)) continue;
    const fn: JsonObject = { ...cloneJson(rawTool.function) };
    const parameters = cleanFunctionParameters(fn.parameters);
    if (parameters === undefined) delete fn.parameters;
    else fn.parameters = parameters;
    functions.push(fn);
  }
  const request: GeminiChatRequest = { contents: [], generationConfig: config as GeminiChatRequest['generationConfig'] };
  applyConvertedGeminiReasoning(
    request as unknown as JsonObject,
    model,
    reasoningIntentFromOpenAiChat(options.reasoning?.source ?? source),
    options,
  );
  if (functions.length > 0) {
    request.tools = [{ functionDeclarations: functions }];
    const toolConfig = toolChoiceConfig(source.tool_choice);
    if (toolConfig !== undefined) request.toolConfig = toolConfig as GeminiChatRequest['toolConfig'];
  }
  // The reasoning pass replaces generationConfig with a copy, so writes that
  // follow it have to target the live object or they are dropped.
  const generation = request.generationConfig as unknown as JsonObject;
  if (isObject(source.response_format) && ['json_schema', 'json_object'].includes(text(source.response_format.type))) {
    generation.responseMimeType = 'application/json';
    const schema = isObject(source.response_format.json_schema) ? source.response_format.json_schema.schema : undefined;
    applyResponseSchema(generation, schema, options.supportsJSONSchema === true);
  }
  const system: string[] = [];
  const callNames = new Map<string, string>();
  for (const rawMessage of Array.isArray(source.messages) ? source.messages : []) {
    if (!isObject(rawMessage)) continue;
    const role = text(rawMessage.role);
    if (role === 'system' || role === 'developer') {
      system.push(contentText(rawMessage.content));
      continue;
    }
    if (role === 'tool' || role === 'function') {
      const callID = text(rawMessage.tool_call_id);
      const name = text(rawMessage.name) || callNames.get(callID) || '';
      const response: JsonObject = { name, response: toolOutputValue(contentText(rawMessage.content)) };
      if (callID !== '') response.id = callID;
      appendGeminiPart(request, 'user', { functionResponse: response as unknown as GeminiPart['functionResponse'] });
      continue;
    }
    const parts: GeminiPart[] = [];
    let signatureAttached = false;
    for (const rawCall of Array.isArray(rawMessage.tool_calls) ? rawMessage.tool_calls : []) {
      if (!isObject(rawCall) || !isObject(rawCall.function)) continue;
      const rawArgs = text(rawCall.function.arguments);
      const parsed = rawArgs === '' ? {} : parseJson(rawArgs);
      if (!isObject(parsed)) throw new Error(`invalid arguments for function ${text(rawCall.function.name)}, args: ${rawArgs}`);
      const part = {
        functionCall: wireFunctionCall(text(rawCall.id), text(rawCall.function.name), parsed),
      } as unknown as GeminiPart;
      if ((role === 'assistant' || role === 'model') && options.functionCallThoughtSignatureEnabled && !signatureAttached) {
        part.thoughtSignature = THOUGHT_SIGNATURE_BYPASS;
        signatureAttached = true;
      }
      parts.push(part);
      callNames.set(text(rawCall.id), text(rawCall.function.name));
    }
    if (typeof rawMessage.content === 'string') {
      if (rawMessage.content !== '') parts.push(...chatPartToGemini({ type: 'text', text: rawMessage.content }, options));
    } else {
      for (const part of mediaParts(rawMessage.content)) parts.push(...chatPartToGemini(part, options));
    }
    if ((role === 'assistant' || role === 'model') && options.functionCallThoughtSignatureEnabled && !signatureAttached) {
      const first = parts.find((part) => typeof part.text === 'string' && part.text !== '');
      if (first !== undefined) first.thoughtSignature = THOUGHT_SIGNATURE_BYPASS;
    }
    if (parts.length > 0) request.contents!.push({ role: role === 'assistant' ? 'model' : role, parts });
  }
  if (system.length > 0) (request as unknown as JsonObject).systemInstruction = { parts: [{ text: system.join('\n') }] };
  return request as unknown as JsonObject;
}

/** Go `UsageFromGeminiMetadata`, including provider-native sidecars and modality details. */
export function usageFromGeminiMetadata(metadata: unknown, fallbackPromptTokens = 0): Usage | null {
  if (!isObject(metadata)) {
    if (fallbackPromptTokens <= 0) return null;
    const usage = emptyUsage();
    usage.promptTokens = fallbackPromptTokens;
    usage.promptTokensDetails.textTokens = fallbackPromptTokens;
    return usage;
  }
  const native = geminiUsageMetadataFrom(metadata);
  const usage = emptyUsage();
  usage.promptTokens = native.promptTokenCount + native.toolUsePromptTokenCount;
  if (usage.promptTokens <= 0 && fallbackPromptTokens > 0) usage.promptTokens = fallbackPromptTokens;
  usage.completionTokens = native.candidatesTokenCount + native.thoughtsTokenCount;
  usage.totalTokens = native.totalTokenCount;
  usage.billingUsage = cloneBillingUsage(native.billingUsage) ?? newGeminiChatBillingUsage(native);
  usage.completionTokenDetails.reasoningTokens = native.thoughtsTokenCount;
  usage.promptTokensDetails.cachedTokens = native.cachedContentTokenCount;
  for (const detail of [...native.promptTokensDetails, ...native.toolUsePromptTokensDetails]) {
    const modality = normalizeGeminiModality(detail.modality);
    if (modality === 'AUDIO') usage.promptTokensDetails.audioTokens += detail.tokenCount;
    else if (modality === 'IMAGE') usage.promptTokensDetails.imageTokens += detail.tokenCount;
    else if (modality === 'TEXT') usage.promptTokensDetails.textTokens += detail.tokenCount;
  }
  for (const detail of native.candidatesTokensDetails) {
    const modality = normalizeGeminiModality(detail.modality);
    if (modality === 'IMAGE') usage.completionTokenDetails.imageTokens += detail.tokenCount;
    else if (modality === 'AUDIO') usage.completionTokenDetails.audioTokens += detail.tokenCount;
    else if (modality === 'TEXT') usage.completionTokenDetails.textTokens += detail.tokenCount;
  }
  if (usage.totalTokens > 0 && usage.completionTokens <= 0) usage.completionTokens = usage.totalTokens - usage.promptTokens;
  if (usage.promptTokens > 0 && usage.promptTokensDetails.textTokens === 0 && usage.promptTokensDetails.audioTokens === 0) {
    usage.promptTokensDetails.textTokens = usage.promptTokens;
  }
  return usage;
}

/** Restores native Gemini metadata when the sidecar is Gemini; otherwise maps Chat usage losslessly. */
export function geminiUsageMetadataFromUsage(value: unknown): GeminiUsageMetadata {
  const usage = usageFromJson(value);
  const billing = cloneBillingUsage(usage.billingUsage);
  if (billing?.geminiUsageMetadata !== undefined && billing.geminiUsageMetadata !== null &&
    (billing.source === 'gemini_chat' || billing.semantic === 'gemini')) {
    const metadata = cloneGeminiUsageMetadata(billing.geminiUsageMetadata)!;
    metadata.billingUsage = cloneBillingUsage(billing) ?? undefined;
    return metadata;
  }
  const snapshot = billing ?? newOpenAIChatBillingUsage(usage);
  const metadata: GeminiUsageMetadata = {
    promptTokenCount: usage.promptTokens || usage.inputTokens,
    toolUsePromptTokenCount: 0,
    candidatesTokenCount: usage.completionTokens || usage.outputTokens,
    totalTokenCount: usage.totalTokens || (usage.promptTokens || usage.inputTokens) + (usage.completionTokens || usage.outputTokens),
    thoughtsTokenCount: usage.completionTokenDetails.reasoningTokens,
    cachedContentTokenCount: usage.promptTokensDetails.cachedTokens,
    promptTokensDetails: [],
    toolUsePromptTokensDetails: [],
    candidatesTokensDetails: [],
  };
  const append = (target: GeminiPromptTokensDetails[], modality: string, count: number): void => {
    if (count !== 0) target.push({ modality, tokenCount: count });
  };
  append(metadata.promptTokensDetails, 'TEXT', usage.promptTokensDetails.textTokens);
  append(metadata.promptTokensDetails, 'IMAGE', usage.promptTokensDetails.imageTokens);
  append(metadata.promptTokensDetails, 'AUDIO', usage.promptTokensDetails.audioTokens);
  append(metadata.candidatesTokensDetails, 'TEXT', usage.completionTokenDetails.textTokens);
  append(metadata.candidatesTokensDetails, 'IMAGE', usage.completionTokenDetails.imageTokens);
  append(metadata.candidatesTokensDetails, 'AUDIO', usage.completionTokenDetails.audioTokens);
  if (snapshot !== null) metadata.billingUsage = snapshot;
  return metadata;
}

function geminiUsageMetadataToWire(metadata: GeminiUsageMetadata): JsonObject {
  const out: JsonObject = {
    promptTokenCount: metadata.promptTokenCount,
    toolUsePromptTokenCount: metadata.toolUsePromptTokenCount,
    candidatesTokenCount: metadata.candidatesTokenCount,
    totalTokenCount: metadata.totalTokenCount,
    thoughtsTokenCount: metadata.thoughtsTokenCount,
    cachedContentTokenCount: metadata.cachedContentTokenCount,
    promptTokensDetails: cloneJson(metadata.promptTokensDetails),
    toolUsePromptTokensDetails: cloneJson(metadata.toolUsePromptTokensDetails),
    candidatesTokensDetails: cloneJson(metadata.candidatesTokensDetails),
  };
  if (metadata.billingUsage !== undefined && metadata.billingUsage !== null) {
    out.billing_usage = marshalBillingUsage(metadata.billingUsage);
  }
  return out;
}

function chatUsageFromResponses(value: unknown): JsonObject {
  const usage = usageFromJson(value);
  const prompt = usage.inputTokens !== 0 ? usage.inputTokens : usage.promptTokens;
  const completion = usage.outputTokens !== 0 ? usage.outputTokens : usage.completionTokens;
  usage.promptTokens = prompt;
  usage.completionTokens = completion;
  usage.totalTokens = usage.totalTokens || prompt + completion;
  usage.promptTokensDetails = usage.inputTokensDetails ?? usage.promptTokensDetails;
  usage.completionTokenDetails = usage.outputTokensDetails ?? usage.completionTokenDetails;
  usage.billingUsage = cloneBillingUsage(usage.billingUsage) ?? newOpenAIResponsesBillingUsage(usage);
  return marshalUsage(usage);
}

function responsesUsageFromChat(value: unknown): JsonObject {
  const usage = usageFromJson(value);
  const input = usage.promptTokens || usage.inputTokens;
  const output = usage.completionTokens || usage.outputTokens;
  const out: JsonObject = {
    input_tokens: input,
    output_tokens: output,
    total_tokens: usage.totalTokens || input + output,
    input_tokens_details: null,
  };
  const inputDetails = usage.inputTokensDetails ?? usage.promptTokensDetails;
  const outputDetails = usage.outputTokensDetails ?? usage.completionTokenDetails;
  out.input_tokens_details = marshalUsage({ ...usage, promptTokensDetails: inputDetails }).prompt_tokens_details;
  out.output_tokens_details = marshalUsage({ ...usage, completionTokenDetails: outputDetails }).completion_tokens_details;
  if (usage.usageSemantic !== '') out.usage_semantic = usage.usageSemantic;
  if (usage.usageSource !== '') out.usage_source = usage.usageSource;
  if (usage.billingUsage !== undefined && usage.billingUsage !== null) out.billing_usage = marshalBillingUsage(usage.billingUsage);
  if (usage.cost !== undefined && usage.cost !== null) out.cost = usage.cost;
  if (usage.claudeCacheCreation5mTokens !== 0) out.claude_cache_creation_5_m_tokens = usage.claudeCacheCreation5mTokens;
  if (usage.claudeCacheCreation1hTokens !== 0) out.claude_cache_creation_1_h_tokens = usage.claudeCacheCreation1hTokens;
  return out;
}

function geminiFinishReason(reason: unknown): string {
  switch (text(reason)) {
    case 'MAX_TOKENS':
    case 'CONTINUATION':
      return 'length';
    case 'SAFETY':
    case 'RECITATION':
    case 'BLOCKLIST':
    case 'PROHIBITED_CONTENT':
    case 'SPII':
    case 'OTHER':
      return 'content_filter';
    default:
      return reason === undefined || reason === null || reason === '' ? 'stop' : 'content_filter';
  }
}

interface RenderedPart {
  text: string;
  startByte: number;
}

interface RenderedCandidate {
  content: string;
  reasoning: string;
  tools: JsonObject[];
  parts: RenderedPart[];
}

function renderCandidate(candidate: GeminiChatCandidate, stream: boolean): RenderedCandidate {
  const pieces: string[] = [];
  const tools: JsonObject[] = [];
  const spans: RenderedPart[] = [];
  let reasoning = '';
  let appended = 0;
  let lastWasText = false;
  let byteOffset = 0;
  const separator = (isText: boolean): void => {
    if (appended > 0 && !(isText && lastWasText)) {
      pieces.push('\n');
      byteOffset += 1;
    }
    appended += 1;
    lastWasText = isText;
  };
  for (const rawPart of candidate.content?.parts ?? []) {
    const part = rawPart as GeminiPart;
    spans.push({ text: '', startByte: -1 });
    if (part.inlineData !== undefined) {
      const mime = text(part.inlineData.mimeType);
      if (stream && !mime.toLowerCase().startsWith('image/')) continue;
      separator(false);
      const rendered = `${mime.toLowerCase().startsWith('image/') ? '![image]' : '[media]'}(data:${mime};base64,${text(part.inlineData.data)})`;
      pieces.push(rendered);
      byteOffset += utf8Length(rendered);
    } else if (part.functionCall !== undefined) {
      tools.push({
        id: text(part.functionCall.id) || `call_${randomUUID()}`,
        type: 'function',
        function: { name: part.functionCall.functionName, arguments: JSON.stringify(part.functionCall.arguments ?? {}) },
      });
    } else if (part.thought === true) {
      reasoning = stream ? reasoning + part.text : text(part.text);
      if (stream) {
        separator(false);
        const rendered = text(part.text);
        pieces.push(rendered);
        byteOffset += utf8Length(rendered);
      }
    } else if (part.executableCode !== undefined) {
      separator(false);
      const rendered = `\`\`\`${text(part.executableCode.language)}\n${text(part.executableCode.code)}\n\`\`\`${stream ? '\n' : ''}`;
      pieces.push(rendered);
      byteOffset += utf8Length(rendered);
    } else if (part.codeExecutionResult !== undefined) {
      separator(false);
      const rendered = `\`\`\`output\n${text(part.codeExecutionResult.output)}\n\`\`\`${stream ? '\n' : ''}`;
      pieces.push(rendered);
      byteOffset += utf8Length(rendered);
    } else if (typeof part.text === 'string' && part.text !== '') {
      separator(true);
      spans[spans.length - 1] = { text: part.text, startByte: byteOffset };
      pieces.push(part.text);
      byteOffset += utf8Length(part.text);
    }
  }
  return { content: pieces.join(''), reasoning, tools, parts: spans };
}

interface GroundingChunk {
  web?: { uri?: string; title?: string };
  retrievedContext?: { uri?: string; title?: string };
}

interface GroundingSupport {
  segment?: { partIndex?: number; startIndex?: number; endIndex?: number; text?: string };
  groundingChunkIndices?: number[];
}

function groundingChunks(metadata: GeminiGroundingMetadata | undefined): GroundingChunk[] {
  return Array.isArray(metadata?.groundingChunks) ? metadata!.groundingChunks as GroundingChunk[] : [];
}

function groundingSupports(metadata: GeminiGroundingMetadata | undefined): GroundingSupport[] {
  return Array.isArray(metadata?.groundingSupports) ? metadata!.groundingSupports as GroundingSupport[] : [];
}

function appendCitations(
  annotations: JsonObject[],
  chunks: GroundingChunk[],
  supports: GroundingSupport[],
  resolve: (support: GroundingSupport) => [number, number] | null,
  seen: Set<string>,
  prefix: string,
): void {
  for (const support of supports) {
    const range = resolve(support);
    if (range === null) continue;
    const [start, end] = range;
    for (const chunkIndex of support.groundingChunkIndices ?? []) {
      const source = chunks[chunkIndex]?.web ?? chunks[chunkIndex]?.retrievedContext;
      if (source === undefined || text(source.uri) === '') continue;
      const key = `${prefix}${start}:${end}:${source.uri}`;
      if (seen.has(key)) continue;
      seen.add(key);
      annotations.push({ type: 'url_citation', url_citation: { start_index: start, end_index: end, url: source.uri, title: source.title ?? '' } });
    }
  }
}

function nonStreamCitations(candidate: GeminiChatCandidate, rendered: RenderedCandidate): JsonObject[] {
  const metadata = candidate.groundingMetadata;
  const chunks = groundingChunks(metadata);
  if (chunks.length === 0) return [];
  const textIndexes = rendered.parts.flatMap((part, index) => part.startByte >= 0 ? [index] : []);
  const annotations: JsonObject[] = [];
  appendCitations(annotations, chunks, groundingSupports(metadata), (support) => {
    const segment = support.segment;
    if (segment === undefined) return null;
    const partIndex = segment.partIndex ?? (textIndexes.length === 1 ? textIndexes[0] : -1);
    const part = rendered.parts[partIndex];
    const startByte = intValue(segment.startIndex);
    const endByte = intValue(segment.endIndex);
    if (part === undefined || part.startByte < 0 || startByte < 0 || endByte <= startByte || endByte > utf8Length(part.text)) return null;
    if (utf8Slice(part.text, 0, startByte) === null || utf8Slice(part.text, 0, endByte) === null) return null;
    if (text(segment.text) !== '' && utf8Slice(part.text, startByte, endByte) !== segment.text) return null;
    const start = runeCount(utf8Slice(rendered.content, 0, part.startByte) ?? '') + runeCount(utf8Slice(part.text, 0, startByte) ?? '');
    const end = runeCount(utf8Slice(rendered.content, 0, part.startByte) ?? '') + runeCount(utf8Slice(part.text, 0, endByte) ?? '');
    return [start, end];
  }, new Set(), '');
  return annotations;
}

export function geminiResponseToOpenAIChat(
  source: JsonObject,
  id = '',
  created = 0,
  options: GeminiOpenAIConversionOptions = {},
): JsonObject {
  if (!isObject(source)) throw new Error('response is nil');
  const responseID = id || `chatcmpl-${randomUUID()}`;
  const createdAt = created || Math.floor(Date.now() / 1000);
  const parsedResponse = geminiChatResponseFrom(source);
  const candidates = parsedResponse.candidates;
  const choices = candidates.map((candidate) => {
    const rendered = renderCandidate(candidate, false);
    const anyTool = rendered.tools.length > 0;
    const message: JsonObject = { role: 'assistant', content: rendered.content };
    if (rendered.reasoning !== '') message.reasoning_content = rendered.reasoning;
    if (rendered.tools.length > 0) message.tool_calls = rendered.tools;
    const annotations = nonStreamCitations(candidate, rendered);
    if (annotations.length > 0) message.annotations = annotations;
    return { index: intValue(candidate.index), message, finish_reason: anyTool ? 'tool_calls' : geminiFinishReason(candidate.finishReason) };
  });
  const usage = usageFromGeminiMetadata(source.usageMetadata ?? source.usage_metadata, intValue(options.promptTokens));
  return {
    id: responseID, object: 'chat.completion', created: createdAt, model: options.model || '',
    choices, ...(usage === null ? {} : { usage: marshalUsage(usage) }),
  };
}

export function openAIChatResponseToGemini(
  source: JsonObject,
  options: GeminiOpenAIConversionOptions = {},
): JsonObject {
  if (!isObject(source)) throw new Error('response is nil');
  const metadata = geminiUsageMetadataToWire(geminiUsageMetadataFromUsage(source.usage));
  const candidates = (Array.isArray(source.choices) ? source.choices : []).filter(isObject).map((rawChoice) => {
    const message = isObject(rawChoice.message) ? rawChoice.message : {};
    const parts: JsonObject[] = [];
    if (contentText(message.content) !== '') parts.push({ text: contentText(message.content) });
    for (const rawCall of Array.isArray(message.tool_calls) ? message.tool_calls : []) {
      if (!isObject(rawCall) || !isObject(rawCall.function)) continue;
      const rawArgs = text(rawCall.function.arguments);
      const parsed = rawArgs.trim() === '' || rawArgs.trim() === 'null' ? {} : parseJson(rawArgs);
      parts.push({
        functionCall: wireFunctionCall(text(rawCall.id), text(rawCall.function.name), isObject(parsed) ? parsed : { arguments: rawArgs }),
      });
    }
    const reason = text(rawChoice.finish_reason);
    return {
      index: intValue(rawChoice.index), content: { role: 'model', parts }, safetyRatings: [],
      finishReason: reason === 'length' ? 'MAX_TOKENS' : reason === 'content_filter' ? 'SAFETY' : 'STOP',
    };
  });
  return { candidates, usageMetadata: metadata };
}

export function responsesResponseToGemini(
  source: JsonObject,
  options: GeminiOpenAIConversionOptions = {},
): JsonObject {
  const chat = responsesResponseToChat(source);
  chat.usage = chatUsageFromResponses(source.usage);
  return openAIChatResponseToGemini(chat, options);
}

export function geminiResponseToOpenAIResponses(
  source: JsonObject,
  id = '',
  created = 0,
  options: GeminiOpenAIConversionOptions = {},
): JsonObject {
  const chat = geminiResponseToOpenAIChat(source, id, created, options);
  const usage = usageFromGeminiMetadata(source.usageMetadata ?? source.usage_metadata, intValue(options.promptTokens));
  if (usage !== null) chat.usage = marshalUsage(usage);
  const response = chatResponseToResponses(chat, id);
  response.usage = responsesUsageFromChat(chat.usage);
  return response;
}

function sse(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

function eventData(event: string): string {
  return event.split(/\r\n|\r|\n/)
    .filter((line) => line === 'data:' || line.startsWith('data: '))
    .map((line) => line.slice(5).trimStart())
    .join('\n');
}

function eventPayload(event: string): JsonObject | null {
  const data = eventData(event);
  if (data === '' || data === '[DONE]') return null;
  try {
    const value: unknown = JSON.parse(data);
    return isObject(value) ? value : null;
  } catch {
    return null;
  }
}

function sseFrames(output: string): string[] {
  return output.split('\n\n').filter((frame) => frame !== '');
}

function feedFrames(output: string, consume: (frame: string) => string): string {
  return sseFrames(output).map(consume).join('');
}

function chatChunk(id: string, created: number, model: string, choices: JsonObject[], usage?: unknown): JsonObject {
  return {
    id, object: 'chat.completion.chunk', created, model, choices,
    ...(usage === undefined ? {} : { usage }),
  };
}

function nonZeroUsage(value: unknown): Usage | null {
  const usage = usageFromJson(value);
  const nonZero = usage.promptTokens !== 0 || usage.completionTokens !== 0 || usage.totalTokens !== 0 ||
    usage.inputTokens !== 0 || usage.outputTokens !== 0 || usage.billingUsage !== undefined;
  return nonZero ? usage : null;
}

type PartialPath = Array<{ member: string } | { index: number }>;

function parsePartialPath(path: string): PartialPath {
  const value = path.trim();
  if (!value.startsWith('$')) throw new Error(`unsupported Gemini partial argument path ${JSON.stringify(path)}`);
  const segments: PartialPath = [];
  let offset = 1;
  while (offset < value.length) {
    if (value[offset] === '.') {
      offset += 1;
      const start = offset;
      while (offset < value.length && value[offset] !== '.' && value[offset] !== '[') offset += 1;
      const name = value.slice(start, offset);
      if (name === '' || /[\]*?]/.test(name)) throw new Error(`unsupported member ${JSON.stringify(name)} in Gemini partial argument path`);
      segments.push({ member: name });
    } else if (value[offset] === '[') {
      offset += 1;
      if (value[offset] === '\'' || value[offset] === '"') {
        const quote = value[offset];
        const start = offset;
        offset += 1;
        while (offset < value.length && value[offset] !== quote) {
          if (value[offset] === '\\') offset += 1;
          offset += 1;
        }
        if (offset >= value.length) throw new Error('unterminated quoted member');
        let raw = value.slice(start, offset + 1);
        if (quote === '\'') raw = `"${raw.slice(1, -1).replace(/\\'/g, "'").replace(/"/g, '\\"')}"`;
        const name: unknown = JSON.parse(raw);
        if (typeof name !== 'string') throw new Error(`invalid Gemini partial argument path ${JSON.stringify(path)}`);
        offset += 1;
        if (value[offset] !== ']') throw new Error('unterminated member selector');
        offset += 1;
        segments.push({ member: name });
      } else {
        const start = offset;
        while (offset < value.length && /[0-9]/.test(value[offset])) offset += 1;
        if (start === offset || value[offset] !== ']') throw new Error(`unsupported selector in Gemini partial argument path ${JSON.stringify(path)}`);
        const index = Number(value.slice(start, offset));
        if (!Number.isSafeInteger(index) || index > MAX_PARTIAL_ARRAY_INDEX) {
          throw new Error(`array index ${index} exceeds Gemini partial argument materialization limit ${MAX_PARTIAL_ARRAY_INDEX}`);
        }
        offset += 1;
        segments.push({ index });
      }
    } else {
      throw new Error(`unsupported selector at offset ${offset} in Gemini partial argument path ${JSON.stringify(path)}`);
    }
  }
  if (segments.length === 0) throw new Error(`Gemini partial argument path ${JSON.stringify(path)} targets the arguments root`);
  return segments;
}

function setPartialValue(current: unknown, path: PartialPath, value: unknown, appendString: boolean): unknown {
  if (path.length === 0) {
    return appendString && typeof current === 'string' && typeof value === 'string' ? current + value : value;
  }
  const segment = path[0];
  if ('index' in segment) {
    if (current !== undefined && current !== null && !Array.isArray(current)) throw new Error(`array index ${segment.index} traverses ${typeof current}`);
    const array = Array.isArray(current) ? current : [];
    while (array.length <= segment.index) array.push(undefined);
    array[segment.index] = setPartialValue(array[segment.index], path.slice(1), value, appendString);
    return array;
  }
  if (current !== undefined && current !== null && !isObject(current)) throw new Error(`member ${JSON.stringify(segment.member)} traverses ${typeof current}`);
  const object = isObject(current) ? current : {};
  object[segment.member] = setPartialValue(object[segment.member], path.slice(1), value, appendString);
  return object;
}

interface PartialTool {
  id: string;
  name: string;
  arguments: JsonObject;
}

interface GroundingStreamState {
  rendered: string;
  parts: Map<number, { text: string; spans: Array<{ start: number; end: number; renderedStart: number }> }>;
  chunks: GroundingChunk[];
}

interface ChatToolDelta {
  id: string;
  name: string;
  arguments: string;
  emitted: boolean;
}

export class ChatToGeminiStreamConverter {
  private id = '';
  private created = 0;
  private model: string;
  private finalized = false;
  private usage: Usage | null = null;
  private usageEmitted = false;
  private readonly seen = new Set<number>();
  private readonly finished = new Set<number>();
  private readonly tools = new Map<number, ChatToolDelta[]>();
  private readonly toolsByIndex = new Map<number, Map<number, ChatToolDelta>>();
  private readonly toolIDs = new Map<number, Map<string, ChatToolDelta>>();

  constructor(private readonly options: GeminiOpenAIConversionOptions = {}) {
    this.model = options.model || '';
  }

  convert(event: string): string {
    const data = eventData(event);
    if (data === '[DONE]') return this.finish();
    if (this.finalized) throw new Error('OpenAI chat to Gemini stream received data after finalization');
    const payload = eventPayload(event);
    if (payload === null) return event;
    if (payload.error !== undefined) throw new Error(jsonString(isObject(payload.error) ? payload.error.message : payload.error) || 'Upstream response failed');
    if (this.id === '' && typeof payload.id === 'string') this.id = payload.id;
    if (this.created === 0 && typeof payload.created === 'number') this.created = payload.created;
    if (this.model === '' && typeof payload.model === 'string') this.model = payload.model;
    const incomingUsage = nonZeroUsage(payload.usage);
    if (incomingUsage !== null) this.usage = incomingUsage;
    const candidates: JsonObject[] = [];
    for (const rawChoice of Array.isArray(payload.choices) ? payload.choices : []) {
      if (!isObject(rawChoice)) continue;
      const index = intValue(rawChoice.index);
      this.seen.add(index);
      const delta = isObject(rawChoice.delta) ? rawChoice.delta : {};
      const hasText = text(delta.content) !== '';
      const rawTools = Array.isArray(delta.tool_calls) ? delta.tool_calls : [];
      if (this.finished.has(index) && (hasText || rawTools.length > 0)) {
        throw new Error(`OpenAI chat choice ${index} received data after completion`);
      }
      if (this.finished.has(index)) continue;
      for (const [position, rawTool] of rawTools.entries()) {
        if (!isObject(rawTool) || !isObject(rawTool.function)) continue;
        this.appendTool(index, rawTool, intValue(rawTool.index, position));
      }
      const parts: JsonObject[] = [];
      if (hasText) parts.push({ text: text(delta.content) });
      const finish = text(rawChoice.finish_reason);
      if (finish !== '') {
        parts.push(...this.finishChoice(index));
        candidates.push({
          index, content: { role: 'model', parts }, safetyRatings: [],
          finishReason: finish === 'length' ? 'MAX_TOKENS' : finish === 'content_filter' ? 'SAFETY' : 'STOP',
        });
        this.finished.add(index);
      } else if (parts.length > 0) {
        candidates.push({ index, content: { role: 'model', parts }, safetyRatings: [] });
      }
    }
    if (candidates.length === 0) {
      if (payload.usage !== undefined && payload.usage !== null && this.finished.size > 0) {
        this.usageEmitted = true;
        return sse({ candidates: [], usageMetadata: geminiUsageMetadataToWire(geminiUsageMetadataFromUsage(this.usage ? marshalUsage(this.usage) : payload.usage)) });
      }
      return '';
    }
    if (payload.usage !== undefined && payload.usage !== null) this.usageEmitted = true;
    return sse({ candidates, usageMetadata: geminiUsageMetadataToWire(geminiUsageMetadataFromUsage(payload.usage)) });
  }

  finish(): string {
    if (this.finalized) return '';
    const indexes = [...this.seen].filter((index) => !this.finished.has(index)).sort((a, b) => a - b);
    const candidates = indexes.map((index) => ({
      index, content: { role: 'model', parts: this.finishChoice(index) }, safetyRatings: [], finishReason: 'STOP',
    }));
    this.finalized = true;
    if (candidates.length === 0) {
      if (this.usage === null || this.usageEmitted) return '';
      this.usageEmitted = true;
      return sse({ candidates: [], usageMetadata: geminiUsageMetadataToWire(geminiUsageMetadataFromUsage(marshalUsage(this.usage))) });
    }
    this.usageEmitted = this.usage !== null;
    return sse({ candidates, usageMetadata: geminiUsageMetadataToWire(geminiUsageMetadataFromUsage(this.usage ? marshalUsage(this.usage) : {})) });
  }

  private appendTool(choice: number, raw: JsonObject, index: number): void {
    if (index < 0) throw new Error(`OpenAI chat choice ${choice} received a negative tool index ${index}`);
    const fn = raw.function as JsonObject;
    const id = trimmed(raw.id);
    const ids = this.toolIDs.get(choice);
    let tool = id === '' ? undefined : ids?.get(id);
    if (tool === undefined) tool = this.toolsByIndex.get(choice)?.get(index);
    if (tool !== undefined && id !== '' && tool.id !== '' && tool.id !== id) tool = undefined;
    if (tool === undefined) {
      tool = { id, name: trimmed(fn.name), arguments: '', emitted: false };
      const byChoice = this.tools.get(choice) ?? [];
      byChoice.push(tool);
      this.tools.set(choice, byChoice);
    }
    const byIndex = this.toolsByIndex.get(choice) ?? new Map<number, ChatToolDelta>();
    byIndex.set(index, tool);
    this.toolsByIndex.set(choice, byIndex);
    if (tool.emitted) throw new Error(`OpenAI chat choice ${choice} tool ${index} received data after emission`);
    if (id !== '') {
      if (tool.id !== '' && tool.id !== id) throw new Error(`OpenAI chat choice ${choice} tool ${index} changed id from ${JSON.stringify(tool.id)} to ${JSON.stringify(id)}`);
      tool.id = id;
      const idMap = this.toolIDs.get(choice) ?? new Map<string, ChatToolDelta>();
      idMap.set(id, tool);
      this.toolIDs.set(choice, idMap);
    }
    const name = trimmed(fn.name);
    if (name !== '') {
      if (tool.name !== '' && tool.name !== name) throw new Error(`OpenAI chat choice ${choice} tool ${index} changed name from ${JSON.stringify(tool.name)} to ${JSON.stringify(name)}`);
      tool.name = name;
    }
    tool.arguments += text(fn.arguments);
  }

  private finishChoice(choice: number): JsonObject[] {
    const pending = (this.tools.get(choice) ?? []).filter((tool) => !tool.emitted);
    for (const tool of pending) {
      if (tool.name === '') throw new Error(`OpenAI chat choice ${choice} completed a function call without a name`);
    }
    const parts = pending.map((tool) => {
      const raw = tool.arguments.trim();
      const parsed = raw === '' ? {} : parseJson(raw);
      return {
        functionCall: wireFunctionCall(tool.id, tool.name, isObject(parsed) ? parsed : { arguments: tool.arguments }),
      };
    });
    for (const tool of pending) tool.emitted = true;
    return parts;
  }
}

export class GeminiToChatStreamConverter {
  private id: string;
  private created: number;
  private model: string;
  private sawTool = false;
  private finishEmitted = false;
  private finalized = false;
  private latestUsage: Usage | null = null;
  private readonly nextTool = new Map<number, number>();
  private readonly toolIndexes = new Map<number, Map<string, number>>();
  private readonly partialTools = new Map<number, PartialTool>();
  private readonly grounding = new Map<number, GroundingStreamState>();
  private readonly sentCitations = new Set<string>();

  constructor(id = '', created = 0, private readonly options: GeminiOpenAIConversionOptions = {}) {
    this.id = id || `chatcmpl-${randomUUID()}`;
    this.created = created || Math.floor(Date.now() / 1000);
    this.model = options.model || '';
  }

  convert(event: string): string {
    const data = eventData(event);
    if (data === '[DONE]') return this.finish();
    if (this.finalized) throw new Error('Gemini to OpenAI chat stream received data after finalization');
    const source = eventPayload(event);
    if (source === null) return event;
    if (source.error !== undefined) throw new Error(jsonString(isObject(source.error) ? source.error.message : source.error) || 'Upstream response failed');
    const prepared = this.preparePartialCalls(source);
    const parsedUsage = usageFromGeminiMetadata(source.usageMetadata ?? source.usage_metadata);
    const usage = parsedUsage === null ? null : nonZeroUsage(marshalUsage(parsedUsage));
    if (usage !== null) this.latestUsage = usage;
    const candidates = geminiChatResponseFrom(prepared).candidates;
    let isStop = false;
    const choices: JsonObject[] = [];
    for (const candidate of candidates) {
      const index = intValue(candidate.index);
      const rendered = renderCandidate(candidate, true);
      const delta: JsonObject = {};
      if (rendered.reasoning !== '') delta.reasoning_content = rendered.content;
      else if (rendered.content !== '') delta.content = rendered.content;
      const stableTools = rendered.tools.map((rawTool) => {
        const callID = text(rawTool.id);
        let indexes = this.toolIndexes.get(index);
        if (indexes === undefined) {
          indexes = new Map();
          this.toolIndexes.set(index, indexes);
        }
        let toolIndex = callID === '' ? undefined : indexes.get(callID);
        if (toolIndex === undefined) {
          toolIndex = this.nextTool.get(index) ?? 0;
          this.nextTool.set(index, toolIndex + 1);
          if (callID !== '') indexes.set(callID, toolIndex);
        }
        return { ...rawTool, index: toolIndex };
      });
      if (stableTools.length > 0) {
        delta.tool_calls = stableTools;
        this.sawTool = true;
      }
      let finish: string | null = null;
      if (text(candidate.finishReason) === 'STOP') {
        isStop = true;
      } else if (text(candidate.finishReason) !== '') {
        finish = geminiFinishReason(candidate.finishReason);
      }
      if (stableTools.length > 0) finish = null;
      const state = getGroundingState(index, this.grounding);
      state.append(candidate, rendered, text(delta.content));
      const annotations = state.annotations(candidate.groundingMetadata, index, this.sentCitations);
      if (annotations.length > 0) delta.annotations = annotations;
      choices.push({ index, delta, ...(finish === null ? {} : { finish_reason: finish }) });
      if (finish !== null) this.finishEmitted = true;
    }
    const frames: string[] = [];
    if (choices.length > 0) {
      frames.push(sse(chatChunk(this.id, this.created, this.model, choices,
        usage === null ? undefined : marshalUsage(usage))));
    } else if (usage !== null) {
      frames.push(sse(chatChunk(this.id, this.created, this.model, [], marshalUsage(usage))));
    }
    if (isStop && !this.finishEmitted) frames.push(...this.terminal());
    return frames.join('');
  }

  finish(): string {
    if (this.finalized) return '';
    const pending = [...this.partialTools.entries()].sort(([left], [right]) => left - right)[0];
    if (pending !== undefined) {
      const [candidate, partial] = pending;
      throw new Error(`Gemini stream ended with an incomplete function call for candidate ${candidate} (id ${JSON.stringify(partial.id)}, name ${JSON.stringify(partial.name)})`);
    }
    this.finalized = true;
    return this.finishEmitted ? '' : this.terminal().join('');
  }

  private terminal(): string[] {
    this.finishEmitted = true;
    return [sse(chatChunk(this.id, this.created, this.model, [{
      index: 0, delta: {}, finish_reason: this.sawTool ? 'tool_calls' : 'stop',
    }], this.latestUsage === null ? undefined : marshalUsage(this.latestUsage)))];
  }

  usage(): Usage | null {
    return this.latestUsage === null ? null : usageFromJson(marshalUsage(this.latestUsage));
  }

  private preparePartialCalls(source: JsonObject): JsonObject {
    const prepared = cloneJson(source);
    for (const rawCandidate of Array.isArray(prepared.candidates) ? prepared.candidates : []) {
      if (!isObject(rawCandidate) || !isObject(rawCandidate.content) || !Array.isArray(rawCandidate.content.parts)) continue;
      const index = intValue(rawCandidate.index);
      const parts: unknown[] = [];
      for (const rawPart of rawCandidate.content.parts) {
        if (!isObject(rawPart) || !isObject(rawPart.functionCall)) {
          parts.push(rawPart);
          continue;
        }
        const call = rawPart.functionCall;
        if (this.partialTools.get(index) === undefined && call.willContinue === undefined &&
          (!Array.isArray(call.partialArgs) || call.partialArgs.length === 0)) {
          parts.push(rawPart);
          continue;
        }
        let partial = this.partialTools.get(index);
        if (partial === undefined) {
          partial = { id: '', name: '', arguments: {} };
          this.partialTools.set(index, partial);
        }
        const id = trimmed(call.id);
        const name = trimmed(call.name ?? call.functionName ?? call.function_name);
        if (id !== '' && partial.id !== '' && partial.id !== id) throw new Error(`candidate ${index} function call changed id from ${JSON.stringify(partial.id)} to ${JSON.stringify(id)}`);
        if (name !== '' && partial.name !== '' && partial.name !== name) throw new Error(`candidate ${index} function call changed name from ${JSON.stringify(partial.name)} to ${JSON.stringify(name)}`);
        if (id !== '') partial.id = id;
        if (name !== '') partial.name = name;
        for (const rawArg of Array.isArray(call.partialArgs) ? call.partialArgs : []) {
          if (!isObject(rawArg)) continue;
          const path = parsePartialPath(text(rawArg.jsonPath ?? rawArg.json_path));
          let value: unknown;
          let present = true;
          let appendString = false;
          if (hasOwn(rawArg, 'stringValue') || hasOwn(rawArg, 'string_value')) {
            value = rawArg.stringValue ?? rawArg.string_value;
            appendString = true;
          } else if (hasOwn(rawArg, 'numberValue') || hasOwn(rawArg, 'number_value')) value = rawArg.numberValue ?? rawArg.number_value;
          else if (hasOwn(rawArg, 'boolValue') || hasOwn(rawArg, 'bool_value')) value = rawArg.boolValue ?? rawArg.bool_value;
          else if (hasOwn(rawArg, 'nullValue') || hasOwn(rawArg, 'null_value')) value = null;
          else present = false;
          if (!present) continue;
          const updated = setPartialValue(partial.arguments, path, value, appendString);
          if (!isObject(updated)) throw new Error(`partial argument path ${JSON.stringify(text(rawArg.jsonPath))} replaced the arguments object`);
          partial.arguments = updated;
        }
        if (call.willContinue === true) continue;
        if (partial.name === '') throw new Error(`candidate ${index} completed a partial function call without a name`);
        parts.push({ ...rawPart, functionCall: wireFunctionCall(partial.id, partial.name, partial.arguments) });
        this.partialTools.delete(index);
      }
      rawCandidate.content.parts = parts;
    }
    return prepared;
  }

}

interface GroundingStateMethods {
  append(candidate: GeminiChatCandidate, rendered: RenderedCandidate, content: string): void;
  annotations(metadata: GeminiGroundingMetadata | undefined, candidate: number, seen: Set<string>): JsonObject[];
}

function attachGroundingMethods(state: GroundingStreamState): asserts state is GroundingStreamState & GroundingStateMethods {
  const target = state as GroundingStreamState & GroundingStateMethods;
  target.append = (candidate, rendered, content): void => {
    const renderedBase = utf8Length(state.rendered);
    for (const [index, rawPart] of (candidate.content?.parts ?? []).entries()) {
      const part = rawPart as GeminiPart;
      if (typeof part.text !== 'string' || part.text === '' || part.thought === true) continue;
      let saved = state.parts.get(index);
      if (saved === undefined) {
        saved = { text: '', spans: [] };
        state.parts.set(index, saved);
      }
      const start = utf8Length(saved.text);
      saved.text += part.text;
      const span = rendered.parts[index];
      if (span !== undefined && span.startByte >= 0) {
        saved.spans.push({ start, end: start + utf8Length(part.text), renderedStart: renderedBase + span.startByte });
      }
    }
    state.rendered += content;
  };
  target.annotations = (metadata, candidate, seen): JsonObject[] => {
    if (metadata === undefined) return [];
    state.chunks.push(...groundingChunks(metadata));
    if (state.chunks.length === 0) return [];
    const annotations: JsonObject[] = [];
    appendCitations(annotations, state.chunks, groundingSupports(metadata), (support) => {
      const segment = support.segment;
      if (segment === undefined) return null;
      let partIndex = segment.partIndex;
      if (partIndex === undefined) {
        const usable = [...state.parts.entries()].filter(([, part]) => part.spans.length > 0);
        if (usable.length !== 1) return null;
        partIndex = usable[0][0];
      }
      const part = state.parts.get(partIndex);
      const startByte = intValue(segment.startIndex);
      const endByte = intValue(segment.endIndex);
      if (part === undefined || startByte < 0 || endByte <= startByte || endByte > utf8Length(part.text)) return null;
      if (utf8Slice(part.text, 0, startByte) === null || utf8Slice(part.text, 0, endByte) === null) return null;
      const expected = utf8Slice(part.text, startByte, endByte);
      if (text(segment.text) !== '' && expected !== segment.text) return null;
      let renderedStart = -1;
      let renderedEnd = -1;
      for (const span of part.spans) {
        if (renderedStart < 0 && startByte >= span.start && startByte < span.end) renderedStart = span.renderedStart + startByte - span.start;
        if (endByte > span.start && endByte <= span.end) renderedEnd = span.renderedStart + endByte - span.start;
      }
      if (renderedStart < 0 || renderedEnd <= renderedStart || renderedEnd > utf8Length(state.rendered)) return null;
      if (utf8Slice(state.rendered, renderedStart, renderedEnd) !== expected) return null;
      const prefix = utf8Slice(state.rendered, 0, renderedStart);
      const through = utf8Slice(state.rendered, 0, renderedEnd);
      if (prefix === null || through === null) return null;
      return [runeCount(prefix), runeCount(through)];
    }, seen, `${candidate}:`);
    return annotations;
  };
}

function getGroundingState(index: number, states: Map<number, GroundingStreamState>): GroundingStreamState & GroundingStateMethods {
  let state = states.get(index);
  if (state === undefined) {
    state = { rendered: '', parts: new Map(), chunks: [] };
    states.set(index, state);
  }
  attachGroundingMethods(state);
  return state;
}

/** Responses SSE -> Chat SSE -> Gemini SSE, restoring full usage around the lossy Chat bridge. */
export class ResponsesToGeminiStreamConverter {
  private readonly chat: ResponsesToChatStreamConverter;
  private readonly gemini: ChatToGeminiStreamConverter;
  private terminalResponse?: JsonObject;

  constructor(private readonly options: GeminiOpenAIConversionOptions = {}) {
    this.chat = new ResponsesToChatStreamConverter();
    this.gemini = new ChatToGeminiStreamConverter(options);
  }

  convert(event: string): string {
    const payload = eventPayload(event);
    if (payload !== null && isObject(payload.response)) this.terminalResponse = payload.response;
    const output = this.chat.convert(event);
    return feedFrames(output, (frame) => this.gemini.convert(this.patchChatFrame(frame)));
  }

  finish(): string {
    const output = this.chat.finish(this.terminalResponse);
    const converted = feedFrames(output, (frame) => this.gemini.convert(this.patchChatFrame(frame)));
    return converted + this.gemini.finish();
  }

  private patchChatFrame(frame: string): string {
    if (frame === 'data: [DONE]') return frame;
    const payload = eventPayload(frame);
    if (payload === null || !hasOwn(payload, 'usage') || this.terminalResponse?.usage === undefined) return frame;
    payload.usage = chatUsageFromResponses(this.terminalResponse.usage);
    return sse(payload);
  }
}

/** Gemini SSE -> Chat SSE -> Responses SSE, retaining native billing and hosted search metadata. */
export class GeminiToResponsesStreamConverter {
  private readonly gemini: GeminiToChatStreamConverter;
  private readonly responses: ChatToResponsesStreamConverter;
  private readonly queries: string[] = [];
  private readonly seenQueries = new Set<string>();
  private sequence = 0;
  private hostedId = '';
  private hostedOutputIndex = 0;

  constructor(private readonly options: GeminiOpenAIConversionOptions = {}) {
    this.gemini = new GeminiToChatStreamConverter('', 0, options);
    this.responses = new ChatToResponsesStreamConverter();
  }

  convert(event: string): string {
    const payload = eventPayload(event);
    if (payload !== null) {
      for (const rawCandidate of Array.isArray(payload.candidates) ? payload.candidates : []) {
        if (!isObject(rawCandidate) || !isObject(rawCandidate.groundingMetadata)) continue;
        for (const rawQuery of Array.isArray(rawCandidate.groundingMetadata.webSearchQueries) ? rawCandidate.groundingMetadata.webSearchQueries : []) {
          const query = trimmed(rawQuery);
          if (query !== '' && !this.seenQueries.has(query)) {
            this.seenQueries.add(query);
            this.queries.push(query);
          }
        }
      }
    }
    return feedFrames(this.gemini.convert(event), (frame) => this.responses.convert(frame));
  }

  finish(): string {
    const output = feedFrames(this.gemini.finish(), (frame) => this.responses.convert(frame)) + this.responses.finish();
    return this.patchResponses(output);
  }

  private patchResponses(output: string): string {
    let terminalFrame = '';
    for (const frame of sseFrames(output)) {
      const payload = eventPayload(frame);
      if (payload === null) continue;
      this.sequence = Math.max(this.sequence, intValue(payload.sequence_number) + 1);
      if (typeof payload.type === 'string' && ['response.completed', 'response.incomplete'].includes(payload.type) && isObject(payload.response)) {
        terminalFrame = frame;
      }
    }
    const terminal = eventPayload(terminalFrame);
    if (terminal !== null) this.sequence = intValue(terminal.sequence_number);
    if (terminal !== null && isObject(terminal.response) && Array.isArray(terminal.response.output)) {
      this.hostedOutputIndex = terminal.response.output.length;
    }
    const usage = this.gemini.usage();
    const hosted = this.hostedEvents();
    return feedFrames(output, (frame) => {
      const payload = eventPayload(frame);
      if (payload === null) return frame;
      if (frame === terminalFrame && isObject(payload.response)) {
        const response = payload.response;
        if (hosted !== '') {
          const items = Array.isArray(response.output) ? response.output : [];
          response.output = [...items, ...this.hostedItems()];
        }
        if (usage !== null) response.usage = responsesUsageFromChat(marshalUsage(usage));
        payload.sequence_number = this.sequence++;
      }
      if (frame === terminalFrame) return hosted + sse(payload);
      return sse(payload);
    });
  }

  private hostedItems(): JsonObject[] {
    if (this.queries.length === 0) return [];
    this.hostedId ||= `ws_${randomUUID()}`;
    return [{
      id: this.hostedId, type: 'web_search_call', status: 'completed',
      action: { type: 'search', queries: [...this.queries] },
    }];
  }

  private hostedEvents(): string {
    if (this.queries.length === 0) return '';
    const item = this.hostedItems()[0];
    const id = item.id;
    const frames: string[] = [];
    const push = (type: string, extra: JsonObject = {}): void => {
      frames.push(sse({ type, sequence_number: this.sequence++, ...extra }));
    };
    push('response.output_item.added', { output_index: this.hostedOutputIndex, item: { ...item, status: 'in_progress' } });
    push('response.web_search_call.in_progress', { item_id: id, output_index: this.hostedOutputIndex });
    push('response.web_search_call.searching', { item_id: id, output_index: this.hostedOutputIndex });
    push('response.web_search_call.completed', { item_id: id, output_index: this.hostedOutputIndex });
    push('response.output_item.done', { output_index: this.hostedOutputIndex, item });
    return frames.join('');
  }
}
