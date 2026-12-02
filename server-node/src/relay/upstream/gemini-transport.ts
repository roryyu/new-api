import { Injectable, Optional } from '@nestjs/common';

import type { Channel } from '../../../generated/sqlite';
import { marshal, unmarshal } from '../../common/json';
import { isAdvancedCustomChannel } from '../../common/constants';
import { quotaFromFloatChecked, type QuotaClamp } from '../../common/quota-math';
import { sysError } from '../../common/sys-log';
import type { GeminiSettings } from '../../setting/gemini-settings';
import { geminiVersion } from '../../setting/gemini-settings';
import { isBuiltInToolPriceKey } from '../../setting/tool-price-setting';
import {
  cloneBillingUsage,
  cloneBillingUsageWithEstimatedCompletion,
  emptyUsage,
  newEstimatedGeminiChatBillingUsage,
  newGeminiChatBillingUsage,
  type BillingUsage,
} from '../../relaykit/dto/billing-usage';
import {
  geminiChatResponseFrom,
  geminiChatResponseGetUsageMetadata,
  geminiEmbeddingUsageToGeminiUsageMetadata,
  hasGeminiUsageMetadataTokens,
  type GeminiChatResponse,
  type GeminiPromptTokensDetails,
  type GeminiUsageMetadata,
} from '../../relaykit/dto/gemini';
import { mergeGeminiUsageMetadataNonZero, normalizeGeminiModality } from '../../relaykit/dto/usage-merge';
import type { AdvancedCustomRoute } from '../../relaykit/dto/channel-settings';
import { jsonText } from '../../relaykit/kit/json';
import type { Usage } from '../../relaykit/dto/openai-response';
import { count } from '../../tokenkit/tokenizer';
import { internalError, invalidRequest, paramOverrideError, upstreamError } from '../errors';
import {
  applyRelayParamOverride,
  validateOutboundBillingFields,
  type ParamOverrideRequestContext,
} from '../param-override-runtime';
import type { GeminiRequestKind } from '../../service/gemini-request';
import {
  applyAdvancedCustomRouteAuth,
  resolveAdvancedCustomRoute,
  resolveRawTarget,
} from './advanced-custom-route';
import {
  addPluginTools,
  pluginToolCounts,
  providerPluginRelayRoute,
  sendProviderPluginRelay,
} from './provider-plugin-relay-bridge';
import type { ProviderPluginManagementService } from '../../service/provider-plugin-management';
import { applyHeaderOverrideValues, applyHeaderOverrides } from './header-overrides';
import type { UpstreamOutcome } from './openai-transport';
import {
  runRequestPluginEgress,
  runRequestPluginOutbound,
  type RequestPluginTransportState,
} from '../../service/request-plugin-relay';

const REQUEST_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_ERROR_BODY_BYTES = 64 * 1024;
const SSE_EVENT_BOUNDARY = /\r?\n\r?\n|\r\r/;
const GOOGLE_SEARCH = 'google_search';
const GOOGLE_SEARCH_GROUNDED_PROMPT = 'google_search_grounded_prompt';
const RESERVED_FUNCTION_NAMES = new Set(['web_fetch', 'code_execution', 'tool_search']);
const BUSINESS_FINISH_REASONS = new Set([
  'SAFETY',
  'RECITATION',
  'BLOCKLIST',
  'PROHIBITED_CONTENT',
  'SPII',
  'IMAGE_SAFETY',
  'IMAGE_PROHIBITED_CONTENT',
  'IMAGE_RECITATION',
]);

export interface GeminiUpstreamOptions extends ParamOverrideRequestContext {
  kind: GeminiRequestKind;
  model: string;
  stream: boolean;
  path: string;
  settings: GeminiSettings;
  clientHeaders: Record<string, string>;
  originModel: string;
  rawBody?: string;
  passThroughBody?: boolean;
  onUpstreamOrigin?: (origin: string) => void;
  onFirstResponse?: () => void;
  requestPlugins?: RequestPluginTransportState;
  /** Where the tool calls counted by a provider plugin accumulate. */
  pluginTools?: Map<string, number>;
  /** The channel key line index a provider-plugin credential is stored under. */
  pluginKeyIndex?: number;
}

export interface GeminiUpstreamResult {
  status: number;
  headers: Record<string, string>;
  body: Buffer | null;
  stream: AsyncIterable<Uint8Array> | null;
  upstreamRequestId: string;
  upstreamModel(): string;
  businessRejection(): boolean;
  rejectReason(): string;
  getToolCounts(): ReadonlyMap<string, number>;
  getOutcome(): UpstreamOutcome;
  getStreamFinished(): boolean;
  getUsageClamp(): QuotaClamp | null;
  finalizeUsage(model: string, estimatedPromptTokens: number): Usage;
}

@Injectable()
export class GeminiUpstreamService {
  constructor(@Optional() private readonly providerPlugins?: ProviderPluginManagementService) {}

  async forward(
    channel: Pick<Channel, 'base_url' | 'key' | 'header_override' | 'param_override'> &
      Partial<Pick<Channel, 'type' | 'settings' | 'setting' | 'other' | 'id' | 'channel_info'>>,
    request: Record<string, unknown>,
    signal: AbortSignal,
    options: GeminiUpstreamOptions,
  ): Promise<GeminiUpstreamResult> {
    const pluginTools = options.pluginTools ?? new Map<string, number>();
    const result = await this.forwardUpstream(channel, request, signal, { ...options, pluginTools });
    if (pluginTools.size === 0) return result;
    return { ...result, getToolCounts: () => pluginToolCounts(pluginTools, () => result.getToolCounts()) };
  }

  private async forwardUpstream(
    channel: Pick<Channel, 'base_url' | 'key' | 'header_override' | 'param_override'> &
      Partial<Pick<Channel, 'type' | 'settings' | 'setting' | 'other' | 'id' | 'channel_info'>>,
    request: Record<string, unknown>,
    signal: AbortSignal,
    options: GeminiUpstreamOptions,
  ): Promise<GeminiUpstreamResult> {
    const pluginRoute = providerPluginRelayRoute(this.providerPlugins, channel, options.path, options.originModel);
    const advancedRoute = pluginRoute?.route ?? (isAdvancedCustomChannel(channel.type ?? -1)
      ? resolveAdvancedCustomRoute(channel, options.path, options.originModel)
      : null);
    if (advancedRoute !== null && !advancedRoute.isNative() &&
      !(options.passThroughBody === true && options.rawBody !== undefined)) {
      throw invalidRequest(`advanced custom converter ${advancedRoute.converter} is not implemented`);
    }
    let url = upstreamUrl(channel, options, advancedRoute);
    const headers = requestHeaders(channel, options, advancedRoute !== null);
    const secrets = [channel.key ?? '', headers.get('authorization') ?? '', headers.get('x-goog-api-key') ?? ''];
    if (advancedRoute !== null) {
      const auth = applyAdvancedCustomRouteAuth(channel, advancedRoute, url, headers);
      url = auth.url;
      secrets.push(...auth.secrets);
    }
    const passthroughBody = options.passThroughBody === true && options.rawBody !== undefined;
    let outbound = request;
    let runtimeHeaders: Record<string, unknown> | undefined;
    if (!passthroughBody) {
      if (options.requestPlugins !== undefined) {
        outbound = await runRequestPluginOutbound(options.requestPlugins, headers, outbound, 'gemini', signal);
      }
      try {
        const overridden = applyRelayParamOverride(outbound, {
          ...options,
          requestUrl: options.requestUrl ?? options.path,
          upstreamModel: options.model,
          paramOverride: options.paramOverride ?? channel.param_override,
          headerOverride: options.headerOverride ?? channel.header_override,
        });
        if (overridden !== undefined) {
          outbound = overridden.body;
          runtimeHeaders = overridden.headerOverride;
          validateOutboundBillingFields(outbound);
        }
      } catch (error) {
        throw paramOverrideError(error);
      }
    } else if (options.requestPlugins !== undefined) {
      await runRequestPluginOutbound(options.requestPlugins, headers, outbound, 'gemini', signal, options.rawBody);
    }
    if (runtimeHeaders === undefined) applyHeaderOverrides(headers, channel, options.clientHeaders);
    else applyHeaderOverrideValues(headers, runtimeHeaders, channel.key, options.clientHeaders);
    for (const [name, value] of headers) {
      if (name !== 'accept' && name !== 'content-type') secrets.push(value);
    }
    let body: string;
    try {
      body = passthroughBody ? options.rawBody ?? marshal(outbound) : marshal(outbound);
    } catch {
      throw internalError();
    }
    if (options.requestPlugins !== undefined) {
      await runRequestPluginEgress(options.requestPlugins, headers, outbound, signal, passthroughBody ? body : undefined);
    }

    options.onUpstreamOrigin?.(new URL(url).origin);
    const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]);
    let response: Response;
    try {
      response = (await sendProviderPluginRelay(this.providerPlugins, channel, pluginRoute, {
        url,
        method: 'POST',
        headers,
        body,
        model: options.model,
        path: options.path,
        stream: options.stream,
        authHeaderName: advancedRoute?.auth?.name,
        keyLine: channel.key ?? undefined,
        keyIndex: options.pluginKeyIndex,
        signal: requestSignal,
        onTools: (tools) => options.pluginTools !== undefined && addPluginTools(options.pluginTools, tools),
      })) ?? await fetch(url, { method: 'POST', headers, body, signal: requestSignal });
    } catch {
      throw upstreamError(500, 'upstream error: do request failed', 'do_request_failed');
    }

    const responseHeaders: Record<string, string> = {};
    response.headers.forEach((value, name) => {
      responseHeaders[name] = value;
    });
    const upstreamRequestId = response.headers.get('x-request-id') ?? response.headers.get('request-id') ?? '';
    if (!response.ok) {
      const errorBody = await readErrorBody(response.body);
      const error = upstreamErrorMessage(errorBody, response.status, secrets.filter((secret) => secret !== ''));
      throw upstreamError(response.status, error, response.status >= 500 ? 'upstream_error' : 'upstream_rejected');
    }

    const streaming = options.stream || responseHeaders['content-type']?.toLowerCase().includes('text/event-stream') === true;
    if (streaming) {
      if (response.body === null) throw upstreamError(502, 'Upstream response body is missing', 'bad_response_body');
      const observer = new GeminiObserver(options.kind, false);
      return {
        status: response.status,
        headers: responseHeaders,
        body: null,
        stream: this.streamResponse(response.body, requestSignal, observer, options.onFirstResponse),
        upstreamRequestId,
        upstreamModel: () => observer.upstreamModel,
        businessRejection: () => observer.businessRejection,
        rejectReason: () => observer.rejectReason,
        getToolCounts: () => observer.getToolCounts(),
        getOutcome: () => observer.getOutcome(),
        getStreamFinished: () => observer.streamFinished,
        getUsageClamp: () => observer.getUsageClamp(),
        finalizeUsage: (model, estimatedPromptTokens) => observer.finalizeUsage(model, estimatedPromptTokens),
      };
    }

    let responseBody: Buffer;
    try {
      responseBody = Buffer.from(await response.arrayBuffer());
    } catch {
      throw upstreamError(500, 'Upstream request failed', 'read_response_body_failed');
    }
    let payload: unknown;
    try {
      payload = unmarshal(responseBody.toString('utf8'));
    } catch {
      throw upstreamError(502, 'Invalid upstream JSON response', 'bad_response_body');
    }
    const observer = new GeminiObserver(options.kind, true);
    observer.observeNonStream(payload);
    if (observer.getOutcome().failed) throw upstreamError(502, 'Invalid upstream JSON response', 'bad_response_body');
    return {
      status: response.status,
      headers: responseHeaders,
      body: responseBody,
      stream: null,
      upstreamRequestId,
      upstreamModel: () => observer.upstreamModel,
      businessRejection: () => observer.businessRejection,
      rejectReason: () => observer.rejectReason,
      getToolCounts: () => observer.getToolCounts(),
      getOutcome: () => observer.getOutcome(),
      getStreamFinished: () => observer.streamFinished,
      getUsageClamp: () => observer.getUsageClamp(),
      finalizeUsage: (model, estimatedPromptTokens) => observer.finalizeUsage(model, estimatedPromptTokens),
    };
  }

  private async *streamResponse(
    body: ReadableStream<Uint8Array>,
    signal: AbortSignal,
    observer: GeminiObserver,
    onFirstResponse?: () => void,
  ): AsyncGenerator<Uint8Array> {
    let firstResponse = false;
    const markFirstResponse = (event: string): void => {
      if (firstResponse) return;
      const data: string[] = [];
      for (const line of event.split(/\r\n|\r|\n/)) {
        if (!line.startsWith('data:')) continue;
        const value = line.slice(5);
        data.push(value.startsWith(' ') ? value.slice(1) : value);
      }
      const text = data.join('\n').trim();
      if (text === '' || text === '[DONE]') return;
      firstResponse = true;
      onFirstResponse?.();
    };
    const reader = body.getReader();
    const decoder = new TextDecoder();
    const cancelReader = (): void => {
      void reader.cancel().catch(() => {});
    };
    signal.addEventListener('abort', cancelReader, { once: true });
    let pending = '';
    try {
      while (true) {
        signal.throwIfAborted();
        let result: Awaited<ReturnType<ReturnType<ReadableStream<Uint8Array>['getReader']>['read']>>;
        try {
          result = await reader.read();
        } catch (error) {
          if (signal.aborted) throw signal.reason;
          observer.markEndError('scanner_error', error);
          observer.fail();
          sysError(`Gemini upstream stream failed: ${errorMessage(error)}`);
          return;
        }
        signal.throwIfAborted();
        if (result.done) break;

        pending += decoder.decode(result.value, { stream: true });
        let boundary = SSE_EVENT_BOUNDARY.exec(pending);
        while (boundary !== null) {
          const event = pending.slice(0, boundary.index);
          pending = pending.slice(boundary.index + boundary[0].length);
          markFirstResponse(event);
          const output = observer.consume(event);
          if (output !== null) yield Buffer.from(output);
          if (observer.getOutcome().failed) return;
          boundary = SSE_EVENT_BOUNDARY.exec(pending);
        }
      }
      pending += decoder.decode();
      if (pending !== '') {
        markFirstResponse(pending);
        const output = observer.consume(pending);
        if (output !== null) yield Buffer.from(output);
      }
      observer.finishEof();
    } catch (error) {
      observer.markEndError(signal.aborted
        ? signal.reason instanceof Error && signal.reason.name === 'TimeoutError' ? 'timeout' : 'client_gone'
        : 'scanner_error', error);
      throw error;
    } finally {
      signal.removeEventListener('abort', cancelReader);
      try {
        await reader.cancel();
      } catch {}
      reader.releaseLock();
    }
  }
}

export class GeminiObserver {
  private usageMetadata: GeminiUsageMetadata | null = null;
  private usage: Usage = emptyUsage();
  private readonly textParts: string[] = [];
  private readonly clamps: QuotaClamp[] = [];
  private readonly toolCounts = new Map<string, number>();
  private readonly searchQueries = new Set<string>();
  private imageCount = 0;
  private receivedFrames = 0;
  private started = false;
  private failed = false;
  private responseState: UpstreamOutcome['response'];
  private endReason: UpstreamOutcome['endReason'] = '';
  private endError: unknown;
  streamFinished = false;
  businessRejection = false;
  rejectReason = '';
  upstreamModel = '';

  constructor(private readonly kind: GeminiRequestKind, private readonly nonStream = false) {}

  consume(event: string): string | null {
    const data = eventData(event);
    if (data === null || data === '') return null;
    this.started = true;
    this.receivedFrames += 1;
    let payload: unknown;
    try {
      payload = unmarshal(data);
    } catch {
      this.fail();
      return null;
    }
    if (!isRecord(payload)) {
      this.fail();
      return null;
    }
    this.observe(payload, geminiChatResponseFrom(payload));
    return `data: ${data}\n\n`;
  }

  observeNonStream(payload: unknown): void {
    this.started = true;
    this.receivedFrames = 1;
    if (!isRecord(payload)) {
      this.fail();
      return;
    }
    if (this.kind === 'embedding' || this.kind === 'batch_embedding') {
      const metadata = embeddingUsageMetadata(asRecord(payload.usageMetadata));
      if (metadata !== null) this.usageMetadata = metadata;
      return;
    }
    this.observe(payload, geminiChatResponseFrom(payload));
    this.streamFinished = true;
  }

  private observe(payload: Record<string, unknown>, response: GeminiChatResponse): void {
    const responseModel = payload.modelVersion;
    if (typeof responseModel === 'string' && responseModel !== '') this.upstreamModel = responseModel;

    if (response.candidates.length === 0 && response.promptFeedback?.blockReason !== undefined) {
      this.businessRejection = true;
      this.rejectReason = `gemini_block_reason=${response.promptFeedback.blockReason}`;
    }
    for (const candidate of response.candidates) {
      const reason = candidate.finishReason;
      if (reason === undefined || reason === '' || reason === 'FINISH_REASON_UNSPECIFIED') continue;
      if (BUSINESS_FINISH_REASONS.has(reason)) this.businessRejection = true;
      if (this.responseState !== 'failed') this.responseState = 'completed';
      this.streamFinished = true;
    }

    this.observeTools(response);
    for (const candidate of response.candidates) {
      for (const part of candidate.content.parts ?? []) {
        if (part.text !== undefined && part.text !== '') this.textParts.push(part.text);
        if (part.functionCall !== undefined) {
          this.textParts.push(part.functionCall.functionName, jsonText(part.functionCall.arguments));
        }
        if (part.inlineData !== undefined && part.inlineData.mimeType !== '') this.imageCount += 1;
      }
    }

    const metadata = geminiChatResponseGetUsageMetadata(response);
    if (hasGeminiUsageMetadataTokens(metadata)) {
      const sanitized = this.sanitizeMetadata(metadata!);
      this.usageMetadata = mergeGeminiUsageMetadataNonZero(this.usageMetadata, sanitized);
      this.usage = usageFromMetadata(this.usageMetadata, 0);
    }
  }

  private observeTools(response: GeminiChatResponse): void {
    for (const candidate of response.candidates) {
      const grounding = candidate.groundingMetadata;
      for (const query of [...(grounding?.webSearchQueries ?? []), ...(grounding?.imageSearchQueries ?? [])]) {
        const normalized = query.trim();
        if (normalized !== '') this.searchQueries.add(normalized);
      }
      if (this.searchQueries.size > 0) {
        this.toolCounts.set(GOOGLE_SEARCH, this.searchQueries.size);
        this.toolCounts.set(GOOGLE_SEARCH_GROUNDED_PROMPT, 1);
      }
      for (const part of candidate.content.parts ?? []) {
        const call = part.functionCall;
        if (call === undefined || call.willContinue === true || call.functionName === '') continue;
        if (RESERVED_FUNCTION_NAMES.has(call.functionName) || isBuiltInToolPriceKey(call.functionName)) continue;
        this.toolCounts.set(call.functionName, (this.toolCounts.get(call.functionName) ?? 0) + 1);
      }
    }
  }

  finalizeUsage(model: string, estimatedPromptTokens: number): Usage {
    if (this.kind === 'embedding' || this.kind === 'batch_embedding') {
      if (hasGeminiUsageMetadataTokens(this.usageMetadata)) {
        return usageFromMetadata(this.usageMetadata, estimatedPromptTokens);
      }
      return estimatedUsage(estimatedPromptTokens);
    }

    const responseText = this.getResponseText();
    if (hasGeminiUsageMetadataTokens(this.usageMetadata)) {
      const usage = usageFromMetadata(this.usageMetadata, estimatedPromptTokens);
      patchZeroCompletion(usage, model, responseText, this.imageCount);
      return usage;
    }
    if (this.receivedFrames === 0) return emptyUsage();
    const usage = estimatedUsage(estimatedPromptTokens);
    usage.completionTokens = count(model, responseText);
    if (this.imageCount > 0 && usage.completionTokens === 0) usage.completionTokens = this.imageCount * 1400;
    usage.totalTokens = usage.promptTokens + usage.completionTokens;
    usage.billingUsage = newEstimatedGeminiChatBillingUsage(usage);
    return usage;
  }

  getResponseText(): string {
    const parts = [...this.textParts];
    return parts.join('');
  }

  getToolCounts(): ReadonlyMap<string, number> {
    return new Map(this.toolCounts);
  }

  getOutcome(): UpstreamOutcome {
    return {
      started: this.started,
      failed: this.failed,
      ...(this.responseState === undefined ? {} : { response: this.responseState }),
      endReason: this.endReason,
      ...(this.endError === undefined ? {} : { endError: this.endError }),
      hasErrors: this.failed,
      expectsTerminal: !this.nonStream,
      ...(this.failed ? { errorType: 'bad_response_body', errorStatus: 502 } : {}),
    };
  }

  isFinished(): boolean {
    return this.failed;
  }

  getUsageClamp(): QuotaClamp | null {
    return this.clamps[0] ?? null;
  }

  finishEof(): void {
    this.started = this.started || this.receivedFrames > 0;
    if (this.endReason === '') this.endReason = 'eof';
  }

  markEndError(reason: UpstreamOutcome['endReason'], error: unknown): void {
    if (this.endReason !== '') return;
    this.endReason = reason;
    this.endError = error;
  }

  fail(): void {
    this.failed = true;
    this.responseState = 'failed';
  }

  private sanitizeMetadata(metadata: GeminiUsageMetadata): GeminiUsageMetadata {
    const result: GeminiUsageMetadata = {
      promptTokenCount: this.tokenCount(metadata.promptTokenCount, 'promptTokenCount'),
      toolUsePromptTokenCount: this.tokenCount(metadata.toolUsePromptTokenCount, 'toolUsePromptTokenCount'),
      candidatesTokenCount: this.tokenCount(metadata.candidatesTokenCount, 'candidatesTokenCount'),
      totalTokenCount: this.tokenCount(metadata.totalTokenCount, 'totalTokenCount'),
      thoughtsTokenCount: this.tokenCount(metadata.thoughtsTokenCount, 'thoughtsTokenCount'),
      cachedContentTokenCount: this.tokenCount(metadata.cachedContentTokenCount, 'cachedContentTokenCount'),
      promptTokensDetails: this.sanitizeDetails(metadata.promptTokensDetails, 'promptTokensDetails'),
      toolUsePromptTokensDetails: this.sanitizeDetails(metadata.toolUsePromptTokensDetails, 'toolUsePromptTokensDetails'),
      candidatesTokensDetails: this.sanitizeDetails(metadata.candidatesTokensDetails, 'candidatesTokensDetails'),
      billingUsage: cloneBillingUsage(metadata.billingUsage) ?? undefined,
    };
    return result;
  }

  private sanitizeDetails(details: GeminiPromptTokensDetails[], field: string): GeminiPromptTokensDetails[] {
    return (details ?? []).map((detail) => ({
      modality: detail.modality,
      tokenCount: this.tokenCount(detail.tokenCount, `${field}.tokenCount`),
    }));
  }

  private tokenCount(value: number, field: string): number {
    if (!Number.isFinite(value)) return 0;
    if (value <= 0) {
      if (value < 0) this.clamps.push({ op: `GeminiUsageMetadata.${field}`, kind: 'underflow', original: value, clamped: 0 });
      return 0;
    }
    const [tokens, clamp] = quotaFromFloatChecked(value);
    if (clamp !== null) this.clamps.push({ ...clamp, op: `GeminiUsageMetadata.${field}` });
    return tokens;
  }
}

function upstreamUrl(
  channel: Pick<Channel, 'base_url'>,
  options: GeminiUpstreamOptions,
  advancedRoute: AdvancedCustomRoute | null,
): string {
  if (advancedRoute !== null) {
    return resolveRawTarget(
      channel.base_url,
      advancedRoute.upstream_path.trim().replaceAll('{model}', options.model),
    );
  }
  let url: URL;
  try {
    url = new URL(channel.base_url || '');
  } catch {
    throw invalidRequest('Invalid upstream base URL');
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username !== '' || url.password !== '') {
    throw invalidRequest('Invalid upstream base URL');
  }
  const basePath = url.pathname.replace(/\/+$/, '');
  const version = geminiVersion(options.settings, options.model);
  let action: string;
  if (options.kind === 'embedding') action = 'embedContent';
  else if (options.kind === 'batch_embedding') action = 'batchEmbedContents';
  else if (options.model.startsWith('imagen')) action = 'predict';
  else {
    const actionAt = options.path.indexOf(':');
    action = actionAt === -1 ? 'generateContent' : options.path.slice(actionAt + 1).split('?')[0];
  }
  url.pathname = `${basePath}/${version}/models/${options.model}:${action}`;
  if (options.stream && action === 'streamGenerateContent') url.searchParams.set('alt', 'sse');
  return url.toString();
}

function requestHeaders(
  channel: Pick<Channel, 'key' | 'header_override'>,
  options: GeminiUpstreamOptions,
  advancedCustom: boolean,
): Headers {
  let headers: Headers;
  try {
    headers = new Headers();
    const contentType = options.clientHeaders['content-type'];
    const accept = options.clientHeaders.accept;
    if (contentType !== undefined && contentType !== '') headers.set('Content-Type', contentType);
    if (accept !== undefined && accept !== '') headers.set('Accept', accept);
    else if (options.stream) headers.set('Accept', 'text/event-stream');
    if (advancedCustom) headers.set('Authorization', `Bearer ${channel.key ?? ''}`);
    else headers.set('x-goog-api-key', channel.key ?? '');
  } catch {
    throw internalError();
  }

  return headers;
}

function usageFromMetadata(metadata: GeminiUsageMetadata | null, fallbackPromptTokens: number): Usage {
  if (metadata === null) return estimatedUsage(fallbackPromptTokens);
  let promptTokens = metadata.promptTokenCount + metadata.toolUsePromptTokenCount;
  if (promptTokens <= 0 && fallbackPromptTokens > 0) promptTokens = fallbackPromptTokens;
  const usage = emptyUsage();
  usage.promptTokens = promptTokens;
  usage.completionTokens = metadata.candidatesTokenCount + metadata.thoughtsTokenCount;
  usage.totalTokens = metadata.totalTokenCount;
  usage.promptTokensDetails.cachedTokens = metadata.cachedContentTokenCount;
  usage.completionTokenDetails.reasoningTokens = metadata.thoughtsTokenCount;
  usage.billingUsage = cloneBillingUsage(metadata.billingUsage) ?? newGeminiChatBillingUsage(metadata);

  for (const detail of [...(metadata.promptTokensDetails ?? []), ...(metadata.toolUsePromptTokensDetails ?? [])]) {
    switch (normalizeGeminiModality(detail.modality)) {
      case 'AUDIO': usage.promptTokensDetails.audioTokens += detail.tokenCount; break;
      case 'IMAGE': usage.promptTokensDetails.imageTokens += detail.tokenCount; break;
      case 'TEXT': usage.promptTokensDetails.textTokens += detail.tokenCount; break;
    }
  }
  for (const detail of metadata.candidatesTokensDetails ?? []) {
    switch (normalizeGeminiModality(detail.modality)) {
      case 'IMAGE': usage.completionTokenDetails.imageTokens += detail.tokenCount; break;
      case 'AUDIO': usage.completionTokenDetails.audioTokens += detail.tokenCount; break;
      case 'TEXT': usage.completionTokenDetails.textTokens += detail.tokenCount; break;
    }
  }
  if (usage.totalTokens === 0) {
    usage.totalTokens = usage.promptTokens + usage.completionTokens;
  } else if (usage.completionTokens <= 0) {
    usage.completionTokens = Math.max(usage.totalTokens - usage.promptTokens, 0);
  }
  if (usage.promptTokens > 0 && usage.promptTokensDetails.textTokens === 0 && usage.promptTokensDetails.audioTokens === 0) {
    usage.promptTokensDetails.textTokens = usage.promptTokens;
  }
  return usage;
}

function estimatedUsage(promptTokens: number): Usage {
  const usage = emptyUsage();
  usage.promptTokens = promptTokens;
  usage.inputTokens = promptTokens;
  usage.totalTokens = promptTokens;
  usage.promptTokensDetails.textTokens = promptTokens;
  usage.billingUsage = newEstimatedGeminiChatBillingUsage(usage);
  return usage;
}

function patchZeroCompletion(usage: Usage, model: string, responseText: string, imageCount: number): void {
  if (usage.completionTokens > 0 || (responseText === '' && imageCount === 0)) return;
  usage.completionTokens = count(model, responseText);
  if (imageCount > 0 && usage.completionTokens === 0) usage.completionTokens = imageCount * 1400;
  usage.totalTokens = usage.promptTokens + usage.completionTokens;
  usage.billingUsage = usage.billingUsage !== null && usage.billingUsage !== undefined
    ? cloneBillingUsageWithEstimatedCompletion(usage.billingUsage, usage.completionTokens)
    : newEstimatedGeminiChatBillingUsage(usage);
}

function embeddingUsageMetadata(value: Record<string, unknown>): GeminiUsageMetadata | null {
  const promptTokenCount = intField(value.promptTokenCount);
  if (promptTokenCount <= 0) return null;
  const details = Array.isArray(value.promptTokenDetails)
    ? value.promptTokenDetails.map((item) => {
        const detail = asRecord(item);
        return {
          modality: typeof detail.modality === 'string' ? detail.modality : '',
          tokenCount: intField(detail.tokenCount),
        };
      })
    : [];
  return geminiEmbeddingUsageToGeminiUsageMetadata({ promptTokenCount, promptTokenDetails: details });
}

function eventData(event: string): string | null {
  const lines: string[] = [];
  for (const line of event.split(/\r\n|\r|\n/)) {
    if (line === '' || line.startsWith(':')) continue;
    if (!line.startsWith('data:')) continue;
    const value = line.slice(5);
    lines.push(value.startsWith(' ') ? value.slice(1) : value);
  }
  return lines.length === 0 ? null : lines.join('\n');
}

async function readErrorBody(body: ReadableStream<Uint8Array> | null): Promise<string> {
  if (body === null) return '';
  const reader = body.getReader();
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    while (size < MAX_ERROR_BODY_BYTES) {
      const result = await reader.read();
      if (result.done) break;
      const remaining = MAX_ERROR_BODY_BYTES - size;
      const chunk = Buffer.from(result.value.subarray(0, remaining));
      chunks.push(chunk);
      size += chunk.length;
      if (chunk.length < result.value.length) break;
    }
    return Buffer.concat(chunks, size).toString('utf8');
  } catch {
    return '';
  } finally {
    try {
      await reader.cancel();
    } catch {}
    reader.releaseLock();
  }
}

function upstreamErrorMessage(body: string, status: number, secrets: string[]): string {
  let message = '';
  try {
    const payload = unmarshal(body);
    if (isRecord(payload) && isRecord(payload.error) && typeof payload.error.message === 'string') {
      message = payload.error.message;
    }
  } catch {}
  if (message.trim() === '') return `Upstream request failed with status ${status}`;
  for (const secret of secrets) {
    if (secret !== '') message = message.split(secret).join('[REDACTED]');
  }
  return message;
}

function intField(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
