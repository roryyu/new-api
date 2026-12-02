import { Injectable, OnModuleDestroy, OnModuleInit, Optional } from '@nestjs/common';
import { createHash } from 'node:crypto';
import Redis from 'ioredis';

import { marshal, unmarshal } from '../common/json';
import { sysError } from '../common/sys-log';
import { loadEnv, type ServerEnv } from '../config/env';
import type { Usage } from '../relaykit/dto/openai-response';
import {
  getChannelAffinitySetting,
  type ChannelAffinityKeySource,
  type ChannelAffinityRule,
} from '../setting/operation-setting/channel-affinity-setting';
import { extractAffinityJson } from './channel-affinity-json';
import { compileAffinityRegex, type AffinityRegex } from './channel-affinity-regex';

const CACHE_NAMESPACE = 'new-api:channel_affinity:v1';
const USAGE_CACHE_NAMESPACE = 'new-api:channel_affinity_usage_cache_stats:v1';

export interface ChannelAffinityContext {
  userId: number;
  tokenId: number;
  group: string;
  values: Record<string, unknown>;
  rawBody?: string;
}

export interface ChannelAffinityMatch {
  cacheKey: string;
  ttlSeconds: number;
  ruleName: string;
  sessionMode: string;
  keySourceType: string;
  keySourceKey: string;
  keySourcePath: string;
  keyFingerprint: string;
  paramOverrideTemplate?: Record<string, unknown>;
  usingGroup: string;
  modelName: string;
  requestPath: string;
  selectedGroup?: string;
  channelId?: number;
}

export interface ChannelAffinityCacheStats {
  enabled: boolean;
  total: number;
  unknown: number;
  byRuleName: Record<string, number>;
  cacheCapacity: number;
  cacheAlgo: string;
}

export interface ChannelAffinityUsageCacheStats {
  ruleName: string;
  usingGroup: string;
  keyFp: string;
  cachedTokenRateMode: string;
  hit: number;
  total: number;
  windowSeconds: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cachedTokens: number;
  promptCacheHitTokens: number;
  lastSeenAt: number;
}

interface MemoryEntry {
  channelId: number;
  expiresAt: number;
}

interface UsageMemoryEntry extends ChannelAffinityUsageCacheStats {
  expiresAt: number;
}

@Injectable()
export class ChannelAffinityService implements OnModuleInit, OnModuleDestroy {
  private readonly memory = new Map<string, MemoryEntry>();
  private readonly usageMemory = new Map<string, UsageMemoryEntry>();
  private readonly usageLocks = Array.from({ length: 64 }, () => Promise.resolve());
  private readonly regexes = new Map<string, AffinityRegex | null>();
  private redis: Redis | null;
  private cleanupTimer: NodeJS.Timeout | null = null;

  constructor(@Optional() env?: ServerEnv) {
    const config = env ?? loadEnv();
    this.redis = config.cache.redisConnString === '' ? null : new Redis(config.cache.redisConnString, {
      lazyConnect: true,
      connectTimeout: 5000,
      commandTimeout: 2000,
      enableOfflineQueue: false,
      maxRetriesPerRequest: 1,
    });
    this.redis?.on('error', (error: Error) => sysError(`Redis connection error: ${error.message}`));
  }

  async onModuleInit(): Promise<void> {
    if (this.redis !== null) {
      try {
        await this.redis.connect();
        await this.redis.ping();
      } catch (error) {
        sysError(`channel affinity Redis unavailable; using memory cache: ${error instanceof Error ? error.name : 'unknown error'}`);
        this.redis.disconnect();
        this.redis = null;
      }
    }
    this.cleanupTimer = setInterval(() => this.deleteExpired(), 60_000);
    this.cleanupTimer.unref();
  }

  async onModuleDestroy(): Promise<void> {
    if (this.cleanupTimer !== null) clearInterval(this.cleanupTimer);
    if (this.redis === null) return;
    try {
      await this.redis.quit();
    } catch {
      this.redis.disconnect();
    }
  }

  async resolve(
    model: string,
    usingGroup: string,
    requestPath: string,
    headers: Record<string, unknown>,
    body: unknown,
    context: ChannelAffinityContext,
  ): Promise<ChannelAffinityMatch | null> {
    const setting = getChannelAffinitySetting();
    if (!setting.enabled) return null;
    const userAgent = headerValue(headers, 'user-agent');
    for (const rawRule of setting.rules) {
      const rule = normalizeRule(rawRule);
      if (!matchesRegex(rule.modelRegex, model, this.regexes)) continue;
      if (rule.pathRegex.length > 0 && !matchesRegex(rule.pathRegex, requestPath, this.regexes)) continue;
      if (rule.userAgentInclude.length > 0 && !includesFold(rule.userAgentInclude, userAgent)) continue;
      const source = rule.keySources.map((candidate) => ({
        source: candidate,
        value: extractAffinityValue(candidate, headers, body, context),
      })).find((entry) => entry.value !== '');
      if (source === undefined) continue;
      if (rule.valueRegex !== '' && !matchesRegex([rule.valueRegex], source.value, this.regexes)) continue;

      const sessionMode = effectiveSessionMode(setting.sessionMode, rule);
      const ttlSeconds = affinityTTL(rule.ttlSeconds, setting.defaultTTLSeconds);
      const suffix = [
        ...(rule.includeRuleName && rule.name !== '' ? [rule.name] : []),
        ...(rule.includeModelName && model !== '' ? [model] : []),
        ...(rule.includeUsingGroup && usingGroup !== '' ? [usingGroup] : []),
        source.value,
      ].join(':');
      const match: ChannelAffinityMatch = {
        cacheKey: `${CACHE_NAMESPACE}:${suffix}`,
        ttlSeconds,
        ruleName: rule.name,
        sessionMode,
        keySourceType: source.source.type.trim(),
        keySourceKey: (source.source.key ?? '').trim(),
        keySourcePath: (source.source.path ?? '').trim(),
        keyFingerprint: createHash('sha1').update(source.value).digest('hex').slice(0, 8),
        paramOverrideTemplate: rule.paramOverrideTemplate,
        usingGroup,
        modelName: model,
        requestPath,
      };
      if (sessionMode === 'off') return match;
      try {
        const channelId = await this.get(match.cacheKey);
        if (channelId === null) return match;
        return { ...match, channelId };
      } catch (error) {
        sysError(`channel affinity cache get failed: ${error instanceof Error ? error.name : 'unknown error'}`);
        return match;
      }
    }
    return null;
  }

  async record(match: ChannelAffinityMatch, channelId: number): Promise<void> {
    const setting = getChannelAffinitySetting();
    if (!setting.enabled || channelId <= 0 || match.sessionMode === 'off') return;
    const ttlSeconds = affinityTTL(match.ttlSeconds, setting.defaultTTLSeconds);
    try {
      if (this.redis !== null) {
        await this.redis.set(match.cacheKey, String(channelId), 'EX', ttlSeconds);
        return;
      }
      this.setMemory(match.cacheKey, channelId, ttlSeconds);
    } catch (error) {
      sysError(`channel affinity cache set failed: ${error instanceof Error ? error.name : 'unknown error'}`);
    }
  }

  async clear(match: ChannelAffinityMatch): Promise<void> {
    try {
      if (this.redis !== null) await this.redis.unlink(match.cacheKey);
      else this.memory.delete(match.cacheKey);
    } catch (error) {
      sysError(`channel affinity cache delete failed: ${error instanceof Error ? error.name : 'unknown error'}`);
    }
  }

  async cacheStats(): Promise<ChannelAffinityCacheStats> {
    const setting = getChannelAffinitySetting();
    const capacity = setting.maxEntries > 0 ? setting.maxEntries : 100_000;
    const byRuleName: Record<string, number> = {};
    const rules = new Map<string, ChannelAffinityRule>();
    for (const rule of setting.rules) {
      const name = rule.name.trim();
      if (name === '' || !rule.includeRuleName) continue;
      rules.set(name, rule);
      byRuleName[name] = 0;
    }
    const keys = await this.cacheKeys();
    let unknown = 0;
    for (const key of keys) {
      const suffix = key.startsWith(`${CACHE_NAMESPACE}:`) ? key.slice(CACHE_NAMESPACE.length + 1) : '';
      const parts = suffix.split(':');
      const rule = parts.length >= 2 ? rules.get(parts[0]) : undefined;
      if (rule === undefined) {
        unknown += 1;
        continue;
      }
      const minimum = 2 + Number(rule.includeModelName) + Number(rule.includeUsingGroup);
      if (parts.length < minimum) {
        unknown += 1;
        continue;
      }
      byRuleName[parts[0]] += 1;
    }
    return {
      enabled: setting.enabled,
      total: keys.length,
      unknown,
      byRuleName,
      cacheCapacity: capacity,
      cacheAlgo: 'lru',
    };
  }

  async clearAll(): Promise<number> {
    const keys = await this.cacheKeys();
    if (keys.length === 0) return 0;
    try {
      if (this.redis !== null) await this.redis.unlink(...keys);
      else for (const key of keys) this.memory.delete(key);
    } catch (error) {
      sysError(`channel affinity cache delete many failed: ${error instanceof Error ? error.name : 'unknown error'}`);
    }
    return keys.length;
  }

  async clearByRule(ruleName: string): Promise<number> {
    const name = ruleName.trim();
    if (name === '') throw new Error('rule_name cannot be empty');
    const rule = getChannelAffinitySetting().rules.find((candidate) => candidate.name.trim() === name);
    if (rule === undefined) throw new Error('Unknown rule name');
    if (!rule.includeRuleName) {
      throw new Error('This rule does not have include_rule_name enabled, so its cache cannot be cleared by rule');
    }
    const keys = (await this.cacheKeys()).filter((key) => key.startsWith(`${CACHE_NAMESPACE}:${name}:`));
    if (keys.length === 0) return 0;
    try {
      if (this.redis !== null) await this.redis.unlink(...keys);
      else for (const key of keys) this.memory.delete(key);
    } catch (error) {
      sysError(`channel affinity cache delete by rule failed: ${error instanceof Error ? error.name : 'unknown error'}`);
    }
    return keys.length;
  }

  async observeUsage(match: ChannelAffinityMatch | null, usage: Usage | null, relayFormat: string): Promise<void> {
    if (match === null || match.ruleName === '' || match.keyFingerprint === '' || match.ttlSeconds <= 0) return;
    const mode = relayFormat === 'openai' || relayFormat === 'openai_responses' || relayFormat === 'openai_responses_compaction'
      ? 'cached_over_prompt'
      : relayFormat === 'claude' ? 'cached_over_prompt_plus_cached' : '';
    const ruleName = match.ruleName.trim();
    const usingGroup = match.usingGroup.trim();
    const keyFp = match.keyFingerprint.trim();
    if (ruleName === '' || keyFp === '') return;
    const key = usageCacheKey(ruleName, usingGroup, keyFp);
    const promptTokens = usagePromptTokens(usage);
    const completionTokens = usageCompletionTokens(usage);
    const cachedTokens = usageCachedTokens(usage);
    const promptCacheHitTokens = usage !== null && usage.promptCacheHitTokens > 0 ? usage.promptCacheHitTokens : 0;
    let hash = 2166136261;
    for (let index = 0; index < key.length; index += 1) {
      hash ^= key.charCodeAt(index);
      hash = Math.imul(hash, 16777619);
    }
    const lockIndex = (hash >>> 0) % this.usageLocks.length;
    const previousLock = this.usageLocks[lockIndex]!;
    let release!: () => void;
    const currentLock = new Promise<void>((resolve) => { release = resolve; });
    this.usageLocks[lockIndex] = previousLock.then(() => currentLock);
    try {
      await previousLock;
      if (this.redis !== null) {
        const raw = await this.redis.get(key);
        const previous = raw === null ? emptyUsageStats(ruleName, usingGroup, keyFp) : decodeUsageStats(raw);
        const next = {
          ...previous,
          cachedTokenRateMode: mode === '' ? previous.cachedTokenRateMode
            : previous.cachedTokenRateMode === '' || previous.cachedTokenRateMode === mode
              ? mode
              : 'mixed',
          hit: previous.hit + Number(cachedTokens > 0 || promptCacheHitTokens > 0),
          total: previous.total + 1,
          windowSeconds: match.ttlSeconds,
          promptTokens: previous.promptTokens + promptTokens,
          completionTokens: previous.completionTokens + completionTokens,
          totalTokens: previous.totalTokens + usageTotalTokens(usage, promptTokens, completionTokens),
          cachedTokens: previous.cachedTokens + cachedTokens,
          promptCacheHitTokens: previous.promptCacheHitTokens + promptCacheHitTokens,
          lastSeenAt: Math.floor(Date.now() / 1000),
        };
        await this.redis.set(key, marshal({
          cached_token_rate_mode: next.cachedTokenRateMode,
          hit: next.hit,
          total: next.total,
          window_seconds: next.windowSeconds,
          prompt_tokens: next.promptTokens,
          completion_tokens: next.completionTokens,
          total_tokens: next.totalTokens,
          cached_tokens: next.cachedTokens,
          prompt_cache_hit_tokens: next.promptCacheHitTokens,
          last_seen_at: next.lastSeenAt,
        }), 'EX', match.ttlSeconds);
        return;
      }
      const now = Date.now();
      const previous = this.usageMemory.get(key);
      const stats = previous === undefined || previous.expiresAt <= now
        ? emptyUsageStats(ruleName, usingGroup, keyFp)
        : previous;
      const next: UsageMemoryEntry = {
        ...stats,
        cachedTokenRateMode: mode === '' ? stats.cachedTokenRateMode
          : stats.cachedTokenRateMode === '' || stats.cachedTokenRateMode === mode
            ? mode
            : 'mixed',
        hit: stats.hit + Number(cachedTokens > 0 || promptCacheHitTokens > 0),
        total: stats.total + 1,
        windowSeconds: match.ttlSeconds,
        promptTokens: stats.promptTokens + promptTokens,
        completionTokens: stats.completionTokens + completionTokens,
        totalTokens: stats.totalTokens + usageTotalTokens(usage, promptTokens, completionTokens),
        cachedTokens: stats.cachedTokens + cachedTokens,
        promptCacheHitTokens: stats.promptCacheHitTokens + promptCacheHitTokens,
        lastSeenAt: Math.floor(now / 1000),
        expiresAt: now + match.ttlSeconds * 1000,
      };
      const setting = getChannelAffinitySetting();
      const capacity = setting.maxEntries > 0 ? setting.maxEntries : 100_000;
      this.usageMemory.delete(key);
      while (this.usageMemory.size >= capacity) {
        const oldest = this.usageMemory.keys().next().value;
        if (oldest === undefined) break;
        this.usageMemory.delete(oldest);
      }
      this.usageMemory.set(key, next);
    } catch (error) {
      sysError(`channel affinity usage cache update failed: ${error instanceof Error ? error.name : 'unknown error'}`);
    } finally {
      release();
    }
  }

  async usageStats(ruleName: string, usingGroup: string, keyFp: string): Promise<ChannelAffinityUsageCacheStats> {
    const name = ruleName.trim();
    const group = usingGroup.trim();
    const fingerprint = keyFp.trim();
    const empty = emptyUsageStats(name, group, fingerprint);
    if (name === '' || fingerprint === '') return empty;
    const key = usageCacheKey(name, group, fingerprint);
    try {
      if (this.redis !== null) {
        const raw = await this.redis.get(key);
        return raw === null ? empty : { ...decodeUsageStats(raw), ruleName: name, usingGroup: group, keyFp: fingerprint };
      }
      const entry = this.usageMemory.get(key);
      if (entry === undefined || entry.expiresAt <= Date.now()) {
        this.usageMemory.delete(key);
        return empty;
      }
      const { expiresAt: _expiresAt, ...stats } = entry;
      this.usageMemory.delete(key);
      this.usageMemory.set(key, entry);
      return stats;
    } catch (error) {
      sysError(`channel affinity usage cache get failed: ${error instanceof Error ? error.name : 'unknown error'}`);
      return empty;
    }
  }

  private async cacheKeys(): Promise<string[]> {
    this.deleteExpired();
    try {
      if (this.redis !== null) {
        const keys: string[] = [];
        await new Promise<void>((resolve, reject) => {
          const stream = this.redis?.scanStream({ match: `${CACHE_NAMESPACE}:*`, count: 1000 });
          if (stream === undefined) {
            resolve();
            return;
          }
          stream.on('data', (batch: string[]) => keys.push(...batch));
          stream.on('end', () => resolve());
          stream.on('error', reject);
        });
        return keys;
      }
      return [...this.memory.keys()];
    } catch (error) {
      sysError(`channel affinity cache list keys failed: ${error instanceof Error ? error.name : 'unknown error'}`);
      return [];
    }
  }

  private async get(key: string): Promise<number | null> {
    if (this.redis !== null) {
      const value = await this.redis.get(key);
      if (value === null) return null;
      if (!/^[0-9]+$/.test(value)) throw new Error('invalid channel affinity value');
      const channelId = Number(value);
      if (!Number.isSafeInteger(channelId) || channelId <= 0) throw new Error('invalid channel affinity value');
      return channelId;
    }
    const entry = this.memory.get(key);
    if (entry === undefined) return null;
    if (entry.expiresAt <= Date.now()) {
      this.memory.delete(key);
      return null;
    }
    this.memory.delete(key);
    this.memory.set(key, entry);
    return entry.channelId;
  }

  private setMemory(key: string, channelId: number, ttlSeconds: number): void {
    const setting = getChannelAffinitySetting();
    const capacity = setting.maxEntries > 0 ? setting.maxEntries : 100_000;
    this.memory.delete(key);
    while (this.memory.size >= capacity) {
      const oldest = this.memory.keys().next().value;
      if (oldest === undefined) break;
      this.memory.delete(oldest);
    }
    this.memory.set(key, { channelId, expiresAt: Date.now() + ttlSeconds * 1000 });
  }

  private deleteExpired(): void {
    const now = Date.now();
    for (const [key, entry] of this.memory) {
      if (entry.expiresAt <= now) this.memory.delete(key);
    }
    for (const [key, entry] of this.usageMemory) {
      if (entry.expiresAt <= now) this.usageMemory.delete(key);
    }
  }
}

/**
 * A rule after `normalizeRule` fills every field the matcher reads, so the
 * optional config fields never have to be re-checked per request.
 */
type NormalizedChannelAffinityRule = Omit<ChannelAffinityRule, 'userAgentInclude' | 'sessionMode'> & {
  userAgentInclude: string[];
  sessionMode: string;
};

function normalizeRule(rule: ChannelAffinityRule): NormalizedChannelAffinityRule {
  const value = rule as unknown as Record<string, unknown>;
  const sources = value.key_sources ?? value.keySources;
  return {
    name: stringValue(value.name),
    modelRegex: stringArray(value.model_regex ?? value.modelRegex),
    pathRegex: stringArray(value.path_regex ?? value.pathRegex),
    userAgentInclude: stringArray(value.user_agent_include ?? value.userAgentInclude),
    keySources: Array.isArray(sources)
      ? sources.filter((source): source is Record<string, unknown> =>
        source !== null && typeof source === 'object' && !Array.isArray(source),
      ).map((item) => ({
        type: stringValue(item.type),
        key: stringValue(item.key),
        path: stringValue(item.path),
      }))
      : [],
    valueRegex: stringValue(value.value_regex ?? value.valueRegex),
    ttlSeconds: intValue(value.ttl_seconds ?? value.ttlSeconds),
    paramOverrideTemplate: objectValue(value.param_override_template ?? value.paramOverrideTemplate),
    skipRetryOnFailure: booleanValue(value.skip_retry_on_failure ?? value.skipRetryOnFailure),
    sessionMode: stringValue(value.session_mode ?? value.sessionMode),
    includeUsingGroup: booleanValue(value.include_using_group ?? value.includeUsingGroup),
    includeModelName: booleanValue(value.include_model_name ?? value.includeModelName),
    includeRuleName: booleanValue(value.include_rule_name ?? value.includeRuleName),
  };
}

function effectiveSessionMode(globalMode: string, rule: NormalizedChannelAffinityRule): string {
  if (rule.sessionMode === 'inherit') return globalMode === '' ? 'prefer' : globalMode;
  if (rule.sessionMode !== '') return rule.sessionMode;
  return rule.skipRetryOnFailure ? 'strict' : 'prefer';
}

function affinityTTL(ruleTTL: number, defaultTTL: number): number {
  const seconds = ruleTTL > 0 ? ruleTTL : defaultTTL > 0 ? defaultTTL : 3600;
  return Math.min(seconds, 2_147_483_647);
}

function extractAffinityValue(
  source: ChannelAffinityKeySource,
  headers: Record<string, unknown>,
  body: unknown,
  context: ChannelAffinityContext,
): string {
  if (source.type === 'context_int') {
    const key = source.key ?? '';
    if (key === '') return '';
    return contextInt(contextValue(context, key));
  }
  if (source.type === 'context_string') {
    const key = source.key ?? '';
    if (key === '') return '';
    return goTrimSpace(contextString(contextValue(context, key)));
  }
  if (source.type === 'request_header') {
    const key = source.key ?? '';
    if (key === '') return '';
    return headerValue(headers, key);
  }
  if (source.type === 'gjson') return jsonPathValue(body, source.path ?? '', context.rawBody);
  return '';
}

function contextValue(context: ChannelAffinityContext, key: string): unknown {
  if (key === 'id' || key === 'user_id') return context.userId;
  if (key === 'token_id') return context.tokenId;
  if (key === 'group' || key === 'using_group') return context.group;
  return context.values[key];
}

function jsonPathValue(body: unknown, path: string, rawBody?: string): string {
  if (path === '') return '';
  let source = rawBody;
  if (source === undefined) {
    try {
      source = marshal(body);
    } catch {
      return '';
    }
  }
  const result = extractAffinityJson(source, path);
  return result.exists ? result.text : '';
}

function matchesRegex(patterns: string[], value: string, cache: Map<string, AffinityRegex | null>): boolean {
  if (patterns.length === 0 || value === '') return false;
  for (const pattern of patterns) {
    if (pattern === '') continue;
    let regex = cache.get(pattern);
    if (regex === undefined) {
      regex = compileAffinityRegex(pattern);
      cache.set(pattern, regex);
    }
    if (regex?.test(value)) return true;
  }
  return false;
}

function includesFold(patterns: string[], value: string): boolean {
  if (patterns.length === 0 || value === '') return false;
  const lowered = goLower(value);
  return patterns.some((pattern) => {
    const normalized = goTrimSpace(pattern);
    return normalized !== '' && lowered.includes(goLower(normalized));
  });
}

function headerValue(headers: Record<string, unknown>, name: string): string {
  const lowered = name.toLowerCase();
  let value = headers[lowered];
  if (value === undefined) {
    const key = Object.keys(headers).find((candidate) => candidate.toLowerCase() === lowered);
    if (key !== undefined) value = headers[key];
  }
  if (Array.isArray(value)) return typeof value[0] === 'string' ? goTrimSpace(value[0]) : '';
  return typeof value === 'string' ? goTrimSpace(value) : '';
}

function contextString(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return Object.is(value, -0) ? '-0' : String(value);
  if (typeof value === 'bigint' || typeof value === 'boolean') return String(value);
  if (value instanceof Uint8Array) return Buffer.from(value).toString('utf8');
  return '';
}

function contextInt(value: unknown): string {
  let integer: bigint;
  if (typeof value === 'bigint') {
    integer = value;
  } else if (typeof value === 'boolean') {
    if (!value) return '';
    integer = 1n;
  } else if (typeof value === 'number') {
    if (!Number.isFinite(value)) return '';
    const truncated = Math.trunc(value);
    if (truncated <= 0 || truncated >= 9_223_372_036_854_775_808) return '';
    integer = BigInt(truncated);
  } else if (typeof value === 'string') {
    integer = parseGoInt(value);
  } else {
    return '';
  }
  return integer > 0n && integer <= 9_223_372_036_854_775_807n ? integer.toString() : '';
}

function parseGoInt(value: string): bigint {
  const source = goTrimSpace(value);
  const match = source.match(/^([+-]?)(.*)$/);
  if (match === null) return 0n;
  const negative = match[1] === '-';
  let digits = match[2];
  let radix = 10;
  if (/^0[xX]/.test(digits)) {
    radix = 16;
    digits = digits.slice(2);
    if (digits.startsWith('_')) digits = digits.slice(1);
  } else if (/^0[oO]/.test(digits)) {
    radix = 8;
    digits = digits.slice(2);
    if (digits.startsWith('_')) digits = digits.slice(1);
  } else if (/^0[bB]/.test(digits)) {
    radix = 2;
    digits = digits.slice(2);
    if (digits.startsWith('_')) digits = digits.slice(1);
  } else if (digits.length > 1 && digits.startsWith('0')) {
    radix = 8;
  }
  const validDigits = radix === 16 ? /^[0-9A-Fa-f](?:_?[0-9A-Fa-f])*$/
    : radix === 8 ? /^[0-7](?:_?[0-7])*$/ : radix === 2 ? /^[01](?:_?[01])*$/
      : /^[0-9](?:_?[0-9])*$/;
  if (!validDigits.test(digits)) return 0n;
  const normalized = digits.replace(/_/g, '');
  let integer = radix === 16 ? BigInt(`0x${normalized}`)
    : radix === 8 ? BigInt(`0o${normalized}`)
      : radix === 2 ? BigInt(`0b${normalized}`) : BigInt(normalized);
  if (negative) integer = -integer;
  const minimum = -9_223_372_036_854_775_808n;
  const maximum = 9_223_372_036_854_775_807n;
  return integer < minimum || integer > maximum ? 0n : integer;
}

function goLower(value: string): string {
  let result = '';
  for (const char of value) {
    const lowered = char.toLowerCase();
    result += lowered.length === 1 ? lowered : char === '\u0130' ? 'i' : char;
  }
  return result;
}

function goTrimSpace(value: string): string {
  return value.replace(/^[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+|[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+$/g, '');
}

function stringValue(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function intValue(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : 0;
}

function booleanValue(value: unknown): boolean {
  return value === true;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];
}

function objectValue(value: unknown): Record<string, unknown> | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  try {
    return unmarshal(marshal(value)) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

function usageCacheKey(ruleName: string, usingGroup: string, keyFp: string): string {
  return `${USAGE_CACHE_NAMESPACE}:${ruleName}\n${usingGroup}\n${keyFp}`;
}

function emptyUsageStats(ruleName: string, usingGroup: string, keyFp: string): ChannelAffinityUsageCacheStats {
  return {
    ruleName,
    usingGroup,
    keyFp,
    cachedTokenRateMode: '',
    hit: 0,
    total: 0,
    windowSeconds: 0,
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    cachedTokens: 0,
    promptCacheHitTokens: 0,
    lastSeenAt: 0,
  };
}

function decodeUsageStats(raw: string): ChannelAffinityUsageCacheStats {
  const value = unmarshal(raw);
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return emptyUsageStats('', '', '');
  const record = value as Record<string, unknown>;
  return {
    ruleName: stringValue(record.ruleName ?? record.rule_name),
    usingGroup: stringValue(record.usingGroup ?? record.using_group),
    keyFp: stringValue(record.keyFp ?? record.key_fp),
    cachedTokenRateMode: ['cached_over_prompt', 'cached_over_prompt_plus_cached', 'mixed'].includes(
      String(record.cachedTokenRateMode ?? record.cached_token_rate_mode),
    ) ? String(record.cachedTokenRateMode ?? record.cached_token_rate_mode) : '',
    hit: counterValue(record.hit),
    total: counterValue(record.total),
    windowSeconds: counterValue(record.windowSeconds ?? record.window_seconds),
    promptTokens: counterValue(record.promptTokens ?? record.prompt_tokens),
    completionTokens: counterValue(record.completionTokens ?? record.completion_tokens),
    totalTokens: counterValue(record.totalTokens ?? record.total_tokens),
    cachedTokens: counterValue(record.cachedTokens ?? record.cached_tokens),
    promptCacheHitTokens: counterValue(record.promptCacheHitTokens ?? record.prompt_cache_hit_tokens),
    lastSeenAt: counterValue(record.lastSeenAt ?? record.last_seen_at),
  };
}

function counterValue(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

function usagePromptTokens(usage: Usage | null): number {
  if (usage === null) return 0;
  return usage.promptTokens > 0 ? usage.promptTokens : usage.inputTokens;
}

function usageCompletionTokens(usage: Usage | null): number {
  if (usage === null) return 0;
  return usage.completionTokens > 0 ? usage.completionTokens : usage.outputTokens;
}

function usageTotalTokens(usage: Usage | null, promptTokens: number, completionTokens: number): number {
  if (usage === null) return 0;
  if (usage.totalTokens > 0) return usage.totalTokens;
  return promptTokens > 0 || completionTokens > 0 ? promptTokens + completionTokens : 0;
}

function usageCachedTokens(usage: Usage | null): number {
  if (usage === null) return 0;
  if (usage.promptTokensDetails?.cachedTokens > 0) return usage.promptTokensDetails.cachedTokens;
  const inputDetails = usage.inputTokensDetails;
  if (inputDetails === null || inputDetails === undefined) return 0;
  return inputDetails.cachedTokens > 0 ? inputDetails.cachedTokens : 0;
}
