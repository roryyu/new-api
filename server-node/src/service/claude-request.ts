import { MAX_TOKENS_LIMIT } from '../common/constants';
import { MAX_QUOTA } from '../common/quota-math';
import { invalidRequest } from '../relay/errors';
import {
  ClaudeMediaMessage,
  ClaudeRequest,
  decodeClaudeRequest,
} from '../relaykit/dto/claude';
import { FileType } from '../relaykit/types/request-meta';
import { imageTokens } from '../tokenkit/image';
import { count } from '../tokenkit/tokenizer';


export interface ParsedClaudeRequest {
  request: Record<string, unknown>;
  model: string;
  isStream: boolean;
}

export function parseClaudeRequest(value: unknown): ParsedClaudeRequest {
  if (!isRecord(value)) throw invalidRequest('Request body must be a JSON object');
  if (typeof value.model !== 'string' || value.model.trim() === '') {
    throw invalidRequest('field model is required', 'model');
  }
  if (!Array.isArray(value.messages) || value.messages.length === 0 || !value.messages.every(isRecord)) {
    throw invalidRequest('field messages is required', 'messages');
  }
  if (value.stream !== undefined && value.stream !== null && typeof value.stream !== 'boolean') {
    throw invalidRequest('stream must be a boolean', 'stream');
  }
  for (const field of ['max_tokens', 'max_tokens_to_sample']) {
    const raw = value[field];
    if (raw === undefined || raw === null) continue;
    if (!Number.isSafeInteger(raw) || (raw as number) < 0 || (raw as number) > MAX_TOKENS_LIMIT) {
      throw invalidRequest('max_tokens is invalid', field);
    }
  }
  return { request: value, model: value.model, isStream: value.stream === true };
}

export function ensureAliAnthropicWebSearchEntrypoint(
  request: Record<string, unknown>,
): Record<string, unknown> {
  if (!hasClaudeWebSearchTool(request)) return request;
  const system = request.system;
  const blocks = typeof system === 'string'
    ? system.trim() === '' ? [] : [{ type: 'text', text: system }]
    : Array.isArray(system) ? system : [];
  for (const block of blocks) {
    if (isRecord(block) && block.type === 'text' && typeof block.text === 'string' && block.text.includes('cc_entrypoint=cli')) {
      return request;
    }
  }
  return {
    ...request,
    system: [{ type: 'text', text: 'x-anthropic-billing-header: cc_entrypoint=cli;' }, ...blocks],
  };
}

export function hasClaudeWebSearchTool(request: Record<string, unknown>): boolean {
  return Array.isArray(request.tools) && request.tools.some((tool) =>
    isRecord(tool) && typeof tool.type === 'string' && tool.type.startsWith('web_search_'),
  );
}

export function estimateClaudePromptTokens(model: string, request: Record<string, unknown>): number {
  const meta = decodeClaudeRequest(request).getTokenCountMeta();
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

export interface ClaudeRequestSettings {
  defaultMaxTokens: number;
  systemPrompt?: string;
  systemPromptOverride?: boolean;
  allowServiceTier?: boolean;
  allowInferenceGeo?: boolean;
  allowSpeed?: boolean;
  passThroughBodyEnabled?: boolean;
}

export function convertClaudeRequest(
  request: Record<string, unknown>,
  model: string,
  settings: ClaudeRequestSettings,
): Record<string, unknown> {
  if (settings.passThroughBodyEnabled === true) return { ...request };

  const converted = decodeClaudeRequest(request);
  converted.setModelName(model);
  applySystemPrompt(converted, settings.systemPrompt ?? '', settings.systemPromptOverride === true);
  if (converted.maxTokens === 0) converted.maxTokens = undefined;
  if (converted.maxTokens === undefined) converted.maxTokens = settings.defaultMaxTokens;

  const result = claudeRequestObject(converted);
  if (settings.allowServiceTier !== true) delete result.service_tier;
  if (settings.allowInferenceGeo !== true) delete result.inference_geo;
  if (settings.allowSpeed !== true) delete result.speed;
  return result;
}

function applySystemPrompt(request: ClaudeRequest, prompt: string, override: boolean): void {
  if (prompt === '') return;
  if (request.system === undefined || request.system === null) {
    request.setStringSystem(prompt);
    return;
  }
  if (!override) return;
  if (request.isStringSystem()) {
    const existing = request.getStringSystem().trim();
    request.setStringSystem(existing === '' ? prompt : `${prompt}\n${existing}`);
    return;
  }
  const block = new ClaudeMediaMessage();
  block.type = 'text';
  block.setText(prompt);
  request.system = [block.toWireObject(), ...request.parseSystem().map((item) => item.toWireObject())];
}

function claudeRequestObject(request: ClaudeRequest): Record<string, unknown> {
  const result: Record<string, unknown> = {
    model: request.model,
    messages: request.messages.map((message) => {
      const wire: Record<string, unknown> = { role: message.role };
      if (message.content !== undefined) wire.content = message.content;
      if (message.outputConfig !== undefined) wire.output_config = message.outputConfig;
      return wire;
    }),
  };
  copyIfSet(result, 'prompt', request.prompt, 'nonempty');
  copyIfSet(result, 'system', request.system, 'present');
  copyIfSet(result, 'cache_control', request.cacheControl, 'present');
  copyIfSet(result, 'max_tokens', request.maxTokens, 'present');
  copyIfSet(result, 'max_tokens_to_sample', request.maxTokensToSample, 'present');
  copyIfSet(result, 'stop_sequences', request.stopSequences, 'nonempty');
  copyIfSet(result, 'temperature', request.temperature, 'present');
  copyIfSet(result, 'top_p', request.topP, 'present');
  copyIfSet(result, 'top_k', request.topK, 'present');
  copyIfSet(result, 'stream', request.stream, 'present');
  copyIfSet(result, 'tools', request.tools, 'present');
  copyIfSet(result, 'safeguards', request.safeguards, 'present');
  copyIfSet(result, 'context_management', request.contextManagement, 'present');
  copyIfSet(result, 'output_config', request.outputConfig, 'present');
  copyIfSet(result, 'output_format', request.outputFormat, 'present');
  copyIfSet(result, 'container', request.container, 'present');
  copyIfSet(result, 'tool_choice', request.toolChoice, 'present');
  copyIfSet(result, 'mcp_servers', request.mcpServers, 'present');
  copyIfSet(result, 'metadata', request.metadata, 'present');
  copyIfSet(result, 'chat_template_kwargs', request.chatTemplateKwargs, 'present');
  copyIfSet(result, 'inference_geo', request.inferenceGeo, 'nonempty');
  copyIfSet(result, 'speed', request.speed, 'present');
  copyIfSet(result, 'service_tier', request.serviceTier, 'nonempty');
  if (request.thinking !== undefined) result.thinking = thinkingObject(request.thinking);
  return result;
}

function thinkingObject(thinking: ClaudeRequest['thinking']): Record<string, unknown> {
  if (thinking === undefined) return {};
  const result: Record<string, unknown> = { ...thinking.extra };
  if (thinking.type !== '') result.type = thinking.type;
  if (thinking.budgetTokens !== undefined) result.budget_tokens = thinking.budgetTokens;
  if (thinking.display !== '') result.display = thinking.display;
  if (thinking.blockBinding !== undefined) result.block_binding = thinking.blockBinding;
  return result;
}

function copyIfSet(
  target: Record<string, unknown>,
  key: string,
  value: unknown,
  rule: 'present' | 'nonempty',
): void {
  if (value === undefined || value === null) return;
  if (rule === 'nonempty' && ((typeof value === 'string' && value === '') || (Array.isArray(value) && value.length === 0))) {
    return;
  }
  target[key] = value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
