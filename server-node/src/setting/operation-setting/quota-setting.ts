/**
 * `setting/operation_setting/quota_setting.go` — the knobs that decide how much
 * quota a request reserves before it runs.
 *
 * These three fields feed pre-consume, so a value that is not a finite
 * non-negative number must never reach them: an unvalidated multiplier would
 * reserve the wrong amount and settle against it. `validateQuotaOption` is what
 * an option write passes through, and `inputPreConsumeMultiplier` re-checks the
 * live value, because an option row can hold text the registry refused to decode.
 */

import { parseGoFloat, globalConfig, type ConfigSchema } from '../config/config-manager';

/** `operation_setting.QuotaSetting`. */
export interface QuotaSetting {
  /** Reserve quota for a model whose price is zero. */
  enableFreeModelPreConsume: boolean;
  /** A wallet this large in USD skips the reservation; zero disables the skip. */
  trustQuotaUsd: number;
  /** The multiplier applied to the estimated input cost of a reservation. */
  preConsumeMultiplier: number;
}

const quotaSetting: QuotaSetting = {
  enableFreeModelPreConsume: true,
  trustQuotaUsd: 10,
  preConsumeMultiplier: 1,
};

const schema = {
  enableFreeModelPreConsume: { key: 'enable_free_model_pre_consume', kind: 'bool' },
  trustQuotaUsd: { key: 'trust_quota_usd', kind: 'float' },
  preConsumeMultiplier: { key: 'pre_consume_multiplier', kind: 'float' },
} as const satisfies ConfigSchema<QuotaSetting>;

globalConfig.register('quota_setting', quotaSetting, schema);

/** `GetQuotaSetting` returns the live struct, so callers see option writes. */
export function getQuotaSetting(): QuotaSetting {
  return quotaSetting;
}

/** `ValidateQuotaOption` — the check the two numeric reservation fields get. */
export function validateQuotaOption(key: string, value: string): void {
  if (key !== 'quota_setting.trust_quota_usd' && key !== 'quota_setting.pre_consume_multiplier') return;
  const number = parseGoFloat(value);
  if (number === null || !Number.isFinite(number) || number < 0) {
    throw new Error(`${key} must be a finite non-negative number`);
  }
  if (key === 'quota_setting.pre_consume_multiplier' && number === 0) {
    throw new Error(`${key} must be greater than zero`);
  }
}

/**
 * `InputPreConsumeMultiplier` — the live multiplier, or the reason it cannot be
 * used. A caller must not reserve with a value that would multiply by zero.
 */
export function inputPreConsumeMultiplier(): number {
  const multiplier = quotaSetting.preConsumeMultiplier;
  if (multiplier <= 0 || !Number.isFinite(multiplier)) {
    throw new Error('pre-consume multiplier must be a finite number greater than zero');
  }
  return multiplier;
}
