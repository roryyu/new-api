import { Injectable } from '@nestjs/common';
import type { Channel, Prisma, Task } from '../../generated/sqlite';
import { marshal, unmarshal } from '../common/json';
import { clampAuditMap } from '../common/quota-math';
import { newMessage } from '../common/message';
import { emptyTokenParams } from '../billingexpr/types';
import { computeTieredQuotaWithRequest } from '../billingexpr/settle';
import { sysError } from '../common/sys-log';
import { loadEnv } from '../config/env';
import { DatabaseService } from '../db/database';
import {
  generateTaskId,
  taskJsonInput,
  taskPrivateData,
  taskPrivateDataJson,
  taskUpstreamId,
  TaskStatus,
  type TaskPrivateData,
} from '../model/task';
import {
  channelModelName,
  ChannelSelectionError,
  RelayChannelRouter,
} from '../model/channel-select';
import { parseChannelOtherSettings, parseChannelSettings } from '../relaykit/dto/channel-settings';
import { CHANNEL_STATUS_ENABLED, getChannelBaseURL } from '../common/constants';
import { internalError, invalidRequest, modelNotFound, RelayError, taskError, TaskSubmissionError } from '../relay/errors';
import { ChannelAffinityService } from './channel-affinity';
import { ChannelHealthService } from './channel-health';
import { openChannelHttpStream, sendChannelHttp, type ChannelHttpResponse, type ChannelHttpStreamResponse } from './channel-http';
import { PluginCredentialNeedsLoginError } from './plugin-credential';
import { RelayAccessService, type RelayAccess } from './relay-access';
import { shouldRetryRelayError } from './relay-retry';
import { TaskAdaptorRegistry, TaskPollingHttp, type TaskSubmissionAdaptor, type TaskSubmissionContext, type TaskSubmissionSseClient, type TaskSubmitResult, type TaskUploadFile } from './task-adaptor';
import { TaskBillingService, settleTaskUsage, type TaskReservation } from './task-billing';
import { TaskPricingService, type PreparedTaskPricing } from './task-pricing';
import { TaskMetricsService } from './task-metrics';
import { TaskReportService } from './task-report';
import { RequestPluginService, type RequestPluginPlan } from './request-plugin';
import { TaskRepository } from '../model/task';
import { PluginRuntime, type LoadedPlugin } from '../plugin-runtime/runtime';
import type { NativeRoute, RoutingGeneration } from '../plugin-runtime/routing';
import { validateArtifactBaseUrl } from './task-artifact-access';
import { rebuildTaskMultipart, type TaskMultipartForm } from './task-request-body';
import { PLATFORM_BY_CHANNEL_TYPE, taskPluginKeyForPlatform } from './task-plugin-adaptor';

const MAX_SUBMIT_RESPONSE_BYTES = 1024 * 1024;
const TASK_PLUGIN_CHANNEL_TYPE = 61;
const NEW_API_CHANNEL_TYPE = 60;

export interface TaskSubmissionOptions {
  requestId: string;
  platform: string;
  pluginKey?: string;
  pluginCandidates?: readonly LoadedPlugin[];
  generation?: RoutingGeneration;
  nativeRoute?: NativeRoute;
  action: string;
  request: Record<string, unknown>;
  requestBody?: Record<string, unknown>;
  files?: TaskUploadFile[];
  fileContents?: Record<string, Buffer>;
  originTaskIds?: string[];
  /** The original implementation remix sets ContextKeyOriginTaskID; js plugins read ctx.originTaskId for the remix URL. */
  originTaskId?: string;
  /**
   * The original implementation unclaimed video traffic (POST /v1/videos, /v1/video/generations, remix):
   * no plugin is pinned up front; the platform is resolved from the selected
   * channel type via taskPluginKeys, mirroring RelayTaskSubmit.
   */
  resolvePluginFromChannel?: boolean;
  requestHeaders?: Record<string, string>;
  requestPath: string;
  requestJson?: boolean;
  requestForm?: boolean;
  multipart?: TaskMultipartForm;
  onPluginSelected?: (plugin: LoadedPlugin) => NativeRoute | undefined;
  format?: string;
  retainResult?: boolean;
  responsesBackground?: boolean;
  sseClient?: TaskSubmissionSseClient;
  replyLimit?: number;
  requestPlugins?: RequestPluginPlan;
  requestModel?: string;
  pinnedModel?: string;
  refreshRequestOnAttempt?: boolean;
  refreshRequest?: (body: Record<string, unknown>, plugin: LoadedPlugin) => Promise<{
    requestBody?: Record<string, unknown>;
    action?: string;
    originTaskIds?: string[];
    model?: string;
  }>;
}

/**
 * A channel row as seen by channel selection: the distributor filters channels
 * straight from the ability query, so only `setting` may be absent.
 */
export type TaskPluginChannel = Pick<Channel, 'type' | 'settings'> & { setting?: string | null };

export interface TaskSubmissionOutcome {
  task: Task;
  result: TaskSubmitResult;
  adaptor: TaskSubmissionAdaptor;
  pricing: PreparedTaskPricing;
  effectiveRequest?: Record<string, unknown>;
  effectiveRequestJson?: boolean;
  effectiveRequestForm?: Record<string, string | string[]>;
  effectiveRequestMultipart?: TaskMultipartForm;
  effectiveRequestHeaders?: Record<string, string>;
}

@Injectable()
export class TaskSubmissionService {
  private readonly env = loadEnv();

  constructor(
    private readonly database: DatabaseService,
    private readonly accessService: RelayAccessService,
    private readonly affinity: ChannelAffinityService,
    private readonly channelHealth: ChannelHealthService,
    private readonly pricing: TaskPricingService,
    private readonly billing: TaskBillingService,
    private readonly tasks: TaskRepository,
    private readonly adaptors: TaskAdaptorRegistry,
    private readonly taskHttp: TaskPollingHttp,
    private readonly runtime: PluginRuntime,
    private readonly metrics: TaskMetricsService,
    private readonly reports: TaskReportService,
    private readonly requestPlugins: RequestPluginService,
  ) {}

  async submit(access: RelayAccess, options: TaskSubmissionOptions, signal: AbortSignal): Promise<TaskSubmissionOutcome> {
    const startedAt = Date.now();
    const taskId = generateTaskId();
    let reservation: TaskReservation | null = null;
    let durable = false;
    let plan: RequestPluginPlan | null = null;
    let nativeRoute = options.nativeRoute;
    try {
      plan = options.requestPlugins ?? await this.requestPlugins.createPlan({
      requestId: options.requestId,
      format: options.format ?? 'task',
      path: options.requestPath,
      model: options.requestModel ?? stringValue(options.request['model']),
      group: access.group,
      user: { id: access.user.id, username: access.user.username },
      token: { id: access.token.id, name: access.token.name },
      startedAt,
      submission: true,
    });
    const ingressBody = options.requestBody ?? options.request;
    const ingress = await plan.runIngress({
      body: ingressBody,
      headers: options.requestHeaders,
      json: options.requestJson ?? true,
      form: options.requestForm === true,
      multipart: options.multipart,
    }, signal);
    const requestHeaders = ingress.headers;
    const requestBody = ingress.body as Record<string, unknown>;
    let action = options.action;
    let originTaskIds = options.originTaskIds;
    let model = options.requestModel ?? stringValue(requestBody['model']).trim();
    const requestNeedsRefresh = !sameTaskJson(ingressBody, ingress.body);
    if (model === '') throw invalidRequest('Model is required', 'model');
    this.accessService.authorizeModel(access, model);
    const fallback = options.resolvePluginFromChannel === true;
    if (!fallback && options.platform.trim() === '') throw invalidRequest('Task platform is required');

    const ownerPlugin = fallback ? null : options.generation?.get(options.pluginKey ?? options.platform) ?? this.runtime.get(options.pluginKey ?? options.platform) ?? null;
    const originTasks = await this.resolveOriginTasks(access, originTaskIds ?? [], ownerPlugin, !fallback);
    const lockedChannelId = access.pinnedChannelId > 0 ? 0 : originTasks[0]?.channel_id ?? 0;
    if (lockedChannelId > 0) {
      const channel = await this.database.main.channel.findUnique({ where: { id: lockedChannelId } });
      if (channel === null || channel.status !== CHANNEL_STATUS_ENABLED) throw originTaskError(400, 'origin_task_channel_disabled', 'origin task channel is disabled');
    }
    const router = new RelayChannelRouter(
      access.group,
      access.autoGroups,
      false,
      access.pinnedChannelId,
      access.retry.times,
      this.affinity,
      (channel) => (fallback || this.pluginForChannel(channel, options) !== null) && (lockedChannelId === 0 || channel.id === lockedChannelId),
      lockedChannelId,
    );
      for (let attempt = 0; attempt <= access.retry.times; attempt += 1) {
        signal.throwIfAborted();
        if (attempt > 0) router.advance();
        let selection;
        try {
          selection = await router.select(this.database.main, model, this.channelTypes(options), options.requestPath, {
            headers: requestHeaders,
            body: requestBody,
            context: { userId: access.user.id, tokenId: access.token.id, group: access.group, values: {} },
          });
        } catch (error) {
          if (error instanceof ChannelSelectionError) throw modelNotFound(model);
          throw error;
        }
        const channel = selection.channel;
        let plugin = fallback ? this.pluginFromChannelType(channel) : this.pluginForChannel(channel, options);
        if (plugin !== null) nativeRoute = options.onPluginSelected?.(plugin) ?? nativeRoute;
        // GetTaskPlatform: pinned/claimed traffic records the plugin key;
        // fallback traffic records the channel type string, except type 61
        // which carries its plugin key in channel settings.
        const platform = fallback
          ? channel.type === TASK_PLUGIN_CHANNEL_TYPE
            ? stringValue(jsonObject(decodeJson(channel.setting ?? null))['task_plugin_key'])
            : String(channel.type)
          : plugin?.key ?? options.platform;
        const adaptor = this.adaptors.getSubmission(platform, plugin ?? undefined);
        if (adaptor === null) throw invalidRequest(`Task platform ${options.platform} is unavailable`, 'platform');
        if (plugin === null && options.pluginCandidates !== undefined) throw modelNotFound(model);
        const upstreamModel = channelModelName(channel, model);
        plan.setModel(model);
        plan.setAttempt({
          group: selection.group,
          channel,
          boundInstanceIds: parseChannelSettings(decodeJson(channel.setting)).request_plugins ?? [],
          upstreamModel,
          attempt,
        });
        const lateIngress = await plan.runTaskIngress(signal);
        const attemptBody = lateIngress.body as Record<string, unknown>;
        const attemptHeaders = lateIngress.headers;
        let attemptMultipart = lateIngress.multipart ?? ingress.multipart ?? options.multipart;
        let attemptRequest = attemptBody;
        let attemptAction = action;
        let attemptOriginTaskIds = originTaskIds ?? [];
        let attemptModel = model;
        let attemptOriginTasks = originTasks;
        if (options.refreshRequest && plugin !== null && (options.refreshRequestOnAttempt === true || requestNeedsRefresh || !sameTaskJson(ingress.body, attemptBody))) {
          const refreshed = await options.refreshRequest(attemptBody, plugin);
          attemptRequest = refreshed.requestBody ?? attemptBody;
          attemptAction = refreshed.action ?? attemptAction;
          attemptOriginTaskIds = refreshed.originTaskIds ?? attemptOriginTaskIds;
          attemptModel = refreshed.model ?? stringValue(attemptRequest['model']).trim();
          if (attemptModel === '') throw invalidRequest('Model is required', 'model');
          this.accessService.authorizeModel(access, attemptModel);
          plan.setModel(attemptModel);
          if (!sameTaskIds(attemptOriginTaskIds, originTaskIds ?? [])) {
            attemptOriginTasks = await this.resolveOriginTasks(access, attemptOriginTaskIds, plugin, !fallback);
            if (access.pinnedChannelId === 0 && attemptOriginTasks[0] !== undefined && attemptOriginTasks[0].channel_id !== channel.id) {
              throw originTaskError(400, 'origin_task_channel_conflict', 'origin tasks must belong to the selected channel');
            }
          }
        }
        if (options.requestForm === true && attemptMultipart !== undefined) {
          const formFields = attemptRequest as Record<string, string | string[]>;
          attemptMultipart = { ...attemptMultipart, raw: rebuildTaskMultipart(attemptMultipart, formFields), fields: formFields };
        }
        let attemptUpstreamModel = channelModelName(channel, attemptModel);
        const context: TaskSubmissionContext = {
          taskId,
          userId: access.user.id,
          group: selection.group,
          action: attemptAction,
          platform,
          pluginKey: plugin?.key ?? options.pluginKey ?? '',
          model: attemptModel,
          originModel: attemptModel,
          upstreamModel: attemptUpstreamModel,
          properties: { model: attemptModel, origin_model_name: attemptModel, upstream_model_name: attemptUpstreamModel },
          request: attemptRequest,
          requestHeaders: attemptHeaders,
          replyLimit: options.replyLimit,
          files: options.files,
          fileContents: options.fileContents,
          originTaskId: options.originTaskId,
          originTasks: attemptOriginTasks.map((task) => ({
            taskId: task.task_id,
            upstreamTaskId: taskUpstreamId(task),
            action: task.action,
            status: task.status,
            data: task.data,
          })),
        };
        adaptor.init({
          channelType: channel.type,
          channelId: channel.id,
          baseUrl: channel.base_url || getChannelBaseURL(channel.type),
          apiKey: selection.usingKey,
          keyIndex: selection.multiKeyIndex,
          proxy: parseChannelSettings(decodeJson(channel.setting)).proxy,
          settings: parseChannelSettings(decodeJson(channel.setting)),
          headersOverride: channel.header_override ?? '',
          channelOther: parseChannelOtherSettings(decodeJson(channel.settings)),
          http: this.taskHttp,
        });

        let submitRequest;
        try {
          submitRequest = await adaptor.buildSubmitRequest(context, signal);
        } catch (error) {
          if (error instanceof PluginCredentialNeedsLoginError) {
            if (shouldRetryRelayError(pluginCredentialLoginFailure(), access.retry, access.retry.times - attempt, access.pinnedChannelId > 0)) continue;
            throw pluginCredentialLoginFailure();
          }
          throw taskHookError(error);
        }
        if (submitRequest.action !== undefined && submitRequest.action !== '') attemptAction = submitRequest.action;
        if (submitRequest.model !== undefined && submitRequest.model !== '') {
          if (options.pinnedModel !== undefined && options.pinnedModel !== '' && submitRequest.model !== options.pinnedModel) {
            throw taskHookError(new Error('plugin submit model does not match the pinned endpoint model'));
          }
          attemptModel = submitRequest.model;
          if (attemptModel === '') throw invalidRequest('Model is required', 'model');
          this.accessService.authorizeModel(access, attemptModel);
          plan.setModel(attemptModel);
        }
        if (submitRequest.rewriteModel !== undefined && submitRequest.rewriteModel !== '') {
          attemptUpstreamModel = submitRequest.rewriteModel;
        }
        context.action = attemptAction;
        context.model = attemptModel;
        context.originModel = attemptModel;
        context.upstreamModel = attemptUpstreamModel;
        context.properties = { model: attemptModel, origin_model_name: attemptModel, upstream_model_name: attemptUpstreamModel };

        let prepared: PreparedTaskPricing;
        try {
          prepared = await this.pricing.prepare(access, adaptor, context, selection.group, signal, attemptAction === 'remix' ? remixBillingRatios(attemptOriginTasks) : {});
        } catch (error) {
          if (error instanceof PluginCredentialNeedsLoginError) {
            if (shouldRetryRelayError(pluginCredentialLoginFailure(), access.retry, access.retry.times - attempt, access.pinnedChannelId > 0)) continue;
            throw pluginCredentialLoginFailure();
          }
          throw normalizePricingError(error);
        }
        if (reservation === null) {
          try {
            reservation = prepared.freeModel
              ? this.freeReservation(access, taskId)
              : await this.billing.reserve(access, taskId, prepared.quota);
          } catch (error) {
            throw taskEnvelope(error);
          }
        } else if (!prepared.freeModel) {
          try {
            reservation = await this.billing.reserve(access, taskId, prepared.quota);
          } catch (error) {
            throw taskEnvelope(error);
          }
        }

        const builtBody = submitRequest.body === undefined
          ? undefined
          : Buffer.isBuffer(submitRequest.body)
            ? submitRequest.body
            : typeof submitRequest.body === 'string'
              ? Buffer.from(submitRequest.body)
              : Buffer.from(marshal(submitRequest.body));
        const egress = await plan.runTaskEgress({ body: builtBody, headers: submitRequest.headers }, signal);
        const submitBody = egress.body === undefined
          ? undefined
          : Buffer.isBuffer(egress.body)
            ? egress.body
            : typeof egress.body === 'string'
              ? Buffer.from(egress.body)
              : Buffer.from(marshal(egress.body));
        const submitHeaders = { ...submitRequest.headers, ...egress.headers };
        const relaySubmitEvents = submitRequest.responseType === 'sse' && adaptor.submit !== undefined && options.sseClient !== undefined;
        let response: ChannelHttpResponse | ChannelHttpStreamResponse;
        try {
          response = relaySubmitEvents
            ? await openChannelHttpStream(
              channel,
              { ...submitRequest, method: submitRequest.method ?? (builtBody === undefined ? 'GET' : 'POST'), headers: submitHeaders, body: submitBody, signal },
            )
            : await sendChannelHttp(
              channel,
              { ...submitRequest, method: submitRequest.method ?? (builtBody === undefined ? 'GET' : 'POST'), headers: submitHeaders, body: submitBody, maxBytes: MAX_SUBMIT_RESPONSE_BYTES, signal },
            );
        } catch (error) {
          const failure = new TaskSubmissionError(502, {
            message: 'Failed to submit upstream task',
            type: 'upstream_error',
            param: '',
            code: 'do_request_failed',
          }, false, true, true, error);
          await this.channelHealth.processFailure(channel, failure, access.channelDisable, submitRequest.url, selection.usingKey);
          if (!shouldRetryRelayError(failure, access.retry, access.retry.times - attempt, access.pinnedChannelId > 0)) throw failure;
          continue;
        }
        if (response.status < 200 || response.status >= 300) {
          const failure = new TaskSubmissionError(response.status, {
            message: `Upstream task submission returned status ${response.status}`,
            type: response.status >= 500 ? 'upstream_error' : 'invalid_request_error',
            param: '',
            code: 'fail_to_fetch_task',
          }, false, true);
          await this.channelHealth.processFailure(channel, failure, access.channelDisable, submitRequest.url, selection.usingKey);
          if (!shouldRetryRelayError(failure, access.retry, access.retry.times - attempt, access.pinnedChannelId > 0)) throw failure;
          continue;
        }

        let result: TaskSubmitResult;
        try {
          if (relaySubmitEvents && 'stream' in response) {
            result = await adaptor.submit!(context, response, options.sseClient!, signal);
          } else {
            const buffered = response as ChannelHttpResponse;
            result = submitRequest.responseType === 'sse' && adaptor.parseSubmitEvent !== undefined
              ? await adaptor.parseSubmitEvent(context, buffered, buffered.body, signal)
              : await adaptor.parseSubmitResponse(context, buffered, buffered.body, signal);
          }
        } catch (error) {
          throw new TaskSubmissionError(502, {
            message: 'Invalid upstream task submission response',
            type: 'upstream_error',
            param: '',
            code: 'plugin_submit_response_invalid',
          }, submitRequest.responseType === 'sse' && !relaySubmitEvents, true, false, error);
        }

        let finalQuota = result.settleAtReservation === true ? reservation.quota : prepared.quota;
        let finalSnapshot = result.settleAtReservation === true ? null : prepared.snapshot;
        const clamps = result.settleAtReservation === true || prepared.clamp === null ? [] : [prepared.clamp];
        if (result.settleAtReservation === true) prepared.otherRatios = {};
        if (result.immediate?.status === TaskStatus.Failure) {
          finalQuota = 0;
        } else if (finalSnapshot !== null) {
          if (result.immediate?.status === TaskStatus.Success) {
            try {
              const settlement = settleTaskUsage(
                { task_id: taskId, quota: prepared.quota, private_data: unmarshal(marshal({ billing_context: { tiered_snapshot: finalSnapshot } })) as Prisma.JsonValue },
                result.immediate.usageFacts ?? null,
                (snapshot, facts) => {
                  const evaluated = computeTieredQuotaWithRequest(snapshot, emptyTokenParams(), { headers: {}, body: null, usage: facts });
                  return {
                    quota: evaluated.actualQuotaAfterGroup,
                    matchedTier: evaluated.matchedTier,
                    facts,
                    clamp: evaluated.clamp,
                  };
                },
              );
              if (settlement.settled) {
                finalQuota = settlement.quota;
                finalSnapshot = settlement.snapshot;
                if (settlement.clamp !== null) clamps.push(settlement.clamp);
              }
            } catch (error) {
              sysError(`task immediate usage settlement failed: task_id=${taskId}, error=${errorName(error)}`);
            }
          }
        } else if (result.settleAtReservation !== true && adaptor.adjustBillingOnSubmit !== undefined) {
          const ratios = await adaptor.adjustBillingOnSubmit(context, result, signal);
          const adjusted = this.pricing.adjustRatios(prepared, ratios);
          if (adjusted !== null) {
            finalQuota = adjusted.quota;
            prepared.otherRatios = adjusted.otherRatios;
            if (adjusted.clamp !== null) clamps.push(adjusted.clamp);
          }
        }

        if (finalQuota > reservation.quota) {
          try {
            reservation = await this.billing.reserve(access, taskId, finalQuota);
          } catch (error) {
            if (options.sseClient === undefined) throw taskEnvelope(error);
            sysError(`failed to reserve relayed task billing: task_id=${taskId}, error=${errorName(error)}`);
          }
        }
        const requestPlugins = plan.captureTaskReport({
          body: attemptRequest,
          headers: attemptHeaders,
          json: options.requestJson ?? true,
        });
        const now = BigInt(Math.floor(Date.now() / 1000));
        const pluginMetadata = adaptor.pluginMetadata?.() ?? null;
        const credentialAccount = adaptor.credentialAccount?.() ?? '';
        const immediate = result.immediate;
        const immediateTerminal = immediate?.status === TaskStatus.Success || immediate?.status === TaskStatus.Failure;
        const privateData: TaskPrivateData = {
          ...reservation.privateData,
          key: channel.type === NEW_API_CHANNEL_TYPE ? selection.usingKey : '',
          upstream_task_id: result.taskId || taskId,
          execution: {
            request_id: options.requestId,
            request_path: options.requestPath,
            task_plugin: pluginMetadata === null ? null : {
              ...pluginMetadata,
              generation: options.generation?.number ?? pluginMetadata.generation ?? 0,
            },
            ...(nativeRoute === undefined ? {} : {
              native_route: {
                method: nativeRoute.method,
                path: nativeRoute.path,
                type: nativeRoute.type,
                generation: options.generation?.number ?? 0,
                plugin_key: plugin?.key ?? options.platform,
                plugin_version: plugin?.version ?? '',
              },
            }),
          },
          ...(credentialAccount !== '' ? { credential_account: credentialAccount } : {}),
          node_name: this.env.server.nodeName,
          billing_context: {
            model_price: prepared.billingContext.model_price,
            group_ratio: prepared.billingContext.group_ratio,
            model_ratio: prepared.billingContext.model_ratio,
            other_ratios: prepared.otherRatios,
            origin_model_name: attemptModel,
            per_call_billing: prepared.perCallBilling,
            tiered_snapshot: finalSnapshot,
          },
          resolved_task_model: attemptUpstreamModel,
          expected_task_plugin_key: plugin?.key ?? options.platform,
          request_plugins: requestPlugins,
          result_discarded: options.retainResult === false && immediateTerminal,
          ...(options.responsesBackground === true ? { responses_background: true } : {}),
        };
        if (finalQuota !== reservation.quota) {
          privateData.settlement_state = 'pending';
          privateData.settlement_quota = finalQuota;
          privateData.settlement_reason = 'Task billing settled';
          privateData.settlement_clamps = clamps.map((clamp) => ({ ...clamp, original: String(clamp.original) }));
        }
        if (!Number.isSafeInteger(finalQuota) || finalQuota < 0) throw internalError();
        if (result.state !== undefined && result.state !== null) privateData.plugin_state = result.state;
        if (immediate !== undefined && immediate !== null && immediate.url === '' && immediate.status === TaskStatus.Success) {
          privateData.result_url = await this.legacyVideoUrl(taskId);
        } else if (immediate?.url) {
          privateData.result_url = immediate.url;
        }
        const task = await this.tasks.create({
          task_id: taskId,
          created_at: now,
          updated_at: now,
          platform,
          user_id: access.user.id,
          group: selection.group,
          channel_id: channel.id,
          quota: reservation.quota,
          action: attemptAction,
          status: immediate?.status ?? TaskStatus.Submitted,
          fail_reason: immediate?.status === TaskStatus.Failure ? immediate.reason ?? '' : '',
          submit_time: now,
          start_time: immediate?.status === TaskStatus.InProgress ? now : 0n,
          finish_time: immediateTerminal ? now : 0n,
          progress: immediate?.progress || defaultTaskProgress(immediate?.status ?? TaskStatus.Submitted),
          properties: { model: attemptModel, origin_model_name: attemptModel, upstream_model_name: attemptUpstreamModel },
          private_data: taskPrivateDataJson(privateData),
          data: taskJsonInput(privateData.result_discarded === true ? null : result.data ?? null),
        }, privateData.result_discarded === true);
        durable = true;
        this.billing.commitReservation(reservation);
        const reservedQuota = reservation.quota;
        await this.database.main.$transaction(async (tx) => {
          await tx.user.updateMany({ where: { id: access.user.id }, data: { request_count: { increment: 1 } } });
          await tx.channel.updateMany({ where: { id: channel.id }, data: { used_quota: { increment: BigInt(reservedQuota) } } });
        });
        let finalTask: Task = {
          ...task,
          data: result.data === undefined || result.data === null ? task.data : unmarshal(marshal(result.data)) as Prisma.JsonValue,
        };
        if (immediateTerminal && immediate?.status === TaskStatus.Success) {
          try {
            this.metrics.recordImmediate(attemptModel, selection.group, startedAt, immediate);
          } catch (error) {
            sysError(`immediate task metrics failed: task_id=${taskId}, error=${errorName(error)}`);
          }
        }
        const settlement = await this.billing.settle(
          task,
          finalQuota,
          newMessage('Task billing settled'),
          clamps,
          finalSnapshot?.usageFacts ?? undefined,
        );
        if (!settlement.pending) {
          if (!settlement.settled) throw internalError();
          const persisted = await this.tasks.findById(task.id);
          finalTask = {
            ...(persisted ?? task),
            quota: finalQuota,
            data: result.data === undefined || result.data === null ? task.data : unmarshal(marshal(result.data)) as Prisma.JsonValue,
            ...(persisted === null ? { private_data: unmarshal(marshal({
              ...privateData,
              token_consumed_quota: privateData.token_unlimited_quota === true ? 0 : finalQuota,
              settlement_state: undefined,
              settlement_quota: undefined,
              settlement_reason: undefined,
              settlement_usage: undefined,
              settlement_clamps: undefined,
            })) as Prisma.JsonValue } : {}),
          };
          if (finalQuota === reservation.quota && finalQuota > 0) {
            try {
              await this.billing.record({
                task: finalTask,
                type: 'consume',
                quota: finalQuota,
                publicInfo: { task_id: taskId },
                adminInfo: {
                  ...(clamps.length > 0 ? { quota_saturation: clamps.map((clamp) => ({
                    ...(clampAuditMap(clamp) ?? {}),
                    original: Number.isFinite(clamp.original) ? clamp.original : String(clamp.original),
                  })) } : {}),
                  ...(plan.audit().steps.length > 0 ? { request_plugins: plan.audit().steps } : {}),
                },
              });
            } catch (error) {
              sysError(`failed to record immediate task billing: task_id=${taskId}, error=${errorName(error)}`);
            }
          }
          if (immediateTerminal) this.reports.report(finalTask, new AbortController().signal);
        }
        return {
          task: finalTask,
          result,
          adaptor,
          pricing: { ...prepared, quota: finalQuota, snapshot: finalSnapshot },
          effectiveRequest: options.requestForm === true ? attemptBody : attemptRequest,
          effectiveRequestJson: options.requestJson ?? true,
          ...(options.requestForm === true ? { effectiveRequestForm: attemptRequest as Record<string, string | string[]> } : {}),
          ...(attemptMultipart === undefined ? {} : { effectiveRequestMultipart: attemptMultipart }),
          effectiveRequestHeaders: attemptHeaders,
        };
      }
      throw internalError();
    } catch (error) {
      if (!durable && reservation !== null) {
        try { await this.billing.refundReservation(reservation, access.user.id); } catch (refundError) {
          sysError(`failed to refund task reservation: task_id=${taskId}, error=${errorName(refundError)}`);
        }
      }
      if (!durable && plan !== null) {
        const stored = plan.captureTaskReport();
        const failure = error instanceof RelayError ? error : null;
        this.reports.reportSubmission(plan, {
          requestId: options.requestId,
          user: { id: access.user.id, username: access.user.username },
          token: { id: access.token.id, name: access.token.name },
          startedAt,
          durationMs: Date.now() - startedAt,
          request: { body: stored?.request ?? null, ...(stored?.media?.length ? { media: stored.media } : {}) },
          cost: { quota: 0, usd: 0 },
          requestPlugins: stored === null ? [] : plan.audit().record,
          response: { status: failure?.status ?? 500, contentType: 'application/json', stream: false, bytes: 0, truncated: false },
          error: {
            message: failure?.message ?? 'Task submission failed',
            type: failure?.error.type ?? 'upstream_error',
            code: failure?.code ?? 'task_submit_failed',
            status: failure?.status ?? 500,
          },
        });
      }
      throw error;
    }
  }

  private async resolveOriginTasks(access: RelayAccess, ids: string[], plugin: LoadedPlugin | null, matchPlatform: boolean): Promise<Task[]> {
    if (ids.length === 0) return [];
    if (matchPlatform && plugin === null) throw originTaskError(400, 'origin_task_platform_mismatch', 'origin task does not belong to this plugin');
    const platforms = plugin === null ? null : new Set<string>([
      plugin.key,
      ...plugin.meta.channelTypes.filter((type: number) => type !== TASK_PLUGIN_CHANNEL_TYPE).map(String),
    ]);
    if (plugin?.key === 'sunoapi') platforms?.add('suno');
    const tasks: Task[] = [];
    let channelId = 0;
    for (const id of ids) {
      const task = await this.tasks.findOwnerTask(access.user.id, id);
      if (task === null) throw originTaskError(400, 'origin_task_not_found', 'origin task not found or not owned by you');
      if (platforms !== null && !platforms.has(task.platform)) throw originTaskError(400, 'origin_task_platform_mismatch', 'origin task does not belong to this plugin');
      if (channelId !== 0 && task.channel_id !== channelId) throw originTaskError(400, 'origin_task_channel_conflict', 'origin tasks must belong to the same channel');
      channelId = task.channel_id;
      tasks.push(task);
    }
    return tasks;
  }

  private async legacyVideoUrl(taskId: string): Promise<string> {
    const option = await this.database.main.option.findUnique({ where: { key: 'ServerAddress' }, select: { value: true } });
    const raw = (option?.value ?? '').trim();
    const base = raw === '' ? new URL('http://localhost') : validateArtifactBaseUrl(raw);
    base.pathname = `${base.pathname.replace(/\/+$/, '')}/v1/videos/${encodeURIComponent(taskId)}/content`;
    return raw === '' ? `${base.pathname}${base.search}` : base.toString();
  }

  async preliminaryChannel(access: RelayAccess, model: string, candidates: readonly LoadedPlugin[], requestPath: string): Promise<Channel | null> {
    const router = new RelayChannelRouter(
      access.group,
      access.autoGroups,
      false,
      access.pinnedChannelId,
      0,
      this.affinity,
      (channel) => candidates.some((plugin) => this.channelMatchesPlugin(channel, plugin)),
      0,
    );
    try {
      return (await router.select(this.database.main, model, [...new Set(candidates.flatMap((plugin) => [...plugin.meta.channelTypes, TASK_PLUGIN_CHANNEL_TYPE]))], requestPath)).channel;
    } catch {
      return null;
    }
  }

  async get(access: RelayAccess, taskId: string, signal: AbortSignal): Promise<Task> {
    const task = await this.tasks.findOwnerTask(access.user.id, taskId, signal);
    if (task === null) throw new RelayError(404, {
      message: 'Task not found', type: 'new_api_error', param: '', code: 'task_not_found',
    });
    return task;
  }

  private freeReservation(access: RelayAccess, taskId: string): TaskReservation {
    return {
      userId: access.user.id,
      quota: 0,
      tokenQuota: 0,
      requestId: taskId,
      privateData: { billing_source: 'wallet', token_id: access.token.id, token_unlimited_quota: access.token.unlimited_quota, token_consumed_quota: 0 },
    };
  }

  private pluginForChannel(channel: TaskPluginChannel, options: TaskSubmissionOptions): LoadedPlugin | null {
    if (options.pluginCandidates !== undefined) {
      return options.pluginCandidates.find((plugin) => this.channelMatchesPlugin(channel, plugin)) ?? null;
    }
    const plugin = options.generation?.get(options.pluginKey ?? options.platform) ?? this.runtime.get(options.platform);
    if (plugin !== null) return this.channelMatchesPlugin(channel, plugin) ? plugin : null;
    if (channel.type !== TASK_PLUGIN_CHANNEL_TYPE) return null;
    const settings = jsonObject(decodeJson(channel.setting ?? null));
    const key = stringValue(settings['task_plugin_key']);
    return key === '' ? null : this.runtime.get(key);
  }

  channelMatchesPlugin(channel: TaskPluginChannel, plugin: LoadedPlugin): boolean {
    if (channel.type === NEW_API_CHANNEL_TYPE) {
      const settings = jsonObject(decodeJson(channel.setting ?? null));
      const extended = Array.isArray(settings['task_extend_plugin_keys']) ? settings['task_extend_plugin_keys'] : [];
      return extended.includes(plugin.key);
    }
    if (channel.type !== TASK_PLUGIN_CHANNEL_TYPE) return (plugin.meta.channelTypes as number[]).includes(channel.type);
    const settings = jsonObject(decodeJson(channel.setting ?? null));
    return stringValue(settings['task_plugin_key']) === plugin.key;
  }

  private channelTypes(options: TaskSubmissionOptions): number[] {
    if (options.resolvePluginFromChannel === true) {
      // Distribute applies no channel-type filter for unclaimed task traffic;
      // every channel serving the model is a candidate and RelayTaskSubmit maps
      // the type afterwards. The union approximates the mapped + plugin types.
      const pluginTypes = [...this.runtime.managementSnapshot().factory.values()].flatMap((plugin) => [...plugin.meta.channelTypes]);
      return [...new Set([...PLATFORM_BY_CHANNEL_TYPE.keys(), TASK_PLUGIN_CHANNEL_TYPE, NEW_API_CHANNEL_TYPE, ...pluginTypes])];
    }
    const plugins = options.pluginCandidates ?? [options.generation?.get(options.pluginKey ?? options.platform) ?? this.runtime.get(options.platform)].filter((plugin): plugin is LoadedPlugin => plugin !== null);
    if (plugins.length > 0) return [...new Set(plugins.flatMap((plugin) => [...plugin.meta.channelTypes, TASK_PLUGIN_CHANNEL_TYPE]))];
    return [TASK_PLUGIN_CHANNEL_TYPE, ...builtinTaskChannelTypes(options.platform)];
  }

  /** TaskPlatformUnavailableError: resolve the plugin from the channel type, or explain why none serves it. */
  private pluginFromChannelType(channel: TaskPluginChannel): LoadedPlugin {
    const platform = channel.type === TASK_PLUGIN_CHANNEL_TYPE
      ? stringValue(jsonObject(decodeJson(channel.setting ?? null))['task_plugin_key'])
      : String(channel.type);
    const key = taskPluginKeyForPlatform(platform);
    if (!this.runtime.enabled()) throw taskError(400, 'task_plugin_system_disabled', 'the task plugin system is disabled on this gateway');
    const plugin = key === '' ? null : this.runtime.get(key);
    if (plugin !== null) return plugin;
    if (this.runtime.managementSnapshot().factory.has(key)) {
      throw taskError(400, 'task_plugin_disabled', `task plugin "${key}" is disabled on this gateway`);
    }
    throw taskError(400, 'invalid_api_platform', `invalid api platform: ${platform}`);
  }

}

function originTaskError(status: number, code: string, message: string): TaskSubmissionError {
  return new TaskSubmissionError(status, { message, type: 'invalid_request_error', param: '', code }, true);
}

/** The original implementation renders every RelayTask submission failure with the dto.TaskError envelope. */
function taskEnvelope(error: unknown): unknown {
  if (error instanceof RelayError && !(error instanceof TaskSubmissionError)) {
    return new TaskSubmissionError(error.status, error.error, error.skipRetry, error.upstream, error.retryable, error);
  }
  return error;
}

function remixBillingRatios(tasks: Task[]): Record<string, number> {
  const task = tasks[0];
  if (task === undefined) return {};
  const privateData = taskPrivateData(task.private_data);
  if (privateData.billing_context !== undefined && privateData.billing_context !== null) {
    const ratios: Record<string, number> = {};
    for (const [key, value] of Object.entries(privateData.billing_context.other_ratios ?? {})) {
      if (typeof value === 'number' && Number.isFinite(value) && value > 0) ratios[key] = value;
    }
    return ratios;
  }
  const data = task.data !== null && typeof task.data === 'object' && !Array.isArray(task.data) ? task.data as Record<string, unknown> : {};
  const parsed = typeof data['seconds'] === 'string' && /^-?[0-9]+$/.test(data['seconds']) ? Number(data['seconds']) : 0;
  const seconds = Math.min(Math.max(parsed > 0 ? parsed : 4, 1), 3600);
  const size = data['size'] === '1792x1024' || data['size'] === '1024x1792' ? 1.666667 : 1;
  return { seconds, size };
}

function defaultTaskProgress(status: string): string {
  if (status === TaskStatus.Queued) return '20%';
  if (status === TaskStatus.InProgress) return '30%';
  if (status === TaskStatus.Success || status === TaskStatus.Failure) return '100%';
  return '10%';
}

function builtinTaskChannelTypes(platform: string): number[] {
  const values: Record<string, number[]> = {
    alibaba: [17], ali: [17], kling: [50], jimeng: [51], vidu: [52], doubao: [54, 45],
    google: [24], hailuo: [35], sora: [55, 1], vertex: [41], 'vertex-ai': [41], suno: [36], sunoapi: [36],
  };
  return values[platform] ?? [];
}

function decodeJson(value: string | null): unknown {
  if (value === null || value === '') return {};
  try { return unmarshal(value); } catch { return {}; }
}

function jsonObject(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function stringValue(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function sameTaskJson(left: unknown, right: unknown): boolean {
  return marshal(left) === marshal(right);
}

function sameTaskIds(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function normalizePricingError(error: unknown): unknown {
  if (error instanceof RelayError) return error;
  return new TaskSubmissionError(400, { message: 'Task model pricing is not configured', type: 'invalid_request_error', param: 'model', code: 'invalid_request' }, true, false, false, error);
}

function pluginCredentialLoginFailure(): TaskSubmissionError {
  return new TaskSubmissionError(500, {
    message: 'Plugin credential needs a new login',
    type: 'upstream_error',
    param: '',
    code: 'do_request_failed',
  }, false, true, true);
}

function taskHookError(error: unknown): RelayError {
  if (error instanceof RelayError) return error;
  return new TaskSubmissionError(400, {
    message: 'Task plugin rejected the submission request',
    type: 'invalid_request_error',
    param: '',
    code: 'plugin_request_invalid',
  }, true, false, false, error);
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'unknown error';
}
