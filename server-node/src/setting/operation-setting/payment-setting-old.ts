/**
 * `setting/operation_setting/payment_setting_old.go` — the legacy payment vars.
 *
 * The file is Go's own note of why it is legacy: new parameters belong in
 * `payment_setting.ts`. These are package vars the option layer writes, and
 * `USDExchangeRate` is the one the log lines use to turn quota into ¥, so it is
 * read rather than recomputed.
 */

import { cannotUnmarshal } from '../../relaykit/dto/values';

/** The package vars of `payment_setting_old.go:12-18`. */
export const paymentSettingOld = {
  payAddress: '',
  customCallbackAddress: '',
  epayId: '',
  epayKey: '',
  price: 7.3,
  minTopUp: 1,
  usdExchangeRate: 7.3,
};

/** `PayMethods` — the default list the console shows (`payment_setting_old.go:20-37`). */
export const payMethods: Record<string, string>[] = [
  { name: '支付宝', icon: 'SiAlipay', type: 'alipay' },
  { name: '微信', icon: 'SiWechat', type: 'wxpay' },
  { name: '自定义1', icon: 'LuCreditCard', type: 'custom1', min_topup: '50' },
];

/**
 * `UpdatePayMethodsByJsonString`: Go empties the slice first, so a body that
 * fails to decode leaves the console with no methods at all rather than the old
 * ones, and the error travels back to the option write.
 */
export function updatePayMethodsByJsonString(text: string): void {
  payMethods.length = 0;
  const parsed: unknown = JSON.parse(text);
  if (!Array.isArray(parsed)) throw cannotUnmarshal(parsed, '[]map[string]string');
  for (const item of parsed) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      throw cannotUnmarshal(item, 'map[string]string');
    }
    const method: Record<string, string> = {};
    for (const [key, value] of Object.entries(item as Record<string, unknown>)) {
      if (typeof value !== 'string') throw cannotUnmarshal(value, 'string');
      method[key] = value;
    }
    payMethods.push(method);
  }
}

/**
 * `PayMethods2JsonString`: `encoding/json` writes a map with sorted keys, which is
 * the text an option row stores and a test compares.
 */
export function payMethods2JsonString(): string {
  const sorted = payMethods.map((method) =>
    Object.fromEntries(Object.entries(method).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
  );
  return JSON.stringify(sorted);
}

/** `ContainsPayMethod`. */
export function containsPayMethod(method: string): boolean {
  return payMethods.some((payMethod) => payMethod['type'] === method);
}
