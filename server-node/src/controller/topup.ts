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
 * The wallet top-up HTTP surface, ported from the Go controllers:
 *
 * - `controller/topup.go` — `GetTopUpInfo`, `RequestEpay`, `RequestAmount`,
 *   `EpayNotify` and the shared money/quota validators
 * - `controller/topup_stripe.go` — `RequestStripeAmount`, `RequestStripePay`,
 *   `StripeWebhook` and its event handlers
 * - `controller/topup_creem.go` — `RequestCreemPay`, `CreemWebhook`
 * - `controller/topup_waffo.go` — `RequestWaffoAmount`, `RequestWaffoPay`,
 *   `WaffoWebhook`
 * - `controller/topup_waffo_pancake.go` — `RequestWaffoPancakeAmount`,
 *   `RequestWaffoPancakePay`, `WaffoPancakeWebhook`
 * - `controller/payment_webhook_availability.go` — the enable/disable gates the
 *   order and callback routes share
 * - `controller/return_path.go` (`paymentReturnPath`) and
 *   `service.GetCallbackAddress`
 *
 * Route middleware (auth, rate limits, body parsing) lives in
 * `UserModule.configure()`, mirroring `router/api-router.go:66-135`.
 *
 * Two invariants drive the shape of this file:
 *
 * 1. No callback credits a wallet before its authenticity is proven — the epay
 *    signature *and* the RSA partner-id match (commit 1a395c76a), the Stripe
 *    HMAC, the Creem HMAC, the Waffo RSA signature, the Waffo Pancake signed
 *    envelope plus store and buyer-identity binding. An unconfigured secret
 *    fails closed; nothing is accepted unverified.
 * 2. Settlement is idempotent. Every credit runs `withOrderLock` (in-process
 *    serialization of one trade_no) around a transaction whose first statement
 *    is the `FOR UPDATE` row lock from `src/model/topup.ts`, followed by the
 *    status check and the status transition. A replayed or concurrent callback
 *    therefore finds a non-`pending` row and credits nothing.
 *
 * Deliberate divergence from Go: log lines omit signature and key material that
 * Go prints verbatim (`sign`, `signature=`, signed parameter maps). Every other
 * field Go logs is logged here with the same names.
 */

import { Controller, Get, Param, Post, Req, Res } from '@nestjs/common';
import { Logger } from '@nestjs/common';
import { randomBytes, createHash } from 'node:crypto';
import type { Request, Response } from 'express';

import { apiErrorStatus } from '../common/api-response';
import { quotaPerUnit } from '../common/constants';
import { marshal } from '../common/json';
import { logText } from '../common/log-text';
import { newMessage, type Message } from '../common/message';
import { DatabaseService } from '../db/database';
import { getSessionAuthIdentity } from '../middleware/dashboard-auth';
import { QuotaDisplayType, getQuotaDisplayType } from '../setting/operation-setting/general-setting';
import {
  currentComplianceTermsVersion,
  getPaymentSetting,
  isPaymentComplianceConfirmed,
} from '../setting/operation-setting/payment-setting';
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
  containsPayMethod,
  epayCallbackPartnerMatches,
  epayPurchase,
  epayVerify,
  failTopUpByTradeNo,
  getCallbackAddress,
  getEpayClientConfig,
  getMinTopup,
  getPayMoney,
  getTopUpByTradeNo,
  getTopupGroupRatio,
  getUserGroup,
  insertTopUp,
  isEpayTopUpEnabled,
  isEpayWebhookEnabled,
  loadPaymentOptions,
  parsePayMethods,
  paymentError,
  PaymentMethodMismatchError,
  paymentReturnPath,
  rechargeEpay,
  SubscriptionOrderNotFoundError,
  TopUpNotFoundError,
  TopUpStatusInvalidError,
  updatePendingTopUpStatus,
  validateCreditedQuota,
  validateTopUpQuota,
  validateTopUpQuotaCapacity,
  withOrderLock,
  type EpayVerifyInfo,
  type PaymentOptions,
  type TopUpLogWriter,
  type TopUpStore,
} from '../service/payment/epay';
import {
  getStripeCreditedQuota,
  getStripeMinTopup,
  getStripePayMoney,
  fulfillStripeOrder,
  genStripeLink,
  getChargedAmount,
  isStripeTopUpEnabled,
  isStripeWebhookEnabled,
  loadStripeSettings,
  parseStripeEvent,
  expireSubscriptionOrder,
  completeSubscriptionOrder,
  stripeEventObjectValue,
  updatePendingTopUpStatus as stripeUpdatePendingTopUpStatus,
  validateRedirectURL,
  verifyStripeSignature,
  type StripeEvent,
} from '../service/payment/stripe';
import {
  CREEM_SIGNATURE_HEADER,
  genCreemLink,
  isCreemTopUpEnabled,
  isCreemWebhookEnabled,
  loadCreemSettings,
  parseCreemProducts,
  parseCreemWebhookEvent,
  rechargeCreem,
  verifyCreemSignature,
  type CreemProduct,
  type CreemWebhookEvent,
} from '../service/payment/creem';
import {
  buildWaffoTopUpGoodsInfo,
  createWaffoOrder,
  formatWaffoAmount,
  getWaffoPayMethods,
  getWaffoUserEmail,
  getWaffoPayMoney,
  isWaffoTopUpEnabled,
  isWaffoWebhookConfigured,
  isWaffoWebhookEnabled,
  loadWaffoSettings,
  parseWaffoWebhookEvent,
  rechargeWaffo,
  verifyWaffoWebhookSignature,
  buildWaffoWebhookResponse,
  type WaffoWebhookEvent,
} from '../service/payment/waffo';
import {
  createWaffoPancakeCheckoutSession,
  formatWaffoPancakeAmount,
  getWaffoPancakeBuyerEmail,
  getWaffoPancakePayMoney,
  isWaffoPancakeTopUpEnabled,
  isWaffoPancakeWebhookEnabled,
  loadWaffoPancakeSettings,
  normalizeWaffoPancakeTopUpAmount,
  rechargeWaffoPancake,
  resolveWaffoPancakeTradeNo,
  verifyConfiguredWaffoPancakeWebhook,
  waffoPancakeBuyerIdentityFromUserId,
  type WaffoPancakeSettings,
  type WaffoPancakeWebhookEvent,
} from '../service/payment/waffo-pancake';

/** `model/topup.go:28` — the payment-method name Stripe orders store. */
const EPAY_TRADE_STATUS_SUCCESS = 'TRADE_SUCCESS';
/** `core.EventPayment` — the only Waffo webhook event the gateway acts on. */
const WAFFO_EVENT_PAYMENT = 'PAYMENT_NOTIFICATION';
/** `core.Event...` statuses the Waffo handler branches on. */
const WAFFO_ORDER_STATUS_SUCCESS = 'PAY_SUCCESS';
/** `controller/topup_stripe.go` — the hard per-request cap of the Stripe lane. */
const STRIPE_MAX_AMOUNT = 10000;
/** `service.WaffoPancakeSubscriptionTradeNoPrefix`. */
const WAFFO_PANCAKE_SUBSCRIPTION_PREFIX = 'WAFFO_PANCAKE_SUB-';
/** `model/topup.go`'s `Recharge` guard for a `session.expired` event. */
const CREEM_EVENT_CHECKOUT_COMPLETED = 'checkout.completed';
const WAFFO_PANCAKE_EVENT_ORDER_COMPLETED = 'order.completed';

/** `common.GetRandomString` — lowercase alphanumeric, as go-epay trade numbers need. */
function randomString(length: number): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  let out = '';
  for (const byte of randomBytes(length)) out += alphabet[byte % alphabet.length];
  return out;
}

/** `common.Sha1` of the checkout reference, matching Go's `ref_<hex>` ids. */
function sha1Hex(value: string): string {
  return createHash('sha1').update(value, 'utf8').digest('hex');
}

function rawBodyOf(req: Request): Buffer {
  const raw = (req as Request & { rawBody?: Buffer }).rawBody;
  if (Buffer.isBuffer(raw)) return raw;
  const body: unknown = req.body;
  if (Buffer.isBuffer(body)) return body;
  if (body !== null && typeof body === 'object') return Buffer.from(marshal(body), 'utf8');
  return Buffer.alloc(0);
}

/** `c.ShouldBindJSON` for an `int64` field: absent is Go's zero value, a wrong type fails the bind. */
function bindInt64(body: Record<string, unknown>, key: string): number | null {
  const value = body[key];
  if (value === undefined || value === null) return 0;
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) return null;
  return value;
}

function bindString(body: Record<string, unknown>, key: string): string | null {
  const value = body[key];
  if (value === undefined || value === null) return '';
  return typeof value === 'string' ? value : null;
}

function decodeJsonObject(req: Request): Record<string, unknown> | null {
  const body: unknown = req.body;
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return null;
  return body as Record<string, unknown>;
}

/** `strconv.FormatFloat(payMoney, 'f', 2, 64)`. */
function money(value: number): string {
  return value.toFixed(2);
}

/** A user id from the dashboard session, answering like the other console routes. */
function userIdentity(res: Response): number | null {
  const identity = getSessionAuthIdentity(res);
  if (identity === null) {
    apiErrorStatus(res, 403, newMessage('a dashboard login session is required'), { code: 'AUTH_SESSION_REQUIRED' });
    return null;
  }
  return identity.userId;
}

@Controller('api')
export class TopupController {
  private readonly logger = new Logger(TopupController.name);

  constructor(private readonly database: DatabaseService) {}

  // ---- Shared validators (`controller/topup.go`) --------------------------

  /** `rejectInvalidTopUpQuota` — answers and returns true when the amount is unusable. */
  private async rejectTopUpQuota(res: Response, userId: number, amount: number): Promise<boolean> {
    const displayType = getQuotaDisplayType();
    const [quota, quotaError] = validateTopUpQuota(amount, displayType, QuotaDisplayType.TOKENS);
    if (quotaError === null && quota > 0) {
      const capacityError = await validateTopUpQuotaCapacity(this.topUpStore(), userId, quota);
      if (capacityError === null) return false;
      paymentError(res, capacityError);
      return true;
    }
    paymentError(res, quotaError ?? newMessage('Invalid top-up amount'));
    return true;
  }

  /** `rejectInvalidCreditedQuota` — the same gate for an already-converted quota. */
  private async rejectCreditedQuota(res: Response, userId: number, quota: number): Promise<boolean> {
    const [value, quotaError] = validateCreditedQuota(quota);
    if (quotaError === null) {
      const capacityError = await validateTopUpQuotaCapacity(this.topUpStore(), userId, value);
      if (capacityError === null) return false;
      paymentError(res, capacityError);
      return true;
    }
    paymentError(res, quotaError);
    return true;
  }

  /** `model.GetUserGroup(id, true)`; a failure is the Go error message. */
  private async payMoneyFor(userId: number, amount: number, options: PaymentOptions): Promise<number | null> {
    const group = await getUserGroup(this.database.main, userId);
    const ratio = await getTopupGroupRatio(this.database.main, group);
    return getPayMoney(options, getQuotaDisplayType(), QuotaDisplayType.TOKENS, amount, ratio);
  }

  private topUpStore(): TopUpStore {
    return { db: this.database.main, engine: this.database.mainSource.engine };
  }

  /** `model/main.go:186` — receipts go to the log database when `LOG_SQL_DSN` separates it. */
  private logWriter(): TopUpLogWriter | undefined {
    const log = this.database.log;
    if (log === null || !this.database.separateLogDatabase) return undefined;
    return { log: log.log } as unknown as TopUpLogWriter;
  }

  // ---- Top-up info -------------------------------------------------------

  /** `selfRoute.GET("/topup/info", controller.GetTopUpInfo)`. */
  @Get('user/topup/info')
  async topupInfo(@Res() res: Response): Promise<void> {
    const executor = this.database.main;
    const options = await loadPaymentOptions(executor);
    const complianceConfirmed = isPaymentComplianceConfirmed();
    const stripeSettings = await loadStripeSettings(executor);
    const creemSettings = await loadCreemSettings(executor);
    const waffoSettings = await loadWaffoSettings(executor);
    const pancakeSettings = await loadWaffoPancakeSettings(executor);

    const stripeEnabled = await isStripeTopUpEnabled(executor);
    const pancakeEnabled = await isWaffoPancakeTopUpEnabled(executor);
    const waffoEnabled = await isWaffoTopUpEnabled(executor);
    const creemEnabled = await isCreemTopUpEnabled(executor);

    // Go starts from `operation_setting.PayMethods` and empties it when the
    // compliance terms are not confirmed, then appends each enabled provider.
    const payMethods: Record<string, string>[] = complianceConfirmed ? parsePayMethods(options.payMethodsRaw) : [];
    if (stripeEnabled && !payMethods.some((method) => method['type'] === PAYMENT_METHOD_STRIPE)) {
      payMethods.push({
        name: 'Stripe',
        type: PAYMENT_METHOD_STRIPE,
        color: '#635BFF',
        min_topup: String(stripeSettings.minTopUp),
      });
    }
    // Waffo Pancake is displayed above the standard Waffo gateway.
    if (pancakeEnabled && !payMethods.some((method) => method['type'] === PAYMENT_METHOD_WAFFO_PANCAKE)) {
      payMethods.push({
        name: 'Waffo Pancake',
        type: PAYMENT_METHOD_WAFFO_PANCAKE,
        color: '#F97316',
        min_topup: String(pancakeSettings.minTopUp),
      });
    }
    if (waffoEnabled && !payMethods.some((method) => method['type'] === PAYMENT_METHOD_WAFFO)) {
      payMethods.push({
        name: 'Waffo (Global Payment)',
        type: PAYMENT_METHOD_WAFFO,
        color: '#3B82F6',
        min_topup: String(waffoSettings.minTopUp),
      });
    }

    res.status(200).json({
      success: true,
      message: '',
      data: {
        enable_online_topup: await isEpayTopUpEnabled(executor),
        enable_stripe_topup: stripeEnabled,
        enable_creem_topup: creemEnabled,
        enable_waffo_topup: waffoEnabled,
        enable_waffo_pancake_topup: pancakeEnabled,
        enable_redemption: complianceConfirmed,
        payment_compliance_confirmed: complianceConfirmed,
        payment_compliance_terms_version: currentComplianceTermsVersion,
        waffo_pay_methods: waffoEnabled ? getWaffoPayMethods(waffoSettings) : null,
        creem_products: creemSettings.products,
        pay_methods: payMethods,
        min_topup: options.minTopUp,
        stripe_min_topup: stripeSettings.minTopUp,
        waffo_min_topup: waffoSettings.minTopUp,
        waffo_pancake_min_topup: pancakeSettings.minTopUp,
        amount_options: getPaymentSetting().amountOptions,
        discount: getPaymentSetting().amountDiscount,
        topup_link: options.topUpLink,
      },
    });
  }

  // ---- Epay --------------------------------------------------------------

  /** `selfRoute.POST("/pay", controller.RequestEpay)`. */
  @Post('user/pay')
  async epayPay(@Req() req: Request, @Res() res: Response): Promise<void> {
    const userId = userIdentity(res);
    if (userId === null) return;
    const body = decodeJsonObject(req);
    if (body === null) {
      paymentError(res, newMessage('Invalid parameters'));
      return;
    }
    const amount = bindInt64(body, 'amount');
    const paymentMethod = bindString(body, 'payment_method');
    if (amount === null || paymentMethod === null) {
      paymentError(res, newMessage('Invalid parameters'));
      return;
    }

    const options = await loadPaymentOptions(this.database.main);
    const displayType = getQuotaDisplayType();
    const minTopup = getMinTopup(options, displayType, QuotaDisplayType.TOKENS);
    if (amount < minTopup) {
      paymentError(res, newMessage('Top-up amount cannot be less than {{min}}', { min: minTopup }));
      return;
    }
    if (await this.rejectTopUpQuota(res, userId, amount)) return;

    let payMoney: number;
    try {
      payMoney = (await this.payMoneyFor(userId, amount, options)) ?? NaN;
    } catch {
      paymentError(res, newMessage('Failed to get the user group'));
      return;
    }
    if (Number.isNaN(payMoney)) return;
    if (payMoney < 0.01) {
      paymentError(res, newMessage('Payment amount is too low'));
      return;
    }
    if (!containsPayMethod(options.payMethodsRaw, paymentMethod)) {
      paymentError(res, newMessage('Payment method does not exist'));
      return;
    }

    const config = getEpayClientConfig(options);
    if (config === null) {
      paymentError(res, newMessage('Payment information has not been configured by administrator'));
      return;
    }

    const tradeNo = `USR${userId}NO${randomString(6)}${Math.floor(Date.now() / 1000)}`;
    const notifyUrl = getCallbackAddress(options) + '/api/user/epay/notify';
    const returnUrl = paymentReturnPath(options, '/usage-logs');
    let purchase: { uri: string; params: Record<string, string> };
    try {
      purchase = epayPurchase(config, options.payAddress, {
        type: paymentMethod,
        serviceTradeNo: tradeNo,
        name: `TUC${amount}`,
        money: money(payMoney),
        device: 'pc',
        notifyUrl,
        returnUrl,
      });
    } catch (error) {
      this.logger.error(logText(
        'Epay failed to start payment user_id=%d trade_no=%s payment_method=%s amount=%d error=%q',
        userId, tradeNo, paymentMethod, amount, error instanceof Error ? error.message : String(error),
      ));
      paymentError(res, newMessage('Failed to start payment'));
      return;
    }

    // In TOKENS display the stored amount is the USD-equivalent unit count, so
    // the callback credits it once instead of scaling tokens twice.
    const storedAmount = displayType === QuotaDisplayType.TOKENS
      ? Math.trunc(amount / quotaPerUnit.value)
      : amount;
    try {
      await insertTopUp(this.topUpStore(), {
        userId,
        amount: storedAmount,
        money: payMoney,
        tradeNo,
        paymentMethod,
        paymentProvider: PAYMENT_PROVIDER_EPAY,
        status: TOPUP_STATUS_PENDING,
      });
    } catch (error) {
      this.logger.error(logText(
        'Epay failed to create top-up order user_id=%d trade_no=%s payment_method=%s amount=%d error=%q',
        userId, tradeNo, paymentMethod, amount, error instanceof Error ? error.message : String(error),
      ));
      paymentError(res, newMessage('Failed to create order'));
      return;
    }
    this.logger.log(logText(
      'Epay top-up order created user_id=%d trade_no=%s payment_method=%s amount=%d money=%s uri=%q',
      userId, tradeNo, paymentMethod, amount, money(payMoney), purchase.uri,
    ));
    res.status(200).json({ message: 'success', data: purchase.params, url: purchase.uri });
  }

  /** `userRoute.POST("/epay/notify", anonymousRequestBodyLimit, controller.EpayNotify)`. */
  @Post('user/epay/notify')
  async epayNotify(@Req() req: Request, @Res() res: Response): Promise<void> {
    await this.handleEpayNotify(req, res);
  }

  /** `userRoute.GET("/epay/notify", controller.EpayNotify)` — the same handler reading the URL query. */
  @Get('user/epay/notify')
  async epayNotifyQuery(@Req() req: Request, @Res() res: Response): Promise<void> {
    await this.handleEpayNotify(req, res);
  }

  private async handleEpayNotify(req: Request, res: Response): Promise<void> {
    const reply = (text: string): void => {
      res.status(200).type('text/plain').send(text);
    };
    const options = await loadPaymentOptions(this.database.main);
    if (!isEpayWebhookEnabled(options)) {
      this.logger.warn(logText(
        'Epay webhook rejected reason=webhook_disabled path=%q client_ip=%s',
        req.originalUrl ?? '', req.ip ?? '',
      ));
      reply('fail');
      return;
    }

    const params = this.collectEpayParams(req);
    this.logger.log(logText(
      'Epay webhook received request path=%q client_ip=%s method=%s params=%q',
      req.originalUrl ?? '', req.ip ?? '', req.method, marshal(redactEpayParams(params)),
    ));
    if (Object.keys(params).length === 0) {
      this.logger.warn(logText(
        'Epay webhook params are empty path=%q client_ip=%s', req.originalUrl ?? '', req.ip ?? '',
      ));
      reply('fail');
      return;
    }
    const config = getEpayClientConfig(options);
    if (config === null) {
      this.logger.error(logText('Epay client is not initialized path=%q client_ip=%s', req.originalUrl ?? '', req.ip ?? ''));
      reply('fail');
      return;
    }
    let verifyInfo: EpayVerifyInfo;
    try {
      verifyInfo = epayVerify(config, params);
    } catch (error) {
      reply('fail');
      this.logger.warn(logText(
        'Epay webhook signature verification failed path=%q client_ip=%s verify_error=%q',
        req.originalUrl ?? '', req.ip ?? '', error instanceof Error ? error.message : String(error),
      ));
      return;
    }
    if (!verifyInfo.verifyStatus) {
      reply('fail');
      this.logger.warn(logText(
        'Epay webhook signature verification failed path=%q client_ip=%s verify_status=false',
        req.originalUrl ?? '', req.ip ?? '',
      ));
      return;
    }
    if (!epayCallbackPartnerMatches(params, config)) {
      reply('fail');
      this.logger.warn(logText(
        'Epay webhook partner id mismatch path=%q client_ip=%s callback_pid=%q',
        req.originalUrl ?? '', req.ip ?? '', params['pid'] ?? '',
      ));
      return;
    }
    this.logger.log(logText(
      'Epay webhook signature verified trade_no=%s callback_type=%s trade_status=%s client_ip=%s',
      verifyInfo.serviceTradeNo, verifyInfo.type, verifyInfo.tradeStatus, req.ip ?? '',
    ));

    if (verifyInfo.tradeStatus === EPAY_TRADE_STATUS_SUCCESS) {
      // The in-process lock is only an optimization; the row lock plus the
      // status check inside `rechargeEpay`'s transaction is what makes a replay
      // or a multi-instance callback credit at most once.
      try {
        const alreadyDone = await withOrderLock(verifyInfo.serviceTradeNo, () =>
          rechargeEpay(this.topUpStore(), verifyInfo.serviceTradeNo, verifyInfo.type, req.ip ?? '', this.logWriter()),
        );
        this.logger.log(logText(
          alreadyDone
            ? 'Epay duplicate callback ignored trade_no=%s callback_type=%s client_ip=%s'
            : 'Epay top-up succeeded trade_no=%s callback_type=%s client_ip=%s',
          verifyInfo.serviceTradeNo, verifyInfo.type, req.ip ?? '',
        ));
      } catch (error) {
        // Go branches on the sentinel errors so an operator can tell a replay of
        // a finished order from a callback for an order that was never created.
        if (isTopUpNotFound(error)) {
          this.logger.warn(logText(
            'Epay callback order not found trade_no=%s callback_type=%s client_ip=%s',
            verifyInfo.serviceTradeNo, verifyInfo.type, req.ip ?? '',
          ));
        } else if (isPaymentMethodMismatch(error)) {
          this.logger.warn(logText(
            'Epay order payment gateway mismatch trade_no=%s callback_type=%s client_ip=%s',
            verifyInfo.serviceTradeNo, verifyInfo.type, req.ip ?? '',
          ));
        } else if (isTopUpStatusInvalid(error)) {
          this.logger.warn(logText(
            'Epay order status invalid trade_no=%s callback_type=%s client_ip=%s',
            verifyInfo.serviceTradeNo, verifyInfo.type, req.ip ?? '',
          ));
        } else {
          this.logger.error(logText(
            'Epay top-up processing failed trade_no=%s client_ip=%s error=%q',
            verifyInfo.serviceTradeNo, req.ip ?? '', error instanceof Error ? error.message : String(error),
          ));
        }
        reply('fail');
        return;
      }
    } else {
      this.logger.log(logText(
        'Epay webhook ignored event trade_no=%s callback_type=%s trade_status=%s client_ip=%s',
        verifyInfo.serviceTradeNo, verifyInfo.type, verifyInfo.tradeStatus, req.ip ?? '',
      ));
    }
    reply('success');
  }

  /** `c.Request.ParseForm()` for POST versus `c.Request.URL.Query()` for GET. */
  private collectEpayParams(req: Request): Record<string, string> {
    const params: Record<string, string> = {};
    if (req.method === 'POST') {
      const raw = rawBodyOf(req);
      if (raw.length > 0) {
        const search = new URLSearchParams(raw.toString('utf8'));
        for (const key of search.keys()) params[key] = search.get(key) ?? '';
      }
      if (Object.keys(params).length === 0) {
        const body = decodeJsonObject(req);
        if (body !== null) {
          for (const [key, value] of Object.entries(body)) params[key] = typeof value === 'string' ? value : String(value);
        }
      }
      return params;
    }
    const url = new URL(req.url ?? '/', 'http://localhost');
    for (const key of url.searchParams.keys()) params[key] = url.searchParams.get(key) ?? '';
    return params;
  }

  /** `selfRoute.POST("/amount", controller.RequestAmount)`. */
  @Post('user/amount')
  async requestAmount(@Req() req: Request, @Res() res: Response): Promise<void> {
    const userId = userIdentity(res);
    if (userId === null) return;
    const body = decodeJsonObject(req);
    if (body === null) {
      paymentError(res, newMessage('Invalid parameters'));
      return;
    }
    const amount = bindInt64(body, 'amount');
    if (amount === null) {
      paymentError(res, newMessage('Invalid parameters'));
      return;
    }
    const options = await loadPaymentOptions(this.database.main);
    const minTopup = getMinTopup(options, getQuotaDisplayType(), QuotaDisplayType.TOKENS);
    if (amount < minTopup) {
      paymentError(res, newMessage('Top-up amount cannot be less than {{min}}', { min: minTopup }));
      return;
    }
    if (await this.rejectTopUpQuota(res, userId, amount)) return;

    let payMoney: number;
    try {
      payMoney = (await this.payMoneyFor(userId, amount, options)) ?? NaN;
    } catch {
      paymentError(res, newMessage('Failed to get the user group'));
      return;
    }
    if (Number.isNaN(payMoney)) return;
    if (payMoney <= 0.01) {
      paymentError(res, newMessage('Payment amount is too low'));
      return;
    }
    res.status(200).json({ message: 'success', data: money(payMoney) });
  }

  // ---- Stripe ------------------------------------------------------------

  /** `selfRoute.POST("/stripe/amount", controller.RequestStripeAmount)`. */
  @Post('user/stripe/amount')
  async stripeAmount(@Req() req: Request, @Res() res: Response): Promise<void> {
    const userId = userIdentity(res);
    if (userId === null) return;
    const body = decodeJsonObject(req);
    if (body === null) {
      paymentError(res, newMessage('Invalid parameters'));
      return;
    }
    const amount = bindInt64(body, 'amount');
    if (amount === null) {
      paymentError(res, newMessage('Invalid parameters'));
      return;
    }
    const settings = await loadStripeSettings(this.database.main);
    const minTopup = getStripeMinTopup(settings);
    if (amount < minTopup) {
      paymentError(res, newMessage('Top-up amount cannot be less than {{min}}', { min: minTopup }));
      return;
    }
    if (amount > STRIPE_MAX_AMOUNT) {
      paymentError(res, newMessage('Top-up amount cannot exceed {{max}}', { max: STRIPE_MAX_AMOUNT }));
      return;
    }
    let ratio: number;
    try {
      ratio = await getTopupGroupRatio(this.database.main, await getUserGroup(this.database.main, userId));
    } catch {
      paymentError(res, newMessage('Failed to get the user group'));
      return;
    }
    if (await this.rejectCreditedQuota(res, userId, getStripeCreditedQuota(amount, ratio))) return;
    const payMoney = getStripePayMoney(amount, ratio, settings);
    if (payMoney <= 0.01) {
      paymentError(res, newMessage('Payment amount is too low'));
      return;
    }
    res.status(200).json({ message: 'success', data: money(payMoney) });
  }

  /** `selfRoute.POST("/stripe/pay", controller.RequestStripePay)`. */
  @Post('user/stripe/pay')
  async stripePay(@Req() req: Request, @Res() res: Response): Promise<void> {
    const userId = userIdentity(res);
    if (userId === null) return;
    const body = decodeJsonObject(req);
    if (body === null) {
      paymentError(res, newMessage('Invalid parameters'));
      return;
    }
    const amount = bindInt64(body, 'amount');
    const paymentMethod = bindString(body, 'payment_method');
    const successURL = bindString(body, 'success_url');
    const cancelURL = bindString(body, 'cancel_url');
    if (amount === null || paymentMethod === null || successURL === null || cancelURL === null) {
      paymentError(res, newMessage('Invalid parameters'));
      return;
    }
    const settings = await loadStripeSettings(this.database.main);
    if (paymentMethod !== PAYMENT_METHOD_STRIPE) {
      paymentError(res, newMessage('Unsupported payment channel'));
      return;
    }
    const minTopup = getStripeMinTopup(settings);
    if (amount < minTopup) {
      apiErrorStatus(res, 200, newMessage('Top-up amount cannot be less than {{min}}', { min: minTopup }), { data: 10 });
      return;
    }
    if (amount > STRIPE_MAX_AMOUNT) {
      apiErrorStatus(res, 200, newMessage('Top-up amount cannot exceed {{max}}', { max: STRIPE_MAX_AMOUNT }), { data: 10 });
      return;
    }
    if (successURL !== '' && validateRedirectURL(successURL) !== null) {
      apiErrorStatus(res, 400, newMessage('Payment success redirect URL is not in the trusted domain list'), { data: '' });
      return;
    }
    if (cancelURL !== '' && validateRedirectURL(cancelURL) !== null) {
      apiErrorStatus(res, 400, newMessage('Payment cancel redirect URL is not in the trusted domain list'), { data: '' });
      return;
    }

    const user = await this.database.main.user.findFirst({
      where: { id: userId, deleted_at: null },
      select: { id: true, email: true, group: true, stripe_customer: true },
    });
    if (user === null) {
      paymentError(res, newMessage('User does not exist'));
      return;
    }
    const ratio = await getTopupGroupRatio(this.database.main, user.group);
    const chargedMoney = getChargedAmount(amount, ratio);
    if (await this.rejectCreditedQuota(res, userId, chargedMoney * quotaPerUnit.value)) return;

    const reference = `new-api-ref-${Number(user.id)}-${Date.now()}-${randomString(4)}`;
    const referenceId = 'ref_' + sha1Hex(reference);
    const options = await loadPaymentOptions(this.database.main);
    let payLink: string;
    try {
      payLink = await genStripeLink(
        referenceId,
        user.stripe_customer,
        user.email,
        amount,
        successURL === '' ? paymentReturnPath(options, '/usage-logs') : successURL,
        cancelURL === '' ? paymentReturnPath(options, '/wallet') : cancelURL,
        settings,
      );
    } catch (error) {
      this.logger.error(logText(
        'Stripe failed to create Checkout Session user_id=%d trade_no=%s amount=%d error=%q',
        userId, referenceId, amount, error instanceof Error ? error.message : String(error),
      ));
      paymentError(res, newMessage('Failed to start payment'));
      return;
    }
    try {
      await insertTopUp(this.topUpStore(), {
        userId,
        amount,
        money: chargedMoney,
        tradeNo: referenceId,
        paymentMethod: PAYMENT_METHOD_STRIPE,
        paymentProvider: PAYMENT_PROVIDER_STRIPE,
        status: TOPUP_STATUS_PENDING,
      });
    } catch (error) {
      this.logger.error(logText(
        'Stripe failed to create top-up order user_id=%d trade_no=%s amount=%d error=%q',
        userId, referenceId, amount, error instanceof Error ? error.message : String(error),
      ));
      paymentError(res, newMessage('Failed to create order'));
      return;
    }
    this.logger.log(logText(
      'Stripe top-up order created user_id=%d trade_no=%s amount=%d money=%s',
      userId, referenceId, amount, money(chargedMoney),
    ));
    res.status(200).json({ message: 'success', data: { pay_link: payLink } });
  }

  /** `apiRouter.POST("/stripe/webhook", controller.StripeWebhook)`. */
  @Post('stripe/webhook')
  async stripeWebhook(@Req() req: Request, @Res() res: Response): Promise<void> {
    if (!(await isStripeWebhookEnabled(this.database.main))) {
      this.logger.warn(logText(
        'Stripe webhook rejected reason=webhook_disabled path=%q client_ip=%s', req.originalUrl ?? '', req.ip ?? '',
      ));
      res.status(403).end();
      return;
    }
    const rawBody = rawBodyOf(req);
    const signature = req.header('Stripe-Signature') ?? '';
    this.logger.log(logText(
      'Stripe webhook received request path=%q client_ip=%s body=%q',
      req.originalUrl ?? '', req.ip ?? '', rawBody.toString('utf8'),
    ));
    const settings = await loadStripeSettings(this.database.main);
    try {
      verifyStripeSignature(rawBody, signature, settings.webhookSecret);
    } catch (error) {
      this.logger.warn(logText(
        'Stripe webhook signature verification failed path=%q client_ip=%s error=%q',
        req.originalUrl ?? '', req.ip ?? '', error instanceof Error ? error.message : String(error),
      ));
      res.status(400).end();
      return;
    }
    let event: StripeEvent;
    try {
      event = parseStripeEvent(rawBody);
    } catch (error) {
      this.logger.warn(logText(
        'Stripe webhook failed to parse event path=%q client_ip=%s error=%q',
        req.originalUrl ?? '', req.ip ?? '', error instanceof Error ? error.message : String(error),
      ));
      res.status(400).end();
      return;
    }
    const callerIp = req.ip ?? '';
    this.logger.log(logText(
      'Stripe webhook signature verified event_type=%s client_ip=%s path=%q', event.type, callerIp, req.originalUrl ?? '',
    ));
    switch (event.type) {
      case 'checkout.session.completed':
        await this.stripeSessionCompleted(event, callerIp);
        break;
      case 'checkout.session.expired':
        await this.stripeSessionExpired(event);
        break;
      case 'checkout.session.async_payment_succeeded':
        this.logger.log(logText(
          'Stripe async payment succeeded trade_no=%s client_ip=%s',
          stripeEventObjectValue(event, 'client_reference_id'), callerIp,
        ));
        await this.stripeFulfill(event, callerIp);
        break;
      case 'checkout.session.async_payment_failed':
        await this.stripeAsyncPaymentFailed(event, callerIp);
        break;
      default:
        this.logger.log(logText('Stripe webhook ignored event event_type=%s client_ip=%s', event.type, callerIp));
    }
    res.status(200).end();
  }

  private async stripeSessionCompleted(event: StripeEvent, callerIp: string): Promise<void> {
    const referenceId = stripeEventObjectValue(event, 'client_reference_id');
    const status = stripeEventObjectValue(event, 'status');
    if (status !== 'complete') {
      this.logger.warn(logText(
        'Stripe checkout.completed has unexpected status, ignored trade_no=%s status=%s client_ip=%s',
        referenceId, status, callerIp,
      ));
      return;
    }
    const paymentStatus = stripeEventObjectValue(event, 'payment_status');
    if (paymentStatus !== 'paid') {
      this.logger.log(logText(
        'Stripe Checkout payment not completed, waiting for async result trade_no=%s payment_status=%s client_ip=%s',
        referenceId, paymentStatus, callerIp,
      ));
      return;
    }
    await this.stripeFulfill(event, callerIp);
  }

  /** `controller.fulfillOrder`: subscription order first, then the top-up. */
  private async stripeFulfill(event: StripeEvent, callerIp: string): Promise<void> {
    const referenceId = stripeEventObjectValue(event, 'client_reference_id');
    if (referenceId === '') {
      this.logger.warn(logText('Stripe order completion missing order number client_ip=%s', callerIp));
      return;
    }
    const customerId = stripeEventObjectValue(event, 'customer');
    const amountTotal = String(event.object['amount_total'] ?? '');
    const currency = stripeEventObjectValue(event, 'currency').toUpperCase();
    try {
      await withOrderLock(referenceId, () =>
        fulfillStripeOrder(this.topUpStore(), referenceId, customerId, amountTotal, currency, event.type, callerIp, this.logWriter()),
      );
      this.logger.log(logText(
        'Stripe top-up succeeded trade_no=%s amount_total=%s currency=%s event_type=%s client_ip=%s',
        referenceId, (Number(amountTotal) / 100).toFixed(2), currency, event.type, callerIp,
      ));
    } catch (error) {
      this.logger.error(logText(
        'Stripe top-up processing failed trade_no=%s event_type=%s client_ip=%s error=%q',
        referenceId, event.type, callerIp, error instanceof Error ? error.message : String(error),
      ));
    }
  }

  private async stripeAsyncPaymentFailed(event: StripeEvent, callerIp: string): Promise<void> {
    const referenceId = stripeEventObjectValue(event, 'client_reference_id');
    this.logger.warn(logText('Stripe async payment failed trade_no=%s client_ip=%s', referenceId, callerIp));
    if (referenceId === '') {
      this.logger.warn(logText('Stripe async payment failed event missing order number client_ip=%s', callerIp));
      return;
    }
    await withOrderLock(referenceId, async () => {
      const topUp = await getTopUpByTradeNo(this.database.main, referenceId);
      if (topUp === null) {
        this.logger.warn(logText('Stripe async payment failed but local order not found trade_no=%s client_ip=%s', referenceId, callerIp));
        return;
      }
      if (topUp.paymentProvider !== PAYMENT_PROVIDER_STRIPE) {
        this.logger.warn(logText(
          'Stripe async payment failed but order payment gateway mismatch trade_no=%s payment_provider=%s client_ip=%s',
          referenceId, topUp.paymentProvider, callerIp,
        ));
        return;
      }
      if (topUp.status !== TOPUP_STATUS_PENDING) {
        this.logger.log(logText(
          'Stripe async payment failed but order not pending, ignored trade_no=%s status=%s client_ip=%s',
          referenceId, topUp.status, callerIp,
        ));
        return;
      }
      try {
        await updatePendingTopUpStatus(this.topUpStore(), referenceId, PAYMENT_PROVIDER_STRIPE, TOPUP_STATUS_FAILED);
        this.logger.log(logText('Stripe top-up order marked as failed trade_no=%s client_ip=%s', referenceId, callerIp));
      } catch (error) {
        this.logger.error(logText(
          'Stripe failed to mark top-up order as failed trade_no=%s client_ip=%s error=%q',
          referenceId, callerIp, error instanceof Error ? error.message : String(error),
        ));
      }
    });
  }

  private async stripeSessionExpired(event: StripeEvent): Promise<void> {
    const referenceId = stripeEventObjectValue(event, 'client_reference_id');
    const status = stripeEventObjectValue(event, 'status');
    if (status !== 'expired') {
      this.logger.warn(logText('Stripe checkout.expired has unexpected status, ignored trade_no=%s status=%s', referenceId, status));
      return;
    }
    if (referenceId === '') {
      this.logger.warn(logText('Stripe checkout.expired missing order number'));
      return;
    }
    await withOrderLock(referenceId, async () => {
      try {
        await expireSubscriptionOrder(this.topUpStore(), referenceId, PAYMENT_PROVIDER_STRIPE);
        this.logger.log(logText('Stripe subscription order expired trade_no=%s', referenceId));
        return;
      } catch (error) {
        if (!(error instanceof Error) || !isSubscriptionOrderNotFound(error)) {
          this.logger.error(logText(
            'Stripe subscription order expiry processing failed trade_no=%s error=%q',
            referenceId, error instanceof Error ? error.message : String(error),
          ));
          return;
        }
      }
      try {
        await stripeUpdatePendingTopUpStatus(this.topUpStore(), referenceId, PAYMENT_PROVIDER_STRIPE, TOPUP_STATUS_EXPIRED);
        this.logger.log(logText('Stripe top-up order expired trade_no=%s', referenceId));
      } catch (error) {
        if (isTopUpNotFound(error)) {
          this.logger.warn(logText('Stripe top-up order not found, cannot mark as expired trade_no=%s', referenceId));
          return;
        }
        this.logger.error(logText(
          'Stripe top-up order expiry processing failed trade_no=%s error=%q',
          referenceId, error instanceof Error ? error.message : String(error),
        ));
      }
    });
  }

  // ---- Creem -------------------------------------------------------------

  /** `selfRoute.POST("/creem/pay", controller.RequestCreemPay)`. */
  @Post('user/creem/pay')
  async creemPay(@Req() req: Request, @Res() res: Response): Promise<void> {
    const userId = userIdentity(res);
    if (userId === null) return;
    this.logger.log(logText(
      'Creem payment request received user_id=%d body=%q', userId, rawBodyOf(req).toString('utf8'),
    ));
    const body = decodeJsonObject(req);
    if (body === null) {
      paymentError(res, newMessage('Invalid parameters'));
      return;
    }
    const productId = bindString(body, 'product_id');
    const paymentMethod = bindString(body, 'payment_method');
    if (productId === null || paymentMethod === null) {
      paymentError(res, newMessage('Invalid parameters'));
      return;
    }
    if (paymentMethod !== PAYMENT_METHOD_CREEM) {
      paymentError(res, newMessage('Unsupported payment channel'));
      return;
    }
    if (productId === '') {
      paymentError(res, newMessage('Please select a product'));
      return;
    }
    const settings = await loadCreemSettings(this.database.main);
    let products: CreemProduct[];
    try {
      products = parseCreemProducts(settings.products);
    } catch (error) {
      this.logger.error(logText(
        'Creem failed to parse product config user_id=%d error=%q',
        userId, error instanceof Error ? error.message : String(error),
      ));
      paymentError(res, newMessage('Product configuration error'));
      return;
    }
    const product = products.find((entry) => entry.productId === productId);
    if (product === undefined) {
      paymentError(res, newMessage('Product does not exist'));
      return;
    }
    if (await this.rejectCreditedQuota(res, userId, product.quota)) return;

    const user = await this.database.main.user.findFirst({
      where: { id: userId, deleted_at: null },
      select: { id: true, username: true, email: true },
    });
    if (user === null) {
      paymentError(res, newMessage('User does not exist'));
      return;
    }
    const reference = `creem-api-ref-${Number(user.id)}-${Date.now()}-${randomString(4)}`;
    const referenceId = 'ref_' + sha1Hex(reference);
    try {
      await insertTopUp(this.topUpStore(), {
        userId,
        amount: product.quota,
        money: product.price,
        tradeNo: referenceId,
        paymentMethod: PAYMENT_METHOD_CREEM,
        paymentProvider: PAYMENT_PROVIDER_CREEM,
        status: TOPUP_STATUS_PENDING,
      });
    } catch (error) {
      this.logger.error(logText(
        'Creem failed to create top-up order user_id=%d trade_no=%s product_id=%s error=%q',
        userId, referenceId, product.productId, error instanceof Error ? error.message : String(error),
      ));
      paymentError(res, newMessage('Failed to create order'));
      return;
    }
    let checkoutUrl: string;
    try {
      checkoutUrl = await genCreemLink(referenceId, product, user.email, user.username, settings);
    } catch (error) {
      this.logger.error(logText(
        'Creem failed to create payment link user_id=%d trade_no=%s product_id=%s error=%q',
        userId, referenceId, product.productId, error instanceof Error ? error.message : String(error),
      ));
      paymentError(res, newMessage('Failed to start payment'));
      return;
    }
    this.logger.log(logText(
      'Creem top-up order created user_id=%d trade_no=%s product_id=%s product_name=%q quota=%d money=%s',
      userId, referenceId, product.productId, product.name, product.quota, money(product.price),
    ));
    res.status(200).json({ message: 'success', data: { checkout_url: checkoutUrl, order_id: referenceId } });
  }

  /** `apiRouter.POST("/creem/webhook", controller.CreemWebhook)`. */
  @Post('creem/webhook')
  async creemWebhook(@Req() req: Request, @Res() res: Response): Promise<void> {
    if (!(await isCreemWebhookEnabled(this.database.main))) {
      this.logger.warn(logText(
        'Creem webhook rejected reason=webhook_disabled path=%q client_ip=%s', req.originalUrl ?? '', req.ip ?? '',
      ));
      res.status(403).end();
      return;
    }
    const rawBody = rawBodyOf(req);
    const signature = req.header(CREEM_SIGNATURE_HEADER) ?? '';
    this.logger.log(logText(
      'Creem webhook received request path=%q client_ip=%s body=%q', req.originalUrl ?? '', req.ip ?? '', rawBody.toString('utf8'),
    ));
    if (signature === '') {
      this.logger.warn(logText(
        'Creem webhook missing signature path=%q client_ip=%s body=%q',
        req.originalUrl ?? '', req.ip ?? '', rawBody.toString('utf8'),
      ));
      res.status(401).end();
      return;
    }
    const settings = await loadCreemSettings(this.database.main);
    if (!verifyCreemSignature(rawBody.toString('utf8'), signature, settings)) {
      this.logger.warn(logText(
        'Creem webhook signature verification failed path=%q client_ip=%s body=%q',
        req.originalUrl ?? '', req.ip ?? '', rawBody.toString('utf8'),
      ));
      res.status(401).end();
      return;
    }
    this.logger.log(logText('Creem webhook signature verified path=%q client_ip=%s', req.originalUrl ?? '', req.ip ?? ''));
    let event: CreemWebhookEvent;
    try {
      event = parseCreemWebhookEvent(rawBody);
    } catch (error) {
      this.logger.error(logText(
        'Creem webhook failed to parse path=%q client_ip=%s error=%q',
        req.originalUrl ?? '', req.ip ?? '', error instanceof Error ? error.message : String(error),
      ));
      res.status(400).end();
      return;
    }
    this.logger.log(logText(
      'Creem webhook parsed event_type=%s event_id=%s request_id=%s order_id=%s order_status=%s',
      event.eventType, event.id, event.object.requestId, event.object.order.id, event.object.order.status,
    ));
    if (event.eventType !== CREEM_EVENT_CHECKOUT_COMPLETED) {
      this.logger.log(logText('Creem webhook ignored event event_type=%s event_id=%s', event.eventType, event.id));
      res.status(200).end();
      return;
    }
    await this.creemCheckoutCompleted(event, rawBody, req.ip ?? '', res);
  }

  private async creemCheckoutCompleted(
    event: CreemWebhookEvent,
    rawBody: Buffer,
    callerIp: string,
    res: Response,
  ): Promise<void> {
    const orderId = event.object.order.id;
    if (event.object.order.status !== 'paid') {
      this.logger.log(logText(
        'Creem order not paid, ignored request_id=%s order_id=%s order_status=%s',
        event.object.requestId, orderId, event.object.order.status,
      ));
      res.status(200).end();
      return;
    }
    const referenceId = event.object.requestId;
    if (referenceId === '') {
      this.logger.warn(logText('Creem webhook missing request_id event_id=%s order_id=%s', event.id, orderId));
      res.status(400).end();
      return;
    }
    try {
      const handled = await withOrderLock(referenceId, async () => {
        try {
          await completeSubscriptionOrder(this.topUpStore(), referenceId, rawBody.toString('utf8'), PAYMENT_PROVIDER_CREEM);
          this.logger.log(logText('Creem subscription order processed trade_no=%s creem_order_id=%s', referenceId, orderId));
          return 'subscription' as const;
        } catch (error) {
          if (!isSubscriptionOrderNotFound(error)) {
            this.logger.error(logText(
              'Creem subscription order processing failed trade_no=%s creem_order_id=%s error=%q',
              referenceId, orderId, error instanceof Error ? error.message : String(error),
            ));
            return 'subscription-error' as const;
          }
        }
        if (event.object.order.type !== 'onetime') {
          this.logger.log(logText(
            'Creem order type not supported, ignored request_id=%s creem_order_id=%s order_type=%s',
            referenceId, orderId, event.object.order.type,
          ));
          return 'ignored' as const;
        }
        this.logger.log(logText(
          'Creem payment completed callback trade_no=%s creem_order_id=%s amount_paid=%d currency=%s product_name=%q customer_email=%q customer_name=%q',
          referenceId, orderId, event.object.order.amountPaid, event.object.order.currency,
          event.object.product.name, event.object.customer.email, event.object.customer.name,
        ));
        const topUp = await getTopUpByTradeNo(this.database.main, referenceId);
        if (topUp === null) {
          this.logger.warn(logText('Creem top-up order not found trade_no=%s creem_order_id=%s', referenceId, orderId));
          return 'not-found' as const;
        }
        if (topUp.status !== TOPUP_STATUS_PENDING) {
          this.logger.log(logText(
            'Creem top-up order not pending, ignored trade_no=%s status=%s creem_order_id=%s',
            referenceId, topUp.status, orderId,
          ));
          return 'replay' as const;
        }
        if (event.object.customer.email === '') {
          this.logger.warn(logText('Creem callback customer email is empty trade_no=%s creem_order_id=%s', referenceId, orderId));
        }
        if (event.object.customer.name === '') {
          this.logger.warn(logText('Creem callback customer name is empty trade_no=%s creem_order_id=%s', referenceId, orderId));
        }
        await rechargeCreem(
          this.topUpStore(), referenceId, event.object.customer.email, event.object.customer.name,
          callerIp, this.logWriter(),
        );
        this.logger.log(logText(
          'Creem top-up succeeded trade_no=%s creem_order_id=%s quota=%d money=%s',
          referenceId, orderId, topUp.amount, money(topUp.money),
        ));
        return 'credited' as const;
      });
      if (handled === 'subscription-error') res.status(500).end();
      else if (handled === 'not-found') res.status(400).end();
      else res.status(200).end();
    } catch (error) {
      this.logger.error(logText(
        'Creem top-up processing failed trade_no=%s creem_order_id=%s client_ip=%s error=%q',
        referenceId, orderId, callerIp, error instanceof Error ? error.message : String(error),
      ));
      res.status(500).end();
    }
  }

  // ---- Waffo -------------------------------------------------------------

  /** `selfRoute.POST("/waffo/amount", controller.RequestWaffoAmount)`. */
  @Post('user/waffo/amount')
  async waffoAmount(@Req() req: Request, @Res() res: Response): Promise<void> {
    const userId = userIdentity(res);
    if (userId === null) return;
    const body = decodeJsonObject(req);
    if (body === null) {
      paymentError(res, newMessage('Invalid parameters'));
      return;
    }
    const amount = bindInt64(body, 'amount');
    if (amount === null) {
      paymentError(res, newMessage('Invalid parameters'));
      return;
    }
    const settings = await loadWaffoSettings(this.database.main);
    const minTopup = Math.trunc(settings.minTopUp);
    if (amount < minTopup) {
      paymentError(res, newMessage('Top-up amount cannot be less than {{min}}', { min: minTopup }));
      return;
    }
    if (await this.rejectTopUpQuota(res, userId, amount)) return;
    let ratio: number;
    try {
      ratio = await getTopupGroupRatio(this.database.main, await getUserGroup(this.database.main, userId));
    } catch {
      paymentError(res, newMessage('Failed to get the user group'));
      return;
    }
    const payMoney = getWaffoPayMoney(amount, ratio, settings);
    if (payMoney <= 0.01) {
      paymentError(res, newMessage('Payment amount is too low'));
      return;
    }
    res.status(200).json({ message: 'success', data: money(payMoney) });
  }

  /** `selfRoute.POST("/waffo/pay", controller.RequestWaffoPay)`. */
  @Post('user/waffo/pay')
  async waffoPay(@Req() req: Request, @Res() res: Response): Promise<void> {
    const userId = userIdentity(res);
    if (userId === null) return;
    const settings = await loadWaffoSettings(this.database.main);
    if (!settings.enabled) {
      paymentError(res, newMessage('Waffo payment is not enabled'));
      return;
    }
    const body = decodeJsonObject(req);
    if (body === null) {
      paymentError(res, newMessage('Invalid parameters'));
      return;
    }
    const amount = bindInt64(body, 'amount');
    const payMethodType = bindString(body, 'pay_method_type');
    const payMethodName = bindString(body, 'pay_method_name');
    if (amount === null || payMethodType === null || payMethodName === null) {
      paymentError(res, newMessage('Invalid parameters'));
      return;
    }
    const minTopup = Math.trunc(settings.minTopUp);
    if (amount < minTopup) {
      paymentError(res, newMessage('Top-up amount cannot be less than {{min}}', { min: minTopup }));
      return;
    }
    if (await this.rejectTopUpQuota(res, userId, amount)) return;

    const user = await this.database.main.user.findFirst({
      where: { id: userId, deleted_at: null },
      select: { id: true, group: true },
    });
    if (user === null) {
      paymentError(res, newMessage('User does not exist'));
      return;
    }

    // The server config owns the method list; the client sends only an index
    // (or the deprecated name pair, which must match a server entry).
    const methods = getWaffoPayMethods(settings);
    let resolvedType = '';
    let resolvedName = '';
    const indexValue = body['pay_method_index'];
    if (indexValue !== undefined && indexValue !== null) {
      if (typeof indexValue !== 'number' || !Number.isSafeInteger(indexValue)) {
        paymentError(res, newMessage('Invalid parameters'));
        return;
      }
      if (indexValue < 0 || indexValue >= methods.length) {
        this.logger.warn(logText(
          'Waffo invalid payment method index user_id=%d pay_method_index=%d method_count=%d',
          userId, indexValue, methods.length,
        ));
        paymentError(res, newMessage('Unsupported payment method'));
        return;
      }
      resolvedType = methods[indexValue].payMethodType;
      resolvedName = methods[indexValue].payMethodName;
    } else if (payMethodType !== '') {
      const match = methods.find((method) => method.payMethodType === payMethodType && method.payMethodName === payMethodName);
      if (match === undefined) {
        this.logger.warn(logText(
          'Waffo invalid payment method user_id=%d pay_method_type=%s pay_method_name=%q',
          userId, payMethodType, payMethodName,
        ));
        paymentError(res, newMessage('Unsupported payment method'));
        return;
      }
      resolvedType = match.payMethodType;
      resolvedName = match.payMethodName;
    }

    let ratio: number;
    try {
      ratio = await getTopupGroupRatio(this.database.main, await getUserGroup(this.database.main, userId));
    } catch {
      ratio = 1;
    }
    const payMoney = getWaffoPayMoney(amount, ratio, settings);
    if (payMoney < 0.01) {
      paymentError(res, newMessage('Payment amount is too low'));
      return;
    }

    const merchantOrderId = `WAFFO-${userId}-${Date.now()}-${randomString(6)}`;
    const displayType = getQuotaDisplayType();
    const storedAmount = displayType === QuotaDisplayType.TOKENS
      ? Math.max(Math.trunc(amount / quotaPerUnit.value), 1)
      : amount;
    try {
      await insertTopUp(this.topUpStore(), {
        userId,
        amount: storedAmount,
        money: payMoney,
        tradeNo: merchantOrderId,
        paymentMethod: PAYMENT_METHOD_WAFFO,
        paymentProvider: PAYMENT_PROVIDER_WAFFO,
        status: TOPUP_STATUS_PENDING,
      });
    } catch (error) {
      this.logger.error(logText(
        'Waffo failed to create top-up order user_id=%d trade_no=%s amount=%d error=%q',
        userId, merchantOrderId, amount, error instanceof Error ? error.message : String(error),
      ));
      paymentError(res, newMessage('Failed to create order'));
      return;
    }

    if (!isWaffoWebhookConfigured(settings)) {
      this.logger.error(logText(
        'Waffo SDK initialization failed user_id=%d trade_no=%s error=%q',
        userId, merchantOrderId, 'waffo credentials are incomplete',
      ));
      await failTopUpByTradeNo(this.topUpStore(), merchantOrderId).catch(() => undefined);
      paymentError(res, newMessage('Payment configuration error'));
      return;
    }

    const options = await loadPaymentOptions(this.database.main);
    let notifyUrl = getCallbackAddress(options) + '/api/waffo/webhook';
    if (settings.notifyUrl !== '') notifyUrl = settings.notifyUrl;
    let returnUrl = paymentReturnPath(options, '/wallet?show_history=true');
    if (settings.returnUrl !== '') returnUrl = settings.returnUrl;
    const currency = settings.currency === '' ? 'USD' : settings.currency;
    const goodsInfo = buildWaffoTopUpGoodsInfo(amount, options.systemName);

    try {
      const response = await createWaffoOrder({
        paymentRequestId: merchantOrderId,
        merchantOrderId,
        orderAmount: formatWaffoAmount(payMoney, currency),
        orderCurrency: currency,
        orderDescription: goodsInfo.goodsName,
        notifyUrl,
        merchantId: settings.merchantId,
        userId: String(userId),
        userEmail: getWaffoUserEmail(userId),
        payMethodType: resolvedType,
        payMethodName: resolvedName,
        goodsName: goodsInfo.goodsName,
        appName: goodsInfo.appName,
        successRedirectUrl: returnUrl,
        failedRedirectUrl: returnUrl,
      }, settings);
      if (!response.success) {
        this.logger.warn(logText(
          'Waffo order creation rejected user_id=%d trade_no=%s code=%s message=%q',
          userId, merchantOrderId, response.code, response.message,
        ));
        await failTopUpByTradeNo(this.topUpStore(), merchantOrderId).catch(() => undefined);
        paymentError(res, newMessage('Failed to start payment'));
        return;
      }
      this.logger.log(logText(
        'Waffo top-up order created user_id=%d trade_no=%s amount=%d money=%s pay_method_type=%s pay_method_name=%q',
        userId, merchantOrderId, amount, money(payMoney), resolvedType, resolvedName,
      ));
      res.status(200).json({ message: 'success', data: { payment_url: response.redirectUrl, order_id: merchantOrderId } });
    } catch (error) {
      this.logger.error(logText(
        'Waffo failed to create order user_id=%d trade_no=%s error=%q',
        userId, merchantOrderId, error instanceof Error ? error.message : String(error),
      ));
      await failTopUpByTradeNo(this.topUpStore(), merchantOrderId).catch(() => undefined);
      paymentError(res, newMessage('Failed to start payment'));
    }
  }

  /** `apiRouter.POST("/waffo/webhook", controller.WaffoWebhook)`. */
  @Post('waffo/webhook')
  async waffoWebhook(@Req() req: Request, @Res() res: Response): Promise<void> {
    if (!(await isWaffoWebhookEnabled(this.database.main))) {
      this.logger.warn(logText(
        'Waffo webhook rejected reason=webhook_disabled path=%q client_ip=%s', req.originalUrl ?? '', req.ip ?? '',
      ));
      res.status(403).end();
      return;
    }
    const settings = await loadWaffoSettings(this.database.main);
    if (!isWaffoWebhookConfigured(settings)) {
      this.logger.error(logText(
        'Waffo webhook SDK initialization failed path=%q client_ip=%s error=%q',
        req.originalUrl ?? '', req.ip ?? '', 'waffo credentials are incomplete',
      ));
      res.status(500).end();
      return;
    }
    const rawBody = rawBodyOf(req);
    this.logger.log(logText(
      'Waffo webhook received request path=%q client_ip=%s body=%q', req.originalUrl ?? '', req.ip ?? '', rawBody.toString('utf8'),
    ));
    if (!verifyWaffoWebhookSignature(rawBody, req.header('X-SIGNATURE') ?? '', settings)) {
      this.logger.warn(logText(
        'Waffo webhook signature verification failed path=%q client_ip=%s body=%q',
        req.originalUrl ?? '', req.ip ?? '', rawBody.toString('utf8'),
      ));
      res.status(400).end();
      return;
    }
    const send = (success: boolean, message: string): void => {
      const response = buildWaffoWebhookResponse(success, message, settings);
      res.status(200)
        .set('X-SIGNATURE', response.signature)
        .type('application/json')
        .send(Buffer.from(response.body, 'utf8'));
    };
    let event: WaffoWebhookEvent;
    try {
      event = parseWaffoWebhookEvent(rawBody);
    } catch (error) {
      this.logger.error(logText(
        'Waffo webhook failed to parse path=%q client_ip=%s error=%q',
        req.originalUrl ?? '', req.ip ?? '', error instanceof Error ? error.message : String(error),
      ));
      send(false, 'invalid payload');
      return;
    }
    if (event.eventType !== WAFFO_EVENT_PAYMENT) {
      this.logger.log(logText('Waffo webhook ignored event event_type=%s client_ip=%s', event.eventType, req.ip ?? ''));
      send(true, '');
      return;
    }
    this.logger.log(logText(
      'Waffo webhook verified and parsed event_type=%s merchant_order_id=%s order_status=%s client_ip=%s',
      event.eventType, event.merchantOrderId, event.orderStatus, req.ip ?? '',
    ));

    if (event.orderStatus !== WAFFO_ORDER_STATUS_SUCCESS) {
      this.logger.log(logText(
        'Waffo order not successful, top-up skipped trade_no=%s order_status=%s client_ip=%s',
        event.merchantOrderId, event.orderStatus, req.ip ?? '',
      ));
      // A terminal failure must not leave the order pending forever.
      if (event.merchantOrderId !== '') {
        try {
          await updatePendingTopUpStatus(this.topUpStore(), event.merchantOrderId, PAYMENT_PROVIDER_WAFFO, TOPUP_STATUS_FAILED);
        } catch (error) {
          if (!isTopUpNotFound(error) && !isTopUpStatusInvalid(error)) {
            this.logger.error(logText(
              'Waffo failed to mark order as failed trade_no=%s error=%q',
              event.merchantOrderId, error instanceof Error ? error.message : String(error),
            ));
          }
        }
      }
      send(true, '');
      return;
    }

    const merchantOrderId = event.merchantOrderId;
    try {
      await withOrderLock(merchantOrderId, () =>
        rechargeWaffo(this.topUpStore(), merchantOrderId, req.ip ?? '', this.logWriter()),
      );
      this.logger.log(logText('Waffo top-up succeeded trade_no=%s client_ip=%s', merchantOrderId, req.ip ?? ''));
      send(true, '');
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.error(logText('Waffo top-up processing failed trade_no=%s client_ip=%s error=%q', merchantOrderId, req.ip ?? '', message));
      send(false, message);
    }
  }

  // ---- Waffo Pancake -----------------------------------------------------

  /** `selfRoute.POST("/waffo-pancake/amount", controller.RequestWaffoPancakeAmount)`. */
  @Post('user/waffo-pancake/amount')
  async waffoPancakeAmount(@Req() req: Request, @Res() res: Response): Promise<void> {
    const userId = userIdentity(res);
    if (userId === null) return;
    const body = decodeJsonObject(req);
    if (body === null) {
      paymentError(res, newMessage('Invalid parameters'));
      return;
    }
    const amount = bindInt64(body, 'amount');
    if (amount === null) {
      paymentError(res, newMessage('Invalid parameters'));
      return;
    }
    const settings = await loadWaffoPancakeSettings(this.database.main);
    const minTopup = Math.trunc(settings.minTopUp);
    if (amount < minTopup) {
      paymentError(res, newMessage('Top-up amount cannot be less than {{min}}', { min: minTopup }));
      return;
    }
    if (await this.rejectTopUpQuota(res, userId, amount)) return;
    let ratio: number;
    try {
      ratio = await getTopupGroupRatio(this.database.main, await getUserGroup(this.database.main, userId));
    } catch {
      paymentError(res, newMessage('Failed to get the user group'));
      return;
    }
    const payMoney = getWaffoPancakePayMoney(amount, ratio, settings);
    if (payMoney <= 0.01) {
      paymentError(res, newMessage('Payment amount is too low'));
      return;
    }
    res.status(200).json({ message: 'success', data: money(payMoney) });
  }

  /** `selfRoute.POST("/waffo-pancake/pay", controller.RequestWaffoPancakePay)`. */
  @Post('user/waffo-pancake/pay')
  async waffoPancakePay(@Req() req: Request, @Res() res: Response): Promise<void> {
    const userId = userIdentity(res);
    if (userId === null) return;
    if (!(await isWaffoPancakeTopUpEnabled(this.database.main))) {
      paymentError(res, newMessage('Waffo Pancake configuration is incomplete'));
      return;
    }
    const body = decodeJsonObject(req);
    if (body === null) {
      paymentError(res, newMessage('Invalid parameters'));
      return;
    }
    const amount = bindInt64(body, 'amount');
    if (amount === null) {
      paymentError(res, newMessage('Invalid parameters'));
      return;
    }
    const settings = await loadWaffoPancakeSettings(this.database.main);
    const minTopup = Math.trunc(settings.minTopUp);
    if (amount < minTopup) {
      paymentError(res, newMessage('Top-up amount cannot be less than {{min}}', { min: minTopup }));
      return;
    }
    if (await this.rejectTopUpQuota(res, userId, amount)) return;

    const user = await this.database.main.user.findFirst({
      where: { id: userId, deleted_at: null },
      select: { id: true, email: true },
    });
    if (user === null) {
      paymentError(res, newMessage('User does not exist'));
      return;
    }
    let ratio: number;
    try {
      ratio = await getTopupGroupRatio(this.database.main, await getUserGroup(this.database.main, userId));
    } catch {
      paymentError(res, newMessage('Failed to get the user group'));
      return;
    }
    const payMoney = getWaffoPancakePayMoney(amount, ratio, settings);
    if (payMoney < 0.01) {
      paymentError(res, newMessage('Payment amount is too low'));
      return;
    }

    const tradeNo = `WAFFO_PANCAKE-${userId}-${Date.now()}-${randomString(6)}`;
    try {
      await insertTopUp(this.topUpStore(), {
        userId,
        amount: normalizeWaffoPancakeTopUpAmount(amount),
        money: payMoney,
        tradeNo,
        paymentMethod: PAYMENT_METHOD_WAFFO_PANCAKE,
        paymentProvider: PAYMENT_PROVIDER_WAFFO_PANCAKE,
        status: TOPUP_STATUS_PENDING,
      });
    } catch (error) {
      this.logger.error(logText(
        'Waffo Pancake failed to create top-up order user_id=%d trade_no=%s amount=%d error=%q',
        userId, tradeNo, amount, error instanceof Error ? error.message : String(error),
      ));
      paymentError(res, newMessage('Failed to create order'));
      return;
    }

    try {
      const session = await createWaffoPancakeCheckoutSession({
        productId: settings.productId,
        buyerIdentity: waffoPancakeBuyerIdentityFromUserId(userId),
        priceSnapshot: { amount: formatWaffoPancakeAmount(payMoney), taxCategory: 'saas' },
        buyerEmail: getWaffoPancakeBuyerEmail(user),
        expiresInSeconds: 45 * 60,
        orderMerchantExternalId: tradeNo,
      }, { merchantId: settings.merchantId, privateKey: settings.privateKey });
      this.logger.log(logText(
        'Waffo Pancake top-up order created user_id=%d trade_no=%s session_id=%s amount=%d money=%s',
        userId, tradeNo, session.sessionId, amount, money(payMoney),
      ));
      res.status(200).json({
        message: 'success',
        data: {
          checkout_url: session.checkoutUrl,
          session_id: session.sessionId,
          expires_at: session.expiresAt,
          order_id: tradeNo,
          token: session.token,
          token_expires_at: session.tokenExpiresAt,
        },
      });
    } catch (error) {
      this.logger.error(logText(
        'Waffo Pancake failed to create checkout session user_id=%d trade_no=%s error=%q',
        userId, tradeNo, error instanceof Error ? error.message : String(error),
      ));
      await failTopUpByTradeNo(this.topUpStore(), tradeNo).catch(() => undefined);
      paymentError(res, newMessage('Failed to start payment'));
    }
  }

  /** `apiRouter.POST("/waffo-pancake/webhook/:env", controller.WaffoPancakeWebhook)`. */
  @Post('waffo-pancake/webhook/:env')
  async waffoPancakeWebhook(@Req() req: Request, @Param('env') env: string, @Res() res: Response): Promise<void> {
    if (!(await isWaffoPancakeWebhookEnabled(this.database.main))) {
      this.logger.warn(logText(
        'Waffo Pancake webhook rejected reason=webhook_disabled path=%q client_ip=%s', req.originalUrl ?? '', req.ip ?? '',
      ));
      res.status(403).type('text/plain').send('webhook disabled');
      return;
    }
    // :env splits test vs prod traffic at the routing layer; the event mode is
    // then checked against it to catch a webhook registered in the wrong slot.
    const expectedEnv = env.trim();
    if (expectedEnv !== 'test' && expectedEnv !== 'prod') {
      this.logger.warn(logText(
        'Waffo Pancake webhook invalid env path segment env=%q path=%q client_ip=%s',
        expectedEnv, req.originalUrl ?? '', req.ip ?? '',
      ));
      res.status(404).type('text/plain').send('unknown env');
      return;
    }
    const rawBody = rawBodyOf(req);
    const payload = rawBody.toString('utf8');
    this.logger.log(logText(
      'Waffo Pancake webhook received request path=%q client_ip=%s body=%q', req.originalUrl ?? '', req.ip ?? '', payload,
    ));
    let event: WaffoPancakeWebhookEvent;
    try {
      event = await verifyConfiguredWaffoPancakeWebhook(this.database.main, payload, req.header('X-Waffo-Signature') ?? '');
    } catch (error) {
      this.logger.warn(logText(
        'Waffo Pancake webhook signature verification failed path=%q client_ip=%s body=%q error=%q',
        req.originalUrl ?? '', req.ip ?? '', payload, error instanceof Error ? error.message : String(error),
      ));
      res.status(401).type('text/plain').send('invalid signature');
      return;
    }
    if (event.mode.trim().toLowerCase() !== expectedEnv) {
      this.logger.error(logText(
        'Waffo Pancake webhook env mismatch expected=%q actual_mode=%q event_id=%s order_id=%s client_ip=%s',
        expectedEnv, event.mode, event.id, event.data.orderId, req.ip ?? '',
      ));
      res.status(200).type('text/plain').send('OK');
      return;
    }
    this.logger.log(logText(
      'Waffo Pancake webhook signature verified event_type=%s event_id=%s order_id=%s client_ip=%s',
      event.eventType, event.id, event.data.orderId, req.ip ?? '',
    ));
    if (event.eventType !== WAFFO_PANCAKE_EVENT_ORDER_COMPLETED) {
      res.status(200).type('text/plain').send('OK');
      return;
    }

    const rawTradeNo = event.data.orderMerchantExternalId.trim();
    if (rawTradeNo.startsWith(WAFFO_PANCAKE_SUBSCRIPTION_PREFIX)) {
      try {
        await withOrderLock(rawTradeNo, () =>
          completeSubscriptionOrder(this.topUpStore(), rawTradeNo, payload, PAYMENT_PROVIDER_WAFFO_PANCAKE),
        );
        this.logger.log(logText(
          'Waffo Pancake subscription completed trade_no=%s event_id=%s order_id=%s client_ip=%s',
          rawTradeNo, event.id, event.data.orderId, req.ip ?? '',
        ));
      } catch (error) {
        this.logger.error(logText(
          'Waffo Pancake subscription completion failed trade_no=%s event_id=%s order_id=%s client_ip=%s error=%q',
          rawTradeNo, event.id, event.data.orderId, req.ip ?? '', error instanceof Error ? error.message : String(error),
        ));
        res.status(500).type('text/plain').send('retry');
      }
      return;
    }

    let tradeNo: string;
    try {
      tradeNo = await resolveWaffoPancakeTradeNo(this.database.main, event);
    } catch (error) {
      // LogError, not LogWarn: both order-not-found and a buyer-identity
      // mismatch warrant human attention. 200 OK stops Waffo retrying a
      // permanently unresolvable webhook.
      this.logger.error(logText(
        'Waffo Pancake webhook failed to resolve order event_id=%s order_id=%s buyer_identity=%q client_ip=%s error=%q',
        event.id, event.data.orderId, event.data.merchantProvidedBuyerIdentity, req.ip ?? '',
        error instanceof Error ? error.message : String(error),
      ));
      res.status(200).type('text/plain').send('OK');
      return;
    }

    try {
      await withOrderLock(tradeNo, () => rechargeWaffoPancake(this.topUpStore(), tradeNo, this.logWriter()));
      this.logger.log(logText(
        'Waffo Pancake top-up succeeded trade_no=%s event_id=%s order_id=%s client_ip=%s',
        tradeNo, event.id, event.data.orderId, req.ip ?? '',
      ));
      res.status(200).type('text/plain').send('OK');
    } catch (error) {
      this.logger.error(logText(
        'Waffo Pancake top-up processing failed trade_no=%s event_id=%s order_id=%s client_ip=%s error=%q',
        tradeNo, event.id, event.data.orderId, req.ip ?? '', error instanceof Error ? error.message : String(error),
      ));
      res.status(500).type('text/plain').send('retry');
    }
  }
}

/** The signed callback parameters minus their signature, for logging. */
function redactEpayParams(params: Record<string, string>): Record<string, string> {
  const copy: Record<string, string> = {};
  for (const [key, value] of Object.entries(params)) {
    if (key === 'sign') continue;
    copy[key] = value;
  }
  return copy;
}

function isSubscriptionOrderNotFound(error: unknown): boolean {
  return error instanceof SubscriptionOrderNotFoundError;
}

function isTopUpNotFound(error: unknown): boolean {
  return error instanceof TopUpNotFoundError;
}

function isTopUpStatusInvalid(error: unknown): boolean {
  return error instanceof TopUpStatusInvalidError;
}

function isPaymentMethodMismatch(error: unknown): boolean {
  return error instanceof PaymentMethodMismatchError;
}
