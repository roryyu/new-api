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
 * Port of the console-facing API-token store: the read, write and search
 * helpers of `model/token.go` as the token handlers in `controller/token.go`
 * drive them, plus the two key helpers they rely on — `common.GenerateKey`
 * (`common/utils.go:229`) for relay keys and `model/token.go:67` `MaskTokenKey`
 * for the masked views every list/get response returns.
 *
 * Go keeps a Redis snapshot of relay tokens (`model/token_kv_cache.go`) and
 * invalidates it on every mutation. The Node relay access
 * (`src/service/relay-access.ts`) re-reads the row inside its authentication
 * transaction instead, so a write here is visible to the relay on the next
 * request and there is no cache to invalidate and no sync topic to bump.
 */

import { randomInt } from 'node:crypto';
import { Injectable } from '@nestjs/common';

import { Prisma, type Token } from '../../generated/sqlite';

import { quotaPerUnit, TOKEN_STATUS_ENABLED, TOKEN_STATUS_EXPIRED, TOKEN_STATUS_EXHAUSTED } from '../common/constants';
import { marshal, unmarshal } from '../common/json';
import { logText } from '../common/log-text';
import { messageText, newMessage, type Message } from '../common/message';
import { MAX_WALLET_QUOTA, walletQuotaFromDecimalStrict } from '../common/quota-math';
import { sysError } from '../common/sys-log';
import { DatabaseService } from '../db/database';
import { formatQuota } from '../logger/logger';
import { getMaxUserTokens } from '../setting/operation-setting/token-setting';
import { filterTokenAutoGroups, isSelectableGroup, loadGroupSettings } from '../setting/ratio-setting/group';

/**
 * `model/errors.go` reads a `*common.Message` through `errors.As`, so the
 * handlers render `message_key`/`message_params` for translation. The service
 * carries the Message on the error; the controller passes `error.detail` to
 * `apiError`, which reproduces Go's `ApiError` body exactly.
 */
export class TokenOperationError extends Error {
  constructor(readonly detail: Message) {
    super(messageText(detail));
    this.name = 'TokenOperationError';
  }
}

/** `common/utils.go:227` `keyChars` — the alphabet `common.GenerateKey` draws from. */
const KEY_CHARS = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';

const TOKEN_KEY_LENGTH = 48;

/** `common/utils.go:237` `GenerateRandomCharsKey(48)` — uniform per-character draws. */
export function generateTokenKey(): string {
  let key = '';
  for (let index = 0; index < TOKEN_KEY_LENGTH; index += 1) {
    key += KEY_CHARS[randomInt(KEY_CHARS.length)];
  }
  return key;
}

/** `model/token.go:67` `MaskTokenKey` — byte lengths over an ASCII alphabet. */
export function maskTokenKey(key: string): string {
  if (key === '') return '';
  if (key.length <= 4) return '*'.repeat(key.length);
  if (key.length <= 8) return `${key.slice(0, 2)}****${key.slice(-2)}`;
  return `${key.slice(0, 4)}**********${key.slice(-4)}`;
}

/** `common/constants.go:64` `ItemsPerPage`, the default page size. */
const ITEMS_PER_PAGE = 10;

/** `common/page_info.go:9` `PageInfo`, with the JSON keys the console reads. */
export interface PageInfo {
  page: number;
  page_size: number;
  total: number;
  items: unknown[];
}

/** `strconv.Atoi` on a query value: `null` when it is not an integer literal. */
function goAtoi(value: unknown): number | null {
  if (typeof value !== 'string' || !/^[-+]?[0-9]+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

/** `common/page_info.go:41` `GetPageQuery`, including its `ps`/`size` fallbacks. */
export function getPageQuery(query: Record<string, unknown>): PageInfo {
  let page = goAtoi(query['p']) ?? 0;
  let pageSize = goAtoi(query['page_size']) ?? 0;
  if (page < 1) page = page !== 0 ? page : 1;
  if (pageSize === 0) {
    pageSize = goAtoi(query['ps']) ?? 0;
    if (pageSize === 0) pageSize = goAtoi(query['size']) ?? 0;
    if (pageSize === 0) pageSize = ITEMS_PER_PAGE;
  }
  if (pageSize > 100) pageSize = 100;
  return { page, page_size: pageSize, total: 0, items: [] };
}

/**
 * The `tokenResponse` the Go handlers build (`controller/token.go:42`): the
 * masked token row plus the decoded `auto_groups`. Go's column is `json:"-"`
 * and the response field is `null` for none. `model/token.go:39` declares the
 * JSON key set; `DeletedAt` carries no tag, so gorm's `DeletedAt.MarshalJSON`
 * renders it as `null` for every row these views can show.
 */
export interface TokenView {
  id: number;
  user_id: number;
  key: string;
  status: number;
  name: string;
  created_time: number;
  accessed_time: number;
  expired_time: number;
  remain_quota: number;
  unlimited_quota: boolean;
  model_limits_enabled: boolean;
  model_limits: string;
  allow_ips: string | null;
  used_quota: number;
  group: string;
  cross_group_retry: boolean;
  auto_groups: string[] | null;
  DeletedAt: string | null;
  allow_user_quota_query: boolean;
}

/** `controller/token.go:21` `tokenAutoGroupsInput` — presence distinguishes an explicit `null` from an absent field. */
export interface TokenAutoGroupsInput {
  set: boolean;
  groups: string[] | null;
}

/** The fields `controller/token.go:35` `tokenRequest` binds from the console. */
export interface TokenRequestBody {
  id: number;
  name: string;
  status: number;
  expired_time: number;
  remain_quota: number;
  unlimited_quota: boolean;
  model_limits_enabled: boolean;
  model_limits: string;
  allow_ips: string | null;
  group: string;
  cross_group_retry: boolean;
  allow_user_quota_query: boolean | null;
  auto_groups: TokenAutoGroupsInput;
}

function tokenView(token: Token): TokenView {
  let autoGroups: string[] | null = null;
  if (token.auto_groups !== '') {
    try {
      const parsed = unmarshal(token.auto_groups);
      if (!Array.isArray(parsed) || parsed.some((entry) => typeof entry !== 'string')) {
        throw new Error('auto groups must be a JSON string array');
      }
      autoGroups = (parsed as string[]).length === 0 ? null : parsed as string[];
    } catch (error) {
      sysError(logText(
        'failed to parse auto groups for token %d: %v',
        token.id,
        error instanceof Error ? error.message : String(error),
      ));
      autoGroups = null;
    }
  }
  return {
    id: token.id,
    user_id: token.user_id,
    key: maskTokenKey(token.key),
    status: token.status,
    name: token.name,
    created_time: Number(token.created_time),
    accessed_time: Number(token.accessed_time),
    expired_time: Number(token.expired_time),
    remain_quota: Number(token.remain_quota),
    unlimited_quota: token.unlimited_quota,
    model_limits_enabled: token.model_limits_enabled,
    model_limits: token.model_limits,
    allow_ips: token.allow_ips,
    used_quota: Number(token.used_quota),
    group: token.group,
    cross_group_retry: token.cross_group_retry,
    auto_groups: autoGroups,
    DeletedAt: token.deleted_at === null ? null : token.deleted_at.toISOString().replace('.000Z', 'Z'),
    allow_user_quota_query: token.allow_user_quota_query,
  };
}

/** `controller/token.go:47` `maxTokenQuota` — `WalletQuotaFromDecimalStrict(1e9 × QuotaPerUnit)`. */
function maxTokenQuota(): number {
  try {
    return walletQuotaFromDecimalStrict(1_000_000_000 * quotaPerUnit.value);
  } catch {
    return MAX_WALLET_QUOTA;
  }
}

/**
 * `model/token.go:124` `sanitizeLikePattern` — escapes `!` and `_` with the
 * `!` escape character, which every supported database accepts after
 * `ESCAPE '!'`, then applies `validateLikePattern`'s wildcard budget
 * (`model/token.go:138`).
 */
function sanitizeLikePattern(input: string): string {
  const escaped = input.replaceAll('!', '!!').replaceAll('_', '!_');
  if (escaped.includes('%%')) {
    throw new TokenOperationError(newMessage('The search pattern cannot contain consecutive % wildcards'));
  }
  const wildcards = escaped.split('%').length - 1;
  if (wildcards > 2) {
    throw new TokenOperationError(newMessage('The search pattern can contain at most 2 % wildcards'));
  }
  if (wildcards > 0 && Buffer.byteLength(escaped.replaceAll('%', '')) < 2) {
    throw new TokenOperationError(newMessage('Fuzzy search keywords must be at least 2 characters long'));
  }
  return escaped;
}

function currentSeconds(): bigint {
  return BigInt(Math.floor(Date.now() / 1000));
}

@Injectable()
export class TokenAdminService {
  constructor(private readonly database: DatabaseService) {}

  /** `model/token.go:443` `CountUserTokens`. */
  async countUserTokens(userId: number): Promise<number> {
    return this.database.main.token.count({ where: { user_id: userId, deleted_at: null } });
  }

  /** `controller/token.go:132` `GetAllTokens` + `model/token.go:110` `GetAllUserTokens`. */
  async listTokens(userId: number, pageInfo: PageInfo): Promise<PageInfo> {
    const startIdx = (pageInfo.page - 1) * pageInfo.page_size;
    const tokens = await this.database.main.token.findMany({
      where: { user_id: userId, deleted_at: null },
      orderBy: { id: 'desc' },
      // A negative GORM `Limit` omits the clause; a negative `Offset` is dropped.
      skip: startIdx > 0 ? startIdx : 0,
      take: pageInfo.page_size > 0 ? pageInfo.page_size : undefined,
    });
    // Go ignores the count error (`total, _ :=`), which leaves the zero value.
    const total = await this.countUserTokens(userId).catch(() => 0);
    return { ...pageInfo, total, items: tokens.map(tokenView) };
  }

  /** `controller/token.go:146` `SearchTokens` + `model/token.go:163` `SearchUserTokens`. */
  async searchTokens(userId: number, keyword: string, tokenQuery: string, pageInfo: PageInfo): Promise<PageInfo> {
    // `model/token.go:161` `searchHardLimit` clamps the page the model receives.
    let limit = pageInfo.page_size;
    if (limit <= 0 || limit > 100) limit = 100;
    let offset = (pageInfo.page - 1) * pageInfo.page_size;
    if (offset < 0) offset = 0;

    const tokenKey = tokenQuery.startsWith('sk-') ? tokenQuery.slice(3) : tokenQuery;

    // `model/token.go:176` — over-quota users may not fuzz-search at all.
    const maxTokens = getMaxUserTokens();
    const hasFuzzy = keyword.includes('%') || tokenKey.includes('%');
    if (hasFuzzy) {
      let count: number;
      try {
        count = await this.countUserTokens(userId);
      } catch (error) {
        sysError(logText(
          'failed to count user tokens: %s',
          error instanceof Error ? error.message : String(error),
        ));
        throw new TokenOperationError(newMessage('Failed to get the token count'));
      }
      if (count > maxTokens) {
        throw new TokenOperationError(newMessage(
          'Token count exceeds the limit. Only exact search is allowed, do not use the % wildcard',
        ));
      }
    }

    // The filters stay SQL LIKE with Go's `ESCAPE '!'`, because a user-supplied
    // `%` is a real wildcard and its case rules are the database's own — the
    // same statement Go runs on all three engines (`model/token.go:190-206`).
    const engine = this.database.mainSource.engine;
    const column = (name: string): Prisma.Sql =>
      Prisma.raw(engine === 'postgres' ? `"${name}"` : `\`${name}\``);
    const conditions: Prisma.Sql[] = [
      Prisma.sql`user_id = ${userId}`,
      Prisma.raw('deleted_at IS NULL'),
    ];
    if (keyword !== '') {
      conditions.push(Prisma.sql`${column('name')} LIKE ${sanitizeLikePattern(keyword)} ESCAPE '!'`);
    }
    if (tokenKey !== '') {
      conditions.push(Prisma.sql`${column('key')} LIKE ${sanitizeLikePattern(tokenKey)} ESCAPE '!'`);
    }
    const where = Prisma.join(conditions, ' AND ');
    try {
      // The count is capped by `maxTokens` exactly as Go caps the COUNT clause
      // (`model/token.go:209`), so an over-quota user cannot force a full scan.
      const countRows = await this.database.main.$queryRaw<Array<{ total: number | bigint }>>(
        Prisma.sql`SELECT COUNT(*) AS total FROM tokens WHERE ${where}`,
      );
      const total = Math.min(Number(countRows[0]?.total ?? 0), maxTokens);
      const matches = await this.database.main.$queryRaw<Array<{ id: number }>>(
        Prisma.sql`SELECT id FROM tokens WHERE ${where} ORDER BY id DESC LIMIT ${limit} OFFSET ${offset}`,
      );
      const tokens = matches.length === 0
        ? []
        : await this.database.main.token.findMany({ where: { id: { in: matches.map((entry) => entry.id) } } });
      // The id query is ordered; `findMany({ where: { id: { in: ... } } })` is
      // not, so restore Go's `id desc` order.
      tokens.sort((left, right) => right.id - left.id);
      return { ...pageInfo, total, items: tokens.map(tokenView) };
    } catch (error) {
      if (error instanceof TokenOperationError) throw error;
      sysError(logText(
        'failed to search tokens: %s',
        error instanceof Error ? error.message : String(error),
      ));
      throw new TokenOperationError(newMessage('Failed to search tokens'));
    }
  }

  /** `controller/token.go:163` `GetToken` + `model/token.go:264` `GetTokenByIds`. */
  async getToken(id: number, userId: number): Promise<TokenView> {
    return tokenView(await this.getTokenRow(id, userId));
  }

  /**
   * `controller/token.go:190` `GetTokenKey` — the unmasked key the owner may
   * re-read behind the critical rate limit. Only the id and name reach audit.
   */
  async getTokenKey(id: number, userId: number): Promise<{ id: number; name: string; key: string }> {
    if (id === 0 || userId === 0) {
      throw new TokenOperationError(newMessage('Token ID or user ID is empty'));
    }
    const token = await this.database.main.token.findFirst({
      where: { id, user_id: userId, deleted_at: null },
      select: { id: true, name: true, key: true },
    });
    if (token === null) throw new Error('record not found');
    return { id: token.id, name: token.name, key: token.key };
  }

  /** `controller/token.go:178` `GetTokenAutoGroups` + `service/group.go` `GetUserAutoGroup`. */
  async autoGroupCatalog(userGroup: string): Promise<{ groups: string[]; max_count: number }> {
    const settings = await loadGroupSettings(this.database.main);
    return {
      groups: filterTokenAutoGroups(userGroup, settings.autoGroups, settings),
      max_count: settings.maxTokenAutoGroups,
    };
  }

  /** `controller/token.go:82` `getTokenRequestUserGroup`'s database fallback. */
  async requestUserGroup(userId: number, contextGroup: string): Promise<string> {
    if (contextGroup !== '') return contextGroup;
    const user = await this.database.main.user.findFirst({
      where: { id: userId, deleted_at: null },
      select: { group: true },
    });
    if (user === null) throw new Error('record not found');
    return user.group;
  }

  /**
   * `controller/token.go:92` `setTokenAutoGroups` — validates the group list
   * against the caller's usable groups and returns the stored JSON value
   * (`model/token.go:50` `SetAutoGroups` stores `''` for none).
   */
  private async resolveAutoGroups(userGroup: string, groups: string[] | null): Promise<string> {
    if (groups === null || groups.length === 0) return '';
    const settings = await loadGroupSettings(this.database.main);
    if (groups.length > settings.maxTokenAutoGroups) {
      throw new TokenOperationError(newMessage('A token can select at most {{max}} Auto groups', {
        max: settings.maxTokenAutoGroups,
      }));
    }
    const seen = new Set<string>();
    for (const group of groups) {
      if (seen.has(group)) {
        throw new TokenOperationError(newMessage('Auto group {{group}} is duplicated', { group }));
      }
      seen.add(group);
      if (!isSelectableGroup(userGroup, group, settings)) {
        throw new TokenOperationError(newMessage('Auto group {{group}} is unavailable or unauthorized', {
          group,
        }));
      }
    }
    return marshal(groups);
  }

  /** The quota-range half of `controller/token.go:299` `AddToken`. */
  private validateQuota(remainQuota: number, unlimitedQuota: boolean): void {
    if (!unlimitedQuota) {
      if (remainQuota < 0) {
        throw new TokenOperationError(newMessage('Quota value cannot be negative'));
      }
      const maxValue = maxTokenQuota();
      if (remainQuota > maxValue) {
        throw new TokenOperationError(newMessage('Quota value exceeds valid range, maximum is {{max}}', {
          max: formatQuota(maxValue),
        }));
      }
    }
  }

  /** `controller/token.go:299` `AddToken`. */
  async addToken(userId: number, userGroup: string, request: TokenRequestBody): Promise<{ id: number; name: string }> {
    if (Buffer.byteLength(request.name) > 50) {
      throw new TokenOperationError(newMessage('Token name is too long'));
    }
    this.validateQuota(request.remain_quota, request.unlimited_quota);
    const maxTokens = getMaxUserTokens();
    const count = await this.countUserTokens(userId);
    if (count >= maxTokens) {
      throw new TokenOperationError(newMessage('Maximum number of tokens reached ({{max}})', {
        max: maxTokens,
      }));
    }
    let autoGroups = '';
    let crossGroupRetry = request.cross_group_retry;
    if (request.group === 'auto') {
      autoGroups = await this.resolveAutoGroups(userGroup, request.auto_groups.groups);
    } else {
      crossGroupRetry = false;
    }
    const created = await this.database.main.token.create({
      data: {
        user_id: userId,
        name: request.name,
        key: generateTokenKey(),
        created_time: currentSeconds(),
        accessed_time: currentSeconds(),
        expired_time: BigInt(request.expired_time),
        remain_quota: BigInt(request.remain_quota),
        unlimited_quota: request.unlimited_quota,
        model_limits_enabled: request.model_limits_enabled,
        model_limits: request.model_limits,
        // Go's nil pointer with the `default:''` tag lets the database default
        // apply on insert, so an absent field is stored as `''` here and as
        // `NULL` on update (`model/token.go:319` `Update` writes it back).
        allow_ips: request.allow_ips ?? undefined,
        group: request.group,
        cross_group_retry: crossGroupRetry,
        auto_groups: autoGroups,
        allow_user_quota_query: request.allow_user_quota_query === null || request.allow_user_quota_query,
      },
    });
    return { id: created.id, name: created.name };
  }

  /**
   * `controller/token.go:402` `UpdateToken`. The enable guards and the audit
   * diff (`changed_fields`, or `from`/`to` for a status-only toggle) are the
   * handler's own contract with `middleware/audit.go:210`. The written column
   * set mirrors `model/token.go:319` `Update`'s `Select` list.
   */
  async updateToken(
    userId: number,
    userGroup: string,
    request: TokenRequestBody,
    statusOnly: boolean,
  ): Promise<{
    token: TokenView;
    changedFields: string[];
    statusFrom: number | null;
    statusTo: number | null;
  }> {
    if (Buffer.byteLength(request.name) > 50) {
      throw new TokenOperationError(newMessage('Token name is too long'));
    }
    this.validateQuota(request.remain_quota, request.unlimited_quota);
    const clean = await this.getTokenRow(request.id, userId);
    if (request.status === TOKEN_STATUS_ENABLED) {
      if (
        clean.status === TOKEN_STATUS_EXPIRED &&
        clean.expired_time <= currentSeconds() &&
        clean.expired_time !== -1n
      ) {
        throw new TokenOperationError(newMessage(
          'Token has expired and cannot be enabled. Please modify the expiration time or set it to never expire',
        ));
      }
      if (
        clean.status === TOKEN_STATUS_EXHAUSTED &&
        clean.remain_quota <= 0n &&
        !clean.unlimited_quota
      ) {
        throw new TokenOperationError(newMessage(
          'Token quota is exhausted and cannot be enabled. Please modify the remaining quota or set it to unlimited',
        ));
      }
    }

    let statusFrom: number | null = null;
    let statusTo: number | null = null;
    let data: Prisma.TokenUncheckedUpdateInput;
    if (statusOnly) {
      statusFrom = clean.status;
      statusTo = request.status;
      data = { status: request.status };
    } else {
      let autoGroups = clean.auto_groups;
      let crossGroupRetry = request.cross_group_retry;
      if (request.group !== 'auto') {
        crossGroupRetry = false;
        autoGroups = '';
      } else if (request.auto_groups.set) {
        autoGroups = await this.resolveAutoGroups(userGroup, request.auto_groups.groups);
      }
      data = {
        name: request.name,
        expired_time: BigInt(request.expired_time),
        remain_quota: BigInt(request.remain_quota),
        unlimited_quota: request.unlimited_quota,
        model_limits_enabled: request.model_limits_enabled,
        model_limits: request.model_limits,
        allow_ips: request.allow_ips ?? null,
        group: request.group,
        cross_group_retry: crossGroupRetry,
        auto_groups: autoGroups,
        ...(request.allow_user_quota_query !== null
          ? { allow_user_quota_query: request.allow_user_quota_query }
          : {}),
      };
    }
    const updated = await this.database.main.token.update({ where: { id: clean.id }, data });

    const changedFields: string[] = [];
    if (!statusOnly) {
      // `controller/token.go:483-504` — the audit allowlist, compared against
      // the pre-update snapshot.
      const changed: Array<[string, boolean]> = [
        ['name', clean.name !== updated.name],
        ['expired_time', clean.expired_time !== updated.expired_time],
        ['remain_quota', clean.remain_quota !== updated.remain_quota],
        ['unlimited_quota', clean.unlimited_quota !== updated.unlimited_quota],
        ['model_limits_enabled', clean.model_limits_enabled !== updated.model_limits_enabled],
        ['model_limits', clean.model_limits !== updated.model_limits],
        ['allow_ips', clean.allow_ips !== updated.allow_ips],
        ['allow_user_quota_query', clean.allow_user_quota_query !== updated.allow_user_quota_query],
        ['group', clean.group !== updated.group],
        ['cross_group_retry', clean.cross_group_retry !== updated.cross_group_retry],
        ['auto_groups', clean.auto_groups !== updated.auto_groups],
      ];
      for (const [field, changedField] of changed) {
        if (changedField) changedFields.push(field);
      }
    }
    return { token: tokenView(updated), changedFields, statusFrom, statusTo };
  }

  /** `controller/token.go:380` `DeleteToken` — the GORM soft delete. */
  async deleteToken(id: number, userId: number): Promise<{ id: number; name: string }> {
    const token = await this.getTokenRow(id, userId);
    await this.database.main.token.updateMany({
      where: { id: token.id },
      data: { deleted_at: new Date() },
    });
    return { id: token.id, name: token.name };
  }

  /** `controller/token.go:518` `DeleteTokenBatch` + `model/token.go:450` `BatchDeleteTokens`. */
  async deleteTokenBatch(ids: number[], userId: number): Promise<number> {
    if (ids.length === 0) {
      throw new TokenOperationError(newMessage('Token IDs cannot be empty'));
    }
    return this.database.main.$transaction(async (tx) => {
      const tokens = await tx.token.findMany({
        where: { user_id: userId, id: { in: ids }, deleted_at: null },
        select: { id: true },
      });
      await tx.token.updateMany({
        where: { user_id: userId, id: { in: ids }, deleted_at: null },
        data: { deleted_at: new Date() },
      });
      return tokens.length;
    });
  }

  /** `controller/token.go:544` `GetTokenKeysBatch` + `model/token.go:478` `GetTokenKeysByIds`. */
  async tokenKeys(ids: number[], userId: number): Promise<{ keys: Record<number, string>; returnedIds: number[] }> {
    const tokens = await this.database.main.token.findMany({
      where: { user_id: userId, id: { in: ids }, deleted_at: null },
      select: { id: true, key: true },
    });
    const keys: Record<number, string> = {};
    const returnedIds: number[] = [];
    for (const token of tokens) {
      keys[token.id] = token.key;
      returnedIds.push(token.id);
    }
    return { keys, returnedIds };
  }

  /** `model/token.go:264` `GetTokenByIds` — the shared row fetch for reads and writes. */
  private async getTokenRow(id: number, userId: number): Promise<Token> {
    if (id === 0 || userId === 0) {
      throw new TokenOperationError(newMessage('Token ID or user ID is empty'));
    }
    const token = await this.database.main.token.findFirst({
      where: { id, user_id: userId, deleted_at: null },
    });
    if (token === null) throw new Error('record not found');
    return token;
  }
}
