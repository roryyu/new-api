/**
 * Port of `controller/topup_waffo_pancake.go`'s helpers, `service/waffo_pancake.go`
 * and `model/topup.go`'s `RechargeWaffoPancake`.
 *
 * The Go code drives `github.com/waffo-com/waffo-pancake-sdk-go`, which speaks a
 * signed-JSON REST protocol. No Node SDK exists, so the client below implements
 * the SDK's wire format directly:
 *
 * - Every merchant call is a POST with `X-Merchant-Id`, `X-Timestamp` (unix
 *   seconds) and `X-Signature`, the latter a base64 RSA-SHA256 (PKCS#1 v1.5)
 *   signature over `POST\n{path}\n{timestamp}\n{base64(sha256(body))}`.
 * - Responses are envelopes `{ data, errors, warnings }`; `errors[]` fails the
 *   call, otherwise `data` is the result.
 * - Webhooks carry `X-Waffo-Signature: t=<unix ms>,v1=<base64 sig>`; the
 *   signature is RSA-SHA256 over `t + "." + payload`, verified with the
 *   platform's built-in public keys (prod tried first, then test, mirroring the
 *   SDK's auto-detect), rejecting timestamps older than 45 minutes or more than
 *   one minute ahead.
 */

import { createHash, createSign, createVerify } from 'node:crypto';

import type { Prisma, PrismaClient } from '../../../generated/sqlite';

import { logText } from '../../common/log-text';
import { sysError, sysLog } from '../../common/sys-log';
import { marshal, unmarshal } from '../../common/json';
import { quotaPerUnit } from '../../common/constants';
import { walletQuotaFromDecimalStrict } from '../../common/quota-math';
import { newMessage, type Message } from '../../common/message';
import {
  getPaymentSetting,
  isPaymentComplianceConfirmed,
} from '../../setting/operation-setting/payment-setting';
import { getQuotaDisplayType, QuotaDisplayType } from '../../setting/operation-setting/general-setting';
import { protectedFetch } from '../outbound-http';
import { formatQuota } from '../../logger/logger';
import {
  PAYMENT_PROVIDER_WAFFO_PANCAKE,
  TOPUP_STATUS_PENDING,
  TOPUP_STATUS_SUCCESS,
  PaymentMessageError,
  PaymentMethodMismatchError,
  creditTopUpQuota,
  lockTopUpByTradeNo,
  recordTopupLogPlain,
  type TopUpLogWriter,
  type TopUpStore,
} from './epay';

const PANCAKE_API_BASE = 'https://api.waffo.ai';

/** `setting/payment_waffo_pancake.go` package vars, from option rows. */
export interface WaffoPancakeSettings {
  merchantId: string;
  privateKey: string;
  returnUrl: string;
  unitPrice: number;
  minTopUp: number;
  storeId: string;
  productId: string;
}

export async function loadWaffoPancakeSettings(executor: {
  option: {
    findMany(args: { where: { key: { in: string[] } }; select: { key: true; value: true } }): Promise<
      { key: string; value: string }[]
    >;
  };
}): Promise<WaffoPancakeSettings> {
  const rows = await executor.option.findMany({
    where: {
      key: {
        in: [
          'WaffoPancakeMerchantID', 'WaffoPancakePrivateKey', 'WaffoPancakeReturnURL',
          'WaffoPancakeUnitPrice', 'WaffoPancakeMinTopUp', 'WaffoPancakeStoreID', 'WaffoPancakeProductID',
        ],
      },
    },
    select: { key: true, value: true },
  });
  const values = new Map(rows.map((row) => [row.key, row.value]));
  const str = (key: string): string => values.get(key) ?? '';
  const float = (key: string, fallback: number): number => {
    const parsed = Number(values.get(key));
    return values.has(key) && Number.isFinite(parsed) ? parsed : fallback;
  };
  const int = (key: string, fallback: number): number => Math.trunc(float(key, fallback));
  return {
    merchantId: str('WaffoPancakeMerchantID'),
    privateKey: str('WaffoPancakePrivateKey'),
    returnUrl: str('WaffoPancakeReturnURL'),
    unitPrice: float('WaffoPancakeUnitPrice', 1.0),
    minTopUp: int('WaffoPancakeMinTopUp', 1),
    storeId: str('WaffoPancakeStoreID'),
    productId: str('WaffoPancakeProductID'),
  };
}

// ---------------------------------------------------------------------------
// Availability (`controller/payment_webhook_availability.go`, Pancake half).
// ---------------------------------------------------------------------------

export function isWaffoPancakeWebhookConfigured(settings: WaffoPancakeSettings): boolean {
  return (
    settings.merchantId.trim() !== '' &&
    settings.privateKey.trim() !== '' &&
    settings.storeId.trim() !== ''
  );
}

export async function isWaffoPancakeTopUpEnabled(
  executor: Parameters<typeof loadWaffoPancakeSettings>[0],
): Promise<boolean> {
  if (!isPaymentComplianceConfirmed()) return false;
  const settings = await loadWaffoPancakeSettings(executor);
  if (!isWaffoPancakeWebhookConfigured(settings)) return false;
  return settings.productId.trim() !== '';
}

export async function isWaffoPancakeWebhookEnabled(
  executor: Parameters<typeof loadWaffoPancakeSettings>[0],
): Promise<boolean> {
  if (!isPaymentComplianceConfirmed()) return false;
  const settings = await loadWaffoPancakeSettings(executor);
  return isWaffoPancakeWebhookConfigured(settings);
}

// ---------------------------------------------------------------------------
// Amount math (`controller/topup_waffo_pancake.go`).
// ---------------------------------------------------------------------------

/** `getWaffoPancakePayMoney`. */
export function getWaffoPancakePayMoney(amount: number, topupGroupRatio: number, settings: WaffoPancakeSettings): number {
  let dAmount = amount;
  if (getQuotaDisplayType() === QuotaDisplayType.TOKENS) {
    dAmount = amount / quotaPerUnit.value;
  }
  let ratio = topupGroupRatio;
  if (ratio === 0) ratio = 1;
  let discount = 1.0;
  const ds = getWaffoPancakeDiscount(amount);
  if (ds > 0) discount = ds;
  return dAmount * settings.unitPrice * ratio * discount;
}

// `operation_setting.GetPaymentSetting().AmountDiscount[int(amount)]`.
function getWaffoPancakeDiscount(amount: number): number {
  const ds = getPaymentSetting().amountDiscount[String(Math.trunc(amount))];
  return ds !== undefined && ds > 0 ? ds : 0;
}

/** `normalizeWaffoPancakeTopUpAmount`. */
export function normalizeWaffoPancakeTopUpAmount(amount: number): number {
  if (getQuotaDisplayType() !== QuotaDisplayType.TOKENS) return amount;
  const normalized = Math.trunc(amount / quotaPerUnit.value);
  return normalized < 1 ? 1 : normalized;
}

/** `formatWaffoPancakeAmount` (`decimal.StringFixed(2)`). */
export function formatWaffoPancakeAmount(payMoney: number): string {
  return payMoney.toFixed(2);
}

/** `getWaffoPancakeBuyerEmail`. */
export function getWaffoPancakeBuyerEmail(user: { email?: string | null } | null): string {
  const email = user?.email ?? '';
  return email.trim();
}

// ---------------------------------------------------------------------------
// Signed client (`pancake.New` + the SDK's httpClient).
// ---------------------------------------------------------------------------

export interface WaffoPancakeCredentials {
  merchantId: string;
  privateKey: string;
}

function normalizePemKey(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.includes('-----BEGIN')) return trimmed.replace(/\\n/g, '\n');
  // Raw base64 without headers: wrap in a PKCS#8 PEM.
  return `-----BEGIN PRIVATE KEY-----\n${trimmed}\n-----END PRIVATE KEY-----`;
}

/**
 * `signing.SignRequest`: base64 RSA-SHA256 (PKCS#1 v1.5) over
 * `METHOD\nPATH\nTIMESTAMP\nbase64(sha256(body))`.
 */
function pancakeSignRequest(method: string, path: string, timestamp: string, body: Buffer, privateKeyPem: string): string {
  const bodyHash = createHash('sha256').update(body).digest('base64');
  const canonical = `${method}\n${path}\n${timestamp}\n${bodyHash}`;
  const canonicalHash = createHash('sha256').update(canonical).digest();
  const signer = createSign('RSA-SHA256');
  signer.update(canonicalHash);
  return signer.sign(privateKeyPem, 'base64');
}

interface PancakeEnvelope {
  data: unknown;
  errors: { message?: string }[];
  warnings: unknown[];
}

export class WaffoPancakeApiError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WaffoPancakeApiError';
  }
}

/**
 * The signed POST every merchant call goes through (`httpClient.post` +
 * `postAction`): fails on transport errors and on a non-empty `errors[]`
 * envelope, otherwise returns the parsed `data`.
 */
export async function pancakePost<T>(
  path: string,
  body: Record<string, unknown>,
  credentials: WaffoPancakeCredentials,
): Promise<T> {
  const payload = Buffer.from(marshal(body), 'utf8');
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = pancakeSignRequest('POST', path, timestamp, payload, normalizePemKey(credentials.privateKey));
  const response = await protectedFetch({
    method: 'POST',
    url: `${PANCAKE_API_BASE}${path}`,
    headers: {
      'Content-Type': 'application/json',
      'X-Merchant-Id': credentials.merchantId,
      'X-Timestamp': timestamp,
      'X-Signature': signature,
    },
    body: payload,
    timeoutMs: 30_000,
  });
  let envelope: PancakeEnvelope;
  try {
    envelope = unmarshal(response.body.toString('utf8')) as PancakeEnvelope;
  } catch {
    throw new WaffoPancakeApiError(`non-JSON response from ${path}`);
  }
  if (envelope === null || typeof envelope !== 'object' || Array.isArray(envelope)) {
    throw new WaffoPancakeApiError(`malformed response from ${path}`);
  }
  const errors = Array.isArray(envelope.errors) ? envelope.errors : [];
  if (errors.length > 0) {
    const first = errors[0] && typeof errors[0].message === 'string' ? errors[0].message : 'unknown error';
    throw new WaffoPancakeApiError(first);
  }
  return envelope.data as T;
}

// ---------------------------------------------------------------------------
// Checkout session (`Checkout.Authenticated.Create`).
// ---------------------------------------------------------------------------

export interface WaffoPancakePriceSnapshot {
  amount: string;
  taxCategory: string;
}

export interface WaffoPancakeCreateSessionParams {
  productId: string;
  buyerIdentity: string;
  priceSnapshot?: WaffoPancakePriceSnapshot | null;
  buyerEmail: string;
  expiresInSeconds?: number | null;
  orderMerchantExternalId: string;
}

export interface WaffoPancakeCheckoutSession {
  sessionId: string;
  checkoutUrl: string;
  expiresAt: string;
  token: string;
  tokenExpiresAt: string;
}

interface PancakeCheckoutSessionResult {
  sessionId: string;
  checkoutUrl: string;
  expiresAt: string;
}

interface PancakeSessionToken {
  token: string;
  expiresAt: string;
}

function optionalValue(value: string): string | undefined {
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

/**
 * `issueTokenAndSession`: the SDK mints the session token and creates the
 * checkout session in parallel and appends `#token=...` to the URL. The merged
 * result is identical whether the two calls run in parallel or sequence, so
 * this port issues them sequentially.
 */
export async function createWaffoPancakeCheckoutSession(
  params: WaffoPancakeCreateSessionParams,
  credentials: WaffoPancakeCredentials,
): Promise<WaffoPancakeCheckoutSession> {
  if (params.buyerIdentity.trim() === '') throw new Error('missing buyer identity');
  if (params.orderMerchantExternalId.trim() === '') throw new Error('missing order merchant external id');

  const token = await pancakePost<PancakeSessionToken>('/v1/actions/auth/issue-session-token', {
    productId: params.productId,
    buyerIdentity: params.buyerIdentity,
  }, credentials);

  const sessionBody: Record<string, unknown> = {
    productId: params.productId,
    currency: 'USD',
  };
  const buyerEmail = optionalValue(params.buyerEmail);
  if (buyerEmail !== undefined) sessionBody['buyerEmail'] = buyerEmail;
  if (params.expiresInSeconds !== undefined && params.expiresInSeconds !== null) {
    sessionBody['expiresInSeconds'] = params.expiresInSeconds;
  }
  const externalId = optionalValue(params.orderMerchantExternalId);
  if (externalId !== undefined) sessionBody['orderMerchantExternalId'] = externalId;
  if (params.priceSnapshot !== undefined && params.priceSnapshot !== null) {
    sessionBody['priceSnapshot'] = {
      amount: params.priceSnapshot.amount,
      taxCategory: params.priceSnapshot.taxCategory,
    };
  }
  const session = await pancakePost<PancakeCheckoutSessionResult>(
    '/v1/actions/checkout/create-session',
    sessionBody,
    credentials,
  );
  if (!session || session.checkoutUrl.trim() === '' || session.sessionId.trim() === '') {
    throw new Error('Waffo Pancake returned empty checkout session');
  }
  let checkoutUrl = session.checkoutUrl;
  if (token?.token && !checkoutUrl.includes('#')) {
    checkoutUrl = `${checkoutUrl}#token=${token.token}`;
  }
  return {
    sessionId: session.sessionId,
    checkoutUrl,
    expiresAt: session.expiresAt ?? '',
    token: token?.token ?? '',
    tokenExpiresAt: token?.expiresAt ?? '',
  };
}

/** `WaffoPancakeBuyerIdentityFromUserID`. */
export function waffoPancakeBuyerIdentityFromUserId(userId: number): string {
  return `new-api-user-${userId}`;
}

// ---------------------------------------------------------------------------
// Webhook verification (`VerifyWebhookTyped` with nil options).
// ---------------------------------------------------------------------------

/**
 * The SDK's built-in platform keys (`builtinTestPublicKey` /
 * `builtinProdPublicKey`), mirrored from the SDK source; `nil` verify options
 * resolve to them.
 */
const BUILTIN_TEST_PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAxnmRY6yMMA3lVqmAU6ZG
b1sjL/+r/z6E+ZjkXaDAKiqOhk9rpazni0bNsGXwmftTPk9jy2wn+j6JHODD/WH/
SCnSfvKkLIjy4Hk7BuCgB174C0ydan7J+KgXLkOwgCAxxB68t2tezldwo74ZpXgn
F49opzMvQ9prEwIAWOE+kV9iK6gx/AckSMtHIHpUesoPDkldpmFHlB2qpf1vsFTZ
5kD6DmGl+2GIVK01aChy2lk8pLv0yUMu18v44sLkO5M44TkGPJD9qG09wrvVG2wp
OTVCn1n5pP8P+HRLcgzbUB3OlZVfdFurn6EZwtyL4ZD9kdkQ4EZE/9inKcp3c1h4
xwIDAQAB
-----END PUBLIC KEY-----`;

const BUILTIN_PROD_PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAz+xApdTIb4ua+DgZKQ54
iBsD82ybyhGCLRETONW4Jgbb3A8DUM1LqBk6r/CmTOCHqLalTQHNigvP3R5zkDNX
iRJz6gA4MJ/+8K0+mnEE2RISQzN+Qu65TNd6svb+INm/kMaftY4uIXr6y6kchtTJ
dwnQhcKdAL2v7h7IFnkVelQsKxDdb2PqX8xX/qwd01iXvMcpCCaXovUwZsxH2QN5
ZKBTseJivbhUeyJCco4fdUyxOMHe2ybCVhyvim2uxAl1nkvL5L8RCWMCAV55LLo0
9OhmLahz/DYNu13YLVP6dvIT09ZFBYU6Owj1NxdinTynlJCFS9VYwBgmftosSE1U
dwIDAQAB
-----END PUBLIC KEY-----`;

const DEFAULT_WEBHOOK_TOLERANCE_MS = 45 * 60 * 1000;
const DEFAULT_WEBHOOK_FUTURE_TOLERANCE_MS = 60 * 1000;

/** `service.WaffoPancakeWebhookEvent` + the `WebhookEventData` fields used. */
export interface WaffoPancakeWebhookEvent {
  id: string;
  timestamp: string;
  eventType: string;
  eventId: string;
  storeId: string;
  mode: string;
  data: {
    orderId: string;
    orderMerchantExternalId: string;
    buyerEmail: string;
    currency: string;
    amount: string;
    taxAmount: string;
    productName: string;
    merchantProvidedBuyerIdentity: string;
  };
}

interface RawWaffoPancakeEvent {
  id?: unknown;
  timestamp?: unknown;
  eventType?: unknown;
  eventId?: unknown;
  storeId?: unknown;
  mode?: unknown;
  data?: unknown;
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function rsaVerifyWebhook(input: string, signatureB64: string, publicKeyPem: string): boolean {
  if (signatureB64 === '' || publicKeyPem === '') return false;
  const verifier = createVerify('RSA-SHA256');
  verifier.update(input);
  try {
    return verifier.verify(publicKeyPem, signatureB64, 'base64');
  } catch {
    return false;
  }
}

/** `parseSignatureHeader`: `t=...,v1=...`, comma-separated. */
function parsePancakeSignatureHeader(header: string): { t: string; v1: string } {
  let t = '';
  let v1 = '';
  for (const pair of header.split(',')) {
    const eq = pair.indexOf('=');
    if (eq < 0) continue;
    const key = pair.slice(0, eq).trim();
    const val = pair.slice(eq + 1).trim();
    if (key === 't') t = val;
    else if (key === 'v1') v1 = val;
  }
  if (t === '' || v1 === '') throw new Error('malformed X-Waffo-Signature header: missing t or v1');
  return { t, v1 };
}

/**
 * `VerifyWebhook` with nil options: prod key first, then test key (auto-detect),
 * with the replay window enforced on the millisecond timestamp.
 */
export function verifyWaffoPancakeWebhook(payload: string, signatureHeader: string): WaffoPancakeWebhookEvent {
  if (signatureHeader === '') throw new Error('missing X-Waffo-Signature header');
  const { t, v1 } = parsePancakeSignatureHeader(signatureHeader);
  const ts = Number(t);
  if (!Number.isSafeInteger(ts)) throw new Error('invalid timestamp in X-Waffo-Signature header');
  const ageMs = Date.now() - ts;
  if (ageMs > DEFAULT_WEBHOOK_TOLERANCE_MS || ageMs < -DEFAULT_WEBHOOK_FUTURE_TOLERANCE_MS) {
    throw new Error('webhook timestamp outside tolerance window (possible replay attack)');
  }
  const input = `${t}.${payload}`;
  if (!rsaVerifyWebhook(input, v1, BUILTIN_PROD_PUBLIC_KEY) && !rsaVerifyWebhook(input, v1, BUILTIN_TEST_PUBLIC_KEY)) {
    throw new Error('invalid webhook signature (tried both prod and test keys)');
  }
  const raw = unmarshal(payload) as RawWaffoPancakeEvent;
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('decode webhook event: not an object');
  }
  const data = (typeof raw.data === 'object' && raw.data !== null ? raw.data : {}) as Record<string, unknown>;
  return {
    id: text(raw.id),
    timestamp: text(raw.timestamp),
    eventType: text(raw.eventType),
    eventId: text(raw.eventId),
    storeId: text(raw.storeId),
    mode: text(raw.mode),
    data: {
      orderId: text(data['orderId']),
      orderMerchantExternalId: text(data['orderMerchantExternalId']),
      buyerEmail: text(data['buyerEmail']),
      currency: text(data['currency']),
      amount: text(data['amount']),
      taxAmount: text(data['taxAmount']),
      productName: text(data['productName']),
      merchantProvidedBuyerIdentity: text(data['merchantProvidedBuyerIdentity']),
    },
  };
}

/** `VerifyConfiguredWaffoPancakeWebhook`: verify, then match the store id. */
export async function verifyConfiguredWaffoPancakeWebhook(
  executor: Parameters<typeof loadWaffoPancakeSettings>[0],
  payload: string,
  signatureHeader: string,
): Promise<WaffoPancakeWebhookEvent> {
  const event = verifyWaffoPancakeWebhook(payload, signatureHeader);
  const settings = await loadWaffoPancakeSettings(executor);
  const storeId = settings.storeId.trim();
  if (storeId === '' || event.storeId !== storeId) {
    throw new Error('Waffo Pancake webhook store mismatch');
  }
  return event;
}

// ---------------------------------------------------------------------------
// Trade-no resolution (`ResolveWaffoPancakeTradeNo`).
// ---------------------------------------------------------------------------

/** `ResolveWaffoPancakeTradeNo` for wallet top-ups (no `WAFFO_PANCAKE_SUB-` prefix). */
export async function resolveWaffoPancakeTradeNo(
  executor: Prisma.TransactionClient | PrismaClient,
  event: WaffoPancakeWebhookEvent,
): Promise<string> {
  const tradeNo = event.data.orderMerchantExternalId.trim();
  if (tradeNo === '') throw new Error('missing webhook orderMerchantExternalId');
  const topUp = await executor.topUp.findFirst({ where: { trade_no: tradeNo } });
  if (topUp === null || topUp.payment_provider !== PAYMENT_PROVIDER_WAFFO_PANCAKE) {
    throw new Error(`waffo pancake order not found for tradeNo=${tradeNo}`);
  }
  const expectedIdentity = waffoPancakeBuyerIdentityFromUserId(Number(topUp.user_id));
  const actualIdentity = event.data.merchantProvidedBuyerIdentity.trim();
  if (actualIdentity !== expectedIdentity) {
    throw new Error(
      `waffo pancake buyer identity mismatch for tradeNo=${tradeNo}: expected="${expectedIdentity}" actual="${actualIdentity}"`,
    );
  }
  return tradeNo;
}

// ---------------------------------------------------------------------------
// Configuration flow (`CreateWaffoPancakePrimaryPair`, `SaveWaffoPancakeConfig`).
// ---------------------------------------------------------------------------

const DEFAULT_WAFFO_PANCAKE_STORE_NAME = 'new-api-store';
const DEFAULT_WAFFO_PANCAKE_PRODUCT_NAME = 'new-api-charge-product';

export interface WaffoPancakePairResult {
  storeId: string;
  storeName: string;
  productId: string;
  productName: string;
  orphanStore: boolean;
}

interface PancakeCreateStoreResult {
  store: { id: string };
}

interface PancakeOnetimeProductResult {
  product: { id: string };
}

/** `CreateWaffoPancakePrimaryStore`. */
export async function createWaffoPancakePrimaryStore(
  merchantId: string,
  privateKey: string,
): Promise<string> {
  if (merchantId.trim() === '' || privateKey.trim() === '') {
    throw new Error('merchant id and private key are required');
  }
  const result = await pancakePost<PancakeCreateStoreResult>('/v1/actions/store/create-store', {
    name: DEFAULT_WAFFO_PANCAKE_STORE_NAME,
  }, { merchantId, privateKey });
  if (!result?.store?.id) throw new WaffoPancakeApiError('missing store id in response');
  return result.store.id;
}

interface PancakeCreateProductBody {
  storeId: string;
  name: string;
  prices: Record<string, { amount: string; taxCategory: string }>;
  successUrl?: string;
}

async function createPancakeOnetimeProduct(
  credentials: WaffoPancakeCredentials,
  body: PancakeCreateProductBody,
): Promise<string> {
  const successUrl = optionalValue(body.successUrl ?? '');
  const payload: Record<string, unknown> = {
    storeId: body.storeId,
    name: body.name,
    prices: body.prices,
  };
  if (successUrl !== undefined) payload['successUrl'] = successUrl;
  const created = await pancakePost<PancakeOnetimeProductResult>(
    '/v1/actions/onetime-product/create-product',
    payload,
    credentials,
  );
  if (!created?.product?.id) throw new WaffoPancakeApiError('missing product id in response');
  await pancakePost<PancakeOnetimeProductResult>('/v1/actions/onetime-product/publish-product', {
    id: created.product.id,
  }, credentials);
  return created.product.id;
}

/** `CreateWaffoPancakeProductForPlan`. */
export async function createWaffoPancakeProductForPlan(
  merchantId: string,
  privateKey: string,
  storeId: string,
  name: string,
  amount: string,
  returnUrl: string,
): Promise<string> {
  if (storeId.trim() === '') throw new Error('store id is required to create a product');
  if (name.trim() === '') throw new Error('plan name is required');
  if (amount.trim() === '') throw new Error('plan price is required');
  return createPancakeOnetimeProduct({ merchantId, privateKey }, {
    storeId,
    name: name.trim(),
    prices: { USD: { amount: amount.trim(), taxCategory: 'saas' } },
    successUrl: returnUrl.trim(),
  });
}

/** `CreateWaffoPancakePrimaryProduct`. */
export async function createWaffoPancakePrimaryProduct(
  merchantId: string,
  privateKey: string,
  storeId: string,
  returnUrl: string,
): Promise<string> {
  if (storeId.trim() === '') throw new Error('store id is required to create a product');
  return createPancakeOnetimeProduct({ merchantId, privateKey }, {
    storeId,
    name: DEFAULT_WAFFO_PANCAKE_PRODUCT_NAME,
    prices: { USD: { amount: '1.00', taxCategory: 'saas' } },
    successUrl: returnUrl.trim(),
  });
}

/**
 * `CreateWaffoPancakePrimaryPair`: store + product in one round-trip. When the
 * product half fails the store result comes back with `orphanStore: true`.
 */
export async function createWaffoPancakePrimaryPair(
  merchantId: string,
  privateKey: string,
  returnUrl: string,
): Promise<WaffoPancakePairResult> {
  const storeId = await createWaffoPancakePrimaryStore(merchantId, privateKey);
  try {
    const productId = await createWaffoPancakePrimaryProduct(merchantId, privateKey, storeId, returnUrl);
    return {
      storeId,
      storeName: DEFAULT_WAFFO_PANCAKE_STORE_NAME,
      productId,
      productName: DEFAULT_WAFFO_PANCAKE_PRODUCT_NAME,
      orphanStore: false,
    };
  } catch (error) {
    throw Object.assign(
      new Error(
        `store created at ${storeId} but product creation failed: ${error instanceof Error ? error.message : String(error)}`,
      ),
      { orphanResult: { storeId, storeName: DEFAULT_WAFFO_PANCAKE_STORE_NAME } as WaffoPancakePairResult },
    );
  }
}

/** Extracts the orphan-store result attached by `createWaffoPancakePrimaryPair`. */
export function waffoPancakeOrphanResult(error: unknown): WaffoPancakePairResult | null {
  if (error !== null && typeof error === 'object' && 'orphanResult' in error) {
    const orphan = (error as { orphanResult?: WaffoPancakePairResult }).orphanResult;
    return orphan ?? null;
  }
  return null;
}

/**
 * `SaveWaffoPancakeConfig`: atomically persists the five operator-controlled
 * fields. A blank private key keeps the current value.
 */
export async function saveWaffoPancakeConfig(
  db: PrismaClient,
  merchantId: string,
  privateKey: string,
  returnUrl: string,
  storeId: string,
  productId: string,
): Promise<void> {
  merchantId = merchantId.trim();
  storeId = storeId.trim();
  productId = productId.trim();
  if (merchantId === '' || storeId === '' || productId === '') {
    throw new Error('merchant id, store id, and product id are required to save');
  }
  const values: Record<string, string> = {
    WaffoPancakeMerchantID: merchantId,
    WaffoPancakeReturnURL: returnUrl.trim(),
    WaffoPancakeStoreID: storeId,
    WaffoPancakeProductID: productId,
  };
  const pk = privateKey.trim();
  if (pk !== '') values['WaffoPancakePrivateKey'] = pk;
  await db.$transaction(async (tx) => {
    for (const [key, value] of Object.entries(values)) {
      await tx.option.upsert({ where: { key }, create: { key, value }, update: { value } });
    }
  });
}

// ---------------------------------------------------------------------------
// Catalog (`ListWaffoPancakeCatalog`).
// ---------------------------------------------------------------------------

export interface WaffoPancakeCatalogProduct {
  id: string;
  name: string;
  status: string;
}

export interface WaffoPancakeCatalogStore {
  id: string;
  name: string;
  status: string;
  prodEnabled: boolean;
  onetimeProducts: WaffoPancakeCatalogProduct[];
}

export interface WaffoPancakeCatalog {
  stores: WaffoPancakeCatalogStore[];
}

const WAFFO_PANCAKE_CATALOG_QUERY = `query {
	stores(limit: 100) {
		id
		name
		status
		prodEnabled
		onetimeProducts {
			id
			name
			status
		}
	}
}`;

/** `ListWaffoPancakeCatalog`: GraphQL `stores(limit: 100)`, active products only. */
export async function listWaffoPancakeCatalog(
  merchantId: string,
  privateKey: string,
): Promise<WaffoPancakeCatalog> {
  if (merchantId.trim() === '' || privateKey.trim() === '') {
    throw new Error('merchant id and private key are required');
  }
  const envelope = await pancakePost<{ stores?: WaffoPancakeCatalogStore[] }>(
    '/v1/graphql',
    { query: WAFFO_PANCAKE_CATALOG_QUERY },
    { merchantId, privateKey },
  );
  const stores = Array.isArray(envelope?.stores) ? envelope.stores : [];
  for (const store of stores) {
    store.onetimeProducts = (store.onetimeProducts ?? []).filter(
      (product) => product.status.trim().toLowerCase() === 'active',
    );
  }
  return { stores };
}

// ---------------------------------------------------------------------------
// Fulfilment (`model.RechargeWaffoPancake`).
// ---------------------------------------------------------------------------

/** `model.RechargeWaffoPancake`: idempotent credit keyed by trade_no. */
export async function rechargeWaffoPancake(
  store: TopUpStore,
  tradeNo: string,
  logWriter?: TopUpLogWriter,
): Promise<void> {
  if (tradeNo === '') throw new Error('payment order number not provided');
  let creditedUserId = 0;
  let quotaToAdd = 0;
  let money = 0;
  try {
    const settled = await store.db.$transaction(async (tx) => {
      await lockTopUpByTradeNo(tx, store, tradeNo);
      const row = await tx.topUp.findFirst({ where: { trade_no: tradeNo } });
      if (row === null) throw new Error('top-up order not found');
      if (row.payment_provider !== PAYMENT_PROVIDER_WAFFO_PANCAKE) {
        throw new PaymentMethodMismatchError();
      }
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
      const creditError: Message | null = await creditTopUpQuota(tx, Number(row.user_id), credited);
      if (creditError !== null) throw new PaymentMessageError(creditError.key, creditError.params);
      return { userId: Number(row.user_id), quota: credited, money: row.money };
    });
    if (settled === null) return;
    creditedUserId = settled.userId;
    quotaToAdd = settled.quota;
    money = settled.money;
  } catch (error) {
    sysError(logText('waffo pancake topup failed: %s', error instanceof Error ? error.message : String(error)));
    throw new Error('top-up failed');
  }
  if (creditedUserId > 0) {
    sysLog(logText('Waffo Pancake top-up succeeded trade_no=%s user_id=%d quota_to_add=%d', tradeNo, creditedUserId, quotaToAdd));
    await recordTopupLogPlain(
      store.db,
      creditedUserId,
      newMessage('{{provider}} top-up succeeded, amount added: {{quota}}, payment amount: {{amount}}', {
        provider: 'Waffo Pancake',
        quota: formatQuota(quotaToAdd),
        amount: money.toFixed(2),
      }),
      logWriter,
    );
  }
}
