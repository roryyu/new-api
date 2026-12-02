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
 * Port of `model/model_pricing_conversion.go:PreviewModelPricingConversion`
 * (lines 195-410): the ratio → billing-expression conversion preview behind
 * `POST /api/option/model_pricing/convert`.
 *
 * The preview never writes. It resolves the draft through the same effective
 * pricing the snapshot shows, inspects non-secret routing metadata so an alias
 * cannot hide a task, video or realtime settlement path, and then renders the
 * expression with the exact `shopspring/decimal` arithmetic Go prints, so the
 * generated text is byte-identical.
 */

import type { PrismaClient } from '../../generated/sqlite';

import { unmarshal } from '../common/json';
import {
  CHANNEL_STATUS_ENABLED,
  CHANNEL_TYPE_OPENROUTER,
  CHANNEL_TYPE_TASK_PLUGIN,
} from '../common/constants';
import { DEFAULT_MODEL_RATIOS } from '../setting/ratio-setting/default-pricing';
import { BILLING_MODE_RATIO, BILLING_MODE_TIERED_EXPR, smokeTestExpr } from '../setting/billing-setting/tiered-billing';
import { relayConfig } from '../plugin-runtime/provider-relay-config';
import { parseChannelSettings } from '../relaykit/dto/channel-settings';
import { EndpointType } from '../relaykit/types/endpoint-type';
import { channelModels } from './ability';
import { nativeEndpointTypes } from './relay-model-metadata';
import { baseModelName, type RelayModelSettings } from './relay-model';
import {
  billingDetailsJson,
  CACHE_WRITE_NONE,
  CACHE_WRITE_CLAUDE_TTL,
  CACHE_WRITE_OPENAI_TTL,
  Decimal,
  legacyInputPricePerMillion,
  resolveCacheWriteMode,
  resolveLegacyBillingDetails,
  type LegacyBillingDetails,
} from './model-pricing-description';
import {
  previewModelPricing,
  validateStoredModelPricing,
  type ModelPricingPlugins,
  type PricingValues,
} from './model-pricing-config';

/** `types.ClaudeCacheCreation1hMultiplier` / `OpenAICacheCreation12hMultiplier`. */
const CLAUDE_CACHE_CREATION_1H_MULTIPLIER = 6 / 3.75;
const OPENAI_CACHE_CREATION_12H_MULTIPLIER = 2;

const TASK_UNSUPPORTED = 'Task pricing must be converted manually using the task usage schema.';
const ROUTING_UNVERIFIED = 'The model routing configuration could not be verified.';

/** `model.ModelPricingConversion`. */
export interface ModelPricingConversion {
  effective?: PricingValues;
  cache_write_mode?: string;
  billing_details: Record<string, unknown>;
  expression?: string;
  unsupported_reason?: string;
}

/** The reads a conversion needs beyond the pricing maps. */
export interface ModelPricingConversionContext {
  db: PrismaClient;
  plugins: ModelPricingPlugins;
  relaySettings: RelayModelSettings;
}

function unsupported(reason: string): ModelPricingConversion {
  return { billing_details: {}, unsupported_reason: reason };
}

/** `declaredEndpointNames` (line 155) — both metadata shapes, whitespace-normalized. */
export function declaredEndpointNames(raw: string): string[] {
  if (raw.trim() === '') return [];
  const value = unmarshal(raw);
  if (Array.isArray(value)) {
    const names: string[] = [];
    for (const endpoint of value) {
      if (typeof endpoint !== 'string') throw new Error('invalid endpoint type');
      const text = endpoint.trim();
      if (text === '') throw new Error('invalid endpoint type');
      names.push(text);
    }
    return names;
  }
  if (value !== null && typeof value === 'object') {
    const names: string[] = [];
    for (const endpoint of Object.keys(value as Record<string, unknown>)) {
      const text = endpoint.trim();
      if (text === '') continue;
      names.push(text);
    }
    return names;
  }
  throw new Error('invalid endpoints');
}

/** `model.Channel.MatchesName` (`model/model_meta.go:64`) for one metadata rule. */
function metadataMatchesName(entry: { model_name: string; name_rule: number }, name: string): boolean {
  switch (entry.name_rule) {
    case 1:
      return name.startsWith(entry.model_name);
    case 2:
      return name.endsWith(entry.model_name);
    case 3:
      return name.includes(entry.model_name);
    default:
      return name === entry.model_name;
  }
}

/** `followChannelModelMapping` (`model/task_model_alias.go:216`). */
function followChannelModelMapping(mapping: Record<string, string>, start: string): { model: string; cycle: boolean } {
  let current = start;
  const visited = new Set<string>([current]);
  for (;;) {
    const mapped = mapping[current];
    if (mapped === undefined || mapped === '') return { model: current, cycle: false };
    if (visited.has(mapped)) {
      if (mapped === current) return { model: current, cycle: false };
      return { model: '', cycle: true };
    }
    visited.add(mapped);
    current = mapped;
  }
}

/**
 * `channelRelayConfig(&channel)` for a task-plugin channel: the plugin key comes
 * from the `setting` column and no JavaScript or write happens here, exactly as
 * the Go read avoids `GetSetting`.
 */
function taskChannelHasRelay(channel: { type: number; setting: string | null }, plugins: ModelPricingPlugins): boolean {
  if (channel.type !== CHANNEL_TYPE_TASK_PLUGIN) return true;
  if (channel.setting === null || channel.setting.trim() === '') return false;
  let setting: ReturnType<typeof parseChannelSettings>;
  try {
    setting = parseChannelSettings(unmarshal(channel.setting));
  } catch {
    return false;
  }
  const plugin = plugins.get(setting.task_plugin_key);
  if (plugin === null) return false;
  return relayConfig(plugin) !== null;
}

/** `PreviewModelPricingConversion` (line 195). */
export async function previewModelPricingConversion(
  name: string,
  draft: PricingValues | null,
  context: ModelPricingConversionContext,
): Promise<ModelPricingConversion> {
  if (draft === null) throw new Error('pricing draft is required');
  await validateStoredModelPricing(name, draft, context.plugins);
  if (draft['billing_setting.billing_mode'] === BILLING_MODE_TIERED_EXPR) {
    return unsupported('This model already uses an expression.');
  }
  // The draft is the complete editable configuration: omitted fields inherit
  // relay defaults rather than silently retaining discarded saved values.
  const legacyDraft: PricingValues = { ...draft, 'billing_setting.billing_mode': BILLING_MODE_RATIO };
  const effective = await previewModelPricing(context.db, name, legacyDraft, context.plugins);
  await validateStoredModelPricing(name, effective, context.plugins);
  const fixedPrice = usesFixedModelPrice(effective);
  const details = resolveLegacyBillingDetails(name, effective, draft);
  if (details.invalidAudioPrice) throw new Error('audio prices must be finite');
  if (details.conflictingAudioPrices) {
    return unsupported('Gemini and OpenAI audio prices differ for this model. Use separate billing model names to convert them.');
  }

  if (context.plugins.byModel(name) !== null || (await context.plugins.taskAlias(name)) !== null) {
    return unsupported(TASK_UNSUPPORTED);
  }

  // Inspect non-secret routing metadata so aliases cannot disguise a special
  // settlement path as an ordinary text model.
  const names = [name];
  const abilityRows = await context.db.ability.findMany({ where: { model: name }, select: { channel_id: true } });
  const channelIds = [...new Set(abilityRows.map((row) => Number(row.channel_id)))];
  const channels =
    channelIds.length === 0
      ? []
      : await context.db.channel.findMany({
          where: { id: { in: channelIds } },
          select: { type: true, status: true, models: true, model_mapping: true, setting: true },
        });
  for (const channel of channels) {
    if (!channelModels(channel).includes(name)) continue;
    // The relay models of a plugin's provider part price like ordinary models;
    // its task models were caught above.
    if (!taskChannelHasRelay(channel, context.plugins)) return unsupported(TASK_UNSUPPORTED);
    if (nativeEndpointTypes(channel.type, name).includes(EndpointType.OpenAiVideo)) {
      return unsupported('Video pricing must be converted manually.');
    }
    if (
      channel.status === CHANNEL_STATUS_ENABLED &&
      channel.type === CHANNEL_TYPE_OPENROUTER &&
      name.toLowerCase().includes('claude') &&
      !fixedPrice
    ) {
      const defaultRatio = DEFAULT_MODEL_RATIOS[name];
      if (defaultRatio !== undefined && effective['ModelRatio'] === defaultRatio && effective['CreateCacheRatio'] !== 1) {
        return unsupported('This OpenRouter Claude price derives cache-write usage from upstream cost and must be converted manually.');
      }
    }
    let upstream = name;
    if (channel.model_mapping !== null && channel.model_mapping !== '') {
      const mapping = stringMapping(channel.model_mapping);
      if (mapping === null) return unsupported(ROUTING_UNVERIFIED);
      // Relay also resolves reasoning-suffixed names at any mapping hop.
      for (const candidate of [name, ...Object.values(mapping)]) {
        if (mapping[candidate] === undefined || mapping[candidate] === '') {
          mapping[candidate] = mapping[baseModelName(candidate, context.relaySettings)] ?? '';
        }
      }
      const followed = followChannelModelMapping(mapping, name);
      if (followed.cycle) return unsupported(ROUTING_UNVERIFIED);
      upstream = followed.model;
      if (upstream !== name) names.push(upstream);
    }
  }
  for (const modelName of names) {
    if (modelName.toLowerCase().includes('realtime')) return unsupported('Realtime pricing must be converted manually.');
    if (fixedPrice && resolveLegacyBillingDetails(modelName, effective, draft).imageCount) details.imageCount = true;
  }

  const metadata = await context.db.model.findMany({
    where: { OR: [{ model_name: { in: names } }, { name_rule: { not: 0 } }], endpoints: { not: '' } },
    select: { model_name: true, name_rule: true, endpoints: true },
  });
  for (const entry of metadata) {
    const raw = entry.endpoints ?? '';
    if (raw === '' || !names.some((candidate) => metadataMatchesName(entry, candidate))) continue;
    let endpoints: string[];
    try {
      endpoints = declaredEndpointNames(raw);
    } catch {
      return unsupported(ROUTING_UNVERIFIED);
    }
    for (const endpoint of endpoints) {
      if (endpoint === EndpointType.ImageGeneration) {
        if (fixedPrice) details.imageCount = true;
        continue;
      }
      if (endpoint === EndpointType.OpenAiVideo) return unsupported('Video pricing must be converted manually.');
    }
  }

  const expression = fixedPrice ? fixedPriceExpression(effective, details) : ratioExpression(name, effective, draft, details);
  if (expression === null) return unsupported('Configure an input price before converting this model.');
  smokeTestExpr(expression.expression);
  return {
    effective,
    ...(expression.cacheWriteMode === '' ? {} : { cache_write_mode: expression.cacheWriteMode }),
    billing_details: billingDetailsJson(details),
    expression: expression.expression,
  };
}

/** The fixed-request expression (lines 323-331). */
function fixedPriceExpression(
  effective: PricingValues,
  details: LegacyBillingDetails,
): { expression: string; cacheWriteMode: string } {
  const price = Decimal.fromFloat(effective['ModelPrice'] as number).toString();
  if (!details.imageCount) return { expression: `tier("request", fixed(${price}))`, cacheWriteMode: '' };
  let expression = `tier("image", fixed(${price})) * image_count`;
  for (const rule of details.requestRules) {
    expression += ` * (${rule.condition} ? ${Decimal.fromFloat(rule.multiplier).toString()} : 1)`;
  }
  return { expression, cacheWriteMode: '' };
}

/**
 * The ratio expression (lines 332-404). `null` is Go's "Configure an input
 * price before converting this model." case.
 */
function ratioExpression(
  name: string,
  effective: PricingValues,
  draft: PricingValues,
  details: LegacyBillingDetails,
): { expression: string; cacheWriteMode: string } | null {
  const ratio = effective['ModelRatio'];
  if (typeof ratio !== 'number') return null;
  const cacheWriteMode = resolveCacheWriteMode(name, draft);
  const base = legacyInputPricePerMillion(ratio);
  // Cache reads can overlap other separately priced input categories. Keep `cr`
  // in that case: clamping the input remainder makes folding it into `p`
  // non-equivalent. A zero base price is equivalent either way.
  const ordinaryAudio = details.audioOutputPrice !== undefined;
  if (ordinaryAudio && cacheWriteMode !== CACHE_WRITE_NONE) details.audioTextBranches = true;
  const mergeCacheRead =
    base.isZero() ||
    (cacheWriteMode === CACHE_WRITE_NONE &&
      (effective['ImageRatio'] as number) === 1 &&
      (details.audioInputPrice === undefined || ordinaryAudio));
  let body = `tier("base", p * ${base.toString()}`;
  // Retain explicit zero coefficients for included categories. Claude names
  // inherit the relay's 1h / 5m factor and GPT names its 12h / 30m factor.
  const lanes: { variable: string; key: string; multiplier: number }[] = [
    { variable: 'c', key: 'CompletionRatio', multiplier: 1 },
    { variable: 'cr', key: 'CacheRatio', multiplier: 1 },
    { variable: 'cc', key: 'CreateCacheRatio', multiplier: 1 },
    { variable: 'cc1h', key: 'CreateCacheRatio', multiplier: CLAUDE_CACHE_CREATION_1H_MULTIPLIER },
    { variable: 'cc12h', key: 'CreateCacheRatio', multiplier: OPENAI_CACHE_CREATION_12H_MULTIPLIER },
    { variable: 'img', key: 'ImageRatio', multiplier: 1 },
  ];
  for (const lane of lanes) {
    if (ordinaryAudio && !details.audioTextBranches && lane.variable !== 'c') continue;
    if (lane.variable === 'cc' && cacheWriteMode === CACHE_WRITE_NONE) continue;
    if (lane.variable === 'cc1h' && cacheWriteMode !== CACHE_WRITE_CLAUDE_TTL) continue;
    if (lane.variable === 'cc12h' && cacheWriteMode !== CACHE_WRITE_OPENAI_TTL) continue;
    const multiplier = effective[lane.key] as number;
    // Same-price input categories stay in p. Keep distinct prices, including an
    // explicit zero, as independently priced terms.
    if ((lane.variable === 'img' || (lane.variable === 'cr' && mergeCacheRead)) && multiplier === 1) continue;
    body += ` + ${lane.variable} * ${base.mul(Decimal.fromFloat(multiplier)).mul(Decimal.fromFloat(lane.multiplier)).toString()}`;
  }
  for (const lane of [
    { variable: 'ai', price: details.audioInputPrice },
    { variable: 'ao', price: details.audioOutputPrice },
  ]) {
    if (lane.price !== undefined && !details.audioTextBranches) {
      body += ` + ${lane.variable} * ${Decimal.fromFloat(lane.price).toString()}`;
    }
  }
  body += ')';
  if (ordinaryAudio && details.audioTextBranches) {
    const completion = base.mul(Decimal.fromFloat(effective['CompletionRatio'] as number));
    // The audio settlement ignores cache/image ratios. Use the full input total
    // here because variables in the text-only branch still participate in
    // AST-based token normalization.
    return {
      expression:
        `(ai > 0 || ao > 0) ? tier("audio", max(len - ai, 0) * ${base.toString()}` +
        ` + c * ${completion.toString()}` +
        ` + ai * ${Decimal.fromFloat(details.audioInputPrice as number).toString()}` +
        ` + ao * ${Decimal.fromFloat(details.audioOutputPrice as number).toString()}) : ${body}`,
      cacheWriteMode,
    };
  }
  return { expression: body, cacheWriteMode };
}

/** Go's `_, fixedPrice := effective["ModelPrice"]` — a per-call price wins. */
function usesFixedModelPrice(effective: PricingValues): boolean {
  return Object.hasOwn(effective, 'ModelPrice');
}

/** `common.UnmarshalJsonStr(raw, &map[string]string{})` — a failure is `null`. */
function stringMapping(raw: string): Record<string, string> | null {
  let value: unknown;
  try {
    value = unmarshal(raw);
  } catch {
    return null;
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const mapping: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (typeof entry !== 'string') return null;
    mapping[key] = entry;
  }
  return mapping;
}
