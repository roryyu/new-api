import { Injectable } from '@nestjs/common';
import type { Request, Response } from 'express';

import { CONTEXT_KEY_AUDIT_LOGGED, CONTEXT_KEY_USER_NAME } from '../constant/context';
import { ROLE_ADMIN_USER, ROLE_COMMON_USER, ROLE_ROOT_USER } from '../common/constants';
import { marshal, unmarshal } from '../common/json';
import { logText } from '../common/log-text';
import { newRequestId, REQUEST_ID_KEY } from '../common/request-id';
import { sysError } from '../common/sys-log';
import { DatabaseService } from '../db/database';
import type { DatabaseEngine } from '../db/dsn';
import { quoteIdentifier } from '../model/sql-lock';
import type { AccessTokenLookup } from './access-token';
import type { Prisma as LogPrisma } from '../../generated/log/sqlite';

interface AuditLogRow {
  event_id: string;
  user_id: bigint;
  username: string;
  actor_role: bigint;
  created_at: bigint;
  category: string;
  action: string;
  token_ref: string;
  auth_method: string;
  ip: string;
  user_agent: string;
  method: string;
  route: string;
  status: bigint;
  success: boolean;
  request_id: string;
  content: string;
  other: LogPrisma.InputJsonValue;
}

/**
 * `model/audit_other.go:39` `AuditFields` — action parameters are arbitrary
 * decoded JSON, so a value Prisma's JSON input type cannot carry still has to be
 * written rather than dropped: losing the parameter of a security audit event is
 * an auditing gap, not a formatting choice.
 */
function jsonInputValue(value: unknown): LogPrisma.InputJsonValue | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'bigint') return Number(value);
  if (typeof value === 'function' || typeof value === 'symbol') return String(value);
  if (Array.isArray(value)) return value.map((item) => jsonInputValue(item));
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'object') {
    const result: Record<string, LogPrisma.InputJsonValue | null> = {};
    for (const [key, item] of Object.entries(value)) {
      result[key] = jsonInputValue(item);
    }
    return result;
  }
  return value;
}

/** `model/audit_log.go:53` `AuditLogFilter` — the `/api/audit` query set. */
export interface AuditLogFilter {
  selfView: boolean;
  userId: number;
  username: string;
  category: string;
  tokenRef: string;
  excludeTokenRef: string;
  requestId: string;
  startTimestamp: number;
  endTimestamp: number;
  success: boolean | null;
}

/** `model/audit_log.go:30` `AuditLog` — one audit row as the console sees it. */
export interface AuditLogView {
  id: number;
  event_id: string;
  user_id: number;
  username: string;
  actor_role: number;
  created_at: number;
  category: string;
  action: string;
  token_ref: string;
  auth_method: string;
  ip: string;
  user_agent: string;
  method: string;
  route: string;
  status: number;
  success: boolean;
  request_id: string;
  content: string;
  other: Record<string, unknown>;
}

/** `model/audit_log.go:12` — the four categories the console may filter by. */
export const AUDIT_CATEGORY_LOGIN = 'login';
export const AUDIT_CATEGORY_SECURITY = 'security';
export const AUDIT_CATEGORY_OPERATION = 'operation';
export const AUDIT_CATEGORY_ACCESS_TOKEN = 'access_token';

/** `model/audit_log.go:265` `ValidAuditCategory`. */
export function validAuditCategory(category: string): boolean {
  return (
    category === '' ||
    category === AUDIT_CATEGORY_LOGIN ||
    category === AUDIT_CATEGORY_SECURITY ||
    category === AUDIT_CATEGORY_OPERATION ||
    category === AUDIT_CATEGORY_ACCESS_TOKEN
  );
}

/** `model/audit_log.go:271` `ValidTokenFingerprint` — a SHA-256 hex ref. */
export function validTokenFingerprint(value: string): boolean {
  if (value === '') return true;
  return value.length === 64 && /^[0-9a-f]+$/.test(value);
}

/**
 * `model/audit_log.go:28` — the `AuditOther` keys each audience may read. A
 * row's privileged blocks are dropped per viewer, never per row owner, so an
 * administrator sees the operator of a change but not root-only internals.
 */
const AUDIT_ROOT_INFO = 'root_info';
const AUDIT_ADMIN_INFO = 'admin_info';
const AUDIT_AUDIT_INFO = 'audit_info';

/**
 * `model/audit_log.go:186` — the visibility projection of one row's `other`
 * document. Go nils struct fields; this deletes the equivalent JSON keys, so a
 * document that never carried them is returned unchanged.
 */
function projectAuditOther(other: Record<string, unknown>, visibility: 'user' | 'admin' | 'root'): Record<string, unknown> {
  if (visibility === 'root') return other;
  const result = { ...other };
  delete result[AUDIT_ROOT_INFO];
  if (visibility === 'user') {
    delete result[AUDIT_ADMIN_INFO];
    delete result[AUDIT_AUDIT_INFO];
  }
  return result;
}

function auditVisibility(selfView: boolean, viewerRole: number): 'user' | 'admin' | 'root' {
  if (selfView) return 'user';
  if (viewerRole >= ROLE_ROOT_USER) return 'root';
  if (viewerRole >= ROLE_ADMIN_USER) return 'admin';
  return 'user';
}

/**
 * `controller/audit.go:20` `auditContentTemplates` — the language-neutral English
 * baseline rendered into a row's `content` for exports and other non-localized
 * consumers. A `${name}` placeholder is filled from that action's params, so each
 * instrumentation site passes its params once instead of also writing the sentence.
 */
const AUDIT_CONTENT_TEMPLATES: Record<string, string> = {
  'user.create': 'Created user ${username} (role ${role})',
  'user.update': 'Updated user ${username} (ID: ${id})',
  'user.delete': 'Deleted user ${username} (ID: ${id})',
  'user.account_delete': 'Account deletion',
  'user.manage': 'Performed ${action} on user ${username} (ID: ${id})',
  'user.quota_add': 'Increased user quota by ${quota}',
  'user.quota_subtract': 'Decreased user quota by ${quota}',
  'user.quota_override': 'Overrode user quota from ${from} to ${to}',
  'user.binding_clear': 'Cleared ${bindingType} binding for user ${username}',
  'user.2fa_disable': 'Force-disabled two-factor authentication for the user',
  'user.passkey_register': 'Registered a passkey',
  'access_token.generate': 'Generated an access token',
  'access_token.revoke': 'Revoked an access token',
  'access_token.rename': 'Renamed an access token',
  'access_token.update': 'Changed access token permissions',
  'user.2fa_setup': 'Started two-factor authentication setup',
  'user.2fa_enable': 'Enabled two-factor authentication',
  'user.2fa_disable_self': 'Disabled two-factor authentication',
  'user.2fa_backup_codes': 'Regenerated two-factor backup codes',
  'user.security_verify': 'Completed security verification',
  'user.password_change': 'Account password change',
  'user.binding_start': 'Account binding request',
  'user.binding_bind': 'Account binding',
  'user.binding_unbind': 'Account unlinking',
  'user.email_binding_resend': 'Email confirmation code resend',
  'user.passkey_delete': 'Deleted a passkey',
  'user.reset_passkey': 'Reset the user passkey',
  'option.update': 'Updated system setting ${key}',
  'option.passkey_domains': 'Updated Passkey domains: removed ${domains}; affected ${known}; unknown ${unknown}',
  'option.passkey_domains_confirmed': 'Confirmed removal of Passkey domains: ${domains}; affected ${known}; unknown ${unknown}',
  'option.passkey_domains_blocked': 'Passkey domain change blocked: ${domains}; affected ${known}; unknown ${unknown}',
  'option.passkey_domains_failed': 'Passkey domain update failed',
  'channel.create': 'Created channel ${name} (type ${type}, count ${count})',
  'channel.update': 'Updated channel ${name} (ID: ${id})',
  'channel.delete': 'Deleted channel ${name} (ID: ${id})',
  'channel.delete_batch': 'Batch deleted ${count} channels',
  'channel.delete_disabled': 'Deleted all disabled channels (${count})',
  'channel.key_view': 'Viewed channel key ${name} (ID: ${id})',
  'channel.tag_disable': 'Disabled channels with tag ${tag}',
  'channel.tag_enable': 'Enabled channels with tag ${tag}',
  'channel.tag_edit': 'Edited channels with tag ${tag}',
  'channel.tag_batch_set': 'Batch set tag for ${count} channels',
  'channel.copy': 'Copied channel (source ID: ${sourceId}) to ${name} (new ID: ${id})',
  'channel.multi_key_manage': 'Multi-key management ${action} on channel (ID: ${id})',
  'channel.upstream_apply': 'Applied upstream model changes to channel (ID: ${id})',
  'channel.upstream_apply_all': 'Applied upstream model changes to ${count} channels',
  'redemption.create': 'Created ${count} redemption codes named ${name} (${quota} each)',
  'redemption.delete_batch': 'Batch deleted ${count} redemption codes',
  'subscription.plan_reset': 'Reset active subscriptions for plan ${plan_id}',
  'subscription.user_plan_reset': 'Reset active plan ${plan_id} subscriptions for user ${target_user_id}',
  'subscription.user_quota_reset': 'Administrator reset the quota of subscription plan ${plan_title} (ID: ${plan_id})',
};

/**
 * `controller/audit.go:106` `auditContentEN` — render the template for `action`;
 * an unregistered action renders as itself. A placeholder with no matching param
 * expands to the empty string, exactly like Go's `os.Expand`.
 */
export function auditContentEN(action: string, params: Record<string, unknown>): string {
  const template = AUDIT_CONTENT_TEMPLATES[action];
  if (template === undefined) return action;
  return template.replace(/\$\{(\w+)}/g, (_match, key: string) =>
    params[key] === undefined || params[key] === null ? '' : String(params[key]),
  );
}

/**
 * `controller/audit.go:138` `markAuditLogged` — the handler recorded a precise
 * audit row, so the admin fallback in `createAdminAuditMiddleware` must skip this request.
 */
export function markAuditLogged(res: Response): void {
  res.locals[CONTEXT_KEY_AUDIT_LOGGED] = true;
}

/**
 * `middleware/audit.go:190` `auditResponseSuccess` — the HTTP status decides first,
 * then a JSON envelope's `success` field; an unparseable body falls back to the status.
 */
export function auditResponseSuccess(status: number, body: Buffer): boolean {
  if (status >= 400) return false;
  const trimmed = body.toString('utf8').trim();
  if (!trimmed.startsWith('{')) return true;
  try {
    const parsed = unmarshal(trimmed);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const success = (parsed as Record<string, unknown>)['success'];
      if (typeof success === 'boolean') return success;
    }
  } catch {
    // A truncated or non-JSON body is judged by status alone, as Go does.
  }
  return true;
}

/** `model/audit_log.go:30` — the columns a row is read with, in struct order. */
const AUDIT_LOG_COLUMNS = [
  'id',
  'event_id',
  'user_id',
  'username',
  'actor_role',
  'created_at',
  'category',
  'action',
  'token_ref',
  'auth_method',
  'ip',
  'user_agent',
  'method',
  'route',
  'status',
  'success',
  'request_id',
  'content',
  'other',
];

/** A stored row, from either engine, as the console's `AuditLog` JSON. */
function projectAuditRow(row: Record<string, unknown>, visibility: 'user' | 'admin' | 'root'): AuditLogView {
  const stored = row['other'];
  let document: Record<string, unknown> = {};
  if (typeof stored === 'string' && stored !== '') {
    try {
      const parsed: unknown = unmarshal(stored);
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) document = parsed as Record<string, unknown>;
    } catch {
      // A corrupt document reads as no metadata rather than failing the feed.
      document = {};
    }
  } else if (stored !== null && typeof stored === 'object' && !Array.isArray(stored)) {
    document = stored as Record<string, unknown>;
  }
  return {
    id: Number(row['id']) || 0,
    event_id: String(row['event_id'] ?? ''),
    user_id: Number(row['user_id']) || 0,
    username: String(row['username'] ?? ''),
    actor_role: Number(row['actor_role']) || 0,
    created_at: Number(row['created_at']) || 0,
    category: String(row['category'] ?? ''),
    action: String(row['action'] ?? ''),
    token_ref: String(row['token_ref'] ?? ''),
    auth_method: String(row['auth_method'] ?? ''),
    ip: String(row['ip'] ?? ''),
    user_agent: String(row['user_agent'] ?? ''),
    method: String(row['method'] ?? ''),
    route: String(row['route'] ?? ''),
    status: Number(row['status']) || 0,
    success: row['success'] === true || Number(row['success']) === 1,
    request_id: String(row['request_id'] ?? ''),
    content: String(row['content'] ?? ''),
    other: projectAuditOther(document, visibility),
  };
}

@Injectable()
export class AuditLogService {
  constructor(private readonly database: DatabaseService) {}

  /**
   * `controller/audit.go:164` `recordUserSecurityAudit` — a security event owned
   * by the acting user, so no `admin_info` block is written and the row stays in
   * the `security` category.
   */
  async recordUserSecurityAudit(
    req: Request,
    res: Response,
    userId: number,
    action: string,
    params: Record<string, unknown>,
  ): Promise<void> {
    const requestId = res.locals[REQUEST_ID_KEY];
    const safeRequestId = typeof requestId === 'string' && requestId !== '' ? requestId : newRequestId();
    const username = res.locals[CONTEXT_KEY_USER_NAME];
    const role = res.locals['role'];
    const route = `${req.baseUrl}${req.route?.path ?? ''}`;
    const recordParams: Record<string, unknown> = { ...params };
    const errorCode = res.locals['security_error_code'];
    if (typeof errorCode === 'string' && errorCode !== '') recordParams['code'] = errorCode;
    if (res.locals['use_access_token'] === true) recordParams['token_ref'] = res.locals['access_token_ref'] ?? '';
    // Go attaches an `audit_info` block only when the instrumentation declared an
    // outcome; otherwise the row keeps the record-audit default of 200/true.
    const declaresOutcome = typeof recordParams['success'] === 'boolean';
    const status = declaresOutcome ? res.statusCode : 200;
    const success = declaresOutcome ? Boolean(recordParams['success']) : true;
    const row: AuditLogRow = {
      event_id: newRequestId(),
      user_id: BigInt(userId),
      username: typeof username === 'string' ? username : '',
      actor_role: BigInt(typeof role === 'number' ? role : 0),
      created_at: BigInt(Math.floor(Date.now() / 1000)),
      category: 'security',
      action,
      token_ref: '',
      auth_method: res.locals['use_access_token'] === true ? 'access_token' : 'session',
      ip: req.ip ?? req.socket.remoteAddress ?? '',
      user_agent: Array.from(req.get('user-agent') ?? '').slice(0, 512).join(''),
      method: req.method,
      route,
      status: BigInt(status),
      success,
      request_id: safeRequestId,
      content: auditContentEN(action, recordParams),
      other: {
        op: { action, params: jsonInputValue(recordParams) },
        ...(declaresOutcome
          ? { audit_info: { method: req.method, route, path: route, status, success } }
          : {}),
      },
    };
    await this.write(row, safeRequestId);
  }

  async recordManageAudit(
    req: Request,
    res: Response,
    userId: number,
    targetUserId: number,
    action: string,
    params: Record<string, unknown>,
  ): Promise<void> {
    const requestId = res.locals[REQUEST_ID_KEY];
    const safeRequestId = typeof requestId === 'string' && requestId !== '' ? requestId : newRequestId();
    const username = res.locals[CONTEXT_KEY_USER_NAME];
    const role = res.locals['role'];
    const operatorRole = typeof role === 'number' ? role : 0;
    const route = `${req.baseUrl}${req.route?.path ?? ''}`;
    // `controller/audit.go:150` `recordManageAuditFor`: the target is part of the
    // structured params before the English baseline is rendered.
    const recordParams: Record<string, unknown> =
      targetUserId > 0 && targetUserId !== userId && !('target_user_id' in params)
        ? { ...params, target_user_id: targetUserId }
        : params;
    const authMethod = res.locals['use_access_token'] === true ? 'access_token' : 'session';
    const row: AuditLogRow = {
      event_id: newRequestId(),
      user_id: BigInt(userId),
      username: typeof username === 'string' ? username : '',
      actor_role: BigInt(operatorRole),
      created_at: BigInt(Math.floor(Date.now() / 1000)),
      category: 'operation',
      action,
      token_ref: '',
      auth_method: authMethod,
      ip: req.ip ?? req.socket.remoteAddress ?? '',
      user_agent: Array.from(req.get('user-agent') ?? '').slice(0, 512).join(''),
      method: req.method,
      route,
      status: BigInt(200),
      success: true,
      request_id: safeRequestId,
      content: auditContentEN(action, recordParams),
      other: {
        op: { action, params: jsonInputValue(recordParams) },
        admin_info: {
          admin_id: userId,
          admin_username: typeof username === 'string' ? username : '',
          admin_role: operatorRole,
          auth_method: authMethod,
        },
      },
    };
    await this.write(row, safeRequestId);
    markAuditLogged(res);
  }

  /**
   * `model/audit_log.go` via `controller/audit.go` — an operation row owned by the
   * acting user with the operator identity in `admin_info` and, when supplied, the
   * route outcome in `audit_info`. An operator block is always written, so the row
   * is always in the `operation` category.
   */
  async recordOperationAudit(
    req: Request,
    res: Response,
    userId: number,
    action: string,
    params: Record<string, unknown>,
    content: string,
    auditInfo: { method: string; route: string; path: string; status: number; success: boolean; params?: Record<string, string> } | null,
  ): Promise<void> {
    const requestId = res.locals[REQUEST_ID_KEY];
    const safeRequestId = typeof requestId === 'string' && requestId !== '' ? requestId : newRequestId();
    const username = res.locals[CONTEXT_KEY_USER_NAME];
    const role = res.locals['role'];
    const operatorRole = typeof role === 'number' ? role : 0;
    const authMethod = res.locals['use_access_token'] === true ? 'access_token' : 'session';
    const row: AuditLogRow = {
      event_id: newRequestId(),
      user_id: BigInt(userId),
      username: typeof username === 'string' ? username : '',
      actor_role: BigInt(operatorRole),
      created_at: BigInt(Math.floor(Date.now() / 1000)),
      category: 'operation',
      action,
      token_ref: '',
      auth_method: authMethod,
      ip: req.ip ?? req.socket.remoteAddress ?? '',
      user_agent: Array.from(req.get('user-agent') ?? '').slice(0, 512).join(''),
      method: auditInfo?.method ?? req.method,
      route: auditInfo?.route ?? `${req.baseUrl}${req.route?.path ?? ''}`,
      status: BigInt(auditInfo?.status ?? 200),
      success: auditInfo?.success ?? true,
      request_id: safeRequestId,
      content,
      other: {
        op: { action, params: jsonInputValue(params) },
        admin_info: {
          admin_id: userId,
          admin_username: typeof username === 'string' ? username : '',
          admin_role: operatorRole,
          auth_method: authMethod,
        },
        ...(auditInfo === null ? {} : { audit_info: jsonInputValue(auditInfo) }),
      },
    };
    await this.write(row, safeRequestId);
  }

  async recordAccessTokenAudit(
    req: Request,
    lookup: AccessTokenLookup,
    status: number,
    success: boolean,
    eventId: string,
    requestId: string,
    failureReason: string,
    requiredScope: string,
  ): Promise<void> {
    const user = lookup.user!;
    const route = `${req.baseUrl}${req.route?.path ?? ''}`.slice(0, 255);
    const params: Record<string, unknown> = {};
    if (failureReason !== '') params['failure_reason'] = failureReason;
    if (requiredScope !== '') params['required_scope'] = requiredScope;
    const row: AuditLogRow = {
      event_id: eventId,
      user_id: BigInt(user.id),
      username: user.username,
      actor_role: BigInt(user.role),
      created_at: BigInt(Math.floor(Date.now() / 1000)),
      category: 'access_token',
      action: '',
      token_ref: lookup.ref,
      auth_method: 'access_token',
      ip: (req.ip ?? req.socket.remoteAddress ?? '').slice(0, 64),
      user_agent: Array.from(req.get('user-agent') ?? '').slice(0, 512).join(''),
      method: req.method.slice(0, 16),
      route,
      status: BigInt(status),
      success,
      request_id: requestId,
      content: '',
      other: { op: { params: jsonInputValue(params) } },
    };
    await this.write(row, requestId);
  }

  /**
   * `model/audit_log.go:137` `GetAuditLogs` — the audit feed the console reads.
   * A viewer below root never sees an event whose actor held root, because a
   * root actor's session is not the administrator's own chain of custody.
   */
  async list(filter: AuditLogFilter, start: number, limit: number, viewerRole: number): Promise<{ items: AuditLogView[]; total: number }> {
    const visibility = auditVisibility(filter.selfView, viewerRole);
    const client = this.database.log;
    if (this.database.clickHouseLog !== null) {
      // ClickHouse has no Prisma model: one condition list builds the WHERE of
      // both the page and its count, so the two can never disagree.
      const clauses: string[] = [];
      const params: Record<string, string> = {};
      let slot = 0;
      const bind = (sql: string, value: string, type: 'String' | 'UInt8'): void => {
        slot += 1;
        params[`p${slot}`] = value;
        clauses.push(`${sql} = {p${slot}:${type}}`);
      };
      if (viewerRole < ROLE_ROOT_USER) {
        clauses.push(`actor_role IN (${BigInt(ROLE_COMMON_USER)}, ${BigInt(ROLE_ADMIN_USER)})`);
      }
      if (filter.userId > 0) clauses.push(`user_id = ${BigInt(filter.userId)}`);
      if (filter.username !== '') bind('username', filter.username, 'String');
      if (filter.category !== '') bind('category', filter.category, 'String');
      if (filter.tokenRef !== '') bind('token_ref', filter.tokenRef, 'String');
      if (filter.requestId !== '') bind('request_id', filter.requestId, 'String');
      if (filter.startTimestamp > 0) clauses.push(`created_at >= ${BigInt(filter.startTimestamp)}`);
      if (filter.endTimestamp > 0) clauses.push(`created_at <= ${BigInt(filter.endTimestamp)}`);
      if (filter.success !== null) clauses.push(`success = ${filter.success ? 1 : 0}`);
      if (filter.excludeTokenRef !== '') {
        slot += 1;
        params[`p${slot}`] = filter.excludeTokenRef;
        clauses.push(`token_ref != {p${slot}:String}`);
      }
      const where = clauses.length === 0 ? '' : ` WHERE ${clauses.join(' AND ')}`;
      const table = quoteIdentifier('clickhouse', 'audit_logs');
      const counted = await this.runClickHouse<{ total: unknown }>(`SELECT COUNT(*) AS total FROM ${table}${where}`, params);
      const rows = await this.runClickHouse<Record<string, unknown>>(
        `SELECT ${AUDIT_LOG_COLUMNS.join(', ')} FROM ${table}${where}
          ORDER BY created_at DESC, event_id DESC
          LIMIT ${Math.trunc(limit)} OFFSET ${Math.trunc(start)}`,
        params,
      );
      return { items: rows.map((row) => projectAuditRow(row, visibility)), total: Number(counted[0]?.['total'] ?? 0) };
    }
    if (client === null) throw new Error('log database is unavailable');
    const where: LogPrisma.AuditLogWhereInput = {};
    if (viewerRole < ROLE_ROOT_USER) {
      where.actor_role = { in: [BigInt(ROLE_COMMON_USER), BigInt(ROLE_ADMIN_USER)] };
    }
    if (filter.userId > 0) where.user_id = BigInt(filter.userId);
    if (filter.username !== '') where.username = filter.username;
    if (filter.category !== '') where.category = filter.category;
    if (filter.tokenRef !== '') where.token_ref = filter.tokenRef;
    if (filter.requestId !== '') where.request_id = filter.requestId;
    if (filter.startTimestamp > 0 || filter.endTimestamp > 0) {
      where.created_at = {
        ...(filter.startTimestamp > 0 ? { gte: BigInt(filter.startTimestamp) } : {}),
        ...(filter.endTimestamp > 0 ? { lte: BigInt(filter.endTimestamp) } : {}),
      };
    }
    if (filter.success !== null) where.success = filter.success;
    if (filter.excludeTokenRef !== '') where.token_ref = { not: filter.excludeTokenRef };
    const [total, rows] = await Promise.all([
      client.auditLog.count({ where }),
      client.auditLog.findMany({
        where,
        orderBy: [{ created_at: 'desc' }, { event_id: 'desc' }],
        skip: start,
        take: limit,
      }),
    ]);
    return {
      items: rows.map((row) => projectAuditRow({ ...row, other: row.other as unknown }, visibility)),
      total,
    };
  }

  private async runClickHouse<T>(sql: string, params: Record<string, string>): Promise<T[]> {
    const client = this.database.clickHouseLog;
    if (client === null) throw new Error('log database is unavailable');
    const result = await client.query({
      query: sql,
      format: 'JSONEachRow',
      query_params: params,
      // `model/audit_log.go:145` asks for the same settings so that a 64-bit
      // value inside the JSON document reaches the console as a number.
      clickhouse_settings: { output_format_json_quote_64bit_integers: 0 },
    });
    return await result.json<T>();
  }

  private async write(row: AuditLogRow, requestId: string): Promise<void> {
    try {
      if (this.database.clickHouseLog !== null) {
        await this.database.clickHouseLog.insert({
          table: 'audit_logs',
          format: 'JSONEachRow',
          values: [{
            ...row,
            user_id: Number(row.user_id),
            actor_role: Number(row.actor_role),
            created_at: Number(row.created_at),
            status: Number(row.status),
            success: row.success ? 1 : 0,
          }],
        });
        return;
      }
      const client = this.database.log;
      if (client === null) throw new Error('log database is unavailable');
      await client.auditLog.create({ data: row });
    } catch (error) {
      sysError(logText(
        'audit log write failed (request_id=%s error_type=%s)',
        requestId,
        error instanceof Error ? error.name : 'unknown',
      ));
    }
  }
}
