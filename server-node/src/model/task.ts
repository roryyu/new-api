import { randomBytes } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { Prisma, type Task } from '../../generated/sqlite';
import { ROLE_ADMIN_USER, ROLE_ROOT_USER } from '../common/constants';
import type { BillingSnapshot } from '../billingexpr/types';
import { marshal, unmarshal } from '../common/json';
import { DatabaseService } from '../db/database';

export const TASK_REFUND_LEGACY_CUTOFF = 1771718400n;

export const TaskStatus = {
  NotStart: 'NOT_START',
  Submitted: 'SUBMITTED',
  Queued: 'QUEUED',
  InProgress: 'IN_PROGRESS',
  Success: 'SUCCESS',
  Failure: 'FAILURE',
  Unknown: 'UNKNOWN',
} as const;

export type TaskStatus = (typeof TaskStatus)[keyof typeof TaskStatus];

export interface TaskBillingContext {
  model_price?: number;
  group_ratio?: number;
  model_ratio?: number;
  other_ratios?: Record<string, number>;
  origin_model_name?: string;
  per_call_billing?: boolean;
  tiered_snapshot?: BillingSnapshot | null;
  [field: string]: unknown;
}

export interface TaskRequestPlugins {
  instances?: string[];
  format?: string;
  channel_type?: number;
  attempt?: number;
  username?: string;
  token_name?: string;
  started_at?: number;
  request?: Prisma.InputJsonValue;
  media?: Prisma.InputJsonValue[];
  record?: Prisma.InputJsonValue[];
  [field: string]: unknown;
}

export interface TaskExecutionSnapshot {
  request_id?: string;
  request_path?: string;
  task_plugin?: Record<string, unknown> | null;
  [field: string]: unknown;
}

export interface TaskPrivateData {
  key?: string;
  upstream_task_id?: string;
  result_url?: string;
  execution?: TaskExecutionSnapshot | null;
  billing_source?: string;
  subscription_id?: number;
  token_id?: number;
  token_unlimited_quota?: boolean;
  token_consumed_quota?: number;
  node_name?: string;
  billing_context?: TaskBillingContext | null;
  responses_background?: boolean;
  plugin_state?: Prisma.InputJsonValue;
  poll_failures?: number;
  result_discarded?: boolean;
  credential_account?: string;
  request_plugins?: TaskRequestPlugins | null;
  settlement_state?: 'pending';
  settlement_quota?: number;
  settlement_reason?: string;
  settlement_usage?: Record<string, unknown>;
  settlement_clamps?: Array<Record<string, unknown>>;
  admin_info?: Record<string, unknown>;
  root_info?: Record<string, unknown>;
  [field: string]: unknown;
}

export interface TaskSnapshot {
  status: string;
  progress: string;
  startTime: bigint;
  finishTime: bigint;
  failReason: string;
  resultURL: string;
  data: Prisma.JsonValue | null;
  pluginState: Prisma.InputJsonValue | undefined;
  pollFailures: number;
}

export type TaskChanges = Omit<Prisma.TaskUncheckedUpdateManyInput, 'id'>;
export type TaskListRecord = Omit<Task, 'channel_id' | 'data'> & Partial<Pick<Task, 'channel_id' | 'data'>> & { username?: string };

export interface TaskDto {
  id: number;
  created_at: number;
  updated_at: number;
  task_id: string;
  platform: string;
  user_id: number;
  group: string;
  channel_id?: number;
  quota: number;
  action: string;
  status: string;
  fail_reason: string;
  result_url: string;
  legacy_video_available: boolean;
  result_discarded: boolean;
  submit_time: number;
  start_time: number;
  finish_time: number;
  progress: string;
  properties: Prisma.JsonValue;
  username?: string;
  data?: Prisma.JsonValue;
  admin_info?: Record<string, unknown>;
  root_info?: Record<string, unknown>;
}

export function taskDto(task: TaskListRecord, role: number, includeUsername = false): TaskDto {
  const privateData = taskPrivateData(task.private_data);
  const legacyUrl = task.status === TaskStatus.Success && typeof task.fail_reason === 'string' && /^(?:https?:\/\/|data:)/i.test(task.fail_reason.trim());
  const execution = privateData.execution;
  const plugin = execution?.task_plugin;
  const adminInfo: Record<string, unknown> = {};
  const rootInfo: Record<string, unknown> = {};
  if (typeof execution?.request_id === 'string' && execution.request_id !== '') adminInfo['request_id'] = execution.request_id;
  if (typeof execution?.request_path === 'string' && execution.request_path !== '') adminInfo['request_path'] = execution.request_path;
  if (plugin !== null && typeof plugin === 'object') {
    const metadata = plugin as Record<string, unknown>;
    const info: Record<string, unknown> = {};
    for (const key of ['key', 'name', 'version']) if (metadata[key] !== undefined && metadata[key] !== null) info[key] = metadata[key];
    if (metadata['author'] !== null && typeof metadata['author'] === 'object') {
      const author = metadata['author'] as Record<string, unknown>;
      info['author'] = { name: author['name'], ...(author['url'] !== undefined ? { url: author['url'] } : {}) };
    }
    adminInfo['task_plugin'] = info;
  }
  if (privateData.upstream_task_id !== undefined) rootInfo['upstream_task_id'] = privateData.upstream_task_id;
  if (privateData.node_name !== undefined) rootInfo['node_name'] = privateData.node_name;
  if (plugin !== null && typeof plugin === 'object') {
    const metadata = plugin as Record<string, unknown>;
    const info: Record<string, unknown> = {};
    for (const key of ['key', 'version', 'api_version', 'generation']) if (metadata[key] !== undefined && metadata[key] !== null) info[key] = metadata[key];
    rootInfo['task_plugin'] = info;
  }
  return {
    id: task.id,
    created_at: Number(task.created_at),
    updated_at: Number(task.updated_at),
    task_id: task.task_id,
    platform: task.platform,
    user_id: task.user_id,
    group: task.group,
    ...(task.channel_id !== undefined ? { channel_id: task.channel_id } : {}),
    quota: task.quota,
    action: task.action,
    status: task.status,
    fail_reason: legacyUrl ? '' : task.fail_reason,
    result_url: task.status === TaskStatus.Success ? '' : privateData.result_url || (legacyUrl ? task.fail_reason : ''),
    legacy_video_available: legacyVideoAvailable(task),
    result_discarded: privateData.result_discarded === true,
    submit_time: Number(task.submit_time),
    start_time: Number(task.start_time),
    finish_time: Number(task.finish_time),
    progress: task.progress,
    properties: task.properties,
    ...(includeUsername ? { username: task.username ?? '' } : {}),
    ...(task.data !== undefined && task.data !== null ? { data: task.data } : {}),
    ...(role >= ROLE_ADMIN_USER && Object.keys(adminInfo).length > 0 ? { admin_info: adminInfo } : {}),
    ...(role >= ROLE_ROOT_USER && Object.keys(rootInfo).length > 0 ? { root_info: rootInfo } : {}),
  };
}

export function legacyVideoAvailable(task: TaskListRecord): boolean {
  const privateData = taskPrivateData(task.private_data);
  const aliases: Record<string, string> = {
    generate: 'image_to_video', textGenerate: 'text_to_video', firstTailGenerate: 'first_tail_to_video',
    referenceGenerate: 'reference_to_video', remixGenerate: 'remix',
  };
  const action = aliases[task.action] ?? task.action;
  return task.status === TaskStatus.Success && task.platform !== 'suno' &&
    privateData.execution?.task_plugin === undefined &&
    ['image_to_video', 'text_to_video', 'first_tail_to_video', 'reference_to_video', 'remix'].includes(action) &&
    (privateData.result_url !== undefined && privateData.result_url !== '' || /^(?:https?:\/\/|data:)/i.test(task.fail_reason));
}

const LEGACY_TASK_ACTION_ALIASES: Record<string, string> = {
  generate: 'image_to_video', textGenerate: 'text_to_video', firstTailGenerate: 'first_tail_to_video',
  referenceGenerate: 'reference_to_video', remixGenerate: 'remix',
};

export function normalizeTaskAction(action: string): string {
  return LEGACY_TASK_ACTION_ALIASES[action] ?? action;
}

/**
 * relay/relay_task.go `TaskModel2Dto` — the plain wire DTO served by the
 * legacy `/v1/video/generations/:task_id` fetch, without the dashboard's admin
 * gating or fail-reason rewriting.
 */
export function relayTaskDto(task: Task): Record<string, unknown> {
  const privateData = taskPrivateData(task.private_data);
  const resultUrl = privateData.result_url !== undefined && privateData.result_url !== '' ? privateData.result_url : task.fail_reason;
  return {
    id: task.id,
    created_at: Number(task.created_at),
    updated_at: Number(task.updated_at),
    task_id: task.task_id,
    platform: task.platform,
    user_id: task.user_id,
    group: task.group,
    channel_id: task.channel_id,
    quota: task.quota,
    action: normalizeTaskAction(task.action),
    status: task.status,
    fail_reason: task.fail_reason,
    ...(resultUrl === '' ? {} : { result_url: resultUrl }),
    submit_time: Number(task.submit_time),
    start_time: Number(task.start_time),
    finish_time: Number(task.finish_time),
    progress: task.progress,
    properties: task.properties === undefined ? null : task.properties,
    data: task.data === undefined ? null : task.data,
  };
}

export function toOpenAIVideo(task: Task): Record<string, unknown> {
  const properties = task.properties !== null && typeof task.properties === 'object' && !Array.isArray(task.properties)
    ? task.properties as Record<string, unknown>
    : {};
  const model = typeof properties['origin_model_name'] === 'string' ? properties['origin_model_name']
    : typeof properties['model'] === 'string' ? properties['model'] : '';
  const status = task.status === TaskStatus.NotStart || task.status === TaskStatus.Queued || task.status === TaskStatus.Submitted
    ? 'queued'
    : task.status === TaskStatus.InProgress ? 'in_progress'
      : task.status === TaskStatus.Success ? 'completed'
        : task.status === TaskStatus.Failure ? 'failed' : 'unknown';
  const result: Record<string, unknown> = {
    id: task.task_id,
    object: 'video',
    status,
    model,
    progress: Number.parseInt(task.progress.replace(/%$/, ''), 10) || 0,
    created_at: Number(task.created_at === 0n ? task.submit_time : task.created_at),
  };
  if (task.status === TaskStatus.Success) {
    result['completed_at'] = Number(task.finish_time === 0n ? task.updated_at : task.finish_time);
  }
  return result;
}

export function taskPrivateData(value: unknown): TaskPrivateData {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return {};
  const record = value as Record<string, unknown>;
  const result: TaskPrivateData = { ...record };
  result.key = optionalString(record['key']);
  result.upstream_task_id = optionalString(record['upstream_task_id']);
  result.result_url = optionalString(record['result_url']);
  result.billing_source = optionalString(record['billing_source']);
  result.node_name = optionalString(record['node_name']);
  result.credential_account = optionalString(record['credential_account']);
  result.subscription_id = optionalInteger(record['subscription_id']);
  result.token_id = optionalInteger(record['token_id']);
  result.token_unlimited_quota = record['token_unlimited_quota'] === true || undefined;
  result.token_consumed_quota = optionalNonnegativeInteger(record['token_consumed_quota']);
  result.poll_failures = optionalInteger(record['poll_failures']);
  if (record['settlement_state'] === 'pending') result.settlement_state = 'pending';
  else delete result.settlement_state;
  result.settlement_quota = optionalNonnegativeInteger(record['settlement_quota']);
  result.settlement_reason = optionalString(record['settlement_reason']);
  if (record['settlement_usage'] !== null && typeof record['settlement_usage'] === 'object' && !Array.isArray(record['settlement_usage'])) {
    result.settlement_usage = { ...(record['settlement_usage'] as Record<string, unknown>) };
  } else {
    delete result.settlement_usage;
  }
  if (Array.isArray(record['settlement_clamps'])) {
    result.settlement_clamps = record['settlement_clamps'].filter((item): item is Record<string, unknown> =>
      item !== null && typeof item === 'object' && !Array.isArray(item)) as Array<Record<string, unknown>>;
  } else {
    delete result.settlement_clamps;
  }
  result.responses_background = record['responses_background'] === true || undefined;
  result.result_discarded = record['result_discarded'] === true || undefined;
  if (record['plugin_state'] !== undefined && record['plugin_state'] !== null) {
    result.plugin_state = record['plugin_state'] as Prisma.InputJsonValue;
  } else {
    delete result.plugin_state;
  }
  if (record['billing_context'] !== null && typeof record['billing_context'] === 'object' && !Array.isArray(record['billing_context'])) {
    result.billing_context = { ...(record['billing_context'] as Record<string, unknown>) } as TaskBillingContext;
  } else {
    delete result.billing_context;
  }
  if (record['request_plugins'] !== null && typeof record['request_plugins'] === 'object' && !Array.isArray(record['request_plugins'])) {
    result.request_plugins = { ...(record['request_plugins'] as Record<string, unknown>) } as TaskRequestPlugins;
  } else {
    delete result.request_plugins;
  }
  if (record['execution'] !== null && typeof record['execution'] === 'object' && !Array.isArray(record['execution'])) {
    result.execution = { ...(record['execution'] as Record<string, unknown>) } as TaskExecutionSnapshot;
  } else {
    delete result.execution;
  }
  return result;
}

export function taskPrivateDataJson(value: TaskPrivateData | null): Prisma.InputJsonValue | typeof Prisma.DbNull {
  if (value === null) return Prisma.DbNull;
  const encoded = marshal(taskPrivateData(value));
  if (encoded === '{}') return Prisma.DbNull;
  return unmarshal(encoded) as Prisma.InputJsonValue;
}

export function taskPrivateDataFilter(value: Prisma.JsonValue | null): Prisma.TaskWhereInput['private_data'] {
  if (value === null) return { equals: Prisma.DbNull };
  return { equals: value };
}

export function taskPrivateDataEqual(left: unknown, right: unknown): boolean {
  return marshal(left, true) === marshal(right, true);
}

export function taskJsonInput(value: Prisma.InputJsonValue | null): Prisma.InputJsonValue | typeof Prisma.DbNull {
  return value === null ? Prisma.DbNull : value;
}

export function taskUpstreamId(task: Pick<Task, 'task_id' | 'private_data'>): string {
  return taskPrivateData(task.private_data).upstream_task_id || task.task_id;
}

export function taskResultUrl(task: Pick<Task, 'fail_reason' | 'private_data'>): string {
  return taskPrivateData(task.private_data).result_url || task.fail_reason;
}

export function taskSnapshot(task: Task): TaskSnapshot {
  const privateData = taskPrivateData(task.private_data);
  return {
    status: task.status,
    progress: task.progress,
    startTime: task.start_time,
    finishTime: task.finish_time,
    failReason: task.fail_reason,
    resultURL: privateData.result_url ?? '',
    data: task.data,
    pluginState: privateData.plugin_state,
    pollFailures: privateData.poll_failures ?? 0,
  };
}

export function taskSnapshotEqual(left: TaskSnapshot, right: TaskSnapshot): boolean {
  return left.status === right.status &&
    left.progress === right.progress &&
    left.startTime === right.startTime &&
    left.finishTime === right.finishTime &&
    left.failReason === right.failReason &&
    left.resultURL === right.resultURL &&
    left.pollFailures === right.pollFailures &&
    marshal(left.data, true) === marshal(right.data, true) &&
    marshal(left.pluginState ?? null, true) === marshal(right.pluginState ?? null, true);
}

@Injectable()
export class TaskRepository {
  constructor(private readonly database: DatabaseService) {}

  async timedOutUnfinished(cutoff: bigint, limit: number, signal?: AbortSignal): Promise<Task[]> {
    signal?.throwIfAborted();
    const tasks = await this.database.main.task.findMany({
      where: { status: { notIn: [TaskStatus.Failure, TaskStatus.Success] }, submit_time: { lt: cutoff } },
      orderBy: [{ submit_time: 'asc' }, { id: 'asc' }],
      take: limit,
    });
    signal?.throwIfAborted();
    return tasks;
  }

  async unfinished(limit: number, signal?: AbortSignal): Promise<Task[]> {
    signal?.throwIfAborted();
    const tasks = await this.database.main.task.findMany({
      where: { status: { notIn: [TaskStatus.Failure, TaskStatus.Success] } },
      orderBy: { id: 'asc' },
      take: limit,
    });
    signal?.throwIfAborted();
    return tasks;
  }

  async hasUnfinished(signal?: AbortSignal): Promise<boolean> {
    signal?.throwIfAborted();
    const task = await this.database.main.task.findFirst({
      where: { status: { notIn: [TaskStatus.Failure, TaskStatus.Success] } },
      select: { id: true },
    });
    signal?.throwIfAborted();
    return task !== null;
  }

  async findById(id: number, signal?: AbortSignal): Promise<Task | null> {
    signal?.throwIfAborted();
    const task = await this.database.main.task.findUnique({ where: { id } });
    signal?.throwIfAborted();
    return task;
  }

  async create(input: Prisma.TaskUncheckedCreateInput, omitData = false): Promise<Task> {
    if (!omitData) return this.database.main.task.create({ data: input });
    const { data: _data, ...withoutData } = input;
    return this.database.main.task.create({ data: withoutData });
  }

  async findByPublicId(taskId: string, signal?: AbortSignal): Promise<Task | null> {
    signal?.throwIfAborted();
    const tasks = await this.database.main.task.findMany({ where: { task_id: taskId }, take: 2 });
    signal?.throwIfAborted();
    return tasks.length === 1 ? tasks[0] : null;
  }

  async findOwnerTask(userId: number, taskId: string, signal?: AbortSignal): Promise<Task | null> {
    signal?.throwIfAborted();
    return this.database.main.task.findFirst({ where: { user_id: userId, task_id: taskId } });
  }

  async findPluginTask(userId: number, platform: string, taskId: string, signal?: AbortSignal): Promise<Task | null> {
    signal?.throwIfAborted();
    return this.database.main.task.findFirst({ where: { user_id: userId, platform, task_id: taskId } });
  }

  async listUser(
    userId: number,
    query: TaskQuery,
    page: number,
    pageSize: number,
  ): Promise<{ items: TaskListRecord[]; total: number }> {
    const where: Prisma.TaskWhereInput = { user_id: userId, ...taskQueryWhere(query) };
    const [items, total] = await Promise.all([
      this.database.main.task.findMany({
        where,
        select: taskListSelect(false),
        orderBy: { id: 'desc' },
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      this.database.main.task.count({ where }),
    ]);
    return { items, total };
  }

  async listAll(
    query: TaskQuery,
    page: number,
    pageSize: number,
  ): Promise<{ items: TaskListRecord[]; total: number }> {
    const where = taskQueryWhere(query);
    const [items, total] = await Promise.all([
      this.database.main.task.findMany({
        where,
        select: taskListSelect(true),
        orderBy: { id: 'desc' },
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      this.database.main.task.count({ where }),
    ]);
    return { items, total };
  }

  async updateWithStatus(
    id: number,
    fromStatus: string,
    changes: TaskChanges,
    signal?: AbortSignal,
    expectedPrivateData?: Prisma.JsonValue | null,
  ): Promise<number> {
    signal?.throwIfAborted();
    const result = await this.database.main.task.updateMany({
      where: {
        id,
        status: fromStatus,
        ...(changes.private_data !== undefined && expectedPrivateData !== undefined
          ? { private_data: taskPrivateDataFilter(expectedPrivateData) }
          : {}),
      },
      data: { ...changes, updated_at: BigInt(Math.floor(Date.now() / 1000)) },
    });
    // An abort racing the write must not hide a successful terminal CAS from its billing owner.
    return result.count;
  }
}

export function generateTaskId(): string {
  return `task_${randomBytes(24).toString('base64url')}`;
}

export interface TaskQuery {
  platform?: string;
  channel_id?: number;
  user_id?: number[];
  task_id?: string;
  action?: string;
  status?: string;
  start_timestamp?: number;
  end_timestamp?: number;
}

function taskQueryWhere(query: TaskQuery): Prisma.TaskWhereInput {
  return {
    ...(query.platform !== undefined ? { platform: query.platform } : {}),
    ...(query.channel_id !== undefined ? { channel_id: query.channel_id } : {}),
    ...(query.user_id !== undefined ? { user_id: query.user_id.length > 0 ? { in: query.user_id } : -1 } : {}),
    ...(query.task_id !== undefined ? { task_id: query.task_id } : {}),
    ...(query.action !== undefined ? { action: query.action } : {}),
    ...(query.status !== undefined ? { status: query.status } : {}),
    ...(query.start_timestamp !== undefined || query.end_timestamp !== undefined ? {
      submit_time: {
        ...(query.start_timestamp !== undefined ? { gte: BigInt(Math.trunc(query.start_timestamp)) } : {}),
        ...(query.end_timestamp !== undefined ? { lte: BigInt(Math.trunc(query.end_timestamp)) } : {}),
      },
    } : {}),
  };
}

function taskListSelect(includeChannel: boolean) {
  return {
    id: true,
    created_at: true,
    updated_at: true,
    task_id: true,
    platform: true,
    user_id: true,
    group: true,
    ...(includeChannel ? { channel_id: true as const } : {}),
    quota: true,
    action: true,
    status: true,
    fail_reason: true,
    submit_time: true,
    start_time: true,
    finish_time: true,
    progress: true,
    properties: true,
    private_data: true,
  } as const;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function optionalInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function optionalNonnegativeInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}
