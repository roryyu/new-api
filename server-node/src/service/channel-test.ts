import { Injectable } from '@nestjs/common';
import type { Channel } from '../../generated/sqlite';
import {
  CHANNEL_STATUS_AUTO_DISABLED,
  CHANNEL_STATUS_ENABLED,
  CHANNEL_STATUS_MANUALLY_DISABLED,
  CHANNEL_TYPE_CODEX,
  CHANNEL_TYPE_DOUBAO_VIDEO,
  CHANNEL_TYPE_JIMENG,
  CHANNEL_TYPE_KLING,
  CHANNEL_TYPE_MIDJOURNEY,
  CHANNEL_TYPE_MIDJOURNEY_PLUS,
  CHANNEL_TYPE_MOKA_AI,
  CHANNEL_TYPE_SUNO_API,
  CHANNEL_TYPE_TASK_PLUGIN,
  CHANNEL_TYPE_VIDU,
  CHANNEL_TYPE_VOLCENGINE,
  ROLE_ROOT_USER,
  isAdvancedCustomChannel,
} from '../common/constants';
import { marshal, unmarshal } from '../common/json';
import { newMessage } from '../common/message';
import {
  clampAuditMap,
  quotaFromDecimalChecked,
  quotaFromFloatChecked,
  quotaRoundChecked,
  type QuotaClamp,
} from '../common/quota-math';
import { loadEnv, type ServerEnv } from '../config/env';
import { translate } from '../i18n';
import { MsgChannelResponseTimeExceeded } from '../i18n/keys';
import { channelModelName } from '../model/channel-select';
import { selectChannelCredential } from '../model/channel-key';
import { getUserCache, type UserBase } from '../model/user';
import { RelayError } from '../relay/errors';
import { resolveAdvancedCustomRoute } from '../relay/upstream/advanced-custom-route';
import { CLAUDE_MESSAGES_TO_OPENAI_RESPONSES } from '../relaykit/relayconvert/claude-openai';
import { GEMINI_TO_OPENAI_RESPONSES } from '../relaykit/relayconvert/gemini-openai';
import { ClaudeOpenAIUpstreamService } from '../relay/upstream/claude-openai-transport';
import {
  ClaudeUpstreamService,
  type ClaudeUpstreamResult,
} from '../relay/upstream/claude-transport';
import {
  GeminiUpstreamService,
  type GeminiUpstreamResult,
} from '../relay/upstream/gemini-transport';
import {
  OpenAIUpstreamService,
  type OpenAIEndpoint,
  type OpenAIRequestContext,
  type UpstreamTransportResult,
} from '../relay/upstream/openai-transport';
import { isOpenAiReasoningOModel } from '../relaykit/dto/openai-request';
import { usageFromJson } from '../relaykit/dto/usage-merge';
import { parseChannelSettings } from '../relaykit/dto/channel-settings';
import { canonicalUsage, emptyUsage } from '../relaykit/dto/billing-usage';
import type { Usage } from '../relaykit/dto/openai-response';
import { EndpointType } from '../relaykit/types/endpoint-type';
import { loadClaudeSettings, claudeDefaultMaxTokens } from '../setting/claude-settings';
import { loadGeminiSettings, type GeminiSettings } from '../setting/gemini-settings';
import { loadRelayModelSettings } from '../setting/model-settings';
import {
  ChannelTestMode,
  getMonitorSetting,
  normalizeChannelTestConcurrency,
} from '../setting/operation-setting/monitor-setting';
import { usedVarsByHash } from '../billingexpr/compile';
import { computeTieredQuotaWithRequest } from '../billingexpr/settle';
import { DatabaseService } from '../db/database';
import { buildTieredTokenParams } from './billing-usage';
import { BillingService, type PreparedBilling, type Settlement } from './billing-session';
import {
  ChannelHealthService,
  parseChannelHealthPolicy,
  shouldDisableChannel,
  type ChannelHealthPolicy,
} from './channel-health';
import { ConsumeLogService } from './consume-log';
import {
  applyRelayModelRequest,
  resolveRelayModel,
} from './relay-reasoning';
import { estimateChatPromptTokens } from './chat-request';
import {
  convertClaudeRequest,
  ensureAliAnthropicWebSearchEntrypoint,
  estimateClaudePromptTokens,
} from './claude-request';
import { estimateEmbeddingPromptTokens } from './embedding-request';
import {
  convertGeminiRequest,
  estimateGeminiPromptTokens,
  parseGeminiRequest,
} from './gemini-request';
import { estimateImagePromptTokens } from './image-request';
import {
  estimateResponsesCompactPromptTokens,
  estimateResponsesPromptTokens,
} from './responses-request';
import { estimateRerankPromptTokens } from './text-request';

const MAX_STREAM_LOG_BYTES = 8 << 10;
const QUOTA_PER_UNIT = 500_000;
const UNSUPPORTED_CHANNEL_TYPES = new Set([
  CHANNEL_TYPE_MIDJOURNEY,
  CHANNEL_TYPE_MIDJOURNEY_PLUS,
  CHANNEL_TYPE_SUNO_API,
  CHANNEL_TYPE_KLING,
  CHANNEL_TYPE_JIMENG,
  CHANNEL_TYPE_VIDU,
  CHANNEL_TYPE_DOUBAO_VIDEO,
  CHANNEL_TYPE_TASK_PLUGIN,
]);

const ENDPOINT_PATHS: Readonly<Record<string, string>> = {
  [EndpointType.OpenAi]: '/v1/chat/completions',
  [EndpointType.OpenAiResponse]: '/v1/responses',
  [EndpointType.OpenAiResponseCompact]: '/v1/responses/compact',
  [EndpointType.OpenAiAlphaSearch]: '/v1/alpha/search',
  [EndpointType.DeepSeekToolsSearch]: '/v1/tools/search',
  [EndpointType.DeepSeekToolsFetch]: '/v1/tools/fetch',
  [EndpointType.Anthropic]: '/v1/messages',
  [EndpointType.Gemini]: '/v1beta/models/{model}:generateContent',
  [EndpointType.JinaRerank]: '/v1/rerank',
  [EndpointType.ImageGeneration]: '/v1/images/generations',
  [EndpointType.Embeddings]: '/v1/embeddings',
};

type TestRequestKind = 'chat' | 'responses' | 'compact' | 'claude' | 'gemini' | 'embeddings' | 'image' | 'rerank';
type TestTransport = UpstreamTransportResult | ClaudeUpstreamResult | GeminiUpstreamResult;

export interface ChannelTestSummary {
  tested: number;
  succeeded: number;
  failed: number;
  disabled: number;
  enabled: number;
}

interface TestExecution {
  error: RelayError | null;
  errorCode: string | null;
  elapsedMs: number;
  upstreamOrigin?: string;
  usingKey: string;
  isMultiKey: boolean;
  multiKeyIndex: number;
}

interface TestTransportOutcome {
  transport: TestTransport;
  usage(): Usage | null;
  clamp(): QuotaClamp | null;
}

@Injectable()
export class ChannelTestService {
  private readonly env: ServerEnv;
  private readonly requestIntervalMs: number;

  constructor(
    private readonly database: DatabaseService,
    private readonly billing: BillingService,
    private readonly consumeLog: ConsumeLogService,
    private readonly health: ChannelHealthService,
    private readonly openAI: OpenAIUpstreamService,
    private readonly claude: ClaudeUpstreamService,
    private readonly convertedClaude: ClaudeOpenAIUpstreamService,
    private readonly gemini: GeminiUpstreamService,
  ) {
    this.env = loadEnv();
    const interval = this.env.cache.pollingInterval;
    this.requestIntervalMs = Number.isFinite(interval) && interval > 0 ? interval * 1000 : 0;
  }

  async test(
    channelId: number,
    userId: number,
    model: string,
    endpointType: string,
    isStream: boolean,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const channel = await this.database.main.channel.findFirst({
      where: { id: channelId },
    });
    if (channel === null) throw new Error('channel not found');
    const user = await getUserCache(this.database.main, userId);
    const result = await this.runTest(channel, user, model, endpointType, isStream, signal ?? new AbortController().signal);
    if (result.error === null) await this.health.updateResponseTime(channel.id, result.elapsedMs);
    return {
      success: result.error === null,
      message: result.error?.message ?? '',
      time: result.error === null ? result.elapsedMs / 1000 : 0,
      ...(result.errorCode === null ? {} : { error_code: result.errorCode }),
    };
  }

  async runAutomatic(
    signal: AbortSignal,
    mode: string,
    report: (processed: number, total: number) => void | Promise<void>,
  ): Promise<ChannelTestSummary> {
    const root = await this.database.main.user.findFirst({
      where: { role: ROLE_ROOT_USER, deleted_at: null },
      orderBy: { id: 'asc' },
      select: { id: true },
    });
    if (root === null) throw new Error('failed to resolve channel test user');
    const user = await getUserCache(this.database.main, root.id);
    // Channels are hard-deleted, so no soft-delete filter applies here.
    const channels = await this.database.main.channel.findMany({
      orderBy: { id: 'asc' },
    });
    const options = await this.database.main.option.findMany({
      where: {
        key: {
          in: [
            'AutomaticDisableChannelEnabled',
            'AutomaticDisableStatusCodes',
            'AutomaticDisableKeywords',
            'AutomaticEnableChannelEnabled',
            'ChannelDisableThreshold',
          ],
        },
      },
      select: { key: true, value: true },
    });
    const policy = parseChannelHealthPolicy(options);
    const effectiveMode = mode.trim() === '' ? getMonitorSetting().channelTestMode : mode.trim();
    const selected = channels.filter((channel) =>
      channel.status !== CHANNEL_STATUS_MANUALLY_DISABLED &&
      (effectiveMode !== ChannelTestMode.autoBanOnly || channel.auto_ban === 1) &&
      (effectiveMode !== ChannelTestMode.passiveRecovery || channel.status === CHANNEL_STATUS_AUTO_DISABLED)
    );
    return this.runWorkers(
      selected,
      user,
      policy,
      effectiveMode !== ChannelTestMode.passiveRecovery,
      normalizeChannelTestConcurrency(getMonitorSetting().channelTestConcurrency),
      signal,
      report,
    );
  }

  private async runWorkers(
    channels: Channel[],
    user: UserBase,
    policy: ChannelHealthPolicy,
    allowDisable: boolean,
    concurrency: number,
    signal: AbortSignal,
    report: (processed: number, total: number) => void | Promise<void>,
  ): Promise<ChannelTestSummary> {
    const summary: ChannelTestSummary = { tested: 0, succeeded: 0, failed: 0, disabled: 0, enabled: 0 };
    await report(0, channels.length);
    let nextIndex = 0;
    let processed = 0;
    const worker = async (): Promise<void> => {
      while (!signal.aborted) {
        const index = nextIndex;
        nextIndex += 1;
        if (index >= channels.length) return;
        const result = await this.testForHealth(channels[index], user, policy, allowDisable, signal);
        if (signal.aborted) return;
        summary.tested += result.tested;
        summary.succeeded += result.succeeded;
        summary.failed += result.failed;
        summary.disabled += result.disabled;
        summary.enabled += result.enabled;
        processed += result.tested;
        await report(processed, channels.length);
        if (this.requestIntervalMs > 0) await waitFor(this.requestIntervalMs, signal);
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, channels.length) }, worker));
    return summary;
  }

  private async testForHealth(
    channel: Channel,
    user: UserBase,
    policy: ChannelHealthPolicy,
    allowDisable: boolean,
    signal: AbortSignal,
  ): Promise<ChannelTestSummary> {
    const summary: ChannelTestSummary = { tested: 0, succeeded: 0, failed: 0, disabled: 0, enabled: 0 };
    const wasEnabled = channel.status === CHANNEL_STATUS_ENABLED;
    const result = await this.runTest(channel, user, '', '', channel.type === CHANNEL_TYPE_CODEX, signal);
    if (signal.aborted) return summary;
    summary.tested = 1;
    let error = result.error;
    let shouldDisable = error !== null && shouldDisableChannel(error, policy);
    if (policy.enabled && !shouldDisable && result.elapsedMs > policy.disableThresholdMs) {
      error = new RelayError(408, {
        message: translate('', MsgChannelResponseTimeExceeded, {
          Seconds: (result.elapsedMs / 1000).toFixed(2),
          Threshold: (policy.disableThresholdMs / 1000).toFixed(2),
        }),
        type: 'new_api_error',
        param: '',
        code: 'channel:response_time_exceeded',
      });
      shouldDisable = true;
    }
    if (error === null) summary.succeeded = 1;
    else summary.failed = 1;
    if (allowDisable && wasEnabled && shouldDisable && channel.auto_ban === 1) {
      await this.health.processFailure(channel, error, policy, result.upstreamOrigin, result.usingKey);
      summary.disabled = 1;
    }
    if (error === null && channel.status === CHANNEL_STATUS_AUTO_DISABLED && policy.automaticEnable) {
      await this.health.enable(channel.id, result.usingKey);
      summary.enabled = 1;
    }
    await this.health.updateResponseTime(channel.id, result.elapsedMs);
    return summary;
  }

  private async runTest(
    channel: Channel,
    user: UserBase,
    requestedModel: string,
    requestedEndpoint: string,
    isStream: boolean,
    signal: AbortSignal,
  ): Promise<TestExecution> {
    const startedAt = Date.now();
    let firstResponseAt = startedAt - 1000;
    let upstreamOrigin: string | undefined;
    let usingKey = '';
    let isMultiKey = false;
    let multiKeyIndex = 0;
    const finish = (error: RelayError | null, errorCode: string | null = error?.code ?? null): TestExecution => ({
      error,
      errorCode: error === null ? null : errorCode,
      elapsedMs: Date.now() - startedAt,
      ...(upstreamOrigin === undefined ? {} : { upstreamOrigin }),
      usingKey,
      isMultiKey,
      multiKeyIndex,
    });
    if (signal.aborted) return finish(localError('channel test cancelled'));
    if (UNSUPPORTED_CHANNEL_TYPES.has(channel.type)) {
      return finish(localError(`channel type ${channel.type} channel test is not supported`), null);
    }
    try {
      const credential = await selectChannelCredential(this.database.main, channel);
      channel = credential.channel;
      usingKey = credential.usingKey;
      isMultiKey = credential.isMultiKey;
      multiKeyIndex = credential.multiKeyIndex;
    } catch (error) {
      if (error instanceof RelayError) return finish(error);
      throw error;
    }

    const model = resolveTestModel(channel, requestedModel);
    const endpoint = requestedEndpoint.trim() === '' && channel.type === CHANNEL_TYPE_CODEX
      ? EndpointType.OpenAiResponse
      : requestedEndpoint.trim();
    const requestPath = testRequestPath(channel, model, endpoint, isStream);
    const built = buildTestRequest(model, endpoint, channel, isStream);
    if (endpoint === '' && requestPath === '/v1/embeddings' && built.kind !== 'embeddings') {
      return finish(localError('invalid embedding request type', 'convert_request_failed'));
    }
    if (endpoint === '' && requestPath === '/v1/images/generations' && built.kind !== 'image') {
      return finish(localError('invalid image request type', 'convert_request_failed'));
    }
    let estimatedPromptTokens = 0;
    const headers = { 'content-type': 'application/json' };
    let channelSettings = parseChannelSettings({});
    try {
      channelSettings = parseChannelSettings(unmarshal(channel.setting ?? ''));
    } catch {}
    let requestBody: string;
    let request = built.request;
    let upstreamModel = model;
    let claudeSettings: Awaited<ReturnType<typeof loadClaudeSettings>>;
    let geminiSettings: GeminiSettings;
    try {
      estimatedPromptTokens = estimateTestPromptTokens(model, built.kind, built.request, requestPath);
      const [modelSettings, loadedClaudeSettings, loadedGeminiSettings] = await Promise.all([
        loadRelayModelSettings(this.database.main),
        loadClaudeSettings(this.database.main),
        loadGeminiSettings(this.database.main),
      ]);
      claudeSettings = loadedClaudeSettings;
      geminiSettings = loadedGeminiSettings;
      const mappedModel = channelModelName(channel, model);
      upstreamModel = mappedModel;
      if (built.kind === 'claude') {
        const resolution = resolveRelayModel(
          model,
          mappedModel,
          modelSettings,
          claudeSettings.thinkingAdapterEnabled,
          geminiSettings.thinkingAdapterEnabled,
          channelSettings.pass_through_body_enabled,
        );
        const converted = applyRelayModelRequest(resolution, request, 'claude', channel.type, claudeSettings);
        request = convertClaudeRequest(converted.request, converted.request.model as string, {
          defaultMaxTokens: claudeDefaultMaxTokens(claudeSettings, converted.request.model as string),
          systemPrompt: channelSettings.system_prompt,
          systemPromptOverride: channelSettings.system_prompt_override,
          passThroughBodyEnabled: channelSettings.pass_through_body_enabled,
        });
        upstreamModel = request.model as string;
      } else if (built.kind === 'gemini') {
        const parsed = parseGeminiRequest(requestPath, request);
        request = convertGeminiRequest(parsed, upstreamModel, {
          systemPrompt: channelSettings.system_prompt,
          systemPromptOverride: channelSettings.system_prompt_override,
          passThroughBodyEnabled: channelSettings.pass_through_body_enabled,
        });
      } else if (built.kind === 'chat' || built.kind === 'responses' || built.kind === 'compact') {
        const resolution = resolveRelayModel(
          model,
          mappedModel,
          modelSettings,
          claudeSettings.thinkingAdapterEnabled,
          geminiSettings.thinkingAdapterEnabled,
          channelSettings.pass_through_body_enabled,
        );
        const converted = applyRelayModelRequest(
          resolution,
          request,
          built.kind === 'chat' ? 'chat' : 'responses',
          channel.type,
        );
        request = converted.request;
        upstreamModel = request.model as string;
      } else {
        request = { ...request, model: upstreamModel };
      }
    } catch (error) {
      return finish(localError(
        error instanceof Error ? error.message : 'failed to convert channel test request',
        'convert_request_failed',
      ));
    }
    try {
      requestBody = marshal(request);
    } catch {
      return finish(localError('failed to marshal channel test request', 'json_marshal_failed'));
    }
    let prepared: PreparedBilling;
    try {
      prepared = await this.billing.prepare(
        { user, group: user.group },
        upstreamModel,
        estimatedPromptTokens,
        request,
        headers,
        null,
        1,
        requestBody,
      );
    } catch (error) {
      return finish(asRelayError(error, 'model_price_error'));
    }

    const context = {
      clientHeaders: headers,
      requestUrl: requestPath,
      userId: user.id,
      userGroup: user.group,
      tokenGroup: user.group,
      usingGroup: user.group,
      originModel: model,
      upstreamModel,
      retryIndex: 0,
      isChannelTest: true,
      skipDisabledFields: true,
      onUpstreamOrigin: (origin: string): void => { upstreamOrigin = origin; },
      onFirstResponse: (): void => { firstResponseAt = Date.now(); },
    };
    let outcome: TestTransportOutcome;
    try {
      outcome = await this.dispatch(
        channel,
        request,
        upstreamModel,
        built.kind,
        requestPath,
        isStream,
        prepared,
        context,
        signal,
        claudeSettings.modelHeaders[model] ?? {},
        geminiSettings,
      );
    } catch (error) {
      return finish(normalizeTransportError(error));
    }
    if (outcome.transport.status !== 200) {
      return finish(responseError(`upstream returned status ${outcome.transport.status}`, 'bad_response'));
    }

    let body: Buffer;
    try {
      body = await readTransportBody(outcome.transport, isStream);
    } catch {
      return finish(responseError('Upstream request failed', 'read_response_body_failed'));
    }
    const bodyError = validateTestResponseBody(body, isStream);
    if (bodyError !== null) return finish(responseError(bodyError, 'bad_response_body'));

    let usage: Usage | null;
    try {
      usage = outcome.usage();
      if (usage === null) {
        if (!isStream) return finish(responseError('usage is nil', 'bad_response_body'));
        usage = emptyUsage();
        usage.promptTokens = estimatedPromptTokens;
        usage.inputTokens = estimatedPromptTokens;
        usage.totalTokens = estimatedPromptTokens;
      }
      if (built.kind === 'claude') usage.usageSemantic = 'anthropic';
    } catch {
      return finish(responseError('invalid usage type', 'bad_response_body'));
    }

    try {
      const settlement = await this.settleTestQuota(prepared, usage, outcome.clamp());
      await this.consumeLog.record({
        access: {
          user,
          group: user.group,
          clientIp: '',
          token: { id: 0, name: 'Model test' },
        },
        prepared,
        settlement,
        channel,
        multiKey: { isMultiKey, index: multiKeyIndex },
        requestedModel: model,
        upstreamModel,
        isStream,
        requestId: '',
        upstreamRequestId: outcome.transport.upstreamRequestId,
        useTimeSeconds: (Date.now() - startedAt) / 1000,
        firstResponseMs: firstResponseAt - startedAt,
        requestPath,
        content: [newMessage('Model test')],
      });
    } catch (error) {
      return finish(localError(error instanceof Error ? error.message : 'channel test billing failed'));
    }
    return finish(null);
  }

  private async dispatch(
    channel: Channel,
    request: Record<string, unknown>,
    model: string,
    kind: TestRequestKind,
    requestPath: string,
    isStream: boolean,
    prepared: PreparedBilling,
    context: OpenAIRequestContext,
    signal: AbortSignal,
    modelHeaders: Record<string, string[]>,
    geminiSettings: GeminiSettings,
  ): Promise<TestTransportOutcome> {
    const streaming = isStream && (kind === 'chat' || kind === 'responses' || kind === 'claude' || kind === 'gemini');
    if (kind === 'claude') {
      const advancedRoute = isAdvancedCustomChannel(channel.type)
        ? resolveAdvancedCustomRoute(channel, requestPath, context.originModel ?? '')
        : null;
      if (advancedRoute !== null && !advancedRoute.isNative()) {
        const result = await this.openAI.forward(
          channel,
          model,
          request,
          signal,
          advancedRoute.converter === CLAUDE_MESSAGES_TO_OPENAI_RESPONSES ? 'responses' : 'chat/completions',
          prepared.estimatedPromptTokens,
          streaming,
          undefined,
          context.originModel,
          requestPath,
          undefined,
          context,
        );
        return openAITransportOutcome(result);
      }
      const nativeAli = channel.type === 14 && supportsAliAnthropicMessages(model, this.env.relay.aliAnthropicMessagesModels);
      if (channel.type === 14 && !nativeAli) {
        const result = await this.convertedClaude.forward(
          channel,
          request,
          context.originModel ?? model,
          signal,
          prepared.estimatedPromptTokens,
          context,
        );
        return claudeTransportOutcome(result);
      }
      const result = await this.claude.forward(
        channel,
        nativeAli ? ensureAliAnthropicWebSearchEntrypoint(request) : request,
        signal,
        {
          ...context,
          betaQuery: false,
          anthropicBeta: [],
          anthropicVersion: '2023-06-01',
          modelHeaders,
          patchMessageDeltaUsage: true,
          requestPath,
          requestUrlPath: requestPath,
        },
      );
      return claudeTransportOutcome(result);
    }
    if (kind === 'gemini') {
      const advancedRoute = isAdvancedCustomChannel(channel.type)
        ? resolveAdvancedCustomRoute(channel, requestPath, context.originModel ?? '')
        : null;
      if (advancedRoute !== null && !advancedRoute.isNative()) {
        const result = await this.openAI.forward(
          channel,
          model,
          request,
          signal,
          advancedRoute.converter === GEMINI_TO_OPENAI_RESPONSES ? 'responses' : 'chat/completions',
          prepared.estimatedPromptTokens,
          streaming,
          undefined,
          context.originModel,
          requestPath,
          undefined,
          context,
        );
        return openAITransportOutcome(result);
      }
      const result = await this.gemini.forward(channel, request, signal, {
        ...context,
        kind: 'chat',
        model,
        stream: streaming,
        path: requestPath,
        settings: geminiSettings,
        clientHeaders: context.clientHeaders ?? {},
        originModel: context.originModel ?? model,
      });
      return {
        transport: result,
        usage: () => result.finalizeUsage(model, prepared.estimatedPromptTokens),
        clamp: () => result.getUsageClamp(),
      };
    }
    const endpoint: OpenAIEndpoint = kind === 'responses' ? 'responses'
      : kind === 'compact' ? 'responses/compact'
        : kind === 'embeddings' ? 'embeddings'
          : kind === 'image' ? 'images/generations'
            : kind === 'rerank' ? 'rerank'
              : 'chat/completions';
    const result = await this.openAI.forward(
      channel,
      model,
      request,
      signal,
      endpoint,
      prepared.estimatedPromptTokens,
      streaming,
      undefined,
      context.originModel,
      requestPath,
      undefined,
      context,
    );
    return openAITransportOutcome(result);
  }

  private async settleTestQuota(
    prepared: PreparedBilling,
    usage: Usage,
    usageClamp: QuotaClamp | null,
  ): Promise<Settlement> {
    let quota = 0;
    let clamp = usageClamp;
    let logInfo: Settlement['logInfo'] = { billing_mode: 'ratio' };
    if (prepared.snapshot !== null) {
      const snapshot = prepared.snapshot;
      const used = usedVarsByHash(snapshot.exprString, snapshot.exprHash) ?? new Set<string>();
      const [actual, hasActual] = canonicalUsage(usage.billingUsage);
      const params = buildTieredTokenParams(hasActual ? actual : usage, used, usage.usageSemantic === 'anthropic');
      const result = computeTieredQuotaWithRequest(snapshot, params, {
        ...prepared.requestInput,
        usage: null,
        imageCount: prepared.imageCount,
      });
      quota = result.actualQuotaAfterGroup;
      clamp ??= result.clamp;
      logInfo = {
        billing_mode: 'tiered_expr',
        expr_b64: Buffer.from(snapshot.exprString, 'utf8').toString('base64'),
        matched_tier: result.matchedTier,
        request_rules: result.requestRules,
        billing_unit: result.billingUnit,
      };
      if (result.fixedPrice !== undefined) logInfo.fixed_price = result.fixedPrice;
      if (result.billingTokens !== undefined) logInfo.billing_tokens = result.billingTokens;
      if (result.imageCount !== undefined) logInfo.image_count = result.imageCount;
    } else if (prepared.pricing.kind === 'token') {
      const pricing = prepared.pricing.legacy;
      const [completionQuota, completionClamp] = quotaRoundChecked(usage.completionTokens * pricing.completionRatio);
      clamp ??= completionClamp;
      const [combinedQuota, combinedClamp] = quotaRoundChecked(usage.promptTokens + completionQuota);
      clamp ??= combinedClamp;
      const [modelQuota, modelClamp] = quotaRoundChecked(combinedQuota * pricing.modelRatio);
      clamp ??= modelClamp;
      quota = pricing.modelRatio !== 0 && modelQuota <= 0 ? 1 : modelQuota;
    } else if (prepared.pricing.kind === 'request') {
      const [requestQuota, requestClamp] = quotaFromFloatChecked(prepared.pricing.price * QUOTA_PER_UNIT);
      quota = requestQuota;
      clamp ??= requestClamp;
    }
    const [safeQuota, settlementClamp] = quotaFromDecimalChecked(quota);
    clamp ??= settlementClamp;
    const saturation = clampAuditMap(clamp);
    if (saturation !== null) logInfo.quota_saturation = saturation;
    return {
      quota: safeQuota,
      promptTokens: usage.promptTokens,
      completionTokens: usage.completionTokens,
      clamp,
      logInfo,
      billingUsage: usage,
      imageCount: null,
    };
  }
}

function resolveTestModel(channel: Channel, requested: string): string {
  const explicit = requested.trim();
  if (explicit !== '') return explicit;
  const configured = channel.test_model?.trim() ?? '';
  if (configured !== '') return configured;
  const models = channelModels(channel);
  return models[0]?.trim() || 'gpt-4o-mini';
}

function channelModels(channel: Channel): string[] {
  try {
    const value = unmarshal(channel.models);
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

function testRequestPath(channel: Channel, model: string, endpoint: string, isStream: boolean): string {
  let path = ENDPOINT_PATHS[endpoint] ?? '/v1/chat/completions';
  if (endpoint === '') {
    const lower = model.toLowerCase();
    if (lower.includes('rerank')) path = '/v1/rerank';
    if (lower.includes('embedding') || model.startsWith('m3e') || model.includes('bge-') || lower.includes('embed') || channel.type === CHANNEL_TYPE_MOKA_AI) {
      path = '/v1/embeddings';
    }
    if (channel.type === CHANNEL_TYPE_VOLCENGINE && model.includes('seedream')) path = '/v1/images/generations';
    if (lower.includes('codex')) path = '/v1/responses';
  }
  path = path.replaceAll('{model}', model);
  if (isStream && endpoint === EndpointType.Gemini) path = path.replace(':generateContent', ':streamGenerateContent');
  return path;
}

function buildTestRequest(
  model: string,
  endpoint: string,
  channel: Channel,
  isStream: boolean,
): { request: Record<string, unknown>; kind: TestRequestKind } {
  const input = [{ role: 'user', content: 'hi' }];
  if (endpoint === EndpointType.Embeddings) return { request: { model, input: ['hello world'] }, kind: 'embeddings' };
  if (endpoint === EndpointType.ImageGeneration) {
    return { request: { model, prompt: 'a cute cat', n: 1, size: '1024x1024' }, kind: 'image' };
  }
  if (endpoint === EndpointType.JinaRerank) {
    return {
      request: {
        model,
        query: 'What is Deep Learning?',
        documents: ['Deep Learning is a subset of machine learning.', 'Machine learning is a field of artificial intelligence.'],
        top_n: 2,
      },
      kind: 'rerank',
    };
  }
  if (endpoint === EndpointType.OpenAiResponse) return { request: { model, input, stream: isStream }, kind: 'responses' };
  if (endpoint === EndpointType.OpenAiResponseCompact) return { request: { model, input }, kind: 'compact' };
  if (endpoint === EndpointType.Anthropic) {
    return { request: { model, stream: isStream, max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] }, kind: 'claude' };
  }
  if (endpoint === EndpointType.Gemini) {
    return {
      request: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }], generationConfig: { maxOutputTokens: 3000 } },
      kind: 'gemini',
    };
  }
  if (endpoint === EndpointType.OpenAi) {
    return {
      request: {
        model,
        stream: isStream,
        messages: [{ role: 'user', content: 'hi' }],
        max_tokens: 16,
        ...(isStream ? { stream_options: { include_usage: true } } : {}),
      },
      kind: 'chat',
    };
  }
  const lower = model.toLowerCase();
  if (lower.includes('rerank')) {
    return {
      request: {
        model,
        query: 'What is Deep Learning?',
        documents: ['Deep Learning is a subset of machine learning.', 'Machine learning is a field of artificial intelligence.'],
        top_n: 2,
      },
      kind: 'rerank',
    };
  }
  if (lower.includes('embedding') || model.startsWith('m3e') || model.includes('bge-')) {
    return { request: { model, input: ['hello world'] }, kind: 'embeddings' };
  }
  if (lower.includes('codex')) return { request: { model, input, stream: isStream }, kind: 'responses' };
  return { request: chatTestRequest(model, isStream), kind: 'chat' };
}

function chatTestRequest(model: string, isStream: boolean): Record<string, unknown> {
  const request: Record<string, unknown> = {
    model,
    stream: isStream,
    messages: [{ role: 'user', content: 'hi' }],
  };
  if (isStream) request.stream_options = { include_usage: true };
  if (isOpenAiReasoningOModel(model)) request.max_completion_tokens = 16;
  else if (model.includes('thinking')) {
    if (!model.includes('claude')) request.max_tokens = 50;
  } else request.max_tokens = model.includes('gemini') ? 3000 : 16;
  return request;
}

function estimateTestPromptTokens(model: string, kind: TestRequestKind, request: Record<string, unknown>, path: string): number {
  if (kind === 'responses') return estimateResponsesPromptTokens(model, request);
  if (kind === 'compact') return estimateResponsesCompactPromptTokens(model, request);
  if (kind === 'embeddings') return estimateEmbeddingPromptTokens(model, request);
  if (kind === 'image') return estimateImagePromptTokens(model, request);
  if (kind === 'rerank') return estimateRerankPromptTokens(model, request);
  if (kind === 'claude') return estimateClaudePromptTokens(model, request);
  if (kind === 'gemini') return estimateGeminiPromptTokens(model, parseGeminiRequest(path, request));
  return estimateChatPromptTokens(model, request);
}

function openAITransportOutcome(result: UpstreamTransportResult): TestTransportOutcome {
  return {
    transport: result,
    usage: () => {
      const raw = result.getRawUsage?.() ?? result.getUsage();
      return raw === null ? null : usageFromJson(raw);
    },
    clamp: () => result.getUsageClamp?.() ?? null,
  };
}

function claudeTransportOutcome(result: ClaudeUpstreamResult): TestTransportOutcome {
  return {
    transport: result,
    usage: () => result.getUsage(),
    clamp: () => result.getUsageClamp(),
  };
}

async function readTransportBody(transport: TestTransport, isStream: boolean): Promise<Buffer> {
  if (transport.stream === null) {
    if (transport.body === null) throw new Error('response body is missing');
    return transport.body;
  }
  const chunks: Buffer[] = [];
  let retained = 0;
  for await (const chunk of transport.stream) {
    if (retained < MAX_STREAM_LOG_BYTES) {
      const bytes = Buffer.from(chunk);
      const take = Math.min(bytes.length, MAX_STREAM_LOG_BYTES - retained);
      chunks.push(bytes.subarray(0, take));
      retained += take;
    }
  }
  return Buffer.concat(chunks);
}

function validateTestResponseBody(body: Buffer, isStream: boolean): string | null {
  const text = body.toString('utf8').trim();
  const embeddedError = detectErrorMessage(text);
  if (embeddedError !== null) return embeddedError;
  if (!isStream) return null;
  if (text === '') return 'stream response body is empty';
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:')) continue;
    const payload = trimmed.slice('data:'.length).trim();
    if (payload !== '' && payload !== '[DONE]') return null;
  }
  return 'stream response body does not contain a valid stream event';
}

function detectErrorMessage(text: string): string | null {
  if (text === '') return null;
  const whole = errorMessageFromJson(text);
  if (whole !== null) return `upstream error: ${whole}`;
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:')) continue;
    const payload = trimmed.slice('data:'.length).trim();
    if (payload === '' || payload === '[DONE]') continue;
    const message = errorMessageFromJson(payload);
    if (message !== null) return `upstream error: ${message}`;
  }
  return null;
}

function errorMessageFromJson(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return null;
  let value: unknown;
  try {
    value = unmarshal(trimmed);
  } catch {
    return null;
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (!Object.hasOwn(record, 'error') || record.error === null) return null;
  const error = record.error;
  let message = '';
  if (typeof error === 'object' && !Array.isArray(error)) {
    const nested = error as Record<string, unknown>;
    if (typeof nested.message === 'string') message = nested.message;
    if (message === '' && nested.error !== null && typeof nested.error === 'object' && !Array.isArray(nested.error)) {
      const deep = nested.error as Record<string, unknown>;
      if (typeof deep.message === 'string') message = deep.message;
    }
  } else if (typeof error === 'string') message = error;
  if (message === '') {
    try {
      message = marshal(error);
    } catch {
      message = '';
    }
  }
  message = message.trim();
  return message === '' ? 'upstream returned error payload' : message;
}

function normalizeTransportError(error: unknown): RelayError {
  if (!(error instanceof RelayError)) return localError(error instanceof Error ? error.message : 'channel test request failed');
  if (
    error.code === 'do_request_failed' ||
    error.code === 'read_response_body_failed' ||
    error.code === 'bad_response_body' ||
    error.code === 'channel:param_override_invalid' ||
    error.code === 'channel:model_mapped_error' ||
    error.retryable ||
    error instanceof Error && error.message.startsWith('parameter override')
  ) {
    return error;
  }
  if (error.upstream) return responseError(error.message, 'bad_response');
  return error;
}

function responseError(message: string, code: string): RelayError {
  return new RelayError(500, { message, type: 'new_api_error', param: '', code }, false, true);
}

function localError(message: string, code = 'internal_error'): RelayError {
  return new RelayError(500, { message, type: 'new_api_error', param: '', code }, true);
}

function asRelayError(error: unknown, code: string): RelayError {
  return error instanceof RelayError ? error : localError(error instanceof Error ? error.message : 'channel test failed', code);
}

function supportsAliAnthropicMessages(model: string, patterns: readonly string[]): boolean {
  const normalized = model.toLowerCase().trim();
  return normalized !== '' && patterns.some((pattern) => {
    const candidate = pattern.toLowerCase().trim();
    return candidate !== '' && normalized.includes(candidate);
  });
}

function waitFor(milliseconds: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(done, milliseconds);
    function done(): void {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done, { once: true });
  });
}
