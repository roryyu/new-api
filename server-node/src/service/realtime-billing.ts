/**
 * Realtime billing — the Node port of `service.calculateAudioQuota`
 * (`service/quota.go:47-84`) and the deduction half of
 * `service.PreWssConsumeQuota` (`service/quota.go:86-153`).
 *
 * A Realtime session has no request body, so nothing can be reserved for a known
 * completion length. Go therefore charges every `response.done` as it arrives and
 * settles the connection total afterwards. The session keeps track of what was
 * already charged so the final settlement moves only the difference once.
 */

import { quotaFromDecimalChecked, type QuotaClamp } from '../common/quota-math';
import type { RealtimeUsage } from '../relaykit/dto/realtime';
import { QUOTA_PER_UNIT, type BillingSession } from './billing-session';
import type { ResolvedPricing } from '../setting/ratio-setting/pricing';
import type { DatabaseService } from '../db/database';

/** `dto.RealtimeUsage{}` — the accumulator start value. */
export function emptyRealtimeUsage(): RealtimeUsage {
  return {
    total_tokens: 0,
    input_tokens: 0,
    output_tokens: 0,
    input_token_details: { cached_tokens: 0, text_tokens: 0, audio_tokens: 0 },
    output_token_details: { text_tokens: 0, audio_tokens: 0 },
  };
}

/**
 * `preConsumeUsage`'s accumulation half (`relay/channel/openai/relay_realtime.go:277-296`):
 * fold one usage block into a total. Accumulators start at `emptyRealtimeUsage()`
 * or a normalized upstream block, so every detail field is present.
 */
export function addRealtimeUsage(total: RealtimeUsage, usage: RealtimeUsage): void {
  total.total_tokens += usage.total_tokens;
  total.input_tokens += usage.input_tokens;
  total.output_tokens += usage.output_tokens;
  total.input_token_details.cached_tokens = (total.input_token_details.cached_tokens ?? 0) + (usage.input_token_details.cached_tokens ?? 0);
  total.input_token_details.text_tokens = (total.input_token_details.text_tokens ?? 0) + (usage.input_token_details.text_tokens ?? 0);
  total.input_token_details.audio_tokens = (total.input_token_details.audio_tokens ?? 0) + (usage.input_token_details.audio_tokens ?? 0);
  total.output_token_details.text_tokens = (total.output_token_details.text_tokens ?? 0) + (usage.output_token_details.text_tokens ?? 0);
  total.output_token_details.audio_tokens = (total.output_token_details.audio_tokens ?? 0) + (usage.output_token_details.audio_tokens ?? 0);
}

/** `preConsumeUsage` with the detail fields an upstream may leave out. */
export function normalizeRealtimeUsage(usage: RealtimeUsage): RealtimeUsage {
  const total = emptyRealtimeUsage();
  addRealtimeUsage(total, usage);
  return total;
}

/** `service.calculateAudioQuota` for the ratio branch. */
export function calculateAudioQuota(
  usage: RealtimeUsage,
  pricing: ResolvedPricing,
): [number, QuotaClamp | null] {
  if (pricing.kind !== 'token') return [0, null];
  const ratios = pricing.legacy;
  const ratio = pricing.groupRatio * ratios.modelRatio;
  const raw =
    (usage.input_token_details.text_tokens ?? 0) +
    (usage.output_token_details.text_tokens ?? 0) * ratios.completionRatio +
    (usage.input_token_details.audio_tokens ?? 0) * ratios.audioRatio +
    (usage.output_token_details.audio_tokens ?? 0) * ratios.audioRatio * ratios.audioCompletionRatio;
  const [quota, clamp] = quotaFromDecimalChecked(raw * ratio);
  // Go: a priced model that somehow costs nothing still pays one unit.
  if (ratio !== 0 && quota <= 0) return [1, clamp];
  return [quota, clamp];
}

/** `service.calculateAudioQuota` for the per-request-price branch. */
export function calculatePriceQuota(pricing: ResolvedPricing): number {
  if (pricing.kind !== 'request') return 0;
  return quotaFromDecimalChecked(pricing.price * QUOTA_PER_UNIT * pricing.groupRatio)[0];
}

/**
 * `service.PreWssConsumeQuota`: bill one Realtime response and report the quota it
 * charged. Per-request pricing (`UsePrice`) pays nothing per response, exactly as
 * in Go. Tiered-expression models also return zero here: their price only exists
 * in the settlement expression, so charging a ratio up front would bill them
 * twice, and the whole session total is taken when the connection ends.
 */
export async function chargeRealtimeUsage(
  session: BillingSession,
  usage: RealtimeUsage,
  database: DatabaseService,
): Promise<{ quota: number; clamp: QuotaClamp | null }> {
  const [quota, clamp] = calculateAudioQuota(usage, session.prepared.pricing);
  if (quota <= 0) return { quota: 0, clamp };
  await session.chargeQuota(quota, database);
  return { quota, clamp };
}
