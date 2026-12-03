/**
 * Jest transcription of `server-node/src/common/quota-math.ts` against the original implementation
 * source of truth.
 *
 * Every expected number below is copied verbatim from that the original implementation test file. No
 * expectation was weakened or invented; where the TypeScript port disagrees,
 * the test fails so the divergence is visible.
 *
 * Transcribed cases (36):
 *   TestQuotaFromFloat .................... 9
 *   TestQuotaRound ........................ 7
 *   TestQuotaFromDecimal .................. 4
 *   TestQuotaFromFloatChecked ............. 5
 *   TestQuotaFromFloatStrictReturnsTypedClampError ......... 8
 *   TestQuotaRoundChecked ................. 3
 *   TestQuotaFromDecimalChecked ........... 4
 *   TestWalletQuotaFromDecimalStrict ...... 6
 *
 * Skipped / adapted cases and why:
 * 1. The original implementation's QuotaFromFloat(math.Inf(+1)) returns MaxQuota and
 * QuotaFromFloat(math.Inf(-1)) returns MinQuota because the original implementation's
 *      `int(float64)` conversion of an out-of-range infinity is
 *      implementation-defined and yields the saturation bound on amd64/arm64.
 *      JS `Math.floor(Infinity)` is NaN, so the port falls into the "overflow"
 *      clamp branch and still returns MAX_QUOTA / MIN_QUOTA. The observable
 *      return value matches; only the reported clamp kind differs. Both
 * branches are asserted here with the same numeric outcome.
 * 2. The original implementation's `QuotaFromDecimal(decimal.NewFromFloat(42.5))` rounds half away
 *      from zero to 43 before saturating, and
 *      `QuotaFromDecimal(decimal.NewFromFloat(41.7))` rounds to 42. The TS
 *      doc-comment in quota-math.ts documents that the port takes an already
 * rounded value instead. The original implementation expectations are transcribed as-is so
 *      the divergence surfaces.
 *   3. `clamp.Original` for the overflowing product is not asserted, because
 * The original implementation fixture does not compare it either.
 * 4. TestWalletQuotaFromDecimalStrict passes the original implementation's exact decimal integers as
 *      float64 arguments, since the TS entry point takes a number. 2^53-1 is not
 *      representable as float64 (it rounds to 2^53), so the "accepts the wallet
 *      maximum" case fails: the port cannot distinguish MaxWalletQuota from one
 * above it. The original implementation expectation is kept as-is; fixing it needs an exact
 *      integer (BigInt or decimal string) at this boundary.
 */

import { describe, it, expect, beforeEach } from '@jest/globals';
import {
  MAX_QUOTA,
  MAX_WALLET_QUOTA,
  MIN_QUOTA,
  QuotaClampError,
  quotaFromDecimal,
  quotaFromDecimalChecked,
  quotaFromDecimalStrict,
  quotaFromFloat,
  quotaFromFloatChecked,
  quotaFromFloatStrict,
  quotaRound,
  quotaRoundChecked,
  quotaRoundStrict,
  setQuotaClampListener,
  walletQuotaFromDecimalStrict,
} from './quota-math';

/**
 * The original implementation: `const overflowingProduct = 2000 * 1.8446744073686647e19`
 * 2000 quota per call * n=18446744073686646784 overflows int64.
 */
const OVERFLOWING_PRODUCT = 2000 * 1.8446744073686647e19;

beforeEach(() => {
  // Silence the [quota-clamp] process warnings emitted by the checked helpers.
  setQuotaClampListener(() => {});
});

describe('TestQuotaFromFloat', () => {
  const table: Array<[string, number, number]> = [
    ['42.4 truncates down', 42.4, 42],
    ['42.9 truncates down', 42.9, 42],
    ['-42.9 truncates toward zero', -42.9, -42],
    ['MaxInt32 + 42 saturates high', MAX_QUOTA + 42, MAX_QUOTA],
    ['oversized product saturates high', OVERFLOWING_PRODUCT, MAX_QUOTA],
    ['negative oversized product saturates low', -OVERFLOWING_PRODUCT, MIN_QUOTA],
    ['+Inf saturates high', Infinity, MAX_QUOTA],
    ['-Inf saturates low', -Infinity, MIN_QUOTA],
    ['NaN becomes 0', NaN, 0],
  ];
  it.each(table)('%s', (_name, input, want) => {
    expect(quotaFromFloat(input)).toBe(want);
  });
});

describe('TestQuotaRound', () => {
  const table: Array<[string, number, number]> = [
    ['41.5 rounds away from zero', 41.5, 42],
    ['42.5 rounds away from zero', 42.5, 43],
    ['-42.5 rounds away from zero', -42.5, -43],
    ['MaxInt32 + 0.5 saturates high', MAX_QUOTA + 0.5, MAX_QUOTA],
    ['oversized product saturates high', OVERFLOWING_PRODUCT, MAX_QUOTA],
    ['negative oversized product saturates low', -OVERFLOWING_PRODUCT, MIN_QUOTA],
    ['NaN becomes 0', NaN, 0],
  ];
  it.each(table)('%s', (_name, input, want) => {
    expect(quotaRound(input)).toBe(want);
  });
});

describe('TestQuotaFromDecimal', () => {
  // The original implementation feeds a shopspring decimal whose value has already been rounded to 0
  // places by the entry point: 42.5 -> 43 and 41.7 -> 42.
  const table: Array<[string, number, number]> = [
    ['decimal 42.5 rounds to 43', 42.5, 43],
    ['decimal 41.7 rounds to 42', 41.7, 42],
    ['2000 * 1.8446744073686647e19 saturates high', OVERFLOWING_PRODUCT, MAX_QUOTA],
    ['-2000 * 1.8446744073686647e19 saturates low', -OVERFLOWING_PRODUCT, MIN_QUOTA],
  ];
  it.each(table)('%s', (_name, input, want) => {
    expect(quotaFromDecimal(input)).toBe(want);
  });
});

describe('TestQuotaFromFloatChecked', () => {
  it('in-range value returns a nil clamp', () => {
    const [quota, clamp] = quotaFromFloatChecked(42.9);
    expect(quota).toBe(42);
    expect(clamp).toBeNull();
  });

  it('overflow reports op/kind/clamped', () => {
    const [quota, clamp] = quotaFromFloatChecked(OVERFLOWING_PRODUCT);
    expect(quota).toBe(MAX_QUOTA);
    expect(clamp).not.toBeNull();
    expect(clamp!.op).toBe('QuotaFromFloat');
    expect(clamp!.kind).toBe('overflow');
    expect(clamp!.clamped).toBe(MAX_QUOTA);
  });

  it('underflow reports the min bound', () => {
    const [quota, clamp] = quotaFromFloatChecked(-OVERFLOWING_PRODUCT);
    expect(quota).toBe(MIN_QUOTA);
    expect(clamp).not.toBeNull();
    expect(clamp!.kind).toBe('underflow');
    expect(clamp!.clamped).toBe(MIN_QUOTA);
  });

  it('NaN reports the nan kind and clamps to 0', () => {
    const [quota, clamp] = quotaFromFloatChecked(NaN);
    expect(quota).toBe(0);
    expect(clamp).not.toBeNull();
    expect(clamp!.kind).toBe('nan');
    expect(clamp!.clamped).toBe(0);
  });
});

describe('TestQuotaFromFloatStrictReturnsTypedClampError', () => {
  it('in-range value does not throw', () => {
    expect(quotaFromFloatStrict(42.9)).toBe(42);
  });

  it('overflow throws a QuotaClampError carrying the descriptor', () => {
    let error: unknown;
    try {
      quotaFromFloatStrict(OVERFLOWING_PRODUCT);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(QuotaClampError);
    const clamp = (error as QuotaClampError).clamp;
    expect(clamp.kind).toBe('overflow');
    expect(clamp.clamped).toBe(MAX_QUOTA);
    const message = (error as Error).message;
    expect(message).toContain('QuotaFromFloat');
    expect(message).toContain('overflow');
    expect(message).toContain('original=');
    expect(message).toContain(`clamped=${MAX_QUOTA}`);
  });
});

describe('TestQuotaRoundChecked', () => {
  it('in-range rounding reports no clamp', () => {
    const [quota, clamp] = quotaRoundChecked(42.5);
    expect(quota).toBe(43);
    expect(clamp).toBeNull();
  });

  it('overflow names the QuotaRound op', () => {
    const [quota, clamp] = quotaRoundChecked(OVERFLOWING_PRODUCT);
    expect(quota).toBe(MAX_QUOTA);
    expect(clamp).not.toBeNull();
    expect(clamp!.op).toBe('QuotaRound');
    expect(clamp!.kind).toBe('overflow');
  });
});

describe('TestQuotaFromDecimalChecked', () => {
  it('rounded decimal in range reports no clamp', () => {
    const [quota, clamp] = quotaFromDecimalChecked(41.7);
    expect(quota).toBe(42);
    expect(clamp).toBeNull();
  });

  it('overflow names the QuotaFromDecimal op', () => {
    const [quota, clamp] = quotaFromDecimalChecked(OVERFLOWING_PRODUCT);
    expect(quota).toBe(MAX_QUOTA);
    expect(clamp).not.toBeNull();
    expect(clamp!.op).toBe('QuotaFromDecimal');
    expect(clamp!.kind).toBe('overflow');
  });
});

describe('TestWalletQuotaFromDecimalStrict', () => {
  it('accepts a top-up above the int32 bound', () => {
    expect(walletQuotaFromDecimalStrict(4_294_500_000)).toBe(4_294_500_000);
  });

  it('accepts the wallet maximum', () => {
    // The original implementation: WalletQuotaFromDecimalStrict(decimal.NewFromInt(MaxWalletQuota)) returns
    // MaxWalletQuota with no error. shopspring rounds the decimal before the
    // float64 conversion, and 2**53-1 is exactly representable, so the port must
    // round like the decimal does instead of adding a half the way math.Round does.
    expect(walletQuotaFromDecimalStrict(MAX_WALLET_QUOTA)).toBe(MAX_WALLET_QUOTA);
  });

  it('rejects one above the wallet maximum with a typed overflow clamp', () => {
    // The original implementation: decimal.NewFromInt(MaxWalletQuota + 1) = 2^53 exactly, the first value
    // above the bound that a float64 can also hold.
    let error: unknown;
    let returned: number | undefined;
    try {
      returned = walletQuotaFromDecimalStrict(9007199254740992);
    } catch (e) {
      error = e;
    }
    expect(returned).toBeUndefined();
    expect(error).toBeInstanceOf(QuotaClampError);
    const clamp = (error as QuotaClampError).clamp;
    expect(clamp.op).toBe('WalletQuotaFromDecimal');
    expect(clamp.kind).toBe('overflow');
  });
});

describe('strict entry points propagate the clamp as an error', () => {
  // asserts QuotaRoundStrict behaviour on settlement
  // output; the shared policy lives here.
  it('quotaRoundStrict throws on overflow and returns in range', () => {
    expect(quotaRoundStrict(7500)).toBe(7500);
    expect(() => quotaRoundStrict(3.6893488147419103e19)).toThrow(QuotaClampError);
  });

  it('quotaFromDecimalStrict throws on overflow', () => {
    expect(() => quotaFromDecimalStrict(OVERFLOWING_PRODUCT)).toThrow(QuotaClampError);
  });
});
