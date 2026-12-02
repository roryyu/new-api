import { Injectable, Optional } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP, type LookupFunction } from 'node:net';

import type { Channel } from '../../../generated/sqlite';
import {
  CHANNEL_TYPE_360,
  CHANNEL_TYPE_ALI,
  CHANNEL_TYPE_ANTHROPIC,
  CHANNEL_TYPE_AWS,
  CHANNEL_TYPE_AZURE,
  CHANNEL_TYPE_BAIDU_V2,
  CHANNEL_TYPE_CLOUDFLARE,
  CHANNEL_TYPE_CODEX,
  CHANNEL_TYPE_CUSTOM,
  CHANNEL_TYPE_DEEPSEEK,
  CHANNEL_TYPE_GEMINI,
  CHANNEL_TYPE_JINA,
  CHANNEL_TYPE_LINGYIWANWU,
  CHANNEL_TYPE_MINIMAX,
  CHANNEL_TYPE_MOONSHOT,
  CHANNEL_TYPE_NEWAPI,
  CHANNEL_TYPE_OLLAMA,
  CHANNEL_TYPE_OPENAI,
  CHANNEL_TYPE_OPENROUTER,
  CHANNEL_TYPE_SILICONFLOW,
  CHANNEL_TYPE_SUB2API,
  CHANNEL_TYPE_SUBMODEL,
  CHANNEL_TYPE_TASK_PLUGIN,
  CHANNEL_TYPE_TENCENT,
  CHANNEL_TYPE_VERTEX,
  CHANNEL_TYPE_VOLCENGINE,
  CHANNEL_TYPE_XAI,
  CHANNEL_TYPE_XINFERENCE,
  CHANNEL_TYPE_ZHIPU_V4,
  channelSpecialBases,
  isAdvancedCustomChannel,
} from '../../common/constants';
import { marshal, unmarshal } from '../../common/json';
import { quotaFromFloatChecked, type QuotaClamp } from '../../common/quota-math';
import { loadEnv, type ServerEnv } from '../../config/env';
import {
  ADVANCED_CUSTOM_CONVERTER_SGLANG_RERANK,
  parseChannelOtherSettings,
  parseChannelSettings,
  type AdvancedCustomRoute,
} from '../../relaykit/dto/channel-settings';
import {
  applyAdvancedCustomRouteAuth,
  rawBaseUrl,
  resolveAdvancedCustomRoute,
  resolveRawTarget,
  type AdvancedCustomChannel,
} from './advanced-custom-route';
import {
  addPluginTools,
  pluginRequestForm,
  pluginToolCounts,
  providerPluginRelayRoute,
  sendProviderPluginRelay,
} from './provider-plugin-relay-bridge';
import type { ProviderPluginManagementService } from '../../service/provider-plugin-management';
import { count } from '../../tokenkit/tokenizer';
import { emptyUsage } from '../../relaykit/dto/billing-usage';
import {
  getResponsesCompactionOpenAiError,
  parseOpenAIResponsesCompactionResponse,
  validateOpenAIResponsesCompactionResponse,
} from '../../relaykit/dto/openai-compaction';
import {
  ChatToResponsesStreamConverter,
  OPENAI_CHAT_TO_RESPONSES,
  OPENAI_RESPONSES_TO_CHAT,
  ResponsesToChatStreamConverter,
  chatRequestToResponses,
  chatResponseToResponses,
  responsesRequestToChat,
  responsesResponseToChat,
} from '../../relaykit/relayconvert/openai-responses';
import {
  ChatToGeminiStreamConverter,
  GEMINI_TO_OPENAI_CHAT,
  GEMINI_TO_OPENAI_RESPONSES,
  GeminiToChatStreamConverter,
  GeminiToResponsesStreamConverter,
  OPENAI_CHAT_TO_GEMINI,
  OPENAI_RESPONSES_TO_GEMINI,
  ResponsesToGeminiStreamConverter,
  geminiRequestToOpenAIChat,
  geminiRequestToOpenAIResponses,
  geminiResponseToOpenAIChat,
  geminiResponseToOpenAIResponses,
  openAIChatRequestToGemini,
  openAIChatResponseToGemini,
  responsesRequestToGemini,
  responsesResponseToGemini,
  type GeminiOpenAIReasoningOptions,
} from '../../relaykit/relayconvert/gemini-openai';
import { GeminiObserver } from './gemini-transport';
import {
  runRequestPluginEgress,
  runRequestPluginOutbound,
  type RequestPluginTransportState,
} from '../../service/request-plugin-relay';
import { ClaudeUpstreamService, type ClaudeUpstreamResult } from './claude-transport';
import {
  ANTHROPIC_MESSAGES_TO_OPENAI_CHAT,
  CLAUDE_MESSAGES_TO_OPENAI_RESPONSES,
  OPENAI_CHAT_TO_ANTHROPIC_MESSAGES,
  chatRequestToClaude,
  claudeRequestToResponses,
  claudeResponseToOpenAIChat,
  claudeResponseToOpenAIResponses,
  convertClaudeRequestToOpenAIChat,
  openAIResponseToClaude,
  responsesResponseToClaude,
} from '../../relaykit/relayconvert/claude-openai';
import {
  CLAUDE_MESSAGES_TO_GEMINI,
  GEMINI_TO_CLAUDE_MESSAGES,
  OPENAI_RESPONSES_TO_CLAUDE,
  claudeRequestToGemini,
  claudeResponseToGemini,
  claudeToChatStreamConverter,
  claudeToGeminiStreamConverter,
  claudeToResponsesStreamConverter,
  geminiRequestToClaude,
  geminiResponseToClaude,
  geminiToClaudeStreamConverter,
  openAIChatToClaudeStreamConverter,
  responsesRequestToClaude,
  responsesToClaudeDirectStreamConverter,
} from '../../relaykit/relayconvert/claude-cross-protocol';
import { BuildInToolWebSearch, BuildInToolWebSearchPreview } from '../../relaykit/dto/openai-response';
import { marshalUsage, usageFromJson } from '../../relaykit/dto/usage-merge';
import { internalError, invalidRequest, paramOverrideError, RelayError, upstreamError } from '../errors';
import {
  applyRelayParamOverride,
  validateOutboundBillingFields,
  type ParamOverrideRequestContext,
} from '../param-override-runtime';
import { applyHeaderOverrideValues, applyHeaderOverrides, clientHeader } from './header-overrides';
import { removeDisabledFields } from './disabled-fields';
import { RelayFormat } from '../../relaykit/types/endpoint-type';
import type { ConversionDiagnostic } from '../../relaykit/types/conversion';

const REQUEST_TIMEOUT_MS = 10 * 60 * 1000;
const AZURE_NO_REMOVE_DOT_TIME_SECONDS = Date.parse('2025-05-10T00:00:00Z') / 1000;
const MAX_ERROR_BODY_BYTES = 64 * 1024;
const MAX_IMAGE_COUNT = 128;
const SSE_EVENT_BOUNDARY = /\r?\n\r?\n|\r\r/;
const RESPONSES_TERMINAL_EVENTS = new Set([
  'response.completed',
  'response.done',
  'response.failed',
  'response.incomplete',
  'response.cancelled',
  'response.canceled',
]);
const RESPONSES_TEXT_DELTAS = new Set([
  'response.output_text.delta',
  'response.function_call_arguments.delta',
  'response.reasoning_summary_text.delta',
  'response.reasoning_text.delta',
  'response.refusal.delta',
]);
const RESPONSES_FAILED_EVENTS = new Set(['error', 'response.failed']);

export type OpenAIEndpoint =
  | 'chat/completions'
  | 'completions'
  | 'moderations'
  | 'edits'
  | 'rerank'
  | 'responses'
  | 'responses/compact'
  | 'embeddings'
  | 'images/generations'
  | 'images/edits'
  | 'audio/speech'
  | 'audio/transcriptions'
  | 'audio/translations';

export type OpenAIFormEndpoint = 'images/edits' | 'audio/speech' | 'audio/transcriptions' | 'audio/translations';

export type OpenAIRawEndpoint = 'alpha/search' | 'tools/search' | 'tools/fetch';

function openAIEndpointRelayFormat(endpoint: OpenAIEndpoint | OpenAIFormEndpoint | OpenAIRawEndpoint): string {
  if (endpoint === 'responses/compact') return 'openai_responses_compaction';
  if (endpoint === 'responses') return 'openai_responses';
  if (endpoint === 'embeddings') return 'embedding';
  if (endpoint === 'rerank') return 'rerank';
  if (endpoint === 'alpha/search') return 'openai_alpha_search';
  if (endpoint === 'tools/search' || endpoint === 'tools/fetch') return 'deepseek_tools';
  if (endpoint === 'edits' || endpoint.startsWith('images/')) return 'openai_image';
  if (endpoint.startsWith('audio/')) return 'openai_audio';
  return 'openai';
}

export interface RawUpstreamTransportResult {
  status: number;
  headers: Record<string, string>;
  body: Buffer;
  upstreamRequestId: string;
}

type OpenAIChannel = AdvancedCustomChannel & Pick<Channel, 'header_override' | 'param_override'>;

export interface OpenAIRequestContext extends ParamOverrideRequestContext {
  rawBody?: string;
  passThroughBody?: boolean;
  skipDisabledFields?: boolean;
  anthropicBeta?: string[];
  anthropicVersion?: string;
  modelHeaders?: Record<string, string[]>;
  beforeRequest?: (request: Record<string, unknown>, rawBody?: string) => Promise<void>;
  onUpstreamOrigin?: (origin: string) => void;
  onFirstResponse?: () => void;
  onFinalRelayFormat?: (format: string) => void;
  requestPlugins?: RequestPluginTransportState;
  geminiReasoning?: GeminiOpenAIReasoningOptions;
  onConversionDiagnostics?: (diagnostics: ConversionDiagnostic[]) => void;
  /** The channel key line index a provider-plugin credential is stored under. */
  pluginKeyIndex?: number;
  /** Where the tool calls counted by a provider plugin accumulate. */
  pluginTools?: Map<string, number>;
}

export interface UpstreamOutcome {
  started: boolean;
  failed: boolean;
  response?: 'completed' | 'failed' | 'incomplete' | 'cancelled' | 'unknown';
  incompleteReason?: string;
  endReason?: '' | 'done' | 'timeout' | 'client_gone' | 'scanner_error' | 'handler_stop' | 'eof' | 'panic' | 'ping_fail';
  endError?: unknown;
  hasErrors?: boolean;
  expectsTerminal?: boolean;
  error?: unknown;
  errorCode?: string;
  errorType?: string;
  errorStatus?: number;
}

export interface UpstreamTransportResult {
  status: number;
  headers: Record<string, string>;
  body: Buffer | null;
  stream: AsyncIterable<Uint8Array> | null;
  getUsage(): Record<string, unknown> | null;
  getRawUsage?(): Record<string, unknown> | null;
  getResponseText(): string;
  getOutcome(): UpstreamOutcome;
  getImageCount(): number;
  getToolCounts(): ReadonlyMap<string, number> | null;
  getToolCallCount?(): number;
  getStreamFinished(): boolean;
  getUsageClamp?(): QuotaClamp | null;
  businessRejection?(): boolean;
  upstreamRequestId: string;
}

interface StreamObserver {
  consume(event: string): string | null;
  finishEof(): void;
  markEndError(reason: UpstreamOutcome['endReason'], error: unknown): void;
  isFinished(): boolean;
  getOutcome(): UpstreamOutcome;
}

@Injectable()
export class OpenAIUpstreamService {
  private readonly azureDefaultApiVersion: string;
  private readonly maxFileDownloadMb: number;
  private readonly forceStreamOption: boolean;

  constructor(
    @Optional() env?: ServerEnv,
    @Optional() private readonly claudeUpstream?: ClaudeUpstreamService,
    @Optional() private readonly providerPlugins?: ProviderPluginManagementService,
  ) {
    const config = env ?? loadEnv();
    this.azureDefaultApiVersion = config.relay.azureDefaultApiVersion;
    this.maxFileDownloadMb = config.relay.maxFileDownloadMb;
    this.forceStreamOption = config.relay.forceStreamOption;
  }

  async forward(
    channel: OpenAIChannel,
    model: string,
    request: Record<string, unknown>,
    signal: AbortSignal,
    endpoint: OpenAIEndpoint = 'chat/completions',
    estimatedPromptTokens = 0,
    clientStreaming?: boolean,
    apiVersion?: string,
    originModel?: string,
    originPath?: string,
    defaultMaxTokens?: number,
    context?: OpenAIRequestContext,
  ): Promise<UpstreamTransportResult> {
    const pluginTools = context?.pluginTools ?? new Map<string, number>();
    const result = await this.forwardUpstream(
      channel,
      model,
      request,
      signal,
      endpoint,
      estimatedPromptTokens,
      clientStreaming,
      apiVersion,
      originModel,
      originPath,
      defaultMaxTokens,
      { ...context, pluginTools },
    );
    if (pluginTools.size === 0) return result;
    return { ...result, getToolCounts: () => pluginToolCounts(pluginTools, () => result.getToolCounts()) };
  }

  private async forwardUpstream(
    channel: OpenAIChannel,
    model: string,
    request: Record<string, unknown>,
    signal: AbortSignal,
    endpoint: OpenAIEndpoint,
    estimatedPromptTokens: number,
    clientStreaming?: boolean,
    apiVersion?: string,
    originModel?: string,
    originPath?: string,
    defaultMaxTokens?: number,
    context?: OpenAIRequestContext,
  ): Promise<UpstreamTransportResult> {
    const channelType = channel.type ?? CHANNEL_TYPE_OPENAI;
    const passthroughBody = context?.passThroughBody === true && context.rawBody !== undefined;
    assertChannelEndpointSupport(channelType, endpoint, passthroughBody);
    const relayPath = originPath ?? `/v1/${endpoint}`;
    const relayModel = originModel ?? String(request.model ?? model);
    const pluginRoute = providerPluginRelayRoute(this.providerPlugins, channel, relayPath, relayModel);
    const advancedRoute = pluginRoute?.route ?? (isAdvancedCustomChannel(channelType)
      ? resolveAdvancedCustomRoute(channel, relayPath, relayModel)
      : null);
    const converter = advancedRoute?.converter.trim() ?? 'none';
    const chatToResponses = converter === OPENAI_CHAT_TO_RESPONSES;
    const responsesToChat = converter === OPENAI_RESPONSES_TO_CHAT;
    const chatToGemini = converter === OPENAI_CHAT_TO_GEMINI;
    const responsesToGemini = converter === OPENAI_RESPONSES_TO_GEMINI;
    const geminiToChat = converter === GEMINI_TO_OPENAI_CHAT;
    const geminiToResponses = converter === GEMINI_TO_OPENAI_RESPONSES;
    const chatToClaude = converter === OPENAI_CHAT_TO_ANTHROPIC_MESSAGES;
    const responsesToClaude = converter === OPENAI_RESPONSES_TO_CLAUDE;
    const claudeToChat = converter === ANTHROPIC_MESSAGES_TO_OPENAI_CHAT;
    const claudeToResponses = converter === CLAUDE_MESSAGES_TO_OPENAI_RESPONSES;
    const claudeToGemini = converter === CLAUDE_MESSAGES_TO_GEMINI;
    const geminiToClaude = converter === GEMINI_TO_CLAUDE_MESSAGES;
    const toGemini = chatToGemini || responsesToGemini;
    const fromGemini = geminiToChat || geminiToResponses;
    const upstreamGemini = toGemini || claudeToGemini;
    const toClaude = chatToClaude || responsesToClaude || geminiToClaude;
    const fromClaude = claudeToChat || claudeToResponses || claudeToGemini;
    const crossProtocol = !passthroughBody &&
      (toGemini || fromGemini || toClaude || fromClaude || chatToResponses || responsesToChat);
    const sglangRerank = converter === ADVANCED_CUSTOM_CONVERTER_SGLANG_RERANK;
    if (advancedRoute !== null && !advancedRoute.isNative() && !crossProtocol && !sglangRerank) {
      throw invalidRequest(`advanced custom converter ${converter} is not implemented`);
    }
    const finalRelayFormat = passthroughBody ? openAIEndpointRelayFormat(endpoint)
      : toClaude ? 'claude'
        : upstreamGemini ? 'gemini'
          : chatToResponses || claudeToResponses || geminiToResponses ? 'openai_responses'
            : responsesToChat || claudeToChat || geminiToChat ? 'openai'
              : openAIEndpointRelayFormat(endpoint);
    context?.onFinalRelayFormat?.(finalRelayFormat);
    const streaming = clientStreaming ?? request.stream === true;
    let outbound: Record<string, unknown> = { ...request, model };
    if (toClaude && !passthroughBody) {
      if (advancedRoute === null || this.claudeUpstream === undefined) {
        throw invalidRequest(`advanced custom converter ${converter} is not implemented`);
      }
      try {
        if (chatToClaude) outbound = chatRequestToClaude(outbound, model, defaultMaxTokens);
        else if (responsesToClaude) outbound = await responsesRequestToClaude(outbound, {
          resolveMedia: (source, mimeType) => this.resolveRemoteMedia(source, mimeType, signal),
          defaultMaxTokens,
        });
        else outbound = geminiRequestToClaude(outbound, model, defaultMaxTokens, streaming);
      } catch (error) {
        throw invalidRequest(error instanceof Error ? error.message : 'Invalid Advanced Custom conversion request');
      }
      const eventConverter = !streaming ? undefined
        : chatToClaude ? claudeToChatStreamConverter()
          : responsesToClaude ? claudeToResponsesStreamConverter()
            : claudeToGeminiStreamConverter(model);
      let result = await this.claudeUpstream.forwardConverted(
        channel,
        outbound,
        signal,
        advancedRoute,
        eventConverter,
        context?.clientHeaders,
        context === undefined ? undefined : {
          ...context,
          originModel: originModel ?? context.originModel,
          upstreamModel: model,
          paramOverride: context.paramOverride ?? channel.param_override,
          headerOverride: context.headerOverride ?? channel.header_override,
          pluginRoute,
        },
      );
      if (!streaming) {
        if (result.body === null) throw upstreamError(502, 'Upstream response body is missing', 'bad_response_body');
        let source: unknown;
        try {
          source = unmarshal(result.body.toString('utf8'));
        } catch {
          throw upstreamError(502, 'Invalid upstream JSON response', 'bad_response_body');
        }
        if (!isRecord(source)) throw upstreamError(502, 'Invalid upstream JSON response', 'bad_response_body');
        try {
          const convertedId = typeof source.id === 'string' ? source.id : undefined;
          const payload = chatToClaude
            ? claudeResponseToOpenAIChat(source, convertedId, 0, { model, promptTokens: estimatedPromptTokens })
            : responsesToClaude
              ? claudeResponseToOpenAIResponses(source, convertedId, 0, { model, promptTokens: estimatedPromptTokens })
              : claudeResponseToGemini(source, { model, promptTokens: estimatedPromptTokens });
          result = { ...result, body: Buffer.from(marshal(payload)) };
        } catch (error) {
          throw upstreamError(502, error instanceof Error ? error.message : 'Invalid upstream conversion response');
        }
      }
      return claudeUpstreamResult(result, model, estimatedPromptTokens);
    }
    const upstreamEndpoint = chatToResponses || claudeToResponses || geminiToResponses
      ? 'responses'
      : responsesToChat || claudeToChat || geminiToChat || toGemini ? 'chat/completions' : endpoint;
    let url = upstreamUrl(
      channel,
      endpoint,
      model,
      apiVersion,
      this.azureDefaultApiVersion,
      advancedRoute,
      context?.requestUrl,
    );
    const headers = requestHeaders(channel, streaming, context?.clientHeaders);
    const secrets = requestSecrets(channel, headers);
    if (advancedRoute !== null) {
      const auth = applyAdvancedCustomRouteAuth(channel, advancedRoute, url, headers);
      url = auth.url;
      secrets.push(...auth.secrets);
    }
    if (toGemini && streaming) url = geminiStreamingUrl(url);
    if (crossProtocol) {
      try {
        if (chatToGemini) outbound = openAIChatRequestToGemini(outbound, { model, reasoning: context?.geminiReasoning });
        else if (responsesToGemini) outbound = responsesRequestToGemini(outbound, { model, reasoning: context?.geminiReasoning });
        else if (geminiToChat) outbound = geminiRequestToOpenAIChat(outbound, { model, stream: streaming });
        else if (geminiToResponses) outbound = geminiRequestToOpenAIResponses(outbound, { model, stream: streaming });
        else if (claudeToChat) outbound = convertClaudeRequestToOpenAIChat(outbound, model).request;
        else if (claudeToResponses) outbound = claudeRequestToResponses(outbound, model);
        else if (claudeToGemini) outbound = claudeRequestToGemini(outbound, model, { reasoning: context?.geminiReasoning });
        else outbound = chatToResponses ? chatRequestToResponses(outbound) : responsesRequestToChat(outbound);
      } catch (error) {
        throw invalidRequest(error instanceof Error ? error.message : 'Invalid Advanced Custom conversion request');
      } finally {
        const diagnostics = context?.geminiReasoning?.diagnostics;
        if (toGemini && diagnostics !== undefined && diagnostics.length > 0) {
          const from = responsesToGemini
            ? RelayFormat.OpenAiResponses
            : claudeToGemini ? RelayFormat.Claude : RelayFormat.OpenAi;
          context?.onConversionDiagnostics?.(diagnostics.map((diagnostic) => ({
            ...diagnostic,
            from,
            to: RelayFormat.Gemini,
          })));
        }
      }
    }
    if (channelType === CHANNEL_TYPE_CODEX && (endpoint === 'responses' || endpoint === 'responses/compact')) {
      const oauth = parseCodexOAuthKey(channel.key);
      headers.set('Authorization', `Bearer ${oauth.accessToken}`);
      headers.set('chatgpt-account-id', oauth.accountId);
      if (!headers.has('OpenAI-Beta')) headers.set('OpenAI-Beta', 'responses=experimental');
      if (!headers.has('originator')) headers.set('originator', 'codex_cli_rs');
      headers.set('Content-Type', 'application/json');
      // chatgpt.com/backend-api/codex is strict about Accept, and Node's fetch
      // would otherwise send its `*/*` default (relay/channel/codex/adaptor.go:193).
      if (streaming) headers.set('Accept', 'text/event-stream');
      // Go checks req.Get("Accept") == "", which is true both when the header
      // is absent and when it is present but empty (relay/channel/codex/adaptor.go:196).
      else if (!headers.get('Accept')) headers.set('Accept', 'application/json');
      secrets.push(oauth.accessToken, oauth.accountId, headers.get('chatgpt-account-id') ?? '');
      if (!passthroughBody) outbound = codexResponsesRequest(channel, outbound, endpoint === 'responses/compact');
    }
    if (!passthroughBody) {
      if (channelType === CHANNEL_TYPE_DEEPSEEK && Array.isArray(outbound.messages)) {
        outbound.messages = outbound.messages.map((message) =>
          isRecord(message) && message.role === 'developer' ? { ...message, role: 'system' } : message,
        );
      } else if (channelType === CHANNEL_TYPE_OPENROUTER &&
        (endpoint === 'chat/completions' || endpoint === 'completions')) {
        delete outbound.stream_options;
        if (outbound.usage === undefined) outbound.usage = { include: true };
      } else if (channelType === CHANNEL_TYPE_ALI &&
        (endpoint === 'chat/completions' || endpoint === 'completions' || endpoint === 'edits')) {
        outbound = aliTextRequest(outbound, model);
      } else if (channelType === CHANNEL_TYPE_ALI && endpoint === 'embeddings' && isAliMultimodalEmbeddingModel(model)) {
        outbound = aliMultimodalEmbeddingRequest(outbound);
      } else if (channelType === CHANNEL_TYPE_ALI && endpoint === 'rerank') {
        outbound = aliRerankRequest(outbound);
      } else if (channelType === CHANNEL_TYPE_JINA && endpoint === 'embeddings') {
        delete outbound.encoding_format;
      } else if (channelType === CHANNEL_TYPE_XAI && endpoint === 'images/generations') {
        outbound = {
          model,
          prompt: outbound.prompt,
          n: outbound.n ?? 1,
          ...(typeof outbound.response_format === 'string' && outbound.response_format !== ''
            ? { response_format: outbound.response_format }
            : {}),
        };
      } else if (
        channelType === CHANNEL_TYPE_MOONSHOT &&
        (endpoint === 'chat/completions' || endpoint === 'completions') &&
        model.toLowerCase() === 'kimi-k2.6' &&
        outbound.temperature !== null &&
        outbound.temperature !== undefined &&
        outbound.temperature !== 1
      ) {
        outbound.temperature = 1;
      } else if (
        channelType === CHANNEL_TYPE_SILICONFLOW &&
        (endpoint === 'chat/completions' || endpoint === 'completions') &&
        (outbound.messages == null || (Array.isArray(outbound.messages) && outbound.messages.length === 0)) &&
        (Object.hasOwn(outbound, 'prefix') || Object.hasOwn(outbound, 'suffix'))
      ) {
        outbound.messages = [{ role: 'user', content: '' }];
      }
      if (
        endpoint === 'chat/completions' &&
        (channelType === CHANNEL_TYPE_OPENAI || channelType === CHANNEL_TYPE_DEEPSEEK)
      ) {
        outbound = applyChannelSystemPrompt(channel, outbound);
      }
      if (endpoint === 'chat/completions' || endpoint === 'completions' || endpoint === 'edits') {
        if (streaming && supportsStreamOptions(channelType)) {
          if (this.forceStreamOption) outbound.stream_options = { include_usage: true };
        } else {
          delete outbound.stream_options;
        }
      }
      if (endpoint === 'edits' && channelType !== CHANNEL_TYPE_OPENAI && channelType !== CHANNEL_TYPE_AZURE) {
        delete outbound.stream_options;
      }
      if (context?.skipDisabledFields !== true) outbound = removeDisabledFields(channel, outbound);
      if (context?.requestPlugins !== undefined) {
        outbound = await runRequestPluginOutbound(context.requestPlugins, headers, outbound, finalRelayFormat, signal);
      }
      let runtimeHeaders: Record<string, unknown> | undefined;
      try {
        const overridden = applyRelayParamOverride(outbound, {
          ...context,
          originModel: originModel ?? context?.originModel,
          upstreamModel: model,
          paramOverride: context?.paramOverride ?? channel.param_override,
          headerOverride: context?.headerOverride ?? channel.header_override,
        });
        if (overridden !== undefined) {
          outbound = overridden.body;
          runtimeHeaders = overridden.headerOverride;
          validateOutboundBillingFields(outbound);
        }
      } catch (error) {
        throw paramOverrideError(error);
      }
      if (runtimeHeaders === undefined) applyHeaderOverrides(headers, channel, context?.clientHeaders);
      else applyHeaderOverrideValues(headers, runtimeHeaders, channel.key, context?.clientHeaders);
    } else {
      if (context?.requestPlugins !== undefined) {
        await runRequestPluginOutbound(context.requestPlugins, headers, outbound, finalRelayFormat, signal, context.rawBody);
      }
      applyHeaderOverrides(headers, channel, context?.clientHeaders);
    }
    secrets.push(...requestSecrets(channel, headers));
    let body: string;
    try {
      body = passthroughBody ? context?.rawBody ?? marshal(outbound) : marshal(outbound);
    } catch {
      throw internalError();
    }
    if (context?.requestPlugins !== undefined) {
      await runRequestPluginEgress(context.requestPlugins, headers, outbound, signal, passthroughBody ? body : undefined);
    }
    if (context?.beforeRequest !== undefined) {
      await context.beforeRequest(outbound, passthroughBody ? context.rawBody : undefined);
    }

    context?.onUpstreamOrigin?.(new URL(url).origin);
    const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]);
    let response: Response;
    try {
      response = (await sendProviderPluginRelay(this.providerPlugins, channel, pluginRoute, {
        url,
        method: 'POST',
        headers,
        body,
        model,
        path: relayPath,
        stream: streaming,
        authHeaderName: advancedRoute?.auth?.name,
        keyLine: channel.key ?? undefined,
        keyIndex: context?.pluginKeyIndex,
        signal: requestSignal,
        onTools: (tools) => context?.pluginTools !== undefined && addPluginTools(context.pluginTools, tools),
      })) ?? await fetch(url, {
        method: 'POST',
        headers,
        body,
        signal: requestSignal,
      });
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
      const error = upstreamErrorDetails(errorBody, response.status, secrets);
      throw upstreamError(response.status, error.message, error.code, false, error.type);
    }

    const image = isImageEndpoint(endpoint);
    const upstreamStreaming = streaming && responseHeaders['content-type']?.toLowerCase().includes('text/event-stream') === true;
    if (streaming && !image && response.body !== null) {
      const observer = upstreamGemini
        ? new GeminiObserver('chat')
        : new OpenAIStreamObserver(
          observerMode(upstreamEndpoint),
          channelType,
          channelType === CHANNEL_TYPE_AZURE && upstreamEndpoint === 'responses',
        );
      const geminiChatConverter = chatToGemini ? new GeminiToChatStreamConverter('', 0, { model }) : undefined;
      const eventConverter = geminiChatConverter
        ? {
            convert: (event: string) => geminiChatConverter.convert(event),
            finish: () => `${geminiChatConverter.finish()}data: [DONE]\n\n`,
          }
        : responsesToGemini
          ? new GeminiToResponsesStreamConverter({ model })
          : geminiToChat
            ? new ChatToGeminiStreamConverter({ model })
            : geminiToResponses
              ? new ResponsesToGeminiStreamConverter({ model })
              : claudeToChat
                ? openAIChatToClaudeStreamConverter(estimatedPromptTokens)
                : claudeToResponses
                  ? responsesToClaudeDirectStreamConverter(estimatedPromptTokens)
                  : claudeToGemini
                    ? geminiToClaudeStreamConverter(model, estimatedPromptTokens)
                    : chatToResponses
                      ? new ResponsesToChatStreamConverter()
                      : responsesToChat ? new ChatToResponsesStreamConverter() : undefined;
      return {
        status: response.status,
        headers: responseHeaders,
        body: null,
        stream: this.streamResponse(
          response.body,
          requestSignal,
          observer,
          channelType === CHANNEL_TYPE_XAI && (upstreamEndpoint === 'chat/completions' || upstreamEndpoint === 'completions'),
          eventConverter,
          !toGemini && !fromGemini && !claudeToGemini,
          context?.onFirstResponse,
        ),
        getUsage: () => upstreamGemini
          ? marshalUsage((observer as GeminiObserver).finalizeUsage(model, estimatedPromptTokens))
          : (observer as OpenAIStreamObserver).getUsage(),
        getResponseText: () => observer.getResponseText(),
        getOutcome: () => observer.getOutcome(),
        getImageCount: () => upstreamGemini ? 0 : (observer as OpenAIStreamObserver).getImageCount(),
        getToolCounts: () => observer.getToolCounts(),
        getToolCallCount: () => upstreamGemini ? 0 : (observer as OpenAIStreamObserver).getToolCallCount(),
        getStreamFinished: () => observer.isFinished(),
        getUsageClamp: () => upstreamGemini ? (observer as GeminiObserver).getUsageClamp() : null,
        businessRejection: () => upstreamGemini
          ? (observer as GeminiObserver).businessRejection
          : (observer as OpenAIStreamObserver).businessRejection,
        upstreamRequestId,
      };
    }
    if (upstreamStreaming) {
      if (response.body === null) throw upstreamError(502, 'Upstream response body is missing', 'bad_response_body');
      const observer = new OpenAIStreamObserver('image', channelType);
      return {
        status: response.status,
        headers: responseHeaders,
        body: null,
        stream: this.streamResponse(response.body, requestSignal, observer, false, undefined, true, context?.onFirstResponse),
        getUsage: () => observer.getUsage(),
        getResponseText: () => observer.getResponseText(),
        getOutcome: () => observer.getOutcome(),
        getImageCount: () => observer.getImageCount(),
        getToolCounts: () => observer.getToolCounts(),
        getStreamFinished: () => observer.isFinished(),
        businessRejection: () => (observer as OpenAIStreamObserver).businessRejection,
        upstreamRequestId,
      };
    }

    const compact = endpoint === 'responses/compact';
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
      throw upstreamError(compact ? 500 : 502, 'Invalid upstream JSON response', 'bad_response_body');
    }

    if (channelType === CHANNEL_TYPE_OPENROUTER &&
      (endpoint === 'chat/completions' || endpoint === 'completions')) {
      let otherSettings: ReturnType<typeof parseChannelOtherSettings>;
      try {
        otherSettings = parseChannelOtherSettings(unmarshal(channel.settings ?? '{}'));
      } catch {
        otherSettings = parseChannelOtherSettings({});
      }
      if (otherSettings.isOpenRouterEnterprise()) {
        if (!isRecord(payload) || payload.success !== true || !Object.hasOwn(payload, 'data')) {
          throw upstreamError(502, 'OpenRouter enterprise response success=false');
        }
        payload = payload.data;
        responseBody = Buffer.from(marshal(payload));
      }
    }
    const rawUsage = isRecord(payload) && isRecord(payload.usage) ? payload.usage : null;
    if (compact) {
      try {
        validateOpenAIResponsesCompactionResponse(payload);
      } catch {
        throw upstreamError(500, 'Invalid upstream JSON response', 'bad_response_body');
      }
      const compaction = parseOpenAIResponsesCompactionResponse(payload);
      const error = getResponsesCompactionOpenAiError(compaction);
      if (error !== null && error.type !== '') {
        throw new RelayError(response.status, {
          message: redactMessage(error.message, secrets),
          type: error.type,
          param: error.param,
          code: error.code,
        }, false, true);
      }
      return {
        status: response.status,
        headers: responseHeaders,
        body: responseBody,
        stream: null,
        getUsage: () => rawUsage,
        getResponseText: () => '',
        getOutcome: () => ({ started: true, failed: false }),
        getImageCount: () => 0,
        getToolCounts: () => null,
        getStreamFinished: () => true,
        upstreamRequestId,
      };
    }
    let protocolObserver: OpenAIStreamObserver | GeminiObserver | null = null;
    if (crossProtocol) {
      if (!isRecord(payload)) throw upstreamError(502, 'Invalid upstream JSON response', 'bad_response_body');
      const source = payload;
      if (upstreamGemini) {
        const geminiObserver = new GeminiObserver('chat');
        geminiObserver.observeNonStream(payload);
        if (geminiObserver.getOutcome().failed) throw upstreamError(502, 'Invalid upstream JSON response', 'bad_response_body');
        protocolObserver = geminiObserver;
      } else {
        const upstreamObserver = new OpenAIStreamObserver(
          observerMode(upstreamEndpoint),
          channelType,
          channelType === CHANNEL_TYPE_AZURE && upstreamEndpoint === 'responses',
        );
        upstreamObserver.observeNonStream(payload);
        const message = upstreamObserver.getErrorMessage();
        if (message !== null) throw upstreamError(502, redactMessage(message, secrets));
        protocolObserver = upstreamObserver;
      }
      const convertedId = typeof source.id === 'string'
        ? source.id
        : typeof source.responseId === 'string' ? source.responseId : undefined;
      try {
        if (claudeToChat) payload = openAIResponseToClaude(source, usageFromJson(source.usage));
        else if (claudeToResponses) payload = responsesResponseToClaude(source, convertedId);
        else if (claudeToGemini) payload = geminiResponseToClaude(source, { model, promptTokens: estimatedPromptTokens });
        else if (chatToGemini) payload = geminiResponseToOpenAIChat(source, convertedId, 0, { model, promptTokens: estimatedPromptTokens });
        else if (responsesToGemini) payload = geminiResponseToOpenAIResponses(source, convertedId, 0, { model, promptTokens: estimatedPromptTokens });
        else if (geminiToChat) payload = openAIChatResponseToGemini(source, { model, promptTokens: estimatedPromptTokens });
        else if (geminiToResponses) payload = responsesResponseToGemini(source, { model, promptTokens: estimatedPromptTokens });
        else payload = chatToResponses
          ? responsesResponseToChat(source, convertedId)
          : chatResponseToResponses(source, convertedId);
      } catch (error) {
        throw upstreamError(502, error instanceof Error ? error.message : 'Invalid upstream conversion response');
      }
      responseBody = Buffer.from(marshal(payload));
    }
    if (
      channelType === CHANNEL_TYPE_XAI &&
      (endpoint === 'chat/completions' || endpoint === 'completions' || endpoint === 'edits') &&
      isRecord(payload) && isRecord(payload.usage)
    ) {
      payload = { ...payload, usage: normalizeXaiTextUsage(payload.usage) };
      responseBody = Buffer.from(marshal(payload));
    }
    if (channelType === CHANNEL_TYPE_ALI && endpoint === 'embeddings' && isAliMultimodalEmbeddingModel(model)) {
      payload = normalizeAliMultimodalEmbeddingResponse(payload, model, estimatedPromptTokens, secrets);
      responseBody = Buffer.from(marshal(payload));
    } else if (endpoint === 'rerank') {
      if (sglangRerank) {
        payload = normalizeSglangRerankResponse(payload, request, estimatedPromptTokens);
        responseBody = Buffer.from(marshal(payload));
      } else if (channelType === CHANNEL_TYPE_XINFERENCE) {
        payload = normalizeXinferenceRerankResponse(payload, request, estimatedPromptTokens);
      } else {
        payload = channelType === CHANNEL_TYPE_ALI
          ? normalizeAliRerankResponse(payload, response.status, secrets)
          : channelType === CHANNEL_TYPE_SILICONFLOW
            ? normalizeSiliconFlowRerankResponse(payload)
            : normalizeRerankResponse(payload);
      }
      responseBody = Buffer.from(marshal(payload));
    } else if (endpoint === 'completions' || endpoint === 'moderations' || endpoint === 'edits' ||
      (channelType === CHANNEL_TYPE_OPENROUTER && endpoint === 'chat/completions') ||
      (channelType === CHANNEL_TYPE_ALI && (endpoint === 'chat/completions' || endpoint === 'embeddings'))) {
      const normalized = withOpenAITextUsageFallback(payload, model, estimatedPromptTokens, endpoint);
      if (normalized !== null) {
        payload = normalized;
        responseBody = Buffer.from(marshal(payload));
      }
    }
    const observer = new OpenAIStreamObserver(
      image ? 'image' : observerMode(endpoint),
      channelType,
      channelType === CHANNEL_TYPE_AZURE && endpoint === 'responses',
    );
    observer.observeNonStream(payload);
    const message = observer.getErrorMessage();
    if (message !== null) {
      throw upstreamError(502, redactMessage(message, secrets));
    }
    return {
      status: response.status,
      headers: streaming && image ? { ...responseHeaders, 'content-type': 'text/event-stream' } : responseHeaders,
      body: responseBody,
      stream: streaming && image && isRecord(payload)
        ? imageJsonAsStream(payload, observer, endpoint === 'images/edits')
        : null,
      getUsage: () => protocolObserver === null
        ? observer.getUsage()
        : protocolObserver instanceof GeminiObserver
          ? marshalUsage(protocolObserver.finalizeUsage(model, estimatedPromptTokens))
          : protocolObserver.getUsage(),
      getRawUsage: () => protocolObserver instanceof GeminiObserver
        ? marshalUsage(protocolObserver.finalizeUsage(model, estimatedPromptTokens))
        : rawUsage,
      getResponseText: () => protocolObserver?.getResponseText() ?? observer.getResponseText(),
      getOutcome: () => protocolObserver?.getOutcome() ?? observer.getOutcome(),
      getImageCount: () => observer.getImageCount(),
      getToolCounts: () => protocolObserver?.getToolCounts() ?? observer.getToolCounts(),
      getStreamFinished: () => protocolObserver?.isFinished() ?? observer.isFinished(),
      getUsageClamp: () => protocolObserver instanceof GeminiObserver ? protocolObserver.getUsageClamp() : null,
      businessRejection: () => protocolObserver instanceof GeminiObserver
        ? protocolObserver.businessRejection
        : protocolObserver?.businessRejection === true || observer.businessRejection,
      upstreamRequestId,
    };
  }

  private async resolveRemoteMedia(
    source: string,
    declaredMimeType: string,
    signal: AbortSignal,
  ): Promise<{ data: string; mimeType: string }> {
    try {
      let target = new URL(source);
      const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
      for (let redirects = 0; redirects <= 3; redirects += 1) {
        assertPublicMediaUrl(target);
        const addresses = await publicMediaAddresses(target);
        const response = await requestPinnedMedia(target, addresses, requestSignal);
        if ([301, 302, 303, 307, 308].includes(response.statusCode ?? 0)) {
          const location = response.headers.location;
          response.destroy();
          if (location === undefined) throw new Error('missing redirect');
          target = new URL(location, target);
          continue;
        }
        if (response.statusCode === undefined || response.statusCode < 200 || response.statusCode >= 300) {
          response.destroy();
          throw new Error('media download failed');
        }
        const maxBytes = Math.max(1, this.maxFileDownloadMb) * 1024 * 1024;
        const declaredLength = Number(response.headers['content-length'] ?? '0');
        if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
          response.destroy();
          throw new Error('media too large');
        }
        const chunks: Buffer[] = [];
        let size = 0;
        try {
          for await (const chunk of response) {
            size += chunk.length;
            if (size > maxBytes) throw new Error('media too large');
            chunks.push(Buffer.from(chunk));
          }
        } finally {
          response.destroy();
        }
        const bytes = Buffer.concat(chunks, size);
        const headerMime = response.headers['content-type']?.split(';', 1)[0].trim().toLowerCase() ?? '';
        return {
          data: bytes.toString('base64'),
          mimeType: headerMime !== '' && headerMime !== 'application/octet-stream'
            ? headerMime : detectMediaMimeType(bytes) || declaredMimeType || 'application/octet-stream',
        };
      }
      throw new Error('too many redirects');
    } catch {
      throw new Error('remote media could not be loaded');
    }
  }

  async forwardRaw(
    channel: Channel,
    input: ParamOverrideRequestContext & {
      endpoint: OpenAIRawEndpoint;
      request: Record<string, unknown>;
      rawBody: string;
      originModel: string;
      upstreamModel: string;
      requestPath: string;
      onUpstreamOrigin?: (origin: string) => void;
      onFinalRelayFormat?: (format: string) => void;
      onFirstResponse?: () => void;
      requestPlugins?: RequestPluginTransportState;
    },
    signal: AbortSignal,
  ): Promise<RawUpstreamTransportResult> {
    const finalRelayFormat = openAIEndpointRelayFormat(input.endpoint);
    input.onFinalRelayFormat?.(finalRelayFormat);
    const pluginRoute = providerPluginRelayRoute(this.providerPlugins, channel, input.requestPath, input.originModel);
    const target = rawUpstreamTarget(channel, input, pluginRoute?.route ?? null);
    const modelMapped = input.originModel !== input.upstreamModel;
    let outbound = modelMapped ? { ...input.request, model: input.upstreamModel } : input.request;
    const initialOutbound = marshal(outbound);
    if (input.requestPlugins !== undefined) {
      outbound = await runRequestPluginOutbound(
        input.requestPlugins,
        target.headers,
        outbound,
        finalRelayFormat,
        signal,
      );
    }
    const outboundChanged = marshal(outbound) !== initialOutbound;
    let runtimeHeaders: Record<string, unknown> | undefined;
    try {
      const overridden = applyRelayParamOverride(outbound, {
        ...input,
        paramOverride: input.paramOverride ?? channel.param_override,
        headerOverride: input.headerOverride ?? channel.header_override,
      });
      if (overridden !== undefined) {
        outbound = overridden.body;
        runtimeHeaders = overridden.headerOverride;
        validateOutboundBillingFields(outbound);
      }
    } catch (error) {
      throw paramOverrideError(error);
    }
    applyRawHeaderOverrides(target.headers, channel, input.clientHeaders, runtimeHeaders);
    const preserveRawBody = runtimeHeaders === undefined && !modelMapped && !outboundChanged;
    const body = preserveRawBody ? input.rawBody : marshal(outbound);
    if (input.requestPlugins !== undefined) {
      await runRequestPluginEgress(
        input.requestPlugins,
        target.headers,
        outbound,
        signal,
      );
    }
    collectRawHeaderSecrets(target);
    input.onUpstreamOrigin?.(new URL(target.url).origin);
    const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]);
    let response: Response;
    try {
      response = (await sendProviderPluginRelay(this.providerPlugins, channel, pluginRoute, {
        url: target.url,
        method: 'POST',
        headers: target.headers,
        body,
        model: input.upstreamModel,
        path: input.requestPath,
        stream: false,
        authHeaderName: pluginRoute?.route.auth?.name,
        keyLine: channel.key ?? undefined,
        signal: requestSignal,
      })) ?? await fetch(target.url, {
        method: 'POST',
        headers: target.headers,
        body,
        signal: requestSignal,
      });
    } catch {
      throw upstreamError(500, 'upstream error: do request failed', 'do_request_failed');
    }
    input.onFirstResponse?.();

    const responseHeaders: Record<string, string> = {};
    response.headers.forEach((value, name) => {
      responseHeaders[name] = value;
    });
    const upstreamRequestId = response.headers.get('x-request-id') ?? response.headers.get('request-id') ?? '';
    if (!response.ok) {
      const errorBody = await readErrorBody(response.body);
      const error = upstreamErrorDetails(errorBody, response.status, target.secrets);
      throw upstreamError(response.status, error.message, error.code, false, error.type);
    }

    let responseBody: Buffer;
    try {
      responseBody = Buffer.from(await response.arrayBuffer());
    } catch {
      throw upstreamError(500, 'Upstream request failed', 'read_response_body_failed');
    }
    return { status: response.status, headers: responseHeaders, body: responseBody, upstreamRequestId };
  }

  async forwardForm(
    channel: OpenAIChannel,
    model: string,
    input: {
      request: Record<string, unknown> | null;
      form: FormData | null;
      rawBody?: Buffer;
      passThroughBody?: boolean;
    },
    signal: AbortSignal,
    endpoint: OpenAIFormEndpoint,
    streaming: boolean,
    apiVersion?: string,
    originModel?: string,
    context?: OpenAIRequestContext,
  ): Promise<UpstreamTransportResult> {
    const channelType = channel.type ?? CHANNEL_TYPE_OPENAI;
    const relayPath = `/v1/${endpoint}`;
    const pluginRoute = providerPluginRelayRoute(this.providerPlugins, channel, relayPath, originModel ?? String(input.request?.model ?? model));
    const advancedRoute = pluginRoute?.route ?? (isAdvancedCustomChannel(channelType)
      ? resolveAdvancedCustomRoute(channel, relayPath, originModel ?? String(input.request?.model ?? model))
      : null);
    if (advancedRoute !== null && !advancedRoute.isNative()) {
      throw invalidRequest(`advanced custom converter ${advancedRoute.converter} is not implemented`);
    }
    const finalRelayFormat = openAIEndpointRelayFormat(endpoint);
    context?.onFinalRelayFormat?.(finalRelayFormat);
    let url = upstreamUrl(
      channel,
      endpoint,
      model,
      apiVersion,
      this.azureDefaultApiVersion,
      advancedRoute,
      context?.requestUrl,
    );
    const multipart = input.form !== null;
    const rawFormBody = input.rawBody;
    const passthroughBody = input.passThroughBody === true && rawFormBody !== undefined;
    const headers = requestHeaders(channel, streaming, context?.clientHeaders, !multipart || passthroughBody);
    const secrets = requestSecrets(channel, headers);
    if (advancedRoute !== null) {
      const auth = applyAdvancedCustomRouteAuth(channel, advancedRoute, url, headers);
      url = auth.url;
      secrets.push(...auth.secrets);
    }
    let body: string | FormData | Buffer;
    let runtimeHeaders: Record<string, unknown> | undefined;
    let outbound: Record<string, unknown> | null = { ...(input.request ?? {}), model };
    if (context?.requestPlugins !== undefined) {
      const rawPluginBody = multipart
        ? input.rawBody?.toString('utf8') ?? ''
        : passthroughBody ? context.rawBody : undefined;
      outbound = await runRequestPluginOutbound(
        context.requestPlugins,
        headers,
        outbound,
        finalRelayFormat,
        signal,
        rawPluginBody,
      );
    }
    if (passthroughBody) {
      body = rawFormBody;
    } else if (input.form !== null) {
      if (endpoint === 'images/edits') {
        body = imageEditForm(input.form, model);
      } else {
        const form = new FormData();
        form.set('model', model);
        for (const [name, value] of input.form.entries()) {
          if (name === 'model' || name === 'file' || value instanceof File) continue;
          form.append(name, value);
        }
        const file = input.form.getAll('file').find((value): value is File => value instanceof File);
        if (file === undefined) throw invalidRequest('file is required', 'file');
        form.append('file', file, file.name);
        body = form;
      }
    } else {
      if (context?.skipDisabledFields !== true) outbound = removeDisabledFields(channel, outbound);
      try {
        const overridden = applyRelayParamOverride(outbound, {
          ...context,
          originModel: originModel ?? context?.originModel,
          upstreamModel: model,
          paramOverride: context?.paramOverride ?? channel.param_override,
          headerOverride: context?.headerOverride ?? channel.header_override,
        });
        if (overridden !== undefined) {
          outbound = overridden.body;
          runtimeHeaders = overridden.headerOverride;
          validateOutboundBillingFields(outbound);
        }
      } catch (error) {
        throw paramOverrideError(error);
      }
      try {
        body = marshal(outbound);
      } catch {
        throw internalError();
      }
    }
    if (runtimeHeaders === undefined) applyHeaderOverrides(headers, channel, context?.clientHeaders);
    else applyHeaderOverrideValues(headers, runtimeHeaders, channel.key, context?.clientHeaders);
    if (multipart && !passthroughBody) headers.delete('content-type');
    if (context?.requestPlugins !== undefined) {
      const rawPluginBody = multipart
        ? input.rawBody?.toString('utf8') ?? ''
        : passthroughBody ? context.rawBody ?? input.rawBody?.toString('utf8') : undefined;
      await runRequestPluginEgress(
        context.requestPlugins,
        headers,
        outbound ?? {},
        signal,
        rawPluginBody,
      );
    }
    secrets.push(...requestSecrets(channel, headers));
    if (context?.beforeRequest !== undefined && outbound !== null) {
      await context.beforeRequest(outbound, passthroughBody ? context.rawBody : undefined);
    }

    context?.onUpstreamOrigin?.(new URL(url).origin);
    const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]);
    let response: Response;
    try {
      const clientFiles = input.form !== null ? pluginRequestForm(input.form, model) : null;
      response = (await sendProviderPluginRelay(this.providerPlugins, channel, pluginRoute, {
        url,
        method: 'POST',
        headers,
        ...(clientFiles === null ? { body: body as Buffer | string } : { form: clientFiles.form, files: clientFiles.files }),
        model,
        path: relayPath,
        stream: streaming,
        authHeaderName: advancedRoute?.auth?.name,
        keyLine: channel.key ?? undefined,
        keyIndex: context?.pluginKeyIndex,
        signal: requestSignal,
        onTools: (tools) => context?.pluginTools !== undefined && addPluginTools(context.pluginTools, tools),
      })) ?? await fetch(url, { method: 'POST', headers, body, signal: requestSignal });
    } catch {
      throw upstreamError(500, 'upstream error: do request failed', 'do_request_failed');
    }
    context?.onFirstResponse?.();

    const responseHeaders: Record<string, string> = {};
    response.headers.forEach((value, name) => {
      responseHeaders[name] = value;
    });
    const upstreamRequestId = response.headers.get('x-request-id') ?? response.headers.get('request-id') ?? '';
    if (!response.ok) {
      const errorBody = await readErrorBody(response.body);
      const error = upstreamErrorDetails(errorBody, response.status, secrets);
      throw upstreamError(response.status, error.message, error.code, false, error.type);
    }

    const upstreamStreaming = responseHeaders['content-type']?.toLowerCase().includes('text/event-stream') === true;
    if (endpoint === 'images/edits' && upstreamStreaming) {
      if (response.body === null) throw upstreamError(502, 'Upstream response body is missing', 'bad_response_body');
      const observer = new OpenAIStreamObserver('image');
      return {
        status: response.status,
        headers: responseHeaders,
        body: null,
        stream: this.streamResponse(response.body, requestSignal, observer, false, undefined, true, context?.onFirstResponse),
        getUsage: () => observer.getUsage(),
        getResponseText: () => observer.getResponseText(),
        getOutcome: () => observer.getOutcome(),
        getImageCount: () => observer.getImageCount(),
        getToolCounts: () => observer.getToolCounts(),
        getStreamFinished: () => observer.isFinished(),
        businessRejection: () => (observer as OpenAIStreamObserver).businessRejection,
        upstreamRequestId,
      };
    }
    if (streaming && upstreamStreaming) {
      if (response.body === null) throw upstreamError(502, 'Upstream response body is missing', 'bad_response_body');
      const observer = new OpenAIStreamObserver('audio');
      return {
        status: response.status,
        headers: responseHeaders,
        body: null,
        stream: this.streamResponse(response.body, requestSignal, observer, false, undefined, true, context?.onFirstResponse),
        getUsage: () => observer.getUsage(),
        getResponseText: () => observer.getResponseText(),
        getOutcome: () => observer.getOutcome(),
        getImageCount: () => observer.getImageCount(),
        getToolCounts: () => observer.getToolCounts(),
        getStreamFinished: () => observer.isFinished(),
        businessRejection: () => (observer as OpenAIStreamObserver).businessRejection,
        upstreamRequestId,
      };
    }

    let responseBody: Buffer;
    try {
      responseBody = Buffer.from(await response.arrayBuffer());
    } catch {
      throw upstreamError(500, 'Upstream request failed', 'read_response_body_failed');
    }
    if (endpoint === 'images/edits') {
      let payload: unknown;
      try {
        payload = unmarshal(responseBody.toString('utf8'));
      } catch {
        throw upstreamError(502, 'Invalid upstream JSON response', 'bad_response_body');
      }
      const observer = new OpenAIStreamObserver('image');
      observer.observeNonStream(payload);
      const message = observer.getErrorMessage();
      if (message !== null) {
        throw upstreamError(502, redactMessage(message, secrets));
      }
      return {
        status: response.status,
        headers: streaming ? { ...responseHeaders, 'content-type': 'text/event-stream' } : responseHeaders,
        body: responseBody,
        stream: streaming && isRecord(payload) ? imageJsonAsStream(payload, observer, true) : null,
        getUsage: () => observer.getUsage(),
        getResponseText: () => observer.getResponseText(),
        getOutcome: () => observer.getOutcome(),
        getImageCount: () => observer.getImageCount(),
        getToolCounts: () => observer.getToolCounts(),
        getStreamFinished: () => observer.isFinished(),
        businessRejection: () => (observer as OpenAIStreamObserver).businessRejection,
        upstreamRequestId,
      };
    }
    if (endpoint !== 'audio/speech') {
      let payload: unknown;
      try {
        payload = unmarshal(responseBody.toString('utf8'));
      } catch {
        payload = {};
      }
      const observer = new OpenAIStreamObserver('audio');
      observer.observeNonStream(payload);
      const message = observer.getErrorMessage();
      if (message !== null) {
        throw upstreamError(502, redactMessage(message, secrets));
      }
      return audioResult(response, responseBody, observer, upstreamRequestId);
    }
    const observer = new OpenAIStreamObserver('audio');
    observer.observeNonStream({});
    return audioResult(response, responseBody, observer, upstreamRequestId);
  }

  private async *streamResponse(
    body: ReadableStream<Uint8Array>,
    signal: AbortSignal,
    observer: StreamObserver,
    rewriteEvents = false,
    eventConverter?: { convert(event: string): string; finish(): string },
    stopOnFinish = true,
    onFirstResponse?: () => void,
  ): AsyncGenerator<Uint8Array> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    const encoder = new TextEncoder();
    const cancelReader = (): void => {
      void reader.cancel().catch(() => {});
    };
    signal.addEventListener('abort', cancelReader, { once: true });
    let pending = '';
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
    // Forwarding the read chunk instead of the event would leak bytes of the
    // event after [DONE], which Go's scanner never reads
    // (relay/helper/stream_scanner.go:317-323).
    const rawRelay = !rewriteEvents && eventConverter === undefined;
    try {
      while (true) {
        signal.throwIfAborted();
        const result = await reader.read();
        signal.throwIfAborted();
        if (result.done) break;

        pending += decoder.decode(result.value, { stream: true });
        let boundary = SSE_EVENT_BOUNDARY.exec(pending);
        let stopped = false;
        while (boundary !== null) {
          const end = boundary.index + boundary[0].length;
          const event = pending.slice(0, boundary.index);
          const consumedEvent = pending.slice(0, end);
          pending = pending.slice(end);
          const forwarded = observer.consume(event);
          markFirstResponse(event);
          if (rawRelay) {
            yield Buffer.from(consumedEvent, 'utf8');
          } else {
            const output = eventConverter === undefined ? forwarded : eventConverter.convert(event);
            if (output !== null && output !== '') {
              yield encoder.encode(output.endsWith('\n\n') ? output : `${output}\n\n`);
            }
          }
          if (rawRelay && stopOnFinish && observer.isFinished()) {
            observer.finishEof();
            stopped = true;
            break;
          }
          boundary = SSE_EVENT_BOUNDARY.exec(pending);
        }
        if (stopped) break;
        if (stopOnFinish && observer.isFinished()) {
          observer.finishEof();
          break;
        }
      }
      pending += decoder.decode();
      if (pending !== '' && !(stopOnFinish && observer.isFinished())) {
        const forwarded = observer.consume(pending);
        markFirstResponse(pending);
        if (rawRelay) yield Buffer.from(pending, 'utf8');
        else {
          const output = eventConverter === undefined ? forwarded : eventConverter.convert(pending);
          if (output !== null && output !== '') {
            yield encoder.encode(output.endsWith('\n\n') ? output : `${output}\n\n`);
          }
        }
      }
      if (eventConverter !== undefined) {
        const output = eventConverter.finish();
        if (output !== '') yield encoder.encode(output.endsWith('\n\n') ? output : `${output}\n\n`);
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

function claudeUpstreamResult(
  result: ClaudeUpstreamResult,
  model: string,
  estimatedPromptTokens: number,
): UpstreamTransportResult {
  const usage = (): Record<string, unknown> => marshalUsage(result.finalizeUsage(model, estimatedPromptTokens));
  return {
    status: result.status,
    headers: result.headers,
    body: result.body,
    stream: result.stream,
    getUsage: usage,
    getRawUsage: usage,
    getResponseText: result.getResponseText,
    getOutcome: result.getOutcome,
    getImageCount: () => 0,
    getToolCounts: () => result.getToolCounts?.() ?? null,
    getStreamFinished: result.getStreamFinished,
    getUsageClamp: result.getUsageClamp,
    businessRejection: result.businessRejection,
    upstreamRequestId: result.upstreamRequestId,
  };
}

export interface MediaAddress {
  address: string;
  family: number;
}

export async function resolveMediaAddresses(url: URL): Promise<MediaAddress[]> {
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  const family = isIP(hostname);
  const addresses: MediaAddress[] = family === 0
    ? await lookup(hostname, { all: true, verbatim: true })
    : [{ address: hostname, family }];
  if (addresses.length === 0) throw new Error('media address lookup returned no addresses');
  return addresses;
}

export async function publicMediaAddresses(url: URL): Promise<MediaAddress[]> {
  const addresses = await resolveMediaAddresses(url);
  if (addresses.some((entry) => !isPublicMediaAddress(entry.address))) throw new Error('non-public media address');
  return addresses;
}

export function requestPinnedMedia(
  target: URL,
  addresses: MediaAddress[],
  signal: AbortSignal,
  method: 'GET' | 'HEAD' | 'POST' = 'GET',
  headers: Record<string, string> = {},
  body?: Buffer,
): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const pinnedLookup: LookupFunction = (_hostname, options, callback) => {
      if (options.all) callback(null, addresses);
      else callback(null, addresses[0].address, addresses[0].family);
    };
    const send = target.protocol === 'https:' ? httpsRequest : httpRequest;
    const request = send(target, { method, headers, signal, lookup: pinnedLookup }, resolve);
    request.once('error', reject);
    if (body === undefined) request.end();
    else request.end(body);
  });
}

export function assertPublicMediaUrl(url: URL): void {
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username !== '' || url.password !== '') {
    throw new Error('invalid media URL');
  }
}

export function isPublicMediaAddress(address: string): boolean {
  const normalized = address.toLowerCase().split('%', 1)[0];
  if (isIP(normalized) === 4) return isPublicIPv4(normalized);
  if (isIP(normalized) !== 6) return false;
  if (normalized.startsWith('::ffff:')) {
    const ipv4 = normalized.slice('::ffff:'.length);
    return isIP(ipv4) === 4 && isPublicIPv4(ipv4);
  }
  const value = ipv6Value(normalized);
  if (value < 0x2000_0000_0000_0000_0000_0000_0000_0000n ||
      value > 0x3fff_ffff_ffff_ffff_ffff_ffff_ffff_ffffn) return false;
  return !hasIPv6Prefix(value, '2001::', 23) &&
    !hasIPv6Prefix(value, '2002::', 16) &&
    !hasIPv6Prefix(value, '3fff::', 20);
}

function ipv6Value(address: string): bigint {
  const halves = address.split('::');
  const head = halves[0] === '' ? [] : halves[0].split(':').map((part) => Number.parseInt(part, 16));
  const tail = halves.length === 1 || halves[1] === '' ? [] : halves[1].split(':').map((part) => Number.parseInt(part, 16));
  const words = halves.length === 1
    ? head
    : [...head, ...Array<number>(8 - head.length - tail.length).fill(0), ...tail];
  return words.reduce((value, word) => (value << 16n) | BigInt(word), 0n);
}

function hasIPv6Prefix(value: bigint, network: string, prefixLength: number): boolean {
  const shift = BigInt(128 - prefixLength);
  return (value >> shift) === (ipv6Value(network) >> shift);
}

function isPublicIPv4(address: string): boolean {
  const [a, b] = address.split('.').map(Number);
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && (b === 0 || b === 2 || b === 168)) return false;
  if (a === 198 && (b === 18 || b === 19 || b === 51)) return false;
  if (a === 203 && (b === 0 || b === 113)) return false;
  return true;
}

function detectMediaMimeType(bytes: Buffer): string {
  if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.subarray(0, 6).toString('ascii') === 'GIF87a' || bytes.subarray(0, 6).toString('ascii') === 'GIF89a') return 'image/gif';
  if (bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  if (bytes.subarray(0, 5).toString('ascii') === '%PDF-') return 'application/pdf';
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return 'text/plain';
  } catch {
    return '';
  }
}

function audioResult(
  response: Response,
  body: Buffer,
  observer: OpenAIStreamObserver,
  upstreamRequestId: string,
): UpstreamTransportResult {
  const headers: Record<string, string> = {};
  response.headers.forEach((value, name) => {
    headers[name] = value;
  });
  return {
    status: response.status,
    headers,
    body,
    stream: null,
    getUsage: () => observer.getUsage(),
    getResponseText: () => observer.getResponseText(),
    getOutcome: () => observer.getOutcome(),
    getImageCount: () => observer.getImageCount(),
    getToolCounts: () => observer.getToolCounts(),
    getStreamFinished: () => observer.isFinished(),
    upstreamRequestId,
  };
}

function isImageEndpoint(endpoint: OpenAIEndpoint): endpoint is 'images/generations' | 'images/edits' {
  return endpoint === 'images/generations' || endpoint === 'images/edits';
}

function observerMode(endpoint: OpenAIEndpoint): 'chat' | 'completion' | 'responses' | 'image' {
  if (isImageEndpoint(endpoint)) return 'image';
  if (endpoint === 'responses' || endpoint === 'responses/compact') return 'responses';
  if (endpoint === 'completions') return 'completion';
  return 'chat';
}

function imageEditForm(input: FormData, model: string): FormData {
  const form = new FormData();
  form.set('model', model);
  for (const [name, value] of input.entries()) {
    if (name !== 'model' && typeof value === 'string') form.append(name, value);
  }

  let images = input.getAll('image').filter((value): value is File => value instanceof File);
  if (images.length === 0) {
    images = input.getAll('image[]').filter((value): value is File => value instanceof File);
  }
  if (images.length === 0) {
    for (const name of input.keys()) {
      if (!name.startsWith('image[')) continue;
      images.push(...input.getAll(name).filter((value): value is File => value instanceof File));
    }
  }
  if (images.length === 0) throw invalidRequest('image is required', 'image');
  const imageField = images.length > 1 ? 'image[]' : 'image';
  for (const image of images) form.append(imageField, imageWithMimeType(image), image.name);

  for (const field of ['mask', 'markup']) {
    const file = input.getAll(field).find((value): value is File => value instanceof File);
    if (file !== undefined) form.append(field, imageWithMimeType(file), file.name);
  }
  return form;
}

function imageWithMimeType(file: File): File {
  const filename = file.name.toLowerCase();
  const dot = filename.lastIndexOf('.');
  const extension = dot === -1 ? '' : filename.slice(dot + 1);
  const type = extension.startsWith('jp')
    ? 'image/jpeg'
    : extension === 'webp' ? 'image/webp' : 'image/png';
  return new File([file], file.name, { type });
}

function aliTextRequest(request: Record<string, unknown>, model: string): Record<string, unknown> {
  const outbound = { ...request };
  const normalizedModel = model.toLowerCase();
  if (!(/^(qwen|qwq)/.test(normalizedModel) || /\/(qwen|qwq)/.test(normalizedModel))) {
    delete outbound.thinking_budget;
  }
  if (typeof outbound.top_p === 'number') {
    if (outbound.top_p >= 1) outbound.top_p = 0.99;
    else if (outbound.top_p <= 0) outbound.top_p = 0.01;
  }
  return outbound;
}

function isAliMultimodalEmbeddingModel(model: string): boolean {
  return model.includes('vl-embedding') || model.includes('embedding-vision') || model.startsWith('multimodal-embedding');
}

function aliMultimodalEmbeddingRequest(request: Record<string, unknown>): Record<string, unknown> {
  let items: unknown[];
  if (typeof request.input === 'string') items = [request.input];
  else if (Array.isArray(request.input)) items = request.input;
  else throw invalidRequest('embedding input is empty or has an unsupported type');
  if (items.length === 0) throw invalidRequest('embedding input is empty');

  const contents: Record<string, unknown>[] = [];
  for (const item of items) {
    if (typeof item === 'string') {
      contents.push(item === '' ? {} : { text: item });
      continue;
    }
    if (!isRecord(item)) throw invalidRequest('unsupported embedding input item type');
    const type = typeof item.type === 'string' ? item.type : '';
    if (type === '') throw invalidRequest("multimodal input item missing required 'type' field");
    if (type === 'text') {
      const text = typeof item.text === 'string' ? item.text : '';
      contents.push(text === '' ? {} : { text });
      continue;
    }
    if (type !== 'image_url' && type !== 'video_url') throw invalidRequest(`unsupported multimodal input type: ${type}`);
    if (!isRecord(item[type])) throw invalidRequest(`invalid ${type} format`);
    const url = item[type].url;
    if (typeof url !== 'string' || url === '') throw invalidRequest(`${type}.url is required`);
    contents.push({ [type === 'image_url' ? 'image' : 'video']: url });
  }
  const outbound: Record<string, unknown> = {
    model: request.model,
    input: { contents },
  };
  if (request.dimensions !== undefined && request.dimensions !== null) {
    outbound.parameters = { dimension: request.dimensions };
  }
  return outbound;
}

function aliRerankRequest(request: Record<string, unknown>): Record<string, unknown> {
  const parameters: Record<string, unknown> = {
    return_documents: request.return_documents === undefined || request.return_documents === null
      ? true
      : request.return_documents,
  };
  if (request.top_n !== undefined && request.top_n !== null) parameters.top_n = request.top_n;
  return {
    model: request.model,
    input: { query: request.query, documents: request.documents },
    parameters,
  };
}

function normalizeAliMultimodalEmbeddingResponse(
  value: unknown,
  model: string,
  estimatedPromptTokens: number,
  secrets: string[],
): Record<string, unknown> {
  if (!isRecord(value)) throw upstreamError(502, 'Invalid upstream JSON response', 'bad_response_body');
  if (typeof value.code === 'string' && value.code !== '') {
    const message = typeof value.message === 'string' ? value.message : '';
    throw upstreamError(500, redactMessage(message, secrets), value.code);
  }
  const output = isRecord(value.output) ? value.output : {};
  const rawEmbeddings = output.embeddings ?? [];
  if (!Array.isArray(rawEmbeddings)) throw upstreamError(502, 'Invalid upstream embedding response');
  const data = rawEmbeddings.map((item) => {
    if (!isRecord(item)) throw upstreamError(502, 'Invalid upstream embedding response');
    const index = item.index ?? 0;
    const embedding = item.embedding ?? null;
    if (!Number.isInteger(index) || (embedding !== null &&
      (!Array.isArray(embedding) || !embedding.every((part) => typeof part === 'number' && Number.isFinite(part))))) {
      throw upstreamError(502, 'Invalid upstream embedding response');
    }
    return { object: 'embedding', index, embedding };
  });
  const rawUsage = isRecord(value.usage) ? value.usage : {};
  const input = aliTokenCount(rawUsage.input_tokens);
  const details = isRecord(rawUsage.input_tokens_details) ? rawUsage.input_tokens_details : null;
  const image = aliTokenCount(details === null ? rawUsage.image_tokens : details.image_tokens);
  const text = details === null ? input : aliTokenCount(details.text_tokens);
  const usage = emptyUsage();
  usage.promptTokens = quotaFromFloatChecked(details === null ? input + image : input)[0];
  usage.inputTokens = usage.promptTokens;
  if (usage.promptTokens === 0) usage.promptTokens = quotaFromFloatChecked(estimatedPromptTokens)[0];
  usage.inputTokens = usage.promptTokens;
  usage.totalTokens = usage.promptTokens;
  usage.promptTokensDetails.textTokens = text;
  usage.promptTokensDetails.imageTokens = image;
  return { object: 'list', data, model, usage: marshalUsage(usage) };
}

function aliTokenCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? quotaFromFloatChecked(Math.floor(value))[0]
    : 0;
}

function normalizeAliRerankResponse(value: unknown, status: number, secrets: string[]): Record<string, unknown> {
  if (!isRecord(value)) throw upstreamError(502, 'Invalid upstream JSON response', 'bad_response_body');
  if (typeof value.code === 'string' && value.code !== '') {
    const message = typeof value.message === 'string' ? value.message : '';
    throw upstreamError(status, redactMessage(message, secrets), value.code);
  }
  const output = isRecord(value.output) ? value.output : {};
  const rawUsage = isRecord(value.usage) ? value.usage : {};
  const usage = emptyUsage();
  usage.promptTokens = aliTokenCount(rawUsage.total_tokens);
  usage.totalTokens = usage.promptTokens;
  return { results: normalizeRerankResults(output.results), usage: marshalUsage(usage) };
}

function normalizeRerankResponse(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw upstreamError(502, 'Invalid upstream rerank response');
  if (value.usage !== undefined && value.usage !== null && !isRecord(value.usage)) {
    throw upstreamError(502, 'Invalid upstream rerank response');
  }
  const usage = usageFromJson(value.usage);
  usage.promptTokens = usage.totalTokens;
  return { results: normalizeRerankResults(value.results), usage: marshalUsage(usage) };
}

function normalizeSglangRerankResponse(
  value: unknown,
  request: Record<string, unknown>,
  estimatedPromptTokens: number,
): Record<string, unknown> {
  if (!Array.isArray(value)) throw upstreamError(502, 'Invalid SGLang rerank response');
  const documents = Array.isArray(request.documents) ? request.documents : [];
  const results = value.map((item) => {
    if (!isRecord(item)) throw upstreamError(502, 'Invalid SGLang rerank result');
    const index = item.index;
    const score = item.score;
    if (!Number.isInteger(index) || typeof index !== 'number' || index < 0 || index >= documents.length ||
      typeof score !== 'number' || !Number.isFinite(score)) {
      throw upstreamError(502, 'Invalid SGLang rerank result');
    }
    const result: Record<string, unknown> = { index, relevance_score: score };
    if (request.return_documents === true) result.document = { text: documents[index] };
    return result;
  });
  const usage = emptyUsage();
  usage.promptTokens = estimatedPromptTokens;
  usage.totalTokens = estimatedPromptTokens;
  return { results, usage: marshalUsage(usage) };
}

function normalizeXinferenceRerankResponse(
  value: unknown,
  request: Record<string, unknown>,
  estimatedPromptTokens: number,
): Record<string, unknown> {
  if (!isRecord(value)) throw upstreamError(502, 'Invalid upstream rerank response');
  const rawResults = value.results ?? [];
  if (!Array.isArray(rawResults)) throw upstreamError(502, 'Invalid upstream rerank response');
  const returnDocuments = request.return_documents === true;
  const documents = Array.isArray(request.documents) ? request.documents : [];
  const results = rawResults.map((item) => {
    if (!isRecord(item)) throw upstreamError(502, 'Invalid upstream rerank response');
    const index = item.index ?? 0;
    const score = item.relevance_score ?? 0;
    if (!Number.isInteger(index) || typeof score !== 'number' || !Number.isFinite(score)) {
      throw upstreamError(502, 'Invalid upstream rerank response');
    }
    const result: Record<string, unknown> = { index, relevance_score: score };
    if (returnDocuments) {
      const document = item.document === '' ? documents[index as number] : item.document;
      if (document !== undefined && document !== null) result.document = document;
    }
    return result;
  });
  const usage = emptyUsage();
  usage.promptTokens = estimatedPromptTokens;
  usage.totalTokens = estimatedPromptTokens;
  return { results, usage: marshalUsage(usage) };
}

function normalizeSiliconFlowRerankResponse(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw upstreamError(502, 'Invalid upstream rerank response');
  if (value.meta !== undefined && value.meta !== null && !isRecord(value.meta)) {
    throw upstreamError(502, 'Invalid upstream rerank response');
  }
  const tokens = isRecord(value.meta) ? value.meta.tokens : undefined;
  if (tokens !== undefined && tokens !== null && !isRecord(tokens)) {
    throw upstreamError(502, 'Invalid upstream rerank response');
  }
  const input = readSiliconFlowToken(isRecord(tokens) ? tokens.input_tokens : undefined);
  const output = readSiliconFlowToken(isRecord(tokens) ? tokens.output_tokens : undefined);
  if (input === null || output === null) throw upstreamError(502, 'Invalid upstream rerank response');
  const total = input + output;
  if (!Number.isSafeInteger(total)) throw upstreamError(502, 'Invalid upstream rerank response');
  const usage = emptyUsage();
  usage.promptTokens = input;
  usage.completionTokens = output;
  usage.totalTokens = total;
  return { results: normalizeRerankResults(value.results), usage: marshalUsage(usage) };
}

function readSiliconFlowToken(value: unknown): number | null {
  if (value === undefined || value === null) return 0;
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value as number : null;
}

function normalizeRerankResults(value: unknown): unknown {
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value)) throw upstreamError(502, 'Invalid upstream rerank response');
  return value.map((item) => {
    if (!isRecord(item)) throw upstreamError(502, 'Invalid upstream rerank response');
    const index = item.index === undefined || item.index === null ? 0 : item.index;
    const score = item.relevance_score === undefined || item.relevance_score === null ? 0 : item.relevance_score;
    if (!Number.isInteger(index) || typeof score !== 'number') {
      throw upstreamError(502, 'Invalid upstream rerank response');
    }
    const result: Record<string, unknown> = { index, relevance_score: score };
    if (item.document !== undefined && item.document !== null) result.document = item.document;
    return result;
  });
}

function withOpenAITextUsageFallback(
  value: unknown,
  model: string,
  estimatedPromptTokens: number,
  endpoint: OpenAIEndpoint,
): Record<string, unknown> | null {
  if (!isRecord(value)) return null;
  const upstreamUsage = usageFromJson(value.usage);
  if (upstreamUsage.promptTokens !== 0) return null;
  const usage = emptyUsage();
  usage.promptTokens = estimatedPromptTokens;
  usage.completionTokens = upstreamUsage.completionTokens;
  if (endpoint === 'chat/completions' && usage.completionTokens === 0) {
    usage.completionTokens = Math.min(2_147_483_647, count(model, chatResponseText(value)));
  }
  usage.totalTokens = usage.promptTokens + usage.completionTokens;
  return { ...value, usage: marshalUsage(usage) };
}

function parseCodexOAuthKey(raw: string | null): { accessToken: string; accountId: string } {
  const key = raw?.trim() ?? '';
  if (!key.startsWith('{')) throw invalidRequest('Invalid Codex OAuth key');
  let value: unknown;
  try {
    value = unmarshal(key);
  } catch {
    throw invalidRequest('Invalid Codex OAuth key');
  }
  if (!isRecord(value) || typeof value['access_token'] !== 'string' || typeof value['account_id'] !== 'string') {
    throw invalidRequest('Invalid Codex OAuth key');
  }
  const accessToken = value['access_token'].trim();
  const accountId = value['account_id'].trim();
  if (accessToken === '' || accountId === '') throw invalidRequest('Invalid Codex OAuth key');
  return { accessToken, accountId };
}

function codexResponsesRequest(
  channel: OpenAIChannel,
  request: Record<string, unknown>,
  compact: boolean,
): Record<string, unknown> {
  let settings: ReturnType<typeof parseChannelSettings>;
  try {
    settings = parseChannelSettings(unmarshal(channel.setting ?? '{}'));
  } catch {
    settings = parseChannelSettings({});
  }
  const outbound = { ...request };
  const systemPrompt = typeof settings.system_prompt === 'string' ? settings.system_prompt : '';
  const instructions = outbound.instructions;
  if (systemPrompt !== '') {
    if (instructions === undefined || instructions === '') {
      outbound.instructions = systemPrompt;
    } else if (settings.system_prompt_override === true) {
      outbound.instructions = typeof instructions === 'string' && instructions.trim() !== ''
        ? `${systemPrompt}\n${instructions}`
        : systemPrompt;
    }
  }
  if (outbound.instructions === undefined || outbound.instructions === '') outbound.instructions = '';
  if (compact) return outbound;
  outbound.store = false;
  delete outbound.max_output_tokens;
  delete outbound.temperature;
  delete outbound.frequency_penalty;
  delete outbound.presence_penalty;
  return outbound;
}

function applyChannelSystemPrompt(channel: OpenAIChannel, request: Record<string, unknown>): Record<string, unknown> {
  let settings: ReturnType<typeof parseChannelSettings>;
  try {
    settings = parseChannelSettings(unmarshal(channel.setting ?? '{}'));
  } catch {
    settings = parseChannelSettings({});
  }
  const systemPrompt = typeof settings.system_prompt === 'string' ? settings.system_prompt : '';
  if (systemPrompt === '' || !Array.isArray(request.messages)) return request;
  const messages = request.messages;
  const index = messages.findIndex((message) =>
    isRecord(message) && message.role === 'system' &&
    (!Array.isArray(message.tools) || message.tools.length === 0),
  );
  const outbound = { ...request };
  if (index < 0) {
    outbound.messages = [{ role: 'system', content: systemPrompt }, ...messages];
    return outbound;
  }
  if (settings.system_prompt_override !== true) return outbound;
  const message = messages[index];
  if (!isRecord(message)) return outbound;
  const updated = { ...message };
  if (typeof message.content === 'string') updated.content = `${systemPrompt}\n${message.content}`;
  else if (Array.isArray(message.content)) {
    updated.content = [{ type: 'text', text: systemPrompt }, ...message.content];
  } else return outbound;
  outbound.messages = messages.map((item, position) => position === index ? updated : item);
  return outbound;
}

function rawUpstreamTarget(
  channel: Channel,
  input: {
    endpoint: OpenAIRawEndpoint;
    originModel: string;
    upstreamModel: string;
    requestPath: string;
    requestUrl?: string;
    clientHeaders?: Record<string, string>;
  },
  pluginRoute: AdvancedCustomRoute | null = null,
): { url: string; headers: Headers; secrets: string[] } {
  const headers = requestHeaders(channel, false, input.clientHeaders);
  const secrets = [channel.key ?? ''];
  const advancedRoute = pluginRoute ?? (isAdvancedCustomChannel(channel.type)
    ? resolveAdvancedCustomRoute(channel, input.requestPath, input.originModel)
    : null);
  if (advancedRoute !== null) {
    if (!advancedRoute.isNative()) throw invalidRequest(`channel does not support request path ${input.requestPath}`);
    let url = resolveRawTarget(channel.base_url, advancedRoute.upstream_path.trim().replaceAll('{model}', input.upstreamModel));
    const auth = applyAdvancedCustomRouteAuth(channel, advancedRoute, url, headers);
    url = auth.url;
    secrets.push(...auth.secrets);
    return { url, headers, secrets: secrets.filter((secret) => secret !== '') };
  }
  let url: string;
  switch (channel.type) {
    case CHANNEL_TYPE_DEEPSEEK:
      if (input.endpoint === 'alpha/search') throw invalidRequest('channel does not support alpha search');
      url = resolveRawTarget(baseUrlOrDefault(channel.base_url, 'https://api.deepseek.com'), `/v1/${input.endpoint}`);
      break;
    case CHANNEL_TYPE_NEWAPI:
    case CHANNEL_TYPE_SUB2API:
      url = resolveRawRequestTarget(channel.base_url, input.requestUrl, `/v1/${input.endpoint}`);
      break;
    case CHANNEL_TYPE_CODEX: {
      if (input.endpoint !== 'alpha/search') throw invalidRequest('channel does not support DeepSeek tools');
      url = resolveRawTarget(baseUrlOrDefault(channel.base_url, 'https://chatgpt.com'), '/backend-api/codex/alpha/search');
      const oauth = parseCodexOAuthKey(channel.key);
      headers.set('Authorization', `Bearer ${oauth.accessToken}`);
      headers.set('chatgpt-account-id', oauth.accountId);
      headers.set('OpenAI-Beta', 'responses=experimental');
      headers.set('originator', 'codex_cli_rs');
      secrets.push(oauth.accessToken, oauth.accountId);
      break;
    }
    default:
      throw invalidRequest(`channel type ${channel.type} does not support ${input.requestPath}`);
  }
  return { url, headers, secrets: secrets.filter((secret) => secret !== '') };
}

function applyRawHeaderOverrides(
  headers: Headers,
  channel: Channel,
  clientHeaders: Record<string, string> | undefined,
  runtimeHeaders: Record<string, unknown> | undefined,
): void {
  if (runtimeHeaders === undefined) applyHeaderOverrides(headers, channel, clientHeaders);
  else applyHeaderOverrideValues(headers, runtimeHeaders, channel.key, clientHeaders);
}

function collectRawHeaderSecrets(target: { headers: Headers; secrets: string[] }): void {
  for (const [name, value] of target.headers) {
    if (name !== 'accept' && name !== 'content-type') target.secrets.push(value);
  }
}

function geminiStreamingUrl(value: string): string {
  const url = new URL(value);
  if (!url.pathname.endsWith(':generateContent')) return value;
  url.pathname = `${url.pathname.slice(0, -':generateContent'.length)}:streamGenerateContent`;
  url.searchParams.set('alt', 'sse');
  return url.toString();
}

/**
 * Go `common.ChannelType2APIType` (common/api_type.go). Channel types that the
 * switch does not name fall back to APITypeOpenAI.
 */
function channelApiType(channelType: number): number {
  if (isAdvancedCustomChannel(channelType)) return 35; // APITypeAdvancedCustom
  switch (channelType) {
    case CHANNEL_TYPE_ANTHROPIC: return 1;
    case CHANNEL_TYPE_GEMINI: return 9;
    case CHANNEL_TYPE_AWS: return 13;
    case CHANNEL_TYPE_JINA: return 16;
    case CHANNEL_TYPE_CLOUDFLARE: return 17;
    case CHANNEL_TYPE_SILICONFLOW: return 18;
    case CHANNEL_TYPE_VERTEX: return 19;
    case CHANNEL_TYPE_DEEPSEEK: return 21;
    case CHANNEL_TYPE_OPENROUTER: return 25;
    case CHANNEL_TYPE_XINFERENCE: return 26;
    case CHANNEL_TYPE_XAI: return 27;
    case CHANNEL_TYPE_MOONSHOT: return 30;
    case CHANNEL_TYPE_SUBMODEL: return 31;
    case CHANNEL_TYPE_MINIMAX: return 32;
    case CHANNEL_TYPE_CODEX: return 34;
    case CHANNEL_TYPE_SUB2API: return 36;
    case CHANNEL_TYPE_NEWAPI: return 37;
    case CHANNEL_TYPE_TASK_PLUGIN: return 38; // APITypeProviderPlugin
    default: return 0; // APITypeOpenAI
  }
}

/** Go `common.SupportsResponsesCompact` (common/api_type.go:97). */
const RESPONSES_COMPACT_API_TYPES: ReadonlySet<number> = new Set([0, 34, 35, 36, 37, 38]);

/**
 * Rejects the endpoints a channel adaptor cannot serve. Go's distributor picks
 * a channel by model/group alone and lets the adaptor answer, so an unsupported
 * endpoint surfaces as a conversion/URL error (400/500) rather than a
 * model_not_found selection miss. Messages and codes mirror Go.
 */
function assertChannelEndpointSupport(
  channelType: number,
  endpoint: OpenAIEndpoint,
  passthroughBody: boolean,
): void {
  if (endpoint === 'responses/compact' && !RESPONSES_COMPACT_API_TYPES.has(channelApiType(channelType))) {
    const apiType = channelApiType(channelType);
    throw new RelayError(400, {
      message: `unsupported endpoint "/v1/responses/compact" for api type ${apiType}`,
      type: 'new_api_error',
      param: '',
      code: 'invalid_request',
    }, true);
  }
  if (!passthroughBody && endpoint === 'responses') {
    if (channelType === CHANNEL_TYPE_SILICONFLOW || channelType === CHANNEL_TYPE_JINA) {
      throw new RelayError(500, {
        message: 'not implemented',
        type: 'new_api_error',
        param: '',
        code: 'convert_request_failed',
      }, true);
    }
    if (channelType === CHANNEL_TYPE_SUBMODEL) {
      throw new RelayError(500, {
        message: 'submodel channel: endpoint not supported',
        type: 'new_api_error',
        param: '',
        code: 'convert_request_failed',
      }, true);
    }
  }
  if (!passthroughBody && channelType === CHANNEL_TYPE_SUBMODEL && endpoint === 'embeddings') {
    throw new RelayError(500, {
      message: 'submodel channel: endpoint not supported',
      type: 'new_api_error',
      param: '',
      code: 'convert_request_failed',
    }, true);
  }
  // Jina's adaptor only resolves a URL for rerank and embeddings
  // (relay/channel/jina/adaptor.go:46-53); DoApiRequest wraps the rest as
  // do_request_failed.
  if (channelType === CHANNEL_TYPE_JINA && endpoint !== 'rerank' && endpoint !== 'embeddings') {
    throw new RelayError(500, {
      message: 'get request url failed: invalid relay mode',
      type: 'do_request_failed',
      param: '',
      code: 'do_request_failed',
    });
  }
}

function upstreamUrl(
  channel: OpenAIChannel,
  endpoint: OpenAIEndpoint,
  model: string,
  apiVersion: string | undefined,
  defaultApiVersion: string,
  advancedRoute: AdvancedCustomRoute | null = null,
  requestUrl?: string,
): string {
  const channelType = channel.type ?? CHANNEL_TYPE_OPENAI;
  if (advancedRoute !== null) {
    return resolveRawTarget(channel.base_url, advancedRoute.upstream_path.trim().replaceAll('{model}', model));
  }
  if (channelType === CHANNEL_TYPE_CUSTOM) {
    return rawBaseUrl((channel.base_url ?? '').replaceAll('{model}', model)).toString();
  }
  if (channelType === CHANNEL_TYPE_ALI) {
    const baseUrl = channel.base_url === null || channel.base_url === '' ? 'https://dashscope.aliyuncs.com' : channel.base_url;
    let target: string;
    switch (endpoint) {
      case 'completions':
      case 'responses':
        target = `/compatible-mode/v1/${endpoint}`;
        break;
      case 'embeddings':
        target = isAliMultimodalEmbeddingModel(model)
          ? '/api/v1/services/embeddings/multimodal-embedding/multimodal-embedding'
          : '/compatible-mode/v1/embeddings';
        break;
      case 'rerank':
        target = '/api/v1/services/rerank/text-rerank/text-rerank';
        break;
      // Ali's adaptor has no rejection arm: every other relay mode lands on
      // compatible-mode chat (relay/channel/ali/adaptor.go:112-114). Image and
      // audio requests fail later in conversion (adaptor.go:163-186), and
      // compact fails the endpoint gate (common/api_type.go:97).
      case 'chat/completions':
      case 'edits':
      case 'moderations':
        target = '/compatible-mode/v1/chat/completions';
        break;
      default:
        throw invalidRequest('channel does not support this endpoint');
    }
    return resolveRawTarget(baseUrl, target);
  }
  if (channelType === CHANNEL_TYPE_CODEX) {
    if (endpoint !== 'responses' && endpoint !== 'responses/compact') {
      throw invalidRequest('channel does not support this endpoint');
    }
    return resolveRawTarget(baseUrlOrDefault(channel.base_url, 'https://chatgpt.com'), `/backend-api/codex/${endpoint}`);
  }
  if (channelType === CHANNEL_TYPE_DEEPSEEK) {
    const baseUrl = baseUrlOrDefault(channel.base_url, 'https://api.deepseek.com');
    if (endpoint === 'completions') {
      const base = rawBaseUrl(baseUrl);
      const basePath = base.pathname.replace(/\/+$/, '');
      base.pathname = `${basePath}${basePath.endsWith('/beta') ? '' : '/beta'}/completions`;
      return base.toString();
    }
    if (endpoint === 'responses') return resolveRawTarget(baseUrl, '/responses');
    if (endpoint !== 'chat/completions' && endpoint !== 'edits') throw invalidRequest('channel does not support this endpoint');
    return resolveRawTarget(baseUrl, '/v1/chat/completions');
  }
  if (channelType === CHANNEL_TYPE_MOONSHOT) {
    const baseUrlKey = channel.base_url ?? '';
    const specialPlan = Object.hasOwn(channelSpecialBases, baseUrlKey)
      ? channelSpecialBases[baseUrlKey]
      : undefined;
    // The special plan only replaces the base for the OpenAI chat relay format
    // (relay/channel/moonshot/adaptor.go:51-58); other formats keep the channel
    // base URL and fall through to the relay-mode switch below.
    if (specialPlan !== undefined && (endpoint === 'chat/completions' || endpoint === 'completions' ||
      endpoint === 'edits' || endpoint === 'moderations')) {
      return resolveRawTarget(specialPlan.openaiBaseUrl, '/chat/completions');
    }
    const path = endpoint === 'rerank'
      ? 'rerank'
      : endpoint === 'embeddings'
        ? 'embeddings'
        : endpoint === 'completions'
          ? 'completions'
          : endpoint === 'responses'
            ? 'responses'
            : 'chat/completions';
    const url = rawBaseUrl(channel.base_url === null || channel.base_url === '' ? 'https://api.moonshot.cn' : channel.base_url);
    const basePath = url.pathname.replace(/\/+$/, '');
    url.pathname = `${basePath}/v1/${path}`;
    return url.toString();
  }
  if (channelType === CHANNEL_TYPE_XAI) {
    // xAI forwards the original request path (relay/channel/xai/adaptor.go:57).
    // Audio and embeddings fail in conversion (adaptor.go:36-39,103-106), rerank
    // has no conversion (adaptor.go:99-101), and compact fails the endpoint gate
    // (common/api_type.go:97).
    if (endpoint === 'embeddings' || endpoint === 'rerank' || endpoint === 'responses/compact' ||
      endpoint === 'audio/speech' || endpoint === 'audio/transcriptions' || endpoint === 'audio/translations') {
      throw invalidRequest('channel does not support this endpoint');
    }
    return resolveRawTarget(baseUrlOrDefault(channel.base_url, 'https://api.x.ai'), `/v1/${endpoint}`);
  }
  if (channelType === CHANNEL_TYPE_OPENROUTER) {
    if (endpoint !== 'chat/completions' && endpoint !== 'completions' && endpoint !== 'edits') {
      throw invalidRequest('channel does not support this endpoint');
    }
    const baseUrl = channel.base_url === null || channel.base_url === '' ? 'https://openrouter.ai/api' : channel.base_url;
    return resolveRawTarget(baseUrl, `/v1/${endpoint}`);
  }
  if (channelType === CHANNEL_TYPE_NEWAPI || channelType === CHANNEL_TYPE_SUB2API) {
    return resolveRawRequestTarget(channel.base_url, requestUrl, `/v1/${endpoint}`);
  }
  if (channelType === CHANNEL_TYPE_AZURE) {
    return azureUpstreamUrl(channel, endpoint, model, apiVersion, defaultApiVersion);
  }

  const defaultBaseUrl = channelType === CHANNEL_TYPE_360
    ? 'https://api.360.cn'
    : channelType === CHANNEL_TYPE_LINGYIWANWU ? 'https://api.lingyiwanwu.com' : undefined;
  const url = rawBaseUrl(channel.base_url === null || channel.base_url === '' ? defaultBaseUrl ?? null : channel.base_url);
  const basePath = url.pathname.replace(/\/+$/, '');
  url.pathname = `${basePath}${basePath.endsWith('/v1') ? '' : '/v1'}/${endpoint}`;
  return url.toString();
}

function azureUpstreamUrl(
  channel: OpenAIChannel,
  endpoint: OpenAIEndpoint,
  model: string,
  apiVersion: string | undefined,
  defaultApiVersion: string,
): string {
  const version = apiVersion || channel.other || defaultApiVersion;
  if (endpoint === 'responses' || endpoint === 'responses/compact') {
    const cognitiveServices = channel.base_url?.includes('cognitiveservices.azure.com') === true;
    const path = cognitiveServices ? '/openai/responses' : '/openai/v1/responses';
    const url = new URL(resolveRawTarget(channel.base_url, endpoint === 'responses/compact' ? `${path}/compact` : path));
    let responsesVersion = cognitiveServices ? version : 'preview';
    try {
      responsesVersion = parseChannelOtherSettings(unmarshal(channel.settings ?? '{}')).azure_responses_version || responsesVersion;
    } catch {}
    url.searchParams.set('api-version', responsesVersion);
    return url.toString();
  }

  const url = rawBaseUrl(channel.base_url);
  const basePath = url.pathname.replace(/\/+$/, '');
  const deploymentModel = Number(channel.created_time ?? 0n) < AZURE_NO_REMOVE_DOT_TIME_SECONDS
    ? model.replaceAll('.', '')
    : model;
  const cloudflareGateway = channel.base_url?.startsWith('https://gateway.ai.cloudflare.com') === true;
  const deploymentPath = cloudflareGateway ? '' : '/openai/deployments';
  url.pathname = `${basePath}${deploymentPath}/${deploymentModel}/${endpoint}`;
  url.search = '';
  url.hash = '';
  url.searchParams.set('api-version', version);
  return url.toString();
}

function requestHeaders(
  channel: Pick<Channel, 'key' | 'header_override'> & Partial<Pick<Channel, 'type' | 'other'>>,
  streaming: boolean,
  clientHeaders?: Record<string, string>,
  setContentType = true,
): Headers {
  let headers: Headers;
  try {
    const azure = channel.type === CHANNEL_TYPE_AZURE;
    headers = new Headers({
      ...(azure ? { 'api-key': channel.key ?? '' } : { Authorization: `Bearer ${channel.key ?? ''}` }),
    });
    const accept = clientHeader(clientHeaders, 'accept');
    headers.set('Accept', accept || (streaming ? 'text/event-stream' : ''));
    if (setContentType) headers.set('Content-Type', clientHeader(clientHeaders, 'content-type'));
    if (channel.type === CHANNEL_TYPE_OPENROUTER) {
      headers.set('HTTP-Referer', 'https://www.newapi.ai');
      headers.set('X-OpenRouter-Title', 'New API');
    }
    if (channel.type === CHANNEL_TYPE_ALI) applyAliRequestHeaders(headers, channel, streaming);
  } catch {
    throw internalError();
  }
  return headers;
}

function baseUrlOrDefault(baseUrl: string | null | undefined, fallback: string): string {
  return baseUrl !== null && baseUrl !== undefined && baseUrl.trim() !== '' ? baseUrl : fallback;
}

function resolveRawRequestTarget(baseUrl: string | null, requestUrl: string | undefined, fallback: string): string {
  if (requestUrl === undefined) return resolveRawTarget(baseUrl, fallback);
  const target = requestUrl.trim();
  if (!target.startsWith('/') || target.startsWith('//')) throw invalidRequest('Invalid upstream request path');
  return resolveRawTarget(baseUrl, target);
}

function supportsStreamOptions(channelType: number): boolean {
  return channelType === CHANNEL_TYPE_OPENAI || channelType === CHANNEL_TYPE_ANTHROPIC ||
    channelType === CHANNEL_TYPE_AWS || channelType === CHANNEL_TYPE_GEMINI ||
    channelType === CHANNEL_TYPE_CLOUDFLARE || channelType === CHANNEL_TYPE_AZURE ||
    channelType === CHANNEL_TYPE_VOLCENGINE || channelType === CHANNEL_TYPE_OLLAMA ||
    channelType === CHANNEL_TYPE_XAI || channelType === CHANNEL_TYPE_DEEPSEEK ||
    channelType === CHANNEL_TYPE_BAIDU_V2 || channelType === CHANNEL_TYPE_ZHIPU_V4 ||
    channelType === CHANNEL_TYPE_ALI || channelType === CHANNEL_TYPE_SUBMODEL ||
    channelType === CHANNEL_TYPE_CODEX || channelType === CHANNEL_TYPE_MOONSHOT ||
    channelType === CHANNEL_TYPE_MINIMAX || channelType === CHANNEL_TYPE_SILICONFLOW ||
    channelType === CHANNEL_TYPE_NEWAPI || channelType === CHANNEL_TYPE_SUB2API ||
    channelType === CHANNEL_TYPE_TENCENT || isAdvancedCustomChannel(channelType);
}

function applyAliRequestHeaders(
  headers: Headers,
  channel: Pick<Channel, 'key'> & Partial<Pick<Channel, 'other'>>,
  streaming: boolean,
): void {
  headers.set('Authorization', `Bearer ${channel.key ?? ''}`);
  if (streaming) headers.set('X-DashScope-SSE', 'enable');
  if (typeof channel.other === 'string' && channel.other !== '') headers.set('X-DashScope-Plugin', channel.other);
}

function requestSecrets(
  channel: Pick<Channel, 'key'>,
  headers: Headers,
): string[] {
  return [
    channel.key ?? '',
    headers.get('authorization') ?? '',
    headers.get('api-key') ?? '',
    headers.get('chatgpt-account-id') ?? '',
  ].filter((secret) => secret !== '');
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

function upstreamErrorDetails(body: string, status: number, secrets: string[]): { message: string; code?: string; type?: string } {
  let message = '';
  let code: string | undefined;
  let type: string | undefined;
  try {
    const payload = unmarshal(body);
    if (isRecord(payload) && isRecord(payload.error)) {
      if (typeof payload.error.message === 'string') message = payload.error.message;
      if (typeof payload.error.code === 'string' && payload.error.code !== '') code = redactMessage(payload.error.code, secrets).slice(0, 256);
      if (typeof payload.error.type === 'string' && payload.error.type !== '') type = redactMessage(payload.error.type, secrets).slice(0, 256);
    }
  } catch {}
  if (message.trim() === '') return { message: `Upstream request failed with status ${status}` };
  return { message: redactMessage(message, secrets), ...(code === undefined ? {} : { code }), ...(type === undefined ? {} : { type }) };
}

function redactMessage(message: string, secrets: string[]): string {
  for (const secret of secrets) {
    if (secret !== '') message = message.split(secret).join('[REDACTED]');
  }
  return message;
}

class OpenAIStreamObserver {
  private usage: Record<string, unknown> | null = null;
  private lastEventUsage: Record<string, unknown> | null = null;
  private previousEventUsage: Record<string, unknown> | null = null;
  private readonly textParts: string[] = [];
  private started = false;
  private failed = false;
  private finished = false;
  businessRejection = false;
  private responseState: UpstreamOutcome['response'];
  private incompleteReason = '';
  private errorCode = '';
  private errorType = '';
  private errorStatus: number | undefined;
  private endReason: UpstreamOutcome['endReason'] = '';
  private endError: unknown;
  private hasErrors = false;
  private expectsTerminal: boolean;
  private errorMessage: string | null = null;
  private imageCount = 0;
  private toolCounts: ReadonlyMap<string, number> | null = null;
  private moonshotCachedTokens: number | null = null;
  private toolCallCount = 0;
  private readonly imageAliases = new Set<string>();

  constructor(
    private readonly mode: 'chat' | 'completion' | 'responses' | 'image' | 'audio',
    private readonly channelType: number = CHANNEL_TYPE_OPENAI,
    private readonly azureResponses = false,
  ) {
    this.expectsTerminal = mode === 'chat' || mode === 'completion' || mode === 'responses';
  }

  consume(event: string): string {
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
    if (data.length === 0) return event;
    const text = data.join('\n');
    if (text.trim() === '[DONE]') {
      this.finished = true;
      this.endReason = 'done';
      this.responseState ??= 'completed';
      return event;
    }

    let payload: unknown;
    try {
      payload = unmarshal(text);
    } catch {
      return event;
    }
    this.observeStream(payload);
    if (
      this.channelType === CHANNEL_TYPE_XAI &&
      (this.mode === 'chat' || this.mode === 'completion') &&
      isRecord(payload) && isRecord(payload.usage)
    ) {
      return `data: ${marshal({ ...payload, usage: normalizeXaiTextUsage(payload.usage) })}\n\n`;
    }
    return event;
  }

  observeNonStream(payload: unknown): void {
    this.expectsTerminal = false;
    this.started = true;
    if (!isRecord(payload)) {
      this.failed = true;
      this.errorMessage = 'Invalid upstream JSON response';
      return;
    }
    this.captureError(payload);
    this.observeChatOutcome(payload, false);
    this.captureMoonshotCachedTokens(payload);
    if (isRecord(payload.usage)) this.usage = payload.usage;
    if ((this.channelType === CHANNEL_TYPE_OPENROUTER || this.channelType === CHANNEL_TYPE_ALI) &&
      (this.mode === 'chat' || this.mode === 'completion')) {
      this.lastEventUsage = isRecord(payload.usage) ? payload.usage : null;
    }
    if (this.azureResponses) this.captureAzureToolCounts(payload);
    if (this.channelType === CHANNEL_TYPE_XAI && this.mode === 'responses') this.captureXaiToolCounts(payload);
    if (this.channelType === CHANNEL_TYPE_ALI && this.mode === 'responses') this.captureAliToolCounts(payload);
    if (this.mode === 'image') {
      this.imageCount = openaiImageResponseCount(payload.data);
      return;
    }
    if (this.mode === 'responses') {
      this.observeResponseState(payload);
      this.textParts.push(responsesOutputText(payload));
      this.observeImages(payload.output);
      return;
    }
    this.textParts.push(this.mode === 'completion' ? completionResponseText(payload) : chatResponseText(payload));
  }

  private observeStream(payload: unknown): void {
    if (!isRecord(payload)) return;
    this.started = true;
    if ((this.channelType === CHANNEL_TYPE_OPENROUTER || this.channelType === CHANNEL_TYPE_ALI) &&
      (this.mode === 'chat' || this.mode === 'completion')) {
      this.previousEventUsage = this.lastEventUsage;
      this.lastEventUsage = isRecord(payload.usage) ? payload.usage : null;
    }
    this.captureError(payload);
    this.observeChatOutcome(payload, true);
    this.captureMoonshotCachedTokens(payload);
    if (this.channelType === CHANNEL_TYPE_ALI && this.mode === 'responses') this.captureAliToolCounts(payload);
    if (this.mode === 'image') {
      if (isRecord(payload.usage)) this.usage = payload.usage;
      const type = typeof payload.type === 'string' ? payload.type : '';
      if (type === 'image_generation.completed' || type === 'image_edit.completed') this.imageCount += 1;
      return;
    }
    if (this.mode === 'audio') {
      if (isRecord(payload.usage)) this.usage = payload.usage;
      return;
    }
    if (this.mode === 'completion') {
      if (isRecord(payload.usage)) this.usage = payload.usage;
      for (const choice of Array.isArray(payload.choices) ? payload.choices : []) {
        if (!isRecord(choice) || typeof choice.text !== 'string') continue;
        this.textParts.push(choice.text);
      }
      return;
    }
    if (this.mode === 'chat') {
      if (isRecord(payload.usage)) this.usage = payload.usage;
      for (const choice of Array.isArray(payload.choices) ? payload.choices : []) {
        if (!isRecord(choice) || !isRecord(choice.delta)) continue;
        if (typeof choice.delta.content === 'string') this.textParts.push(choice.delta.content);
        if (typeof choice.delta.reasoning_content === 'string') this.textParts.push(choice.delta.reasoning_content);
        if ((this.channelType === CHANNEL_TYPE_XAI || this.channelType === CHANNEL_TYPE_OPENROUTER) &&
          Array.isArray(choice.delta.tool_calls)) {
          this.toolCallCount = Math.max(this.toolCallCount, choice.delta.tool_calls.length);
          for (const tool of choice.delta.tool_calls) {
            if (!isRecord(tool) || !isRecord(tool.function)) continue;
            if (typeof tool.function.name === 'string') this.textParts.push(tool.function.name);
            if (typeof tool.function.arguments === 'string') this.textParts.push(tool.function.arguments);
          }
        }
      }
      return;
    }

    const type = typeof payload.type === 'string' ? payload.type : '';
    if (RESPONSES_TEXT_DELTAS.has(type) && typeof payload.delta === 'string') {
      this.textParts.push(payload.delta);
    }
    if (type === 'response.output_item.done') this.observeImage(payload.item, payload.output_index);
    if (!RESPONSES_TERMINAL_EVENTS.has(type) || !isRecord(payload.response)) return;

    const response = payload.response;
    if (isRecord(response.usage)) this.usage = response.usage;
    if (this.azureResponses) this.captureAzureToolCounts(response);
    if (this.channelType === CHANNEL_TYPE_XAI) this.captureXaiToolCounts(response);
    if (this.channelType === CHANNEL_TYPE_ALI) this.captureAliToolCounts(response);
    if (this.textParts.length === 0) this.textParts.push(responsesOutputText(response));
    this.observeImages(response.output);
    this.observeResponseState(response);
    if (RESPONSES_FAILED_EVENTS.has(type) || response.status === 'failed') {
      this.failed = true;
      this.hasErrors = true;
      this.responseState = 'failed';
      this.errorMessage ??= 'Upstream response failed';
    }
    this.finished = true;
    this.captureResponseError(response.error ?? payload.error);
  }

  private observeResponseState(response: Record<string, unknown>): void {
    if (this.responseState === 'failed') return;
    const status = typeof response.status === 'string' ? response.status.toLowerCase() : '';
    if (status === 'completed') this.responseState = 'completed';
    else if (status === 'failed') this.responseState = 'failed';
    else if (status === 'incomplete') {
      this.responseState = 'incomplete';
      const details = isRecord(response.incomplete_details) ? response.incomplete_details : {};
      this.incompleteReason = typeof details.reason === 'string' ? details.reason.toLowerCase() : '';
      if (['content_filter', 'safety', 'content_policy_violation'].includes(this.incompleteReason)) this.businessRejection = true;
    } else if (status === 'cancelled' || status === 'canceled') this.responseState = 'cancelled';
  }

  private observeChatOutcome(payload: Record<string, unknown>, stream: boolean): void {
    if (this.mode !== 'chat' && this.mode !== 'completion') return;
    for (const choice of Array.isArray(payload.choices) ? payload.choices : []) {
      if (!isRecord(choice) || typeof choice.finish_reason !== 'string' || choice.finish_reason === '') continue;
      if (choice.finish_reason === 'content_filter') {
        this.businessRejection = true;
        this.responseState = 'incomplete';
        this.incompleteReason = 'content_filter';
      } else if (stream && this.responseState !== 'failed') {
        this.responseState = 'completed';
      }
    }
  }

  private captureMoonshotCachedTokens(payload: Record<string, unknown>): void {
    if (this.channelType !== CHANNEL_TYPE_MOONSHOT || this.moonshotCachedTokens !== null) return;
    for (const choice of Array.isArray(payload.choices) ? payload.choices : []) {
      if (!isRecord(choice) || !isRecord(choice.usage)) continue;
      const cachedTokens = positiveFiniteNumber(choice.usage.cached_tokens);
      if (cachedTokens === 0) continue;
      this.moonshotCachedTokens = cachedTokens;
      return;
    }
  }

  private captureAzureToolCounts(payload: Record<string, unknown>): void {
    for (const path of [
      ['tool_usage', 'web_search', 'num_requests'],
      ['response', 'tool_usage', 'web_search', 'num_requests'],
    ]) {
      let value: unknown = payload;
      let found = true;
      for (const key of path) {
        if (!isRecord(value) || !Object.hasOwn(value, key)) {
          found = false;
          break;
        }
        value = value[key];
      }
      if (!found) continue;
      const count = typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : 0;
      this.toolCounts = new Map([
        ['bing_web_search', count],
        ['web_search', 0],
        ['web_search_preview', 0],
      ]);
      return;
    }
  }

  private captureAliToolCounts(payload: Record<string, unknown>): void {
    for (const path of [
      ['usage', 'x_tools', 'web_search', 'count'],
      ['response', 'usage', 'x_tools', 'web_search', 'count'],
    ]) {
      let value: unknown = payload;
      let found = true;
      for (const key of path) {
        if (!isRecord(value) || !Object.hasOwn(value, key)) {
          found = false;
          break;
        }
        value = value[key];
      }
      if (!found) continue;
      const count = typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : 0;
      this.toolCounts = new Map([
        ['search_strategy_agent', count],
        [BuildInToolWebSearch, 0],
        [BuildInToolWebSearchPreview, 0],
      ]);
      return;
    }
  }

  private captureXaiToolCounts(payload: Record<string, unknown>): void {
    let details: unknown;
    for (const path of [
      ['usage', 'server_side_tool_usage_details'],
      ['response', 'usage', 'server_side_tool_usage_details'],
    ]) {
      let value: unknown = payload;
      let found = true;
      for (const key of path) {
        if (!isRecord(value) || !Object.hasOwn(value, key)) {
          found = false;
          break;
        }
        value = value[key];
      }
      if (found) {
        details = value;
        break;
      }
    }
    if (!isRecord(details)) return;
    const counts = new Map<string, number>();
    for (const [field, name] of [
      ['web_search_calls', 'web_search'],
      ['x_posts_fetched', 'x_search_posts'],
      ['x_users_fetched', 'x_search_profiles'],
    ]) {
      if (!Object.hasOwn(details, field)) continue;
      const value = details[field];
      counts.set(name, typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : 0);
      if (field === 'web_search_calls') counts.set('web_search_preview', 0);
    }
    this.toolCounts = counts;
  }

  private captureError(payload: Record<string, unknown>): void {
    this.captureResponseError(payload.error);
    const type = typeof payload.type === 'string' ? payload.type.trim().toLowerCase() : '';
    if (this.mode === 'image' && (type === 'error' || type === 'upstream_error')) {
      this.failed = true;
      this.hasErrors = true;
      this.responseState = 'failed';
      this.errorMessage ??= 'Upstream image stream returned error event';
    }
    if (!isRecord(payload.error)) return;
    this.failed = true;
    this.hasErrors = true;
    this.responseState = 'failed';
    if (typeof payload.error.message === 'string') this.errorMessage = payload.error.message;
  }

  private captureResponseError(value: unknown): void {
    if (!isRecord(value)) return;
    if (typeof value.code === 'string') this.errorCode = value.code;
    if (typeof value.type === 'string') this.errorType = value.type;
    if (typeof value.status === 'number' && Number.isInteger(value.status)) this.errorStatus = value.status;
  }

  private observeImages(value: unknown): void {
    if (!Array.isArray(value)) return;
    for (const [index, item] of value.entries()) this.observeImage(item, index);
  }

  private observeImage(value: unknown, outputIndex: unknown): void {
    if (!isRecord(value) || value.type !== 'image_generation_call') return;
    if (typeof value.result !== 'string' || value.result.trim() === '') return;
    const status = typeof value.status === 'string' ? value.status.trim().toLowerCase() : '';
    if (['failed', 'cancelled', 'canceled', 'incomplete', 'partial'].includes(status)) return;

    const aliases: string[] = [];
    if (typeof value.id === 'string' && value.id !== '') aliases.push(`id:${value.id}`);
    if (typeof value.call_id === 'string' && value.call_id !== '') aliases.push(`call:${value.call_id}`);
    if (Number.isSafeInteger(outputIndex) && (outputIndex as number) >= 0) aliases.push(`index:${outputIndex}`);
    aliases.push(`result:${createHash('sha256').update(value.result).digest('hex')}`);
    if (aliases.some((alias) => this.imageAliases.has(alias))) return;
    for (const alias of aliases) this.imageAliases.add(alias);
    this.imageCount = Math.min(this.imageCount + 1, MAX_IMAGE_COUNT);
  }

  finishEof(): void {
    if (this.endReason === '') this.endReason = 'eof';
    if (this.mode === 'image' || this.mode === 'audio') {
      this.finished = true;
      this.responseState ??= 'completed';
    } else if (!this.finished && !this.failed) {
      if (this.responseState === 'completed') this.finished = true;
      else this.fail('api_error', 'Upstream stream ended before its terminal event');
    }
  }

  markEndError(reason: UpstreamOutcome['endReason'], error: unknown): void {
    if (this.endReason !== '') return;
    this.endReason = reason;
    this.endError = error;
  }

  private fail(type: string, message: string): void {
    this.failed = true;
    this.hasErrors = true;
    this.responseState = 'failed';
    this.errorType = type;
    this.errorMessage ??= message;
  }

  isFinished(): boolean {
    return this.finished;
  }

  getUsage(): Record<string, unknown> | null {
    if ((this.channelType === CHANNEL_TYPE_OPENROUTER || this.channelType === CHANNEL_TYPE_ALI) &&
      (this.mode === 'chat' || this.mode === 'completion')) {
      const lastUsage = usageFromJson(this.lastEventUsage);
      if (lastUsage.promptTokens !== 0 || lastUsage.completionTokens !== 0) return this.lastEventUsage;
      const previousUsage = usageFromJson(this.previousEventUsage);
      if (previousUsage.promptTokens > 0 && (previousUsage.completionTokens > 0 || previousUsage.totalTokens > 0)) {
        return this.previousEventUsage;
      }
      return null;
    }
    if (this.usage === null) return null;
    if (this.channelType === CHANNEL_TYPE_XAI && (this.mode === 'chat' || this.mode === 'completion')) {
      return normalizeXaiTextUsage(this.usage);
    }
    if (this.channelType !== CHANNEL_TYPE_MOONSHOT) return this.usage;
    const promptDetails = isRecord(this.usage.prompt_tokens_details) ? this.usage.prompt_tokens_details : null;
    const inputDetails = isRecord(this.usage.input_tokens_details) ? this.usage.input_tokens_details : null;
    if (positiveFiniteNumber(promptDetails?.cached_tokens) > 0 || positiveFiniteNumber(inputDetails?.cached_tokens) > 0) {
      return this.usage;
    }
    const cachedTokens = this.moonshotCachedTokens ?? positiveFiniteNumber(this.usage.cached_tokens);
    if (cachedTokens === 0) return this.usage;
    return { ...this.usage, prompt_cache_hit_tokens: cachedTokens };
  }

  getToolCallCount(): number {
    return this.toolCallCount;
  }

  getResponseText(): string {
    return this.textParts.join('');
  }

  getOutcome(): UpstreamOutcome {
    return {
      started: this.started,
      failed: this.failed,
      ...(this.responseState === undefined ? {} : { response: this.responseState }),
      ...(this.incompleteReason === '' ? {} : { incompleteReason: this.incompleteReason }),
      endReason: this.endReason,
      ...(this.endError === undefined ? {} : { endError: this.endError }),
      hasErrors: this.hasErrors,
      expectsTerminal: this.expectsTerminal,
      ...(this.errorCode === '' ? {} : { errorCode: this.errorCode }),
      ...(this.errorType === '' ? {} : { errorType: this.errorType }),
      ...(this.errorStatus === undefined ? {} : { errorStatus: this.errorStatus }),
    };
  }

  getImageCount(): number {
    if (this.mode === 'image' && this.imageCount > MAX_IMAGE_COUNT) return 0;
    return this.imageCount;
  }

  getToolCounts(): ReadonlyMap<string, number> | null {
    return this.toolCounts;
  }

  getErrorMessage(): string | null {
    return this.errorMessage;
  }
}

function openaiImageResponseCount(data: unknown): number {
  if (isRecord(data)) return imageDataHasPayload(data) ? 1 : 0;
  if (!Array.isArray(data)) return 0;
  let urls = 0;
  let base64s = 0;
  for (const item of data) {
    if (!isRecord(item)) continue;
    if (imageDataHasPayload(item, 'url')) urls += 1;
    if (imageDataHasPayload(item, 'b64_json')) base64s += 1;
  }
  return Math.max(urls, base64s);
}

function imageDataHasPayload(value: Record<string, unknown>, field = 'url'): boolean {
  return typeof value[field] === 'string' && value[field] !== '';
}

async function* imageJsonAsStream(
  payload: Record<string, unknown>,
  observer: OpenAIStreamObserver,
  edit: boolean,
): AsyncGenerator<Uint8Array> {
  const data = payload.data;
  const images = Array.isArray(data) ? data : isRecord(data) ? [data] : [];
  const upstreamCreated = payload.created;
  const created =
    typeof upstreamCreated === 'number' && Number.isSafeInteger(upstreamCreated) && upstreamCreated > 0
      ? upstreamCreated
      : Math.floor(Date.now() / 1000);
  const usage = isRecord(payload.usage) ? payload.usage : null;
  for (const image of images) {
    if (!isRecord(image) || (!imageDataHasPayload(image) && !imageDataHasPayload(image, 'b64_json'))) continue;
    const eventType = edit ? 'image_edit.completed' : 'image_generation.completed';
    const event: Record<string, unknown> = { type: eventType, created_at: created };
    if (usage !== null) event.usage = usage;
    for (const field of ['url', 'revised_prompt', 'b64_json']) {
      if (typeof image[field] === 'string' && image[field] !== '') event[field] = image[field];
    }
    yield Buffer.from(`event: ${eventType}\ndata: ${marshal(event)}\n\n`);
  }
  yield Buffer.from('data: [DONE]\n\n');
  observer.finishEof();
}

function chatResponseText(payload: Record<string, unknown>): string {
  const parts: string[] = [];
  for (const choice of Array.isArray(payload.choices) ? payload.choices : []) {
    if (!isRecord(choice) || !isRecord(choice.message)) continue;
    if (typeof choice.message.content === 'string') parts.push(choice.message.content);
    if (typeof choice.message.reasoning_content === 'string') parts.push(choice.message.reasoning_content);
  }
  return parts.join('');
}

function completionResponseText(payload: Record<string, unknown>): string {
  const parts: string[] = [];
  for (const choice of Array.isArray(payload.choices) ? payload.choices : []) {
    if (!isRecord(choice)) continue;
    if (typeof choice.text === 'string') parts.push(choice.text);
    else if (isRecord(choice.message) && typeof choice.message.content === 'string') parts.push(choice.message.content);
  }
  return parts.join('');
}

function responsesOutputText(payload: Record<string, unknown>): string {
  if (!Array.isArray(payload.output)) return '';
  const parts: string[] = [];
  for (const output of payload.output) {
    if (!isRecord(output) || output.type !== 'message') continue;
    if (typeof output.role === 'string' && output.role !== '' && output.role !== 'assistant') continue;
    for (const content of Array.isArray(output.content) ? output.content : []) {
      if (isRecord(content) && content.type === 'output_text' && typeof content.text === 'string') {
        parts.push(content.text);
      }
    }
  }
  return parts.join('');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizeXaiTextUsage(usage: Record<string, unknown>): Record<string, unknown> {
  const promptTokens = usage.prompt_tokens;
  const totalTokens = usage.total_tokens;
  if (!Number.isSafeInteger(promptTokens) || !Number.isSafeInteger(totalTokens) ||
    (promptTokens as number) < 0 || (totalTokens as number) < (promptTokens as number)) {
    return usage;
  }
  const completionTokens = (totalTokens as number) - (promptTokens as number);
  const details = isRecord(usage.completion_tokens_details) ? usage.completion_tokens_details : {};
  const reasoningTokens = Number.isSafeInteger(details.reasoning_tokens) && (details.reasoning_tokens as number) >= 0
    ? details.reasoning_tokens as number
    : 0;
  return {
    ...usage,
    completion_tokens: completionTokens,
    completion_tokens_details: {
      ...details,
      text_tokens: Math.max(0, completionTokens - reasoningTokens),
    },
  };
}

function positiveFiniteNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}
