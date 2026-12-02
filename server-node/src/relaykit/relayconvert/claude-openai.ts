import { randomUUID } from 'node:crypto';

import { marshal, unmarshal } from '../../common/json';
import { ClaudeUsage } from '../dto/claude';
import {
  BillingUsageSemanticAnthropic,
  BillingUsageSourceClaudeMessages,
  cloneBillingUsage,
  cloneClaudeUsage,
  emptyUsage,
  hasOpenAIUsageTokens,
  marshalBillingUsage,
  newClaudeMessagesBillingUsage,
  newOpenAIChatBillingUsage,
  newOpenAIResponsesBillingUsage,
} from '../dto/billing-usage';
import {
  cacheCreationTokensTotal as openAICacheCreationTokensTotal,
  type Usage,
} from '../dto/openai-response';
import {
  claudeUsageFrom,
  marshalUsage,
  mergeClaudeUsageNonZero,
  mergeUsageNonZero,
  usageFromJson,
} from '../dto/usage-merge';
import {
  isKnownClaudeModel,
  renderClaudeReasoning,
  resolveClaudeReasoningDefault,
} from './claude-reasoning';
import { chatRequestToResponses, chatResponseToResponses } from './openai-responses';
import {
  ReasoningMode,
  effectiveEffort,
  reasoningIntentFromClaude,
  reasoningIntentFromOpenAiChat,
} from './reasoning';

export const ANTHROPIC_MESSAGES_TO_OPENAI_CHAT = 'anthropic_messages_to_openai_chat_completions';
export const OPENAI_CHAT_TO_ANTHROPIC_MESSAGES = 'openai_chat_completions_to_anthropic_messages';
export const CLAUDE_MESSAGES_TO_OPENAI_RESPONSES = 'claude_messages_to_openai_responses';

interface ClaudeFunctionTool {
  kind: 'function';
  name: string;
  description: string;
  parameters?: unknown;
  strict?: boolean;
}

interface ClaudeWebSearchTool {
  kind: 'web_search';
  name: string;
  nativeType: string;
  allowedDomains: string[];
  blockedDomains: string[];
  allowedCallers: string[];
  responseInclusion: string;
  maxUses?: number;
  searchContextSize: string;
  location?: Record<string, unknown>;
  returnTokenBudget?: unknown;
  externalWebAccess?: boolean;
}

interface ClaudeHostedTool {
  kind: 'hosted';
  name: string;
  nativeType: string;
}

type ClaudeToolDefinition = ClaudeFunctionTool | ClaudeWebSearchTool | ClaudeHostedTool;
type JsonObject = Record<string, unknown>;
type ToolChoiceKind = 'auto' | 'none' | 'required' | 'named' | 'opaque';

interface ClaudeToolChoice {
  mode: ToolChoiceKind;
  name: string;
  kind: ClaudeToolDefinition['kind'] | 'unknown';
  parallelAllowed?: boolean;
}

export interface ClaudeToOpenAIConversion {
  request: Record<string, unknown>;
  inferredToolCounts: ReadonlyMap<string, number>;
  diagnostics: string[];
}

export function convertClaudeRequestToOpenAIChat(
  source: Record<string, unknown>,
  originModel: string,
): ClaudeToOpenAIConversion {
  return claudeRequestToChat(source, originModel, true);
}

function claudeRequestToChat(
  source: Record<string, unknown>,
  originModel: string,
  aliHostedSearch: boolean,
): ClaudeToOpenAIConversion {
  const diagnostics: string[] = [];
  const definitions = extractClaudeTools(source.tools, diagnostics, aliHostedSearch);
  const choice = decodeClaudeToolChoice(source.tool_choice, definitions);
  const base = { ...source };
  delete base.tools;
  delete base.tool_choice;
  base.messages = filterClaudeHostedHistory(source.messages, diagnostics);

  const request = convertClaudeMessagesToOpenAIChat(base, originModel, diagnostics);
  const tools: Record<string, unknown>[] = [];
  let webSearchEncoded = false;
  for (const definition of definitions) {
    if (definition.kind === 'function') {
      const fn: Record<string, unknown> = { name: definition.name };
      if (definition.description !== '') fn.description = definition.description;
      if (definition.parameters !== undefined) fn.parameters = definition.parameters;
      if (definition.strict !== undefined) fn.strict = definition.strict;
      tools.push({ type: 'function', function: fn });
      continue;
    }
    if (definition.kind === 'hosted') {
      diagnostics.push(`unsupported_hosted_tool: OpenAI Chat Completions cannot represent hosted tool ${JSON.stringify(definition.nativeType)}`);
      continue;
    }
    if (!aliHostedSearch) {
      diagnostics.push(`unsupported_hosted_tool: OpenAI Responses cannot represent hosted tool ${JSON.stringify(definition.nativeType)}`);
      continue;
    }
    if (webSearchEncoded) {
      diagnostics.push('duplicate_hosted_web_search: Chat Completions carries one hosted web search; this definition was dropped');
      continue;
    }
    webSearchEncoded = true;
    encodeAliWebSearch(request, definition, choice?.mode === 'named' && choice.kind === 'web_search', diagnostics);
  }
  if (tools.length > 0) request.tools = tools;

  const inferredToolCounts = new Map<string, number>();
  if (webSearchEncoded && choice?.mode === 'named' && choice.kind === 'web_search') {
    inferredToolCounts.set('search_strategy_turbo', 1);
  }
  if (tools.length === 0) {
    if (choice?.parallelAllowed !== undefined) {
      diagnostics.push('tool_choice_without_tools: the target request has no function tools, so tool_choice and parallel_tool_calls were omitted');
    }
    return { request, inferredToolCounts, diagnostics };
  }

  const encodedChoice = encodeOpenAIChatChoice(choice, diagnostics);
  if (encodedChoice !== undefined) request.tool_choice = encodedChoice;
  if (choice?.parallelAllowed !== undefined) request.parallel_tool_calls = choice.parallelAllowed;
  return { request, inferredToolCounts, diagnostics };
}

export function chatRequestToClaude(
  request: Record<string, unknown>,
  originModel: string,
  defaultMaxTokens?: number,
): Record<string, unknown> {
  const requestModel = stringValue(request.model).trim();
  const model = requestModel === '' ? originModel : requestModel;
  if (model === '') throw new Error('model is required');

  let maxTokens = positiveTokenLimit(request.max_completion_tokens) ?? positiveTokenLimit(request.max_tokens);
  const intent = reasoningIntentFromOpenAiChat(request);
  if (maxTokens === undefined && hasReasoningStrength(intent)) {
    maxTokens = intent.budgetTokens !== undefined && intent.budgetTokens >= 0 ? intent.budgetTokens + 1 : 1280;
  }
  const capabilityModel = isKnownClaudeModel(model) || !isKnownClaudeModel(originModel) ? model : originModel;
  if (!isKnownClaudeModel(capabilityModel) && intent.mode === ReasoningMode.Adaptive) {
    intent.mode = ReasoningMode.Enabled;
    if (intent.effort === '') intent.effort = 'high';
  }
  const rendered = renderClaudeReasoning(capabilityModel, intent, maxTokens, 0.8);
  if (rendered.maxTokens !== undefined) maxTokens = rendered.maxTokens;
  if (maxTokens === undefined) maxTokens = defaultMaxTokens;

  const result: Record<string, unknown> = { model };
  for (const key of ['temperature', 'top_p', 'top_k'] as const) {
    if (typeof request[key] === 'number' && Number.isFinite(request[key])) result[key] = request[key];
  }
  if (request.stream === true) result.stream = true;
  if (rendered.clearSampling) {
    delete result.temperature;
    delete result.top_p;
    delete result.top_k;
  } else if (rendered.constrainThinkingSampling) {
    delete result.temperature;
    delete result.top_k;
    if (typeof result.top_p === 'number' && (result.top_p < 0.95 || result.top_p > 1)) delete result.top_p;
  }
  if (rendered.thinking !== undefined) result.thinking = rendered.thinking;
  if (rendered.outputEffort !== '') result.output_config = { effort: rendered.outputEffort };

  const stopSequences = chatStopSequences(request.stop);
  if (stopSequences.length > 0) result.stop_sequences = stopSequences;
  const tools = chatToolsToClaude(request.tools);
  const webSearchOptions = request.web_search_options;
  if (isRecord(webSearchOptions)) {
    const webSearch: Record<string, unknown> = { type: 'web_search_20250305', name: 'web_search' };
    const userLocation = webSearchOptions.user_location;
    const approximate = isRecord(userLocation) && isRecord(userLocation.approximate)
      ? userLocation.approximate
      : undefined;
    if (approximate !== undefined) {
      const location: Record<string, unknown> = { type: 'approximate' };
      for (const key of ['timezone', 'country', 'region', 'city']) {
        if (typeof approximate[key] === 'string' && approximate[key] !== '') location[key] = approximate[key];
      }
      webSearch.user_location = location;
    }
    tools.push(webSearch);
  }
  if (tools.length > 0) result.tools = tools;

  const toolChoice = chatToolChoiceToClaude(request.tool_choice, request.parallel_tool_calls);
  if (toolChoice !== undefined) result.tool_choice = toolChoice;
  const { messages, system } = chatMessagesToClaude(request.messages);
  result.messages = messages;
  if (system.length > 0) result.system = system;
  if (maxTokens === undefined) throw new Error('max_tokens is required');
  result.max_tokens = maxTokens;
  return result;
}

export function claudeRequestToResponses(
  request: Record<string, unknown>,
  originModel: string,
): Record<string, unknown> {
  const model = stringValue(request.model).trim();
  if (model === '') throw new Error('model is required');

  // The Chat pivot keeps sampling, model suffixes and portable reasoning aligned.
  // Responses-specific message and tool shapes are restored below so structured
  // tool results and strict function schemas survive the pivot.
  const pivot = claudeRequestToChat(request, originModel, false);
  const result = chatRequestToResponses(pivot.request);
  result.input = claudeMessagesToResponsesInput(request.messages);

  if (typeof request.system === 'string') {
    result.instructions = request.system;
  } else {
    delete result.instructions;
    if (Array.isArray(request.system)) {
      let instructions = '';
      for (const block of request.system) {
        if (isRecord(block) && (block.type === 'text' || block.type === 'input_text' || block.type === undefined || block.type === '')) {
          instructions += stringValue(block.text);
        }
      }
      if (instructions !== '') result.instructions = instructions;
    }
  }

  const diagnostics: string[] = [];
  const definitions = extractClaudeTools(request.tools, diagnostics, false);
  const tools = definitions.filter((definition) => definition.kind === 'function').map((definition) => ({
    type: 'function',
    name: definition.name,
    description: definition.description,
    parameters: definition.parameters ?? { type: 'object', properties: {} },
    ...(definition.strict !== undefined ? { strict: definition.strict } : {}),
  }));
  if (tools.length > 0) result.tools = tools;
  else delete result.tools;

  const choice = decodeClaudeToolChoice(request.tool_choice, definitions);
  if (choice === null) {
    delete result.tool_choice;
    delete result.parallel_tool_calls;
  } else {
    switch (choice.mode) {
      case 'auto': result.tool_choice = 'auto'; break;
      case 'none': result.tool_choice = 'none'; break;
      case 'required': result.tool_choice = 'required'; break;
      case 'named':
        if (choice.kind === 'hosted' || choice.kind === 'web_search') {
          throw new Error(`unsupported Claude tool_choice for hosted tool ${JSON.stringify(choice.name)}`);
        }
        result.tool_choice = { type: 'function', name: choice.name };
        break;
      default: {
        const type = isRecord(request.tool_choice) ? stringValue(request.tool_choice.type) : '';
        throw new Error(`unsupported Claude tool_choice type ${JSON.stringify(type)}`);
      }
    }
    if (choice.mode === 'none' || choice.parallelAllowed !== false) delete result.parallel_tool_calls;
    else result.parallel_tool_calls = false;
  }

  const maxOutputTokens = request.max_tokens !== undefined && request.max_tokens !== null
    ? positiveTokenLimit(request.max_tokens)
    : positiveTokenLimit(request.max_tokens_to_sample);
  if (maxOutputTokens === undefined) {
    if (request.max_tokens !== undefined && request.max_tokens !== null) throw new Error('max_tokens must be a positive safe integer');
    delete result.max_output_tokens;
  } else {
    result.max_output_tokens = maxOutputTokens;
  }
  if (request.stream === undefined) delete result.stream;
  else result.stream = request.stream;
  for (const key of ['metadata', 'service_tier'] as const) {
    if (request[key] !== undefined && request[key] !== null) result[key] = request[key];
  }

  const intent = resolveClaudeReasoningDefault(originModel, reasoningIntentFromClaude(request, diagnostics));
  const effort = effectiveEffort(intent);
  if (effort === '') delete result.reasoning;
  else {
    result.reasoning = {
      effort,
      ...(effort !== 'none' && intent.includeThoughts !== false ? { summary: 'detailed' } : {}),
    };
  }
  return result;
}

function hasReasoningStrength(intent: { mode: string; effort: string; budgetTokens?: number }): boolean {
  return intent.mode !== '' || intent.effort !== '' || intent.budgetTokens !== undefined;
}

function positiveTokenLimit(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function chatStopSequences(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string');
}

function chatToolsToClaude(raw: unknown): Record<string, unknown>[] {
  if (!Array.isArray(raw)) return [];
  const tools: Record<string, unknown>[] = [];
  for (const value of raw) {
    if (!isRecord(value) || !isRecord(value.function)) continue;
    const fn = value.function;
    if (stringValue(value.type) !== 'function' && !isRecord(fn.parameters)) continue;
    const name = stringValue(fn.name).trim();
    if (name === '') continue;
    let parameters: Record<string, unknown>;
    if (isRecord(fn.parameters)) {
      parameters = { ...fn.parameters };
      if (parameters.type === undefined || parameters.type === null) parameters.type = 'object';
      if (parameters.properties === undefined || parameters.properties === null) parameters.properties = {};
    } else {
      parameters = { type: 'object', properties: {} };
    }
    const tool: Record<string, unknown> = { name, input_schema: parameters };
    const description = stringValue(fn.description);
    if (description !== '') tool.description = description;
    tools.push(tool);
  }
  return tools;
}

function chatToolChoiceToClaude(rawChoice: unknown, rawParallel: unknown): Record<string, unknown> | undefined {
  let choice: Record<string, unknown> | undefined;
  if (typeof rawChoice === 'string') {
    if (rawChoice === 'auto') choice = { type: 'auto' };
    else if (rawChoice === 'required') choice = { type: 'any' };
    else if (rawChoice === 'none') choice = { type: 'none' };
  } else if (isRecord(rawChoice) && isRecord(rawChoice.function)) {
    const name = stringValue(rawChoice.function.name).trim();
    if (name !== '') choice = { type: 'tool', name };
  }
  if (typeof rawParallel === 'boolean') {
    if (choice === undefined) choice = { type: 'auto' };
    if (choice.type !== 'none') choice.disable_parallel_tool_use = !rawParallel;
  }
  return choice;
}

function chatMessagesToClaude(raw: unknown): { messages: Record<string, unknown>[]; system: Record<string, unknown>[] } {
  const formatted: Record<string, unknown>[] = [];
  for (const value of Array.isArray(raw) ? raw : []) {
    if (!isRecord(value)) continue;
    const role = normalizeChatRole(value);
    const message: Record<string, unknown> = { role, content: value.content };
    if (role === 'tool') message.tool_call_id = stringValue(value.tool_call_id);
    if (role === 'assistant' && Array.isArray(value.tool_calls)) message.tool_calls = value.tool_calls;
    const previous = formatted.at(-1);
    if (previous !== undefined && previous.role === role && role !== 'tool' &&
      typeof previous.content === 'string' && typeof message.content === 'string') {
      previous.content = [previous.content, message.content].filter((part) => part !== '').join(' ');
      if (Array.isArray(previous.tool_calls) || Array.isArray(message.tool_calls)) {
        previous.tool_calls = [...(Array.isArray(previous.tool_calls) ? previous.tool_calls : []),
          ...(Array.isArray(message.tool_calls) ? message.tool_calls : [])];
      }
      continue;
    }
    formatted.push(message);
  }

  const system: Record<string, unknown>[] = [];
  for (const message of formatted) {
    if (message.role !== 'system') continue;
    if (typeof message.content === 'string') {
      if (message.content !== '') system.push({ type: 'text', text: message.content });
    } else {
      for (const block of chatContentToClaudeBlocks(message.content)) {
        if (block.type === 'text' && block.text !== '') system.push(block);
      }
    }
  }

  const messages: Record<string, unknown>[] = [];
  let sawConversationMessage = false;
  for (const message of formatted) {
    if (message.role === 'system') continue;
    if (!sawConversationMessage) {
      sawConversationMessage = true;
      if (message.role !== 'user') messages.push({ role: 'user', content: [{ type: 'text', text: '...' }] });
    }
    if (message.role === 'tool') {
      const content = typeof message.content === 'string'
        ? message.content
        : chatContentToClaudeBlocks(message.content, true);
      const toolResult = { type: 'tool_result', tool_use_id: stringValue(message.tool_call_id), content };
      const previous = messages.at(-1);
      if (previous?.role === 'user') {
        if (typeof previous.content === 'string') previous.content = [{ type: 'text', text: previous.content }];
        if (Array.isArray(previous.content)) previous.content.push(toolResult);
      } else {
        messages.push({ role: 'user', content: [toolResult] });
      }
      continue;
    }

    const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
    if (typeof message.content === 'string' && toolCalls.length === 0) {
      messages.push({ role: message.role, content: message.content === '' ? '...' : message.content });
      continue;
    }
    const content = chatContentToClaudeBlocks(message.content);
    for (const rawTool of toolCalls) {
      if (!isRecord(rawTool) || !isRecord(rawTool.function)) continue;
      const fn = rawTool.function;
      let input: Record<string, unknown> = {};
      const args = stringValue(fn.arguments);
      if (args.trim() !== '') {
        try {
          const parsed: unknown = unmarshal(args);
          if (isRecord(parsed)) input = parsed;
        } catch {}
      }
      content.push({ type: 'tool_use', id: stringValue(rawTool.id), name: stringValue(fn.name), input });
    }
    messages.push({ role: message.role, content });
  }
  if (messages.length === 0 && system.length > 0) messages.push({ role: 'user', content: [{ type: 'text', text: '...' }] });
  return { messages, system };
}

function normalizeChatRole(value: Record<string, unknown>): string {
  switch (stringValue(value.role)) {
    case '': return 'user';
    case 'developer': return 'system';
    case 'function': return stringValue(value.tool_call_id) === '' ? 'user' : 'tool';
    case 'tool': return stringValue(value.tool_call_id) === '' ? 'user' : 'tool';
    case 'system':
    case 'user':
    case 'assistant': return stringValue(value.role);
    default: return 'user';
  }
}

function chatContentToClaudeBlocks(raw: unknown, toolResult = false): Record<string, unknown>[] {
  if (typeof raw === 'string') return [{ type: 'text', text: raw === '' && !toolResult ? '...' : raw }];
  if (!Array.isArray(raw)) return toolResult ? [] : [{ type: 'text', text: '...' }];
  const blocks: Record<string, unknown>[] = [];
  for (const value of raw) {
    if (!isRecord(value)) continue;
    const type = stringValue(value.type);
    if (type === 'text' || type === 'input_text' || type === 'output_text') {
      const text = stringValue(value.text);
      if (text !== '' || toolResult) blocks.push({ type: 'text', text });
      continue;
    }
    if (type === 'image_url') {
      const url = isRecord(value.image_url) ? stringValue(value.image_url.url) : stringValue(value.image_url);
      const block = inlineMediaToClaude(url, true);
      if (block !== undefined) blocks.push(block);
      continue;
    }
    if (type === 'file') {
      const file = isRecord(value.file) ? value.file : {};
      const block = inlineMediaToClaude(stringValue(file.file_data), false);
      if (block !== undefined) blocks.push(block);
    }
  }
  if (blocks.length === 0 && !toolResult) return [{ type: 'text', text: '...' }];
  return blocks;
}

function inlineMediaToClaude(url: string, declaredImage: boolean): Record<string, unknown> | undefined {
  const match = /^data:([^,]*),(.*)$/s.exec(url);
  if (match === null) return undefined;
  const metadata = match[1].split(';');
  let mediaType = (metadata[0] ?? '').trim().toLowerCase();
  if (mediaType === 'image/jpg') mediaType = 'image/jpeg';
  const base64 = metadata.some((part) => part.toLowerCase() === 'base64');
  let data = match[2];
  if (mediaType === 'application/pdf') {
    return { type: 'document', source: { type: 'base64', media_type: mediaType, data } };
  }
  if (mediaType.startsWith('text/')) {
    try {
      if (base64) data = Buffer.from(data, 'base64').toString('utf8');
      else data = decodeURIComponent(data);
    } catch {
      return undefined;
    }
    return { type: 'document', source: { type: 'text', media_type: 'text/plain', data } };
  }
  if (!declaredImage || !['image/jpeg', 'image/png', 'image/gif', 'image/webp'].includes(mediaType)) return undefined;
  return { type: 'image', source: { type: 'base64', media_type: mediaType, data } };
}

function claudeMessagesToResponsesInput(raw: unknown): Record<string, unknown>[] {
  const input: Record<string, unknown>[] = [];
  for (const value of Array.isArray(raw) ? raw : []) {
    if (!isRecord(value)) continue;
    const role = stringValue(value.role).trim();
    if (role === '') continue;
    if (typeof value.content === 'string') {
      input.push({ role, content: value.content });
      continue;
    }
    if (!Array.isArray(value.content)) continue;
    let parts: Record<string, unknown>[] = [];
    for (const rawBlock of value.content) {
      if (!isRecord(rawBlock)) continue;
      const type = stringValue(rawBlock.type);
      if (type === 'text' || type === 'input_text') {
        parts.push({ type: role === 'assistant' ? 'output_text' : 'input_text', text: stringValue(rawBlock.text) });
        continue;
      }
      if (type === 'image' || type === 'document') {
        const url = claudeMediaSourceUrl(rawBlock.source);
        if (url === '') continue;
        parts.push(type === 'image'
          ? { type: 'input_image', image_url: url, detail: 'auto' }
          : { type: 'input_file', file_data: url });
        continue;
      }
      if (parts.length > 0) {
        input.push({ role, content: parts });
        parts = [];
      }
      if (type === 'tool_use') {
        input.push({
          type: 'function_call',
          call_id: stringValue(rawBlock.id),
          name: stringValue(rawBlock.name),
          arguments: rawBlock.input === undefined || rawBlock.input === null ? '{}' : requestJson(rawBlock.input),
        });
      } else if (type === 'tool_result') {
        input.push({
          type: 'function_call_output',
          call_id: stringValue(rawBlock.tool_use_id),
          output: claudeToolResultToResponsesOutput(rawBlock.content),
        });
      }
    }
    if (parts.length > 0) input.push({ role, content: parts });
  }
  return input;
}

function claudeMediaSourceUrl(raw: unknown): string {
  if (!isRecord(raw)) return '';
  const url = stringValue(raw.url).trim();
  if (url !== '') return url;
  const data = stringValue(raw.data);
  if (data === '') return '';
  if (data.startsWith('data:')) return data;
  return `data:${stringValue(raw.media_type)};base64,${data}`;
}

function claudeToolResultToResponsesOutput(raw: unknown): unknown {
  if (raw === undefined || raw === null) return '';
  if (typeof raw === 'string') return raw;
  if (!Array.isArray(raw)) return raw;
  const parts: Record<string, unknown>[] = [];
  for (const value of raw) {
    if (!isRecord(value)) continue;
    const type = stringValue(value.type);
    if (type === 'text' || type === 'input_text') {
      parts.push({ type: 'input_text', text: stringValue(value.text) });
    } else if (type === 'image' || type === 'document') {
      const url = claudeMediaSourceUrl(value.source);
      if (url === '') continue;
      parts.push(type === 'image'
        ? { type: 'input_image', image_url: url, detail: 'auto' }
        : { type: 'input_file', file_data: url });
    }
  }
  return parts.length > 0 ? parts : raw;
}

function extractClaudeTools(raw: unknown, diagnostics: string[], validateHostedTools = true): ClaudeToolDefinition[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new Error('Claude tools must be a JSON array');
  return raw.map((value, index) => {
    if (!isRecord(value)) throw new Error(`tools[${index}] must be a JSON object`);
    const type = stringValue(value.type).trim();
    const name = stringValue(value.name).trim();
    if (type.startsWith('web_search')) {
      if (!validateHostedTools) return { kind: 'hosted', name, nativeType: type };
      if (!/^web_search_\d{8}$/.test(type)) throw new Error(`invalid Claude web-search tool version ${JSON.stringify(type)}`);
      if (!['web_search_20250305', 'web_search_20260209', 'web_search_20260318'].includes(type)) {
        return { kind: 'hosted', name, nativeType: type };
      }
      if (name !== 'web_search') throw new Error('Claude web-search tool name must be "web_search"');
      const allowedDomains = stringArray(value.allowed_domains);
      const blockedDomains = stringArray(value.blocked_domains);
      if (allowedDomains.length > 0 && blockedDomains.length > 0) {
        throw new Error('allowed_domains and blocked_domains are mutually exclusive');
      }
      let maxUses: number | undefined;
      if (Object.hasOwn(value, 'max_uses')) {
        if (!Number.isInteger(value.max_uses) || (value.max_uses as number) <= 0 || (value.max_uses as number) > 1000) {
          throw new Error('max_uses must be a JSON integer between 1 and 1000');
        }
        maxUses = value.max_uses as number;
      }
      const responseInclusion = stringValue(value.response_inclusion).trim();
      if (responseInclusion !== '' && type !== 'web_search_20260318') {
        throw new Error('response_inclusion requires Claude web_search_20260318');
      }
      const definition: ClaudeWebSearchTool = {
        kind: 'web_search',
        name,
        nativeType: type,
        allowedDomains,
        blockedDomains,
        allowedCallers: stringArray(value.allowed_callers),
        responseInclusion,
        searchContextSize: stringValue(value.search_context_size).trim(),
      };
      if (maxUses !== undefined) definition.maxUses = maxUses;
      if (isRecord(value.user_location)) definition.location = value.user_location;
      if (Object.hasOwn(value, 'return_token_budget')) definition.returnTokenBudget = value.return_token_budget;
      if (typeof value.external_web_access === 'boolean') definition.externalWebAccess = value.external_web_access;
      return definition;
    }
    if (type !== '' && type !== 'function') return { kind: 'hosted', name, nativeType: type };
    const definition: ClaudeFunctionTool = {
      kind: 'function',
      name,
      description: stringValue(value.description),
    };
    if (Object.hasOwn(value, 'input_schema')) definition.parameters = value.input_schema;
    if (typeof value.strict === 'boolean') definition.strict = value.strict;
    return definition;
  });
}

function decodeClaudeToolChoice(raw: unknown, definitions: ClaudeToolDefinition[]): ClaudeToolChoice | null {
  if (raw === undefined || raw === null) return null;
  if (!isRecord(raw)) throw new Error('Claude tool_choice must be a JSON object');
  const type = stringValue(raw.type).trim();
  let choice: ClaudeToolChoice;
  switch (type) {
    case 'auto':
      choice = { mode: 'auto', name: '', kind: 'unknown' };
      break;
    case 'none':
      choice = { mode: 'none', name: '', kind: 'unknown' };
      break;
    case 'any':
      choice = { mode: 'required', name: '', kind: 'unknown' };
      break;
    case 'tool': {
      const name = stringValue(raw.name).trim();
      let kind: ClaudeToolChoice['kind'] = 'unknown';
      let matches = 0;
      for (const definition of definitions) {
        if (definition.name !== name) continue;
        matches += 1;
        kind = definition.kind;
      }
      if (matches > 1) throw new Error(`Claude tool_choice name ${JSON.stringify(name)} is ambiguous across ${matches} definitions`);
      choice = { mode: 'named', name, kind };
      break;
    }
    default:
      choice = { mode: 'opaque', name: '', kind: 'unknown' };
  }
  if (typeof raw.disable_parallel_tool_use === 'boolean') choice.parallelAllowed = !raw.disable_parallel_tool_use;
  return choice;
}

function encodeAliWebSearch(
  request: Record<string, unknown>,
  spec: ClaudeWebSearchTool,
  forced: boolean,
  diagnostics: string[],
): void {
  const options: Record<string, unknown> = {};
  if (forced) options.forced_search = true;
  if (spec.allowedDomains.length > 25) {
    diagnostics.push('unsupported_domain_filter: DashScope assigned_site_list accepts at most 25 sites; the domain filter was dropped');
  } else if (spec.allowedDomains.length > 0) {
    options.assigned_site_list = spec.allowedDomains;
  }
  if (spec.blockedDomains.length > 0) {
    diagnostics.push('unsupported_domain_filter: DashScope web search cannot exclude domains; blocked_domains was dropped');
  }
  if (spec.maxUses !== undefined) diagnostics.push('unsupported_search_limit: DashScope web search cannot preserve max_uses');
  if (spec.allowedCallers.length > 0 || spec.externalWebAccess !== undefined) {
    diagnostics.push('unsupported_search_controls: DashScope web search cannot preserve caller or external-access constraints');
  }
  if (spec.searchContextSize !== '' || spec.location !== undefined || spec.responseInclusion !== '' ||
    spec.returnTokenBudget !== undefined) {
    diagnostics.push('unsupported_search_tuning: DashScope web search cannot preserve search context size, location, or result tuning');
  }
  request.enable_search = true;
  if (Object.keys(options).length > 0) request.search_options = options;
}

function encodeOpenAIChatChoice(
  choice: ClaudeToolChoice | null,
  diagnostics: string[],
): unknown {
  if (choice === null) return undefined;
  switch (choice.mode) {
    case 'auto': return 'auto';
    case 'none': return 'none';
    case 'required': return 'required';
    case 'named':
      if (choice.kind === 'function') return { type: 'function', function: { name: choice.name } };
      if (choice.kind === 'web_search') {
        diagnostics.push('implicit_search_choice: Chat Completions expresses hosted search through web_search_options instead of tool_choice');
        return undefined;
      }
      break;
  }
  diagnostics.push('unsupported_tool_choice: Chat Completions cannot represent the source hosted tool choice');
  return undefined;
}

function filterClaudeHostedHistory(raw: unknown, diagnostics: string[]): unknown {
  if (!Array.isArray(raw)) return raw;
  let removed = false;
  const messages = raw.map((message) => {
    if (!isRecord(message) || typeof message.content === 'string' || !Array.isArray(message.content)) return message;
    const content = message.content.filter((block) => {
      if (!isRecord(block)) return true;
      const type = stringValue(block.type).trim();
      if (type === 'server_tool_use' || type === 'mcp_tool_use' || type.endsWith('_tool_result')) {
        removed = true;
        return false;
      }
      return true;
    });
    return content.length > 0 ? { ...message, content } : null;
  }).filter((message) => message !== null);
  if (removed) diagnostics.push('unsupported_hosted_history: OpenAI Chat Completions cannot preserve Claude hosted-tool history');
  return messages;
}

function convertClaudeMessagesToOpenAIChat(
  source: Record<string, unknown>,
  originModel: string,
  diagnostics: string[],
): Record<string, unknown> {
  const request: Record<string, unknown> = {};
  for (const key of ['model', 'temperature', 'max_tokens', 'top_p', 'top_k', 'stream']) {
    if (source[key] !== undefined && source[key] !== null) request[key] = source[key];
  }
  const intent = resolveClaudeReasoningDefault(originModel, reasoningIntentFromClaude(source, diagnostics));
  const effort = effectiveEffort(intent);
  if (effort !== '') request.reasoning_effort = effort;
  if (originModel.endsWith('-thinking') && typeof request.model === 'string' && !request.model.endsWith('-thinking')) {
    request.model += '-thinking';
  }
  if (Array.isArray(source.stop_sequences)) {
    if (source.stop_sequences.length === 1) request.stop = source.stop_sequences[0];
    else if (source.stop_sequences.length > 1) request.stop = source.stop_sequences;
  }

  const messages: Record<string, unknown>[] = [];
  if (typeof source.system === 'string') {
    if (source.system !== '') messages.push({ role: 'system', content: source.system });
  } else if (Array.isArray(source.system) && source.system.length > 0) {
    let text = '';
    for (const block of source.system) {
      if (isRecord(block) && typeof block.text === 'string') text += block.text;
    }
    messages.push({ role: 'system', content: text });
  }

  const toolNames = new Map<string, string>();
  const unnamedResults: { message: Record<string, unknown>; id: string }[] = [];
  for (const rawMessage of Array.isArray(source.messages) ? source.messages : []) {
    if (!isRecord(rawMessage)) continue;
    const message: Record<string, unknown> = { role: rawMessage.role };
    if (typeof rawMessage.content === 'string') {
      message.content = rawMessage.content;
    } else if (Array.isArray(rawMessage.content)) {
      const toolCalls: Record<string, unknown>[] = [];
      const parts: Record<string, unknown>[] = [];
      for (const rawBlock of rawMessage.content) {
        if (!isRecord(rawBlock)) continue;
        const type = stringValue(rawBlock.type);
        const id = stringValue(rawBlock.id);
        const name = stringValue(rawBlock.name);
        if (!toolNames.has(id)) toolNames.set(id, name);
        switch (type) {
          case 'text':
          case 'input_text': {
            const part: Record<string, unknown> = { type: 'text', text: stringValue(rawBlock.text) };
            if (rawBlock.cache_control !== undefined) part.cache_control = rawBlock.cache_control;
            parts.push(part);
            break;
          }
          case 'image': {
            const url = claudeImageSourceUrl(rawBlock.source, diagnostics);
            if (url === '') continue;
            parts.push({ type: 'image_url', image_url: { url } });
            break;
          }
          case 'document': {
            if (isRecord(rawBlock.source) && rawBlock.source.type === 'text') {
              parts.push({ type: 'text', text: stringValue(rawBlock.source.data) });
            } else if (isRecord(rawBlock.source) && rawBlock.source.type === 'base64' && rawBlock.source.media_type === 'application/pdf') {
              parts.push({ type: 'file', file: { filename: 'document.pdf', file_data: `data:application/pdf;base64,${stringValue(rawBlock.source.data)}` } });
            } else {
              const sourceType = isRecord(rawBlock.source) ? stringValue(rawBlock.source.type) : '';
              const mediaType = isRecord(rawBlock.source) ? stringValue(rawBlock.source.media_type) : '';
              diagnostics.push(`unsupported_media_source: OpenAI Chat Completions carries only base64 PDF and plain-text documents, not a ${JSON.stringify(sourceType)} source of type ${JSON.stringify(mediaType)}; the document was omitted`);
            }
            break;
          }
          case 'tool_use':
            toolCalls.push({ id, type: 'function', function: { name, arguments: requestJson(rawBlock.input) } });
            break;
          case 'tool_result': {
            const toolMessage: Record<string, unknown> = {
              role: 'tool',
              name: name,
              tool_call_id: stringValue(rawBlock.tool_use_id),
            };
            if (name === '') unnamedResults.push({ message: toolMessage, id: stringValue(rawBlock.tool_use_id) });
            if (typeof rawBlock.content === 'string') {
              toolMessage.content = rawBlock.content;
            } else {
              const converted = claudeToolResultToChat(rawBlock.content);
              toolMessage.content = converted.text;
              parts.push(...converted.media);
            }
            messages.push(toolMessage);
            break;
          }
        }
      }
      if (toolCalls.length > 0) message.tool_calls = toolCalls;
      if (parts.length > 0) message.content = parts;
    }
    if (Object.hasOwn(message, 'content') || Object.hasOwn(message, 'tool_calls')) messages.push(message);
  }
  for (const result of unnamedResults) result.message.name = toolNames.get(result.id) ?? '';
  request.messages = messages;
  return request;
}

function claudeImageSourceUrl(raw: unknown, diagnostics?: string[]): string {
  if (!isRecord(raw) || raw.type === 'file') {
    const sourceType = isRecord(raw) ? stringValue(raw.type) : '';
    diagnostics?.push(`unsupported_media_source: OpenAI Chat Completions cannot reference a Claude image with source type ${JSON.stringify(sourceType)}; the image was omitted`);
    return '';
  }
  const url = stringValue(raw.url);
  if (url !== '') return url;
  const data = stringValue(raw.data);
  if (data === '') return '';
  return `data:${stringValue(raw.media_type)};base64,${data}`;
}

function claudeToolResultToChat(raw: unknown): { text: string; media: Record<string, unknown>[] } {
  const blocks = Array.isArray(raw)
    ? raw.filter(isRecord).map((block) => {
        const normalized = { ...block };
        for (const key of ['text', 'id', 'name', 'tool_use_id', 'type', 'data', 'signature', 'delta', 'error_code', 'server_name']) {
          if (normalized[key] !== undefined && typeof normalized[key] !== 'string') delete normalized[key];
        }
        return normalized;
      })
    : null;
  if (blocks === null) return { text: 'null', media: [] };
  const texts: string[] = [];
  const media: Record<string, unknown>[] = [];
  for (const block of blocks) {
    if (block.type === 'text' || block.type === 'input_text') {
      const text = stringValue(block.text);
      if (text !== '') texts.push(text);
    } else if (block.type === 'image') {
      const url = claudeImageSourceUrl(block.source);
      if (url === '') return { text: requestJson(blocks), media: [] };
      media.push({ type: 'image_url', image_url: { url } });
    } else {
      return { text: requestJson(blocks), media: [] };
    }
  }
  if (texts.length === 0 && media.length === 0) return { text: requestJson(blocks), media: [] };
  if (texts.length === 0) return { text: '[image]', media };
  return { text: texts.join('\n'), media };
}

export function claudeResponseToOpenAIChat(
  source: JsonObject,
  id = '',
  created = 0,
  options: { model?: string; promptTokens?: number } = {},
): JsonObject {
  const responseID = stringValue(source.id).trim() || id.trim() || `chatcmpl-${randomUUID()}`;
  const textParts: string[] = [];
  const annotations: JsonObject[] = [];
  const tools: JsonObject[] = [];
  let textOffset = 0;
  let thinking = '';
  for (const rawBlock of Array.isArray(source.content) ? source.content : []) {
    if (!isRecord(rawBlock)) continue;
    switch (stringValue(rawBlock.type)) {
      case 'text': {
        const text = stringValue(rawBlock.text);
        annotations.push(...claudeResponseCitationsToChat(rawBlock.citations, text, textOffset));
        textParts.push(text);
        textOffset += Array.from(text).length;
        break;
      }
      case 'thinking':
        thinking += stringValue(rawBlock.thinking);
        break;
      case 'tool_use': {
        const fn: JsonObject = { arguments: claudeToolInputArguments(rawBlock.input) };
        const name = stringValue(rawBlock.name);
        if (name !== '') fn.name = name;
        const call: JsonObject = { type: 'function', function: fn };
        const toolID = stringValue(rawBlock.id);
        if (toolID !== '') call.id = toolID;
        tools.push(call);
        break;
      }
    }
  }

  const message: JsonObject = { role: 'assistant', content: textParts.join('') };
  if (thinking !== '') message.reasoning_content = thinking;
  if (annotations.length > 0) message.annotations = annotations;
  if (tools.length > 0) message.tool_calls = tools;
  const rawUsage = source.usage ?? (isRecord(source.message) ? source.message.usage : undefined);
  return {
    id: responseID,
    object: 'chat.completion',
    created: created || Math.floor(Date.now() / 1000),
    model: options.model || stringValue(source.model),
    choices: [{
      index: 0,
      message,
      finish_reason: claudeStopReasonToChat(stringValue(source.stop_reason)),
    }],
    usage: marshalUsage(openAIUsageFromClaude(rawUsage, options.promptTokens)),
  };
}

export function claudeResponseToOpenAIResponses(
  source: JsonObject,
  id = '',
  created = 0,
  options: { model?: string; promptTokens?: number } = {},
): JsonObject {
  const chat = claudeResponseToOpenAIChat(source, id, created, options);
  const response = chatResponseToResponses(chat);
  // The shared Chat bridge JSON-encodes string arguments. Responses stores the
  // argument JSON itself, so remove exactly one string layer when present.
  for (const rawItem of Array.isArray(response.output) ? response.output : []) {
    if (!isRecord(rawItem) || rawItem.type !== 'function_call' || typeof rawItem.arguments !== 'string') continue;
    try {
      const argumentsString: unknown = unmarshal(rawItem.arguments);
      if (typeof argumentsString === 'string') rawItem.arguments = argumentsString;
    } catch {}
  }
  response.usage = claudeResponsesUsageFromChat(chat.usage);
  return response;
}

function openAIUsageFromClaude(value: unknown, fallbackPromptTokens?: number): Usage {
  const native = claudeUsageFrom(value);
  const usage = emptyUsage();
  if (native === null) {
    const promptTokens = positiveTokenLimit(fallbackPromptTokens) ?? 0;
    usage.promptTokens = promptTokens;
    usage.promptTokensDetails.textTokens = promptTokens;
    return usage;
  }

  const tokens5m = native.cacheCreation == null
    ? native.claudeCacheCreation5mTokens
    : native.getCacheCreation5mTokens();
  const tokens1h = native.cacheCreation == null
    ? native.claudeCacheCreation1hTokens
    : native.getCacheCreation1hTokens();
  const splitCacheCreationTokens = tokens5m + tokens1h;
  const cacheCreationTokens = splitCacheCreationTokens === 0
    ? native.cacheCreationInputTokens
    : Math.max(native.cacheCreationInputTokens, splitCacheCreationTokens);
  const totalInputTokens = native.inputTokens + native.cacheReadInputTokens + cacheCreationTokens;

  usage.promptTokens = totalInputTokens;
  usage.inputTokens = totalInputTokens;
  usage.completionTokens = native.outputTokens;
  usage.totalTokens = totalInputTokens + native.outputTokens;
  usage.promptTokensDetails.cachedTokens = native.cacheReadInputTokens;
  usage.promptTokensDetails.cachedCreationTokens = native.cacheCreationInputTokens;
  usage.promptTokensDetails.cacheWriteTokens = cacheCreationTokens;
  [usage.claudeCacheCreation5mTokens, usage.claudeCacheCreation1hTokens] = normalizeCacheCreationSplit(
    native.cacheCreationInputTokens,
    tokens5m,
    tokens1h,
  );
  usage.usageSemantic = 'openai';
  usage.usageSource = 'anthropic';
  usage.billingUsage = cloneBillingUsage(native.billingUsage) ?? newClaudeMessagesBillingUsage(native) ?? undefined;
  return usage;
}

function claudeResponsesUsageFromChat(value: unknown): JsonObject {
  const usage = usageFromJson(value);
  const inputTokens = usage.promptTokens !== 0 ? usage.promptTokens : usage.inputTokens;
  const outputTokens = usage.completionTokens !== 0 ? usage.completionTokens : usage.outputTokens;
  const responseUsage: JsonObject = {
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    total_tokens: usage.totalTokens !== 0 ? usage.totalTokens : inputTokens + outputTokens,
    input_tokens_details: null,
  };
  const inputDetails = usage.inputTokensDetails ?? usage.promptTokensDetails;
  if (
    inputDetails.cachedTokens !== 0 ||
    inputDetails.cachedCreationTokens !== 0 ||
    inputDetails.cacheWriteTokens !== 0 ||
    inputDetails.cacheCreationInputTokens !== 0 ||
    inputDetails.textTokens !== 0 ||
    inputDetails.audioTokens !== 0 ||
    inputDetails.imageTokens !== 0
  ) {
    responseUsage.input_tokens_details = marshalUsage({ ...usage, promptTokensDetails: inputDetails }).prompt_tokens_details;
  }
  const outputDetails = usage.outputTokensDetails ?? usage.completionTokenDetails;
  if (
    outputDetails.textTokens !== 0 ||
    outputDetails.audioTokens !== 0 ||
    outputDetails.imageTokens !== 0 ||
    outputDetails.reasoningTokens !== 0
  ) {
    responseUsage.output_tokens_details = marshalUsage({ ...usage, completionTokenDetails: outputDetails }).completion_tokens_details;
  }
  if (usage.usageSemantic !== '') responseUsage.usage_semantic = usage.usageSemantic;
  if (usage.usageSource !== '') responseUsage.usage_source = usage.usageSource;
  if (usage.billingUsage != null) responseUsage.billing_usage = marshalBillingUsage(usage.billingUsage);
  if (usage.cost !== undefined && usage.cost !== null) responseUsage.cost = usage.cost;
  if (usage.claudeCacheCreation5mTokens !== 0) responseUsage.claude_cache_creation_5_m_tokens = usage.claudeCacheCreation5mTokens;
  if (usage.claudeCacheCreation1hTokens !== 0) responseUsage.claude_cache_creation_1_h_tokens = usage.claudeCacheCreation1hTokens;
  return responseUsage;
}

function claudeResponseCitationsToChat(raw: unknown, text: string, textOffset: number): JsonObject[] {
  if (!Array.isArray(raw)) return [];
  const annotations: JsonObject[] = [];
  for (const value of raw) {
    if (!isRecord(value)) continue;
    const url = stringValue(value.url).trim();
    if (url === '') continue;
    const citation: JsonObject = { url };
    const title = stringValue(value.title).trim();
    if (title !== '') citation.title = title;
    const citedText = stringValue(value.cited_text);
    if (citedText !== '') {
      citation.cited_text = citedText;
      const index = text.indexOf(citedText);
      if (index >= 0) {
        const startIndex = textOffset + Array.from(text.slice(0, index)).length;
        citation.start_index = startIndex;
        citation.end_index = startIndex + Array.from(citedText).length;
      }
    }
    const encryptedIndex = stringValue(value.encrypted_index);
    if (encryptedIndex !== '') citation.encrypted_index = encryptedIndex;
    annotations.push({ type: 'url_citation', url_citation: citation });
  }
  return annotations;
}

function claudeToolInputArguments(value: unknown): string {
  if (value === undefined) return 'null';
  try {
    return marshal(value, true);
  } catch {
    return '';
  }
}

export function openAIResponseToClaude(
  value: Record<string, unknown>,
  usage: Usage | null,
): Record<string, unknown> {
  const content: Record<string, unknown>[] = [];
  let stopReason = '';
  for (const rawChoice of Array.isArray(value.choices) ? value.choices : []) {
    if (!isRecord(rawChoice)) continue;
    stopReason = openAIFinishReasonToClaude(stringValue(rawChoice.finish_reason));
    const message = isRecord(rawChoice.message) ? rawChoice.message : {};
    const reasoning = reasoningContent(message);
    const text = openAITextContent(message);
    const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
    if (reasoning !== '') content.push({ type: 'thinking', thinking: reasoning });
    if (text !== '' || (reasoning === '' && toolCalls.length === 0)) {
      const block: Record<string, unknown> = { type: 'text', text };
      const citations = chatAnnotationsToClaude(message.annotations, text);
      if (citations.length > 0) block.citations = citations;
      content.push(block);
    }
    for (const rawTool of toolCalls) {
      if (!isRecord(rawTool)) continue;
      const fn = isRecord(rawTool.function) ? rawTool.function : {};
      let input: Record<string, unknown> = {};
      const args = stringValue(fn.arguments);
      if (args.trim() !== '') {
        try {
          const parsed: unknown = unmarshal(args);
          if (isRecord(parsed)) input = parsed;
        } catch {}
      }
      content.push({ type: 'tool_use', id: stringValue(rawTool.id), name: stringValue(fn.name), input });
    }
  }
  const response: Record<string, unknown> = {
    id: stringValue(value.id),
    type: 'message',
    role: 'assistant',
    model: stringValue(value.model),
    content,
  };
  if (stopReason !== '') response.stop_reason = stopReason;
  const claudeUsage = claudeUsageFromOpenAI(usage);
  if (claudeUsage !== null) response.usage = claudeUsage.toWireObject();
  return response;
}

export function responsesResponseToClaude(
  value: Record<string, unknown>,
  id?: string,
): Record<string, unknown> {
  const content: Record<string, unknown>[] = [];
  let sawToolCall = false;
  for (const rawOutput of Array.isArray(value.output) ? value.output : []) {
    if (!isRecord(rawOutput)) continue;
    const type = stringValue(rawOutput.type);
    if (type === 'message') {
      if (stringValue(rawOutput.role) !== '' && stringValue(rawOutput.role) !== 'assistant') continue;
      for (const rawPart of Array.isArray(rawOutput.content) ? rawOutput.content : []) {
        if (!isRecord(rawPart) || stringValue(rawPart.type) !== 'output_text') continue;
        const text = stringValue(rawPart.text);
        const block: Record<string, unknown> = { type: 'text', text };
        const citations = chatAnnotationsToClaude(rawPart.annotations, text);
        if (citations.length > 0) block.citations = citations;
        content.push(block);
      }
      continue;
    }
    if (type === 'reasoning') {
      const thinking = responsesReasoningText(rawOutput);
      if (thinking !== '') content.push({ type: 'thinking', thinking });
      continue;
    }
    if (type !== 'function_call' && type !== 'custom_tool_call') continue;
    sawToolCall = true;
    const callId = stringValue(rawOutput.call_id).trim() || stringValue(rawOutput.id).trim();
    const args = responsesArgumentsString(rawOutput.arguments);
    content.push({
      type: 'tool_use',
      id: callId,
      name: stringValue(rawOutput.name),
      input: responsesArgumentsToClaudeInput(args),
    });
  }
  if (content.length === 0) content.push({ type: 'text', text: '' });

  const response: Record<string, unknown> = {
    id: stringValue(value.id).trim() || stringValue(id).trim(),
    type: 'message',
    role: 'assistant',
    model: stringValue(value.model),
    content,
    stop_reason: responsesStopReason(value, sawToolCall),
  };
  if (isRecord(value.usage)) {
    const usage = claudeUsageFromOpenAI(responsesUsageFromJson(value.usage));
    if (usage !== null) response.usage = usage.toWireObject();
  }
  return response;
}

function responsesReasoningText(output: Record<string, unknown>): string {
  const content = Array.isArray(output.content) ? output.content : [];
  const summary = Array.isArray(output.summary) ? output.summary : [];
  const parts = content.some((part) => isRecord(part) && stringValue(part.text) !== '') ? content : summary;
  let text = '';
  for (const part of parts) {
    if (!isRecord(part)) continue;
    const value = stringValue(part.text);
    if (value === '') continue;
    if (text !== '') text = separateResponsesText(text, value);
    else text = value;
  }
  return text;
}

function separateResponsesText(current: string, next: string): string {
  const trailing = current.match(/\n*$/)?.[0].length ?? 0;
  const leading = next.match(/^\n*/)?.[0].length ?? 0;
  return current + '\n'.repeat(Math.max(2 - trailing - leading, 0)) + next;
}

function responsesArgumentsString(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  return requestJson(value);
}

function responsesArgumentsToClaudeInput(argumentsString: string): Record<string, unknown> {
  if (argumentsString.trim() === '') return {};
  try {
    const parsed: unknown = unmarshal(argumentsString);
    if (isRecord(parsed)) return parsed;
  } catch {}
  return { input: argumentsString };
}

function responsesStopReason(response: Record<string, unknown>, sawToolCall: boolean): string {
  if (stringValue(response.status).trim() === 'incomplete') {
    const reason = isRecord(response.incomplete_details) ? stringValue(response.incomplete_details.reason).trim() : '';
    return reason === 'content_filter' ? 'refusal' : 'max_tokens';
  }
  return sawToolCall ? 'tool_use' : 'end_turn';
}

function responsesUsageFromJson(raw: Record<string, unknown>): Usage {
  const source = usageFromJson(raw);
  const usage = usageFromJson({});
  usage.usageSemantic = source.usageSemantic;
  usage.usageSource = source.usageSource;
  usage.billingUsage = cloneBillingUsage(source.billingUsage) ?? newOpenAIResponsesBillingUsage(source) ?? undefined;
  usage.cost = source.cost;
  usage.promptTokens = source.inputTokens;
  usage.inputTokens = source.inputTokens;
  usage.completionTokens = source.outputTokens;
  usage.outputTokens = source.outputTokens;
  usage.totalTokens = source.totalTokens !== 0 ? source.totalTokens : source.inputTokens + source.outputTokens;
  usage.promptTokensDetails = source.inputTokensDetails ?? usage.promptTokensDetails;
  usage.completionTokenDetails = source.outputTokensDetails ?? source.completionTokenDetails;
  usage.claudeCacheCreation5mTokens = source.claudeCacheCreation5mTokens;
  usage.claudeCacheCreation1hTokens = source.claudeCacheCreation1hTokens;
  return usage;
}

interface ClaudeStreamToolCall {
  blockIndex: number;
  id: string;
  name: string;
  started: boolean;
  pendingArguments: string;
}

type ClaudeStreamBlockType = 'none' | 'text' | 'thinking' | 'tools';

export class ClaudeStreamConverter {
  private blockType: ClaudeStreamBlockType = 'none';
  private index = 0;
  private toolCallBaseIndex = 0;
  private tools: ClaudeStreamToolCall[] = [];
  private readonly toolsByIndex = new Map<number, ClaudeStreamToolCall>();
  private readonly toolsById = new Map<string, ClaudeStreamToolCall>();
  private readonly toolCounts = new Map<string, number>();
  private finishReason = '';
  private usage: Usage | null = null;
  private started = false;
  private done = false;

  constructor(private readonly estimatedPromptTokens: number) {}

  write(value: Record<string, unknown>): Record<string, unknown>[] {
    if (this.done) return [];
    const output: Record<string, unknown>[] = [];
    const rawUsage = isRecord(value.usage) ? value.usage : undefined;
    if (!this.started) {
      this.started = true;
      let startUsage: ClaudeUsage | null = null;
      if (rawUsage !== undefined) {
        const incoming = usageFromJson(rawUsage);
        if (hasOpenAIUsageTokens(incoming)) {
          startUsage = claudeUsageFromOpenAI(incoming);
          this.usage = mergeUsageNonZero(this.usage, incoming);
        }
      }
      if (startUsage === null) {
        startUsage = new ClaudeUsage();
        startUsage.inputTokens = this.estimatedPromptTokens;
      }
      output.push({
        type: 'message_start',
        message: {
          id: stringValue(value.id),
          type: 'message',
          role: 'assistant',
          model: stringValue(value.model),
          content: [],
          usage: startUsage.toWireObject(),
        },
      });
    }

    const choices = Array.isArray(value.choices) ? value.choices : [];
    if (choices.length === 0) {
      const incoming = rawUsage === undefined ? null : usageFromJson(rawUsage);
      if (incoming !== null && hasOpenAIUsageTokens(incoming)) {
        const usage = this.clientVisibleUsage(rawUsage);
        output.push(...this.stopOpenBlocks());
        output.push(this.terminalDelta(usage), { type: 'message_stop' });
        this.done = true;
      }
      return output;
    }

    const choice = isRecord(choices[0]) ? choices[0] : {};
    const finishReason = stringValue(choice.finish_reason);
    if (finishReason !== '') this.finishReason = finishReason;
    const delta = isRecord(choice.delta) ? choice.delta : {};
    const incomingTools = Array.isArray(delta.tool_calls) ? delta.tool_calls : [];
    const reasoning = reasoningContent(delta);
    const text = openAITextContent(delta);
    const hasPayload = incomingTools.length > 0 || reasoning !== '' || text !== '' ||
      chatAnnotationsToClaude(delta.annotations, '').length > 0;
    if (incomingTools.length > 0) {
      if (this.blockType !== 'tools') {
        this.stopOpenBlocksAndAdvance(output);
        this.resetTools();
        this.toolCallBaseIndex = this.index;
      }
      this.blockType = 'tools';
      incomingTools.forEach((rawTool, offset) => {
        if (!isRecord(rawTool)) return;
        const toolIndex = Number.isInteger(rawTool.index) ? rawTool.index as number : offset;
        const incomingId = stringValue(rawTool.id).trim();
        let tool = incomingId === '' ? undefined : this.toolsById.get(incomingId);
        if (tool === undefined) tool = this.toolsByIndex.get(toolIndex);
        if (tool !== undefined && incomingId !== '' && tool.id !== '' && tool.id !== incomingId) tool = undefined;
        if (tool === undefined) {
          tool = { blockIndex: this.toolCallBaseIndex + this.tools.length, id: '', name: '', started: false, pendingArguments: '' };
          this.tools.push(tool);
        }
        this.toolsByIndex.set(toolIndex, tool);
        if (tool.id === '' && incomingId !== '') {
          tool.id = incomingId;
          this.toolsById.set(incomingId, tool);
        }
        const fn = isRecord(rawTool.function) ? rawTool.function : {};
        const name = stringValue(fn.name).trim();
        if (tool.name === '' && name !== '') tool.name = name;
        const args = stringValue(fn.arguments);
        if (!tool.started) tool.pendingArguments += args;
        if (!tool.started && tool.id !== '' && tool.name !== '') {
          output.push(this.startToolBlock(tool));
          tool.started = true;
          if (tool.pendingArguments !== '') {
            output.push(this.toolArgumentsDelta(tool.blockIndex, tool.pendingArguments));
            tool.pendingArguments = '';
          }
          return;
        }
        if (tool.started && args !== '') output.push(this.toolArgumentsDelta(tool.blockIndex, args));
      });
      if (this.tools.length > 0) this.index = this.toolCallBaseIndex + this.tools.length - 1;
    } else {
      if (reasoning !== '') {
        if (this.blockType !== 'thinking') {
          this.stopOpenBlocksAndAdvance(output);
          output.push({ type: 'content_block_start', index: this.index, content_block: { type: 'thinking', thinking: '' } });
        }
        this.blockType = 'thinking';
        output.push({ type: 'content_block_delta', index: this.index, delta: { type: 'thinking_delta', thinking: reasoning } });
      }
      if (text !== '') {
        if (this.blockType !== 'text') {
          this.stopOpenBlocksAndAdvance(output);
          output.push({ type: 'content_block_start', index: this.index, content_block: { type: 'text', text: '' } });
        }
        this.blockType = 'text';
        output.push({ type: 'content_block_delta', index: this.index, delta: { type: 'text_delta', text } });
      }
    }
    this.appendCitationDeltas(delta.annotations, output);
    const usageArrived = rawUsage !== undefined && hasOpenAIUsageTokens(usageFromJson(rawUsage));
    const shouldFinish = finishReason !== '' || (this.finishReason !== '' && !hasPayload);
    if (shouldFinish && usageArrived) {
      const usage = this.clientVisibleUsage(rawUsage);
      output.push(...this.stopOpenBlocks());
      output.push(this.terminalDelta(usage), { type: 'message_stop' });
      this.done = true;
    }
    return output;
  }

  finish(): Record<string, unknown>[] {
    if (this.done) return [];
    const output: Record<string, unknown>[] = this.stopOpenBlocks();
    const usage = this.clientVisibleUsage(undefined);
    output.push(this.terminalDelta(usage), { type: 'message_stop' });
    this.done = true;
    return output;
  }

  getToolCounts(): ReadonlyMap<string, number> {
    return new Map(this.toolCounts);
  }

  private clientVisibleUsage(raw: Record<string, unknown> | undefined): ClaudeUsage | null {
    const prior = claudeUsageFromOpenAI(this.usage);
    const incoming = raw === undefined ? null : usageFromJson(raw);
    if (incoming !== null) this.usage = mergeUsageNonZero(this.usage, incoming);
    const converted = claudeUsageFromOpenAI(incoming);
    if (prior === null) return converted;
    if (converted === null) return prior;
    return mergeClaudeUsageNonZero(prior, converted);
  }

  private terminalDelta(usage: ClaudeUsage | null): Record<string, unknown> {
    const reason = openAIFinishReasonToClaude(this.finishReason) || 'end_turn';
    const event: Record<string, unknown> = { type: 'message_delta', delta: { stop_reason: reason } };
    if (usage !== null) event.usage = usage.toWireObject();
    return event;
  }

  private startToolBlock(tool: ClaudeStreamToolCall): Record<string, unknown> {
    this.toolCounts.set(tool.name, (this.toolCounts.get(tool.name) ?? 0) + 1);
    return {
      type: 'content_block_start',
      index: tool.blockIndex,
      content_block: { type: 'tool_use', id: tool.id, name: tool.name, input: {} },
    };
  }

  private toolArgumentsDelta(index: number, partialJson: string): Record<string, unknown> {
    return { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: partialJson } };
  }

  private startPendingTools(): Record<string, unknown>[] {
    const output: Record<string, unknown>[] = [];
    for (const tool of this.tools) {
      if (tool.started || tool.name === '') continue;
      if (tool.id === '') tool.id = `toolu_${randomUUID().replaceAll('-', '')}`;
      output.push(this.startToolBlock(tool));
      tool.started = true;
      if (tool.pendingArguments !== '') {
        output.push(this.toolArgumentsDelta(tool.blockIndex, tool.pendingArguments));
        tool.pendingArguments = '';
      }
    }
    return output;
  }

  private stopOpenBlocks(): Record<string, unknown>[] {
    const output = this.startPendingTools();
    if (this.blockType === 'text' || this.blockType === 'thinking') {
      output.push({ type: 'content_block_stop', index: this.index });
    } else if (this.blockType === 'tools') {
      output.push(...this.tools.filter((tool) => tool.started).map((tool) => ({ type: 'content_block_stop', index: tool.blockIndex })));
    }
    return output;
  }

  private stopOpenBlocksAndAdvance(output: Record<string, unknown>[]): void {
    if (this.blockType === 'none') return;
    output.push(...this.stopOpenBlocks());
    if (this.blockType === 'tools') {
      this.index = this.toolCallBaseIndex + this.tools.length;
      this.resetTools();
    } else {
      this.index += 1;
    }
    this.blockType = 'none';
  }

  private resetTools(): void {
    this.toolCallBaseIndex = 0;
    this.tools = [];
    this.toolsByIndex.clear();
    this.toolsById.clear();
  }

  private appendCitationDeltas(raw: unknown, output: Record<string, unknown>[]): void {
    const citations = chatAnnotationsToClaude(raw, '');
    if (citations.length === 0) return;
    if (this.blockType !== 'text') {
      this.stopOpenBlocksAndAdvance(output);
      output.push({ type: 'content_block_start', index: this.index, content_block: { type: 'text', text: '' } });
      this.blockType = 'text';
    }
    for (const citation of citations) {
      output.push({ type: 'content_block_delta', index: this.index, delta: { type: 'citations_delta', citation } });
    }
  }
}

export class ClaudeToChatStreamConverter {
  private id = '';
  private model = '';
  private nextToolIndex = 0;
  private readonly toolIndexByContentBlock = new Map<number, number>();
  private readonly blockTypeByContentBlock = new Map<number, string>();

  write(value: Record<string, unknown>): Record<string, unknown>[] {
    const type = stringValue(value.type);
    if (type === 'message_start') {
      const message = isRecord(value.message) ? value.message : {};
      this.id = stringValue(message.id);
      this.model = stringValue(message.model);
      return [this.chatChunk({ role: 'assistant', content: '' })];
    }
    if (type === 'content_block_start') {
      const block = isRecord(value.content_block) ? value.content_block : undefined;
      if (block === undefined) return [];
      const blockType = stringValue(block.type).trim();
      if (blockType === '') return [this.chatChunk({})];
      const blockIndex = contentBlockIndex(value, 'start');
      this.blockTypeByContentBlock.set(blockIndex, blockType);
      if (isClaudeHostedStreamBlock(blockType)) return [];
      if (blockType === 'tool_use') {
        const toolIndex = this.toolIndex(blockIndex);
        return [this.chatChunk({
          tool_calls: [{
            index: toolIndex,
            id: stringValue(block.id),
            type: 'function',
            function: { name: stringValue(block.name), arguments: '' },
          }],
        })];
      }
      if (blockType === 'text') {
        const delta: Record<string, unknown> = { content: stringValue(block.text) };
        const annotations = claudeCitationsToChat(block.citations, stringValue(block.text));
        if (annotations.length > 0) delta.annotations = annotations;
        return [this.chatChunk(delta)];
      }
      return [this.chatChunk({})];
    }
    if (type === 'content_block_delta') {
      const delta = isRecord(value.delta) ? value.delta : {};
      const deltaType = stringValue(delta.type);
      if (deltaType === 'input_json_delta') {
        const blockIndex = contentBlockIndex(value, 'delta');
        if (typeof delta.partial_json !== 'string') throw new Error('Claude tool-use stream delta is missing partial JSON');
        const toolIndex = this.toolIndexByContentBlock.get(blockIndex);
        if (toolIndex === undefined) {
          if (isClaudeHostedStreamBlock(this.blockTypeByContentBlock.get(blockIndex) ?? '')) return [];
          throw new Error(`Claude tool-use stream delta references unknown content block index ${blockIndex}`);
        }
        return [this.chatChunk({
          tool_calls: [{ index: toolIndex, type: 'function', function: { arguments: delta.partial_json } }],
        })];
      }
      switch (deltaType) {
        case 'text_delta': return [this.chatChunk({ content: stringValue(delta.text) })];
        case 'thinking_delta': return [this.chatChunk({ reasoning_content: stringValue(delta.thinking) })];
        case 'signature_delta': return [this.chatChunk({ reasoning_content: '\n' })];
        case 'citations_delta': {
          const annotations = claudeCitationsToChat([delta.citation], '');
          return [this.chatChunk(annotations.length > 0 ? { annotations } : {})];
        }
        default: return [this.chatChunk({})];
      }
    }
    if (type === 'content_block_stop') {
      if (typeof value.index === 'number' && Number.isInteger(value.index)) this.blockTypeByContentBlock.delete(value.index);
      return [];
    }
    if (type === 'message_delta') {
      const delta = isRecord(value.delta) ? value.delta : {};
      const choice: Record<string, unknown> = { index: 0, delta: {}, finish_reason: null };
      if (typeof delta.stop_reason === 'string') choice.finish_reason = claudeStopReasonToChat(delta.stop_reason);
      return [{
        id: this.id,
        object: 'chat.completion.chunk',
        created: 0,
        model: this.model,
        choices: [choice],
      }];
    }
    return [];
  }

  finish(): Record<string, unknown>[] {
    return [];
  }

  private toolIndex(contentBlockIndex: number): number {
    let toolIndex = this.toolIndexByContentBlock.get(contentBlockIndex);
    if (toolIndex === undefined) {
      toolIndex = this.nextToolIndex;
      this.nextToolIndex += 1;
      this.toolIndexByContentBlock.set(contentBlockIndex, toolIndex);
    }
    return toolIndex;
  }

  private chatChunk(delta: Record<string, unknown>): Record<string, unknown> {
    return {
      id: this.id,
      object: 'chat.completion.chunk',
      created: 0,
      model: this.model,
      choices: [{ index: 0, delta, finish_reason: null }],
    };
  }
}

function contentBlockIndex(value: Record<string, unknown>, operation: string): number {
  if (typeof value.index !== 'number' || !Number.isInteger(value.index)) {
    throw new Error(`Claude content block stream ${operation} is missing index`);
  }
  return value.index;
}

function isClaudeHostedStreamBlock(type: string): boolean {
  return ['server_tool_use', 'mcp_tool_use', 'web_search_tool_result', 'mcp_tool_result',
    'code_execution_tool_result', 'web_fetch_tool_result'].includes(type);
}

function claudeStopReasonToChat(reason: string): string {
  switch (reason.toLowerCase()) {
    case 'stop_sequence':
    case 'end_turn': return 'stop';
    case 'max_tokens':
    case 'pause_turn': return 'length';
    case 'tool_use': return 'tool_calls';
    case 'refusal': return 'content_filter';
    default: return reason;
  }
}

function claudeCitationsToChat(raw: unknown, text: string): Record<string, unknown>[] {
  if (!Array.isArray(raw)) return [];
  const annotations: Record<string, unknown>[] = [];
  for (const value of raw) {
    if (!isRecord(value)) continue;
    const type = stringValue(value.type);
    if (type !== 'web_search_result_location' && type !== 'url_citation') continue;
    const citation = type === 'url_citation' && isRecord(value.url_citation) ? value.url_citation : value;
    const url = stringValue(citation.url).trim();
    if (url === '') continue;
    const citedText = stringValue(citation.cited_text);
    const length = Array.from(citedText || text).length;
    const nested: Record<string, unknown> = {
      url,
      start_index: typeof citation.start_index === 'number' ? citation.start_index : 0,
      end_index: typeof citation.end_index === 'number' ? citation.end_index : length,
    };
    const title = stringValue(citation.title).trim();
    if (title !== '') nested.title = title;
    if (citedText !== '') nested.cited_text = citedText;
    const encryptedIndex = stringValue(citation.encrypted_index);
    if (encryptedIndex !== '') nested.encrypted_index = encryptedIndex;
    annotations.push({ type: 'url_citation', url_citation: nested });
  }
  return annotations;
}

interface ResponsesClaudeStreamBlock {
  index: number;
  kind: 'thinking' | 'text' | 'tool_use';
  itemId: string;
  callId: string;
  name: string;
  started: boolean;
  stopped: boolean;
  value: string;
  sentChars: number;
  annotationCount: number;
  needsReasoningBreak: boolean;
}

export class ResponsesToClaudeStreamConverter {
  private id = '';
  private model = '';
  private usage: Usage | null = null;
  private started = false;
  private done = false;
  private sawToolCall = false;
  private nextBlockIndex = 0;
  private readonly blocks: ResponsesClaudeStreamBlock[] = [];
  private readonly byOutputIndex = new Map<number, ResponsesClaudeStreamBlock>();
  private readonly byItemId = new Map<string, ResponsesClaudeStreamBlock>();
  private readonly lastByKind = new Map<ResponsesClaudeStreamBlock['kind'], ResponsesClaudeStreamBlock>();

  constructor(private readonly estimatedPromptTokens = 0) {}

  convert(event: string): string {
    if (this.done) return '';
    const data = responsesEventData(event);
    if (data === '') return '';
    if (data === '[DONE]') return this.finish();
    let value: unknown;
    try {
      value = unmarshal(data);
    } catch {
      throw new Error('invalid OpenAI Responses stream event: expected a JSON object');
    }
    if (!isRecord(value)) return '';
    return this.encode(this.writeEvent(value));
  }

  finish(): string {
    if (this.done) return '';
    return this.encode(this.finishResponse(null));
  }

  private writeEvent(event: Record<string, unknown>): Record<string, unknown>[] {
    this.applyResponseMetadata(event.response);
    switch (stringValue(event.type)) {
      case 'response.created':
        return this.ensureMessageStart();
      case 'response.reasoning_summary.delta':
      case 'response.reasoning_text.delta': {
        const block = this.ensureBlock(event, 'thinking');
        return this.appendDelta(block, stringValue(event.delta));
      }
      case 'response.reasoning_summary.done':
      case 'response.reasoning_text.done': {
        const block = this.ensureBlock(event, 'thinking');
        const output = typeof event.text === 'string' ? this.mergeFinalValue(block, event.text) : [];
        if (block.value !== '') block.needsReasoningBreak = true;
        return output;
      }
      case 'response.output_text.delta':
        return this.appendDelta(this.ensureBlock(event, 'text'), stringValue(event.delta));
      case 'response.output_text.done': {
        const block = this.ensureBlock(event, 'text');
        return typeof event.text === 'string' ? this.mergeFinalValue(block, event.text) : [];
      }
      case 'response.output_text.annotation.added':
        return this.appendAnnotations(this.ensureBlock(event, 'text'), [event.annotation], false);
      case 'response.output_item.added':
      case 'response.output_item.done':
        return this.applyOutputItem(event, stringValue(event.type) === 'response.output_item.done');
      case 'response.function_call_arguments.delta':
      case 'response.custom_tool_call_input.delta':
        return this.appendDelta(this.ensureBlock(event, 'tool_use'), stringValue(event.delta));
      case 'response.function_call_arguments.done':
      case 'response.custom_tool_call_input.done': {
        const block = this.ensureBlock(event, 'tool_use');
        const finalValue = typeof event.arguments === 'string'
          ? event.arguments
          : typeof event.input === 'string' ? event.input : undefined;
        return finalValue === undefined ? [] : this.mergeFinalValue(block, finalValue);
      }
      case 'response.completed':
      case 'response.done':
      case 'response.incomplete':
        return this.finishResponse(event.response);
      case 'response.failed':
      case 'response.error': {
        const error = isRecord(event.error) ? event.error : undefined;
        const message = stringValue(event.message).trim() || stringValue(error?.message).trim() || stringValue(event.type);
        throw new Error(`responses stream error: ${message}`);
      }
      default:
        return [];
    }
  }

  private applyResponseMetadata(raw: unknown): void {
    if (!isRecord(raw)) return;
    const id = stringValue(raw.id).trim();
    if (id !== '') this.id = id;
    const model = stringValue(raw.model).trim();
    if (model !== '') this.model = model;
    if (!isRecord(raw.usage)) return;
    const incoming = responsesUsageFromJson(raw.usage);
    if (hasOpenAIUsageTokens(incoming)) this.usage = mergeUsageNonZero(this.usage, incoming);
  }

  private ensureMessageStart(): Record<string, unknown>[] {
    if (this.started) return [];
    this.started = true;
    const usage = claudeUsageFromOpenAI(this.usage) ?? new ClaudeUsage();
    if (this.usage === null) usage.inputTokens = this.estimatedPromptTokens;
    return [{
      type: 'message_start',
      message: {
        id: this.id,
        type: 'message',
        role: 'assistant',
        model: this.model,
        content: [],
        usage: usage.toWireObject(),
      },
    }];
  }

  private ensureBlock(event: Record<string, unknown>, kind: ResponsesClaudeStreamBlock['kind']): ResponsesClaudeStreamBlock {
    const outputIndex = responsesOutputIndex(event.output_index);
    const itemId = responsesEventItemId(event);
    let block = outputIndex === undefined ? undefined : this.byOutputIndex.get(outputIndex);
    if (block === undefined && itemId !== '') block = this.byItemId.get(itemId);
    if (block === undefined && outputIndex === undefined && itemId === '') block = this.lastByKind.get(kind);
    if (block === undefined) {
      block = {
        index: this.nextBlockIndex,
        kind,
        itemId: '',
        callId: '',
        name: '',
        started: false,
        stopped: false,
        value: '',
        sentChars: 0,
        annotationCount: 0,
        needsReasoningBreak: false,
      };
      this.nextBlockIndex += 1;
      this.blocks.push(block);
    }
    if (block.kind !== kind) throw new Error(`Responses output item changed from ${block.kind} to ${kind}`);
    if (outputIndex !== undefined) this.byOutputIndex.set(outputIndex, block);
    if (itemId !== '') {
      block.itemId = itemId;
      this.byItemId.set(itemId, block);
    }
    const item = isRecord(event.item) ? event.item : undefined;
    if (item !== undefined) {
      const callId = stringValue(item.call_id).trim();
      if (callId !== '') block.callId = callId;
      else if (block.callId === '') block.callId = stringValue(item.id).trim();
      const name = stringValue(item.name).trim();
      if (name !== '') block.name = name;
    }
    if (block.name === '') {
      const name = stringValue(event.name).trim();
      if (name !== '') block.name = name;
    }
    this.lastByKind.set(kind, block);
    return block;
  }

  private startBlock(block: ResponsesClaudeStreamBlock): Record<string, unknown>[] {
    if (block.started || block.stopped) return [];
    let content: Record<string, unknown>;
    switch (block.kind) {
      case 'text': content = { type: 'text', text: '' }; break;
      case 'thinking': content = { type: 'thinking', thinking: '' }; break;
      case 'tool_use':
        if (block.name === '') return [];
        this.sawToolCall = true;
        content = { type: 'tool_use', id: block.callId || block.itemId, name: block.name, input: {} };
        break;
    }
    block.started = true;
    return [
      ...this.ensureMessageStart(),
      { type: 'content_block_start', index: block.index, content_block: content },
    ];
  }

  private appendDelta(block: ResponsesClaudeStreamBlock, delta: string): Record<string, unknown>[] {
    if (block.stopped || delta === '') return [];
    if (block.kind === 'thinking' && block.needsReasoningBreak) {
      delta = separatedResponsesDelta(delta);
      block.needsReasoningBreak = false;
    }
    block.value += delta;
    return this.flushBlock(block);
  }

  private mergeFinalValue(block: ResponsesClaudeStreamBlock, finalValue: string): Record<string, unknown>[] {
    if (block.stopped) return [];
    if (block.value === '') block.value = finalValue;
    else if (finalValue.startsWith(block.value)) block.value += finalValue.slice(block.value.length);
    return this.flushBlock(block);
  }

  private flushBlock(block: ResponsesClaudeStreamBlock): Record<string, unknown>[] {
    if (block.stopped) return [];
    const output = this.startBlock(block);
    if (!block.started || block.sentChars >= block.value.length) return output;
    const delta = block.value.slice(block.sentChars);
    block.sentChars = block.value.length;
    let media: Record<string, unknown>;
    switch (block.kind) {
      case 'text': media = { type: 'text_delta', text: delta }; break;
      case 'thinking': media = { type: 'thinking_delta', thinking: delta }; break;
      case 'tool_use': media = { type: 'input_json_delta', partial_json: delta }; break;
    }
    output.push({ type: 'content_block_delta', index: block.index, delta: media });
    return output;
  }

  private stopBlock(block: ResponsesClaudeStreamBlock): Record<string, unknown>[] {
    if (block.stopped) return [];
    const output = this.flushBlock(block);
    if (!block.started) return output;
    block.stopped = true;
    output.push({ type: 'content_block_stop', index: block.index });
    return output;
  }

  private applyOutputItem(event: Record<string, unknown>, stop: boolean): Record<string, unknown>[] {
    const item = isRecord(event.item) ? event.item : undefined;
    if (item === undefined) return [];
    const type = stringValue(item.type);
    let kind: ResponsesClaudeStreamBlock['kind'];
    switch (type) {
      case 'reasoning': kind = 'thinking'; break;
      case 'message':
        if (stringValue(item.role) !== '' && stringValue(item.role) !== 'assistant') return [];
        kind = 'text';
        break;
      case 'function_call':
      case 'custom_tool_call': kind = 'tool_use'; break;
      default: return [];
    }
    const block = this.ensureBlock(event, kind);
    const output: Record<string, unknown>[] = [];
    if (kind === 'thinking') {
      output.push(...this.mergeFinalValue(block, responsesReasoningText(item)));
    } else if (kind === 'text') {
      let text = '';
      const annotations: unknown[] = [];
      for (const part of Array.isArray(item.content) ? item.content : []) {
        if (!isRecord(part) || stringValue(part.type) !== 'output_text') continue;
        text += stringValue(part.text);
        if (Array.isArray(part.annotations)) annotations.push(...part.annotations);
      }
      output.push(...this.mergeFinalValue(block, text));
      output.push(...this.appendAnnotations(block, annotations, true));
    } else {
      output.push(...this.mergeFinalValue(block, responsesArgumentsString(item.arguments)));
    }
    if (stop) output.push(...this.stopBlock(block));
    return output;
  }

  private appendAnnotations(
    block: ResponsesClaudeStreamBlock,
    annotations: unknown[],
    snapshot: boolean,
  ): Record<string, unknown>[] {
    if (block.kind !== 'text' || block.stopped || annotations.length === 0) return [];
    let remaining = annotations;
    if (snapshot) {
      if (annotations.length <= block.annotationCount) return [];
      remaining = annotations.slice(block.annotationCount);
      block.annotationCount = annotations.length;
    } else {
      block.annotationCount += annotations.length;
    }
    const citations = chatAnnotationsToClaude(remaining, block.value);
    if (citations.length === 0) return [];
    const output = this.startBlock(block);
    for (const citation of citations) {
      output.push({ type: 'content_block_delta', index: block.index, delta: { type: 'citations_delta', citation } });
    }
    return output;
  }

  private finishResponse(raw: unknown): Record<string, unknown>[] {
    if (this.done) return [];
    const response = isRecord(raw) ? raw : null;
    const output: Record<string, unknown>[] = [];
    if (response !== null) {
      this.applyResponseMetadata(response);
      const outputs = Array.isArray(response.output) ? response.output : [];
      for (const [outputIndex, item] of outputs.entries()) {
        if (!isRecord(item)) continue;
        output.push(...this.applyOutputItem({ output_index: outputIndex, item_id: stringValue(item.id), item }, true));
      }
    }
    for (const block of this.blocks) output.push(...this.stopBlock(block));
    output.push(...this.ensureMessageStart());
    const usage = claudeUsageFromOpenAI(this.usage);
    const terminal: Record<string, unknown> = {
      type: 'message_delta',
      delta: { stop_reason: responsesStopReason(response ?? {}, this.sawToolCall) },
    };
    if (usage !== null) terminal.usage = usage.toWireObject();
    output.push(terminal, { type: 'message_stop' });
    this.done = true;
    return output;
  }

  private encode(events: Record<string, unknown>[]): string {
    return events.map((event) =>
      `event: ${stringValue(event.type)}\ndata: ${marshal(event)}\n\n`
    ).join('');
  }
}

function responsesEventData(event: string): string {
  const line = event.split(/\r?\n/).find((value) => value.startsWith('data:'));
  return line === undefined ? event.trim() : line.slice('data:'.length).trim();
}

function responsesOutputIndex(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined;
}

function responsesEventItemId(event: Record<string, unknown>): string {
  if (isRecord(event.item)) {
    const id = stringValue(event.item.id).trim();
    if (id !== '') return id;
  }
  return stringValue(event.item_id).trim();
}

function separatedResponsesDelta(delta: string): string {
  if (delta.startsWith('\n\n')) return delta;
  if (delta.startsWith('\n')) return `\n${delta}`;
  return `\n\n${delta}`;
}

export function claudeUsageFromOpenAI(usage: Usage | null | undefined): ClaudeUsage | null {
  if (usage === null || usage === undefined) return null;
  const existing = cloneBillingUsage(usage.billingUsage);
  if (existing?.claudeUsage != null &&
    (existing.source === BillingUsageSourceClaudeMessages || existing.semantic === BillingUsageSemanticAnthropic)) {
    const result = cloneClaudeUsage(existing.claudeUsage) ?? new ClaudeUsage();
    result.billingUsage = existing;
    return result;
  }
  const billingUsage = existing ?? newOpenAIChatBillingUsage(usage);
  const [tokens5m, tokens1h] = normalizeCacheCreationSplit(
    usage.promptTokensDetails.cachedCreationTokens,
    usage.claudeCacheCreation5mTokens,
    usage.claudeCacheCreation1hTokens,
  );
  const cacheCreationTokens = openAICacheCreationTokensTotal(usage.promptTokensDetails);
  const inputTokens = usage.usageSemantic === BillingUsageSemanticAnthropic
    ? usage.promptTokens
    : Math.max(usage.promptTokens - usage.promptTokensDetails.cachedTokens - cacheCreationTokens, 0);
  const result = new ClaudeUsage();
  result.inputTokens = inputTokens;
  result.outputTokens = usage.completionTokens;
  result.cacheCreationInputTokens = cacheCreationTokens;
  result.cacheReadInputTokens = usage.promptTokensDetails.cachedTokens;
  result.billingUsage = billingUsage ?? undefined;
  if (tokens5m > 0 || tokens1h > 0) {
    result.cacheCreation = { ephemeral5mInputTokens: tokens5m, ephemeral1hInputTokens: tokens1h };
  }
  return result;
}

function normalizeCacheCreationSplit(total: number, tokens5m: number, tokens1h: number): [number, number] {
  const remainder = Math.max(total - tokens5m - tokens1h, 0);
  return [tokens5m + remainder, tokens1h];
}

function chatAnnotationsToClaude(raw: unknown, text: string): Record<string, unknown>[] {
  if (!Array.isArray(raw)) return [];
  const citations: Record<string, unknown>[] = [];
  for (const annotation of raw) {
    if (!isRecord(annotation) || stringValue(annotation.type).trim() !== 'url_citation') continue;
    const citation = isRecord(annotation.url_citation) ? annotation.url_citation : annotation;
    const url = stringValue(citation.url).trim();
    if (url === '') continue;
    const converted: Record<string, unknown> = { type: 'web_search_result_location', url };
    const title = stringValue(citation.title).trim();
    if (title !== '') converted.title = title;
    const citedText = stringValue(citation.cited_text) || citedTextFromAnnotation(text, citation);
    if (citedText !== '') converted.cited_text = citedText;
    const encryptedIndex = stringValue(citation.encrypted_index);
    if (encryptedIndex !== '') converted.encrypted_index = encryptedIndex;
    citations.push(converted);
  }
  return citations;
}

function citedTextFromAnnotation(text: string, citation: Record<string, unknown>): string {
  const start = citation.start_index;
  const end = citation.end_index;
  if (!Number.isInteger(start) || !Number.isInteger(end) || (start as number) < 0 || (end as number) <= (start as number)) return '';
  const runes = Array.from(text);
  if ((end as number) > runes.length) return '';
  return runes.slice(start as number, end as number).join('');
}

function openAIFinishReasonToClaude(reason: string): string {
  switch (reason) {
    case 'stop': return 'end_turn';
    case 'stop_sequence': return 'stop_sequence';
    case 'length':
    case 'max_tokens': return 'max_tokens';
    case 'content_filter': return 'refusal';
    case 'tool_calls': return 'tool_use';
    default: return reason;
  }
}

function reasoningContent(value: Record<string, unknown>): string {
  if (typeof value.reasoning_content === 'string') return value.reasoning_content;
  return typeof value.reasoning === 'string' ? value.reasoning : '';
}

function openAITextContent(value: Record<string, unknown>): string {
  if (typeof value.content === 'string') return value.content;
  if (!Array.isArray(value.content)) return '';
  let text = '';
  for (const part of value.content) {
    if (isRecord(part) && part.type === 'text' && typeof part.text === 'string') text += part.text;
  }
  return text;
}

function requestJson(value: unknown): string {
  try {
    return marshal(value);
  } catch {
    return '{}';
  }
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.map(stringValue) : [];
}

function stringValue(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return '';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
