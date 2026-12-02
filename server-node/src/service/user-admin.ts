/*
Copyright (C) 2023-2026 QuantumNous

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as
published by the Free Software Foundation, either version 3 of the
License, or (at your option) any later version.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
GNU Affero General Public License for more details.

You should have received a copy of the GNU Affero General Public License
along with this program. If not, see <https://www.gnu.org/licenses/>.

For commercial licensing, please contact support@quantumnous.com
*/
/**
 * The data-access and business slice of `model/user.go`,
 * `model/user_quota_adjustment.go`, `model/topup.go`, `model/twofa.go`,
 * `service/authz` and the quota/topup parts of `controller/user.go`,
 * `controller/user_quota.go`, `controller/topup.go` and `controller/twofa.go`.
 *
 * Errors thrown here mirror Go's error values: a `Message` reproduces a
 * `common.NewMessage` (translatable console text), a plain `Error` reproduces a
 * raw error such as `gorm.ErrRecordNotFound` or a `strconv.Atoi` failure. The
 * controllers pass either to `apiError`, which renders the same body Go did.
 */

import { Injectable } from '@nestjs/common';

import {
  MAX_WALLET_QUOTA,
  quotaFromFloat,
  walletQuotaFromDecimalStrict,
} from '../common/quota-math';
import { formatQuota } from '../logger/logger';
import {
  ROLE_ADMIN_USER,
  ROLE_ROOT_USER,
  USER_STATUS_ENABLED,
  quotaPerUnit,
} from '../common/constants';
import { marshal, unmarshal } from '../common/json';
import { logText } from '../common/log-text';
import { sysError } from '../common/sys-log';
import { type Message, messageText, newMessage } from '../common/message';
import { hashAccountPassword, validateArgon2AccountPassword } from '../common/account-password';
import type { Prisma } from '../../generated/sqlite';
import { DatabaseService } from '../db/database';
import type { DatabaseEngine } from '../db/dsn';
import {
  AUTHORIZATION_CATALOG,
  AuthorizationService,
} from '../service/authorization';
import { NodeSyncService, SYNC_TOPIC_AUTHZ } from '../service/node-sync';
import { generateTokenKey, getPageQuery, type PageInfo } from '../service/token-admin';
import { translate } from '../i18n';
import {
  loadGroupSettings,
  userUsableGroups,
  groupRatio,
  isSelectableGroup,
  type GroupSettings,
} from '../setting/ratio-setting/group';
import { lockForUpdate } from '../model/sql-lock';
import {
  authCachePort,
  invalidateUserCache,
  publishCommittedUserAuthVersion,
  publishUserCache,
} from '../model/auth-cache-port';
import type { AuthSessionIdentity } from '../model/auth-flow';
import { UserNotFoundError } from '../model/user';
import { incrementUserAuthVersionWithTx } from '../model/user';
import { deleteUserAccessTokensWithTx } from '../model/user-access-token';
import { revokeAllUserSessions, validateAuthSessionWithTx } from '../model/user-session';

/** `model/user.go:22` `userSortColumns` — the sortable whitelist. */
const USER_SORT_COLUMNS = new Set([
  'id',
  'username',
  'quota',
  'group',
  'created_at',
  'last_login_at',
]);

/** `common/constants.go:130` — the option-backed default wallet for new users. */
const DEFAULT_QUOTA_FOR_NEW_USER = 0;

const TOP_UP_STATUS_PENDING = 'pending';
const TOP_UP_STATUS_SUCCESS = 'success';
const PAYMENT_PROVIDER_STRIPE = 'stripe';

const EXTERNAL_IDENTITY_PROVIDER_TELEGRAM = 'telegram';

/**
 * The user columns Go's admin handlers select (everything but `password` and
 * the legacy `access_token`).
 */
const USER_ADMIN_COLUMNS = {
  id: true,
  username: true,
  display_name: true,
  role: true,
  status: true,
  email: true,
  github_id: true,
  discord_id: true,
  oidc_id: true,
  wechat_id: true,
  telegram_id: true,
  quota: true,
  used_quota: true,
  request_count: true,
  group: true,
  aff_code: true,
  aff_count: true,
  aff_quota: true,
  aff_history: true,
  inviter_id: true,
  deleted_at: true,
  linux_do_id: true,
  setting: true,
  remark: true,
  stripe_customer: true,
  created_at: true,
  last_login_at: true,
} as const;

export type AdminUserRow = Prisma.UserGetPayload<{ select: typeof USER_ADMIN_COLUMNS }>;

/**
 * `strconv.Atoi`'s exact error text, which Go passes straight to `ApiError`
 * for `GetUser` and `DeleteUser` ids.
 */
export function strconvAtoiError(value: string): Error {
  let reason = 'invalid syntax';
  if (/^[-+]?[0-9]+$/.test(value) && !Number.isSafeInteger(Number(value))) {
    reason = 'value out of range';
  }
  return new Error(`strconv.Atoi: parsing ${JSON.stringify(value)}: ${reason}`);
}

/** `model/user.go:31` `UserSortOptions` resolved against the whitelist. */
export interface ResolvedUserSort {
  column: string;
  desc: boolean;
}

export function resolveUserSort(sortBy: string, sortOrder: string): ResolvedUserSort {
  const normalizedSortBy = sortBy.trim().toLowerCase();
  let normalizedSortOrder = sortOrder.trim().toLowerCase();
  let column = normalizedSortBy;
  if (!USER_SORT_COLUMNS.has(column)) {
    // `model/user.go:40` falls back to `id desc` as a pair, so an unknown column
    // never keeps an `asc` request.
    column = 'id';
    normalizedSortOrder = 'desc';
  }
  return { column, desc: normalizedSortOrder !== 'asc' };
}

/**
 * `model/user.go:52` `UserSortOptions.Apply` — the whitelisted column plus the
 * `id desc` tie-breaker, which keeps two pages of a paginated list from showing
 * the same row when the sorted column repeats.
 */
function userOrderBy(sort: ResolvedUserSort): Prisma.UserOrderByWithRelationInput[] {
  return [
    { [sort.column]: sort.desc ? 'desc' : 'asc' },
    ...(sort.column !== 'id' ? [{ id: 'desc' as const }] : []),
  ] as Prisma.UserOrderByWithRelationInput[];
}

/**
 * The `model.User` JSON the console reads. `password` serializes as "" because
 * Go omits the column from every SELECT here; `original_password` and
 * `verification_code` are `gorm:"-:all"` and stay empty; the untagged
 * `gorm.DeletedAt` keeps Go's JSON field name `DeletedAt` (null or RFC3339).
 */
export function adminUserJson(row: AdminUserRow): Record<string, unknown> {
  const data: Record<string, unknown> = {
    id: row.id,
    username: row.username,
    password: '',
    original_password: '',
    display_name: row.display_name,
    role: row.role,
    status: row.status,
    email: row.email,
    github_id: row.github_id,
    discord_id: row.discord_id,
    oidc_id: row.oidc_id,
    wechat_id: row.wechat_id,
    telegram_id: row.telegram_id,
    verification_code: '',
    quota: Number(row.quota),
    used_quota: Number(row.used_quota),
    request_count: row.request_count,
    group: row.group,
    aff_code: row.aff_code,
    aff_count: row.aff_count,
    aff_quota: Number(row.aff_quota),
    aff_history_quota: Number(row.aff_history),
    inviter_id: row.inviter_id,
    DeletedAt: row.deleted_at === null ? null : row.deleted_at.toISOString(),
    linux_do_id: row.linux_do_id,
    setting: row.setting,
    stripe_customer: row.stripe_customer,
    created_at: Number(row.created_at),
    last_login_at: Number(row.last_login_at),
  };
  if (row.remark !== '') data['remark'] = row.remark;
  return data;
}

/** `controller/user.go:383` `canManageTargetRole`. */
export function canManageTargetRole(myRole: number, targetRole: number): boolean {
  return myRole === ROLE_ROOT_USER || myRole > targetRole;
}

const ZERO_ADMIN_USER_ROW: AdminUserRow = {
  id: 0,
  username: '',
  display_name: '',
  role: 0,
  status: 0,
  email: '',
  github_id: '',
  discord_id: '',
  oidc_id: '',
  wechat_id: '',
  telegram_id: '',
  quota: BigInt(0),
  used_quota: BigInt(0),
  request_count: 0,
  group: '',
  aff_code: '',
  aff_count: 0,
  aff_quota: BigInt(0),
  aff_history: BigInt(0),
  inviter_id: 0,
  deleted_at: null,
  linux_do_id: '',
  setting: '',
  remark: '',
  stripe_customer: '',
  created_at: BigInt(0),
  last_login_at: BigInt(0),
};

/**
 * `controller/user.go:1232` `clearUser` — the `data` of a successful `manage`:
 * Go answers with a fresh `model.User` that carries only the role and status it
 * just wrote, so every other field keeps its zero value.
 */
export function manageUserJson(role: number, status: number): Record<string, unknown> {
  return { ...adminUserJson(ZERO_ADMIN_USER_ROW), role, status };
}

/**
 * `url.ParseRequestURI`: an absolute path or an absolute URI, with Go's
 * rejection of control characters.
 */
export function parseRequestURI(value: string): boolean {
  if (value === '') return false;
  // `stringContainsCTLByte`: control characters and DEL are never valid.
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return false;
  }
  if (value.startsWith('/')) return true;
  // scheme ":" remainder, per `getScheme`'s RFC 3986 alphabet.
  return /^[A-Za-z][A-Za-z0-9+.-]*:/.test(value);
}

/**
 * `model/token.go:124` `sanitizeLikePattern` with `validateLikePattern`: `!`
 * escapes itself and `_`; `%` is bounded to two occurrences with a minimum
 * two-character keyword.
 */
export function sanitizeLikePattern(input: string): string | Message {
  const pattern = input.replaceAll('!', '!!').replaceAll('_', '!_');
  if (pattern.includes('%%')) {
    return newMessage('The search pattern cannot contain consecutive % wildcards');
  }
  const wildcardCount = pattern.split('%').length - 1;
  if (wildcardCount > 2) {
    return newMessage('The search pattern can contain at most 2 % wildcards');
  }
  if (wildcardCount > 0 && pattern.replaceAll('%', '').length < 2) {
    return newMessage('Fuzzy search keywords must be at least 2 characters long');
  }
  return pattern;
}

/**
 * `common.Validate` on the user struct (`common/validate.go`): the four length
 * rules that can fire for admin and self edits, with Go's validator error text.
 */
export function validateUserFields(
  fields: { username?: string; display_name?: string; email?: string; remark?: string },
  options: { password?: string } = {},
): string | null {
  const failures: string[] = [];
  const check = (name: string, value: string | undefined, tag: string, limit: number): void => {
    if (value === undefined || value === '') return;
    if (tag === 'max' && [...value].length > limit) {
      failures.push(`Key: 'User.${name}' Error:Field validation for '${name}' failed on the '${tag}' tag`);
    }
    if (tag === 'min' && [...value].length < limit) {
      failures.push(`Key: 'User.${name}' Error:Field validation for '${name}' failed on the '${tag}' tag`);
    }
  };
  check('Username', fields.username, 'max', 20);
  check('DisplayName', fields.display_name, 'max', 20);
  check('Email', fields.email, 'max', 50);
  check('Remark', fields.remark, 'max', 255);
  check('Password', options.password, 'min', 8);
  check('Password', options.password, 'max', 128);
  return failures.length > 0 ? failures.join('\n') : null;
}

/** The per-request JSON the Go handlers bind (`model.User` fields they consume). */
export interface UserWriteRequest {
  username: string;
  password: string;
  display_name: string;
  email: string;
  group: string;
  remark: string;
  role: number;
  admin_permissions: Record<string, Record<string, boolean>> | null;
}

/** `service/authz/override.go` — Casbin override rows that leave the baseline. */
function userOverridePolicies(
  authorization: AuthorizationService,
  resource: string,
  actions: Record<string, boolean>,
): { resource: string; action: string; effect: 'allow' | 'deny' }[] {
  const overrides: { resource: string; action: string; effect: 'allow' | 'deny' }[] = [];
  for (const definition of AUTHORIZATION_CATALOG) {
    if (definition.resource !== resource) continue;
    for (const action of definition.actions) {
      const desired = actions[action.action];
      if (desired === undefined) continue;
      // `roleBaselineAllows(e, managedRoleKey, permission)` — the managed role
      // is Go's `BuiltInRoleAdmin`, i.e. the role:admin policies. Evaluating
      // `can` for user id 0 with the admin role returns exactly that baseline.
      const baseline = authorization.can(0, ROLE_ADMIN_USER, {
        resource,
        action: action.action,
      });
      if (desired === baseline) continue;
      overrides.push({ resource, action: action.action, effect: desired ? 'allow' : 'deny' });
    }
  }
  overrides.sort((a, b) => (a.action < b.action ? -1 : a.action > b.action ? 1 : 0));
  return overrides;
}

/** `model/user.go:225` — the default sidebar config for a role. */
export function generateDefaultSidebarConfigForRole(userRole: number): string {
  const defaultConfig: Record<string, unknown> = {
    chat: { enabled: true, playground: true, chat: true },
    console: { enabled: true, detail: true, token: true, log: true, midjourney: true, task: true },
    personal: { enabled: true, topup: true, personal: true },
  };
  if (userRole === ROLE_ADMIN_USER) {
    defaultConfig['admin'] = {
      enabled: true, channel: true, models: true, redemption: true, user: true, setting: false,
    };
  } else if (userRole === ROLE_ROOT_USER) {
    defaultConfig['admin'] = {
      enabled: true, channel: true, models: true, redemption: true, user: true, setting: true,
    };
  }
  return marshal(defaultConfig);
}

/** The `dto.UserSetting` JSON the self handlers read and rewrite. */
export interface UserSettingFields {
  notify_type: string;
  quota_warning_threshold: number;
  quota_warning_enabled: boolean | null;
  webhook_url: string;
  webhook_secret: string;
  notification_email: string;
  bark_url: string;
  gotify_url: string;
  gotify_token: string;
  gotify_priority: number;
  upstream_model_update_notify_enabled: boolean;
  channel_notify_enabled: boolean | null;
  accept_unset_model_ratio_model: boolean;
  record_ip_log: boolean;
  sidebar_modules: string;
  billing_preference: string;
  language: string;
}

/** `model/user.go:165` `GetSetting` — the zero-valued struct on any parse loss. */
export function parseUserSetting(setting: string): UserSettingFields {
  const fields: UserSettingFields = {
    notify_type: '',
    quota_warning_threshold: 0,
    quota_warning_enabled: null,
    webhook_url: '',
    webhook_secret: '',
    notification_email: '',
    bark_url: '',
    gotify_url: '',
    gotify_token: '',
    gotify_priority: 0,
    upstream_model_update_notify_enabled: false,
    channel_notify_enabled: null,
    accept_unset_model_ratio_model: false,
    record_ip_log: false,
    sidebar_modules: '',
    billing_preference: '',
    language: '',
  };
  if (setting === '') return fields;
  let parsed: unknown;
  try {
    parsed = unmarshal(setting);
  } catch {
    return fields;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return fields;
  const values = parsed as Record<string, unknown>;
  if (typeof values['notify_type'] === 'string') fields.notify_type = values['notify_type'];
  if (typeof values['quota_warning_threshold'] === 'number' && Number.isFinite(values['quota_warning_threshold'])) {
    fields.quota_warning_threshold = values['quota_warning_threshold'];
  }
  if (typeof values['quota_warning_enabled'] === 'boolean') {
    fields.quota_warning_enabled = values['quota_warning_enabled'];
  }
  for (const key of [
    'webhook_url', 'webhook_secret', 'notification_email', 'bark_url',
    'gotify_url', 'gotify_token', 'sidebar_modules', 'billing_preference', 'language',
  ] as const) {
    if (typeof values[key] === 'string') fields[key] = values[key];
  }
  if (typeof values['gotify_priority'] === 'number' && Number.isInteger(values['gotify_priority'])) {
    fields.gotify_priority = values['gotify_priority'];
  }
  if (typeof values['upstream_model_update_notify_enabled'] === 'boolean') {
    fields.upstream_model_update_notify_enabled = values['upstream_model_update_notify_enabled'];
  }
  if (typeof values['channel_notify_enabled'] === 'boolean') {
    fields.channel_notify_enabled = values['channel_notify_enabled'];
  }
  if (typeof values['accept_unset_model_ratio_model'] === 'boolean') {
    fields.accept_unset_model_ratio_model = values['accept_unset_model_ratio_model'];
  }
  if (typeof values['record_ip_log'] === 'boolean') fields.record_ip_log = values['record_ip_log'];
  return fields;
}

/** `dto.UserSetting`'s JSON — omitempty fields stay out, gotify_priority stays. */
export function marshalUserSetting(fields: UserSettingFields): string {
  const setting: Record<string, unknown> = {};
  if (fields.notify_type !== '') setting['notify_type'] = fields.notify_type;
  if (fields.quota_warning_threshold !== 0) setting['quota_warning_threshold'] = fields.quota_warning_threshold;
  if (fields.quota_warning_enabled !== null) setting['quota_warning_enabled'] = fields.quota_warning_enabled;
  if (fields.webhook_url !== '') setting['webhook_url'] = fields.webhook_url;
  if (fields.webhook_secret !== '') setting['webhook_secret'] = fields.webhook_secret;
  if (fields.notification_email !== '') setting['notification_email'] = fields.notification_email;
  if (fields.bark_url !== '') setting['bark_url'] = fields.bark_url;
  if (fields.gotify_url !== '') setting['gotify_url'] = fields.gotify_url;
  if (fields.gotify_token !== '') setting['gotify_token'] = fields.gotify_token;
  setting['gotify_priority'] = fields.gotify_priority;
  if (fields.upstream_model_update_notify_enabled) setting['upstream_model_update_notify_enabled'] = true;
  if (fields.channel_notify_enabled !== null) setting['channel_notify_enabled'] = fields.channel_notify_enabled;
  if (fields.accept_unset_model_ratio_model) setting['accept_unset_model_ratio_model'] = true;
  if (fields.record_ip_log) setting['record_ip_log'] = true;
  if (fields.sidebar_modules !== '') setting['sidebar_modules'] = fields.sidebar_modules;
  if (fields.billing_preference !== '') setting['billing_preference'] = fields.billing_preference;
  if (fields.language !== '') setting['language'] = fields.language;
  return marshal(setting);
}

/** `model/user_quota_adjustment.go:18` `UserQuotaAdjustment`. */
export interface UserQuotaAdjustment {
  userId: number;
  username: string;
  before: number;
  after: number;
}

/** `model.ErrInvalidUserQuotaAdjustment` — the request itself is not adjustable. */
export class UserQuotaAdjustmentInvalidError extends Error {
  constructor() {
    super('invalid user quota adjustment');
  }
}

/** `model.ErrUserQuotaPermission` — the operator may not touch that user's balance. */
export class UserQuotaPermissionError extends Error {
  constructor() {
    super('cannot adjust quota for this user role');
  }
}

/** `common.GetRandomString` — lowercase+digits+upper letters, uniform draws. */
function randomAlphanumeric(length: number): string {
  const charset = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
  let result = '';
  for (let index = 0; index < length; index += 1) {
    result += charset[Math.floor(Math.random() * charset.length)];
  }
  return result;
}

@Injectable()
export class UserAdminService {
  constructor(
    private readonly database: DatabaseService,
    private readonly nodeSync: NodeSyncService,
    private readonly authorization: AuthorizationService,
  ) {}

  private get main(): Prisma.TransactionClient {
    return this.database.main;
  }

  private get engine(): DatabaseEngine {
    return this.database.mainSource.engine;
  }

  /** `common/page_info.go:41` `GetPageQuery`. */
  pageQuery(query: Record<string, unknown>): PageInfo {
    return getPageQuery(query);
  }

  /** `model/user.go:403` `GetAllUsers` — unscoped (soft-deleted included). */
  async getAllUsers(
    pageInfo: PageInfo,
    sort: ResolvedUserSort,
  ): Promise<{ total: number; users: AdminUserRow[] }> {
    const total = await this.main.user.count();
    const users = await this.main.user.findMany({
      orderBy: userOrderBy(sort),
      take: pageInfo.page_size,
      skip: Math.max((pageInfo.page - 1) * pageInfo.page_size, 0),
      select: USER_ADMIN_COLUMNS,
    });
    return { total, users };
  }

  /** `model/user.go:438` `SearchUsers` — keyword LIKE (or id), group/role/status. */
  async searchUsers(
    keyword: string,
    group: string,
    role: number | null,
    status: number | null,
    pageInfo: PageInfo,
    sort: ResolvedUserSort,
  ): Promise<{ total: number; users: AdminUserRow[] }> {
    const where: Prisma.UserWhereInput = {};
    const alternatives: Prisma.UserWhereInput[] = [];
    const keywordInt = /^[-+]?[0-9]+$/.test(keyword) && Number.isSafeInteger(Number(keyword))
      ? Number(keyword)
      : null;
    if (keywordInt !== null) alternatives.push({ id: keywordInt });
    if (keyword !== '') {
      alternatives.push(
        { username: { contains: keyword } },
        { email: { contains: keyword } },
        { display_name: { contains: keyword } },
      );
    }
    if (alternatives.length > 0) where.OR = alternatives;
    if (group !== '') where.group = group;
    if (role !== null) where.role = role;
    if (status !== null) {
      if (status === -1) {
        where.deleted_at = { not: null };
      } else {
        where.deleted_at = null;
        where.status = status;
      }
    }
    const total = await this.main.user.count({ where });
    const users = await this.main.user.findMany({
      where,
      orderBy: userOrderBy(sort),
      take: pageInfo.page_size,
      skip: Math.max((pageInfo.page - 1) * pageInfo.page_size, 0),
      select: USER_ADMIN_COLUMNS,
    });
    return { total, users };
  }

  /** `model/user.go:507` `GetUserById` — soft-deleted rows are invisible. */
  async getUserById(id: number, selectAll: boolean): Promise<AdminUserRow & { password?: string }> {
    if (id === 0) throw newMessage('ID is empty!');
    const row = await this.main.user.findFirst({
      where: { id, deleted_at: null },
      select: selectAll ? { ...USER_ADMIN_COLUMNS, password: true } : USER_ADMIN_COLUMNS,
    });
    if (!row) throw new UserNotFoundError();
    return row as AdminUserRow & { password?: string };
  }

  /** `authz.Capabilities` for the response's `admin_permissions`. */
  capabilities(userId: number, role: number): Record<string, Record<string, boolean>> {
    return this.authorization.capabilities(userId, role);
  }

  /**
   * `controller/user.go:1070` `updateAdminPermissionsForUserInTx` — clear or
   * rewrite the user's Casbin override rows. Returns whether authz changed.
   */
  async updateAdminPermissionsForUserInTx(
    tx: Prisma.TransactionClient,
    operatorRole: number,
    userId: number,
    userRole: number,
    permissions: Record<string, Record<string, boolean>> | null,
  ): Promise<boolean> {
    const subject = `user:${userId}`;
    if (permissions === null) {
      if (userRole < ROLE_ADMIN_USER && operatorRole === ROLE_ROOT_USER) {
        await this.clearUserPermissionsInTx(tx, subject);
        return true;
      }
      return false;
    }
    if (operatorRole !== ROLE_ROOT_USER) {
      throw new Error('only root can update admin permissions');
    }
    if (userRole < ROLE_ADMIN_USER) {
      await this.clearUserPermissionsInTx(tx, subject);
      return true;
    }
    for (const [resource, actions] of Object.entries(permissions)) {
      if (!AUTHORIZATION_CATALOG.some((definition) => definition.resource === resource)) continue;
      await tx.casbinRule.deleteMany({ where: { ptype: 'p', v0: subject, v1: resource } });
      const policies = userOverridePolicies(this.authorization, resource, actions);
      if (policies.length === 0) continue;
      // No `skipDuplicates`: the rows for this subject and resource were just
      // deleted, and the SQLite client does not support the option. A duplicate
      // would now mean a concurrent writer, which must fail loudly rather than
      // silently drop a grant.
      await tx.casbinRule.createMany({
        data: policies.map((policy) => ({
          ptype: 'p',
          v0: subject,
          v1: policy.resource,
          v2: policy.action,
          v3: policy.effect,
          v4: '',
          v5: '',
        })),
      });
    }
    return true;
  }

  /** `authz.ClearUserPermissionsInTx` — delete every override row per resource. */
  private async clearUserPermissionsInTx(tx: Prisma.TransactionClient, subject: string): Promise<void> {
    for (const definition of AUTHORIZATION_CATALOG) {
      await tx.casbinRule.deleteMany({ where: { ptype: 'p', v0: subject, v1: definition.resource } });
    }
  }

  /** `model.BumpSyncTopic(SyncTopicAuthz)` + `authz.ReloadPolicy`. */
  async bumpAuthzSync(): Promise<void> {
    await this.nodeSync.bump(SYNC_TOPIC_AUTHZ);
    await this.authorization.reloadPolicy();
  }

  /** `common.QuotaForNewUser` from the options table. */
  async quotaForNewUser(): Promise<number> {
    const option = await this.main.option.findUnique({
      where: { key: 'QuotaForNewUser' },
      select: { value: true },
    });
    if (option === null) return DEFAULT_QUOTA_FOR_NEW_USER;
    const parsed = Number(option.value);
    return Number.isFinite(parsed) ? parsed : DEFAULT_QUOTA_FOR_NEW_USER;
  }

  /**
   * `controller/user.go:1041` CreateUser's insert transaction — `InsertWithTx`
   * (email empty → no availability check; password hashed; quota, aff code and
   * default setting filled) plus the admin-permission write.
   */
  async createUserInTx(
    operatorRole: number,
    input: {
      username: string;
      password: string;
      display_name: string;
      role: number;
      admin_permissions: Record<string, Record<string, boolean>> | null;
    },
  ): Promise<{ id: number; quotaForNewUser: number; authzTouched: boolean }> {
    const quotaForNewUser = await this.quotaForNewUser();
    const quota = BigInt(Math.min(Math.max(quotaForNewUser, -MAX_WALLET_QUOTA), MAX_WALLET_QUOTA));
    const created = await this.main.$transaction(async (tx) => {
      const hashed = input.password === '' ? '' : await hashAccountPassword(input.password);
      const user = await tx.user.create({
        data: {
          username: input.username,
          password: hashed,
          display_name: input.display_name,
          role: input.role,
          status: USER_STATUS_ENABLED,
          email: '',
          github_id: '',
          discord_id: '',
          oidc_id: '',
          wechat_id: '',
          telegram_id: '',
          quota,
          group: 'default',
          aff_code: randomAlphanumeric(4),
          aff_count: 0,
          aff_quota: BigInt(0),
          aff_history: BigInt(0),
          inviter_id: 0,
          linux_do_id: '',
          setting: marshalUserSetting(parseUserSetting('')),
          remark: '',
          stripe_customer: '',
          created_at: BigInt(Math.floor(Date.now() / 1000)),
          last_login_at: BigInt(0),
        },
        select: { id: true },
      });
      const authzTouched = await this.updateAdminPermissionsForUserInTx(
        tx, operatorRole, user.id, input.role, input.admin_permissions,
      );
      return { id: user.id, authzTouched };
    });
    return { id: created.id, quotaForNewUser, authzTouched: created.authzTouched };
  }

  /**
   * `model/user.go:733` `FinishInsert(0)` — post-commit sidebar seeding, and the
   * sign-up-bonus log row when the option is positive. The inviter branch is
   * unreachable here: the admin create path passes inviterId 0.
   */
  async finishInsert(userId: number, quotaForNewUser: number): Promise<void> {
    const created = await this.main.user.findFirst({
      where: { id: userId },
      select: { id: true, role: true, setting: true },
    });
    if (created) {
      const defaultSidebarConfig = generateDefaultSidebarConfigForRole(created.role);
      if (defaultSidebarConfig !== '') {
        const setting = parseUserSetting(created.setting);
        setting.sidebar_modules = defaultSidebarConfig;
        await this.main.user.updateMany({
          where: { id: created.id },
          data: { setting: marshalUserSetting(setting) },
        });
      }
    }
    if (quotaForNewUser > 0) {
      const message = newMessage('New user sign-up bonus {{quota}}', {
        quota: formatQuota(quotaForNewUser),
      });
      await this.recordUserLogRow(userId, 4, messageText(message), { content_parts: [message] });
    }
  }

  /**
   * `model/log.go` `RecordLog`/`RecordLogWithAdminInfo` row write — username
   * resolved, failures swallowed exactly like Go's SysError path.
   */
  async recordUserLogRow(
    userId: number,
    logType: number,
    content: string,
    other: Record<string, unknown> = {},
  ): Promise<void> {
    const user = await this.main.user.findFirst({
      where: { id: userId },
      select: { username: true },
    });
    try {
      await this.main.log.create({
        data: {
          user_id: BigInt(userId),
          username: user?.username ?? '',
          created_at: BigInt(Math.floor(Date.now() / 1000)),
          type: BigInt(logType),
          content,
          other: marshal(other),
          // `model.Log`'s zero values for the columns GORM leaves unset here;
          // Prisma requires them because the schema declares no default.
          is_stream: false,
          channel_id: BigInt(0),
          group: '',
        },
      });
    } catch {
      // Go only logs the failure; the response must not fail.
    }
  }

  /**
   * `controller/user.go` CreateUser's default token — gated by the
   * GENERATE_DEFAULT_TOKEN env (default off) exactly as Go's
   * `constant.GenerateDefaultToken`.
   */
  async createDefaultToken(userId: number, username: string, language: string): Promise<void> {
    const option = await this.main.option.findUnique({
      where: { key: 'DefaultUseAutoGroup' },
      select: { value: true },
    });
    await this.main.token.create({
      data: {
        user_id: userId,
        name: translate(language, 'user.default_token_name', { Username: username }),
        key: generateTokenKey(),
        status: 1,
        created_time: BigInt(Math.floor(Date.now() / 1000)),
        accessed_time: BigInt(Math.floor(Date.now() / 1000)),
        expired_time: BigInt(-1),
        remain_quota: BigInt(500000),
        unlimited_quota: true,
        model_limits_enabled: false,
        model_limits: '',
        allow_ips: '',
        used_quota: BigInt(0),
        group: option?.value === 'true' ? 'auto' : '',
        cross_group_retry: false,
        auto_groups: '',
        allow_user_quota_query: true,
      },
    });
  }

  /** `model/user.go:870` `EditWithTx` + the permission write, in one transaction. */
  async updateUserInTx(
    operatorRole: number,
    input: {
      id: number;
      username: string;
      password: string;
      display_name: string;
      group: string;
      remark: string;
    },
    updatePassword: boolean,
    adminPermissions: Record<string, Record<string, boolean>> | null,
    userRole: number,
  ): Promise<{ authChanged: boolean; authzTouched: boolean }> {
    const password = updatePassword ? await hashAccountPassword(input.password) : '';
    const result = await this.main.$transaction(async (tx) => {
      const current = await tx.user.findFirst({
        where: { id: input.id },
        select: { id: true, password: true, group: true },
      });
      if (!current) throw new UserNotFoundError();
      const authChanged =
        (updatePassword && current.password !== password) ||
        current.group !== input.group;
      if (authChanged) {
        await incrementUserAuthVersionWithTx(tx, this.engine, input.id);
      }
      await tx.user.updateMany({
        where: { id: input.id },
        data: {
          username: input.username,
          display_name: input.display_name,
          group: input.group,
          remark: input.remark,
          ...(updatePassword ? { password } : {}),
        },
      });
      const authzTouched = await this.updateAdminPermissionsForUserInTx(
        tx, operatorRole, input.id, userRole, adminPermissions,
      );
      return { authChanged, authzTouched };
    });
    // `controller/user.go:724`: the committed row is republished even when only
    // profile columns moved, so a cached group or username cannot outlive it.
    await publishUserCache(this.main, input.id);
    return result;
  }

  /**
   * `controller/user.go:1110` ManageUser's unscoped target lookup — the row is
   * read with `DB.Unscoped().Where(&user).First(&user)`, so a soft-deleted user
   * is still found and `user.Id == 0` is the only existence check.
   */
  async findManageTarget(id: number): Promise<AdminUserRow | null> {
    if (id === 0) return null;
    const row = await this.main.user.findFirst({
      where: { id },
      select: USER_ADMIN_COLUMNS,
    });
    return row ?? null;
  }

  /**
   * `controller/user.go:1184` ManageUser's write: `user.Update(false)` for the
   * status/role actions, plus `authz.ClearUserAuthorizationInTx` on demote.
   * `Update` revokes browser sessions with `user_security_changed` only when the
   * auth version actually moved; demote revokes again with `admin_demote`.
   * Returns the role/status written, mirroring Go's `clearUser` response body.
   */
  async applyManageUserChange(
    userId: number,
    change: { role?: number; status?: number },
    clearAuthorization: boolean,
  ): Promise<{ role: number; status: number }> {
    const authChanged = await this.main.$transaction(async (tx) => {
      const current = await tx.user.findFirst({
        where: { id: userId },
        select: { id: true, role: true, status: true, group: true },
      });
      if (!current) throw new UserNotFoundError();
      const changed =
        (change.role !== undefined && change.role !== 0 && current.role !== change.role) ||
        (change.status !== undefined && change.status !== 0 && current.status !== change.status);
      if (changed) {
        await incrementUserAuthVersionWithTx(tx, this.engine, userId);
      }
      const data: Prisma.UserUpdateManyMutationInput = {
        ...(change.role !== undefined && change.role !== 0 ? { role: change.role } : {}),
        ...(change.status !== undefined && change.status !== 0 ? { status: change.status } : {}),
      };
      if (Object.keys(data).length > 0) {
        await tx.user.updateMany({ where: { id: userId }, data });
      }
      if (clearAuthorization) {
        await tx.casbinRule.deleteMany({ where: { ptype: 'p', v0: `user:${userId}` } });
      }
      return changed;
    });
    // Go publishes the committed role/status before revoking sessions, so a
    // reader that races the revocation already sees the new authorization.
    await publishUserCache(this.main, userId);
    if (clearAuthorization) {
      // Go's demote branch writes with `UpdateWithTx`, which never revokes; the
      // single revocation is the explicit `admin_demote` one after the policy reload.
      await this.bumpAuthzSync();
      await revokeAllUserSessions(this.main, this.engine, userId, 'admin_demote');
    } else if (authChanged) {
      await revokeAllUserSessions(this.main, this.engine, userId, 'user_security_changed');
    }
    const saved = await this.main.user.findFirst({
      where: { id: userId },
      select: { role: true, status: true },
    });
    if (!saved) throw new UserNotFoundError();
    return saved;
  }

  /** The self-profile update (`cleanUser.Update(false)`) — zero fields skipped. */
  async updateSelfProfile(userId: number, username: string, displayName: string): Promise<void> {
    await this.main.$transaction(async (tx) => {
      const current = await tx.user.findFirst({
        where: { id: userId },
        select: { id: true },
      });
      if (!current) throw new UserNotFoundError();
      const data: { username?: string; display_name?: string } = {};
      if (username !== '') data.username = username;
      if (displayName !== '') data.display_name = displayName;
      if (Object.keys(data).length === 0) return;
      await tx.user.updateMany({ where: { id: userId }, data });
    });
    await publishUserCache(this.main, userId);
  }

  /**
   * `model/account_security.go:21` `ChangeUserPassword` — recheck the session,
   * password state and current password under the user lock, then bump the
   * auth version. Throws Go's error texts; the controller maps them through
   * `writeSecurityOperationError`.
   */
  async changeUserPassword(
    identity: AuthSessionIdentity,
    newPassword: string,
    originalPassword: string,
    firstPassword: boolean,
  ): Promise<void> {
    const hash = await hashAccountPassword(newPassword);
    await this.main.$transaction(async (tx) => {
      await validateAuthSessionWithTx(tx, this.engine, identity);
      const current = await tx.user.findFirst({
        where: { id: identity.userId },
        select: { password: true },
      });
      if (!current) throw new UserNotFoundError();
      if (firstPassword !== (current.password === '')) {
        throw new Error('Password settings have changed. Reload the page and try again.');
      }
      if (!firstPassword && !validateArgon2AccountPassword(originalPassword, current.password)) {
        throw new Error('Current password is incorrect.');
      }
      if (current.password !== '' && validateArgon2AccountPassword(newPassword, current.password)) {
        throw new Error('New password must be different from current password');
      }
      await incrementUserAuthVersionWithTx(tx, this.engine, identity.userId);
      await tx.user.updateMany({
        where: { id: identity.userId },
        data: { password: hash },
      });
    });
    await publishUserCache(this.main, identity.userId);
  }

  /** `controller/user.go` GetAffCode's `user.Update(false)` — aff_code only. */
  async ensureAffCode(userId: number): Promise<string> {
    const user = await this.main.user.findFirst({
      where: { id: userId, deleted_at: null },
      select: { id: true, aff_code: true },
    });
    if (!user) throw new UserNotFoundError();
    if (user.aff_code !== '') return user.aff_code;
    const affCode = randomAlphanumeric(4);
    await this.main.user.updateMany({
      where: { id: userId },
      data: { aff_code: affCode },
    });
    return affCode;
  }

  /**
   * `model/user.go:587` `TransferAffQuotaToQuota` — the minimum-transfer check
   * runs before the lock, then the row lock re-reads `aff_quota` so a concurrent
   * settlement cannot be overwritten.
   */
  async transferAffQuota(userId: number, quota: number): Promise<void> {
    if (quota < quotaPerUnit.value) {
      throw newMessage('Minimum transfer quota is {{min}}!', {
        min: formatQuota(quotaFromFloat(quotaPerUnit.value)),
      });
    }
    await this.main.$transaction(async (tx) => {
      await lockForUpdate(tx, this.engine, 'users', 'id = ?', [userId]);
      const user = await tx.user.findFirst({
        where: { id: userId },
        select: { id: true, quota: true, aff_quota: true },
      });
      if (!user) throw new UserNotFoundError();
      if (Number(user.aff_quota) < quota) throw newMessage('Invitation quota is insufficient!');
      await tx.user.updateMany({
        where: { id: userId },
        data: {
          quota: BigInt(user.quota + BigInt(quota)),
          aff_quota: BigInt(user.aff_quota - BigInt(quota)),
        },
      });
    });
  }

  /**
   * `controller/user_quota.go` ManageUser add_quota → `AdjustUserQuota`.
   */
  async adjustUserQuota(
    userId: number,
    operatorRole: number,
    mode: string,
    value: number,
  ): Promise<UserQuotaAdjustment> {
    if (userId <= 0 || (mode !== 'add' && mode !== 'subtract' && mode !== 'override')) {
      throw new UserQuotaAdjustmentInvalidError();
    }
    if (mode !== 'override' && value <= 0) {
      throw new UserQuotaAdjustmentInvalidError();
    }
    if (value > MAX_WALLET_QUOTA || value < -MAX_WALLET_QUOTA) {
      throw newMessage('Wallet quota limit exceeded');
    }
    const adjustment = await this.main.$transaction(async (tx) => {
      await lockForUpdate(tx, this.engine, 'users', 'id = ?', [userId]);
      const user = await tx.user.findFirst({
        where: { id: userId },
        select: { id: true, username: true, role: true, quota: true },
      });
      if (!user) throw new UserNotFoundError();
      if (operatorRole !== ROLE_ROOT_USER && operatorRole <= user.role) {
        throw new UserQuotaPermissionError();
      }
      const current = Number(user.quota);
      if (current > MAX_WALLET_QUOTA || current < -MAX_WALLET_QUOTA) {
        throw newMessage('Wallet quota limit exceeded');
      }
      let target = value;
      if (mode === 'add') target = current + value;
      if (mode === 'subtract') target = current - value;
      const after = walletQuotaFromDecimalStrict(target);
      if (after !== current) {
        await tx.user.updateMany({ where: { id: userId }, data: { quota: BigInt(after) } });
      }
      return { userId: user.id, username: user.username, before: current, after };
    });
    // `model/user_quota_adjustment.go:79`: only the committed difference is
    // applied to the cache, so an outstanding relay reservation is not lost. A
    // failure is logged because the database already holds the new balance.
    const delta = adjustment.after - adjustment.before;
    if (delta !== 0) {
      try {
        await authCachePort()?.incrQuota(adjustment.userId, delta);
      } catch (error: unknown) {
        sysError(
          logText(
            'failed to sync manual quota adjustment for user %d: %s',
            userId,
            error instanceof Error ? error.message : String(error),
          ),
        );
      }
    }
    return adjustment;
  }

  /**
   * `controller/user.go:955` `user.delete(nil)` for ManageUser delete — bump the
   * auth version, drop the user's access tokens, soft-delete the row, then
   * revoke the browser sessions. Returns the revoked access-token count.
   */
  async softDeleteUser(userId: number): Promise<number> {
    const { revoked, authVersion } = await this.main.$transaction(async (tx) => {
      const nextAuthVersion = await incrementUserAuthVersionWithTx(tx, this.engine, userId);
      const revokedAccessTokens = await deleteUserAccessTokensWithTx(tx, userId);
      await tx.user.updateMany({
        where: { id: userId, deleted_at: null },
        data: { deleted_at: new Date() },
      });
      return { revoked: revokedAccessTokens, authVersion: nextAuthVersion };
    });
    // The row is now invisible to a metadata refresh, so the tombstone is the
    // committed version itself; it fences every snapshot taken before the delete.
    await publishCommittedUserAuthVersion(userId, authVersion);
    await revokeAllUserSessions(this.main, this.engine, userId, 'user_deleted');
    await invalidateUserCache(userId);
    return revoked;
  }

  /**
   * `model/user.go:950` `DeleteUserForSession` — the self-deletion path with the
   * session validated inside the transaction and the root guard.
   */
  async deleteUserForSession(identity: AuthSessionIdentity): Promise<number> {
    const { revoked, authVersion } = await this.main.$transaction(async (tx) => {
      await validateAuthSessionWithTx(tx, this.engine, identity);
      const row = await tx.user.findFirst({
        where: { id: identity.userId },
        select: { role: true },
      });
      if (!row) throw new UserNotFoundError();
      if (row.role === ROLE_ROOT_USER) {
        throw newMessage('Cannot delete super administrator account');
      }
      const nextAuthVersion = await incrementUserAuthVersionWithTx(tx, this.engine, identity.userId);
      const revokedAccessTokens = await deleteUserAccessTokensWithTx(tx, identity.userId);
      await tx.user.updateMany({
        where: { id: identity.userId, deleted_at: null },
        data: { deleted_at: new Date() },
      });
      return { revoked: revokedAccessTokens, authVersion: nextAuthVersion };
    });
    await publishCommittedUserAuthVersion(identity.userId, authVersion);
    await revokeAllUserSessions(this.main, this.engine, identity.userId, 'user_deleted');
    await invalidateUserCache(identity.userId);
    return revoked;
  }

  /**
   * `model/user.go:996` `HardDelete` — bump the auth version, delete access
   * tokens, purge authentication data, then hard-delete the row.
   */
  async hardDeleteUser(userId: number): Promise<number> {
    const { revoked, authVersion } = await this.main.$transaction(async (tx) => {
      const nextAuthVersion = await incrementUserAuthVersionWithTx(tx, this.engine, userId);
      const revokedAccessTokens = await deleteUserAccessTokensWithTx(tx, userId);
      await tx.externalIdentityClaim.deleteMany({ where: { user_id: userId } });
      await tx.twoFABackupCode.deleteMany({ where: { user_id: userId } });
      await tx.twoFA.deleteMany({ where: { user_id: userId } });
      await tx.userSession.deleteMany({ where: { user_id: userId } });
      await tx.authFlow.deleteMany({ where: { user_id: userId } });
      await tx.passkeyCredential.deleteMany({ where: { user_id: userId } });
      await tx.token.deleteMany({ where: { user_id: userId } });
      await tx.userOAuthBinding.deleteMany({ where: { user_id: userId } });
      await tx.user.deleteMany({ where: { id: userId } });
      return { revoked: revokedAccessTokens, authVersion: nextAuthVersion };
    });
    // The row is gone, so the cache can only be told the version and dropped;
    // Go logs each of these because the deletion itself already succeeded.
    try {
      await publishCommittedUserAuthVersion(userId, authVersion);
    } catch (error: unknown) {
      sysError(
        logText(
          'failed to publish auth tombstone after hard deleting user %d: %s',
          userId,
          error instanceof Error ? error.message : String(error),
        ),
      );
    }
    await revokeAllUserSessions(this.main, this.engine, userId, 'user_deleted').catch(() => undefined);
    try {
      await invalidateUserCache(userId);
    } catch (error: unknown) {
      sysError(
        logText(
          'failed to invalidate user cache after hard deleting user %d: %s',
          userId,
          error instanceof Error ? error.message : String(error),
        ),
      );
    }
    return revoked;
  }

  /** `model/user.go:907` `ClearBinding`. */
  async clearUserBinding(userId: number, bindingType: string): Promise<void> {
    if (userId === 0) throw new Error('user id is empty');
    const columnMap: Record<string, string> = {
      email: 'email',
      github: 'github_id',
      discord: 'discord_id',
      oidc: 'oidc_id',
      wechat: 'wechat_id',
      telegram: 'telegram_id',
      linuxdo: 'linux_do_id',
    };
    const column = columnMap[bindingType];
    if (column === undefined) throw new Error('invalid binding type');
    await this.main.$transaction(async (tx) => {
      await tx.user.updateMany({ where: { id: userId }, data: { [column]: '' } });
      if (bindingType === EXTERNAL_IDENTITY_PROVIDER_TELEGRAM) {
        await tx.externalIdentityClaim.deleteMany({
          where: { provider: EXTERNAL_IDENTITY_PROVIDER_TELEGRAM, user_id: userId },
        });
      }
    });
    // `model/user.go:943`: the binding columns are cached fields, so the cleared
    // row is republished rather than dropped.
    await publishUserCache(this.main, userId);
  }

  /** `controller/custom_oauth.go:436` — bindings joined with provider rows. */
  async userOAuthBindings(userId: number): Promise<Record<string, unknown>[]> {
    const bindings = await this.main.userOAuthBinding.findMany({
      where: { user_id: userId },
      select: { provider_id: true, provider_user_id: true },
    });
    const response: Record<string, unknown>[] = [];
    for (const binding of bindings) {
      const provider = await this.main.customOAuthProvider.findFirst({
        where: { id: binding.provider_id },
        select: { name: true, slug: true, icon: true },
      });
      // Go's `continue`: a binding whose provider row is missing is skipped.
      if (!provider) continue;
      response.push({
        provider_id: binding.provider_id,
        provider_name: provider.name,
        provider_slug: provider.slug,
        provider_icon: provider.icon,
        provider_user_id: binding.provider_user_id,
      });
    }
    return response;
  }

  /** `model.DeleteUserOAuthBinding` used by the admin unbind route. */
  async deleteUserOAuthBinding(userId: number, providerId: number): Promise<void> {
    await this.main.userOAuthBinding.deleteMany({
      where: { user_id: userId, provider_id: providerId },
    });
  }

  /** `model/twofa.go:340` `GetTwoFAStats` — default scopes exclude soft-deleted. */
  async twoFAStats(): Promise<{ total_users: number; enabled_users: number; enabled_rate: string }> {
    const totalUsers = await this.main.user.count({ where: { deleted_at: null } });
    const enabledUsers = await this.main.twoFA.count({
      where: { is_enabled: true, deleted_at: null },
    });
    const enabledRate = totalUsers > 0 ? (enabledUsers / totalUsers) * 100 : 0;
    return {
      total_users: totalUsers,
      enabled_users: enabledUsers,
      enabled_rate: `${enabledRate.toFixed(1)}%`,
    };
  }

  /** `model/twofa.go:239` `DisableTwoFAWithAuthVersion`. */
  async disableTwoFA(userId: number): Promise<void> {
    await this.main.$transaction(async (tx) => {
      await lockForUpdate(tx, this.engine, 'users', 'id = ?', [userId]);
      const user = await tx.user.findFirst({ where: { id: userId }, select: { id: true } });
      if (!user) throw new UserNotFoundError();
      const twoFA = await tx.twoFA.findFirst({
        where: { user_id: userId, is_enabled: true },
        select: { id: true },
      });
      if (!twoFA) throw newMessage('Two-factor authentication is not enabled.');
      await incrementUserAuthVersionWithTx(tx, this.engine, userId);
      await tx.twoFABackupCode.deleteMany({ where: { user_id: userId } });
      await tx.twoFA.deleteMany({ where: { id: twoFA.id } });
    });
    await publishUserCache(this.main, userId);
  }

  /**
   * `model/topup.go:450` `ManualCompleteTopUp(tradeNo, callerIp)` — row-locked,
   * idempotent for already-successful orders, quota computed from Money (Stripe)
   * or Amount × QuotaPerUnit with the strict wallet bound, then the top-up log.
   */
  async manualCompleteTopUp(tradeNo: string, callerIp: string): Promise<void> {
    if (tradeNo === '') throw newMessage('Order number not provided');
    let userId = 0;
    let quotaToAdd = 0;
    let payMoney = 0;
    let paymentMethod = '';
    await this.main.$transaction(async (tx) => {
      // `lockForUpdate` emits FOR UPDATE on MySQL/PostgreSQL and skips SQLite.
      await lockForUpdate(tx, this.engine, 'top_ups', 'trade_no = ?', [tradeNo]);
      const row = await tx.topUp.findFirst({ where: { trade_no: tradeNo } });
      if (!row) throw newMessage('Top-up order does not exist');
      if (row.status === TOP_UP_STATUS_SUCCESS) return;
      if (row.status !== TOP_UP_STATUS_PENDING) {
        throw newMessage('Order is not pending payment and cannot be completed');
      }
      const credited = row.payment_provider === PAYMENT_PROVIDER_STRIPE
        ? walletQuotaFromDecimalStrict(row.money * quotaPerUnit.value)
        : walletQuotaFromDecimalStrict(Number(row.amount) * quotaPerUnit.value);
      if (credited <= 0) throw newMessage('Invalid top-up quota');
      await tx.topUp.update({
        where: { id: row.id },
        data: {
          complete_time: BigInt(Math.floor(Date.now() / 1000)),
          status: TOP_UP_STATUS_SUCCESS,
        },
      });
      // `creditTopUpQuota`: the atomic conditional update also re-checks the
      // wallet bound at write time.
      const creditedQuota = await tx.user.updateMany({
        where: { id: Number(row.user_id), quota: { lte: BigInt(MAX_WALLET_QUOTA - credited) } },
        data: { quota: { increment: BigInt(credited) } },
      });
      if (creditedQuota.count === 0) {
        throw newMessage('Wallet quota limit exceeded');
      }
      userId = Number(row.user_id);
      quotaToAdd = credited;
      payMoney = row.money;
      paymentMethod = row.payment_method;
    });
    // `syncCreditUserQuotaCache` — no Redis cache in this port; nothing to sync.
    const content = `Administrator completed the order, amount added: ${quotaToAdd}, payment amount: ${payMoney.toFixed(6)}`;
    await this.recordUserLogRow(userId, 1, content, {
      server_ip: '',
      caller_ip: callerIp,
      payment_method: paymentMethod,
      callback_payment_method: 'admin',
    });
  }

  /**
   * `controller/group.go:26` `GetUserGroups` data — the usable-groups map with
   * per-group ratio and description, plus the `auto` group.
   */
  async userGroups(userId: number): Promise<Record<string, { ratio: number | string; desc: string }>> {
    const settings = await loadGroupSettings(this.main);
    let userGroup = '';
    if (userId > 0) {
      const row = await this.main.user.findFirst({
        where: { id: userId },
        select: { group: true },
      });
      userGroup = row?.group ?? '';
    }
    const usable = userUsableGroups(userGroup, settings);
    const descriptions = usableGroupDescriptions(userGroup, settings);
    const data: Record<string, { ratio: number | string; desc: string }> = {};
    for (const groupName of Object.keys(settings.ratios)) {
      if (!usable.has(groupName)) continue;
      data[groupName] = {
        ratio: groupRatio(userGroup, groupName, settings),
        desc: descriptions[groupName] ?? groupName,
      };
    }
    if (usable.has('auto')) {
      data['auto'] = {
        ratio: 'auto',
        desc: descriptions['auto'] ?? 'auto',
      };
    }
    return data;
  }

  /** `controller/user.go` GetUserModels data — distinct enabled models per group. */
  async userModels(userId: number, groupFilter: string): Promise<string[]> {
    const settings = await loadGroupSettings(this.main);
    const user = await this.main.user.findFirst({
      where: { id: userId },
      select: { group: true },
    });
    if (!user) throw new UserNotFoundError();
    const userGroup = user.group;
    const usable = userUsableGroups(userGroup, settings);
    let groupsToQuery: string[] = [];
    if (groupFilter === '') {
      groupsToQuery = [...usable];
    } else if (groupFilter === 'auto') {
      if (usable.has('auto')) {
        groupsToQuery = settings.autoGroups.filter((group) =>
          isSelectableGroup(userGroup, group, settings));
      }
    } else if (usable.has(groupFilter)) {
      groupsToQuery = [groupFilter];
    }
    const models: string[] = [];
    const seen = new Set<string>();
    for (const group of groupsToQuery) {
      const rows = await this.main.ability.findMany({
        where: { group, enabled: true },
        distinct: ['model'],
        select: { model: true },
      });
      for (const row of rows) {
        if (seen.has(row.model)) continue;
        seen.add(row.model);
        models.push(row.model);
      }
    }
    return models;
  }

  /** `model/user.go:185` `UpdateUserSetting` — replace the setting column. */
  async updateUserSetting(userId: number, setting: string): Promise<void> {
    await this.main.user.updateMany({ where: { id: userId }, data: { setting } });
    // `model/user.go:197`: the setting column is part of the signed snapshot.
    await publishUserCache(this.main, userId);
  }
}

/**
 * The description map `service.GetUserUsableGroups` builds: configured usable
 * groups, adjusted by the user group's special entries, with the user's own
 * group appended as "User group" when missing.
 */
function usableGroupDescriptions(
  userGroup: string,
  settings: GroupSettings,
): Record<string, string> {
  const groups = new Map(Object.entries(settings.usableGroups));
  const special = settings.specialUsableGroups[userGroup] ?? {};
  for (const [name, description] of Object.entries(special)) {
    if (name.startsWith('-:')) groups.delete(name.slice(2));
    else if (name.startsWith('+:')) groups.set(name.slice(2), description);
    else groups.set(name, description);
  }
  if (userGroup !== '' && !groups.has(userGroup)) groups.set(userGroup, 'User group');
  return Object.fromEntries(groups);
}

export type { AuthSessionIdentity };
