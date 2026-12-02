import { quotaFromDecimalChecked, type QuotaClamp, MAX_QUOTA } from '../common/quota-math';
import { sysError } from '../common/sys-log';
import type { TokenParams } from '../billingexpr/types';
import {
  cacheCreationTokensTotal,
  cacheWrite12hTokens,
  emptyInputTokenDetails,
  emptyOutputTokenDetails,
  emptyUsage,
} from '../relaykit/dto/billing-usage';
import type { InputTokenDetails, OutputTokenDetails, Usage } from '../relaykit/dto/openai-response';
import { usageFromJson } from '../relaykit/dto/usage-merge';
import type { LegacyPricing } from '../setting/ratio-setting/pricing';

export function upstreamUsageFromJson(value: unknown): Usage {
  const usage = usageFromJson(value);
  if (usage.promptTokens === 0 && usage.inputTokens > 0) usage.promptTokens = usage.inputTokens;
  if (usage.completionTokens === 0 && usage.outputTokens > 0) usage.completionTokens = usage.outputTokens;
  if (usage.inputTokens === 0 && usage.promptTokens > 0) usage.inputTokens = usage.promptTokens;
  if (usage.outputTokens === 0 && usage.completionTokens > 0) usage.outputTokens = usage.completionTokens;
  if (usage.totalTokens === 0) usage.totalTokens = usage.promptTokens + usage.completionTokens;
  return usage;
}

export function parseOpenAIUsage(value: unknown): Usage | null {
  if (!isRecord(value)) return null;
  const usage = emptyUsage();
  usage.promptTokens = tokenCount(value.prompt_tokens ?? value.input_tokens);
  usage.inputTokens = tokenCount(value.input_tokens ?? value.prompt_tokens);
  usage.completionTokens = tokenCount(value.completion_tokens ?? value.output_tokens);
  usage.outputTokens = tokenCount(value.output_tokens ?? value.completion_tokens);
  usage.totalTokens = tokenCount(value.total_tokens) || usage.promptTokens + usage.completionTokens;
  usage.promptCacheHitTokens = tokenCount(value.prompt_cache_hit_tokens);
  usage.promptTokensDetails = parseInputDetails(value.prompt_tokens_details);
  usage.completionTokenDetails = parseOutputDetails(value.completion_tokens_details);
  usage.inputTokensDetails = isRecord(value.input_tokens_details)
    ? parseInputDetails(value.input_tokens_details)
    : undefined;
  usage.outputTokensDetails = isRecord(value.output_tokens_details)
    ? parseOutputDetails(value.output_tokens_details)
    : undefined;
  if (usage.promptTokensDetails.cachedTokens === 0) {
    usage.promptTokensDetails.cachedTokens = usage.promptCacheHitTokens;
  }
  mergeInputDetails(usage.promptTokensDetails, usage.inputTokensDetails);
  mergeOutputDetails(usage.completionTokenDetails, usage.outputTokensDetails);
  return usage;
}

export function buildTieredTokenParams(
  usage: Usage,
  usedVars: ReadonlySet<string>,
  isClaudeUsageSemantic = false,
): TokenParams {
  let p = usage.promptTokens;
  let c = usage.completionTokens;
  let cr = usage.promptTokensDetails.cachedTokens;
  let cc = cacheCreationTokensTotal(usage.promptTokensDetails);
  let cc1h = 0;
  let cc12h = 0;
  if (usage.usageSemantic === 'anthropic') {
    const total = cc;
    const remaining = Math.max(total - usage.claudeCacheCreation5mTokens - usage.claudeCacheCreation1hTokens, 0);
    cc = usage.claudeCacheCreation5mTokens + remaining;
    cc1h = Math.min(usage.claudeCacheCreation1hTokens, total);
  }

  let img = usage.promptTokensDetails.imageTokens;
  let imgCr = 0;
  if (usedVars.has('img_cr') && !isClaudeUsageSemantic) {
    const details = usage.promptTokensDetails.cachedTokensDetails;
    if (details?.imageTokens !== null && details?.imageTokens !== undefined) {
      const cachedImage = details.imageTokens;
      let valid =
        cachedImage >= 0 &&
        cr >= cachedImage &&
        img >= cachedImage &&
        cr <= p &&
        img <= p - (cr - cachedImage);
      let remaining = cr - cachedImage;
      for (const count of [details.textTokens, details.audioTokens]) {
        if (count === null || count === undefined) continue;
        if (count < 0 || count > remaining) {
          valid = false;
          break;
        }
        remaining -= count;
      }
      if (valid) {
        imgCr = cachedImage;
        cr -= imgCr;
        img -= imgCr;
      } else {
        sysError('invalid image cache token breakdown; using aggregate cache billing');
      }
    }
  }
  const ai = usage.promptTokensDetails.audioTokens;
  const imgO = usage.completionTokenDetails.imageTokens;
  const ao = usage.completionTokenDetails.audioTokens;
  const len = isClaudeUsageSemantic ? p + cr + cc + cc1h : p;

  if (isClaudeUsageSemantic) {
    if (!usedVars.has('cr')) p += cr;
    if (!usedVars.has('cc1h')) {
      cc += cc1h * (6 / 3.75);
      cc1h = 0;
    }
    if (!usedVars.has('cc')) {
      p += cc;
      cc = 0;
    }
  } else {
    if (usedVars.has('cr')) p -= cr;
    cc12h = cacheWrite12hTokens(usage.promptTokensDetails);
    cc -= cc12h;
    let ccTokens = cc;
    if (usedVars.has('cc12h')) p -= cc12h;
    else {
      ccTokens += cc12h;
      cc += cc12h * 2;
      cc12h = 0;
    }
    if (usedVars.has('cc')) p -= ccTokens;
    else {
      p += cc - ccTokens;
      cc = 0;
    }
    if (usedVars.has('cc1h')) p -= cc1h;
    if (usedVars.has('img')) p -= img;
    if (usedVars.has('img_cr')) p -= imgCr;
    if (usedVars.has('ai')) p -= ai;
    if (usedVars.has('img_o')) c -= imgO;
    if (usedVars.has('ao')) c -= ao;
  }
  return {
    p: Math.max(p, 0),
    c: Math.max(c, 0),
    len,
    cr,
    cc,
    cc1h,
    cc12h,
    img,
    imgCr,
    imgO,
    ai,
    ao,
  };
}

export interface LegacyCharge {
  quota: number;
  clamp: QuotaClamp | null;
  promptTokens: number;
  completionTokens: number;
}

export function legacyCharge(
  usage: Usage | null,
  pricing: LegacyPricing,
  groupRatio: number,
  perRequestPrice: number | null = null,
  audioBilling = false,
): LegacyCharge {
  const actual = usage ?? {
    ...emptyUsage(),
    promptTokens: 0,
    totalTokens: 0,
  };
  const cacheRead = actual.promptTokensDetails.cachedTokens;
  const cacheCreation = cacheCreationTokensTotal(actual.promptTokensDetails);
  const anthropic = actual.usageSemantic === 'anthropic';
  const prompt = anthropic
    ? actual.promptTokens
    : Math.max(actual.promptTokens - cacheRead - cacheCreation - actual.promptTokensDetails.imageTokens, 0);
  const weightedPrompt = anthropic
    ? prompt +
      cacheRead * pricing.cacheRatio +
      Math.max(cacheCreation - actual.claudeCacheCreation5mTokens - actual.claudeCacheCreation1hTokens, 0) *
        pricing.createCacheRatio +
      actual.claudeCacheCreation5mTokens * pricing.createCacheRatio +
      actual.claudeCacheCreation1hTokens * pricing.createCacheRatio * (6 / 3.75)
    : prompt +
      cacheRead * pricing.cacheRatio +
      (cacheCreation - cacheWrite12hTokens(actual.promptTokensDetails)) * pricing.createCacheRatio +
      cacheWrite12hTokens(actual.promptTokensDetails) * pricing.createCacheRatio * 2 +
      actual.promptTokensDetails.imageTokens * pricing.imageRatio;
  const inputAudioTokens = actual.promptTokensDetails.audioTokens;
  const outputAudioTokens = actual.completionTokenDetails.audioTokens;
  const audioCharge =
    audioBilling &&
    perRequestPrice === null &&
    inputAudioTokens + outputAudioTokens > 0
      ? (actual.promptTokensDetails.textTokens +
          actual.completionTokenDetails.textTokens * pricing.completionRatio +
          inputAudioTokens * pricing.audioRatio +
          outputAudioTokens * pricing.audioRatio * pricing.audioCompletionRatio) *
        pricing.modelRatio *
        groupRatio
      : null;
  const raw =
    perRequestPrice === null
      ? (audioCharge ??
        ((weightedPrompt + actual.completionTokens * pricing.completionRatio) *
          pricing.modelRatio *
          groupRatio))
      : perRequestPrice * 500_000 * groupRatio;
  const billable =
    actual.totalTokens > 0 ||
    actual.promptTokens > 0 ||
    actual.completionTokens > 0 ||
    (anthropic &&
      (cacheRead > 0 ||
        cacheCreation > 0 ||
        actual.claudeCacheCreation5mTokens > 0 ||
        actual.claudeCacheCreation1hTokens > 0));
  const [quota, clamp] = quotaFromDecimalChecked(!billable && perRequestPrice === null ? 0 : raw);
  const ratio = pricing.modelRatio * groupRatio;
  return {
    quota: !billable && perRequestPrice === null ? 0 : ratio !== 0 && quota === 0 ? 1 : quota,
    clamp,
    promptTokens: actual.promptTokens,
    completionTokens: actual.completionTokens,
  };
}

function parseInputDetails(value: unknown): InputTokenDetails {
  const details = emptyInputTokenDetails();
  if (!isRecord(value)) return details;
  details.cachedTokens = tokenCount(value.cached_tokens);
  details.cachedCreationTokens = tokenCount(value.cached_creation_tokens);
  details.cacheWriteTokens = tokenCount(value.cache_write_tokens);
  details.cacheCreationInputTokens = tokenCount(value.cache_creation_input_tokens);
  details.textTokens = tokenCount(value.text_tokens);
  details.audioTokens = tokenCount(value.audio_tokens);
  details.imageTokens = tokenCount(value.image_tokens);
  if (isRecord(value.cached_tokens_details)) {
    details.cachedTokensDetails = {};
    for (const [wire, field] of [
      ['text_tokens', 'textTokens'],
      ['image_tokens', 'imageTokens'],
      ['audio_tokens', 'audioTokens'],
    ] as const) {
      if (Object.hasOwn(value.cached_tokens_details, wire)) {
        details.cachedTokensDetails[field] = tokenCount(value.cached_tokens_details[wire]);
      }
    }
  }
  if (isRecord(value.cache_write_tokens_details)) {
    details.cacheWriteTokensDetails = {
      ttl30mTokens: tokenCount(value.cache_write_tokens_details.ttl_30m_tokens),
      ttl12hTokens: tokenCount(value.cache_write_tokens_details.ttl_12h_tokens),
    };
  }
  return details;
}

function parseOutputDetails(value: unknown): OutputTokenDetails {
  const details = emptyOutputTokenDetails();
  if (!isRecord(value)) return details;
  details.textTokens = tokenCount(value.text_tokens);
  details.audioTokens = tokenCount(value.audio_tokens);
  details.imageTokens = tokenCount(value.image_tokens);
  details.reasoningTokens = tokenCount(value.reasoning_tokens);
  return details;
}

function mergeInputDetails(target: InputTokenDetails, source: InputTokenDetails | null | undefined): void {
  if (!source) return;
  if (target.cachedTokens === 0) target.cachedTokens = source.cachedTokens;
  if (target.cachedCreationTokens === 0) target.cachedCreationTokens = source.cachedCreationTokens;
  if (target.cacheWriteTokens === 0) target.cacheWriteTokens = source.cacheWriteTokens;
  if (target.cacheCreationInputTokens === 0) target.cacheCreationInputTokens = source.cacheCreationInputTokens;
  if (target.textTokens === 0) target.textTokens = source.textTokens;
  if (target.audioTokens === 0) target.audioTokens = source.audioTokens;
  if (target.imageTokens === 0) target.imageTokens = source.imageTokens;
  if (target.cachedTokensDetails === undefined && source.cachedTokensDetails !== undefined) {
    target.cachedTokensDetails = source.cachedTokensDetails === null ? null : { ...source.cachedTokensDetails };
  }
  if (target.cacheWriteTokensDetails === undefined && source.cacheWriteTokensDetails !== undefined) {
    target.cacheWriteTokensDetails =
      source.cacheWriteTokensDetails === null ? null : { ...source.cacheWriteTokensDetails };
  }
}

function mergeOutputDetails(target: OutputTokenDetails, source: OutputTokenDetails | null | undefined): void {
  if (!source) return;
  if (target.textTokens === 0) target.textTokens = source.textTokens;
  if (target.audioTokens === 0) target.audioTokens = source.audioTokens;
  if (target.imageTokens === 0) target.imageTokens = source.imageTokens;
  if (target.reasoningTokens === 0) target.reasoningTokens = source.reasoningTokens;
}

function tokenCount(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return Math.min(Math.floor(value), MAX_QUOTA);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
