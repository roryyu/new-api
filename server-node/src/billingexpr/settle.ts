/**
 * Port of `pkg/billingexpr/settle.go`.
 */

import { quotaRoundChecked } from '../common/quota-math';
import { usedVarsByHash, usesFixedPricingByHash } from './compile';
import { runExprByHashWithRequest } from './run';
import type { BillingSnapshot, RequestInput, TieredResult, TokenParams } from './types';

/**
 * Converts raw expression output to quota based on the snapshot's conversion
 * rule. This is the central dispatch point for future versions that may use a
 * different formula.
 */
export function quotaConversion(exprOutput: number, snap: BillingSnapshot): number {
  if (snap.taskUsageBilling === true) return exprOutput * snap.quotaPerUnit;
  switch (snap.exprVersion) {
    default:
      // v1: coefficients are USD per 1M tokens.
      return (exprOutput / 1_000_000) * snap.quotaPerUnit;
  }
}

export function computeTieredQuota(snap: BillingSnapshot, params: TokenParams): TieredResult {
  return computeTieredQuotaWithRequest(snap, params, { headers: {}, body: null, usage: null });
}

export function computeTieredQuotaWithRequest(
  snap: BillingSnapshot,
  params: TokenParams,
  request: RequestInput,
): TieredResult {
  if (snap.taskUsageBilling === true && usesFixedPricingByHash(snap.exprString, snap.exprHash)) {
    throw new Error('fixed pricing is not supported for task usage expressions');
  }

  const [cost, trace] = runExprByHashWithRequest(snap.exprString, snap.exprHash, params, request);

  const quotaBeforeGroup = quotaConversion(cost, snap);
  const [afterGroup, clamp] = quotaRoundChecked(quotaBeforeGroup * snap.groupRatio);
  const crossed = trace.matchedTier !== snap.estimatedTier;

  const result: TieredResult = {
    billingUnit: trace.billingUnit,
    actualQuotaBeforeGroup: quotaBeforeGroup,
    actualQuotaAfterGroup: afterGroup,
    matchedTier: trace.matchedTier,
    requestRules: trace.requestRules,
    crossedTier: crossed,
    clamp,
  };
  if (trace.imageCount !== undefined) result.imageCount = trace.imageCount;
  if (trace.fixedPrice !== undefined) result.fixedPrice = trace.fixedPrice;
  if (
    trace.billingUnit === 'token' &&
    usedVarsByHash(snap.exprString, snap.exprHash)?.has('img_cr') === true
  ) {
    result.billingTokens = params;
  }
  return result;
}
