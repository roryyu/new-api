/**
 * Port of the ClickHouse half of `model/main.go` and `model/audit_log.go`.
 *
 * ClickHouse is a log destination, not the gateway's transactional store: the
 * two tables it holds are append-only, ordered for the dashboards' time range
 * scans, and partitioned by month so a TTL drop is a partition drop. That is why
 * this module emits DDL text instead of a Prisma schema — Prisma models a
 * relational store, and the shape it would produce is not the shape the gateway
 * created. `createTableSql` is therefore the compatibility surface: a cluster
 * upgraded from the Go gateway to this one must keep the same table, partitions
 * and ordering, or the historical rows stop being queryable.
 *
 * The TTL handling is the subtle part and is reproduced exactly: a positive
 * `LOG_SQL_CLICKHOUSE_TTL_DAYS` modifies the TTL, zero or less removes it, and
 * removing it only when one exists keeps restarts from issuing DDL that changes
 * nothing.
 */

import type { ClickHouseClient } from '@clickhouse/client';

/** `LOG_SQL_CLICKHOUSE_TTL_DAYS`, where a negative value means "no expiry". */
export function clickHouseLogTtlDays(rawValue: string | undefined): number {
  const parsed = Number.parseInt(rawValue ?? '', 10);
  if (!Number.isFinite(parsed)) return 0;
  return parsed < 0 ? 0 : parsed;
}

/** The TTL expression, or `''` when the rows never expire. */
export function clickHouseLogTtlExpression(ttlDays: number): string {
  if (ttlDays <= 0) return '';
  return `toDateTime(created_at) + INTERVAL ${ttlDays} DAY DELETE`;
}

function clickHouseLogTtlClause(ttlDays: number): string {
  const expression = clickHouseLogTtlExpression(ttlDays);
  return expression === '' ? '' : `\nTTL ${expression}`;
}

/** `model/main.go:445` — the usage-log table, in the gateway's own column order. */
export function clickHouseLogCreateTableSql(ttlDays: number): string {
  return `
CREATE TABLE IF NOT EXISTS logs (
	id Int64 DEFAULT 0,
	user_id Int32 DEFAULT 0,
	created_at Int64 DEFAULT 0,
	type Int32 DEFAULT 0,
	content String DEFAULT '',
	username String DEFAULT '',
	token_name String DEFAULT '',
	model_name String DEFAULT '',
	quota Int32 DEFAULT 0,
	prompt_tokens Int32 DEFAULT 0,
	completion_tokens Int32 DEFAULT 0,
	use_time Int32 DEFAULT 0,
	is_stream UInt8 DEFAULT 0,
	channel_id Int32 DEFAULT 0,
	token_id Int32 DEFAULT 0,
	\`group\` String DEFAULT '',
	ip String DEFAULT '',
	request_id String DEFAULT '',
	upstream_request_id String DEFAULT '',
	other String DEFAULT ''
)
ENGINE = MergeTree()
PARTITION BY toYYYYMM(toDateTime(created_at))
ORDER BY (created_at, request_id)${clickHouseLogTtlClause(ttlDays)}`;
}

/**
 * `model/audit_log.go:255` — the audit table.
 *
 * Deliberately without a TTL: an audit trail is retained independently of the
 * usage logs it sits next to, and the gateway says so in the same comment that
 * explains why there is no cleanup integration here.
 */
export function clickHouseAuditCreateTableSql(): string {
  return `CREATE TABLE IF NOT EXISTS audit_logs (
	id Int64 DEFAULT 0, event_id String, user_id Int64, username String, actor_role Int32,
	created_at Int64, category String, action String, token_ref String,
	auth_method String, ip String, user_agent String, method String, route String,
	status Int32, success UInt8, request_id String, content String, other JSON
) ENGINE = MergeTree()
PARTITION BY toYYYYMM(toDateTime(created_at))
ORDER BY (created_at, event_id)`;
}

/** Whether a `SHOW CREATE TABLE` result carries a TTL clause. */
export function clickHouseCreateTableHasTtl(createTableSql: string): boolean {
  const upper = createTableSql.toUpperCase();
  return upper.includes('\nTTL ') || upper.includes(' TTL ');
}

/**
 * The DSN as `@clickhouse/client` must be given it.
 *
 * clickhouse-go accepts `clickhouse://` and `tcp://`, which are its native TCP
 * protocol on port 9000, while the JavaScript client speaks HTTP on 8123. A
 * scheme rewrite would post HTTP at a TCP port and fail as a server error far
 * from its cause, so the native schemes are refused here with what to configure
 * instead. This is a real constraint on an existing deployment: `LOG_SQL_DSN` has
 * to name the HTTP endpoint for this port of the gateway.
 */
export function clickHouseClientUrl(dsn: string): string {
  if (dsn.startsWith('http://') || dsn.startsWith('https://')) return dsn;
  throw new Error(
    `LOG_SQL_DSN "${dsn}" uses the ClickHouse native protocol; this gateway connects over HTTP, so set it to the http(s):// endpoint (8123 for http, 8443 for https)`,
  );
}

async function execute(client: ClickHouseClient, query: string): Promise<void> {
  await client.command({ query });
}

async function showCreateTable(client: ClickHouseClient, table: string): Promise<string> {
  const result = await client.query({ query: `SHOW CREATE TABLE ${table}`, format: 'JSONEachRow' });
  const [first] = await result.json<Record<string, string>>();
  return Object.values(first ?? {})[0] ?? '';
}

/**
 * `model/main.go:414` `migrateClickHouseLogDB` plus the audit table, in the
 * gateway's order: audit first, then the usage log and its TTL.
 */
export async function migrateClickHouseLogDatabase(client: ClickHouseClient, ttlDays: number): Promise<void> {
  await execute(client, clickHouseAuditCreateTableSql());
  await execute(client, clickHouseLogCreateTableSql(ttlDays));
  const expression = clickHouseLogTtlExpression(ttlDays);
  if (expression !== '') {
    await execute(client, `ALTER TABLE logs MODIFY TTL ${expression}`);
    return;
  }
  const createSql = await showCreateTable(client, 'logs');
  if (!clickHouseCreateTableHasTtl(createSql)) return;
  await execute(client, 'ALTER TABLE logs REMOVE TTL');
}
