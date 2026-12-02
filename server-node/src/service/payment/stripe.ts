/**
 * Port of `controller/topup_stripe.go`, plus the order-status transitions of
 * `model/topup.go` (`UpdatePendingTopUpStatus`) and the subscription-order
 * completion probe of `model/subscription.go` that the Stripe, Creem and Waffo
 * Pancake webhooks share.
 *
 * The Stripe REST API is called directly through the outbound HTTP helper —
 * there is no SDK dependency. The webhook signature is verified by hand with
 * node:crypto: HMAC-SHA256 over `${t}.${rawBody}`, every `v1` entry compared
 * with `timingSafeEqual`, and the timestamp rejected when missing or stale.
 */

import { createHmac, timingSafeEqual } from 'node:crypto';

import { logText } from '../../common/log-text';
import { sysError } from '../../common/sys-log';
import { marshal, unmarshal } from '../../common/json';
import { quotaPerUnit } from '../../common/constants';
import { walletQuotaFromDecimalStrict } from '../../common/quota-math';
import { getPaymentSetting, isPaymentComplianceConfirmed } from '../../setting/operation-setting/payment-setting';
import { getQuotaDisplayType, QuotaDisplayType } from '../../setting/operation-setting/general-setting';
import { protectedFetch } from '../outbound-http';
import {
  PAYMENT_PROVIDER_STRIPE,
  PAYMENT_METHOD_STRIPE,
  TOPUP_STATUS_EXPIRED,
  TOPUP_STATUS_PENDING,
  TOPUP_STATUS_SUCCESS,
  PaymentMessageError,
  PaymentMethodMismatchError,
  SubscriptionOrderNotFoundError,
  TopUpStatusInvalidError,
  creditTopUpQuota,
  lockSubscriptionOrderByTradeNo,
  lockTopUpByTradeNo,
  recordTopupLog,
  type TopUpLogWriter,
  updatePendingTopUpStatus,
  type TopUpRow,
  type TopUpStore,
  topUpRowFrom,
} from './epay';
import type { Message } from '../../common/message';
import { newMessage } from '../../common/message';
import { formatQuota } from '../../logger/logger';

/** The `setting` package vars of `setting/payment_stripe.go`, from option rows. */
export interface StripeSettings {
  apiSecret: string;
  webhookSecret: string;
  priceId: string;
  unitPrice: number;
  minTopUp: number;
  promotionCodesEnabled: boolean;
}

export async function loadStripeSettings(executor: {
  option: {
    findMany(args: { where: { key: { in: string[] } }; select: { key: true; value: true } }): Promise<
      { key: string; value: string }[]
    >;
  };
}): Promise<StripeSettings> {
  const rows = await executor.option.findMany({
    where: { key: { in: ['StripeApiSecret', 'StripeWebhookSecret', 'StripePriceId', 'StripeUnitPrice', 'StripeMinTopUp', 'StripePromotionCodesEnabled'] } },
    select: { key: true, value: true },
  });
  const values = new Map(rows.map((row) => [row.key, row.value]));
  const number = (key: string, fallback: number): number => {
    const value = values.get(key);
    if (value === undefined || value.trim() === '') return fallback;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : fallback;
  };
  return {
    apiSecret: values.get('StripeApiSecret') ?? '',
    webhookSecret: values.get('StripeWebhookSecret') ?? '',
    priceId: values.get('StripePriceId') ?? '',
    unitPrice: number('StripeUnitPrice', 8.0),
    minTopUp: Math.trunc(number('StripeMinTopUp', 1)),
    promotionCodesEnabled: (values.get('StripePromotionCodesEnabled') ?? 'false') === 'true',
  };
}

// ---------------------------------------------------------------------------
// Availability (`controller/payment_webhook_availability.go`, Stripe half).
// ---------------------------------------------------------------------------

/** `isStripeTopUpEnabled`. */
export async function isStripeTopUpEnabled(executor: {
  option: { findMany: Parameters<typeof loadStripeSettings>[0]['option']['findMany'] };
}): Promise<boolean> {
  if (!isPaymentComplianceConfirmed()) return false;
  const settings = await loadStripeSettings(executor);
  return (
    settings.apiSecret.trim() !== '' &&
    settings.webhookSecret.trim() !== '' &&
    settings.priceId.trim() !== ''
  );
}

export async function isStripeWebhookConfigured(executor: Parameters<typeof loadStripeSettings>[0]): Promise<boolean> {
  const settings = await loadStripeSettings(executor);
  return settings.webhookSecret.trim() !== '';
}

export async function isStripeWebhookEnabled(executor: Parameters<typeof loadStripeSettings>[0]): Promise<boolean> {
  return isStripeTopUpEnabled(executor);
}

// ---------------------------------------------------------------------------
// Money math (`controller/topup_stripe.go`).
// ---------------------------------------------------------------------------

/** `getStripeMinTopup`. */
export function getStripeMinTopup(settings: StripeSettings): number {
  let minTopup = settings.minTopUp;
  if (getQuotaDisplayType() === QuotaDisplayType.TOKENS) {
    minTopup = minTopup * Math.trunc(quotaPerUnit.value);
  }
  return minTopup;
}

/** `getStripeCreditedQuota`: amount × group ratio × quota per unit. */
export function getStripeCreditedQuota(amount: number, topupGroupRatio: number): number {
  let ratio = topupGroupRatio;
  if (ratio === 0) ratio = 1;
  return amount * ratio * quotaPerUnit.value;
}

/** `getStripePayMoney`. */
export function getStripePayMoney(amount: number, topupGroupRatio: number, settings: StripeSettings): number {
  const originalAmount = amount;
  let displayAmount = amount;
  if (getQuotaDisplayType() === QuotaDisplayType.TOKENS) {
    displayAmount = amount / quotaPerUnit.value;
  }
  let ratio = topupGroupRatio;
  if (ratio === 0) ratio = 1;
  let discount = 1.0;
  const ds = getPaymentSetting().amountDiscount[String(originalAmount)];
  if (ds !== undefined && ds > 0) discount = ds;
  return displayAmount * settings.unitPrice * ratio * discount;
}

/** `GetChargedAmount`. */
export function getChargedAmount(count: number, topupGroupRatio: number): number {
  let ratio = topupGroupRatio;
  if (ratio === 0) ratio = 1;
  return count * ratio;
}

/** `common.ValidateRedirectURL` against `TRUSTED_REDIRECT_DOMAINS`. */
export function validateRedirectURL(rawURL: string): Error | null {
  let parsed: URL;
  try {
    parsed = new URL(rawURL);
  } catch {
    return new Error(`invalid URL format: ${rawURL}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return new Error('invalid URL scheme: only http and https are allowed');
  }
  const domain = parsed.hostname.toLowerCase();
  const trusted = (process.env['TRUSTED_REDIRECT_DOMAINS'] ?? '')
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry !== '');
  for (const trustedDomain of trusted) {
    if (domain === trustedDomain || domain.endsWith('.' + trustedDomain)) return null;
  }
  return new Error(`domain ${domain} is not in the trusted domains list`);
}

// ---------------------------------------------------------------------------
// Signature verification.
// ---------------------------------------------------------------------------

/** The tolerance `stripe-go`'s ConstructEvent enforces. */
const STRIPE_SIGNATURE_TOLERANCE_SECONDS = 300;

export class StripeSignatureError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StripeSignatureError';
  }
}

/**
 * `webhook.ConstructEventWithOptions`'s check, by hand: the header carries
 * `t=<unix>` and `v1=<hex>` entries; the MAC covers `${t}.${payload}` with the
 * webhook secret; a stale timestamp is rejected before any comparison.
 */
export function verifyStripeSignature(rawBody: Buffer, header: string, secret: string): void {
  if (secret === '') throw new StripeSignatureError('no webhook signature provided');
  if (header === '') throw new StripeSignatureError('no webhook signature provided');
  const parts = header.split(',');
  let timestamp: string | null = null;
  const signatures: string[] = [];
  for (const part of parts) {
    const equals = part.indexOf('=');
    if (equals < 0) continue;
    const name = part.slice(0, equals).trim();
    const value = part.slice(equals + 1).trim();
    if (name === 't') timestamp = value;
    else if (name === 'v1' && value !== '') signatures.push(value);
  }
  if (timestamp === null || !/^\d+$/.test(timestamp)) {
    throw new StripeSignatureError('no signature timestamp found');
  }
  const age = Math.floor(Date.now() / 1000) - Number(timestamp);
  if (age > STRIPE_SIGNATURE_TOLERANCE_SECONDS) {
    throw new StripeSignatureError(`signature timestamp is older than ${STRIPE_SIGNATURE_TOLERANCE_SECONDS} seconds`);
  }
  if (age < -STRIPE_SIGNATURE_TOLERANCE_SECONDS) {
    throw new StripeSignatureError('signature timestamp is in the future');
  }
  if (signatures.length === 0) throw new StripeSignatureError('no v1 signature found');
  const expected = createHmac('sha256', secret).update(`${timestamp}.${rawBody.toString('utf8')}`).digest('hex');
  const expectedBytes = Buffer.from(expected, 'utf8');
  for (const signature of signatures) {
    const received = Buffer.from(signature, 'utf8');
    if (received.length === expectedBytes.length && timingSafeEqual(received, expectedBytes)) return;
  }
  throw new StripeSignatureError('no matching signature found');
}

// ---------------------------------------------------------------------------
// Event parsing (`stripe.Event.GetObjectValue`).
// ---------------------------------------------------------------------------

export interface StripeEvent {
  id: string;
  type: string;
  object: Record<string, unknown>;
}

/** Read one field of `data.object`, the Go `GetObjectValue` accessor. */
export function stripeEventObjectValue(event: StripeEvent, key: string): string {
  const value = event.object[key];
  return typeof value === 'string' ? value : '';
}

export function parseStripeEvent(rawBody: Buffer): StripeEvent {
  const parsed: unknown = unmarshal(rawBody.toString('utf8'));
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('invalid webhook payload');
  }
  const root = parsed as Record<string, unknown>;
  const data = root['data'];
  let object: Record<string, unknown> = {};
  if (typeof data === 'object' && data !== null && !Array.isArray(data)) {
    const inner = (data as Record<string, unknown>)['object'];
    if (typeof inner === 'object' && inner !== null && !Array.isArray(inner)) {
      object = inner as Record<string, unknown>;
    }
  }
  return {
    id: typeof root['id'] === 'string' ? root['id'] : '',
    type: typeof root['type'] === 'string' ? root['type'] : '',
    object,
  };
}

// ---------------------------------------------------------------------------
// Checkout session creation (`genStripeLink`).
// ---------------------------------------------------------------------------

/**
 * `genStripeLink`: create a Checkout Session on `api.stripe.com` with the same
 * form parameters the SDK sent. Returns the hosted checkout URL.
 */
export async function genStripeLink(
  referenceId: string,
  customerId: string,
  email: string,
  amount: number,
  successURL: string,
  cancelURL: string,
  settings: StripeSettings,
): Promise<string> {
  if (!settings.apiSecret.startsWith('sk_') && !settings.apiSecret.startsWith('rk_')) {
    throw new Error('invalid Stripe API key');
  }
  const form = new URLSearchParams();
  form.set('client_reference_id', referenceId);
  form.set('success_url', successURL);
  form.set('cancel_url', cancelURL);
  form.set('line_items[0][price]', settings.priceId);
  form.set('line_items[0][quantity]', String(amount));
  form.set('mode', 'payment');
  form.set('allow_promotion_codes', String(settings.promotionCodesEnabled));
  if (customerId === '') {
    if (email !== '') form.set('customer_email', email);
    form.set('customer_creation', 'always');
  } else {
    form.set('customer', customerId);
  }
  const response = await protectedFetch({
    method: 'POST',
    url: 'https://api.stripe.com/v1/checkout/sessions',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Authorization: `Bearer ${settings.apiSecret}`,
    },
    body: Buffer.from(form.toString(), 'utf8'),
    timeoutMs: 30_000,
  });
  if (Math.floor(response.status / 100) !== 2) {
    throw new Error(`Stripe API http status ${response.status}`);
  }
  const parsed: unknown = unmarshal(response.body.toString('utf8'));
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('failed to parse response');
  }
  const url = (parsed as Record<string, unknown>)['url'];
  if (typeof url !== 'string' || url === '') {
    throw new Error('Stripe API resp no checkout url');
  }
  return url;
}

// ---------------------------------------------------------------------------
// Order status transitions (`model/topup.go` / `model/subscription.go`).
// ---------------------------------------------------------------------------

/**
 * `model.UpdatePendingTopUpStatus`, `model.CompleteSubscriptionOrder` and
 * `model.ExpireSubscriptionOrder` all take the row lock before they read the
 * order (`lockForUpdate(tx)` in `model/topup.go:146`, `model/subscription.go:581`,
 * `:700`), which is what makes a replayed webhook credit or expire once. The
 * locked implementations live in `src/model/topup.ts` and are re-exported here
 * so callers of this module reach them through one door.
 */
export { updatePendingTopUpStatus, lockTopUpByTradeNo, lockSubscriptionOrderByTradeNo };

/**
 * `model.CompleteSubscriptionOrder`'s order-row transition. The plan
 * entitlement side (user subscription creation) belongs to the subscription
 * module; when a row is found its payment state is still advanced so a
 * webhook replay stays idempotent and the order does not stay pending.
 */
export async function completeSubscriptionOrder(
  store: TopUpStore,
  tradeNo: string,
  providerPayload: string,
  expectedPaymentProvider: string,
): Promise<void> {
  if (tradeNo === '') throw new Error('tradeNo is empty');
  await store.db.$transaction(async (tx) => {
    await lockSubscriptionOrderByTradeNo(tx, store, tradeNo);
    const order = await tx.subscriptionOrder.findFirst({ where: { trade_no: tradeNo } });
    if (order === null) throw new SubscriptionOrderNotFoundError();
    if (expectedPaymentProvider !== '' && order.payment_provider !== expectedPaymentProvider) {
      throw new PaymentMethodMismatchError();
    }
    if (order.status === TOPUP_STATUS_SUCCESS) return;
    if (order.status !== TOPUP_STATUS_PENDING) {
      throw new TopUpStatusInvalidError();
    }
    await tx.subscriptionOrder.update({
      where: { id: order.id },
      data: {
        status: TOPUP_STATUS_SUCCESS,
        complete_time: BigInt(Math.floor(Date.now() / 1000)),
        provider_payload: providerPayload,
      },
    });
  });
}

/** `model.ExpireSubscriptionOrder`. */
export async function expireSubscriptionOrder(store: TopUpStore, tradeNo: string, expectedPaymentProvider: string): Promise<void> {
  if (tradeNo === '') throw new Error('tradeNo is empty');
  await store.db.$transaction(async (tx) => {
    await lockSubscriptionOrderByTradeNo(tx, store, tradeNo);
    const order = await tx.subscriptionOrder.findFirst({ where: { trade_no: tradeNo } });
    if (order === null) throw new SubscriptionOrderNotFoundError();
    if (expectedPaymentProvider !== '' && order.payment_provider !== expectedPaymentProvider) {
      throw new PaymentMethodMismatchError();
    }
    if (order.status !== TOPUP_STATUS_PENDING) return;
    await tx.subscriptionOrder.update({
      where: { id: order.id },
      data: { status: TOPUP_STATUS_EXPIRED, complete_time: BigInt(Math.floor(Date.now() / 1000)) },
    });
  });
}

// ---------------------------------------------------------------------------
// Fulfilment (`model.Recharge` + `controller/topup_stripe.go` handlers).
// ---------------------------------------------------------------------------

/**
 * `model.Recharge`: complete a Stripe top-up — the order row transitions to
 * success and the wallet gains `money × quota_per_unit` with the wallet
 * ceiling enforced atomically; the customer id lands on the user row.
 */
export async function rechargeStripe(
  store: TopUpStore,
  referenceId: string,
  customerId: string,
  callerIp: string,
  logWriter?: TopUpLogWriter,
): Promise<void> {
  if (referenceId === '') throw new Error('payment order number not provided');
  let quota = 0;
  let topUp: TopUpRow | null = null;
  try {
    const settled = await store.db.$transaction(async (tx) => {
      await lockTopUpByTradeNo(tx, store, referenceId);
      const row = await tx.topUp.findFirst({ where: { trade_no: referenceId } });
      if (row === null) throw new Error('top-up order not found');
      if (row.payment_provider !== PAYMENT_PROVIDER_STRIPE) throw new PaymentMethodMismatchError();
      if (row.status !== TOPUP_STATUS_PENDING) throw new Error('invalid top-up order status');
      await tx.topUp.update({
        where: { id: row.id },
        data: {
          complete_time: BigInt(Math.floor(Date.now() / 1000)),
          status: TOPUP_STATUS_SUCCESS,
        },
      });
      let credited = 0;
      try {
        credited = walletQuotaFromDecimalStrict(row.money * quotaPerUnit.value);
      } catch {
        throw new PaymentMessageError('Invalid top-up quota');
      }
      if (credited <= 0) throw new PaymentMessageError('Invalid top-up quota');
      const creditError = await creditTopUpQuota(tx, Number(row.user_id), credited, {
        stripe_customer: customerId,
      });
      if (creditError !== null) throw new PaymentMessageError(creditError.key, creditError.params);
      return { row: topUpRowFrom(row), quota: credited };
    });
    quota = settled.quota;
    topUp = settled.row;
  } catch (error) {
    sysError(logText('topup failed: %s', error instanceof Error ? error.message : String(error)));
    throw new Error('top-up failed');
  }
  if (topUp !== null) {
    await recordTopupLog(
      store.db,
      topUp.userId,
      newMessage('Online top-up succeeded, amount added: {{quota}}, payment amount: {{amount}}', {
        quota: formatQuota(quota),
        amount: String(topUp.amount),
      }),
      callerIp,
      topUp.paymentMethod,
      PAYMENT_METHOD_STRIPE,
      logWriter,
    );
  }
}

/**
 * `controller.fulfillOrder`: try the subscription order first, then the
 * top-up. The subscription payload carries customer, amount_total, the
 * upper-cased currency and the event type, as Go passes
 * `common.GetJsonString(payload)`.
 */
export async function fulfillStripeOrder(
  store: TopUpStore,
  referenceId: string,
  customerId: string,
  amountTotal: string,
  currency: string,
  eventType: string,
  callerIp: string,
  logWriter?: TopUpLogWriter,
): Promise<void> {
  if (referenceId === '') return;
  try {
    await completeSubscriptionOrder(
      store,
      referenceId,
      marshal({
        customer: customerId,
        amount_total: amountTotal,
        currency: currency.toUpperCase(),
        event_type: eventType,
      }),
      PAYMENT_PROVIDER_STRIPE,
    );
    return;
  } catch (error) {
    if (!(error instanceof SubscriptionOrderNotFoundError)) return;
  }
  await rechargeStripe(store, referenceId, customerId, callerIp, logWriter);
}
