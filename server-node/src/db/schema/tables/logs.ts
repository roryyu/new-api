/**
 * The tables that live in the separately configured log database:
 * `model/audit_log.go` and the log-database form of `model/log.go`.
 *
 * `LOG_DB` may be the same engine as the primary database or ClickHouse, so
 * these definitions are emitted as a second datasource rather than merged into
 * the main one. When ClickHouse is selected the gateway creates these tables
 * with raw DDL, and that DDL — not Prisma — is the schema; see `../../clickhouse`.
 */

import type { Table } from '../columns';
import { int64, optional, required, text, varchar } from '../columns';

/**
 * `model/audit_log.go`: authentication and sensitive-operation audit.
 *
 * The gateway writes safe request metadata only — no raw URL, query string,
 * credential or body reaches this table, and `token_ref` is a SHA-256
 * fingerprint of a personal access token rather than the bearer value. The port
 * keeps that property: nothing here may hold a secret.
 */
export const auditLogTable: Table = {
  model: 'AuditLog',
  table: 'audit_logs',
  database: 'log',
  columns: [
    int64('id', { primaryKey: true, autoIncrement: true }),
    varchar('event_id', 64),
    int64('user_id'),
    varchar('username', 64),
    // Immutable role of the actor when the event began, not the log owner.
    int64('actor_role'),
    int64('created_at'),
    varchar('category', 24),
    varchar('action', 128),
    varchar('token_ref', 64),
    varchar('auth_method', 24),
    varchar('ip', 64),
    varchar('user_agent', 512),
    varchar('method', 16),
    varchar('route', 255),
    int64('status'),
    required('success', { kind: 'bool' }),
    varchar('request_id', 64),
    text('content'),
    // `AuditOther.Value` always marshals, so the column is never NULL; the
    // per-viewer projection happens on the way out in `GetAuditLogs`.
    required('other', { kind: 'json' }),
  ],
  indexes: [
    { name: 'uni_audit_logs_event_id', columns: ['event_id'], unique: true },
    { name: 'idx_audit_time_event', columns: ['created_at', 'event_id'] },
    { name: 'idx_audit_user_time', columns: ['user_id', 'created_at'] },
    { name: 'idx_audit_token_time', columns: ['token_ref', 'created_at'] },
    { name: 'idx_audit_logs_created_at', columns: ['created_at'] },
    { name: 'idx_audit_logs_username', columns: ['username'] },
    { name: 'idx_audit_logs_category', columns: ['category'] },
    { name: 'idx_audit_logs_request_id', columns: ['request_id'] },
  ],
};
