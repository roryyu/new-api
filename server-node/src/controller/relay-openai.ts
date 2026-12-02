import { Controller, Delete, Get, Param, Post, Req, Res, UseGuards } from '@nestjs/common';
import type { IncomingMessage } from 'node:http';
import { STATUS_CODES } from 'node:http';
import type { Duplex } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { Request, Response } from 'express';

import {
  ADVANCED_CUSTOM_CHANNEL_TYPES,
  CHANNEL_TYPE_TASK_PLUGIN,
  CHANNEL_TYPE_360,
  CHANNEL_TYPE_ALI,
  CHANNEL_TYPE_AZURE,
  CHANNEL_TYPE_CODEX,
  CHANNEL_TYPE_CUSTOM,
  CHANNEL_TYPE_DEEPSEEK,
  CHANNEL_TYPE_JINA,
  CHANNEL_TYPE_LINGYIWANWU,
  CHANNEL_TYPE_MOONSHOT,
  CHANNEL_TYPE_NEWAPI,
  CHANNEL_TYPE_OPENAI,
  CHANNEL_TYPE_OPENROUTER,
  CHANNEL_TYPE_SILICONFLOW,
  CHANNEL_TYPE_SUB2API,
  CHANNEL_TYPE_SUBMODEL,
  CHANNEL_TYPE_XAI,
  CHANNEL_TYPE_XINFERENCE,
} from '../common/constants';
import { marshal, unmarshal } from '../common/json';
import { MAX_QUOTA } from '../common/quota-math';
import { REQUEST_ID_KEY, UPSTREAM_REQUEST_ID_KEY } from '../common/request-id';
import { sysError } from '../common/sys-log';
import { loadEnv } from '../config/env';
import { CONTEXT_KEY_LANGUAGE } from '../constant/context';
import { DatabaseService } from '../db/database';
import { openAIErrorBody, relayNotImplemented } from '../http/error-shapes';
import { acceptUpgrade } from '../relay/websocket/rfc6455';
import {
  dialRealtimeUpstream,
  relayRealtime,
} from '../relay/websocket/realtime-relay';
import {
  relayResponsesWebsocket,
  responsesWebSocketEnabled,
} from '../relay/websocket/responses-relay';
import type { LogContext } from '../logger/logger';
import type { RealtimeTokenState } from '../service/realtime-token';
import type { RealtimeUsage } from '../relaykit/dto/realtime';
import { WebSocketManagerService } from '../service/websocket-manager';
import {
  channelModelName,
  ChannelAffinityBindingError,
  ChannelSelectionError,
  RelayChannelRouter,
  type RelayChannelAffinityRequest,
} from '../model/channel-select';
import { ChannelCredentialError } from '../model/channel-key';
import { parseChannelSettings } from '../relaykit/dto/channel-settings';
import type { Usage } from '../relaykit/dto/openai-response';
import { MAX_IMAGE_N } from '../relaykit/dto/openai-image';
import { RelayAuthGuard, getRelayAccess } from '../relay/relay-auth.guard';
import {
  OpenAIUpstreamService,
  type OpenAIEndpoint,
  type OpenAIRawEndpoint,
  type UpstreamOutcome,
  type UpstreamTransportResult,
} from '../relay/upstream/openai-transport';
import { affinityBindingUnavailable, internalError, invalidRequest, modelNotFound, RelayError } from '../relay/errors';
import type { QuotaClamp } from '../common/quota-math';
import { parseAudioGatewayRequest, speechUsageTokens } from '../service/audio-request';
import { BillingService, type BillingSession, type PreparedBilling, type Settlement } from '../service/billing-session';
import { ChannelAffinityService } from '../service/channel-affinity';
import { ChannelHealthService } from '../service/channel-health';
import { estimateChatPromptTokens, parseChatRequest } from '../service/chat-request';
import { estimateEmbeddingPromptTokens, parseEmbeddingGatewayRequest } from '../service/embedding-request';
import {
  estimateImagePromptTokens,
  parseImageEditGatewayRequest,
  parseImageGatewayRequest,
} from '../service/image-request';
import {
  estimateGeneralTextPromptTokens,
  estimateRerankPromptTokens,
  parseGeneralTextGatewayRequest,
  parseRawToolGatewayRequest,
  parseRerankGatewayRequest,
  type ParsedRawToolRequest,
  type RawToolEndpoint,
} from '../service/text-request';
import {
  estimateResponsesCompactPromptTokens,
  estimateResponsesPromptTokens,
  parseResponsesCompactRequest,
  parseResponsesRequest,
} from '../service/responses-request';
import { ConsumeLogService, type ConsumeLogEntry } from '../service/consume-log';
import { TaskMetricsService, type RelayMetricObservation } from '../service/task-metrics';
import { TaskProtocolService } from '../service/task-protocol';
import { ModelRequestRateLimitService } from '../service/model-rate-limit';
import { parseOpenAIUsage } from '../service/billing-usage';
import { convertSiliconFlowImageRequest } from '../service/siliconflow-request';
import { RelayAccessService, type RelayAccess } from '../service/relay-access';
import { shouldRetryRelayError } from '../service/relay-retry';
import { applyRelayModelRequest, applyRequestPluginReasoning, resolveRelayModel } from '../service/relay-reasoning';
import {
  RequestPluginRelayService,
  type RelayRequestPluginLifecycle,
} from '../service/request-plugin-relay';
import { claudeDefaultMaxTokens, loadClaudeSettings } from '../setting/claude-settings';
import { loadGeminiSettings } from '../setting/gemini-settings';
import { loadRelayModelSettings } from '../setting/model-settings';
import { emptyUsage } from '../relaykit/dto/billing-usage';
import { usageFromJson } from '../relaykit/dto/usage-merge';
import { effectiveEffort } from '../relaykit/relayconvert/reasoning';
import type { GeminiOpenAIReasoningOptions } from '../relaykit/relayconvert/gemini-openai';
import type { GeminiReasoningDiagnostic } from '../relaykit/relayconvert/gemini-reasoning';
import type { ConversionDiagnostic } from '../relaykit/types/conversion';
import { ConversionDiagnosticRecorder } from '../service/conversion-diagnostics';
import { count } from '../tokenkit/tokenizer';

interface ParsedOpenAIRequest {
  request: Record<string, unknown>;
  form?: FormData | null;
  model: string;
  isStream: boolean;
  imageCount?: number;
  imagePriceRatio?: number;
  extra?: Record<string, unknown>;
  promptTokens?: number;
  responseFormat?: string;
  usageClamp?: QuotaClamp | null;
}

type AudioEndpoint = Extract<
  OpenAIEndpoint,
  'audio/speech' | 'audio/transcriptions' | 'audio/translations'
>;

type ImageEndpoint = Extract<OpenAIEndpoint, 'images/generations' | 'images/edits'>;

function isImageEndpoint(endpoint: OpenAIEndpoint): endpoint is ImageEndpoint {
  return endpoint === 'images/generations' || endpoint === 'images/edits';
}

@Controller('v1')
@UseGuards(RelayAuthGuard)
export class RelayOpenAIController {
  constructor(
    private readonly accessService: RelayAccessService,
    private readonly billing: BillingService,
    private readonly upstream: OpenAIUpstreamService,
    private readonly consumeLog: ConsumeLogService,
    private readonly rateLimit: ModelRequestRateLimitService,
    private readonly database: DatabaseService,
    private readonly affinity: ChannelAffinityService,
    private readonly channelHealth: ChannelHealthService,
    private readonly metrics: TaskMetricsService,
    private readonly taskProtocol: TaskProtocolService,
    private readonly requestPlugins: RequestPluginRelayService,
    private readonly sockets: WebSocketManagerService,
  ) {}

  @Post('chat/completions')
  async chatCompletions(@Req() req: Request, @Res() res: Response): Promise<void> {
    await this.handleEndpoint(req, res, 'chat/completions');
  }

  @Post('completions')
  async completions(@Req() req: Request, @Res() res: Response): Promise<void> {
    await this.handleEndpoint(req, res, 'completions');
  }

  @Post('moderations')
  async moderations(@Req() req: Request, @Res() res: Response): Promise<void> {
    await this.handleEndpoint(req, res, 'moderations');
  }

  @Post('rerank')
  async rerank(@Req() req: Request, @Res() res: Response): Promise<void> {
    await this.handleEndpoint(req, res, 'rerank');
  }

  @Post('edits')
  async edits(@Req() req: Request, @Res() res: Response): Promise<void> {
    await this.handleEndpoint(req, res, 'edits');
  }

  @Post('responses')
  async responses(@Req() req: Request, @Res() res: Response): Promise<void> {
    await this.handleEndpoint(req, res, 'responses');
  }

  /**
   * `GET /v1/responses`. Upgrade requests never reach this handler: once the
   * server has an `upgrade` listener (see `main.ts`), Node routes them to
   * `handleResponsesUpgrade`, and this route only answers non-WebSocket GETs.
   */
  @Get('responses')
  async responsesHandshake(@Res() res: Response): Promise<void> {
    throw invalidRequest('websocket handshake required for /v1/responses');
  }

  @Post('responses/compact')
  async responsesCompact(@Req() req: Request, @Res() res: Response): Promise<void> {
    await this.handleEndpoint(req, res, 'responses/compact');
  }

  @Get('responses/:response_id')
  async retrieveResponse(@Param('response_id') responseId: string, @Req() req: Request, @Res() res: Response): Promise<void> {
    await this.taskProtocol.retrieveResponse(req, res, getRelayAccess(res), responseId, requestSignal(res));
  }

  @Post('embeddings')
  async embeddings(@Req() req: Request, @Res() res: Response): Promise<void> {
    await this.handleEndpoint(req, res, 'embeddings');
  }

  @Post('images/generations')
  async imagesGenerations(@Req() req: Request, @Res() res: Response): Promise<void> {
    await this.handleEndpoint(req, res, 'images/generations');
  }

  @Post('images/edits')
  async imagesEdits(@Req() req: Request, @Res() res: Response): Promise<void> {
    await this.handleEndpoint(req, res, 'images/edits');
  }

  @Post('audio/speech')
  async audioSpeech(@Req() req: Request, @Res() res: Response): Promise<void> {
    await this.handleEndpoint(req, res, 'audio/speech');
  }

  @Post('audio/transcriptions')
  async audioTranscriptions(@Req() req: Request, @Res() res: Response): Promise<void> {
    await this.handleEndpoint(req, res, 'audio/transcriptions');
  }

  @Post('audio/translations')
  async audioTranslations(@Req() req: Request, @Res() res: Response): Promise<void> {
    await this.handleEndpoint(req, res, 'audio/translations');
  }

  @Post('alpha/search')
  async alphaSearch(@Req() req: Request, @Res() res: Response): Promise<void> {
    await this.handleRawEndpoint(req, res, 'alpha/search');
  }

  @Post('tools/search')
  async toolsSearch(@Req() req: Request, @Res() res: Response): Promise<void> {
    await this.handleRawEndpoint(req, res, 'tools/search');
  }

  @Post('tools/fetch')
  async toolsFetch(@Req() req: Request, @Res() res: Response): Promise<void> {
    await this.handleRawEndpoint(req, res, 'tools/fetch');
  }

  /**
   * `router/relay-router.go:168-179`: the OpenAI-compatible routes the Go gateway
   * registers against `controller.RelayNotImplemented`. They sit behind the same
   * `TokenAuth` + `ModelRequestRateLimit` chain as the relay endpoints, so an
   * unauthenticated client still gets its 401 and only an authorized one reaches
   * the 501 `api_not_implemented` envelope. A missing route would answer 404 and
   * tell an SDK the URL is wrong, which is a different contract.
   */
  @Get(['files', 'files/:id/content', 'fine-tunes', 'fine-tunes/:id', 'fine-tunes/:id/events'])
  async notImplementedGet(@Req() req: Request, @Res() res: Response): Promise<void> {
    await this.answerNotImplemented(req, res);
  }

  /** `router/relay-router.go:169-177` for the POST verbs. */
  @Post(['images/variations', 'files', 'fine-tunes', 'fine-tunes/:id/cancel'])
  async notImplementedPost(@Req() req: Request, @Res() res: Response): Promise<void> {
    await this.answerNotImplemented(req, res);
  }

  /** `router/relay-router.go:173,179` for the DELETE verbs. */
  @Delete(['files/:id', 'models/:model'])
  async notImplementedDelete(@Req() req: Request, @Res() res: Response): Promise<void> {
    await this.answerNotImplemented(req, res);
  }

  /**
   * The one behaviour these routes share: occupy a rate-limit slot like any
   * other `/v1` request, then answer 501 without touching a channel.
   */
  private async answerNotImplemented(req: Request, res: Response): Promise<void> {
    const access = getRelayAccess(res);
    const requestId = String(res.locals[REQUEST_ID_KEY] ?? '');
    const language = res.locals[CONTEXT_KEY_LANGUAGE];
    const reservation = await this.rateLimit.admit(
      access,
      requestId,
      typeof language === 'string' ? language : '',
    );
    try {
      relayNotImplemented(res);
    } finally {
      await reservation?.complete(false);
    }
  }

  /**
   * `GET /v1/realtime`. Upgrade requests never reach this handler: once the
   * server has an `upgrade` listener (see `main.ts`), Node routes them to
   * `handleResponsesUpgrade`, and this route only answers non-WebSocket GETs.
   */
  @Get('realtime')
  async realtime(@Res() res: Response): Promise<void> {
    throw invalidRequest('websocket handshake required for /v1/realtime');
  }

  /**
   * `relay.WssHelper`'s upgrade path (`relay/websocket.go`): authenticate, pick a
   * channel, dial the upstream, accept the client handshake, and pump until the
   * session ends. Everything that can fail before the client handshake is
   * answered writes a normal HTTP error on the socket.
   */
  async handleRealtimeUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    const requestId = randomUUID();
    const ctx: LogContext = { requestId };
    const requestPath = new URL(req.url ?? '/v1/realtime', 'http://localhost');
    const startedAt = Date.now();
    let session: BillingSession | null = null;
    // Once the 101 went out there is no HTTP left to answer; late failures can
    // only close the sockets.
    let upgraded = false;
    try {
      const clientIp = (socket as Duplex & { remoteAddress?: string }).remoteAddress ?? '';
      const access = await this.accessService.authenticate(realtimeAuthorization(req), clientIp);
      const model = requestPath.searchParams.get('model') ?? '';
      if (model === '') throw invalidRequest('model is required');
      this.accessService.authorizeModel(access, model);
      const router = this.channelRouter(access);
      let selection: Awaited<ReturnType<RelayOpenAIController['selectChannel']>>;
      try {
        selection = await this.selectChannel(access, model, 'realtime', requestPath.pathname, router);
      } catch (error) {
        if (error instanceof ChannelSelectionError) throw modelNotFound(model);
        throw error;
      }
      const billedAccess: RelayAccess = { ...access, group: selection.group };
      const headers: Record<string, string> = {};
      for (const [name, value] of Object.entries(req.headers)) {
        if (typeof value === 'string') headers[name.toLowerCase()] = value;
      }
      // `GenRelayInfoWs` starts a Realtime session with no estimated prompt
      // tokens: nothing is known until events flow (`relay_info.go:470-500`).
      const prepared = await this.billing.prepare(billedAccess, model, 0, {}, headers);
      session = await this.billing.reserve(billedAccess, prepared, selection.channel.id);
      const upstreamModel = channelModelName(selection.channel, model);
      const signal = new AbortController();
      const abort = (): void => signal.abort();
      req.once('aborted', abort);
      socket.once('close', abort);
      const target = await dialRealtimeUpstream(
        selection.channel,
        selection.usingKey,
        req.url ?? '/v1/realtime',
        upstreamModel,
        loadEnv().relay.azureDefaultApiVersion,
        headers,
        signal.signal,
      );
      const accepted = acceptUpgrade(req, socket, head, { protocols: ['realtime', 'responses'] });
      if (accepted === null) {
        target.destroy();
        socket.destroy();
        return;
      }
      upgraded = true;
      // `wsmanager.Register(info.ChannelId, wsmanager.KindRealtime, …)` — a
      // disabled or deleted channel tears the session down with Go's
      // policy-violation close code (`relay/websocket.go:39-49`).
      const unregister = this.sockets.register(selection.channel.id, 'realtime', (reason) => {
        void accepted.connection.close(1008, reason).catch(() => accepted.connection.destroy());
        void target.close(1008, reason).catch(() => target.destroy());
      });
      const state: RealtimeTokenState = {
        inputAudioFormat: 'pcm16',
        outputAudioFormat: 'pcm16',
        isFirstRequest: true,
        realtimeTools: [],
      };
      const result = await relayRealtime({
        ctx,
        client: accepted.connection,
        target,
        channel: selection.channel,
        session,
        database: this.database,
        upstreamModel,
        state,
        signal: signal.signal,
      });
      unregister();
      const settlement = await session.settle(
        realtimeUsageToUsage(result.usage),
        this.database,
        undefined,
        true,
        result.clamp,
      );
      await this.writeConsumeLog(settlement, {
        access: billedAccess,
        prepared,
        channel: selection.channel,
        multiKey: { isMultiKey: selection.isMultiKey, index: selection.multiKeyIndex },
        requestedModel: model,
        upstreamModel,
        isStream: true,
        requestId,
        upstreamRequestId: '',
        useTimeSeconds: (Date.now() - startedAt) / 1000,
        requestPath: requestPath.pathname,
        affinity: router.affinityMatch,
        relayFormat: 'openai',
      });
    } catch (error) {
      // `refund` is a no-op once the session settled, so a failure after a
      // successful session never double-credits the wallet.
      if (session !== null) {
        try {
          await session.refund(this.database);
        } catch {}
      }
      realtimeUpgradeError(socket, error, upgraded);
    }
  }

  /**
   * `relay.ResponsesWebSocketHelper`'s upgrade path
   * (`controller/responses_websocket.go`): the runner middleware runs
   * `BodyStorageCleanup → TokenAuth → ModelRequestRateLimit` per create, so
   * unlike realtime, authentication and rate limiting belong to each
   * `response.create` instead of the handshake. This port authenticates once
   * per connection before answering the handshake (a bad key never receives a
   * 101) and lets the session engine admit and bill every create; a create the
   * middlewares reject is answered with an error event on the open socket.
   */
  async handleResponsesUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    const requestId = randomUUID();
    const ctx: LogContext = { requestId };
    const requestPath = new URL(req.url ?? '/v1/responses', 'http://localhost');
    // Once the 101 went out there is no HTTP left to answer; late failures can
    // only close the sockets.
    let upgraded = false;
    try {
      const clientIp = (socket as Duplex & { remoteAddress?: string }).remoteAddress ?? '';
      const access = await this.accessService.authenticate(realtimeAuthorization(req), clientIp);
      const accepted = acceptUpgrade(req, socket, head, {
        maxMessageBytes: responsesReadLimit(),
      });
      if (accepted === null) {
        socket.destroy();
        return;
      }
      upgraded = true;
      const headers: Record<string, string> = {};
      for (const [name, value] of Object.entries(req.headers)) {
        if (typeof value === 'string') headers[name.toLowerCase()] = value;
      }
      const router = this.responsesChannelRouter(access);
      const signal = new AbortController();
      const abort = (): void => signal.abort();
      req.once('aborted', abort);
      socket.once('close', abort);
      await relayResponsesWebsocket({
        ctx,
        client: accepted.connection,
        access,
        requestId,
        requestPath: requestPath.pathname,
        clientHeaders: headers,
        azureDefaultApiVersion: loadEnv().relay.azureDefaultApiVersion,
        router,
        billing: this.billing,
        database: this.database,
        rateLimit: this.rateLimit,
        channelHealth: this.channelHealth,
        selectChannel: (model) => this.selectChannel(access, model, 'responses', requestPath.pathname, router),
        retryChannel: (error) => this.retry(error, access, router),
        recordChannelSuccess: (channelId) => router.record(channelId),
        processChannelFailure: async (channel, error, usingKey) => {
          await this.channelHealth.processFailure(channel, error, access.channelDisable, undefined, usingKey);
        },
        authorizeModel: (model) => this.accessService.authorizeModel(access, model),
        registerChannelClose: (channelId, close) => this.sockets.register(channelId, 'responses', close),
        writeConsumeLog: (settlement, entry) => this.writeConsumeLog(settlement, entry),
        signal: signal.signal,
      });
    } catch (error) {
      realtimeUpgradeError(socket, error, upgraded);
    }
  }

  private async handleRawEndpoint(
    req: Request,
    res: Response,
    endpoint: RawToolEndpoint,
  ): Promise<void> {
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
    let lifecycle: RelayRequestPluginLifecycle | null = null;
    try {
      lifecycle = await this.requestPlugins.begin(
        req,
        res,
        access,
        requestId,
        endpoint === 'alpha/search' ? 'openai_alpha_search' : 'deepseek_tools',
        requestStartedAt,
      );
      const rawBody = (req as Request & { rawBody?: Buffer }).rawBody;
      const bodyText = rawBody !== undefined
        ? rawBody.toString('utf8')
        : req.body === undefined ? '' : marshal(req.body);
      const parsed = parseRawToolGatewayRequest(req.body, bodyText, endpoint);
      observation.model = parsed.model;
      lifecycle.setModel(parsed.model);
      await this.handleRawRelay(req, res, access, requestId, endpoint, parsed, complete, observation, lifecycle);
    } catch (error) {
      lifecycle?.fail(error);
      observation.error = error;
      await complete(false);
      throw error;
    } finally {
      this.metrics.finishRelay(observation);
    }
  }

  private async handleRawRelay(
    req: Request,
    res: Response,
    access: RelayAccess,
    requestId: string,
    endpoint: RawToolEndpoint,
    parsed: ParsedRawToolRequest,
    complete: (succeeded: boolean) => Promise<void>,
    observation: RelayMetricObservation,
    lifecycle: RelayRequestPluginLifecycle,
  ): Promise<void> {
    const router = this.channelRouter(access);
    while (true) {
      try {
        await this.handleRawRelayAttempt(req, res, access, requestId, endpoint, parsed, complete, router, observation, lifecycle);
        return;
      } catch (error) {
        if (!this.retry(error, access, router)) throw error;
      }
    }
  }

  private async handleRawRelayAttempt(
    req: Request,
    res: Response,
    access: RelayAccess,
    requestId: string,
    endpoint: RawToolEndpoint,
    parsed: ParsedRawToolRequest,
    complete: (succeeded: boolean) => Promise<void>,
    router: RelayChannelRouter,
    observation: RelayMetricObservation,
    lifecycle: RelayRequestPluginLifecycle,
  ): Promise<void> {
    this.accessService.authorizeModel(access, parsed.model);
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(req.headers)) {
      if (typeof value === 'string') headers[name.toLowerCase()] = value;
    }
    let selection: Awaited<ReturnType<RelayOpenAIController['selectChannel']>>;
    try {
      selection = await this.selectChannel(
        access,
        parsed.model,
        endpoint,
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
    const estimatedPromptTokens = Math.min(MAX_QUOTA, count(parsed.model, parsed.rawBody));
    const prepared = await this.billing.prepare(
      billedAccess,
      parsed.model,
      estimatedPromptTokens,
      parsed.request,
      headers,
      undefined,
      undefined,
      parsed.rawBody,
    );
    const session = await this.billing.reserve(billedAccess, prepared, selection.channel.id);
    const upstreamModel = channelModelName(selection.channel, parsed.model);
    let channelSettings = parseChannelSettings({});
    try {
      channelSettings = parseChannelSettings(unmarshal(selection.channel.setting ?? ''));
    } catch {}
    lifecycle.setAttempt({
      group: selection.group,
      channel: { id: selection.channel.id, type: selection.channel.type },
      boundInstanceIds: channelSettings.request_plugins ?? [],
      upstreamModel,
      attempt: router.attemptIndex,
    });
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
    let relayFormat = '';

    try {
      const result = await this.upstream.forwardRaw(selection.channel, {
        endpoint,
        request: parsed.request,
        rawBody: parsed.rawBody,
        requestPath: req.path,
        ...this.paramOverrideContext(req, access, selection, parsed.model, upstreamModel, headers, router),
        requestPlugins: lifecycle.transportState(),
        onUpstreamOrigin: (origin) => { upstreamOrigin = origin; },
        onFinalRelayFormat: (format) => { relayFormat = format; },
        onFirstResponse: () => {
          observation.firstResponseAt ??= Date.now();
          lifecycle.setFirstResponseAt(observation.firstResponseAt);
        },
      }, clientAbort.signal);
      observation.status = result.status;
      observation.succeeded = result.status < 400;
      observation.upstreamOutcome = { succeeded: result.status < 400, status: result.status };
      res.setHeader(UPSTREAM_REQUEST_ID_KEY, result.upstreamRequestId);
      if (endpoint === 'alpha/search' || rawToolResponseIsBillable(result.body, endpoint)) {
        const settlement = await session.settle(
          emptyUsage(),
          this.database,
          undefined,
          false,
          null,
          endpoint === 'alpha/search' ? new Map([['web_search_preview', 1]]) : undefined,
        );
        lifecycle.setSettlement(settlement);
        await this.writeConsumeLog(settlement, {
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
          requestPlugins: lifecycle.plan.audit(false),
        });
      } else {
        await session.refund(this.database);
      }
      await complete(true);
      if (result.status < 400) await router.record(selection.channel.id);
      responseStarted = true;
      res.status(result.status);
      res.setHeader('Content-Type', result.headers['content-type'] ?? 'application/octet-stream');
      res.send(result.body);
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

  private async handleEndpoint(
    req: Request,
    res: Response,
    endpoint: OpenAIEndpoint,
  ): Promise<void> {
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
      if (endpoint === 'responses' || isImageEndpoint(endpoint)) {
        const selected = await this.taskProtocol.prepare(req, endpoint === 'responses' ? 'create' : endpoint === 'images/generations' ? 'generate' : 'edit', '', access);
        if (selected !== null) {
          observation.taskProtocolDelegated = true;
          observation.model = selected.model;
          observation.isStream = selected.stream;
          if (endpoint === 'responses') await this.taskProtocol.executeResponses(req, res, access, requestSignal(res), selected);
          else await this.taskProtocol.executeImage(req, res, access, endpoint === 'images/generations' ? 'generate' : 'edit', requestSignal(res), selected);
          await complete(res.statusCode < 400);
          return;
        }
      }
      lifecycle = await this.requestPlugins.begin(
        req,
        res,
        access,
        requestId,
        endpoint === 'responses' || endpoint === 'responses/compact' ? 'openai_responses' : 'openai',
        requestStartedAt,
      );
      let parsed: ParsedOpenAIRequest;
      if (endpoint === 'responses') parsed = parseResponsesRequest(req.body);
      else if (endpoint === 'responses/compact') parsed = parseResponsesCompactRequest(req.body);
      else if (endpoint === 'embeddings') parsed = parseEmbeddingGatewayRequest(req.body);
      else if (endpoint === 'images/generations') parsed = parseImageGatewayRequest(req.body);
      else if (endpoint === 'images/edits') {
        parsed = await parseImageEditGatewayRequest(
          req.body,
          typeof req.headers['content-type'] === 'string' ? req.headers['content-type'] : undefined,
        );
      } else if (endpoint === 'completions' || endpoint === 'moderations' || endpoint === 'edits') {
        parsed = parseGeneralTextGatewayRequest(req.body, endpoint);
      } else if (endpoint === 'rerank') parsed = parseRerankGatewayRequest(req.body);
      else if (isAudioEndpoint(endpoint)) {
        parsed = await parseAudioGatewayRequest(
          req.body,
          typeof req.headers['content-type'] === 'string' ? req.headers['content-type'] : undefined,
          endpoint === 'audio/speech',
        );
      } else parsed = parseChatRequest(req.body);
      observation.model = parsed.model;
      observation.isStream = parsed.isStream;
      lifecycle.setModel(parsed.model);
      await this.handleRelay(
        req, res, access, requestId, endpoint, parsed, complete, observation, lifecycle, conversionDiagnostics,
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
    endpoint: OpenAIEndpoint,
    parsed: ParsedOpenAIRequest,
    complete: (succeeded: boolean) => Promise<void>,
    observation: RelayMetricObservation,
    lifecycle: RelayRequestPluginLifecycle,
    conversionDiagnostics: ConversionDiagnosticRecorder,
  ): Promise<boolean> {
    const router = this.channelRouter(access);
    while (true) {
      try {
        return await this.handleRelayAttempt(
          req, res, access, requestId, endpoint, parsed, complete, router, observation, lifecycle, conversionDiagnostics,
        );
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
    endpoint: OpenAIEndpoint,
    parsed: ParsedOpenAIRequest,
    complete: (succeeded: boolean) => Promise<void>,
    router: RelayChannelRouter,
    observation: RelayMetricObservation,
    lifecycle: RelayRequestPluginLifecycle,
    conversionDiagnostics: ConversionDiagnosticRecorder,
  ): Promise<boolean> {
    this.accessService.authorizeModel(access, parsed.model);

    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(req.headers)) {
      if (typeof value === 'string') headers[name.toLowerCase()] = value;
    }
    let selection: Awaited<ReturnType<RelayOpenAIController['selectChannel']>>;
    try {
      selection = await this.selectChannel(
        access,
        parsed.model,
        endpoint,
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
    const initialImageCount = parsed.imageCount ?? 1;
    let relayRequest = parsed.request;
    let defaultMaxTokens: number | undefined;
    let claudeModelHeaders: Record<string, string[]> = {};
    if (selection.channel.type === CHANNEL_TYPE_SILICONFLOW && endpoint === 'images/generations') {
      relayRequest = convertSiliconFlowImageRequest(
        { ...parsed.request, model: channelModelName(selection.channel, parsed.model) },
        parsed.extra ?? {},
      );
      const batchSize = relayRequest.batch_size ?? parsed.imageCount ?? 1;
      if (!Number.isSafeInteger(batchSize) || (batchSize as number) < 1 || (batchSize as number) > MAX_IMAGE_N) {
        throw invalidRequest(`batch_size must be an integer between 1 and ${MAX_IMAGE_N}`, 'batch_size');
      }
      parsed = { ...parsed, imageCount: batchSize as number };
    }
    let estimatePromptTokens: number;
    if (endpoint === 'responses') estimatePromptTokens = estimateResponsesPromptTokens(parsed.model, parsed.request);
    else if (endpoint === 'responses/compact') {
      estimatePromptTokens = estimateResponsesCompactPromptTokens(parsed.model, parsed.request);
    } else if (endpoint === 'embeddings') estimatePromptTokens = estimateEmbeddingPromptTokens(parsed.model, parsed.request);
    else if (isImageEndpoint(endpoint)) estimatePromptTokens = estimateImagePromptTokens(parsed.model, parsed.request);
    else if (endpoint === 'completions' || endpoint === 'moderations' || endpoint === 'edits') {
      estimatePromptTokens = estimateGeneralTextPromptTokens(parsed.model, parsed.request);
    } else if (endpoint === 'rerank') estimatePromptTokens = estimateRerankPromptTokens(parsed.model, parsed.request);
    else if (isAudioEndpoint(endpoint)) estimatePromptTokens = parsed.promptTokens ?? 0;
    else estimatePromptTokens = estimateChatPromptTokens(parsed.model, parsed.request);
    const deferImageBilling = isImageEndpoint(endpoint) && !(endpoint === 'images/edits' && parsed.form != null);
    const billingState: { prepared: PreparedBilling | null; session: BillingSession | null } = {
      prepared: null,
      session: null,
    };
    if (!deferImageBilling) {
      const prepared = await this.billing.prepare(
        billedAccess,
        parsed.model,
        estimatePromptTokens,
        parsed.request,
        headers,
        parsed.imageCount,
        parsed.imagePriceRatio,
      );
      billingState.prepared = prepared;
      billingState.session = await this.billing.reserve(billedAccess, prepared, selection.channel.id);
    }
    let upstreamModel = channelModelName(selection.channel, parsed.model);
    const clientFormat = endpoint === 'responses' || endpoint === 'responses/compact' ? 'openai_responses' : 'openai';
    let replySession: ReturnType<RelayRequestPluginLifecycle['openReply']> = null;
    const startedAt = Date.now();
    const clientAbort = new AbortController();
    const onRequestAbort = (): void => { observation.clientAborted = true; clientAbort.abort(); };
    const onResponseClose = (): void => {
      if (!res.writableEnded) { observation.clientAborted = true; clientAbort.abort(); }
    };
    req.once('aborted', onRequestAbort);
    res.once('close', onResponseClose);
    let responseStarted = false;
    let upstreamAccepted = false;
    let upstreamRequestId = '';
    let upstreamOrigin: string | undefined;
    let relayFormat = '';
    let geminiReasoning: GeminiOpenAIReasoningOptions | undefined;

    try {
      let channelSettings = parseChannelSettings({});
      try {
        channelSettings = parseChannelSettings(unmarshal(selection.channel.setting ?? ''));
      } catch {}
      lifecycle.setAttempt({
        group: selection.group,
        channel: { id: selection.channel.id, type: selection.channel.type },
        boundInstanceIds: channelSettings.request_plugins ?? [],
        upstreamModel,
        attempt: router.attemptIndex,
      });
      const modelSettings = await loadRelayModelSettings(this.database.main);
      const rawBody = (req as Request & { rawBody?: Buffer }).rawBody?.toString('utf8');
      const passThroughBody = rawBody !== undefined &&
        (modelSettings.passThroughRequestEnabled || channelSettings.pass_through_body_enabled === true);
      if (endpoint === 'chat/completions' || endpoint === 'completions' || endpoint === 'moderations' ||
        endpoint === 'edits' || endpoint === 'responses' || endpoint === 'responses/compact') {
        const [claudeSettings, geminiSettings] = await Promise.all([
          loadClaudeSettings(this.database.main),
          loadGeminiSettings(this.database.main),
        ]);
        let resolution = resolveRelayModel(
          parsed.model,
          upstreamModel,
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
          endpoint === 'responses' || endpoint === 'responses/compact' ? 'responses' : 'chat',
          selection.channel.type,
        );
        const reasoningDiagnostics: GeminiReasoningDiagnostic[] = [];
        geminiReasoning = {
          source: parsed.request,
          suffixIntent: resolution.parsed.intent,
          hasThinking: resolution.parsed.hasThinking,
          preserveSuffix: resolution.preserveThinkingSuffix,
          settings: geminiSettings,
          diagnostics: reasoningDiagnostics,
        };
        relayRequest = converted.request;
        upstreamModel = converted.request.model as string;
        lifecycle.setAttempt({ upstreamModel, attempt: router.attemptIndex });
        defaultMaxTokens = claudeDefaultMaxTokens(claudeSettings, upstreamModel);
        claudeModelHeaders = claudeSettings.modelHeaders[parsed.model] ?? {};
      }
      if (endpoint === 'chat/completions' || endpoint === 'responses') {
        replySession = lifecycle.openReply(clientFormat, parsed.isStream);
      }
      const overrideContext = this.paramOverrideContext(
        req,
        access,
        selection,
        parsed.model,
        upstreamModel,
        headers,
        router,
      );
      const beforeRequest = deferImageBilling
        ? async (outbound: Record<string, unknown>, outboundRawBody?: string): Promise<void> => {
            if (billingState.session !== null) throw internalError();
            const imageCount = resolveOutboundImageCount(
              selection.channel.type,
              outbound,
              outboundRawBody,
              initialImageCount,
            );
            parsed = { ...parsed, imageCount };
            const prepared = await this.billing.prepare(
              billedAccess,
              parsed.model,
              estimatePromptTokens,
              parsed.request,
              headers,
              imageCount,
              parsed.imagePriceRatio,
            );
            billingState.prepared = prepared;
            billingState.session = await this.billing.reserve(billedAccess, prepared, selection.channel.id);
          }
        : undefined;
      const requestContext = {
        rawBody,
        passThroughBody,
        anthropicBeta: headers['anthropic-beta'] === undefined ? [] : [headers['anthropic-beta']],
        anthropicVersion: headers['anthropic-version'] || '2023-06-01',
        modelHeaders: claudeModelHeaders,
        ...overrideContext,
        pluginKeyIndex: selection.multiKeyIndex,
        beforeRequest,
        requestPlugins: lifecycle.transportState(),
        geminiReasoning,
        onConversionDiagnostics: (diagnostics: ConversionDiagnostic[]) => conversionDiagnostics.record(diagnostics),
        onUpstreamOrigin: (origin: string) => { upstreamOrigin = origin; },
        onFinalRelayFormat: (format: string) => { relayFormat = format; },
        onFirstResponse: () => {
          observation.firstResponseAt ??= Date.now();
          lifecycle.setFirstResponseAt(observation.firstResponseAt);
        },
      };
      const apiVersion = typeof req.query['api-version'] === 'string' ? req.query['api-version'] : undefined;
      const result = isAudioEndpoint(endpoint) || (endpoint === 'images/edits' && parsed.form != null)
        ? await this.upstream.forwardForm(
            selection.channel,
            upstreamModel,
            {
              request: relayRequest,
              form: parsed.form ?? null,
              rawBody: (req as Request & { rawBody?: Buffer }).rawBody,
              passThroughBody,
            },
            clientAbort.signal,
            endpoint,
            parsed.isStream,
            apiVersion,
            parsed.model,
            requestContext,
          )
        : await this.upstream.forward(
            selection.channel,
            upstreamModel,
            relayRequest,
            clientAbort.signal,
            endpoint,
            estimatePromptTokens,
            parsed.isStream,
            apiVersion,
            parsed.model,
            req.path,
            defaultMaxTokens,
            requestContext,
          );
      if (billingState.prepared === null || billingState.session === null) throw internalError();
      const prepared = billingState.prepared;
      const session = billingState.session;
      upstreamAccepted = true;
      upstreamRequestId = result.upstreamRequestId;
      observation.status = result.status;
      observation.succeeded = upstreamSucceeded(result);
      observation.businessRejection = result.businessRejection?.() === true;
      observation.outputTokens = metricOutputTokens(result.getUsage());
      res.setHeader(UPSTREAM_REQUEST_ID_KEY, upstreamRequestId);
      if (parsed.isStream) {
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
          clientFormat,
          async (chunk) => {
            if (!res.write(chunk)) await waitForDrain(res, clientAbort.signal);
          },
          () => clientAbort.abort(),
          clientAbort.signal,
        );
        try {
          if (result.stream === null) throw new Error('upstream stream is missing');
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
          observation.outputTokens = metricOutputTokens(result.getUsage());
          succeeded = upstreamSucceeded(result) && replyError === null;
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
          const settlement = await this.finishStream(session, result, endpoint, parsed, prepared.estimatedPromptTokens, {
            access: billedAccess,
            prepared,
            channel: selection.channel,
        multiKey: { isMultiKey: selection.isMultiKey, index: selection.multiKeyIndex },
            requestedModel: parsed.model,
            upstreamModel,
            isStream: true,
            requestId,
            upstreamRequestId,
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
        return succeeded;
      }

      observation.upstreamOutcome = {
        succeeded: upstreamSucceeded(result),
        status: result.status,
        streamFinished: result.getStreamFinished(),
        ...result.getOutcome(),
      };
      const settlement = await this.settle(
        session,
        result,
        endpoint,
        parsed,
        prepared.estimatedPromptTokens,
        upstreamModel,
        selection.channel.type,
      );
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
        upstreamRequestId,
        useTimeSeconds: (Date.now() - startedAt) / 1000,
        requestPath: req.path,
        affinity: router.affinityMatch,
        relayFormat,
        conversionDiagnostics: conversionDiagnostics.snapshot(),
        conversionDiagnosticsTruncated: conversionDiagnostics.isTruncated(),
      };
      let responseBody: unknown = result.body;
      if (replySession !== null && result.body !== null) {
        let payload: unknown;
        try {
          payload = unmarshal(result.body.toString('utf8'));
        } catch {
          payload = undefined;
        }
        if (payload !== undefined) {
          const rewritten = await lifecycle.applyWholeReply(
            replySession,
            clientFormat,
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
            res.status(rewritten.error.status).json(openAIErrorBody(rewritten.error.error));
            return false;
          }
        }
      }
      await this.writeConsumeLog(settlement, { ...logEntry, requestPlugins: lifecycle.plan.audit(false) });
      const succeeded = upstreamSucceeded(result);
      observation.succeeded = succeeded;
      observation.streamFinished = result.getStreamFinished();
      observation.outputTokens = metricOutputTokens(result.getUsage());
      await complete(succeeded);
      if (succeeded) await router.record(selection.channel.id);
      responseStarted = true;
      res.status(result.status);
      res.setHeader('Content-Type', result.headers['content-type'] ?? 'application/json');
      if (responseBody === null) throw new Error('upstream response body is missing');
      res.send(responseBody);
      return succeeded;
    } catch (error) {
      await this.channelHealth.processFailure(selection.channel, error, access.channelDisable, upstreamOrigin, selection.usingKey);
      if (!responseStarted && !upstreamAccepted) {
        try {
          await billingState.session?.refund(this.database);
        } catch (refundError) {
          sysError(`failed to refund relay reservation: ${errorMessage(refundError)}`);
        }
      } else {
        observation.error = error;
        observation.succeeded = false;
        await complete(false);
        res.end();
        return false;
      }
      throw error;
    } finally {
      req.removeListener('aborted', onRequestAbort);
      res.removeListener('close', onResponseClose);
    }
  }

  private async selectChannel(
    access: RelayAccess,
    model: string,
    endpoint?: OpenAIEndpoint | OpenAIRawEndpoint | 'realtime',
    requestPath = '',
    router?: RelayChannelRouter,
    affinityRequest?: RelayChannelAffinityRequest,
  ) {
    let channelType: number | readonly number[] = CHANNEL_TYPE_OPENAI;
    if (endpoint === 'realtime') {
      // `RelayModeRealtime` — every channel whose adaptor serves the OpenAI
      // realtime WebSocket (openai, azure via deployment URL, openrouter,
      // advanced custom's relay route, task plugins).
      channelType = [
        CHANNEL_TYPE_OPENAI,
        CHANNEL_TYPE_AZURE,
        CHANNEL_TYPE_OPENROUTER,
        ...ADVANCED_CUSTOM_CHANNEL_TYPES,
        CHANNEL_TYPE_TASK_PLUGIN,
        CHANNEL_TYPE_CUSTOM,
        CHANNEL_TYPE_XAI,
        CHANNEL_TYPE_XINFERENCE,
        CHANNEL_TYPE_SUBMODEL,
        CHANNEL_TYPE_NEWAPI,
        CHANNEL_TYPE_SUB2API,
      ];
    } else if (endpoint === 'alpha/search') {
      channelType = [CHANNEL_TYPE_SUB2API, CHANNEL_TYPE_NEWAPI, CHANNEL_TYPE_CODEX, ...ADVANCED_CUSTOM_CHANNEL_TYPES, CHANNEL_TYPE_TASK_PLUGIN];
    } else if (endpoint === 'tools/search' || endpoint === 'tools/fetch') {
      channelType = [CHANNEL_TYPE_DEEPSEEK, CHANNEL_TYPE_NEWAPI, CHANNEL_TYPE_SUB2API, ...ADVANCED_CUSTOM_CHANNEL_TYPES, CHANNEL_TYPE_TASK_PLUGIN];
    } else if (endpoint === 'responses') {
      channelType = [
        CHANNEL_TYPE_OPENAI,
        ...ADVANCED_CUSTOM_CHANNEL_TYPES,
        CHANNEL_TYPE_TASK_PLUGIN,
        CHANNEL_TYPE_CUSTOM,
        CHANNEL_TYPE_360,
        CHANNEL_TYPE_LINGYIWANWU,
        CHANNEL_TYPE_AZURE,
        CHANNEL_TYPE_ALI,
        CHANNEL_TYPE_CODEX,
        CHANNEL_TYPE_DEEPSEEK,
        CHANNEL_TYPE_MOONSHOT,
        CHANNEL_TYPE_XAI,
        CHANNEL_TYPE_XINFERENCE,
        CHANNEL_TYPE_SILICONFLOW,
        CHANNEL_TYPE_SUBMODEL,
        CHANNEL_TYPE_NEWAPI,
        CHANNEL_TYPE_SUB2API,
      ];
    } else if (endpoint === 'responses/compact') {
      channelType = [
        CHANNEL_TYPE_OPENAI,
        ...ADVANCED_CUSTOM_CHANNEL_TYPES,
        CHANNEL_TYPE_TASK_PLUGIN,
        CHANNEL_TYPE_CUSTOM,
        CHANNEL_TYPE_360,
        CHANNEL_TYPE_LINGYIWANWU,
        CHANNEL_TYPE_AZURE,
        CHANNEL_TYPE_CODEX,
        CHANNEL_TYPE_XINFERENCE,
        CHANNEL_TYPE_NEWAPI,
        CHANNEL_TYPE_SUB2API,
      ];
    } else if (endpoint === 'chat/completions' || endpoint === 'completions') {
      channelType = [
        CHANNEL_TYPE_OPENAI,
        ...ADVANCED_CUSTOM_CHANNEL_TYPES,
        CHANNEL_TYPE_TASK_PLUGIN,
        CHANNEL_TYPE_CUSTOM,
        CHANNEL_TYPE_360,
        CHANNEL_TYPE_LINGYIWANWU,
        CHANNEL_TYPE_AZURE,
        CHANNEL_TYPE_ALI,
        CHANNEL_TYPE_DEEPSEEK,
        CHANNEL_TYPE_SILICONFLOW,
        CHANNEL_TYPE_MOONSHOT,
        CHANNEL_TYPE_OPENROUTER,
        CHANNEL_TYPE_XAI,
        CHANNEL_TYPE_JINA,
        CHANNEL_TYPE_XINFERENCE,
        CHANNEL_TYPE_SUBMODEL,
        CHANNEL_TYPE_NEWAPI,
        CHANNEL_TYPE_SUB2API,
      ];
    } else if (endpoint === 'rerank') {
      channelType = [
        CHANNEL_TYPE_OPENAI,
        ...ADVANCED_CUSTOM_CHANNEL_TYPES,
        CHANNEL_TYPE_TASK_PLUGIN,
        CHANNEL_TYPE_CUSTOM,
        CHANNEL_TYPE_360,
        CHANNEL_TYPE_LINGYIWANWU,
        CHANNEL_TYPE_AZURE,
        CHANNEL_TYPE_ALI,
        CHANNEL_TYPE_JINA,
        CHANNEL_TYPE_SILICONFLOW,
        CHANNEL_TYPE_MOONSHOT,
        CHANNEL_TYPE_XINFERENCE,
      ];
    } else if (endpoint === 'embeddings') {
      channelType = [
        CHANNEL_TYPE_OPENAI,
        ...ADVANCED_CUSTOM_CHANNEL_TYPES,
        CHANNEL_TYPE_TASK_PLUGIN,
        CHANNEL_TYPE_CUSTOM,
        CHANNEL_TYPE_360,
        CHANNEL_TYPE_LINGYIWANWU,
        CHANNEL_TYPE_AZURE,
        CHANNEL_TYPE_ALI,
        CHANNEL_TYPE_JINA,
        CHANNEL_TYPE_SILICONFLOW,
        CHANNEL_TYPE_MOONSHOT,
        CHANNEL_TYPE_XINFERENCE,
        CHANNEL_TYPE_SUBMODEL,
        CHANNEL_TYPE_NEWAPI,
        CHANNEL_TYPE_SUB2API,
      ];
    } else if (endpoint === 'images/generations') {
      channelType = [
        CHANNEL_TYPE_OPENAI,
        ...ADVANCED_CUSTOM_CHANNEL_TYPES,
        CHANNEL_TYPE_TASK_PLUGIN,
        CHANNEL_TYPE_CUSTOM,
        CHANNEL_TYPE_360,
        CHANNEL_TYPE_LINGYIWANWU,
        CHANNEL_TYPE_AZURE,
        CHANNEL_TYPE_SILICONFLOW,
        CHANNEL_TYPE_XAI,
        CHANNEL_TYPE_XINFERENCE,
        CHANNEL_TYPE_NEWAPI,
        CHANNEL_TYPE_SUB2API,
      ];
    } else if (endpoint === 'edits') {
      channelType = [
        CHANNEL_TYPE_OPENAI,
        ...ADVANCED_CUSTOM_CHANNEL_TYPES,
        CHANNEL_TYPE_TASK_PLUGIN,
        CHANNEL_TYPE_CUSTOM,
        CHANNEL_TYPE_360,
        CHANNEL_TYPE_LINGYIWANWU,
        CHANNEL_TYPE_AZURE,
        CHANNEL_TYPE_ALI,
        CHANNEL_TYPE_DEEPSEEK,
        CHANNEL_TYPE_SILICONFLOW,
        CHANNEL_TYPE_MOONSHOT,
        CHANNEL_TYPE_OPENROUTER,
        CHANNEL_TYPE_XAI,
        CHANNEL_TYPE_XINFERENCE,
        CHANNEL_TYPE_SUBMODEL,
        CHANNEL_TYPE_NEWAPI,
        CHANNEL_TYPE_SUB2API,
      ];
    } else if (endpoint === 'moderations' || endpoint === 'images/edits') {
      channelType = [
        CHANNEL_TYPE_OPENAI,
        ...ADVANCED_CUSTOM_CHANNEL_TYPES,
        CHANNEL_TYPE_TASK_PLUGIN,
        CHANNEL_TYPE_CUSTOM,
        CHANNEL_TYPE_360,
        CHANNEL_TYPE_LINGYIWANWU,
        CHANNEL_TYPE_AZURE,
        CHANNEL_TYPE_SILICONFLOW,
        CHANNEL_TYPE_XINFERENCE,
        CHANNEL_TYPE_NEWAPI,
        CHANNEL_TYPE_SUB2API,
      ];
    } else if (endpoint !== undefined && isAudioEndpoint(endpoint)) {
      channelType = [
        CHANNEL_TYPE_OPENAI,
        ...ADVANCED_CUSTOM_CHANNEL_TYPES,
        CHANNEL_TYPE_TASK_PLUGIN,
        CHANNEL_TYPE_CUSTOM,
        CHANNEL_TYPE_360,
        CHANNEL_TYPE_LINGYIWANWU,
        CHANNEL_TYPE_AZURE,
        CHANNEL_TYPE_XINFERENCE,
      ];
    }
    const channelRouter = router ?? this.channelRouter(access);
    return channelRouter.select(this.database.main, model, channelType, requestPath, affinityRequest);
  }

  private paramOverrideContext(
    req: Request,
    access: RelayAccess,
    selection: Awaited<ReturnType<RelayOpenAIController['selectChannel']>>,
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

  /**
   * `selectResponsesWSChannel`'s `FilterResponsesWebSocket`
   * (`relay/responses_websocket.go:1085-1111`): the shared selection narrowed
   * to channels that speak the Responses WebSocket protocol.
   */
  private responsesChannelRouter(access: RelayAccess): RelayChannelRouter {
    return new RelayChannelRouter(
      access.group,
      access.autoGroups,
      access.token.cross_group_retry,
      access.pinnedChannelId,
      access.retry.times,
      this.affinity,
      (channel) => responsesWebSocketEnabled(channel),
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

  private async finishStream(
    session: BillingSession,
    result: UpstreamTransportResult,
    endpoint: OpenAIEndpoint,
    parsed: ParsedOpenAIRequest,
    estimatedPromptTokens: number,
    entry: Omit<ConsumeLogEntry, 'settlement'>,
  ): Promise<Settlement> {
    try {
      const settlement = await this.settle(
        session,
        result,
        endpoint,
        parsed,
        estimatedPromptTokens,
        entry.upstreamModel,
        entry.channel.type,
      );
      await this.writeConsumeLog(settlement, entry);
      return settlement;
    } catch (error) {
      sysError(`failed to settle streamed relay request: ${errorMessage(error)}`);
      throw error;
    }
  }

  private async settle(
    session: BillingSession,
    result: UpstreamTransportResult,
    endpoint: OpenAIEndpoint,
    parsed: ParsedOpenAIRequest,
    estimatedPromptTokens: number,
    upstreamModel: string,
    channelType?: number,
  ): Promise<Settlement> {
    const rawUsage = result.getUsage();
    const responseText = result.getResponseText();
    const outcome = result.getOutcome();
    let usage;
    let usageClamp: QuotaClamp | null = parsed.usageClamp ?? result.getUsageClamp?.() ?? null;
    if (isAudioEndpoint(endpoint)) {
      const audio = await audioUsageOrEstimate(result, endpoint, parsed, estimatedPromptTokens);
      usage = audio.usage;
      usageClamp ??= audio.clamp;
    } else if (endpoint === 'responses/compact') {
      usage = compactUsage(rawUsage);
    } else if (endpoint === 'responses') {
      usage = responsesUsageOrEstimate(rawUsage, upstreamModel, estimatedPromptTokens, responseText, outcome);
    } else if (endpoint === 'embeddings') {
      usage = embeddingUsageOrEstimate(rawUsage, estimatedPromptTokens);
    } else if (endpoint === 'rerank') {
      usage = usageFromJson(rawUsage);
      if (channelType !== CHANNEL_TYPE_SILICONFLOW) usage.promptTokens = usage.totalTokens;
    } else if (isImageEndpoint(endpoint)) {
      usage = imageUsage(rawUsage);
    } else {
      usage = usageOrEstimate(rawUsage, upstreamModel, estimatedPromptTokens, responseText);
      if (rawUsage === null &&
        ((channelType === CHANNEL_TYPE_XAI &&
          (endpoint === 'chat/completions' || endpoint === 'completions' || endpoint === 'edits')) ||
          (channelType === CHANNEL_TYPE_OPENROUTER &&
            (endpoint === 'chat/completions' || endpoint === 'completions')))) {
        const toolTokens = (result.getToolCallCount?.() ?? 0) * 7;
        usage.completionTokens += toolTokens;
        usage.outputTokens = usage.completionTokens;
        usage.totalTokens = usage.promptTokens + usage.completionTokens;
      }
    }
    const actualImageCount = result.getImageCount();
    const imageCount = isImageEndpoint(endpoint) &&
      (!parsed.isStream || result.getStreamFinished() || actualImageCount > (parsed.imageCount ?? 0))
      ? actualImageCount
      : undefined;
    return session.settle(
      usage,
      this.database,
      imageCount !== undefined && imageCount > 0 ? imageCount : undefined,
      isAudioEndpoint(endpoint),
      usageClamp,
      result.getToolCounts() ?? undefined,
    );
  }

  private async writeConsumeLog(
    settlement: Settlement,
    entry: Omit<ConsumeLogEntry, 'settlement'>,
  ): Promise<void> {
    await this.consumeLog.record({ ...entry, settlement });
  }
}

function rawToolResponseIsBillable(body: Buffer, endpoint: Exclude<RawToolEndpoint, 'alpha/search'>): boolean {
  let payload: unknown;
  try {
    payload = unmarshal(body.toString('utf8'));
  } catch {
    return false;
  }
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return false;
  const value = payload as Record<string, unknown>;
  if (endpoint === 'tools/fetch') return typeof value['content'] === 'string' && value['content'] !== '';
  return Array.isArray(value['results']) && value['results'].length > 0;
}

function usageOrEstimate(
  raw: Record<string, unknown> | null,
  model: string,
  estimatedPromptTokens: number,
  responseText: string,
) {
  const usage = parseOpenAIUsage(raw);
  if (usage !== null) return usage;
  const estimated = emptyUsage();
  estimated.promptTokens = estimatedPromptTokens;
  estimated.inputTokens = estimatedPromptTokens;
  estimated.completionTokens = Math.min(2_147_483_647, count(model, responseText));
  estimated.outputTokens = estimated.completionTokens;
  estimated.totalTokens = estimatedPromptTokens + estimated.completionTokens;
  return estimated;
}

function embeddingUsageOrEstimate(raw: Record<string, unknown> | null, estimatedPromptTokens: number) {
  const usage = parseOpenAIUsage(raw) ?? emptyUsage();
  if (usage.promptTokens === 0) usage.promptTokens = estimatedPromptTokens;
  usage.inputTokens = usage.promptTokens;
  usage.totalTokens = usage.promptTokens + usage.completionTokens;
  return usage;
}

function resolveOutboundImageCount(
  channelType: number,
  request: Record<string, unknown>,
  rawBody: string | undefined,
  fallback: number,
): number {
  let source = request;
  if (rawBody !== undefined) {
    try {
      const parsed = unmarshal(rawBody);
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('request body must be an object');
      }
      source = parsed as Record<string, unknown>;
    } catch {
      throw invalidRequest('invalid image billing parameters');
    }
  }
  if (source.n !== undefined && source.n !== null) validateOutboundImageInteger(source.n, 'n');
  const field = channelType === CHANNEL_TYPE_SILICONFLOW ? 'batch_size' : 'n';
  const value = source[field];
  if (value === undefined || value === null) {
    if (!Number.isInteger(fallback) || fallback < 1 || fallback > MAX_IMAGE_N) {
      throw invalidRequest(`image_count must be an integer between 1 and ${MAX_IMAGE_N}`);
    }
    return fallback;
  }
  validateOutboundImageInteger(value, field);
  const count = value === 0 ? 1 : value as number;
  if (count > MAX_IMAGE_N) throw invalidRequest(`n must be an integer between 1 and ${MAX_IMAGE_N}`);
  return count;
}

function validateOutboundImageInteger(value: unknown, field: string): void {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw invalidRequest(`${field} is invalid`, field);
  }
}

function imageUsage(raw: Record<string, unknown> | null) {
  const usage = parseOpenAIUsage(raw) ?? emptyUsage();
  if (usage.inputTokens > 0) usage.promptTokens = usage.inputTokens;
  if (usage.outputTokens > 0) usage.completionTokens = usage.outputTokens;
  usage.promptTokens = Math.max(usage.promptTokens, 1);
  usage.inputTokens = usage.promptTokens;
  usage.outputTokens = usage.completionTokens;
  if (usage.totalTokens === 0) usage.totalTokens = usage.promptTokens + usage.completionTokens;
  usage.totalTokens = Math.max(usage.totalTokens, 1);
  return usage;
}

async function audioUsageOrEstimate(
  result: UpstreamTransportResult,
  endpoint: AudioEndpoint,
  parsed: ParsedOpenAIRequest,
  estimatedPromptTokens: number,
) {
  const upstreamUsage = parseOpenAIUsage(result.getUsage());
  if (upstreamUsage !== null && upstreamUsage.totalTokens > 0) {
    return { usage: upstreamUsage, clamp: null };
  }

  const usage = emptyUsage();
  usage.promptTokens = estimatedPromptTokens;
  usage.inputTokens = estimatedPromptTokens;
  let clamp = null;
  if (endpoint === 'audio/speech' && !parsed.isStream) {
    const completion = await speechUsageTokens(result.body, parsed.responseFormat ?? '');
    usage.completionTokens = completion.tokens;
    usage.completionTokenDetails.audioTokens = completion.tokens;
    clamp = completion.clamp;
  }
  if (endpoint === 'audio/speech') usage.promptTokensDetails.textTokens = estimatedPromptTokens;
  usage.outputTokens = usage.completionTokens;
  usage.totalTokens = usage.promptTokens + usage.completionTokens;
  return { usage, clamp };
}

function isAudioEndpoint(endpoint: OpenAIEndpoint | OpenAIRawEndpoint): endpoint is AudioEndpoint {
  return endpoint === 'audio/speech' || endpoint === 'audio/transcriptions' || endpoint === 'audio/translations';
}

function compactUsage(raw: Record<string, unknown> | null) {
  const usage = emptyUsage();
  if (raw === null) return usage;
  const reported = usageFromJson(raw);
  usage.promptTokens = reported.inputTokens;
  usage.completionTokens = reported.outputTokens;
  usage.totalTokens = reported.totalTokens;
  const details = raw['input_tokens_details'];
  if (typeof details !== 'object' || details === null || Array.isArray(details)) return usage;
  const parsed = usageFromJson({ prompt_tokens_details: details }).promptTokensDetails;
  usage.promptTokensDetails.cachedTokens = parsed.cachedTokens;
  usage.promptTokensDetails.cacheWriteTokens = parsed.cacheWriteTokens;
  usage.promptTokensDetails.cacheWriteTokensDetails = parsed.cacheWriteTokensDetails;
  return usage;
}

function responsesUsageOrEstimate(
  raw: Record<string, unknown> | null,
  model: string,
  estimatedPromptTokens: number,
  responseText: string,
  outcome: UpstreamOutcome,
) {
  const usage = parseOpenAIUsage(raw) ?? emptyUsage();
  if (usage.completionTokens === 0 && responseText !== '') {
    usage.completionTokens = Math.min(2_147_483_647, count(model, responseText));
  }
  if (usage.promptTokens === 0 && outcome.started && !outcome.failed) {
    usage.promptTokens = estimatedPromptTokens;
  }
  usage.inputTokens = usage.promptTokens;
  usage.outputTokens = usage.completionTokens;
  usage.totalTokens = usage.promptTokens + usage.completionTokens;
  return usage;
}

function requestSignal(res: Response): AbortSignal {
  const controller = new AbortController();
  res.req.once('aborted', () => controller.abort());
  res.once('close', () => { if (!res.writableEnded) controller.abort(); });
  return controller.signal;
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

function metricOutputTokens(raw: Record<string, unknown> | null): number {
  return raw === null ? 0 : usageFromJson(raw).outputTokens;
}

function upstreamSucceeded(result: UpstreamTransportResult): boolean {
  return result.status < 400 && !result.getOutcome().failed && result.businessRejection?.() !== true;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * `ResponsesWebSocketHelper`'s client read limit
 * (`relay/responses_websocket.go:137-141`): `MaxRequestBodyMB`, 128 MiB when
 * unset, applied to every client frame.
 */
function responsesReadLimit(): number {
  const maxMb = loadEnv().relay.maxRequestBodyMb;
  return (maxMb > 0 ? maxMb : 128) << 20;
}

/**
 * `middleware.TokenAuth`'s credential lookup for an upgrade request
 * (`middleware/auth.go:536-660`): the key may travel in the
 * `openai-insecure-api-key.<key>` subprotocol of the client handshake, and
 * otherwise comes from the Authorization header untouched.
 */
function realtimeAuthorization(req: IncomingMessage): string | undefined {
  const protocols = [req.headers['sec-websocket-protocol']].flat().join(',');
  for (const part of protocols.split(',')) {
    const candidate = part.trim();
    const prefix = 'openai-insecure-api-key.';
    if (!candidate.startsWith(prefix)) continue;
    const key = candidate.slice(prefix.length);
    if (key !== '') return `Bearer ${key}`;
  }
  const authorization = req.headers.authorization;
  return typeof authorization === 'string' && authorization !== '' ? authorization : undefined;
}

/** `RealtimeUsage` folded into the canonical `Usage` the consume log stores. */
function realtimeUsageToUsage(usage: RealtimeUsage): Usage {
  const result = emptyUsage();
  result.promptTokens = usage.input_tokens;
  result.completionTokens = usage.output_tokens;
  result.totalTokens = usage.total_tokens;
  result.inputTokens = usage.input_tokens;
  result.outputTokens = usage.output_tokens;
  result.promptTokensDetails.cachedTokens = usage.input_token_details.cached_tokens ?? 0;
  result.promptTokensDetails.textTokens = usage.input_token_details.text_tokens ?? 0;
  result.promptTokensDetails.audioTokens = usage.input_token_details.audio_tokens ?? 0;
  result.completionTokenDetails.textTokens = usage.output_token_details.text_tokens ?? 0;
  result.completionTokenDetails.audioTokens = usage.output_token_details.audio_tokens ?? 0;
  return result;
}

/**
 * Gin's error path for a failed upgrade (`relay/websocket.go`): before the
 * handshake is answered the failure is a normal HTTP response with the OpenAI
 * error body; afterwards there is nothing left but to drop the socket.
 */
function realtimeUpgradeError(socket: Duplex, error: unknown, upgraded: boolean): void {
  if (upgraded || socket.destroyed) {
    socket.destroy();
    return;
  }
  const relay = error instanceof RelayError ? error : null;
  const status = relay !== null && relay.status >= 400 ? relay.status : 500;
  const body = marshal(
    openAIErrorBody(
      relay !== null
        ? relay.error
        : {
            message: 'internal error',
            type: 'new_api_error',
            param: '',
            code: 'internal_error',
          },
    ),
  );
  const reason = STATUS_CODES[status] ?? 'Internal Server Error';
  socket.write(
    `HTTP/1.1 ${status} ${reason}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
  );
  socket.destroy();
}

