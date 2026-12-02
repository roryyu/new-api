/**
 * The subscription HTTP surface, ported from the Go controllers:
 *
 * - `controller/subscription.go` — user plans/self/preference, balance pay,
 *   and every admin management endpoint
 * - `controller/subscription_payment_epay.go` — epay pay/notify/return
 * - `controller/subscription_payment_stripe.go`, `..._creem.go`,
 *   `..._waffo_pancake.go` — hosted-checkout pay endpoints
 * - `controller/payment_compliance.go` (`requirePaymentCompliance`),
 *   `controller/return_path.go` (`paymentReturnPath`), `controller/topup.go`
 *   (`paymentError`), `controller/audit.go` (`auditContentEN`, manage audits)
 *
 * Route middleware (auth, rate limits, body parsing, cache headers) lives in
 * `SubscriptionModule.configure()` so the chain stays visible per route.
 */

import { Controller, Delete, Get, Param, Patch, Post, Put, Req, Res } from '@nestjs/common';
import { Logger } from '@nestjs/common';
import { createHash } from 'node:crypto';
import type { Request, Response } from 'express';

import { apiError, apiErrorStatus, apiErrorT, apiSuccess } from '../common/api-response';
import { marshal, unmarshal } from '../common/json';
import { newMessage, messageFields, messageText, type Message } from '../common/message';
import { getSessionAuthIdentity } from '../middleware/dashboard-auth';
import { isPaymentComplianceConfirmed } from '../setting/operation-setting/payment-setting';
import { containsPayMethod } from '../setting/operation-setting/payment-setting-old';
import { AuditLogService } from '../service/audit-log';
import {
  epayVerify,
  isSubscriptionMessageError,
  jsonValue,
  LOG_TYPE_MANAGE,
  SubscriptionError,
  SubscriptionService,
  type EpayConfig,
  type EpayVerifyInfo,
  type SubscriptionOptionSnapshot,
  type SubscriptionResetResult,
} from '../service/subscription';

const PAYMENT_COMPLIANCE_DISABLED_MESSAGE =
  'Payment, redemption, subscription, and invitation reward features are disabled. The administrator must confirm compliance terms before enabling them.';

const PAYMENT_PROVIDER_EPAY = 'epay';
const PAYMENT_PROVIDER_STRIPE = 'stripe';
const PAYMENT_PROVIDER_CREEM = 'creem';
const PAYMENT_PROVIDER_WAFFO_PANCAKE = 'waffo_pancake';
const PAYMENT_METHOD_STRIPE = 'stripe';
const PAYMENT_METHOD_CREEM = 'creem';
const PAYMENT_METHOD_WAFFO_PANCAKE = 'waffo_pancake';

const EPAY_TRADE_STATUS_SUCCESS = 'TRADE_SUCCESS';

/** `controller.paymentError` — `{message:'error', data:text}` plus Message fields. */
function paymentError(res: Response, error: Error | Message): void {
  const text = error instanceof Error ? error.message : messageText(error);
  const body: Record<string, unknown> = { message: 'error', data: text };
  if (!(error instanceof Error)) Object.assign(body, messageFields(error));
  else if (isSubscriptionMessageError(error)) {
    Object.assign(
      body,
      messageFields(newMessage(error.fields['message_key'] as string, error.fields['message_params'] as Record<string, unknown> | undefined)),
    );
  }
  res.status(200).json(body);
}

/** `common.ApiError(c, err)` — Message-valued subscription errors keep their fields. */
function apiSubscriptionError(res: Response, error: unknown): void {
  if (isSubscriptionMessageError(error)) {
    apiError(res, newMessage(error.fields['message_key'] as string, error.fields['message_params'] as Record<string, unknown> | undefined));
    return;
  }
  apiError(res, error instanceof Error ? error : new SubscriptionError(String(error)));
}

/** `requirePaymentCompliance`. */
function requirePaymentCompliance(res: Response): boolean {
  if (!isPaymentComplianceConfirmed()) {
    apiErrorT(res, PAYMENT_COMPLIANCE_DISABLED_MESSAGE);
    return false;
  }
  return true;
}

/** `c.GetInt("id")` after the dashboard auth middleware. */
function userIdentity(res: Response): number | null {
  const identity = getSessionAuthIdentity(res);
  if (identity === null) {
    apiErrorStatus(res, 403, newMessage('a dashboard login session is required'), { code: 'AUTH_SESSION_REQUIRED' });
    return null;
  }
  return identity.userId;
}

function decodeBody(req: Request): Record<string, unknown> {
  const body: unknown = req.body;
  if (body === null || typeof body !== 'object' || Array.isArray(body)) throw new TypeError('invalid request body');
  return body as Record<string, unknown>;
}

function decodeBodyOrEmpty(req: Request): Record<string, unknown> {
  try {
    return decodeBody(req);
  } catch {
    return {};
  }
}

function requireInt(value: unknown): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed)) return 0;
  return parsed;
}

/** `controller.auditContentEN` — the templates used by the subscription flows. */
function auditContentEN(action: string, params: Record<string, unknown>): string {
  const templates: Record<string, string> = {
    'subscription.user_quota_reset': 'Administrator reset the quota of subscription plan ${plan_title} (ID: ${plan_id})',
  };
  const template = templates[action];
  if (template === undefined) return action;
  return template.replace(/\$\{(\w+)\}/g, (_all, key: string) => {
    const value = params[key];
    return value === undefined ? '' : String(value);
  });
}

/** `controller.subscriptionChangeSuccess`. */
function subscriptionChangeSuccess(res: Response, notice: Message | null): void {
  if (notice === null) {
    apiSuccess(res, null);
    return;
  }
  const data: Record<string, unknown> = { ...messageFields(notice), message: messageText(notice) };
  apiSuccess(res, data);
}

/** `resolveAdvanceResetTime` — nil means true. */
function resolveAdvanceResetTime(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  return value === true;
}

/** `common.GetJsonString(verifyInfo)` — the callback payload stored on the order. */
function jsonOfVerifyInfo(info: EpayVerifyInfo): string {
  return marshal({
    verifyStatus: info.verifyStatus,
    tradeStatus: info.tradeStatus,
    serviceTradeNo: info.serviceTradeNo,
    type: info.type,
    tradeNo: info.tradeNo,
    name: info.name,
    money: info.money,
  });
}

/** Go marshals the reset result without PlanTitle/AffectedUserIds (`json:"-"`). */
function jsonResult(result: SubscriptionResetResult): Record<string, unknown> {
  return {
    plan_id: result.plan_id,
    matched_count: result.matched_count,
    reset_count: result.reset_count,
    user_count: result.user_count,
    advance_reset_time: result.advance_reset_time,
  };
}

interface SubscriptionPayBody {
  plan_id?: unknown;
  payment_method?: unknown;
}

@Controller('api/subscription')
export class SubscriptionController {
  private readonly logger = new Logger(SubscriptionController.name);

  constructor(
    private readonly subscriptions: SubscriptionService,
    private readonly auditLog: AuditLogService,
  ) {}

  // ---- User APIs ----

  /** `GetSubscriptionPlans` — enabled plans when compliance is confirmed. */
  @Get('plans')
  async plans(@Res() res: Response): Promise<void> {
    const result = await this.subscriptions.getSubscriptionPlans();
    apiSuccess(res, result.map((entry) => ({ plan: jsonValue(entry.plan) })));
  }

  /** `GetSubscriptionSelf`. */
  @Get('self')
  async self(@Req() _req: Request, @Res() res: Response): Promise<void> {
    const userId = userIdentity(res);
    if (userId === null) return;
    const result = await this.subscriptions.getSubscriptionSelf(userId);
    apiSuccess(res, result);
  }

  /** `UpdateSubscriptionPreference`. */
  @Put('self/preference')
  async updatePreference(@Req() req: Request, @Res() res: Response): Promise<void> {
    const userId = userIdentity(res);
    if (userId === null) return;
    let body: Record<string, unknown>;
    try {
      body = decodeBody(req);
    } catch {
      apiErrorT(res, 'Invalid parameters');
      return;
    }
    const preference = body['billing_preference'];
    if (typeof preference !== 'string') {
      apiErrorT(res, 'Invalid parameters');
      return;
    }
    try {
      const normalized = await this.subscriptions.updateBillingPreference(userId, preference);
      apiSuccess(res, { billing_preference: normalized });
    } catch (error) {
      apiSubscriptionError(res, error);
    }
  }

  /** `SubscriptionRequestBalancePay`. */
  @Post('balance/pay')
  async balancePay(@Req() req: Request, @Res() res: Response): Promise<void> {
    if (!requirePaymentCompliance(res)) return;
    const userId = userIdentity(res);
    if (userId === null) return;
    const planId = requireInt(decodeBodyOrEmpty(req)['plan_id']);
    if (planId <= 0) {
      apiErrorT(res, 'Invalid parameters');
      return;
    }
    try {
      await this.subscriptions.purchaseSubscriptionWithBalance(userId, planId);
    } catch (error) {
      apiSubscriptionError(res, error);
      return;
    }
    apiSuccess(res, null);
  }

  /** `SubscriptionRequestEpay` — create an epay order and return the signed form parameters. */
  @Post('epay/pay')
  async epayPay(@Req() req: Request, @Res() res: Response): Promise<void> {
    if (!requirePaymentCompliance(res)) return;
    const userId = userIdentity(res);
    if (userId === null) return;
    const body = decodeBodyOrEmpty(req) as SubscriptionPayBody;
    const planId = requireInt(body['plan_id']);
    if (planId <= 0) {
      apiErrorT(res, 'Invalid parameters');
      return;
    }
    let plan;
    try {
      plan = await this.subscriptions.getSubscriptionPlanById(planId);
    } catch (error) {
      apiSubscriptionError(res, error);
      return;
    }
    if (plan === null) {
      apiError(res, newMessage('plan not found'));
      return;
    }
    if (!plan.enabled) {
      apiErrorT(res, 'Subscription plan is not enabled');
      return;
    }
    if (plan.price_amount.toNumber() < 0.01) {
      apiErrorT(res, 'Plan amount is too low');
      return;
    }
    const paymentMethod = typeof body['payment_method'] === 'string' ? body['payment_method'] : '';
    if (!containsPayMethod(paymentMethod)) {
      apiErrorT(res, 'Payment method does not exist');
      return;
    }
    if (plan.max_purchase_per_user > 0) {
      const count = await this.subscriptions.countUserSubscriptionsByPlan(userId, plan.id);
      if (count >= plan.max_purchase_per_user) {
        apiErrorT(res, 'Purchase limit for this plan has been reached');
        return;
      }
    }
    let callbackAddress: string;
    try {
      callbackAddress = await this.subscriptions.getCallbackAddress();
      // `url.Parse` failure is the only error Go checks; build then discard URLs.
      new URL(callbackAddress + '/api/subscription/epay/return');
      new URL(callbackAddress + '/api/subscription/epay/notify');
    } catch {
      apiErrorT(res, 'Callback URL configuration error');
      return;
    }
    const tradeNo = `SUBUSR${userId}NO${this.subscriptions.randomSuffix(6)}${Math.floor(Date.now() / 1000)}`;
    const config: EpayConfig | null = await this.subscriptions.getEpayConfig();
    if (config === null) {
      apiErrorT(res, 'Payment information has not been configured by administrator');
      return;
    }
    try {
      await this.subscriptions.insertSubscriptionOrder({
        userId,
        planId: plan.id,
        money: plan.price_amount.toNumber(),
        tradeNo,
        paymentMethod,
        paymentProvider: PAYMENT_PROVIDER_EPAY,
      });
    } catch {
      apiErrorT(res, 'Failed to create order');
      return;
    }
    let purchase: { uri: string; params: Record<string, string> };
    try {
      purchase = await this.subscriptions.epayPurchaseRequest(config, {
        type: paymentMethod,
        serviceTradeNo: tradeNo,
        name: `SUB:${plan.title}`,
        money: plan.price_amount.toFixed(2),
        device: 'pc',
        notifyUrl: callbackAddress + '/api/subscription/epay/notify',
        returnUrl: callbackAddress + '/api/subscription/epay/return',
      });
    } catch {
      await this.subscriptions.expireSubscriptionOrder(tradeNo, PAYMENT_PROVIDER_EPAY).catch(() => undefined);
      apiErrorT(res, 'Failed to start payment');
      return;
    }
    res.status(200).json({ message: 'success', data: purchase.params, url: purchase.uri });
  }

  /** `SubscriptionEpayNotify` — gateway callback; replies `success`/`fail` as plain text. */
  @Post('epay/notify')
  @Get('epay/notify')
  async epayNotify(@Req() req: Request, @Res() res: Response): Promise<void> {
    const reply = (text: string): void => {
      res.status(200).type('text/plain').send(text);
    };
    const params = this.subscriptions.collectEpayParams(req);
    if (Object.keys(params).length === 0) {
      reply('fail');
      return;
    }
    const config = await this.subscriptions.getEpayConfig();
    if (config === null) {
      reply('fail');
      return;
    }
    let verifyInfo: EpayVerifyInfo;
    try {
      verifyInfo = epayVerify(config, params);
    } catch {
      reply('fail');
      return;
    }
    if (!verifyInfo.verifyStatus) {
      reply('fail');
      return;
    }
    if (!this.subscriptions.epayCallbackPartnerMatches(config, params)) {
      this.logger.warn(`Epay webhook partner id mismatch path=${JSON.stringify(req.originalUrl ?? '')} client_ip=${req.ip ?? ''} callback_pid=${JSON.stringify(params['pid'] ?? '')}`);
      reply('fail');
      return;
    }
    if (verifyInfo.tradeStatus !== EPAY_TRADE_STATUS_SUCCESS) {
      reply('fail');
      return;
    }
    try {
      await this.subscriptions.withOrderLock(verifyInfo.serviceTradeNo, () =>
        this.subscriptions.completeSubscriptionOrder(verifyInfo.serviceTradeNo, jsonOfVerifyInfo(verifyInfo), PAYMENT_PROVIDER_EPAY, verifyInfo.type),
      );
    } catch {
      reply('fail');
      return;
    }
    reply('success');
  }

  /** `SubscriptionEpayReturn` — browser return; verifies then redirects to the console. */
  @Get('epay/return')
  @Post('epay/return')
  async epayReturn(@Req() req: Request, @Res() res: Response): Promise<void> {
    const redirect = async (path: string): Promise<void> => {
      res.redirect(302, await this.subscriptions.paymentReturnPath(path));
    };
    const params = this.subscriptions.collectEpayParams(req);
    if (Object.keys(params).length === 0) {
      await redirect('/wallet?pay=fail');
      return;
    }
    const config = await this.subscriptions.getEpayConfig();
    if (config === null) {
      await redirect('/wallet?pay=fail');
      return;
    }
    let verifyInfo: EpayVerifyInfo;
    try {
      verifyInfo = epayVerify(config, params);
    } catch {
      await redirect('/wallet?pay=fail');
      return;
    }
    if (!verifyInfo.verifyStatus) {
      await redirect('/wallet?pay=fail');
      return;
    }
    if (!this.subscriptions.epayCallbackPartnerMatches(config, params)) {
      this.logger.warn(`Epay webhook partner id mismatch path=${JSON.stringify(req.originalUrl ?? '')} client_ip=${req.ip ?? ''} callback_pid=${JSON.stringify(params['pid'] ?? '')}`);
      await redirect('/wallet?pay=fail');
      return;
    }
    if (verifyInfo.tradeStatus === EPAY_TRADE_STATUS_SUCCESS) {
      try {
        await this.subscriptions.withOrderLock(verifyInfo.serviceTradeNo, () =>
          this.subscriptions.completeSubscriptionOrder(verifyInfo.serviceTradeNo, jsonOfVerifyInfo(verifyInfo), PAYMENT_PROVIDER_EPAY, verifyInfo.type),
        );
      } catch {
        await redirect('/wallet?pay=fail');
        return;
      }
      await redirect('/wallet?pay=success');
      return;
    }
    await redirect('/wallet?pay=pending');
  }

  /** `SubscriptionRequestStripePay`. */
  @Post('stripe/pay')
  async stripePay(@Req() req: Request, @Res() res: Response): Promise<void> {
    if (!requirePaymentCompliance(res)) return;
    const userId = userIdentity(res);
    if (userId === null) return;
    const body = decodeBodyOrEmpty(req) as SubscriptionPayBody;
    const planId = requireInt(body['plan_id']);
    if (planId <= 0) {
      apiErrorT(res, 'Invalid parameters');
      return;
    }
    const plan = await this.subscriptions.getSubscriptionPlanById(planId).catch(() => null);
    if (plan === null) {
      apiError(res, newMessage('plan not found'));
      return;
    }
    if (!plan.enabled) {
      apiErrorT(res, 'Subscription plan is not enabled');
      return;
    }
    if (plan.stripe_price_id === '') {
      apiErrorT(res, 'StripePriceId is not configured for this plan');
      return;
    }
    const options: SubscriptionOptionSnapshot = await this.subscriptions.optionSnapshot();
    if (!options.stripeApiSecret.startsWith('sk_') && !options.stripeApiSecret.startsWith('rk_')) {
      apiErrorT(res, 'Stripe is not configured or key is invalid');
      return;
    }
    if (options.stripeWebhookSecret === '') {
      apiErrorT(res, 'Stripe webhook is not configured');
      return;
    }
    const user = await this.subscriptions.getUserById(userId);
    if (user === null) {
      apiErrorT(res, 'User does not exist');
      return;
    }
    if (plan.max_purchase_per_user > 0) {
      const count = await this.subscriptions.countUserSubscriptionsByPlan(userId, plan.id);
      if (count >= plan.max_purchase_per_user) {
        apiErrorT(res, 'Purchase limit for this plan has been reached');
        return;
      }
    }
    const reference = `sub-stripe-ref-${user.id}-${Date.now()}-${this.subscriptions.randomSuffix(4)}`;
    const referenceId = `sub_ref_${createHash('sha1').update(reference).digest('hex')}`;
    const returnPath = await this.subscriptions.paymentReturnPath('/wallet');
    let payLink: string;
    try {
      payLink = await this.subscriptions.createStripeSubscriptionCheckoutLink(options.stripeApiSecret, {
        referenceId,
        successUrl: returnPath,
        cancelUrl: returnPath,
        priceId: plan.stripe_price_id,
        customerId: user.stripe_customer,
        customerEmail: user.email,
      });
    } catch (error) {
      this.logger.error(`Stripe failed to create subscription payment link trade_no=${referenceId} plan_id=${plan.id} error=${JSON.stringify(error instanceof Error ? error.message : String(error))}`);
      paymentError(res, newMessage('Failed to start payment'));
      return;
    }
    try {
      await this.subscriptions.insertSubscriptionOrder({
        userId,
        planId: plan.id,
        money: plan.price_amount.toNumber(),
        tradeNo: referenceId,
        paymentMethod: PAYMENT_METHOD_STRIPE,
        paymentProvider: PAYMENT_PROVIDER_STRIPE,
      });
    } catch {
      paymentError(res, newMessage('Failed to create order'));
      return;
    }
    res.status(200).json({ message: 'success', data: { pay_link: payLink } });
  }

  /** `SubscriptionRequestCreemPay`. */
  @Post('creem/pay')
  async creemPay(@Req() req: Request, @Res() res: Response): Promise<void> {
    if (!requirePaymentCompliance(res)) return;
    const userId = userIdentity(res);
    if (userId === null) return;
    const body = decodeBodyOrEmpty(req) as SubscriptionPayBody;
    const planId = requireInt(body['plan_id']);
    if (planId <= 0) {
      paymentError(res, newMessage('Invalid parameters'));
      return;
    }
    const plan = await this.subscriptions.getSubscriptionPlanById(planId).catch(() => null);
    if (plan === null) {
      apiError(res, newMessage('plan not found'));
      return;
    }
    if (!plan.enabled) {
      apiErrorT(res, 'Subscription plan is not enabled');
      return;
    }
    if (plan.creem_product_id === '') {
      apiErrorT(res, 'CreemProductId is not configured for this plan');
      return;
    }
    const options: SubscriptionOptionSnapshot = await this.subscriptions.optionSnapshot();
    if (options.creemWebhookSecret === '' && !options.creemTestMode) {
      apiErrorT(res, 'Creem webhook is not configured');
      return;
    }
    const user = await this.subscriptions.getUserById(userId);
    if (user === null) {
      apiErrorT(res, 'User does not exist');
      return;
    }
    if (plan.max_purchase_per_user > 0) {
      const count = await this.subscriptions.countUserSubscriptionsByPlan(userId, plan.id);
      if (count >= plan.max_purchase_per_user) {
        apiErrorT(res, 'Purchase limit for this plan has been reached');
        return;
      }
    }
    const reference = `sub-creem-ref-${this.subscriptions.randomSuffix(6)}`;
    const referenceId = `sub_ref_${createHash('sha1').update(reference + new Date().toString() + user.username).digest('hex')}`;
    try {
      await this.subscriptions.insertSubscriptionOrder({
        userId,
        planId: plan.id,
        money: plan.price_amount.toNumber(),
        tradeNo: referenceId,
        paymentMethod: PAYMENT_METHOD_CREEM,
        paymentProvider: PAYMENT_PROVIDER_CREEM,
      });
    } catch {
      paymentError(res, newMessage('Failed to create order'));
      return;
    }
    try {
      const checkoutUrl = await this.subscriptions.createCreemCheckoutLink(options.creemApiKey, options.creemTestMode, {
        referenceId,
        productId: plan.creem_product_id,
        productName: plan.title,
        price: plan.price_amount.toNumber(),
        quota: 0,
        customerEmail: user.email,
        username: user.username,
      });
      res.status(200).json({ message: 'success', data: { checkout_url: checkoutUrl, order_id: referenceId } });
    } catch (error) {
      this.logger.error(`Creem failed to create subscription payment link trade_no=${referenceId} product_id=${plan.creem_product_id} error=${JSON.stringify(error instanceof Error ? error.message : String(error))}`);
      paymentError(res, newMessage('Failed to start payment'));
    }
  }

  /** `SubscriptionRequestWaffoPancakePay`. */
  @Post('waffo-pancake/pay')
  async waffoPancakePay(@Req() req: Request, @Res() res: Response): Promise<void> {
    if (!requirePaymentCompliance(res)) return;
    const userId = userIdentity(res);
    if (userId === null) return;
    const body = decodeBodyOrEmpty(req) as SubscriptionPayBody;
    const planId = requireInt(body['plan_id']);
    if (planId <= 0) {
      apiErrorT(res, 'Invalid parameters');
      return;
    }
    const plan = await this.subscriptions.getSubscriptionPlanById(planId).catch(() => null);
    if (plan === null) {
      apiError(res, newMessage('plan not found'));
      return;
    }
    if (!plan.enabled) {
      apiErrorT(res, 'Subscription plan is not enabled');
      return;
    }
    if (plan.waffo_pancake_product_id.trim() === '') {
      apiErrorT(res, 'WaffoPancakeProductId is not configured for this plan');
      return;
    }
    const options: SubscriptionOptionSnapshot = await this.subscriptions.optionSnapshot();
    if (options.waffoPancakeMerchantID.trim() === '' || options.waffoPancakePrivateKey.trim() === '') {
      apiErrorT(res, 'Waffo Pancake is not configured or key is invalid');
      return;
    }
    const user = await this.subscriptions.getUserById(userId);
    if (user === null) {
      apiErrorT(res, 'User does not exist');
      return;
    }
    if (plan.max_purchase_per_user > 0) {
      const count = await this.subscriptions.countUserSubscriptionsByPlan(userId, plan.id);
      if (count >= plan.max_purchase_per_user) {
        apiErrorT(res, 'Purchase limit for this plan has been reached');
        return;
      }
    }
    const tradeNo = `WAFFO_PANCAKE_SUB-${userId}-${Date.now()}-${this.subscriptions.randomSuffix(6)}`;
    try {
      await this.subscriptions.insertSubscriptionOrder({
        userId,
        planId: plan.id,
        money: plan.price_amount.toNumber(),
        tradeNo,
        paymentMethod: PAYMENT_METHOD_WAFFO_PANCAKE,
        paymentProvider: PAYMENT_PROVIDER_WAFFO_PANCAKE,
      });
    } catch (error) {
      this.logger.error(`Waffo Pancake failed to create subscription order user_id=${userId} plan_id=${plan.id} trade_no=${tradeNo} error=${JSON.stringify(error instanceof Error ? error.message : String(error))}`);
      paymentError(res, newMessage('Failed to create order'));
      return;
    }
    try {
      // The Go flow calls the Pancake SDK here; the Node port cannot reach the
      // SDK, so this always fails and the order is marked failed below.
      const session = await this.subscriptions.createWaffoPancakeCheckoutSession();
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
      this.logger.error(`Waffo Pancake failed to create subscription checkout session user_id=${userId} plan_id=${plan.id} trade_no=${tradeNo} error=${JSON.stringify(error instanceof Error ? error.message : String(error))}`);
      await this.subscriptions.failSubscriptionOrder(tradeNo).catch(() => undefined);
      paymentError(res, newMessage('Failed to start payment'));
    }
  }

  // ---- Admin APIs ----

  /** `AdminListSubscriptionPlans`. */
  @Get('admin/plans')
  async adminListPlans(@Res() res: Response): Promise<void> {
    const plans = await this.subscriptions.adminListSubscriptionPlans();
    apiSuccess(res, plans.map((entry) => ({ plan: jsonValue(entry.plan) })));
  }

  /** `AdminCreateSubscriptionPlan`. */
  @Post('admin/plans')
  async adminCreatePlan(@Req() req: Request, @Res() res: Response): Promise<void> {
    if (!requirePaymentCompliance(res)) return;
    let body: Record<string, unknown>;
    try {
      body = decodeBody(req);
    } catch {
      apiErrorT(res, 'Invalid parameters');
      return;
    }
    try {
      const plan = await this.subscriptions.adminCreateSubscriptionPlan(body);
      apiSuccess(res, { plan: jsonValue(plan) });
    } catch (error) {
      apiSubscriptionError(res, error);
    }
  }

  /** `AdminUpdateSubscriptionPlan` (PUT) — map-style update. */
  @Put('admin/plans/:id')
  async adminUpdatePlan(@Req() req: Request, @Param('id') id: string, @Res() res: Response): Promise<void> {
    if (!requirePaymentCompliance(res)) return;
    const planId = requireInt(id);
    if (planId <= 0) {
      apiErrorT(res, 'Invalid ID');
      return;
    }
    let body: Record<string, unknown>;
    try {
      body = decodeBody(req);
    } catch {
      apiErrorT(res, 'Invalid parameters');
      return;
    }
    try {
      await this.subscriptions.adminUpdateSubscriptionPlan(planId, body);
    } catch (error) {
      apiSubscriptionError(res, error);
      return;
    }
    apiSuccess(res, null);
  }

  /** `AdminUpdateSubscriptionPlanStatus` (PATCH). */
  @Patch('admin/plans/:id')
  async adminUpdatePlanStatus(@Req() req: Request, @Param('id') id: string, @Res() res: Response): Promise<void> {
    if (!requirePaymentCompliance(res)) return;
    const planId = requireInt(id);
    if (planId <= 0) {
      apiErrorT(res, 'Invalid ID');
      return;
    }
    const body = decodeBodyOrEmpty(req);
    try {
      await this.subscriptions.adminUpdateSubscriptionPlanStatus(planId, body);
    } catch (error) {
      apiSubscriptionError(res, error);
      return;
    }
    apiSuccess(res, null);
  }

  /** `AdminBindSubscription`. */
  @Post('admin/bind')
  async adminBind(@Req() req: Request, @Res() res: Response): Promise<void> {
    if (!requirePaymentCompliance(res)) return;
    let body: Record<string, unknown>;
    try {
      body = decodeBody(req);
    } catch {
      apiErrorT(res, 'Invalid parameters');
      return;
    }
    const userId = requireInt(body['user_id']);
    const planId = requireInt(body['plan_id']);
    if (userId <= 0 || planId <= 0) {
      apiErrorT(res, 'Invalid parameters');
      return;
    }
    try {
      const notice = await this.subscriptions.adminBindSubscription(userId, planId);
      subscriptionChangeSuccess(res, notice);
    } catch (error) {
      apiSubscriptionError(res, error);
    }
  }

  /** `AdminResetPlanSubscriptions` — no compliance gate, matching the Go handler. */
  @Post('admin/plans/:id/subscriptions/reset')
  async adminResetPlanSubscriptions(@Req() req: Request, @Param('id') id: string, @Res() res: Response): Promise<void> {
    const planId = requireInt(id);
    if (planId <= 0) {
      apiErrorT(res, 'Invalid ID');
      return;
    }
    let body: Record<string, unknown>;
    try {
      body = decodeBody(req);
    } catch {
      apiErrorT(res, 'Invalid parameters');
      return;
    }
    try {
      const result = await this.subscriptions.adminResetPlanSubscriptions(planId, resolveAdvanceResetTime(body['advance_reset_time']));
      await this.recordResetUserLogs(result);
      const operatorId = getSessionAuthIdentity(res)?.userId ?? 0;
      await this.auditLog.recordManageAudit(req, res, operatorId, 0, 'subscription.plan_reset', {
        plan_id: result.plan_id,
        plan_title: result.plan_title,
        reset_count: result.reset_count,
        user_count: result.user_count,
        advance_reset_time: result.advance_reset_time,
      });
      apiSuccess(res, jsonResult(result));
    } catch (error) {
      apiSubscriptionError(res, error);
    }
  }

  /** `AdminListUserSubscriptions`. */
  @Get('admin/users/:id/subscriptions')
  async adminListUserSubscriptions(@Param('id') id: string, @Res() res: Response): Promise<void> {
    const userId = requireInt(id);
    if (userId <= 0) {
      apiErrorT(res, 'Invalid user ID');
      return;
    }
    try {
      const subs = await this.subscriptions.getAllUserSubscriptions(userId);
      apiSuccess(res, subs.map((sub) => ({ subscription: jsonValue(sub) })));
    } catch (error) {
      apiSubscriptionError(res, error);
    }
  }

  /** `AdminCreateUserSubscription` — bind without payment. */
  @Post('admin/users/:id/subscriptions')
  async adminCreateUserSubscription(@Req() req: Request, @Param('id') id: string, @Res() res: Response): Promise<void> {
    if (!requirePaymentCompliance(res)) return;
    const userId = requireInt(id);
    if (userId <= 0) {
      apiErrorT(res, 'Invalid user ID');
      return;
    }
    const body = decodeBodyOrEmpty(req);
    const planId = requireInt(body['plan_id']);
    if (planId <= 0) {
      apiErrorT(res, 'Invalid parameters');
      return;
    }
    try {
      const notice = await this.subscriptions.adminBindSubscription(userId, planId);
      subscriptionChangeSuccess(res, notice);
    } catch (error) {
      apiSubscriptionError(res, error);
    }
  }

  /** `AdminResetUserSubscriptionsByPlan`. */
  @Post('admin/users/:id/subscriptions/reset')
  async adminResetUserSubscriptions(@Req() req: Request, @Param('id') id: string, @Res() res: Response): Promise<void> {
    const userId = requireInt(id);
    if (userId <= 0) {
      apiErrorT(res, 'Invalid user ID');
      return;
    }
    let body: Record<string, unknown>;
    try {
      body = decodeBody(req);
    } catch {
      apiErrorT(res, 'Invalid parameters');
      return;
    }
    const planId = requireInt(body['plan_id']);
    if (planId <= 0) {
      apiErrorT(res, 'Invalid parameters');
      return;
    }
    try {
      const result = await this.subscriptions.adminResetUserSubscriptionsByPlan(userId, planId, resolveAdvanceResetTime(body['advance_reset_time']));
      await this.recordResetUserLogs(result);
      const operatorId = getSessionAuthIdentity(res)?.userId ?? 0;
      await this.auditLog.recordManageAudit(req, res, operatorId, userId, 'subscription.user_plan_reset', {
        target_user_id: userId,
        plan_id: result.plan_id,
        plan_title: result.plan_title,
        reset_count: result.reset_count,
        user_count: result.user_count,
        advance_reset_time: result.advance_reset_time,
      });
      apiSuccess(res, jsonResult(result));
    } catch (error) {
      apiSubscriptionError(res, error);
    }
  }

  /** `AdminInvalidateUserSubscription`. */
  @Post('admin/user_subscriptions/:id/invalidate')
  async adminInvalidateSubscription(@Param('id') id: string, @Res() res: Response): Promise<void> {
    const subId = requireInt(id);
    if (subId <= 0) {
      apiErrorT(res, 'Invalid subscription ID');
      return;
    }
    try {
      const notice = await this.subscriptions.adminInvalidateUserSubscription(subId);
      subscriptionChangeSuccess(res, notice);
    } catch (error) {
      apiSubscriptionError(res, error);
    }
  }

  /** `AdminDeleteUserSubscription`. */
  @Delete('admin/user_subscriptions/:id')
  async adminDeleteSubscription(@Param('id') id: string, @Res() res: Response): Promise<void> {
    const subId = requireInt(id);
    if (subId <= 0) {
      apiErrorT(res, 'Invalid subscription ID');
      return;
    }
    try {
      const notice = await this.subscriptions.adminDeleteUserSubscription(subId);
      subscriptionChangeSuccess(res, notice);
    } catch (error) {
      apiSubscriptionError(res, error);
    }
  }

  /** `recordSubscriptionResetUserLogs` — one manage log row per affected user. */
  private async recordResetUserLogs(result: SubscriptionResetResult): Promise<void> {
    if (result.reset_count === 0) return;
    const content = auditContentEN('subscription.user_quota_reset', { plan_id: result.plan_id, plan_title: result.plan_title });
    for (const userId of result.affected_user_ids) {
      await this.subscriptions.recordUserLog(userId, LOG_TYPE_MANAGE, content);
    }
  }
}
