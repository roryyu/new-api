import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { loadEnv, type ServerEnv } from '../config/env';
import { DatabaseService } from '../db/database';
import type { TaskPlugin } from '../../generated/sqlite';
import { marshal, unmarshal } from '../common/json';
import { sysError } from '../common/sys-log';
import { sendChannelHttp, type ChannelHttpMethod, type ChannelHttpRequest } from '../service/channel-http';
import { pinnedAddressLookup } from '../service/outbound-http';
import { normalizePluginMetadata, PLUGIN_CAPABILITIES, sanitizePluginHookError } from './contract';
import { buildRoutingGeneration, RoutingGeneration } from './routing';
import { matchKeywords } from './keywords';
import {
  compilePluginConfigSchema,
  configObject,
  keywordConfigView,
  type PluginConfigSchema,
} from '../service/plugin-config-schema';

const WORKER_SOURCE = path.join(__dirname, 'worker.js');
const EXECUTION_TIMEOUT_MS = 5000;
const STARTUP_TIMEOUT_MS = 5000;
const MAX_FETCHES = 4;
const MAX_FETCH_MS = 15_000;
const MAX_TOTAL_FETCH_MS = 30_000;
const MAX_FETCH_BYTES = 1024 * 1024;
const BODY_HOOKS = new Set(['login', 'refresh', 'revoke', 'exchangeKey', 'scheduled', 'ingress', 'egress', 'reply', 'report']);
const CAPABILITIES = PLUGIN_CAPABILITIES;

export interface PluginSource {
  key: string;
  version: string;
  source: string;
  sourceHash: string;
  directory?: string;
}

export interface PluginMediaSource {
  attachments(): unknown[];
  media(ref: string): unknown | null;
  mediaText(ref: string, maxChars: number, signal: AbortSignal): Promise<unknown | null>;
  fetchBody(body: string, signal: AbortSignal): Promise<{ body: Buffer; size: number } | null>;
}

export interface PluginCallContext {
  /** The hook name a caller records alongside the call; the runtime takes the hook as its own argument. */
  hook?: string;
  input?: unknown;
  baseUrl?: string;
  allowedHosts?: string[];
  proxy?: string;
  tlsInsecureSkipVerify?: boolean;
  credentials?: Record<string, string>;
  hookArgs?: unknown[];
  hookPath?: string[];
  signal?: AbortSignal;
  timeoutMs?: number;
  admissionTimeoutMs?: number;
  /** Management hooks can disable the sandbox's utils.fetch explicitly. */
  allowFetch?: boolean;
  keywordConfig?: Record<string, unknown>;
  keywordFields?: readonly string[];
  keywordCacheScope?: string;
  paramOverride?: (body: Record<string, unknown>, override: Record<string, unknown>) => unknown;
  mediaSource?: PluginMediaSource;
}

export interface LoadedPlugin extends PluginSource {
  meta: Record<string, any>;
  exports: string[];
  exportTypes: Record<string, string>;
  code: string;
  configSchema?: PluginConfigSchema;
  channelSchema?: PluginConfigSchema;
}

export interface PluginRuntimeRebuildStatus {
  status: 'never' | 'success' | 'partial' | 'failed';
  attempted_at: string;
  generation: number;
  database_revision?: string;
  plugin_error_count: number;
  error?: string;
}

export interface PluginRuntimeStatus {
  current_generation: number;
  generation_published_at: string;
  database_revision: string;
  database_error?: string;
  last_rebuild: PluginRuntimeRebuildStatus;
  plugin_errors: Record<string, string>;
}

export interface PluginManagementSnapshot {
  masterEnabled: boolean;
  disabledFactoryKeys: ReadonlySet<string>;
  factory: ReadonlyMap<string, LoadedPlugin>;
  overrides: ReadonlyMap<string, LoadedPlugin>;
  effective: ReadonlyMap<string, LoadedPlugin>;
}

export type PluginRuntimeErrorKind = 'throw' | 'timeout' | 'admission' | 'canceled' | 'memory' | 'invalid_result' | 'error';

interface PluginWorker {
  worker: Worker;
  terminated: boolean;
  /** Set by the worker's own `exit` event: a worker that died on its own is not reusable. */
  exited: boolean;
  ready: Promise<void>;
}

interface PluginRuntimePool {
  idle: PluginWorker[];
  workers: Set<PluginWorker>;
  disposing: boolean;
}

interface PluginSlot {
  active: number;
  parked: number;
  waiters: Set<() => void>;
}

export class PluginRuntimeError extends Error {
  constructor(readonly kind: PluginRuntimeErrorKind, message: string) {
    super(message);
    this.name = 'PluginRuntimeError';
  }
}

export function pluginErrorKind(error: unknown): PluginRuntimeErrorKind {
  return error instanceof PluginRuntimeError ? error.kind : 'error';
}

export function taskPluginRevision(rows: readonly Pick<TaskPlugin, 'key' | 'api_version' | 'version' | 'source_hash' | 'enabled'>[]): string {
  const entries = rows.map((row) => ({
    key: row.key,
    api_version: row.api_version,
    version: row.version,
    source_hash: row.source_hash,
    enabled: row.enabled,
  })).sort((left, right) => left.key < right.key ? -1 : left.key > right.key ? 1 : left.version < right.version ? -1 : left.version > right.version ? 1 : 0);
  return createHash('sha256').update(marshal(entries)).digest('hex');
}

function parseDisabledFactoryKeys(value: string): Set<string> {
  const raw = value.trim();
  if (raw === '') return new Set();
  try {
    const parsed: unknown = unmarshal(raw);
    if (parsed === null) return new Set();
    if (!Array.isArray(parsed) || parsed.some((key) => key !== null && typeof key !== 'string')) return new Set();
    return new Set(parsed.map((key) => (key === null ? '' : key as string).trim()).filter((key) => key !== ''));
  } catch {
    return new Set();
  }
}

function syntaxError(message: string): Error {
  return new Error(`invalid task plugin: ${message}`);
}

export function transformPluginSource(source: string): { code: string; exports: string[] } {
  const names: string[] = [];
  let output = '';
  let index = 0;
  let previous = '';
  const forbidden = new Set(['async', 'await', 'import']);
  const isIdentifierStart = (character: string): boolean => /[A-Za-z_$]/.test(character);
  const isIdentifier = (character: string): boolean => /[A-Za-z0-9_$]/.test(character);
  const skipTrivia = (position: number): number => {
    while (position < source.length) {
      if (/\s/.test(source[position])) { position += 1; continue; }
      if (source.startsWith('//', position)) {
        const end = source.indexOf('\n', position + 2);
        position = end === -1 ? source.length : end + 1;
        continue;
      }
      if (source.startsWith('/*', position)) {
        const end = source.indexOf('*/', position + 2);
        if (end === -1) throw syntaxError('unterminated comment');
        position = end + 2;
        continue;
      }
      break;
    }
    return position;
  };
  const declarationNames = (position: number): { position: number; names: string[] } => {
    const found: string[] = [];
    let depth = 0;
    let expectName = true;
    for (; position < source.length; position += 1) {
      const character = source[position];
      if (character === '(' || character === '[' || character === '{') { depth += 1; if (depth > 0) expectName = false; continue; }
      if (character === ')' || character === ']' || character === '}') { depth -= 1; if (depth < 0) throw syntaxError('invalid declaration'); continue; }
      if (depth !== 0) continue;
      if (character === ';') return { position: position + 1, names: found };
      if (character === ',') { expectName = true; continue; }
      if (!expectName) continue;
      if (/\s/.test(character)) continue;
      if (!isIdentifierStart(character)) throw syntaxError('destructuring exports are not supported');
      const start = position;
      while (position < source.length && isIdentifier(source[position])) position += 1;
      found.push(source.slice(start, position));
      expectName = false;
      position -= 1;
    }
    return { position, names: found };
  };

  while (index < source.length) {
    const character = source[index];
    if (character === '/' && source[index + 1] === '/') {
      const end = source.indexOf('\n', index + 2);
      output += source.slice(index, end === -1 ? source.length : end + 1);
      index = end === -1 ? source.length : end + 1;
      continue;
    }
    if (character === '/' && source[index + 1] === '*') {
      const end = source.indexOf('*/', index + 2);
      if (end === -1) throw syntaxError('unterminated comment');
      output += source.slice(index, end + 2);
      index = end + 2;
      continue;
    }
    if (character === '"' || character === "'" || character === '`') {
      const quote = character;
      const start = index++;
      while (index < source.length) {
        if (source[index] === '\\') { index += 2; continue; }
        if (source[index] === quote) { index += 1; break; }
        index += 1;
      }
      output += source.slice(start, index);
      previous = 'literal';
      continue;
    }
    if (character === '/' && (previous === '' || /[=(:,![{;?&|+*%^~<>-]/.test(previous))) {
      const start = index++;
      let inClass = false;
      while (index < source.length) {
        if (source[index] === '\\') { index += 2; continue; }
        if (source[index] === '[') inClass = true;
        if (source[index] === ']') inClass = false;
        if (source[index] === '/' && !inClass) { index += 1; break; }
        index += 1;
      }
      while (/[a-z]/i.test(source[index] ?? '')) index += 1;
      output += source.slice(start, index);
      previous = 'literal';
      continue;
    }
    if (!isIdentifierStart(character)) {
      output += character;
      if (!/\s/.test(character)) previous = character;
      index += 1;
      continue;
    }
    const start = index;
    while (index < source.length && isIdentifier(source[index])) index += 1;
    const word = source.slice(start, index);
    if (forbidden.has(word)) throw syntaxError(`${word} is not supported`);
    if (word.startsWith('__plugin_')) throw syntaxError('reserved identifier');
    if (word !== 'export') {
      output += word;
      previous = 'word';
      continue;
    }
    let position = skipTrivia(index);
    const match = /^[A-Za-z_$][A-Za-z0-9_$]*/.exec(source.slice(position));
    const declaration = match?.[0];
    if (declaration === undefined) throw syntaxError('unsupported export');
    if (declaration === 'default') throw syntaxError('default exports are not supported');
    position += declaration.length;
    position = skipTrivia(position);
    if (declaration === 'const' || declaration === 'let' || declaration === 'var') {
      const parsed = declarationNames(position);
      if (parsed.names.length === 0) throw syntaxError('empty variable export');
      names.push(...parsed.names);
      output += source.slice(index, position);
      index = parsed.position;
    } else if (declaration === 'function' || declaration === 'class') {
      const nameMatch = /^[A-Za-z_$][A-Za-z0-9_$]*/.exec(source.slice(position));
      if (nameMatch === null) throw syntaxError('named declaration export required');
      names.push(nameMatch[0]);
      output += source.slice(index, position);
      index = position;
    } else {
      throw syntaxError(`export ${declaration} is not supported`);
    }
    previous = 'word';
  }
  if (names.length === 0) throw syntaxError('no named exports');
  if (new Set(names).size !== names.length) throw syntaxError('duplicate export name');
  return { code: `${output}\n;__plugin_exports({${[...new Set(names)].map((name) => `get ${name}(){return ${name};}`).join(',')}});`, exports: [...new Set(names)] };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function canonicalHost(value: URL): string {
  const host = value.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const port = value.port || (value.protocol === 'https:' ? '443' : '80');
  return `${value.protocol}//${host.includes(':') ? `[${host}]` : host}:${port}`;
}

function assertAllowedUrl(raw: string, context: PluginCallContext): URL {
  const target = new URL(raw);
  if (target.protocol !== 'http:' && target.protocol !== 'https:') throw new Error('plugin request URL must be absolute');
  if (context.baseUrl !== undefined) {
    const base = new URL(context.baseUrl);
    if (canonicalHost(target) !== canonicalHost(base) && !(context.allowedHosts ?? []).some((host) => canonicalHost(new URL(`${target.protocol}//${host.trim()}`)) === canonicalHost(target))) {
      throw new Error(`plugin request host ${target.host} is not allowed`);
    }
  } else if (!(context.allowedHosts ?? []).some((host) => canonicalHost(new URL(`${target.protocol}//${host.trim()}`)) === canonicalHost(target))) {
    throw new Error(`plugin request host ${target.host} is not allowed`);
  }
  return target;
}

/**
 * The JSON body of a plugin utils.fetch request. It matches ChannelHttpRequest,
 * except the body crosses the sandbox boundary as text and becomes a Buffer here.
 */
interface PluginFetchRequest {
  method: ChannelHttpMethod;
  url: string;
  headers?: Record<string, string>;
  body?: string;
  responseType?: 'json' | 'bytes';
}

function validateHeaders(headers: Record<string, string>): void {
  if (Object.keys(headers).length > 64) throw new Error('at most 64 request headers are allowed');
  const denied = new Set(['host', 'content-length', 'accept-encoding', 'connection', 'proxy-connection', 'keep-alive', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade']);
  for (const [name, value] of Object.entries(headers)) {
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name) || /[\r\n\0]/.test(value) || Buffer.byteLength(value) > 8192 || denied.has(name.toLowerCase())) {
      throw new Error(`request header ${JSON.stringify(name)} is not allowed`);
    }
  }
}

@Injectable()
export class PluginRuntime implements OnModuleInit, OnModuleDestroy {
  private readonly env: ServerEnv;
  private plugins = new Map<string, LoadedPlugin>();
  private activeRows = new Map<string, Omit<TaskPlugin, 'source' | 'icon'>>();
  private activeKeys = new Map<string, string>();
  private effectivePlugins = new Map<string, LoadedPlugin>();
  private factoryPlugins = new Map<string, LoadedPlugin>();
  private overridePlugins = new Map<string, LoadedPlugin>();
  private factorySources = new Map<string, PluginSource>();
  private generation: RoutingGeneration | null = null;
  private switchedOff = new Map<string, LoadedPlugin>();
  private disabledFactoryKeys = new Set<string>();
  private masterEnabled: boolean;
  private databaseRevision = '';
  private databaseError = '';
  private compileErrors = new Map<string, string>();
  private unloadedOverrides = new Map<string, string>();
  private lastRebuild: PluginRuntimeRebuildStatus = {
    status: 'never', attempted_at: new Date(0).toISOString(), generation: 0, plugin_error_count: 0,
  };
  private reloading: Promise<void> | null = null;
  private fallbackTimer: NodeJS.Timeout | null = null;
  private readonly pluginSlots = new WeakMap<LoadedPlugin, PluginSlot>();
  private readonly runtimePools = new Map<LoadedPlugin, PluginRuntimePool>();
  private readonly maxActive = 8;

  constructor(private readonly database: DatabaseService) {
    this.env = loadEnv();
    this.masterEnabled = this.env.tasks.taskPluginEnabled;
  }

  async onModuleInit(): Promise<void> {
    await this.reload();
    this.fallbackTimer = setInterval(() => { void this.reload().catch(() => undefined); }, 30_000);
    this.fallbackTimer.unref();
  }

  async onModuleDestroy(): Promise<void> {
    if (this.fallbackTimer !== null) clearInterval(this.fallbackTimer);
    this.fallbackTimer = null;
    this.plugins.clear();
    await Promise.all([...this.runtimePools.keys()].map((plugin) => this.disposePlugin(plugin)));
  }

  async reload(): Promise<void> {
    if (this.reloading !== null) return this.reloading;
    const rebuilding = this.reloadOnce();
    this.reloading = rebuilding;
    try {
      await rebuilding;
    } finally {
      if (this.reloading === rebuilding) this.reloading = null;
    }
  }

  private async reloadOnce(): Promise<void> {
    const attemptedAt = new Date().toISOString();
    let rows: TaskPlugin[];
    let activeRows: Array<Omit<TaskPlugin, 'source' | 'icon'>>;
    let optionRows: Array<{ key: string; value: string }>;
    try {
      [rows, activeRows, optionRows] = await Promise.all([
        this.database.main.taskPlugin.findMany({ where: { enabled: true, active: true } }),
        this.database.main.taskPlugin.findMany({ where: { active: true }, omit: { source: true, icon: true } }),
        this.database.main.option.findMany({
          where: { key: { in: ['TaskPluginEnabled', 'TaskPluginDisabledFactoryKeys'] } },
          select: { key: true, value: true },
        }),
      ]);
    } catch (error) {
      this.databaseError = 'database snapshot unavailable';
      this.lastRebuild = {
        status: 'failed', attempted_at: attemptedAt, generation: this.generation?.number ?? 0,
        database_revision: this.databaseRevision || undefined,
        plugin_error_count: Object.keys(this.pluginErrors()).length,
        error: `sync task plugins: ${error instanceof Error ? error.message : String(error)}`,
      };
      throw error;
    }
    for (const option of optionRows) {
      if (option.key === 'TaskPluginEnabled') this.masterEnabled = option.value === 'true';
      else this.disabledFactoryKeys = parseDisabledFactoryKeys(option.value);
    }
    const builtins = await this.builtinSources();
    this.factorySources = new Map(builtins.map((source) => [source.key, source]));
    const next = new Map<string, LoadedPlugin>();
    const factories = new Map<string, LoadedPlugin>();
    const overrides = new Map<string, LoadedPlugin>();
    const errors = new Map<string, string>();
    const unloaded = new Map<string, string>();
    for (const source of builtins) {
      try {
        const plugin = await this.compileForReload(source, this.factoryPlugins.get(source.key), true);
        factories.set(source.key, plugin);
        next.set(`${plugin.key}@${plugin.version}`, plugin);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        errors.set(source.key, message);
        const incumbent = this.factoryPlugins.get(source.key);
        if (incumbent !== undefined) {
          factories.set(source.key, incumbent);
          next.set(`${incumbent.key}@${incumbent.version}`, incumbent);
        }
      }
    }
    rows.sort((left, right) => left.key < right.key ? -1 : left.key > right.key ? 1 : 0);
    for (const row of rows) {
      const source: PluginSource = { key: row.key, version: row.version, source: row.source, sourceHash: row.source_hash };
      try {
        const plugin = await this.compileForReload(source, this.overridePlugins.get(row.key), false);
        overrides.set(row.key, plugin);
        next.set(`${plugin.key}@${plugin.version}`, plugin);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        errors.set(row.key, message);
        const incumbent = this.overridePlugins.get(row.key);
        if (incumbent !== undefined) {
          overrides.set(row.key, incumbent);
          next.set(`${incumbent.key}@${incumbent.version}`, incumbent);
        } else unloaded.set(row.key, message);
      }
    }
    const effective = new Map([...factories, ...overrides]);
    const activeKeys = new Map(activeRows.map((row) => [row.key, row.version]));
    const routingPlugins = this.masterEnabled
      ? [...effective.values()].filter((plugin) => overrides.has(plugin.key) || !this.disabledFactoryKeys.has(plugin.key))
      : [];
    const generation = buildRoutingGeneration(routingPlugins, {
      current: this.generation ?? undefined,
      factoryKeys: new Set([...this.factoryPlugins.keys(), ...factories.keys()]),
      retainCurrent: new Set(activeKeys.keys()),
    });
    this.plugins = next;
    this.activeRows = new Map(activeRows.map((row) => [row.key, row]));
    this.activeKeys = activeKeys;
    this.effectivePlugins = effective;
    this.factoryPlugins = factories;
    this.overridePlugins = overrides;
    this.compileErrors = errors;
    this.unloadedOverrides = unloaded;
    this.databaseRevision = taskPluginRevision(activeRows);
    this.databaseError = '';
    this.switchedOff = this.masterEnabled
      ? new Map()
      : new Map([...effective].filter(([key]) => overrides.has(key) || !this.disabledFactoryKeys.has(key)));
    this.generation = generation;
    const retained = new Set([...next.values(), ...factories.values(), ...overrides.values(), ...effective.values()]);
    await Promise.all([...this.runtimePools.keys()]
      .filter((plugin) => !retained.has(plugin))
      .map((plugin) => this.disposePlugin(plugin)));
    for (const [key, error] of generation.errors) sysError(`task plugin ${key} rejected from routing generation ${generation.number}: ${error}`);
    const pluginErrors = Object.keys(this.pluginErrors()).length;
    this.lastRebuild = {
      status: pluginErrors === 0 ? 'success' : 'partial', attempted_at: attemptedAt,
      generation: generation.number, database_revision: this.databaseRevision,
      plugin_error_count: pluginErrors,
    };
  }

  private async compileForReload(source: PluginSource, incumbent: LoadedPlugin | undefined, factory: boolean): Promise<LoadedPlugin> {
    if (incumbent !== undefined && incumbent.sourceHash === source.sourceHash
      && (source.version === '' || incumbent.version === source.version)
      && (incumbent.directory !== undefined) === factory) return incumbent;
    return this.compileSource(source.source, { key: source.key, version: source.version, directory: source.directory });
  }

  async compileSource(source: string, options: { key?: string; version?: string; directory?: string } = {}): Promise<LoadedPlugin> {
    const transformed = transformPluginSource(source);
    const candidate: LoadedPlugin = {
      key: options.key ?? '', version: options.version ?? '', source,
      sourceHash: createHash('sha256').update(source).digest('hex'),
      directory: options.directory, ...transformed, meta: {}, exportTypes: {},
    };
    try {
      if (transformed.exports.includes('meta')) candidate.meta = await this.callLoaded(candidate, '@meta', {}, { allowedHosts: [], allowFetch: false });
      candidate.exportTypes = await this.callLoaded(candidate, '@exports', {}, { allowedHosts: [], allowFetch: false }) as Record<string, string>;
      candidate.meta = normalizePluginMetadata(candidate.meta, transformed.exports, candidate.exportTypes);
      if (options.key !== undefined && options.key !== '' && candidate.meta.key !== options.key) throw new Error(`plugin key mismatch: expected ${options.key}, got ${candidate.meta.key}`);
      if (options.version !== undefined && options.version !== '' && options.version !== candidate.meta.version) throw new Error(`plugin version mismatch for ${candidate.meta.key}`);
      candidate.key = candidate.meta.key;
      candidate.version = candidate.meta.version;
      if (Object.hasOwn(candidate.meta, 'configSchema')) {
        candidate.configSchema = compilePluginConfigSchema(candidate.meta.configSchema, 'plugin meta configSchema', 'request');
        candidate.meta.configSchema = candidate.configSchema.normalized;
      }
      if (Object.hasOwn(candidate.meta, 'channelConfig')) {
        candidate.channelSchema = compilePluginConfigSchema(candidate.meta.channelConfig, 'plugin meta channelConfig', 'channel');
        candidate.meta.channelConfig = candidate.channelSchema.normalized;
      }
      return candidate;
    } catch (error) {
      await this.disposePlugin(candidate);
      throw error;
    }
  }

  async disposePlugin(plugin: LoadedPlugin): Promise<void> {
    const pool = this.runtimePools.get(plugin);
    if (pool === undefined) return;
    this.runtimePools.delete(plugin);
    pool.disposing = true;
    pool.idle = [];
    const workers = [...pool.workers];
    for (const runtime of workers) {
      runtime.terminated = true;
      pool.workers.delete(runtime);
    }
    await Promise.all(workers.map((runtime) => runtime.worker.terminate()));
  }

  preflightRouting(plugin: LoadedPlugin): void {
    const current = this.generation;
    const effective = new Map((current?.plugins ?? []).map((item) => [item.key, item]));
    effective.set(plugin.key, plugin);
    new RoutingGeneration(current?.number ?? 0, [...effective.values()], [], new Map(), current?.factoryKeys ?? new Set(), current?.retainCurrent ?? new Set());
  }

  currentGeneration(): RoutingGeneration | null {
    return this.generation;
  }

  enabled(): boolean {
    return this.masterEnabled;
  }

  private routablePlugins(plugins: ReadonlyMap<string, LoadedPlugin>, disabled: ReadonlySet<string>): LoadedPlugin[] {
    return [...plugins].filter(([key]) => this.overridePlugins.has(key) || !disabled.has(key)).map(([, plugin]) => plugin);
  }

  setEnabled(enabled: boolean): void {
    if (this.masterEnabled === enabled) return;
    const plugins = enabled ? this.routablePlugins(this.effectivePlugins, this.disabledFactoryKeys) : [];
    const generation = buildRoutingGeneration(plugins, {
      current: this.generation ?? undefined,
      factoryKeys: this.generation?.factoryKeys ?? new Set([...this.factoryPlugins.keys()]),
      retainCurrent: new Set(this.activeKeys.keys()),
    });
    this.masterEnabled = enabled;
    this.generation = generation;
    this.switchedOff = enabled ? new Map() : new Map(this.routablePlugins(this.effectivePlugins, this.disabledFactoryKeys).map((plugin) => [plugin.key, plugin]));
    for (const [key, error] of generation.errors) sysError(`task plugin ${key} rejected from routing generation ${generation.number}: ${error}`);
  }

  setDisabledFactoryKeys(keys: readonly string[]): void {
    const next = new Set(keys.map((key) => key.trim()).filter((key) => key !== ''));
    if (next.size === this.disabledFactoryKeys.size && [...next].every((key) => this.disabledFactoryKeys.has(key))) return;
    const current = this.generation;
    const plugins = this.masterEnabled ? this.routablePlugins(this.effectivePlugins, next) : [];
    const generation = buildRoutingGeneration(plugins, {
      current: current ?? undefined,
      factoryKeys: current?.factoryKeys ?? new Set([...this.factoryPlugins.keys()]),
      retainCurrent: new Set(this.activeKeys.keys()),
    });
    this.disabledFactoryKeys = next;
    this.generation = generation;
    if (!this.masterEnabled) this.switchedOff = new Map(this.routablePlugins(this.effectivePlugins, next).map((plugin) => [plugin.key, plugin]));
    for (const [key, error] of generation.errors) sysError(`task plugin ${key} rejected from routing generation ${generation.number}: ${error}`);
  }

  list(): LoadedPlugin[] {
    return this.generation?.plugins ?? [];
  }

  get(key: string, version?: string): LoadedPlugin | null {
    if (version !== undefined) return this.plugins.get(`${key}@${version}`) ?? null;
    return this.generation?.get(key) ?? null;
  }

  getIgnoringMasterSwitch(key: string): LoadedPlugin | null {
    return this.get(key) ?? this.switchedOff.get(key) ?? null;
  }

  activeVersion(key: string): string | undefined {
    return this.activeRows.get(key)?.version;
  }

  managementSnapshot(): PluginManagementSnapshot {
    return {
      masterEnabled: this.masterEnabled,
      disabledFactoryKeys: new Set(this.disabledFactoryKeys),
      factory: new Map(this.factoryPlugins),
      overrides: new Map(this.overridePlugins),
      effective: new Map(this.effectivePlugins),
    };
  }

  hasFactory(key: string): boolean {
    return this.factorySources.has(key);
  }

  async factorySource(key: string): Promise<string | null> {
    return this.factorySources.get(key)?.source ?? null;
  }

  async factoryIcon(key: string): Promise<{ mediaType: string; data: Buffer } | null> {
    const directory = this.factorySources.get(key)?.directory;
    if (directory === undefined) return null;
    for (const [name, mediaType] of [['icon.svg', 'image/svg+xml'], ['icon.png', 'image/png']] as const) {
      try { return { mediaType, data: await readFile(path.join(directory, name)) }; }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
    return null;
  }

  unloadedOverrideErrors(): ReadonlyMap<string, string> {
    return new Map(this.unloadedOverrides);
  }

  pluginErrors(): Record<string, string> {
    return Object.fromEntries([...this.compileErrors, ...(this.generation?.errors ?? [])]);
  }

  runtimeStatus(): PluginRuntimeStatus {
    const errors = this.pluginErrors();
    const errorCount = Object.keys(errors).length;
    const lastRebuild = { ...this.lastRebuild, plugin_error_count: errorCount };
    if (lastRebuild.status === 'success' && errorCount > 0) lastRebuild.status = 'partial';
    return {
      current_generation: this.generation?.number ?? 0,
      generation_published_at: new Date((this.generation?.publishedAt ?? 0) * 1000).toISOString(),
      database_revision: this.databaseRevision,
      ...(this.databaseError === '' ? {} : { database_error: this.databaseError }),
      last_rebuild: lastRebuild,
      plugin_errors: errors,
    };
  }

  async call(plugin: LoadedPlugin, hook: string, input: unknown, context: PluginCallContext = {}): Promise<any> {
    return this.callLoaded(plugin, hook, input, context);
  }

  async callPath(plugin: LoadedPlugin, path: string[], args: unknown[], context: PluginCallContext = {}): Promise<any> {
    return this.callPathWithAdmissionTimeout(plugin, path, args, 0, context);
  }

  async callPathWithAdmissionTimeout(
    plugin: LoadedPlugin,
    path: string[],
    args: unknown[],
    admissionTimeoutMs: number,
    context: PluginCallContext = {},
  ): Promise<any> {
    if (path.length === 0 || path.some((segment) => segment === '' || segment.startsWith('__plugin_'))) {
      throw new Error('invalid plugin hook path');
    }
    return this.callLoaded(plugin, path[0], args[0], {
      ...context,
      admissionTimeoutMs,
      hookPath: path,
      hookArgs: args,
    });
  }

  async validateRequestConfig(plugin: LoadedPlugin, value: unknown): Promise<Record<string, unknown>> {
    const input = configObject(value);
    if (plugin.configSchema === undefined) {
      if (Object.keys(input).length > 0) throw new Error(`plugin ${plugin.key} takes no config; config must be {}`);
      return {};
    }
    const config = plugin.configSchema.validateRequest(input);
    if (!plugin.exports.includes('validateConfig')) return config;
    try {
      await this.call(plugin, 'validateConfig', keywordConfigView(config, plugin.configSchema.keywordFields), {
        allowFetch: false,
      });
    } catch (error) {
      if (error instanceof PluginRuntimeError && error.kind === 'throw') {
        throw new Error([...error.message].slice(0, 256).join(''));
      }
      if (error instanceof PluginRuntimeError && ['timeout', 'admission'].includes(error.kind)) {
        throw new Error(`plugin ${plugin.key} validateConfig timed out`);
      }
      throw new Error(`plugin ${plugin.key} validateConfig failed`);
    }
    return config;
  }

  private async builtinSources(): Promise<PluginSource[]> {
    // Task plugins are Node-owned assets now: they live beside the server so a
    // deployment never needs the original implementation tree. `cwd` covers `npm test`/`npm start`
    // from server-node, the parent path covers running from the repo root, and
    // the `__dirname` path covers `dist/plugin-runtime` in a built image.
    const roots = [
      path.resolve(process.cwd(), 'assets/plugins/tasks'),
      path.resolve(process.cwd(), 'server-node/assets/plugins/tasks'),
      path.resolve(__dirname, '../../assets/plugins/tasks'),
    ];
    const root = roots.find((candidate) => directoryExists(candidate));
    if (root === undefined) return [];
    const result: PluginSource[] = [];
    for (const entry of await readdir(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const source = await readFile(path.join(root, entry.name, 'plugin.js'), 'utf8');
      result.push({ key: entry.name, version: '', source, sourceHash: createHash('sha256').update(source).digest('hex'), directory: path.join(root, entry.name) });
    }
    return result;
  }

  private async acquireSlot(plugin: LoadedPlugin, signal?: AbortSignal, timeoutMs = 0): Promise<() => void> {
    if (signal?.aborted) throw new PluginRuntimeError('canceled', 'plugin execution canceled');
    let slot = this.pluginSlots.get(plugin);
    if (slot === undefined) {
      slot = { active: 0, parked: 0, waiters: new Set() };
      this.pluginSlots.set(plugin, slot);
    }
    if (slot.active < this.maxActive && slot.waiters.size === 0) {
      slot.active += 1;
      return () => this.releaseSlot(slot);
    }
    return new Promise<() => void>((resolve, reject) => {
      let settled = false;
      let timer: NodeJS.Timeout | null = null;
      const cleanup = (): void => {
        slot!.waiters.delete(grant);
        signal?.removeEventListener('abort', abort);
        if (timer !== null) clearTimeout(timer);
      };
      const abort = (): void => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new PluginRuntimeError('canceled', 'plugin execution canceled'));
      };
      const grant = (): void => {
        if (settled) return;
        settled = true;
        cleanup();
        slot!.active += 1;
        resolve(() => this.releaseSlot(slot!));
      };
      slot!.waiters.add(grant);
      signal?.addEventListener('abort', abort, { once: true });
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(signal?.aborted
            ? new PluginRuntimeError('canceled', 'plugin execution canceled')
            : new PluginRuntimeError('admission', `plugin call admission timed out: plugin ${plugin.key}@${plugin.version}`));
        }, timeoutMs);
      }
    });
  }

  private releaseSlot(slot: PluginSlot): void {
    slot.active -= 1;
    const next = slot.waiters.values().next();
    if (!next.done) {
      slot.waiters.delete(next.value);
      next.value();
    }
  }

  private runtimePool(plugin: LoadedPlugin): PluginRuntimePool {
    let pool = this.runtimePools.get(plugin);
    if (pool === undefined) {
      pool = { idle: [], workers: new Set(), disposing: false };
      this.runtimePools.set(plugin, pool);
    }
    return pool;
  }

  private acquireWorker(plugin: LoadedPlugin): PluginWorker {
    const pool = this.runtimePool(plugin);
    while (pool.idle.length > 0) {
      const runtime = pool.idle.pop()!;
      if (!runtime.terminated && !runtime.exited) return runtime;
      pool.workers.delete(runtime);
    }
    const worker = new Worker(WORKER_SOURCE, {
      workerData: { code: plugin.code, pluginKey: plugin.key, version: plugin.version },
      resourceLimits: { maxOldGenerationSizeMb: this.env.tasks.pluginMemoryLimitMb },
    });
    const runtime: PluginWorker = { worker, terminated: false, exited: false, ready: Promise.resolve() };
    // A worker can stop by itself, and Node exposes no exit code to read, so the
    // pool records the exit event to decide whether the worker is still reusable.
    worker.once('exit', () => { runtime.exited = true; });
    runtime.ready = new Promise<void>((resolve, reject) => {
      let settled = false;
      const cleanup = (): void => {
        worker.off('message', onMessage);
        worker.off('error', onError);
        worker.off('exit', onExit);
      };
      const succeed = (): void => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      };
      const failReady = (error: unknown): void => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      };
      const onMessage = (message: { type?: string }): void => {
        if (message.type === 'ready') succeed();
      };
      const onError = (error: Error): void => failReady(error);
      const onExit = (code: number): void => failReady(new Error(code === 0 ? 'plugin worker exited during initialization' : `plugin worker exited with code ${code}`));
      worker.on('message', onMessage);
      worker.once('error', onError);
      worker.once('exit', onExit);
    });
    void runtime.ready.catch(() => {});
    pool.workers.add(runtime);
    return runtime;
  }

  private releaseWorker(plugin: LoadedPlugin, runtime: PluginWorker, reusable: boolean): void {
    const pool = this.runtimePools.get(plugin);
    if (pool === undefined || pool.disposing || !reusable || runtime.terminated || runtime.exited) {
      runtime.terminated = true;
      pool?.workers.delete(runtime);
      void runtime.worker.terminate();
      return;
    }
    pool.idle.push(runtime);
  }

  private async callLoaded(plugin: LoadedPlugin, hook: string, input: unknown, context: PluginCallContext): Promise<any> {
    const controller = new AbortController();
    let runtime: PluginWorker | null = null;
    const abort = (): void => {
      controller.abort(context.signal?.aborted
        ? new PluginRuntimeError('canceled', 'plugin execution canceled')
        : new Error('plugin execution aborted'));
      if (runtime !== null) {
        runtime.terminated = true;
        void runtime.worker.terminate();
      }
    };
    if (context.signal?.aborted) abort();
    else context.signal?.addEventListener('abort', abort, { once: true });
    const control = new SharedArrayBuffer(16);
    let utilityBytes = 4 * 1024 * 1024;
    try {
      utilityBytes = Math.min(64 * 1024 * 1024, Math.max(utilityBytes, Buffer.byteLength(JSON.stringify(context.hookArgs ?? [input])) * 2 + 1024 * 1024));
    } catch {}
    const result = new SharedArrayBuffer(utilityBytes);
    const state = new Int32Array(control);
    const bytes = new Uint8Array(result);
    let releaseSlot: (() => void) | undefined;
    let slotHeld = false;
    let parked = false;
    let watchdog: NodeJS.Timeout | null = null;
    let watchdogStarted = 0;
    let remainingExecutionMs = context.timeoutMs ?? EXECUTION_TIMEOUT_MS;
    let fetchStarted = 0;
    let fetchElapsed = 0;
    let fetchCount = 0;
    let utilityCount = 0;
    const wake = (): void => { Atomics.notify(state, 0); };
    const releaseHeldSlot = (): void => {
      if (!slotHeld) return;
      slotHeld = false;
      releaseSlot?.();
      releaseSlot = undefined;
    };
    const yieldExecutionSlot = (): void => {
      const slot = this.pluginSlots.get(plugin)!;
      if (slotHeld && slot.parked < this.maxActive) {
        slot.parked += 1;
        parked = true;
        releaseHeldSlot();
      }
    };
    const armWatchdog = (): void => {
      if (watchdog !== null) clearTimeout(watchdog);
      watchdogStarted = Date.now();
      watchdog = setTimeout(() => {
        controller.abort(new PluginRuntimeError('timeout', 'plugin execution timed out'));
        if (runtime !== null) {
          runtime.terminated = true;
          void runtime.worker.terminate();
        }
      }, remainingExecutionMs);
    };
    const pauseWatchdog = (): void => {
      if (watchdog !== null) {
        clearTimeout(watchdog);
        watchdog = null;
        remainingExecutionMs = Math.max(0, remainingExecutionMs - (Date.now() - watchdogStarted));
      }
    };
    const resumeOffSlot = async (): Promise<void> => {
      if (runtime === null) return;
      if (parked) {
        try {
          releaseSlot = await this.acquireSlot(plugin, controller.signal, MAX_FETCH_MS);
          slotHeld = true;
          const slot = this.pluginSlots.get(plugin)!;
          slot.parked -= 1;
          parked = false;
        } catch (error) {
          controller.abort(error);
          runtime.terminated = true;
          void runtime.worker.terminate();
          return;
        }
      }
      if (controller.signal.aborted) {
        releaseHeldSlot();
        if (runtime !== null) {
          runtime.terminated = true;
          void runtime.worker.terminate();
        }
        return;
      }
      wake();
      armWatchdog();
    };
    const finishFetch = (value: unknown, resume = false): void => {
      if (runtime === null) return;
      if (fetchStarted !== 0) {
        fetchElapsed += Date.now() - fetchStarted;
        fetchStarted = 0;
      }
      let encoded: Buffer;
      try {
        encoded = Buffer.from(JSON.stringify(value));
      } catch {
        encoded = Buffer.from('{"error":"plugin host utility result is not JSON"}');
      }
      if (encoded.length >= bytes.length) encoded = Buffer.from('{"error":"plugin host utility result exceeds size limit"}');
      bytes.fill(0);
      bytes.set(encoded);
      Atomics.store(state, 2, encoded.length);
      Atomics.store(state, 1, 0);
      if (controller.signal.aborted) {
        runtime.terminated = true;
        void runtime.worker.terminate();
      } else if (resume) void resumeOffSlot();
      else {
        wake();
        armWatchdog();
      }
    };
    const utilityRequest = async (type: string, size: number): Promise<void> => {
      try {
        const request = unmarshal(Buffer.from(bytes.subarray(0, size)).toString('utf8')) as Record<string, any>;
        if (type === 'attachments') {
          finishFetch(context.mediaSource?.attachments() ?? []);
          return;
        }
        if (type === 'media') {
          if (typeof request.ref !== 'string') throw new Error('utils.media ref must be a string');
          finishFetch(context.mediaSource?.media(request.ref) ?? null);
          return;
        }
        if (type === 'mediaText') {
          if (typeof request.ref !== 'string' || !Number.isInteger(request.maxChars) || request.maxChars < 1 || request.maxChars > 128 * 1024) {
            throw new Error('invalid utils.mediaText request');
          }
          if (context.mediaSource === undefined) {
            finishFetch(null);
            return;
          }
          pauseWatchdog();
          yieldExecutionSlot();
          try {
            finishFetch(await context.mediaSource.mediaText(request.ref, request.maxChars, controller.signal), true);
          } catch (error) {
            finishFetch({ error: error instanceof Error ? error.message : String(error) }, true);
          }
          return;
        }
        if (type === 'keywords') {
          const field = request.field;
          const text = request.text;
          if (typeof field !== 'string' || !(context.keywordFields ?? []).includes(field)) throw new Error('utils.keywords field is not declared');
          if (typeof text !== 'string') throw new Error('utils.keywords text must be a string');
          if (request.caseSensitive !== undefined && typeof request.caseSensitive !== 'boolean') throw new Error('utils.keywords caseSensitive must be a boolean');
          const value = context.keywordConfig?.[field];
          if (typeof value !== 'string') throw new Error('utils.keywords config is unavailable');
          finishFetch(matchKeywords(value, text, request.caseSensitive === true, 32,
            context.keywordCacheScope === undefined ? undefined : `${context.keywordCacheScope}\0${field}`));
          return;
        }
        if (type === 'paramOverride') {
          if (hook !== 'outbound' || context.paramOverride === undefined) throw new Error(`utils.paramOverride is not available in ${hook}`);
          if (!isRecord(request.body) || !isRecord(request.override)) throw new Error('utils.paramOverride body and override must be objects');
          finishFetch(context.paramOverride(request.body, request.override));
          return;
        }
        throw new Error('unsupported plugin utility');
      } catch (error) {
        finishFetch({ error: error instanceof Error ? error.message : String(error) });
      }
    };
    const fetchRequest = async (): Promise<void> => {
      const size = Atomics.load(state, 2);
      let request: PluginFetchRequest;
      try {
        request = unmarshal(Buffer.from(bytes.subarray(0, size)).toString('utf8')) as PluginFetchRequest;
        if (!['GET', 'HEAD', 'POST'].includes(request.method)) throw new Error('unsupported fetch method');
        if (request.responseType !== undefined && request.responseType !== 'json' && request.responseType !== 'bytes') throw new Error('unsupported fetch response type');
        assertAllowedUrl(request.url, context);
        validateHeaders(request.headers ?? {});
        if (request.body !== undefined && !BODY_HOOKS.has(hook)) throw new Error('this hook cannot send a fetch body');
        if (request.method !== 'POST' && request.body !== undefined) throw new Error('utils.fetch body requires method POST');
        const trustedOrigin = context.baseUrl === undefined ? null : new URL(context.baseUrl).origin;
        const proxy = context.proxy ?? '';
        const remainingFetchMs = MAX_TOTAL_FETCH_MS - fetchElapsed;
        if (remainingFetchMs <= 0) throw new Error('utils.fetch requests used up their time limit');
        let body: Buffer | undefined = request.body === undefined ? undefined : Buffer.from(request.body);
        if (body !== undefined && context.mediaSource !== undefined) {
          const expanded = await context.mediaSource.fetchBody(request.body!, controller.signal);
          if (expanded !== null) body = expanded.body;
        }
        fetchStarted = Date.now();
        const response = await sendChannelHttp(
          { setting: marshal({ proxy, tls_insecure_skip_verify: context.tlsInsecureSkipVerify === true }) },
          {
            method: request.method,
            url: request.url,
            headers: request.headers,
            body,
            signal: AbortSignal.any([controller.signal, AbortSignal.timeout(Math.min(MAX_FETCH_MS, remainingFetchMs))]),
            maxBytes: MAX_FETCH_BYTES,
            followRedirects: false,
            resolveAddress: proxy.trim() === ''
              ? async (url) => pinnedAddressLookup(url, trustedOrigin !== null && url.origin === trustedOrigin)
              : undefined,
            validateRedirect: (next, previous) => {
              assertAllowedUrl(next.toString(), context);
              if (next.protocol === 'http:' && previous.protocol === 'https:') throw new Error('HTTPS downgrade is not allowed');
            },
          },
        );
        const headers: Record<string, string> = {};
        for (const [name, value] of Object.entries(response.headers)) {
          if (value === undefined) continue;
          const canonical = name.split('-').map((part) => part === '' ? '' : part[0].toUpperCase() + part.slice(1).toLowerCase()).join('-');
          headers[canonical] = Array.isArray(value) ? value[0] : value;
        }
        const text = response.body.toString('utf8');
        if (request.responseType === 'bytes') finishFetch({ status: response.status, headers, body: response.body.toString('base64') }, true);
        else {
          let body: unknown = text;
          if (request.method !== 'HEAD') {
            try { body = unmarshal(text); } catch {}
          }
          finishFetch({ status: response.status, headers, body }, true);
        }
      } catch {
        finishFetch({ error: 'utils.fetch request failed' }, true);
      }
    };
    let reusable = true;
    try {
      releaseSlot = await this.acquireSlot(plugin, context.signal, context.admissionTimeoutMs);
      slotHeld = true;
      if (controller.signal.aborted) throw controller.signal.reason;
      runtime = this.acquireWorker(plugin);
      const current = runtime;
      let startupTimer: NodeJS.Timeout | null = null;
      try {
        await Promise.race([
          current.ready,
          new Promise<never>((_, reject) => {
            startupTimer = setTimeout(() => reject(new PluginRuntimeError('timeout', 'plugin initialization timed out')), STARTUP_TIMEOUT_MS);
          }),
        ]);
      } catch (error) {
        if (controller.signal.aborted) throw controller.signal.reason;
        reusable = false;
        current.terminated = true;
        void current.worker.terminate();
        if (error instanceof PluginRuntimeError) throw error;
        const message = String(error instanceof Error ? error.message : error);
        throw new PluginRuntimeError(/heap|memory|allocation|array buffer/i.test(message) ? 'memory' : 'error', sanitizePluginHookError(message));
      } finally {
        if (startupTimer !== null) clearTimeout(startupTimer);
      }
      if (controller.signal.aborted) throw controller.signal.reason;
      let removeWorkerListeners: (() => void) | null = null;
      const outcome = await new Promise<any>((resolve, reject) => {
        let settled = false;
        const onMessage = (message: { type: string; status?: number; value?: unknown; error?: string }): void => {
          if (settled) return;
          if (message.type === 'started') {
            armWatchdog();
            return;
          }
          if (message.type === 'keywords' || message.type === 'paramOverride') {
            utilityCount += 1;
            if (utilityCount > 256) {
              bytes.fill(0);
              bytes.set(Buffer.from('{"error":"plugin utility call limit reached"}'));
              Atomics.store(state, 2, Buffer.byteLength('{"error":"plugin utility call limit reached"}'));
              Atomics.store(state, 1, 0);
              wake();
            } else void utilityRequest(message.type, Atomics.load(state, 2));
            return;
          }
          if (message.type === 'fetch') {
            fetchCount += 1;
            if (fetchCount > MAX_FETCHES) {
              finishFetch({ error: 'utils.fetch allows at most 4 requests per hook call' }, true);
              return;
            }
            pauseWatchdog();
            yieldExecutionSlot();
            void fetchRequest();
            return;
          }
          if (message.type !== 'done') return;
          settled = true;
          if (watchdog !== null) clearTimeout(watchdog);
          if (message.status === 0) resolve(message.value);
          else if (message.status === 3) reject(new PluginRuntimeError('throw', sanitizePluginHookError(message.error ?? 'plugin execution failed')));
          else reject(new PluginRuntimeError('invalid_result', 'invalid plugin result'));
        };
        const onError = (error: Error): void => {
          if (settled) return;
          settled = true;
          if (controller.signal.aborted) { reject(controller.signal.reason); return; }
          const message = String(error.message ?? error);
          reject(new PluginRuntimeError(/heap|memory|allocation|array buffer/i.test(message) ? 'memory' : 'error', sanitizePluginHookError(message)));
        };
        const onExit = (code: number): void => {
          if (settled) return;
          settled = true;
          if (controller.signal.aborted) { reject(controller.signal.reason); return; }
          reject(new PluginRuntimeError('error', code === 0 ? 'plugin worker exited before returning a result' : `plugin worker exited with code ${code}`));
        };
        removeWorkerListeners = (): void => {
          current.worker.off('message', onMessage);
          current.worker.off('error', onError);
          current.worker.off('exit', onExit);
        };
        current.worker.on('message', onMessage);
        current.worker.once('error', onError);
        current.worker.once('exit', onExit);
        current.worker.postMessage({
          hook,
          hookPath: context.hookPath,
          hookArgs: context.hookArgs ?? [input],
          control,
          result,
          capabilities: CAPABILITIES,
          fetchBodyHooks: BODY_HOOKS,
          allowFetch: context.allowFetch,
          keywordFields: context.keywordFields ?? [],
          paramOverrideEnabled: hook === 'outbound' && context.paramOverride !== undefined,
          mediaEnabled: context.mediaSource !== undefined,
          preserveJSONOrder: Array.isArray(plugin.meta.requiredCapabilities) && plugin.meta.requiredCapabilities.includes('json-order@1'),
        });
        }).finally(() => removeWorkerListeners?.());
      return outcome;
    } catch (error) {
      if (runtime !== null && error instanceof PluginRuntimeError && ['timeout', 'canceled', 'memory', 'invalid_result', 'error'].includes(error.kind)) reusable = false;
      throw error;
    } finally {
      if (watchdog !== null) clearTimeout(watchdog);
      context.signal?.removeEventListener('abort', abort);
      if (parked) {
        const slot = this.pluginSlots.get(plugin);
        if (slot !== undefined) slot.parked = Math.max(0, slot.parked - 1);
        parked = false;
      }
      releaseHeldSlot();
      if (runtime !== null) this.releaseWorker(plugin, runtime, reusable);
    }
  }
}

function directoryExists(directory: string): boolean {
  return existsSync(directory);
}
