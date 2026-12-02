import { Inject, Injectable, Optional } from '@nestjs/common';
import type { Channel, Prisma, Task } from '../../generated/sqlite';
import { emptyTokenParams } from '../billingexpr/types';
import { computeTieredQuotaWithRequest } from '../billingexpr/settle';
import { getChannelBaseURL } from '../common/constants';
import { marshal, unmarshal } from '../common/json';
import { newMessage } from '../common/message';
import { MAX_QUOTA, quotaFromFloatChecked } from '../common/quota-math';
import { sysError, sysLog } from '../common/sys-log';
import { loadEnv, type ServerEnv } from '../config/env';
import { DatabaseService } from '../db/database';
import {
  TASK_REFUND_LEGACY_CUTOFF,
  TaskRepository,
  TaskStatus,
  taskJsonInput,
  taskPrivateData,
  taskPrivateDataJson,
  taskSnapshot,
  taskSnapshotEqual,
  taskUpstreamId,
  type TaskChanges,
  type TaskPrivateData,
  type TaskSnapshot,
} from '../model/task';
import { parseChannelOtherSettings, parseChannelSettings } from '../relaykit/dto/channel-settings';
import { channelRequestError, type ChannelHttpResponse } from './channel-http';
import {
  TaskAdaptorRegistry,
  TaskPollingHttp,
  type BatchTaskPollingAdaptor,
  type BatchTaskPollResult,
  type TaskPollingAdaptor,
  type TaskPollingInitContext,
  type TaskPollResult,
} from './task-adaptor';
import {
  TaskBillingService,
  settleTaskUsage,
  taskOtherRatioMultiplier,
  taskUsageSettlementReason,
  type TaskSettlementResult,
} from './task-billing';
import { TaskTokenRatioResolver, type TaskTokenRatios } from './task-token-ratios';

const TIMEOUT_SWEEP_LIMIT = 100;
const MAX_PLUGIN_STATE_BYTES = 1024 * 1024;
const MAX_DIAGNOSTIC_BODY_CHARS = 512;
const TASK_PLATFORM_MIDJOURNEY = 'mj';
const MISSING_CHANNEL_REASON = 'Failed to get the channel information. Please contact the administrator';
const POLL_GIVE_UP_REASON = 'Failed to query the upstream task status';
const POST_COMMIT_TIMEOUT_MS = 30_000;

type PollClass = 'ok' | 'other_client' | 'not_found' | 'auth' | 'transient' | 'unrecognized' | 'hook_error' | 'transport_error';
type TaskPollProgress = (processed: number, total: number) => void | Promise<void>;

export interface TaskPollSummary {
  unfinished_tasks: number;
  platforms_scanned: number;
  null_tasks_failed: number;
}

export const TASK_POLLING_METRICS = Symbol('TASK_POLLING_METRICS');
export const TASK_POLLING_REPORTER = Symbol('TASK_POLLING_REPORTER');
export const TASK_ARTIFACT_CONTENT_URL = Symbol('TASK_ARTIFACT_CONTENT_URL');

export interface TaskPollingMetrics {
  record(task: Task, result: TaskPollResult): void;
}

export interface TaskPollingReporter {
  report(task: Task, signal: AbortSignal): void | Promise<void>;
}

export interface TaskArtifactContentUrlBuilder {
  build(taskId: string): string | null | Promise<string | null>;
}

@Injectable()
export class AsyncTaskPollingService {
  private readonly env: ServerEnv;

  constructor(
    private readonly database: DatabaseService,
    private readonly tasks: TaskRepository,
    private readonly billing: TaskBillingService,
    private readonly http: TaskPollingHttp,
    private readonly tokenRatios: TaskTokenRatioResolver,
    @Optional()
    @Inject(TASK_POLLING_METRICS)
    private readonly metrics: TaskPollingMetrics | null = null,
    @Optional()
    @Inject(TASK_POLLING_REPORTER)
    private readonly reporter: TaskPollingReporter | null = null,
    @Optional()
    @Inject(TASK_ARTIFACT_CONTENT_URL)
    private readonly artifactContentUrl: TaskArtifactContentUrlBuilder | null = null,
    @Optional()
    private readonly adaptorRegistry: TaskAdaptorRegistry | null = null,
    @Optional() env?: ServerEnv,
  ) {
    this.env = env ?? loadEnv();
  }

  async runOnce(signal: AbortSignal, report?: TaskPollProgress): Promise<TaskPollSummary> {
    const summary: TaskPollSummary = { unfinished_tasks: 0, platforms_scanned: 0, null_tasks_failed: 0 };
    signal.throwIfAborted();
    const recoveredTasks = await this.billing.recoverPendingSettlements(signal);
    for (const task of recoveredTasks) await this.reportFinalTask(task);
    const refundedTasks = await this.billing.recoverFailedRefunds(signal);
    for (const task of refundedTasks) await this.reportFinalTask(task);
    if (this.adaptorRegistry === null || !this.adaptorRegistry.hasFactory()) return summary;

    sysLog('task progress polling started');
    await this.sweepTimedOutTasks(signal);
    const allTasks = await this.tasks.unfinished(Math.max(0, this.env.tasks.taskQueryLimit), signal);
    summary.unfinished_tasks = allTasks.length;
    const platforms = new Map<string, Task[]>();
    for (const task of allTasks) {
      const tasks = platforms.get(task.platform) ?? [];
      tasks.push(task);
      platforms.set(task.platform, tasks);
    }

    const totalPlatforms = platforms.size;
    let processedPlatforms = 0;
    for (const [platform, tasks] of platforms) {
      signal.throwIfAborted();
      if (report !== undefined) await report(processedPlatforms, totalPlatforms);
      processedPlatforms += 1;
      summary.platforms_scanned += 1;

      const channels = new Map<number, Task[]>();
      for (const task of tasks) {
        const upstreamId = taskUpstreamId(task);
        if (upstreamId === '') {
          summary.null_tasks_failed += 1;
          await this.failWithoutBilling(task, '', signal);
          continue;
        }
        const channelTasks = channels.get(task.channel_id) ?? [];
        channelTasks.push(task);
        channels.set(task.channel_id, channelTasks);
      }
      if (channels.size === 0 || platform === TASK_PLATFORM_MIDJOURNEY) continue;

      const adaptor = this.adaptorRegistry.get(platform);
      if (adaptor === null) {
        sysError(`task polling adaptor not found: platform=${platform}`);
        continue;
      }
      if (isBatchAdaptor(adaptor) && adaptor.fetchMode() === 'batch') {
        await this.pollBatchChannels(adaptor, channels, signal);
      } else {
        await this.pollSingleChannels(platform, channels, signal);
      }
    }
    if (report !== undefined && !signal.aborted) await report(totalPlatforms, totalPlatforms);
    sysLog('task progress polling finished');
    return summary;
  }

  private async sweepTimedOutTasks(signal: AbortSignal): Promise<void> {
    if (this.env.tasks.taskTimeoutMinutes <= 0) return;
    const now = BigInt(Math.floor(Date.now() / 1000));
    const cutoff = now - BigInt(this.env.tasks.taskTimeoutMinutes) * 60n;
    const tasks = await this.tasks.timedOutUnfinished(cutoff, TIMEOUT_SWEEP_LIMIT, signal);
    let timedOut = 0;
    for (const task of tasks) {
      signal.throwIfAborted();
      const legacy = task.submit_time > 0n && task.submit_time < TASK_REFUND_LEGACY_CUTOFF;
      const reason = legacy
        ? 'Task timed out (a task left by the old system is not refunded; contact the administrator)'
        : 'Task timed out';
      const changes: TaskChanges = {
        status: TaskStatus.Failure,
        progress: '100%',
        finish_time: now,
        fail_reason: reason,
        ...(legacy ? { quota: 0 } : {}),
      };
      try {
        const count = await this.tasks.updateWithStatus(task.id, task.status, changes, signal);
        if (count !== 1) continue;
        timedOut += 1;
        const current = await this.tasks.findById(task.id);
        if (current === null) continue;
        if (this.metrics !== null) {
          try {
            this.metrics.record(current, { status: TaskStatus.Failure, reason });
          } catch (error) {
            sysError(`terminal task metrics failed: task_id=${current.task_id}, error=${errorText(error)}`);
          }
        }
        let reportTask = current;
        let refundSucceeded = true;
        if (!legacy && current.quota !== 0) {
          try {
            refundSucceeded = await this.billing.refund(current, reason);
            if (refundSucceeded) reportTask = { ...current, quota: 0 };
          } catch (error) {
            refundSucceeded = false;
            sysError(`task timeout refund failed: task_id=${current.task_id}, error=${errorText(error)}`);
          }
        }
        if (refundSucceeded) await this.reportFinalTask(reportTask);
      } catch (error) {
        if (signal.aborted) throw error;
        sysError(`task timeout CAS failed: task_id=${task.task_id}, error=${errorText(error)}`);
      }
    }
    if (timedOut > 0) sysLog(`sweepTimedOutTasks: timed out ${timedOut} tasks`);
  }

  private async pollSingleChannels(platform: string, channels: ReadonlyMap<number, Task[]>, signal: AbortSignal): Promise<void> {
    const channelIds = [...channels.keys()].sort((left, right) => left - right);
    await Promise.all(channelIds.map(async (channelId) => {
      try {
        await this.pollSingleChannel(platform, channelId, channels.get(channelId) ?? [], signal);
      } catch (error) {
        if (signal.aborted) throw error;
        sysError(`channel #${channelId} failed to update async tasks: ${errorText(error)}`);
      }
    }));
  }

  private async pollSingleChannel(platform: string, channelId: number, tasks: Task[], signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    const channel = await this.database.main.channel.findUnique({ where: { id: channelId } });
    if (channel === null) {
      for (const task of tasks) await this.failWithoutBilling(task, MISSING_CHANNEL_REASON, signal);
      return;
    }
    const adaptor = this.adaptorRegistry?.get(platform);
    if (adaptor === null || adaptor === undefined) return;
    const settings = parseChannelSettings(decodeJson(channel.setting));
    const baseUrl = channel.base_url || getChannelBaseURL(channel.type);
    adaptor.init(this.initContext(channel, baseUrl, settings, settings.proxy));
    const disableSleep = parseChannelOtherSettings(decodeJson(channel.settings)).disable_task_polling_sleep === true;
    for (const [index, task] of tasks.entries()) {
      signal.throwIfAborted();
      try {
        await this.pollSingleTask(adaptor, channel, baseUrl, settings.proxy, task, signal);
      } catch (error) {
        if (signal.aborted) throw error;
        sysError(`failed to update task ${task.task_id}: ${errorText(error)}`);
      }
      if (!disableSleep && index < tasks.length - 1) await sleepOneSecond(signal);
    }
  }

  async pollTask(task: Task, signal: AbortSignal, plugin?: import('../plugin-runtime/runtime').LoadedPlugin): Promise<void> {
    signal.throwIfAborted();
    if (task.status === TaskStatus.Success || task.status === TaskStatus.Failure) return;
    const channel = await this.database.main.channel.findUnique({ where: { id: task.channel_id } });
    if (channel === null) throw new Error(MISSING_CHANNEL_REASON);
    const adaptor = this.adaptorRegistry?.get(task.platform, plugin);
    if (adaptor === null || adaptor === undefined) throw new Error('task polling adaptor is unavailable');
    const settings = parseChannelSettings(decodeJson(channel.setting));
    const baseUrl = channel.base_url || getChannelBaseURL(channel.type);
    adaptor.init(this.initContext(channel, baseUrl, settings, settings.proxy));
    await this.pollSingleTask(adaptor, channel, baseUrl, settings.proxy, task, signal);
  }

  private async pollSingleTask(
    adaptor: TaskPollingAdaptor,
    channel: Channel,
    baseUrl: string,
    proxy: string,
    task: Task,
    signal: AbortSignal,
  ): Promise<void> {
    const snapshot = taskSnapshot(task);
    const privateData = taskPrivateData(task.private_data);
    const key = privateData.key || channel.key;
    let response: ChannelHttpResponse;
    try {
      response = await adaptor.fetchTask(baseUrl, key, task, proxy, signal);
    } catch (error) {
      if (signal.aborted) throw error;
      const detail = channelRequestError(error, key, baseUrl).message;
      return this.recordPollFailure(adaptor, task, snapshot.status, privateData, 'transport_error', 0, detail, signal);
    }

    const redactedBody = redactVideoResponseBody(response.body);
    const httpClass = classifyPollHttp(response.status);
    if (httpClass === 'not_found') {
      return this.failTaskFromPoll(adaptor, task, snapshot.status, privateData, 'Upstream task not found', signal);
    }
    if (httpClass === 'auth' || httpClass === 'transient') {
      return this.recordPollFailure(adaptor, task, snapshot.status, privateData, httpClass, response.status, '', signal);
    }

    let result: TaskPollResult;
    const envelope = parseNewApiEnvelope(response.body);
    if (envelope !== null) {
      result = {
        taskId: optionalString(envelope['task_id']),
        status: optionalString(envelope['status']) ?? '',
        progress: optionalString(envelope['progress']),
        reason: optionalString(envelope['fail_reason']),
        url: envelopeResultUrl(envelope),
      };
    } else {
      try {
        result = await adaptor.parseTaskResult(task, response, response.body, signal);
      } catch (error) {
        if (signal.aborted) throw error;
        const detail = channelRequestError(error, key, baseUrl).message;
        return this.recordPollFailure(adaptor, task, snapshot.status, privateData, 'hook_error', response.status, detail, signal);
      }
    }

    const status = result.status;
    if (!knownPollStatus(status)) {
      const detail = unrecognizedPollDetail(result.reason, redactedBody, key, baseUrl);
      return this.recordPollFailure(adaptor, task, snapshot.status, privateData, 'unrecognized', response.status, detail, signal);
    }
    if (httpClass === 'other_client' && isNonTerminalStatus(status)) {
      const detail = unrecognizedPollDetail(result.reason, redactedBody, key, baseUrl);
      return this.recordPollFailure(adaptor, task, snapshot.status, privateData, 'unrecognized', response.status, detail, signal);
    }

    const now = BigInt(Math.floor(Date.now() / 1000));
    const nextPrivateData: TaskPrivateData = { ...privateData };
    const pluginState = validatedPluginState(result.pluginState);
    if (pluginState !== undefined) nextPrivateData.plugin_state = pluginState;
    if (isNonTerminalStatus(status)) nextPrivateData.poll_failures = 0;

    let progress = task.progress;
    let startTime = task.start_time;
    let finishTime = task.finish_time;
    let failReason = task.fail_reason;
    let resultUrl = nextPrivateData.result_url ?? '';
    if (status === TaskStatus.Submitted) progress = '10%';
    if (status === TaskStatus.Queued) progress = '20%';
    if (status === TaskStatus.InProgress) {
      progress = '30%';
      if (startTime === 0n) startTime = now;
    }
    if (status === TaskStatus.Success) {
      progress = '100%';
      if (finishTime === 0n) finishTime = now;
      if ((result.url ?? '').startsWith('data:')) {
        resultUrl = await this.buildArtifactUrl(task.task_id);
      } else if ((result.url ?? '') !== '') {
        resultUrl = result.url!;
      } else {
        resultUrl = await this.buildArtifactUrl(task.task_id);
      }
    }
    if (status === TaskStatus.Failure) {
      progress = '100%';
      if (finishTime === 0n) finishTime = now;
      failReason = result.reason ?? '';
    }
    if (result.progress !== undefined && result.progress !== '') progress = result.progress;
    nextPrivateData.result_url = resultUrl;

    const data = decodeResponseData(redactedBody, task.task_id);
    const changes: TaskChanges = {
      status,
      progress,
      start_time: startTime,
      finish_time: finishTime,
      fail_reason: failReason,
      private_data: taskPrivateDataJson(nextPrivateData),
      data: taskJsonInput(data),
    };
    const nextSnapshot: TaskSnapshot = {
      ...snapshot,
      status,
      progress,
      startTime,
      finishTime,
      failReason,
      resultURL: resultUrl,
      data,
      pluginState: nextPrivateData.plugin_state,
      pollFailures: nextPrivateData.poll_failures ?? 0,
    };
    const terminalTransition = isTerminalStatus(status) && snapshot.status !== status;
    if (terminalTransition || !taskSnapshotEqual(snapshot, nextSnapshot)) {
      const count = await this.tasks.updateWithStatus(task.id, snapshot.status, changes, signal, task.private_data);
      if (terminalTransition && count === 1) await this.finalizeTerminalTask(task.id, adaptor, result);
    }
  }

  private async pollBatchChannels(
    adaptor: BatchTaskPollingAdaptor,
    channels: ReadonlyMap<number, Task[]>,
    signal: AbortSignal,
  ): Promise<void> {
    const channelIds = [...channels.keys()].sort((left, right) => left - right);
    for (const channelId of channelIds) {
      signal.throwIfAborted();
      const tasks = channels.get(channelId) ?? [];
      const channel = await this.database.main.channel.findUnique({ where: { id: channelId } });
      if (channel === null) {
        for (const task of tasks) await this.failWithoutBilling(task, MISSING_CHANNEL_REASON, signal);
        continue;
      }
      const settings = parseChannelSettings(decodeJson(channel.setting));
      const baseUrl = channel.base_url || getChannelBaseURL(channel.type);
      adaptor.init(this.initContext(channel, baseUrl, settings, settings.proxy));
      const accounts = new Map<string, Task[]>();
      for (const task of tasks) {
        const account = taskPrivateData(task.private_data).credential_account ?? '';
        const batch = accounts.get(account) ?? [];
        batch.push(task);
        accounts.set(account, batch);
      }
      for (const batch of accounts.values()) {
        signal.throwIfAborted();
        try {
          await this.pollTaskBatch(adaptor, channel, baseUrl, settings.proxy, batch, signal);
        } catch (error) {
          if (signal.aborted) throw error;
          sysError(`channel #${channelId} batch polling failed: ${errorText(error)}`);
        }
      }
    }
  }

  private async pollTaskBatch(
    adaptor: BatchTaskPollingAdaptor,
    channel: Channel,
    baseUrl: string,
    proxy: string,
    tasks: Task[],
    signal: AbortSignal,
  ): Promise<void> {
    let response: ChannelHttpResponse;
    try {
      response = await adaptor.fetchBatchTasks(baseUrl, channel.key, tasks, proxy, signal);
    } catch (error) {
      if (signal.aborted) throw error;
      const detail = channelRequestError(error, channel.key, baseUrl).message;
      await this.recordPollFailures(adaptor, tasks, 'transport_error', 0, detail, signal);
      return;
    }
    const httpClass = classifyPollHttp(response.status);
    const redactedBody = redactVideoResponseBody(response.body);
    if (httpClass === 'not_found') {
      await this.failTasksFromPoll(adaptor, tasks, 'Upstream task not found', signal);
      return;
    }
    if (httpClass === 'auth' || httpClass === 'transient') {
      await this.recordPollFailures(adaptor, tasks, httpClass, response.status, '', signal);
      return;
    }

    let results: ReadonlyMap<string, BatchTaskPollResult>;
    try {
      results = await adaptor.parseBatchResult(tasks, response, response.body, signal);
    } catch (error) {
      if (signal.aborted) throw error;
      const detail = channelRequestError(error, channel.key, baseUrl).message;
      await this.recordPollFailures(adaptor, tasks, 'hook_error', response.status, detail, signal);
      return;
    }
    const taskLookup = new Map(tasks.map((task) => [taskUpstreamId(task), task]));
    for (const [upstreamId, item] of results) {
      signal.throwIfAborted();
      const task = taskLookup.get(upstreamId);
      if (task === undefined) {
        sysError(`batch task response ignored: unknown upstream task_id=${upstreamId}`);
        continue;
      }
      await this.applyBatchResult(
        adaptor,
        task,
        item,
        response.status,
        httpClass,
        channel.key,
        baseUrl,
        redactedBody,
        signal,
      );
    }
  }

  private async applyBatchResult(
    adaptor: BatchTaskPollingAdaptor,
    task: Task,
    item: BatchTaskPollResult,
    httpStatus: number,
    httpClass: PollClass,
    key: string,
    baseUrl: string,
    responseBody: Buffer,
    signal: AbortSignal,
  ): Promise<void> {
    const snapshot = taskSnapshot(task);
    const privateData = taskPrivateData(task.private_data);
    const result = item.taskInfo;
    if (!knownPollStatus(result.status)) {
      const detail = unrecognizedPollDetail(result.reason, responseBody, key, baseUrl);
      await this.recordPollFailure(adaptor, task, snapshot.status, privateData, 'unrecognized', httpStatus, detail, signal);
      return;
    }
    if (httpClass === 'other_client' && isNonTerminalStatus(result.status)) {
      const detail = unrecognizedPollDetail(result.reason, responseBody, key, baseUrl);
      await this.recordPollFailure(adaptor, task, snapshot.status, privateData, 'unrecognized', httpStatus, detail, signal);
      return;
    }

    const nextPrivateData: TaskPrivateData = { ...privateData };
    if (isNonTerminalStatus(result.status)) nextPrivateData.poll_failures = 0;
    const pluginState = validatedPluginState(result.pluginState);
    if (pluginState !== undefined) nextPrivateData.plugin_state = pluginState;

    let status = result.status;
    let failReason = result.reason ? result.reason : task.fail_reason;
    let progress = result.progress || task.progress;
    const submitTime = item.submitTime !== undefined && item.submitTime !== 0n ? item.submitTime : task.submit_time;
    const startTime = item.startTime !== undefined && item.startTime !== 0n ? item.startTime : task.start_time;
    let finishTime = item.finishTime !== undefined && item.finishTime !== 0n ? item.finishTime : task.finish_time;
    if (result.reason || status === TaskStatus.Failure) {
      status = TaskStatus.Failure;
      progress = '100%';
    }
    if (status === TaskStatus.Success) progress = '100%';
    if (result.url) nextPrivateData.result_url = result.url;
    const changes: TaskChanges = {
      status,
      progress,
      fail_reason: failReason,
      submit_time: submitTime,
      start_time: startTime,
      finish_time: finishTime,
      private_data: taskPrivateDataJson(nextPrivateData),
      ...(item.data === undefined || item.data === null ? {} : { data: taskJsonInput(item.data) }),
    };
    const count = await this.tasks.updateWithStatus(task.id, snapshot.status, changes, signal, task.private_data);
    const terminalTransition = isTerminalStatus(status) && snapshot.status !== status;
    if (terminalTransition && count === 1) await this.finalizeTerminalTask(task.id, adaptor, result);
    if (item.data == null && isTerminalStatus(status)) {
      sysLog(`batch task ${task.task_id} reached terminal status without data; preserving existing task data`);
    }
  }

  private async recordPollFailures(
    adaptor: TaskPollingAdaptor,
    tasks: Task[],
    pollClass: PollClass,
    statusCode: number,
    detail: string,
    signal: AbortSignal,
  ): Promise<void> {
    let firstError: unknown = null;
    for (const task of tasks) {
      try {
        await this.recordPollFailure(
          adaptor,
          task,
          task.status,
          taskPrivateData(task.private_data),
          pollClass,
          statusCode,
          detail,
          signal,
        );
      } catch (error) {
        if (signal.aborted) throw error;
        firstError ??= error;
      }
    }
    if (firstError !== null) throw firstError;
  }

  private async recordPollFailure(
    adaptor: TaskPollingAdaptor,
    task: Task,
    fromStatus: string,
    privateData: TaskPrivateData,
    pollClass: PollClass,
    statusCode: number,
    detail: string,
    signal: AbortSignal,
  ): Promise<void> {
    const failures = (privateData.poll_failures ?? 0) + 1;
    const nextPrivateData = { ...privateData, poll_failures: failures };
    const giveUp = this.env.tasks.taskPollMaxFailures > 0 && failures >= this.env.tasks.taskPollMaxFailures;
    if (giveUp || pollClass === 'unrecognized' || pollClass === 'hook_error') {
      sysError(`task ${task.task_id} poll ${pollClass} (failures=${failures}, http=${statusCode}): ${detail}`);
    }
    if (giveUp) {
      await this.failTaskFromPoll(adaptor, task, fromStatus, nextPrivateData, POLL_GIVE_UP_REASON, signal);
      return;
    }
    await this.tasks.updateWithStatus(task.id, fromStatus, {
      private_data: taskPrivateDataJson(nextPrivateData),
    }, signal, task.private_data);
  }

  private async failTaskFromPoll(
    adaptor: TaskPollingAdaptor,
    task: Task,
    fromStatus: string,
    privateData: TaskPrivateData,
    reason: string,
    signal: AbortSignal,
  ): Promise<void> {
    const now = BigInt(Math.floor(Date.now() / 1000));
    const count = await this.tasks.updateWithStatus(task.id, fromStatus, {
      status: TaskStatus.Failure,
      progress: '100%',
      finish_time: task.finish_time === 0n ? now : task.finish_time,
      fail_reason: reason,
      private_data: taskPrivateDataJson(privateData),
    }, signal, task.private_data);
    if (count === 1) {
      await this.finalizeTerminalTask(task.id, adaptor, { status: TaskStatus.Failure, reason });
    }
  }

  private async failTasksFromPoll(
    adaptor: TaskPollingAdaptor,
    tasks: Task[],
    reason: string,
    signal: AbortSignal,
  ): Promise<void> {
    let firstError: unknown = null;
    for (const task of tasks) {
      try {
        await this.failTaskFromPoll(adaptor, task, task.status, taskPrivateData(task.private_data), reason, signal);
      } catch (error) {
        if (signal.aborted) throw error;
        firstError ??= error;
      }
    }
    if (firstError !== null) throw firstError;
  }

  private async failWithoutBilling(task: Task, reason: string, signal: AbortSignal): Promise<void> {
    const now = BigInt(Math.floor(Date.now() / 1000));
    const count = await this.tasks.updateWithStatus(task.id, task.status, {
      status: TaskStatus.Failure,
      progress: '100%',
      finish_time: task.finish_time === 0n ? now : task.finish_time,
      fail_reason: reason,
    }, signal);
    if (count !== 1) return;
    const current = await this.tasks.findById(task.id);
    if (current === null) return;
    if (this.metrics !== null) {
      try {
        this.metrics.record(current, { status: TaskStatus.Failure, reason });
      } catch (error) {
        sysError(`terminal task metrics failed: task_id=${current.task_id}, error=${errorText(error)}`);
      }
    }
    let reportTask = current;
    let refundSucceeded = true;
    if (current.quota !== 0) {
      try {
        refundSucceeded = await this.billing.refund(current, reason);
        if (refundSucceeded) reportTask = { ...current, quota: 0 };
      } catch (error) {
        refundSucceeded = false;
        sysError(`terminal task refund failed: task_id=${current.task_id}, error=${errorText(error)}`);
      }
    }
    if (refundSucceeded) await this.reportFinalTask(reportTask);
  }

  private async finalizeTerminalTask(taskId: number, adaptor: TaskPollingAdaptor, result: TaskPollResult): Promise<void> {
    const task = await this.tasks.findById(taskId);
    if (task === null || !isTerminalStatus(task.status) || !validPersistedQuota(task.quota)) {
      sysError(`terminal task finalization skipped: task_id=${taskId}, reason=invalid_or_missing_task`);
      return;
    }
    // The CAS winner owns every post-commit stage; none may inherit request cancellation.
    if (this.metrics !== null) {
      try {
        this.metrics.record(task, result);
      } catch (error) {
        sysError(`terminal task metrics failed: task_id=${task.task_id}, error=${errorText(error)}`);
      }
    }
    let settlement: TaskSettlementResult = { settled: false, pending: false, quota: task.quota };
    try {
      settlement = await this.settleTaskBilling(task, adaptor, result, AbortSignal.timeout(POST_COMMIT_TIMEOUT_MS));
    } catch (error) {
      sysError(`terminal task settlement failed: task_id=${task.task_id}, error=${errorText(error)}`);
    }
    if (settlement.pending) return;
    let reportTask = task;
    let refundAttempted = false;
    let refundSucceeded = true;
    if (task.status === TaskStatus.Failure && !settlement.settled && task.quota !== 0) {
      refundAttempted = true;
      try {
        refundSucceeded = await this.billing.refund(task, task.fail_reason);
        if (refundSucceeded) reportTask = { ...task, quota: 0 };
      } catch (error) {
        refundSucceeded = false;
        sysError(`terminal task refund failed: task_id=${task.task_id}, error=${errorText(error)}`);
      }
    }
    if (!refundAttempted) {
      reportTask = await this.tasks.findById(task.id).catch(() => null) ?? task;
    }
    if (!refundAttempted || refundSucceeded) await this.reportFinalTask(reportTask);
  }

  private async settleTaskBilling(task: Task, adaptor: TaskPollingAdaptor, result: TaskPollResult, signal: AbortSignal): Promise<TaskSettlementResult> {
    const unsettled: TaskSettlementResult = { settled: false, pending: false, quota: task.quota };
    const privateData = taskPrivateData(task.private_data);
    const context = privateData.billing_context;
    const snapshot = context?.tiered_snapshot;
    if (snapshot !== undefined && snapshot !== null) {
      if (task.status === TaskStatus.Failure) return unsettled;
      const settlement = settleTaskUsage(task, result.usageFacts ?? null, (billingSnapshot, facts) => {
        const usageFacts = { ...(billingSnapshot.usageFacts ?? {}), ...facts };
        const computed = computeTieredQuotaWithRequest(billingSnapshot, emptyTokenParams(), {
          headers: {},
          body: null,
          usage: usageFacts,
        });
        if (Number.isNaN(computed.actualQuotaBeforeGroup) || computed.actualQuotaBeforeGroup < 0) {
          throw new Error('task completion expression produced an invalid cost');
        }
        return {
          quota: computed.actualQuotaAfterGroup,
          matchedTier: computed.matchedTier,
          facts: usageFacts,
          clamp: computed.clamp,
        };
      });
      let billedTask = task;
      if (settlement.snapshot !== snapshot && context !== undefined && context !== null) {
        context.tiered_snapshot = settlement.snapshot;
        const updatedPrivateData = taskPrivateDataJson(privateData) as unknown as Prisma.JsonValue;
        billedTask = { ...task, private_data: updatedPrivateData };
      }
      return this.billing.settle(
        billedTask,
        settlement.quota,
        newMessage('Settled by the task usage expression'),
        settlement.clamp === null ? [] : [settlement.clamp],
        settlement.facts ?? undefined,
        task.private_data,
      );
    }
    if (context?.per_call_billing === true) return unsettled;

    let adjustedQuota = 0;
    try {
      adjustedQuota = await adaptor.adjustBillingOnComplete(task, result, signal);
    } catch (error) {
      sysError(`task billing adaptor failed: task_id=${task.task_id}, error=${errorText(error)}`);
    }
    if (adjustedQuota > 0) {
      if (!Number.isSafeInteger(adjustedQuota) || adjustedQuota > MAX_QUOTA) {
        sysError(`task billing adaptor returned invalid quota: task_id=${task.task_id}`);
        return unsettled;
      }
      return this.billing.settle(task, adjustedQuota, newMessage('Adjusted by the channel adaptor'), [], result.usageFacts ?? undefined);
    }

    const totalTokens = result.totalTokens !== undefined && result.totalTokens !== 0
      ? result.totalTokens
      : result.completionTokens ?? 0;
    if (!Number.isSafeInteger(totalTokens) || totalTokens <= 0) return unsettled;
    let ratios: TaskTokenRatios | null;
    try {
      ratios = await this.tokenRatios.resolve(task);
    } catch (error) {
      sysError(`task token ratio lookup failed: task_id=${task.task_id}, error=${errorText(error)}`);
      return unsettled;
    }
    if (ratios === null) return unsettled;
    const multiplier = taskOtherRatioMultiplier(context?.other_ratios);
    const [actualQuota, clamp] = quotaFromFloatChecked(totalTokens * ratios.modelRatio * ratios.groupRatio * multiplier);
    if (actualQuota < 0) return unsettled;
    return this.billing.settle(
      task,
      actualQuota,
      taskUsageSettlementReason(totalTokens, ratios.modelRatio, ratios.groupRatio, multiplier),
      clamp === null ? [] : [clamp],
      { total_tokens: totalTokens, model_ratio: ratios.modelRatio, group_ratio: ratios.groupRatio, other_multiplier: multiplier },
    );
  }

  private initContext(channel: Channel, baseUrl: string, settings: ReturnType<typeof parseChannelSettings>, proxy: string): TaskPollingInitContext {
    return {
      channelType: channel.type,
      channelId: channel.id,
      baseUrl,
      apiKey: channel.key,
      proxy,
      settings,
      headersOverride: decodeJson(channel.header_override),
      channelOther: decodeJson(channel.settings),
      http: this.http,
    };
  }

  private async buildArtifactUrl(taskId: string): Promise<string> {
    if (this.artifactContentUrl === null) {
      sysError(`task artifact content URL builder is unavailable: task_id=${taskId}`);
      return '';
    }
    try {
      return await this.artifactContentUrl.build(taskId) ?? '';
    } catch (error) {
      sysError(`task artifact content URL construction failed: task_id=${taskId}, error=${errorText(error)}`);
      return '';
    }
  }

  private async reportFinalTask(task: Task): Promise<void> {
    if (this.reporter === null) return;
    try {
      if (taskPrivateData(task.private_data).request_plugins == null) return;
      await this.reporter.report(task, new AbortController().signal);
    } catch (error) {
      sysError(`final task report failed: task_id=${task.task_id}, error=${errorText(error)}`);
    }
  }
}

function isBatchAdaptor(adaptor: TaskPollingAdaptor): adaptor is BatchTaskPollingAdaptor {
  const candidate = adaptor as Partial<BatchTaskPollingAdaptor>;
  return typeof candidate.fetchMode === 'function' &&
    typeof candidate.fetchBatchTasks === 'function' &&
    typeof candidate.parseBatchResult === 'function';
}

function classifyPollHttp(status: number): PollClass {
  if (status >= 200 && status < 300) return 'ok';
  if (status === 404 || status === 410) return 'not_found';
  if (status === 401 || status === 403) return 'auth';
  if (status === 429 || status >= 500) return 'transient';
  if (status >= 400 && status < 500) return 'other_client';
  return 'transient';
}

function knownPollStatus(status: string): boolean {
  return status === TaskStatus.NotStart || status === TaskStatus.Submitted || status === TaskStatus.Queued ||
    status === TaskStatus.InProgress || status === TaskStatus.Success || status === TaskStatus.Failure;
}

function isNonTerminalStatus(status: string): boolean {
  return status === TaskStatus.NotStart || status === TaskStatus.Submitted || status === TaskStatus.Queued ||
    status === TaskStatus.InProgress;
}

function isTerminalStatus(status: string): boolean {
  return status === TaskStatus.Success || status === TaskStatus.Failure;
}

function validPersistedQuota(quota: number): boolean {
  return Number.isSafeInteger(quota) && quota >= 0;
}

function validatedPluginState(value: Prisma.InputJsonValue | null | undefined): Prisma.InputJsonValue | undefined {
  if (value === undefined || value === null) return undefined;
  try {
    if (Buffer.byteLength(marshal(value), 'utf8') > MAX_PLUGIN_STATE_BYTES) {
      sysError('task plugin returned oversized poll state');
      return undefined;
    }
    return value;
  } catch (error) {
    sysError(`task plugin returned invalid poll state: ${errorText(error)}`);
    return undefined;
  }
}

function parseNewApiEnvelope(body: Buffer): Record<string, unknown> | null {
  try {
    const value = unmarshal(body.toString('utf8'));
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
    const envelope = value as Record<string, unknown>;
    if (envelope['code'] !== 'success' || envelope['data'] === null ||
      typeof envelope['data'] !== 'object' || Array.isArray(envelope['data'])) return null;
    return envelope['data'] as Record<string, unknown>;
  } catch {
    return null;
  }
}

function envelopeResultUrl(task: Record<string, unknown>): string {
  const privateData = taskPrivateData(task['private_data']);
  return privateData.result_url || optionalString(task['fail_reason']) || '';
}

function decodeResponseData(body: Buffer, taskId: string): Prisma.JsonValue | null {
  try {
    return unmarshal(body.toString('utf8')) as Prisma.JsonValue;
  } catch {
    sysError(`task polling response is not valid JSON: task_id=${taskId}`);
    return null;
  }
}

export function redactVideoResponseBody(body: Buffer): Buffer {
  let document: unknown;
  try {
    document = unmarshal(body.toString('utf8'));
  } catch {
    return body;
  }
  if (document === null || typeof document !== 'object' || Array.isArray(document)) return body;
  const root = document as Record<string, unknown>;
  const response = root['response'];
  if (response !== null && typeof response === 'object' && !Array.isArray(response)) {
    const videoResponse = response as Record<string, unknown>;
    delete videoResponse['bytesBase64Encoded'];
    if (typeof videoResponse['video'] === 'string') videoResponse['video'] = truncateBase64(videoResponse['video']);
    if (Array.isArray(videoResponse['videos'])) {
      for (const video of videoResponse['videos']) {
        if (video !== null && typeof video === 'object' && !Array.isArray(video)) {
          delete (video as Record<string, unknown>)['bytesBase64Encoded'];
        }
      }
    }
  }
  if (Array.isArray(root['steps'])) {
    for (const step of root['steps']) {
      if (step === null || typeof step !== 'object' || Array.isArray(step) || !Array.isArray((step as Record<string, unknown>)['content'])) continue;
      for (const part of (step as Record<string, unknown>)['content'] as unknown[]) {
        if (part !== null && typeof part === 'object' && !Array.isArray(part) &&
          (part as Record<string, unknown>)['type'] === 'video') {
          delete (part as Record<string, unknown>)['data'];
        }
      }
    }
  }
  return Buffer.from(marshal(document), 'utf8');
}

function truncateBase64(value: string): string {
  const bytes = Buffer.from(value, 'utf8');
  return bytes.length <= 256 ? value : `${bytes.subarray(0, 256).toString('utf8')}...`;
}

function unrecognizedPollDetail(reason: string | undefined, body: Buffer, key: string, baseUrl: string): string {
  const redacted = channelRequestError(new Error(body.toString('utf8')), key, baseUrl).message;
  const bounded = redacted.length > MAX_DIAGNOSTIC_BODY_CHARS
    ? `${redacted.slice(0, MAX_DIAGNOSTIC_BODY_CHARS)}…`
    : redacted;
  const safeReason = reason && reason.trim() !== ''
    ? channelRequestError(new Error(reason), key, baseUrl).message
    : '';
  return safeReason !== '' ? `${safeReason}; body=${bounded}` : `body=${bounded}`;
}

function decodeJson(value: string | null): unknown {
  if (value === null || value === '') return {};
  try {
    return unmarshal(value);
  } catch {
    return value;
  }
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sleepOneSecond(signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const aborted = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', aborted);
      reject(signal.reason ?? new Error('task polling aborted'));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', aborted);
      resolve();
    }, 1000);
    signal.addEventListener('abort', aborted, { once: true });
  });
}
