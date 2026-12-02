/**
 * Port of `controller/topup_waffo.go` and `model/topup.go`'s `RechargeWaffo`.
 *
 * The Go controller drives the `waffo-go` SDK. No Node SDK exists, so this
 * port speaks the gateway's HTTP protocol directly: order creation POSTs a
 * JSON body signed with the merchant RSA private key (`X-SIGNATURE`, base64
 * RSA-SHA256 over the raw body), and the webhook `X-SIGNATURE` header is
 * verified against the configured Waffo public certificate the same way. The
 * response envelope is `{ code, message, data }`, with the redirect URL under
 * `data.redirect_url` (falling back to `data.order_action`, as
 * `orderData.FetchRedirectURL()` does when the SDK's URL field is empty).
 */

import { createSign, createVerify } from 'node:crypto';

import { logText } from '../../common/log-text';
import { sysError, sysLog } from '../../common/sys-log';
import { marshal, unmarshal } from '../../common/json';
import { quotaPerUnit } from '../../common/constants';
import { walletQuotaFromDecimalStrict } from '../../common/quota-math';
import { newMessage } from '../../common/message';
import { getPaymentSetting, isPaymentComplianceConfirmed } from '../../setting/operation-setting/payment-setting';
import { getQuotaDisplayType, QuotaDisplayType } from '../../setting/operation-setting/general-setting';
import { protectedFetch } from '../outbound-http';
import {
  PAYMENT_METHOD_WAFFO,
  PAYMENT_PROVIDER_WAFFO,
  TOPUP_STATUS_PENDING,
  TOPUP_STATUS_SUCCESS,
  PaymentMessageError,
  PaymentMethodMismatchError,
  creditTopUpQuota,
  lockTopUpByTradeNo,
  recordTopupLog,
  type TopUpLogWriter,
  topUpRowFrom,
  type TopUpStore,
} from './epay';
import { formatQuota } from '../../logger/logger';

/** `setting/payment_waffo.go` package vars, from option rows. */
export interface WaffoSettings {
  enabled: boolean;
  apiKey: string;
  privateKey: string;
  publicCert: string;
  sandboxPublicCert: string;
  sandboxApiKey: string;
  sandboxPrivateKey: string;
  sandbox: boolean;
  merchantId: string;
  notifyUrl: string;
  returnUrl: string;
  currency: string;
  unitPrice: number;
  minTopUp: number;
  payMethodsRaw: string;
}

export async function loadWaffoSettings(executor: {
  option: {
    findMany(args: { where: { key: { in: string[] } }; select: { key: true; value: true } }): Promise<
      { key: string; value: string }[]
    >;
  };
}): Promise<WaffoSettings> {
  const rows = await executor.option.findMany({
    where: {
      key: {
        in: [
          'WaffoEnabled', 'WaffoApiKey', 'WaffoPrivateKey', 'WaffoPublicCert',
          'WaffoSandboxPublicCert', 'WaffoSandboxApiKey', 'WaffoSandboxPrivateKey',
          'WaffoSandbox', 'WaffoMerchantId', 'WaffoNotifyUrl', 'WaffoReturnUrl',
          'WaffoCurrency', 'WaffoUnitPrice', 'WaffoMinTopUp', 'WaffoPayMethods',
        ],
      },
    },
    select: { key: true, value: true },
  });
  const values = new Map(rows.map((row) => [row.key, row.value]));
  const str = (key: string): string => values.get(key) ?? '';
  const bool = (key: string): boolean => (values.get(key) ?? 'false') === 'true';
  const float = (key: string, fallback: number): number => {
    const parsed = Number(values.get(key));
    return values.has(key) && Number.isFinite(parsed) ? parsed : fallback;
  };
  const int = (key: string, fallback: number): number => Math.trunc(float(key, fallback));
  return {
    enabled: bool('WaffoEnabled'),
    apiKey: str('WaffoApiKey'),
    privateKey: str('WaffoPrivateKey'),
    publicCert: str('WaffoPublicCert'),
    sandboxPublicCert: str('WaffoSandboxPublicCert'),
    sandboxApiKey: str('WaffoSandboxApiKey'),
    sandboxPrivateKey: str('WaffoSandboxPrivateKey'),
    sandbox: bool('WaffoSandbox'),
    merchantId: str('WaffoMerchantId'),
    notifyUrl: str('WaffoNotifyUrl'),
    returnUrl: str('WaffoReturnUrl'),
    currency: str('WaffoCurrency'),
    unitPrice: float('WaffoUnitPrice', 1.0),
    minTopUp: int('WaffoMinTopUp', 1),
    payMethodsRaw: str('WaffoPayMethods'),
  };
}

// ---------------------------------------------------------------------------
// Availability (`controller/payment_webhook_availability.go`, Waffo half).
// ---------------------------------------------------------------------------

/** `isWaffoWebhookConfigured`: the active environment's credentials. */
export function isWaffoWebhookConfigured(settings: WaffoSettings): boolean {
  if (settings.sandbox) {
    return (
      settings.sandboxApiKey.trim() !== '' &&
      settings.sandboxPrivateKey.trim() !== '' &&
      settings.sandboxPublicCert.trim() !== ''
    );
  }
  return (
    settings.apiKey.trim() !== '' &&
    settings.privateKey.trim() !== '' &&
    settings.publicCert.trim() !== ''
  );
}

export async function isWaffoTopUpEnabled(executor: Parameters<typeof loadWaffoSettings>[0]): Promise<boolean> {
  if (!isPaymentComplianceConfirmed()) return false;
  const settings = await loadWaffoSettings(executor);
  if (!settings.enabled) return false;
  return isWaffoWebhookConfigured(settings);
}

export async function isWaffoWebhookEnabled(executor: Parameters<typeof loadWaffoSettings>[0]): Promise<boolean> {
  return isWaffoTopUpEnabled(executor);
}

// ---------------------------------------------------------------------------
// Pay methods (`setting.GetWaffoPayMethods`).
// ---------------------------------------------------------------------------

/** `constant.WaffoPayMethod`. */
export interface WaffoPayMethod {
  name: string;
  icon: string;
  payMethodType: string;
  payMethodName: string;
}

/** `constant.DefaultWaffoPayMethods`. */
export const DEFAULT_WAFFO_PAY_METHODS: WaffoPayMethod[] = [
  { name: 'Card', icon: '/pay-card.png', payMethodType: 'CREDITCARD,DEBITCARD', payMethodName: '' },
  { name: 'Apple Pay', icon: '/pay-apple.png', payMethodType: 'APPLEPAY', payMethodName: 'APPLEPAY' },
  { name: 'Google Pay', icon: '/pay-google.png', payMethodType: 'GOOGLEPAY', payMethodName: 'GOOGLEPAY' },
];

/** `setting.GetWaffoPayMethods`: parse the option JSON, defaulting when broken. */
export function getWaffoPayMethods(settings: WaffoSettings): WaffoPayMethod[] {
  const raw = settings.payMethodsRaw.trim();
  if (raw === '') return [...DEFAULT_WAFFO_PAY_METHODS];
  try {
    const parsed: unknown = unmarshal(raw);
    if (!Array.isArray(parsed)) return [...DEFAULT_WAFFO_PAY_METHODS];
    const methods: WaffoPayMethod[] = [];
    for (const item of parsed) {
      if (typeof item !== 'object' || item === null || Array.isArray(item)) return [...DEFAULT_WAFFO_PAY_METHODS];
      const entry = item as Record<string, unknown>;
      methods.push({
        name: typeof entry['name'] === 'string' ? entry['name'] : '',
        icon: typeof entry['icon'] === 'string' ? entry['icon'] : '',
        payMethodType: typeof entry['payMethodType'] === 'string' ? entry['payMethodType'] : '',
        payMethodName: typeof entry['payMethodName'] === 'string' ? entry['payMethodName'] : '',
      });
    }
    return methods;
  } catch {
    return [...DEFAULT_WAFFO_PAY_METHODS];
  }
}

// ---------------------------------------------------------------------------
// Amount math (`controller/topup_waffo.go`).
// ---------------------------------------------------------------------------

/** `getWaffoPayMoney`. */
export function getWaffoPayMoney(amount: number, topupGroupRatio: number, settings: WaffoSettings): number {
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

/** `zeroDecimalCurrencies`. */
const ZERO_DECIMAL_CURRENCIES = new Set(['IDR', 'JPY', 'KRW', 'VND']);

/** `formatWaffoAmount`. */
export function formatWaffoAmount(amount: number, currency: string): string {
  if (ZERO_DECIMAL_CURRENCIES.has(currency)) return amount.toFixed(0);
  return amount.toFixed(2);
}

/** `getWaffoUserEmail`. */
export function getWaffoUserEmail(userId: number): string {
  return `${userId}@examples.com`;
}

/** `buildWaffoTopUpGoodsInfo`. */
export function buildWaffoTopUpGoodsInfo(amount: number, systemName: string): { goodsName: string; appName: string } {
  let appName = systemName.trim();
  if (appName === '') appName = 'New API';
  return { goodsName: `Recharge ${amount} credits`, appName };
}

// ---------------------------------------------------------------------------
// Order creation (`getWaffoSDK` + `sdk.Order().Create`).
// ---------------------------------------------------------------------------

const WAFFO_PRODUCTION_API_BASE = 'https://api.waffo.com';
const WAFFO_SANDBOX_API_BASE = 'https://sandbox.waffo.com';

function waffoApiBase(settings: WaffoSettings): string {
  return settings.sandbox ? WAFFO_SANDBOX_API_BASE : WAFFO_PRODUCTION_API_BASE;
}

/** The credentials `getWaffoSDK` resolves for the active environment. */
export function resolveWaffoCredentials(settings: WaffoSettings): { apiKey: string; privateKey: string; publicCert: string } {
  if (settings.sandbox) {
    return { apiKey: settings.sandboxApiKey, privateKey: settings.sandboxPrivateKey, publicCert: settings.sandboxPublicCert };
  }
  return { apiKey: settings.apiKey, privateKey: settings.privateKey, publicCert: settings.publicCert };
}

function rsaSign(privateKey: string, payload: Buffer): string {
  const signer = createSign('RSA-SHA256');
  signer.update(payload);
  return signer.sign(privateKey, 'base64');
}

function rsaVerify(publicCert: string, payload: Buffer, signature: string): boolean {
  if (publicCert.trim() === '' || signature === '') return false;
  const verifier = createVerify('RSA-SHA256');
  verifier.update(payload);
  try {
    return verifier.verify(publicCert, signature, 'base64');
  } catch {
    return false;
  }
}

export interface WaffoCreateOrderParams {
  paymentRequestId: string;
  merchantOrderId: string;
  orderAmount: string;
  orderCurrency: string;
  orderDescription: string;
  notifyUrl: string;
  merchantId: string;
  userId: string;
  userEmail: string;
  payMethodType: string;
  payMethodName: string;
  goodsName: string;
  appName: string;
  successRedirectUrl: string;
  failedRedirectUrl: string;
}

export interface WaffoOrderCreateResponse {
  success: boolean;
  code: string;
  message: string;
  redirectUrl: string;
}

/**
 * `sdk.Order().Create`: POST the order envelope signed with the merchant
 * private key. `orderRequestedAt` carries Go's millisecond UTC format.
 */
export async function createWaffoOrder(
  params: WaffoCreateOrderParams,
  settings: WaffoSettings,
): Promise<WaffoOrderCreateResponse> {
  const credentials = resolveWaffoCredentials(settings);
  const body = marshal({
    paymentRequestId: params.paymentRequestId,
    merchantOrderId: params.merchantOrderId,
    orderAmount: params.orderAmount,
    orderCurrency: params.orderCurrency,
    orderDescription: params.orderDescription,
    orderRequestedAt: new Date().toISOString(),
    notifyUrl: params.notifyUrl,
    merchantInfo: { merchantId: params.merchantId },
    userInfo: { userId: params.userId, userEmail: params.userEmail, userTerminal: 'WEB' },
    paymentInfo: {
      productName: 'ONE_TIME_PAYMENT',
      payMethodType: params.payMethodType,
      payMethodName: params.payMethodName,
    },
    goodsInfo: { goodsName: params.goodsName, appName: params.appName },
    successRedirectUrl: params.successRedirectUrl,
    failedRedirectUrl: params.failedRedirectUrl,
  });
  const payload = Buffer.from(body, 'utf8');
  const response = await protectedFetch({
    method: 'POST',
    url: `${waffoApiBase(settings)}/v1/order/create`,
    headers: {
      'Content-Type': 'application/json',
      'X-API-KEY': credentials.apiKey,
      'X-MERCHANT-ID': settings.merchantId,
      'X-SIGNATURE': rsaSign(credentials.privateKey, payload),
    },
    body: payload,
    timeoutMs: 30_000,
  });
  let code = '';
  let message = '';
  let redirectUrl = '';
  try {
    const parsed: unknown = unmarshal(response.body.toString('utf8'));
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const root = parsed as Record<string, unknown>;
      code = typeof root['code'] === 'string' ? root['code'] : String(root['code'] ?? '');
      message = typeof root['message'] === 'string' ? root['message'] : '';
      const data = root['data'];
      if (data !== null && typeof data === 'object' && !Array.isArray(data)) {
        const redirect = (data as Record<string, unknown>)['redirect_url'];
        const action = (data as Record<string, unknown>)['orderAction'];
        if (typeof redirect === 'string') redirectUrl = redirect;
        else if (typeof action === 'string') redirectUrl = action;
        else if (typeof (data as Record<string, unknown>)['order_action'] === 'string') {
          redirectUrl = String((data as Record<string, unknown>)['order_action']);
        }
      }
    }
  } catch {
    // A non-JSON body fails the status check below.
  }
  const success = Math.floor(response.status / 100) === 2 && (code === 'SUCCESS' || code === '0' || code === '000000');
  return { success, code, message, redirectUrl };
}

// ---------------------------------------------------------------------------
// Webhook (`sdk.Webhook()`).
// ---------------------------------------------------------------------------

/** `core.WebhookEvent`'s envelope with the payment result the handler reads. */
export interface WaffoWebhookEvent {
  eventType: string;
  merchantOrderId: string;
  orderStatus: string;
  raw: unknown;
}

export function parseWaffoWebhookEvent(rawBody: Buffer): WaffoWebhookEvent {
  const parsed: unknown = unmarshal(rawBody.toString('utf8'));
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('invalid payload');
  }
  const root = parsed as Record<string, unknown>;
  const result = (typeof root['result'] === 'object' && root['result'] !== null ? root['result'] : {}) as Record<string, unknown>;
  const text = (value: unknown): string => (typeof value === 'string' ? value : '');
  return {
    eventType: text(root['eventType']),
    merchantOrderId: text(result['merchantOrderId']),
    orderStatus: text(result['orderStatus']),
    raw: parsed,
  };
}

/** `wh.VerifySignature`: the gateway signs the raw body with its key pair. */
export function verifyWaffoWebhookSignature(rawBody: Buffer, signature: string, settings: WaffoSettings): boolean {
  const credentials = resolveWaffoCredentials(settings);
  return rsaVerify(credentials.publicCert, rawBody, signature);
}

/**
 * `wh.BuildSuccessResponse` / `BuildFailedResponse`: the JSON body and the
 * `X-SIGNATURE` value the webhook handler echoes back.
 */
export function buildWaffoWebhookResponse(success: boolean, message: string, settings: WaffoSettings): { body: string; signature: string } {
  const body = marshal(success ? { code: 'SUCCESS', message: '' } : { code: 'FAILED', message });
  const credentials = resolveWaffoCredentials(settings);
  return { body, signature: rsaSign(credentials.privateKey, Buffer.from(body, 'utf8')) };
}

// ---------------------------------------------------------------------------
// Fulfilment (`model.RechargeWaffo`).
// ---------------------------------------------------------------------------

/** `model.RechargeWaffo`: an already-successful order returns without error. */
export async function rechargeWaffo(
  store: TopUpStore,
  tradeNo: string,
  callerIp: string,
  logWriter?: TopUpLogWriter,
): Promise<void> {
  if (tradeNo === '') throw new Error('payment order number not provided');
  let creditedUserId = 0;
  let quotaToAdd = 0;
  let paymentMethod = '';
  let money = 0;
  try {
    const settled = await store.db.$transaction(async (tx) => {
      await lockTopUpByTradeNo(tx, store, tradeNo);
      const row = await tx.topUp.findFirst({ where: { trade_no: tradeNo } });
      if (row === null) throw new Error('top-up order not found');
      if (row.payment_provider !== PAYMENT_PROVIDER_WAFFO) throw new PaymentMethodMismatchError();
      if (row.status === TOPUP_STATUS_SUCCESS) return null;
      if (row.status !== TOPUP_STATUS_PENDING) throw new Error('invalid top-up order status');
      let credited = 0;
      try {
        credited = walletQuotaFromDecimalStrict(Number(row.amount) * quotaPerUnit.value);
      } catch {
        throw new PaymentMessageError('Invalid top-up quota');
      }
      if (credited <= 0) throw new PaymentMessageError('Invalid top-up quota');
      await tx.topUp.update({
        where: { id: row.id },
        data: {
          complete_time: BigInt(Math.floor(Date.now() / 1000)),
          status: TOPUP_STATUS_SUCCESS,
        },
      });
      const creditError = await creditTopUpQuota(tx, Number(row.user_id), credited);
      if (creditError !== null) throw new PaymentMessageError(creditError.key, creditError.params);
      return { row: topUpRowFrom(row), quota: credited };
    });
    if (settled === null) return;
    creditedUserId = settled.row.userId;
    quotaToAdd = settled.quota;
    paymentMethod = settled.row.paymentMethod;
    money = settled.row.money;
  } catch (error) {
    sysError(logText('waffo topup failed: %s', error instanceof Error ? error.message : String(error)));
    throw new Error('top-up failed');
  }
  if (creditedUserId > 0) {
    sysLog(logText('Waffo top-up succeeded trade_no=%s user_id=%d quota_to_add=%d', tradeNo, creditedUserId, quotaToAdd));
    await recordTopupLog(
      store.db,
      creditedUserId,
      newMessage('{{provider}} top-up succeeded, amount added: {{quota}}, payment amount: {{amount}}', {
        provider: 'Waffo',
        quota: formatQuota(quotaToAdd),
        amount: money.toFixed(2),
      }),
      callerIp,
      paymentMethod,
      PAYMENT_METHOD_WAFFO,
      logWriter,
    );
  }
}
