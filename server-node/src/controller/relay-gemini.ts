import { Controller, Next, Post, Req, Res, UseGuards } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';

import { ADVANCED_CUSTOM_CHANNEL_TYPES, CHANNEL_TYPE_GEMINI, CHANNEL_TYPE_TASK_PLUGIN, isAdvancedCustomChannel } from '../common/constants';
import { unmarshal } from '../common/json';
import { REQUEST_ID_KEY, UPSTREAM_REQUEST_ID_KEY } from '../common/request-id';
import { sysError } from '../common/sys-log';
import { CONTEXT_KEY_LANGUAGE } from '../constant/context';
import { DatabaseService } from '../db/database';
import {
  channelModelName,
  ChannelAffinityBindingError,
  ChannelSelectionError,
  RelayChannelRouter,
  type RelayChannelAffinityRequest,
} from '../model/channel-select';
import { ChannelCredentialError } from '../model/channel-key';
import { GEMINI_TO_OPENAI_RESPONSES } from '../relaykit/relayconvert/gemini-openai';
import { parseChannelOtherSettings, parseChannelSettings } from '../relaykit/dto/channel-settings';
import { affinityBindingUnavailable, invalidRequest, modelNotFound, RelayError } from '../relay/errors';
import { RelayAuthGuard, getRelayAccess } from '../relay/relay-auth.guard';
import { resolveAdvancedCustomRoute } from '../relay/upstream/advanced-custom-route';
import { GeminiUpstreamService, type GeminiUpstreamResult } from '../relay/upstream/gemini-transport';
import { OpenAIUpstreamService, type UpstreamTransportResult } from '../relay/upstream/openai-transport';
import { openAIErrorBody, relayNotFound } from '../http/error-shapes';
import { BillingService, type BillingSession, type Settlement } from '../service/billing-session';
import { ChannelAffinityService } from '../service/channel-affinity';
import { ChannelHealthService } from '../service/channel-health';
import { upstreamUsageFromJson } from '../service/billing-usage';
import { ConsumeLogService, type ConsumeLogEntry } from '../service/consume-log';
import { TaskMetricsService, type RelayMetricObservation } from '../service/task-metrics';
import { TaskNativeRouteService } from '../service/task-native-route';
import { applyRelayModelRequest, applyRequestPluginReasoning, resolveRelayModel } from '../service/relay-reasoning';
import { RequestPluginRelayService, type RelayRequestPluginLifecycle } from '../service/request-plugin-relay';
import {
  applyGeminiThinkingConfig,
  type GeminiReasoningDiagnostic,
} from '../relaykit/relayconvert/gemini-reasoning';
import { effectiveEffort } from '../relaykit/relayconvert/reasoning';
import type { ConversionDiagnostic } from '../relaykit/types/conversion';
import { RelayFormat } from '../relaykit/types/endpoint-type';
import { ConversionDiagnosticRecorder } from '../service/conversion-diagnostics';
import {
  convertGeminiRequest,
  estimateGeminiPromptTokens,
  parseGeminiRequest,
  type ParsedGeminiRequest,
} from '../service/gemini-request';
import { ModelRequestRateLimitService } from '../service/model-rate-limit';
import { RelayAccessService, type RelayAccess } from '../service/relay-access';
import { shouldRetryRelayError } from '../service/relay-retry';
import { claudeDefaultMaxTokens, loadClaudeSettings } from '../setting/claude-settings';
import { loadGeminiSettings } from '../setting/gemini-settings';
import { loadRelayModelSettings } from '../setting/model-settings';

const GEMINI_MODEL_PATHS = ['v1beta/models/*path', 'v1/models/*path'];

@Controller()
export class RelayGeminiController {
  constructor(
    private readonly accessService: RelayAccessService,
    private readonly billing: BillingService,
    private readonly upstream: GeminiUpstreamService,
    private readonly openAIUpstream: OpenAIUpstreamService,
    private readonly consumeLog: ConsumeLogService,
    private readonly rateLimit: ModelRequestRateLimitService,
    private readonly database: DatabaseService,
    private readonly affinity: ChannelAffinityService,
    private readonly channelHealth: ChannelHealthService,
    private readonly metrics: TaskMetricsService,
    private readonly nativeRoutes: TaskNativeRouteService,
    private readonly requestPlugins: RequestPluginRelayService,
  ) {}

  @Post(GEMINI_MODEL_PATHS)
  countTokens(@Req() req: Request, @Res() res: Response, @Next() next: NextFunction): void {
    if (!req.path.endsWith(':countTokens')) {
      next();
      return;
    }
    relayNotFound(res, req.method, req.path);
  }

  @Post(GEMINI_MODEL_PATHS)
  async predictLongRunning(@Req() req: Request, @Res() res: Response, @Next() next: NextFunction): Promise<void> {
    if (!req.path.endsWith(':predictLongRunning')) {
      next();
      return;
    }
    // `router/relay-router.go:203-208`: Veo's `:predictLongRunning` is offered to
    // a plugin route that declares it, and without one it "stays with the relay" —
    // the plugin dispatcher calls `c.Next()`, so authentication and channel
    // selection still run. Delegating to the Gemini handler below keeps that order
    // instead of answering a 501 that Go only uses for explicit stub routes.
    if (await this.nativeRoutes.dispatch(req, res, () => undefined)) return;
    next();
  }

  @Post(GEMINI_MODEL_PATHS)
  @UseGuards(RelayAuthGuard)
  async generateContent(@Req() req: Request, @Res() res: Response, @Next() next: NextFunction): Promise<void> {
    if (!req.path.includes('/models/')) {
      next();
      return;
    }
    await this.handleEndpoint(req, res, '');
  }

  @Post('v1/engines/:model/embeddings')
  @UseGuards(RelayAuthGuard)
  async engineEmbeddings(@Req() req: Request, @Res() res: Response): Promise<void> {
    await this.handleEndpoint(req, res, String(req.params.model ?? ''));
  }

  private async handleEndpoint(req: Request, res: Response, engineModel: string): Promise<void> {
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
      lifecycle = await this.requestPlugins.begin(req, res, access, requestId, 'gemini', requestStartedAt);
      const parsed = parseGeminiRequest(req.path, req.body, engineModel);
      observation.model = parsed.model;
      observation.isStream = parsed.isStream;
      lifecycle.setModel(parsed.model);
      await this.handleRelay(req, res, access, requestId, parsed, complete, observation, lifecycle, conversionDiagnostics);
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
    parsed: ParsedGeminiRequest,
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
    parsed: ParsedGeminiRequest,
    complete: (succeeded: boolean) => Promise<void>,
    router: RelayChannelRouter,
    observation: RelayMetricObservation,
    lifecycle: RelayRequestPluginLifecycle,
    conversionDiagnostics: ConversionDiagnosticRecorder,
  ): Promise<void> {
    this.accessService.authorizeModel(access, parsed.model);
    let selection: Awaited<ReturnType<RelayGeminiController['selectChannel']>>;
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
    const estimatedPromptTokens = estimateGeminiPromptTokens(parsed.model, parsed);
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(req.headers)) {
      if (typeof value === 'string') headers[name.toLowerCase()] = value;
    }
    const prepared = await this.billing.prepare(billedAccess, parsed.model, estimatedPromptTokens, parsed.raw, headers);
    const session = await this.billing.reserve(billedAccess, prepared, selection.channel.id);
    const startedAt = Date.now();
    const clientAbort = new AbortController();
    const onRequestAbort = (): void => {
      observation.clientAborted = true;
      clientAbort.abort();
    };
    const onResponseClose = (): void => {
      if (!res.writableEnded) {
        observation.clientAborted = true;
        clientAbort.abort();
      }
    };
    req.once('aborted', onRequestAbort);
    res.once('close', onResponseClose);
    let responseStarted = false;
    let upstreamOrigin: string | undefined;
    let relayFormat = 'gemini';

    try {
      let channelSettings = parseChannelSettings({});
      try {
        channelSettings = parseChannelSettings(unmarshal(selection.channel.setting ?? ''));
      } catch {}
      const [geminiSettings, claudeSettings, modelSettings] = await Promise.all([
        loadGeminiSettings(this.database.main),
        loadClaudeSettings(this.database.main),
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
        const pluginEffort = await lifecycle.runRequest(parsed.raw, modifierEffort, clientAbort.signal);
        resolution = applyRequestPluginReasoning(resolution, pluginEffort);
      }
      const upstreamModel = resolution.model;
      let request: Record<string, unknown>;
      if (parsed.kind === 'chat') {
        const converted = applyRelayModelRequest(resolution, parsed.raw, 'gemini', selection.channel.type);
        request = convertGeminiRequest({ ...parsed, raw: converted.request }, upstreamModel, {
          systemPrompt: channelSettings.system_prompt,
          systemPromptOverride: channelSettings.system_prompt_override,
          passThroughBodyEnabled: channelSettings.pass_through_body_enabled,
        });
        if (!resolution.bypass) {
          const reasoningDiagnostics: GeminiReasoningDiagnostic[] = [];
          try {
            applyGeminiThinkingConfig(
              request,
              upstreamModel,
              resolution.parsed.intent,
              resolution.parsed.hasThinking,
              geminiSettings,
              { preserveSuffix: resolution.preserveThinkingSuffix, diagnostics: reasoningDiagnostics },
            );
          } finally {
            conversionDiagnostics.record(reasoningDiagnostics.map((diagnostic): ConversionDiagnostic => ({
              ...diagnostic,
              from: '',
              to: RelayFormat.Gemini,
            })));
          }
        }
      } else {
        request = convertGeminiRequest(parsed, upstreamModel, {
          systemPrompt: channelSettings.system_prompt,
          systemPromptOverride: channelSettings.system_prompt_override,
          passThroughBodyEnabled: channelSettings.pass_through_body_enabled,
        });
      }
      lifecycle.setAttempt({ upstreamModel, attempt: router.attemptIndex });
      const replySession = parsed.kind === 'chat' ? lifecycle.openReply('gemini', parsed.isStream) : null;
      const advancedRoute = isAdvancedCustomChannel(selection.channel.type)
        ? resolveAdvancedCustomRoute(selection.channel, req.path, parsed.model)
        : null;
      const rawBody = (req as Request & { rawBody?: Buffer }).rawBody?.toString('utf8');
      const passThroughBody = parsed.kind === 'chat' && rawBody !== undefined &&
        (modelSettings.passThroughRequestEnabled || channelSettings.pass_through_body_enabled === true);
      const overrideContext = this.paramOverrideContext(
        req, access, selection, parsed.model, upstreamModel, headers, router,
      );
      const transportContext = {
        ...overrideContext,
        pluginKeyIndex: selection.multiKeyIndex,
        requestPlugins: lifecycle.transportState(),
        onConversionDiagnostics: (diagnostics: ConversionDiagnostic[]) => conversionDiagnostics.record(diagnostics),
        onUpstreamOrigin: (origin: string) => { upstreamOrigin = origin; },
        onFinalRelayFormat: (format: string) => { relayFormat = format; },
        onFirstResponse: () => {
          observation.firstResponseAt ??= Date.now();
          lifecycle.setFirstResponseAt(observation.firstResponseAt);
        },
      };
      let result: GeminiUpstreamResult;
      if (!passThroughBody && advancedRoute !== null && !advancedRoute.isNative()) {
        if (parsed.kind !== 'chat') throw invalidRequest('advanced custom text converters do not support Gemini embeddings');
        const converted = await this.openAIUpstream.forward(
          selection.channel,
          upstreamModel,
          request,
          clientAbort.signal,
          advancedRoute.converter === GEMINI_TO_OPENAI_RESPONSES ? 'responses' : 'chat/completions',
          prepared.estimatedPromptTokens,
          parsed.isStream,
          undefined,
          parsed.model,
          req.path,
          claudeDefaultMaxTokens(claudeSettings, upstreamModel),
          transportContext,
        );
        result = convertedGeminiResult(converted, upstreamModel);
      } else {
        result = await this.upstream.forward(selection.channel, request, clientAbort.signal, {
          kind: parsed.kind,
          model: upstreamModel,
          stream: parsed.isStream,
          path: req.path,
          settings: geminiSettings,
          rawBody,
          passThroughBody,
          ...transportContext,
        });
      }
      res.setHeader(UPSTREAM_REQUEST_ID_KEY, result.upstreamRequestId);
      observation.status = result.status;
      observation.businessRejection = result.businessRejection();
      observation.succeeded = result.status < 400 && !result.getOutcome().failed && !result.businessRejection();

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
          'gemini',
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
          observation.businessRejection = result.businessRejection() || replyError !== null;
          succeeded = result.status < 400 && !result.getOutcome().failed && !observation.businessRejection;
          observation.succeeded = succeeded;
          if (succeeded) observation.outputTokens = result.finalizeUsage(upstreamModel, prepared.estimatedPromptTokens).outputTokens;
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
            adminRejectReason: result.rejectReason(),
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
        ...result.getOutcome(),
        succeeded: result.status < 400 && !result.getOutcome().failed && !result.businessRejection(),
        status: result.status,
        streamFinished: result.getStreamFinished(),
      };
      const settlement = await this.settle(session, result, upstreamModel, prepared.estimatedPromptTokens);
      lifecycle.setSettlement(settlement);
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
            'gemini',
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
              ...result.getOutcome(),
              succeeded: false,
              status: rewritten.error.status,
              streamFinished: result.getStreamFinished(),
              error: rewritten.error,
            };
            await this.consumeLog.record({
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
              adminRejectReason: result.rejectReason(),
              settlement,
              requestPlugins: lifecycle.plan.audit(false),
              conversionDiagnostics: conversionDiagnostics.snapshot(),
              conversionDiagnosticsTruncated: conversionDiagnostics.isTruncated(),
            });
            await complete(false);
            responseStarted = true;
            res.status(rewritten.error.status).json(openAIErrorBody(rewritten.error.error));
            return;
          }
        }
      }
      await this.consumeLog.record({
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
        adminRejectReason: result.rejectReason(),
        settlement,
        requestPlugins: lifecycle.plan.audit(false),
        conversionDiagnostics: conversionDiagnostics.snapshot(),
        conversionDiagnosticsTruncated: conversionDiagnostics.isTruncated(),
      });
      const succeeded = result.status < 400 && !result.getOutcome().failed && !result.businessRejection();
      observation.succeeded = succeeded;
      if (succeeded) {
        observation.outputTokens = result.finalizeUsage(upstreamModel, prepared.estimatedPromptTokens).outputTokens;
      }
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
        observation.streamFinished = false;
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
    const types = [CHANNEL_TYPE_GEMINI, ...ADVANCED_CUSTOM_CHANNEL_TYPES, CHANNEL_TYPE_TASK_PLUGIN];
    return router.select(this.database.main, model, types, requestPath, affinityRequest);
  }

  private paramOverrideContext(
    req: Request,
    access: RelayAccess,
    selection: Awaited<ReturnType<RelayGeminiController['selectChannel']>>,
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
    result: GeminiUpstreamResult,
    upstreamModel: string,
    estimatedPromptTokens: number,
  ): Promise<Settlement> {
    return session.settle(
      result.finalizeUsage(upstreamModel, estimatedPromptTokens),
      this.database,
      undefined,
      false,
      result.getUsageClamp(),
      result.getToolCounts(),
    );
  }

  private async finishStream(
    session: BillingSession,
    result: GeminiUpstreamResult,
    upstreamModel: string,
    estimatedPromptTokens: number,
    entry: Omit<ConsumeLogEntry, 'settlement'>,
  ): Promise<Settlement> {
    try {
      const settlement = await this.settle(session, result, upstreamModel, estimatedPromptTokens);
      await this.consumeLog.record({ ...entry, settlement });
      return settlement;
    } catch (error) {
      sysError(`failed to settle streamed relay request: ${errorMessage(error)}`);
      throw error;
    }
  }
}

function convertedGeminiResult(result: UpstreamTransportResult, upstreamModel: string): GeminiUpstreamResult {
  const usage = (): ReturnType<typeof upstreamUsageFromJson> =>
    upstreamUsageFromJson(result.getRawUsage?.() ?? result.getUsage());
  return {
    status: result.status,
    headers: result.headers,
    body: result.body,
    stream: result.stream,
    upstreamRequestId: result.upstreamRequestId,
    upstreamModel: () => upstreamModel,
    businessRejection: () => result.businessRejection?.() === true,
    rejectReason: () => '',
    getToolCounts: () => result.getToolCounts() ?? new Map(),
    getOutcome: () => result.getOutcome(),
    getStreamFinished: () => result.getStreamFinished(),
    getUsageClamp: () => result.getUsageClamp?.() ?? null,
    finalizeUsage: usage,
  };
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
