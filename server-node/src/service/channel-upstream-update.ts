import { Injectable } from '@nestjs/common';

import type { Channel } from '../../generated/sqlite';
import {
  CHANNEL_STATUS_ENABLED,
  CHANNEL_TYPE_ALI,
  CHANNEL_TYPE_ANTHROPIC,
  CHANNEL_TYPE_CODEX,
  CHANNEL_TYPE_GEMINI,
  CHANNEL_TYPE_MOONSHOT,
  CHANNEL_TYPE_OLLAMA,
  CHANNEL_TYPE_TASK_PLUGIN,
  CHANNEL_TYPE_VOLCENGINE,
  CHANNEL_TYPE_ZHIPU_V4,
  channelSpecialBases,
  debugEnabled,
  getChannelBaseURL,
  isAdvancedCustomChannel,
} from '../common/constants';
import { marshal, unmarshal } from '../common/json';
import { sysError, sysLog } from '../common/sys-log';
import { loadEnv } from '../config/env';
import { DatabaseService } from '../db/database';
import { translate } from '../i18n';
import { updateAbilities } from '../model/ability';
import { selectChannelCredential } from '../model/channel-key';
import {
  marshalChannelOtherSettings,
  parseChannelOtherSettings,
  type ChannelOtherSettings,
} from '../relaykit/dto/channel-settings';
import {
  applyAdvancedCustomRouteAuth,
  resolveRawTarget,
} from '../relay/upstream/advanced-custom-route';
import { applyHeaderOverrideValues } from '../relay/upstream/header-overrides';
import { channelRequestError, sendChannelHttp } from './channel-http';
import { CodexModelsService } from './codex-models';
import { NodeSyncService, SYNC_TOPIC_CHANNELS } from './node-sync';
import { NotificationService } from './notification';
import { compileAffinityRegex } from './channel-affinity-regex';
import { ProviderPluginManagementService } from './provider-plugin-management';

const TASK_BATCH_SIZE = 100;
const NOTIFY_SUPPRESS_SECONDS = 86_400;
const NOTIFY_MAX_CHANNELS = 8;
const NOTIFY_MAX_MODELS = 12;
const NOTIFY_MAX_FAILED_CHANNELS = 10;

export interface DetectChannelUpstreamUpdatesResult {
  channel_id: number;
  channel_name: string;
  add_models: string[];
  remove_models: string[];
  last_check_time: number;
  auto_added_models: number;
}

export interface ApplyChannelUpstreamUpdatesResult {
  id: number;
  added_models: string[];
  removed_models: string[];
  ignored_models: string[];
  remaining_models: string[];
  remaining_remove_models: string[];
  models: string;
  settings: Record<string, unknown>;
}

export interface ApplyAllChannelUpstreamUpdatesResult {
  channel_id: number;
  channel_name: string;
  added_models: string[];
  removed_models: string[];
  remaining_models: string[];
  remaining_remove_models: string[];
}

export interface UpstreamModelUpdateSummary {
  checked_channels: number;
  changed_channels: number;
  detected_add_models: number;
  detected_remove_models: number;
  failed_channels: number;
  auto_added_models: number;
}

interface ChannelSummary {
  name: string;
  add: number;
  remove: number;
}

@Injectable()
export class ChannelUpstreamUpdateService {
  private readonly env = loadEnv();
  private lastNotification = { at: 0, changed: 0, failed: 0 };

  constructor(
    private readonly database: DatabaseService,
    private readonly codexModels: CodexModelsService,
    private readonly nodeSync: NodeSyncService,
    private readonly notification: NotificationService,
    private readonly providerPlugins: ProviderPluginManagementService,
  ) {}

  async detect(id: number, signal?: AbortSignal): Promise<DetectChannelUpstreamUpdatesResult> {
    const channel = await this.getChannel(id);
    const settings = otherSettings(channel);
    const checked = await this.check(channel, settings, true, false, signal);
    return {
      channel_id: channel.id,
      channel_name: channel.name,
      add_models: normalizeModelNames(settings.upstream_model_update_last_detected_models),
      remove_models: normalizeModelNames(settings.upstream_model_update_last_removed_models),
      last_check_time: settings.upstream_model_update_last_check_time ?? 0,
      auto_added_models: checked.autoAdded,
    };
  }

  async apply(
    id: number,
    addModels: string[],
    ignoreModels: string[],
    removeModels: string[],
  ): Promise<ApplyChannelUpstreamUpdatesResult> {
    const channel = await this.getChannel(id);
    const settings = otherSettings(channel);
    const pendingAdd = normalizeModelNames(settings.upstream_model_update_last_detected_models);
    const pendingRemove = normalizeModelNames(settings.upstream_model_update_last_removed_models);
    const added = intersectModelNames(addModels, pendingAdd);
    const ignored = intersectModelNames(ignoreModels, pendingAdd);
    const removed = subtractModelNames(intersectModelNames(removeModels, pendingRemove), added);
    const original = normalizeModelNames(channelModels(channel));
    const next = applySelectedModelChanges(original, added, removed);
    const modelsChanged = !sameModels(original, next);
    settings.upstream_model_update_ignored_models = subtractModelNames(
      mergeModelNames(settings.upstream_model_update_ignored_models, ignored),
      added,
    );
    const remainingAdd = subtractModelNames(pendingAdd, [...added, ...ignored]);
    const remainingRemove = subtractModelNames(pendingRemove, removed);
    settings.upstream_model_update_last_detected_models = remainingAdd;
    settings.upstream_model_update_last_removed_models = remainingRemove;
    settings.upstream_model_update_last_check_time = nowSeconds();
    const updated = await this.persist(channel, settings, modelsChanged ? next.join(',') : channel.models, modelsChanged);
    return {
      id: channel.id,
      added_models: added,
      removed_models: removed,
      ignored_models: ignored,
      remaining_models: remainingAdd,
      remaining_remove_models: remainingRemove,
      models: updated.models,
      settings: marshalChannelOtherSettings(otherSettings(updated)),
    };
  }

  async applyAll(): Promise<{ processed_channels: number; added_models: number; removed_models: number; failed_channel_ids: number[]; results: ApplyAllChannelUpstreamUpdatesResult[] }> {
    const results: ApplyAllChannelUpstreamUpdatesResult[] = [];
    const failed: number[] = [];
    let addedCount = 0;
    let removedCount = 0;
    let lastId = 0;
    while (true) {
      const channels = await this.database.main.channel.findMany({
        where: { status: CHANNEL_STATUS_ENABLED, id: { gt: lastId } },
        orderBy: { id: 'asc' },
        take: TASK_BATCH_SIZE,
      });
      if (channels.length === 0) break;
      for (const channel of channels) {
        const settings = otherSettings(channel);
        if (settings.upstream_model_update_check_enabled !== true) continue;
        const pendingAdd = normalizeModelNames(settings.upstream_model_update_last_detected_models);
        const pendingRemove = normalizeModelNames(settings.upstream_model_update_last_removed_models);
        if (pendingAdd.length === 0 && pendingRemove.length === 0) continue;
        try {
          const applied = await this.apply(channel.id, pendingAdd, [], pendingRemove);
          addedCount += applied.added_models.length;
          removedCount += applied.removed_models.length;
          results.push({
            channel_id: applied.id,
            channel_name: channel.name,
            added_models: applied.added_models,
            removed_models: applied.removed_models,
            remaining_models: applied.remaining_models,
            remaining_remove_models: applied.remaining_remove_models,
          });
        } catch {
          failed.push(channel.id);
        }
      }
      lastId = channels.at(-1)!.id;
      if (channels.length < TASK_BATCH_SIZE) break;
    }
    return {
      processed_channels: results.length,
      added_models: addedCount,
      removed_models: removedCount,
      failed_channel_ids: failed,
      results,
    };
  }

  async run(
    force: boolean,
    allowAutoApply: boolean,
    signal?: AbortSignal,
    report?: (processed: number, total: number) => Promise<void>,
  ): Promise<UpstreamModelUpdateSummary> {
    const summary: UpstreamModelUpdateSummary = {
      checked_channels: 0,
      changed_channels: 0,
      detected_add_models: 0,
      detected_remove_models: 0,
      failed_channels: 0,
      auto_added_models: 0,
    };
    const failedIds: number[] = [];
    const channels: ChannelSummary[] = [];
    const addSamples: string[] = [];
    const removeSamples: string[] = [];
    const total = await this.database.main.channel.count({ where: { status: CHANNEL_STATUS_ENABLED } }).catch(() => 0);
    let processed = 0;
    let lastId = 0;
    scan: while (true) {
      signal?.throwIfAborted();
      const batch = await this.database.main.channel.findMany({
        where: { status: CHANNEL_STATUS_ENABLED, id: { gt: lastId } },
        orderBy: { id: 'asc' },
        take: TASK_BATCH_SIZE,
      });
      if (batch.length === 0) break;
      lastId = batch.at(-1)!.id;
      for (const channel of batch) {
        signal?.throwIfAborted();
        processed += 1;
        await report?.(processed, total);
        const settings = otherSettings(channel);
        if (settings.upstream_model_update_check_enabled !== true) continue;
        summary.checked_channels += 1;
        try {
          const checked = await this.check(channel, settings, force, allowAutoApply, signal);
          const additions = normalizeModelNames(settings.upstream_model_update_last_detected_models);
          const removals = normalizeModelNames(settings.upstream_model_update_last_removed_models);
          const addCount = additions.length + checked.autoAdded;
          summary.detected_add_models += addCount;
          summary.detected_remove_models += removals.length;
          summary.auto_added_models += checked.autoAdded;
          if (addCount > 0 || removals.length > 0) {
            summary.changed_channels += 1;
            channels.push({ name: channel.name, add: addCount, remove: removals.length });
          }
          mergeInto(addSamples, additions);
          mergeInto(removeSamples, removals);
          if (this.env.cache.pollingInterval > 0) await abortableDelay(this.env.cache.pollingInterval * 1000, signal);
        } catch (error) {
          if (signal?.aborted) break scan;
          summary.failed_channels += 1;
          failedIds.push(channel.id);
          sysError(`upstream model update check failed: channel_id=${channel.id} channel_name=${channel.name} err=${error instanceof Error ? error.message : String(error)}`);
        }
      }
      if (batch.length < TASK_BATCH_SIZE) break;
    }
    if (signal?.aborted !== true) await report?.(total, total);
    if (summary.checked_channels > 0 || debugEnabled.value) {
      sysLog(`upstream model update task done: checked_channels=${summary.checked_channels} changed_channels=${summary.changed_channels} detected_add_models=${summary.detected_add_models} detected_remove_models=${summary.detected_remove_models} failed_channels=${summary.failed_channels} auto_added_models=${summary.auto_added_models}`);
    }
    if (summary.changed_channels > 0 || summary.failed_channels > 0) {
      const now = nowSeconds();
      if (now - this.lastNotification.at < NOTIFY_SUPPRESS_SECONDS &&
        this.lastNotification.changed === summary.changed_channels &&
        this.lastNotification.failed === summary.failed_channels) {
        return summary;
      }
      this.lastNotification = { at: now, changed: summary.changed_channels, failed: summary.failed_channels };
      await this.notification.notifyUpstreamModelUpdateWatchers((lang) => ({
        subject: translate(lang, 'channel.upstream_update_notify_subject'),
        content: this.notificationContent(lang, summary, failedIds, channels, addSamples, removeSamples),
      }));
    }
    return summary;
  }

  private async check(
    channel: Channel,
    settings: ChannelOtherSettings,
    force: boolean,
    allowAutoApply: boolean,
    signal?: AbortSignal,
  ): Promise<{ modelsChanged: boolean; autoAdded: number }> {
    const minimum = this.env.tasks.channelUpstreamModelUpdateMinCheckIntervalSeconds;
    const interval = minimum >= 0 ? minimum : 300;
    if (!force && interval > 0 && nowSeconds() - (settings.upstream_model_update_last_check_time ?? 0) < interval) {
      return { modelsChanged: false, autoAdded: 0 };
    }
    settings.upstream_model_update_last_check_time = nowSeconds();
    try {
      const upstream = await this.fetchModels(channel, signal);
      const mapping = modelMapping(channel.model_mapping ?? '');
      const redirectSources = new Set(Object.keys(mapping));
      const redirectTargets = new Set(Object.values(mapping));
      const local = channelModels(channel);
      const ignored = ignoredModelMatchers(settings.upstream_model_update_ignored_models);
      const additions = upstream.filter((model) =>
        !local.includes(model) && !redirectTargets.has(model) && !ignored.some((matches) => matches(model)));
      const removals = local.filter((model) => !upstream.includes(model) && !redirectSources.has(model));
      let modelsChanged = false;
      let autoAdded = 0;
      if (allowAutoApply && settings.upstream_model_update_auto_sync_enabled === true) {
        const next = mergeModelNames(local, additions);
        modelsChanged = !sameModels(normalizeModelNames(local), next);
        autoAdded = additions.length;
        settings.upstream_model_update_last_detected_models = [];
        settings.upstream_model_update_last_removed_models = [];
        await this.persist(channel, settings, modelsChanged ? next.join(',') : channel.models, modelsChanged);
      } else {
        settings.upstream_model_update_last_detected_models = normalizeModelNames(additions);
        settings.upstream_model_update_last_removed_models = normalizeModelNames(removals);
        await this.persist(channel, settings, channel.models, false);
      }
      return { modelsChanged, autoAdded };
    } catch (error) {
      await this.persist(channel, settings, channel.models, false);
      throw error;
    }
  }

  async fetchModels(channel: Channel, signal?: AbortSignal): Promise<string[]> {
    if (channel.type === CHANNEL_TYPE_TASK_PLUGIN) {
      const plugin = this.providerPlugins.binding(channel);
      const route = this.providerPlugins.modelListRoute(plugin);
      if (route === null) return this.providerPlugins.staticModels(plugin);
      return parseStrictOpenAIModels(await this.providerPlugins.fetchModelList(channel, plugin, route, signal));
    }
    if (channel.type === CHANNEL_TYPE_CODEX) return this.codexModels.fetchChannelModels(channel, signal);
    const base = channel.base_url === null || channel.base_url === '' ? getChannelBaseURL(channel.type) : channel.base_url;
    if (channel.type === CHANNEL_TYPE_OLLAMA) {
      const key = channel.key.split('\n')[0]?.trim() ?? '';
      const headers: Record<string, string> = {};
      if (key !== '') headers['Authorization'] = `Bearer ${key}`;
      const url = joinURL(base, '/api/tags');
      const response = await this.request(channel, 'GET', url, headers, signal);
      if (response.status !== 200) throw new Error(`upstream status: ${response.status}`);
      const body = decodeObject(response.body);
      const values = collectJSONValues(response.body.toString('utf8'));
      const models = jsonField(body, 'models').value;
      validateJSONFieldType(values, '/models', 'response', 'models', ['array']);
      if (models !== undefined && models !== null && !Array.isArray(models)) throw new Error('response.models must be an array or null');
      const names: string[] = [];
      for (const [index, item] of (Array.isArray(models) ? models : []).entries()) {
        if (item === null) continue;
        if (!isRecord(item)) throw new Error(`models[${index}] must be an object or null`);
        const path = `/models/${index}`;
        for (const field of ['name', 'digest', 'modified_at']) {
          validateJSONFieldType(values, `${path}/${field}`, `models[${index}]`, field, ['string']);
          const value = jsonField(item, field).value;
          if (value !== undefined && value !== null && typeof value !== 'string') throw new Error(`models[${index}].${field} must be a string or null`);
        }
        validateJSONInt64Field(values, `${path}/size`, `models[${index}]`, 'size');
        const details = jsonField(item, 'details').value;
        if (details !== undefined && details !== null) {
          if (!isRecord(details)) throw new Error(`models[${index}].details must be an object or null`);
          for (const field of ['parent_model', 'format', 'family', 'parameter_size', 'quantization_level']) {
            validateJSONFieldType(values, `${path}/details/${field}`, `models[${index}].details`, field, ['string']);
            const value = jsonField(details, field).value;
            if (value !== undefined && value !== null && typeof value !== 'string') throw new Error(`models[${index}].details.${field} must be a string or null`);
          }
          const families = jsonField(details, 'families').value;
          validateJSONFieldType(values, `${path}/details/families`, `models[${index}].details`, 'families', ['array']);
          if (families !== undefined && families !== null) {
            if (!Array.isArray(families) || families.some((family) => family !== null && typeof family !== 'string')) {
              throw new Error(`models[${index}].details.families must be an array of strings or null`);
            }
          }
        }
        const name = jsonField(item, 'name').value;
        if (typeof name === 'string') names.push(name);
      }
      return normalizeModelNames(names);
    }
    if (channel.type === CHANNEL_TYPE_GEMINI) {
      const selected = await selectChannelCredential(this.database.main, channel);
      const models: string[] = [];
      let pageToken = '';
      for (let page = 0; page < 100; page += 1) {
        signal?.throwIfAborted();
        const url = new URL(joinURL(base, '/v1beta/models'));
        if (pageToken !== '') url.searchParams.set('pageToken', pageToken);
        const response = await this.request(selected.channel, 'GET', url.toString(), { 'x-goog-api-key': selected.usingKey }, signal);
        if (response.status !== 200) throw new Error(`upstream status: ${response.status}`);
        const body = decodeObject(response.body);
        const values = collectJSONValues(response.body.toString('utf8'));
        const entries = jsonField(body, 'models').value;
        validateJSONFieldType(values, '/models', 'response', 'models', ['array']);
        if (entries !== undefined && entries !== null && !Array.isArray(entries)) throw new Error('response.models must be an array or null');
        for (const [index, item] of (Array.isArray(entries) ? entries : []).entries()) {
          if (item === null) continue;
          if (!isRecord(item)) throw new Error(`models[${index}] must be an object or null`);
          const methods = jsonField(item, 'supportedGenerationMethods').value;
          validateJSONFieldType(values, `/models/${index}/supportedGenerationMethods`, `models[${index}]`, 'supportedGenerationMethods', ['array']);
          if (methods !== undefined && methods !== null && !Array.isArray(methods)) throw new Error(`models[${index}].supportedGenerationMethods must be an array or null`);
          const name = jsonField(item, 'name').value;
          if (typeof name === 'string') models.push(name.replace(/^models\//, ''));
        }
        const next = jsonField(body, 'nextPageToken').value;
        validateJSONFieldType(values, '/nextPageToken', 'response', 'nextPageToken', ['string']);
        if (next !== undefined && next !== null && typeof next !== 'string') throw new Error('response.nextPageToken must be a string or null');
        if (typeof next !== 'string' || next === '') break;
        pageToken = next;
      }
      return normalizeModelNames(models);
    }
    if (isAdvancedCustomChannel(channel.type)) {
      const settings = otherSettings(channel);
      const route = settings.advanced_custom?.modelListRoute() ?? null;
      if (route === null) throw new Error('advanced_custom model list route is not configured');
      settings.advanced_custom?.validate();
      const selected = await selectChannelCredential(this.database.main, { ...channel, key: channel.key });
      const headers = new Headers();
      let url = resolveRawTarget(base, route.upstream_path);
      if (route.auth === undefined) headers.set('Authorization', `Bearer ${selected.usingKey}`);
      const authorized = applyAdvancedCustomRouteAuth(selected.channel, route, url, headers);
      url = authorized.url;
      applyHeaderOverrideValues(headers, headerOverrides(channel), selected.usingKey);
      const response = await this.request(selected.channel, 'GET', url, Object.fromEntries(headers), signal);
      if (response.status !== 200) throw new Error(`status code: ${response.status}`);
      return parseStrictOpenAIModels(response.body);
    }
    const selected = await selectChannelCredential(this.database.main, channel);
    const headers = new Headers();
    if (selected.channel.type === CHANNEL_TYPE_ANTHROPIC) {
      headers.set('x-api-key', selected.usingKey);
      headers.set('anthropic-version', '2023-06-01');
    } else {
      headers.set('Authorization', `Bearer ${selected.usingKey}`);
    }
    applyHeaderOverrideValues(headers, headerOverrides(selected.channel), selected.usingKey);
    const url = this.modelListURL(selected.channel, base);
    const response = await this.request(selected.channel, 'GET', url, Object.fromEntries(headers), signal);
    if (response.status !== 200) throw new Error(`status code: ${response.status}`);
    return parseOpenAIModels(response.body);
  }

  private modelListURL(channel: Channel, base: string): string {
    const special = Object.hasOwn(channelSpecialBases, base) ? channelSpecialBases[base] : undefined;
    if (channel.type === CHANNEL_TYPE_ALI) return joinURL(base, '/compatible-mode/v1/models');
    if (channel.type === CHANNEL_TYPE_ZHIPU_V4) {
      return special === undefined ? joinURL(base, '/api/paas/v4/models') : joinURL(special.openaiBaseUrl, '/models');
    }
    if (channel.type === CHANNEL_TYPE_VOLCENGINE) {
      return special === undefined ? joinURL(base, '/api/v3/models') : joinURL(special.openaiBaseUrl, '/v1/models');
    }
    if (channel.type === CHANNEL_TYPE_MOONSHOT) {
      return special === undefined ? joinURL(base, '/v1/models') : joinURL(special.openaiBaseUrl, '/models');
    }
    return joinURL(base, '/v1/models');
  }

  private async request(
    channel: Channel,
    method: 'GET' | 'POST',
    url: string,
    headers: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<{ status: number; body: Buffer }> {
    try {
      return await sendChannelHttp(channel, {
        method,
        url,
        headers,
        signal,
        authorizeRedirect: (next, previous) => next.origin === previous.origin,
      });
    } catch (error) {
      throw channelRequestError(error, channel.key, url, headers);
    }
  }

  private async persist(channel: Channel, settings: ChannelOtherSettings, models: string, modelsChanged: boolean): Promise<Channel> {
    const updated = await this.database.main.$transaction(async (tx) => {
      const row = await tx.channel.update({
        where: { id: channel.id },
        data: { models, other: marshal(marshalChannelOtherSettings(settings)) },
      });
      if (modelsChanged) await updateAbilities(tx, row);
      return row;
    });
    if (modelsChanged) await this.nodeSync.bump(SYNC_TOPIC_CHANNELS);
    return updated;
  }

  private async getChannel(id: number): Promise<Channel> {
    const channel = await this.database.main.channel.findUnique({ where: { id } });
    if (channel === null) throw new Error('channel not found');
    return channel;
  }

  private notificationContent(
    lang: string,
    summary: UpstreamModelUpdateSummary,
    failedIds: number[],
    channels: ChannelSummary[],
    additions: string[],
    removals: string[],
  ): string {
    let content = translate(lang, 'channel.upstream_update_summary', {
      Checked: summary.checked_channels,
      Changed: summary.changed_channels,
      Added: summary.detected_add_models,
      Removed: summary.detected_remove_models,
      AutoAdded: summary.auto_added_models,
      Failed: summary.failed_channels,
    });
    if (channels.length > 0) {
      const shown = Math.min(channels.length, NOTIFY_MAX_CHANNELS);
      content += `\n\n${translate(lang, 'channel.upstream_update_changed_channels', { Shown: shown, Total: channels.length })}`;
      for (const item of channels.slice(0, shown)) content += `\n- ${item.name} (+${item.add} / -${item.remove})`;
      if (channels.length > shown) content += `\n- ${translate(lang, 'channel.upstream_update_more_channels', { Count: channels.length - shown })}`;
    }
    const addModels = normalizeModelNames(additions);
    if (addModels.length > 0) {
      const shown = Math.min(addModels.length, NOTIFY_MAX_MODELS);
      content += `\n\n${translate(lang, 'channel.upstream_update_added_models', { Shown: shown, Total: addModels.length, Models: addModels.slice(0, shown).join(', ') })}`;
      if (addModels.length > shown) content += translate(lang, 'channel.upstream_update_more_omitted', { Count: addModels.length - shown });
    }
    const removeModels = normalizeModelNames(removals);
    if (removeModels.length > 0) {
      const shown = Math.min(removeModels.length, NOTIFY_MAX_MODELS);
      content += `\n\n${translate(lang, 'channel.upstream_update_removed_models', { Shown: shown, Total: removeModels.length, Models: removeModels.slice(0, shown).join(', ') })}`;
      if (removeModels.length > shown) content += translate(lang, 'channel.upstream_update_more_omitted', { Count: removeModels.length - shown });
    }
    if (failedIds.length > 0) {
      const shown = Math.min(failedIds.length, NOTIFY_MAX_FAILED_CHANNELS);
      content += `\n\n${translate(lang, 'channel.upstream_update_failed_channels', { Shown: shown, Total: failedIds.length, Ids: failedIds.slice(0, shown).join(', ') })}`;
      if (failedIds.length > shown) content += `\n${translate(lang, 'channel.upstream_update_more_omitted', { Count: failedIds.length - shown })}`;
    }
    return content;
  }
}

function normalizeModelNames(models: readonly string[] | undefined): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const model of models ?? []) {
    const trimmed = model.trim();
    if (trimmed === '' || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

function mergeModelNames(base: readonly string[] | undefined, appended: readonly string[] | undefined): string[] {
  const result = normalizeModelNames(base);
  const seen = new Set(result);
  for (const model of normalizeModelNames(appended)) {
    if (seen.has(model)) continue;
    seen.add(model);
    result.push(model);
  }
  return result;
}

function mergeInto(target: string[], values: readonly string[]): void {
  for (const model of mergeModelNames(target, values)) {
    if (!target.includes(model)) target.push(model);
  }
}

function subtractModelNames(base: readonly string[] | undefined, removed: readonly string[] | undefined): string[] {
  const excluded = new Set(normalizeModelNames(removed));
  return normalizeModelNames(base).filter((model) => !excluded.has(model));
}

function intersectModelNames(base: readonly string[] | undefined, allowed: readonly string[] | undefined): string[] {
  const included = new Set(normalizeModelNames(allowed));
  return normalizeModelNames(base).filter((model) => included.has(model));
}

function applySelectedModelChanges(origin: readonly string[], add: readonly string[], remove: readonly string[]): string[] {
  const additions = normalizeModelNames(add);
  return subtractModelNames(mergeModelNames(origin, additions), subtractModelNames(remove, additions));
}

function sameModels(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((model, index) => model === right[index]);
}

function channelModels(channel: Pick<Channel, 'models'>): string[] {
  return channel.models === '' ? [] : channel.models.replace(/^,+|,+$/g, '').split(',');
}

function otherSettings(channel: Channel): ChannelOtherSettings {
  return parseChannelOtherSettings(unmarshal(channel.other || '{}'));
}

function modelMapping(value: string): Record<string, string> {
  if (value === '') return {};
  let parsed: unknown;
  try {
    parsed = unmarshal(value);
  } catch {
    return {};
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const mapping: Record<string, string> = {};
  for (const [source, target] of Object.entries(parsed)) {
    if (typeof target !== 'string') continue;
    const from = source.trim();
    const to = target.trim();
    if (from !== '' && to !== '') mapping[from] = to;
  }
  return mapping;
}

function ignoredModelMatchers(models: readonly string[] | undefined): Array<(model: string) => boolean> {
  const matchers: Array<(model: string) => boolean> = [];
  for (const raw of normalizeModelNames(models)) {
    if (!raw.startsWith('regex:')) {
      matchers.push((model) => model === raw);
      continue;
    }
    const regex = compileAffinityRegex(raw.slice('regex:'.length));
    if (regex !== null) matchers.push((model) => regex.test(model));
  }
  return matchers;
}

interface OpenAIModelPermission {
  id?: string | null;
  object?: string | null;
  created?: number | null;
  allow_create_engine?: boolean | null;
  allow_sampling?: boolean | null;
  allow_logprobs?: boolean | null;
  allow_search_indices?: boolean | null;
  allow_view?: boolean | null;
  allow_fine_tuning?: boolean | null;
  organization?: string | null;
  group?: string | null;
  is_blocking?: boolean | null;
}

interface OpenAIModel {
  id?: string | null;
  object?: string | null;
  created?: number | null;
  owned_by?: string | null;
  metadata?: Record<string, unknown> | null;
  permission?: Array<OpenAIModelPermission | null> | null;
  root?: string | null;
  parent?: string | null;
}

interface OpenAIModelsResponse {
  data: Array<OpenAIModel | null>;
  success?: boolean;
}

function parseOpenAIModels(body: Buffer): string[] {
  return openAIModelIDs(decodeOpenAIModelsResponse(body, false));
}

function parseStrictOpenAIModels(body: Buffer): string[] {
  let response: OpenAIModelsResponse;
  try {
    response = decodeOpenAIModelsResponse(body, true);
  } catch (error) {
    throw new Error(`invalid OpenAI Models response: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  const models = openAIModelIDs(response);
  if (models.length === 0) throw new Error('OpenAI Models response contains no valid model IDs');
  return models;
}

function decodeOpenAIModelsResponse(body: Buffer, strict: boolean): OpenAIModelsResponse {
  const text = body.toString('utf8');
  const parsed = unmarshal(text);
  if (parsed !== null && !isRecord(parsed)) throw new Error('response must be an object');
  const record = parsed === null ? {} : parsed;
  const values = collectJSONValues(text);
  const dataField = jsonField(record, 'data');
  const data = dataField.value;
  if (strict && (!dataField.present || data === null)) throw new Error('data is required');
  validateJSONFieldType(values, '/data', 'response.data', 'data', ['array']);
  if (data !== undefined && data !== null && !Array.isArray(data)) throw new Error('data must be an array or null');
  if (!strict) {
    const success = jsonField(record, 'success').value;
    validateJSONFieldType(values, '/success', 'response.success', 'success', ['true', 'false']);
    if (success !== undefined && success !== null && typeof success !== 'boolean') {
      throw new Error('success must be a boolean');
    }
  }
  const items = Array.isArray(data) ? data : [];
  for (const [index, item] of items.entries()) validateOpenAIModel(item, `data[${index}]`, `/data/${index}`, values);
  return { data: items as Array<OpenAIModel | null> };
}

function validateOpenAIModel(value: unknown, subject: string, path: string, values: ReadonlyMap<string, string[]>): void {
  if (value === null) return;
  if (!isRecord(value)) throw new Error(`${subject} must be an object or null`);
  for (const field of ['id', 'object', 'owned_by', 'root', 'parent']) {
    validateJSONFieldType(values, `${path}/${field}`, subject, field, ['string']);
    const member = jsonField(value, field).value;
    if (member !== undefined && member !== null && typeof member !== 'string') {
      throw new Error(`${subject}.${field} must be a string or null`);
    }
  }
  validateJSONInt64(value, subject, path, values);
  const metadata = jsonField(value, 'metadata').value;
  validateJSONFieldType(values, `${path}/metadata`, subject, 'metadata', ['object']);
  if (metadata !== undefined && metadata !== null && !isRecord(metadata)) {
    throw new Error(`${subject}.metadata must be an object or null`);
  }
  const permissions = jsonField(value, 'permission').value;
  validateJSONFieldType(values, `${path}/permission`, subject, 'permission', ['array']);
  if (permissions === undefined || permissions === null) return;
  if (!Array.isArray(permissions)) throw new Error(`${subject}.permission must be an array or null`);
  for (const [index, permission] of permissions.entries()) {
    validateOpenAIModelPermission(permission, `${subject}.permission[${index}]`, `${path}/permission/${index}`, values);
  }
}

function validateOpenAIModelPermission(value: unknown, subject: string, path: string, values: ReadonlyMap<string, string[]>): void {
  if (value === null) return;
  if (!isRecord(value)) throw new Error(`${subject} must be an object or null`);
  for (const field of ['id', 'object', 'organization', 'group']) {
    validateJSONFieldType(values, `${path}/${field}`, subject, field, ['string']);
    const member = jsonField(value, field).value;
    if (member !== undefined && member !== null && typeof member !== 'string') {
      throw new Error(`${subject}.${field} must be a string or null`);
    }
  }
  validateJSONInt64(value, subject, path, values);
  for (const field of [
    'allow_create_engine',
    'allow_sampling',
    'allow_logprobs',
    'allow_search_indices',
    'allow_view',
    'allow_fine_tuning',
    'is_blocking',
  ]) {
    validateJSONFieldType(values, `${path}/${field}`, subject, field, ['true', 'false']);
    const member = jsonField(value, field).value;
    if (member !== undefined && member !== null && typeof member !== 'boolean') {
      throw new Error(`${subject}.${field} must be a boolean or null`);
    }
  }
}

function validateJSONFieldType(
  values: ReadonlyMap<string, string[]>,
  path: string,
  subject: string,
  field: string,
  allowed: readonly string[],
): void {
  for (const token of values.get(path) ?? []) {
    if (token === 'null' || allowed.includes(token)) continue;
    throw new Error(`${subject}.${field} has an invalid JSON type`);
  }
}

function validateJSONInt64(value: Record<string, unknown>, subject: string, path: string, values: ReadonlyMap<string, string[]>): void {
  if (jsonField(value, 'created').present) validateJSONInt64Field(values, `${path}/created`, subject, 'created');
}

function validateJSONInt64Field(values: ReadonlyMap<string, string[]>, path: string, subject: string, field: string): void {
  for (const token of values.get(path) ?? []) {
    if (token === 'null') continue;
    const literal = token.startsWith('number:') ? token.slice('number:'.length) : '';
    if (!/^-?(?:0|[1-9][0-9]*)$/.test(literal)) throw new Error(`${subject}.${field} must be an int64`);
    const parsed = BigInt(literal);
    if (parsed < -(1n << 63n) || parsed > (1n << 63n) - 1n) throw new Error(`${subject}.${field} must be an int64`);
  }
}

function jsonField(value: Record<string, unknown>, name: string): { present: boolean; value?: unknown } {
  let present = false;
  let result: unknown;
  for (const [key, member] of Object.entries(value)) {
    if (key.toLowerCase() !== name) continue;
    present = true;
    result = member;
  }
  return { present, value: result };
}

function collectJSONValues(text: string): Map<string, string[]> {
  const result = new Map<string, string[]>();
  let index = 0;
  const record = (path: string, token: string): void => {
    const tokens = result.get(path) ?? [];
    tokens.push(token);
    result.set(path, tokens);
  };
  const skip = (): void => { while (/\s/.test(text[index] ?? '')) index += 1; };
  const readString = (): string => {
    const start = index;
    index += 1;
    while (index < text.length) {
      if (text[index] === '\\') { index += 2; continue; }
      if (text[index] === '"') { index += 1; break; }
      index += 1;
    }
    return JSON.parse(text.slice(start, index)) as string;
  };
  const visit = (path: string): void => {
    skip();
    const character = text[index];
    if (character === '"') { readString(); record(path, 'string'); return; }
    if (character === '{') {
      record(path, 'object');
      index += 1;
      skip();
      if (text[index] === '}') { index += 1; return; }
      while (index < text.length) {
        skip();
        const key = readString().toLowerCase();
        skip();
        index += 1;
        visit(`${path}/${encodeURIComponent(key)}`);
        skip();
        if (text[index] === '}') { index += 1; return; }
        index += 1;
      }
      return;
    }
    if (character === '[') {
      record(path, 'array');
      index += 1;
      skip();
      if (text[index] === ']') { index += 1; return; }
      let item = 0;
      while (index < text.length) {
        visit(`${path}/${item}`);
        item += 1;
        skip();
        if (text[index] === ']') { index += 1; return; }
        index += 1;
      }
      return;
    }
    const number = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/.exec(text.slice(index));
    if (number !== null) {
      record(path, `number:${number[0]}`);
      index += number[0].length;
      return;
    }
    for (const literal of ['true', 'false', 'null']) {
      if (text.startsWith(literal, index)) {
        record(path, literal);
        index += literal.length;
        return;
      }
    }
  };
  visit('');
  return result;
}

function openAIModelIDs(response: OpenAIModelsResponse): string[] {
  return normalizeModelNames(response.data.flatMap((item) => typeof item?.id === 'string' ? [item.id] : []));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function decodeObject(body: Buffer): Record<string, unknown> {
  const parsed = unmarshal(body.toString('utf8'));
  if (parsed === null) return {};
  if (typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('response must be an object');
  return parsed as Record<string, unknown>;
}

function headerOverrides(channel: Channel): unknown {
  if (channel.header_override === null || channel.header_override === '') return {};
  try {
    return unmarshal(channel.header_override);
  } catch {
    return {};
  }
}

function joinURL(base: string, path: string): string {
  const url = new URL(base);
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/${path.replace(/^\/+/, '')}`;
  return url.toString();
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

function abortableDelay(milliseconds: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('request aborted'));
      return;
    }
    const abort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error('request aborted'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', abort);
      resolve();
    }, milliseconds);
    signal?.addEventListener('abort', abort, { once: true });
  });
}
