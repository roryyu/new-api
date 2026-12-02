import { Injectable } from '@nestjs/common';

import type { Channel } from '../../../generated/sqlite';
import { marshal, unmarshal } from '../../common/json';
import { MAX_QUOTA, quotaFromFloatChecked, type QuotaClamp } from '../../common/quota-math';
import { emptyUsage } from '../../relaykit/dto/billing-usage';
import type { Usage } from '../../relaykit/dto/openai-response';
import { marshalUsage, usageFromJson } from '../../relaykit/dto/usage-merge';
import {
  ClaudeStreamConverter,
  convertClaudeRequestToOpenAIChat,
  openAIResponseToClaude,
} from '../../relaykit/relayconvert/claude-openai';
import { count } from '../../tokenkit/tokenizer';
import { internalError } from '../errors';
import type { ClaudeUpstreamResult } from './claude-transport';
import {
  OpenAIUpstreamService,
  type OpenAIRequestContext,
  type UpstreamOutcome,
  type UpstreamTransportResult,
} from './openai-transport';

const SSE_EVENT_BOUNDARY = /\r?\n\r?\n|\r\r/;
const OPENAI_USAGE_TOKEN_FIELDS = [
  'prompt_tokens',
  'completion_tokens',
  'total_tokens',
  'prompt_cache_hit_tokens',
  'input_tokens',
  'output_tokens',
  'claude_cache_creation_5_m_tokens',
  'claude_cache_creation_1_h_tokens',
] as const;
const INPUT_USAGE_DETAIL_FIELDS = [
  'cached_tokens',
  'cached_creation_tokens',
  'cache_write_tokens',
  'cache_creation_input_tokens',
  'text_tokens',
  'audio_tokens',
  'image_tokens',
] as const;
const OUTPUT_USAGE_DETAIL_FIELDS = ['text_tokens', 'audio_tokens', 'image_tokens', 'reasoning_tokens'] as const;
const CLAUDE_USAGE_TOKEN_FIELDS = [
  'input_tokens',
  'output_tokens',
  'cache_creation_input_tokens',
  'cache_read_input_tokens',
  'claude_cache_creation_5_m_tokens',
  'claude_cache_creation_1_h_tokens',
] as const;
const GEMINI_USAGE_TOKEN_FIELDS = [
  'promptTokenCount',
  'toolUsePromptTokenCount',
  'candidatesTokenCount',
  'totalTokenCount',
  'thoughtsTokenCount',
  'cachedContentTokenCount',
] as const;

type ConvertedClaudeChannel = Pick<Channel, 'base_url' | 'key' | 'header_override' | 'param_override'> &
  Partial<Pick<Channel, 'type' | 'other' | 'setting' | 'settings'>>;

@Injectable()
export class ClaudeOpenAIUpstreamService {
  constructor(private readonly openAI: OpenAIUpstreamService) {}

  async forward(
    channel: ConvertedClaudeChannel,
    request: Record<string, unknown>,
    originModel: string,
    signal: AbortSignal,
    estimatedPromptTokens: number,
    context?: OpenAIRequestContext,
  ): Promise<ClaudeUpstreamResult> {
    const conversion = convertClaudeRequestToOpenAIChat(request, originModel);
    const model = typeof conversion.request.model === 'string' ? conversion.request.model : '';
    if (model === '') throw internalError();
    const upstream = await this.openAI.forward(
      channel,
      model,
      conversion.request,
      signal,
      'chat/completions',
      estimatedPromptTokens,
      request.stream === true,
      undefined,
      originModel,
      context?.requestUrl,
      undefined,
      context,
    );

    if (upstream.stream !== null) {
      const observer = new ConvertedClaudeStreamObserver(
        model,
        estimatedPromptTokens,
        conversion.inferredToolCounts,
      );
      return convertedStreamResult(
        upstream,
        observer,
        request.stream === true && !upstream.headers['content-type']?.toLowerCase().includes('text/event-stream'),
      );
    }
    if (upstream.body === null) throw internalError();

    let payload: unknown;
    try {
      payload = unmarshal(upstream.body.toString('utf8'));
    } catch {
      throw internalError();
    }
    if (!isRecord(payload)) throw internalError();
    const rawUsage = upstream.getRawUsage?.() ?? upstream.getUsage();
    const clamps: QuotaClamp[] = [];
    const checkedWire = sanitizeOpenAIUsageWire(rawUsage, 'OpenAIUsage', clamps);
    const checkedUsage = usageFromJson(checkedWire);
    applyNonStreamFallback(checkedUsage, model, estimatedPromptTokens, chatResponseText(payload));
    const response = openAIResponseToClaude(payload, checkedUsage);
    let body: Buffer;
    try {
      body = Buffer.from(marshal(response));
    } catch {
      throw internalError();
    }
    return {
      status: upstream.status,
      headers: jsonHeaders(upstream.headers),
      body,
      stream: null,
      getUsage: () => checkedUsage,
      getResponseText: () => chatResponseText(payload),
      getOutcome: () => upstream.getOutcome(),
      getStreamFinished: () => true,
      businessRejection: () => upstream.businessRejection?.() === true,
      getUsageClamp: () => clamps[0] ?? null,
      getToolCounts: () => convertedToolCounts(payload, conversion.inferredToolCounts),
      finalizeUsage: () => checkedUsage,
      upstreamRequestId: upstream.upstreamRequestId,
    };
  }
}

function convertedStreamResult(
  upstream: UpstreamTransportResult,
  observer: ConvertedClaudeStreamObserver,
  invalidStreamResponse: boolean,
): ClaudeUpstreamResult {
  return {
    status: upstream.status,
    headers: streamHeaders(upstream.headers),
    body: null,
    stream: streamClaudeResponse(upstream.stream!, observer, invalidStreamResponse, () => upstream.getOutcome()),
    getUsage: () => observer.getUsage(),
    getResponseText: () => observer.getResponseText(),
    getOutcome: () => mergeConvertedOutcome(upstream.getOutcome(), observer.getOutcome(), observer.getStreamFinished()),
    getStreamFinished: () => observer.getStreamFinished(),
    businessRejection: () => upstream.businessRejection?.() === true,
    getUsageClamp: () => observer.getUsageClamp(),
    getToolCounts: () => observer.getToolCounts(),
    finalizeUsage: (model, estimatedPromptTokens) => observer.finalizeUsage(model, estimatedPromptTokens),
    upstreamRequestId: upstream.upstreamRequestId,
  };
}

async function* streamClaudeResponse(
  upstream: AsyncIterable<Uint8Array>,
  observer: ConvertedClaudeStreamObserver,
  invalidStreamResponse: boolean,
  upstreamOutcome: () => UpstreamOutcome,
): AsyncGenerator<Uint8Array> {
  const decoder = new TextDecoder();
  let pending = '';
  try {
    if (invalidStreamResponse) {
      try {
        for await (const _chunk of upstream) break;
      } catch {}
      yield Buffer.from(observer.reject('Invalid upstream stream response'));
      return;
    }
    for await (const chunk of upstream) {
      pending += decoder.decode(chunk, { stream: true });
      let boundary = SSE_EVENT_BOUNDARY.exec(pending);
      while (boundary !== null) {
        const event = pending.slice(0, boundary.index);
        pending = pending.slice(boundary.index + boundary[0].length);
        const output = observer.consume(event);
        const outcome = upstreamOutcome();
        if (outcome.failed || outcome.response === 'failed') {
          if (!observer.getOutcome().failed) yield Buffer.from(observer.reject('Upstream response failed'));
          return;
        }
        if (output !== null) yield Buffer.from(output);
        if (observer.getOutcome().failed || observer.getStreamFinished()) return;
        boundary = SSE_EVENT_BOUNDARY.exec(pending);
      }
    }
    pending += decoder.decode();
    if (pending !== '') {
      const output = observer.consume(pending);
      const outcome = upstreamOutcome();
      if (outcome.failed || outcome.response === 'failed') {
        if (!observer.getOutcome().failed) yield Buffer.from(observer.reject('Upstream response failed'));
        return;
      }
      if (output !== null) yield Buffer.from(output);
    }
    const outcome = upstreamOutcome();
    if (outcome.failed || outcome.response === 'failed') {
      if (!observer.getOutcome().failed) yield Buffer.from(observer.reject('Upstream response failed'));
      return;
    }
    if (!observer.getOutcome().failed && !observer.getStreamFinished()) {
      const output = observer.finishEof();
      if (output !== null) yield Buffer.from(output);
    }
  } catch (error) {
    if (observer.getOutcome().failed) return;
    throw error;
  }
}

function mergeConvertedOutcome(
  upstream: UpstreamOutcome,
  converted: { started: boolean; failed: boolean },
  finished: boolean,
): UpstreamOutcome {
  if (upstream.failed || upstream.response === 'failed') return { ...upstream, failed: true };
  if (converted.failed) {
    return {
      ...upstream,
      failed: true,
      response: 'failed',
      hasErrors: true,
      errorType: upstream.errorType || 'api_error',
      errorStatus: upstream.errorStatus ?? 500,
    };
  }
  return {
    ...upstream,
    failed: false,
    response: upstream.response ?? (finished ? 'completed' : 'unknown'),
    endReason: upstream.endReason || (finished ? 'eof' : ''),
    hasErrors: upstream.hasErrors === true,
    expectsTerminal: true,
  };
}

class ConvertedClaudeStreamObserver {
  private readonly converter: ClaudeStreamConverter;
  private readonly clamps: QuotaClamp[] = [];
  private readonly responseParts: string[] = [];
  private lastUsage: Usage | null = null;
  private previousUsage: Usage | null = null;
  private maxToolCallsPerChunk = 0;
  private usage = emptyUsage();
  private started = false;
  private failed = false;
  private finished = false;

  constructor(
    private model: string,
    private estimatedPromptTokens: number,
    private readonly inferredToolCounts: ReadonlyMap<string, number>,
  ) {
    this.converter = new ClaudeStreamConverter(estimatedPromptTokens);
  }

  consume(event: string): string | null {
    if (this.finished || this.failed) return null;
    const data = eventData(event);
    if (data === null || data === '') return null;
    this.started = true;
    if (data === '[DONE]') return this.finishTerminal();

    let payload: unknown;
    try {
      payload = unmarshal(data);
    } catch {
      return this.fail('Invalid upstream stream event');
    }
    if (!isRecord(payload)) return this.fail('Invalid upstream stream event');
    if (isRecord(payload.error)) return this.fail('Upstream response failed');

    this.previousUsage = this.lastUsage;
    this.lastUsage = null;
    const sanitized = { ...payload };
    if (isRecord(payload.usage)) {
      const usageWire = sanitizeOpenAIUsageWire(payload.usage, 'OpenAIUsage', this.clamps);
      sanitized.usage = usageWire;
      this.lastUsage = usageFromJson(usageWire);
    }
    this.captureFallbackText(payload);
    const output = this.converter.write(sanitized);
    if (output.some((event) => event.type === 'message_stop')) this.finished = true;
    return formatClaudeEvents(output);
  }

  finishEof(): string | null {
    return this.finishTerminal();
  }

  reject(message: string): string {
    return this.fail(message);
  }

  finalizeUsage(model: string, estimatedPromptTokens: number): Usage {
    this.model = model;
    this.estimatedPromptTokens = estimatedPromptTokens;
    const last = this.lastUsage;
    if (last !== null && (last.promptTokens !== 0 || last.completionTokens !== 0)) {
      this.usage = last;
      return this.usage;
    }
    const previous = this.previousUsage;
    if (previous !== null && previous.promptTokens > 0 &&
      (previous.completionTokens > 0 || previous.totalTokens > 0)) {
      this.usage = previous;
      return this.usage;
    }
    this.usage = emptyUsage();
    this.usage.promptTokens = estimatedPromptTokens;
    this.usage.completionTokens = Math.min(
      MAX_QUOTA,
      count(model, this.getResponseText()) + this.maxToolCallsPerChunk * 7,
    );
    this.usage.totalTokens = this.usage.promptTokens + this.usage.completionTokens;
    return this.usage;
  }

  getUsage(): Usage {
    return this.usage;
  }

  getResponseText(): string {
    return this.responseParts.join('');
  }

  getOutcome(): { started: boolean; failed: boolean } {
    return { started: this.started, failed: this.failed };
  }

  getStreamFinished(): boolean {
    return this.finished;
  }

  getUsageClamp(): QuotaClamp | null {
    return this.clamps[0] ?? null;
  }

  getToolCounts(): ReadonlyMap<string, number> {
    const counts = new Map(this.converter.getToolCounts());
    for (const [name, count] of this.inferredToolCounts) counts.set(name, count);
    return counts;
  }

  private finishTerminal(): string | null {
    if (this.failed || this.finished) return null;
    const usage = this.finalizeUsage(this.model, this.estimatedPromptTokens);
    const output = this.converter.write({ choices: [], usage: marshalUsage(usage) });
    if (!output.some((event) => event.type === 'message_stop')) {
      output.push(...this.converter.finish());
    }
    this.finished = true;
    return formatClaudeEvents(output);
  }

  private fail(message: string): string {
    this.failed = true;
    return formatClaudeEvents([{
      type: 'error',
      error: { type: 'api_error', message },
    }])!;
  }

  private captureFallbackText(payload: Record<string, unknown>): void {
    for (const choice of Array.isArray(payload.choices) ? payload.choices : []) {
      if (!isRecord(choice) || !isRecord(choice.delta)) continue;
      const delta = choice.delta;
      if (typeof delta.content === 'string') this.responseParts.push(delta.content);
      const reasoning = typeof delta.reasoning_content === 'string'
        ? delta.reasoning_content
        : typeof delta.reasoning === 'string' ? delta.reasoning : '';
      if (reasoning !== '') this.responseParts.push(reasoning);
      const tools = Array.isArray(delta.tool_calls) ? delta.tool_calls : [];
      this.maxToolCallsPerChunk = Math.max(this.maxToolCallsPerChunk, tools.length);
      for (const rawTool of tools) {
        if (!isRecord(rawTool) || !isRecord(rawTool.function)) continue;
        if (typeof rawTool.function.name === 'string') this.responseParts.push(rawTool.function.name);
        if (typeof rawTool.function.arguments === 'string') this.responseParts.push(rawTool.function.arguments);
      }
    }
  }
}

function applyNonStreamFallback(
  usage: Usage,
  model: string,
  estimatedPromptTokens: number,
  responseText: string,
): void {
  if (usage.promptTokens !== 0) return;
  usage.promptTokens = estimatedPromptTokens;
  if (usage.completionTokens === 0) usage.completionTokens = Math.min(MAX_QUOTA, count(model, responseText));
  usage.totalTokens = usage.promptTokens + usage.completionTokens;
}

function convertedToolCounts(
  payload: Record<string, unknown>,
  inferredToolCounts: ReadonlyMap<string, number>,
): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  for (const choice of Array.isArray(payload.choices) ? payload.choices : []) {
    if (!isRecord(choice) || !isRecord(choice.message)) continue;
    for (const rawTool of Array.isArray(choice.message.tool_calls) ? choice.message.tool_calls : []) {
      if (!isRecord(rawTool) || !isRecord(rawTool.function)) continue;
      const name = typeof rawTool.function.name === 'string' ? rawTool.function.name : '';
      if (name !== '') counts.set(name, (counts.get(name) ?? 0) + 1);
    }
  }
  for (const [name, count] of inferredToolCounts) counts.set(name, count);
  return counts;
}

function chatResponseText(payload: Record<string, unknown>): string {
  const parts: string[] = [];
  for (const choice of Array.isArray(payload.choices) ? payload.choices : []) {
    if (!isRecord(choice) || !isRecord(choice.message)) continue;
    if (typeof choice.message.content === 'string') parts.push(choice.message.content);
    if (typeof choice.message.reasoning_content === 'string') parts.push(choice.message.reasoning_content);
    else if (typeof choice.message.reasoning === 'string') parts.push(choice.message.reasoning);
  }
  return parts.join('');
}

function sanitizeOpenAIUsageWire(
  value: unknown,
  prefix: string,
  clamps: QuotaClamp[],
): Record<string, unknown> {
  if (!isRecord(value)) return {};
  const usage = sanitizeTokenFields(value, OPENAI_USAGE_TOKEN_FIELDS, prefix, clamps);
  for (const field of ['prompt_tokens_details', 'input_tokens_details']) {
    if (!isRecord(value[field])) continue;
    const details = sanitizeTokenFields(value[field], INPUT_USAGE_DETAIL_FIELDS, `${prefix}.${field}`, clamps);
    if (isRecord(value[field].cached_tokens_details)) {
      details.cached_tokens_details = sanitizeTokenFields(
        value[field].cached_tokens_details,
        ['text_tokens', 'image_tokens', 'audio_tokens'],
        `${prefix}.${field}.cached_tokens_details`,
        clamps,
      );
    }
    if (isRecord(value[field].cache_write_tokens_details)) {
      details.cache_write_tokens_details = sanitizeTokenFields(
        value[field].cache_write_tokens_details,
        ['ttl_30m_tokens', 'ttl_12h_tokens'],
        `${prefix}.${field}.cache_write_tokens_details`,
        clamps,
      );
    }
    usage[field] = details;
  }
  for (const field of ['completion_tokens_details', 'output_tokens_details']) {
    if (isRecord(value[field])) {
      usage[field] = sanitizeTokenFields(value[field], OUTPUT_USAGE_DETAIL_FIELDS, `${prefix}.${field}`, clamps);
    }
  }
  if (isRecord(value.billing_usage)) usage.billing_usage = sanitizeBillingUsageWire(value.billing_usage, `${prefix}.billing_usage`, clamps);
  return usage;
}

function sanitizeBillingUsageWire(
  value: Record<string, unknown>,
  prefix: string,
  clamps: QuotaClamp[],
): Record<string, unknown> {
  const usage = { ...value };
  if (isRecord(value.openai_usage)) usage.openai_usage = sanitizeOpenAIUsageWire(value.openai_usage, `${prefix}.openai_usage`, clamps);
  if (isRecord(value.claude_usage)) usage.claude_usage = sanitizeClaudeUsageWire(value.claude_usage, `${prefix}.claude_usage`, clamps);
  if (isRecord(value.gemini_usage_metadata)) {
    const metadata = sanitizeTokenFields(value.gemini_usage_metadata, GEMINI_USAGE_TOKEN_FIELDS, `${prefix}.gemini_usage_metadata`, clamps);
    for (const field of ['promptTokensDetails', 'toolUsePromptTokensDetails', 'candidatesTokensDetails']) {
      if (!Array.isArray(value.gemini_usage_metadata[field])) continue;
      metadata[field] = value.gemini_usage_metadata[field].map((item) => isRecord(item)
        ? sanitizeTokenFields(item, ['tokenCount'], `${prefix}.gemini_usage_metadata.${field}`, clamps)
        : item);
    }
    if (isRecord(value.gemini_usage_metadata.billing_usage)) {
      metadata.billing_usage = sanitizeBillingUsageWire(value.gemini_usage_metadata.billing_usage, `${prefix}.gemini_usage_metadata.billing_usage`, clamps);
    }
    usage.gemini_usage_metadata = metadata;
  }
  return usage;
}

function sanitizeClaudeUsageWire(
  value: Record<string, unknown>,
  prefix: string,
  clamps: QuotaClamp[],
): Record<string, unknown> {
  const usage = sanitizeTokenFields(value, CLAUDE_USAGE_TOKEN_FIELDS, prefix, clamps);
  if (isRecord(value.cache_creation)) {
    usage.cache_creation = sanitizeTokenFields(
      value.cache_creation,
      ['ephemeral_5m_input_tokens', 'ephemeral_1h_input_tokens'],
      `${prefix}.cache_creation`,
      clamps,
    );
  }
  if (isRecord(value.server_tool_use)) {
    usage.server_tool_use = sanitizeTokenFields(
      value.server_tool_use,
      ['web_search_requests', 'web_fetch_requests', 'code_execution_requests', 'tool_search_requests'],
      `${prefix}.server_tool_use`,
      clamps,
    );
  }
  if (isRecord(value.billing_usage)) usage.billing_usage = sanitizeBillingUsageWire(value.billing_usage, `${prefix}.billing_usage`, clamps);
  return usage;
}

function sanitizeTokenFields(
  value: Record<string, unknown>,
  fields: readonly string[],
  prefix: string,
  clamps: QuotaClamp[],
): Record<string, unknown> {
  const result = { ...value };
  for (const field of fields) {
    const raw = value[field];
    if (typeof raw !== 'number') continue;
    const [tokenCount, clamp] = quotaFromFloatChecked(raw);
    if (clamp !== null) clamps.push({ ...clamp, op: `${prefix}.${field}` });
    result[field] = tokenCount;
  }
  return result;
}

function formatClaudeEvents(events: Record<string, unknown>[]): string | null {
  if (events.length === 0) return null;
  return events.map((event) => `event: ${String(event.type)}\ndata: ${marshal(event)}\n\n`).join('');
}

function eventData(event: string): string | null {
  const data: string[] = [];
  for (const line of event.split(/\r\n|\r|\n/)) {
    if (line === '' || line.startsWith(':')) continue;
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    if (field !== 'data') continue;
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    data.push(value);
  }
  return data.length === 0 ? null : data.join('\n');
}

function jsonHeaders(headers: Record<string, string>): Record<string, string> {
  const result: Record<string, string> = { ...headers, 'content-type': 'application/json' };
  delete result['content-length'];
  delete result['content-encoding'];
  delete result['transfer-encoding'];
  return result;
}

function streamHeaders(headers: Record<string, string>): Record<string, string> {
  const result: Record<string, string> = { ...headers, 'content-type': 'text/event-stream' };
  delete result['content-length'];
  delete result['content-encoding'];
  delete result['transfer-encoding'];
  return result;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
