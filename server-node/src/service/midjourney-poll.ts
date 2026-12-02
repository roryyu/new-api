import { Injectable } from '@nestjs/common';

import type { Channel, Midjourney, Prisma } from '../../generated/sqlite';
import { marshal, unmarshal } from '../common/json';
import { sysError, sysLog } from '../common/sys-log';
import { DatabaseService } from '../db/database';
import { channelRequestError, sendChannelHttp, type ChannelHttpResponse } from './channel-http';
import { MidjourneyBillingService } from './midjourney';
import { TASK_POLL_MAX_RESPONSE_BYTES } from './task-adaptor';

const MIDJOURNEY_POLL_TIMEOUT_MS = 15_000;
const MIDJOURNEY_TASK_TIMEOUT_MS = 3_600_000n;
const MISSING_CHANNEL_FAIL_REASON = 'Failed to get the channel information. Please contact the administrator';

export interface MidjourneyPollSummary {
  unfinished_tasks: number;
  channels_scanned: number;
  null_tasks_failed: number;
}

export type MidjourneyProgressReporter = (processed: number, total: number) => void | Promise<void>;

interface MidjourneyProperties {
  finalPrompt: string;
  finalZhPrompt: string;
}

interface MidjourneyVideoUrl {
  url: string;
}

interface MidjourneyTaskResult {
  id: string;
  action: string;
  custom_id: string;
  bot_type: string;
  prompt: string;
  prompt_en: string;
  description: string;
  state: string;
  submit_time: bigint;
  start_time: bigint;
  finish_time: bigint;
  image_url: string;
  video_url: string;
  video_urls: MidjourneyVideoUrl[] | null;
  status: string;
  progress: string;
  fail_reason: string;
  buttons: unknown | null;
  mask_base64: string;
  properties: MidjourneyProperties | null;
}

@Injectable()
export class MidjourneyPollService {
  constructor(
    private readonly database: DatabaseService,
    private readonly billing: MidjourneyBillingService,
  ) {}

  async hasUnfinishedTasks(): Promise<boolean> {
    const task = await this.database.main.midjourney.findFirst({
      where: { progress: { not: '100%' } },
      select: { id: true },
    });
    return task !== null;
  }

  async runOnce(
    signal?: AbortSignal,
    report?: MidjourneyProgressReporter,
  ): Promise<MidjourneyPollSummary> {
    const summary: MidjourneyPollSummary = {
      unfinished_tasks: 0,
      channels_scanned: 0,
      null_tasks_failed: 0,
    };
    const tasks = await this.database.main.midjourney.findMany({
      where: { progress: { not: '100%' } },
    });
    if (tasks.length === 0) return summary;
    summary.unfinished_tasks = tasks.length;

    const taskById = new Map<string, Midjourney>();
    const taskIdsByChannel = new Map<number, string[]>();
    const nullTaskIds: number[] = [];
    for (const task of tasks) {
      if (task.mj_id === '') {
        nullTaskIds.push(task.id);
        continue;
      }
      taskById.set(task.mj_id, task);
      const taskIds = taskIdsByChannel.get(task.channel_id);
      if (taskIds === undefined) taskIdsByChannel.set(task.channel_id, [task.mj_id]);
      else taskIds.push(task.mj_id);
    }

    if (nullTaskIds.length > 0) {
      summary.null_tasks_failed = nullTaskIds.length;
      await this.bulkFailTasks({ id: { in: nullTaskIds } });
    }
    if (taskIdsByChannel.size === 0) return summary;

    const totalChannels = taskIdsByChannel.size;
    let processedChannels = 0;
    for (const [channelId, taskIds] of taskIdsByChannel) {
      if (signal?.aborted === true) break;
      if (report !== undefined) await report(processedChannels, totalChannels);
      processedChannels += 1;
      summary.channels_scanned += 1;
      sysLog(`channel #${channelId} has ${taskIds.length} unfinished Midjourney tasks`);

      let channel: Channel | null = null;
      try {
        channel = await this.database.main.channel.findUnique({ where: { id: channelId } });
      } catch (error) {
        sysError(`failed to get Midjourney channel ${channelId}: ${errorText(error)}`);
      }
      if (channel === null) {
        await this.bulkFailTasks({ mj_id: { in: taskIds } }, MISSING_CHANNEL_FAIL_REASON);
        continue;
      }

      const results = await this.fetchTaskResults(channel, taskIds, signal);
      if (results === null) continue;
      for (const result of results) {
        const task = taskById.get(result.id);
        if (task === undefined) {
          sysLog(`Midjourney task response ignored: unknown mj_id=${result.id}`);
          continue;
        }
        await this.applyTaskResult(task, result);
      }
    }

    if (report !== undefined && signal?.aborted !== true) await report(totalChannels, totalChannels);
    return summary;
  }

  private async bulkFailTasks(where: Prisma.MidjourneyWhereInput, failReason?: string): Promise<void> {
    const data: Prisma.MidjourneyUpdateManyMutationInput = {
      status: 'FAILURE',
      progress: '100%',
      ...(failReason === undefined ? {} : { fail_reason: failReason }),
    };
    try {
      await this.database.main.midjourney.updateMany({ where, data });
    } catch (error) {
      sysError(`failed to bulk-fail Midjourney tasks: ${errorText(error)}`);
    }
  }

  private async fetchTaskResults(
    channel: Channel,
    taskIds: string[],
    signal?: AbortSignal,
  ): Promise<MidjourneyTaskResult[] | null> {
    const url = `${channel.base_url ?? ''}/mj/task/list-by-condition`;
    const headers = {
      'Content-Type': 'application/json',
      'mj-api-secret': channel.key,
    };
    let response: ChannelHttpResponse;
    try {
      response = await sendChannelHttp(
        { setting: channel.setting },
        {
          method: 'POST',
          url,
          headers,
          body: Buffer.from(marshal({ ids: taskIds })),
          signal,
          timeoutMs: MIDJOURNEY_POLL_TIMEOUT_MS,
          maxBytes: TASK_POLL_MAX_RESPONSE_BYTES,
        },
      );
    } catch (error) {
      sysError(`Midjourney task request failed for channel ${channel.id}: ${channelRequestError(error, channel.key, url, headers).message}`);
      return null;
    }

    if (response.status !== 200) {
      const error = channelRequestError(new Error(`status code: ${response.status}`), channel.key, url, headers);
      sysError(`Midjourney task request failed for channel ${channel.id}: ${error.message}`);
      return null;
    }

    try {
      const value = unmarshal(response.body.toString('utf8'));
      if (value === null) return [];
      if (!Array.isArray(value)) throw new TypeError('Midjourney task response must be an array');
      return value.map(normalizeTaskResult);
    } catch {
      sysError(`failed to parse Midjourney task response for channel ${channel.id}`);
      return null;
    }
  }

  private async applyTaskResult(task: Midjourney, result: MidjourneyTaskResult): Promise<void> {
    if (BigInt(Date.now()) - task.submit_time > MIDJOURNEY_TASK_TIMEOUT_MS && task.progress !== '100%') {
      result.fail_reason = 'Upstream task timed out (over 1 hour)';
      result.status = 'FAILURE';
    }
    if (!taskNeedsUpdate(task, result)) return;

    const previousStatus = task.status;
    task.code = 1;
    task.progress = result.progress;
    task.prompt_en = result.prompt_en;
    task.state = result.state;
    task.submit_time = result.submit_time;
    task.start_time = result.start_time;
    task.finish_time = result.finish_time;
    task.image_url = result.image_url;
    task.status = result.status;
    task.fail_reason = result.fail_reason;
    if (result.properties !== null) {
      try {
        task.properties = marshal(result.properties);
      } catch {
        task.properties = '';
      }
    }
    if (result.buttons !== null) {
      try {
        task.buttons = marshal(result.buttons, true);
      } catch {
        task.buttons = '';
      }
    }
    task.video_url = result.video_url;
    if (result.video_urls !== null && result.video_urls.length > 0) {
      try {
        task.video_urls = marshal(result.video_urls);
      } catch {
        task.video_urls = '[]';
      }
    } else {
      task.video_urls = '';
    }

    let shouldRefund = false;
    if ((task.progress !== '100%' && result.fail_reason !== '') ||
      (task.progress === '100%' && task.status === 'FAILURE')) {
      task.progress = '100%';
      shouldRefund = task.quota !== 0;
    }

    let won: boolean;
    try {
      const updated = await this.database.main.midjourney.updateMany({
        where: { id: task.id, status: previousStatus },
        data: midjourneyUpdateData(task),
      });
      won = updated.count > 0;
    } catch (error) {
      sysError(`failed to update Midjourney task ${task.mj_id}: ${errorText(error)}`);
      return;
    }
    if (won && shouldRefund) await this.billing.refundMidjourneyQuota(task, 'Composition failed');
  }
}

function taskNeedsUpdate(task: Midjourney, result: MidjourneyTaskResult): boolean {
  if (task.code !== 1) return true;
  if (task.progress !== result.progress) return true;
  if (task.prompt_en !== result.prompt_en) return true;
  if (task.state !== result.state) return true;
  if (task.submit_time !== result.submit_time) return true;
  if (task.start_time !== result.start_time) return true;
  if (task.finish_time !== result.finish_time) return true;
  if (task.image_url !== result.image_url) return true;
  if (task.status !== result.status) return true;
  if (task.fail_reason !== result.fail_reason) return true;
  if (task.progress !== '100%' && result.fail_reason !== '') return true;
  if (task.video_url !== result.video_url) return true;
  if (result.video_urls !== null && result.video_urls.length > 0) {
    let serialized = '';
    try {
      serialized = marshal(result.video_urls);
    } catch {}
    if (task.video_urls !== serialized) return true;
  } else if (task.video_urls !== '') {
    return true;
  }
  return false;
}

function midjourneyUpdateData(task: Midjourney): Prisma.MidjourneyUpdateManyMutationInput {
  return {
    code: task.code,
    user_id: task.user_id,
    action: task.action,
    mj_id: task.mj_id,
    prompt: task.prompt,
    prompt_en: task.prompt_en,
    description: task.description,
    state: task.state,
    submit_time: task.submit_time,
    start_time: task.start_time,
    finish_time: task.finish_time,
    image_url: task.image_url,
    video_url: task.video_url,
    video_urls: task.video_urls,
    status: task.status,
    progress: task.progress,
    fail_reason: task.fail_reason,
    channel_id: task.channel_id,
    quota: task.quota,
    buttons: task.buttons,
    properties: task.properties,
    token_id: task.token_id,
    billing_channel_id: task.billing_channel_id,
  };
}

function normalizeTaskResult(value: unknown): MidjourneyTaskResult {
  const source = jsonObject(value);
  const propertiesValue = source['properties'];
  const properties = propertiesValue === null || propertiesValue === undefined
    ? null
    : normalizeProperties(propertiesValue);
  const buttons = source['buttons'];
  return {
    id: stringField(source, 'id'),
    action: stringField(source, 'action'),
    custom_id: stringField(source, 'customId'),
    bot_type: stringField(source, 'botType'),
    prompt: stringField(source, 'prompt'),
    prompt_en: stringField(source, 'promptEn'),
    description: stringField(source, 'description'),
    state: stringField(source, 'state'),
    submit_time: int64Field(source, 'submitTime'),
    start_time: int64Field(source, 'startTime'),
    finish_time: int64Field(source, 'finishTime'),
    image_url: stringField(source, 'imageUrl'),
    video_url: stringField(source, 'videoUrl'),
    video_urls: normalizeVideoUrls(source['videoUrls']),
    status: stringField(source, 'status'),
    progress: stringField(source, 'progress'),
    fail_reason: stringField(source, 'failReason'),
    buttons: buttons === null || buttons === undefined ? null : buttons,
    mask_base64: stringField(source, 'maskBase64'),
    properties,
  };
}

function normalizeProperties(value: unknown): MidjourneyProperties {
  const source = jsonObject(value);
  return {
    finalPrompt: stringField(source, 'finalPrompt'),
    finalZhPrompt: stringField(source, 'finalZhPrompt'),
  };
}

function normalizeVideoUrls(value: unknown): MidjourneyVideoUrl[] | null {
  if (value === null || value === undefined) return null;
  if (!Array.isArray(value)) throw new TypeError('videoUrls must be an array or null');
  return value.map((item) => ({ url: stringField(jsonObject(item), 'url') }));
}

function jsonObject(value: unknown): Record<string, unknown> {
  if (value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) throw new TypeError('expected a JSON object');
  return value as Record<string, unknown>;
}

function stringField(source: Record<string, unknown>, name: string): string {
  const value = source[name];
  if (value === null || value === undefined) return '';
  if (typeof value !== 'string') throw new TypeError(`${name} must be a string or null`);
  return value;
}

function int64Field(source: Record<string, unknown>, name: string): bigint {
  const value = source[name];
  if (value === null || value === undefined) return 0n;
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new TypeError(`${name} must be a safe integer or null`);
  }
  return BigInt(value);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
