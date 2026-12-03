/*
 * Transcription of the original implementation billing-expression test suite onto the TypeScript port.
 *
 * Source of truth (every expected number below is copied from these files, not derived):
 * (main suite, 1198 lines)
 *   pkg/billingexpr/testdata/frontend_simulation.json (the shared frontend contract fixture,
 *     now vendored at assets/billingexpr/testdata/frontend_simulation.json)
 *
 * Grouping follows the original implementation test function names. Tolerances mirror the original implementation: cases that
 * compare with math.Abs(cost-want) > 1e-6 use toBeCloseTo(…, 6), the GLM cases
 * use 10 digits, and cases compared with == or assert.Equal use toBe().
 *
 * NOT transcribed, and why:
 *   - TestCompileCache_SameResult / TestInvalidateCache: they only assert that two
 *     identical calls return identical values. The comparison itself needs no cache
 *     state, so it is kept as a same-value check; the "cache hit vs cache miss"
 *     distinction is not observable through the public TS API.
 * - TestExprHashString_Deterministic: the original implementation test relies on SHA-256 over the
 *     expression bytes; the TS exprHashString uses node:crypto, so equality and
 *     collision-freedom are asserted rather than a fixed digest.
 *   - BenchmarkExprCompile / BenchmarkExprRunCached: benchmarks carry no expected
 *     values, so there is nothing to transcribe.
 * - The `RequestInput.Body []byte` marshalling in
 *     TestFrontendSimulationContract (common.Marshal of a map[string]any): the TS
 *     RequestInput accepts a JSON string, so the fixture bodies are passed directly.
 */

import { describe, it, expect, beforeEach } from '@jest/globals';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  ExprCompileError,
  computeTieredQuota,
  computeTieredQuotaWithRequest,
  compileFromCache,
  emptyTokenParams,
  exprHashString,
  invalidateCache,
  runExpr,
  runExprWithRequest,
  usesFixedPricing,
  type BillingSnapshot,
  type RequestInput,
  type TokenParams,
} from './index';
import { QuotaClampError, quotaRound, quotaRoundStrict, setQuotaClampListener } from '../common/quota-math';

const CLAUDE_EXPR =
  'p <= 200000 ? tier("standard", p * 1.5 + c * 7.5) : tier("long_context", p * 3.0 + c * 11.25)';
const GLM_EXPR = `
(
	p < 32000 && c < 200 ? tier("tier1_short", (p)*2 + c*8) :
	p < 32000 && c >= 200 ? tier("tier2_long_output", (p)*3 + c*14) :
	tier("tier3_long_input", (p)*4 + c*16)
) / 1000000
`;
const CLAUDE_WITH_CACHE_EXPR =
  'p <= 200000 ? tier("standard", p * 1.5 + c * 7.5 + cr * 0.15 + cc * 1.875) : tier("long_context", p * 3.0 + c * 11.25 + cr * 0.3 + cc * 3.75)';
const CLAUDE_CACHE_SPLIT_EXPR =
  'tier("default", p * 1.5 + c * 7.5 + cr * 0.15 + cc * 2.0 + cc1h * 3.0)';
const LEN_TIERED_EXPR =
  'len <= 200000 ? tier("standard", p * 3 + c * 15 + cr * 0.3) : tier("long_context", p * 6 + c * 22.5 + cr * 0.6)';
const FIXED_BRANCH_EXPR =
  '(len <= 32000 ? tier("short", fixed(0.01)) : tier("long", p * 2 + c * 8)) * (param("fast") == true ? 2 : 1)';

/** TokenParams helper: everything unset defaults to 0, exactly like the original implementation's zero struct. */
function tokens(overrides: Partial<TokenParams> = {}): TokenParams {
  return { ...emptyTokenParams(), ...overrides };
}

function request(overrides: Partial<RequestInput> = {}): RequestInput {
  return { headers: {}, body: null, usage: null, ...overrides };
}

/** Mirror of the original implementation's `&billingexpr.BillingSnapshot{.}` literal used across the suite. */
function snapshot(expr: string, overrides: Partial<BillingSnapshot> = {}): BillingSnapshot {
  return {
    billingMode: 'tiered_expr',
    modelName: '',
    exprString: expr,
    exprHash: exprHashString(expr),
    groupRatio: 1.0,
    estimatedPromptTokens: 0,
    estimatedCompletionTokens: 0,
    estimatedQuotaBeforeGroup: 0,
    estimatedQuotaAfterGroup: 0,
    estimatedTier: '',
    quotaPerUnit: 500_000,
    exprVersion: 1,
    ...overrides,
  };
}

beforeEach(() => {
  invalidateCache();
  // The saturation cases below legitimately trip the quota clamp; keep the
  // [quota-clamp] process warnings out of the test output.
  setQuotaClampListener(() => {});
});

// ---------------------------------------------------------------------------
// TestFixedPriceBranches
// ---------------------------------------------------------------------------
describe('TestFixedPriceBranches', () => {
  it.each([
    ['zero usage still charges once', tokens(), 20000, 'short'],
    [
      'fixed branch ignores token prices',
      tokens({ p: 32000, c: 9000, len: 32000 }),
      20000,
      'short',
    ],
    [
      'token branch uses actual usage',
      tokens({ p: 32001, c: 100, len: 32001 }),
      129604,
      'long',
    ],
  ])('%s', (_name, params, wantCost, wantTier) => {
    const [cost, trace] = runExprWithRequest(FIXED_BRANCH_EXPR, params, request({ body: '{"fast":true}' }));
    expect(cost).toBe(wantCost);
    expect(trace.matchedTier).toBe(wantTier);
    expect(trace.requestRules).toHaveLength(1);
    expect(trace.requestRules[0].matched).toBe(true);
  });

  it('a free fixed price costs nothing even with tokens', () => {
    const [cost] = runExpr('tier("free", fixed(0))', tokens({ p: 1000 }));
    expect(cost).toBe(0);
  });

  it.each([-1, 0, 128 + 1])('rejects image_count %i outside 1..128', (count) => {
    let error: unknown;
    try {
      runExprWithRequest('tier("image", fixed(0.04)) * image_count', tokens(), request({ imageCount: count }));
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('image_count');
  });
});

// ---------------------------------------------------------------------------
// TestFixedPriceRejectsInvalidLeavesIncludingUnselectedBranches
// ---------------------------------------------------------------------------
describe('TestFixedPriceRejectsInvalidLeavesIncludingUnselectedBranches', () => {
  it.each([
    'true ? tier("ok", p) : tier("bad", fixed(-0.01))',
    'tier("bad", fixed(p))',
    'tier("bad", fixed(0.01 + 0.02))',
    'tier("bad", fixed(1e308))',
    'tier("bad", fixed(0.01) + p * 2)',
    'tier("bad", p * fixed(0.01))',
    'tier("a", fixed(0.01)) + tier("b", p * 2)',
    'fixed(0.01)',
    'tier("bad", fixed(0.01)) * p',
    'tier("bad", fixed(0.01)) * (param("fast") == true ? -2 : 1)',
  ])('compileFromCache rejects %s', (expression) => {
    expect(() => compileFromCache(expression)).toThrow(ExprCompileError);
  });
});

// ---------------------------------------------------------------------------
// TestFixedPriceQuotaBoundariesAndUnsupportedTaskSnapshots
// ---------------------------------------------------------------------------
describe('TestFixedPriceQuotaBoundariesAndUnsupportedTaskSnapshots', () => {
  it.each([
    ['normal group', 'tier("request", fixed(0.01))', 1.5, 7500, false],
    ['free group', 'tier("request", fixed(0.01))', 0, 0, false],
    ['explicit free price', 'tier("free", fixed(0))', 1, 0, false],
    [
      'oversized price saturates instead of crediting',
      'tier("huge", fixed(1e20))',
      1,
      2147483647,
      true,
    ],
  ])('%s', (_name, expression, groupRatio, wantQuota, clamped) => {
    const snap = snapshot(expression, { groupRatio });
    const result = computeTieredQuota(snap, tokens());
    expect(result.actualQuotaAfterGroup).toBe(wantQuota);
    expect(result.billingUnit).toBe('request');
    expect(result.clamp !== null).toBe(clamped);
    // The original implementation: require.Error / require.NoError on QuotaRoundStrict(before * group).
    if (clamped) {
      expect(() => quotaRoundStrict(result.actualQuotaBeforeGroup * groupRatio)).toThrow(
        QuotaClampError,
      );
    } else {
      expect(() => quotaRoundStrict(result.actualQuotaBeforeGroup * groupRatio)).not.toThrow();
    }

    const taskSnap = snapshot(expression, { groupRatio, taskUsageBilling: true });
    expect(() => computeTieredQuota(taskSnap, tokens())).toThrow(/task usage/);
  });

  it('a short-circuited fixed leaf still marks the expression as fixed-capable', () => {
    const optimized = 'true ? tier("tokens", p) : tier("request", fixed(0.01))';
    expect(usesFixedPricing(optimized)).toBe(true);
    const [, trace] = runExpr(optimized, tokens({ p: 10 }));
    expect(trace.billingUnit).toBe('token');
    expect(trace.fixedPrice).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Claude-style tiers
// ---------------------------------------------------------------------------
describe('TestClaude_StandardTier', () => {
  it('prices 100k prompt + 5k completion at the standard tier', () => {
    const [cost, trace] = runExpr(CLAUDE_EXPR, tokens({ p: 100000, c: 5000 }));
    expect(cost).toBeCloseTo(100000 * 1.5 + 5000 * 7.5, 6);
    expect(trace.matchedTier).toBe('standard');
  });
});

describe('TestClaude_LongContextTier', () => {
  it('switches both input and output prices past 200k', () => {
    const [cost, trace] = runExpr(CLAUDE_EXPR, tokens({ p: 300000, c: 10000 }));
    expect(cost).toBeCloseTo(300000 * 3.0 + 10000 * 11.25, 6);
    expect(trace.matchedTier).toBe('long_context');
  });
});

describe('TestClaude_BoundaryExact', () => {
  it('keeps 200000 prompt tokens in the standard tier', () => {
    const [cost, trace] = runExpr(CLAUDE_EXPR, tokens({ p: 200000, c: 1000 }));
    expect(cost).toBeCloseTo(200000 * 1.5 + 1000 * 7.5, 6);
    expect(trace.matchedTier).toBe('standard');
  });
});

// ---------------------------------------------------------------------------
// GLM-style multi-condition tiers
// ---------------------------------------------------------------------------
describe('TestGLM_Tier1', () => {
  it('short input, short output', () => {
    const [cost, trace] = runExpr(GLM_EXPR, tokens({ p: 15000, c: 100 }));
    expect(cost).toBeCloseTo((15000.0 * 2 + 100.0 * 8) / 1000000, 10);
    expect(trace.matchedTier).toBe('tier1_short');
  });
});

describe('TestGLM_Tier2', () => {
  it('short input, long output', () => {
    const [cost, trace] = runExpr(GLM_EXPR, tokens({ p: 15000, c: 500 }));
    expect(cost).toBeCloseTo((15000.0 * 3 + 500.0 * 14) / 1000000, 10);
    expect(trace.matchedTier).toBe('tier2_long_output');
  });
});

describe('TestGLM_Tier3', () => {
  it('long input falls through', () => {
    const [cost, trace] = runExpr(GLM_EXPR, tokens({ p: 50000, c: 100 }));
    expect(cost).toBeCloseTo((50000.0 * 4 + 100.0 * 16) / 1000000, 10);
    expect(trace.matchedTier).toBe('tier3_long_input');
  });
});

// ---------------------------------------------------------------------------
// Flat-rate expressions and helpers
// ---------------------------------------------------------------------------
describe('TestSimpleExpr_NoTier', () => {
  it('leaves matchedTier empty when tier() is never called', () => {
    const [cost, trace] = runExpr('p * 0.5 + c * 1.0', tokens({ p: 1000, c: 500 }));
    expect(cost).toBeCloseTo(1000 * 0.5 + 500 * 1.0, 6);
    expect(trace.matchedTier).toBe('');
  });
});

describe('TestMathHelpers', () => {
  it('max/min pick per operand', () => {
    const [cost] = runExpr('max(p, c) * 0.5 + min(p, c) * 0.1', tokens({ p: 300, c: 500 }));
    expect(cost).toBeCloseTo(500 * 0.5 + 300 * 0.1, 6);
  });
});

describe('TestCeilFloor', () => {
  it('ceil rounds a token block up', () => {
    const [cost] = runExpr('ceil(p / 1000) * 0.5', tokens({ p: 1500 }));
    expect(cost).toBeCloseTo(Math.ceil(1500.0 / 1000) * 0.5, 6);
  });
});

describe('TestZeroTokens', () => {
  it('a claude expression with no usage is free', () => {
    const [cost] = runExpr(CLAUDE_EXPR, tokens());
    expect(cost).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Request probes
// ---------------------------------------------------------------------------
describe('TestRequestProbeHelpers', () => {
  it('param() doubles the output leg for service_tier=fast', () => {
    const [cost] = runExprWithRequest(
      'p * 0.5 + c * 1.0 * (param("service_tier") == "fast" ? 2 : 1)',
      tokens({ p: 1000, c: 500 }),
      request({ body: '{"service_tier":"fast"}' }),
    );
    expect(cost).toBeCloseTo(1000 * 0.5 + 500 * 1.0 * 2, 6);
  });
});

describe('TestHeaderProbeHelper', () => {
  it('has(header()) matches a beta flag case-insensitively', () => {
    const [cost] = runExprWithRequest(
      'p * 0.5 + c * 1.0 * (has(header("anthropic-beta"), "fast-mode") ? 2 : 1)',
      tokens({ p: 1000, c: 500 }),
      request({ headers: { 'Anthropic-Beta': 'fast-mode-2026-02-01' } }),
    );
    expect(cost).toBeCloseTo(1000 * 0.5 + 500 * 1.0 * 2, 6);
  });
});

describe('TestParamProbeNestedBool', () => {
  it('reads a nested boolean', () => {
    const [cost] = runExprWithRequest(
      'p * (param("stream_options.fast_mode") == true ? 1.5 : 1.0)',
      tokens({ p: 100 }),
      request({ body: '{"stream_options":{"fast_mode":true}}' }),
    );
    expect(cost).toBeCloseTo(150.0, 6);
  });
});

describe('TestParamProbeArrayLength', () => {
  it('# returns the array length', () => {
    const [cost] = runExprWithRequest(
      'p * (param("messages.#") > 20 ? 1.2 : 1.0)',
      tokens({ p: 100 }),
      request({ body: `{"messages":[${Array.from({ length: 21 }, (_, i) => i + 1).join(',')}]}` }),
    );
    expect(cost).toBeCloseTo(120.0, 6);
  });
});

describe('TestRequestProbeMissingFieldReturnsNil', () => {
  it('a missing path compares equal to nil', () => {
    const [cost] = runExprWithRequest(
      'param("missing.value") == nil ? 2 : 1',
      tokens(),
      request({ body: '{"service_tier":"standard"}' }),
    );
    expect(cost).toBe(2);
  });
});

describe('TestRequestProbeMultipleRulesTraceAllFactors', () => {
  it('traces both multipliers in source order', () => {
    const exprStr =
      '(tier("base", p * 2)) * (param("service_tier") == "fast" ? 2 : 1) * (has(header("anthropic-beta"), "fast-mode-2026-02-01") ? 2.5 : 1)';
    const [cost, trace] = runExprWithRequest(
      exprStr,
      tokens({ p: 10 }),
      request({
        headers: { 'Anthropic-Beta': 'fast-mode-2026-02-01' },
        body: '{"service_tier":"fast"}',
      }),
    );
    expect(cost).toBeCloseTo(100, 6);
    expect(trace.matchedTier).toBe('base');
    expect(trace.requestRules).toEqual([
      { cond: 'param("service_tier") == "fast"', multiplier: 2, matched: true },
      { cond: 'has(header("anthropic-beta"), "fast-mode-2026-02-01")', multiplier: 2.5, matched: true },
    ]);
  });
});

describe('TestRequestProbeTraceIncludesUnmatchedFactors', () => {
  it('records a rule that did not match', () => {
    const exprStr =
      '(tier("base", p * 2)) * (param("service_tier") == "fast" ? 2 : 1) * (has(header("anthropic-beta"), "fast-mode") ? 2.5 : 1)';
    const [cost, trace] = runExprWithRequest(
      exprStr,
      tokens({ p: 10 }),
      request({ body: '{"service_tier":"fast"}' }),
    );
    expect(cost).toBeCloseTo(40, 6);
    expect(trace.requestRules).toEqual([
      { cond: 'param("service_tier") == "fast"', multiplier: 2, matched: true },
      { cond: 'has(header("anthropic-beta"), "fast-mode")', multiplier: 2.5, matched: false },
    ]);
  });
});

describe('TestRequestProbeTracePreservesIntegerConditionalType', () => {
  it('keeps the int result of 5 % 2 through the trace callback', () => {
    const [cost, trace] = runExprWithRequest(
      '5 % (param("service_tier") == "fast" ? 2 : 1)',
      tokens(),
      request({ body: '{"service_tier":"fast"}' }),
    );
    expect(cost).toBe(1);
    expect(trace.requestRules).toEqual([
      { cond: 'param("service_tier") == "fast"', multiplier: 2, matched: true },
    ]);
  });
});

describe('TestRequestProbeNonUnitFallbackIsNotTraced', () => {
  it('a fallback other than 1 is not a request rule', () => {
    const [cost, trace] = runExprWithRequest(
      '10 * (param("service_tier") == "fast" ? 2 : 1.5)',
      tokens(),
      request({ body: '{"service_tier":"standard"}' }),
    );
    expect(cost).toBeCloseTo(15, 6);
    expect(trace.requestRules).toEqual([]);
  });
});

describe('TestRequestProbeInternalTraceFunctionIsReserved', () => {
  it('_trace cannot appear in a stored expression', () => {
    expect(() => compileFromCache('_trace(0, true, 5.0)')).toThrow(
      'expr compile error: identifier "_trace" is reserved for internal use',
    );
  });
});

// ---------------------------------------------------------------------------
// QuotaRound (delegated saturation)
// ---------------------------------------------------------------------------
describe('TestQuotaRound', () => {
  it.each([
    [0, 0],
    [0.4, 0],
    [0.5, 1],
    [0.6, 1],
    [1.5, 2],
    [-0.5, -1],
    [-0.6, -1],
    [999.4999, 999],
    [999.5, 1000],
    [1e9 + 0.5, 1e9 + 1],
    [3.6893488147419103e19, 2147483647],
  ])('quotaRound(%j) === %j', (input, want) => {
    expect(quotaRound(input)).toBe(want);
  });
});

// ---------------------------------------------------------------------------
// Compile errors and cache
// ---------------------------------------------------------------------------
describe('TestCompileError', () => {
  it('rejects unparseable syntax', () => {
    expect(() => runExpr('invalid +-+ syntax', tokens())).toThrow();
  });
});

describe('TestCompileCache_SameResult', () => {
  it('returns the same value on the second run', () => {
    const [r1] = runExpr('p * 0.5', tokens({ p: 100 }));
    const [r2] = runExpr('p * 0.5', tokens({ p: 100 }));
    expect(r1).toBe(r2);
    expect(r1).toBe(50);
  });
});

describe('TestInvalidateCache', () => {
  it('produces the same value before and after invalidation', () => {
    invalidateCache();
    const [r1] = runExpr('p * 0.5', tokens({ p: 100 }));
    invalidateCache();
    const [r2] = runExpr('p * 0.5', tokens({ p: 100 }));
    expect(r1).toBe(r2);
  });
});

describe('TestExprHashString_Deterministic', () => {
  it('is stable per expression and differs across expressions', () => {
    const h1 = exprHashString('p * 0.5');
    const h2 = exprHashString('p * 0.5');
    const h3 = exprHashString('p * 0.6');
    expect(h1).toBe(h2);
    expect(h1).not.toBe(h3);
  });
});

// ---------------------------------------------------------------------------
// Cache variables
// ---------------------------------------------------------------------------
describe('TestCachePresent_StandardTier', () => {
  it('prices read and write cache tokens', () => {
    const [cost, trace] = runExpr(
      CLAUDE_WITH_CACHE_EXPR,
      tokens({ p: 100000, c: 5000, cr: 50000, cc: 10000 }),
    );
    expect(cost).toBeCloseTo(100000 * 1.5 + 5000 * 7.5 + 50000 * 0.15 + 10000 * 1.875, 6);
    expect(trace.matchedTier).toBe('standard');
  });
});

describe('TestCachePresent_LongContextTier', () => {
  it('uses the long-context cache prices', () => {
    const [cost, trace] = runExpr(
      CLAUDE_WITH_CACHE_EXPR,
      tokens({ p: 300000, c: 10000, cr: 100000, cc: 20000 }),
    );
    expect(cost).toBeCloseTo(300000 * 3.0 + 10000 * 11.25 + 100000 * 0.3 + 20000 * 3.75, 6);
    expect(trace.matchedTier).toBe('long_context');
  });
});

describe('TestCacheAbsent_ZeroCacheTokens', () => {
  it('treats unset cache fields as zero', () => {
    const [cost, trace] = runExpr(CLAUDE_WITH_CACHE_EXPR, tokens({ p: 100000, c: 5000 }));
    expect(cost).toBeCloseTo(100000 * 1.5 + 5000 * 7.5, 6);
    expect(trace.matchedTier).toBe('standard');
  });
});

describe('TestMixedCacheFields', () => {
  it('prices cc and cc1h separately', () => {
    const [cost] = runExpr(
      CLAUDE_CACHE_SPLIT_EXPR,
      tokens({ p: 100000, c: 5000, cr: 10000, cc: 5000, cc1h: 2000 }),
    );
    expect(cost).toBeCloseTo(100000 * 1.5 + 5000 * 7.5 + 10000 * 0.15 + 5000 * 2.0 + 2000 * 3.0, 6);
  });
});

describe('TestMixedCacheFields_AllCacheZero', () => {
  it('falls back to the plain input/output prices', () => {
    const [cost] = runExpr(CLAUDE_CACHE_SPLIT_EXPR, tokens({ p: 100000, c: 5000 }));
    expect(cost).toBeCloseTo(100000 * 1.5 + 5000 * 7.5, 6);
  });
});

describe('TestBackwardCompat_OldExprWithTokenParams', () => {
  it('ignores cache fields the expression never references', () => {
    const [cost, trace] = runExpr(CLAUDE_EXPR, tokens({ p: 100000, c: 5000, cr: 99999, cc: 88888 }));
    expect(cost).toBeCloseTo(100000 * 1.5 + 5000 * 7.5, 6);
    expect(trace.matchedTier).toBe('standard');
  });
});

// ---------------------------------------------------------------------------
// Settlement
// ---------------------------------------------------------------------------
describe('TestComputeTieredQuota_Basic', () => {
  it('crosses from the estimated standard tier into long_context', () => {
    const snap = snapshot(CLAUDE_EXPR, {
      groupRatio: 1.0,
      estimatedPromptTokens: 100000,
      estimatedCompletionTokens: 5000,
      estimatedQuotaBeforeGroup: ((100000 * 1.5 + 5000 * 7.5) / 1_000_000) * 500_000,
      estimatedQuotaAfterGroup: quotaRound(((100000 * 1.5 + 5000 * 7.5) / 1_000_000) * 500_000),
      estimatedTier: 'standard',
    });
    const result = computeTieredQuota(snap, tokens({ p: 300000, c: 10000 }));
    const wantBefore = ((300000 * 3.0 + 10000 * 11.25) / 1_000_000) * 500_000;
    expect(result.actualQuotaBeforeGroup).toBeCloseTo(wantBefore, 6);
    expect(result.matchedTier).toBe('long_context');
    expect(result.crossedTier).toBe(true);
  });
});

describe('TestComputeTieredQuota_SameTier', () => {
  it('applies the group ratio without crossing tiers', () => {
    const snap = snapshot(CLAUDE_EXPR, {
      groupRatio: 1.5,
      estimatedPromptTokens: 50000,
      estimatedCompletionTokens: 1000,
      estimatedQuotaBeforeGroup: ((50000 * 1.5 + 1000 * 7.5) / 1_000_000) * 500_000,
      estimatedQuotaAfterGroup: quotaRound(((50000 * 1.5 + 1000 * 7.5) / 1_000_000) * 500_000 * 1.5),
      estimatedTier: 'standard',
    });
    const result = computeTieredQuota(snap, tokens({ p: 80000, c: 2000 }));
    const wantBefore = ((80000 * 1.5 + 2000 * 7.5) / 1_000_000) * 500_000;
    expect(result.actualQuotaAfterGroup).toBe(quotaRound(wantBefore * 1.5));
    expect(result.crossedTier).toBe(false);
  });
});

describe('TestComputeTieredQuota_WithCache', () => {
  it('settles cache reads and writes in the estimated tier', () => {
    const snap = snapshot(CLAUDE_WITH_CACHE_EXPR, {
      groupRatio: 1.0,
      estimatedPromptTokens: 100000,
      estimatedCompletionTokens: 5000,
      estimatedQuotaBeforeGroup: ((100000 * 1.5 + 5000 * 7.5) / 1_000_000) * 500_000,
      estimatedQuotaAfterGroup: quotaRound(((100000 * 1.5 + 5000 * 7.5) / 1_000_000) * 500_000),
      estimatedTier: 'standard',
    });
    const result = computeTieredQuota(snap, tokens({ p: 100000, c: 5000, cr: 50000, cc: 10000 }));
    const wantBefore =
      ((100000 * 1.5 + 5000 * 7.5 + 50000 * 0.15 + 10000 * 1.875) / 1_000_000) * 500_000;
    expect(result.actualQuotaBeforeGroup).toBeCloseTo(wantBefore, 6);
    expect(result.matchedTier).toBe('standard');
    expect(result.crossedTier).toBe(false);
  });
});

describe('TestComputeTieredQuota_WithCacheCrossTier', () => {
  it('re-tiers and re-prices cache tokens', () => {
    const snap = snapshot(CLAUDE_WITH_CACHE_EXPR, {
      groupRatio: 2.0,
      estimatedPromptTokens: 100000,
      estimatedCompletionTokens: 5000,
      estimatedQuotaBeforeGroup: ((100000 * 1.5 + 5000 * 7.5) / 1_000_000) * 500_000,
      estimatedQuotaAfterGroup: quotaRound(((100000 * 1.5 + 5000 * 7.5) / 1_000_000) * 500_000 * 2.0),
      estimatedTier: 'standard',
    });
    const result = computeTieredQuota(snap, tokens({ p: 300000, c: 10000, cr: 50000, cc: 10000 }));
    const wantBefore =
      ((300000 * 3.0 + 10000 * 11.25 + 50000 * 0.3 + 10000 * 3.75) / 1_000_000) * 500_000;
    expect(result.actualQuotaBeforeGroup).toBeCloseTo(wantBefore, 6);
    expect(result.actualQuotaAfterGroup).toBe(quotaRound(wantBefore * 2.0));
    expect(result.crossedTier).toBe(true);
  });
});

describe('TestComputeTieredQuota_BasicSettlement', () => {
  it('converts 5000 expression units to 2500 quota at 500k per unit', () => {
    const exprStr = 'tier("default", p + c)';
    const result = computeTieredQuota(snapshot(exprStr), tokens({ p: 3000, c: 2000 }));
    expect(result.actualQuotaBeforeGroup).toBeCloseTo(2500, 6);
    expect(result.actualQuotaAfterGroup).toBe(2500);
    expect(result.matchedTier).toBe('default');
  });
});

describe('TestComputeTieredQuota_WithGroupRatio', () => {
  it('doubles the settled quota', () => {
    const exprStr = 'tier("default", p + c)';
    const result = computeTieredQuota(snapshot(exprStr, { groupRatio: 2.0 }), tokens({ p: 1000, c: 500 }));
    expect(result.actualQuotaAfterGroup).toBe(1500);
  });
});

describe('TestComputeTieredQuota_ZeroTokens', () => {
  it('settles to zero', () => {
    const exprStr = 'tier("default", p * 2 + c * 10)';
    const result = computeTieredQuota(snapshot(exprStr), tokens());
    expect(result.actualQuotaAfterGroup).toBe(0);
  });
});

describe('TestComputeTieredQuota_RoundingEdge', () => {
  it('rounds 0.75 up to 1', () => {
    const exprStr = 'tier("default", p * 0.5)';
    const result = computeTieredQuota(snapshot(exprStr), tokens({ p: 3 }));
    expect(result.actualQuotaAfterGroup).toBe(1);
  });
});

describe('TestComputeTieredQuota_RoundingEdgeDown', () => {
  it('rounds 0.6 up to 1', () => {
    const exprStr = 'tier("default", p * 0.4)';
    const result = computeTieredQuota(snapshot(exprStr), tokens({ p: 3 }));
    expect(result.actualQuotaAfterGroup).toBe(1);
  });
});

describe('TestComputeTieredQuotaWithRequest_ProbeAffectsQuota', () => {
  const exprStr = 'param("fast") == true ? tier("fast", p * 4) : tier("normal", p * 2)';

  it('without a request body settles the normal tier', () => {
    const result = computeTieredQuota(
      snapshot(exprStr, { estimatedTier: 'normal' }),
      tokens({ p: 1000 }),
    );
    expect(result.actualQuotaAfterGroup).toBe(1000);
  });

  it('with fast=true settles the fast tier and reports the crossing', () => {
    const result = computeTieredQuotaWithRequest(
      snapshot(exprStr, { estimatedTier: 'normal' }),
      tokens({ p: 1000 }),
      request({ body: '{"fast":true}' }),
    );
    expect(result.actualQuotaAfterGroup).toBe(2000);
    expect(result.crossedTier).toBe(true);
  });
});

describe('TestComputeTieredQuota_BoundaryTierCrossing', () => {
  const exprStr = 'p <= 100000 ? tier("small", p * 1) : tier("large", p * 2)';
  const snap = () => snapshot(exprStr, { estimatedTier: 'small' });

  it('stays in small at the boundary', () => {
    const result = computeTieredQuota(snap(), tokens({ p: 100000 }));
    expect(result.matchedTier).toBe('small');
    expect(result.actualQuotaAfterGroup).toBe(50000);
  });

  it('crosses into large one token past the boundary', () => {
    const result = computeTieredQuota(snap(), tokens({ p: 100001 }));
    expect(result.matchedTier).toBe('large');
    expect(result.actualQuotaAfterGroup).toBe(100001);
    expect(result.crossedTier).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Time functions
// ---------------------------------------------------------------------------
describe('TestTimeFunctions_ValidTimezone', () => {
  it('hour("UTC") is always in range', () => {
    const [cost] = runExpr('tier("default", p) * (hour("UTC") >= 0 ? 1 : 1)', tokens({ p: 100 }));
    expect(cost).toBe(100);
  });
});

describe('TestTimeFunctions_AllFunctionsCompile', () => {
  it('hour/minute/weekday/month/day all evaluate', () => {
    const exprStr =
      'tier("default", p) * (hour("Asia/Shanghai") >= 0 ? 1 : 1) * (minute("UTC") >= 0 ? 1 : 1) * (weekday("UTC") >= 0 ? 1 : 1) * (month("UTC") >= 1 ? 1 : 1) * (day("UTC") >= 1 ? 1 : 1)';
    const [cost] = runExpr(exprStr, tokens({ p: 500 }));
    expect(cost).toBe(500);
  });
});

describe('TestTimeFunctions_InvalidTimezone', () => {
  it('an unknown zone falls back to UTC', () => {
    const [cost] = runExpr('tier("default", p) * (hour("Invalid/Zone") >= 0 ? 1 : 2)', tokens({ p: 100 }));
    expect(cost).toBe(100);
  });
});

describe('TestTimeFunctions_EmptyTimezone', () => {
  it('an empty zone means UTC', () => {
    const [cost] = runExpr('tier("default", p) * (hour("") >= 0 ? 1 : 2)', tokens({ p: 100 }));
    expect(cost).toBe(100);
  });
});

describe('TestTimeFunctions_NightDiscountPattern', () => {
  it('yields either the base or the half-price result', () => {
    const [cost] = runExpr(
      'tier("default", p * 2 + c * 10) * (hour("UTC") >= 21 || hour("UTC") < 6 ? 0.5 : 1)',
      tokens({ p: 1000, c: 500 }),
    );
    expect([7000, 3500]).toContain(cost);
  });
});

describe('TestTimeFunctions_WeekdayRange', () => {
  it('weekday is always 0..6', () => {
    const [cost] = runExpr(
      'tier("default", p) * (weekday("UTC") >= 0 && weekday("UTC") <= 6 ? 1 : 999)',
      tokens({ p: 100 }),
    );
    expect(cost).toBe(100);
  });
});

describe('TestTimeFunctions_MonthDayPattern', () => {
  it('the Jan-1 discount is either applied or not', () => {
    const [cost] = runExpr(
      'tier("default", p) * (month("Asia/Shanghai") == 1 && day("Asia/Shanghai") == 1 ? 0.5 : 1)',
      tokens({ p: 1000 }),
    );
    expect([1000, 500]).toContain(cost);
  });
});

// ---------------------------------------------------------------------------
// Image and audio token variables
// ---------------------------------------------------------------------------
describe('TestImageTokenVariable', () => {
  it('prices img tokens alongside text', () => {
    const [cost] = runExpr('tier("base", p * 2 + c * 10 + img * 5)', tokens({ p: 1000, c: 500, img: 200 }));
    expect(cost).toBeCloseTo(8000, 6);
  });
});

describe('TestAudioTokenVariables', () => {
  it('prices ai and ao tokens', () => {
    const [cost] = runExpr('tier("base", p * 2 + c * 10 + ai * 50 + ao * 100)', tokens({ p: 1000, c: 500, ai: 100, ao: 50 }));
    expect(cost).toBeCloseTo(17000, 6);
  });
});

describe('TestImageAudioVariables', () => {
  it('mixes image and audio legs', () => {
    const [cost] = runExpr('tier("base", p * 1 + img * 3 + ai * 5 + ao * 10)', tokens({ p: 100, img: 50, ai: 20, ao: 10 }));
    expect(cost).toBeCloseTo(450, 6);
  });
});

describe('TestImageAudioZero', () => {
  it('defaults img/ai/ao to zero', () => {
    const [cost] = runExpr('tier("base", p * 2 + img * 5 + ai * 50 + ao * 100)', tokens({ p: 1000 }));
    expect(cost).toBeCloseTo(2000, 6);
  });
});

// ---------------------------------------------------------------------------
// len variable
// ---------------------------------------------------------------------------
describe('TestLen_StandardTier', () => {
  it('tiers on context length, not on billable prompt tokens', () => {
    const [cost, trace] = runExpr(LEN_TIERED_EXPR, tokens({ p: 80000, c: 5000, len: 100000, cr: 20000 }));
    expect(cost).toBeCloseTo(80000 * 3 + 5000 * 15 + 20000 * 0.3, 6);
    expect(trace.matchedTier).toBe('standard');
  });
});

describe('TestLen_LongContextTier', () => {
  it('takes the long-context tier when len exceeds 200k', () => {
    const [cost, trace] = runExpr(LEN_TIERED_EXPR, tokens({ p: 50000, c: 5000, len: 300000, cr: 250000 }));
    expect(cost).toBeCloseTo(50000 * 6 + 5000 * 22.5 + 250000 * 0.6, 6);
    expect(trace.matchedTier).toBe('long_context');
  });
});

describe('TestLen_BoundaryExact', () => {
  it('len 200000 stays standard', () => {
    const [, trace] = runExpr(LEN_TIERED_EXPR, tokens({ p: 100000, c: 1000, len: 200000, cr: 100000 }));
    expect(trace.matchedTier).toBe('standard');
  });
});

describe('TestLen_BoundaryPlusOne', () => {
  it('len 200001 crosses to long_context', () => {
    const [, trace] = runExpr(LEN_TIERED_EXPR, tokens({ p: 100000, c: 1000, len: 200001, cr: 100001 }));
    expect(trace.matchedTier).toBe('long_context');
  });
});

describe('TestLen_ZeroDefaultsToZero', () => {
  it('unset len is 0, which is standard', () => {
    const [, trace] = runExpr(LEN_TIERED_EXPR, tokens({ p: 1000, c: 500 }));
    expect(trace.matchedTier).toBe('standard');
  });
});

// ---------------------------------------------------------------------------
// TestFrontendSimulationContract — shared fixture with the frontend simulator
// ---------------------------------------------------------------------------
interface FixtureCase {
  name: string;
  expression: string;
  tokens?: Partial<TokenParams>;
  body?: Record<string, unknown>;
  headers?: Record<string, string>;
  usage?: Record<string, unknown>;
  cost: number;
  tier: string;
  multipliers?: number[];
  matched?: boolean[];
  billingUnit?: 'token' | 'request' | '';
  fixedPrice?: number | null;
  imageCount?: number | null;
}

/**
 * The frontend contract fixture is vendored beside the server now, so the test
 * no longer reaches into the original implementation tree. Absolute fallbacks keep the check
 * runnable from any working directory.
 */
const FIXTURE_CANDIDATES = [
  path.resolve(__dirname, '../../assets/billingexpr/testdata/frontend_simulation.json'),
  path.resolve(process.cwd(), 'assets/billingexpr/testdata/frontend_simulation.json'),
  path.resolve(process.cwd(), 'server-node/assets/billingexpr/testdata/frontend_simulation.json'),
];

function loadFixture(): FixtureCase[] {
  for (const file of FIXTURE_CANDIDATES) {
    if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8')) as FixtureCase[];
  }
  throw new Error(`frontend_simulation.json not found in ${FIXTURE_CANDIDATES.join(', ')}`);
}

describe('TestFrontendSimulationContract', () => {
  const cases = loadFixture();
  it.each(cases.map((c) => [c.name, c] as const))('%s', (_name, tc) => {
    const [cost, trace] = runExprWithRequest(tc.expression, tokens(tc.tokens ?? {}), {
      headers: tc.headers ?? {},
      body: tc.body === undefined ? null : JSON.stringify(tc.body),
      usage: tc.usage ?? null,
      imageCount: tc.imageCount ?? null,
    });
    expect(Math.abs(cost - tc.cost)).toBeLessThanOrEqual(1e-9);
    expect(trace.matchedTier).toBe(tc.tier);
    if (tc.imageCount !== undefined && tc.imageCount !== null) {
      expect(trace.imageCount).toBe(tc.imageCount);
    }
    if (tc.billingUnit !== undefined && tc.billingUnit !== '') {
      expect(trace.billingUnit).toBe(tc.billingUnit);
      if (tc.fixedPrice === undefined || tc.fixedPrice === null) {
        expect(trace.fixedPrice ?? null).toBeNull();
      } else {
        expect(trace.fixedPrice).toBe(tc.fixedPrice);
      }
    }
    const wantRules = tc.multipliers ?? [];
    expect(trace.requestRules).toHaveLength(wantRules.length);
    wantRules.forEach((multiplier, i) => {
      expect(trace.requestRules[i].multiplier).toBe(multiplier);
      expect(trace.requestRules[i].matched).toBe((tc.matched ?? [])[i]);
    });
  });
});
