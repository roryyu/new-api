import { Controller, Optional, Post, Req, Res, UseGuards } from '@nestjs/common';
import { Request, Response } from 'express';

import {
  ADVANCED_CUSTOM_CHANNEL_TYPES,
  CHANNEL_TYPE_ALI,
  CHANNEL_TYPE_ANTHROPIC,
  CHANNEL_TYPE_DEEPSEEK,
  CHANNEL_TYPE_MOONSHOT,
  CHANNEL_TYPE_NEWAPI,
  CHANNEL_TYPE_SUB2API,
  isAdvancedCustomChannel,
  CHANNEL_TYPE_TASK_PLUGIN,
} from '../common/constants';
import { unmarshal } from '../common/json';
import { REQUEST_ID_KEY, UPSTREAM_REQUEST_ID_KEY } from '../common/request-id';
import { sysError } from '../common/sys-log';
import { CONTEXT_KEY_LANGUAGE } from '../constant/context';
import { loadEnv, type ServerEnv } from '../config/env';
import { DatabaseService } from '../db/database';
import { claudeErrorBody } from '../http/error-shapes';
import {
  channelModelName,
  ChannelAffinityBindingError,
  ChannelSelectionError,
  RelayChannelRouter,
  type RelayChannelAffinityRequest,
} from '../model/channel-select';
import { ChannelCredentialError } from '../model/channel-key';
import { parseChannelOtherSettings, parseChannelSettings } from '../relaykit/dto/channel-settings';
import { CLAUDE_MESSAGES_TO_OPENAI_RESPONSES } from '../relaykit/relayconvert/claude-openai';
import { affinityBindingUnavailable, modelNotFound, RelayError } from '../relay/errors';
import { RelayAuthGuard, getRelayAccess } from '../relay/relay-auth.guard';
import { resolveAdvancedCustomRoute } from '../relay/upstream/advanced-custom-route';
import { ClaudeOpenAIUpstreamService } from '../relay/upstream/claude-openai-transport';
import { ClaudeUpstreamService, type ClaudeUpstreamResult } from '../relay/upstream/claude-transport';
import { OpenAIUpstreamService, type UpstreamTransportResult } from '../relay/upstream/openai-transport';
import { BillingService, type BillingSession, type Settlement } from '../service/billing-session';
import { ChannelAffinityService } from '../service/channel-affinity';
import { ChannelHealthService } from '../service/channel-health';
import { upstreamUsageFromJson } from '../service/billing-usage';
import { claudeDefaultMaxTokens, loadClaudeSettings } from '../setting/claude-settings';
import {
  convertClaudeRequest,
  ensureAliAnthropicWebSearchEntrypoint,
  estimateClaudePromptTokens,
  parseClaudeRequest,
  type ParsedClaudeRequest,
} from '../service/claude-request';
import { ConsumeLogService, type ConsumeLogEntry } from '../service/consume-log';
import { TaskMetricsService, type RelayMetricObservation } from '../service/task-metrics';
import { ModelRequestRateLimitService } from '../service/model-rate-limit';
import { RelayAccessService, type RelayAccess } from '../service/relay-access';
import { shouldRetryRelayError } from '../service/relay-retry';
import { applyRelayModelRequest, applyRequestPluginReasoning, resolveRelayModel } from '../service/relay-reasoning';
import { RequestPluginRelayService, type RelayRequestPluginLifecycle } from '../service/request-plugin-relay';
import { loadRelayModelSettings } from '../setting/model-settings';
import { loadGeminiSettings } from '../setting/gemini-settings';
import { effectiveEffort } from '../relaykit/relayconvert/reasoning';
import type { GeminiReasoningDiagnostic } from '../relaykit/relayconvert/gemini-reasoning';
import type { ConversionDiagnostic } from '../relaykit/types/conversion';
import { ConversionDiagnosticRecorder } from '../service/conversion-diagnostics';

const CLAUDE_CHANNEL_TYPES = [
  CHANNEL_TYPE_ALI,
  CHANNEL_TYPE_ANTHROPIC,
  CHANNEL_TYPE_DEEPSEEK,
  CHANNEL_TYPE_MOONSHOT,
  CHANNEL_TYPE_NEWAPI,
  CHANNEL_TYPE_SUB2API,
  ...ADVANCED_CUSTOM_CHANNEL_TYPES,
  CHANNEL_TYPE_TASK_PLUGIN,
];
const UNSAFE_UPSTREAM_RESPONSE_HEADERS = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade', 'content-length',
  'content-encoding', 'set-cookie', 'x-oneapi-request-id', 'x-upstream-request-id',
]);

@Controller('v1')
@UseGuards(RelayAuthGuard)
export class RelayClaudeController {
  constructor(
    private readonly accessService: RelayAccessService,
    private readonly billing: BillingService,
    private readonly upstream: ClaudeUpstreamService,
    private readonly convertedUpstream: ClaudeOpenAIUpstreamService,
    private readonly openAIUpstream: OpenAIUpstreamService,
    private readonly consumeLog: ConsumeLogService,
    private readonly rateLimit: ModelRequestRateLimitService,
    private readonly database: DatabaseService,
    private readonly affinity: ChannelAffinityService,
    private readonly channelHealth: ChannelHealthService,
    private readonly metrics: TaskMetricsService,
    private readonly requestPlugins: RequestPluginRelayService,
    @Optional() env?: ServerEnv,
  ) {
    this.aliAnthropicMessagesModels = (env ?? loadEnv()).relay.aliAnthropicMessagesModels;
  }

  private readonly aliAnthropicMessagesModels: string[];

  @Post('messages')
  async messages(@Req() req: Request, @Res() res: Response): Promise<void> {
    const access = getRelayAccess(res);
    const requestId = String(res.locals[REQUEST_ID_KEY] ?? '');
    const language = res.locals[CONTEXT_KEY_LANGUAGE];
    const reservation = await this.rateLimit.admit(
      access,
      requestId,
      typeof language === 'string' ? language : '',
    );
    let completed = false;
    const complete = async (succeeded: boolean): Promise<void> => {
      if (completed) return;
      completed = true;
      await reservation?.complete(succeeded);
    };
    const requestStartedAt = Date.now();
    const observation: RelayMetricObservation = { startedAt: requestStartedAt };
    const conversionDiagnostics = new ConversionDiagnosticRecorder(res.locals);
    let lifecycle: RelayRequestPluginLifecycle | null = null;
    try {
      lifecycle = await this.requestPlugins.begin(req, res, access, requestId, 'claude', requestStartedAt);
      const parsed = parseClaudeRequest(req.body);
      observation.model = parsed.model;
      observation.isStream = parsed.request.stream === true;
      lifecycle.setModel(parsed.model);
      await this.handleRelay(
        req, res, access, requestId, parsed, complete, observation, lifecycle, conversionDiagnostics,
      );
    } catch (error) {
      lifecycle?.fail(error);
      observation.error = error;
      await complete(false);
      throw error;
    } finally {
      this.metrics.finishRelay(observation);
    }
  }

  private async handleRelay(
    req: Request,
    res: Response,
    access: RelayAccess,
    requestId: string,
    parsed: ParsedClaudeRequest,
    complete: (succeeded: boolean) => Promise<void>,
    observation: RelayMetricObservation,
    lifecycle: RelayRequestPluginLifecycle,
    conversionDiagnostics: ConversionDiagnosticRecorder,
  ): Promise<void> {
    const router = this.channelRouter(access);
    while (true) {
      try {
        await this.handleRelayAttempt(
          req, res, access, requestId, parsed, complete, router, observation, lifecycle, conversionDiagnostics,
        );
        return;
      } catch (error) {
        if (!this.retry(error, access, router)) throw error;
      }
    }
  }

  private async handleRelayAttempt(
    req: Request,
    res: Response,
    access: RelayAccess,
    requestId: string,
    parsed: ParsedClaudeRequest,
    complete: (succeeded: boolean) => Promise<void>,
    router: RelayChannelRouter,
    observation: RelayMetricObservation,
    lifecycle: RelayRequestPluginLifecycle,
    conversionDiagnostics: ConversionDiagnosticRecorder,
  ): Promise<void> {
    this.accessService.authorizeModel(access, parsed.model);
    let selection: Awaited<ReturnType<RelayClaudeController['selectChannel']>>;
    try {
      selection = await this.selectChannel(
        parsed.model,
        req.path,
        router,
        this.affinityRequest(req, res, access),
      );
    } catch (error) {
      if (error instanceof ChannelAffinityBindingError) throw affinityBindingUnavailable();
      if (error instanceof ChannelSelectionError) throw modelNotFound(parsed.model);
      throw error;
    }

    const billedAccess: RelayAccess = { ...access, group: selection.group };
    observation.group = selection.group;
    const estimatePromptTokens = estimateClaudePromptTokens(parsed.model, parsed.request);
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(req.headers)) {
      if (typeof value === 'string') headers[name.toLowerCase()] = value;
    }
    const prepared = await this.billing.prepare(billedAccess, parsed.model, estimatePromptTokens, parsed.request, headers);
    const session = await this.billing.reserve(billedAccess, prepared, selection.channel.id);
    const startedAt = Date.now();
    const clientAbort = new AbortController();
    const onRequestAbort = (): void => { observation.clientAborted = true; clientAbort.abort(); };
    const onResponseClose = (): void => {
      if (!res.writableEnded) { observation.clientAborted = true; clientAbort.abort(); }
    };
    req.once('aborted', onRequestAbort);
    res.once('close', onResponseClose);
    let responseStarted = false;
    let upstreamOrigin: string | undefined;
    let relayFormat = 'claude';

    try {
      let channelSettings = parseChannelSettings({});
      let otherSettings = parseChannelOtherSettings({});
      try {
        channelSettings = parseChannelSettings(unmarshal(selection.channel.setting ?? ''));
      } catch {}
      try {
        otherSettings = parseChannelOtherSettings(unmarshal(selection.channel.settings));
      } catch {}
      const [claudeSettings, geminiSettings, modelSettings] = await Promise.all([
        loadClaudeSettings(this.database.main),
        loadGeminiSettings(this.database.main),
        loadRelayModelSettings(this.database.main),
      ]);
      const mappedModel = channelModelName(selection.channel, parsed.model);
      lifecycle.setAttempt({
        group: selection.group,
        channel: { id: selection.channel.id, type: selection.channel.type },
        boundInstanceIds: channelSettings.request_plugins ?? [],
        upstreamModel: mappedModel,
        attempt: router.attemptIndex,
      });
      let resolution = resolveRelayModel(
        parsed.model,
        mappedModel,
        modelSettings,
        claudeSettings.thinkingAdapterEnabled,
        geminiSettings.thinkingAdapterEnabled,
        channelSettings.pass_through_body_enabled,
      );
      if (!resolution.bypass) {
        const modifierEffort = resolution.parsed.hasThinking ? effectiveEffort(resolution.parsed.intent) : '';
        const pluginEffort = await lifecycle.runRequest(parsed.request, modifierEffort, clientAbort.signal);
        resolution = applyRequestPluginReasoning(resolution, pluginEffort);
      }
      const converted = applyRelayModelRequest(
        resolution,
        parsed.request,
        'claude',
        selection.channel.type,
        claudeSettings,
      );
      const request = convertClaudeRequest(converted.request, converted.request.model as string, {
        defaultMaxTokens: claudeDefaultMaxTokens(claudeSettings, converted.request.model as string),
        systemPrompt: channelSettings.system_prompt,
        systemPromptOverride: channelSettings.system_prompt_override,
        allowServiceTier: otherSettings.allow_service_tier,
        allowInferenceGeo: otherSettings.allow_inference_geo,
        allowSpeed: otherSettings.allow_speed,
        passThroughBodyEnabled: channelSettings.pass_through_body_enabled,
      });
      const upstreamModel = typeof request.model === 'string' ? request.model : converted.request.model as string;
      lifecycle.setAttempt({ upstreamModel, attempt: router.attemptIndex });
      const replySession = lifecycle.openReply('claude', request.stream === true);
      const nativeAliClaude = selection.channel.type === CHANNEL_TYPE_ALI &&
        supportsAliAnthropicMessages(upstreamModel, this.aliAnthropicMessagesModels);
      const advancedRoute = isAdvancedCustomChannel(selection.channel.type)
        ? resolveAdvancedCustomRoute(selection.channel, req.path, parsed.model)
        : null;
      const rawBody = (req as Request & { rawBody?: Buffer }).rawBody?.toString('utf8');
      const passThroughBody = rawBody !== undefined &&
        (modelSettings.passThroughRequestEnabled || channelSettings.pass_through_body_enabled === true);
      const overrideContext = this.paramOverrideContext(
        req, access, selection, parsed.model, upstreamModel, headers, router,
      );
      const reasoningDiagnostics: GeminiReasoningDiagnostic[] = [];
      const transportContext = {
        ...overrideContext,
        pluginKeyIndex: selection.multiKeyIndex,
        requestPlugins: lifecycle.transportState(),
        geminiReasoning: {
          suffixIntent: resolution.parsed.intent,
          hasThinking: resolution.parsed.hasThinking,
          preserveSuffix: resolution.preserveThinkingSuffix,
          settings: geminiSettings,
          diagnostics: reasoningDiagnostics,
        },
        onConversionDiagnostics: (diagnostics: ConversionDiagnostic[]) => conversionDiagnostics.record(diagnostics),
        onUpstreamOrigin: (origin: string) => { upstreamOrigin = origin; },
        onFinalRelayFormat: (format: string) => { relayFormat = format; },
        onFirstResponse: () => {
          observation.firstResponseAt ??= Date.now();
          lifecycle.setFirstResponseAt(observation.firstResponseAt);
        },
      };
      let result: ClaudeUpstreamResult;
      if (!passThroughBody && advancedRoute !== null && !advancedRoute.isNative()) {
        const converted = await this.openAIUpstream.forward(
          selection.channel,
          upstreamModel,
          request,
          clientAbort.signal,
          advancedRoute.converter === CLAUDE_MESSAGES_TO_OPENAI_RESPONSES
            ? 'responses'
            : 'chat/completions',
          prepared.estimatedPromptTokens,
          request.stream === true,
          undefined,
          parsed.model,
          req.path,
          undefined,
          transportContext,
        );
        result = convertedClaudeResult(converted);
      } else if (!passThroughBody && selection.channel.type === CHANNEL_TYPE_ALI && !nativeAliClaude) {
        result = await this.convertedUpstream.forward(
          selection.channel,
          request,
          parsed.model,
          clientAbort.signal,
          prepared.estimatedPromptTokens,
          transportContext,
        );
      } else {
        result = await this.upstream.forward(
          selection.channel,
          nativeAliClaude ? ensureAliAnthropicWebSearchEntrypoint(request) : request,
          clientAbort.signal,
          {
            betaQuery: req.query.beta === 'true' || otherSettings.claude_beta_query === true,
            anthropicBeta: requestBetaHeaders(req.rawHeaders),
            anthropicVersion: headerValue(req, 'anthropic-version') || '2023-06-01',
            modelHeaders: claudeSettings.modelHeaders[parsed.model] ?? {},
            patchMessageDeltaUsage: channelSettings.pass_through_body_enabled !== true,
            requestPath: req.path,
            requestUrlPath: req.originalUrl,
            rawBody,
            passThroughBody,
            ...transportContext,
          },
        );
      }
      observation.status = result.status;
      observation.businessRejection = result.businessRejection?.() === true;
      observation.succeeded = result.status < 400 && !result.getOutcome().failed && !observation.businessRejection;
      observation.outputTokens = result.getUsage().outputTokens;
      res.setHeader(UPSTREAM_REQUEST_ID_KEY, result.upstreamRequestId);
      applyUpstreamResponseHeaders(res, result.headers);

      if (result.stream !== null) {
        responseStarted = true;
        res.status(result.status);
        res.setHeader('Content-Type', result.headers['content-type'] ?? 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Connection', 'keep-alive');
        res.setHeader('X-Accel-Buffering', 'no');
        res.flushHeaders();
        let succeeded = false;
        const reply = replySession === null ? null : lifecycle.replyStream(
          replySession,
          'claude',
          async (chunk) => {
            if (!res.write(chunk)) await waitForDrain(res, clientAbort.signal);
          },
          () => clientAbort.abort(),
          clientAbort.signal,
        );
        try {
          for await (const chunk of result.stream) {
            if (reply === null) {
              if (!res.write(chunk)) await waitForDrain(res, clientAbort.signal);
            } else {
              await reply.push(chunk);
              if (reply.wasStopped) break;
            }
          }
          if (reply !== null) await reply.finish();
          const replyError = reply?.stopError ?? null;
          if (replyError !== null) {
            observation.businessRejection = true;
            lifecycle.fail(replyError);
          }
          observation.streamFinished = result.getStreamFinished();
          observation.outputTokens = result.getUsage().outputTokens;
          observation.businessRejection = result.businessRejection?.() === true || replyError !== null;
          succeeded = result.status < 400 && !result.getOutcome().failed && !observation.businessRejection;
          observation.succeeded = succeeded;
          observation.upstreamOutcome = {
            ...result.getOutcome(),
            succeeded,
            status: result.status,
            streamFinished: observation.streamFinished,
            ...(replyError === null ? {} : { error: replyError }),
          };
        } catch (error) {
          observation.upstreamOutcome = {
            ...result.getOutcome(),
            succeeded: false,
            status: result.status,
            streamFinished: result.getStreamFinished(),
            error,
          };
          throw error;
        } finally {
          observation.businessRejection = result.businessRejection?.() === true;
          const settlement = await this.finishStream(session, result, upstreamModel, prepared.estimatedPromptTokens, {
            access: billedAccess,
            prepared,
            channel: selection.channel,
            multiKey: { isMultiKey: selection.isMultiKey, index: selection.multiKeyIndex },
            requestedModel: parsed.model,
            upstreamModel,
            isStream: true,
            requestId,
            upstreamRequestId: result.upstreamRequestId,
            useTimeSeconds: (Date.now() - startedAt) / 1000,
            requestPath: req.path,
            affinity: router.affinityMatch,
            relayFormat,
            requestPlugins: lifecycle.plan.audit(false),
            conversionDiagnostics: conversionDiagnostics.snapshot(),
            conversionDiagnosticsTruncated: conversionDiagnostics.isTruncated(),
          });
          lifecycle.setSettlement(settlement);
        }
        await complete(succeeded);
        if (succeeded) await router.record(selection.channel.id);
        res.end();
        return;
      }

      if (result.body === null) throw new Error('upstream response body is missing');
      observation.upstreamOutcome = {
        succeeded: result.status < 400 && !result.getOutcome().failed && result.businessRejection?.() !== true,
        status: result.status,
        streamFinished: result.getStreamFinished(),
        ...result.getOutcome(),
      };
      const settlement = await this.settle(session, result, upstreamModel, prepared.estimatedPromptTokens);
      lifecycle.setSettlement(settlement);
      const logEntry = {
        access: billedAccess,
        prepared,
        channel: selection.channel,
        multiKey: { isMultiKey: selection.isMultiKey, index: selection.multiKeyIndex },
        requestedModel: parsed.model,
        upstreamModel,
        isStream: false,
        requestId,
        upstreamRequestId: result.upstreamRequestId,
        useTimeSeconds: (Date.now() - startedAt) / 1000,
        requestPath: req.path,
        affinity: router.affinityMatch,
        relayFormat,
        conversionDiagnostics: conversionDiagnostics.snapshot(),
        conversionDiagnosticsTruncated: conversionDiagnostics.isTruncated(),
      };
      let responseBody: unknown = result.body;
      if (replySession !== null) {
        let payload: unknown;
        try {
          payload = unmarshal(result.body.toString('utf8'));
        } catch {
          payload = undefined;
        }
        if (payload !== undefined) {
          const rewritten = await lifecycle.applyWholeReply(
            replySession,
            'claude',
            payload,
            result.status,
            result.headers['content-type'] ?? 'application/json',
            clientAbort.signal,
          );
          responseBody = rewritten.body;
          if (rewritten.error !== undefined) {
            lifecycle.fail(rewritten.error);
            observation.businessRejection = true;
            observation.error = rewritten.error;
            observation.succeeded = false;
            observation.status = rewritten.error.status;
            observation.upstreamOutcome = {
              ...observation.upstreamOutcome,
              succeeded: false,
              status: rewritten.error.status,
              error: rewritten.error,
            };
            await this.writeConsumeLog(settlement, { ...logEntry, requestPlugins: lifecycle.plan.audit(false) });
            await complete(false);
            responseStarted = true;
            res.status(rewritten.error.status).json(claudeErrorBody(rewritten.error.error));
            return;
          }
        }
      }
      await this.writeConsumeLog(settlement, { ...logEntry, requestPlugins: lifecycle.plan.audit(false) });
      const succeeded = result.status < 400 && !result.getOutcome().failed && result.businessRejection?.() !== true;
      observation.succeeded = succeeded;
      observation.streamFinished = result.getStreamFinished();
      observation.outputTokens = result.getUsage().outputTokens;
      await complete(succeeded);
      if (succeeded) await router.record(selection.channel.id);
      responseStarted = true;
      res.status(result.status);
      res.setHeader('Content-Type', result.headers['content-type'] ?? 'application/json');
      res.send(responseBody);
    } catch (error) {
      await this.channelHealth.processFailure(selection.channel, error, access.channelDisable, upstreamOrigin, selection.usingKey);
      if (!responseStarted) {
        try {
          await session.refund(this.database);
        } catch (refundError) {
          sysError(`failed to refund relay reservation: ${errorMessage(refundError)}`);
        }
      } else {
        observation.error = error;
        observation.succeeded = false;
        await complete(false);
        res.end();
        return;
      }
      throw error;
    } finally {
      req.removeListener('aborted', onRequestAbort);
      res.removeListener('close', onResponseClose);
    }
  }

  private selectChannel(
    model: string,
    requestPath: string,
    router: RelayChannelRouter,
    affinityRequest: RelayChannelAffinityRequest,
  ) {
    return router.select(this.database.main, model, CLAUDE_CHANNEL_TYPES, requestPath, affinityRequest);
  }

  private paramOverrideContext(
    req: Request,
    access: RelayAccess,
    selection: Awaited<ReturnType<RelayClaudeController['selectChannel']>>,
    originModel: string,
    upstreamModel: string,
    headers: Record<string, string>,
    router: RelayChannelRouter,
  ) {
    return {
      clientHeaders: headers,
      requestUrl: req.originalUrl,
      userId: access.user.id,
      userGroup: access.user.group,
      tokenGroup: access.token.group || access.user.group,
      usingGroup: selection.group,
      originModel,
      upstreamModel,
      retryIndex: router.attemptIndex,
      lastError: router.lastFailure,
      headerOverride: selection.channel.header_override,
      paramOverride: router.paramOverride(selection.channel),
    };
  }

  private affinityRequest(req: Request, res: Response, access: RelayAccess): RelayChannelAffinityRequest {
    return {
      headers: req.headers,
      body: req.body,
      context: {
        userId: access.user.id,
        tokenId: access.token.id,
        group: access.group,
        values: res.locals,
        rawBody: (req as Request & { rawBody?: Buffer }).rawBody?.toString('utf8'),
      },
    };
  }

  private channelRouter(access: RelayAccess): RelayChannelRouter {
    return new RelayChannelRouter(
      access.group,
      access.autoGroups,
      access.token.cross_group_retry,
      access.pinnedChannelId,
      access.retry.times,
      this.affinity,
    );
  }

  private retry(error: unknown, access: RelayAccess, router: RelayChannelRouter): boolean {
    if (error instanceof ChannelCredentialError) return false;
    if (error instanceof RelayError && error.code === 'model_not_found') return false;
    if (!shouldRetryRelayError(error, access.retry, router.canRetry() ? 1 : 0, access.pinnedChannelId > 0)) return false;
    if (error instanceof RelayError) {
      router.recordFailure({
        status: error.status,
        message: error.message,
        code: error.code,
        type: error.error.type,
        skipRetry: error.skipRetry,
      });
    }
    router.advance();
    return true;
  }

  private async settle(
    session: BillingSession,
    result: ClaudeUpstreamResult,
    upstreamModel: string,
    estimatedPromptTokens: number,
  ): Promise<Settlement> {
    return session.settle(
      result.finalizeUsage(upstreamModel, estimatedPromptTokens),
      this.database,
      undefined,
      false,
      result.getUsageClamp(),
      result.getToolCounts?.() ?? undefined,
    );
  }

  private async finishStream(
    session: BillingSession,
    result: ClaudeUpstreamResult,
    upstreamModel: string,
    estimatedPromptTokens: number,
    entry: Omit<ConsumeLogEntry, 'settlement'>,
  ): Promise<Settlement> {
    try {
      const settlement = await this.settle(session, result, upstreamModel, estimatedPromptTokens);
      await this.writeConsumeLog(settlement, entry);
      return settlement;
    } catch (error) {
      sysError(`failed to settle streamed relay request: ${errorMessage(error)}`);
      throw error;
    }
  }

  private async writeConsumeLog(settlement: Settlement, entry: Omit<ConsumeLogEntry, 'settlement'>): Promise<void> {
    await this.consumeLog.record({ ...entry, settlement });
  }
}

function applyUpstreamResponseHeaders(res: Response, headers: Record<string, string>): void {
  for (const [name, value] of Object.entries(headers)) {
    const normalized = name.toLowerCase();
    if (UNSAFE_UPSTREAM_RESPONSE_HEADERS.has(normalized) || value === '') continue;
    try {
      res.setHeader(name, value);
    } catch {}
  }
}

function convertedClaudeResult(result: UpstreamTransportResult): ClaudeUpstreamResult {
  const usage = (): ReturnType<typeof upstreamUsageFromJson> =>
    upstreamUsageFromJson(result.getRawUsage?.() ?? result.getUsage());
  return {
    status: result.status,
    headers: result.headers,
    body: result.body,
    stream: result.stream,
    getUsage: usage,
    getResponseText: () => result.getResponseText(),
    getOutcome: () => result.getOutcome(),
    getStreamFinished: () => result.getStreamFinished(),
    businessRejection: () => result.businessRejection?.() === true,
    getUsageClamp: () => result.getUsageClamp?.() ?? null,
    getToolCounts: () => result.getToolCounts(),
    finalizeUsage: usage,
    upstreamRequestId: result.upstreamRequestId,
  };
}

function supportsAliAnthropicMessages(model: string, patterns: readonly string[]): boolean {
  const normalized = model.toLowerCase().trim();
  return normalized !== '' && patterns.some((pattern) => {
    const candidate = pattern.toLowerCase().trim();
    return candidate !== '' && normalized.includes(candidate);
  });
}

function requestBetaHeaders(rawHeaders: string[]): string[] {
  const values: string[] = [];
  for (let index = 0; index < rawHeaders.length; index += 2) {
    if (rawHeaders[index].toLowerCase() === 'anthropic-beta') values.push(rawHeaders[index + 1]);
  }
  return values;
}

function headerValue(req: Request, name: string): string {
  const value = req.headers[name];
  if (Array.isArray(value)) return value[0] ?? '';
  return typeof value === 'string' ? value : '';
}

async function waitForDrain(res: Response, signal: AbortSignal): Promise<void> {
  if (res.writableNeedDrain === false) return;
  await new Promise<void>((resolve, reject) => {
    const onDrain = (): void => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    };
    const onAbort = (): void => {
      res.removeListener('drain', onDrain);
      reject(signal.reason);
    };
    res.once('drain', onDrain);
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
