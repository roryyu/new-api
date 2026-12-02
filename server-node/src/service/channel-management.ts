import { Injectable } from '@nestjs/common';

import { Prisma, type Channel } from '../../generated/sqlite';
import {
  CHANNEL_STATUS_AUTO_DISABLED,
  CHANNEL_STATUS_ENABLED,
  CHANNEL_STATUS_MANUALLY_DISABLED,
  CHANNEL_TYPE_CODEX,
  CHANNEL_TYPE_NEWAPI,
  CHANNEL_TYPE_SGLANG,
  CHANNEL_TYPE_TASK_PLUGIN,
  CHANNEL_TYPE_VERTEX,
  CHANNEL_TYPE_VLLM,
  getChannelBaseURL,
  isAdvancedCustomChannel,
} from '../common/constants';
import { logText } from '../common/log-text';
import { marshal, unmarshal } from '../common/json';
import { sysLog } from '../common/sys-log';
import { DatabaseService } from '../db/database';
import { getDefaultLanguage } from '../i18n';
import { updateAbilities } from '../model/ability';
import { channelBalanceDetail } from '../model/channel-balance';
import {
  channelInfoRecord,
  channelKeys,
  enabledKeyIndexes,
  multiKeyInfo,
  multiKeyJson,
  withChannelKeyLock,
  type MultiKeyInfo,
} from '../model/channel-key';
import {
  checkPluginKeys,
  checkSubmittedPluginCredentials,
  dropPluginCredentials,
  markPluginLoginNeeded,
  pluginCredentialPreview,
  redactPluginCredentialLines,
} from '../plugin-runtime/credential';
import { PluginRuntime } from '../plugin-runtime/runtime';
import {
  AdvancedCustomConfig,
  AdvancedCustomRoute,
  AdvancedCustomRouteAuth,
  marshalChannelOtherSettings,
  parseChannelOtherSettings,
  parseChannelSettings,
} from '../relaykit/dto/channel-settings';
import {
  CHANNEL_SENSITIVE_WRITE,
  TASK_PLUGIN_BIND,
  type Permission,
} from './authorization';
import { ChannelHealthService, parseChannelDisablePolicy } from './channel-health';
import { NodeSyncService, SYNC_TOPIC_CHANNELS } from './node-sync';
import { PluginCredentialService } from './plugin-credential';
import { RequestPluginService } from './request-plugin';
import { parseRelayRetryPolicy } from './relay-retry';
import { taskPluginChannelConfig, validateTaskPluginChannelConfig } from './task-plugin-config';
import { WebSocketManagerService } from './websocket-manager';

const CHANNEL_SORT_COLUMNS = new Set(['id', 'name', 'priority', 'balance', 'response_time', 'test_time']);
const READ_ONLY_FIELDS = new Set([
  'created_time', 'test_time', 'response_time', 'balance', 'balance_updated_time', 'used_quota', 'balance_detail',
]);
const NON_SENSITIVE_FIELDS = new Set([
  'id', 'test_model', 'name', 'weight', 'models', 'group', 'model_mapping', 'status_code_mapping',
  'priority', 'auto_ban', 'other_info', 'tag', 'remark', 'channel_info', 'multi_key_mode',
]);
const SENSITIVE_FIELDS = new Set([
  'type', 'key', 'base_url', 'openai_organization', 'header_override', 'param_override',
  'setting', 'other', 'settings', 'key_mode',
]);
const MAX_SAFE_INTEGER = Number.MAX_SAFE_INTEGER;

export interface ChannelQuery {
  p?: unknown;
  page_size?: unknown;
  ps?: unknown;
  size?: unknown;
  id_sort?: unknown;
  tag_mode?: unknown;
  sort_by?: unknown;
  sort_order?: unknown;
  group?: unknown;
  status?: unknown;
  type?: unknown;
  keyword?: unknown;
  model?: unknown;
}

export interface ChannelCreateInput {
  mode?: unknown;
  multi_key_mode?: unknown;
  batch_add_set_key_prefix_2_name?: unknown;
  channel?: unknown;
}

export interface ChannelTagInput {
  tag?: unknown;
  new_tag?: unknown;
  priority?: unknown;
  weight?: unknown;
  model_mapping?: unknown;
  models?: unknown;
  groups?: unknown;
  param_override?: unknown;
  header_override?: unknown;
}

// A type alias (not an interface) so this DTO satisfies the `Record<string,
// unknown>` input readers below, which validate every field at the boundary.
export type MultiKeyInput = {
  channel_id?: unknown;
  action?: unknown;
  key_index?: unknown;
  page?: unknown;
  page_size?: unknown;
  status?: unknown;
}

export type ChannelPermissionCheck = (permission: Permission) => boolean;

export class ChannelPermissionError extends Error {
  constructor() {
    super('task plugin channels require the task_plugin.bind permission');
    this.name = 'ChannelPermissionError';
  }
}

export class ChannelSensitivePermissionError extends Error {
  constructor() {
    super('Unauthorized, insufficient privileges');
    this.name = 'ChannelSensitivePermissionError';
  }
}

@Injectable()
export class ChannelManagementService {
  constructor(
    private readonly database: DatabaseService,
    private readonly nodeSync: NodeSyncService,
    private readonly runtime: PluginRuntime,
    private readonly requestPlugins: RequestPluginService,
    private readonly credentials: PluginCredentialService,
    private readonly health: ChannelHealthService,
    private readonly webSockets: WebSocketManagerService,
  ) {}

  private repairingAbilities = false;

  async list(query: ChannelQuery): Promise<Record<string, unknown>> {
    const pageInfo = pageQuery(query);
    const group = normalizeGroup(query.group);
    const status = statusFilter(query.status);
    const type = integerQuery(query.type, -1);
    const where = channelWhere(group, status, type);
    const order = sortOrder(query);
    if (parseGoBool(query.tag_mode)) {
      const tags = await this.database.main.channel.findMany({
        where: { ...where, tag: { not: null, notIn: [''] } },
        distinct: ['tag'],
        select: { tag: true },
        orderBy: { tag: 'asc' },
        skip: (pageInfo.page - 1) * pageInfo.page_size,
        take: pageInfo.page_size,
      });
      const total = await this.database.main.channel.findMany({
        where: { ...where, tag: { not: null, notIn: [''] } },
        distinct: ['tag'],
        select: { tag: true },
      });
      const items: unknown[] = [];
      for (const entry of tags) {
        if (entry.tag === null || entry.tag === '') continue;
        const rows = await this.database.main.channel.findMany({
          where: { ...where, tag: entry.tag },
          orderBy: order as Prisma.ChannelOrderByWithRelationInput[],
        });
        items.push(...(await this.repairStoredSettings(rows)).map((row) => channelView(row)));
      }
      return {
        items,
        total: total.length,
        page: pageInfo.page,
        page_size: pageInfo.page_size,
        type_counts: await this.typeCounts(group, status),
      };
    }
    const [total, rows] = await Promise.all([
      this.database.main.channel.count({ where }),
      this.database.main.channel.findMany({
        where,
        orderBy: order as Prisma.ChannelOrderByWithRelationInput[],
        skip: (pageInfo.page - 1) * pageInfo.page_size,
        take: pageInfo.page_size,
      }),
    ]);
    return {
      items: (await this.repairStoredSettings(rows)).map((row) => channelView(row)),
      total,
      page: pageInfo.page,
      page_size: pageInfo.page_size,
      type_counts: await this.typeCounts(group, status),
    };
  }

  async search(query: ChannelQuery): Promise<Record<string, unknown>> {
    const keyword = queryString(query.keyword);
    const model = queryString(query.model);
    const group = normalizeGroup(query.group);
    const status = statusFilter(query.status);
    const order = sortOrder(query);
    const numericKeyword = /^[+-]?\d+$/.test(keyword) ? safeInteger(Number(keyword)) : 0;
    const quote = this.database.mainSource.engine === 'postgres' ? '"' : '`';
    const column = (name: string): Prisma.Sql => Prisma.raw(`${quote}${name}${quote}`);
    const conditions: Prisma.Sql[] = [
      Prisma.sql`(${column('id')} = ${numericKeyword} OR ${column('name')} LIKE ${`%${keyword}%`} OR ${column('key')} = ${keyword} OR ${column('base_url')} LIKE ${`%${keyword}%`}) AND ${column('models')} LIKE ${`%${model}%`}`,
    ];
    if (group !== '') {
      const escaped = group.replace(/[!%_]/g, (character) => `!${character}`);
      const pattern = `%,${escaped},%`;
      conditions.push(this.database.mainSource.engine === 'postgres' || this.database.mainSource.engine === 'sqlite'
        ? Prisma.sql`(',' || ${column('group')} || ',') LIKE ${pattern} ESCAPE '!'`
        : Prisma.sql`CONCAT(',', ${column('group')}, ',') LIKE ${pattern} ESCAPE '!'`);
    }
    const tagMode = parseGoBool(query.tag_mode) === true;
    if (tagMode) conditions.push(Prisma.sql`${column('tag')} != ''`);
    const requestedSort = queryString(query.sort_by).trim().toLowerCase();
    const validSort = CHANNEL_SORT_COLUMNS.has(requestedSort) ? requestedSort : '';
    const direction = validSort === ''
      ? 'DESC'
      : queryString(query.sort_order).trim().toLowerCase() === 'asc' ? 'ASC' : 'DESC';
    const primarySort = validSort === ''
      ? parseGoBool(query.id_sort) === true ? column('id') : Prisma.raw('COALESCE(priority, 0)')
      : validSort === 'priority' ? Prisma.raw('COALESCE(priority, 0)') : column(validSort);
    const matches = await this.database.main.$queryRaw<Array<{ id: number }>>(
      Prisma.sql`SELECT ${column('id')} FROM channels WHERE ${Prisma.join(conditions, ' AND ')} ORDER BY ${primarySort} ${Prisma.raw(direction)}, ${column('id')} DESC`,
    );
    let rows: Channel[] = [];
    if (tagMode) {
      const matchedRows = matches.length === 0 ? [] : await this.database.main.channel.findMany({
        where: { id: { in: matches.map((entry) => entry.id) } },
      });
      const rank = new Map(matches.map((entry, index) => [entry.id, index]));
      const tagOrder = [...new Set(matchedRows
        .sort((left, right) => (rank.get(left.id) ?? 0) - (rank.get(right.id) ?? 0))
        .map((row) => row.tag)
        .filter((tag): tag is string => tag !== null && tag !== ''))];
      for (const tag of tagOrder) {
        rows.push(...await this.database.main.channel.findMany({
          where: { ...groupWhere(group), tag },
          orderBy: order as Prisma.ChannelOrderByWithRelationInput[],
        }));
      }
    } else if (matches.length > 0) {
      const found = await this.database.main.channel.findMany({
        where: { id: { in: matches.map((entry) => entry.id) } },
      });
      const byId = new Map(found.map((row) => [row.id, row]));
      rows = matches.map((entry) => byId.get(entry.id)).filter((row): row is Channel => row !== undefined);
    }
    if (status === CHANNEL_STATUS_ENABLED || status === 0) {
      rows = rows.filter((row) => status === CHANNEL_STATUS_ENABLED
        ? row.status === CHANNEL_STATUS_ENABLED
        : row.status !== CHANNEL_STATUS_ENABLED);
    }
    const typeCounts: Record<number, number> = {};
    for (const row of rows) typeCounts[row.type] = (typeCounts[row.type] ?? 0) + 1;
    const type = integerQuery(query.type, -1);
    if (type >= 0) rows = rows.filter((row) => row.type === type);
    const page = Math.max(1, integerQuery(query.p, 1));
    const pageSizeInput = integerQuery(query.page_size, 20);
    const pageSize = pageSizeInput <= 0 ? 20 : pageSizeInput;
    const start = Math.min((page - 1) * pageSize, rows.length);
    return {
      items: (await this.repairStoredSettings(rows)).slice(start, start + pageSize).map((row) => channelView(row)),
      total: rows.length,
      type_counts: typeCounts,
    };
  }

  async get(id: number): Promise<Record<string, unknown>> {
    return channelView(await this.requiredChannel(id));
  }

  async key(id: number): Promise<Record<string, string>> {
    const row = await this.requiredChannel(id);
    return { key: redactPluginCredentialLines(row.key), name: row.name };
  }

  async create(input: ChannelCreateInput, can: ChannelPermissionCheck, signal?: AbortSignal, language = getDefaultLanguage()): Promise<Record<string, unknown>> {
    const raw = inputRecord(input.channel, 'channel cannot be empty');
    if (requiresPluginBind(raw) && !can(TASK_PLUGIN_BIND)) throw new ChannelPermissionError();
    const channel = decodeNewChannel(raw);
    const baseURLFromPluginDefault = channel.type === CHANNEL_TYPE_TASK_PLUGIN &&
      (channel.base_url === null || channel.base_url.trim() === '');
    await this.validateChannel(channel, true);
    await this.checkPluginChannelKeys(channel, channel.key, '', signal, language);
    const keyless = channel.key.trim() === '' && pluginSupportsLogin(channel, this.runtime);
    const mode = input.mode === undefined || input.mode === null ? '' : stringValue(input.mode, 'mode');
    if (mode !== 'single' && mode !== 'batch' && mode !== 'multi_to_single') throw new Error('Unsupported add mode');
    if (keyless && mode === 'batch') throw new Error('channel cannot be empty');

    channel.created_time = BigInt(Math.floor(Date.now() / 1000));
    const info = multiKeyInfo(channel.channel_info);
    let keys: string[];
    let indices: number[];
    if (mode === 'multi_to_single') {
      info.isMultiKey = true;
      info.mode = input.multi_key_mode === undefined || input.multi_key_mode === null
        ? ''
        : stringValue(input.multi_key_mode, 'multi_key_mode');
      const parsed = vertexArrayKeys(channel) ?? regularMultiKeys(channel.key);
      keys = [parsed.keys.join('\n')];
      indices = parsed.indices;
      info.raw['multi_key_size'] = parsed.keys.length;
      channel.key = keys[0];
      channel.channel_info = multiKeyJson(info) as Prisma.JsonValue;
    } else if (mode === 'batch') {
      const parsed = vertexArrayKeys(channel) ?? {
        keys: channel.key.split('\n'),
        indices: channel.key.split('\n').map((_, index) => index),
      };
      keys = parsed.keys;
      indices = parsed.indices;
    } else {
      keys = [channel.key];
      indices = [0];
    }

    const created: Channel[] = [];
    const resultIndices: number[][] = [];
    let localName = channel.name;
    for (let index = 0; index < keys.length; index += 1) {
      const key = keys[index];
      if (key === '') continue;
      if (parseGoBool(input.batch_add_set_key_prefix_2_name) === true && keys.length > 1) {
        localName = `${localName} ${Buffer.from(key).subarray(0, 8).toString('utf8')}`;
      }
      created.push({ ...channel, key, name: localName });
      resultIndices.push(mode === 'multi_to_single' ? indices : [indices[index]]);
    }
    if (keyless && created.length === 0) {
      channel.key = '';
      markPluginLoginNeeded(channel);
      created.push(channel);
      resultIndices.push([]);
    }
    const rows = created.length === 0 ? [] : await this.database.main.$transaction(async (tx) => {
      const inserted: Channel[] = [];
      for (const value of created) {
        const row = await tx.channel.create({ data: channelCreateData(value) });
        await updateAbilities(tx, row);
        inserted.push(row);
      }
      return inserted;
    });
    if (rows.length > 0) await this.nodeSync.bump(SYNC_TOPIC_CHANNELS);
    const ids = rows.map((row) => row.id);
    const results = rows.flatMap((row, index) => resultIndices[index].map((inputIndex) => ({
      input_index: inputIndex,
      channel_id: row.id,
    })));
    return {
      ids,
      results,
      ...(ids.length === 1 ? { id: ids[0] } : {}),
      ...(baseURLFromPluginDefault ? { base_url_source: 'plugin_default' } : {}),
    };
  }

  async update(body: unknown, can: ChannelPermissionCheck, signal?: AbortSignal, language = getDefaultLanguage()): Promise<Record<string, unknown>> {
    const raw = inputRecord(body, 'Invalid parameters');
    const id = integerField(raw, 'id', true) ?? 0;
    if (id <= 0 || Object.hasOwn(raw, 'status')) throw new Error('Invalid parameters');
    const origin = await this.requiredChannel(id);
    const initial = effectiveChannel(raw, origin);
    if (initial.type === CHANNEL_TYPE_TASK_PLUGIN && !can(TASK_PLUGIN_BIND)) throw new ChannelPermissionError();
    if (Object.hasOwn(raw, 'setting') && !sameBindings(initial.setting, origin.setting) && !can(TASK_PLUGIN_BIND)) {
      throw new ChannelPermissionError();
    }
    if (channelHasSensitiveChanges(initial, origin, raw) && !can(CHANNEL_SENSITIVE_WRITE)) {
      throw new ChannelSensitivePermissionError();
    }
    await this.validateChannel(initial, false);

    const requestedKey = raw.key === undefined || raw.key === null ? '' : stringValue(raw.key, 'key');
    const keyMode = raw.key_mode === undefined || raw.key_mode === null ? '' : stringValue(raw.key_mode, 'key_mode');
    const initialKey = keyMode === 'append' && multiKeyInfo(origin.channel_info).isMultiKey
      ? appendChannelKeys(origin.key, requestedKey, initial)
      : requestedKey;
    const initialChanged = initialKey !== '' && initialKey !== origin.key;
    const keptPluginKey = parseChannelSettings(safeJson(initial.setting)).task_plugin_key;
    checkSubmittedPluginCredentials(initial.type, keptPluginKey, initialChanged ? initialKey : origin.key, origin.key);
    if (initial.type === CHANNEL_TYPE_TASK_PLUGIN && initialChanged) {
      await this.checkPluginChannelKeys(initial, initialKey, origin.key, signal, language);
    }

    return withChannelKeyLock(id, async () => {
      const stored = await this.requiredChannel(id);
      const current = effectiveChannel(raw, stored);
      if (current.type === CHANNEL_TYPE_TASK_PLUGIN && !can(TASK_PLUGIN_BIND)) throw new ChannelPermissionError();
      if (Object.hasOwn(raw, 'setting') && !sameBindings(current.setting, stored.setting) && !can(TASK_PLUGIN_BIND)) {
        throw new ChannelPermissionError();
      }
      if (channelHasSensitiveChanges(current, stored, raw) && !can(CHANNEL_SENSITIVE_WRITE)) {
        throw new ChannelSensitivePermissionError();
      }
      const baseURLFromPluginDefault = current.type === CHANNEL_TYPE_TASK_PLUGIN &&
        (current.base_url === null || current.base_url.trim() === '');
      await this.validateChannel(current, false);
      const nextKey = keyMode === 'append' && multiKeyInfo(stored.channel_info).isMultiKey
        ? appendChannelKeys(stored.key, requestedKey, current)
        : requestedKey;
      const keyChanged = nextKey !== '' && nextKey !== stored.key;
      const pluginKey = parseChannelSettings(safeJson(current.setting)).task_plugin_key;
      checkSubmittedPluginCredentials(current.type, pluginKey, keyChanged ? nextKey : stored.key, stored.key);
      if (current.type === CHANNEL_TYPE_TASK_PLUGIN && keyChanged) {
        await this.checkPluginChannelKeys(current, nextKey, stored.key, signal, language);
      }
      normalizeMultiKeySize(current, keyChanged ? nextKey : stored.key);
      const data = channelUpdateData(current, stored, keyChanged ? nextKey : undefined);
      const updated = await this.database.main.$transaction(async (tx) => {
        const row = Object.keys(data).length === 0
          ? stored
          : await tx.channel.update({ where: { id }, data });
        await updateAbilities(tx, row);
        return row;
      });
      if (keyChanged) this.credentials.revokeRemovedChannelCredentials(updated, stored.key, updated.key);
      await this.nodeSync.bump(SYNC_TOPIC_CHANNELS);
      const view = channelView(updated);
      view.key = '';
      const changedFields: string[] = [];
      if (current.models !== stored.models) changedFields.push('models');
      if (current.group !== stored.group) changedFields.push('group');
      if (current.type !== stored.type) changedFields.push('type');
      if (current.base_url !== stored.base_url) changedFields.push('base_url');
      if (keyChanged) changedFields.push('key');
      return {
        ...view,
        changed_fields: changedFields,
        ...(baseURLFromPluginDefault ? { base_url_source: 'plugin_default' } : {}),
      };
    });
  }

  async delete(id: number): Promise<{ id: number; name: string }> {
    const row = await this.database.main.channel.findUnique({ where: { id } });
    await this.database.main.$transaction(async (tx) => {
      await tx.ability.deleteMany({ where: { channel_id: id } });
      await tx.channel.deleteMany({ where: { id } });
    });
    if (row !== null) this.credentials.revokeDeletedChannelCredentials([row]);
    await this.nodeSync.bump(SYNC_TOPIC_CHANNELS);
    await this.webSockets.closeChannelsAndBroadcast([id]);
    return { id, name: row?.name ?? '' };
  }

  async deleteDisabled(): Promise<{ count: number; ids: number[] }> {
    const rows = await this.database.main.channel.findMany({
      where: { status: { in: [CHANNEL_STATUS_AUTO_DISABLED, CHANNEL_STATUS_MANUALLY_DISABLED] } },
    });
    const ids = rows.map((row) => row.id);
    const result = await this.database.main.channel.deleteMany({
      where: { status: { in: [CHANNEL_STATUS_AUTO_DISABLED, CHANNEL_STATUS_MANUALLY_DISABLED] } },
    });
    this.credentials.revokeDeletedChannelCredentials(rows.filter((row) => row.type === CHANNEL_TYPE_TASK_PLUGIN));
    if (result.count > 0) await this.nodeSync.bump(SYNC_TOPIC_CHANNELS);
    await this.webSockets.closeChannelsAndBroadcast(ids);
    return { count: result.count, ids };
  }

  async deleteBatch(ids: number[]): Promise<number> {
    if (ids.length === 0) throw new Error('Invalid parameters');
    const rows = await this.database.main.channel.findMany({ where: { id: { in: ids } } });
    const result = await this.database.main.$transaction(async (tx) => {
      await tx.ability.deleteMany({ where: { channel_id: { in: ids } } });
      return tx.channel.deleteMany({ where: { id: { in: ids } } });
    });
    this.credentials.revokeDeletedChannelCredentials(rows.filter((row) => row.type === CHANNEL_TYPE_TASK_PLUGIN));
    if (result.count > 0) await this.nodeSync.bump(SYNC_TOPIC_CHANNELS);
    await this.webSockets.closeChannelsAndBroadcast(ids);
    return result.count;
  }

  async setStatus(id: number, status: number): Promise<boolean> {
    validateManageableStatus(status);
    const changed = status === CHANNEL_STATUS_ENABLED
      ? await this.health.enable(id)
      : await this.health.disableManually(id, 'manual operation');
    if (changed && status !== CHANNEL_STATUS_ENABLED) await this.webSockets.closeChannelsAndBroadcast([id]);
    return changed;
  }

  async setStatusBatch(ids: number[], status: number): Promise<{ count: number; disabled: number[] }> {
    validateManageableStatus(status);
    let count = 0;
    const disabled: number[] = [];
    for (const id of ids) {
      const changed = status === CHANNEL_STATUS_ENABLED
        ? await this.health.enable(id)
        : await this.health.disableManually(id, 'manual batch operation');
      if (changed) {
        count += 1;
        if (status !== CHANNEL_STATUS_ENABLED) disabled.push(id);
      }
    }
    if (disabled.length > 0) await this.webSockets.closeChannelsAndBroadcast(disabled);
    return { count, disabled };
  }

  async setTagStatus(tag: string, enabled: boolean): Promise<number[]> {
    if (tag === '') throw new Error('Invalid parameters');
    const rows = await this.database.main.channel.findMany({ where: { tag } });
    const ids = rows.map((row) => row.id);
    if (!enabled) {
      for (const row of rows) {
        const info = channelInfoRecord(row.other_info);
        if (multiKeyInfo(row.channel_info).isMultiKey && info['status_reason'] === 'All keys are disabled') {
          await this.health.disableManually(row.id, 'manual tag operation');
        }
      }
    }
    const status = enabled ? CHANNEL_STATUS_ENABLED : CHANNEL_STATUS_MANUALLY_DISABLED;
    await this.database.main.$transaction(async (tx) => {
      await tx.channel.updateMany({ where: { tag }, data: { status } });
      await tx.ability.updateMany({ where: { tag }, data: { enabled } });
    });
    await this.nodeSync.bump(SYNC_TOPIC_CHANNELS);
    if (!enabled) await this.webSockets.closeChannelsAndBroadcast(ids);
    return ids;
  }

  async editTag(input: ChannelTagInput): Promise<void> {
    const tag = input.tag === undefined || input.tag === null ? '' : stringValue(input.tag, 'tag');
    if (tag === '') throw new Error('Tag cannot be empty');
    const newTag = optionalNullableString(input.new_tag, 'new_tag');
    const priority = optionalNullableInteger(input.priority, 'priority');
    const weight = optionalNullableUnsigned(input.weight, 'weight');
    const modelMapping = optionalNullableString(input.model_mapping, 'model_mapping');
    const models = optionalNullableString(input.models, 'models');
    const groups = optionalNullableString(input.groups, 'groups');
    const paramOverride = optionalJsonText(input.param_override, 'Parameter override must be valid JSON format');
    const headerOverride = optionalJsonText(input.header_override, 'Header override must be valid JSON format');
    const updatedTag = newTag !== null && newTag !== tag ? newTag : tag;
    const recreate = models !== null && models !== '' || groups !== null && groups !== '';
    await this.database.main.$transaction(async (tx) => {
      const data: Prisma.ChannelUpdateManyMutationInput = {};
      if (newTag !== null && newTag !== tag) data.tag = newTag;
      if (modelMapping !== null) data.model_mapping = modelMapping;
      if (models !== null && models !== '') data.models = models;
      if (groups !== null && groups !== '') data.group = groups;
      if (priority !== null) data.priority = priority === null ? null : BigInt(priority);
      if (weight !== null) data.weight = weight === null ? null : BigInt(weight);
      if (paramOverride !== null) data.param_override = paramOverride;
      if (headerOverride !== null) data.header_override = headerOverride;
      if (Object.keys(data).length > 0) await tx.channel.updateMany({ where: { tag }, data });
      if (recreate) {
        const rows = await tx.channel.findMany({ where: { tag: updatedTag } });
        for (const row of rows) await updateAbilities(tx, row);
      } else {
        const abilityData: Prisma.AbilityUpdateManyMutationInput = {};
        if (newTag !== null && newTag !== tag) abilityData.tag = newTag;
        if (priority !== null) abilityData.priority = priority === null ? null : BigInt(priority);
        if (weight !== null) abilityData.weight = BigInt(weight);
        if (Object.keys(abilityData).length > 0) await tx.ability.updateMany({ where: { tag }, data: abilityData });
      }
    });
    await this.nodeSync.bump(SYNC_TOPIC_CHANNELS);
  }

  async tagModels(tag: string): Promise<string> {
    if (tag === '') throw new Error('Tag cannot be empty');
    const rows = await this.database.main.channel.findMany({ where: { tag } });
    let longest = '';
    let count = 0;
    for (const row of rows) {
      if (row.models === '') continue;
      const current = row.models.split(',').length;
      if (current > count) {
        count = current;
        longest = row.models;
      }
    }
    return longest;
  }

  async batchTag(ids: number[], tag: string | null): Promise<number> {
    if (ids.length === 0) throw new Error('Invalid parameters');
    await this.database.main.$transaction(async (tx) => {
      await tx.channel.updateMany({ where: { id: { in: ids } }, data: { tag } });
      const rows = await tx.channel.findMany({ where: { id: { in: ids } } });
      for (const row of rows) await updateAbilities(tx, row);
    });
    await this.nodeSync.bump(SYNC_TOPIC_CHANNELS);
    return ids.length;
  }

  async copy(id: number, suffix: string, resetBalance: boolean, can: ChannelPermissionCheck): Promise<{ id: number; name: string }> {
    const origin = await this.requiredChannel(id);
    if (requiresPluginBind(origin) && !can(TASK_PLUGIN_BIND)) throw new ChannelPermissionError();
    const copied = dropPluginCredentials({
      ...origin,
      channel_info: structuredClone(origin.channel_info) as Channel['channel_info'],
    });
    copied.name = `${origin.name}${suffix}`;
    copied.created_time = BigInt(Math.floor(Date.now() / 1000));
    copied.test_time = 0n;
    copied.response_time = 0;
    if (resetBalance) {
      copied.balance = 0;
      copied.used_quota = 0n;
    }
    try {
      await this.validateChannelSettings(copied);
    } catch {
      throw new Error('Failed to copy channel: invalid channel settings');
    }
    const created = await this.database.main.$transaction(async (tx) => {
      const row = await tx.channel.create({ data: channelCreateData(copied) });
      await updateAbilities(tx, row);
      return row;
    });
    await this.nodeSync.bump(SYNC_TOPIC_CHANNELS);
    return { id: created.id, name: created.name };
  }

  async multiKey(input: MultiKeyInput, can: ChannelPermissionCheck): Promise<Record<string, unknown>> {
    const id = integerField(input, 'channel_id', true) ?? 0;
    const action = input.action === undefined || input.action === null ? '' : stringValue(input.action, 'action');
    return withChannelKeyLock(id, async () => {
      const channel = await this.requiredChannel(id);
      if (!multiKeyInfo(channel.channel_info).isMultiKey) throw new Error('This channel is not in multi-key mode');
      if ((action === 'delete_key' || action === 'delete_disabled_keys') && !can(CHANNEL_SENSITIVE_WRITE)) {
        throw new ChannelSensitivePermissionError();
      }
      if (action === 'get_key_status') {
        const keys = channelKeys(channel.key);
        const info = multiKeyInfo(channel.channel_info);
        const all = keys.map((key, index) => keyStatus(key, index, info));
        const status = input.status === undefined || input.status === null
          ? null
          : integerField(input, 'status', true);
        const filtered = status === null ? all : all.filter((item) => item.status === status);
        let page = integerField(input, 'page', true) ?? 0;
        let pageSize = integerField(input, 'page_size', true) ?? 0;
        if (page <= 0) page = 1;
        if (pageSize <= 0) pageSize = 50;
        const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize));
        page = Math.min(page, totalPages);
        const start = (page - 1) * pageSize;
        return {
          keys: start < filtered.length ? filtered.slice(start, start + pageSize) : null,
          total: filtered.length,
          page,
          page_size: pageSize,
          total_pages: totalPages,
          enabled_count: all.filter((item) => item.status === CHANNEL_STATUS_ENABLED).length,
          manual_disabled_count: all.filter((item) => item.status === CHANNEL_STATUS_MANUALLY_DISABLED).length,
          auto_disabled_count: all.filter((item) => item.status === CHANNEL_STATUS_AUTO_DISABLED).length,
        };
      }

      const stored = await this.requiredChannel(id);
      const originalStatus = stored.status;
      const info = multiKeyInfo(structuredClone(stored.channel_info) as Channel['channel_info']);
      const keys = channelKeys(stored.key);
      const size = typeof info.raw['multi_key_size'] === 'number' ? info.raw['multi_key_size'] : keys.length;
      const index = input.key_index === undefined || input.key_index === null
        ? null
        : integerField(input, 'key_index', true);
      const before = stored.key;
      let count = 0;
      let close = false;
      // The actions below address one key by index; the guard rejects a missing
      // or out-of-range index, so the switch works on the validated value.
      let targetIndex = 0;
      if (action === 'disable_key' || action === 'enable_key' || action === 'delete_key') {
        if (index === null) throw new Error(`No key index specified to ${action === 'delete_key' ? 'delete' : action === 'enable_key' ? 'enable' : 'disable'}`);
        if (index < 0 || index >= size) throw new Error('Key index out of range');
        targetIndex = index;
      }
      switch (action) {
        case 'disable_key':
          info.statusesNull = false;
          info.statuses[targetIndex] = CHANNEL_STATUS_MANUALLY_DISABLED;
          close = this.disableIfUnavailable(stored, info);
          break;
        case 'enable_key':
          delete info.statuses[targetIndex];
          delete info.disabledTimes[targetIndex];
          delete info.disabledReasons[targetIndex];
          this.restoreIfAvailable(stored, info);
          break;
        case 'enable_all_keys':
          count = Object.keys(info.statuses).length;
          info.statuses = {};
          info.disabledTimes = {};
          info.disabledReasons = {};
          info.statusesNull = false;
          this.restoreIfAvailable(stored, info);
          break;
        case 'disable_all_keys':
          for (let keyIndex = 0; keyIndex < size; keyIndex += 1) {
            if (!Object.hasOwn(info.statuses, keyIndex) || info.statuses[keyIndex] === CHANNEL_STATUS_ENABLED) {
              info.statuses[keyIndex] = CHANNEL_STATUS_MANUALLY_DISABLED;
              count += 1;
            }
          }
          if (count === 0) throw new Error('No keys to disable');
          info.statusesNull = false;
          close = this.disableIfUnavailable(stored, info);
          break;
        case 'delete_key': {
          const remaining = keys.filter((_, keyIndex) => keyIndex !== index);
          if (remaining.length === 0) throw new Error('Cannot delete the last key');
          const keep = (keyIndex: number): boolean => keyIndex !== index;
          info.statuses = reindexStatuses(info.statuses, keys.length, keep);
          info.disabledTimes = reindexBigints(info.disabledTimes, keys.length, keep);
          info.disabledReasons = reindexStrings(info.disabledReasons, keys.length, keep);
          stored.key = remaining.join('\n');
          info.raw['multi_key_size'] = remaining.length;
          close = this.disableIfUnavailable(stored, info);
          break;
        }
        case 'delete_disabled_keys': {
          const remove = (keyIndex: number): boolean => info.statuses[keyIndex] === CHANNEL_STATUS_AUTO_DISABLED;
          const keep = (keyIndex: number): boolean => !remove(keyIndex);
          const statuses = info.statuses;
          const keepMetadata = (keyIndex: number): boolean => keep(keyIndex) && statuses[keyIndex] !== CHANNEL_STATUS_ENABLED;
          const remaining = keys.filter((_, keyIndex) => keep(keyIndex));
          count = keys.length - remaining.length;
          if (count === 0) throw new Error('No auto-disabled keys to delete');
          info.statuses = reindexStatuses(info.statuses, keys.length, keepMetadata);
          info.disabledTimes = reindexBigints(info.disabledTimes, keys.length, keepMetadata);
          info.disabledReasons = reindexStrings(info.disabledReasons, keys.length, keepMetadata);
          stored.key = remaining.join('\n');
          info.raw['multi_key_size'] = remaining.length;
          close = this.disableIfUnavailable(stored, info);
          break;
        }
        default:
          throw new Error('Unsupported operation');
      }
      const statusChanged = stored.status !== originalStatus;
      const updated = await this.database.main.$transaction(async (tx) => {
        const result = await tx.channel.updateMany({
          where: {
            id,
            key: before,
            // A bare JSON value in a `where` is read as higher-order pattern
            // filters, so the compare-and-swap on the previous `channel_info`
            // goes through `equals`, the only form that means value equality.
            channel_info: { equals: stored.channel_info === null ? Prisma.JsonNull : stored.channel_info },
          },
          data: {
            key: stored.key,
            channel_info: multiKeyJson(info),
            ...(statusChanged ? { status: stored.status, other_info: stored.other_info } : {}),
          },
        });
        if (result.count === 0) throw new Error('channel key status kept changing during the update');
        if (statusChanged) {
          await tx.ability.updateMany({ where: { channel_id: id }, data: { enabled: stored.status === CHANNEL_STATUS_ENABLED } });
        }
        return tx.channel.findUniqueOrThrow({ where: { id } });
      });
      if (updated.key !== before) this.credentials.revokeRemovedChannelCredentials(updated, before, updated.key);
      await this.nodeSync.bump(SYNC_TOPIC_CHANNELS);
      if (close) await this.webSockets.closeChannelsAndBroadcast([id]);
      switch (action) {
        case 'disable_key': return { message: 'Key disabled' };
        case 'enable_key': return { message: 'Key enabled' };
        case 'enable_all_keys': return { message: 'Enabled {{count}} keys', count };
        case 'disable_all_keys': return { message: 'Disabled {{count}} keys', count };
        case 'delete_key': return { message: 'Key deleted' };
        case 'delete_disabled_keys': return { message: 'Deleted {{count}} auto-disabled keys', count };
        default: throw new Error('Unsupported operation');
      }
    });
  }

  async fixAbilities(): Promise<{ success: number; fails: number }> {
    if (this.repairingAbilities) throw new Error('A repair task is already running. Please try again later');
    this.repairingAbilities = true;
    try {
      await this.database.main.ability.deleteMany({});
      const channels = await this.database.main.channel.findMany({ orderBy: { id: 'asc' } });
      if (channels.length === 0) return { success: 0, fails: 0 };
      let success = 0;
      let fails = 0;
      for (let start = 0; start < channels.length; start += 50) {
        const chunk = channels.slice(start, start + 50);
        await this.database.main.ability.deleteMany({ where: { channel_id: { in: chunk.map((channel) => channel.id) } } });
        for (const channel of chunk) {
          try {
            await updateAbilities(this.database.main, channel);
            success += 1;
          } catch {
            fails += 1;
          }
        }
      }
      await this.nodeSync.bump(SYNC_TOPIC_CHANNELS);
      return { success, fails };
    } finally {
      this.repairingAbilities = false;
    }
  }

  async enabledModels(): Promise<string[]> {
    const rows = await this.database.main.ability.findMany({
      where: { enabled: true },
      distinct: ['model'],
      select: { model: true },
    });
    return rows.map((row) => row.model);
  }

  async ops(autoBan?: string): Promise<Record<string, unknown>> {
    const keys = [
      'AutomaticDisableChannelEnabled', 'AutomaticDisableStatusCodes', 'AutomaticDisableKeywords',
      'RetryTimes', 'AutomaticRetryStatusCodes',
    ];
    const rows = await this.database.main.option.findMany({ where: { key: { in: keys } } });
    const disable = parseChannelDisablePolicy(rows);
    const retry = parseRelayRetryPolicy(rows);
    let automaticDisable = disable.enabled;
    let source = 'global';
    if (autoBan !== undefined) {
      const value = parseGoBool(autoBan);
      if (value === null) throw new Error('invalid auto_ban');
      automaticDisable = disable.enabled && value;
      if (disable.enabled) source = value ? 'global_and_channel' : 'channel';
    }
    return {
      retry_times: retry.times,
      request_policy: { automatic_disable: automaticDisable, source },
    };
  }

  defaultBaseUrls(): Record<number, string> {
    const result: Record<number, string> = {};
    for (let type = 1; type <= 63; type += 1) {
      const value = getChannelBaseURL(type);
      if (value !== '') result[type] = value;
    }
    return result;
  }

  private async requiredChannel(id: number): Promise<Channel> {
    const row = await this.database.main.channel.findUnique({ where: { id } });
    if (row === null) throw new Error('Channel does not exist');
    return (await this.repairStoredSettings([row]))[0];
  }

  private async repairStoredSettings(rows: Channel[]): Promise<Channel[]> {
    const repaired: Channel[] = [];
    for (const row of rows) {
      const next = { ...row };
      if (next.setting !== null && next.setting !== '') {
        try {
          parseChannelSettings(decodeSettingsJson(next.setting));
        } catch (error) {
          sysLog(logText('failed to unmarshal setting: channel_id=%d, error=%v', next.id, errorMessage(error)));
          await this.database.main.channel.update({ where: { id: next.id }, data: { setting: null } });
          next.setting = null;
        }
      }
      if (next.settings !== '') {
        try {
          parseChannelOtherSettings(decodeSettingsJson(next.settings));
        } catch (error) {
          sysLog(logText('failed to unmarshal setting: channel_id=%d, error=%v', next.id, errorMessage(error)));
          await this.database.main.channel.update({ where: { id: next.id }, data: { settings: '{}' } });
          next.settings = '{}';
        }
      }
      repaired.push(next);
    }
    return repaired;
  }

  private async typeCounts(group: string, status: number): Promise<Record<number, number>> {
    const rows = await this.database.main.channel.groupBy({
      by: ['type'],
      where: channelWhere(group, status, -1),
      _count: { _all: true },
    });
    return Object.fromEntries(rows.map((row) => [row.type, row._count._all]));
  }

  private validateChannelSettings(channel: Channel): {
    settings: ReturnType<typeof parseChannelSettings>;
    other: ReturnType<typeof parseChannelOtherSettings>;
  } {
    let settings: ReturnType<typeof parseChannelSettings>;
    let other: ReturnType<typeof parseChannelOtherSettings>;
    try {
      settings = parseChannelSettings(decodeSettingsJson(channel.setting));
      other = parseChannelOtherSettings(decodeSettingsJson(channel.settings));
    } catch (error) {
      throw new Error(`Invalid channel settings format: ${errorMessage(error)}`);
    }
    try {
      validateProxy(settings.proxy);
    } catch (error) {
      throw new Error(`Invalid channel settings format: ${errorMessage(error)}`);
    }
    try {
      settings.validateHTTPTransport();
    } catch (error) {
      throw new Error(`Invalid channel settings format: ${errorMessage(error)}`);
    }
    try {
      other.validateToolLossPolicy();
    } catch (error) {
      throw new Error(`Invalid channel settings format: ${errorMessage(error)}`);
    }
    const preset = advancedCustomPreset(channel.type);
    if (preset !== null) other.advanced_custom = preset;
    if (isAdvancedCustomChannel(channel.type) && other.advanced_custom === undefined) {
      throw new Error('Invalid channel settings format: advanced_custom is required');
    }
    if (other.advanced_custom !== undefined) {
      try {
        other.advanced_custom.validate();
      } catch (error) {
        throw new Error(`Invalid channel settings format: ${errorMessage(error)}`);
      }
      if (other.upstream_model_update_check_enabled === true && other.advanced_custom.modelListRoute() === null) {
        throw new Error('Invalid channel settings format: advanced custom channels require a /v1/models route when upstream model update checks are enabled');
      }
    }
    return { settings, other };
  }

  async validateChannel(channel: Channel, add: boolean): Promise<void> {
    const { settings, other } = this.validateChannelSettings(channel);

    if (channel.type === CHANNEL_TYPE_TASK_PLUGIN) {
      const pluginKey = settings.task_plugin_key.trim();
      if (pluginKey === '') throw new Error('task plugin key is required');
      if (Buffer.byteLength(pluginKey) > 30) throw new Error('task plugin key must not exceed 30 characters');
      const plugin = this.runtime.get(pluginKey);
      if (plugin === null) throw new Error(`task plugin ${JSON.stringify(pluginKey)} is not registered`);
      const hasTask = plugin.exportTypes['buildSubmitRequest'] === 'function';
      const hasProvider = Array.isArray(plugin.meta['relay']) && plugin.meta['relay'].length > 0;
      if (!hasTask && !hasProvider) throw new Error(`Plugin ${pluginKey} only processes requests and cannot be a channel type`);
      if (channel.base_url === null || channel.base_url.trim() === '') {
        const baseUrl = plugin.meta['baseUrl'];
        if (typeof baseUrl !== 'string' || baseUrl === '') throw new Error('base URL is required for task plugin channels');
        channel.base_url = baseUrl;
      }
      const previousConfig = other.plugin_config;
      let config: unknown;
      try {
        config = validateTaskPluginChannelConfig(plugin, previousConfig);
      } catch (error) {
        throw new Error(`Invalid plugin config: ${errorMessage(error)}`);
      }
      if (plugin.meta['channelConfig'] === undefined || isEmptyRecord(config)) config = undefined;
      if (!canonicalEqual(config, previousConfig)) {
        other.plugin_config = config;
        channel.settings = marshal(marshalChannelOtherSettings(other));
      }
    }

    if ((settings.request_plugins?.length ?? 0) > 0) {
      const saved = new Set((await this.requestPlugins.listInstances(true)).instances.map((instance) => instance.id));
      const bound = new Set<string>();
      for (const id of settings.request_plugins ?? []) {
        if (!saved.has(id)) throw new Error(`Request plugin instance ${id} does not exist`);
        if (bound.has(id)) throw new Error(`Request plugin instance ${id} is bound more than once`);
        bound.add(id);
      }
    }
    if (channel.type !== CHANNEL_TYPE_NEWAPI && (settings.task_extend_plugin_keys?.length ?? 0) > 0) {
      throw new Error('task_extend_plugin_keys is only supported on New API channels');
    }
    if (channel.type === CHANNEL_TYPE_NEWAPI) {
      if ((settings.task_extend_plugin_keys?.length ?? 0) > 32) throw new Error('task_extend_plugin_keys must not exceed 32 plugins');
      const bindings = [
        ...(settings.task_plugin_key === '' ? [] : [settings.task_plugin_key]),
        ...(settings.task_extend_plugin_keys ?? []),
      ];
      const seen = new Set<string>();
      for (const key of bindings) {
        if (key === '' || key !== key.trim()) throw new Error(`task plugin key ${JSON.stringify(key)} is invalid`);
        if (Buffer.byteLength(key) > 30) throw new Error('task plugin key must not exceed 30 characters');
        if (seen.has(key)) throw new Error(`task plugin ${JSON.stringify(key)} is bound more than once`);
        const plugin = this.runtime.get(key);
        if (plugin === null) throw new Error(`task plugin ${JSON.stringify(key)} is not registered`);
        if (!Array.isArray(plugin.meta['upstreams']) || !plugin.meta['upstreams'].includes('new_api')) {
          throw new Error(`task plugin ${JSON.stringify(key)} does not support a New API upstream and cannot be bound to a New API channel`);
        }
        seen.add(key);
      }
    }
    if ([CHANNEL_TYPE_NEWAPI, CHANNEL_TYPE_VLLM, CHANNEL_TYPE_SGLANG].includes(channel.type) &&
      (channel.base_url === null || channel.base_url.trim() === '')) {
      throw new Error(channel.type === CHANNEL_TYPE_NEWAPI
        ? 'New API channel base URL cannot be empty'
        : channel.type === CHANNEL_TYPE_VLLM
          ? 'vLLM channel base URL cannot be empty'
          : 'SGLang channel base URL cannot be empty');
    }
    if (add) {
      if (channel.key === '' && !pluginSupportsLogin(channel, this.runtime)) throw new Error('channel cannot be empty');
      checkSubmittedPluginCredentials(channel.type, settings.task_plugin_key, channel.key, '');
      for (const model of channelModels(channel.models)) {
        if (Buffer.byteLength(model) > 255) throw new Error(`Model name is too long: ${model}`);
      }
    }
    if (channel.type === CHANNEL_TYPE_VERTEX) {
      if (channel.other === '') throw new Error('Deployment region cannot be empty');
      let regions: unknown;
      try { regions = unmarshal(channel.other); } catch {
        throw new Error('Deployment region must be valid JSON, for example {"default": "us-central1", "region2": "us-east1"}');
      }
      if (regions === null || typeof regions !== 'object' || Array.isArray(regions) ||
        !Object.hasOwn(regions, 'default') || (regions as Record<string, unknown>)['default'] === null) {
        throw new Error('Deployment region must include a default field');
      }
      if (!['', 'v1', 'v1beta1'].includes(other.vertex_api_version)) throw new Error('Vertex AI API version must be v1 or v1beta1');
    }
    if (channel.type === CHANNEL_TYPE_CODEX && (add || channel.key.trim() !== '')) {
      const trimmed = channel.key.trim();
      if (!trimmed.startsWith('{')) throw new Error('Codex key must be a valid JSON object');
      let key: unknown;
      try { key = unmarshal(trimmed); } catch { throw new Error('Codex key must be a valid JSON object'); }
      if (key === null || typeof key !== 'object' || Array.isArray(key)) throw new Error('Codex key must be a valid JSON object');
      const record = key as Record<string, unknown>;
      if (!Object.hasOwn(record, 'access_token') || record['access_token'] === null || String(record['access_token']).trim() === '') {
        throw new Error('Codex key JSON must include access_token');
      }
      if (!Object.hasOwn(record, 'account_id') || record['account_id'] === null || String(record['account_id']).trim() === '') {
        throw new Error('Codex key JSON must include account_id');
      }
    }
  }

  private async checkPluginChannelKeys(channel: Channel, key: string, storedKey: string, signal?: AbortSignal, language = getDefaultLanguage()): Promise<void> {
    if (channel.type !== CHANNEL_TYPE_TASK_PLUGIN) return;
    const settings = parseChannelSettings(decodeSettingsJson(channel.setting));
    const plugin = this.runtime.get(settings.task_plugin_key.trim());
    if (plugin === null || plugin.exportTypes['checkKey'] !== 'function') return;
    const other = parseChannelOtherSettings(decodeSettingsJson(channel.settings));
    const config = taskPluginChannelConfig(plugin, other.plugin_config);
    await checkPluginKeys(this.runtime, plugin, channel.base_url ?? '', config, key, storedKey, language, signal);
  }

  private disableIfUnavailable(channel: Channel, info: MultiKeyInfo): boolean {
    const keys = channelKeys(channel.key);
    if (keys.length === 0 || enabledKeyIndexes(keys, info.statuses).length > 0) return false;
    if (channel.status !== CHANNEL_STATUS_ENABLED) return true;
    channel.status = CHANNEL_STATUS_MANUALLY_DISABLED;
    const other = channelInfoRecord(channel.other_info);
    other['status_reason'] = 'All keys are disabled';
    other['status_time'] = Math.floor(Date.now() / 1000);
    channel.other_info = marshal(other, true);
    return true;
  }

  private restoreIfAvailable(channel: Channel, info: MultiKeyInfo): void {
    if (channel.status !== CHANNEL_STATUS_MANUALLY_DISABLED && channel.status !== CHANNEL_STATUS_AUTO_DISABLED) return;
    const keys = channelKeys(channel.key);
    if (keys.length === 0 || enabledKeyIndexes(keys, info.statuses).length === 0) return;
    const other = channelInfoRecord(channel.other_info);
    if (other['status_reason'] !== 'All keys are disabled') return;
    channel.status = CHANNEL_STATUS_ENABLED;
    other['status_reason'] = '';
    other['status_time'] = Math.floor(Date.now() / 1000);
    channel.other_info = marshal(other, true);
  }
}

function decodeNewChannel(raw: Record<string, unknown>): Channel {
  const info = multiKeyInfo(raw.channel_info ?? {});
  return {
    id: 0,
    type: integerField(raw, 'type', true) ?? 0,
    key: raw.key === undefined || raw.key === null ? '' : stringValue(raw.key, 'key'),
    openai_organization: optionalNullableString(raw.openai_organization, 'openai_organization'),
    test_model: optionalNullableString(raw.test_model, 'test_model'),
    status: integerField(raw, 'status', true) ?? 1,
    name: raw.name === undefined || raw.name === null ? '' : stringValue(raw.name, 'name'),
    weight: optionalUnsigned(raw.weight, 'weight') ?? 0n,
    created_time: 0n,
    test_time: 0n,
    response_time: integerField(raw, 'response_time', true) ?? 0,
    base_url: optionalNullableString(raw.base_url, 'base_url') ?? '',
    other: raw.other === undefined || raw.other === null ? '' : stringValue(raw.other, 'other'),
    balance: numberField(raw.balance ?? 0, 'balance'),
    balance_updated_time: integer64Field(raw.balance_updated_time ?? 0, 'balance_updated_time'),
    models: raw.models === undefined || raw.models === null ? '' : stringValue(raw.models, 'models'),
    group: raw.group === undefined || raw.group === null ? 'default' : stringValue(raw.group, 'group'),
    used_quota: integer64Field(raw.used_quota ?? 0, 'used_quota'),
    model_mapping: optionalNullableString(raw.model_mapping, 'model_mapping'),
    status_code_mapping: raw.status_code_mapping === undefined || raw.status_code_mapping === null
      ? ''
      : stringValue(raw.status_code_mapping, 'status_code_mapping'),
    priority: optionalNullableInteger64(raw.priority, 'priority'),
    auto_ban: optionalNullableInteger(raw.auto_ban, 'auto_ban') ?? 1,
    other_info: raw.other_info === undefined || raw.other_info === null ? '' : stringValue(raw.other_info, 'other_info'),
    tag: optionalNullableString(raw.tag, 'tag'),
    setting: raw.setting === undefined || raw.setting === null ? null : stringValue(raw.setting, 'setting'),
    param_override: optionalNullableString(raw.param_override, 'param_override'),
    header_override: optionalNullableString(raw.header_override, 'header_override'),
    remark: optionalNullableString(raw.remark, 'remark'),
    channel_info: multiKeyJson(info) as Prisma.JsonValue,
    settings: raw.settings === undefined || raw.settings === null ? '' : stringValue(raw.settings, 'settings'),
  };
}

function effectiveChannel(raw: Record<string, unknown>, origin: Channel): Channel {
  const result: Channel = {
    ...origin,
    channel_info: structuredClone(origin.channel_info) as Channel['channel_info'],
  };
  if (Object.hasOwn(raw, 'type')) result.type = integerField(raw, 'type', true) ?? 0;
  if (result.type === 0) result.type = origin.type;
  if (Object.hasOwn(raw, 'key')) result.key = raw.key === null ? '' : stringValue(raw.key ?? '', 'key');
  if (Object.hasOwn(raw, 'openai_organization')) result.openai_organization = optionalNullableString(raw.openai_organization, 'openai_organization');
  if (Object.hasOwn(raw, 'test_model')) result.test_model = optionalNullableString(raw.test_model, 'test_model');
  if (Object.hasOwn(raw, 'name')) result.name = stringValue(raw.name ?? '', 'name');
  if (Object.hasOwn(raw, 'weight')) result.weight = optionalUnsigned(raw.weight, 'weight') ?? 0n;
  if (Object.hasOwn(raw, 'base_url')) result.base_url = optionalNullableString(raw.base_url, 'base_url');
  if (Object.hasOwn(raw, 'other')) result.other = stringValue(raw.other ?? '', 'other');
  if (Object.hasOwn(raw, 'models')) result.models = stringValue(raw.models ?? '', 'models');
  if (Object.hasOwn(raw, 'group')) result.group = stringValue(raw.group ?? '', 'group');
  if (Object.hasOwn(raw, 'model_mapping')) result.model_mapping = optionalNullableString(raw.model_mapping, 'model_mapping');
  if (Object.hasOwn(raw, 'status_code_mapping')) result.status_code_mapping = optionalNullableString(raw.status_code_mapping, 'status_code_mapping');
  if (Object.hasOwn(raw, 'priority')) result.priority = optionalNullableInteger64(raw.priority, 'priority');
  if (Object.hasOwn(raw, 'auto_ban')) result.auto_ban = optionalNullableInteger(raw.auto_ban, 'auto_ban') ?? 0;
  if (Object.hasOwn(raw, 'other_info')) result.other_info = stringValue(raw.other_info ?? '', 'other_info');
  if (Object.hasOwn(raw, 'tag')) result.tag = optionalNullableString(raw.tag, 'tag');
  if (Object.hasOwn(raw, 'setting')) result.setting = raw.setting === null ? null : stringValue(raw.setting ?? '', 'setting');
  if (Object.hasOwn(raw, 'param_override')) result.param_override = optionalNullableString(raw.param_override, 'param_override');
  if (Object.hasOwn(raw, 'header_override')) result.header_override = optionalNullableString(raw.header_override, 'header_override');
  if (Object.hasOwn(raw, 'remark')) result.remark = optionalNullableString(raw.remark, 'remark');
  if (Object.hasOwn(raw, 'settings')) result.settings = stringValue(raw.settings ?? '', 'settings');
  if (Object.hasOwn(raw, 'multi_key_mode')) {
    if (typeof raw.multi_key_mode !== 'string') throw new Error('invalid multi_key_mode');
    if (raw.multi_key_mode !== '') {
      const info = multiKeyInfo(result.channel_info);
      info.mode = raw.multi_key_mode;
      result.channel_info = multiKeyJson(info) as Prisma.JsonValue;
    }
  }
  return result;
}

function normalizeMultiKeySize(channel: Channel, key: string): void {
  const info = multiKeyInfo(channel.channel_info);
  if (!info.isMultiKey) return;
  const size = channelKeys(key).length;
  info.raw['multi_key_size'] = size;
  for (const index of Object.keys(info.statuses).map(Number)) {
    if (index >= size) delete info.statuses[index];
  }
  channel.channel_info = multiKeyJson(info) as Prisma.JsonValue;
}

function channelHasSensitiveChanges(channel: Channel, origin: Channel, raw: Record<string, unknown>): boolean {
  if (Object.hasOwn(raw, 'type') && (integerField(raw, 'type', true) ?? 0) !== origin.type) return true;
  if (Object.hasOwn(raw, 'key') && channel.key !== '' && channel.key !== origin.key) return true;
  if (Object.hasOwn(raw, 'base_url') && channel.base_url !== origin.base_url) return true;
  if (Object.hasOwn(raw, 'openai_organization') && channel.openai_organization !== origin.openai_organization) return true;
  if (Object.hasOwn(raw, 'header_override') && channel.header_override !== origin.header_override) return true;
  if (Object.hasOwn(raw, 'param_override') && channel.param_override !== origin.param_override) return true;
  if (Object.hasOwn(raw, 'setting') && channel.setting !== origin.setting) return true;
  if (Object.hasOwn(raw, 'other') && channel.other !== origin.other) return true;
  if (Object.hasOwn(raw, 'settings') && channel.settings !== origin.settings) return true;
  if (Object.hasOwn(raw, 'key_mode') && raw.key_mode !== null && raw.key_mode !== undefined) return true;
  for (const field of Object.keys(raw)) {
    if (SENSITIVE_FIELDS.has(field) || NON_SENSITIVE_FIELDS.has(field) || READ_ONLY_FIELDS.has(field) || field === 'status') continue;
    return true;
  }
  return false;
}

function canonicalEqual(left: unknown, right: unknown): boolean {
  if (typeof left === 'bigint' || typeof right === 'bigint') return String(left) === String(right);
  if (left === null || right === null) return left === right;
  if (typeof left === 'object' && typeof right === 'object') return marshal(left, true) === marshal(right, true);
  return left === right;
}

function channelCreateData(channel: Channel): Prisma.ChannelUncheckedCreateInput {
  return {
    type: channel.type,
    key: channel.key,
    openai_organization: channel.openai_organization,
    test_model: channel.test_model,
    status: channel.status,
    name: channel.name,
    weight: channel.weight,
    created_time: channel.created_time,
    test_time: channel.test_time,
    response_time: channel.response_time,
    base_url: channel.base_url,
    other: channel.other,
    balance: channel.balance,
    balance_updated_time: channel.balance_updated_time,
    models: channel.models,
    group: channel.group,
    used_quota: channel.used_quota,
    model_mapping: channel.model_mapping,
    status_code_mapping: channel.status_code_mapping,
    priority: channel.priority,
    auto_ban: channel.auto_ban,
    other_info: channel.other_info,
    tag: channel.tag,
    setting: channel.setting,
    param_override: channel.param_override,
    header_override: channel.header_override,
    remark: channel.remark,
    channel_info: channel.channel_info as Prisma.InputJsonValue,
    settings: channel.settings,
  };
}

function channelUpdateData(
  channel: Channel,
  origin: Channel,
  nextKey: string | undefined,
): Prisma.ChannelUncheckedUpdateInput {
  const data: Prisma.ChannelUncheckedUpdateInput = {};
  if (channel.type !== 0 && channel.type !== origin.type) data.type = channel.type;
  const strings = [
    ['name', channel.name], ['other', channel.other], ['models', channel.models],
    ['group', channel.group], ['other_info', channel.other_info], ['settings', channel.settings],
  ] as const;
  for (const [field, value] of strings) {
    if (value !== '' && value !== origin[field]) data[field] = value;
  }
  const optionalStrings = [
    ['openai_organization', channel.openai_organization], ['test_model', channel.test_model],
    ['base_url', channel.base_url], ['model_mapping', channel.model_mapping],
    ['status_code_mapping', channel.status_code_mapping], ['tag', channel.tag],
    ['param_override', channel.param_override], ['header_override', channel.header_override],
    ['remark', channel.remark], ['setting', channel.setting],
  ] as const;
  for (const [field, value] of optionalStrings) {
    if (value !== null && value !== origin[field]) data[field] = value;
  }
  if (channel.weight !== null && channel.weight !== 0n && channel.weight !== origin.weight) data.weight = channel.weight;
  if (channel.priority !== null && channel.priority !== origin.priority) data.priority = channel.priority;
  if (channel.auto_ban !== null && channel.auto_ban !== origin.auto_ban) data.auto_ban = channel.auto_ban;
  if (marshal(channel.channel_info) !== marshal(origin.channel_info)) data.channel_info = channel.channel_info as Prisma.InputJsonValue;
  if (nextKey !== undefined) data.key = nextKey;
  return data;
}

function channelView(channel: Channel): Record<string, unknown> {
  const info = multiKeyInfo(channel.channel_info);
  const channelInfo = { ...info.raw };
  if (info.isMultiKey) {
    delete channelInfo['multi_key_disabled_reason'];
    delete channelInfo['multi_key_disabled_time'];
  }
  const detail = channelBalanceDetail(channel);
  return {
    id: channel.id,
    type: channel.type,
    key: '',
    openai_organization: channel.openai_organization,
    test_model: channel.test_model,
    status: channel.status,
    name: channel.name,
    weight: channel.weight === null ? null : Number(channel.weight),
    created_time: Number(channel.created_time),
    test_time: Number(channel.test_time),
    response_time: channel.response_time,
    base_url: channel.base_url,
    other: channel.other,
    balance: channel.balance,
    balance_updated_time: Number(channel.balance_updated_time),
    models: channel.models,
    group: channel.group,
    used_quota: Number(channel.used_quota),
    model_mapping: channel.model_mapping,
    status_code_mapping: channel.status_code_mapping,
    priority: channel.priority === null ? null : Number(channel.priority),
    auto_ban: channel.auto_ban,
    other_info: channel.other_info,
    tag: channel.tag,
    setting: channel.setting,
    param_override: channel.param_override,
    header_override: channel.header_override,
    remark: channel.remark,
    channel_info: channelInfo,
    settings: channel.settings,
    ...(detail === null ? {} : { balance_detail: detail }),
  };
}

function keyStatus(key: string, index: number, info: MultiKeyInfo): Record<string, unknown> {
  const status = info.statuses[index] ?? CHANNEL_STATUS_ENABLED;
  const preview = pluginCredentialPreview(key)?.preview ?? (Buffer.byteLength(key) > 10 ? `${Buffer.from(key).subarray(0, 10).toString('utf8')}...` : key);
  return {
    index,
    status,
    ...(status !== CHANNEL_STATUS_ENABLED && info.disabledTimes[index] !== undefined && info.disabledTimes[index] !== 0n
      ? { disabled_time: Number(info.disabledTimes[index]) }
      : {}),
    ...(status !== CHANNEL_STATUS_ENABLED && info.disabledReasons[index]
      ? { reason: info.disabledReasons[index] }
      : {}),
    key_preview: preview,
  };
}

function appendChannelKeys(stored: string, submitted: string, channel: Channel): string {
  if (stored === '') return submitted;
  const existing = channelKeys(stored);
  const other = parseChannelOtherSettings(safeJson(channel.settings));
  const incoming = channel.type === CHANNEL_TYPE_VERTEX && other.vertex_key_type !== 'api_key'
    ? vertexInputKeys(submitted)
    : submitted.split('\n').map((key) => key.trim()).filter((key) => key !== '');
  const seen = new Set(existing.map((key) => key.trim()).filter((key) => key !== ''));
  for (const key of incoming) {
    const normalized = key.trim();
    if (normalized === '' || seen.has(normalized)) continue;
    seen.add(normalized);
    existing.push(normalized);
  }
  return existing.join('\n');
}

function vertexArrayKeys(channel: Channel): { keys: string[]; indices: number[] } | null {
  if (channel.type !== CHANNEL_TYPE_VERTEX) return null;
  const other = parseChannelOtherSettings(safeJson(channel.settings));
  if (other.vertex_key_type === 'api_key') return null;
  if (channel.key === '') return { keys: [], indices: [] };
  let parsed: unknown;
  try { parsed = unmarshal(channel.key); } catch (error) {
    throw new Error(`Batch-adding Vertex AI keys requires a JSON array, for example [{"key1"}, {"key2"}...]. Check the input: ${errorMessage(error)}`);
  }
  if (!Array.isArray(parsed)) throw new Error('Batch-adding Vertex AI keys requires a JSON array');
  const keys: string[] = [];
  const indices: number[] = [];
  for (let index = 0; index < parsed.length; index += 1) {
    const value = parsed[index];
    const key = typeof value === 'string' ? value.trim() : marshal(value);
    if (key !== '') {
      keys.push(key);
      indices.push(index);
    }
  }
  if (keys.length === 0) throw new Error('Vertex AI keys for batch adding cannot be empty');
  return { keys, indices };
}

function vertexInputKeys(key: string): string[] {
  if (!key.trimStart().startsWith('[')) return [key];
  const channel = { type: CHANNEL_TYPE_VERTEX, key, settings: '{"vertex_key_type":"service_account"}' } as Channel;
  return vertexArrayKeys(channel)?.keys ?? [];
}

function reindexStatuses(values: Record<number, number>, size: number, keep: (index: number) => boolean): Record<number, number> {
  const result: Record<number, number> = {};
  let next = 0;
  for (let index = 0; index < size; index += 1) {
    if (!keep(index)) continue;
    const value = values[index];
    if (value !== undefined && value !== CHANNEL_STATUS_ENABLED) result[next] = value;
    next += 1;
  }
  return result;
}

function reindexStrings(values: Record<number, string>, size: number, keep: (index: number) => boolean): Record<number, string> {
  const result: Record<number, string> = {};
  let next = 0;
  for (let index = 0; index < size; index += 1) {
    if (!keep(index)) continue;
    if (values[index] !== undefined) result[next] = values[index];
    next += 1;
  }
  return result;
}

function reindexBigints(values: Record<number, bigint>, size: number, keep: (index: number) => boolean): Record<number, bigint> {
  const result: Record<number, bigint> = {};
  let next = 0;
  for (let index = 0; index < size; index += 1) {
    if (!keep(index)) continue;
    if (values[index] !== undefined) result[next] = values[index];
    next += 1;
  }
  return result;
}

function channelWhere(group: string, status: number, type: number): Prisma.ChannelWhereInput {
  return {
    ...groupWhere(group),
    ...(status === CHANNEL_STATUS_ENABLED ? { status: CHANNEL_STATUS_ENABLED }
      : status === 0 ? { status: { not: CHANNEL_STATUS_ENABLED } } : {}),
    ...(type >= 0 ? { type } : {}),
  };
}

function groupWhere(group: string): Prisma.ChannelWhereInput {
  if (group === '') return {};
  return { OR: [
    { group: { startsWith: `${group},` } },
    { group: { endsWith: `,${group}` } },
    { group: { contains: `,${group},` } },
    { group },
  ] };
}

function normalizeGroup(value: unknown): string {
  const group = queryString(value).trim();
  return group === '' || group.toLowerCase() === 'all' || group.toLowerCase() === 'null' ? '' : group;
}

function statusFilter(value: unknown): number {
  const text = queryString(value).toLowerCase();
  if (text === 'enabled' || text === '1') return CHANNEL_STATUS_ENABLED;
  if (text === 'disabled' || text === '0') return 0;
  return -1;
}

function sortOrder(query: ChannelQuery): Prisma.ChannelOrderByWithRelationInput[] {
  const requested = queryString(query.sort_by).trim().toLowerCase();
  const sortBy = CHANNEL_SORT_COLUMNS.has(requested) ? requested : '';
  const sortOrder = queryString(query.sort_order).trim().toLowerCase() === 'asc' ? 'asc' : 'desc';
  if (sortBy === '') return [parseGoBool(query.id_sort) === true ? { id: 'desc' } : { priority: { sort: 'desc', nulls: 'last' } }, { id: 'desc' }];
  if (sortBy === 'priority') return [{ priority: { sort: sortOrder, nulls: sortOrder === 'asc' ? 'first' : 'last' } }, { id: 'desc' }];
  return [{ [sortBy]: sortOrder }, { id: 'desc' }];
}

function pageQuery(query: ChannelQuery): { page: number; page_size: number } {
  let page = integerQuery(query.p, 1);
  const requestedPage = integerQuery(query.p, 0);
  if (page < 1) page = requestedPage !== 0 ? requestedPage : 1;
  let pageSize = integerQuery(query.page_size, 0);
  if (pageSize === 0) pageSize = integerQuery(query.ps, 0);
  if (pageSize === 0) pageSize = integerQuery(query.size, 0);
  if (pageSize === 0) pageSize = 10;
  return { page, page_size: Math.min(pageSize, 100) };
}

function validateManageableStatus(status: number): void {
  if (status !== CHANNEL_STATUS_ENABLED && status !== CHANNEL_STATUS_MANUALLY_DISABLED) throw new Error('Invalid parameters');
}

function validateProxy(value: string): void {
  const text = value.trim();
  if (text === '') return;
  let url: URL;
  try { url = new URL(text); } catch { throw new Error('invalid proxy URL'); }
  const protocol = url.protocol.toLowerCase().replace(':', '');
  if (!['http', 'https', 'socks5', 'socks5h'].includes(protocol)) throw new Error('proxy URL must use http, https, socks5, or socks5h');
  if (url.hostname === '') throw new Error('proxy URL must include a host');
  if (url.port !== '') {
    const port = Number(url.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('proxy URL must include a valid port');
  }
  if (url.search !== '' || text.includes('?')) throw new Error('proxy URL must not include a query');
  if (url.hash !== '' || text.includes('#')) throw new Error('proxy URL must not include a fragment');
  if (url.pathname !== '' && url.pathname !== '/') throw new Error('proxy URL must not include a path');
}

function advancedCustomPreset(type: number): AdvancedCustomConfig | null {
  if (type !== CHANNEL_TYPE_VLLM && type !== CHANNEL_TYPE_SGLANG) return null;
  const config = new AdvancedCustomConfig();
  for (const path of ['/v1/chat/completions', '/v1/completions', '/v1/responses', '/v1/embeddings', '/v1/messages', '/v1/models']) {
    const route = new AdvancedCustomRoute();
    route.incoming_path = path;
    route.upstream_path = path;
    route.converter = 'none';
    route.auth = new AdvancedCustomRouteAuth();
    route.auth.type = 'header';
    route.auth.name = 'Authorization';
    route.auth.value = 'Bearer {api_key}';
    config.routes.push(route);
  }
  if (type === CHANNEL_TYPE_SGLANG) {
    for (const path of ['/v1/rerank', '/rerank']) {
      const route = new AdvancedCustomRoute();
      route.incoming_path = path;
      route.upstream_path = '/v1/rerank';
      route.converter = 'jina_rerank_to_sglang';
      config.routes.push(route);
    }
  }
  return config;
}

function sameBindings(left: string | null, right: string | null): boolean {
  const a = parseChannelSettings(safeJson(left)).taskPluginBindings().sort();
  const b = parseChannelSettings(safeJson(right)).taskPluginBindings().sort();
  return marshal(a) === marshal(b);
}

function requiresPluginBind(channel: Channel | Record<string, unknown>): boolean {
  if ('type' in channel && channel.type === CHANNEL_TYPE_TASK_PLUGIN) return true;
  const setting = 'setting' in channel ? channel.setting : channel['setting'];
  const settings = parseChannelSettings(safeJson(typeof setting === 'string' ? setting : setting));
  return settings.taskPluginBindings().length > 0;
}

function pluginSupportsLogin(channel: Channel, runtime: PluginRuntime): boolean {
  if (channel.type !== CHANNEL_TYPE_TASK_PLUGIN) return false;
  const settings = parseChannelSettings(safeJson(channel.setting));
  return runtime.get(settings.task_plugin_key.trim())?.exportTypes['login'] === 'function';
}

function channelModels(models: string): string[] {
  return models === '' ? [] : models.split(',').map((model) => model.trim()).filter((model) => model !== '');
}

function inputRecord(value: unknown, message: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error(message);
  return value as Record<string, unknown>;
}

function regularMultiKeys(key: string): { keys: string[]; indices: number[] } {
  const keys: string[] = [];
  const indices: number[] = [];
  const lines = key.split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    if (lines[index] === '') continue;
    keys.push(lines[index].trim());
    indices.push(index);
  }
  return { keys, indices };
}

function decodeSettingsJson(value: unknown): unknown {
  if (value === undefined || value === null || value === '') return {};
  const decoded = typeof value === 'string' ? unmarshal(value) : value;
  if (decoded === null) return {};
  if (typeof decoded !== 'object' || Array.isArray(decoded)) throw new Error('settings must be a JSON object');
  return decoded;
}

function isEmptyRecord(value: unknown): boolean {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 0;
}

function safeJson(value: unknown): unknown {
  if (value === undefined || value === null || value === '') return {};
  if (typeof value !== 'string') return value;
  try { return unmarshal(value); } catch { return {}; }
}

function queryString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function parseGoBool(value: unknown): boolean | null {
  if (typeof value === 'boolean') return value;
  if (typeof value !== 'string') return null;
  const text = value.toLowerCase();
  if (text === '1' || text === 'true' || text === 't') return true;
  if (text === '0' || text === 'false' || text === 'f') return false;
  return null;
}

function integerQuery(value: unknown, fallback: number): number {
  if (typeof value !== 'string' || !/^[+-]?\d+$/.test(value)) return fallback;
  return safeInteger(Number(value));
}

function integerField(record: Record<string, unknown>, field: string, nullable: boolean): number | null {
  if (!Object.hasOwn(record, field) || record[field] === undefined || record[field] === null) return nullable ? null : 0;
  if (typeof record[field] !== 'number' || !Number.isSafeInteger(record[field]) || record[field] < -MAX_SAFE_INTEGER || record[field] > MAX_SAFE_INTEGER) {
    throw new Error(`invalid ${field}`);
  }
  return record[field];
}

function integer64Field(value: unknown, field: string): bigint {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) throw new Error(`invalid ${field}`);
  return BigInt(value);
}

function numberField(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`invalid ${field}`);
  return value;
}

function stringValue(value: unknown, field: string): string {
  if (typeof value !== 'string') throw new Error(`invalid ${field}`);
  return value;
}

function optionalNullableString(value: unknown, field: string): string | null {
  return value === undefined || value === null ? null : stringValue(value, field);
}

function optionalNullableInteger(value: unknown, field: string): number | null {
  if (value === undefined || value === null) return null;
  return integerField({ [field]: value }, field, false);
}

function optionalNullableInteger64(value: unknown, field: string): bigint | null {
  return value === undefined || value === null ? null : integer64Field(value, field);
}

function optionalUnsigned(value: unknown, field: string): bigint | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new Error(`invalid ${field}`);
  return BigInt(value);
}

function optionalNullableUnsigned(value: unknown, field: string): bigint | null {
  return optionalUnsigned(value, field);
}

function optionalJsonText(value: unknown, message: string): string | null {
  if (value === undefined || value === null) return null;
  const text = stringValue(value, 'override').trim();
  if (text !== '') {
    try { unmarshal(text); } catch { throw new Error(message); }
  }
  return text;
}

function safeInteger(value: number): number {
  return Number.isSafeInteger(value) ? value : 0;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
