import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { randomBytes } from 'node:crypto';

import { Prisma, type SystemTask } from '../../generated/sqlite';
import { loadEnv } from '../config/env';
import { unmarshal } from '../common/json';
import { sysError, sysLog } from '../common/sys-log';
import { DatabaseService } from '../db/database';
import {
  SYSTEM_TASK_CHANNEL_BALANCE,
  SYSTEM_TASK_CHANNEL_TEST,
  SYSTEM_TASK_CLEANUP,
  SYSTEM_TASK_LOG_CLEANUP,
  SYSTEM_TASK_MODEL_UPDATE,
  SYSTEM_TASK_MIDJOURNEY_POLL,
  SYSTEM_TASK_ASYNC_TASK_POLL,
  SYSTEM_TASK_LOCK_TTL_SECONDS,
  SystemTaskLockLostError,
  SystemTaskStore,
  type SystemTaskProgress,
} from '../model/system-task';
import { getMonitorSetting } from '../setting/operation-setting/monitor-setting';
import { getSystemTaskSetting } from '../setting/operation-setting/system-task-setting';
import { ChannelBalanceService, ChannelBalanceUpdateError } from './channel-balance';
import { ChannelTestService } from './channel-test';
import { ChannelUpstreamUpdateService } from './channel-upstream-update';
import { AsyncTaskPollingService } from './async-task-polling';
import { MidjourneyPollService } from './midjourney-poll';

export interface EnqueuedSystemTask {
  task: SystemTask;
  created: boolean;
}

export interface SystemTaskFilter {
  scope: '' | 'active' | 'history';
  type: string;
  status: '' | 'pending' | 'running' | 'succeeded' | 'failed';
}

export interface LogCleanupPayload {
  target_timestamp: number;
  batch_size: number;
}

export interface LogCleanupState {
  total: number;
  processed: number;
  progress: number;
  remaining: number;
}

export interface LogCleanupResult {
  deleted_count: number;
}

class SystemTaskCleanupError extends Error {
  constructor(readonly deletedCount: number, cause: unknown) {
    super(errorMessage(cause), { cause });
    this.name = 'SystemTaskCleanupError';
  }
}

interface RunningTask {
  controller: AbortController;
  heartbeat: NodeJS.Timeout;
  lastProgressWriteAt: number;
  lastProgress: number;
  progressWrite: Promise<void>;
}

@Injectable()
export class SystemTaskService implements OnModuleInit, OnModuleDestroy {
  private readonly store: SystemTaskStore;
  private readonly runnerId: string;
  private readonly env = loadEnv();
  private readonly runningTasks = new Map<string, RunningTask>();
  private running = false;
  private destroyed = false;
  private wakePending = false;
  private lastSchedulerAt = 0;
  private lastStaleCleanupAt = 0;
  private wakeResolvers: Array<() => void> = [];

  constructor(
    private readonly database: DatabaseService,
    private readonly channelTest: ChannelTestService,
    private readonly channelBalance: ChannelBalanceService,
    private readonly channelUpstreamUpdate: ChannelUpstreamUpdateService,
    private readonly midjourneyPoll: MidjourneyPollService,
    private readonly asyncTaskPoll: AsyncTaskPollingService,
  ) {
    this.store = new SystemTaskStore(this.database);
    this.runnerId = `${this.env.server.nodeName}-${randomBytes(4).toString('hex')}`;
  }

  onModuleInit(): void {
    if (!this.env.server.isMasterNode || this.destroyed) return;
    sysLog(`system task runner started: runner=${this.runnerId}`);
    void this.runForever();
  }

  onModuleDestroy(): void {
    this.destroyed = true;
    for (const task of this.runningTasks.values()) {
      task.controller.abort();
      clearInterval(task.heartbeat);
    }
    for (const resolve of this.wakeResolvers) resolve();
    this.wakeResolvers = [];
  }

  async current(type: string): Promise<SystemTask | null> {
    return this.store.active(type);
  }

  async get(taskId: string): Promise<SystemTask | null> {
    return this.database.main.systemTask.findUnique({ where: { task_id: taskId } });
  }

  async list(filter: SystemTaskFilter, offset: number, limit: number): Promise<{ tasks: SystemTask[]; total: number }> {
    const where = taskFilter(filter);
    const total = await this.database.main.systemTask.count({ where });
    const tasks = await this.database.main.systemTask.findMany({
      where,
      orderBy: { id: 'desc' },
      skip: Math.max(0, offset),
      take: Math.min(limit > 0 ? limit : 20, 100),
    });
    return { tasks, total };
  }

  async deleteHistory(filter: SystemTaskFilter): Promise<number> {
    const latest = await this.database.main.systemTask.groupBy({
      by: ['type'],
      _max: { id: true },
    });
    const latestIds = latest.flatMap((row) => row._max.id === null ? [] : [row._max.id]);
    if (latestIds.length === 0) return 0;
    const newestId = Math.max(...latestIds);
    const result = await this.database.main.systemTask.deleteMany({
      where: {
        ...taskFilter({ ...filter, scope: 'history' }),
        id: { lt: newestId, notIn: latestIds },
      },
    });
    return result.count;
  }

  async enqueueChannelTest(): Promise<EnqueuedSystemTask> {
    const active = await this.store.active(SYSTEM_TASK_CHANNEL_TEST);
    if (active !== null) return { task: active, created: false };
    try {
      const task = await this.store.create(SYSTEM_TASK_CHANNEL_TEST, {
        mode: 'scheduled_all',
        notify: true,
      });
      this.wake();
      return { task, created: true };
    } catch (error) {
      const active = await this.store.active(SYSTEM_TASK_CHANNEL_TEST);
      if (active !== null) return { task: active, created: false };
      throw error;
    }
  }

  async enqueueChannelBalance(): Promise<EnqueuedSystemTask> {
    const active = await this.store.active(SYSTEM_TASK_CHANNEL_BALANCE);
    if (active !== null) return { task: active, created: false };
    try {
      const task = await this.store.create(SYSTEM_TASK_CHANNEL_BALANCE, null, { total: 0, processed: 0, progress: 0 });
      this.wake();
      return { task, created: true };
    } catch (error) {
      const active = await this.store.active(SYSTEM_TASK_CHANNEL_BALANCE);
      if (active !== null) return { task: active, created: false };
      throw error;
    }
  }

  async enqueueModelUpdate(): Promise<EnqueuedSystemTask> {
    const active = await this.store.active(SYSTEM_TASK_MODEL_UPDATE);
    if (active !== null) return { task: active, created: false };
    try {
      const task = await this.store.create(SYSTEM_TASK_MODEL_UPDATE, { manual: true }, { total: 0, processed: 0, progress: 0 });
      this.wake();
      return { task, created: true };
    } catch (error) {
      const active = await this.store.active(SYSTEM_TASK_MODEL_UPDATE);
      if (active !== null) return { task: active, created: false };
      throw error;
    }
  }

  async startLogCleanup(targetTimestamp: number): Promise<SystemTask> {
    if (!Number.isSafeInteger(targetTimestamp) || targetTimestamp <= 0) {
      throw new Error('target timestamp is required');
    }
    const active = await this.store.active(SYSTEM_TASK_LOG_CLEANUP);
    if (active !== null) return active;
    try {
      const task = await this.store.create(SYSTEM_TASK_LOG_CLEANUP, {
        target_timestamp: targetTimestamp,
        batch_size: 100,
      }, { total: 0, processed: 0, progress: 0, remaining: 0 });
      this.wake();
      return task;
    } catch (error) {
      const active = await this.store.active(SYSTEM_TASK_LOG_CLEANUP);
      if (active !== null) return active;
      throw error;
    }
  }

  wake(): void {
    this.wakePending = true;
    for (const resolve of this.wakeResolvers.splice(0)) resolve();
  }

  private waitForWork(): Promise<void> {
    return new Promise((resolve) => {
      const timeout = setTimeout(() => {
        const index = this.wakeResolvers.indexOf(resolve);
        if (index >= 0) this.wakeResolvers.splice(index, 1);
        resolve();
      }, 15_000);
      this.wakeResolvers.push(() => {
        clearTimeout(timeout);
        resolve();
      });
    });
  }

  private async runForever(): Promise<void> {
    while (!this.destroyed) {
      this.wakePending = false;
      await this.runPass();
      if (!this.destroyed && !this.wakePending) await this.waitForWork();
    }
  }

  private async runPass(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const now = Math.floor(Date.now() / 1000);
      if (now - this.lastStaleCleanupAt >= 30) {
        this.lastStaleCleanupAt = now;
        await this.store.expireStaleLocks();
      }
      if (now - this.lastSchedulerAt >= 15) {
        this.lastSchedulerAt = now;
        await this.schedule();
      }
      const pending = await this.store.earliestPending([
        SYSTEM_TASK_CHANNEL_TEST,
        SYSTEM_TASK_CHANNEL_BALANCE,
        SYSTEM_TASK_LOG_CLEANUP,
        SYSTEM_TASK_MODEL_UPDATE,
        SYSTEM_TASK_MIDJOURNEY_POLL,
        SYSTEM_TASK_ASYNC_TASK_POLL,
        SYSTEM_TASK_CLEANUP,
      ]);
      for (const task of pending.values()) {
        let claimed: SystemTask | null;
        try {
          claimed = await this.store.claim(task.id, task.type, this.runnerId);
        } catch (error) {
          sysError(`system task claim failed: ${error instanceof Error ? error.message : String(error)}`);
          continue;
        }
        if (claimed !== null) void this.execute(claimed);
      }
    } catch (error) {
      sysError(`system task runner pass failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      this.running = false;
    }
  }

  private async schedule(): Promise<void> {
    const now = Math.floor(Date.now() / 1000);
    const settings = getMonitorSetting();
    if (this.env.tasks.updateTask) {
      if (await this.midjourneyPoll.hasUnfinishedTasks()) {
        await this.createScheduledTask(SYSTEM_TASK_MIDJOURNEY_POLL, null);
      }
      const unfinished = await this.database.main.task.findFirst({
        where: { status: { notIn: ['SUCCESS', 'FAILURE'] } },
        select: { id: true },
      });
      if (unfinished !== null) await this.createScheduledTask(SYSTEM_TASK_ASYNC_TASK_POLL, null);
    }
    const cleanupLatest = await this.store.latest(SYSTEM_TASK_CLEANUP);
    if (cleanupLatest === null || (cleanupLatest.status !== 'pending' && cleanupLatest.status !== 'running' &&
      now - Number(cleanupLatest.updated_at) >= 24 * 60 * 60)) {
      await this.createScheduledTask(SYSTEM_TASK_CLEANUP, null);
    }
    if (settings.autoTestChannelEnabled) {
      const latest = await this.store.latest(SYSTEM_TASK_CHANNEL_TEST);
      const interval = settings.autoTestChannelMinutes > 0 ? settings.autoTestChannelMinutes : 10;
      if (latest === null || (latest.status !== 'pending' && latest.status !== 'running' &&
        now - Number(latest.updated_at) >= interval * 60)) {
        await this.createScheduledTask(SYSTEM_TASK_CHANNEL_TEST, null);
      }
    }
    if (this.env.tasks.channelUpstreamModelUpdateTaskEnabled) {
      const latest = await this.store.latest(SYSTEM_TASK_MODEL_UPDATE);
      const interval = this.env.tasks.channelUpstreamModelUpdateTaskIntervalMinutes >= 1
        ? this.env.tasks.channelUpstreamModelUpdateTaskIntervalMinutes
        : 30;
      if (latest === null || (latest.status !== 'pending' && latest.status !== 'running' &&
        now - Number(latest.updated_at) >= interval * 60)) {
        await this.createScheduledTask(SYSTEM_TASK_MODEL_UPDATE, null, { total: 0, processed: 0, progress: 0 });
      }
    }
    const balanceFrequency = envInteger(process.env['CHANNEL_UPDATE_FREQUENCY']);
    if (balanceFrequency > 0) {
      const latest = await this.store.latest(SYSTEM_TASK_CHANNEL_BALANCE);
      if (latest === null || (latest.status !== 'pending' && latest.status !== 'running' &&
        now - Number(latest.updated_at) >= balanceFrequency * 60)) {
        await this.createScheduledTask(SYSTEM_TASK_CHANNEL_BALANCE, null, { total: 0, processed: 0, progress: 0 });
      }
    }
  }

  private async createScheduledTask(type: string, payload: unknown, state: unknown = null): Promise<void> {
    try {
      await this.store.create(type, payload, state);
    } catch (error) {
      if (await this.store.active(type) === null) {
        sysError(`system task scheduler create failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  private async execute(task: SystemTask): Promise<void> {
    const controller = new AbortController();
    const heartbeat = setInterval(() => {
      void this.store.renew(task.task_id, this.runnerId).catch((error: unknown) => {
        if (error instanceof SystemTaskLockLostError) controller.abort();
        else sysError(`system task heartbeat failed: ${error instanceof Error ? error.message : String(error)}`);
      });
    }, (SYSTEM_TASK_LOCK_TTL_SECONDS / 3) * 1000);
    const running: RunningTask = {
      controller,
      heartbeat,
      lastProgressWriteAt: 0,
      lastProgress: -1,
      progressWrite: Promise.resolve(),
    };
    this.runningTasks.set(task.task_id, running);
    let result: unknown = null;
    try {
      if (task.type === SYSTEM_TASK_CHANNEL_TEST) {
        const payload = task.payload === '' ? {} : unmarshal(task.payload);
        if (payload !== null && (typeof payload !== 'object' || Array.isArray(payload))) {
          throw new Error('invalid channel test payload');
        }
        const mode = typeof (payload as Record<string, unknown> | null)?.mode === 'string'
          ? (payload as Record<string, unknown>).mode as string
          : '';
        result = await this.channelTest.runAutomatic(controller.signal, mode, (processed, total) =>
          this.reportProgress(task, running, processed, total));
      } else if (task.type === SYSTEM_TASK_CHANNEL_BALANCE) {
        result = await this.channelBalance.updateAll(controller.signal, (processed, total) =>
          this.reportProgress(task, running, processed, total));
      } else if (task.type === SYSTEM_TASK_MODEL_UPDATE) {
        const payload = task.payload === '' ? {} : unmarshal(task.payload);
        if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
          throw new Error('invalid model update payload');
        }
        const manual = (payload as Record<string, unknown>)['manual'] === true;
        result = await this.channelUpstreamUpdate.run(manual, !manual, controller.signal, (processed, total) =>
          this.reportProgress(task, running, processed, total));
      } else if (task.type === SYSTEM_TASK_MIDJOURNEY_POLL) {
        result = await this.midjourneyPoll.runOnce(controller.signal, (processed, total) =>
          this.reportProgress(task, running, processed, total));
      } else if (task.type === SYSTEM_TASK_ASYNC_TASK_POLL) {
        result = await this.asyncTaskPoll.runOnce(controller.signal, (processed, total) =>
          this.reportProgress(task, running, processed, total));
      } else if (task.type === SYSTEM_TASK_LOG_CLEANUP) {
        result = await this.runLogCleanupTask(controller.signal, task);
      } else if (task.type === SYSTEM_TASK_CLEANUP) {
        result = await this.runSystemTaskCleanup(controller.signal);
      } else {
        throw new Error(`unsupported system task type: ${task.type}`);
      }
      await this.store.finish(task.task_id, this.runnerId, 'succeeded', result, '');
    } catch (error) {
      if (error instanceof ChannelBalanceUpdateError) result = error.summary;
      else if (error instanceof SystemTaskCleanupError) result = { deleted_count: error.deletedCount };
      sysError(`system task ${task.task_id} failed: ${error instanceof Error ? error.message : String(error)}`);
      try {
        await this.store.finish(
          task.task_id,
          this.runnerId,
          'failed',
          result,
          error instanceof Error ? error.message : String(error),
        );
      } catch (finishError) {
        if (!(finishError instanceof SystemTaskLockLostError)) {
          sysError(`system task failed to save failure state: ${finishError instanceof Error ? finishError.message : String(finishError)}`);
        }
      }
    } finally {
      clearInterval(heartbeat);
      this.runningTasks.delete(task.task_id);
      this.wake();
    }
  }

  private async runSystemTaskCleanup(signal: AbortSignal): Promise<LogCleanupResult> {
    const latest = await this.database.main.systemTask.groupBy({ by: ['type'], _max: { id: true } });
    const latestIds = latest.flatMap((row) => row._max.id === null ? [] : [row._max.id]);
    if (latestIds.length === 0) return { deleted_count: 0 };
    const newestId = Math.max(...latestIds);
    const cutoff = BigInt(Math.floor(Date.now() / 1000) - Math.max(1, getSystemTaskSetting().retentionDays) * 86_400);
    let deleted = 0;
    try {
      while (true) {
        signal.throwIfAborted();
        const rows = await this.database.main.systemTask.findMany({
          where: {
            status: { in: ['succeeded', 'failed'] },
            updated_at: { lt: cutoff },
            id: { lt: newestId, notIn: latestIds },
          },
          orderBy: { id: 'asc' },
          take: 500,
          select: { id: true },
        });
        if (rows.length === 0) break;
        const result = await this.database.main.systemTask.deleteMany({ where: { id: { in: rows.map((row) => row.id) } } });
        deleted += result.count;
        if (rows.length < 500) break;
      }
      return { deleted_count: deleted };
    } catch (error) {
      throw new SystemTaskCleanupError(deleted, error);
    }
  }

  private async runLogCleanupTask(signal: AbortSignal, task: SystemTask): Promise<LogCleanupResult> {
    const payload = decodeLogCleanupPayload(task.payload);
    if (payload.target_timestamp <= 0) throw new Error('target timestamp is required');
    if (payload.batch_size <= 0) payload.batch_size = 100;
    const state = decodeLogCleanupState(task.state);

    while (true) {
      signal.throwIfAborted();
      const remaining = await this.countOldLogs(payload.target_timestamp, signal);
      syncLogCleanupState(state, remaining);
      await this.store.updateState(task.task_id, this.runnerId, state);
      if (state.remaining === 0) break;

      let progressed = false;
      while (state.remaining > 0) {
        signal.throwIfAborted();
        const deleted = await this.deleteOldLogBatch(payload.target_timestamp, payload.batch_size, signal);
        if (deleted === 0) break;
        progressed = true;
        state.processed += deleted;
        state.total = Math.max(state.total, state.processed);
        state.remaining = Math.max(0, state.remaining - deleted);
        state.progress = logCleanupProgress(state.processed, state.total);
        await this.store.updateState(task.task_id, this.runnerId, state);
      }
      if (!progressed) throw new Error('no log rows were deleted');
    }

    state.remaining = 0;
    state.progress = 100;
    state.total = Math.max(state.total, state.processed);
    await this.store.updateState(task.task_id, this.runnerId, state);
    return { deleted_count: state.processed };
  }

  private async countOldLogs(targetTimestamp: number, signal: AbortSignal): Promise<number> {
    signal.throwIfAborted();
    if (this.database.clickHouseLog !== null) {
      const result = await this.database.clickHouseLog.query({
        query: 'SELECT count() AS total FROM logs WHERE created_at < {target:Int64}',
        query_params: { target: String(targetTimestamp) },
        format: 'JSONEachRow',
        abort_signal: signal,
      });
      const [row] = await result.json<{ total: string | number }>();
      return checkedLogCount(row?.total ?? 0);
    }
    if (this.database.log === null) throw new Error('log database is unavailable');
    return this.database.log.log.count({ where: { created_at: { lt: BigInt(targetTimestamp) } } });
  }

  private async deleteOldLogBatch(targetTimestamp: number, limit: number, signal: AbortSignal): Promise<number> {
    signal.throwIfAborted();
    if (this.database.clickHouseLog !== null) {
      const total = await this.countOldLogs(targetTimestamp, signal);
      if (total === 0) return 0;
      await this.database.clickHouseLog.command({
        query: 'ALTER TABLE logs DELETE WHERE created_at < {target:Int64} SETTINGS mutations_sync = 1',
        query_params: { target: String(targetTimestamp) },
        abort_signal: signal,
      });
      return total;
    }
    if (this.database.log === null) throw new Error('log database is unavailable');
    return this.database.log.$executeRaw(Prisma.sql`
      DELETE FROM logs
      WHERE id IN (
        SELECT id FROM (
          SELECT id FROM logs WHERE created_at < ${BigInt(targetTimestamp)} LIMIT ${limit}
        ) AS old_logs
      )
    `);
  }

  private async reportProgress(
    task: SystemTask,
    running: RunningTask,
    processed: number,
    total: number,
  ): Promise<void> {
    const progress = total <= 0 ? 100 : Math.min(100, Math.max(0, Math.floor(processed * 100 / total)));
    const now = Date.now();
    if (progress < 100) {
      if (progress === running.lastProgress) return;
      if (running.lastProgressWriteAt > 0 && now - running.lastProgressWriteAt < 2000) return;
    }
    running.lastProgress = progress;
    running.lastProgressWriteAt = now;
    const state: SystemTaskProgress = { total, processed, progress };
    running.progressWrite = running.progressWrite.then(async () => {
      try {
        await this.store.updateState(task.task_id, this.runnerId, state);
      } catch (error) {
        if (error instanceof SystemTaskLockLostError) running.controller.abort();
        else sysError(`system task progress update failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    });
    await running.progressWrite;
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function decodeLogCleanupPayload(text: string): LogCleanupPayload {
  const value = text === '' ? {} : unmarshal(text);
  if (value === null) return { target_timestamp: 0, batch_size: 0 };
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid log cleanup payload');
  const record = value as Record<string, unknown>;
  return {
    target_timestamp: taskInteger(record['target_timestamp']),
    batch_size: taskInteger(record['batch_size']),
  };
}

function decodeLogCleanupState(text: string): LogCleanupState {
  const value = text === '' ? {} : unmarshal(text);
  if (value === null) return { total: 0, processed: 0, progress: 0, remaining: 0 };
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid log cleanup state');
  const record = value as Record<string, unknown>;
  return {
    total: taskInteger(record['total']),
    processed: taskInteger(record['processed']),
    progress: taskInteger(record['progress']),
    remaining: taskInteger(record['remaining']),
  };
}

function envInteger(value: string | undefined): number {
  if (value === undefined || !/^[+-]?\d+$/.test(value)) return 0;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : 0;
}

function taskInteger(value: unknown): number {
  if (value === undefined || value === null) return 0;
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new Error('invalid integer in system task JSON');
  }
  return value;
}

function syncLogCleanupState(state: LogCleanupState, remaining: number): void {
  if (state.total <= 0) {
    state.total = remaining;
    state.processed = 0;
  } else {
    state.processed = Math.max(state.processed, state.total - remaining);
  }
  state.processed = Math.max(0, state.processed);
  state.remaining = remaining;
  state.progress = logCleanupProgress(state.processed, state.total);
}

function logCleanupProgress(processed: number, total: number): number {
  if (total <= 0) return 100;
  if (processed <= 0) return 0;
  if (processed >= total) return 100;
  return Math.floor(processed * 100 / total);
}

function checkedLogCount(value: string | number): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error('invalid log count');
  return parsed;
}

function taskFilter(filter: SystemTaskFilter): Prisma.SystemTaskWhereInput {
  const scopeStatus: Prisma.SystemTaskWhereInput['status'] = filter.scope === 'active'
    ? { in: ['pending', 'running'] }
    : filter.scope === 'history'
      ? { in: ['succeeded', 'failed'] }
      : undefined;
  return {
    ...(scopeStatus === undefined ? {} : { status: scopeStatus }),
    ...(filter.status === '' ? {} : { AND: [{ status: filter.status }] }),
    ...(filter.type === '' ? {} : { type: filter.type }),
  };
}
