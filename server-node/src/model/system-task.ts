import { randomBytes } from 'node:crypto';

import { Prisma, type SystemTask } from '../../generated/sqlite';
import { marshal, unmarshal } from '../common/json';
import { DatabaseService } from '../db/database';

export const SYSTEM_TASK_CHANNEL_TEST = 'channel_test';
export const SYSTEM_TASK_LOG_CLEANUP = 'log_cleanup';
export const SYSTEM_TASK_CHANNEL_BALANCE = 'channel_balance';
export const SYSTEM_TASK_MODEL_UPDATE = 'model_update';
export const SYSTEM_TASK_MIDJOURNEY_POLL = 'midjourney_poll';
export const SYSTEM_TASK_ASYNC_TASK_POLL = 'async_task_poll';
export const SYSTEM_TASK_CLEANUP = 'system_task_cleanup';
export const SYSTEM_TASK_LOCK_TTL_SECONDS = 60;

export class SystemTaskLockLostError extends Error {
  constructor() {
    super('system task lock lost');
    this.name = 'SystemTaskLockLostError';
  }
}

export interface SystemTaskProgress {
  total: number;
  processed: number;
  progress: number;
}

export function decodeTaskJson(value: string): unknown {
  if (value === '') return null;
  try {
    return unmarshal(value);
  } catch {
    return value;
  }
}

export function systemTaskResponse(task: SystemTask): Record<string, unknown> {
  return {
    id: task.id,
    task_id: task.task_id,
    type: task.type,
    status: task.status,
    ...(task.active_key === null ? {} : { active_key: task.active_key }),
    payload: decodeTaskJson(task.payload),
    state: decodeTaskJson(task.state),
    result: decodeTaskJson(task.result),
    error: task.error,
    locked_by: task.locked_by,
    created_at: Number(task.created_at),
    updated_at: Number(task.updated_at),
  };
}

export class SystemTaskStore {
  constructor(private readonly database: DatabaseService) {}

  async active(type: string): Promise<SystemTask | null> {
    return this.database.main.systemTask.findFirst({
      where: { type, status: { in: ['pending', 'running'] } },
      orderBy: { id: 'desc' },
    });
  }

  async latest(type: string): Promise<SystemTask | null> {
    return this.database.main.systemTask.findFirst({ where: { type }, orderBy: { id: 'desc' } });
  }

  async create(type: string, payload: unknown, state: unknown = null, singleActive = true): Promise<SystemTask> {
    const now = BigInt(Math.floor(Date.now() / 1000));
    return this.database.main.systemTask.create({
      data: {
        task_id: `systask_${randomBytes(24).toString('base64url')}`,
        type,
        status: 'pending',
        active_key: singleActive ? type : null,
        payload: payload === null || payload === undefined ? '' : marshal(payload),
        state: state === null || state === undefined ? '' : marshal(state),
        result: '',
        error: '',
        locked_by: '',
        created_at: now,
        updated_at: now,
      },
    });
  }

  async earliestPending(types: readonly string[]): Promise<Map<string, SystemTask>> {
    if (types.length === 0) return new Map();
    const earliest = await this.database.main.systemTask.groupBy({
      by: ['type'],
      where: { type: { in: [...types] }, status: 'pending' },
      _min: { id: true },
    });
    const ids = earliest.flatMap((row) => row._min.id === null ? [] : [row._min.id]);
    if (ids.length === 0) return new Map();
    const tasks = await this.database.main.systemTask.findMany({ where: { id: { in: ids } } });
    return new Map(tasks.map((task) => [task.type, task]));
  }

  async claim(id: number, type: string, runnerId: string): Promise<SystemTask | null> {
    const task = await this.database.main.systemTask.findFirst({
      where: { id, type, status: 'pending' },
    });
    if (task === null) return null;
    const now = Math.floor(Date.now() / 1000);
    const acquired = await this.acquireLock(type, task.task_id, runnerId, now, now + SYSTEM_TASK_LOCK_TTL_SECONDS);
    if (!acquired.acquired) return null;
    if (acquired.expiredTaskId !== '' && acquired.expiredTaskId !== task.task_id) {
      try {
        await this.markLeaseExpired(acquired.expiredTaskId);
      } catch (error) {
        await this.releaseLock(task.task_id, runnerId);
        throw error;
      }
    }
    let claimed: SystemTask | null;
    try {
      const updated = await this.database.main.systemTask.updateMany({
        where: { id, type, status: 'pending' },
        data: { status: 'running', locked_by: runnerId, updated_at: BigInt(now) },
      });
      if (updated.count === 0) {
        await this.releaseLock(task.task_id, runnerId);
        return null;
      }
      claimed = await this.database.main.systemTask.findUnique({ where: { id } });
      if (claimed === null) throw new Error('claimed system task disappeared');
      return claimed;
    } catch (error) {
      await this.releaseLock(task.task_id, runnerId);
      throw error;
    }
  }

  async renew(taskId: string, runnerId: string): Promise<void> {
    const now = Math.floor(Date.now() / 1000);
    const updated = await this.database.main.systemTaskLock.updateMany({
      where: { task_id: taskId, locked_by: runnerId, locked_until: { gte: BigInt(now) } },
      data: { locked_until: BigInt(now + SYSTEM_TASK_LOCK_TTL_SECONDS), updated_at: BigInt(now) },
    });
    if (updated.count === 0) throw new SystemTaskLockLostError();
  }

  async updateState(taskId: string, runnerId: string, state: unknown): Promise<void> {
    const now = BigInt(Math.floor(Date.now() / 1000));
    const text = state === null || state === undefined ? '' : marshal(state);
    const updated = await this.database.main.$executeRaw(Prisma.sql`
      UPDATE system_tasks
      SET state = ${text}, updated_at = ${now}
      WHERE task_id = ${taskId} AND status = 'running' AND locked_by = ${runnerId}
        AND EXISTS (
          SELECT 1 FROM system_task_locks
          WHERE system_task_locks.task_id = system_tasks.task_id
            AND system_task_locks.locked_by = ${runnerId}
            AND system_task_locks.locked_until >= ${now}
        )
    `);
    if (updated > 0 || await this.holdsLease(taskId, runnerId, now)) return;
    throw new SystemTaskLockLostError();
  }

  async finish(
    taskId: string,
    runnerId: string,
    status: 'succeeded' | 'failed',
    result: unknown,
    error: string,
  ): Promise<void> {
    const now = BigInt(Math.floor(Date.now() / 1000));
    const resultText = result === null || result === undefined ? '' : marshal(result);
    const updated = await this.database.main.$executeRaw(Prisma.sql`
      UPDATE system_tasks
      SET status = ${status}, active_key = NULL, result = ${resultText}, error = ${error}, updated_at = ${now}
      WHERE task_id = ${taskId} AND status = 'running' AND locked_by = ${runnerId}
        AND EXISTS (
          SELECT 1 FROM system_task_locks
          WHERE system_task_locks.task_id = system_tasks.task_id
            AND system_task_locks.locked_by = ${runnerId}
            AND system_task_locks.locked_until >= ${now}
        )
    `);
    if (updated === 0 && !(await this.holdsLease(taskId, runnerId, now))) throw new SystemTaskLockLostError();
    await this.releaseLock(taskId, runnerId);
  }

  async markLeaseExpired(taskId: string): Promise<void> {
    await this.database.main.systemTask.updateMany({
      where: { task_id: taskId, status: 'running' },
      data: {
        status: 'failed',
        active_key: null,
        error: 'task lease expired',
        updated_at: BigInt(Math.floor(Date.now() / 1000)),
      },
    });
  }

  async expireStaleLocks(): Promise<void> {
    const now = BigInt(Math.floor(Date.now() / 1000));
    const locks = await this.database.main.systemTaskLock.findMany({ where: { locked_until: { lt: now } } });
    for (const lock of locks) {
      await this.markLeaseExpired(lock.task_id);
      await this.database.main.systemTaskLock.deleteMany({
        where: {
          type: lock.type,
          task_id: lock.task_id,
          locked_by: lock.locked_by,
          locked_until: { lt: now },
        },
      });
    }
  }

  async releaseLock(taskId: string, runnerId: string): Promise<void> {
    await this.database.main.systemTaskLock.deleteMany({ where: { task_id: taskId, locked_by: runnerId } });
  }

  private async holdsLease(taskId: string, runnerId: string, now: bigint): Promise<boolean> {
    const task = await this.database.main.systemTask.findFirst({
      where: { task_id: taskId, status: 'running', locked_by: runnerId },
      select: { task_id: true },
    });
    if (task === null) return false;
    const lock = await this.database.main.systemTaskLock.findFirst({
      where: { task_id: taskId, locked_by: runnerId, locked_until: { gte: now } },
      select: { type: true },
    });
    return lock !== null;
  }

  private async acquireLock(
    type: string,
    taskId: string,
    runnerId: string,
    now: number,
    lockUntil: number,
  ): Promise<{ acquired: boolean; expiredTaskId: string }> {
    try {
      await this.database.main.systemTaskLock.create({
        data: {
          type,
          task_id: taskId,
          locked_by: runnerId,
          locked_until: BigInt(lockUntil),
          updated_at: BigInt(now),
        },
      });
      return { acquired: true, expiredTaskId: '' };
    } catch (error) {
      if (!(error instanceof Error) || !('code' in error) || error.code !== 'P2002') throw error;
    }
    const existing = await this.database.main.systemTaskLock.findUnique({ where: { type } });
    if (existing === null) return { acquired: false, expiredTaskId: '' };
    if (existing.locked_until >= BigInt(now)) return { acquired: false, expiredTaskId: '' };
    const updated = await this.database.main.systemTaskLock.updateMany({
      where: { type, locked_until: { lt: BigInt(now) } },
      data: {
        task_id: taskId,
        locked_by: runnerId,
        locked_until: BigInt(lockUntil),
        updated_at: BigInt(now),
      },
    });
    return updated.count === 0
      ? { acquired: false, expiredTaskId: '' }
      : { acquired: true, expiredTaskId: existing.task_id };
  }
}
