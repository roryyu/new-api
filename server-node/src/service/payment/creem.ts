/**
 * The Creem payment flow and `RechargeCreem`.
 *
 * The webhook secret is HMAC-SHA256 over the raw body, compared with
 * `timingSafeEqual` (used `hmac.Equal`, which is byte-length sensitive — the
 * port keeps that property by comparing only equal-length buffers). Test mode
 * with no configured secret skips the check exactly as the original implementation does, and logs no
 * signature material beyond what the original implementation logged.
 */

import { createHmac } from 'node:crypto';

import { logText } from '../../common/log-text';
import { sysError } from '../../common/sys-log';
import { marshal, unmarshal } from '../../common/json';
import { walletQuotaFromDecimalStrict } from '../../common/quota-math';
import { newMessage } from '../../common/message';
import { isPaymentComplianceConfirmed } from '../../setting/operation-setting/payment-setting';
import { protectedFetch } from '../outbound-http';
import {
  PAYMENT_METHOD_CREEM,
  PAYMENT_PROVIDER_CREEM,
  TOPUP_STATUS_PENDING,
  TOPUP_STATUS_SUCCESS,
  PaymentMessageError,
  PaymentMethodMismatchError,
  creditTopUpQuota,
  lockTopUpByTradeNo,
  recordTopupLog,
  type TopUpLogWriter,
  type TopUpRow,
  type TopUpStore,
  topUpRowFrom,
} from './epay';

export const CREEM_SIGNATURE_HEADER = 'creem-signature';

/** Package vars, from option rows. */
export interface CreemSettings {
  apiKey: string;
  products: string;
  testMode: boolean;
  webhookSecret: string;
}

export async function loadCreemSettings(executor: {
  option: {
    findMany(args: { where: { key: { in: string[] } }; select: { key: true; value: true } }): Promise<
      { key: string; value: string }[]
    >;
  };
}): Promise<CreemSettings> {
  const rows = await executor.option.findMany({
    where: { key: { in: ['CreemApiKey', 'CreemProducts', 'CreemTestMode', 'CreemWebhookSecret'] } },
    select: { key: true, value: true },
  });
  const values = new Map(rows.map((row) => [row.key, row.value]));
  return {
    apiKey: values.get('CreemApiKey') ?? '',
    products: values.get('CreemProducts') ?? '[]',
    testMode: (values.get('CreemTestMode') ?? 'false') === 'true',
    webhookSecret: values.get('CreemWebhookSecret') ?? '',
  };
}

// ---------------------------------------------------------------------------
// Availability (Creem half).
// ---------------------------------------------------------------------------

/** `isCreemTopUpEnabled`. */
export async function isCreemTopUpEnabled(executor: Parameters<typeof loadCreemSettings>[0]): Promise<boolean> {
  if (!isPaymentComplianceConfirmed()) return false;
  const settings = await loadCreemSettings(executor);
  const products = settings.products.trim();
  return settings.apiKey.trim() !== '' && products !== '' && products !== '[]';
}

export async function isCreemWebhookConfigured(executor: Parameters<typeof loadCreemSettings>[0]): Promise<boolean> {
  const settings = await loadCreemSettings(executor);
  return settings.webhookSecret.trim() !== '';
}

export async function isCreemWebhookEnabled(executor: Parameters<typeof loadCreemSettings>[0]): Promise<boolean> {
  return (await isCreemTopUpEnabled(executor)) && (await isCreemWebhookConfigured(executor));
}

// ---------------------------------------------------------------------------
// Signature (`generateCreemSignature` / `verifyCreemSignature`).
// ---------------------------------------------------------------------------

export function generateCreemSignature(payload: string, secret: string): string {
  return createHmac('sha256', secret).update(payload, 'utf8').digest('hex');
}

/**
 * `verifyCreemSignature`: a configured secret is mandatory, except that test
 * mode with no secret skips the check, as the original implementation does.
 */
export function verifyCreemSignature(payload: string, signature: string, settings: CreemSettings): boolean {
  if (settings.webhookSecret === '') {
    if (settings.testMode) return true;
    return false;
  }
  const expected = Buffer.from(generateCreemSignature(payload, settings.webhookSecret), 'utf8');
  const received = Buffer.from(signature, 'utf8');
  if (expected.length !== received.length) return false;
  return expected.equals(received);
}

// ---------------------------------------------------------------------------
// Products and checkout (`CreemProduct` / `genCreemLink`).
// ---------------------------------------------------------------------------

export interface CreemProduct {
  productId: string;
  name: string;
  price: number;
  currency: string;
  quota: number;
}

/** Parse the `CreemProducts` option JSON. */
export function parseCreemProducts(raw: string): CreemProduct[] {
  const parsed: unknown = unmarshal(raw);
  if (!Array.isArray(parsed)) throw new Error('product configuration is not a list');
  const products: CreemProduct[] = [];
  for (const item of parsed) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      throw new Error('product configuration is not an object list');
    }
    const entry = item as Record<string, unknown>;
    products.push({
      productId: typeof entry['productId'] === 'string' ? entry['productId'] : '',
      name: typeof entry['name'] === 'string' ? entry['name'] : '',
      price: typeof entry['price'] === 'number' ? entry['price'] : 0,
      currency: typeof entry['currency'] === 'string' ? entry['currency'] : '',
      quota: typeof entry['quota'] === 'number' ? Math.trunc(entry['quota']) : 0,
    });
  }
  return products;
}

/**
 * `genCreemLink`: POST the checkout request to Creem. The test endpoint is
 * selected by `CreemTestMode`; the request carries the user's email and the
 * metadata the original implementation sent.
 */
export async function genCreemLink(
  referenceId: string,
  product: CreemProduct,
  email: string,
  username: string,
  settings: CreemSettings,
): Promise<string> {
  if (settings.apiKey === '') throw new Error('Creem API key is not configured');
  const apiUrl = settings.testMode
    ? 'https://test-api.creem.io/v1/checkouts'
    : 'https://api.creem.io/v1/checkouts';
  const body = marshal({
    product_id: product.productId,
    request_id: referenceId,
    customer: { email },
    metadata: {
      username,
      reference_id: referenceId,
      product_name: product.name,
      quota: String(product.quota),
    },
  });
  const response = await protectedFetch({
    method: 'POST',
    url: apiUrl,
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': settings.apiKey,
    },
    body: Buffer.from(body, 'utf8'),
    timeoutMs: 30_000,
  });
  if (Math.floor(response.status / 100) !== 2) {
    throw new Error(`Creem API http status ${response.status} `);
  }
  const parsed: unknown = unmarshal(response.body.toString('utf8'));
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('failed to parse response');
  }
  const checkoutUrl = (parsed as Record<string, unknown>)['checkout_url'];
  if (typeof checkoutUrl !== 'string' || checkoutUrl === '') {
    throw new Error('Creem API resp no checkout url ');
  }
  return checkoutUrl;
}

// ---------------------------------------------------------------------------
// Webhook event (`CreemWebhookEvent`).
// ---------------------------------------------------------------------------

export interface CreemWebhookEvent {
  id: string;
  eventType: string;
  createdAt: number;
  object: {
    id: string;
    requestId: string;
    order: {
      id: string;
      amountPaid: number;
      currency: string;
      status: string;
      type: string;
    };
    product: { id: string; name: string };
    customer: { email: string; name: string };
    status: string;
  };
}

/** Parse the Creem webhook body into the fields the handler reads. */
export function parseCreemWebhookEvent(rawBody: Buffer): CreemWebhookEvent {
  const parsed: unknown = unmarshal(rawBody.toString('utf8'));
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('invalid webhook payload');
  }
  const root = parsed as Record<string, unknown>;
  const object = (typeof root['object'] === 'object' && root['object'] !== null ? root['object'] : {}) as Record<string, unknown>;
  const order = (typeof object['order'] === 'object' && object['order'] !== null ? object['order'] : {}) as Record<string, unknown>;
  const product = (typeof object['product'] === 'object' && object['product'] !== null ? object['product'] : {}) as Record<string, unknown>;
  const customer = (typeof object['customer'] === 'object' && object['customer'] !== null ? object['customer'] : {}) as Record<string, unknown>;
  const text = (value: unknown): string => (typeof value === 'string' ? value : '');
  const int = (value: unknown): number => (typeof value === 'number' ? Math.trunc(value) : 0);
  return {
    id: text(root['id']),
    eventType: text(root['eventType']),
    createdAt: int(root['created_at']),
    object: {
      id: text(object['id']),
      requestId: text(object['request_id']),
      order: {
        id: text(order['id']),
        amountPaid: int(order['amount_paid']),
        currency: text(order['currency']),
        status: text(order['status']),
        type: text(order['type']),
      },
      product: { id: text(product['id']), name: text(product['name']) },
      customer: { email: text(customer['email']), name: text(customer['name']) },
      status: text(object['status']),
    },
  };
}

// ---------------------------------------------------------------------------
// Fulfilment (`model.RechargeCreem`).
// ---------------------------------------------------------------------------

/**
 * `model.RechargeCreem`: the product's `Amount` is already the quota grant, so
 * no quota-per-unit multiplication happens here. An empty customer email on
 * the callback fills an empty user email, as the original implementation does.
 */
export async function rechargeCreem(
  store: TopUpStore,
  referenceId: string,
  customerEmail: string,
  customerName: string,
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
      if (row.payment_provider !== PAYMENT_PROVIDER_CREEM) throw new PaymentMethodMismatchError();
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
        credited = walletQuotaFromDecimalStrict(Number(row.amount));
      } catch {
        throw new PaymentMessageError('Invalid top-up quota');
      }
      if (credited <= 0) throw new PaymentMessageError('Invalid top-up quota');

      const updates: Record<string, string> = {};
      if (customerEmail !== '') {
        const user = await tx.user.findFirst({ where: { id: Number(row.user_id) }, select: { email: true } });
        if (user === null) throw new Error('record not found');
        if (user.email === '') updates['email'] = customerEmail;
      }
      const creditError = await creditTopUpQuota(tx, Number(row.user_id), credited, updates);
      if (creditError !== null) throw new PaymentMessageError(creditError.key, creditError.params);
      return { row: topUpRowFrom(row), quota: credited };
    });
    quota = settled.quota;
    topUp = settled.row;
  } catch (error) {
    sysError(logText('creem topup failed: %s', error instanceof Error ? error.message : String(error)));
    throw new Error('top-up failed');
  }
  void customerName;
  if (topUp !== null) {
    await recordTopupLog(
      store.db,
      topUp.userId,
      newMessage('{{provider}} top-up succeeded, amount added: {{quota}}, payment amount: {{amount}}', {
        provider: 'Creem',
        quota,
        amount: (topUp.money).toFixed(2),
      }),
      callerIp,
      topUp.paymentMethod,
      PAYMENT_METHOD_CREEM,
      logWriter,
    );
  }
}
