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
 * Port of `model/topup.go` — the `top_ups` order rows, their state machine and
 * the wallet credit they drive.
 *
 * Source map (Go line numbers of the release this port tracks):
 *
 * - `model/topup.go:15` the `TopUp` struct and its JSON keys
 * - `model/topup.go:28` / `:36` the payment method and provider constants
 * - `model/topup.go:45` the sentinel errors the webhook handlers branch on
 * - `model/topup.go:55` `Insert`, `:120` `Update`, `:136` `GetTopUpByTradeNo`
 * - `model/topup.go:61` `topUpQuotaMaxCurrent`, `:71`
 *   `ValidateTopUpQuotaCapacity`, `:90` `creditTopUpQuota` (one conditional
 *   UPDATE, so the wallet ceiling is enforced by the write, not by a read)
 * - `model/topup.go:146` `UpdatePendingTopUpStatus`
 * - `model/topup.go:293` the 30-day query window and `:367` the `COUNT` ceiling
 * - `model/topup.go:300` / `:337` / `:370` / `:410` the four list/search queries
 *
 * Every state transition takes the row lock first (`model/topup.go:188`,
 * `:246`, `:461`, `:536`, `:608`, `:668` all call `lockForUpdate(tx)`), which is
 * what makes a replayed or concurrent callback credit exactly once across
 * instances: `lockForUpdate` here is `src/model/sql-lock.ts`, emitting
 * `FOR UPDATE` for MySQL and PostgreSQL and no clause for SQLite.
 */

import type { Prisma, PrismaClient } from '../../generated/sqlite';

import type { DatabaseEngine } from '../db/dsn';
import { quotaPerUnit } from '../common/constants';
import { MAX_WALLET_QUOTA, walletQuotaFromDecimalStrict } from '../common/quota-math';
import { newMessage, type Message } from '../common/message';
import { lockForUpdate } from './sql-lock';

/** `model/topup.go:28` payment methods. */
export const PAYMENT_METHOD_STRIPE = 'stripe';
export const PAYMENT_METHOD_CREEM = 'creem';
export const PAYMENT_METHOD_WAFFO = 'waffo';
export const PAYMENT_METHOD_WAFFO_PANCAKE = 'waffo_pancake';

/** `model/topup.go:36` payment providers. */
export const PAYMENT_PROVIDER_EPAY = 'epay';
export const PAYMENT_PROVIDER_STRIPE = 'stripe';
export const PAYMENT_PROVIDER_CREEM = 'creem';
export const PAYMENT_PROVIDER_WAFFO = 'waffo';
export const PAYMENT_PROVIDER_WAFFO_PANCAKE = 'waffo_pancake';

/** `common.TopUpStatus*` (`common/constants.go`), stored in `status`. */
export const TOPUP_STATUS_PENDING = 'pending';
export const TOPUP_STATUS_SUCCESS = 'success';
export const TOPUP_STATUS_FAILED = 'failed';
export const TOPUP_STATUS_EXPIRED = 'expired';

/** `model/topup.go:293` `topUpQueryWindowSeconds` — the self-query window. */
const TOP_UP_QUERY_WINDOW_SECONDS = 30 * 24 * 60 * 60;

/** `model/topup.go:367` `searchTopUpCountHardLimit`. */
const SEARCH_TOP_UP_COUNT_HARD_LIMIT = 10000;

/** `model/topup.go:45` `ErrTopUpNotFound`. */
export class TopUpNotFoundError extends Error {
  constructor() {
    super('top-up order not found');
    this.name = 'TopUpNotFoundError';
  }
}

/** `model/topup.go:46` `ErrPaymentMethodMismatch`. */
export class PaymentMethodMismatchError extends Error {
  constructor() {
    super('payment method mismatch');
    this.name = 'PaymentMethodMismatchError';
  }
}

/** `model/topup.go:47` `ErrTopUpStatusInvalid`. */
export class TopUpStatusInvalidError extends Error {
  constructor() {
    super('invalid top-up order status');
    this.name = 'TopUpStatusInvalidError';
  }
}

/** `model/topup.go:53` `ErrSubscriptionOrderNotFound`. */
export class SubscriptionOrderNotFoundError extends Error {
  constructor() {
    super('subscription order not found');
    this.name = 'SubscriptionOrderNotFoundError';
  }
}

/** The primary client plus the dialect, which the row lock needs. */
export interface TopUpStore {
  db: PrismaClient;
  engine: DatabaseEngine;
}

/** `common.PageInfo` as the console sends it (`p`, `page_size`). */
export interface TopUpPageInfo {
  page: number;
  page_size: number;
}

/** The `model.TopUp` row, with Go's JSON field names in camelCase. */
export interface TopUpRow {
  id: number;
  userId: number;
  amount: number;
  money: number;
  tradeNo: string;
  paymentMethod: string;
  paymentProvider: string;
  createTime: number;
  completeTime: number;
  status: string;
}

export function topUpRowFrom(row: Prisma.TopUpGetPayload<object>): TopUpRow {
  return {
    id: Number(row.id),
    userId: Number(row.user_id),
    amount: Number(row.amount),
    money: row.money,
    tradeNo: row.trade_no,
    paymentMethod: row.payment_method,
    paymentProvider: row.payment_provider,
    createTime: Number(row.create_time),
    completeTime: Number(row.complete_time),
    status: row.status,
  };
}

/** The JSON keys the console reads (`model/topup.go:15` struct tags). */
export function topUpJson(row: Prisma.TopUpGetPayload<object>): Record<string, unknown> {
  return {
    id: Number(row.id),
    user_id: Number(row.user_id),
    amount: Number(row.amount),
    money: row.money,
    trade_no: row.trade_no,
    payment_method: row.payment_method,
    payment_provider: row.payment_provider,
    create_time: Number(row.create_time),
    complete_time: Number(row.complete_time),
    status: row.status,
  };
}

/** `model/topup.go:136` `GetTopUpByTradeNo`. */
export async function getTopUpByTradeNo(
  executor: Prisma.TransactionClient | PrismaClient,
  tradeNo: string,
): Promise<TopUpRow | null> {
  const row = await executor.topUp.findFirst({ where: { trade_no: tradeNo } });
  return row === null ? null : topUpRowFrom(row);
}

/**
 * `lockForUpdate(tx).Where("trade_no = ?")` on the order row. The caller reads
 * the row through the same transaction client afterwards, so the lock precedes
 * the read, which is the ordering the idempotency guarantee depends on.
 */
export async function lockTopUpByTradeNo(
  tx: Prisma.TransactionClient,
  store: TopUpStore,
  tradeNo: string,
): Promise<number> {
  return lockForUpdate(tx, store.engine, 'top_ups', 'trade_no = ?', [tradeNo]);
}

/** The same lock on `subscription_orders`, used by the shared webhooks. */
export async function lockSubscriptionOrderByTradeNo(
  tx: Prisma.TransactionClient,
  store: TopUpStore,
  tradeNo: string,
): Promise<number> {
  return lockForUpdate(tx, store.engine, 'subscription_orders', 'trade_no = ?', [tradeNo]);
}

export interface TopUpInsertInput {
  userId: number;
  amount: number;
  money: number;
  tradeNo: string;
  paymentMethod: string;
  paymentProvider: string;
  status: string;
}

/** `model/topup.go:55` `Insert` — the `trade_no` unique index rejects a duplicate. */
export async function insertTopUp(store: TopUpStore, input: TopUpInsertInput): Promise<void> {
  const now = BigInt(Math.floor(Date.now() / 1000));
  await store.db.topUp.create({
    data: {
      user_id: BigInt(input.userId),
      amount: BigInt(input.amount),
      money: input.money,
      trade_no: input.tradeNo,
      payment_method: input.paymentMethod,
      payment_provider: input.paymentProvider,
      create_time: now,
      complete_time: BigInt(0),
      status: input.status,
    },
  });
}

/**
 * Move a still-pending order to a terminal status. Go marks the order failed
 * with a whole-row `Save`; the conditional update is the same state transition
 * without racing a success callback that landed while the provider call ran.
 */
export async function failTopUpByTradeNo(store: TopUpStore, tradeNo: string): Promise<void> {
  await store.db.topUp.updateMany({
    where: { trade_no: tradeNo, status: TOPUP_STATUS_PENDING },
    data: { status: TOPUP_STATUS_FAILED, complete_time: BigInt(Math.floor(Date.now() / 1000)) },
  });
}

/**
 * `model/topup.go:146` `UpdatePendingTopUpStatus`: lock, verify the provider and
 * that the order is still pending, then move it to the target status.
 */
export async function updatePendingTopUpStatus(
  store: TopUpStore,
  tradeNo: string,
  expectedPaymentProvider: string,
  targetStatus: string,
): Promise<void> {
  if (tradeNo === '') throw new Error('payment order number not provided');
  await store.db.$transaction(async (tx) => {
    await lockTopUpByTradeNo(tx, store, tradeNo);
    const row = await tx.topUp.findFirst({ where: { trade_no: tradeNo } });
    if (row === null) throw new TopUpNotFoundError();
    if (expectedPaymentProvider !== '' && row.payment_provider !== expectedPaymentProvider) {
      throw new PaymentMethodMismatchError();
    }
    if (row.status !== TOPUP_STATUS_PENDING) throw new TopUpStatusInvalidError();
    await tx.topUp.update({ where: { id: row.id }, data: { status: targetStatus } });
  });
}

/**
 * `model/topup.go:61` `topUpQuotaMaxCurrent`: the largest wallet balance that a
 * credit of this size can be added to.
 */
export function topUpQuotaMaxCurrent(creditedQuota: number): [number, Message | null] {
  if (creditedQuota <= 0 || creditedQuota > MAX_WALLET_QUOTA) {
    return [0, newMessage('Top-up quota exceeds the range the system can represent')];
  }
  return [MAX_WALLET_QUOTA - creditedQuota, null];
}

/**
 * `model/topup.go:90` `creditTopUpQuota`: the ceiling check and the increment
 * live in one `UPDATE`, so two concurrent callbacks cannot both pass a separate
 * read/check. `updates` are the extra same-row writes Go passes alongside
 * (Stripe's `stripe_customer`, Creem's filled-in `email`).
 */
export async function creditTopUpQuota(
  tx: Prisma.TransactionClient,
  userId: number,
  creditedQuota: number,
  updates: Record<string, string> = {},
): Promise<Message | null> {
  const [maxCurrentQuota, err] = topUpQuotaMaxCurrent(creditedQuota);
  if (err !== null) return err;
  const result = await tx.user.updateMany({
    where: { id: userId, deleted_at: null, quota: { lte: BigInt(maxCurrentQuota) } },
    data: { ...updates, quota: { increment: BigInt(creditedQuota) } } as never,
  });
  if (result.count === 1) return null;
  const count = await tx.user.count({ where: { id: userId, deleted_at: null } });
  if (count === 0) throw new Error('record not found');
  return newMessage('Wallet quota limit exceeded');
}

/** `model/topup.go:71` `ValidateTopUpQuotaCapacity` — the pre-payment check. */
export async function validateTopUpQuotaCapacity(
  store: TopUpStore,
  userId: number,
  creditedQuota: number,
): Promise<Message | null> {
  const [maxCurrentQuota, err] = topUpQuotaMaxCurrent(creditedQuota);
  if (err !== null) return err;
  const user = await store.db.user.findFirst({
    where: { id: userId, deleted_at: null },
    select: { quota: true },
  });
  if (user === null) throw new Error('record not found');
  if (Number(user.quota) > maxCurrentQuota) return newMessage('Wallet quota limit exceeded');
  return null;
}

/** `model/topup.go:296` `topUpQueryCutoff`. */
function topUpQueryCutoff(): bigint {
  return BigInt(Math.floor(Date.now() / 1000) - TOP_UP_QUERY_WINDOW_SECONDS);
}

function pageOffsets(pageInfo: TopUpPageInfo): { take: number; skip: number } {
  const take = pageInfo.page_size > 0 ? pageInfo.page_size : 0;
  const skip = Math.max((pageInfo.page - 1) * pageInfo.page_size, 0);
  return { take, skip };
}

/** `model/topup.go:300` `GetUserTopUps` — the 30-day window applies here. */
export async function getUserTopUps(
  store: TopUpStore,
  userId: number,
  pageInfo: TopUpPageInfo,
): Promise<{ total: number; items: Record<string, unknown>[] }> {
  const cutoff = topUpQueryCutoff();
  const where = { user_id: BigInt(userId), create_time: { gte: cutoff } };
  const { take, skip } = pageOffsets(pageInfo);
  const [total, rows] = await store.db.$transaction([
    store.db.topUp.count({ where }),
    store.db.topUp.findMany({ where, orderBy: { id: 'desc' }, take, skip }),
  ]);
  return { total, items: rows.map(topUpJson) };
}

/** `model/topup.go:337` `GetAllTopUps` — admin, no time window. */
export async function getAllTopUps(
  store: TopUpStore,
  pageInfo: TopUpPageInfo,
): Promise<{ total: number; items: Record<string, unknown>[] }> {
  const { take, skip } = pageOffsets(pageInfo);
  const [total, rows] = await store.db.$transaction([
    store.db.topUp.count(),
    store.db.topUp.findMany({ orderBy: { id: 'desc' }, take, skip }),
  ]);
  return { total, items: rows.map(topUpJson) };
}

/**
 * `model/topup.go:370` `SearchUserTopUps`. `pattern` is the already-sanitized
 * keyword: Go passes it to `LIKE ? ESCAPE '!'` without adding wildcards, so a
 * keyword without `%` is an exact order-number match. There is no Prisma form of
 * `ESCAPE`, so the statements are raw; they quote no identifier and run on
 * SQLite, MySQL and PostgreSQL alike, and the count is bounded by
 * `searchTopUpCountHardLimit` so a wildcard keyword cannot force an unbounded
 * `COUNT` on a large table.
 */
export async function searchUserTopUps(
  store: TopUpStore,
  userId: number,
  pattern: string,
  pageInfo: TopUpPageInfo,
): Promise<{ total: number; items: Record<string, unknown>[] }> {
  const cutoff = topUpQueryCutoff();
  const { take, skip } = pageOffsets(pageInfo);
  const [total, rows] = await Promise.all([
    store.db.$queryRaw<{ count: bigint | number }[]>`
      SELECT COUNT(*) AS count FROM (
        SELECT 1 FROM top_ups
        WHERE user_id = ${BigInt(userId)} AND create_time >= ${cutoff}
          AND trade_no LIKE ${pattern} ESCAPE '!'
        LIMIT ${SEARCH_TOP_UP_COUNT_HARD_LIMIT}
      ) capped_top_ups
    `,
    store.db.$queryRaw<RawTopUpRow[]>`
      SELECT id, user_id, amount, money, trade_no, payment_method, payment_provider,
             create_time, complete_time, status
      FROM top_ups
      WHERE user_id = ${BigInt(userId)} AND create_time >= ${cutoff}
        AND trade_no LIKE ${pattern} ESCAPE '!'
      ORDER BY id DESC LIMIT ${take} OFFSET ${skip}
    `,
  ]);
  return { total: Number(total[0]?.count ?? 0), items: rows.map(rawTopUpJson) };
}

/** `model/topup.go:410` `SearchAllTopUps` — admin, no time window. */
export async function searchAllTopUps(
  store: TopUpStore,
  pattern: string,
  pageInfo: TopUpPageInfo,
): Promise<{ total: number; items: Record<string, unknown>[] }> {
  const { take, skip } = pageOffsets(pageInfo);
  const [total, rows] = await Promise.all([
    store.db.$queryRaw<{ count: bigint | number }[]>`
      SELECT COUNT(*) AS count FROM (
        SELECT 1 FROM top_ups
        WHERE trade_no LIKE ${pattern} ESCAPE '!'
        LIMIT ${SEARCH_TOP_UP_COUNT_HARD_LIMIT}
      ) capped_top_ups
    `,
    store.db.$queryRaw<RawTopUpRow[]>`
      SELECT id, user_id, amount, money, trade_no, payment_method, payment_provider,
             create_time, complete_time, status
      FROM top_ups
      WHERE trade_no LIKE ${pattern} ESCAPE '!'
      ORDER BY id DESC LIMIT ${take} OFFSET ${skip}
    `,
  ]);
  return { total: Number(total[0]?.count ?? 0), items: rows.map(rawTopUpJson) };
}

interface RawTopUpRow {
  id: number | bigint;
  user_id: number | bigint;
  amount: number | bigint;
  money: number;
  trade_no: string;
  payment_method: string;
  payment_provider: string;
  create_time: number | bigint;
  complete_time: number | bigint;
  status: string;
}

function rawTopUpJson(row: RawTopUpRow): Record<string, unknown> {
  return {
    id: Number(row.id),
    user_id: Number(row.user_id),
    amount: Number(row.amount),
    money: row.money,
    trade_no: row.trade_no,
    payment_method: row.payment_method,
    payment_provider: row.payment_provider,
    create_time: Number(row.create_time),
    complete_time: Number(row.complete_time),
    status: row.status,
  };
}

/**
 * `model/topup.go:450` `ManualCompleteTopUp` — the admin top-up of an order the
 * gateway never confirmed. Stripe orders credit from `money`, every other
 * provider from `amount × quota_per_unit`, matching `Recharge` and
 * `RechargeEpay`.
 */
export async function manualCompleteTopUpRow(
  store: TopUpStore,
  tradeNo: string,
): Promise<{ userId: number; quotaToAdd: number; money: number; paymentMethod: string } | null> {
  if (tradeNo === '') throw newMessage('Order number not provided');
  let creditedUserId = 0;
  let quotaToAdd = 0;
  let payMoney = 0;
  let paymentMethod = '';
  await store.db.$transaction(async (tx) => {
    await lockTopUpByTradeNo(tx, store, tradeNo);
    const row = await tx.topUp.findFirst({ where: { trade_no: tradeNo } });
    if (row === null) throw newMessage('Top-up order does not exist');
    if (row.status === TOPUP_STATUS_SUCCESS) return;
    if (row.status !== TOPUP_STATUS_PENDING) {
      throw newMessage('Order is not pending payment and cannot be completed');
    }
    let credited = 0;
    try {
      credited = row.payment_provider === PAYMENT_PROVIDER_STRIPE
        ? walletQuotaFromDecimalStrict(row.money * quotaPerUnit.value)
        : walletQuotaFromDecimalStrict(Number(row.amount) * quotaPerUnit.value);
    } catch {
      throw newMessage('Invalid top-up quota');
    }
    if (credited <= 0) throw newMessage('Invalid top-up quota');
    await tx.topUp.update({
      where: { id: row.id },
      data: { complete_time: BigInt(Math.floor(Date.now() / 1000)), status: TOPUP_STATUS_SUCCESS },
    });
    const creditError = await creditTopUpQuota(tx, Number(row.user_id), credited);
    if (creditError !== null) throw creditError;
    creditedUserId = Number(row.user_id);
    quotaToAdd = credited;
    payMoney = row.money;
    paymentMethod = row.payment_method;
  });
  if (creditedUserId === 0) return null;
  return { userId: creditedUserId, quotaToAdd, money: payMoney, paymentMethod };
}
