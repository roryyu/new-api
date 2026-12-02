import { Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';

import type { TaskPlugin } from '../../generated/sqlite';
import { marshal, unmarshal } from '../common/json';
import { sysError } from '../common/sys-log';
import { CHANNEL_STATUS_ENABLED } from '../common/constants';
import { UnknownMetaFieldError } from '../plugin-runtime/contract';
import { decodePluginIconDataURI } from '../plugin-runtime/icon';
import { PluginRuntime, taskPluginRevision, type LoadedPlugin, type PluginRuntimeStatus } from '../plugin-runtime/runtime';
import { AdvancedCustomConfig, parseAdvancedCustomRoute, parseChannelSettings, marshalChannelSettings } from '../relaykit/dto/channel-settings';
import { DatabaseService } from '../db/database';
import { ChannelHealthService } from './channel-health';
import { NodeSyncService, SYNC_TOPIC_CHANNELS, SYNC_TOPIC_OPTIONS, SYNC_TOPIC_PLUGINS } from './node-sync';
import { TaskPluginPricingService, type TaskPluginPricingIssue } from './task-plugin-pricing';

const MAX_SOURCE_BYTES = 8 * 1024 * 1024;
const MARKETPLACE_SOURCES_KEY = 'TaskPluginMarketplaceSources';
const DISABLED_FACTORY_KEYS_KEY = 'TaskPluginDisabledFactoryKeys';
const CHANNEL_TYPE_NEW_API = 60;
const CHANNEL_TYPE_TASK_PLUGIN = 61;
const TRANSFORM_HOOKS = ['ingress', 'request', 'outbound', 'egress', 'reply', 'report'];
const DEFAULT_MARKETPLACE_SOURCES = [
  { name: 'Official', index_url: 'https://www.newapi.ai/api/v1/plugins/index.json' },
  { name: 'GitHub', index_url: 'https://raw.githubusercontent.com/QuantumNous/new-api-plugins/main/index.json' },
  { name: 'Community', index_url: 'https://www.newapi.ai/api/v1/community/index.json' },
];

export interface TaskPluginMarketplaceSource {
  name: string;
  index_url: string;
}

export interface TaskPluginChannelRef {
  id: number;
  name: string;
  type: number;
}

export class TaskPluginManagementError extends Error {
  constructor(message: string, readonly usage?: { channels: TaskPluginChannelRef[]; in_flight_count: number }) {
    super(message);
    this.name = 'TaskPluginManagementError';
  }
}

interface PluginParts {
  task: boolean;
  provider: boolean;
  transform: boolean;
  transform_hooks: string[];
  login: boolean;
  refresh: boolean;
}

@Injectable()
export class TaskPluginManagementService {
  constructor(
    private readonly database: DatabaseService,
    private readonly runtime: PluginRuntime,
    private readonly nodeSync: NodeSyncService,
    private readonly channelHealth: ChannelHealthService,
    private readonly pricing: TaskPluginPricingService,
  ) {}

  async upload(body: unknown): Promise<Record<string, unknown>> {
    const input = record(body);
    const source = stringField(input, 'source');
    if (source === '') throw new TaskPluginManagementError('Source is required');
    if (Buffer.byteLength(source) > MAX_SOURCE_BYTES) throw new TaskPluginManagementError('plugin source exceeds 8 MiB');
    const enabled = booleanField(input, 'enabled') ?? true;
    const remark = stringField(input, 'remark');
    const expectedHash = stringField(input, 'sourceSha256').trim();
    const icon = stringField(input, 'icon').trim();
    const marketplaceUrl = stringField(input, 'marketplaceIndexUrl').trim();
    const sourceHash = createHash('sha256').update(source).digest('hex');
    if (expectedHash !== '' && expectedHash.toLowerCase() !== sourceHash) throw new TaskPluginManagementError('plugin source sha256 mismatch');

    let marketplaceKind = '';
    if (marketplaceUrl !== '') {
      const sources = await this.marketplaceSources();
      if (!sources.some((item) => item.index_url.trim() === marketplaceUrl)) {
        throw new TaskPluginManagementError("The plugin's marketplace source is not in the source list");
      }
      marketplaceKind = marketplaceSourceKind(marketplaceUrl);
    }

    const loaded = await this.runtime.compileSource(source);
    try {
      if (marketplaceKind !== '' && marketplaceKind !== 'official') {
        if (this.runtime.hasFactory(loaded.key)) {
          throw new TaskPluginManagementError(`A community plugin cannot use the key of the built-in plugin ${loaded.key}`);
        }
        if (!loaded.key.includes('_')) {
          throw new TaskPluginManagementError("A community plugin's key must start with its author's GitHub name and an underscore, like alice_foo");
        }
      }
      if (icon !== '') decodePluginIconDataURI(icon);
      const active = await this.database.main.taskPlugin.findFirst({ where: { key: loaded.key, active: true } });
      if (enabled) this.runtime.preflightRouting(loaded);
      else if (active?.enabled === true && active.version === loaded.version && !this.runtime.managementSnapshot().disabledFactoryKeys.has(loaded.key)) {
        await this.preflightFactory(loaded.key);
      }

      const row = await this.database.main.$transaction(async (tx) => {
        const existing = await tx.taskPlugin.findUnique({ where: { key_version: { key: loaded.key, version: loaded.version } } });
        if (existing !== null) {
          if (existing.source_hash !== sourceHash) throw new TaskPluginManagementError('plugin key and version already exist with different source');
          return tx.taskPlugin.update({
            where: { id: existing.id },
            data: { enabled, remark, ...(icon === '' ? {} : { icon }) },
          });
        }
        const serving = await tx.taskPlugin.findFirst({ where: { key: loaded.key, active: true }, select: { id: true } });
        return tx.taskPlugin.create({
          data: {
            key: loaded.key,
            api_version: Number(loaded.meta['apiVersion']),
            version: loaded.version,
            source,
            source_hash: sourceHash,
            icon,
            enabled,
            active: serving === null,
            created_at: BigInt(Math.floor(Date.now() / 1000)),
            remark,
          },
        });
      });
      await this.synchronizePlugins(SYNC_TOPIC_PLUGINS);
      const detail = await this.detailFromRow(row, loaded);
      if (row.active && row.enabled) detail['pricing_issues'] = await this.pricingIssues(row.key);
      return detail;
    } finally {
      await this.runtime.disposePlugin(loaded);
    }
  }

  async list(): Promise<Record<string, unknown>[]> {
    const rows = await this.database.main.taskPlugin.findMany({ orderBy: [{ key: 'asc' }, { created_at: 'desc' }, { id: 'desc' }] });
    const activeRows = new Map(rows.filter((row) => row.active).map((row) => [row.key, row]));
    const snapshot = this.runtime.managementSnapshot();
    const errors = this.runtime.pluginErrors();
    for (const [key, message] of this.runtime.unloadedOverrideErrors()) if (errors[key] === undefined) errors[key] = message;
    const keys = new Set([...snapshot.factory.keys(), ...rows.map((row) => row.key)]);
    const items: Record<string, unknown>[] = [];
    for (const key of keys) {
      const factory = snapshot.factory.get(key);
      const row = activeRows.get(key);
      const hasFactory = factory !== undefined;
      let item: Record<string, unknown>;
      if (row !== undefined) {
        let meta: Record<string, any> = { key: row.key, version: row.version, api_version: row.api_version };
        let compiled: LoadedPlugin | null = null;
        try {
          compiled = await this.runtime.compileSource(row.source, { key: row.key, version: row.version });
          meta = compiled.meta;
        } catch {
          meta = { key: row.key, version: row.version, api_version: row.api_version };
        }
        const override = snapshot.overrides.get(key);
        let runtimeStatus = 'registered';
        let runtimeError: string | undefined;
        if (errors[key] !== undefined && errors[key] !== '') {
          runtimeStatus = 'compile_failed';
          runtimeError = errors[key];
        } else if (override !== undefined) meta = override.meta;
        else if (!row.enabled) runtimeStatus = 'disabled_fallback';
        else runtimeStatus = 'not_registered';
        if (runtimeStatus === 'disabled_fallback' && hasFactory && snapshot.disabledFactoryKeys.has(key)) runtimeStatus = 'disabled';
        item = {
          meta,
          source: hasFactory ? 'override_over_factory' : 'override',
          enabled: row.enabled,
          active: row.active,
          source_hash: row.source_hash,
          has_icon: row.icon !== '',
          remark: row.remark,
          runtime_status: runtimeStatus,
          ...(runtimeError === undefined ? {} : { runtime_error: runtimeError }),
          ...(hasFactory ? { factory_meta: factory.meta } : {}),
          channel_count: 0,
          in_flight_count: 0,
          skipped_routes: this.skippedRoutes(key, String(meta['version'] ?? '')),
          ...this.servedParts(meta, compiled, runtimeStatus === 'registered'),
        };
        if (compiled !== null) await this.runtime.disposePlugin(compiled);
      } else {
        const source = await this.runtime.factorySource(key);
        const enabled = !snapshot.disabledFactoryKeys.has(key);
        item = {
          meta: factory?.meta ?? { key, version: '', api_version: 0 },
          source: 'factory',
          enabled,
          active: true,
          source_hash: source === null ? '' : createHash('sha256').update(source).digest('hex'),
          has_icon: await this.runtime.factoryIcon(key) !== null,
          remark: '',
          runtime_status: !enabled ? 'disabled' : errors[key] !== undefined && errors[key] !== '' ? 'compile_failed' : 'registered',
          ...(!enabled || errors[key] === undefined || errors[key] === '' ? {} : { runtime_error: errors[key] }),
          channel_count: 0,
          in_flight_count: 0,
          skipped_routes: this.skippedRoutes(key, String(factory?.meta['version'] ?? '')),
          ...this.servedParts(factory?.meta ?? {}, factory ?? null, enabled),
        };
      }
      if (!hasFactory) {
        const usage = await this.usage(key);
        item['channel_count'] = usage.channels.length;
        item['in_flight_count'] = usage.in_flight_count;
      }
      items.push(item);
    }
    return items.sort(comparePluginItems);
  }

  async runtimeStatus(): Promise<PluginRuntimeStatus> {
    const status = this.runtime.runtimeStatus();
    try {
      const rows = await this.database.main.taskPlugin.findMany({ where: { active: true }, omit: { source: true, icon: true } });
      delete status.database_error;
      status.database_revision = taskPluginRevision(rows);
    } catch {
      status.database_error = 'database snapshot unavailable';
    }
    return status;
  }

  async detail(key: string, version: string): Promise<Record<string, unknown>> {
    const row = await this.database.main.taskPlugin.findFirst({ where: { key, ...(version === '' ? { active: true } : { version }) } });
    if (row !== null) {
      const loaded = await this.runtime.compileSource(row.source, { key: row.key, version: row.version });
      try {
        return await this.detailFromRow(row, loaded);
      } finally {
        await this.runtime.disposePlugin(loaded);
      }
    }
    if (version !== '') throw new TaskPluginManagementError('override plugin version not found');
    const source = await this.runtime.factorySource(key);
    if (source === null) throw new TaskPluginManagementError('task plugin not found');
    const loaded = await this.runtime.compileSource(source, { key });
    try {
      return {
        meta: loaded.meta,
        source,
        layer: 'factory',
        has_icon: await this.runtime.factoryIcon(key) !== null,
        skipped_routes: this.skippedRoutes(key, loaded.version),
        ...this.servedParts(loaded.meta, loaded, !this.runtime.managementSnapshot().disabledFactoryKeys.has(key)),
      };
    } finally {
      await this.runtime.disposePlugin(loaded);
    }
  }

  async icon(key: string, version: string): Promise<{ mediaType: string; data: Buffer } | null> {
    const row = await this.database.main.taskPlugin.findFirst({ where: { key, ...(version === '' ? { active: true } : { version }) }, select: { icon: true } });
    const dataUri = row?.icon ?? (version === '' ? await this.runtime.factoryIcon(key) : null);
    if (dataUri === null) return null;
    if (typeof dataUri === 'string') {
      try { return decodePluginIconDataURI(dataUri); }
      catch { return null; }
    }
    return dataUri;
  }

  async versions(key: string): Promise<Record<string, unknown>[]> {
    const rows = await this.database.main.taskPlugin.findMany({ where: { key }, orderBy: [{ created_at: 'desc' }, { id: 'desc' }] });
    return rows.map((row) => ({ ...pluginRecord(row), id: row.id, created_at: Number(row.created_at), icon: undefined }));
  }

  async activate(key: string, body: unknown): Promise<{ pricing_issues: TaskPluginPricingIssue[] }> {
    const input = record(body);
    const version = stringField(input, 'version');
    if (version === '') throw new TaskPluginManagementError('Version is required');
    const target = await this.database.main.taskPlugin.findUnique({ where: { key_version: { key, version } } });
    if (target === null) throw new TaskPluginManagementError('plugin version not found');
    const loaded = await this.runtime.compileSource(target.source, { key, version });
    try {
      this.runtime.preflightRouting(loaded);
      await this.database.main.$transaction(async (tx) => {
        await tx.taskPlugin.updateMany({ where: { key }, data: { active: false } });
        await tx.taskPlugin.update({ where: { id: target.id }, data: { active: true, enabled: true } });
      });
    } finally {
      await this.runtime.disposePlugin(loaded);
    }
    await this.synchronizePlugins(SYNC_TOPIC_PLUGINS);
    return { pricing_issues: await this.pricingIssues(key) };
  }

  async setStatus(key: string, body: unknown, cascade: boolean, force: boolean): Promise<Record<string, unknown>> {
    const input = record(body);
    const enabled = booleanField(input, 'enabled');
    if (enabled === undefined) throw new TaskPluginManagementError('enabled is required');
    let disabledChannels = 0;
    let unboundChannels = 0;
    if (!enabled) {
      const usage = await this.usage(key);
      if ((usage.channels.length > 0 && !cascade) || (usage.in_flight_count > 0 && !force)) {
        throw new TaskPluginManagementError('task plugin is still in use', usage);
      }
      if (cascade) {
        for (const channel of usage.channels) {
          if (channel.type === CHANNEL_TYPE_NEW_API) {
            if (await this.unbind(channel.id, key)) {
              unboundChannels += 1;
              await this.nodeSync.bump(SYNC_TOPIC_CHANNELS);
            }
          } else if (await this.channelHealth.disableManually(channel.id, 'task plugin disabled')) disabledChannels += 1;
        }
      }
    }
    const active = await this.database.main.taskPlugin.findFirst({ where: { key, active: true } });
    if (enabled) {
      if (active !== null) {
        const loaded = await this.runtime.compileSource(active.source, { key, version: active.version });
        try { this.runtime.preflightRouting(loaded); }
        finally { await this.runtime.disposePlugin(loaded); }
      } else await this.preflightFactory(key);
    }
    const response: Record<string, unknown> = { plugin_enabled: enabled, disabled_channels: disabledChannels, unbound_channels: unboundChannels };
    if (this.runtime.hasFactory(key)) {
      const disabled = this.runtime.managementSnapshot().disabledFactoryKeys;
      const next = enabled ? [...disabled].filter((item) => item !== key) : [...new Set([...disabled, key])];
      await this.saveOption(DISABLED_FACTORY_KEYS_KEY, marshal(next.sort()));
      this.runtime.setDisabledFactoryKeys(next);
      await this.nodeSync.bump(SYNC_TOPIC_OPTIONS);
      if (active === null) {
        if (enabled) response['pricing_issues'] = await this.pricingIssues(key);
        return response;
      }
    }
    if (active === null) throw new TaskPluginManagementError('task plugin not found');
    await this.database.main.taskPlugin.update({ where: { id: active.id }, data: { enabled } });
    await this.synchronizePlugins(SYNC_TOPIC_PLUGINS);
    if (enabled) response['pricing_issues'] = await this.pricingIssues(key);
    return response;
  }

  async deleteVersion(key: string, version: string, force: boolean): Promise<{ pricing_issues: TaskPluginPricingIssue[] } | null> {
    const plugin = await this.database.main.taskPlugin.findUnique({ where: { key_version: { key, version } } });
    if (plugin === null) throw new TaskPluginManagementError('override plugin version not found; factory plugins cannot be deleted');
    if (plugin.active) {
      const versions = await this.versions(key);
      const promoted = versions.find((item) => item['version'] !== version) as TaskPlugin | undefined;
      if (promoted?.enabled === true) await this.preflightRow(promoted);
      else if (plugin.enabled && !this.runtime.managementSnapshot().disabledFactoryKeys.has(key)) await this.preflightFactory(key);
      if (!this.runtime.hasFactory(key)) {
        const usage = await this.usage(key);
        if ((usage.channels.length > 0 || usage.in_flight_count > 0) && !force) {
          throw new TaskPluginManagementError('task plugin is still in use', usage);
        }
      }
    }
    await this.database.main.$transaction(async (tx) => {
      const current = await tx.taskPlugin.findUnique({ where: { id: plugin.id } });
      if (current === null) throw new TaskPluginManagementError('override plugin version not found; factory plugins cannot be deleted');
      await tx.taskPlugin.delete({ where: { id: current.id } });
      if (current.active) {
        const promoted = await tx.taskPlugin.findFirst({ where: { key }, orderBy: [{ created_at: 'desc' }, { id: 'desc' }] });
        if (promoted !== null) await tx.taskPlugin.update({ where: { id: promoted.id }, data: { active: true } });
      }
    });
    await this.synchronizePlugins(SYNC_TOPIC_PLUGINS);
    return plugin.active ? { pricing_issues: await this.pricingIssues(key) } : null;
  }

  async dryRun(key: string, body: unknown): Promise<unknown> {
    const input = record(body);
    const hook = stringField(input, 'hook');
    if (hook === '') throw new TaskPluginManagementError('Hook is required');
    const member = stringField(input, 'member');
    const args = input['args'] ?? [];
    if (!Array.isArray(args)) throw new TaskPluginManagementError('invalid arguments');
    const row = await this.database.main.taskPlugin.findFirst({ where: { key, active: true } });
    const source = row?.source ?? await this.runtime.factorySource(key);
    if (source === null || source === undefined) throw new TaskPluginManagementError('task plugin not found');
    const loaded = await this.runtime.compileSource(source, { key });
    try {
      return await this.runtime.callPath(loaded, member === '' ? [hook] : [hook, member], args, { allowFetch: false });
    } finally {
      await this.runtime.disposePlugin(loaded);
    }
  }

  async marketplaceSources(): Promise<TaskPluginMarketplaceSource[]> {
    const row = await this.database.main.option.findUnique({ where: { key: MARKETPLACE_SOURCES_KEY } });
    const raw = row?.value.trim() ?? '';
    if (raw === '') return DEFAULT_MARKETPLACE_SOURCES.map((item) => ({ ...item }));
    try {
      const value: unknown = unmarshal(raw);
      if (value === null) return [];
      if (!Array.isArray(value)) return DEFAULT_MARKETPLACE_SOURCES.map((item) => ({ ...item }));
      const sources: TaskPluginMarketplaceSource[] = [];
      for (const item of value) {
        if (item !== null && (typeof item !== 'object' || Array.isArray(item))) {
          return DEFAULT_MARKETPLACE_SOURCES.map((source) => ({ ...source }));
        }
        const source = pluginRecord(item);
        if (['name', 'index_url'].some((field) => source[field] !== undefined && source[field] !== null && typeof source[field] !== 'string')) {
          return DEFAULT_MARKETPLACE_SOURCES.map((entry) => ({ ...entry }));
        }
        sources.push({
          name: typeof source['name'] === 'string' ? source['name'] : '',
          index_url: typeof source['index_url'] === 'string' ? source['index_url'] : '',
        });
      }
      return sources;
    } catch {
      return DEFAULT_MARKETPLACE_SOURCES.map((item) => ({ ...item }));
    }
  }

  async updateMarketplaceSources(body: unknown): Promise<TaskPluginMarketplaceSource[]> {
    if (body !== null && !Array.isArray(body)) throw new TaskPluginManagementError('invalid marketplace sources');
    const sources: TaskPluginMarketplaceSource[] = (body ?? []).map((raw) => {
      const source = pluginRecord(raw);
      const name = (typeof source['name'] === 'string' ? source['name'] : '').trim();
      const indexUrl = (typeof source['index_url'] === 'string' ? source['index_url'] : '').trim();
      if (name === '') throw new TaskPluginManagementError('marketplace source name is required');
      let parsed: URL;
      try { parsed = new URL(indexUrl); }
      catch { throw new TaskPluginManagementError('marketplace source index_url must be an absolute http(s) URL'); }
      if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.host === '') {
        throw new TaskPluginManagementError('marketplace source index_url must be an absolute http(s) URL');
      }
      return { name, index_url: indexUrl };
    });
    await this.saveOption(MARKETPLACE_SOURCES_KEY, marshal(sources));
    await this.nodeSync.bump(SYNC_TOPIC_OPTIONS);
    return sources;
  }

  async options(): Promise<Record<string, unknown>[]> {
    const snapshot = this.runtime.managementSnapshot();
    const seen = new Set<string>();
    const options: Record<string, unknown>[] = [];
    for (const [layer, metas] of [[0, snapshot.overrides], [1, snapshot.factory]] as const) {
      for (const entry of metas.values()) {
        if (seen.has(entry.key)) continue;
        if (layer === 1 && snapshot.disabledFactoryKeys.has(entry.key)) continue;
        let loaded = this.runtime.get(entry.key);
        const switchedOff = loaded === null;
        if (loaded === null) {
          loaded = this.runtime.getIgnoringMasterSwitch(entry.key);
          if (loaded === null || !this.transformHooks(loaded).length) continue;
        }
        const parts = this.loadedParts(loaded);
        if (switchedOff) parts.task = parts.provider = parts.login = parts.refresh = false;
        seen.add(entry.key);
        const iconRow = layer === 0
          ? await this.database.main.taskPlugin.findFirst({ where: { key: entry.key, active: true }, select: { icon: true } })
          : null;
        const hasIcon = layer === 0 ? iconRow !== null && iconRow.icon !== '' : await this.runtime.factoryIcon(entry.key) !== null;
        const keyHint = String(loaded.meta['keyHint'] ?? '');
        options.push({
          key: entry.meta['key'],
          name: entry.meta['name'],
          description: entry.meta['description'],
          icon: entry.meta['icon'],
          hasIcon,
          baseUrl: entry.meta['baseUrl'],
          sortPriority: entry.meta['sortPriority'],
          website: entry.meta['website'],
          models: entry.meta['models'],
          channelTypes: entry.meta['channelTypes'],
          upstreams: entry.meta['upstreams'],
          usageSchema: entry.meta['usageSchema'],
          usageProfiles: entry.meta['usageProfiles'],
          configSchema: entry.meta['configSchema'],
          ...parts,
          samples: [...(Array.isArray(entry.meta['samples']) ? entry.meta['samples'] : [])],
          optional: entry.meta['optional'],
          scope: entry.meta['scope'],
          channelConfig: loaded.meta['channelConfig'],
          keyHint: keyHint === '' ? null : keyHint,
          checkKey: loaded.exports.includes('checkKey'),
          balance: loaded.exports.includes('buildBalanceRequest') && loaded.exports.includes('parseBalance'),
          relayPaths: relayPaths(loaded.meta),
          responsesWebsocket: servesResponsesWebSocket(loaded.meta),
          ...(entry.meta['name_i18n'] === undefined ? {} : { name_i18n: entry.meta['name_i18n'] }),
        });
      }
    }
    return options.sort(comparePluginItems);
  }

  private async detailFromRow(row: TaskPlugin, loaded?: LoadedPlugin): Promise<Record<string, unknown>> {
    const temporary = loaded === undefined;
    if (loaded === undefined) loaded = await this.runtime.compileSource(row.source, { key: row.key, version: row.version });
    try {
      return {
        plugin: { ...pluginRecord(row), id: row.id, created_at: Number(row.created_at), icon: undefined },
        meta: loaded.meta,
        source: row.source,
        layer: 'override',
        has_icon: row.icon !== '',
        skipped_routes: this.skippedRoutes(row.key, row.version),
        ...this.servedParts(loaded.meta, loaded, row.active && row.enabled),
      };
    } finally {
      if (temporary) await this.runtime.disposePlugin(loaded);
    }
  }

  private servedParts(meta: Record<string, any>, loaded: LoadedPlugin | null, served: boolean): PluginParts {
    if (served && loaded !== null && this.runtime.get(String(meta['key']))?.version === loaded.version) return this.loadedParts(loaded);
    const hooks = this.transformHooks(loaded ?? { exports: [] });
    return {
      task: String(meta['fetchMode'] ?? '') !== '',
      provider: Array.isArray(meta['relay']) && meta['relay'].length > 0,
      transform: hooks.length > 0,
      transform_hooks: hooks,
      login: false,
      refresh: false,
    };
  }

  private loadedParts(plugin: LoadedPlugin): PluginParts {
    const hooks = this.transformHooks(plugin);
    return {
      task: String(plugin.meta['fetchMode'] ?? '') !== '',
      provider: Array.isArray(plugin.meta['relay']) && plugin.meta['relay'].length > 0,
      transform: hooks.length > 0,
      transform_hooks: hooks,
      login: plugin.exports.includes('login'),
      refresh: plugin.exports.includes('refresh'),
    };
  }

  private transformHooks(plugin: Pick<LoadedPlugin, 'exports'>): string[] {
    return TRANSFORM_HOOKS.filter((hook) => plugin.exports.includes(hook));
  }

  private skippedRoutes(key: string, version: string): string[] {
    const generation = this.runtime.currentGeneration();
    if (generation === null) return [];
    const plugin = generation.get(key);
    if (plugin === null || plugin === undefined || plugin.version !== version) return [];
    return generation.skipped.filter((entry) => entry.pluginKey === key).map((entry) => `${entry.route.method} ${entry.route.path}`);
  }

  private async usage(key: string): Promise<{ channels: TaskPluginChannelRef[]; in_flight_count: number }> {
    const channels = await this.database.main.channel.findMany({
      where: { type: { in: [CHANNEL_TYPE_NEW_API, CHANNEL_TYPE_TASK_PLUGIN] }, status: CHANNEL_STATUS_ENABLED },
      select: { id: true, name: true, type: true, setting: true },
    });
    const refs = channels.filter((channel) => parseChannelSettings(unmarshal(channel.setting ?? '')).bindsTaskPlugin(key))
      .map(({ id, name, type }) => ({ id, name, type }));
    const inFlight = await this.database.main.task.count({ where: { platform: key, status: { notIn: ['SUCCESS', 'FAILURE'] } } });
    return { channels: refs, in_flight_count: inFlight };
  }

  private async unbind(channelId: number, key: string): Promise<boolean> {
    const channel = await this.database.main.channel.findUnique({ where: { id: channelId } });
    if (channel === null) return false;
    const settings = parseChannelSettings(unmarshal(channel.setting ?? ''));
    if (!settings.bindsTaskPlugin(key)) return false;
    if (settings.task_plugin_key === key) settings.task_plugin_key = '';
    settings.task_extend_plugin_keys = (settings.task_extend_plugin_keys ?? []).filter((item) => item !== key);
    await this.database.main.channel.update({ where: { id: channelId }, data: { setting: marshal(marshalChannelSettings(settings)) } });
    return true;
  }

  private async preflightRow(row: TaskPlugin): Promise<void> {
    const loaded = await this.runtime.compileSource(row.source, { key: row.key, version: row.version });
    try { this.runtime.preflightRouting(loaded); }
    finally { await this.runtime.disposePlugin(loaded); }
  }

  private async preflightFactory(key: string): Promise<void> {
    const source = await this.runtime.factorySource(key);
    if (source === null) return;
    const loaded = await this.runtime.compileSource(source, { key });
    try { this.runtime.preflightRouting(loaded); }
    finally { await this.runtime.disposePlugin(loaded); }
  }

  private async synchronizePlugins(topic: string): Promise<void> {
    await this.runtime.reload();
    const errors: Record<string, string> = {};
    const rows = await this.database.main.taskPlugin.findMany({ where: { active: true, enabled: true }, select: { key: true } });
    const runtimeErrors = this.runtime.pluginErrors();
    const unloaded = this.runtime.unloadedOverrideErrors();
    for (const row of rows) {
      const message = runtimeErrors[row.key] ?? unloaded.get(row.key) ?? '';
      if (this.runtime.getIgnoringMasterSwitch(row.key) === null || message !== '') errors[row.key] = message;
    }
    this.nodeSync.setTopicErrors(SYNC_TOPIC_PLUGINS, errors);
    await this.nodeSync.bump(topic);
  }

  private async pricingIssues(key: string): Promise<TaskPluginPricingIssue[]> {
    try { return await this.pricing.issues(key); }
    catch (error) {
      sysError(`read pricing issues of task plugin ${key}: ${error instanceof Error ? error.message : String(error)}`);
      return [];
    }
  }

  private async saveOption(key: string, value: string): Promise<void> {
    await this.database.main.option.upsert({ where: { key }, create: { key, value }, update: { value } });
  }
}

function record(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new TaskPluginManagementError('Invalid parameters');
  return value as Record<string, unknown>;
}

function stringField(input: Record<string, unknown>, key: string): string {
  const value = input[key];
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw new TaskPluginManagementError('Invalid parameters');
  return value;
}

function booleanField(input: Record<string, unknown>, key: string): boolean | undefined {
  const value = input[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'boolean') throw new TaskPluginManagementError('Invalid parameters');
  return value;
}

function pluginRecord(value: unknown): Record<string, any> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, any> : {};
}

function comparePluginItems(left: Record<string, any>, right: Record<string, any>): number {
  const leftPriority = Number(left['meta']?.['sortPriority'] ?? left['sortPriority'] ?? 0);
  const rightPriority = Number(right['meta']?.['sortPriority'] ?? right['sortPriority'] ?? 0);
  if (leftPriority !== rightPriority) return rightPriority - leftPriority;
  const leftKey = String(left['meta']?.['key'] ?? left['key'] ?? '');
  const rightKey = String(right['meta']?.['key'] ?? right['key'] ?? '');
  return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
}

function marketplaceSourceKind(value: string): string {
  if (value === DEFAULT_MARKETPLACE_SOURCES[0].index_url || value === DEFAULT_MARKETPLACE_SOURCES[1].index_url) return 'official';
  if (value === DEFAULT_MARKETPLACE_SOURCES[2].index_url) return 'community';
  return 'third_party';
}

function relayPaths(meta: Record<string, any>): string[] {
  const paths: string[] = [];
  if (!Array.isArray(meta['relay'])) return paths;
  for (const raw of meta['relay']) {
    const path = String(pluginRecord(raw)['incoming_path'] ?? '').trim();
    if (!paths.includes(path)) paths.push(path);
  }
  return paths;
}

function servesResponsesWebSocket(meta: Record<string, any>): boolean {
  if (!Array.isArray(meta['relay'])) return false;
  return meta['relay'].some((raw) => {
    const route = parseAdvancedCustomRoute(raw);
    const config = new AdvancedCustomConfig();
    config.routes = [route];
    return config.matchPath('/v1/responses') !== null && route.isNative();
  });
}

export function taskPluginManagementError(error: unknown): { message: string; usage?: { channels: TaskPluginChannelRef[]; in_flight_count: number }; unknownField?: string } {
  if (error instanceof UnknownMetaFieldError) {
    return {
      unknownField: error.field,
      message: `Plugin metadata contains an unknown field "${error.field}". If this plugin was downloaded from the official marketplace, it may require a newer version of new-api. Try updating new-api and installing the plugin again.`,
    };
  }
  if (error instanceof TaskPluginManagementError) {
    return { message: error.message, ...(error.usage === undefined ? {} : { usage: error.usage }) };
  }
  return { message: error instanceof Error ? error.message : String(error) };
}
