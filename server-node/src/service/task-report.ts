import { Injectable, OnModuleDestroy } from '@nestjs/common';
import type { Prisma, Task } from '../../generated/sqlite';
import { marshal, unmarshal } from '../common/json';
import { quotaPerUnit } from '../common/constants';
import { sysError } from '../common/sys-log';
import { DatabaseService } from '../db/database';
import { taskPrivateData, TaskStatus, type TaskRequestPlugins } from '../model/task';
import { RelayFormat } from '../relaykit/types/endpoint-type';
import { PluginRuntime, type LoadedPlugin } from '../plugin-runtime/runtime';
import { TASK_POLLING_REPORTER, type TaskPollingReporter } from './async-task-polling';
import type { RequestPluginPlan, RequestPluginReportRecord, RequestPluginScopeView } from './request-plugin';

const MAX_TASK_DATA_BYTES = 8 * 1024 * 1024;
const MAX_TASK_REQUEST_BYTES = 64 * 1024;
const MAX_TASK_URLS = 32;
const MAX_TASK_TEXTS = 256;
const MAX_TASK_TEXT_BYTES = 1024 * 1024;
const MAX_REPORT_RESPONSE_BYTES = 1024 * 1024;
const MAX_QUEUED_REPORTS = 256;
const MAX_QUEUED_REPORT_BYTES = 64 * 1024 * 1024;
const REPORT_WORKERS = 8;
const REPORT_EXECUTION_TIMEOUT_MS = 30_000;

interface RequestPluginInstance {
  id: string;
  name: string;
  plugin: string;
  enabled: boolean;
  global?: boolean;
  groups?: unknown;
  models?: unknown;
  config?: unknown;
  plugin_scope?: RequestPluginScopeView | null;
}

interface ReportTarget {
  plugin: LoadedPlugin;
  instance: RequestPluginInstance;
}

interface TaskReportContext {
  format: string;
  path: string;
  model: string;
  upstreamModel?: string;
  group: string;
  channel?: { id: number; type: number };
  attempt: number;
  user: { id: number; username: string };
  token?: { id: number; name: string };
}

interface TaskReportJob {
  kind: 'task';
  taskId: string;
  instanceIds: string[];
  context: TaskReportContext;
  record: RequestPluginReportRecord;
  signal: AbortSignal;
  size: number;
}

interface SubmissionReportJob {
  kind: 'submission';
  plan: RequestPluginPlan;
  record: RequestPluginReportRecord;
  signal: AbortSignal;
  size: number;
}

type ReportJob = TaskReportJob | SubmissionReportJob;

interface ReportTaskResult {
  urls: string[];
  texts: { path: string; text: string }[];
  truncated: boolean;
}

@Injectable()
export class TaskReportService implements TaskPollingReporter, OnModuleDestroy {
  private queue: ReportJob[] = [];
  private queuedBytes = 0;
  private activeWorkers = 0;
  private readonly activeJobs = new Set<Promise<void>>();
  private stopping = false;
  private lastDropWarning = 0;
  private droppedReports = 0;

  constructor(
    private readonly database: DatabaseService,
    private readonly runtime: PluginRuntime,
  ) {}

  report(task: Task, signal: AbortSignal): void {
    if (this.stopping || task.status !== TaskStatus.Success && task.status !== TaskStatus.Failure) return;
    const stored = taskPrivateData(task.private_data).request_plugins;
    if (stored === null || stored === undefined || !Array.isArray(stored.instances) || stored.instances.length === 0) return;
    const job = this.prepareTask(task, stored);
    if (job === null) return;
    this.enqueue({ ...job, signal });
  }

  reportSubmission(plan: RequestPluginPlan, record: RequestPluginReportRecord, signal = new AbortController().signal): void {
    if (this.stopping) return;
    const prepared = prepareSubmissionRecord(record);
    if (prepared === null) return;
    this.enqueue({ kind: 'submission', plan, record: prepared.record, signal, size: prepared.size });
  }

  async onModuleDestroy(): Promise<void> {
    this.stopping = true;
    this.drain();
    while (this.activeJobs.size > 0) await Promise.allSettled([...this.activeJobs]);
  }

  private enqueue(job: ReportJob): void {
    if (this.stopping) return;
    if (this.queue.length >= MAX_QUEUED_REPORTS || this.queuedBytes + job.size > MAX_QUEUED_REPORT_BYTES) {
      this.warnDrop();
      return;
    }
    this.queue.push(job);
    this.queuedBytes += job.size;
    this.drain();
  }

  private async instances(): Promise<RequestPluginInstance[]> {
    const row = await this.database.main.option.findUnique({
      where: { key: 'request_plugin_setting.instances' },
      select: { value: true },
    });
    if (row === null) return [];
    try {
      const value = unmarshal(row.value);
      return Array.isArray(value) ? value.filter(isRequestPluginInstance) : [];
    } catch {
      return [];
    }
  }

  private prepareTask(task: Task, stored: TaskRequestPlugins): Omit<TaskReportJob, 'signal'> | null {
    try {
      const instanceIds = stringArray(stored.instances);
      if (instanceIds.length === 0) return null;
      const privateData = taskPrivateData(task.private_data);
      const properties = objectValue(task.properties);
      const request = snapshotTaskRequest(stored.request);
      const media = snapshotReportMedia(stored.media);
      const requestPlugins = snapshotPublicRecord(stored.record);
      let taskData: Prisma.JsonValue | null = null;
      if (task.data !== null) {
        try {
          const encoded = marshal(task.data);
          if (Buffer.byteLength(encoded) <= MAX_TASK_DATA_BYTES) taskData = unmarshal(encoded) as Prisma.JsonValue;
        } catch {}
      }
      const tokenId = privateData.token_id ?? 0;
      const user = { id: task.user_id, username: stored.username ?? '' };
      const token = { id: tokenId, name: stored.token_name ?? '' };
      const startedAt = typeof stored.started_at === 'number' && Number.isFinite(stored.started_at) ? stored.started_at : Date.now();
      const upstreamModel = typeof properties['upstream_model_name'] === 'string' ? properties['upstream_model_name'] : '';
      const context: TaskReportContext = {
        format: stored.format ?? RelayFormat.Task,
        path: privateData.execution?.request_path ?? '',
        model: typeof properties['origin_model_name'] === 'string' ? properties['origin_model_name'] : '',
        ...(upstreamModel !== '' ? { upstreamModel } : {}),
        group: task.group,
        ...(task.channel_id > 0 ? { channel: { id: task.channel_id, type: stored.channel_type ?? 0 } } : {}),
        attempt: stored.attempt ?? 0,
        user,
        ...(tokenId > 0 ? { token } : {}),
      };
      const record: RequestPluginReportRecord = {
        requestId: privateData.execution?.request_id ?? '',
        user,
        token,
        startedAt,
        durationMs: Math.max(0, Date.now() - startedAt),
        request: { body: request, ...(media.length > 0 ? { media } : {}) },
        cost: { quota: task.quota, usd: task.quota / quotaPerUnit.value },
        requestPlugins: requestPlugins as NonNullable<RequestPluginReportRecord['requestPlugins']>,
        task: {
          id: task.task_id,
          status: task.status,
          ...(task.status === TaskStatus.Failure ? { reason: task.fail_reason } : {}),
          finishedAt: Number(task.finish_time) * 1000,
          result: taskResult(taskData, privateData.result_url),
        },
      };
      const size = Buffer.byteLength(marshal({ context, record, instanceIds }));
      return { kind: 'task', taskId: task.task_id, instanceIds, context, record, size };
    } catch {
      return null;
    }
  }

  private drain(): void {
    while (this.activeWorkers < REPORT_WORKERS && this.queue.length > 0) {
      const job = this.queue.shift();
      if (job === undefined) return;
      this.queuedBytes -= job.size;
      this.activeWorkers += 1;
      const execution = this.runJob(job).catch((error) => {
        const errorClass = error instanceof Error ? error.name : 'unknown';
        if (job.kind === 'task') sysError(`final task report failed: task_id=${job.taskId}, error=${errorClass}`);
        else sysError(`final submission report dispatch failed: error=${errorClass}`);
      });
      this.activeJobs.add(execution);
      void execution.finally(() => {
        this.activeJobs.delete(execution);
        this.activeWorkers -= 1;
        this.drain();
      });
    }
  }

  private async runJob(job: ReportJob): Promise<void> {
    if (job.kind === 'submission') {
      const signal = AbortSignal.any([job.signal, AbortSignal.timeout(REPORT_EXECUTION_TIMEOUT_MS)]);
      await job.plan.report(job.record, { signal });
      return;
    }
    const instances = await this.instances();
    const instanceById = new Map(instances.map((instance) => [instance.id, instance]));
    const targets: ReportTarget[] = [];
    for (const id of job.instanceIds) {
      const instance = instanceById.get(id);
      if (instance === undefined || !instance.enabled) continue;
      const plugin = this.runtime.getIgnoringMasterSwitch(instance.plugin);
      if (plugin === null || !plugin.exports.includes('report')) continue;
      targets.push({ plugin, instance });
    }
    if (targets.length > 0) await this.run(job, targets);
  }

  private async run(job: TaskReportJob, targets: ReportTarget[]): Promise<void> {
    for (const target of targets) {
      try {
        const signal = AbortSignal.any([job.signal, AbortSignal.timeout(REPORT_EXECUTION_TIMEOUT_MS)]);
        const config = reportConfig(target.plugin, target.instance.config);
        const context = {
          ...job.context,
          stage: 'report',
          instance: { id: target.instance.id, name: target.instance.name },
          config,
        };
        await this.runtime.call(target.plugin, 'report', undefined, {
          hook: 'report',
          input: undefined,
          hookArgs: [context, job.record],
          allowedHosts: reportAllowedHosts(target.plugin, config),
          signal,
        });
      } catch (error) {
        sysError(`final task report hook failed: plugin=${target.instance.plugin}, instance=${target.instance.id}, error=${error instanceof Error ? error.name : 'unknown'}`);
      }
    }
  }

  private warnDrop(): void {
    this.droppedReports += 1;
    const now = Date.now();
    if (now - this.lastDropWarning < 60_000) return;
    this.lastDropWarning = now;
    const dropped = this.droppedReports;
    this.droppedReports = 0;
    sysError(`final task report queue is full; ${dropped} report(s) dropped in the last interval`);
  }
}

interface PreparedSubmissionRecord {
  record: RequestPluginReportRecord;
  size: number;
}

function prepareSubmissionRecord(record: RequestPluginReportRecord): PreparedSubmissionRecord | null {
  if (!isRecord(record) || !isRecord(record.request) || !isRecord(record.cost)) return null;
  const user = snapshotIdentity(record.user);
  const token = snapshotToken(record.token);
  const media = snapshotReportMedia(record.request.media);
  const response = snapshotSubmissionResponse(record.response);
  const usage = snapshotUsage(record.usage);
  const error = snapshotSubmissionError(record.error);
  const snapshot: RequestPluginReportRecord = {
    requestId: typeof record.requestId === 'string' ? record.requestId : '',
    ...(user === null ? {} : { user }),
    ...(token === null ? {} : { token }),
    startedAt: finiteNumber(record.startedAt, 0),
    durationMs: Math.max(0, finiteNumber(record.durationMs, 0)),
    ...(typeof record.firstResponseMs === 'number' && Number.isFinite(record.firstResponseMs)
      ? { firstResponseMs: Math.max(0, record.firstResponseMs) }
      : {}),
    request: {
      body: snapshotTaskRequest(record.request.body),
      ...(media.length > 0 ? { media } : {}),
    },
    cost: {
      quota: finiteNumber(record.cost.quota, 0),
      usd: finiteNumber(record.cost.usd, 0),
    },
    requestPlugins: snapshotPublicRecord(record.requestPlugins) as NonNullable<RequestPluginReportRecord['requestPlugins']>,
    ...(response === undefined ? {} : { response }),
    ...(usage === undefined ? {} : { usage }),
    ...(error === undefined ? {} : { error }),
  };
  try {
    const encoded = marshal(snapshot);
    const size = Buffer.byteLength(encoded);
    if (size > MAX_QUEUED_REPORT_BYTES) return null;
    return { record: unmarshal(encoded) as RequestPluginReportRecord, size };
  } catch {
    return null;
  }
}

function snapshotIdentity(value: unknown): { id: number; username: string } | null {
  if (!isRecord(value) || typeof value.username !== 'string') return null;
  return { id: finiteNumber(value.id, 0), username: value.username };
}

function snapshotToken(value: unknown): { id: number; name: string } | null {
  if (!isRecord(value) || typeof value.name !== 'string') return null;
  return { id: finiteNumber(value.id, 0), name: value.name };
}

function snapshotSubmissionResponse(value: unknown): unknown {
  const cloned = cloneBoundedJson(value, MAX_REPORT_RESPONSE_BYTES);
  if (!isRecord(cloned)) return undefined;
  const response: Record<string, unknown> = {
    status: finiteNumber(cloned.status, 0),
    contentType: typeof cloned.contentType === 'string' ? cloned.contentType : '',
    stream: cloned.stream === true,
    bytes: Math.max(0, finiteNumber(cloned.bytes, 0)),
    truncated: cloned.truncated === true,
  };
  if (Object.hasOwn(cloned, 'body')) response.body = cloned.body;
  if (Array.isArray(cloned.events)) response.events = cloned.events;
  return response;
}

function snapshotUsage(value: unknown): Record<string, number> | undefined {
  if (!isRecord(value)) return undefined;
  const entries = Object.entries(value).filter((entry): entry is [string, number] => typeof entry[1] === 'number' && Number.isFinite(entry[1]));
  return entries.length === 0 ? undefined : Object.fromEntries(entries);
}

function snapshotSubmissionError(value: unknown): Record<string, unknown> | undefined {
  if (!isRecord(value)) return undefined;
  const code = value.code;
  return {
    status: finiteNumber(value.status, 0),
    code: typeof code === 'string' || typeof code === 'number' || code === null ? code : null,
    type: typeof value.type === 'string' ? value.type.slice(0, 256) : '',
    message: typeof value.message === 'string' ? value.message.slice(0, 4096) : '',
  };
}

function snapshotTaskRequest(value: unknown): Prisma.InputJsonValue | null {
  if (value === undefined) return null;
  return cloneBoundedJson(value, MAX_TASK_REQUEST_BYTES) as Prisma.InputJsonValue | null;
}

function snapshotPublicRecord(value: unknown): Prisma.InputJsonValue[] {
  if (!Array.isArray(value)) return [];
  try {
    const cloned = cloneBoundedJson(capRequestPluginRecord(value as Prisma.InputJsonValue[]), MAX_TASK_REQUEST_BYTES);
    return Array.isArray(cloned) ? cloned as Prisma.InputJsonValue[] : [];
  } catch {
    return [];
  }
}

function snapshotReportMedia(value: unknown): Prisma.InputJsonValue[] {
  if (!Array.isArray(value)) return [];
  const media: Prisma.InputJsonValue[] = [];
  for (const item of value) {
    if (!isRecord(item)) continue;
    const index = item.index;
    const path = item.path;
    const mimeType = item.mimeType;
    const bytes = item.bytes;
    if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0 ||
      typeof path !== 'string' || typeof mimeType !== 'string' ||
      typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) continue;
    media.push({ index, path, mimeType, bytes });
  }
  return media;
}

function cloneBoundedJson(value: unknown, maxBytes: number): unknown | null {
  try {
    const encoded = marshal(value);
    if (Buffer.byteLength(encoded) > maxBytes) return null;
    return unmarshal(encoded);
  } catch {
    return null;
  }
}

function finiteNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function isRequestPluginInstance(value: unknown): value is RequestPluginInstance {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const item = value as Record<string, unknown>;
  return typeof item.id === 'string' && item.id !== '' && typeof item.name === 'string' &&
    typeof item.plugin === 'string' && item.plugin !== '' && typeof item.enabled === 'boolean';
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function objectValue(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function capRequestPluginRecord(record: Prisma.InputJsonValue[]): Prisma.InputJsonValue[] {
  const items = [...record];
  let counted = 0;
  const last = items.at(-1);
  if (last !== null && typeof last === 'object' && !Array.isArray(last)) {
    const truncated = (last as Record<string, unknown>)['truncated'];
    if (typeof truncated === 'number' && Number.isInteger(truncated) && truncated > 0) {
      counted = truncated;
      items.pop();
    }
  }
  const kept = items.slice(0, 32);
  counted += Math.max(0, items.length - kept.length);
  let bytes = Buffer.byteLength(marshal(kept));
  while (kept.length > 0 && bytes > 8192) {
    kept.pop();
    counted += 1;
    bytes = Buffer.byteLength(marshal(kept));
  }
  if (counted > 0) kept.push({ truncated: counted });
  return kept;
}

function scanInlineMedia(body: Record<string, unknown>): { body: Record<string, unknown>; media: Record<string, unknown>[] } {
  const media: Record<string, unknown>[] = [];
  const clone = structuredClone(body);
  const visit = (value: unknown, pointer: string, key: string): unknown => {
    if (typeof value === 'string') {
      const comma = value.indexOf(',');
      const header = comma < 0 ? '' : value.slice(0, comma);
      if (header.startsWith('data:') && header.endsWith(';base64')) {
        const data = value.slice(comma + 1);
        media.push({ index: media.length, path: pointer, mimeType: header.slice(5, -7), bytes: decodedSize(data) });
        return `[media:${media.length - 1}]`;
      }
      return value;
    }
    if (Array.isArray(value)) return value.map((item, index) => visit(item, `${pointer}/${index}`, ''));
    if (value === null || typeof value !== 'object') return value;
    const object = value as Record<string, unknown>;
    let dataField = '';
    let mimeField = '';
    let mime = '';
    if (object['type'] === 'base64' && typeof object['media_type'] === 'string') {
      dataField = 'data'; mimeField = 'media_type'; mime = object['media_type'];
    } else if (key === 'inlineData' || key === 'inline_data') {
      if (typeof object['mimeType'] === 'string') { dataField = 'data'; mimeField = 'mimeType'; mime = object['mimeType']; }
      else if (typeof object['mime_type'] === 'string') { dataField = 'data'; mimeField = 'mime_type'; mime = object['mime_type']; }
    } else if (key === 'input_audio' && typeof object['format'] === 'string') {
      dataField = 'data'; mime = `audio/${object['format'].toLowerCase()}`;
    }
    const dataValue = dataField === '' ? undefined : object[dataField];
    if (typeof dataValue === 'string') {
      media.push({ index: media.length, path: `${pointer}/${escapePointer(dataField)}`, mimeType: mime, bytes: decodedSize(dataValue) });
      object[dataField] = `[media:${media.length - 1}]`;
      if (mimeField !== '') object[mimeField] = mime;
      return object;
    }
    for (const [name, item] of Object.entries(object)) object[name] = visit(item, `${pointer}/${escapePointer(name)}`, name);
    return object;
  };
  return { body: visit(clone, '', '') as Record<string, unknown>, media };
}

function escapePointer(token: string): string {
  return token.replaceAll('~', '~0').replaceAll('/', '~1');
}

function decodedSize(data: string): number {
  const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor(data.length * 3 / 4) - padding);
}

function taskResult(data: Prisma.JsonValue | null, resultUrl?: string): ReportTaskResult {
  const result: ReportTaskResult = { urls: [], texts: [], truncated: false };
  if (resultUrl !== undefined && isHttpUrl(resultUrl)) result.urls.push(resultUrl);
  if (data === null) return result;
  let textBytes = 0;
  const visit = (value: unknown, path: string): boolean => {
    if (Array.isArray(value)) {
      for (let index = 0; index < value.length; index += 1) if (!visit(value[index], path === '' ? String(index) : `${path}.${index}`)) return false;
      return true;
    }
    if (value !== null && typeof value === 'object') {
      for (const [key, item] of Object.entries(value)) if (!visit(item, path === '' ? key : `${path}.${key}`)) return false;
      return true;
    }
    if (typeof value !== 'string' || value === '' || value.startsWith('data:') || isBase64Data(value)) return true;
    if (isHttpUrl(value)) {
      if (result.urls.includes(value)) return true;
      if (result.urls.length >= MAX_TASK_URLS) { result.truncated = true; return false; }
      result.urls.push(value);
      return true;
    }
    if (result.texts.length >= MAX_TASK_TEXTS) { result.truncated = true; return false; }
    let text = value;
    const byteLength = Buffer.byteLength(text);
    if (byteLength > MAX_TASK_TEXT_BYTES - textBytes) {
      text = Buffer.from(text).subarray(0, Math.max(0, MAX_TASK_TEXT_BYTES - textBytes)).toString('utf8');
      result.truncated = true;
    }
    textBytes += Buffer.byteLength(text);
    result.texts.push({ path, text });
    return !result.truncated;
  };
  visit(data, '');
  return result;
}

function isHttpUrl(value: string): boolean {
  return value.startsWith('http://') || value.startsWith('https://');
}

function isBase64Data(value: string): boolean {
  return value.length >= 1024 && !/[^A-Za-z0-9+/=_-]/.test(value);
}

function reportConfig(plugin: LoadedPlugin, value: unknown): Record<string, unknown> {
  const config = objectValue(value);
  const schema = objectValue(plugin.meta['configSchema']);
  const properties = objectValue(schema['properties']);
  for (const [name, field] of Object.entries(properties)) {
    if (!Object.hasOwn(config, name) && objectValue(field)['default'] !== undefined) {
      config[name] = structuredClone(objectValue(field)['default']);
    }
  }
  return config;
}

function reportAllowedHosts(plugin: LoadedPlugin, config: Record<string, unknown>): string[] {
  const hosts = new Set(stringArray(plugin.meta['allowedHosts']));
  const schema = objectValue(plugin.meta['configSchema']);
  const visit = (value: unknown, field: unknown): void => {
    const definition = objectValue(field);
    if (definition['type'] === 'string' && definition['format'] === 'url' && typeof value === 'string' && value !== '') {
      try { hosts.add(new URL(value).host); } catch {}
    } else if (definition['type'] === 'array' && Array.isArray(value)) {
      for (const item of value) visit(item, definition['items']);
    } else if (definition['type'] === 'object' && value !== null && typeof value === 'object') {
      for (const [name, child] of Object.entries(objectValue(definition['properties']))) visit(objectValue(value)[name], child);
    }
  };
  for (const [name, field] of Object.entries(objectValue(schema['properties']))) visit(config[name], field);
  return [...hosts];
}
