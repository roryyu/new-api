/**
 * The accounting, subscription and system tables: `model/log.go`,
 * `model/usedata.go`, `model/topup.go`, `model/subscription.go`,
 * `model/casbin_rule.go`, `model/authz_role.go`, `model/perf_metric.go`,
 * `model/system_instance.go` and `model/system_task.go`.
 *
 * Column widths follow the gateway rather than the JSON around it: a Go `int`
 * is 64 bits, so an untagged integer field is `BigInt` here and `type:int` is
 * `Int`. That is what GORM created, and a usage row's quota figure is genuinely
 * outside int32 range — `.agents/rules/billing.md` bounds only the *request*
 * fields at int32, not the ledger.
 *
 * `logs` also exists in the log database, where the ClickHouse form is raw DDL
 * rather than this model; see `../../clickhouse`.
 */

import type { Table } from '../columns';
import { bigId, id, int64, optional, required, string, text, varchar } from '../columns';

/** `model/log.go`: one request or account event, in either database. */
export const logTable: Table = {
  model: 'Log',
  table: 'logs',
  columns: [
    // GORM makes the field named `Id` the primary key without a tag.
    int64('id', { primaryKey: true, autoIncrement: true }),
    int64('user_id'),
    int64('created_at'),
    int64('type'),
    string('content'),
    string('username', { default: { type: 'string', value: '' } }),
    string('token_name', { default: { type: 'string', value: '' } }),
    string('model_name', { default: { type: 'string', value: '' } }),
    int64('quota', { default: { type: 'int', value: 0 } }),
    int64('prompt_tokens', { default: { type: 'int', value: 0 } }),
    int64('completion_tokens', { default: { type: 'int', value: 0 } }),
    int64('use_time', { default: { type: 'int', value: 0 } }),
    required('is_stream', { kind: 'bool' }),
    int64('channel_id'),
    optional('channel_name', { kind: 'string' }, {
      note: 'read-only in Go (`gorm:"->"`): a joined display value, never written',
    }),
    int64('token_id', { default: { type: 'int', value: 0 } }),
    string('group'),
    string('ip', { default: { type: 'string', value: '' } }),
    varchar('request_id', 64, { default: { type: 'string', value: '' } }),
    varchar('upstream_request_id', 128, { default: { type: 'string', value: '' } }),
    string('other'),
  ],
  indexes: [
    { name: 'idx_logs_user_id', columns: ['user_id'] },
    { name: 'idx_created_at_id', columns: ['created_at', 'id'] },
    { name: 'idx_user_id_id', columns: ['user_id', 'id'] },
    { name: 'idx_created_at_type', columns: ['created_at', 'type'] },
    { name: 'index_username_model_name', columns: ['model_name', 'username'] },
    { name: 'idx_logs_username', columns: ['username'] },
    { name: 'idx_logs_token_name', columns: ['token_name'] },
    { name: 'idx_logs_model_name', columns: ['model_name'] },
    { name: 'idx_logs_channel_id', columns: ['channel_id'] },
    { name: 'idx_logs_token_id', columns: ['token_id'] },
    { name: 'idx_logs_group', columns: ['group'] },
    { name: 'idx_logs_ip', columns: ['ip'] },
    { name: 'idx_logs_request_id', columns: ['request_id'] },
    { name: 'idx_logs_upstream_request_id', columns: ['upstream_request_id'] },
  ],
};

/**
 * `model/usedata.go`: the hourly rollup the dashboards read.
 *
 * `idx_qdt_created_at` is tagged only at `priority:2` in Go, so the shared
 * index holds `created_at` alone; reproducing that keeps the two schemas equal.
 */
export const quotaDataTable: Table = {
  model: 'QuotaData',
  table: 'quota_data',
  columns: [
    id(),
    int64('user_id'),
    varchar('username', 64, { default: { type: 'string', value: '' } }),
    varchar('model_name', 64, { default: { type: 'string', value: '' } }),
    int64('created_at'),
    varchar('use_group', 64, { default: { type: 'string', value: '' } }),
    int64('token_id', { default: { type: 'int', value: 0 } }),
    int64('channel_id', { default: { type: 'int', value: 0 } }),
    varchar('node_name', 64, { default: { type: 'string', value: '' } }),
    int64('token_used', { default: { type: 'int', value: 0 } }),
    int64('count', { default: { type: 'int', value: 0 } }),
    int64('quota', { default: { type: 'int', value: 0 } }),
    int64('cache_read_tokens', { default: { type: 'int', value: 0 } }),
    int64('cache_creation_tokens', { default: { type: 'int', value: 0 } }),
  ],
  indexes: [
    { name: 'idx_quota_data_user_id', columns: ['user_id'] },
    { name: 'idx_qdt_model_user_name', columns: ['model_name', 'username'] },
    { name: 'idx_qdt_created_at', columns: ['created_at'] },
    { name: 'idx_quota_data_use_group', columns: ['use_group'] },
    { name: 'idx_quota_data_token_id', columns: ['token_id'] },
    { name: 'idx_quota_data_channel_id', columns: ['channel_id'] },
    { name: 'idx_quota_data_node_name', columns: ['node_name'] },
  ],
};

/** `model/topup.go`: one wallet recharge order and its provider result. */
export const topUpTable: Table = {
  model: 'TopUp',
  table: 'top_ups',
  columns: [
    id(),
    int64('user_id'),
    // Quota units granted, and the money paid in USD.
    int64('amount'),
    required('money', { kind: 'float' }),
    varchar('trade_no', 255),
    varchar('payment_method', 50),
    varchar('payment_provider', 50, { default: { type: 'string', value: '' } }),
    int64('create_time'),
    int64('complete_time'),
    string('status'),
  ],
  indexes: [
    { name: 'uni_top_ups_trade_no', columns: ['trade_no'], unique: true },
    { name: 'idx_top_ups_trade_no', columns: ['trade_no'] },
    { name: 'idx_top_ups_user_id', columns: ['user_id'] },
  ],
};

/** `model/subscription.go`'s `SubscriptionPlan`: a purchasable plan. */
export const subscriptionPlanTable: Table = {
  model: 'SubscriptionPlan',
  table: 'subscription_plans',
  columns: [
    id(),
    required('title', { kind: 'varchar', length: 128 }),
    varchar('subtitle', 255, { default: { type: 'string', value: '' } }),
    required('price_amount', { kind: 'decimal', precision: 10, scale: 6 }),
    required('currency', { kind: 'varchar', length: 8 }, { default: { type: 'string', value: 'USD' } }),
    required('duration_unit', { kind: 'varchar', length: 16 }, { default: { type: 'string', value: 'month' } }),
    required('duration_value', { kind: 'int' }, { default: { type: 'int', value: 1 } }),
    required('custom_seconds', { kind: 'bigint' }, { default: { type: 'int', value: 0 } }),
    // The gateway deliberately keeps this tag: the plan list filters on it and
    // an upgrade path that ignores it would sell a disabled plan.
    required('enabled', { kind: 'bool' }, { default: { type: 'bool', value: true } }),
    int32Default('sort_order'),
    optional('allow_balance_pay', { kind: 'bool' }),
    optional('allow_wallet_overflow', { kind: 'bool' }),
    varchar('stripe_price_id', 128, { default: { type: 'string', value: '' } }),
    varchar('creem_product_id', 128, { default: { type: 'string', value: '' } }),
    varchar('waffo_pancake_product_id', 128, { default: { type: 'string', value: '' } }),
    int32Default('max_purchase_per_user'),
    varchar('upgrade_group', 64, { default: { type: 'string', value: '' } }),
    varchar('downgrade_group', 64, { default: { type: 'string', value: '' } }),
    required('total_amount', { kind: 'bigint' }, { default: { type: 'int', value: 0 } }),
    varchar('quota_reset_period', 16, { default: { type: 'string', value: 'never' } }),
    int64('quota_reset_custom_seconds', { default: { type: 'int', value: 0 } }),
    int64('created_at'),
    int64('updated_at'),
  ],
};

/** `model/subscription.go`'s `SubscriptionOrder`: the payment side of a plan. */
export const subscriptionOrderTable: Table = {
  model: 'SubscriptionOrder',
  table: 'subscription_orders',
  columns: [
    id(),
    int64('user_id'),
    int64('plan_id'),
    required('money', { kind: 'float' }),
    varchar('trade_no', 255),
    varchar('payment_method', 50),
    varchar('payment_provider', 50, { default: { type: 'string', value: '' } }),
    string('status'),
    int64('create_time'),
    int64('complete_time'),
    text('provider_payload'),
  ],
  indexes: [
    { name: 'uni_subscription_orders_trade_no', columns: ['trade_no'], unique: true },
    { name: 'idx_subscription_orders_trade_no', columns: ['trade_no'] },
    { name: 'idx_subscription_orders_user_id', columns: ['user_id'] },
    { name: 'idx_subscription_orders_plan_id', columns: ['plan_id'] },
  ],
};

/** `model/subscription.go`'s `UserSubscription`: what a user holds now. */
export const userSubscriptionTable: Table = {
  model: 'UserSubscription',
  table: 'user_subscriptions',
  columns: [
    id(),
    int64('user_id'),
    int64('plan_id'),
    required('amount_total', { kind: 'bigint' }, { default: { type: 'int', value: 0 } }),
    required('amount_used', { kind: 'bigint' }, { default: { type: 'int', value: 0 } }),
    int64('start_time'),
    int64('end_time'),
    varchar('status', 32),
    varchar('source', 32, { default: { type: 'string', value: 'order' } }),
    int64('last_reset_time', { default: { type: 'int', value: 0 } }),
    int64('next_reset_time', { default: { type: 'int', value: 0 } }),
    varchar('upgrade_group', 64, { default: { type: 'string', value: '' } }),
    varchar('prev_user_group', 64, { default: { type: 'string', value: '' } }),
    varchar('downgrade_group', 64, { default: { type: 'string', value: '' } }),
    required('allow_wallet_overflow', { kind: 'bool' }),
    int64('created_at'),
    int64('updated_at'),
  ],
  indexes: [
    { name: 'idx_user_sub_active', columns: ['user_id', 'status', 'end_time'] },
    { name: 'idx_user_subscriptions_user_id', columns: ['user_id'] },
    { name: 'idx_user_subscriptions_plan_id', columns: ['plan_id'] },
    { name: 'idx_user_subscriptions_end_time', columns: ['end_time'] },
    { name: 'idx_user_subscriptions_status', columns: ['status'] },
    { name: 'idx_user_subscriptions_next_reset_time', columns: ['next_reset_time'] },
  ],
};

/** `model/subscription.go`'s `SubscriptionPreConsumeRecord`: a reservation. */
export const subscriptionPreConsumeRecordTable: Table = {
  model: 'SubscriptionPreConsumeRecord',
  table: 'subscription_pre_consume_records',
  columns: [
    id(),
    varchar('request_id', 64),
    int64('user_id'),
    int64('user_subscription_id'),
    required('pre_consumed', { kind: 'bigint' }, { default: { type: 'int', value: 0 } }),
    varchar('status', 32),
    // Node stores the token side of the reservation in the same row so a new
    // subscription reservation and its token hold commit atomically. Null means
    // a legacy row whose token state cannot be reconstructed safely.
    optional('token_id', { kind: 'int' }),
    optional('token_quota', { kind: 'bigint' }),
    optional('token_unlimited_quota', { kind: 'bool' }),
    int64('created_at'),
    int64('updated_at'),
  ],
  indexes: [
    { name: 'uni_subscription_pre_consume_records_request_id', columns: ['request_id'], unique: true },
    { name: 'idx_subscription_pre_consume_records_user_id', columns: ['user_id'] },
    { name: 'idx_subscription_pre_consume_records_user_subscription_id', columns: ['user_subscription_id'] },
    { name: 'idx_subscription_pre_consume_records_status', columns: ['status'] },
    { name: 'idx_subscription_pre_consume_records_updated_at', columns: ['updated_at'] },
  ],
};

/** `model/casbin_rule.go`: the authorization rows Casbin reads. */
export const casbinRuleTable: Table = {
  model: 'CasbinRule',
  table: 'casbin_rule',
  columns: [
    required('id', { kind: 'bigint' }, { primaryKey: true, autoIncrement: true }),
    varchar('ptype', 100),
    varchar('v0', 100),
    varchar('v1', 100),
    varchar('v2', 100),
    varchar('v3', 100),
    varchar('v4', 100),
    varchar('v5', 100),
  ],
  indexes: [
    { name: 'idx_casbin_rule', columns: ['ptype', 'v0', 'v1', 'v2', 'v3', 'v4', 'v5'] },
    { name: 'idx_casbin_rule_unique', columns: ['ptype', 'v0', 'v1', 'v2', 'v3', 'v4', 'v5'], unique: true },
  ],
};

/** `model/authz_role.go`: a role an administrator can grant. */
export const authzRoleTable: Table = {
  model: 'AuthzRole',
  table: 'authz_roles',
  columns: [
    required('id', { kind: 'bigint' }, { primaryKey: true, autoIncrement: true }),
    required('key', { kind: 'varchar', length: 64 }),
    required('name', { kind: 'varchar', length: 100 }),
    text('description'),
    required('built_in', { kind: 'bool' }),
    required('enabled', { kind: 'bool' }),
    int64('sort'),
    // `autoCreateTime` / `autoUpdateTime` in Go, so the repository sets them.
    int64('created_at'),
    int64('updated_at'),
  ],
  indexes: [{ name: 'uni_authz_roles_key', columns: ['key'], unique: true }],
};

/** `model/perf_metric.go`: per-minute relay latency counters. */
export const perfMetricTable: Table = {
  model: 'PerfMetric',
  table: 'perf_metrics',
  columns: [
    id(),
    varchar('model_name', 128),
    varchar('group', 64),
    int64('bucket_ts'),
    int64('request_count', { default: { type: 'int', value: 0 } }),
    int64('success_count', { default: { type: 'int', value: 0 } }),
    int64('total_latency_ms', { default: { type: 'int', value: 0 } }),
    int64('ttft_sum_ms', { default: { type: 'int', value: 0 } }),
    int64('ttft_count', { default: { type: 'int', value: 0 } }),
    int64('output_tokens', { default: { type: 'int', value: 0 } }),
    int64('generation_ms', { default: { type: 'int', value: 0 } }),
  ],
  indexes: [
    { name: 'idx_perf_model_group_bucket', columns: ['model_name', 'group', 'bucket_ts'], unique: true },
    { name: 'idx_perf_bucket_ts', columns: ['bucket_ts'] },
  ],
};

/** `model/system_instance.go`: a node the cluster page lists. */
export const systemInstanceTable: Table = {
  model: 'SystemInstance',
  table: 'system_instances',
  columns: [
    required('node_name', { kind: 'varchar', length: 128 }, { primaryKey: true }),
    text('info'),
    int64('started_at'),
    int64('last_seen_at'),
    int64('created_at'),
    int64('updated_at'),
  ],
  indexes: [
    { name: 'idx_system_instances_started_at', columns: ['started_at'] },
    { name: 'idx_system_instances_last_seen_at', columns: ['last_seen_at'] },
    { name: 'idx_system_instances_created_at', columns: ['created_at'] },
    { name: 'idx_system_instances_updated_at', columns: ['updated_at'] },
  ],
};

/** `model/system_task.go`'s `SystemTask`: a background job with its history. */
export const systemTaskTable: Table = {
  model: 'SystemTask',
  table: 'system_tasks',
  columns: [
    bigId(),
    varchar('task_id', 64),
    varchar('type', 64),
    varchar('status', 32),
    // A nullable unique column: only a running task carries the key that makes
    // one row per type the database's guarantee rather than a convention.
    optional('active_key', { kind: 'varchar', length: 64 }),
    text('payload'),
    text('state'),
    text('result'),
    text('error'),
    varchar('locked_by', 128),
    int64('created_at'),
    int64('updated_at'),
  ],
  indexes: [
    { name: 'uni_system_tasks_task_id', columns: ['task_id'], unique: true },
    { name: 'uni_system_tasks_active_key', columns: ['active_key'], unique: true },
    { name: 'idx_system_tasks_type_id', columns: ['type', 'id'] },
    { name: 'idx_system_tasks_status', columns: ['status'] },
    { name: 'idx_system_tasks_locked_by', columns: ['locked_by'] },
    { name: 'idx_system_tasks_created_at', columns: ['created_at'] },
    { name: 'idx_system_tasks_updated_at', columns: ['updated_at'] },
  ],
};

/** `model/system_task.go`'s `SystemTaskLock`: the lease a worker holds. */
export const systemTaskLockTable: Table = {
  model: 'SystemTaskLock',
  table: 'system_task_locks',
  columns: [
    required('type', { kind: 'varchar', length: 64 }, { primaryKey: true }),
    varchar('task_id', 64),
    varchar('locked_by', 128),
    int64('locked_until'),
    int64('updated_at'),
  ],
  indexes: [
    { name: 'idx_system_task_locks_task_id', columns: ['task_id'] },
    { name: 'idx_system_task_locks_locked_by', columns: ['locked_by'] },
    { name: 'idx_system_task_locks_locked_until', columns: ['locked_until'] },
    { name: 'idx_system_task_locks_updated_at', columns: ['updated_at'] },
  ],
};

/** The accounting and system tables, in migration order. */
export const billingTables: Table[] = [
  logTable,
  quotaDataTable,
  topUpTable,
  subscriptionOrderTable,
  userSubscriptionTable,
  subscriptionPreConsumeRecordTable,
  subscriptionPlanTable,
  perfMetricTable,
  systemInstanceTable,
  systemTaskTable,
  systemTaskLockTable,
  casbinRuleTable,
  authzRoleTable,
];

/** A field whose Go tag is `type:int` with `default:0`. */
function int32Default(name: string) {
  return required(name, { kind: 'int' }, { default: { type: 'int', value: 0 } });
}
