/**
 * `setting/operation_setting/payment_setting.go` — the top-up amounts, the
 * compliance acknowledgement, and the Epay signature configuration.
 *
 * Two ports of Go's map types matter here. `amount_discount` is a
 * `map[int]float64` in Go, and JSON objects carry string keys, so this port
 * keeps it string-keyed and converts at the lookup; the values stay numbers
 * either way. `compliance_confirmed_at` is an `int64` timestamp that no wallet
 * arithmetic touches, so a JS number is exact for any real date.
 *
 * `ValidateEpaySignOption` is not here: it reads the saved values under
 * `OptionMapRWMutex` and parses RSA keys, both of which belong to the option
 * write path and the payment controller rather than to this struct.
 */

import { globalConfig, type ConfigSchema } from '../config/config-manager';

/** `CurrentComplianceTermsVersion`. */
export const currentComplianceTermsVersion = 'v1';

/** `operation_setting.EpaySignType*`. */
export const EpaySignType = {
  md5: 'MD5',
  rsa: 'RSA',
} as const;

/** The option rows that write the signature fields. */
export const epaySignTypeOptionKey = 'payment_setting.epay_sign_type';
export const epayMerchantPrivateKeyOptionKey = 'payment_setting.epay_merchant_private_key';
export const epayPlatformPublicKeyOptionKey = 'payment_setting.epay_platform_public_key';

/** `operation_setting.PaymentSetting`. */
export interface PaymentSetting {
  /** The top-up amounts the console offers, in the site's currency unit. */
  amountOptions: number[];
  /** A discount multiplier per amount: `100` at `0.9` is a ten percent off top-up. */
  amountDiscount: Record<string, number>;
  complianceConfirmed: boolean;
  complianceTermsVersion: string;
  complianceConfirmedAt: number;
  complianceConfirmedBy: number;
  complianceConfirmedIp: string;
  /** `MD5` signs with the legacy `EpayKey`; `RSA` signs with the merchant private key. */
  epaySignType: string;
  epayMerchantPrivateKey: string;
  epayPlatformPublicKey: string;
}

const paymentSetting: PaymentSetting = {
  amountOptions: [10, 20, 50, 100, 200, 500],
  amountDiscount: {},
  complianceConfirmed: false,
  complianceTermsVersion: '',
  complianceConfirmedAt: 0,
  complianceConfirmedBy: 0,
  complianceConfirmedIp: '',
  // A site that never chose a signature type runs on MD5, so an upgrade keeps
  // the callbacks it already accepts.
  epaySignType: EpaySignType.md5,
  epayMerchantPrivateKey: '',
  epayPlatformPublicKey: '',
};

const schema = {
  amountOptions: { key: 'amount_options', kind: 'array' },
  amountDiscount: { key: 'amount_discount', kind: 'map' },
  complianceConfirmed: { key: 'compliance_confirmed', kind: 'bool' },
  complianceTermsVersion: { key: 'compliance_terms_version', kind: 'string' },
  complianceConfirmedAt: { key: 'compliance_confirmed_at', kind: 'int' },
  complianceConfirmedBy: { key: 'compliance_confirmed_by', kind: 'int' },
  complianceConfirmedIp: { key: 'compliance_confirmed_ip', kind: 'string' },
  epaySignType: { key: 'epay_sign_type', kind: 'string' },
  epayMerchantPrivateKey: { key: 'epay_merchant_private_key', kind: 'string' },
  epayPlatformPublicKey: { key: 'epay_platform_public_key', kind: 'string' },
} as const satisfies ConfigSchema<PaymentSetting>;

globalConfig.register('payment_setting', paymentSetting, schema);

/** `GetPaymentSetting` returns the live struct, so callers see option writes. */
export function getPaymentSetting(): PaymentSetting {
  return paymentSetting;
}

/** `IsPaymentComplianceConfirmed` — the acknowledgement must name the current terms. */
export function isPaymentComplianceConfirmed(): boolean {
  return (
    paymentSetting.complianceConfirmed &&
    paymentSetting.complianceTermsVersion === currentComplianceTermsVersion
  );
}
