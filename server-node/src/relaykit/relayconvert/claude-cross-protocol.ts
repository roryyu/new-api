import { marshal, unmarshal } from '../../common/json';
import {
  ANTHROPIC_MESSAGES_TO_OPENAI_CHAT,
  CLAUDE_MESSAGES_TO_OPENAI_RESPONSES,
  OPENAI_CHAT_TO_ANTHROPIC_MESSAGES,
  ClaudeStreamConverter,
  ClaudeToChatStreamConverter,
  ResponsesToClaudeStreamConverter,
  chatRequestToClaude,
  claudeResponseToOpenAIChat,
  claudeUsageFromOpenAI,
  convertClaudeRequestToOpenAIChat,
  openAIResponseToClaude,
} from './claude-openai';
import { ChatToResponsesStreamConverter, responsesRequestToChat } from './openai-responses';
import {
  ChatToGeminiStreamConverter,
  GeminiToChatStreamConverter,
  geminiRequestToOpenAIChat,
  geminiResponseToOpenAIChat,
  openAIChatRequestToGemini,
  openAIChatResponseToGemini,
  type GeminiOpenAIReasoningOptions,
} from './gemini-openai';
import {
  ChainedStreamConverter,
  type ProtocolStreamConverter,
} from './stream-converter';
import { usageFromJson } from '../dto/usage-merge';

interface ClaudeObjectStreamConverter {
  write(value: Record<string, unknown>): Record<string, unknown>[];
  finish(): Record<string, unknown>[];
}

class ClaudeEventStreamConverter implements ProtocolStreamConverter {
  private finished = false;

  constructor(
    private readonly converter: ClaudeObjectStreamConverter,
    private readonly appendDone = false,
  ) {}

  convert(event: string): string {
    const data = event.split(/\r\n|\r|\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trimStart())
      .join('\n');
    if (data === '' || data === '[DONE]') return '';
    const value: unknown = unmarshal(data);
    return isRecord(value) ? this.render(this.converter.write(value)) : '';
  }

  finish(): string {
    if (this.finished) return '';
    this.finished = true;
    const output = this.render(this.converter.finish());
    return this.appendDone ? `${output}data: [DONE]\n\n` : output;
  }

  private render(values: Record<string, unknown>[]): string {
    return values.map((value) => {
      const type = stringValue(value.type);
      return `${type === '' ? '' : `event: ${type}\n`}data: ${marshal(value)}\n\n`;
    }).join('');
  }
}

export const OPENAI_RESPONSES_TO_CLAUDE = 'openai_responses_to_claude_messages';
export const CLAUDE_MESSAGES_TO_GEMINI = 'claude_messages_to_gemini_generate_content';
export const GEMINI_TO_CLAUDE_MESSAGES = 'gemini_generate_content_to_claude_messages';

export interface ClaudeMediaResolution {
  data: string;
  mimeType: string;
}

export type ClaudeMediaResolver = (
  source: string,
  mimeType: string,
) => Promise<ClaudeMediaResolution | null>;

export function claudeRequestToGemini(
  request: Record<string, unknown>,
  originModel: string,
  options: { reasoning?: GeminiOpenAIReasoningOptions } = {},
): Record<string, unknown> {
  const converted = convertClaudeRequestToOpenAIChat(request, originModel);
  return openAIChatRequestToGemini(converted.request, {
    model: originModel,
    reasoning: { ...options.reasoning, source: converted.request },
  });
}

export function geminiRequestToClaude(
  request: Record<string, unknown>,
  originModel: string,
  defaultMaxTokens?: number,
  stream = false,
): Record<string, unknown> {
  const chat = geminiRequestToOpenAIChat(request, { model: originModel, stream });
  return chatRequestToClaude(chat, originModel, defaultMaxTokens);
}

export function geminiResponseToClaude(
  source: Record<string, unknown>,
  options: { model?: string; promptTokens?: number } = {},
): Record<string, unknown> {
  const chat = geminiResponseToOpenAIChat(source, '', 0, options);
  return openAIResponseToClaude(chat, usageFromJson(chat.usage));
}

export function claudeResponseToGemini(
  source: Record<string, unknown>,
  options: { model?: string; promptTokens?: number } = {},
): Record<string, unknown> {
  const chat = claudeResponseToOpenAIChat(source, '', 0, options);
  return openAIChatResponseToGemini(chat, options);
}

export function claudeToChatStreamConverter(): ProtocolStreamConverter {
  return new ClaudeEventStreamConverter(new ClaudeToChatStreamConverter(), true);
}

export function openAIChatToClaudeStreamConverter(estimatedPromptTokens: number): ProtocolStreamConverter {
  return new ClaudeEventStreamConverter(new ClaudeStreamConverter(estimatedPromptTokens));
}

export function claudeToGeminiStreamConverter(model: string): ChainedStreamConverter {
  return new ChainedStreamConverter([
    new ClaudeEventStreamConverter(new ClaudeToChatStreamConverter()),
    new ChatToGeminiStreamConverter({ model }),
  ]);
}

export function geminiToClaudeStreamConverter(
  model: string,
  estimatedPromptTokens: number,
): ChainedStreamConverter {
  return new ChainedStreamConverter([
    new GeminiToChatStreamConverter('', 0, { model }),
    new ClaudeEventStreamConverter(new ClaudeStreamConverter(estimatedPromptTokens)),
  ]);
}

export function claudeToResponsesStreamConverter(): ChainedStreamConverter {
  return new ChainedStreamConverter([
    new ClaudeEventStreamConverter(new ClaudeToChatStreamConverter()),
    new ChatToResponsesStreamConverter(),
  ]);
}

export function responsesToClaudeDirectStreamConverter(
  estimatedPromptTokens: number,
): ResponsesToClaudeStreamConverter {
  return new ResponsesToClaudeStreamConverter(estimatedPromptTokens);
}

export async function responsesRequestToClaude(
  request: Record<string, unknown>,
  options: { resolveMedia?: ClaudeMediaResolver; defaultMaxTokens?: number } = {},
): Promise<Record<string, unknown>> {
  const pivot = responsesRequestToChat(request);
  const model = stringValue(request.model).trim();
  if (model === '') throw new Error('model is required');
  const configured = chatRequestToClaude({
    ...pivot,
    model,
    messages: [{ role: 'user', content: '...' }],
  }, model, options.defaultMaxTokens);
  const result: Record<string, unknown> = {
    model,
    messages: [] as Record<string, unknown>[],
  };
  for (const key of ['temperature', 'top_p', 'stream', 'thinking', 'output_config'] as const) {
    if (configured[key] !== undefined) result[key] = configured[key];
  }
  result.max_tokens = configured.max_tokens;

  const tools = responseToolsToClaude(request.tools);
  if (tools.length > 0) result.tools = tools;
  if (configured.tool_choice !== undefined) result.tool_choice = configured.tool_choice;

  const system: Record<string, unknown>[] = [];
  const instructions = request.instructions;
  if (instructions !== undefined && instructions !== null) {
    const text = typeof instructions === 'string' ? instructions : jsonString(instructions);
    if (text.trim() !== '') system.push({ type: 'text', text });
  }

  const messages = result.messages as Record<string, unknown>[];
  const input = responseInputItems(request.input);
  for (const item of input) {
    const itemType = stringValue(item.type).trim();
    if (itemType === 'function_call' || itemType === 'custom_tool_call') {
      const name = responseCallName(item);
      if (itemType === 'custom_tool_call' && name === '') throw new Error('custom_tool_call item is missing name');
      const inputValue = itemType === 'custom_tool_call'
        ? { input: responseArgumentsString(item.input) }
        : objectValue(item.arguments, 'arguments');
      appendClaudeToolUse(messages, {
        type: 'tool_use',
        id: responseCallID(item),
        name,
        input: inputValue,
      });
      continue;
    }
    if (itemType === 'function_call_output' || itemType === 'custom_tool_call_output') {
      const content = await responseToolOutputToClaude(item.output, options.resolveMedia);
      appendClaudeToolResult(messages, {
        type: 'tool_result',
        tool_use_id: responseCallID(item),
        content,
      });
      continue;
    }

    const sourceRole = stringValue(item.role).trim();
    const parts = await responseContentToClaude(item.content, options.resolveMedia);
    if (sourceRole === '' && parts.length === 0) continue;
    const role = sourceRole === 'assistant' ? 'assistant' : sourceRole === 'system' || sourceRole === 'developer' ? 'system' : 'user';
    if (role === 'system') {
      for (const part of parts) {
        if (part.type === 'text') system.push(part);
      }
      continue;
    }
    messages.push({ role, content: parts.length > 0 ? parts : [{ type: 'text', text: '...' }] });
  }

  let end = messages.length;
  while (end > 0 && isAssistantText(messages[end - 1])) end -= 1;
  if (end !== messages.length && end > 0 && messages[end - 1].role === 'user') messages.splice(end);
  if (system.length > 0) result.system = system;
  if (messages.length > 0 || system.length > 0) {
    if (messages.length === 0 || messages[0].role !== 'user') {
      messages.unshift({ role: 'user', content: [{ type: 'text', text: '...' }] });
    }
  }
  if (result.max_tokens === undefined) throw new Error('max_tokens is required');
  return result;
}

function responseToolsToClaude(raw: unknown): Record<string, unknown>[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new Error('invalid tools');
  const tools: Record<string, unknown>[] = [];
  for (const value of raw) {
    if (!isRecord(value) || stringValue(value.type).trim() !== 'function') continue;
    const name = stringValue(value.name).trim();
    if (name === '') continue;
    const rawSchema = isRecord(value.parameters) ? value.parameters : {};
    const parameters = {
      ...rawSchema,
      type: rawSchema.type ?? 'object',
      properties: rawSchema.properties ?? {},
    };
    const tool: Record<string, unknown> = { name, input_schema: parameters };
    const description = stringValue(value.description);
    if (description !== '') tool.description = description;
    tools.push(tool);
  }
  return tools;
}

function responseInputItems(raw: unknown): Record<string, unknown>[] {
  if (raw === undefined || raw === null) return [];
  if (typeof raw === 'string') return [{ role: 'user', content: raw }];
  if (!Array.isArray(raw)) throw new Error('unsupported responses input type');
  return raw.filter(isRecord);
}

async function responseContentToClaude(
  raw: unknown,
  resolveMedia: ClaudeMediaResolver | undefined,
): Promise<Record<string, unknown>[]> {
  const parts = responseContentParts(raw);
  const blocks: Record<string, unknown>[] = [];
  for (const part of parts) {
    const type = stringValue(part.type).trim();
    if (type === 'input_text' || type === 'output_text' || type === 'text') {
      const text = stringValue(part.text);
      if (text !== '') blocks.push({ type: 'text', text });
      continue;
    }
    if (type !== 'input_image' && type !== 'input_file' && type !== 'input_audio' && type !== 'input_video') continue;
    if (type === 'input_audio' || type === 'input_video') continue;
    const source = responseMediaSource(part);
    if (source === '') continue;
    try {
      const resolved = await resolveResponseMedia(source, mimeType(part), resolveMedia);
      const block = claudeMediaBlock(resolved.data, resolved.mimeType, type === 'input_image');
      if (block !== null) blocks.push(block);
    } catch {
      throw new Error('get file data failed');
    }
  }
  return blocks;
}

async function responseToolOutputToClaude(
  raw: unknown,
  resolveMedia: ClaudeMediaResolver | undefined,
): Promise<unknown> {
  if (!Array.isArray(raw) || raw.length === 0) return raw === undefined || raw === null ? '' : raw;
  const labels: string[] = [];
  for (const value of raw) {
    if (!isRecord(value)) return jsonString(raw);
    const type = stringValue(value.type).trim();
    if (type === 'input_text' || type === 'output_text' || type === 'text') continue;
    if (type !== 'input_image' && type !== 'input_file' && type !== 'input_audio' && type !== 'input_video') return jsonString(raw);
    const label = `[${type.slice('input_'.length)}]`;
    if (!labels.includes(label)) labels.push(label);
  }
  try {
    const blocks = await responseContentToClaude(raw, resolveMedia);
    return blocks.length > 0 ? blocks : labels.join(' ');
  } catch {
    return jsonString(raw);
  }
}

function responseContentParts(raw: unknown): Record<string, unknown>[] {
  if (raw === undefined || raw === null) return [];
  if (typeof raw === 'string') return [{ type: 'input_text', text: raw }];
  if (!Array.isArray(raw)) return [{ type: 'input_text', text: jsonString(raw) }];
  return raw.map((value) => typeof value === 'string'
    ? { type: 'input_text', text: value }
    : isRecord(value) ? value : { type: 'input_text', text: jsonString(value) });
}

function responseMediaSource(part: Record<string, unknown>): string {
  const key = part.type === 'input_image' ? 'image_url'
    : part.type === 'input_file' ? 'file'
      : part.type === 'input_audio' ? 'input_audio' : 'video_url';
  for (const field of [key, 'url', 'file_data', 'file_url', 'data', 'file_id']) {
    const value = part[field];
    if (typeof value === 'string' && value !== '') return value;
    if (isRecord(value)) {
      for (const nestedField of ['url', 'file_data', 'file_url', 'data', 'file_id']) {
        const nested = stringValue(value[nestedField]).trim();
        if (nested !== '') return nested;
      }
    }
  }
  return '';
}

function mimeType(part: Record<string, unknown>): string {
  const direct = stringValue(part.mime_type).trim();
  if (direct !== '') return direct;
  const key = part.type === 'input_image' ? 'image_url'
    : part.type === 'input_file' ? 'file'
      : part.type === 'input_audio' ? 'input_audio' : 'video_url';
  const raw = part[key];
  if (!isRecord(raw)) return '';
  const mime = stringValue(raw.mime_type).trim();
  if (mime !== '') return mime;
  const format = stringValue(raw.format).trim();
  return part.type === 'input_audio' && format !== '' ? `audio/${format}` : '';
}

async function resolveResponseMedia(
  source: string,
  mimeType: string,
  resolver: ClaudeMediaResolver | undefined,
): Promise<ClaudeMediaResolution> {
  const dataUri = /^data:([^,]*),(.*)$/s.exec(source);
  if (dataUri !== null) {
    const metadata = dataUri[1].split(';');
    const declared = (metadata[0] ?? '').trim().toLowerCase();
    const base64 = metadata.some((part) => part.toLowerCase() === 'base64');
    return {
      mimeType: declared || mimeType,
      data: base64
        ? decodeBase64(dataUri[2]).toString('base64')
        : Buffer.from(decodeURIComponent(dataUri[2])).toString('base64'),
    };
  }
  if (/^https?:\/\//.test(source)) {
    if (resolver === undefined) throw new Error('remote media requires resolveMedia');
    const resolved = await resolver(source, mimeType);
    if (resolved === null) throw new Error('media could not be loaded');
    return { mimeType: resolved.mimeType, data: decodeBase64(resolved.data).toString('base64') };
  }
  return { data: decodeBase64(source).toString('base64'), mimeType };
}

function decodeBase64(value: string): Buffer {
  const input = value.trim();
  if (input.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(input)) {
    throw new Error('invalid base64 media');
  }
  return Buffer.from(input, 'base64');
}

function claudeMediaBlock(data: string, mimeType: string, declaredImage: boolean): Record<string, unknown> | null {
  const mediaType = mimeType.toLowerCase().split(';', 1)[0].trim().replace('image/jpg', 'image/jpeg');
  if (mediaType === 'application/pdf') {
    return { type: 'document', source: { type: 'base64', media_type: mediaType, data } };
  }
  if (mediaType.startsWith('text/') || mediaType === 'application/json') {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(decodeBase64(data));
    return { type: 'document', source: { type: 'text', media_type: 'text/plain', data: text } };
  }
  if (['image/jpeg', 'image/png', 'image/gif', 'image/webp'].includes(mediaType) || (mediaType === '' && declaredImage)) {
    return { type: 'image', source: { type: 'base64', media_type: mediaType, data } };
  }
  return null;
}

function appendClaudeToolUse(messages: Record<string, unknown>[], block: Record<string, unknown>): void {
  const previous = messages.at(-1);
  if (previous?.role === 'assistant' && Array.isArray(previous.content)) {
    previous.content.push(block);
    return;
  }
  messages.push({ role: 'assistant', content: [block] });
}

function appendClaudeToolResult(messages: Record<string, unknown>[], block: Record<string, unknown>): void {
  const previous = messages.at(-1);
  if (previous?.role === 'user' && Array.isArray(previous.content)) {
    previous.content.push(block);
    return;
  }
  messages.push({ role: 'user', content: [block] });
}

function isAssistantText(message: Record<string, unknown>): boolean {
  return message.role === 'assistant' && !(Array.isArray(message.content) &&
    message.content.some((part) => isRecord(part) && part.type === 'tool_use'));
}

function responseCallID(item: Record<string, unknown>): string {
  return stringValue(item.call_id).trim() || stringValue(item.id).trim();
}

function responseCallName(item: Record<string, unknown>): string {
  const name = stringValue(item.name).trim();
  const namespace = stringValue(item.namespace).trim();
  return namespace === '' || namespace === 'functions' ? name : `${namespace}__${name}`;
}

function responseArgumentsString(value: unknown): string {
  if (value === undefined || value === null) return '';
  return typeof value === 'string' ? value : jsonString(value);
}

function objectValue(value: unknown, fallbackKey: string): Record<string, unknown> {
  if (value === undefined || value === null) return {};
  if (isRecord(value)) return value;
  if (typeof value === 'string') {
    try {
      const parsed: unknown = unmarshal(value);
      if (isRecord(parsed)) return parsed;
      if (Array.isArray(parsed)) return { [fallbackKey]: parsed };
    } catch {}
    return { [fallbackKey]: value };
  }
  return Array.isArray(value) ? { [fallbackKey]: value } : { [fallbackKey]: value };
}

function stringValue(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function jsonString(value: unknown): string {
  try {
    return marshal(value);
  } catch {
    return String(value);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

