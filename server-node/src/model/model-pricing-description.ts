/*
Copyright (C) 2023-2026 QuantumNous

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as
published by the Free Software Foundation, either version 3 of the
License, or (at your option) any later version.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
GNU Affero General Public License for more details.

You should have received a copy of the GNU Affero General Public License
along with this program. If not, see <https://www.gnu.org/licenses/>.

For commercial licensing, please contact support@quantumnous.com
*/
/**
 * Port of the display half of `model/model_pricing_conversion.go`
 * (`ModelPricingDescription` lines 29-35, `LegacyBillingDetails` lines 47-122,
 * `CacheWriteMode` lines 124-148), of `model/legacy_dalle_pricing.go:14-37` and
 * of `setting/operation_setting/tools.go:301-333`.
 *
 * The arithmetic mirrors `shopspring/decimal`: prices are carried as exact
 * scaled integers so the generated expression strings match Go byte for byte.
 * This module is shared by the snapshot builder (`model-pricing-config.ts`,
 * which fills `billing_details` / `cache_write_mode` on every entry) and the
 * conversion preview (`model-pricing-conversion.ts`), so neither imports the
 * other.
 */

import { ImageRequest } from '../relaykit/dto/openai-image';
import { quotaPerUnit } from '../common/constants';
import { endpointTypesForChannel } from './relay-model-metadata';
import { EndpointType } from '../relaykit/types/endpoint-type';

/** `model.ModelPricingDescription` — the fields every pricing view embeds. */
export interface ModelPricingDescription {
  effective?: Record<string, unknown>;
  cache_write_mode?: string;
  billing_details: Record<string, unknown>;
}

/** `model.CacheWriteMode` (lines 126-131). */
export const CACHE_WRITE_NONE = 'none';
export const CACHE_WRITE_STANDARD = 'standard';
export const CACHE_WRITE_CLAUDE_TTL = 'claude_ttl';
export const CACHE_WRITE_OPENAI_TTL = 'openai_ttl';

/** `model.LegacyPricingRule`. */
export interface LegacyPricingRule {
  condition: string;
  multiplier: number;
}

/** `model.LegacyBillingDetails`, including the two `json:"-"` flags. */
export interface LegacyBillingDetails {
  audioInputPrice?: number;
  audioOutputPrice?: number;
  imageCount: boolean;
  requestRules: LegacyPricingRule[];
  audioTextBranches: boolean;
  invalidAudioPrice: boolean;
  conflictingAudioPrices: boolean;
}

/** `ResolveCacheWriteMode` (line 137). */
export function resolveCacheWriteMode(name: string, configured: Record<string, unknown>): string {
  if (name.toLowerCase().includes('claude')) return CACHE_WRITE_CLAUDE_TTL;
  if (Object.hasOwn(configured, 'CreateCacheRatio')) {
    if (name.toLowerCase().includes('gpt')) return CACHE_WRITE_OPENAI_TTL;
    return CACHE_WRITE_STANDARD;
  }
  return CACHE_WRITE_NONE;
}

/** `ResolveLegacyBillingDetails` (line 64). */
export function resolveLegacyBillingDetails(
  name: string,
  effective: Record<string, unknown>,
  configured: Record<string, unknown>,
): LegacyBillingDetails {
  const details: LegacyBillingDetails = {
    imageCount: false,
    requestRules: [],
    audioTextBranches: false,
    invalidAudioPrice: false,
    conflictingAudioPrices: false,
  };
  if (effective['billing_setting.billing_mode'] === 'tiered_expr') return details;
  if (Object.hasOwn(effective, 'ModelPrice')) {
    details.imageCount = isImageGenerationModelName(name);
    details.requestRules = legacyDallePricingRules(name);
    return details;
  }
  const ratio = effective['ModelRatio'];
  if (typeof ratio !== 'number') return details;
  let base: Decimal;
  try {
    base = legacyInputPricePerMillion(ratio);
  } catch {
    return details;
  }
  const audioPrice = getGeminiInputAudioPricePerMillionTokens(name);
  if (audioPrice > 0) {
    details.audioInputPrice = audioPrice;
    // Native Gemini settles with its dedicated input price; compatible chat
    // enters the audio-ratio path when those ratios are configured. Do not
    // silently replace one price with the other during migration.
    const hasInput = typeof effective['AudioRatio'] === 'number';
    const hasOutput = typeof effective['AudioCompletionRatio'] === 'number';
    if (hasInput || hasOutput) {
      const audio = hasInput ? (effective['AudioRatio'] as number) : 1;
      const output = hasOutput ? (effective['AudioCompletionRatio'] as number) : 1;
      const computed = base.mul(Decimal.fromFloat(audio));
      const textOutput = base.mul(Decimal.fromFloat(Number(effective['CompletionRatio'])));
      details.conflictingAudioPrices =
        !computed.equal(Decimal.fromFloat(audioPrice)) || !computed.mul(Decimal.fromFloat(output)).equal(textOutput);
    }
    return details;
  }
  const hasAudio = typeof effective['AudioRatio'] === 'number';
  const hasAudioCompletion = typeof effective['AudioCompletionRatio'] === 'number';
  if (!hasAudio && !hasAudioCompletion) return details;
  const audioRatio = hasAudio ? (effective['AudioRatio'] as number) : 1;
  const audioCompletionRatio = hasAudioCompletion ? (effective['AudioCompletionRatio'] as number) : 1;
  const input = base.mul(Decimal.fromFloat(audioRatio));
  const inPrice = input.toNumber();
  const outPrice = input.mul(Decimal.fromFloat(audioCompletionRatio)).toNumber();
  if (!Number.isFinite(inPrice) || !Number.isFinite(outPrice)) {
    details.invalidAudioPrice = true;
    return details;
  }
  details.audioInputPrice = inPrice;
  details.audioOutputPrice = outPrice;
  details.audioTextBranches =
    effective['CacheRatio'] !== 1 ||
    effective['ImageRatio'] !== 1 ||
    resolveCacheWriteMode(name, configured) !== CACHE_WRITE_NONE;
  return details;
}

/** `legacyInputPricePerMillion` (line 37): ratio × 1e6 ÷ QuotaPerUnit. */
export function legacyInputPricePerMillion(ratio: number): Decimal {
  const unit = quotaPerUnit.value;
  if (unit <= 0 || !Number.isFinite(unit)) throw new Error('invalid quota unit');
  if (ratio < 0 || !Number.isFinite(ratio)) throw new Error('input ratio must be finite and non-negative');
  return Decimal.fromFloat(ratio).mul(Decimal.fromInt(1_000_000)).div(Decimal.fromFloat(unit));
}

/** `model.legacyDallePricingRules` (`model/legacy_dalle_pricing.go:14`). */
export function legacyDallePricingRules(name: string): LegacyPricingRule[] {
  if (!name.startsWith('dall-e')) return [];
  const ratio = (model: string, size: string, quality = ''): number => {
    const request = new ImageRequest();
    request.model = model;
    request.size = size;
    request.quality = quality;
    return request.getTokenCountMeta().imagePriceRatio ?? 1;
  };
  const rules: LegacyPricingRule[] = [];
  if (name !== 'dall-e-3') {
    for (const size of ['256x256', '512x512']) {
      rules.push({ condition: `param("size") == "${size}"`, multiplier: ratio(name, size) });
    }
  }
  const rectangle = ratio(name, '1024x1792');
  if (name !== 'dall-e-2' && name !== 'dall-e') {
    rules.push({ condition: `param("size") == "1024x1792" || param("size") == "1792x1024"`, multiplier: rectangle });
  }
  if (name === 'dall-e-3') {
    rules.push({
      condition: `param("quality") == "hd" && param("size") != "1024x1792" && param("size") != "1792x1024"`,
      multiplier: ratio(name, '1024x1024', 'hd'),
    });
    rules.push({
      condition: `param("quality") == "hd" && (param("size") == "1024x1792" || param("size") == "1792x1024")`,
      multiplier: ratio(name, '1024x1792', 'hd') / rectangle,
    });
  }
  return rules;
}

/** `operation_setting.GetGeminiInputAudioPricePerMillionTokens` (tools.go:311). */
export function getGeminiInputAudioPricePerMillionTokens(modelName: string): number {
  if (modelName.startsWith('gemini-2.5-flash-preview-native-audio')) return 3.0;
  if (modelName.startsWith('gemini-2.5-flash-preview-lite')) return 0.5;
  if (modelName.startsWith('gemini-2.5-flash-preview')) return 1.0;
  if (modelName.startsWith('gemini-2.5-flash')) return 1.0;
  if (modelName.startsWith('gemini-2.0-flash')) return 0.7;
  if (modelName.startsWith('gemini-robotics-er-1.5')) return 1.0;
  return 0;
}

/**
 * `common.IsImageGenerationModel` — reached through the endpoint table so the
 * model rules stay in one place, exactly as relay prices an image model.
 */
export function isImageGenerationModelName(name: string): boolean {
  return endpointTypesForChannel(1, '', name).includes(EndpointType.ImageGeneration);
}

/** The wire form of `LegacyBillingDetails`, with Go's `omitempty` rules. */
export function billingDetailsJson(details: LegacyBillingDetails): Record<string, unknown> {
  const json: Record<string, unknown> = {};
  if (details.audioInputPrice !== undefined) json['audio_input_price'] = details.audioInputPrice;
  if (details.audioOutputPrice !== undefined) json['audio_output_price'] = details.audioOutputPrice;
  if (details.imageCount) json['image_count'] = true;
  if (details.requestRules.length > 0) json['request_rules'] = details.requestRules;
  if (details.audioTextBranches) json['audio_text_branches'] = true;
  return json;
}

/**
 * The slice of `shopspring/decimal` this port needs: exact multiplication,
 * 16-place half-up division and the shortest decimal rendering Go prints.
 */
export class Decimal {
  private constructor(
    private readonly value: bigint,
    private readonly scale: number,
  ) {}

  static fromFloat(input: number): Decimal {
    const text = fixedDecimalText(input);
    const fraction = text.includes('.') ? text.split('.')[1].length : 0;
    return new Decimal(BigInt(text.replace('.', '')), fraction);
  }

  static fromInt(input: number): Decimal {
    return new Decimal(BigInt(input), 0);
  }

  /** `normalize` — strip trailing zeros so `toString` matches `Decimal.String()`. */
  private static normalize(value: bigint, scale: number): Decimal {
    let next = value;
    let exponent = scale;
    while (exponent > 0 && next % 10n === 0n) {
      next /= 10n;
      exponent -= 1;
    }
    return new Decimal(next, exponent);
  }

  mul(other: Decimal): Decimal {
    return Decimal.normalize(this.value * other.value, this.scale + other.scale);
  }

  /** `Div` — `DivisionPrecision` 16, rounded half away from zero. */
  div(other: Decimal): Decimal {
    const precision = 16;
    const numerator = this.value * 10n ** BigInt(precision + other.scale);
    const denominator = other.value * 10n ** BigInt(this.scale);
    const negative = (numerator < 0n) !== (denominator < 0n);
    const absolute = numerator < 0n ? -numerator : numerator;
    const divisor = denominator < 0n ? -denominator : denominator;
    let quotient = absolute / divisor;
    if ((absolute - quotient * divisor) * 2n >= divisor) quotient += 1n;
    return Decimal.normalize(negative ? -quotient : quotient, precision);
  }

  equal(other: Decimal): boolean {
    return this.value * 10n ** BigInt(other.scale) === other.value * 10n ** BigInt(this.scale);
  }

  isZero(): boolean {
    return this.value === 0n;
  }

  toNumber(): number {
    return Number(this.toString());
  }

  toString(): string {
    if (this.scale === 0) return this.value.toString();
    const negative = this.value < 0n;
    const digits = (negative ? -this.value : this.value).toString().padStart(this.scale + 1, '0');
    const cut = digits.length - this.scale;
    const fraction = digits.slice(cut).replace(/0+$/, '');
    const text = fraction === '' ? digits.slice(0, cut) : `${digits.slice(0, cut)}.${fraction}`;
    return negative ? `-${text}` : text;
  }
}

/** `strconv.FormatFloat(value, 'f', -1, 64)` without exponent notation. */
function fixedDecimalText(value: number): string {
  if (Math.abs(value) >= 1e21) return BigInt(Math.trunc(value)).toString();
  if (Number.isInteger(value)) return value.toString();
  for (let precision = 1; precision <= 20; precision += 1) {
    const text = value.toFixed(precision);
    if (Number(text) !== value) continue;
    if (!text.includes('.')) return text;
    return text.replace(/0+$/, '').replace(/\.$/, '');
  }
  return value.toString();
}
