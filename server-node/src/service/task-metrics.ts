import { Injectable, OnModuleDestroy, OnModuleInit, Optional } from '@nestjs/common';
import Redis from 'ioredis';
import type { PerfMetric, Task } from '../../generated/sqlite';
import { sysError } from '../common/sys-log';
import { loadEnv, type ServerEnv } from '../config/env';
import { DatabaseService } from '../db/database';
import { taskPrivateData, TaskStatus } from '../model/task';
import { RelayError } from '../relay/errors';
import { globalConfig } from '../setting/config/config-manager';
import { getPerfMetricsSetting } from '../setting/operation-setting/perf-metrics-setting';
import { TASK_POLLING_METRICS, type TaskPollingMetrics } from './async-task-polling';
import type { TaskPollResult } from './task-adaptor';

export interface TaskMetricSample {
  model: string;
  group: string;
  success: boolean;
  latencyMs: number;
  ttftMs?: number;
  hasTtft?: boolean;
  outputTokens?: number;
  generationMs?: number;
}

export interface MetricCounters {
  requestCount: bigint;
  successCount: bigint;
  totalLatencyMs: bigint;
  ttftSumMs: bigint;
  ttftCount: bigint;
  outputTokens: bigint;
  generationMs: bigint;
}

export interface MetricBucket {
  model: string;
  group: string;
  bucketTs: bigint;
  counters: MetricCounters;
}

export type RelayStreamEndReason =
  | '' | 'done' | 'timeout' | 'client_gone' | 'scanner_error'
  | 'handler_stop' | 'eof' | 'panic' | 'ping_fail';

export interface RelayUpstreamOutcome {
  succeeded: boolean;
  status?: number;
  streamFinished?: boolean;
  response?: 'completed' | 'failed' | 'incomplete' | 'cancelled' | 'unknown';
  incompleteReason?: string;
  endReason?: RelayStreamEndReason;
  endError?: unknown;
  hasErrors?: boolean;
  expectsTerminal?: boolean;
  error?: unknown;
  errorCode?: string;
  errorType?: string;
  errorStatus?: number;
}

export interface RelayMetricObservation {
  startedAt: number;
  model?: string;
  group?: string;
  isStream?: boolean;
  firstResponseAt?: number;
  clientAborted?: boolean;
  businessRejection?: boolean;
  status?: number;
  succeeded?: boolean;
  streamFinished?: boolean;
  outputTokens?: number;
  error?: unknown;
  // Frozen at the upstream boundary, before settlement and consume-log work.
  upstreamOutcome?: RelayUpstreamOutcome;
  // Task protocol records its own terminal or immediate sample.
  taskProtocolDelegated?: boolean;
}

export interface MetricQueryParams {
  model: string;
  group: string;
  hours: number;
  allowedGroups: string[] | null;
}

export interface MetricSummary {
  avg_latency_ms: number;
  success_rate: number;
  avg_tps: number;
}

export interface MetricBucketPoint {
  ts: number;
  avg_ttft_ms: number;
  avg_latency_ms: number;
  success_rate: number;
  avg_tps: number;
}

export interface MetricGroupResult {
  group: string;
  avg_ttft_ms: number;
  avg_latency_ms: number;
  success_rate: number;
  avg_tps: number;
  series: MetricBucketPoint[];
}

export interface MetricQueryResult {
  model_name: string;
  series_schema: string;
  summary: MetricSummary | null;
  series: MetricBucketPoint[];
  window_start: number;
  window_end: number;
  groups: MetricGroupResult[];
}

export interface MetricSuccessPoint {
  ts: number;
  success_rate: number;
}

export interface MetricModelSummary {
  model_name: string;
  avg_latency_ms: number;
  success_rate: number;
  avg_tps: number;
  recent_success_series?: MetricSuccessPoint[];
}

export interface MetricSummaryAllResult {
  summary: MetricSummary | null;
  window_start: number;
  window_end: number;
  models: MetricModelSummary[];
  recent_success_series?: Record<string, MetricSuccessPoint[]>;
}

@Injectable()
export class TaskMetricsService implements TaskPollingMetrics, OnModuleInit, OnModuleDestroy {
  private readonly env: ServerEnv;
  private readonly buckets = new Map<string, MetricBucket>();
  private redis: Redis | null = null;
  private timer: NodeJS.Timeout | null = null;
  private flushing = false;
  private lastSettingsRefresh = 0;
  private lastFlush = 0;

  constructor(private readonly database: DatabaseService, @Optional() env?: ServerEnv) {
    this.env = env ?? loadEnv();
    if (this.env.cache.redisConnString !== '') {
      this.redis = new Redis(this.env.cache.redisConnString, {
        lazyConnect: true,
        connectTimeout: 5000,
        commandTimeout: 5000,
        enableOfflineQueue: false,
        maxRetriesPerRequest: 1,
      });
      this.redis.on('error', (error: Error) => sysError(`task metrics Redis error: ${error.name}`));
    }
  }

  async onModuleInit(): Promise<void> {
    await this.refreshSettings();
    if (this.redis !== null) {
      try {
        await this.redis.connect();
        await this.redis.ping();
      } catch {
        this.redis.disconnect();
        this.redis = null;
      }
    }
    this.timer = setInterval(() => { void this.flushIfDue(); }, 60_000);
    this.timer.unref();
  }

  async onModuleDestroy(): Promise<void> {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
    if (this.redis !== null) {
      try { await this.redis.quit(); } catch { this.redis.disconnect(); }
      this.redis = null;
    }
    await this.flushAll();
  }

  record(task: Task, result: TaskPollResult): void {
    const privateData = taskPrivateData(task.private_data);
    const properties = task.properties !== null && typeof task.properties === 'object' && !Array.isArray(task.properties)
      ? task.properties as Record<string, unknown>
      : {};
    const model = typeof privateData.billing_context?.origin_model_name === 'string' && privateData.billing_context.origin_model_name !== ''
      ? privateData.billing_context.origin_model_name
      : typeof properties['origin_model_name'] === 'string' ? properties['origin_model_name'] : '';
    const end = task.finish_time > 0n ? task.finish_time : BigInt(Math.floor(Date.now() / 1000));
    const latency = task.submit_time > 0n && end > task.submit_time ? Number(end - task.submit_time) * 1000 : 0;
    const tokens = result.totalTokens !== undefined && result.totalTokens !== 0 ? result.totalTokens : result.completionTokens ?? 0;
    const generationStart = task.start_time > 0n ? task.start_time : task.submit_time;
    this.add({
      model,
      group: task.group,
      success: task.status === TaskStatus.Success,
      latencyMs: latency,
      ...(task.status === TaskStatus.Success && tokens > 0 && generationStart > 0n && end > generationStart
        ? { outputTokens: tokens, generationMs: Number(end - generationStart) * 1000 }
        : {}),
    });
  }

  recordRelay(sample: TaskMetricSample): void {
    this.add(sample);
  }

  finishRelay(observation: RelayMetricObservation): void {
    if (!observation.model || observation.businessRejection === true || observation.taskProtocolDelegated === true) return;
    const outcome = observation.upstreamOutcome;
    const error = outcome === undefined ? observation.error : outcome.error;
    const status = outcome === undefined ? observation.status : outcome.status;
    const response = outcome?.response;
    const endReason = outcome?.endReason;
    const endError = outcome?.endError;
    const hasStream = observation.isStream === true || endReason !== undefined && endReason !== '' || outcome?.expectsTerminal === true;
    const completedNormally = error === undefined && (!hasStream || (
      response === 'completed' && (endReason === 'eof' || endReason === 'done') &&
      outcome?.hasErrors !== true && endError === undefined
    ));
    const now = Date.now();
    if (observation.clientAborted === true && !completedNormally) return;
    if (isCanceledError(error)) return;
    if (response === 'failed') {
      const classification = classifyFailureMetadata(outcome?.errorCode ?? '', outcome?.errorType ?? '', outcome?.errorStatus ?? status ?? 0, false);
      if (classification === 'ignored') return;
      this.recordRelaySuccess(observation, false, now);
      return;
    }
    if (error !== undefined && error !== null) {
      const classification = classifyRelayError(error);
      if (classification === 'ignored') return;
      this.recordRelaySuccess(observation, classification === 'success', now);
      return;
    }
    const deadlineExceeded = isDeadlineExceededError(endError);
    if (response === 'cancelled' || endReason === 'ping_fail' || endReason === 'client_gone' && !deadlineExceeded) return;
    if (response === 'incomplete') {
      const reason = outcome?.incompleteReason?.toLowerCase() ?? '';
      if (['content_filter', 'safety', 'content_policy_violation'].includes(reason)) return;
      const success = ['max_output_tokens', 'max_tokens'].includes(reason);
      this.recordRelaySuccess(observation, success, now);
      return;
    }
    if (outcome?.hasErrors === true || deadlineExceeded || ['timeout', 'scanner_error', 'panic'].includes(endReason ?? '')) {
      this.recordRelaySuccess(observation, false, now);
      return;
    }
    if (outcome?.expectsTerminal === true && response !== 'completed' && endReason !== 'done') {
      this.recordRelaySuccess(observation, false, now);
      return;
    }
    this.recordRelaySuccess(observation, true, now);
  }

  private recordRelaySuccess(observation: RelayMetricObservation, success: boolean, now: number): void {
    const latency = Math.max(0, now - observation.startedAt);
    const hasTtft = observation.isStream === true && observation.firstResponseAt !== undefined;
    const ttft = Math.max(0, (observation.firstResponseAt ?? now) - observation.startedAt);
    const generation = hasTtft ? Math.max(latency, now - observation.firstResponseAt!) : latency;
    this.recordRelay({
      model: observation.model!,
      group: observation.group ?? '',
      success,
      latencyMs: latency,
      ...(hasTtft ? { hasTtft: true, ttftMs: ttft } : {}),
      ...(success && (observation.outputTokens ?? 0) > 0 ? { outputTokens: observation.outputTokens, generationMs: generation } : {}),
    });
  }

  recordImmediate(model: string, group: string, startedAt: number, result: TaskPollResult): void {
    if (result.status !== TaskStatus.Success) return;
    const latency = Math.max(0, Date.now() - startedAt);
    const tokens = result.totalTokens !== undefined && result.totalTokens !== 0 ? result.totalTokens : result.completionTokens ?? 0;
    this.add({
      model,
      group,
      success: true,
      latencyMs: latency,
      ...(tokens > 0 ? { outputTokens: tokens, generationMs: latency } : {}),
    });
  }

  async query(params: MetricQueryParams): Promise<MetricQueryResult> {
    const now = BigInt(Math.floor(Date.now() / 1000));
    const { start, end } = queryWindow(now, params.hours);
    const allowed = params.allowedGroups === null ? null : new Set(params.allowedGroups);
    const merged = new Map<string, MetricBucket>();
    const rows = await this.database.main.perfMetric.findMany({
      where: {
        model_name: params.model,
        bucket_ts: { gte: start, lte: end },
        ...(params.group !== '' ? { group: params.group } : {}),
      },
      orderBy: { bucket_ts: 'asc' },
    });
    for (const row of rows) {
      if (allowed !== null && !allowed.has(row.group)) continue;
      mergeMetricBucket(merged, {
        model: row.model_name,
        group: row.group,
        bucketTs: row.bucket_ts,
        counters: rowCounters(row),
      });
    }
    for (const bucket of this.buckets.values()) {
      if (bucket.model !== params.model || bucket.bucketTs < start || bucket.bucketTs > end) continue;
      if (params.group !== '' && bucket.group !== params.group) continue;
      if (allowed !== null && !allowed.has(bucket.group)) continue;
      mergeMetricBucket(merged, bucket);
    }
    return buildMetricQueryResult(params.model, merged, start, end);
  }

  async querySummaryAll(hours: number, groups: string[] | null, recentModels: string[] = []): Promise<MetricSummaryAllResult> {
    if (recentModels.length > 50) throw new Error('Invalid parameters');
    const now = BigInt(Math.floor(Date.now() / 1000));
    const { start, end } = queryWindow(now, hours);
    const recentStart = queryWindow(now, 24 * 7).start;
    const allowed = groups === null ? null : new Set(groups);
    if (allowed !== null && allowed.size === 0) {
      return { summary: null, window_start: Number(start), window_end: Number(end), models: [] };
    }

    const requested = [...new Set(recentModels.filter((name) => name !== ''))];
    const recentBuckets = new Map<string, Map<number, MetricCounters>>(requested.map((name) => [name, new Map()]));
    if (requested.length > 0) {
      const recentRows = await this.database.main.perfMetric.findMany({
        where: {
          model_name: { in: requested },
          bucket_ts: { gte: recentStart, lte: end },
          request_count: { gt: 0n },
          ...(groups === null ? {} : { group: { in: groups } }),
        },
        select: { model_name: true, bucket_ts: true, request_count: true, success_count: true },
      });
      for (const row of recentRows) mergeModelCounters(recentBuckets, row.model_name, Number(row.bucket_ts), {
        requestCount: row.request_count,
        successCount: row.success_count,
      });
    }

    let queryStart = start;
    const recentSeries = new Map<string, MetricSuccessPoint[]>();
    for (const [name, buckets] of recentBuckets) {
      const points = recentSuccessSeries(buckets).slice(-24);
      if (points.length === 0) continue;
      recentSeries.set(name, points);
      queryStart = queryStart < BigInt(points[0].ts) ? queryStart : BigInt(points[0].ts);
    }

    const rows = await this.database.main.perfMetric.findMany({
      where: {
        bucket_ts: { gte: queryStart, lte: end },
        ...(groups === null ? {} : { group: { in: groups } }),
      },
      orderBy: { bucket_ts: 'asc' },
    });
    const modelBuckets = new Map<string, Map<number, MetricCounters>>();
    for (const row of rows) mergeModelBucket(modelBuckets, row.model_name, row.bucket_ts, rowCounters(row));

    for (const bucket of this.buckets.values()) {
      if (bucket.bucketTs > end || (allowed !== null && !allowed.has(bucket.group))) continue;
      const counters = bucket.counters;
      if (counters.requestCount === 0n) continue;
      if (recentBuckets.has(bucket.model) && bucket.bucketTs >= recentStart) {
        mergeModelBucket(recentBuckets, bucket.model, bucket.bucketTs, counters);
      }
      if (bucket.bucketTs >= queryStart) mergeModelBucket(modelBuckets, bucket.model, bucket.bucketTs, counters);
    }
    for (const [name, buckets] of recentBuckets) {
      const points = recentSuccessSeries(buckets);
      if (points.length > 0) recentSeries.set(name, points.slice(-24));
    }

    const totals = new Map<string, MetricCounters>();
    for (const [name, buckets] of modelBuckets) {
      let from = start;
      const points = recentSeries.get(name);
      if (points !== undefined && points.length > 0) from = BigInt(points[0].ts);
      for (const [bucketTs, counters] of buckets) {
        if (bucketTs < from) continue;
        const total = totals.get(name) ?? emptyCounters();
        addMetricCounters(total, counters);
        totals.set(name, total);
      }
    }

    const all = emptyCounters();
    const sorted: { model: MetricModelSummary; requestCount: bigint }[] = [];
    for (const [name, total] of totals) {
      if (total.requestCount === 0n) continue;
      addMetricCounters(all, total);
      sorted.push({
        requestCount: total.requestCount,
        model: {
          model_name: name,
          avg_latency_ms: average(total.totalLatencyMs, total.requestCount),
          success_rate: roundedRate(total),
          avg_tps: roundedTps(total),
          ...(recentSeries.has(name) ? { recent_success_series: recentSuccessSeries(modelBuckets.get(name)!).slice(-24) } : {}),
        },
      });
    }
    sorted.sort((a, b) => a.requestCount > b.requestCount ? -1 : a.requestCount < b.requestCount ? 1 : 0);
    return {
      summary: summarizeMetric(all),
      window_start: Number(start),
      window_end: Number(end),
      models: sorted.map((entry) => entry.model),
      ...(recentSeries.size > 0 ? { recent_success_series: Object.fromEntries(recentSeries) } : {}),
    };
  }

  snapshots(): MetricBucket[] {
    return [...this.buckets.values()].map((bucket) => ({ ...bucket, counters: { ...bucket.counters } }));
  }

  private add(sample: TaskMetricSample): void {
    if (sample.model === '') return;
    const setting = getPerfMetricsSetting();
    if (!setting.enabled) return;
    const bucketTs = bucketStart(BigInt(Math.floor(Date.now() / 1000)), setting.bucketTime);
    const group = sample.group === '' ? 'default' : sample.group;
    const bucket = this.buckets.get(metricKey(sample.model, group, bucketTs)) ?? {
      model: sample.model,
      group,
      bucketTs,
      counters: emptyCounters(),
    };
    bucket.counters.requestCount += 1n;
    if (sample.success) bucket.counters.successCount += 1n;
    if (sample.latencyMs > 0) bucket.counters.totalLatencyMs += BigInt(Math.trunc(sample.latencyMs));
    if (sample.hasTtft === true && (sample.ttftMs ?? 0) >= 0) {
      bucket.counters.ttftSumMs += BigInt(Math.trunc(sample.ttftMs ?? 0));
      bucket.counters.ttftCount += 1n;
    }
    if ((sample.outputTokens ?? 0) > 0 && (sample.generationMs ?? 0) > 0) {
      bucket.counters.outputTokens += BigInt(Math.trunc(sample.outputTokens ?? 0));
      bucket.counters.generationMs += BigInt(Math.trunc(sample.generationMs ?? 0));
    }
    this.buckets.set(metricKey(sample.model, group, bucketTs), bucket);
    void this.recordRedis(bucket.model, bucket.group, bucket.bucketTs, sample);
  }

  private async refreshSettings(): Promise<void> {
    this.lastSettingsRefresh = Date.now();
    try {
      const rows = await this.database.main.option.findMany({
        where: { key: { startsWith: 'perf_metrics_setting.' } },
        select: { key: true, value: true },
      });
      globalConfig.loadFromDb(Object.fromEntries(rows.map((row) => [row.key, row.value])));
    } catch (error) {
      sysError(`failed to refresh task metrics settings: ${error instanceof Error ? error.name : 'unknown'}`);
    }
  }

  private async flushIfDue(): Promise<void> {
    if (this.flushing) return;
    if (Date.now() - this.lastSettingsRefresh >= 60_000) await this.refreshSettings();
    const setting = getPerfMetricsSetting();
    if (!setting.enabled || Date.now() - this.lastFlush < Math.max(1, setting.flushInterval) * 60_000) return;
    await this.flushBuckets(false);
  }

  private async flushAll(): Promise<void> {
    if (this.flushing) return;
    await this.flushBuckets(true);
  }

  private async flushBuckets(includeActive: boolean): Promise<void> {
    if (this.flushing) return;
    this.flushing = true;
    this.lastFlush = Date.now();
    try {
      const setting = getPerfMetricsSetting();
      const current = bucketStart(BigInt(Math.floor(Date.now() / 1000)), setting.bucketTime);
      for (const [key, bucket] of [...this.buckets]) {
        if (!includeActive && bucket.bucketTs >= current) continue;
        if (bucket.counters.requestCount === 0n) {
          if (bucket.bucketTs < current - 86_400n) this.buckets.delete(key);
          continue;
        }
        const counters = { ...bucket.counters };
        bucket.counters = emptyCounters();
        try {
          await this.database.main.perfMetric.upsert({
            where: { model_name_group_bucket_ts: { model_name: bucket.model, group: bucket.group, bucket_ts: bucket.bucketTs } },
            create: {
              model_name: bucket.model,
              group: bucket.group,
              bucket_ts: bucket.bucketTs,
              request_count: counters.requestCount,
              success_count: counters.successCount,
              total_latency_ms: counters.totalLatencyMs,
              output_tokens: counters.outputTokens,
              generation_ms: counters.generationMs,
              ttft_sum_ms: counters.ttftSumMs,
              ttft_count: counters.ttftCount,
            },
            update: {
              request_count: { increment: counters.requestCount },
              success_count: { increment: counters.successCount },
              total_latency_ms: { increment: counters.totalLatencyMs },
              output_tokens: { increment: counters.outputTokens },
              generation_ms: { increment: counters.generationMs },
              ttft_sum_ms: { increment: counters.ttftSumMs },
              ttft_count: { increment: counters.ttftCount },
            },
          });
          const current = this.buckets.get(key);
          if (current === bucket && bucket.counters.requestCount === 0n) this.buckets.delete(key);
        } catch (error) {
          if (this.buckets.get(key) === bucket) {
            for (const field of Object.keys(counters) as (keyof MetricCounters)[]) {
              bucket.counters[field] += counters[field];
            }
          }
          sysError(`failed to flush task metric bucket: model=${bucket.model}, error=${error instanceof Error ? error.name : 'unknown'}`);
        }
      }
      if (setting.retentionDays > 0) {
        const cutoff = BigInt(Math.floor(Date.now() / 1000)) - BigInt(setting.retentionDays) * 86_400n;
        await this.database.main.perfMetric.deleteMany({ where: { bucket_ts: { lt: cutoff } } });
      }
    } finally {
      this.flushing = false;
    }
  }

  private async recordRedis(model: string, group: string, bucketTs: bigint, sample: TaskMetricSample): Promise<void> {
    if (this.redis === null) return;
    const key = redisMetricKey(model, group, bucketTs);
    try {
      const pipe = this.redis.pipeline();
      pipe.hincrby(key, 'req', 1);
      if (sample.success) pipe.hincrby(key, 'ok', 1);
      if (sample.latencyMs > 0) pipe.hincrby(key, 'lat', Math.trunc(sample.latencyMs));
      if (sample.hasTtft === true && (sample.ttftMs ?? 0) >= 0) {
        pipe.hincrby(key, 'ttft', Math.trunc(sample.ttftMs ?? 0));
        pipe.hincrby(key, 'ttft_n', 1);
      }
      if ((sample.outputTokens ?? 0) > 0 && (sample.generationMs ?? 0) > 0) {
        pipe.hincrby(key, 'out', Math.trunc(sample.outputTokens ?? 0));
        pipe.hincrby(key, 'gen_ms', Math.trunc(sample.generationMs ?? 0));
      }
      pipe.expire(key, 3600);
      await pipe.exec();
    } catch {}
  }
}

const SERIES_SCHEMA = 'dbcd0a3c01b55203';

function errorCause(error: unknown): unknown {
  return typeof error === 'object' && error !== null && 'cause' in error ? error.cause : undefined;
}

function isCanceledError(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current = error;
  while (current !== undefined && current !== null && !seen.has(current)) {
    seen.add(current);
    if (current instanceof Error) {
      if (current.name === 'AbortError' || (current as NodeJS.ErrnoException).code === 'ABORT_ERR') return true;
      if (current.message === 'context canceled' || current.message === 'plugin execution canceled') return true;
    }
    current = errorCause(current);
  }
  return false;
}

function isDeadlineExceededError(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current = error;
  while (current !== undefined && current !== null && !seen.has(current)) {
    seen.add(current);
    if (current instanceof Error && (current.name === 'TimeoutError' || current.message === 'context deadline exceeded')) return true;
    current = errorCause(current);
  }
  return false;
}

function classifyRelayError(error: unknown): 'success' | 'failure' | 'ignored' {
  const seen = new Set<unknown>();
  let current = error;
  let root: RelayError | undefined;
  while (current !== undefined && current !== null && !seen.has(current)) {
    seen.add(current);
    if (current instanceof RelayError) root = current;
    current = errorCause(current);
  }
  if (root === undefined) return 'failure';
  const local = root.error.type.toLowerCase() === 'new_api_error';
  return classifyFailureMetadata(root.code, root.error.type, root.status, local);
}

function classifyFailureMetadata(codeValue: string, typeValue: string, status: number, local: boolean): 'success' | 'failure' | 'ignored' {
  const code = codeValue.toLowerCase();
  const type = typeValue.toLowerCase();
  if (local) {
    if (code.startsWith('violation_fee.')) return 'ignored';
    if ([
      'invalid_request', 'sensitive_words_detected', 'read_request_body_failed',
      'convert_request_failed', 'access_denied', 'bad_request_body',
      'insufficient_user_quota', 'pre_consume_token_quota_failed', 'prompt_blocked',
    ].includes(code)) return 'ignored';
    return 'failure';
  }
  for (const value of [code, type]) {
    if ([
      'invalid_api_key', 'api_key_invalid', 'api_key_expired', 'api_key_service_blocked', 'invalid_authentication',
      'authentication_error', 'unauthenticated', 'permission_denied', 'permission_error', 'access_denied',
      'insufficient_quota', 'quota_exceeded', 'resource_exhausted', 'rate_limit_exceeded', 'rate_limit_error',
      'overloaded_error', 'server_error', 'internal_error', 'service_unavailable', 'model_not_found',
      'insufficient_user_quota', 'pre_consume_token_quota_failed',
    ].includes(value)) return 'failure';
    if ([
      'context_length_exceeded', 'invalid_request', 'invalid_request_error', 'invalid_argument',
      'sensitive_words_detected', 'prompt_blocked', 'content_filter', 'content_policy_violation', 'safety',
    ].includes(value) || value.startsWith('violation_fee.')) return 'ignored';
  }
  if ([400, 405, 409, 413, 415, 422].includes(status)) return 'ignored';
  return 'failure';
}

function queryWindow(now: bigint, hours: number): { start: bigint; end: bigint } {
  const normalized = Number.isFinite(hours) && Math.trunc(hours) > 0 ? Math.trunc(hours) : 24;
  const windowHours = BigInt(Math.min(24 * 30, normalized));
  return { start: now - now % 3600n - (windowHours - 1n) * 3600n, end: now };
}

function rowCounters(row: PerfMetric): MetricCounters {
  return {
    requestCount: row.request_count,
    successCount: row.success_count,
    totalLatencyMs: row.total_latency_ms,
    ttftSumMs: row.ttft_sum_ms,
    ttftCount: row.ttft_count,
    outputTokens: row.output_tokens,
    generationMs: row.generation_ms,
  };
}

function addMetricCounters(target: MetricCounters, value: Partial<MetricCounters>): void {
  target.requestCount += value.requestCount ?? 0n;
  target.successCount += value.successCount ?? 0n;
  target.totalLatencyMs += value.totalLatencyMs ?? 0n;
  target.ttftSumMs += value.ttftSumMs ?? 0n;
  target.ttftCount += value.ttftCount ?? 0n;
  target.outputTokens += value.outputTokens ?? 0n;
  target.generationMs += value.generationMs ?? 0n;
}

function mergeMetricBucket(target: Map<string, MetricBucket>, bucket: MetricBucket): void {
  if (bucket.counters.requestCount === 0n) return;
  const key = metricKey(bucket.model, bucket.group, bucket.bucketTs);
  const current = target.get(key);
  if (current === undefined) {
    target.set(key, { ...bucket, counters: { ...bucket.counters } });
    return;
  }
  addMetricCounters(current.counters, bucket.counters);
}

function mergeModelBucket(target: Map<string, Map<number, MetricCounters>>, model: string, bucketTs: bigint, counters: MetricCounters): void {
  if (counters.requestCount === 0n) return;
  mergeModelCounters(target, model, Number(bucketTs), counters);
}

function mergeModelCounters(target: Map<string, Map<number, MetricCounters>>, model: string, bucketTs: number, counters: Partial<MetricCounters>): void {
  if ((counters.requestCount ?? 0n) === 0n) return;
  const buckets = target.get(model) ?? new Map<number, MetricCounters>();
  const current = buckets.get(bucketTs) ?? emptyCounters();
  addMetricCounters(current, counters);
  buckets.set(bucketTs, current);
  target.set(model, buckets);
}

function buildMetricQueryResult(model: string, merged: Map<string, MetricBucket>, start: bigint, end: bigint): MetricQueryResult {
  const groups = new Map<string, Map<bigint, MetricCounters>>();
  const modelBuckets = new Map<bigint, MetricCounters>();
  for (const bucket of merged.values()) {
    if (bucket.counters.requestCount === 0n) continue;
    const buckets = groups.get(bucket.group) ?? new Map<bigint, MetricCounters>();
    const groupCounters = buckets.get(bucket.bucketTs) ?? emptyCounters();
    addMetricCounters(groupCounters, bucket.counters);
    buckets.set(bucket.bucketTs, groupCounters);
    groups.set(bucket.group, buckets);
    const modelCounters = modelBuckets.get(bucket.bucketTs) ?? emptyCounters();
    addMetricCounters(modelCounters, bucket.counters);
    modelBuckets.set(bucket.bucketTs, modelCounters);
  }
  const all = emptyCounters();
  const results: MetricGroupResult[] = [];
  for (const group of [...groups.keys()].sort()) {
    const buckets = groups.get(group)!;
    const total = emptyCounters();
    const series = [...buckets.keys()].sort((a, b) => a < b ? -1 : a > b ? 1 : 0).map((ts) => metricBucketPoint(ts, buckets.get(ts)!));
    for (const counters of buckets.values()) addMetricCounters(total, counters);
    addMetricCounters(all, total);
    results.push({
      group,
      avg_ttft_ms: average(total.ttftSumMs, total.ttftCount),
      avg_latency_ms: average(total.totalLatencyMs, total.requestCount),
      success_rate: roundedRate(total),
      avg_tps: roundedTps(total),
      series,
    });
  }
  const series = [...modelBuckets.keys()].sort((a, b) => a < b ? -1 : a > b ? 1 : 0).map((ts) => metricBucketPoint(ts, modelBuckets.get(ts)!));
  return {
    model_name: model,
    series_schema: SERIES_SCHEMA,
    summary: summarizeMetric(all),
    series,
    window_start: Number(start),
    window_end: Number(end),
    groups: results,
  };
}

function recentSuccessSeries(buckets: Map<number, MetricCounters>): MetricSuccessPoint[] {
  const hourly = new Map<number, MetricCounters>();
  for (const [ts, counters] of buckets) {
    const hour = ts - ts % 3600;
    const current = hourly.get(hour) ?? emptyCounters();
    current.requestCount += counters.requestCount;
    current.successCount += counters.successCount;
    hourly.set(hour, current);
  }
  return [...hourly.keys()].sort((a, b) => a - b).map((ts) => ({
    ts,
    success_rate: roundedRate(hourly.get(ts)!),
  }));
}

function metricBucketPoint(ts: bigint, counters: MetricCounters): MetricBucketPoint {
  return {
    ts: Number(ts),
    avg_ttft_ms: average(counters.ttftSumMs, counters.ttftCount),
    avg_latency_ms: average(counters.totalLatencyMs, counters.requestCount),
    success_rate: roundedRate(counters),
    avg_tps: roundedTps(counters),
  };
}

function average(sum: bigint, count: bigint): number {
  return count <= 0n ? 0 : Number(sum / count);
}

function roundedRate(counters: MetricCounters): number {
  return counters.requestCount <= 0n ? 0 : Math.round(Number(counters.successCount) / Number(counters.requestCount) * 10_000) / 100;
}

function roundedTps(counters: MetricCounters): number {
  return counters.outputTokens <= 0n || counters.generationMs <= 0n
    ? 0
    : Math.round(Number(counters.outputTokens) * 100_000 / Number(counters.generationMs)) / 100;
}

function summarizeMetric(counters: MetricCounters): MetricSummary | null {
  if (counters.requestCount <= 0n) return null;
  return {
    avg_latency_ms: average(counters.totalLatencyMs, counters.requestCount),
    success_rate: roundedRate(counters),
    avg_tps: roundedTps(counters),
  };
}

function emptyCounters(): MetricCounters {
  return {
    requestCount: 0n,
    successCount: 0n,
    totalLatencyMs: 0n,
    ttftSumMs: 0n,
    ttftCount: 0n,
    outputTokens: 0n,
    generationMs: 0n,
  };
}

function bucketStart(ts: bigint, bucketTime: string): bigint {
  const seconds = bucketTime === 'minute' ? 60n : bucketTime === '5min' ? 300n : 3600n;
  return ts - ts % seconds;
}

function metricKey(model: string, group: string, bucketTs: bigint): string {
  return `${model}\u0000${group}\u0000${bucketTs}`;
}

function redisMetricKey(model: string, group: string, bucketTs: bigint): string {
  return `perf:${model}:${group}:${bucketTs}`;
}
