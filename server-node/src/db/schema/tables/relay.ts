/**
 * The relay-side tables: `model/channel.go`, `model/token.go`,
 * `model/ability.go`, `model/model_meta.go`, `model/vendor_meta.go`,
 * `model/prefill_group.go`, `model/midjourney.go`, `model/task.go` and
 * `model/task_plugin.go`.
 *
 * The JSON columns are the gateway's own marshaled values (`ChannelInfo`,
 * `Properties`, `TaskPrivateData`, `dto.ChannelOtherSettings` inside
 * `settings`), which `model/*.go` reads back through `Scan`/`Value`. Prisma
 * hands a `Json` column over as a parsed value, so the repository layer keeps
 * Go's normalization: a NULL column becomes the zero struct rather than an
 * error, and a zero struct is written as NULL.
 */

import type { Table } from '../columns';
import { bigId, deletedAt, id, int32, int64, optional, required, string, text, varchar } from '../columns';

/** `model/channel.go`: an upstream provider the gateway can route to. */
export const channelTable: Table = {
  model: 'Channel',
  table: 'channels',
  columns: [
    id(),
    int32('type', { default: { type: 'int', value: 0 } }),
    required('key', { kind: 'string' }),
    optional('openai_organization', { kind: 'string' }),
    optional('test_model', { kind: 'string' }),
    int32('status', { default: { type: 'int', value: 1 } }),
    string('name'),
    optional('weight', { kind: 'bigint' }, { default: { type: 'int', value: 0 } }),
    int64('created_time'),
    int64('test_time'),
    int32('response_time'),
    optional('base_url', { kind: 'string' }, { default: { type: 'string', value: '' } }),
    string('other'),
    required('balance', { kind: 'float' }),
    int64('balance_updated_time'),
    string('models'),
    varchar('group', 64, { default: { type: 'string', value: 'default' } }),
    int64('used_quota', { default: { type: 'int', value: 0 } }),
    optional('model_mapping', { kind: 'text' }),
    optional('status_code_mapping', { kind: 'varchar', length: 1024 }, { default: { type: 'string', value: '' } }),
    optional('priority', { kind: 'bigint' }, { default: { type: 'int', value: 0 } }),
    optional('auto_ban', { kind: 'int' }, { default: { type: 'int', value: 1 } }),
    string('other_info'),
    optional('tag', { kind: 'string' }),
    optional('setting', { kind: 'text' }),
    optional('param_override', { kind: 'text' }),
    optional('header_override', { kind: 'text' }),
    optional('remark', { kind: 'varchar', length: 255 }),
    // `ChannelInfo.Value` always marshals, so this column is never NULL.
    required('channel_info', { kind: 'json' }),
    string('settings'),
  ],
  indexes: [
    { name: 'idx_channels_name', columns: ['name'] },
    { name: 'idx_channels_group', columns: ['group'] },
    { name: 'idx_channels_tag', columns: ['tag'] },
    { name: 'idx_channels_status', columns: ['status'] },
    { name: 'idx_channels_type', columns: ['type'] },
  ],
};

/** `model/token.go`: a client-facing API key. */
export const tokenTable: Table = {
  model: 'Token',
  table: 'tokens',
  columns: [
    id(),
    int32('user_id'),
    varchar('key', 128),
    int32('status', { default: { type: 'int', value: 1 } }),
    string('name'),
    int64('created_time'),
    int64('accessed_time'),
    int64('expired_time', { default: { type: 'int', value: -1 } }),
    int64('remain_quota', { default: { type: 'int', value: 0 } }),
    required('unlimited_quota', { kind: 'bool' }),
    required('model_limits_enabled', { kind: 'bool' }),
    text('model_limits'),
    optional('allow_ips', { kind: 'string' }, { default: { type: 'string', value: '' } }),
    int64('used_quota', { default: { type: 'int', value: 0 } }),
    string('group'),
    required('cross_group_retry', { kind: 'bool' }),
    text('auto_groups'),
    deletedAt(),
    required('allow_user_quota_query', { kind: 'bool' }),
  ],
  indexes: [
    { name: 'idx_tokens_key', columns: ['key'], unique: true },
    { name: 'idx_tokens_user_id', columns: ['user_id'] },
    { name: 'idx_tokens_name', columns: ['name'] },
    { name: 'idx_tokens_deleted_at', columns: ['deleted_at'] },
  ],
};

/**
 * `model/ability.go`: the routing table a request is matched against, keyed by
 * group, model and channel.
 */
export const abilityTable: Table = {
  model: 'Ability',
  table: 'abilities',
  columns: [
    required('group', { kind: 'varchar', length: 64 }, { primaryKey: true }),
    required('model', { kind: 'varchar', length: 255 }, { primaryKey: true }),
    required('channel_id', { kind: 'int' }, { primaryKey: true }),
    required('enabled', { kind: 'bool' }),
    optional('priority', { kind: 'bigint' }, { default: { type: 'int', value: 0 } }),
    required('weight', { kind: 'bigint' }, { default: { type: 'int', value: 0 } }),
    optional('tag', { kind: 'string' }),
  ],
  indexes: [
    { name: 'idx_abilities_channel_id', columns: ['channel_id'] },
    { name: 'idx_abilities_priority', columns: ['priority'] },
    { name: 'idx_abilities_weight', columns: ['weight'] },
    { name: 'idx_abilities_tag', columns: ['tag'] },
    { name: 'idx_abilities_group_model', columns: ['group', 'model'] },
  ],
};

/** `model/model_meta.go`: a model the console knows about. */
export const modelTable: Table = {
  model: 'Model',
  table: 'models',
  columns: [
    id(),
    required('model_name', { kind: 'varchar', length: 128 }),
    text('description'),
    varchar('icon', 128),
    varchar('tags', 255),
    int32('vendor_id'),
    text('endpoints'),
    int32('status', { default: { type: 'int', value: 1 } }),
    int32('sync_official', { default: { type: 'int', value: 1 } }),
    int64('created_time'),
    int64('updated_time'),
    deletedAt(),
    int32('name_rule', { default: { type: 'int', value: 0 } }),
  ],
  indexes: [
    { name: 'uk_model_name_delete_at', columns: ['model_name', 'deleted_at'], unique: true },
    { name: 'idx_models_vendor_id', columns: ['vendor_id'] },
    { name: 'idx_models_deleted_at', columns: ['deleted_at'] },
  ],
};

/** `model/vendor_meta.go`: the publisher behind a set of models. */
export const vendorTable: Table = {
  model: 'Vendor',
  table: 'vendors',
  columns: [
    id(),
    required('name', { kind: 'varchar', length: 128 }),
    text('description'),
    varchar('icon', 128),
    int32('status', { default: { type: 'int', value: 1 } }),
    int64('created_time'),
    int64('updated_time'),
    deletedAt(),
  ],
  indexes: [
    { name: 'uk_vendor_name_delete_at', columns: ['name', 'deleted_at'], unique: true },
    { name: 'idx_vendors_deleted_at', columns: ['deleted_at'] },
  ],
};

/** `model/prefill_group.go`: a reusable chat prompt preset. */
export const prefillGroupTable: Table = {
  model: 'PrefillGroup',
  table: 'prefill_groups',
  columns: [
    id(),
    required('name', { kind: 'varchar', length: 64 }),
    required('type', { kind: 'varchar', length: 32 }),
    optional('items', { kind: 'json' }),
    varchar('description', 255),
    int64('created_time'),
    int64('updated_time'),
    deletedAt(),
  ],
  indexes: [
    // GORM's `uniqueIndex:uk_prefill_name,where:deleted_at IS NULL`: Prisma has
    // no predicate for an index, so this is created as raw SQL by the migration
    // step and only where the engine has partial indexes.
    { name: 'uk_prefill_name', columns: ['name'], unique: true, whereDeletedAtIsNull: true },
    { name: 'idx_prefill_groups_type', columns: ['type'] },
    { name: 'idx_prefill_groups_deleted_at', columns: ['deleted_at'] },
  ],
};

/** `model/midjourney.go`: an Imagi/Midjourney relay request and its result. */
export const midjourneyTable: Table = {
  model: 'Midjourney',
  table: 'midjourneys',
  columns: [
    id(),
    int32('code'),
    int32('user_id'),
    varchar('action', 40),
    string('mj_id'),
    string('prompt'),
    string('prompt_en'),
    string('description'),
    string('state'),
    int64('submit_time'),
    int64('start_time'),
    int64('finish_time'),
    string('image_url'),
    string('video_url'),
    string('video_urls'),
    varchar('status', 20),
    varchar('progress', 30),
    string('fail_reason'),
    int32('channel_id'),
    int32('quota'),
    string('buttons'),
    string('properties'),
    int32('token_id', { default: { type: 'int', value: 0 } }),
    int32('billing_channel_id', { default: { type: 'int', value: 0 } }),
  ],
  indexes: [
    { name: 'idx_midjourneys_user_id', columns: ['user_id'] },
    { name: 'idx_midjourneys_action', columns: ['action'] },
    { name: 'idx_midjourneys_mj_id', columns: ['mj_id'] },
    { name: 'idx_midjourneys_submit_time', columns: ['submit_time'] },
    { name: 'idx_midjourneys_start_time', columns: ['start_time'] },
    { name: 'idx_midjourneys_finish_time', columns: ['finish_time'] },
    { name: 'idx_midjourneys_status', columns: ['status'] },
    { name: 'idx_midjourneys_progress', columns: ['progress'] },
  ],
};

/** `model/task.go`: an asynchronous generation task and its billing state. */
export const taskTable: Table = {
  model: 'Task',
  table: 'tasks',
  columns: [
    bigId(),
    int64('created_at'),
    int64('updated_at'),
    // varchar(191) is the longest indexable utf8mb4 column on MySQL 5.7, which
    // is why the Go model pins it.
    varchar('task_id', 191),
    varchar('platform', 30),
    int32('user_id'),
    varchar('group', 50),
    int32('channel_id'),
    int32('quota'),
    varchar('action', 40),
    varchar('status', 20),
    string('fail_reason'),
    int64('submit_time'),
    int64('start_time'),
    int64('finish_time'),
    varchar('progress', 20),
    optional('properties', { kind: 'json' }),
    optional('private_data', { kind: 'json' }),
    optional('data', { kind: 'json' }),
  ],
  indexes: [
    { name: 'idx_tasks_task_id', columns: ['task_id'] },
    { name: 'idx_tasks_platform', columns: ['platform'] },
    { name: 'idx_tasks_user_id', columns: ['user_id'] },
    { name: 'idx_tasks_channel_id', columns: ['channel_id'] },
    { name: 'idx_tasks_action', columns: ['action'] },
    { name: 'idx_tasks_status', columns: ['status'] },
    { name: 'idx_tasks_submit_time', columns: ['submit_time'] },
    { name: 'idx_tasks_start_time', columns: ['start_time'] },
    { name: 'idx_tasks_finish_time', columns: ['finish_time'] },
    { name: 'idx_tasks_progress', columns: ['progress'] },
    { name: 'idx_tasks_created_at', columns: ['created_at'] },
  ],
};

/** `model/task_plugin.go`: a JavaScript task plugin build and its versions. */
export const taskPluginTable: Table = {
  model: 'TaskPlugin',
  table: 'task_plugins',
  columns: [
    bigId(),
    required('key', { kind: 'varchar', length: 128 }),
    required('api_version', { kind: 'int' }),
    required('version', { kind: 'varchar', length: 64 }),
    required('source', { kind: 'longtext' }),
    required('source_hash', { kind: 'varchar', length: 64 }),
    required('icon', { kind: 'longtext' }),
    required('enabled', { kind: 'bool' }),
    required('active', { kind: 'bool' }),
    required('created_at', { kind: 'bigint' }),
    text('remark'),
  ],
  indexes: [
    { name: 'uk_task_plugin_key_version', columns: ['key', 'version'], unique: true },
    { name: 'idx_task_plugins_active', columns: ['active'] },
  ],
};

/** The relay tables in the order `model/main.go` migrates them. */
export const relayTables: Table[] = [
  channelTable,
  tokenTable,
  abilityTable,
  midjourneyTable,
  taskTable,
  taskPluginTable,
  modelTable,
  vendorTable,
  prefillGroupTable,
];
