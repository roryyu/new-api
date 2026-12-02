/**
 * The subscription slice of the Go gateway, ported from:
 *
 * - `model/subscription.go` — plan / order / user-subscription data access and
 *   the idempotent order-completion transaction
 * - `service/subscription_reset_task.go` — the master-node quota reset loop
 * - `controller/topup.go` (`GetEpayClient`, `epayCallbackPartnerMatches`) and
 *   `service/epay.go` (`GetCallbackAddress`) — epay client resolution
 * - `controller/topup_creem.go` (`genCreemLink`), the Stripe checkout session
 *   call in `controller/subscription_payment_stripe.go`, and the go-epay
 *   sign/verify algorithms reimplemented with `node:crypto`
 *
 * It deliberately does NOT import `src/service/payment/*`: the payment module
 * is ported in parallel, and the subscription flows must own their signature
 * verification locally. Verification helpers are exported so other modules can
 * reuse the exact algorithms without taking a dependency on the Go tree.
 */

import {
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  randomInt,
  sign as nodeSign,
  timingSafeEqual,
  verify as cryptoVerify,
  type KeyObject,
} from 'node:crypto';
import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import type { IncomingMessage } from 'node:http';
import type { Request } from 'express';
import { Prisma, type SubscriptionOrder, type SubscriptionPlan, type UserSubscription } from '../../generated/sqlite';

import { quotaPerUnit } from '../common/constants';
import { marshal, unmarshal } from '../common/json';
import { newMessage, type Message } from '../common/message';
import { loadEnv, type ServerEnv } from '../config/env';
import { DatabaseService } from '../db/database';
import { getQuotaDisplayType, QuotaDisplayType } from '../setting/operation-setting/general-setting';
import {
  EpaySignType,
  getPaymentSetting,
  isPaymentComplianceConfirmed,
} from '../setting/operation-setting/payment-setting';
import { containsPayMethod } from '../setting/operation-setting/payment-setting-old';

// ---- Status / provider constants (`common/constants.go`, `model/topup.go`) ----

const TOPUP_STATUS_PENDING = 'pending';
const TOPUP_STATUS_SUCCESS = 'success';
const TOPUP_STATUS_FAILED = 'failed';
const TOPUP_STATUS_EXPIRED = 'expired';

const PAYMENT_METHOD_BALANCE = 'balance';
const PAYMENT_METHOD_STRIPE = 'stripe';
const PAYMENT_METHOD_CREEM = 'creem';
const PAYMENT_METHOD_WAFFO_PANCAKE = 'waffo_pancake';
const PAYMENT_METHOD_EPAY = 'epay';

const PAYMENT_PROVIDER_BALANCE = 'balance';
const PAYMENT_PROVIDER_EPAY = 'epay';
const PAYMENT_PROVIDER_STRIPE = 'stripe';
const PAYMENT_PROVIDER_CREEM = 'creem';
const PAYMENT_PROVIDER_WAFFO_PANCAKE = 'waffo_pancake';

// `common.MaxWalletQuota` (`common/quota_math.go:16`).
const MAX_WALLET_QUOTA = 2 ** 53 - 1;

// `model/subscription.go` duration units.
export const SUBSCRIPTION_DURATION_YEAR = 'year';
export const SUBSCRIPTION_DURATION_MONTH = 'month';
export const SUBSCRIPTION_DURATION_DAY = 'day';
export const SUBSCRIPTION_DURATION_HOUR = 'hour';
export const SUBSCRIPTION_DURATION_CUSTOM = 'custom';

// `model/subscription.go` reset periods.
export const SUBSCRIPTION_RESET_NEVER = 'never';
export const SUBSCRIPTION_RESET_DAILY = 'daily';
export const SUBSCRIPTION_RESET_WEEKLY = 'weekly';
export const SUBSCRIPTION_RESET_MONTHLY = 'monthly';
export const SUBSCRIPTION_RESET_CUSTOM = 'custom';

export const LOG_TYPE_TOPUP = 1;
export const LOG_TYPE_MANAGE = 3;

const SUBSCRIPTION_PLAN_CACHE_TTL_MS = 300 * 1000;

// `service/subscription_reset_task.go`.
const SUBSCRIPTION_RESET_TICK_MS = 60 * 1000;
const SUBSCRIPTION_RESET_BATCH_SIZE = 300;
const SUBSCRIPTION_CLEANUP_INTERVAL_MS = 30 * 60 * 1000;
const SUBSCRIPTION_CLEANUP_RETENTION_SECONDS = 7 * 24 * 3600;

// go-epay `StatusTradeSuccess` and RSA timestamp tolerance (±5 minutes).
const EPAY_TRADE_STATUS_SUCCESS = 'TRADE_SUCCESS';
const EPAY_RSA_TIMESTAMP_TOLERANCE_SECONDS = 300;

// Stripe webhook signature tolerance (stripe-go default).
const STRIPE_WEBHOOK_TOLERANCE_SECONDS = 300;

/**
 * An error raised by subscription flows. Plain `Error`s render as free text in
 * payment error bodies; instances carrying `fields` correspond to Go's
 * `*common.Message` values whose `Fields()` merge into the response.
 */
export class SubscriptionError extends Error {
  readonly fields: Record<string, unknown> | null;

  constructor(message: string, fields: Record<string, unknown> | null = null) {
    super(message);
    this.fields = fields;
  }
}

/** `common.NewMessage` surfaced as an error so `paymentError` can merge fields. */
export function subscriptionMessage(key: string, params?: Record<string, unknown>): SubscriptionError {
  const message = newMessage(key, params);
  return new SubscriptionError(message.key, messageFieldsOf(message));
}

function messageFieldsOf(message: Message): Record<string, unknown> {
  const fields: Record<string, unknown> = { message_key: message.key };
  if (message.params && Object.keys(message.params).length > 0) fields['message_params'] = message.params;
  return fields;
}

export function isSubscriptionMessageError(error: unknown): error is SubscriptionError & { fields: Record<string, unknown> } {
  return error instanceof SubscriptionError && error.fields !== null;
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

function bigNow(): bigint {
  return BigInt(nowSeconds());
}

/** Render a Go-style template `{{param}}` message the way `messageText` does. */
function renderMessage(message: Message): string {
  if (!message.params || Object.keys(message.params).length === 0) return message.key;
  let text = message.key;
  for (const [name, value] of Object.entries(message.params)) {
    text = text.replaceAll(`{{${name}}}`, String(value));
  }
  return text;
}

/**
 * Convert Prisma row values into JSON-safe values matching Go's `encoding/json`
 * output: 64-bit integers become numbers (Go `int64` fields marshal as numbers),
 * decimals become numbers, and `DateTime` columns (unused here) become seconds.
 */
export function jsonValue(value: unknown): unknown {
  if (typeof value === 'bigint') {
    return value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER)
      ? Number(value)
      : value.toString();
  }
  if (value instanceof Prisma.Decimal) return value.toNumber();
  if (value instanceof Date) return Math.floor(value.getTime() / 1000);
  if (Array.isArray(value)) return value.map(jsonValue);
  if (value !== null && typeof value === 'object') {
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) result[key] = jsonValue(item);
    return result;
  }
  return value;
}

/** `model.NormalizeResetPeriod`. */
export function normalizeResetPeriod(period: string): string {
  const trimmed = (period ?? '').trim();
  switch (trimmed) {
    case SUBSCRIPTION_RESET_DAILY:
    case SUBSCRIPTION_RESET_WEEKLY:
    case SUBSCRIPTION_RESET_MONTHLY:
    case SUBSCRIPTION_RESET_CUSTOM:
      return trimmed;
    default:
      return SUBSCRIPTION_RESET_NEVER;
  }
}

/** `model.calcPlanEndTime` — Go `AddDate` month/year overflow matches JS `setMonth`/`setFullYear`. */
export function calcPlanEndTime(startSeconds: number, plan: SubscriptionPlan): number {
  const start = new Date(startSeconds * 1000);
  const durationValue = plan.duration_value;
  switch (plan.duration_unit) {
    case SUBSCRIPTION_DURATION_YEAR: {
      if (durationValue <= 0) throw new Error('duration_value must be > 0');
      const next = new Date(start);
      next.setFullYear(next.getFullYear() + durationValue);
      return Math.floor(next.getTime() / 1000);
    }
    case SUBSCRIPTION_DURATION_MONTH: {
      if (durationValue <= 0) throw new Error('duration_value must be > 0');
      const next = new Date(start);
      next.setMonth(next.getMonth() + durationValue);
      return Math.floor(next.getTime() / 1000);
    }
    case SUBSCRIPTION_DURATION_DAY: {
      if (durationValue <= 0) throw new Error('duration_value must be > 0');
      return startSeconds + durationValue * 24 * 3600;
    }
    case SUBSCRIPTION_DURATION_HOUR: {
      if (durationValue <= 0) throw new Error('duration_value must be > 0');
      return startSeconds + durationValue * 3600;
    }
    case SUBSCRIPTION_DURATION_CUSTOM: {
      const customSeconds = Number(plan.custom_seconds);
      if (customSeconds <= 0) throw new Error('custom_seconds must be > 0');
      return startSeconds + customSeconds;
    }
    default:
      throw new Error(`invalid duration_unit: ${plan.duration_unit}`);
  }
}

/** `model.calcNextResetTime` — local-timezone alignment, `0` when past the subscription end. */
export function calcNextResetTime(baseSeconds: number, plan: SubscriptionPlan, endUnix: number): number {
  const period = normalizeResetPeriod(plan.quota_reset_period);
  if (period === SUBSCRIPTION_RESET_NEVER) return 0;
  const base = new Date(baseSeconds * 1000);
  let next: Date;
  switch (period) {
    case SUBSCRIPTION_RESET_DAILY: {
      next = new Date(base.getFullYear(), base.getMonth(), base.getDate(), 0, 0, 0, 0);
      next.setDate(next.getDate() + 1);
      break;
    }
    case SUBSCRIPTION_RESET_WEEKLY: {
      // Align to next Monday 00:00 (Sunday=0 in JS, converted to Monday=1..Sunday=7).
      let weekday = base.getDay();
      if (weekday === 0) weekday = 7;
      const daysUntil = 8 - weekday;
      next = new Date(base.getFullYear(), base.getMonth(), base.getDate(), 0, 0, 0, 0);
      next.setDate(next.getDate() + daysUntil);
      break;
    }
    case SUBSCRIPTION_RESET_MONTHLY: {
      // First day of next month 00:00.
      next = new Date(base.getFullYear(), base.getMonth(), 1, 0, 0, 0, 0);
      next.setMonth(next.getMonth() + 1);
      break;
    }
    case SUBSCRIPTION_RESET_CUSTOM: {
      const seconds = Number(plan.quota_reset_custom_seconds);
      if (seconds <= 0) return 0;
      return baseSeconds + seconds;
    }
    default:
      return 0;
  }
  const nextUnix = Math.floor(next.getTime() / 1000);
  if (endUnix > 0 && nextUnix > endUnix) return 0;
  return nextUnix;
}

/** `model.calcSubscriptionBalanceQuota` — ceil(price × quota-per-unit), strictly bounded. */
function calcSubscriptionBalanceQuota(priceAmount: Prisma.Decimal): number {
  if (priceAmount.lte(0)) return 0;
  if (quotaPerUnit.value <= 0) throw subscriptionMessage('Quota unit is misconfigured');
  const quota = priceAmount.mul(new Prisma.Decimal(quotaPerUnit.value)).ceil();
  if (!quota.isFinite() || quota.lt(0) || quota.gt(new Prisma.Decimal(MAX_WALLET_QUOTA))) {
    throw new SubscriptionError('Quota amount is out of range');
  }
  return quota.toNumber();
}

// ---- go-epay algorithms (github.com/Calcium-Ion/go-epay, reimplemented) ----

export interface EpayConfig {
  partnerID: string;
  key: string;
  signType: 'MD5' | 'RSA';
  merchantPrivateKey: string;
  platformPublicKey: string;
}

export interface EpayVerifyInfo {
  verifyStatus: boolean;
  tradeStatus: string;
  serviceTradeNo: string;
  type: string;
  tradeNo: string;
  name: string;
  money: string;
}

function sortSignEntries(entries: Array<[string, string]>): Array<[string, string]> {
  return entries.slice().sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
}

/** go-epay `generateSign` — MD5 purchase/callback signing over the filtered params. */
function epayGenerateSign(params: Record<string, string>, key: string): string {
  const entries: Array<[string, string]> = [];
  for (const [k, v] of Object.entries(params)) {
    if (k === 'sign' || k === 'sign_type' || v === '') continue;
    if (k.includes('&') || k.includes('=')) throw new Error(`illegal character in key ${k}`);
    if (v.includes('&')) throw new Error(`illegal character in value of key ${k}`);
    entries.push([k, v]);
  }
  const content = sortSignEntries(entries)
    .map(([k, v]) => `${k}=${v}`)
    .join('&');
  return createHash('md5').update(content + key).digest('hex');
}

/** go-epay `rsaSignContent` — RSA content shares the MD5 filter plus whitespace-only values. */
function epayRsaSignContent(params: Record<string, string>): string {
  const entries: Array<[string, string]> = [];
  for (const [k, v] of Object.entries(params)) {
    if (k === 'sign' || k === 'sign_type' || v.trim() === '') continue;
    if (k.includes('&') || k.includes('=')) throw new Error(`illegal character in key ${k}`);
    if (v.includes('&')) throw new Error(`illegal character in value of key ${k}`);
    entries.push([k, v]);
  }
  return sortSignEntries(entries)
    .map(([k, v]) => `${k}=${v}`)
    .join('&');
}

function parseRsaPrivateKey(pem: string): KeyObject {
  const value = pem.trim();
  try {
    return createPrivateKey(value);
  } catch {
    // Bare base64 bodies: go-epay accepts PKCS#1 and PKCS#8 PEM; try both wraps.
    const base64 = value.replace(/-----[A-Z ]+-----/g, '').replace(/\s+/g, '');
    for (const label of ['RSA PRIVATE KEY', 'PRIVATE KEY']) {
      const wrapped = `-----BEGIN ${label}-----\n${base64}\n-----END ${label}-----`;
      try {
        return createPrivateKey(wrapped);
      } catch {
        // try the next label
      }
    }
    throw new Error('invalid epay merchant private key');
  }
}

function parseRsaPublicKey(pem: string): KeyObject {
  const value = pem.trim();
  try {
    return createPublicKey(value);
  } catch {
    const base64 = value.replace(/-----[A-Z ]+-----/g, '').replace(/\s+/g, '');
    for (const label of ['PUBLIC KEY', 'RSA PUBLIC KEY']) {
      const wrapped = `-----BEGIN ${label}-----\n${base64}\n-----END ${label}-----`;
      try {
        return createPublicKey(wrapped);
      } catch {
        // try the next label
      }
    }
    throw new Error('invalid epay platform public key');
  }
}

function constantTimeHexEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

/** go-epay `Client.Purchase` — build the signed purchase parameter map and submit path. */
export function epayPurchase(
  config: EpayConfig,
  payAddress: string,
  args: { type: string; serviceTradeNo: string; name: string; money: string; device: string; notifyUrl: string; returnUrl: string },
): { uri: string; params: Record<string, string> } {
  let base: URL;
  try {
    base = new URL(payAddress);
  } catch {
    throw new Error('invalid epay pay address');
  }
  const params: Record<string, string> = {
    type: args.type,
    out_trade_no: args.serviceTradeNo,
    notify_url: args.notifyUrl,
    name: args.name,
    money: args.money,
    device: args.device,
  };
  if (args.returnUrl !== '') params['return_url'] = args.returnUrl;

  const joinPath = (sub: string): string => {
    const basePath = base.pathname.replace(/\/+$/, '');
    return `${basePath}/${sub.replace(/^\/+/, '')}`;
  };

  if (config.signType === 'RSA') {
    params['pid'] = config.partnerID;
    params['timestamp'] = String(nowSeconds());
    const content = epayRsaSignContent(params);
    // `crypto.sign` with an RSA key and no padding option produces
    // RSASSA-PKCS1-v1_5, i.e. Go's `rsa.SignPKCS1v15(..., crypto.SHA256)`
    // (SHA256withRSA) over the same content go-epay signs.
    params['sign'] = nodeSign('RSA-SHA256', Buffer.from(content, 'utf8'), parseRsaPrivateKey(config.merchantPrivateKey)).toString('base64');
    params['sign_type'] = 'RSA';
    base.pathname = joinPath('/api/pay/submit');
  } else {
    params['sign'] = epayGenerateSign(params, config.key);
    params['sign_type'] = 'MD5';
    base.pathname = joinPath('/submit.php');
  }
  return { uri: base.toString(), params };
}

/** go-epay `Client.Verify` — signature check first, then RSA timestamp tolerance. */
export function epayVerify(config: EpayConfig, params: Record<string, string>): EpayVerifyInfo {
  const info: EpayVerifyInfo = {
    verifyStatus: false,
    tradeStatus: params['trade_status'] ?? '',
    serviceTradeNo: params['out_trade_no'] ?? '',
    type: params['type'] ?? '',
    tradeNo: params['trade_no'] ?? '',
    name: params['name'] ?? '',
    money: params['money'] ?? '',
  };
  if (config.signType === 'RSA') {
    const signature = params['sign'] ?? '';
    if (signature === '') return info;
    const content = epayRsaSignContent(params);
    const signatureBytes = Buffer.from(signature, 'base64');
    const ok = cryptoVerify('RSA-SHA256', Buffer.from(content, 'utf8'), parseRsaPublicKey(config.platformPublicKey), signatureBytes);
    if (!ok) return info;
    const timestamp = Number(params['timestamp'] ?? '0');
    if (!Number.isFinite(timestamp) || Math.abs(nowSeconds() - timestamp) > EPAY_RSA_TIMESTAMP_TOLERANCE_SECONDS) {
      throw new Error('invalid timestamp');
    }
    info.verifyStatus = true;
    return info;
  }
  const expected = epayGenerateSign(params, config.key);
  info.verifyStatus = constantTimeHexEqual(params['sign'] ?? '', expected);
  return info;
}

// ---- Exported settings helpers ----

export interface SubscriptionOptionSnapshot {
  serverAddress: string;
  customCallbackAddress: string;
  payAddress: string;
  epayId: string;
  epayKey: string;
  stripeApiSecret: string;
  stripeWebhookSecret: string;
  creemApiKey: string;
  creemTestMode: boolean;
  creemWebhookSecret: string;
  waffoPancakeMerchantID: string;
  waffoPancakePrivateKey: string;
  waffoPancakeStoreID: string;
  waffoPancakeProductID: string;
  waffoPancakeReturnURL: string;
}

const OPTION_SNAPSHOT_TTL_MS = 5000;

@Injectable()
export class SubscriptionService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(SubscriptionService.name);
  private readonly env: ServerEnv;

  /** In-process plan cache mirroring Go's `cachex.HybridCache` memory tier. */
  private readonly planCache = new Map<number, { plan: SubscriptionPlan; expiry: number }>();
  private readonly optionCache = new Map<string, { value: string; expiry: number }>();
  private optionSnapshotCache: { value: SubscriptionOptionSnapshot; expiry: number } | null = null;

  /** `controller.LockOrder` — per-tradeNo ref-counted mutex. */
  private readonly orderLocks = new Map<string, Promise<void>>();

  // Reset task state (`service/subscription_reset_task.go`).
  private resetTimer: NodeJS.Timeout | null = null;
  private resetRunning = false;
  private cleanupLast = 0;
  private destroyed = false;

  constructor(private readonly database: DatabaseService) {
    this.env = loadEnv();
  }

  onModuleInit(): void {
    // `StartSubscriptionQuotaResetTask` runs on the master node only.
    if (!this.env.server.isMasterNode || this.destroyed) return;
    this.logger.log(`subscription quota reset task started: tick=${SUBSCRIPTION_RESET_TICK_MS}ms`);
    this.resetTimer = setInterval(() => {
      void this.runSubscriptionQuotaResetOnce();
    }, SUBSCRIPTION_RESET_TICK_MS);
    this.resetTimer.unref?.();
    void this.runSubscriptionQuotaResetOnce();
  }

  onModuleDestroy(): void {
    this.destroyed = true;
    if (this.resetTimer !== null) {
      clearInterval(this.resetTimer);
      this.resetTimer = null;
    }
  }

  // ---- Low-level helpers ----

  /** Quote an identifier the way each dialect expects (`model/main.go` `refCol` logic). */
  private quoteIdent(name: string): string {
    return this.database.mainSource.engine === 'postgres' ? `"${name}"` : `\`${name}\``;
  }

  /**
   * A raw SELECT that acquires Go's `lockForUpdate` row lock. `?` placeholders
   * are rewritten to `$n` on PostgreSQL, which is the only dialect that uses
   * them; `lockClause()` drops `FOR UPDATE` on SQLite.
   */
  private async lockRows(
    tx: Prisma.TransactionClient,
    sql: string,
    params: unknown[],
  ): Promise<void> {
    const lock = this.database.lockClause();
    let query = `${sql} ${lock}`.trim();
    if (this.database.mainSource.engine === 'postgres') {
      let index = 0;
      query = query.replace(/\?/g, () => `$${++index}`);
    }
    await tx.$queryRawUnsafe(query, ...params);
  }

  /** `controller.LockOrder` / `UnlockOrder`: serialize callbacks per trade number. */
  async withOrderLock<T>(tradeNo: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.orderLocks.get(tradeNo) ?? Promise.resolve();
    let release!: () => void;
    const tail = previous.then(
      () => new Promise<void>((resolve) => {
        release = resolve;
      }),
    );
    this.orderLocks.set(tradeNo, tail);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      void tail.then(() => {
        if (this.orderLocks.get(tradeNo) === tail) this.orderLocks.delete(tradeNo);
      }).catch(() => undefined);
    }
  }

  private async optionValue(key: string): Promise<string> {
    const cached = this.optionCache.get(key);
    if (cached && cached.expiry > Date.now()) return cached.value;
    const row = await this.database.main.option.findUnique({ where: { key }, select: { value: true } });
    const value = row?.value ?? '';
    this.optionCache.set(key, { value, expiry: Date.now() + OPTION_SNAPSHOT_TTL_MS });
    return value;
  }

  /** One rounded read of every option row the subscription flows need. */
  private async optionSnapshotValues(): Promise<SubscriptionOptionSnapshot> {
    if (this.optionSnapshotCache && this.optionSnapshotCache.expiry > Date.now()) return this.optionSnapshotCache.value;
    const keys = [
      'ServerAddress',
      'CustomCallbackAddress',
      'PayAddress',
      'EpayId',
      'EpayKey',
      'StripeApiSecret',
      'StripeWebhookSecret',
      'CreemApiKey',
      'CreemTestMode',
      'CreemWebhookSecret',
      'WaffoPancakeMerchantID',
      'WaffoPancakePrivateKey',
      'WaffoPancakeStoreID',
      'WaffoPancakeProductID',
      'WaffoPancakeReturnURL',
    ];
    const rows = await this.database.main.option.findMany({ where: { key: { in: keys } }, select: { key: true, value: true } });
    const map = new Map(rows.map((row) => [row.key, row.value]));
    const get = (key: string): string => map.get(key) ?? '';
    const snapshot: SubscriptionOptionSnapshot = {
      serverAddress: get('ServerAddress'),
      customCallbackAddress: get('CustomCallbackAddress'),
      payAddress: get('PayAddress'),
      epayId: get('EpayId'),
      epayKey: get('EpayKey'),
      stripeApiSecret: get('StripeApiSecret'),
      stripeWebhookSecret: get('StripeWebhookSecret'),
      creemApiKey: get('CreemApiKey'),
      creemTestMode: get('CreemTestMode') === 'true',
      creemWebhookSecret: get('CreemWebhookSecret'),
      waffoPancakeMerchantID: get('WaffoPancakeMerchantID'),
      waffoPancakePrivateKey: get('WaffoPancakePrivateKey'),
      waffoPancakeStoreID: get('WaffoPancakeStoreID'),
      waffoPancakeProductID: get('WaffoPancakeProductID'),
      waffoPancakeReturnURL: get('WaffoPancakeReturnURL'),
    };
    this.optionSnapshotCache = { value: snapshot, expiry: Date.now() + OPTION_SNAPSHOT_TTL_MS };
    return snapshot;
  }

  /** `service.GetCallbackAddress`. */
  async getCallbackAddress(): Promise<string> {
    const options = await this.optionSnapshotValues();
    const custom = options.customCallbackAddress.trim();
    if (custom !== '') return custom;
    return options.serverAddress.trim();
  }

  /** `controller.paymentReturnPath`. */
  async paymentReturnPath(suffix: string): Promise<string> {
    const options = await this.optionSnapshotValues();
    return `${options.serverAddress.replace(/\/+$/, '')}${suffix}`;
  }

  /** Public read of the provider option snapshot for controller checks. */
  async optionSnapshot(): Promise<SubscriptionOptionSnapshot> {
    return this.optionSnapshotValues();
  }

  /** `model.GetUserById(userId, false)` — the columns the payment flows read. */
  async getUserById(userId: number): Promise<{ id: number; username: string; email: string; group: string; quota: bigint; setting: string; stripe_customer: string } | null> {
    return this.getUserByIdTx(userId);
  }

  /** `controller.GetEpayClient` ported to a config record. */
  async getEpayConfig(): Promise<EpayConfig | null> {
    const options = await this.optionSnapshotValues();
    if (options.payAddress === '' || options.epayId === '') return null;
    const payment = getPaymentSetting();
    if (payment.epaySignType === EpaySignType.rsa) {
      if (payment.epayMerchantPrivateKey === '' || payment.epayPlatformPublicKey === '') return null;
      return {
        partnerID: options.epayId,
        key: options.epayKey,
        signType: 'RSA',
        merchantPrivateKey: payment.epayMerchantPrivateKey,
        platformPublicKey: payment.epayPlatformPublicKey,
      };
    }
    if (options.epayKey === '') return null;
    return {
      partnerID: options.epayId,
      key: options.epayKey,
      signType: 'MD5',
      merchantPrivateKey: '',
      platformPublicKey: '',
    };
  }

  /** `controller.epayCallbackPartnerMatches`. */
  epayCallbackPartnerMatches(config: EpayConfig, params: Record<string, string>): boolean {
    if (config.signType.toUpperCase() !== 'RSA') return true;
    const expectedPID = config.partnerID;
    if (expectedPID.trim() === '') return false;
    return (params['pid'] ?? '') === expectedPID;
  }

  // ---- Plan cache (`model.getSubscriptionPlanByIdTx`) ----

  invalidateSubscriptionPlanCache(planId: number): void {
    if (planId > 0) this.planCache.delete(planId);
    else this.planCache.clear();
  }

  private normalizePlanDefaults(plan: SubscriptionPlan): SubscriptionPlan {
    // `SubscriptionPlan.NormalizeDefaults`: nullable booleans read as true.
    if (plan.allow_balance_pay === null) plan = { ...plan, allow_balance_pay: true };
    if (plan.allow_wallet_overflow === null) plan = { ...plan, allow_wallet_overflow: true };
    return plan;
  }

  async getSubscriptionPlanById(id: number, tx?: Prisma.TransactionClient): Promise<SubscriptionPlan | null> {
    if (id <= 0) throw new SubscriptionError('invalid plan id');
    const cached = this.planCache.get(id);
    if (cached && cached.expiry > Date.now()) return this.normalizePlanDefaults(cached.plan);
    const client = tx ?? this.database.main;
    const plan = await client.subscriptionPlan.findUnique({ where: { id } });
    if (plan === null) return null;
    const normalized = this.normalizePlanDefaults(plan);
    this.planCache.set(id, { plan: normalized, expiry: Date.now() + SUBSCRIPTION_PLAN_CACHE_TTL_MS });
    return normalized;
  }

  // ---- Shared row helpers ----

  private async getUserByIdTx(userId: number, tx?: Prisma.TransactionClient): Promise<{ id: number; username: string; email: string; group: string; quota: bigint; setting: string; stripe_customer: string } | null> {
    const client = tx ?? this.database.main;
    return client.user.findUnique({
      where: { id: userId },
      select: { id: true, username: true, email: true, group: true, quota: true, setting: true, stripe_customer: true },
    });
  }

  /** `model.RecordLog` — a user-history row; content is the rendered message text. */
  async recordUserLog(userId: number, type: number, content: string): Promise<void> {
    try {
      const user = await this.database.main.user.findUnique({ where: { id: userId }, select: { username: true } });
      await this.database.main.log.create({
        data: {
          user_id: BigInt(userId),
          created_at: bigNow(),
          type: BigInt(type),
          content,
          username: user?.username ?? '',
          is_stream: false,
          channel_id: BigInt(0),
          group: '',
          other: '',
        },
      });
    } catch (error) {
      this.logger.warn(`failed to write subscription user log for user ${userId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** `SubscriptionOrder.Insert` — a pending order row. */
  async insertSubscriptionOrder(input: {
    userId: number;
    planId: number;
    money: number;
    tradeNo: string;
    paymentMethod: string;
    paymentProvider: string;
  }): Promise<void> {
    await this.database.main.subscriptionOrder.create({
      data: {
        user_id: BigInt(input.userId),
        plan_id: BigInt(input.planId),
        money: input.money,
        trade_no: input.tradeNo,
        payment_method: input.paymentMethod,
        payment_provider: input.paymentProvider,
        status: TOPUP_STATUS_PENDING,
        create_time: bigNow(),
        complete_time: BigInt(0),
        provider_payload: '',
      },
    });
  }

  /** `order.Status = TopUpStatusFailed; order.Update()` — session failure path. */
  async failSubscriptionOrder(tradeNo: string): Promise<void> {
    await this.database.main.subscriptionOrder.update({ where: { trade_no: tradeNo }, data: { status: TOPUP_STATUS_FAILED } });
  }

  /** `client.Purchase` with the configured pay address. */
  async epayPurchaseRequest(
    config: EpayConfig,
    args: { type: string; serviceTradeNo: string; name: string; money: string; device: string; notifyUrl: string; returnUrl: string },
  ): Promise<{ uri: string; params: Record<string, string> }> {
    const options = await this.optionSnapshotValues();
    return epayPurchase(config, options.payAddress, args);
  }

  // ---- Plans: list / admin CRUD ----

  /** `controller.GetSubscriptionPlans` — enabled plans only, wrapped as {plan}. */
  async getSubscriptionPlans(): Promise<Array<{ plan: SubscriptionPlan }>> {
    if (!isPaymentComplianceConfirmed()) return [];
    const plans = await this.database.main.subscriptionPlan.findMany({
      where: { enabled: true },
      orderBy: [{ sort_order: 'desc' }, { id: 'desc' }],
    });
    return plans.map((plan) => ({ plan: this.normalizePlanDefaults(plan) }));
  }

  /** `controller.AdminListSubscriptionPlans`. */
  async adminListSubscriptionPlans(): Promise<Array<{ plan: SubscriptionPlan }>> {
    const plans = await this.database.main.subscriptionPlan.findMany({
      orderBy: [{ sort_order: 'desc' }, { id: 'desc' }],
    });
    return plans.map((plan) => ({ plan: this.normalizePlanDefaults(plan) }));
  }

  /** Shared field extraction for the admin upsert request body (`req.plan`). */
  private planRequestFields(body: Record<string, unknown>): Record<string, unknown> {
    const raw = body['plan'];
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw subscriptionMessage('Invalid parameters');
    return raw as Record<string, unknown>;
  }

  private requireNumber(fields: Record<string, unknown>, key: string, fallback = 0): number {
    const value = fields[key];
    if (value === undefined || value === null) return fallback;
    const parsed = Number(value);
    if (!Number.isFinite(parsed)) throw subscriptionMessage('Invalid parameters');
    return parsed;
  }

  private requireString(fields: Record<string, unknown>, key: string, fallback = ''): string {
    const value = fields[key];
    if (value === undefined || value === null) return fallback;
    if (typeof value !== 'string') throw subscriptionMessage('Invalid parameters');
    return value;
  }

  private optionalBool(fields: Record<string, unknown>, key: string): boolean | null {
    const value = fields[key];
    if (value === undefined || value === null) return null;
    if (typeof value !== 'boolean') throw subscriptionMessage('Invalid parameters');
    return value;
  }

  /** Validations shared by admin create and update (`AdminCreateSubscriptionPlan`). */
  private validatePlanFields(fields: Record<string, unknown>): {
    title: string;
    subtitle: string;
    priceAmount: number;
    currency: string;
    durationUnit: string;
    durationValue: number;
    customSeconds: number;
    enabled: boolean;
    sortOrder: number;
    allowBalancePay: boolean | null;
    allowWalletOverflow: boolean | null;
    stripePriceId: string;
    creemProductId: string;
    waffoPancakeProductId: string;
    maxPurchasePerUser: number;
    upgradeGroup: string;
    downgradeGroup: string;
    totalAmount: number;
    quotaResetPeriod: string;
    quotaResetCustomSeconds: number;
  } {
    const title = this.requireString(fields, 'title').trim();
    if (title === '') throw subscriptionMessage('Subscription plan title cannot be empty');
    const priceAmount = this.requireNumber(fields, 'price_amount');
    if (priceAmount < 0) throw subscriptionMessage('Price cannot be negative');
    if (priceAmount > 9999) throw subscriptionMessage('Price cannot exceed 9999');
    // Currency is forced to USD (`req.Plan.Currency = "USD"`).
    const currency = 'USD';
    let durationUnit = this.requireString(fields, 'duration_unit', '');
    if (durationUnit === '') durationUnit = SUBSCRIPTION_DURATION_MONTH;
    if (![SUBSCRIPTION_DURATION_YEAR, SUBSCRIPTION_DURATION_MONTH, SUBSCRIPTION_DURATION_DAY, SUBSCRIPTION_DURATION_HOUR, SUBSCRIPTION_DURATION_CUSTOM].includes(durationUnit)) {
      throw subscriptionMessage('Invalid parameters');
    }
    let durationValue = this.requireNumber(fields, 'duration_value', 1);
    if (!Number.isInteger(durationValue)) throw subscriptionMessage('Invalid parameters');
    if (durationValue <= 0 && durationUnit !== SUBSCRIPTION_DURATION_CUSTOM) durationValue = 1;
    const customSeconds = Math.trunc(this.requireNumber(fields, 'custom_seconds', 0));
    const enabled = fields['enabled'] === undefined ? false : fields['enabled'] === true;
    const sortOrder = Math.trunc(this.requireNumber(fields, 'sort_order', 0));
    const allowBalancePay = this.optionalBool(fields, 'allow_balance_pay');
    const allowWalletOverflow = this.optionalBool(fields, 'allow_wallet_overflow');
    const stripePriceId = this.requireString(fields, 'stripe_price_id', '');
    const creemProductId = this.requireString(fields, 'creem_product_id', '');
    const waffoPancakeProductId = this.requireString(fields, 'waffo_pancake_product_id', '');
    const maxPurchasePerUser = Math.trunc(this.requireNumber(fields, 'max_purchase_per_user', 0));
    if (maxPurchasePerUser < 0) throw subscriptionMessage('Purchase limit cannot be negative');
    const upgradeGroup = this.requireString(fields, 'upgrade_group', '').trim();
    const downgradeGroup = this.requireString(fields, 'downgrade_group', '').trim();
    // The Go handler validates upgrade/downgrade groups against
    // `ratio_setting.GetGroupRatioCopy()`; that setting is not ported yet, so
    // the existence check is skipped here.
    const totalAmount = Math.trunc(this.requireNumber(fields, 'total_amount', 0));
    if (totalAmount < 0) throw subscriptionMessage('Total quota cannot be negative');
    const quotaResetPeriod = normalizeResetPeriod(this.requireString(fields, 'quota_reset_period', ''));
    const quotaResetCustomSeconds = Math.trunc(this.requireNumber(fields, 'quota_reset_custom_seconds', 0));
    if (quotaResetPeriod === SUBSCRIPTION_RESET_CUSTOM && quotaResetCustomSeconds <= 0) {
      throw subscriptionMessage('Custom reset cycle must be greater than 0 seconds');
    }
    return {
      title,
      subtitle: this.requireString(fields, 'subtitle', ''),
      priceAmount,
      currency,
      durationUnit,
      durationValue,
      customSeconds,
      enabled,
      sortOrder,
      allowBalancePay,
      allowWalletOverflow,
      stripePriceId,
      creemProductId,
      waffoPancakeProductId,
      maxPurchasePerUser,
      upgradeGroup,
      downgradeGroup,
      totalAmount,
      quotaResetPeriod,
      quotaResetCustomSeconds,
    };
  }

  /** `controller.AdminCreateSubscriptionPlan`. */
  async adminCreateSubscriptionPlan(body: Record<string, unknown>): Promise<SubscriptionPlan> {
    const fields = this.planRequestFields(body);
    const plan = this.validatePlanFields(fields);
    const created = await this.database.main.subscriptionPlan.create({
      data: {
        title: plan.title,
        subtitle: plan.subtitle,
        price_amount: new Prisma.Decimal(plan.priceAmount),
        currency: plan.currency,
        duration_unit: plan.durationUnit,
        duration_value: plan.durationValue,
        custom_seconds: BigInt(plan.customSeconds),
        enabled: plan.enabled,
        sort_order: plan.sortOrder,
        allow_balance_pay: plan.allowBalancePay,
        allow_wallet_overflow: plan.allowWalletOverflow,
        stripe_price_id: plan.stripePriceId,
        creem_product_id: plan.creemProductId,
        waffo_pancake_product_id: plan.waffoPancakeProductId,
        max_purchase_per_user: plan.maxPurchasePerUser,
        upgrade_group: plan.upgradeGroup,
        downgrade_group: plan.downgradeGroup,
        total_amount: BigInt(plan.totalAmount),
        quota_reset_period: plan.quotaResetPeriod,
        quota_reset_custom_seconds: BigInt(plan.quotaResetCustomSeconds),
        created_at: bigNow(),
        updated_at: bigNow(),
      },
    });
    this.invalidateSubscriptionPlanCache(created.id);
    return this.normalizePlanDefaults(created);
  }

  /** `controller.AdminUpdateSubscriptionPlan` — map-style update, `updated_at` refreshed. */
  async adminUpdateSubscriptionPlan(id: number, body: Record<string, unknown>): Promise<void> {
    if (id <= 0) throw subscriptionMessage('Invalid ID');
    const fields = this.planRequestFields(body);
    const plan = this.validatePlanFields(fields);
    const data: Record<string, unknown> = {
      title: plan.title,
      subtitle: plan.subtitle,
      price_amount: new Prisma.Decimal(plan.priceAmount),
      currency: plan.currency,
      duration_unit: plan.durationUnit,
      duration_value: plan.durationValue,
      custom_seconds: BigInt(plan.customSeconds),
      enabled: plan.enabled,
      sort_order: plan.sortOrder,
      stripe_price_id: plan.stripePriceId,
      creem_product_id: plan.creemProductId,
      waffo_pancake_product_id: plan.waffoPancakeProductId,
      max_purchase_per_user: plan.maxPurchasePerUser,
      total_amount: BigInt(plan.totalAmount),
      upgrade_group: plan.upgradeGroup,
      downgrade_group: plan.downgradeGroup,
      quota_reset_period: plan.quotaResetPeriod,
      quota_reset_custom_seconds: BigInt(plan.quotaResetCustomSeconds),
      updated_at: bigNow(),
    };
    if (plan.allowBalancePay !== null) data['allow_balance_pay'] = plan.allowBalancePay;
    if (plan.allowWalletOverflow !== null) data['allow_wallet_overflow'] = plan.allowWalletOverflow;
    await this.database.main.$transaction(async (tx) => {
      await tx.subscriptionPlan.update({ where: { id }, data });
    });
    this.invalidateSubscriptionPlanCache(id);
  }

  /** `controller.AdminUpdateSubscriptionPlanStatus` (PATCH). */
  async adminUpdateSubscriptionPlanStatus(id: number, body: Record<string, unknown>): Promise<void> {
    if (id <= 0) throw subscriptionMessage('Invalid ID');
    const enabled = body['enabled'];
    if (typeof enabled !== 'boolean') throw subscriptionMessage('Invalid parameters');
    await this.database.main.subscriptionPlan.update({ where: { id }, data: { enabled } });
    this.invalidateSubscriptionPlanCache(id);
  }

  // ---- Subscription summaries / preference ----

  /** `model.GetAllActiveUserSubscriptions`. */
  async getAllActiveUserSubscriptions(userId: number): Promise<UserSubscription[]> {
    if (userId <= 0) throw new SubscriptionError('invalid userId');
    return this.database.main.userSubscription.findMany({
      where: { user_id: BigInt(userId), status: 'active', end_time: { gt: BigInt(nowSeconds()) } },
      orderBy: [{ end_time: 'desc' }, { id: 'desc' }],
    });
  }

  /** `model.GetAllUserSubscriptions`. */
  async getAllUserSubscriptions(userId: number): Promise<UserSubscription[]> {
    if (userId <= 0) throw new SubscriptionError('invalid userId');
    return this.database.main.userSubscription.findMany({
      where: { user_id: BigInt(userId) },
      orderBy: [{ end_time: 'desc' }, { id: 'desc' }],
    });
  }

  /** `model.HasActiveUserSubscription`. */
  async hasActiveUserSubscription(userId: number): Promise<boolean> {
    const count = await this.database.main.userSubscription.count({
      where: { user_id: BigInt(userId), status: 'active', end_time: { gt: BigInt(nowSeconds()) } },
    });
    return count > 0;
  }

  /** `model.UserActiveSubscriptionsAllowWalletOverflow`. */
  async userActiveSubscriptionsAllowWalletOverflow(userId: number): Promise<boolean> {
    const strictCount = await this.database.main.userSubscription.count({
      where: {
        user_id: BigInt(userId),
        status: 'active',
        end_time: { gt: BigInt(nowSeconds()) },
        allow_wallet_overflow: false,
      },
    });
    return strictCount === 0;
  }

  /** `model.GetSubscriptionPlanInfoByUserSubscriptionId` (memory-cached plan title lookup). */
  private readonly planInfoCache = new Map<number, { planId: number; planTitle: string; expiry: number }>();

  async getSubscriptionPlanInfoByUserSubscriptionId(userSubscriptionId: number): Promise<{ planId: number; planTitle: string }> {
    if (userSubscriptionId <= 0) throw new SubscriptionError('invalid userSubscriptionId');
    const cached = this.planInfoCache.get(userSubscriptionId);
    if (cached && cached.expiry > Date.now()) return { planId: cached.planId, planTitle: cached.planTitle };
    const sub = await this.database.main.userSubscription.findUnique({ where: { id: userSubscriptionId } });
    if (sub === null) throw new SubscriptionError('subscription not found');
    const plan = await this.getSubscriptionPlanById(Number(sub.plan_id));
    if (plan === null) throw new SubscriptionError('plan not found');
    const info = { planId: Number(sub.plan_id), planTitle: plan.title };
    this.planInfoCache.set(userSubscriptionId, { ...info, expiry: Date.now() + 120 * 1000 });
    return info;
  }

  /** `controller.GetSubscriptionSelf`. */
  async getSubscriptionSelf(userId: number): Promise<Record<string, unknown>> {
    const user = await this.database.main.user.findUnique({ where: { id: userId }, select: { setting: true } });
    const setting = this.parseUserSetting(user?.setting ?? '');
    const preference = normalizeBillingPreference(typeof setting['billing_preference'] === 'string' ? setting['billing_preference'] : '');
    let allSubscriptions: UserSubscription[] = [];
    let activeSubscriptions: UserSubscription[] = [];
    try {
      allSubscriptions = await this.getAllUserSubscriptions(userId);
    } catch {
      allSubscriptions = [];
    }
    try {
      activeSubscriptions = await this.getAllActiveUserSubscriptions(userId);
    } catch {
      activeSubscriptions = [];
    }
    const wrap = (subs: UserSubscription[]): unknown[] => subs.map((sub) => ({ subscription: jsonValue(sub) }));
    return {
      billing_preference: preference,
      subscriptions: wrap(activeSubscriptions),
      all_subscriptions: wrap(allSubscriptions),
    };
  }

  private parseUserSetting(setting: string): Record<string, unknown> {
    if (setting.trim() === '') return {};
    try {
      const parsed: unknown = unmarshal(setting);
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch {
      // fall through with an empty setting
    }
    return {};
  }

  /** `controller.UpdateSubscriptionPreference` — read-modify-write `user.setting`. */
  async updateBillingPreference(userId: number, preference: string): Promise<string> {
    const normalized = normalizeBillingPreference(preference);
    const user = await this.database.main.user.findUnique({ where: { id: userId }, select: { setting: true } });
    if (user === null) throw subscriptionMessage('Invalid user');
    const setting = this.parseUserSetting(user.setting);
    setting['billing_preference'] = normalized;
    await this.database.main.user.update({ where: { id: userId }, data: { setting: marshal(setting) } });
    return normalized;
  }

  // ---- Order completion / expiry (`model.CompleteSubscriptionOrder`) ----

  async getSubscriptionOrderByTradeNo(tradeNo: string): Promise<SubscriptionOrder | null> {
    if (tradeNo === '') return null;
    return this.database.main.subscriptionOrder.findUnique({ where: { trade_no: tradeNo } });
  }

  /**
   * `model.CompleteSubscriptionOrder` — idempotent activation. The order row is
   * locked with `FOR UPDATE`, cross-gateway providers are rejected, a succeeded
   * order is a no-op, and the subscription creation runs under the user row
   * lock so `MaxPurchasePerUser` serializes per user.
   */
  async completeSubscriptionOrder(
    tradeNo: string,
    providerPayload: string,
    expectedPaymentProvider: string,
    actualPaymentMethod: string,
  ): Promise<void> {
    if (tradeNo === '') throw new SubscriptionError('tradeNo is empty');
    let logUserId = 0;
    let logPlanTitle = '';
    let logMoney = 0;
    let logPaymentMethod = '';
    await this.database.main.$transaction(async (tx) => {
      const tradeCol = this.quoteIdent('trade_no');
      await this.lockRows(tx, `SELECT * FROM ${this.quoteIdent('subscription_orders')} WHERE ${tradeCol} = ?`, [tradeNo]);
      const order = await tx.subscriptionOrder.findUnique({ where: { trade_no: tradeNo } });
      if (order === null) throw new SubscriptionError('subscription order not found');
      if (expectedPaymentProvider !== '' && order.payment_provider !== expectedPaymentProvider) {
        throw new SubscriptionError('payment method mismatch');
      }
      if (order.status === TOPUP_STATUS_SUCCESS) return; // idempotent no-op
      if (order.status !== TOPUP_STATUS_PENDING) throw new SubscriptionError('subscription order status invalid');
      const plan = await this.getSubscriptionPlanById(Number(order.plan_id), tx);
      if (plan === null) throw new SubscriptionError('plan not found');
      // Lock the user row so concurrent completions of the same user's orders
      // (including across instances) serialize the MaxPurchasePerUser check.
      await this.lockRows(tx, `SELECT ${this.quoteIdent('id')} FROM ${this.quoteIdent('users')} WHERE ${this.quoteIdent('id')} = ?`, [Number(order.user_id)]);
      const subscription = await this.createUserSubscriptionFromPlanTx(tx, Number(order.user_id), plan, 'order');
      void subscription;
      await this.upsertSubscriptionTopUpTx(tx, order);
      const data: Record<string, unknown> = {
        status: TOPUP_STATUS_SUCCESS,
        complete_time: bigNow(),
      };
      if (providerPayload !== '') data['provider_payload'] = providerPayload;
      if (actualPaymentMethod !== '' && order.payment_method !== actualPaymentMethod) data['payment_method'] = actualPaymentMethod;
      await tx.subscriptionOrder.update({ where: { id: order.id }, data });
      logUserId = Number(order.user_id);
      logPlanTitle = plan.title;
      logMoney = order.money;
      logPaymentMethod = actualPaymentMethod !== '' ? actualPaymentMethod : order.payment_method;
    });
    if (logUserId > 0) {
      // `model.RecordLog(userId, LogTypeTopup, ...)`.
      await this.recordUserLog(
        logUserId,
        LOG_TYPE_TOPUP,
        renderMessage(newMessage('Subscription purchased, plan: {{plan}}, payment amount: {{amount}}, payment method: {{method}}', {
          plan: logPlanTitle,
          amount: logMoney.toFixed(2),
          method: logPaymentMethod,
        })),
      );
    }
  }

  /** `model.upsertSubscriptionTopUpTx` — receipt row keyed by trade number. */
  private async upsertSubscriptionTopUpTx(tx: Prisma.TransactionClient, order: SubscriptionOrder): Promise<void> {
    const now = bigNow();
    const existing = await tx.topUp.findUnique({ where: { trade_no: order.trade_no } });
    if (existing === null) {
      await tx.topUp.create({
        data: {
          user_id: order.user_id,
          amount: BigInt(0),
          money: order.money,
          trade_no: order.trade_no,
          payment_method: order.payment_method,
          create_time: order.create_time,
          complete_time: now,
          status: TOPUP_STATUS_SUCCESS,
        },
      });
      return;
    }
    const data: Record<string, unknown> = {
      money: order.money,
      complete_time: now,
      status: TOPUP_STATUS_SUCCESS,
    };
    if (existing.payment_method === '') {
      data['payment_method'] = order.payment_method;
    } else if (existing.payment_method !== order.payment_method) {
      throw new SubscriptionError('payment method mismatch');
    }
    if (existing.create_time === BigInt(0)) data['create_time'] = order.create_time;
    await tx.topUp.update({ where: { id: existing.id }, data });
  }

  /** `model.ExpireSubscriptionOrder`. */
  async expireSubscriptionOrder(tradeNo: string, expectedPaymentProvider: string): Promise<void> {
    if (tradeNo === '') throw new SubscriptionError('tradeNo is empty');
    await this.database.main.$transaction(async (tx) => {
      const tradeCol = this.quoteIdent('trade_no');
      await this.lockRows(tx, `SELECT * FROM ${this.quoteIdent('subscription_orders')} WHERE ${tradeCol} = ?`, [tradeNo]);
      const order = await tx.subscriptionOrder.findUnique({ where: { trade_no: tradeNo } });
      if (order === null) throw new SubscriptionError('subscription order not found');
      if (expectedPaymentProvider !== '' && order.payment_provider !== expectedPaymentProvider) {
        throw new SubscriptionError('payment method mismatch');
      }
      if (order.status !== TOPUP_STATUS_PENDING) return;
      await tx.subscriptionOrder.update({
        where: { id: order.id },
        data: { status: TOPUP_STATUS_EXPIRED, complete_time: bigNow() },
      });
    });
  }

  /** `model.CreateUserSubscriptionFromPlanTx`. */
  private async createUserSubscriptionFromPlanTx(
    tx: Prisma.TransactionClient,
    userId: number,
    plan: SubscriptionPlan,
    source: string,
  ): Promise<UserSubscription> {
    if (userId <= 0) throw new SubscriptionError('invalid user id');
    if (plan.max_purchase_per_user > 0) {
      const count = await tx.userSubscription.count({
        where: { user_id: BigInt(userId), plan_id: BigInt(plan.id) },
      });
      if (count >= plan.max_purchase_per_user) {
        throw subscriptionMessage('Purchase limit for this plan has been reached');
      }
    }
    const nowUnix = nowSeconds();
    const endUnix = calcPlanEndTime(nowUnix, plan);
    const nextReset = calcNextResetTime(nowUnix, plan, endUnix);
    const lastReset = nextReset > 0 ? nowUnix : 0;
    const upgradeGroup = plan.upgrade_group.trim();
    let prevGroup = '';
    if (upgradeGroup !== '') {
      await this.lockRows(tx, `SELECT ${this.quoteIdent('id')} FROM ${this.quoteIdent('users')} WHERE ${this.quoteIdent('id')} = ?`, [userId]);
      const user = await tx.user.findUnique({ where: { id: userId }, select: { group: true } });
      if (user === null) throw new SubscriptionError('user not found');
      if (user.group !== upgradeGroup) {
        prevGroup = user.group;
        await tx.user.update({ where: { id: userId }, data: { group: upgradeGroup } });
      }
    }
    return tx.userSubscription.create({
      data: {
        user_id: BigInt(userId),
        plan_id: BigInt(plan.id),
        amount_total: plan.total_amount,
        amount_used: BigInt(0),
        start_time: BigInt(nowUnix),
        end_time: BigInt(endUnix),
        status: 'active',
        source,
        last_reset_time: BigInt(lastReset),
        next_reset_time: BigInt(nextReset),
        upgrade_group: upgradeGroup,
        prev_user_group: prevGroup,
        downgrade_group: plan.downgrade_group.trim(),
        allow_wallet_overflow: plan.allow_wallet_overflow === null ? true : plan.allow_wallet_overflow,
        created_at: bigNow(),
        updated_at: bigNow(),
      },
    });
  }

  /** `model.AdminBindSubscription` — admin-created subscription without payment. */
  async adminBindSubscription(userId: number, planId: number): Promise<Message | null> {
    if (userId <= 0 || planId <= 0) throw new SubscriptionError('invalid userId or planId');
    const plan = await this.getSubscriptionPlanById(planId);
    if (plan === null) throw new SubscriptionError('plan not found');
    let groupChanged = false;
    await this.database.main.$transaction(async (tx) => {
      // Lock the user row first, matching CompleteSubscriptionOrder.
      await this.lockRows(tx, `SELECT ${this.quoteIdent('id')} FROM ${this.quoteIdent('users')} WHERE ${this.quoteIdent('id')} = ?`, [userId]);
      const subscription = await this.createUserSubscriptionFromPlanTx(tx, userId, plan, 'admin');
      groupChanged = subscription.prev_user_group !== '';
    });
    if (groupChanged) {
      return newMessage('User group will be upgraded to {{group}}', { group: plan.upgrade_group });
    }
    return null;
  }

  /** `model.PurchaseSubscriptionWithBalance` — wallet-funded purchase. */
  async purchaseSubscriptionWithBalance(userId: number, planId: number): Promise<void> {
    if (userId <= 0 || planId <= 0) throw new SubscriptionError('invalid userId or planId');
    let logPlanTitle = '';
    let logMoney = 0;
    let chargedQuota = 0;
    await this.database.main.$transaction(async (tx) => {
      const plan = await this.getSubscriptionPlanById(planId, tx);
      if (plan === null) throw new SubscriptionError('plan not found');
      if (!plan.enabled) throw subscriptionMessage('Subscription plan is not enabled');
      if (plan.price_amount.lt(0)) throw subscriptionMessage('Price cannot be negative');
      if (plan.allow_balance_pay === false) {
        throw subscriptionMessage('This plan does not allow balance redemption');
      }
      const requiredQuota = calcSubscriptionBalanceQuota(plan.price_amount);
      await this.lockRows(tx, `SELECT * FROM ${this.quoteIdent('users')} WHERE ${this.quoteIdent('id')} = ?`, [userId]);
      const user = await tx.user.findUnique({ where: { id: userId }, select: { quota: true } });
      if (user === null) throw new SubscriptionError('user not found');
      if (requiredQuota > 0 && user.quota < BigInt(requiredQuota)) {
        throw subscriptionMessage('Insufficient balance');
      }
      if (requiredQuota > 0) {
        await tx.user.update({
          where: { id: userId },
          data: { quota: { decrement: BigInt(requiredQuota) } },
        });
      }
      const subscription = await this.createUserSubscriptionFromPlanTx(tx, userId, plan, PAYMENT_METHOD_BALANCE);
      const tradeNo = `SUBBALUSR${userId}NO${randomTradeSuffix(6)}${Date.now()}`;
      await tx.subscriptionOrder.create({
        data: {
          user_id: BigInt(userId),
          plan_id: BigInt(plan.id),
          money: plan.price_amount.toNumber(),
          trade_no: tradeNo,
          payment_method: PAYMENT_METHOD_BALANCE,
          payment_provider: PAYMENT_PROVIDER_BALANCE,
          status: TOPUP_STATUS_SUCCESS,
          create_time: bigNow(),
          complete_time: bigNow(),
          provider_payload: `charged_quota=${requiredQuota}`,
        },
      });
      logPlanTitle = plan.title;
      logMoney = plan.price_amount.toNumber();
      chargedQuota = requiredQuota;
      void subscription;
    });
    // `model.RecordLog` runs unconditionally after the transaction.
    await this.recordUserLog(
      userId,
      LOG_TYPE_TOPUP,
      renderMessage(newMessage('Subscription purchased with balance, plan: {{plan}}, payment amount: {{amount}}, quota deducted: {{quota}}', {
        plan: logPlanTitle,
        amount: logMoney.toFixed(2),
        quota: chargedQuota,
      })),
    );
  }

  // ---- Admin subscription management ----

  /** `model.downgradeUserGroupForSubscriptionTx` — returns the applied target group, '' when unchanged. */
  private async downgradeUserGroupForSubscriptionTx(
    tx: Prisma.TransactionClient,
    sub: UserSubscription,
    now: number,
  ): Promise<string> {
    const downgradeGroup = sub.downgrade_group.trim();
    const upgradeGroup = sub.upgrade_group.trim();
    if (downgradeGroup === '' && upgradeGroup === '') return '';
    await this.lockRows(tx, `SELECT ${this.quoteIdent('id')} FROM ${this.quoteIdent('users')} WHERE ${this.quoteIdent('id')} = ?`, [Number(sub.user_id)]);
    const user = await tx.user.findUnique({ where: { id: Number(sub.user_id) }, select: { group: true } });
    if (user === null) throw new SubscriptionError('user not found');
    const currentGroup = user.group;
    // Another active upgraded subscription keeps the current group.
    const activeSub = await tx.userSubscription.findFirst({
      where: {
        user_id: sub.user_id,
        status: 'active',
        end_time: { gt: BigInt(now) },
        id: { not: sub.id },
        upgrade_group: { not: '' },
      },
      orderBy: [{ end_time: 'desc' }, { id: 'desc' }],
    });
    if (activeSub !== null) return '';
    let target = downgradeGroup;
    if (target === '') {
      // Legacy behavior: only revert when the subscription elevated the user.
      if (currentGroup !== upgradeGroup) return '';
      target = sub.prev_user_group.trim();
    }
    if (target === '' || target === currentGroup) return '';
    await tx.user.update({ where: { id: Number(sub.user_id) }, data: { group: target } });
    return target;
  }

  /** `model.AdminInvalidateUserSubscription`. */
  async adminInvalidateUserSubscription(userSubscriptionId: number): Promise<Message | null> {
    if (userSubscriptionId <= 0) throw new SubscriptionError('invalid userSubscriptionId');
    const now = nowSeconds();
    let downgradeGroup = '';
    await this.database.main.$transaction(async (tx) => {
      await this.lockRows(tx, `SELECT * FROM ${this.quoteIdent('user_subscriptions')} WHERE ${this.quoteIdent('id')} = ?`, [userSubscriptionId]);
      const sub = await tx.userSubscription.findUnique({ where: { id: userSubscriptionId } });
      if (sub === null) throw new SubscriptionError('subscription not found');
      await tx.userSubscription.update({
        where: { id: sub.id },
        data: { status: 'cancelled', end_time: BigInt(now), updated_at: bigNow() },
      });
      const target = await this.downgradeUserGroupForSubscriptionTx(tx, { ...sub, status: 'cancelled', end_time: BigInt(now) }, now);
      if (target !== '') downgradeGroup = target;
    });
    if (downgradeGroup !== '') {
      return newMessage('User group will be reverted to {{group}}', { group: downgradeGroup });
    }
    return null;
  }

  /** `model.AdminDeleteUserSubscription`. */
  async adminDeleteUserSubscription(userSubscriptionId: number): Promise<Message | null> {
    if (userSubscriptionId <= 0) throw new SubscriptionError('invalid userSubscriptionId');
    const now = nowSeconds();
    let downgradeGroup = '';
    await this.database.main.$transaction(async (tx) => {
      await this.lockRows(tx, `SELECT * FROM ${this.quoteIdent('user_subscriptions')} WHERE ${this.quoteIdent('id')} = ?`, [userSubscriptionId]);
      const sub = await tx.userSubscription.findUnique({ where: { id: userSubscriptionId } });
      if (sub === null) throw new SubscriptionError('subscription not found');
      const target = await this.downgradeUserGroupForSubscriptionTx(tx, sub, now);
      if (target !== '') downgradeGroup = target;
      await tx.userSubscription.delete({ where: { id: userSubscriptionId } });
    });
    if (downgradeGroup !== '') {
      return newMessage('User group will be reverted to {{group}}', { group: downgradeGroup });
    }
    return null;
  }

  /** `model.resetUserSubscriptionTx`. */
  private resetUserSubscriptionTx(
    tx: Prisma.TransactionClient,
    sub: UserSubscription,
    plan: SubscriptionPlan,
    now: number,
    advanceResetTime: boolean,
  ): Promise<UserSubscription> {
    const data: Record<string, unknown> = { amount_used: BigInt(0), updated_at: bigNow() };
    if (advanceResetTime) {
      const nextReset = calcNextResetTime(now, plan, Number(sub.end_time));
      data['next_reset_time'] = BigInt(nextReset);
      data['last_reset_time'] = BigInt(nextReset > 0 ? now : 0);
    }
    return tx.userSubscription.update({ where: { id: sub.id }, data });
  }

  /** `model.buildSubscriptionResetResult` (PlanTitle/AffectedUserIds stay out of the JSON). */
  private buildSubscriptionResetResult(
    plan: SubscriptionPlan,
    subs: UserSubscription[],
    advanceResetTime: boolean,
  ): SubscriptionResetResult {
    const affectedUserIds: number[] = [];
    const seen = new Set<number>();
    for (const sub of subs) {
      const userId = Number(sub.user_id);
      if (seen.has(userId)) continue;
      seen.add(userId);
      affectedUserIds.push(userId);
    }
    return {
      plan_id: plan.id,
      matched_count: subs.length,
      reset_count: subs.length,
      user_count: affectedUserIds.length,
      advance_reset_time: advanceResetTime,
      plan_title: plan.title,
      affected_user_ids: affectedUserIds,
    };
  }

  /** `model.AdminResetUserSubscriptionsByPlan`. */
  async adminResetUserSubscriptionsByPlan(userId: number, planId: number, advanceResetTime: boolean): Promise<SubscriptionResetResult> {
    if (userId <= 0 || planId <= 0) throw new SubscriptionError('invalid userId or planId');
    const now = nowSeconds();
    const result = await this.database.main.$transaction(async (tx) => {
      const plan = await this.getSubscriptionPlanById(planId, tx);
      if (plan === null) throw new SubscriptionError('plan not found');
      const where = {
        user_id: BigInt(userId),
        plan_id: BigInt(plan.id),
        status: 'active',
        end_time: { gt: BigInt(now) },
      };
      await this.lockRows(tx, `SELECT ${this.quoteIdent('id')} FROM ${this.quoteIdent('user_subscriptions')} WHERE ${this.quoteIdent('user_id')} = ? AND ${this.quoteIdent('plan_id')} = ? AND ${this.quoteIdent('status')} = ? AND ${this.quoteIdent('end_time')} > ?`, [userId, plan.id, 'active', now]);
      const subs = await tx.userSubscription.findMany({ where, orderBy: [{ end_time: 'asc' }, { id: 'asc' }] });
      if (subs.length === 0) throw subscriptionMessage('This user has no active subscription to this plan');
      for (const sub of subs) {
        await this.resetUserSubscriptionTx(tx, sub, plan, now, advanceResetTime);
      }
      return this.buildSubscriptionResetResult(plan, subs, advanceResetTime);
    });
    return result;
  }

  /** `model.AdminResetPlanSubscriptions`. */
  async adminResetPlanSubscriptions(planId: number, advanceResetTime: boolean): Promise<SubscriptionResetResult> {
    if (planId <= 0) throw new SubscriptionError('invalid planId');
    const now = nowSeconds();
    return this.database.main.$transaction(async (tx) => {
      const plan = await this.getSubscriptionPlanById(planId, tx);
      if (plan === null) throw new SubscriptionError('plan not found');
      await this.lockRows(tx, `SELECT ${this.quoteIdent('id')} FROM ${this.quoteIdent('user_subscriptions')} WHERE ${this.quoteIdent('plan_id')} = ? AND ${this.quoteIdent('status')} = ? AND ${this.quoteIdent('end_time')} > ?`, [plan.id, 'active', now]);
      const subs = await tx.userSubscription.findMany({
        where: { plan_id: BigInt(plan.id), status: 'active', end_time: { gt: BigInt(now) } },
        orderBy: [{ user_id: 'asc' }, { end_time: 'asc' }, { id: 'asc' }],
      });
      for (const sub of subs) {
        await this.resetUserSubscriptionTx(tx, sub, plan, now, advanceResetTime);
      }
      return this.buildSubscriptionResetResult(plan, subs, advanceResetTime);
    });
  }

  // ---- Relay-side quota helpers (`model/subscription.go`) ----

  /** `model.maybeResetUserSubscriptionWithPlanTx`. */
  private async maybeResetUserSubscriptionWithPlanTx(
    tx: Prisma.TransactionClient,
    sub: UserSubscription,
    plan: SubscriptionPlan,
    now: number,
  ): Promise<void> {
    if (sub.next_reset_time > BigInt(0) && sub.next_reset_time > BigInt(now)) return;
    if (normalizeResetPeriod(plan.quota_reset_period) === SUBSCRIPTION_RESET_NEVER) return;
    let baseUnix = Number(sub.last_reset_time);
    if (baseUnix <= 0) baseUnix = Number(sub.start_time);
    let next = calcNextResetTime(baseUnix, plan, Number(sub.end_time));
    let advanced = false;
    let lastBase = baseUnix;
    while (next > 0 && next <= now) {
      advanced = true;
      lastBase = next;
      next = calcNextResetTime(next, plan, Number(sub.end_time));
    }
    if (!advanced) {
      if (sub.next_reset_time === BigInt(0) && next > 0) {
        await tx.userSubscription.update({
          where: { id: sub.id },
          data: { next_reset_time: BigInt(next), last_reset_time: BigInt(lastBase), updated_at: bigNow() },
        });
      }
      return;
    }
    await tx.userSubscription.update({
      where: { id: sub.id },
      data: {
        amount_used: BigInt(0),
        last_reset_time: BigInt(lastBase),
        next_reset_time: BigInt(next),
        updated_at: bigNow(),
      },
    });
  }

  /** `model.PreConsumeUserSubscription` — idempotent pre-consume per request id. */
  async preConsumeUserSubscription(
    requestId: string,
    userId: number,
    amount: number,
    modelName = '',
    quotaType = 0,
  ): Promise<{ userSubscriptionId: number; preConsumed: number; amountTotal: bigint; amountUsedBefore: bigint; amountUsedAfter: bigint }> {
    if (userId <= 0) throw new SubscriptionError('invalid userId');
    if (requestId.trim() === '') throw new SubscriptionError('requestId is empty');
    if (amount <= 0) throw new SubscriptionError('amount must be > 0');
    void modelName;
    void quotaType;
    const now = nowSeconds();
    const returnValue = {
      userSubscriptionId: 0,
      preConsumed: 0,
      amountTotal: BigInt(0),
      amountUsedBefore: BigInt(0),
      amountUsedAfter: BigInt(0),
    };
    await this.database.main.$transaction(async (tx) => {
      const existing = await tx.subscriptionPreConsumeRecord.findFirst({ where: { request_id: requestId } });
      if (existing !== null) {
        if (existing.status === 'refunded') throw new SubscriptionError('subscription pre-consume already refunded');
        const sub = await tx.userSubscription.findUnique({ where: { id: Number(existing.user_subscription_id) } });
        if (sub === null) throw new SubscriptionError('subscription not found');
        returnValue.userSubscriptionId = sub.id;
        returnValue.preConsumed = Number(existing.pre_consumed);
        returnValue.amountTotal = sub.amount_total;
        returnValue.amountUsedBefore = sub.amount_used;
        returnValue.amountUsedAfter = sub.amount_used;
        return;
      }
      const userCol = this.quoteIdent('user_id');
      const statusCol = this.quoteIdent('status');
      const endCol = this.quoteIdent('end_time');
      await this.lockRows(
        tx,
        `SELECT ${this.quoteIdent('id')} FROM ${this.quoteIdent('user_subscriptions')} WHERE ${userCol} = ? AND ${statusCol} = ? AND ${endCol} > ?`,
        [userId, 'active', now],
      );
      const subs = await tx.userSubscription.findMany({
        where: { user_id: BigInt(userId), status: 'active', end_time: { gt: BigInt(now) } },
        orderBy: [{ end_time: 'asc' }, { id: 'asc' }],
      });
      if (subs.length === 0) throw new SubscriptionError('no active subscription');
      for (const candidate of subs) {
        const plan = await this.getSubscriptionPlanById(Number(candidate.plan_id), tx);
        if (plan === null) throw new SubscriptionError('plan not found');
        await this.maybeResetUserSubscriptionWithPlanTx(tx, candidate, plan, now);
        const fresh = (await tx.userSubscription.findUnique({ where: { id: candidate.id } }))!;
        const usedBefore = fresh.amount_used;
        if (fresh.amount_total > BigInt(0)) {
          const remain = fresh.amount_total - usedBefore;
          if (remain < BigInt(amount)) continue;
        }
        try {
          await tx.subscriptionPreConsumeRecord.create({
            data: {
              request_id: requestId,
              user_id: BigInt(userId),
              user_subscription_id: BigInt(fresh.id),
              pre_consumed: BigInt(amount),
              status: 'consumed',
              created_at: bigNow(),
              updated_at: bigNow(),
            },
          });
        } catch (error) {
          const dup = await tx.subscriptionPreConsumeRecord.findUnique({ where: { request_id: requestId } });
          if (dup !== null) {
            if (dup.status === 'refunded') throw new SubscriptionError('subscription pre-consume already refunded');
            returnValue.userSubscriptionId = fresh.id;
            returnValue.preConsumed = Number(dup.pre_consumed);
            returnValue.amountTotal = fresh.amount_total;
            returnValue.amountUsedBefore = fresh.amount_used;
            returnValue.amountUsedAfter = fresh.amount_used;
            return;
          }
          throw error;
        }
        const newUsed = usedBefore + BigInt(amount);
        await tx.userSubscription.update({ where: { id: fresh.id }, data: { amount_used: newUsed, updated_at: bigNow() } });
        returnValue.userSubscriptionId = fresh.id;
        returnValue.preConsumed = amount;
        returnValue.amountTotal = fresh.amount_total;
        returnValue.amountUsedBefore = usedBefore;
        returnValue.amountUsedAfter = newUsed;
        return;
      }
      throw new SubscriptionError(`subscription quota insufficient, need=${amount}`);
    });
    return returnValue;
  }

  /** `model.RefundSubscriptionPreConsume` — idempotent refund by request id. */
  async refundSubscriptionPreConsume(requestId: string): Promise<void> {
    if (requestId.trim() === '') throw new SubscriptionError('requestId is empty');
    await this.database.main.$transaction(async (tx) => {
      await this.lockRows(tx, `SELECT * FROM ${this.quoteIdent('subscription_pre_consume_records')} WHERE ${this.quoteIdent('request_id')} = ?`, [requestId]);
      const record = await tx.subscriptionPreConsumeRecord.findUnique({ where: { request_id: requestId } });
      if (record === null) throw new SubscriptionError('record not found');
      if (record.status === 'refunded') return;
      if (record.pre_consumed <= BigInt(0)) {
        await tx.subscriptionPreConsumeRecord.update({ where: { id: record.id }, data: { status: 'refunded', updated_at: bigNow() } });
        return;
      }
      await this.postConsumeUserSubscriptionDeltaTx(tx, Number(record.user_subscription_id), -record.pre_consumed);
      await tx.subscriptionPreConsumeRecord.update({ where: { id: record.id }, data: { status: 'refunded', updated_at: bigNow() } });
    });
  }

  /** `model.PostConsumeUserSubscriptionDelta` (transaction-scoped core). */
  private async postConsumeUserSubscriptionDeltaTx(
    tx: Prisma.TransactionClient,
    userSubscriptionId: number,
    delta: bigint,
  ): Promise<void> {
    if (userSubscriptionId <= 0) throw new SubscriptionError('invalid userSubscriptionId');
    if (delta === BigInt(0)) return;
    await this.lockRows(tx, `SELECT * FROM ${this.quoteIdent('user_subscriptions')} WHERE ${this.quoteIdent('id')} = ?`, [userSubscriptionId]);
    const sub = await tx.userSubscription.findUnique({ where: { id: userSubscriptionId } });
    if (sub === null) throw new SubscriptionError('subscription not found');
    let newUsed = sub.amount_used + delta;
    if (newUsed < BigInt(0)) newUsed = BigInt(0);
    if (sub.amount_total > BigInt(0) && newUsed > sub.amount_total) {
      throw new SubscriptionError(`subscription used exceeds total, used=${newUsed} total=${sub.amount_total}`);
    }
    await tx.userSubscription.update({ where: { id: sub.id }, data: { amount_used: newUsed, updated_at: bigNow() } });
  }

  /** `model.PostConsumeUserSubscriptionDelta` — public entry used by settlement. */
  async postConsumeUserSubscriptionDelta(userSubscriptionId: number, delta: number): Promise<void> {
    await this.database.main.$transaction(async (tx) => {
      await this.postConsumeUserSubscriptionDeltaTx(tx, userSubscriptionId, BigInt(delta));
    });
  }

  // ---- Background reset task (`service/subscription_reset_task.go`) ----

  /** `model.ExpireDueSubscriptions` — per-user transaction with group downgrade. */
  async expireDueSubscriptions(limit: number): Promise<number> {
    if (limit <= 0) limit = 200;
    const now = nowSeconds();
    const subs = await this.database.main.userSubscription.findMany({
      where: { status: 'active', end_time: { gt: BigInt(0), lte: BigInt(now) } },
      orderBy: [{ end_time: 'asc' }, { id: 'asc' }],
      take: limit,
    });
    if (subs.length === 0) return 0;
    let expiredCount = 0;
    const userIds = new Set<number>();
    for (const sub of subs) {
      const userId = Number(sub.user_id);
      if (userId > 0) userIds.add(userId);
    }
    for (const userId of userIds) {
      await this.database.main.$transaction(async (tx) => {
        const updated = await tx.userSubscription.updateMany({
          where: { user_id: BigInt(userId), status: 'active', end_time: { gt: BigInt(0), lte: BigInt(now) } },
          data: { status: 'expired', updated_at: bigNow() },
        });
        expiredCount += updated.count;
        // An active upgraded subscription keeps the current group.
        const activeSub = await tx.userSubscription.findFirst({
          where: {
            user_id: BigInt(userId),
            status: 'active',
            end_time: { gt: BigInt(now) },
            upgrade_group: { not: '' },
          },
          orderBy: [{ end_time: 'desc' }, { id: 'desc' }],
        });
        if (activeSub !== null) return;
        // Most recently expired subscription that defines a group transition.
        const lastExpired = await tx.userSubscription.findFirst({
          where: {
            user_id: BigInt(userId),
            status: 'expired',
            OR: [{ downgrade_group: { not: '' } }, { upgrade_group: { not: '' } }],
          },
          orderBy: [{ end_time: 'desc' }, { id: 'desc' }],
        });
        if (lastExpired === null) return;
        await this.lockRows(tx, `SELECT ${this.quoteIdent('id')} FROM ${this.quoteIdent('users')} WHERE ${this.quoteIdent('id')} = ?`, [userId]);
        const user = await tx.user.findUnique({ where: { id: userId }, select: { group: true } });
        if (user === null) throw new SubscriptionError('user not found');
        const currentGroup = user.group;
        let target = lastExpired.downgrade_group.trim();
        if (target === '') {
          const upgradeGroup = lastExpired.upgrade_group.trim();
          const prevGroup = lastExpired.prev_user_group.trim();
          if (upgradeGroup === '' || prevGroup === '') return;
          if (currentGroup !== upgradeGroup) return;
          target = prevGroup;
        }
        if (target === '' || target === currentGroup) return;
        await tx.user.update({ where: { id: userId }, data: { group: target } });
      });
    }
    return expiredCount;
  }

  /** `model.ResetDueSubscriptions` — reset quota for subscriptions past their reset time. */
  async resetDueSubscriptions(limit: number): Promise<number> {
    if (limit <= 0) limit = 200;
    const now = nowSeconds();
    const subs = await this.database.main.userSubscription.findMany({
      where: { next_reset_time: { gt: BigInt(0), lte: BigInt(now) }, status: 'active' },
      orderBy: [{ next_reset_time: 'asc' }],
      take: limit,
    });
    if (subs.length === 0) return 0;
    let resetCount = 0;
    for (const sub of subs) {
      const plan = await this.getSubscriptionPlanById(Number(sub.plan_id)).catch(() => null);
      if (plan === null) continue;
      await this.database.main.$transaction(async (tx) => {
        await this.lockRows(
          tx,
          `SELECT * FROM ${this.quoteIdent('user_subscriptions')} WHERE ${this.quoteIdent('id')} = ? AND ${this.quoteIdent('next_reset_time')} > 0 AND ${this.quoteIdent('next_reset_time')} <= ?`,
          [sub.id, now],
        );
        const locked = await tx.userSubscription.findUnique({ where: { id: sub.id } });
        if (locked === null) return;
        if (!(locked.next_reset_time > BigInt(0) && locked.next_reset_time <= BigInt(now))) return;
        await this.maybeResetUserSubscriptionWithPlanTx(tx, locked, plan, now);
        resetCount++;
      });
    }
    return resetCount;
  }

  /** `model.CleanupSubscriptionPreConsumeRecords`. */
  async cleanupSubscriptionPreConsumeRecords(olderThanSeconds: number): Promise<number> {
    if (olderThanSeconds <= 0) olderThanSeconds = SUBSCRIPTION_CLEANUP_RETENTION_SECONDS;
    const cutoff = BigInt(nowSeconds() - olderThanSeconds);
    const result = await this.database.main.subscriptionPreConsumeRecord.deleteMany({
      where: { updated_at: { lt: cutoff } },
    });
    return result.count;
  }

  /** `service.runSubscriptionQuotaResetOnce` — expire, reset, and cleanup in one tick. */
  private async runSubscriptionQuotaResetOnce(): Promise<void> {
    if (this.resetRunning) return;
    this.resetRunning = true;
    try {
      let totalReset = 0;
      let totalExpired = 0;
      for (;;) {
        let n: number;
        try {
          n = await this.expireDueSubscriptions(SUBSCRIPTION_RESET_BATCH_SIZE);
        } catch (error) {
          this.logger.warn(`subscription expire task failed: ${error instanceof Error ? error.message : String(error)}`);
          return;
        }
        if (n === 0) break;
        totalExpired += n;
        if (n < SUBSCRIPTION_RESET_BATCH_SIZE) break;
      }
      for (;;) {
        let n: number;
        try {
          n = await this.resetDueSubscriptions(SUBSCRIPTION_RESET_BATCH_SIZE);
        } catch (error) {
          this.logger.warn(`subscription quota reset task failed: ${error instanceof Error ? error.message : String(error)}`);
          return;
        }
        if (n === 0) break;
        totalReset += n;
        if (n < SUBSCRIPTION_RESET_BATCH_SIZE) break;
      }
      if (Date.now() - this.cleanupLast >= SUBSCRIPTION_CLEANUP_INTERVAL_MS) {
        try {
          await this.cleanupSubscriptionPreConsumeRecords(SUBSCRIPTION_CLEANUP_RETENTION_SECONDS);
          this.cleanupLast = Date.now();
        } catch {
          // keep the previous cleanup timestamp
        }
      }
      if (totalReset > 0 || totalExpired > 0) {
        this.logger.debug(`subscription maintenance: reset_count=${totalReset}, expired_count=${totalExpired}`);
      }
    } finally {
      this.resetRunning = false;
    }
  }

  // ---- Payment initiation helpers ----

  /** `controller.CountUserSubscriptionsByPlan`. */
  async countUserSubscriptionsByPlan(userId: number, planId: number): Promise<number> {
    if (userId <= 0 || planId <= 0) throw new SubscriptionError('invalid userId or planId');
    return this.database.main.userSubscription.count({
      where: { user_id: BigInt(userId), plan_id: BigInt(planId) },
    });
  }

  /** `controller.genStripeSubscriptionLink` — checkout session via the REST API. */
  async createStripeSubscriptionCheckoutLink(
    apiKey: string,
    args: { referenceId: string; successUrl: string; cancelUrl: string; priceId: string; customerId: string; customerEmail: string },
  ): Promise<string> {
    const body = new URLSearchParams();
    body.set('mode', 'subscription');
    body.set('client_reference_id', args.referenceId);
    body.set('success_url', args.successUrl);
    body.set('cancel_url', args.cancelUrl);
    body.set('line_items[0][price]', args.priceId);
    body.set('line_items[0][quantity]', '1');
    if (args.customerId === '') {
      if (args.customerEmail !== '') body.set('customer_email', args.customerEmail);
      body.set('customer_creation', 'always');
    } else {
      body.set('customer', args.customerId);
    }
    const response = await fetch('https://api.stripe.com/v1/checkout/sessions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: body.toString(),
      signal: AbortSignal.timeout(30_000),
    });
    const text = await response.text();
    let parsed: unknown = null;
    try {
      parsed = unmarshal(text);
    } catch {
      parsed = null;
    }
    if (!response.ok) {
      const message =
        parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
          ? String((parsed as Record<string, unknown>)['error'] ?? text.slice(0, 300))
          : text.slice(0, 300);
      throw new Error(message);
    }
    const url =
      parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)['url']
        : null;
    if (typeof url !== 'string' || url === '') throw new Error('stripe response has no url');
    return url;
  }

  /** stripe-go `webhook.ConstructEventWithOptions` signature check (HMAC-SHA256 of `t.payload`). */
  verifyStripeSignature(rawBody: Buffer, header: string, secret: string, toleranceSeconds = STRIPE_WEBHOOK_TOLERANCE_SECONDS): boolean {
    if (header === '' || secret === '') return false;
    let timestamp: string | null = null;
    const signatures: string[] = [];
    for (const part of header.split(',')) {
      const index = part.indexOf('=');
      if (index < 0) continue;
      const name = part.slice(0, index).trim();
      const value = part.slice(index + 1).trim();
      if (name === 't' && timestamp === null) timestamp = value;
      else if (name === 'v1') signatures.push(value);
    }
    if (timestamp === null || signatures.length === 0) return false;
    const signedPayload = Buffer.concat([Buffer.from(timestamp, 'utf8'), Buffer.from('.'), rawBody]);
    const expected = createHmac('sha256', secret).update(signedPayload).digest('hex');
    let matched = false;
    for (const signature of signatures) {
      if (signature.length === expected.length && timingSafeEqual(Buffer.from(signature, 'utf8'), Buffer.from(expected, 'utf8'))) {
        matched = true;
        break;
      }
    }
    if (!matched) return false;
    const issuedAt = Number(timestamp);
    if (!Number.isFinite(issuedAt) || Math.abs(nowSeconds() - issuedAt) > toleranceSeconds) return false;
    return true;
  }

  /** `controller.genCreemLink`. */
  async createCreemCheckoutLink(
    apiKey: string,
    testMode: boolean,
    args: { referenceId: string; productId: string; productName: string; price: number; quota: number; customerEmail: string; username: string },
  ): Promise<string> {
    if (apiKey === '') throw new Error('Creem API key is not configured');
    const apiUrl = testMode ? 'https://test-api.creem.io/v1/checkouts' : 'https://api.creem.io/v1/checkouts';
    const requestData = {
      product_id: args.productId,
      request_id: args.referenceId,
      customer: { email: args.customerEmail },
      metadata: {
        username: args.username,
        reference_id: args.referenceId,
        product_name: args.productName,
        quota: String(args.quota),
      },
    };
    const response = await fetch(apiUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
      },
      body: marshal(requestData),
      signal: AbortSignal.timeout(30_000),
    });
    const text = await response.text();
    this.logger.log(`Creem payment request sent api_url=${apiUrl} product_id=${args.productId} email=${JSON.stringify(args.customerEmail)} trade_no=${args.referenceId}`);
    if (Math.floor(response.status / 100) !== 2) {
      throw new Error(`Creem API http status ${response.status} `);
    }
    let parsed: unknown = null;
    try {
      parsed = unmarshal(text);
    } catch {
      throw new Error('failed to parse response');
    }
    const checkoutUrl =
      parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)['checkout_url']
        : null;
    if (typeof checkoutUrl !== 'string' || checkoutUrl === '') {
      throw new Error('Creem API resp no checkout url ');
    }
    return checkoutUrl;
  }

  /**
   * `service.CreateWaffoPancakeCheckoutSession` boundary. The Go call goes
   * through `github.com/waffo-com/waffo-pancake-sdk-go`, whose protocol is not
   * reproducible here; the caller treats this as a session failure, marks the
   * order failed, and reports `Failed to start payment`, exactly as Go does on
   * a session error.
   */
  async createWaffoPancakeCheckoutSession(): Promise<{
    sessionId: string;
    checkoutUrl: string;
    expiresAt: string;
    orderId: string;
    token: string;
    tokenExpiresAt: string;
  }> {
    throw new Error('Waffo Pancake checkout requires the Pancake SDK, which is not available in the Node port');
  }

  /** `service.WaffoPancakeBuyerIdentityFromUserID`. */
  waffoPancakeBuyerIdentityFromUserID(userId: number): string {
    return `new-api-user-${userId}`;
  }

  /** `controller.getWaffoPancakeBuyerEmail`. */
  waffoPancakeBuyerEmail(user: { email: string } | null): string {
    if (user !== null && user.email.trim() !== '') return user.email;
    return '';
  }

  /** `formatWaffoPancakeAmount`. */
  formatWaffoPancakeAmount(amount: number): string {
    return new Prisma.Decimal(amount).toFixed(2);
  }

  /** Currency for Creem checkout from the quota display setting. */
  creemCurrency(): string {
    switch (getQuotaDisplayType()) {
      case QuotaDisplayType.CNY:
        return 'CNY';
      case QuotaDisplayType.USD:
        return 'USD';
      default:
        return 'USD';
    }
  }

  // ---- Epay callback parameter collection (`SubscriptionEpayNotify`) ----

  /** POST → urlencoded body only; GET → URL query only (Go reads `PostForm` vs `URL.Query`). */
  collectEpayParams(req: Request): Record<string, string> {
    const params: Record<string, string> = {};
    if (req.method === 'POST') {
      const raw = (req as IncomingMessage & { rawBody?: Buffer }).rawBody;
      if (raw !== undefined && raw !== null) {
        const search = new URLSearchParams(raw.toString('utf8'));
        for (const key of search.keys()) {
          params[key] = search.get(key) ?? '';
        }
      } else if (req.body !== null && typeof req.body === 'object' && !Array.isArray(req.body)) {
        for (const [key, value] of Object.entries(req.body as Record<string, unknown>)) {
          params[key] = typeof value === 'string' ? value : String(value);
        }
      }
      return params;
    }
    const url = new URL(req.url, 'http://localhost');
    for (const key of url.searchParams.keys()) {
      params[key] = url.searchParams.get(key) ?? '';
    }
    return params;
  }

  /** `common.GetRandomString(6)` equivalent for trade numbers. */
  randomSuffix(length: number): string {
    return randomTradeSuffix(length);
  }
}

/** `common.GetRandomString` — lowercase alphanumeric. */
function randomTradeSuffix(length: number): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  let out = '';
  for (let i = 0; i < length; i++) {
    out += alphabet[randomInt(0, alphabet.length)];
  }
  return out;
}

/** `common.NormalizeBillingPreference` (`common/str.go`). */
export function normalizeBillingPreference(preference: string): string {
  switch ((preference ?? '').trim()) {
    case 'subscription_first':
    case 'wallet_first':
    case 'subscription_only':
    case 'wallet_only':
      return preference.trim();
    default:
      return 'subscription_first';
  }
}

export interface SubscriptionResetResult {
  plan_id: number;
  matched_count: number;
  reset_count: number;
  user_count: number;
  advance_reset_time: boolean;
  plan_title: string;
  affected_user_ids: number[];
}

// Re-exports so the controller and sibling modules share the exact algorithms.
export {
  PAYMENT_METHOD_BALANCE,
  PAYMENT_METHOD_CREEM,
  PAYMENT_METHOD_EPAY,
  PAYMENT_METHOD_STRIPE,
  PAYMENT_METHOD_WAFFO_PANCAKE,
  PAYMENT_PROVIDER_BALANCE,
  PAYMENT_PROVIDER_CREEM,
  PAYMENT_PROVIDER_EPAY,
  PAYMENT_PROVIDER_STRIPE,
  PAYMENT_PROVIDER_WAFFO_PANCAKE,
  TOPUP_STATUS_EXPIRED,
  TOPUP_STATUS_FAILED,
  TOPUP_STATUS_PENDING,
  TOPUP_STATUS_SUCCESS,
};

