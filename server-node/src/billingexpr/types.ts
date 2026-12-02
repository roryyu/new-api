/**
 * Port of `pkg/billingexpr/types.go`.
 */

import { createHash } from 'node:crypto';
import type { QuotaClamp } from '../common/quota-math';

export interface RequestInput {
  headers: Record<string, string>;
  /** Raw request body bytes; `param()` reads JSON paths out of it. */
  body: Buffer | string | null;
  usage: Record<string, unknown> | null;
  /**
   * A validated billing quantity, separate from the frozen request's `n`.
   * Settlement replaces it with the actual returned count.
   */
  imageCount?: number | null;
}

export const EMPTY_REQUEST_INPUT: RequestInput = { headers: {}, body: null, usage: null };

/**
 * All token dimensions passed into an evaluation. Fields beyond `p` and `c`
 * default to 0, so cache-unaware expressions keep working unchanged.
 */
export interface TokenParams {
  /** Prompt tokens (text); auto-excludes separately priced sub-categories. */
  p: number;
  /** Completion tokens (text); auto-excludes separately priced sub-categories. */
  c: number;
  /**
   * Total input context length for tier conditions. Never reduced by
   * sub-category exclusion.
   */
  len: number;
  /** Cache read (hit) tokens. */
  cr: number;
  /** Cache creation tokens (Claude 5-min / OpenAI 30-min / generic). */
  cc: number;
  /** Cache creation tokens with a 1-hour TTL (Claude). */
  cc1h: number;
  /** Cache creation tokens with a 12-hour TTL (OpenAI). */
  cc12h: number;
  /** Image input tokens. */
  img: number;
  /** Image cache read tokens, separated only when explicitly priced. */
  imgCr: number;
  /** Image output tokens. */
  imgO: number;
  /** Audio input tokens. */
  ai: number;
  /** Audio output tokens. */
  ao: number;
}

export function emptyTokenParams(): TokenParams {
  return {
    p: 0,
    c: 0,
    len: 0,
    cr: 0,
    cc: 0,
    cc1h: 0,
    cc12h: 0,
    img: 0,
    imgCr: 0,
    imgO: 0,
    ai: 0,
    ao: 0,
  };
}

export interface RequestRuleTrace {
  cond: string;
  multiplier: number;
  matched: boolean;
}

export type BillingUnit = 'token' | 'request';

/** Side-channel info captured while an expression runs. */
export interface TraceResult {
  imageCount?: number;
  billingUnit: BillingUnit;
  fixedPrice?: number;
  matchedTier: string;
  requestRules: RequestRuleTrace[];
  cost: number;
}

/**
 * Billing state captured at pre-consume time. Expression and request fields
 * stay frozen; group-dependent fields are refreshed before an auto-group retry
 * and before settlement. Fully serializable.
 */
export interface BillingSnapshot {
  estimatedImageCount?: number | null;
  billingMode: string;
  modelName: string;
  exprString: string;
  exprHash: string;
  groupRatio: number;
  estimatedPromptTokens: number;
  estimatedCompletionTokens: number;
  /** Reservation only; absent in older snapshots means 1. */
  preConsumeMultiplier?: number;
  estimatedQuotaBeforeGroup: number;
  estimatedQuotaAfterGroup: number;
  estimatedTier: string;
  estimatedBillingUnit?: BillingUnit;
  estimatedFixedPrice?: number | null;
  quotaPerUnit: number;
  exprVersion: number;
  taskUsageBilling?: boolean;
  usageFacts?: Record<string, unknown> | null;
}

/** Everything needed after running tiered settlement. */
export interface TieredResult {
  /**
   * Actual normalized inputs for successful token billing that explicitly
   * references `img_cr`. Logs serialize these through the shared injection
   * path, not as extra snapshot state.
   */
  billingTokens?: TokenParams;
  imageCount?: number;
  billingUnit: BillingUnit;
  fixedPrice?: number;
  actualQuotaBeforeGroup: number;
  actualQuotaAfterGroup: number;
  matchedTier: string;
  requestRules: RequestRuleTrace[];
  crossedTier: boolean;
  /** Nil/absent when no clamping occurred. */
  clamp: QuotaClamp | null;
}

/** SHA-256 hex digest of an expression string, matching the Go gateway. */
export function exprHashString(expr: string): string {
  return createHash('sha256').update(expr, 'utf8').digest('hex');
}
