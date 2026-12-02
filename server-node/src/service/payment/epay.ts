/**
 * Port of `controller/topup.go` (the shared payment helpers plus the Epay
 * gateway) and `controller/payment_webhook_availability.go`'s Epay half.
 *
 * Everything the other payment providers reuse lives here, because that is
 * where Go keeps it: `getPayMoney`, `getMinTopUp`, `validateCreditedQuota`,
 * `paymentError`, the per-trade_no process lock and the top-up audit log.
 *
 * The provider option values (PayAddress, StripeApiSecret, …) are Go package
 * vars the option layer writes. The Node control plane stores option rows
 * verbatim, so the payment code reads the rows it needs at call time and falls
 * back to the defaults of `payment-setting-old.ts` when a row is absent.
 */

import type { Prisma, PrismaClient } from '../../../generated/sqlite';

import type { EpayConfig } from '../subscription';

import { VERSION } from '../../config/env';
import { MAX_WALLET_QUOTA, walletQuotaFromDecimalStrict } from '../../common/quota-math';
import { messageText, newMessage, type Message } from '../../common/message';
import { marshal, unmarshal } from '../../common/json';
import { logText } from '../../common/log-text';
import { sysError, sysLog } from '../../common/sys-log';
import { formatQuota } from '../../logger/logger';
import { quotaPerUnit } from '../../common/constants';
import { getPaymentSetting, isPaymentComplianceConfirmed } from '../../setting/operation-setting/payment-setting';
import { paymentSettingOld } from '../../setting/operation-setting/payment-setting-old';
import type { Response } from 'express';

/**
 * `model/topup.go` payment method / provider constants and `common.TopUpStatus*`
 * values. They are declared in `src/model/topup.ts`, the port of the Go model,
 * and re-exported here because this file is the hub the other providers import
 * the payment vocabulary from, exactly as `controller/topup.go` is where Go
 * declares them for every provider.
 */
import {
  PAYMENT_METHOD_CREEM,
  PAYMENT_METHOD_STRIPE,
  PAYMENT_METHOD_WAFFO,
  PAYMENT_METHOD_WAFFO_PANCAKE,
  PAYMENT_PROVIDER_CREEM,
  PAYMENT_PROVIDER_EPAY,
  PAYMENT_PROVIDER_STRIPE,
  PAYMENT_PROVIDER_WAFFO,
  PAYMENT_PROVIDER_WAFFO_PANCAKE,
  TOPUP_STATUS_EXPIRED,
  TOPUP_STATUS_FAILED,
  TOPUP_STATUS_PENDING,
  TOPUP_STATUS_SUCCESS,
  creditTopUpQuota,
  failTopUpByTradeNo,
  getAllTopUps,
  getTopUpByTradeNo,
  getUserTopUps,
  insertTopUp,
  lockSubscriptionOrderByTradeNo,
  lockTopUpByTradeNo,
  manualCompleteTopUpRow,
  searchAllTopUps,
  searchUserTopUps,
  topUpJson,
  topUpQuotaMaxCurrent,
  topUpRowFrom,
  updatePendingTopUpStatus,
  validateTopUpQuotaCapacity,
  PaymentMethodMismatchError,
  SubscriptionOrderNotFoundError,
  TopUpNotFoundError,
  TopUpStatusInvalidError,
  type TopUpPageInfo,
  type TopUpRow,
  type TopUpStore,
} from '../../model/topup';

export {
  PAYMENT_METHOD_CREEM,
  PAYMENT_METHOD_STRIPE,
  PAYMENT_METHOD_WAFFO,
  PAYMENT_METHOD_WAFFO_PANCAKE,
  PAYMENT_PROVIDER_CREEM,
  PAYMENT_PROVIDER_EPAY,
  PAYMENT_PROVIDER_STRIPE,
  PAYMENT_PROVIDER_WAFFO,
  PAYMENT_PROVIDER_WAFFO_PANCAKE,
  TOPUP_STATUS_EXPIRED,
  TOPUP_STATUS_FAILED,
  TOPUP_STATUS_PENDING,
  TOPUP_STATUS_SUCCESS,
  creditTopUpQuota,
  failTopUpByTradeNo,
  getAllTopUps,
  getTopUpByTradeNo,
  getUserTopUps,
  insertTopUp,
  lockSubscriptionOrderByTradeNo,
  lockTopUpByTradeNo,
  manualCompleteTopUpRow,
  searchAllTopUps,
  searchUserTopUps,
  topUpJson,
  topUpQuotaMaxCurrent,
  topUpRowFrom,
  updatePendingTopUpStatus,
  validateTopUpQuotaCapacity,
  PaymentMethodMismatchError,
  SubscriptionOrderNotFoundError,
  TopUpNotFoundError,
  TopUpStatusInvalidError,
  type TopUpPageInfo,
  type TopUpRow,
  type TopUpStore,
};

/** `model/log.go:85` `LogTypeTopup`. */
export const LOG_TYPE_TOPUP = 1;

/**
 * The client a top-up receipt is written with — the log database's Prisma client
 * when `LOG_SQL_DSN` separates it, the primary one otherwise.
 */
export type TopUpLogWriter = Pick<PrismaClient, 'log'>;

/** `model/topup.go`'s quota errors: they carry message keys for the console. */
export function invalidTopUpQuotaMessage(): Message {
  return newMessage('Invalid top-up quota');
}
export function topUpQuotaLimitExceededMessage(): Message {
  return newMessage('Top-up quota limit exceeded');
}
export function walletQuotaLimitExceededMessage(): Message {
  return newMessage('Wallet quota limit exceeded');
}

/** The option values the payment paths read, keyed exactly as Go names them. */
export interface PaymentOptions {
  /** `system_setting.ServerAddress`. */
  serverAddress: string;
  /** `common.SystemName`. */
  systemName: string;
  /** `common.TopUpLink`. */
  topUpLink: string;
  /** `operation_setting.CustomCallbackAddress`. */
  customCallbackAddress: string;
  /** `operation_setting.PayAddress` / `EpayId` / `EpayKey` / `Price` / `MinTopUp`. */
  payAddress: string;
  epayId: string;
  epayKey: string;
  price: number;
  minTopUp: number;
  /** `setting.PayMethods` — the raw JSON option value. */
  payMethodsRaw: string;
  /** `setting.GetWaffoPayMethods`' source JSON (empty means the SDK default list). */
  waffoPayMethodsRaw: string;
}

const PAYMENT_OPTION_KEYS = [
  'ServerAddress',
  'SystemName',
  'TopUpLink',
  'CustomCallbackAddress',
  'PayAddress',
  'EpayId',
  'EpayKey',
  'Price',
  'MinTopUp',
  'PayMethods',
  'WaffoPayMethods',
] as const;

function optionString(values: Map<string, string>, key: string, fallback: string): string {
  const value = values.get(key);
  return value === undefined ? fallback : value;
}

function optionFloat(values: Map<string, string>, key: string, fallback: number): number {
  const value = values.get(key);
  if (value === undefined || value.trim() === '') return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function optionInt(values: Map<string, string>, key: string, fallback: number): number {
  const value = values.get(key);
  if (value === undefined || value.trim() === '') return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

/** Read the payment option rows; absent rows fall back to Go's defaults. */
export async function loadPaymentOptions(executor: Prisma.TransactionClient | PrismaClient): Promise<PaymentOptions> {
  const rows = await executor.option.findMany({
    where: { key: { in: [...PAYMENT_OPTION_KEYS] } },
    select: { key: true, value: true },
  });
  const values = new Map(rows.map((row) => [row.key, row.value]));
  return {
    serverAddress: optionString(values, 'ServerAddress', ''),
    systemName: optionString(values, 'SystemName', 'New API'),
    topUpLink: optionString(values, 'TopUpLink', ''),
    customCallbackAddress: optionString(values, 'CustomCallbackAddress', paymentSettingOld.customCallbackAddress),
    payAddress: optionString(values, 'PayAddress', paymentSettingOld.payAddress),
    epayId: optionString(values, 'EpayId', paymentSettingOld.epayId),
    epayKey: optionString(values, 'EpayKey', paymentSettingOld.epayKey),
    price: optionFloat(values, 'Price', paymentSettingOld.price),
    minTopUp: optionInt(values, 'MinTopUp', paymentSettingOld.minTopUp),
    payMethodsRaw: optionString(values, 'PayMethods', marshal([])),
    waffoPayMethodsRaw: optionString(values, 'WaffoPayMethods', ''),
  };
}

/** `service.GetCallbackAddress`. */
export function getCallbackAddress(options: PaymentOptions): string {
  if (options.customCallbackAddress === '') return options.serverAddress;
  return options.customCallbackAddress;
}

/** `controller.paymentReturnPath`. */
export function paymentReturnPath(options: PaymentOptions, suffix: string): string {
  return options.serverAddress.replace(/\/+$/, '') + suffix;
}

/**
 * `common.GetTopupGroupRatio`, read from the `TopupGroupRatio` option row (a
 * JSON map). An unknown group logs and returns 1, exactly as Go does.
 */
export async function getTopupGroupRatio(executor: Prisma.TransactionClient, group: string): Promise<number> {
  const row = await executor.option.findUnique({ where: { key: 'TopupGroupRatio' }, select: { value: true } });
  if (row === null) return 1;
  let ratios: unknown;
  try {
    ratios = unmarshal(row.value);
  } catch {
    return 1;
  }
  if (ratios === null || typeof ratios !== 'object' || Array.isArray(ratios)) return 1;
  const value = (ratios as Record<string, unknown>)[group];
  if (typeof value !== 'number') {
    sysError(logText('topup group ratio not found: %s', group));
    return 1;
  }
  return value;
}

/**
 * `controller.paymentError`: payment endpoints answer in the
 * `{"message": "error", "data": text}` shape; a `*common.Message` also carries
 * message_key / message_params for the web console.
 */
export function paymentError(res: Response, error: Message): void {
  const body: Record<string, unknown> = { message: 'error', data: messageText(error) };
  body['message_key'] = error.key;
  if (error.params && Object.keys(error.params).length > 0) body['message_params'] = error.params;
  res.status(200).json(body);
}

/** A payment Message that travels as a thrown error (`*common.Message` in Go). */
export class PaymentMessageError extends Error implements Message {
  readonly key: string;
  readonly params?: Record<string, unknown>;

  constructor(key: string, params?: Record<string, unknown>) {
    super(messageText(newMessage(key, params)));
    this.name = 'PaymentMessageError';
    this.key = key;
    if (params && Object.keys(params).length > 0) this.params = params;
  }
}

export function isPaymentMessageError(error: unknown): error is PaymentMessageError {
  return error instanceof PaymentMessageError;
}

/** `paymentError(c, err)` for a thrown error: Message errors keep their fields. */
export function paymentErrorFromThrown(res: Response, error: unknown): void {
  if (error instanceof PaymentMessageError) {
    const body: Record<string, unknown> = { message: 'error', data: error.message, message_key: error.key };
    if (error.params && Object.keys(error.params).length > 0) body['message_params'] = error.params;
    res.status(200).json(body);
    return;
  }
  const message = error instanceof Error ? error.message : 'error';
  res.status(200).json({ message: 'error', data: message });
}

/**
 * The per-trade_no process lock (`controller/topup.go`'s `LockOrder`). In
 * Node the database transition remains the correctness guarantee; the lock only
 * serializes concurrent callbacks of one order inside this process.
 */
const orderLocks = new Map<string, Promise<void>>();

export async function withOrderLock<T>(tradeNo: string, fn: () => Promise<T>): Promise<T> {
  const previous = orderLocks.get(tradeNo) ?? Promise.resolve();
  let release: () => void = () => undefined;
  const acquired = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained: Promise<void> = previous.then(() => acquired);
  orderLocks.set(tradeNo, chained);
  await previous.catch(() => undefined);
  try {
    return await fn();
  } finally {
    release();
    if (orderLocks.get(tradeNo) === chained) orderLocks.delete(tradeNo);
  }
}

// ---------------------------------------------------------------------------
// Money and quota math (`controller/topup.go`).
// ---------------------------------------------------------------------------

/**
 * `getPayMoney`: the user-facing amount times the site price, the top-up group
 * ratio and the optional preset discount of the *original* request amount.
 */
export function getPayMoney(
  options: PaymentOptions,
  quotaDisplayType: string,
  quotaDisplayTypeTokens: string,
  amount: number,
  topupGroupRatio: number,
): number {
  let dAmount = amount;
  if (quotaDisplayType === quotaDisplayTypeTokens) {
    dAmount = amount / quotaPerUnit.value;
  }
  let ratio = topupGroupRatio;
  if (ratio === 0) ratio = 1;
  let discount = 1.0;
  const ds = getPaymentSetting().amountDiscount[String(amount)];
  if (ds !== undefined && ds > 0) discount = ds;
  return dAmount * options.price * ratio * discount;
}

/** `getMinTopup`: TOKENS display converts the configured minimum into quota. */
export function getMinTopup(options: PaymentOptions, quotaDisplayType: string, quotaDisplayTypeTokens: string): number {
  let minTopup = options.minTopUp;
  if (quotaDisplayType === quotaDisplayTypeTokens) {
    try {
      minTopup = walletQuotaFromDecimalStrict(minTopup * quotaPerUnit.value);
    } catch {
      return MAX_WALLET_QUOTA;
    }
  }
  return minTopup;
}

/** `getTopUpQuota`: the wallet quota the amount converts to. */
export function getTopUpQuota(amount: number, quotaDisplayType: string, quotaDisplayTypeTokens: string): number {
  if (quotaDisplayType === quotaDisplayTypeTokens) {
    // Go truncates the converted units before scaling back up.
    const units = Math.trunc(amount / quotaPerUnit.value);
    return walletQuotaFromDecimalStrict(units * quotaPerUnit.value);
  }
  return walletQuotaFromDecimalStrict(amount * quotaPerUnit.value);
}

/** `getMaxTopUpAmount`: the largest amount whose credit still fits a wallet. */
export function getMaxTopUpAmount(quotaDisplayType: string, quotaDisplayTypeTokens: string): number {
  if (quotaPerUnit.value <= 0) return 0;
  const maxStoredAmount = Math.floor(MAX_WALLET_QUOTA / quotaPerUnit.value);
  if (quotaDisplayType === quotaDisplayTypeTokens) {
    return Math.ceil((maxStoredAmount + 1) * quotaPerUnit.value) - 1;
  }
  return maxStoredAmount;
}

/** `validateCreditedQuota`: the second slot is Go's `*common.Message`, nil on success. */
export function validateCreditedQuota(quota: number): [number, Message | null] {
  let value: number;
  try {
    value = walletQuotaFromDecimalStrict(quota);
  } catch {
    return [0, newMessage('Top-up quota exceeds the range the system can represent')];
  }
  if (value <= 0) return [0, newMessage('Top-up quota must be greater than 0')];
  return [value, null];
}

/** `validateTopUpQuota`. */
export function validateTopUpQuota(
  amount: number,
  quotaDisplayType: string,
  quotaDisplayTypeTokens: string,
): [number, Message | null] {
  let quota = 0;
  try {
    quota = getTopUpQuota(amount, quotaDisplayType, quotaDisplayTypeTokens);
  } catch {
    quota = 0;
  }
  if (quota > 0) return [quota, null];
  const maxAmount = getMaxTopUpAmount(quotaDisplayType, quotaDisplayTypeTokens);
  if (maxAmount > 0 && amount > maxAmount) {
    return [0, newMessage('Top-up amount cannot exceed {{max}}', { max: maxAmount })];
  }
  return [0, newMessage('Invalid top-up amount')];
}

// ---------------------------------------------------------------------------
// Top-up audit log (`model.RecordTopupLog` / `RecordLog`).
// ---------------------------------------------------------------------------

/**
 * `model.RecordTopupLog`: the content column keeps the rendered English text
 * and `other.content_parts` the structured messages, so the console viewer can
 * translate. `other.admin_info` carries non-secret context only.
 *
 * `logWriter` is the client the receipt row goes to: `model/main.go:186` sends
 * `RecordLog` to the log database when `LOG_SQL_DSN` separates it, otherwise the
 * primary client writes it.
 */
export async function recordTopupLog(
  db: PrismaClient,
  userId: number,
  content: Message,
  callerIp: string,
  paymentMethod: string,
  callbackPaymentMethod: string,
  logWriter: TopUpLogWriter = db,
): Promise<void> {
  await recordTopupLogRow(db, userId, content, callerIp, {
    payment_method: paymentMethod,
    callback_payment_method: callbackPaymentMethod,
  }, logWriter);
}

/** `model.RecordLog` for the Waffo Pancake path, which has no IP / method columns. */
export async function recordTopupLogPlain(
  db: PrismaClient,
  userId: number,
  content: Message,
  logWriter: TopUpLogWriter = db,
): Promise<void> {
  await recordTopupLogRow(db, userId, content, '', {}, logWriter);
}

async function recordTopupLogRow(
  db: PrismaClient,
  userId: number,
  content: Message,
  callerIp: string,
  adminExtra: Record<string, unknown>,
  logWriter: TopUpLogWriter,
): Promise<void> {
  try {
    const user = await db.user.findFirst({ where: { id: userId, deleted_at: null }, select: { username: true } });
    const other = {
      content_parts: [{ key: content.key, ...(content.params ? { params: content.params } : {}) }],
      admin_info: {
        server_ip: '',
        node_name: process.env['NODE_NAME'] ?? '',
        caller_ip: callerIp,
        version: VERSION,
        ...adminExtra,
      },
    };
    await logWriter.log.create({
      data: {
        user_id: BigInt(userId),
        username: user?.username ?? '',
        created_at: BigInt(Math.floor(Date.now() / 1000)),
        type: BigInt(LOG_TYPE_TOPUP),
        content: messageText(content),
        ip: callerIp,
        other: marshal(other),
        // `model/log.go:58-80`: these columns are non-nullable with no database
        // default, so a top-up row carries Go's zero values, as `consume-log.ts`
        // does for the relay logs it writes.
        is_stream: false,
        channel_id: BigInt(0),
        group: '',
      },
    });
  } catch (error) {
    sysLog(logText('failed to record topup log: %s', error instanceof Error ? error.message : String(error)));
  }
}

// ---------------------------------------------------------------------------
// Epay client (`github.com/Calcium-Ion/go-epay` port).
// ---------------------------------------------------------------------------

export const EPAY_SIGN_TYPE_MD5 = 'MD5';
export const EPAY_SIGN_TYPE_RSA = 'RSA';
/** `epay.StatusTradeSuccess`. */
export const EPAY_STATUS_TRADE_SUCCESS = 'TRADE_SUCCESS';

export interface EpayClientConfig extends EpayConfig {
  payAddress: string;
}

/**
 * `controller.GetEpayClient`: nil unless the address, partner id and the
 * variant's credentials are all configured.
 */
export function getEpayClientConfig(options: PaymentOptions): EpayClientConfig | null {
  if (options.payAddress.trim() === '' || options.epayId.trim() === '') return null;
  const paymentSetting = getPaymentSetting();
  const config: EpayClientConfig = {
    partnerID: options.epayId,
    key: options.epayKey,
    signType: 'MD5',
    merchantPrivateKey: '',
    platformPublicKey: '',
    payAddress: options.payAddress,
  };
  if (paymentSetting.epaySignType === EPAY_SIGN_TYPE_RSA) {
    config.signType = 'RSA';
    config.merchantPrivateKey = paymentSetting.epayMerchantPrivateKey;
    config.platformPublicKey = paymentSetting.epayPlatformPublicKey;
  } else if (options.epayKey.trim() === '') {
    return null;
  }
  return config;
}

/**
 * The sign/verify and purchase algorithms are go-epay v0.0.6's, ported once in
 * `src/service/subscription.ts` (see that file's header: the helpers are
 * exported so other modules reuse the exact algorithms). They are re-exported
 * here so the wallet payment code has a single entry point, and so this port
 * does not grow a second, drifting copy of the 易支付 signing rules.
 *
 * `epayVerify(config, params)` returns go-epay's `VerifyRes`: the callback
 * fields plus `verifyStatus`. It throws when the RSA keys or the callback
 * timestamp are unusable, which is Go's `err != nil` branch — the caller must
 * reject the callback. `epayPurchase(config, payAddress, args)` returns the
 * signed parameter map and the submit URL (`/submit.php` for MD5,
 * `/api/pay/submit` for RSA), which the browser posts.
 */
export {
  epayPurchase,
  epayVerify,
  type EpayConfig,
  type EpayVerifyInfo,
} from '../subscription';

/**
 * `controller.epayCallbackPartnerMatches` — the RSA callback must name this
 * merchant's pid, or a different merchant's gateway could post into ours
 * (commit 1a395c76a). The MD5 variant binds the key into the signature itself.
 */
export function epayCallbackPartnerMatches(params: Record<string, string>, config: EpayClientConfig | null): boolean {
  if (config === null) return false;
  if (config.signType.toUpperCase() !== EPAY_SIGN_TYPE_RSA) return true;
  if (config.partnerID.trim() === '') return false;
  return params['pid'] === config.partnerID;
}

// ---------------------------------------------------------------------------
// Availability (`controller/payment_webhook_availability.go`, Epay half).
// ---------------------------------------------------------------------------

/** `isEpayWebhookConfigured`. */
export function isEpayWebhookConfigured(options: PaymentOptions): boolean {
  if (options.payAddress.trim() === '' || options.epayId.trim() === '') return false;
  const paymentSetting = getPaymentSetting();
  if (paymentSetting.epaySignType === EPAY_SIGN_TYPE_RSA) {
    return (
      paymentSetting.epayMerchantPrivateKey.trim() !== '' &&
      paymentSetting.epayPlatformPublicKey.trim() !== ''
    );
  }
  return options.epayKey.trim() !== '';
}

/** `isEpayTopUpEnabled`. */
export async function isEpayTopUpEnabled(executor: Prisma.TransactionClient | PrismaClient): Promise<boolean> {
  if (!isPaymentComplianceConfirmed()) return false;
  const options = await loadPaymentOptions(executor);
  return isEpayWebhookConfigured(options) && parsePayMethods(options.payMethodsRaw).length > 0;
}

export function isEpayWebhookEnabled(options: PaymentOptions): boolean {
  return isPaymentComplianceConfirmed() && isEpayWebhookConfigured(options) && parsePayMethods(options.payMethodsRaw).length > 0;
}

/** `operation_setting.ContainsPayMethod` against the parsed method list. */
export function parsePayMethods(raw: string): Record<string, string>[] {
  try {
    const parsed: unknown = unmarshal(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is Record<string, string> =>
        typeof item === 'object' && item !== null && !Array.isArray(item),
    );
  } catch {
    return [];
  }
}

export function containsPayMethod(raw: string, method: string): boolean {
  return parsePayMethods(raw).some((payMethod) => payMethod['type'] === method);
}

// ---------------------------------------------------------------------------
// Order completion (`model/topup.go` RechargeEpay).
// ---------------------------------------------------------------------------

/** The projection `GetUserGroup(id, true)` answers. */
export async function getUserGroup(executor: Prisma.TransactionClient, userId: number): Promise<string> {
  const user = await executor.user.findFirst({
    where: { id: userId, deleted_at: null },
    select: { group: true },
  });
  if (user === null) throw new Error('record not found');
  return user.group;
}

/**
 * `model.RechargeEpay`: the row lock, status check, success update and the
 * wallet credit complete in one transaction, so a repeated or concurrent
 * callback (across instances too) credits at most once. `alreadyDone=true`
 * means the order was completed earlier and this is an idempotent replay.
 */
export async function rechargeEpay(
  store: TopUpStore,
  tradeNo: string,
  actualPaymentMethod: string,
  callerIp: string,
  logWriter?: TopUpLogWriter,
): Promise<boolean> {
  if (tradeNo === '') throw new Error('payment order number not provided');
  let alreadyDone = false;
  let creditedUserId = 0;
  let quotaToAdd = 0;
  let payMoney = 0;
  let paymentMethod = '';
  await store.db.$transaction(async (tx) => {
    await lockTopUpByTradeNo(tx, store, tradeNo);
    const topUp = await tx.topUp.findFirst({ where: { trade_no: tradeNo } });
    if (topUp === null) throw new TopUpNotFoundError();
    if (topUp.payment_provider !== PAYMENT_PROVIDER_EPAY) throw new PaymentMethodMismatchError();
    if (topUp.status === TOPUP_STATUS_SUCCESS) {
      alreadyDone = true;
      return;
    }
    if (topUp.status !== TOPUP_STATUS_PENDING) throw new TopUpStatusInvalidError();
    paymentMethod = topUp.payment_method;
    if (actualPaymentMethod !== '' && topUp.payment_method !== actualPaymentMethod) {
      paymentMethod = actualPaymentMethod;
    }
    try {
      quotaToAdd = walletQuotaFromDecimalStrict(Number(topUp.amount) * quotaPerUnit.value);
    } catch {
      throw new PaymentMessageError('Invalid top-up quota');
    }
    if (quotaToAdd <= 0) throw new PaymentMessageError('Invalid top-up quota');
    await tx.topUp.update({
      where: { id: topUp.id },
      data: {
        complete_time: BigInt(Math.floor(Date.now() / 1000)),
        status: TOPUP_STATUS_SUCCESS,
        payment_method: paymentMethod,
      },
    });
    const creditError = await creditTopUpQuota(tx, Number(topUp.user_id), quotaToAdd);
    if (creditError !== null) throw new PaymentMessageError(creditError.key, creditError.params);
    creditedUserId = Number(topUp.user_id);
    payMoney = topUp.money;
  });
  if (alreadyDone) return true;
  if (creditedUserId > 0) {
    sysLog(logText(
      'Epay top-up succeeded trade_no=%s user_id=%d quota_to_add=%d money=%.2f',
      tradeNo, creditedUserId, quotaToAdd, payMoney,
    ));
    await recordTopupLog(
      store.db,
      creditedUserId,
      newMessage('Online top-up succeeded, amount added: {{quota}}, payment amount: {{amount}}', {
        quota: formatQuota(quotaToAdd),
        amount: payMoney.toFixed(6),
      }),
      callerIp,
      paymentMethod,
      PAYMENT_PROVIDER_EPAY,
      logWriter,
    );
  }
  return false;
}
