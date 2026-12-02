import { Injectable, OnModuleDestroy, Optional } from '@nestjs/common';
import type { ClickHouseClient } from '@clickhouse/client';
import Redis from 'ioredis';

import type { Channel, PrismaClient } from '../../generated/sqlite';
import { ROLE_ROOT_USER } from '../common/constants';
import { marshal, unmarshal } from '../common/json';
import { logText } from '../common/log-text';
import { sysError } from '../common/sys-log';
import { messageText, newMessage, type Message } from '../common/message';
import { loadEnv, type ServerEnv } from '../config/env';
import { DatabaseService } from '../db/database';
import type { DatabaseEngine } from '../db/dsn';
import { quoteIdentifier } from '../model/sql-lock';
import type { Usage } from '../relaykit/dto/openai-response';
import type { RelayTokenRecord } from '../model/relay-token';
import type { PreparedBilling, Settlement } from './billing-session';
import { ChannelAffinityService, type ChannelAffinityMatch } from './channel-affinity';
import { QuotaDataService } from './quota-data';
import type { RelayAccess } from './relay-access';
import type { RequestPluginAdminStep, RequestPluginPublicRecord } from './request-plugin';
import type { ConversionDiagnostic } from '../relaykit/types/conversion';

export interface ConsumeLogEntry {
  access: Pick<RelayAccess, 'user' | 'group' | 'clientIp'> & {
    token: Pick<RelayTokenRecord, 'id' | 'name'>;
  };
  prepared: PreparedBilling;
  settlement: Settlement;
  channel: Channel;
  requestedModel: string;
  upstreamModel: string;
  isStream: boolean;
  requestId: string;
  upstreamRequestId: string;
  useTimeSeconds: number;
  firstResponseMs?: number;
  requestPath: string;
  affinity?: ChannelAffinityMatch | null;
  relayFormat?: string;
  multiKey?: { isMultiKey: boolean; index: number };
  content?: Message[];
  adminRejectReason?: string;
  requestPlugins?: {
    record: RequestPluginPublicRecord[];
    steps: RequestPluginAdminStep[];
  };
  conversionDiagnostics?: ConversionDiagnostic[];
  conversionDiagnosticsTruncated?: boolean;
}

interface ConsumeLogRow {
  user_id: bigint;
  created_at: bigint;
  type: bigint;
  content: string;
  username: string;
  token_name: string;
  model_name: string;
  quota: bigint;
  prompt_tokens: bigint;
  completion_tokens: bigint;
  use_time: bigint;
  is_stream: boolean;
  channel_id: bigint;
  token_id: bigint;
  group: string;
  ip: string;
  request_id: string;
  upstream_request_id: string;
  other: string;
}

@Injectable()
export class ConsumeLogService {
  constructor(
    private readonly database: DatabaseService,
    private readonly affinity: ChannelAffinityService,
    private readonly quotaData: QuotaDataService,
  ) {}

  async record(entry: ConsumeLogEntry): Promise<void> {
    await this.affinity.observeUsage(
      entry.affinity ?? null,
      entry.settlement.observedUsage ?? null,
      entry.relayFormat ?? '',
    );
    if (!this.quotaData.consumeLogEnabled()) return;
    const row = consumeLogRow(entry);
    try {
      if (this.database.clickHouseLog !== null) {
        await this.database.clickHouseLog.insert({
          table: 'logs',
          format: 'JSONEachRow',
          values: [{
            user_id: Number(row.user_id),
            created_at: Number(row.created_at),
            type: Number(row.type),
            content: row.content,
            username: row.username,
            token_name: row.token_name,
            model_name: row.model_name,
            quota: Number(row.quota),
            prompt_tokens: Number(row.prompt_tokens),
            completion_tokens: Number(row.completion_tokens),
            use_time: Number(row.use_time),
            is_stream: row.is_stream ? 1 : 0,
            channel_id: Number(row.channel_id),
            token_id: Number(row.token_id),
            group: row.group,
            ip: row.ip,
            request_id: row.request_id,
            upstream_request_id: row.upstream_request_id,
            other: unmarshal(row.other) as Record<string, unknown>,
          }],
        });
      } else if (this.database.separateLogDatabase) {
        if (this.database.log === null) throw new Error('log database is unavailable');
        await this.database.log.log.create({ data: row });
      } else {
        await this.database.main.log.create({ data: row });
      }
    } catch (error) {
      sysError(`failed to record consume log: ${error instanceof Error ? error.message : String(error)}`);
    }
    const usage = entry.settlement.billingUsage;
    this.quotaData.record({
      userId: entry.access.user.id,
      username: entry.access.user.username,
      modelName: entry.requestedModel,
      quota: entry.settlement.quota,
      createdAt: row.created_at,
      tokenUsed: entry.settlement.promptTokens + entry.settlement.completionTokens,
      cacheReadTokens: BigInt(cachedTokens(usage)),
      cacheCreationTokens: BigInt(cacheWriteTokens(usage)),
      group: entry.access.group,
      tokenId: entry.access.token.id,
      channelId: entry.channel.id,
    });
  }
}

function consumeLogRow(entry: ConsumeLogEntry): ConsumeLogRow {
  const pricing = entry.prepared.pricing;
  const usage = entry.settlement.billingUsage;
  const { quota_saturation: saturation, ...billingInfo } = entry.settlement.logInfo;
  const publicInfo: Record<string, unknown> = {
    model_ratio: pricing.kind === 'token' ? pricing.legacy.modelRatio : 0,
    group_ratio: pricing.groupRatio,
    completion_ratio: pricing.kind === 'token' ? pricing.legacy.completionRatio : 0,
    cache_tokens: cachedTokens(usage),
    cache_ratio: pricing.kind === 'token' ? pricing.legacy.cacheRatio : 0,
    model_price: pricing.kind === 'request' ? pricing.price : 0,
    user_group_ratio: pricing.groupRatio,
    request_path: entry.requestPath,
    ...billingInfo,
  };
  if (entry.firstResponseMs !== undefined) publicInfo.frt = entry.firstResponseMs;
  const imageContent = imageLogContent(entry);
  const contentParts = entry.content ?? imageContent;
  if (contentParts.length > 0) publicInfo.content_parts = contentParts;
  if (entry.settlement.imageCount !== null) publicInfo.image_count = entry.settlement.imageCount;
  if (entry.requestPlugins?.record.length) publicInfo.request_plugins = entry.requestPlugins.record;
  if (usage !== null) publicInfo.cache_write_tokens = cacheWriteTokens(usage);
  if (entry.upstreamModel !== entry.requestedModel) {
    publicInfo.is_model_mapped = true;
    publicInfo.upstream_model_name = entry.upstreamModel;
  }
  if (entry.relayFormat === 'claude') publicInfo.claude = true;
  const adminInfo: Record<string, unknown> = {
    use_channel: [entry.channel.id],
    billing_model: pricing.modelName,
  };
  if (entry.multiKey?.isMultiKey) {
    adminInfo.is_multi_key = true;
    adminInfo.multi_key_index = entry.multiKey.index;
  }
  const affinity = entry.affinity;
  if (affinity !== undefined && affinity !== null &&
    affinity.channelId !== undefined && affinity.channelId > 0 &&
    affinity.selectedGroup !== undefined) {
    adminInfo.channel_affinity = {
      reason: affinity.ruleName,
      rule_name: affinity.ruleName,
      using_group: affinity.usingGroup,
      selected_group: affinity.selectedGroup,
      model: affinity.modelName,
      request_path: affinity.requestPath,
      channel_id: affinity.channelId,
      key_source: affinity.keySourceType,
      key_key: affinity.keySourceKey,
      key_path: affinity.keySourcePath,
      key_fp: affinity.keyFingerprint,
    };
  }
  if (saturation !== null && saturation !== undefined) adminInfo.quota_saturation = saturation;
  if (entry.conversionDiagnostics !== undefined && entry.conversionDiagnostics.length > 0) {
    adminInfo.conversion_diagnostics = entry.conversionDiagnostics;
  }
  if (entry.conversionDiagnosticsTruncated === true) adminInfo.conversion_diagnostics_truncated = true;
  if (entry.requestPlugins?.steps.length) adminInfo.request_plugins = entry.requestPlugins.steps;
  if (entry.adminRejectReason !== undefined && entry.adminRejectReason !== '') {
    adminInfo.reject_reason = entry.adminRejectReason;
  }

  return {
    user_id: BigInt(entry.access.user.id),
    created_at: BigInt(Math.floor(Date.now() / 1000)),
    type: 2n,
    content: contentParts.map(messageText).join(', '),
    username: entry.access.user.username,
    token_name: entry.access.token.name,
    model_name: entry.requestedModel,
    quota: BigInt(entry.settlement.quota),
    prompt_tokens: BigInt(entry.settlement.promptTokens),
    completion_tokens: BigInt(entry.settlement.completionTokens),
    use_time: BigInt(Math.max(0, Math.floor(entry.useTimeSeconds))),
    is_stream: entry.isStream,
    channel_id: BigInt(entry.channel.id),
    token_id: BigInt(entry.access.token.id),
    group: entry.access.group,
    ip: recordIp(entry.access.user.setting) ? entry.access.clientIp : '',
    request_id: entry.requestId,
    upstream_request_id: entry.upstreamRequestId,
    other: marshal({ ...publicInfo, admin_info: adminInfo }),
  };
}

function imageLogContent(entry: ConsumeLogEntry): Message[] {
  if (entry.prepared.imageCount === null || entry.prepared.requestInput.body === null) return [];
  const body = entry.prepared.requestInput.body;
  const request = unmarshal(Buffer.isBuffer(body) ? body.toString('utf8') : body) as Record<string, unknown>;
  const parts: Message[] = [];
  if (typeof request.size === 'string' && request.size !== '') {
    parts.push(newMessage('Size {{size}}', { size: request.size }));
  }
  const quality = typeof request.quality === 'string' && request.quality !== '' ? request.quality : 'standard';
  parts.push(newMessage('Quality {{quality}}', { quality }));
  if (entry.settlement.imageCount !== null && entry.settlement.imageCount > 0) {
    parts.push(newMessage('Image count {{count}}', { count: entry.settlement.imageCount }));
  }
  return parts;
}

function cachedTokens(usage: Usage | null): number {
  if (usage === null) return 0;
  return Math.max(usage.promptCacheHitTokens, usage.promptTokensDetails.cachedTokens);
}

function cacheWriteTokens(usage: Usage | null): number {
  if (usage === null) return 0;
  return Math.max(
    usage.promptTokensDetails.cacheWriteTokens,
    usage.promptTokensDetails.cachedCreationTokens,
    usage.claudeCacheCreation5mTokens + usage.claudeCacheCreation1hTokens,
  );
}

function recordIp(setting: string): boolean {
  try {
    const parsed = unmarshal(setting);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) &&
      (parsed as Record<string, unknown>).record_ip_log === true;
  } catch {
    return false;
  }
}

/* -------------------------------------------------------------------------- */
/* Usage-log reads — the query half of `model/log.go`.                         */
/* -------------------------------------------------------------------------- */

/** `common.MaxRecentItems` — the row cap of the token-key log readout. */
const MAX_RECENT_ITEMS = 1000;

/** `model/log.go:81` `LogTypeConsume` — the only type the statistics count. */
export const LOG_TYPE_CONSUME = 2;

/** `model/log.go:59` `Log` — the columns a log row exposes to the console. */
const LOG_COLUMNS = [
  'id', 'user_id', 'created_at', 'type', 'content', 'username', 'token_name',
  'model_name', 'quota', 'prompt_tokens', 'completion_tokens', 'use_time',
  'is_stream', 'channel_id', 'token_id', 'group', 'ip', 'request_id',
  'upstream_request_id', 'other',
];

/** Rows fetched per round trip while an export streams. */
const LOG_STREAM_BATCH = 500;

/** `model/log.go:296` `LogFilter`. `username` and `channel` are administrator filters. */
export interface LogFilter {
  type: number;
  startTimestamp: number;
  endTimestamp: number;
  modelName: string;
  username: string;
  tokenName: string;
  channel: number;
  group: string;
  requestId: string;
  upstreamRequestId: string;
}

/**
 * `model/log.go:59` `Log` as JSON. The key order is the Go struct's field order
 * because the export writes one marshalled row per line and that text is the
 * contract with whoever reads the file.
 */
export interface LogView {
  id: number;
  user_id: number;
  created_at: number;
  type: number;
  content: string;
  username: string;
  token_name: string;
  model_name: string;
  quota: number;
  prompt_tokens: number;
  completion_tokens: number;
  use_time: number;
  is_stream: boolean;
  channel: number;
  channel_name: string;
  token_id: number;
  group: string;
  ip: string;
  request_id?: string;
  upstream_request_id?: string;
  other: string;
}

/** `model/log.go:682` `Stat`. */
export interface LogStat {
  quota: number;
  rpm: number;
  tpm: number;
}

/** The audience a log row is projected for — `model/log_other.go:28`. */
export type LogOtherVisibility = 'user' | 'admin' | 'root';

/** `model/log_other.go:13-15` and `:21` — the privileged and legacy keys. */
const LOG_OTHER_ADMIN_INFO = 'admin_info';
const LOG_OTHER_ROOT_INFO = 'root_info';
const LOG_OTHER_AUDIT_INFO = 'audit_info';
const LEGACY_SENSITIVE_LOG_OTHER_KEYS = ['channel_id', 'channel_name', 'channel_type', 'reject_reason'];

/** A failure whose text the console translates, carrying Go's `*common.Message`. */
export class LogQueryError extends Error {
  constructor(readonly detail: Message) {
    super(messageText(detail));
    this.name = 'LogQueryError';
  }
}

/**
 * `model/log_other.go:232` `formatLogOtherJSON` — the role projection of a
 * usage log's `other` column.
 *
 * An untouched document is returned as the stored text, exactly as Go does, so a
 * root view never rewrites bytes it did not change. When keys are stripped the
 * document is re-encoded: unlike Go, which keeps every untouched value as a
 * `json.RawMessage`, this port round-trips it through the JSON parser, so an
 * integer beyond 2^53 inside `other` loses precision on a stripped row only.
 */
export function formatLogOtherJson(value: string, visibility: LogOtherVisibility): string {
  if (value === '') return '';
  const parsed = parseJsonObject(value);
  if (parsed === null) return visibility === 'root' ? value : '{}';
  let changed = false;
  if (visibility === 'user') {
    for (const key of [LOG_OTHER_ADMIN_INFO, LOG_OTHER_ROOT_INFO, LOG_OTHER_AUDIT_INFO, ...LEGACY_SENSITIVE_LOG_OTHER_KEYS]) {
      if (key in parsed) {
        delete parsed[key];
        changed = true;
      }
    }
  } else {
    changed = normalizeLegacyRejectReason(parsed);
    if (visibility === 'admin' && LOG_OTHER_ROOT_INFO in parsed) {
      delete parsed[LOG_OTHER_ROOT_INFO];
      changed = true;
    }
  }
  if (!changed) return value;
  try {
    return marshal(parsed, true);
  } catch {
    return visibility === 'root' ? value : '{}';
  }
}

/** `model/log_other.go:204` `normalizeLegacyRejectReason`. */
function normalizeLegacyRejectReason(values: Record<string, unknown>): boolean {
  if (!('reject_reason' in values)) return false;
  const stored = values[LOG_OTHER_ADMIN_INFO];
  const adminInfo = parseJsonObject(typeof stored === 'string' ? stored : marshal(stored ?? {})) ?? {};
  if (!('reject_reason' in adminInfo)) adminInfo['reject_reason'] = values['reject_reason'];
  values[LOG_OTHER_ADMIN_INFO] = adminInfo;
  delete values['reject_reason'];
  return true;
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = unmarshal(text);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** One `WHERE` condition with its bound values, shared by both log engines. */
interface SqlFragment {
  sql: string;
  args: unknown[];
}

/**
 * A `logs` ordering and the keyset cursor that reproduces it: `id` when the
 * table has usable ids, the `(created_at, request_id)` pair for ClickHouse,
 * whose rows all carry id 0.
 */
interface LogOrder {
  sql: string;
  cursor: 'id' | 'created_at_id' | 'created_at_request_id';
}

/** `model/log.go` — the usage-log queries for the list, statistics and export. */
@Injectable()
export class LogQueryService implements OnModuleDestroy {
  private readonly env: ServerEnv;
  /** `service/log_export.go:29` `logExportLocks` — the in-process export gate. */
  private readonly runningExports = new Set<number>();
  private readonly redisOwner = `n${Math.floor(Math.random() * 1e16).toString(36)}`;
  private redis: Redis | null = null;

  constructor(
    private readonly database: DatabaseService,
    @Optional() env?: ServerEnv,
  ) {
    this.env = env ?? loadEnv();
  }

  onModuleDestroy(): void {
    this.redis?.disconnect();
    this.redis = null;
  }

  /** `model/log.go:547` `GetAllLogs` — every user's logs, newest first. */
  async listAll(filter: LogFilter, startIdx: number, num: number): Promise<{ items: LogView[]; total: number }> {
    const fragments = this.filterFragments(filter);
    const total = await this.count(fragments);
    const rows = await this.select(fragments, this.listOrder(false), num, startIdx);
    const items = rows.map((row) => this.toView(row));
    // `model/log.go:581` `assignDisplayLogIds`: ClickHouse rows carry no
    // meaningful id, so the page position becomes the displayed one.
    if (this.engine === 'clickhouse') items.forEach((item, index) => { item.id = startIdx + index + 1; });
    await this.attachChannelNames(items);
    return { items, total };
  }

  /** `model/log.go:601` `GetUserLogs` — one user's own logs, newest first. */
  async listUser(userId: number, filter: LogFilter, startIdx: number, num: number): Promise<{ items: LogView[]; total: number }> {
    const fragments = this.userFragments(userId, filter);
    let total: number;
    try {
      // Go writes `Limit(logSearchCountLimit)` before `Count`, which a single-row
      // aggregate ignores in all four engines, so the bound is the plain count.
      total = await this.count(fragments);
    } catch (error) {
      this.reportFailure('failed to count user logs', error);
      throw new LogQueryError(newMessage('Failed to query logs'));
    }
    let rows: Record<string, unknown>[];
    try {
      rows = await this.select(fragments, this.listOrder(true), num, startIdx);
    } catch (error) {
      this.reportFailure('failed to search user logs', error);
      throw new LogQueryError(newMessage('Failed to query logs'));
    }
    const items = rows.map((row) => this.toUserView(row));
    items.forEach((item, index) => { item.id = startIdx + index + 1; });
    return { items, total };
  }

  /** `model/log.go:139` `GetLogByTokenId` — the newest logs a token produced. */
  async listByTokenId(tokenId: number): Promise<LogView[]> {
    const fragments: SqlFragment[] = [{ sql: 'token_id = ?', args: [BigInt(tokenId)] }];
    const rows = await this.select(fragments, this.listOrder(true), MAX_RECENT_ITEMS, 0);
    const items = rows.map((row) => this.toUserView(row));
    items.forEach((item, index) => { item.id = index + 1; });
    return items;
  }

  /** `model/log.go:701` `SumUsedQuota` — quota over the range, rpm/tpm over the last minute. */
  async stat(input: {
    logType: number;
    startTimestamp: number;
    endTimestamp: number;
    modelName: string;
    username: string;
    tokenName: string;
    channel: number;
    group: string;
  }): Promise<LogStat> {
    const like = this.textConditions(input.modelName, input.username);
    const shared: SqlFragment[] = [
      ...like.username,
      ...like.model,
      ...(input.tokenName === '' ? [] : [{ sql: 'token_name = ?', args: [input.tokenName] }]),
      ...(input.channel === 0 ? [] : [{ sql: 'channel_id = ?', args: [BigInt(input.channel)] }]),
      ...(input.group === '' ? [] : [{ sql: `${this.column('group')} = ?`, args: [input.group] }]),
    ];
    const quotaFragments = [
      ...shared,
      ...(input.startTimestamp === 0 ? [] : [{ sql: 'created_at >= ?', args: [BigInt(input.startTimestamp)] }]),
      ...(input.endTimestamp === 0 ? [] : [{ sql: 'created_at <= ?', args: [BigInt(input.endTimestamp)] }]),
      { sql: 'type = ?', args: [BigInt(LOG_TYPE_CONSUME)] },
    ];
    // `model/log.go:739` — rpm and tpm are a fixed 60-second window, never the
    // caller's range, so the dashboard rate readouts stay comparable.
    const rateFragments = [
      ...shared,
      { sql: 'created_at >= ?', args: [BigInt(Math.floor(Date.now() / 1000) - 60)] },
      { sql: 'type = ?', args: [BigInt(LOG_TYPE_CONSUME)] },
    ];
    let quota = 0;
    let rpm = 0;
    let tpm = 0;
    try {
      const rows = await this.select(
        quotaFragments,
        null,
        0,
        0,
        `COALESCE(SUM(quota), 0) AS ${this.alias('quota')}`,
      );
      quota = asNumber(rows[0]?.['quota']);
    } catch (error) {
      this.reportFailure('failed to query log stat', error);
      throw new LogQueryError(newMessage('Failed to query statistics'));
    }
    try {
      const rows = await this.select(
        rateFragments,
        null,
        0,
        0,
        `COUNT(*) AS ${this.alias('rpm')}, COALESCE(SUM(prompt_tokens), 0) + COALESCE(SUM(completion_tokens), 0) AS ${this.alias('tpm')}`,
      );
      rpm = asNumber(rows[0]?.['rpm']);
      tpm = asNumber(rows[0]?.['tpm']);
    } catch (error) {
      this.reportFailure('failed to query rpm/tpm stat', error);
      throw new LogQueryError(newMessage('Failed to query statistics'));
    }
    return { quota, rpm, tpm };
  }

  /**
   * `model/log.go:622` `StreamAllLogs` — every log an administrator's role may
   * see, newest first, in batches so an export never holds the result.
   * `onRow` returning `false` stops the walk, which is how a disconnected
   * client ends the stream.
   */
  async streamAll(filter: LogFilter, role: number, onRow: (log: LogView) => Promise<boolean> | boolean): Promise<void> {
    const visibility: LogOtherVisibility = role >= ROLE_ROOT_USER ? 'root' : 'admin';
    const names = new Map<number, string>();
    await this.walk(this.filterFragments(filter), this.listOrder(false), async (row) => {
      const view = this.toView(row);
      if (view.channel !== 0 && !names.has(view.channel)) {
        const [channel] = await this.database.main.channel.findMany({
          where: { id: view.channel },
          select: { name: true },
        });
        names.set(view.channel, channel?.name ?? '');
      }
      view.channel_name = names.get(view.channel) ?? '';
      view.other = formatLogOtherJson(view.other, visibility);
      return onRow(view);
    });
  }

  /** `model/log.go:652` `StreamUserLogs` — one user's logs, shaped like the user list. */
  async streamUser(userId: number, filter: LogFilter, onRow: (log: LogView) => Promise<boolean> | boolean): Promise<void> {
    let count = 0;
    await this.walk(this.userFragments(userId, filter), this.listOrder(true), async (row) => {
      count += 1;
      const view = this.toUserView(row);
      view.id = count;
      return onRow(view);
    });
  }

  /**
   * `service/log_export.go:33` `AcquireLogExportLock` — one export per user at a
   * time. With Redis the reservation spans nodes and lapses within a minute if
   * this process dies; without it the gate is this process's own set.
   */
  async acquireExportLock(userId: number): Promise<
    { kind: 'acquired'; release: () => void } | { kind: 'busy' } | { kind: 'error'; error: unknown }
  > {
    if (this.env.cache.redisConnString === '') {
      if (this.runningExports.has(userId)) return { kind: 'busy' };
      this.runningExports.add(userId);
      return { kind: 'acquired', release: () => { this.runningExports.delete(userId); } };
    }
    const client = this.exportRedis();
    const key = `log_export:${userId}`;
    try {
      const acquired = await client.set(key, this.redisOwner, 'PX', 60_000, 'NX');
      if (acquired !== 'OK') return { kind: 'busy' };
      const renew = setInterval(() => {
        void client.eval(LOG_EXPORT_RENEW_SCRIPT, 1, key, this.redisOwner, 60_000).catch(() => undefined);
      }, 20_000);
      renew.unref();
      return {
        kind: 'acquired',
        release: () => {
          clearInterval(renew);
          void client.eval(LOG_EXPORT_RELEASE_SCRIPT, 1, key, this.redisOwner).catch(() => undefined);
        },
      };
    } catch (error) {
      return { kind: 'error', error };
    }
  }

  private exportRedis(): Redis {
    if (this.redis === null) {
      this.redis = new Redis(this.env.cache.redisConnString, {
        lazyConnect: true,
        connectTimeout: 5000,
        commandTimeout: 5000,
        enableOfflineQueue: false,
        maxRetriesPerRequest: 1,
      });
      this.redis.on('error', (error: Error) => {
        sysError(logText('log export redis error: %s', error.name));
      });
    }
    return this.redis;
  }

  private get engine(): DatabaseEngine {
    return this.database.logSource.engine;
  }

  /** The owner's own rows plus the shared filter — `model/log.go:602`. */
  private userFragments(userId: number, filter: LogFilter): SqlFragment[] {
    return [{ sql: 'user_id = ?', args: [BigInt(userId)] }, ...this.filterFragments(filter)];
  }

  /** `model/log.go:493` `LogFilter.apply`, without the table prefix a single-table query does not need. */
  private filterFragments(filter: LogFilter): SqlFragment[] {
    const like = this.textConditions(filter.modelName, filter.username);
    return [
      ...(filter.type === 0 ? [] : [{ sql: 'type = ?', args: [BigInt(filter.type)] }]),
      ...like.model,
      ...like.username,
      ...(filter.tokenName === '' ? [] : [{ sql: 'token_name = ?', args: [filter.tokenName] }]),
      ...(filter.requestId === '' ? [] : [{ sql: 'request_id = ?', args: [filter.requestId] }]),
      ...(filter.upstreamRequestId === '' ? [] : [{ sql: 'upstream_request_id = ?', args: [filter.upstreamRequestId] }]),
      ...(filter.startTimestamp === 0 ? [] : [{ sql: 'created_at >= ?', args: [BigInt(filter.startTimestamp)] }]),
      ...(filter.endTimestamp === 0 ? [] : [{ sql: 'created_at <= ?', args: [BigInt(filter.endTimestamp)] }]),
      ...(filter.channel === 0 ? [] : [{ sql: 'channel_id = ?', args: [BigInt(filter.channel)] }]),
      ...(filter.group === '' ? [] : [{ sql: `${this.column('group')} = ?`, args: [filter.group] }]),
    ];
  }

  /**
   * `model/log.go:17` `applyExplicitLogTextFilter` — a plain value matches
   * exactly, a value with `%` becomes an escaped `LIKE` pattern.
   */
  private textConditions(modelName: string, username: string): { model: SqlFragment[]; username: SqlFragment[] } {
    return { model: this.textCondition('model_name', modelName), username: this.textCondition('username', username) };
  }

  private textCondition(column: string, value: string): SqlFragment[] {
    if (value === '') return [];
    if (!value.includes('%')) return [{ sql: `${this.column(column)} = ?`, args: [value] }];
    if (this.engine === 'clickhouse') {
      return [{ sql: `${this.column(column)} LIKE ?`, args: [sanitizeClickHouseLikePattern(value)] }];
    }
    return [{ sql: `${this.column(column)} LIKE ? ESCAPE '!'`, args: [sanitizeLikePattern(value)] }];
  }

  /** `model/log.go:553` — the paged order; ClickHouse has no usable id column. */
  private listOrder(self: boolean): LogOrder {
    if (this.engine === 'clickhouse') {
      return { sql: 'created_at DESC, request_id DESC', cursor: 'created_at_request_id' };
    }
    return self
      ? { sql: 'id DESC', cursor: 'id' }
      : { sql: 'created_at DESC, id DESC', cursor: 'created_at_id' };
  }

  private column(name: string): string {
    return name === 'group' ? quoteIdentifier(this.engine, name) : name;
  }

  /** A result alias whose spelling survives each engine's identifier rules. */
  private alias(name: string): string {
    return quoteIdentifier(this.engine, name);
  }

  private async select(
    fragments: SqlFragment[],
    order: LogOrder | null,
    limit: number,
    offset: number,
    columns: string = LOG_COLUMNS.map((name) => this.column(name)).join(', '),
  ): Promise<Record<string, unknown>[]> {
    const args = fragments.flatMap((fragment) => fragment.args);
    const tail = [
      order === null ? '' : `ORDER BY ${order.sql}`,
      limit > 0 ? `LIMIT ${Math.trunc(limit)}` : '',
      offset > 0 ? `OFFSET ${Math.trunc(offset)}` : '',
    ].filter((part) => part !== '').join(' ');
    const sql = `SELECT ${columns} FROM ${quoteIdentifier(this.engine, 'logs')}${this.where(fragments)}${tail === '' ? '' : ` ${tail}`}`;
    if (this.engine === 'clickhouse') return await this.queryClickHouse<Record<string, unknown>>(sql, args);
    const client = this.logDatabase();
    return await client.$queryRawUnsafe(
      this.engine === 'postgres' ? toPositionalPlaceholders(sql) : sql,
      ...args,
    ) as Record<string, unknown>[];
  }

  private async count(fragments: SqlFragment[]): Promise<number> {
    const rows = await this.select(fragments, null, 0, 0, `COUNT(*) AS ${this.alias('total')}`);
    return asNumber(rows[0]?.['total']);
  }

  /** The keyset walk behind an export: no offset, so inserts cannot shift rows. */
  private async walk(
    fragments: SqlFragment[],
    order: LogOrder,
    onRow: (row: Record<string, unknown>) => Promise<boolean>,
  ): Promise<void> {
    let cursor: Record<string, unknown> | null = null;
    for (;;) {
      const page = [...fragments];
      if (cursor !== null) page.push(this.cursorFragment(order.cursor, cursor));
      const rows = await this.select(page, order, LOG_STREAM_BATCH, 0);
      if (rows.length === 0) return;
      for (const row of rows) {
        if (!await onRow(row)) return;
      }
      cursor = rows[rows.length - 1] as Record<string, unknown>;
      if (rows.length < LOG_STREAM_BATCH) return;
    }
  }

  /** The strict "older than this row" condition for one ordering. */
  private cursorFragment(cursor: LogOrder['cursor'], row: Record<string, unknown>): SqlFragment {
    if (cursor === 'id') return { sql: 'id < ?', args: [BigInt(asNumber(row['id']))] };
    const createdAt = BigInt(asNumber(row['created_at']));
    if (cursor === 'created_at_request_id') {
      return {
        sql: '(created_at < ? OR (created_at = ? AND request_id < ?))',
        args: [createdAt, createdAt, String(row['request_id'] ?? '')],
      };
    }
    return {
      sql: '(created_at < ? OR (created_at = ? AND id < ?))',
      args: [createdAt, createdAt, BigInt(asNumber(row['id']))],
    };
  }

  private where(fragments: SqlFragment[]): string {
    return fragments.length === 0 ? '' : ` WHERE ${fragments.map((fragment) => fragment.sql).join(' AND ')}`;
  }

  private logDatabase(): PrismaClient {
    const client = this.database.separateLogDatabase ? this.database.log : this.database.main;
    if (client === null) throw new LogQueryError(newMessage('Failed to query logs'));
    return client as unknown as PrismaClient;
  }

  private async queryClickHouse<T>(sql: string, args: unknown[]): Promise<T[]> {
    const client = this.database.clickHouseLog;
    if (client === null) throw new LogQueryError(newMessage('Failed to query logs'));
    let index = 0;
    const params: Record<string, string> = {};
    const query = sql.replace(/\?/g, () => {
      index += 1;
      const value = args[index - 1];
      params[`p${index}`] = typeof value === 'string' ? value : String(value);
      return `{p${index}:${typeof value === 'string' ? 'String' : 'Int64'}}`;
    });
    const result = await client.query({ query, format: 'JSONEachRow', query_params: params });
    return await result.json<T>();
  }

  private toUserView(row: Record<string, unknown>): LogView {
    const view = this.toView(row);
    view.channel_name = '';
    view.other = formatLogOtherJson(view.other, 'user');
    return view;
  }

  private toView(row: Record<string, unknown>): LogView {
    const requestId = String(row['request_id'] ?? '');
    const upstreamRequestId = String(row['upstream_request_id'] ?? '');
    const view: LogView = {
      id: asNumber(row['id']),
      user_id: asNumber(row['user_id']),
      created_at: asNumber(row['created_at']),
      type: asNumber(row['type']),
      content: String(row['content'] ?? ''),
      username: String(row['username'] ?? ''),
      token_name: String(row['token_name'] ?? ''),
      model_name: String(row['model_name'] ?? ''),
      quota: asNumber(row['quota']),
      prompt_tokens: asNumber(row['prompt_tokens']),
      completion_tokens: asNumber(row['completion_tokens']),
      use_time: asNumber(row['use_time']),
      is_stream: asNumber(row['is_stream']) !== 0,
      channel: asNumber(row['channel_id']),
      channel_name: String(row['channel_name'] ?? ''),
      token_id: asNumber(row['token_id']),
      group: String(row['group'] ?? ''),
      ip: String(row['ip'] ?? ''),
      other: String(row['other'] ?? ''),
    };
    // `omitempty` on both request ids in `model/log.go:75`.
    if (requestId !== '') view.request_id = requestId;
    if (upstreamRequestId !== '') view.upstream_request_id = upstreamRequestId;
    return view;
  }

  /**
   * `model/log.go:570` — the display names of the channels a page used. The
   * gateway's memory-cache branch is not ported because this build has no
   * channel cache; reading the rows is the same answer with one extra query.
   */
  private async attachChannelNames(items: LogView[]): Promise<void> {
    const ids = [...new Set(items.map((item) => item.channel).filter((id) => id !== 0))];
    if (ids.length === 0) return;
    const channels = await this.database.main.channel.findMany({
      where: { id: { in: ids } },
      select: { id: true, name: true },
    });
    const names = new Map(channels.map((channel) => [Number(channel.id), channel.name]));
    for (const item of items) item.channel_name = names.get(item.channel) ?? '';
  }

  private reportFailure(message: string, error: unknown): void {
    sysError(logText(`${message}: %s`, error instanceof Error ? error.message : String(error)));
  }
}

/** `service/log_export.go:12` — the renew and release scripts of the lock. */
const LOG_EXPORT_RENEW_SCRIPT = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('PEXPIRE', KEYS[1], ARGV[2])
end
return 0`;
const LOG_EXPORT_RELEASE_SCRIPT = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0`;

/** `model/token.go:124` `sanitizeLikePattern` — `!` escapes, so MySQL string rules stay out of it. */
export function sanitizeLikePattern(input: string): string {
  const escaped = input.replaceAll('!', '!!').replaceAll('_', '!_');
  validateLikePattern(escaped);
  return escaped;
}

/** `model/log.go:45` `sanitizeClickHouseLikePattern` — ClickHouse escapes with a backslash. */
export function sanitizeClickHouseLikePattern(input: string): string {
  const escaped = input.replaceAll('\\', '\\\\').replaceAll('_', '\\_');
  validateLikePattern(escaped);
  return escaped;
}

/** `model/token.go:138` `validateLikePattern`. */
function validateLikePattern(input: string): void {
  if (input.includes('%%')) {
    throw new LogQueryError(newMessage('The search pattern cannot contain consecutive % wildcards'));
  }
  const wildcards = input.split('%').length - 1;
  if (wildcards > 2) {
    throw new LogQueryError(newMessage('The search pattern can contain at most 2 % wildcards'));
  }
  if (wildcards > 0 && input.replaceAll('%', '').length < 2) {
    throw new LogQueryError(newMessage('Fuzzy search keywords must be at least 2 characters long'));
  }
}

/** PostgreSQL binds by position; SQLite and MySQL bind by question mark. */
function toPositionalPlaceholders(sql: string): string {
  let index = 0;
  return sql.replace(/\?/g, () => `$${(index += 1)}`);
}

/** A raw value from any of the four engines as a JavaScript number. */
function asNumber(value: unknown): number {
  if (typeof value === 'bigint') return Number(value);
  if (typeof value === 'number') return value;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'string' && value !== '') return Number(value);
  return 0;
}
