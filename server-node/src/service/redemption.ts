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
 * Port of the redemption-code control plane: the admin store of
 * `model/redemption.go` as `controller/redemption.go` drives it, and the
 * `Redeem` transaction (`model/redemption.go:136`) that the top-up endpoint
 * (`controller/user.go:1307`) calls. `model/topup.go:90` `creditTopUpQuota`
 * and the `RecordLog` top-up row (`model/log.go:149`) come with it, because
 * the credit and the receipt are part of the same redeem contract.
 *
 * The generated Prisma schema has no `count` column for redemptions — Go's
 * `Count` field is `gorm:"-:all"` and only binds request JSON — so the views
 * emit Go's `"count": 0` exactly. The `key` column is returned in full on the
 * admin endpoints, as Go does; only the top-up log keeps codes out of sight.
 */

import { randomInt, randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';

import { Prisma, type Redemption } from '../../generated/sqlite';

import { logText } from '../common/log-text';
import { marshal } from '../common/json';
import { messageText, newMessage, type Message } from '../common/message';
import { MAX_WALLET_QUOTA, validateWalletQuota } from '../common/quota-math';
import { sysError } from '../common/sys-log';
import { DatabaseService } from '../db/database';
import { quoteIdentifier, lockForUpdate } from '../model/sql-lock';
import { formatQuota } from '../logger/logger';
import { getPageQuery, type PageInfo } from './token-admin';
export { getPageQuery };

/** `common/constants.go:265-267` `RedemptionCodeStatus*`. */
export const REDEMPTION_CODE_STATUS_ENABLED = 1;
export const REDEMPTION_CODE_STATUS_DISABLED = 2;
export const REDEMPTION_CODE_STATUS_USED = 3;

/**
 * `model/errors.go:26` `ErrRedeemFailed` — every transaction failure collapses
 * into this sentinel, so a caller cannot tell which check rejected the code
 * (`controller/user.go:1309` relies on exactly that).
 */
export class RedemptionFailedError extends Error {
  constructor(readonly cause: unknown) {
    super('redeem.failed');
    this.name = 'RedemptionFailedError';
  }
}

/**
 * A `*common.Message` from the admin store, rendered by the controller the way
 * `common.ApiError` does.
 */
export class RedemptionOperationError extends Error {
  constructor(readonly detail: Message) {
    super(messageText(detail));
    this.name = 'RedemptionOperationError';
  }
}

/**
 * `controller/redemption.go:113` — an insert failure after some codes already
 * exist responds with the keys created so far under `data`.
 */
export class RedemptionInsertError extends Error {
  constructor(readonly keys: string[]) {
    super('Failed to create redemption code, please try again later');
    this.name = 'RedemptionInsertError';
  }
}

/** The fields `controller/redemption.go` binds from the console. */
export interface RedemptionRequestBody {
  id: number;
  name: string;
  status: number;
  quota: number;
  expired_time: number;
}

/** `common/utils.go:198` `GetUUID` — a UUIDv4 without dashes: 32 hex chars. */
export function generateRedemptionKey(): string {
  return randomUUID().replaceAll('-', '');
}

function currentSeconds(): bigint {
  return BigInt(Math.floor(Date.now() / 1000));
}

/**
 * The `model.Redemption` JSON Go returns on the admin endpoints
 * (`model/redemption.go:13`). `DeletedAt` carries no json tag, so gorm's
 * `DeletedAt.MarshalJSON` renders `null` for every row these views can show.
 */
export interface RedemptionView {
  id: number;
  user_id: number;
  key: string;
  status: number;
  name: string;
  quota: number;
  created_time: number;
  redeemed_time: number;
  count: number;
  used_user_id: number;
  DeletedAt: string | null;
  expired_time: number;
}

function redemptionView(redemption: Redemption): RedemptionView {
  return {
    id: redemption.id,
    user_id: redemption.user_id,
    key: redemption.key,
    status: redemption.status,
    name: redemption.name,
    quota: redemption.quota,
    created_time: Number(redemption.created_time),
    redeemed_time: Number(redemption.redeemed_time),
    // Go's `Count` field is `gorm:"-:all"` and never loaded from the database.
    count: 0,
    used_user_id: redemption.used_user_id,
    DeletedAt: redemption.deleted_at === null ? null : redemption.deleted_at.toISOString().replace('.000Z', 'Z'),
    expired_time: Number(redemption.expired_time),
  };
}

function redemptionOperationError(error: unknown): never {
  if (error instanceof RedemptionOperationError) throw error;
  sysError(logText(
    'redemption store failure: %s',
    error instanceof Error ? error.message : String(error),
  ));
  throw new Error(error instanceof Error ? error.message : String(error));
}

/** `controller/redemption.go:206` `validateExpiredTime`. */
function validateExpiredTime(expired: number): void {
  if (expired !== 0 && expired < Math.floor(Date.now() / 1000)) {
    throw new RedemptionOperationError(newMessage('Expiration time cannot be earlier than current time'));
  }
}

/** `model/topup.go:90` `creditTopUpQuota` — the atomic wallet-ceiling credit. */
async function creditTopUpQuota(
  tx: Prisma.TransactionClient,
  userId: number,
  creditedQuota: number,
): Promise<void> {
  if (creditedQuota <= 0 || creditedQuota > MAX_WALLET_QUOTA) {
    throw new Error('Invalid top-up quota');
  }
  const maxCurrentQuota = MAX_WALLET_QUOTA - creditedQuota;
  const credited = await tx.user.updateMany({
    where: { id: userId, quota: { lte: maxCurrentQuota } },
    data: { quota: { increment: creditedQuota } },
  });
  if (credited.count === 1) return;
  const users = await tx.user.count({ where: { id: userId } });
  if (users === 0) throw new Error('record not found');
  throw new Error('Top-up quota limit exceeded');
}

/**
 * `model/log.go:149` `RecordLog` for `LogTypeTopup` — the `logs` row Go writes
 * after a successful redeem, with `content_parts` under the public scope of
 * `LogOther` (`model/log_other.go:82`).
 */
const LOG_TYPE_TOPUP = 1n;

@Injectable()
export class RedemptionService {
  constructor(private readonly database: DatabaseService) {}

  /** `controller/redemption.go:16` `GetAllRedemptions` + `model/redemption.go:28`. */
  async listRedemptions(pageInfo: PageInfo): Promise<PageInfo> {
    try {
      const total = await this.database.main.redemption.count({ where: { deleted_at: null } });
      const startIdx = (pageInfo.page - 1) * pageInfo.page_size;
      const redemptions = await this.database.main.redemption.findMany({
        where: { deleted_at: null },
        orderBy: { id: 'desc' },
        skip: startIdx > 0 ? startIdx : 0,
        take: pageInfo.page_size > 0 ? pageInfo.page_size : undefined,
      });
      return { ...pageInfo, total, items: redemptions.map(redemptionView) };
    } catch (error) {
      return redemptionOperationError(error);
    }
  }

  /**
   * `controller/redemption.go:29` `SearchRedemptions` + `model/redemption.go:62`.
   * The name filter is a raw LIKE with the keyword appended `%`, unescaped —
   * Go does not sanitize here, so a `%` in the keyword stays a wildcard.
   */
  async searchRedemptions(keyword: string, status: string, pageInfo: PageInfo): Promise<PageInfo> {
    try {
      const conditions: Prisma.Sql[] = [Prisma.raw('deleted_at IS NULL')];
      if (keyword !== '') {
        const keywordId = /^[-+]?[0-9]+$/.test(keyword) ? Number(keyword) : null;
        if (keywordId !== null) {
          conditions.push(Prisma.sql`(id = ${keywordId} OR name LIKE ${`${keyword}%`})`);
        } else {
          conditions.push(Prisma.sql`name LIKE ${`${keyword}%`}`);
        }
      }
      if (status !== '') {
        const now = Math.floor(Date.now() / 1000);
        if (status === 'expired') {
          conditions.push(Prisma.sql`(status = ${REDEMPTION_CODE_STATUS_ENABLED} AND expired_time != 0 AND expired_time < ${now})`);
        } else if (status === String(REDEMPTION_CODE_STATUS_ENABLED)) {
          conditions.push(Prisma.sql`(status = ${REDEMPTION_CODE_STATUS_ENABLED} AND (expired_time = 0 OR expired_time >= ${now}))`);
        } else if (status === String(REDEMPTION_CODE_STATUS_DISABLED)) {
          conditions.push(Prisma.sql`status = ${REDEMPTION_CODE_STATUS_DISABLED}`);
        } else if (status === String(REDEMPTION_CODE_STATUS_USED)) {
          conditions.push(Prisma.sql`status = ${REDEMPTION_CODE_STATUS_USED}`);
        }
      }
      const where = Prisma.join(conditions, ' AND ');
      const countRows = await this.database.main.$queryRaw<Array<{ total: number | bigint }>>(
        Prisma.sql`SELECT COUNT(*) AS total FROM redemptions WHERE ${where}`,
      );
      const startIdx = (pageInfo.page - 1) * pageInfo.page_size;
      // A negative GORM `Limit` omits the clause; a negative `Offset` is dropped.
      const pageClause = pageInfo.page_size > 0
        ? Prisma.sql`LIMIT ${pageInfo.page_size} OFFSET ${startIdx > 0 ? startIdx : 0}`
        : Prisma.empty;
      const matches = await this.database.main.$queryRaw<Array<{ id: number }>>(
        Prisma.sql`SELECT id FROM redemptions WHERE ${where} ORDER BY id DESC ${pageClause}`,
      );
      const redemptions = matches.length === 0
        ? []
        : await this.database.main.redemption.findMany({ where: { id: { in: matches.map((entry) => entry.id) } } });
      redemptions.sort((left, right) => right.id - left.id);
      return {
        ...pageInfo,
        total: Number(countRows[0]?.total ?? 0),
        items: redemptions.map(redemptionView),
      };
    } catch (error) {
      return redemptionOperationError(error);
    }
  }

  /** `controller/redemption.go:44` `GetRedemption` + `model/redemption.go:126` `GetRedemptionById`. */
  async getRedemption(id: number): Promise<RedemptionView> {
    if (id === 0) {
      throw new RedemptionOperationError(newMessage('ID is empty'));
    }
    try {
      const redemption = await this.database.main.redemption.findFirst({
        where: { id, deleted_at: null },
      });
      if (redemption === null) throw new Error('record not found');
      return redemptionView(redemption);
    } catch (error) {
      return redemptionOperationError(error);
    }
  }

  /**
   * `controller/redemption.go:63` `AddRedemption` (after the compliance gate) —
   * validation order, key generation and the partial-`data` failure response
   * are Go's.
   */
  async addRedemption(
    userId: number,
    request: RedemptionRequestBody,
    count: number,
  ): Promise<string[]> {
    if ([...request.name].length === 0 || [...request.name].length > 20) {
      throw new RedemptionOperationError(newMessage('Redemption code name length must be between 1-20'));
    }
    if (count <= 0) {
      throw new RedemptionOperationError(newMessage('Redemption code count must be greater than 0'));
    }
    if (count > 100) {
      throw new RedemptionOperationError(newMessage('Maximum 100 redemption codes can be generated at once'));
    }
    if (request.quota <= 0) {
      throw new RedemptionOperationError(newMessage('Redemption quota must be positive'));
    }
    try {
      validateWalletQuota(request.quota);
    } catch (error) {
      throw new Error(error instanceof Error ? error.message : String(error));
    }
    validateExpiredTime(request.expired_time);
    const keys: string[] = [];
    for (let index = 0; index < count; index += 1) {
      const key = generateRedemptionKey();
      try {
        await this.database.main.redemption.create({
          data: {
            user_id: userId,
            name: request.name,
            key,
            status: REDEMPTION_CODE_STATUS_ENABLED,
            created_time: currentSeconds(),
            // Go's zero values for an unredeemed code (`model/redemption.go`);
            // the columns are non-nullable with no database default.
            redeemed_time: BigInt(0),
            used_user_id: 0,
            quota: request.quota,
            expired_time: BigInt(request.expired_time),
          },
        });
      } catch (error) {
        sysError(logText(
          'failed to insert redemption: %s',
          error instanceof Error ? error.message : String(error),
        ));
        throw new RedemptionInsertError(keys);
      }
      keys.push(key);
    }
    return keys;
  }

  /**
   * `controller/redemption.go:145` `UpdateRedemption` + `model/redemption.go:206`
   * `Update`'s `Select("name", "status", "quota", "redeemed_time", "expired_time")`.
   */
  async updateRedemption(request: RedemptionRequestBody, statusOnly: boolean): Promise<RedemptionView> {
    try {
      if (request.id === 0) {
        throw new RedemptionOperationError(newMessage('ID is empty'));
      }
      const clean = await this.database.main.redemption.findFirst({
        where: { id: request.id, deleted_at: null },
      });
      if (clean === null) throw new Error('record not found');
      let data: Prisma.RedemptionUncheckedUpdateInput;
      if (!statusOnly) {
        if (request.quota <= 0) {
          throw new RedemptionOperationError(newMessage('Redemption quota must be positive'));
        }
        try {
          validateWalletQuota(request.quota);
        } catch (error) {
          throw new Error(error instanceof Error ? error.message : String(error));
        }
        validateExpiredTime(request.expired_time);
        data = {
          name: request.name,
          quota: request.quota,
          expired_time: BigInt(request.expired_time),
        };
      } else {
        // `model/redemption.go:206` `Update` re-validates the stored quota even
        // for a status-only toggle.
        if (clean.quota <= 0) {
          throw new RedemptionOperationError(newMessage('Redemption quota must be positive'));
        }
        try {
          validateWalletQuota(clean.quota);
        } catch (error) {
          throw new Error(error instanceof Error ? error.message : String(error));
        }
        data = { status: request.status };
      }
      const updated = await this.database.main.redemption.update({ where: { id: clean.id }, data });
      return redemptionView(updated);
    } catch (error) {
      return redemptionOperationError(error);
    }
  }

  /** `controller/redemption.go:131` `DeleteRedemption` + `model/redemption.go:224`. */
  async deleteRedemption(id: number): Promise<void> {
    if (id === 0) {
      throw new RedemptionOperationError(newMessage('ID is empty'));
    }
    try {
      const redemption = await this.database.main.redemption.findFirst({
        where: { id, deleted_at: null },
        select: { id: true },
      });
      if (redemption === null) throw new Error('record not found');
      await this.database.main.redemption.updateMany({
        where: { id: redemption.id },
        data: { deleted_at: new Date() },
      });
    } catch (error) {
      return redemptionOperationError(error);
    }
  }

  /**
   * `controller/redemption.go:192` `DeleteInvalidRedemption` +
   * `model/redemption.go:236` `DeleteInvalidRedemptions` — used and disabled
   * codes, plus enabled codes already past their expiry.
   */
  async deleteInvalidRedemptions(): Promise<number> {
    try {
      const now = Math.floor(Date.now() / 1000);
      const result = await this.database.main.redemption.updateMany({
        where: {
          deleted_at: null,
          OR: [
            { status: { in: [REDEMPTION_CODE_STATUS_USED, REDEMPTION_CODE_STATUS_DISABLED] } },
            {
              status: REDEMPTION_CODE_STATUS_ENABLED,
              expired_time: { not: 0n, lt: BigInt(now) },
            },
          ],
        },
        data: { deleted_at: new Date() },
      });
      return result.count;
    } catch (error) {
      return redemptionOperationError(error);
    }
  }

  /**
   * `controller/redemption.go:213` `DeleteRedemptionBatch` +
   * `model/redemption.go:243` `BatchDeleteRedemptions` — the binding layer
   * rejects empty/out-of-range/non-positive ids first; these checks repeat
   * that contract behind the service boundary.
   */
  async deleteRedemptionBatch(ids: number[]): Promise<number> {
    if (ids.length === 0 || ids.length > 1000) {
      throw new Error('select between 1 and 1000 redemption codes');
    }
    for (const id of ids) {
      if (id <= 0) throw new Error('redemption IDs must be positive');
    }
    try {
      const result = await this.database.main.redemption.updateMany({
        where: { id: { in: ids }, deleted_at: null },
        data: { deleted_at: new Date() },
      });
      return result.count;
    } catch (error) {
      return redemptionOperationError(error);
    }
  }

  /**
   * `model/redemption.go:136` `Redeem` — single-use under concurrency: the row
   * lock (no-op on SQLite, where the immediate transaction already holds the
   * write lock) is backed by a compare-and-swap on `status`, so only one
   * transaction flips enabled → used and credits the wallet
   * (`model/redemption.go:161`). Every failure collapses into
   * `RedemptionFailedError`; the wallet ceiling comes from
   * `creditTopUpQuota`, and the top-up log row is written after the commit.
   *
   * Go's `syncCreditUserQuotaCache` (`model/redemption.go:183`) has no Node
   * mapping: the port has no Redis user-quota cache (`src/model/user.ts:12`).
   */
  async redeem(userId: number, key: string): Promise<{ quota: number; redemptionId: number }> {
    if (key === '') throw new RedemptionFailedError(new Error('redemption code not provided'));
    if (userId === 0) throw new RedemptionFailedError(new Error('invalid user id'));
    // `common.RandomSleep` — 0-3000 ms, blurring redeem timing.
    await new Promise((resolve) => setTimeout(resolve, randomInt(3000)));
    let quota = 0;
    let redemptionId = 0;
    try {
      await this.database.main.$transaction(async (tx) => {
        const engine = this.database.mainSource.engine;
        // `model/redemption.go:151` — the `lockForUpdate` read before the CAS:
        // locks the matching row (a no-op statement on SQLite) and reports
        // whether the row exists at all, matching GORM's soft-delete-scoped
        // `First`.
        const locked = await lockForUpdate(
          tx,
          engine,
          'redemptions',
          `${quoteIdentifier(engine, 'key')} = ? AND deleted_at IS NULL`,
          [key],
        );
        if (locked === 0) throw new Error('invalid redemption code');
        const redemption = await tx.redemption.findFirst({ where: { key, deleted_at: null } });
        if (redemption === null) throw new Error('invalid redemption code');
        if (redemption.status !== REDEMPTION_CODE_STATUS_ENABLED) {
          throw new Error('redemption code already used');
        }
        if (redemption.expired_time !== 0n && redemption.expired_time < currentSeconds()) {
          throw new Error('redemption code expired');
        }
        const claimed = await tx.redemption.updateMany({
          where: { id: redemption.id, status: REDEMPTION_CODE_STATUS_ENABLED },
          data: {
            redeemed_time: currentSeconds(),
            status: REDEMPTION_CODE_STATUS_USED,
            used_user_id: userId,
          },
        });
        if (claimed.count === 0) throw new Error('redemption code already used');
        await creditTopUpQuota(tx, userId, redemption.quota);
        quota = redemption.quota;
        redemptionId = redemption.id;
      });
    } catch (error) {
      sysError(logText(
        'redemption failed: %s',
        error instanceof Error ? error.message : String(error),
      ));
      throw new RedemptionFailedError(error);
    }
    await this.writeTopupLog(userId, quota, redemptionId);
    return { quota, redemptionId };
  }

  /** `model/log.go:149` `RecordLog(userId, LogTypeTopup, …)` after the commit. */
  private async writeTopupLog(userId: number, quota: number, redemptionId: number): Promise<void> {
    const message = newMessage('Topped up {{quota}} with a redemption code, code ID {{id}}', {
      quota: formatQuota(quota),
      id: redemptionId,
    });
    let username = '';
    try {
      const user = await this.database.main.user.findFirst({
        where: { id: userId, deleted_at: null },
        select: { username: true },
      });
      username = user?.username ?? '';
    } catch (error) {
      sysError(logText(
        'failed to record log: %s',
        error instanceof Error ? error.message : String(error),
      ));
      return;
    }
    const row = {
      user_id: BigInt(userId),
      created_at: currentSeconds(),
      type: LOG_TYPE_TOPUP,
      content: messageText(message),
      username,
      token_name: '',
      model_name: '',
      quota: 0n,
      prompt_tokens: 0n,
      completion_tokens: 0n,
      use_time: 0n,
      is_stream: false,
      channel_id: 0n,
      token_id: 0n,
      group: '',
      ip: '',
      request_id: '',
      upstream_request_id: '',
      other: marshal({ content_parts: [message] }),
    };
    try {
      if (this.database.clickHouseLog !== null) {
        await this.database.clickHouseLog.insert({
          table: 'logs',
          format: 'JSONEachRow',
          values: [{
            ...row,
            user_id: Number(row.user_id),
            created_at: Number(row.created_at),
            type: Number(row.type),
            quota: Number(row.quota),
            prompt_tokens: 0,
            completion_tokens: 0,
            use_time: 0,
            is_stream: 0,
            channel_id: 0,
            token_id: 0,
            other: { content_parts: [message] },
          }],
        });
      } else if (this.database.separateLogDatabase) {
        if (this.database.log === null) throw new Error('log database is unavailable');
        await this.database.log.log.create({ data: row });
      } else {
        await this.database.main.log.create({ data: row });
      }
    } catch (error) {
      sysError(logText(
        'failed to record log: %s',
        error instanceof Error ? error.message : String(error),
      ));
    }
  }
}
