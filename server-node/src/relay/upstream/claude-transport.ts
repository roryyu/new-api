import { Injectable, Optional } from '@nestjs/common';

import type { Channel } from '../../../generated/sqlite';
import {
  CHANNEL_TYPE_ALI,
  CHANNEL_TYPE_ANTHROPIC,
  CHANNEL_TYPE_DEEPSEEK,
  CHANNEL_TYPE_MOONSHOT,
  CHANNEL_TYPE_NEWAPI,
  CHANNEL_TYPE_SUB2API,
  channelSpecialBases,
  isAdvancedCustomChannel,
} from '../../common/constants';
import { marshal, unmarshal } from '../../common/json';
import { MAX_QUOTA, quotaFromFloatChecked, type QuotaClamp } from '../../common/quota-math';
import { sysError } from '../../common/sys-log';
import {
  ClaudeMediaMessage,
  ClaudeUsage,
  decodeClaudeResponse,
} from '../../relaykit/dto/claude';
import {
  cacheCreationTokensTotal,
  cloneBillingUsage,
  cloneClaudeUsage,
  emptyUsage,
  newClaudeMessagesBillingUsage,
  type BillingUsage,
} from '../../relaykit/dto/billing-usage';
import type { AdvancedCustomRoute } from '../../relaykit/dto/channel-settings';
import { BuildInToolWebSearch, type Usage } from '../../relaykit/dto/openai-response';
import { count } from '../../tokenkit/tokenizer';
import { internalError, invalidRequest, paramOverrideError, upstreamError } from '../errors';
import {
  applyRelayParamOverride,
  validateOutboundBillingFields,
  type ParamOverrideRequestContext,
} from '../param-override-runtime';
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
  type ProviderPluginRoute,
} from './provider-plugin-relay-bridge';
import type { ProviderPluginManagementService } from '../../service/provider-plugin-management';
import type { ProtocolStreamConverter } from '../../relaykit/relayconvert/stream-converter';
import type { UpstreamOutcome } from './openai-transport';
import { applyHeaderOverrideValues, applyHeaderOverrides, clientHeader } from './header-overrides';
import { removeDisabledFields } from './disabled-fields';
import {
  runRequestPluginEgress,
  runRequestPluginOutbound,
  type RequestPluginTransportState,
} from '../../service/request-plugin-relay';

const REQUEST_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_ERROR_BODY_BYTES = 64 * 1024;
const SSE_EVENT_BOUNDARY = /\r?\n\r?\n|\r\r/;

export interface ClaudeUpstreamOptions extends ParamOverrideRequestContext {
  betaQuery: boolean;
  anthropicBeta: string[];
  anthropicVersion: string;
  modelHeaders: Record<string, string[]>;
  patchMessageDeltaUsage: boolean;
  requestPath?: string;
  requestUrlPath?: string;
  rawBody?: string;
  passThroughBody?: boolean;
  skipDisabledFields?: boolean;
  beforeRequest?: (request: Record<string, unknown>, rawBody?: string) => Promise<void>;
  onUpstreamOrigin?: (origin: string) => void;
  onFirstResponse?: () => void;
  requestPlugins?: RequestPluginTransportState;
  /** Where the tool calls counted by a provider plugin accumulate. */
  pluginTools?: Map<string, number>;
  /** The channel key line index a provider-plugin credential is stored under. */
  pluginKeyIndex?: number;
}

type ClaudeChannel = Pick<Channel, 'base_url' | 'key' | 'header_override' | 'param_override'> &
  Partial<Pick<Channel, 'type' | 'setting' | 'settings' | 'other'>>;

export interface ClaudeUpstreamResult {
  status: number;
  headers: Record<string, string>;
  body: Buffer | null;
  stream: AsyncIterable<Uint8Array> | null;
  getUsage(): Usage;
  getResponseText(): string;
  getOutcome(): UpstreamOutcome;
  getStreamFinished(): boolean;
  businessRejection?(): boolean;
  getUsageClamp(): QuotaClamp | null;
  getToolCounts?(): ReadonlyMap<string, number> | null;
  finalizeUsage(model: string, estimatedPromptTokens: number): Usage;
  upstreamRequestId: string;
}

@Injectable()
export class ClaudeUpstreamService {
  constructor(@Optional() private readonly providerPlugins?: ProviderPluginManagementService) {}

  async forward(
    channel: ClaudeChannel,
    request: Record<string, unknown>,
    signal: AbortSignal,
    options: ClaudeUpstreamOptions,
  ): Promise<ClaudeUpstreamResult> {
    const channelType = channel.type ?? CHANNEL_TYPE_ANTHROPIC;
    const relayPath = options.requestPath ?? '/v1/messages';
    const relayModel = options.originModel ?? String(request.model ?? '');
    const pluginRoute = providerPluginRelayRoute(this.providerPlugins, channel, relayPath, relayModel);
    const advancedRoute = pluginRoute?.route ?? (isAdvancedCustomChannel(channelType)
      ? resolveAdvancedCustomRoute(channel, relayPath, relayModel)
      : null);
    if (advancedRoute !== null && !advancedRoute.isNative() &&
      !(options.passThroughBody === true && options.rawBody !== undefined)) {
      throw invalidRequest(`advanced custom converter ${advancedRoute.converter} is not implemented`);
    }
    const pluginTools = new Map<string, number>();
    return this.sendRoute(channel, request, signal, { ...options, pluginTools }, advancedRoute, undefined, pluginRoute, pluginTools);
  }

  private async sendRoute(
    channel: ClaudeChannel,
    request: Record<string, unknown>,
    signal: AbortSignal,
    options: ClaudeUpstreamOptions,
    advancedRoute: AdvancedCustomRoute | null,
    eventConverter?: ProtocolStreamConverter,
    pluginRoute: ProviderPluginRoute | null = null,
    pluginTools?: Map<string, number>,
  ): Promise<ClaudeUpstreamResult> {
    const result = await this.forwardRoute(channel, request, signal, options, advancedRoute, eventConverter, pluginRoute);
    if (pluginTools === undefined || pluginTools.size === 0) return result;
    return { ...result, getToolCounts: () => pluginToolCounts(pluginTools, () => result.getToolCounts?.() ?? null) };
  }

  async forwardConverted(
    channel: ClaudeChannel,
    request: Record<string, unknown>,
    signal: AbortSignal,
    advancedRoute: AdvancedCustomRoute,
    eventConverter?: ProtocolStreamConverter,
    clientHeaders?: Record<string, string>,
    context?: ParamOverrideRequestContext & {
      anthropicBeta?: string[];
      anthropicVersion?: string;
      modelHeaders?: Record<string, string[]>;
      beforeRequest?: ClaudeUpstreamOptions['beforeRequest'];
      onUpstreamOrigin?: ClaudeUpstreamOptions['onUpstreamOrigin'];
      onFirstResponse?: ClaudeUpstreamOptions['onFirstResponse'];
      requestPlugins?: RequestPluginTransportState;
      pluginRoute?: ProviderPluginRoute | null;
      pluginTools?: Map<string, number>;
    },
  ): Promise<ClaudeUpstreamResult> {
    const clientBeta = clientHeader(context?.clientHeaders ?? clientHeaders, 'anthropic-beta');
    return this.sendRoute(channel, request, signal, {
      betaQuery: false,
      anthropicBeta: context?.anthropicBeta ?? (clientBeta === '' ? [] : [clientBeta]),
      anthropicVersion: context?.anthropicVersion ??
        (clientHeader(context?.clientHeaders ?? clientHeaders, 'anthropic-version') || '2023-06-01'),
      modelHeaders: context?.modelHeaders ?? {},
      patchMessageDeltaUsage: false,
      ...context,
      clientHeaders: context?.clientHeaders ?? clientHeaders,
      originModel: context?.originModel ?? String(request.model ?? ''),
      upstreamModel: context?.upstreamModel ?? String(request.model ?? ''),
      paramOverride: context?.paramOverride ?? channel.param_override,
      headerOverride: context?.headerOverride ?? channel.header_override,
    }, advancedRoute, eventConverter, context?.pluginRoute ?? null, context?.pluginTools);
  }

  private async forwardRoute(
    channel: ClaudeChannel,
    request: Record<string, unknown>,
    signal: AbortSignal,
    options: ClaudeUpstreamOptions,
    advancedRoute: AdvancedCustomRoute | null,
    eventConverter?: ProtocolStreamConverter,
    pluginRoute: ProviderPluginRoute | null = null,
  ): Promise<ClaudeUpstreamResult> {
    const channelType = channel.type ?? CHANNEL_TYPE_ANTHROPIC;
    const clientStreaming = request.stream === true;
    const passthroughBody = options.passThroughBody === true && options.rawBody !== undefined;
    let url = advancedRoute === null
      ? upstreamUrl(channel.base_url, options.betaQuery, channelType, options.requestUrlPath)
      : resolveRawTarget(channel.base_url, advancedRoute.upstream_path.trim().replaceAll('{model}', String(request.model ?? '')));
    const headers = requestHeaders(channel, clientStreaming, options, channelType, advancedRoute !== null);
    const secrets = [channel.key ?? '', headers.get('authorization') ?? '', headers.get('x-api-key') ?? ''];
    if (advancedRoute !== null) {
      const auth = applyAdvancedCustomRouteAuth(channel, advancedRoute, url, headers);
      url = auth.url;
      secrets.push(...auth.secrets);
    }
    let outbound = request;
    let runtimeHeaders: Record<string, unknown> | undefined;
    if (!passthroughBody) {
      if (options.skipDisabledFields !== true) outbound = removeDisabledFields(channel, request);
      if (options.requestPlugins !== undefined) {
        outbound = await runRequestPluginOutbound(options.requestPlugins, headers, outbound, 'claude', signal);
      }
      try {
        const overridden = applyRelayParamOverride(outbound, {
          ...options,
          requestUrl: options.requestUrl ?? options.requestUrlPath,
          upstreamModel: options.upstreamModel ?? String(request.model ?? ''),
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
      await runRequestPluginOutbound(options.requestPlugins, headers, outbound, 'claude', signal, options.rawBody);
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
    if (options.beforeRequest !== undefined) {
      await options.beforeRequest(outbound, passthroughBody ? options.rawBody : undefined);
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
        model: options.upstreamModel ?? String(request.model ?? ''),
        path: options.requestPath ?? '/v1/messages',
        stream: clientStreaming,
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
      const error = upstreamErrorBody(errorBody, response.status, secrets.filter((secret) => secret !== ''));
      throw upstreamError(response.status, error.message, error.type);
    }

    const streaming = clientStreaming || responseHeaders['content-type']?.toLowerCase().includes('text/event-stream') === true;
    if (streaming) {
      if (response.body === null) throw upstreamError(502, 'Upstream response body is missing', 'bad_response_body');
      const observer = new ClaudeStreamObserver(options.patchMessageDeltaUsage, channelType);
      return {
        status: response.status,
        headers: responseHeaders,
        body: null,
        stream: this.streamResponse(response.body, requestSignal, observer, eventConverter, secrets.filter((secret) => secret !== ''), options.onFirstResponse),
        getUsage: () => observer.getUsage(),
        getResponseText: () => observer.getResponseText(),
        getOutcome: () => observer.getOutcome(),
        getStreamFinished: () => observer.isFinished(),
        businessRejection: () => observer.businessRejection,
        getUsageClamp: () => observer.getUsageClamp(),
        getToolCounts: () => observer.getToolCounts(),
        finalizeUsage: (model, estimatedPromptTokens) => observer.finalizeUsage(model, estimatedPromptTokens),
        upstreamRequestId,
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
    const observer = new ClaudeStreamObserver(false, channelType, true);
    observer.observeNonStream(payload);
    const error = observer.getError();
    if (error !== null) {
      throw upstreamError(
        500,
        redactMessage(error.message ?? 'Upstream response failed', secrets.filter((secret) => secret !== '')),
        error.type ?? 'api_error',
      );
    }
    return {
      status: response.status,
      headers: responseHeaders,
      body: responseBody,
      stream: null,
      getUsage: () => observer.getUsage(),
      getResponseText: () => observer.getResponseText(),
      getOutcome: () => observer.getOutcome(),
      getStreamFinished: () => observer.isFinished(),
      businessRejection: () => observer.businessRejection,
      getUsageClamp: () => observer.getUsageClamp(),
      getToolCounts: () => observer.getToolCounts(),
      finalizeUsage: () => observer.getUsage(),
      upstreamRequestId,
    };
  }

  private async *streamResponse(
    body: ReadableStream<Uint8Array>,
    signal: AbortSignal,
    observer: ClaudeStreamObserver,
    eventConverter: ProtocolStreamConverter | undefined,
    secrets: string[],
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
    const encoder = new TextEncoder();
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
          observer.fail('api_error', 'Upstream stream failed');
          sysError(`Claude upstream stream failed: ${errorMessage(error)}`);
          const output = observer.streamError(secrets);
          if (output !== null) yield encoder.encode(output);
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
          const forwarded = observer.consume(event);
          if (observer.getOutcome().failed) {
            const output = observer.streamError(secrets);
            if (output !== null) yield encoder.encode(output);
            return;
          }
          const output = eventConverter === undefined ? forwarded : eventConverter.convert(event);
          if (output !== null && output !== '') yield encoder.encode(output.endsWith('\n\n') ? output : `${output}\n\n`);
          if (eventConverter === undefined && observer.isFinished()) {
            observer.finishEof();
            return;
          }
          boundary = SSE_EVENT_BOUNDARY.exec(pending);
        }
      }
      pending += decoder.decode();
      if (pending !== '') {
        markFirstResponse(pending);
        const forwarded = observer.consume(pending);
        if (observer.getOutcome().failed) {
          const output = observer.streamError(secrets);
          if (output !== null) yield encoder.encode(output);
          return;
        }
        const output = eventConverter === undefined ? forwarded : eventConverter.convert(pending);
        if (output !== null && output !== '') yield encoder.encode(output.endsWith('\n\n') ? output : `${output}\n\n`);
      }
      if (eventConverter !== undefined && !observer.getOutcome().failed) {
        const output = eventConverter.finish();
        if (output !== '') yield encoder.encode(output.endsWith('\n\n') ? output : `${output}\n\n`);
      }
      observer.finishEof();
      if (observer.getOutcome().failed) {
        const output = observer.streamError(secrets);
        if (output !== null) yield encoder.encode(output);
      }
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

class ClaudeStreamObserver {
  private usage: Usage = emptyUsage();
  private currentClaudeUsage = new ClaudeUsage();
  private billingUsage: BillingUsage | null = null;
  private billingUsageSynthesized = false;
  private readonly textParts: string[] = [];
  private readonly clamps: QuotaClamp[] = [];
  private readonly toolUseCounts = new Map<string, number>();
  private toolUseCount = 0;
  private searchResultCount = 0;
  private readonly serverToolCounts = new Map<string, number>();
  private started = false;
  private failed = false;
  private finished = false;
  businessRejection = false;
  private done = false;
  private error: { type: string; message: string } | null = null;
  private responseState: UpstreamOutcome['response'];
  private endReason: UpstreamOutcome['endReason'] = '';
  private endError: unknown;

  constructor(
    private readonly patchMessageDeltaUsage: boolean,
    private readonly channelType: number,
    private readonly nonStream = false,
  ) {}

  consume(event: string): string | null {
    const data = eventData(event);
    if (data === null || data === '') return null;
    this.started = true;
    if (data.trim() === '[DONE]') {
      this.finished = true;
      this.endReason = 'done';
      this.responseState ??= 'completed';
      return null;
    }

    let payload: unknown;
    try {
      payload = unmarshal(data);
    } catch {
      this.fail('api_error', 'Invalid upstream stream event');
      return null;
    }
    if (!isRecord(payload)) {
      this.fail('api_error', 'Invalid upstream stream event');
      return null;
    }
    const response = decodeClaudeResponse(payload);
    const responseError = response.getClaudeError();
    if (responseError !== undefined && typeof responseError.type === 'string' && responseError.type !== '') {
      this.fail(responseError.type, responseError.message ?? 'Upstream response failed');
      return null;
    }
    let outputData = data;

    if (response.type === 'message_start') {
      if (response.message?.usage !== undefined) {
        const incoming = this.sanitizeUsage(response.message.usage);
        this.currentClaudeUsage = incoming;
        this.usage.promptTokens = incoming.inputTokens;
        this.usage.completionTokens = incoming.outputTokens;
        this.usage.promptTokensDetails.cachedTokens = incoming.cacheReadInputTokens;
        this.usage.promptTokensDetails.cachedCreationTokens = incoming.cacheCreationInputTokens;
        this.usage.claudeCacheCreation5mTokens = incoming.getCacheCreation5mTokens();
        this.usage.claudeCacheCreation1hTokens = incoming.getCacheCreation1hTokens();
        this.usage.totalTokens = incoming.inputTokens + incoming.outputTokens;
        this.usage.usageSemantic = 'anthropic';
        this.updateBillingUsage(incoming, false);
      }
    } else if (response.type === 'content_block_delta') {
      if (response.delta !== undefined) {
        if (response.delta.text !== undefined) this.textParts.push(response.delta.text);
        if (response.delta.thinking !== undefined) this.textParts.push(response.delta.thinking);
        if (response.delta.partialJson !== undefined) this.textParts.push(response.delta.partialJson);
      }
    } else if (response.type === 'content_block_start') {
      if (response.contentBlock?.type === 'tool_use') {
        this.textParts.push(response.contentBlock.name);
        this.toolUseCount += 1;
        this.countToolUse(response.contentBlock.name);
      }
      this.countSearchResult(response.contentBlock);
    } else if (response.type === 'message_delta') {
      if (response.delta?.stopReason === 'refusal') this.businessRejection = true;
      if (response.usage !== undefined) {
        const incoming = this.sanitizeUsage(response.usage);
        if (this.patchMessageDeltaUsage) outputData = marshal(patchMessageDelta(payload, incoming, this.usage));
        if (incoming.inputTokens > 0) this.usage.promptTokens = incoming.inputTokens;
        if (incoming.cacheReadInputTokens > 0) this.usage.promptTokensDetails.cachedTokens = incoming.cacheReadInputTokens;
        if (incoming.cacheCreationInputTokens > 0) this.usage.promptTokensDetails.cachedCreationTokens = incoming.cacheCreationInputTokens;
        if (incoming.getCacheCreation5mTokens() > 0) this.usage.claudeCacheCreation5mTokens = incoming.getCacheCreation5mTokens();
        if (incoming.getCacheCreation1hTokens() > 0) this.usage.claudeCacheCreation1hTokens = incoming.getCacheCreation1hTokens();
        if (incoming.outputTokens > 0) this.usage.completionTokens = incoming.outputTokens;
        this.usage.totalTokens = this.usage.promptTokens + this.usage.completionTokens;
        this.usage.usageSemantic = 'anthropic';
        this.currentClaudeUsage = this.semanticClaudeUsage();
        this.updateBillingUsage(incoming, true);
        this.recordServerToolUse(incoming);
      }
      this.done = true;
    } else if (response.type === 'message_stop') {
      this.finished = true;
      if (this.responseState !== 'failed') this.responseState = 'completed';
    }
    this.usage.billingUsage = cloneBillingUsage(this.billingUsage);
    return `event: ${response.type}\ndata: ${outputData}\n\n`;
  }

  observeNonStream(payload: unknown): void {
    this.started = true;
    this.finished = true;
    if (!isRecord(payload)) {
      this.fail('api_error', 'Invalid upstream JSON response');
      return;
    }
    const response = decodeClaudeResponse(payload);
    const error = response.getClaudeError();
    if (error !== undefined && typeof error.type === 'string' && error.type !== '') {
      this.fail(error.type, error.message ?? 'Upstream response failed');
      return;
    }
    if (response.stopReason === 'refusal') this.businessRejection = true;
    for (const block of response.content ?? []) {
      this.countSearchResult(block);
      if (block.type === 'tool_use') {
        this.textParts.push(block.name);
        this.toolUseCount += 1;
        this.countToolUse(block.name);
      }
    }
    this.recordServerToolUse(response.usage);
    if (response.usage === undefined) return;
    const incoming = this.sanitizeUsage(response.usage);
    this.currentClaudeUsage = incoming;
    this.usage.promptTokens = incoming.inputTokens;
    this.usage.completionTokens = incoming.outputTokens;
    this.usage.totalTokens = incoming.inputTokens + incoming.outputTokens;
    this.usage.promptTokensDetails.cachedTokens = incoming.cacheReadInputTokens;
    this.usage.promptTokensDetails.cachedCreationTokens = incoming.cacheCreationInputTokens;
    this.usage.claudeCacheCreation5mTokens = incoming.getCacheCreation5mTokens();
    this.usage.claudeCacheCreation1hTokens = incoming.getCacheCreation1hTokens();
    this.usage.usageSemantic = 'anthropic';
    this.billingUsage = incoming.billingUsage !== undefined
      ? cloneBillingUsage(incoming.billingUsage)
      : newClaudeMessagesBillingUsage(incoming);
    this.billingUsageSynthesized = false;
    this.usage.billingUsage = cloneBillingUsage(this.billingUsage);
  }

  finalizeUsage(model: string, estimatedPromptTokens: number): Usage {
    if (this.nonStream) return this.usage;
    const missingInput =
      this.usage.promptTokens + this.usage.promptTokensDetails.cachedTokens + this.usage.promptTokensDetails.cachedCreationTokens === 0;
    const missingOutput = this.usage.completionTokens === 0 && this.getResponseText() !== '';
    if (missingInput || missingOutput || !this.done) {
      const fallbackCompletion = Math.min(
        2_147_483_647,
        count(model, this.getResponseText()) + this.toolUseCount * 40,
      );
      if (missingOutput || (!this.done && fallbackCompletion > this.usage.completionTokens)) {
        this.usage.completionTokens = fallbackCompletion;
      }
      if (missingInput) this.usage.promptTokens = estimatedPromptTokens;
      this.usage.totalTokens = this.usage.promptTokens + this.usage.completionTokens;
    }
    this.usage.usageSemantic = 'anthropic';
    if (this.billingUsage !== null && !this.billingUsageSynthesized) {
      this.usage.billingUsage = cloneBillingUsage(this.billingUsage);
      return this.usage;
    }
    this.currentClaudeUsage = this.semanticClaudeUsage();
    this.billingUsage = newClaudeMessagesBillingUsage(this.currentClaudeUsage);
    if (this.billingUsage !== null && !this.done) this.billingUsage.estimated = true;
    this.billingUsageSynthesized = this.billingUsage !== null;
    this.usage.billingUsage = cloneBillingUsage(this.billingUsage);
    return this.usage;
  }

  finishEof(): void {
    if (this.endReason === '') this.endReason = 'eof';
    if (!this.finished && !this.failed) this.fail('api_error', 'Upstream stream ended before message_stop');
  }

  markEndError(reason: UpstreamOutcome['endReason'], error: unknown): void {
    if (this.endReason !== '') return;
    this.endReason = reason;
    this.endError = error;
  }

  fail(type: string, message: string): void {
    this.failed = true;
    this.responseState = 'failed';
    this.error = { type: type || 'api_error', message: message || 'Upstream response failed' };
  }

  isFinished(): boolean {
    return this.finished;
  }

  getUsage(): Usage {
    return this.usage;
  }

  getResponseText(): string {
    return this.textParts.join('');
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
      ...(this.error === null ? {} : { errorType: this.error.type, errorStatus: 500 }),
    };
  }

  getUsageClamp(): QuotaClamp | null {
    return this.clamps[0] ?? null;
  }

  getToolCounts(): ReadonlyMap<string, number> | null {
    const counts = new Map(this.toolUseCounts);
    const searchKey = this.channelType === CHANNEL_TYPE_ALI
      ? 'search_strategy_agent'
      : this.channelType === CHANNEL_TYPE_DEEPSEEK ? 'deepseek_search' : BuildInToolWebSearch;
    if ((this.channelType === CHANNEL_TYPE_ALI || this.channelType === CHANNEL_TYPE_DEEPSEEK) &&
      this.searchResultCount > 0 && !this.serverToolCounts.has(searchKey)) {
      counts.set(searchKey, this.searchResultCount);
    }
    for (const [name, count] of this.serverToolCounts) counts.set(name, count);
    return counts;
  }

  private countToolUse(name: string): void {
    if (name === '') return;
    this.toolUseCounts.set(name, (this.toolUseCounts.get(name) ?? 0) + 1);
  }

  private countSearchResult(block: ClaudeMediaMessage | undefined): void {
    if ((this.channelType === CHANNEL_TYPE_ALI || this.channelType === CHANNEL_TYPE_DEEPSEEK) &&
      block?.type === 'web_search_tool_result' && Array.isArray(block.content)) {
      this.searchResultCount = Math.min(MAX_QUOTA, this.searchResultCount + 1);
    }
  }

  private recordServerToolUse(usage: ClaudeUsage | undefined): void {
    const serverToolUse = usage?.serverToolUse;
    if (serverToolUse === undefined) return;
    const fetchKey = this.channelType === CHANNEL_TYPE_DEEPSEEK ? 'deepseek_fetch' : 'web_fetch';
    const entries: Array<[string, number, string]> = [
      [this.channelType === CHANNEL_TYPE_ALI ? 'search_strategy_agent'
        : this.channelType === CHANNEL_TYPE_DEEPSEEK ? 'deepseek_search' : BuildInToolWebSearch,
      serverToolUse.webSearchRequests ?? 0, 'web_search_requests'],
      [fetchKey, serverToolUse.webFetchRequests ?? 0, 'web_fetch_requests'],
      ['code_execution', serverToolUse.codeExecutionRequests ?? 0, 'code_execution_requests'],
      ['tool_search', serverToolUse.toolSearchRequests ?? 0, 'tool_search_requests'],
    ];
    for (const [name, count, field] of entries) {
      if (count <= 0) continue;
      this.serverToolCounts.set(name, this.tokenCount(count, `server_tool_use.${field}`));
    }
  }

  getError(): { type: string; message: string } | null {
    return this.error;
  }

  streamError(secrets: string[]): string | null {
    if (!this.failed || this.error === null) return null;
    const error = {
      type: this.error.type,
      message: redactMessage(this.error.message, secrets),
    };
    return `event: error\ndata: ${marshal({ type: 'error', error })}\n\n`;
  }

  private sanitizeUsage(usage: ClaudeUsage): ClaudeUsage {
    const result = cloneClaudeUsage(usage) ?? new ClaudeUsage();
    result.inputTokens = this.tokenCount(usage.inputTokens, 'input_tokens');
    result.outputTokens = this.tokenCount(usage.outputTokens, 'output_tokens');
    result.cacheCreationInputTokens = this.tokenCount(usage.cacheCreationInputTokens, 'cache_creation_input_tokens');
    result.cacheReadInputTokens = this.tokenCount(usage.cacheReadInputTokens, 'cache_read_input_tokens');
    result.claudeCacheCreation5mTokens = this.tokenCount(usage.claudeCacheCreation5mTokens, 'claude_cache_creation_5_m_tokens');
    result.claudeCacheCreation1hTokens = this.tokenCount(usage.claudeCacheCreation1hTokens, 'claude_cache_creation_1_h_tokens');
    if (result.cacheCreation !== undefined) {
      result.cacheCreation.ephemeral5mInputTokens = this.tokenCount(
        result.cacheCreation.ephemeral5mInputTokens ?? 0,
        'cache_creation.ephemeral_5m_input_tokens',
      );
      result.cacheCreation.ephemeral1hInputTokens = this.tokenCount(
        result.cacheCreation.ephemeral1hInputTokens ?? 0,
        'cache_creation.ephemeral_1h_input_tokens',
      );
    }
    const billingUsage = cloneBillingUsage(usage.billingUsage);
    if (billingUsage !== null && billingUsage.claudeUsage !== null && billingUsage.claudeUsage !== undefined) {
      const native = this.sanitizeUsage(billingUsage.claudeUsage);
      native.billingUsage = undefined;
      billingUsage.claudeUsage = native;
    }
    result.billingUsage = billingUsage ?? undefined;
    return result;
  }

  private tokenCount(value: number, field: string): number {
    if (!Number.isFinite(value)) return 0;
    if (value <= 0) {
      if (value < 0) {
        this.clamps.push({ op: `ClaudeUsage.${field}`, kind: 'underflow', original: value, clamped: 0 });
      }
      return 0;
    }
    const [tokens, clamp] = quotaFromFloatChecked(value);
    if (clamp !== null) this.clamps.push({ ...clamp, op: `ClaudeUsage.${field}` });
    return tokens;
  }

  private semanticClaudeUsage(): ClaudeUsage {
    const result = new ClaudeUsage();
    result.inputTokens = this.usage.promptTokens;
    result.outputTokens = this.usage.completionTokens;
    result.cacheReadInputTokens = this.usage.promptTokensDetails.cachedTokens;
    result.cacheCreationInputTokens = cacheCreationTokensTotal(this.usage.promptTokensDetails);
    const [tokens5m, tokens1h] = normalizeCacheCreationSplit(
      result.cacheCreationInputTokens,
      this.usage.claudeCacheCreation5mTokens,
      this.usage.claudeCacheCreation1hTokens,
    );
    if (tokens5m > 0 || tokens1h > 0) {
      result.cacheCreation = { ephemeral5mInputTokens: tokens5m, ephemeral1hInputTokens: tokens1h };
    }
    return result;
  }

  private updateBillingUsage(incoming: ClaudeUsage, terminal: boolean): void {
    if (incoming.billingUsage !== undefined) {
      this.billingUsage = cloneBillingUsage(incoming.billingUsage);
      this.billingUsageSynthesized = !terminal && incoming.outputTokens === 0;
      return;
    }
    if (this.billingUsage !== null && !this.billingUsageSynthesized) return;
    this.currentClaudeUsage = this.semanticClaudeUsage();
    this.billingUsage = newClaudeMessagesBillingUsage(this.currentClaudeUsage);
    this.billingUsageSynthesized = this.billingUsage !== null;
  }
}

function upstreamUrl(
  baseUrl: string | null,
  betaQuery: boolean,
  channelType: number,
  requestUrlPath?: string,
): string {
  const resolvedBaseUrl = channelType === CHANNEL_TYPE_ALI && (baseUrl === null || baseUrl === '')
    ? 'https://dashscope.aliyuncs.com'
    : channelType === CHANNEL_TYPE_MOONSHOT && (baseUrl === null || baseUrl === '')
      ? 'https://api.moonshot.cn'
      : baseUrl;
  const baseUrlKey = resolvedBaseUrl ?? '';
  const specialPlan = channelType === CHANNEL_TYPE_MOONSHOT && Object.hasOwn(channelSpecialBases, baseUrlKey)
    ? channelSpecialBases[baseUrlKey]
    : undefined;
  if (resolvedBaseUrl === null || resolvedBaseUrl === '') throw invalidRequest('Invalid upstream base URL');
  const rawPath = channelType === CHANNEL_TYPE_NEWAPI || channelType === CHANNEL_TYPE_SUB2API
    ? requestUrlPath ?? '/v1/messages'
    : null;
  if (rawPath !== null && !rawPath.startsWith('/')) throw invalidRequest('Invalid upstream request path');
  let url: URL;
  try {
    const target = specialPlan !== undefined
      ? specialPlan.claudeBaseUrl
      : rawPath === null ? resolvedBaseUrl : `${resolvedBaseUrl.replace(/\/+$/, '')}${rawPath}`;
    url = new URL(target);
  } catch {
    throw invalidRequest('Invalid upstream base URL');
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username !== '' || url.password !== '') {
    throw invalidRequest('Invalid upstream base URL');
  }
  if (rawPath === null) {
    url.pathname = `${url.pathname.replace(/\/+$/, '')}${specialPlan !== undefined
      ? '/v1/messages'
      : channelType === CHANNEL_TYPE_ALI
        ? '/apps/anthropic/v1/messages'
        : channelType === CHANNEL_TYPE_DEEPSEEK || channelType === CHANNEL_TYPE_MOONSHOT
          ? '/anthropic/v1/messages'
          : '/v1/messages'}`;
  }
  if (channelType === CHANNEL_TYPE_ANTHROPIC && betaQuery) url.searchParams.set('beta', 'true');
  return url.toString();
}

function requestHeaders(
  channel: ClaudeChannel,
  streaming: boolean,
  options: ClaudeUpstreamOptions,
  channelType: number,
  advancedCustom: boolean,
): Headers {
  let headers: Headers;
  try {
    headers = new Headers({
      Authorization: `Bearer ${channel.key ?? ''}`,
      Accept: clientHeader(options.clientHeaders, 'accept') || (streaming ? 'text/event-stream' : ''),
      'Content-Type': clientHeader(options.clientHeaders, 'content-type'),
    });
    if (
      channelType !== CHANNEL_TYPE_DEEPSEEK &&
      channelType !== CHANNEL_TYPE_MOONSHOT &&
      channelType !== CHANNEL_TYPE_ALI
    ) {
      if (!advancedCustom) headers.set('x-api-key', channel.key ?? '');
      headers.set('anthropic-version', options.anthropicVersion || '2023-06-01');
    }
    if (channelType === CHANNEL_TYPE_ANTHROPIC || advancedCustom) {
      const beta = options.anthropicBeta.join(',');
      if (beta !== '') headers.set('anthropic-beta', beta);
      for (const [name, values] of Object.entries(options.modelHeaders)) {
        try {
          const merged = normalizeHeaderValues([headers.get(name) ?? '', ...values]);
          if (merged.length > 0) headers.set(name, merged.join(','));
        } catch {}
      }
    }
  } catch {
    throw internalError();
  }
  if (channelType === CHANNEL_TYPE_ALI) {
    headers.set('Authorization', `Bearer ${channel.key ?? ''}`);
    if (streaming) headers.set('X-DashScope-SSE', 'enable');
    if (typeof channel.other === 'string' && channel.other !== '') {
      headers.set('X-DashScope-Plugin', channel.other);
    }
  }
  return headers;
}

function normalizeHeaderValues(values: string[]): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    for (const item of value.split(',')) {
      const normalized = item.trim();
      if (normalized === '' || seen.has(normalized)) continue;
      seen.add(normalized);
      result.push(normalized);
    }
  }
  return result;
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

function patchMessageDelta(
  payload: Record<string, unknown>,
  incoming: ClaudeUsage,
  current: Usage,
): Record<string, unknown> {
  const usage = isRecord(payload.usage) ? { ...payload.usage } : {};
  payload.usage = usage;
  setUsageInt(usage, 'input_tokens', positiveOr(incoming.inputTokens, current.promptTokens));
  setUsageInt(usage, 'cache_read_input_tokens', positiveOr(incoming.cacheReadInputTokens, current.promptTokensDetails.cachedTokens));
  setUsageInt(usage, 'cache_creation_input_tokens', positiveOr(incoming.cacheCreationInputTokens, current.promptTokensDetails.cachedCreationTokens));
  const [tokens5m, tokens1h] = normalizeCacheCreationSplit(
    positiveOr(incoming.cacheCreationInputTokens, current.promptTokensDetails.cachedCreationTokens),
    incoming.cacheCreation?.ephemeral5mInputTokens ?? current.claudeCacheCreation5mTokens,
    incoming.cacheCreation?.ephemeral1hInputTokens ?? current.claudeCacheCreation1hTokens,
  );
  if (tokens5m > 0 || tokens1h > 0) {
    const cache = isRecord(usage.cache_creation) ? { ...usage.cache_creation } : {};
    usage.cache_creation = cache;
    setUsageInt(cache, 'ephemeral_5m_input_tokens', tokens5m);
    setUsageInt(cache, 'ephemeral_1h_input_tokens', tokens1h);
  }
  return payload;
}

function positiveOr(value: number, fallback: number): number {
  return value > 0 ? value : fallback;
}

function setUsageInt(target: Record<string, unknown>, key: string, value: number): void {
  if (value <= 0) return;
  const existing = target[key];
  if (typeof existing === 'number' && existing > 0) return;
  target[key] = value;
}

function normalizeCacheCreationSplit(total: number, tokens5m: number, tokens1h: number): [number, number] {
  const remainder = Math.max(total - tokens5m - tokens1h, 0);
  return [tokens5m + remainder, tokens1h];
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

function upstreamErrorBody(body: string, status: number, secrets: string[]): { type: string; message: string } {
  let type = status >= 500 ? 'api_error' : 'invalid_request_error';
  let message = '';
  try {
    const payload = unmarshal(body);
    if (isRecord(payload) && isRecord(payload.error)) {
      if (typeof payload.error.type === 'string' && payload.error.type !== '') type = payload.error.type;
      if (typeof payload.error.message === 'string') message = payload.error.message;
    }
  } catch {}
  if (message.trim() === '') message = `Upstream request failed with status ${status}`;
  return { type, message: redactMessage(message, secrets) };
}

function redactMessage(message: string, secrets: string[]): string {
  for (const secret of secrets) {
    if (secret !== '') message = message.split(secret).join('[REDACTED]');
  }
  return message;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
