/**
 *
 * Quota conversions are centralized here so every billing path shares one
 * saturation policy. Single-request charges stay bounded to int32; top-ups and
 * wallet-priced purchases use a JavaScript-safe 64-bit domain.
 */

import { formatGoFloat } from '../relaykit/kit/go-format';

export const MAX_QUOTA = 2147483647; // math.MaxInt32
export const MIN_QUOTA = -2147483648; // math.MinInt32
export const MAX_WALLET_QUOTA = 2 ** 53 - 1;

export type QuotaClampKind = 'overflow' | 'underflow' | 'nan';

export interface QuotaClamp {
  op: string;
  kind: QuotaClampKind;
  original: number;
  clamped: number;
}

export class QuotaClampError extends Error {
  constructor(readonly clamp: QuotaClamp) {
    super(describeClamp(clamp));
    this.name = 'QuotaClampError';
  }
}

function describeClamp(c: QuotaClamp): string {
  return `quota conversion (${c.op}) ${c.kind}: original=${formatGoFloat(c.original)}, clamped=${c.clamped}`;
}

/** Renders the clamp as the marker stored under a log's admin_info.quota_saturation. */
export function clampAuditMap(c: QuotaClamp | null): Record<string, unknown> | null {
  if (c === null) return null;
  return { op: c.op, kind: c.kind, original: c.original, clamped: c.clamped };
}

export type QuotaClampListener = (message: string) => void;

let clampListener: QuotaClampListener = (message) => {
  process.emitWarning(`[quota-clamp] ${message}`);
};

/** Wiring point for the host logger; tests capture clamps here. */
export function setQuotaClampListener(listener: QuotaClampListener): void {
  clampListener = listener;
}

/** The original implementation's int(float64) truncates toward zero. */
function truncateToInt(value: number): number {
  return value < 0 ? Math.ceil(value) : Math.floor(value);
}

/** The original implementation's math.Round: half away from zero. JS Math.round is half toward +Infinity. */
export function roundHalfAwayFromZero(value: number): number {
  if (!Number.isFinite(value)) return value;
  return value < 0 ? -Math.floor(-value + 0.5) : Math.floor(value + 0.5);
}

/**
 * shopspring's `d.Round(0)`, which rounds the decimal before it becomes a
 * float64. Unlike the original implementation's `math.Round` it never shifts `2**53-1` up to `2**53`
 * through the added half, because a float64 at or above `2**52` is already an
 * integer and rounding is the identity.
 */
function decimalRoundToInt(value: number): number {
  if (!Number.isFinite(value) || Math.abs(value) >= 2 ** 52) return value;
  return roundHalfAwayFromZero(value);
}

function saturateBounded(
  value: number,
  op: string,
  maxQuota: number,
  minQuota: number,
): [number, QuotaClamp | null] {
  let clamp: QuotaClamp | null = null;
  if (Number.isNaN(value)) {
    clamp = { op, kind: 'nan', original: value, clamped: 0 };
  } else if (value > maxQuota) {
    clamp = { op, kind: 'overflow', original: value, clamped: maxQuota };
  } else if (value < minQuota) {
    clamp = { op, kind: 'underflow', original: value, clamped: minQuota };
  } else {
    return [truncateToInt(value), null];
  }
  clampListener(describeClamp(clamp));
  return [clamp.clamped, clamp];
}

function saturate(value: number, op: string): [number, QuotaClamp | null] {
  return saturateBounded(value, op, MAX_QUOTA, MIN_QUOTA);
}

function strictQuota(quota: number, clamp: QuotaClamp | null): number {
  if (clamp !== null) throw new QuotaClampError(clamp);
  return quota;
}

export function quotaFromFloat(value: number): number {
  return quotaFromFloatChecked(value)[0];
}

export function quotaFromFloatChecked(value: number): [number, QuotaClamp | null] {
  return saturate(value, 'QuotaFromFloat');
}

export function quotaFromFloatStrict(value: number): number {
  const [quota, clamp] = quotaFromFloatChecked(value);
  return strictQuota(quota, clamp);
}

export function quotaRound(value: number): number {
  return quotaRoundChecked(value)[0];
}

export function quotaRoundChecked(value: number): [number, QuotaClamp | null] {
  return saturate(roundHalfAwayFromZero(value), 'QuotaRound');
}

export function quotaRoundStrict(value: number): number {
  const [quota, clamp] = quotaRoundChecked(value);
  return strictQuota(quota, clamp);
}

/**
 * The original implementation's counterpart takes a `decimal.Decimal` and calls `d.Round(0)` (half away
 * from zero) before converting to float64, so this entry point must round the
 * same way regardless of how the host represents decimals.
 */
export function quotaFromDecimal(value: number): number {
  return quotaFromDecimalChecked(value)[0];
}

export function quotaFromDecimalChecked(value: number): [number, QuotaClamp | null] {
  return saturate(decimalRoundToInt(value), 'QuotaFromDecimal');
}

export function quotaFromDecimalStrict(value: number): number {
  const [quota, clamp] = quotaFromDecimalChecked(value);
  return strictQuota(quota, clamp);
}

export function walletQuotaFromDecimalStrict(value: number): number {
  const [quota, clamp] = saturateBounded(
    decimalRoundToInt(value),
    'WalletQuotaFromDecimal',
    MAX_WALLET_QUOTA,
    -MAX_WALLET_QUOTA,
  );
  return strictQuota(quota, clamp);
}

/**
 * Negative balances remain valid because billing can temporarily overdraw a
 * wallet; callers that accept credits must apply their own positive check.
 */
export function validateWalletQuota(quota: number): void {
  if (quota > MAX_WALLET_QUOTA) throw new Error(`wallet quota exceeds ${MAX_WALLET_QUOTA}`);
}
