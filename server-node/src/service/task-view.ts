import type { Task } from '../../generated/sqlite';
import { taskPrivateData } from '../model/task';

export function taskResultRetrievable(task: Task): boolean {
  return taskPrivateData(task.private_data).result_discarded !== true;
}

export function buildTaskView(task: Task): Record<string, unknown> {
  const privateData = taskPrivateData(task.private_data);
  const upstreamId = privateData.upstream_task_id || task.task_id;
  const data = redactPrivateTaskId(task.data, upstreamId, task.task_id);
  return {
    task_id: task.task_id,
    platform: task.platform,
    status: task.status,
    progress: task.progress,
    fail_reason: task.fail_reason,
    created_at: Number(task.created_at === 0n ? task.submit_time : task.created_at),
    updated_at: Number(task.updated_at),
    ...(task.finish_time === 0n ? {} : { finished_at: Number(task.finish_time) }),
    data,
  };
}

export function taskLegacyPlatforms(pluginKey: string, channelTypes: readonly number[]): string[] {
  const platforms = new Set<string>([pluginKey]);
  if (pluginKey === 'sunoapi') platforms.add('suno');
  for (const type of channelTypes) {
    if (type > 0 && type !== 61) platforms.add(String(type));
  }
  return [...platforms];
}

function redactPrivateTaskId(value: unknown, upstreamId: string, publicId: string): unknown {
  if (upstreamId === '' || upstreamId === publicId) return value;
  if (Array.isArray(value)) return value.map((entry) => redactPrivateTaskId(entry, upstreamId, publicId));
  if (value === null || typeof value !== 'object') return value;
  const result: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    result[key] = ['id', 'task_id', 'taskId'].includes(key) && item === upstreamId
      ? publicId
      : redactPrivateTaskId(item, upstreamId, publicId);
  }
  return result;
}

