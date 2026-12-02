/**
 * Port of `controller/ratio_sync.go` — the upstream-ratio synchronisation
 * console.
 *
 * `fetchUpstreamRatios` only fetches and previews: it never writes settings.
 * Applying a fetched price is a separate console action against the option
 * endpoints, exactly as in Go. Outbound requests go through the channel HTTP
 * layer, so a channel's configured proxy and TLS setting apply to its own
 * fetch, while preset upstreams (the official ratio preset and models.dev)
 * dial directly.
 */

import { Injectable } from '@nestjs/common';
import type { Response } from 'express';

import type { Channel } from '../../generated/sqlite';
import { apiError, apiErrorStatus, apiErrorT, apiSuccess } from '../common/api-response';
import { getChannelBaseURL } from '../common/constants';
import { unmarshal } from '../common/json';
import { logText } from '../common/log-text';
import { newMessage } from '../common/message';
import { sysLog } from '../common/sys-log';
import { selectChannelCredential } from '../model/channel-key';
import { BUILTIN_BILLING_EXPR } from '../setting/billing-setting/builtin-billing';
import {
  billingExpressionForModel,
  billingModeForModel,
  loadPricingSettings,
} from '../setting/ratio-setting/pricing';
import {
  DifferenceItem,
  marshalDifferenceItem,
  marshalSyncableChannel,
  marshalTestResult,
} from '../relaykit/dto/ratio-sync';
import { DatabaseService } from '../db/database';
import { sendChannelHttp, type ChannelHttpResponse } from './channel-http';

const DEFAULT_TIMEOUT_SECONDS = 10;
const DEFAULT_ENDPOINT = '/api/pricing';
const MAX_CONCURRENT_FETCHES = 8;
const MAX_RATIO_CONFIG_BYTES = 10 << 20; // 10MB
const FLOAT_EPSILON = 1e-9;
const OFFICIAL_RATIO_PRESET_ID = -100;
const OFFICIAL_RATIO_PRESET_NAME = '官方倍率预设';
const OFFICIAL_RATIO_PRESET_BASE_URL = 'https://basellm.github.io';
const MODELS_DEV_PRESET_ID = -101;
const MODELS_DEV_PRESET_NAME = 'models.dev 价格预设';
const MODELS_DEV_PRESET_BASE_URL = 'https://models.dev';
const MODELS_DEV_HOST = 'models.dev';
const MODELS_DEV_PATH = '/api.json';
const MODELS_DEV_INPUT_COST_RATIO_BASE = 1000.0;
// `ratio_setting.USD`: 1 ratio unit = $0.002/1K tokens, so $1 = 500 units.
const USD_RATIO = 500;
const BILLING_MODE_RATIO = 'ratio';
const BILLING_MODE_TIERED_EXPR = 'tiered_expr';
const BILLING_MODE_FIELD = 'billing_mode';
const BILLING_EXPR_FIELD = 'billing_expr';

const PRICING_SYNC_FIELDS: readonly string[] = [
  'model_ratio',
  'completion_ratio',
  'cache_ratio',
  'create_cache_ratio',
  'image_ratio',
  'audio_ratio',
  'audio_completion_ratio',
  'model_price',
  BILLING_MODE_FIELD,
  BILLING_EXPR_FIELD,
];

const NUMERIC_PRICING_SYNC_FIELDS = new Set([
  'model_ratio',
  'completion_ratio',
  'cache_ratio',
  'create_cache_ratio',
  'image_ratio',
  'audio_ratio',
  'audio_completion_ratio',
  'model_price',
]);

interface UpstreamResult {
  name: string;
  data?: Record<string, unknown>;
  err?: string;
}

interface InternalUpstream {
  id: number;
  name: string;
  baseUrl: string;
  endpoint: string;
  /** The channel's raw `setting` column, or `null` when no channel backs the entry. */
  setting: string | null;
}

interface FetchRequest {
  channelIds: number[];
  upstreams: InternalUpstream[];
  timeout: number;
  includeUnchanged: boolean;
}

interface PricingItem {
  modelName: string;
  quotaType: number;
  modelRatio: number | null;
  modelPrice: number | null;
  completionRatio: number | null;
  cacheRatio: number | null;
  createCacheRatio: number | null;
  imageRatio: number | null;
  audioRatio: number | null;
  audioCompletionRatio: number | null;
  billingMode: string;
  billingExpr: string;
}

interface ModelsDevCost {
  input: number | null;
  output: number | null;
  cacheRead: number | null;
}

interface ModelsDevCandidate {
  provider: string;
  input: number;
  output: number | null;
  cacheRead: number | null;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function nearlyEqual(a: number, b: number): boolean {
  if (a > b) return a - b < FLOAT_EPSILON;
  return b - a < FLOAT_EPSILON;
}

function valuesEqual(a: unknown, b: unknown): boolean {
  if (typeof a === 'number' && typeof b === 'number') return nearlyEqual(a, b);
  return a === b;
}

function roundRatioValue(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

/** `strconv.ParseFloat` for the decimal pricing strings these feeds carry. */
function parseGoFloat(text: string): number {
  return /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/.test(text) ? Number(text) : Number.NaN;
}

/** `valueMap` — a JSON object, or nothing (arrays and scalars are not maps). */
function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function normalizeSyncValue(field: string, value: unknown): unknown {
  if (NUMERIC_PRICING_SYNC_FIELDS.has(field) && typeof value === 'number') return value;
  return value;
}

/** `model.Channel.GetBaseURL`: an empty column falls back to the type default. */
function channelBaseURL(channel: Pick<Channel, 'base_url' | 'type'>): string {
  const base = channel.base_url ?? '';
  return base === '' ? getChannelBaseURL(channel.type) : base;
}

/**
 * `controller/ratio_sync.go:effectivePricingSyncData` — follows the billing
 * engine's mode precedence. An inactive expression and numeric settings covered
 * by an active expression are not separate prices and must not appear as
 * synchronization differences.
 */
function effectivePricingSyncData(data: Record<string, unknown>): Record<string, Record<string, unknown>> {
  const result: Record<string, Record<string, unknown>> = {};
  const names = new Set<string>();
  for (const field of PRICING_SYNC_FIELDS) {
    const entries: Record<string, unknown> = {};
    const source = asRecord(data[field]);
    for (const name of Object.keys(source)) {
      const value = normalizeSyncValue(field, source[name]);
      if (NUMERIC_PRICING_SYNC_FIELDS.has(field)) {
        if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) continue;
      }
      entries[name] = value;
      names.add(name);
    }
    result[field] = entries;
  }
  const modes = asRecord(result[BILLING_MODE_FIELD]);
  const expressions = asRecord(result[BILLING_EXPR_FIELD]);
  for (const name of names) {
    const rawExpression = expressions[name];
    const expression = typeof rawExpression === 'string' ? rawExpression : '';
    if (modes[name] === BILLING_MODE_TIERED_EXPR) {
      if (expression.trim() === '') {
        for (const field of PRICING_SYNC_FIELDS) delete asRecord(result[field])[name];
        continue;
      }
      expressions[name] = expression.trim();
      for (const field of NUMERIC_PRICING_SYNC_FIELDS) delete asRecord(result[field])[name];
      continue;
    }
    delete expressions[name];
    modes[name] = BILLING_MODE_RATIO;
    const fixed = Object.hasOwn(asRecord(result['model_price']), name);
    const token = Object.hasOwn(asRecord(result['model_ratio']), name);
    if (!fixed && !token) {
      for (const field of PRICING_SYNC_FIELDS) delete asRecord(result[field])[name];
      continue;
    }
    if (fixed) {
      for (const field of NUMERIC_PRICING_SYNC_FIELDS) {
        if (field !== 'model_price') delete asRecord(result[field])[name];
      }
    }
  }
  return result;
}

function modelPricingSyncValues(data: Record<string, unknown>, name: string): Record<string, unknown> {
  const values: Record<string, unknown> = {};
  for (const field of PRICING_SYNC_FIELDS) {
    const source = asRecord(data[field]);
    if (Object.hasOwn(source, name)) values[field] = source[name];
  }
  return values;
}

/**
 * `controller/ratio_sync.go:buildDifferences` — the per-model comparison table
 * the console renders, including the 37.5/1.0 untrusted-pricing heuristic and
 * the pruning of channels whose values all agree.
 */
function buildDifferences(
  localData: Record<string, unknown>,
  successfulChannels: { name: string; data: Record<string, unknown> }[],
): Record<string, Record<string, DifferenceItem>> {
  localData = effectivePricingSyncData(localData);
  const channels = successfulChannels.map((channel) => ({
    name: channel.name,
    data: effectivePricingSyncData(channel.data),
  }));

  const allModels = new Set<string>();
  for (const field of PRICING_SYNC_FIELDS) {
    for (const modelName of Object.keys(asRecord(localData[field]))) allModels.add(modelName);
  }
  for (const channel of channels) {
    for (const field of PRICING_SYNC_FIELDS) {
      for (const modelName of Object.keys(asRecord(channel.data[field]))) allModels.add(modelName);
    }
  }

  const confidenceMap: Record<string, Record<string, boolean>> = {};
  for (const channel of channels) {
    confidenceMap[channel.name] = {};
    const modelRatios = asRecord(channel.data['model_ratio']);
    const completionRatios = asRecord(channel.data['completion_ratio']);
    // A pricing endpoint that answers 37.5/1.0 for everything is a placeholder,
    // not a price sheet: its numbers are marked untrusted.
    const checkPlaceholder = Object.keys(modelRatios).length > 0 && Object.keys(completionRatios).length > 0;
    for (const modelName of allModels) {
      let trusted = true;
      if (checkPlaceholder
        && Object.hasOwn(modelRatios, modelName)
        && Object.hasOwn(completionRatios, modelName)
        && typeof modelRatios[modelName] === 'number'
        && typeof completionRatios[modelName] === 'number'
        && nearlyEqual(modelRatios[modelName] as number, 37.5)
        && nearlyEqual(completionRatios[modelName] as number, 1.0)) {
        trusted = false;
      }
      confidenceMap[channel.name][modelName] = trusted;
    }
  }

  const differences: Record<string, Record<string, DifferenceItem>> = {};

  for (const modelName of allModels) {
    let expressionPriority = asRecord(localData[BILLING_MODE_FIELD])[modelName] === BILLING_MODE_TIERED_EXPR;
    if (!expressionPriority) {
      for (const channel of channels) {
        if (asRecord(channel.data[BILLING_MODE_FIELD])[modelName] === BILLING_MODE_TIERED_EXPR) {
          expressionPriority = true;
          break;
        }
      }
    }
    for (const ratioType of PRICING_SYNC_FIELDS) {
      if (expressionPriority && NUMERIC_PRICING_SYNC_FIELDS.has(ratioType)) continue;

      const rawLocal = asRecord(localData[ratioType])[modelName];
      const localValue = rawLocal === undefined ? null : normalizeSyncValue(ratioType, rawLocal);

      const upstreamValues: Record<string, unknown> = {};
      const confidenceValues: Record<string, boolean> = {};
      let hasUpstreamValue = false;
      let hasDifference = false;

      for (const channel of channels) {
        if (expressionPriority && asRecord(channel.data[BILLING_MODE_FIELD])[modelName] !== BILLING_MODE_TIERED_EXPR) {
          continue;
        }
        const rawUpstream = asRecord(channel.data[ratioType])[modelName];
        let upstreamValue: unknown = null;
        if (rawUpstream !== undefined) {
          upstreamValue = normalizeSyncValue(ratioType, rawUpstream);
          hasUpstreamValue = true;
          if (localValue !== null && !valuesEqual(localValue, upstreamValue)) {
            hasDifference = true;
          } else if (valuesEqual(localValue, upstreamValue)) {
            upstreamValue = 'same';
          }
        }
        if (upstreamValue === null && localValue === null) upstreamValue = 'same';
        if (localValue === null && upstreamValue !== null && upstreamValue !== 'same') hasDifference = true;

        upstreamValues[channel.name] = upstreamValue;
        confidenceValues[channel.name] = confidenceMap[channel.name][modelName] === true;
      }

      const shouldInclude = localValue !== null ? hasDifference : hasUpstreamValue;
      if (shouldInclude) {
        (differences[modelName] ??= {})[ratioType] = {
          current: localValue,
          upstreams: upstreamValues,
          confidence: confidenceValues,
        };
      }
    }
  }

  const channelHasDiff: Record<string, boolean> = {};
  for (const ratioMap of Object.values(differences)) {
    for (const item of Object.values(ratioMap)) {
      for (const [channelName, value] of Object.entries(item.upstreams)) {
        if (value !== null && value !== 'same') channelHasDiff[channelName] = true;
      }
    }
  }

  for (const modelName of Object.keys(differences)) {
    const ratioMap = differences[modelName];
    for (const ratioType of Object.keys(ratioMap)) {
      const item = ratioMap[ratioType];
      for (const channelName of Object.keys(item.upstreams)) {
        if (!channelHasDiff[channelName]) {
          delete item.upstreams[channelName];
          delete item.confidence[channelName];
        }
      }
      const allSame = Object.values(item.upstreams).every((value) => value === 'same');
      if (Object.keys(item.upstreams).length === 0 || allSame) delete ratioMap[ratioType];
    }
    if (Object.keys(ratioMap).length === 0) delete differences[modelName];
  }

  return differences;
}

function isModelsDevAPIEndpoint(rawURL: string): boolean {
  let url: URL;
  try {
    url = new URL(rawURL);
  } catch {
    return false;
  }
  if (url.hostname.toLowerCase() !== MODELS_DEV_HOST) return false;
  let path = url.pathname.endsWith('/') ? url.pathname.slice(0, -1) : url.pathname;
  if (path === '') path = '/';
  return path === MODELS_DEV_PATH;
}

/**
 * `convertOpenRouterToRatioData` parses OpenRouter's `/v1/models` response and
 * converts per-token USD pricing into the local ratio format.
 * model_ratio = prompt_price_per_token * 1_000_000 * (USD / 1000)
 *
 *   since 1 ratio unit = $0.002/1K tokens and USD=500, the factor is 500_000
 *
 * completion_ratio = completion_price / prompt_price (output/input multiplier)
 */
function convertOpenRouterToRatioData(bodyText: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = unmarshal(bodyText);
  } catch (error) {
    throw new Error(`failed to decode OpenRouter response: ${errorMessage(error)}`);
  }
  if (parsed !== null && (typeof parsed !== 'object' || Array.isArray(parsed))) {
    throw new Error('failed to decode OpenRouter response: json: expected an object');
  }
  const envelope = asRecord(parsed);
  const data = envelope.data;
  if (data !== undefined && data !== null && !Array.isArray(data)) {
    throw new Error('failed to decode OpenRouter response: json: data must be an array');
  }
  const models = data === undefined || data === null ? [] : data;

  const modelRatioMap: Record<string, unknown> = {};
  const completionRatioMap: Record<string, unknown> = {};
  const cacheRatioMap: Record<string, unknown> = {};

  for (const raw of models) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error('failed to decode OpenRouter response: json: model entry must be an object');
    }
    const item = raw as Record<string, unknown>;
    const id = item.id;
    if (id !== undefined && id !== null && typeof id !== 'string') {
      throw new Error('failed to decode OpenRouter response: json: model id must be a string');
    }
    const pricing = item.pricing;
    if (pricing !== undefined && pricing !== null && (typeof pricing !== 'object' || Array.isArray(pricing))) {
      throw new Error('failed to decode OpenRouter response: json: pricing must be an object');
    }
    const pricingRecord = asRecord(pricing);
    for (const field of ['prompt', 'completion', 'input_cache_read']) {
      const value = pricingRecord[field];
      if (value !== undefined && value !== null && typeof value !== 'string') {
        throw new Error(`failed to decode OpenRouter response: json: pricing.${field} must be a string`);
      }
    }
    const modelId = typeof id === 'string' ? id : '';
    const promptText = typeof pricingRecord.prompt === 'string' ? pricingRecord.prompt : '';
    const completionText = typeof pricingRecord.completion === 'string' ? pricingRecord.completion : '';
    const cacheReadText = typeof pricingRecord.input_cache_read === 'string' ? pricingRecord.input_cache_read : '';

    let promptPrice = parseGoFloat(promptText);
    let completionPrice = parseGoFloat(completionText);

    if (Number.isNaN(promptPrice) && Number.isNaN(completionPrice)) {
      // Both unparseable — skip this model
      continue;
    }
    // Treat parse errors as 0
    if (Number.isNaN(promptPrice)) promptPrice = 0;
    if (Number.isNaN(completionPrice)) completionPrice = 0;

    // Negative values are sentinel values (e.g., -1 for dynamic/variable pricing) — skip
    if (promptPrice < 0 || completionPrice < 0) continue;

    if (promptPrice === 0 && completionPrice === 0) {
      // Free model
      modelRatioMap[modelId] = 0;
      continue;
    }
    if (promptPrice <= 0) {
      // No meaningful prompt baseline, cannot derive ratios safely.
      continue;
    }

    // Normal case: promptPrice > 0
    modelRatioMap[modelId] = roundRatioValue(promptPrice * 1000 * USD_RATIO);
    completionRatioMap[modelId] = roundRatioValue(completionPrice / promptPrice);

    // Convert input_cache_read to cache_ratio (= cache_read_price / prompt_price)
    if (cacheReadText !== '') {
      const cachePrice = parseGoFloat(cacheReadText);
      if (!Number.isNaN(cachePrice) && cachePrice >= 0) {
        cacheRatioMap[modelId] = roundRatioValue(cachePrice / promptPrice);
      }
    }
  }

  const converted: Record<string, unknown> = {};
  if (Object.keys(modelRatioMap).length > 0) converted['model_ratio'] = modelRatioMap;
  if (Object.keys(completionRatioMap).length > 0) converted['completion_ratio'] = completionRatioMap;
  if (Object.keys(cacheRatioMap).length > 0) converted['cache_ratio'] = cacheRatioMap;
  return converted;
}

function modelsDevDecodeError(text: string): Error {
  return new Error(`failed to decode models.dev response: ${text}`);
}

function parseModelsDevCost(cost: unknown): ModelsDevCost {
  const source = asRecord(cost);
  const field = (name: string): number | null => {
    const value = source[name];
    if (value === undefined || value === null) return null;
    if (typeof value !== 'number') throw modelsDevDecodeError(`cost.${name} must be a number`);
    return value;
  };
  return { input: field('input'), output: field('output'), cacheRead: field('cache_read') };
}

function isValidNonNegativeCost(value: number): boolean {
  return Number.isFinite(value) && value >= 0;
}

function buildModelsDevCandidate(provider: string, cost: ModelsDevCost): ModelsDevCandidate | null {
  if (cost.input === null) return null;
  const input = cost.input;
  if (!isValidNonNegativeCost(input)) return null;

  let output: number | null = null;
  if (cost.output !== null) {
    if (!isValidNonNegativeCost(cost.output)) return null;
    output = cost.output;
  }

  // input=0/output>0 cannot be transformed into local ratio.
  if (input === 0 && output !== null && output > 0) return null;

  let cacheRead: number | null = null;
  if (cost.cacheRead !== null && isValidNonNegativeCost(cost.cacheRead)) cacheRead = cost.cacheRead;

  return { provider, input, output, cacheRead };
}

function shouldReplaceModelsDevCandidate(current: ModelsDevCandidate, next: ModelsDevCandidate): boolean {
  const currentNonZero = current.input > 0;
  const nextNonZero = next.input > 0;
  if (currentNonZero !== nextNonZero) {
    // Prefer non-zero pricing data; this matches "cheapest non-zero" conflict policy.
    return nextNonZero;
  }
  if (nextNonZero && !nearlyEqual(next.input, current.input)) {
    return next.input < current.input;
  }
  // Stable tie-breaker for deterministic result.
  return next.provider < current.provider;
}

/**
 * `convertModelsDevToRatioData` parses models.dev `/api.json` and converts
 * provider pricing metadata into local ratio format. models.dev costs are USD
 * per 1M tokens:
 *
 *   model_ratio = input_cost_per_1M / 2
 *   completion_ratio = output_cost / input_cost
 *   cache_ratio = cache_read_cost / input_cost
 *
 * Duplicate model keys across providers are resolved by selecting the cheapest
 * non-zero input cost. If only zero-priced candidates exist, a zero ratio is
 * kept.
 */
function convertModelsDevToRatioData(bodyText: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = unmarshal(bodyText);
  } catch (error) {
    throw modelsDevDecodeError(errorMessage(error));
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    if (parsed === null) throw new Error('empty models.dev response');
    throw modelsDevDecodeError('json: expected an object');
  }
  const upstreamData = parsed as Record<string, unknown>;
  const providers = Object.keys(upstreamData).sort();
  if (providers.length === 0) throw new Error('empty models.dev response');

  const selectedCandidates = new Map<string, ModelsDevCandidate>();
  for (const provider of providers) {
    const providerData = upstreamData[provider];
    if (providerData === null || typeof providerData !== 'object' || Array.isArray(providerData)) {
      throw modelsDevDecodeError('json: provider entry must be an object');
    }
    const models = (providerData as Record<string, unknown>).models;
    if (models === undefined || models === null) continue;
    if (typeof models !== 'object' || Array.isArray(models)) {
      throw modelsDevDecodeError('json: models must be an object');
    }
    const modelRecords = models as Record<string, unknown>;
    const modelNames = Object.keys(modelRecords).sort();

    for (const modelName of modelNames) {
      const modelValue = modelRecords[modelName];
      if (modelValue !== null && (typeof modelValue !== 'object' || Array.isArray(modelValue))) {
        throw modelsDevDecodeError('json: model entry must be an object');
      }
      const cost = parseModelsDevCost(modelValue === null ? undefined : (modelValue as Record<string, unknown>).cost);
      const candidate = buildModelsDevCandidate(provider, cost);
      if (candidate === null) continue;
      const current = selectedCandidates.get(modelName);
      if (current === undefined || shouldReplaceModelsDevCandidate(current, candidate)) {
        selectedCandidates.set(modelName, candidate);
      }
    }
  }

  if (selectedCandidates.size === 0) {
    throw new Error('no valid models.dev pricing entries found');
  }

  const modelRatioMap: Record<string, unknown> = {};
  const completionRatioMap: Record<string, unknown> = {};
  const cacheRatioMap: Record<string, unknown> = {};

  for (const [modelName, candidate] of selectedCandidates) {
    if (candidate.input === 0) {
      modelRatioMap[modelName] = 0;
      continue;
    }
    modelRatioMap[modelName] = roundRatioValue(candidate.input * USD_RATIO / MODELS_DEV_INPUT_COST_RATIO_BASE);
    if (candidate.output !== null) {
      completionRatioMap[modelName] = roundRatioValue(candidate.output / candidate.input);
    }
    if (candidate.cacheRead !== null) {
      cacheRatioMap[modelName] = roundRatioValue(candidate.cacheRead / candidate.input);
    }
  }

  const converted: Record<string, unknown> = {};
  if (Object.keys(modelRatioMap).length > 0) converted['model_ratio'] = modelRatioMap;
  if (Object.keys(completionRatioMap).length > 0) converted['completion_ratio'] = completionRatioMap;
  if (Object.keys(cacheRatioMap).length > 0) converted['cache_ratio'] = cacheRatioMap;
  return converted;
}

/**
 * `controller/ratio_sync.go:416-569` — the two upstream body formats:
 *   type1: `/api/ratio_config` — `data` is a map already holding the ratio maps
 *   type2: `/api/pricing`      — `data` is a pricing list converted to type1's shape
 */
function parsePricingItems(data: unknown): PricingItem[] | null {
  if (data === null) return [];
  if (!Array.isArray(data)) return null;
  const items: PricingItem[] = [];
  for (const raw of data) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const source = raw as Record<string, unknown>;
    const modelName = source.model_name;
    if (modelName !== undefined && modelName !== null && typeof modelName !== 'string') return null;
    const quotaType = source.quota_type;
    if (quotaType !== undefined && quotaType !== null && (typeof quotaType !== 'number' || !Number.isInteger(quotaType))) return null;
    const billingMode = source.billing_mode;
    if (billingMode !== undefined && billingMode !== null && typeof billingMode !== 'string') return null;
    const billingExpr = source.billing_expr;
    if (billingExpr !== undefined && billingExpr !== null && typeof billingExpr !== 'string') return null;
    const optionalNumber = (value: unknown): number | null => {
      if (value === undefined || value === null) return null;
      if (typeof value !== 'number') throw new Error('not a number');
      return value;
    };
    let item: PricingItem;
    try {
      item = {
        modelName: typeof modelName === 'string' ? modelName : '',
        quotaType: typeof quotaType === 'number' ? quotaType : 0,
        modelRatio: optionalNumber(source.model_ratio),
        modelPrice: optionalNumber(source.model_price),
        completionRatio: optionalNumber(source.completion_ratio),
        cacheRatio: optionalNumber(source.cache_ratio),
        createCacheRatio: optionalNumber(source.create_cache_ratio),
        imageRatio: optionalNumber(source.image_ratio),
        audioRatio: optionalNumber(source.audio_ratio),
        audioCompletionRatio: optionalNumber(source.audio_completion_ratio),
        billingMode: typeof billingMode === 'string' ? billingMode : '',
        billingExpr: typeof billingExpr === 'string' ? billingExpr : '',
      };
    } catch {
      return null;
    }
    items.push(item);
  }
  return items;
}

function parseRatioConfigResponse(bodyText: string, uniqueName: string, channelName: string): UpstreamResult {
  const failure = (message: string): UpstreamResult => ({ name: uniqueName, err: message });
  let envelope: unknown;
  try {
    envelope = unmarshal(bodyText);
  } catch (error) {
    sysLog(logText('json decode failed from %s: %s', channelName, errorMessage(error)));
    return failure(errorMessage(error));
  }
  if (envelope === null || typeof envelope !== 'object' || Array.isArray(envelope)) {
    return failure('json: expected an object upstream response');
  }
  const body = envelope as Record<string, unknown>;
  const success = body.success;
  const message = body.message;
  if (success !== undefined && success !== null && typeof success !== 'boolean') return failure('json: success must be a boolean');
  if (message !== undefined && message !== null && typeof message !== 'string') return failure('json: message must be a string');
  if (success !== true) return failure(typeof message === 'string' ? message : '');

  const hasData = Object.hasOwn(body, 'data');
  const data = body.data;

  // Try the type1 shape first: an object carrying at least one sync field.
  if (hasData && data !== null && typeof data === 'object' && !Array.isArray(data)) {
    const type1Data = data as Record<string, unknown>;
    if (PRICING_SYNC_FIELDS.some((field) => Object.hasOwn(type1Data, field))) {
      return { name: uniqueName, data: type1Data };
    }
  }

  // Otherwise the type2 shape: a list of per-model pricing entries.
  if (!hasData) return failure('failed to parse the upstream response');
  const items = parsePricingItems(data);
  if (items === null) {
    sysLog(logText('unrecognized data format from %s', channelName));
    return failure('failed to parse the upstream response');
  }

  const modelRatioMap: Record<string, number> = {};
  const completionRatioMap: Record<string, number> = {};
  const cacheRatioMap: Record<string, number> = {};
  const createCacheRatioMap: Record<string, number> = {};
  const imageRatioMap: Record<string, number> = {};
  const audioRatioMap: Record<string, number> = {};
  const audioCompletionRatioMap: Record<string, number> = {};
  const modelPriceMap: Record<string, number> = {};
  const billingModeMap: Record<string, string> = {};
  const billingExprMap: Record<string, string> = {};

  for (const item of items) {
    if (item.modelName === '') continue;
    if (item.billingMode === BILLING_MODE_TIERED_EXPR) {
      billingModeMap[item.modelName] = BILLING_MODE_TIERED_EXPR;
      billingExprMap[item.modelName] = item.billingExpr;
      continue;
    }
    if (item.quotaType === 1) {
      if (item.modelPrice !== null) modelPriceMap[item.modelName] = item.modelPrice;
    } else {
      if (item.modelRatio !== null) modelRatioMap[item.modelName] = item.modelRatio;
      if (item.completionRatio !== null) completionRatioMap[item.modelName] = item.completionRatio;
    }
    if (item.cacheRatio !== null) cacheRatioMap[item.modelName] = item.cacheRatio;
    if (item.createCacheRatio !== null) createCacheRatioMap[item.modelName] = item.createCacheRatio;
    if (item.imageRatio !== null) imageRatioMap[item.modelName] = item.imageRatio;
    if (item.audioRatio !== null) audioRatioMap[item.modelName] = item.audioRatio;
    if (item.audioCompletionRatio !== null) audioCompletionRatioMap[item.modelName] = item.audioCompletionRatio;
  }

  const converted: Record<string, unknown> = {};
  if (Object.keys(modelRatioMap).length > 0) converted['model_ratio'] = modelRatioMap;
  if (Object.keys(completionRatioMap).length > 0) converted['completion_ratio'] = completionRatioMap;
  if (Object.keys(cacheRatioMap).length > 0) converted['cache_ratio'] = cacheRatioMap;
  if (Object.keys(createCacheRatioMap).length > 0) converted['create_cache_ratio'] = createCacheRatioMap;
  if (Object.keys(imageRatioMap).length > 0) converted['image_ratio'] = imageRatioMap;
  if (Object.keys(audioRatioMap).length > 0) converted['audio_ratio'] = audioRatioMap;
  if (Object.keys(audioCompletionRatioMap).length > 0) converted['audio_completion_ratio'] = audioCompletionRatioMap;
  if (Object.keys(modelPriceMap).length > 0) converted['model_price'] = modelPriceMap;
  if (Object.keys(billingModeMap).length > 0) converted[BILLING_MODE_FIELD] = billingModeMap;
  if (Object.keys(billingExprMap).length > 0) converted[BILLING_EXPR_FIELD] = billingExprMap;
  return { name: uniqueName, data: converted };
}

function parseFetchRequest(body: unknown): FetchRequest | null {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return null;
  const raw = body as Record<string, unknown>;
  const channelIds: number[] = [];
  if (raw.channel_ids !== undefined && raw.channel_ids !== null) {
    if (!Array.isArray(raw.channel_ids)) return null;
    for (const id of raw.channel_ids) {
      if (typeof id !== 'number' || !Number.isInteger(id)) return null;
      channelIds.push(id);
    }
  }
  const upstreams: InternalUpstream[] = [];
  if (raw.upstreams !== undefined && raw.upstreams !== null) {
    if (!Array.isArray(raw.upstreams)) return null;
    for (const entry of raw.upstreams) {
      if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return null;
      const source = entry as Record<string, unknown>;
      let id = 0;
      if (source.id !== undefined && source.id !== null) {
        if (typeof source.id !== 'number' || !Number.isInteger(source.id)) return null;
        id = source.id;
      }
      for (const field of ['name', 'base_url', 'endpoint']) {
        const value = source[field];
        if (value !== undefined && value !== null && typeof value !== 'string') return null;
      }
      upstreams.push({
        id,
        name: typeof source.name === 'string' ? source.name : '',
        baseUrl: typeof source.base_url === 'string' ? source.base_url : '',
        endpoint: typeof source.endpoint === 'string' ? source.endpoint : '',
        setting: null,
      });
    }
  }
  let timeout = 0;
  if (raw.timeout !== undefined && raw.timeout !== null) {
    if (typeof raw.timeout !== 'number' || !Number.isInteger(raw.timeout)) return null;
    timeout = raw.timeout;
  }
  let includeUnchanged = false;
  if (raw.include_unchanged !== undefined && raw.include_unchanged !== null) {
    if (typeof raw.include_unchanged !== 'boolean') return null;
    includeUnchanged = raw.include_unchanged;
  }
  return { channelIds, upstreams, timeout, includeUnchanged };
}

@Injectable()
export class RatioSyncService {
  constructor(private readonly database: DatabaseService) {}

  /** `controller/ratio_sync.go:GetSyncableChannels`. */
  async getSyncableChannels(res: Response): Promise<void> {
    let channels: Channel[];
    try {
      channels = await this.database.main.channel.findMany({
        orderBy: [{ priority: 'desc' }, { id: 'desc' }],
      });
    } catch (error) {
      apiError(res, error instanceof Error ? error : new Error(String(error)));
      return;
    }

    const syncableChannels = [];
    for (const channel of channels) {
      const baseURL = channelBaseURL(channel);
      if (baseURL !== '') {
        syncableChannels.push(marshalSyncableChannel({
          id: channel.id,
          name: channel.name,
          baseUrl: baseURL,
          status: channel.status,
          type: channel.type,
        }));
      }
    }

    syncableChannels.push(marshalSyncableChannel({
      id: OFFICIAL_RATIO_PRESET_ID,
      name: OFFICIAL_RATIO_PRESET_NAME,
      baseUrl: OFFICIAL_RATIO_PRESET_BASE_URL,
      status: 1,
      type: 0,
    }));
    syncableChannels.push(marshalSyncableChannel({
      id: MODELS_DEV_PRESET_ID,
      name: MODELS_DEV_PRESET_NAME,
      baseUrl: MODELS_DEV_PRESET_BASE_URL,
      status: 1,
      type: 0,
    }));

    apiSuccess(res, syncableChannels);
  }

  /** `controller/ratio_sync.go:FetchUpstreamRatios` — fetch and preview only. */
  async fetchUpstreamRatios(body: unknown, res: Response): Promise<void> {
    const req = parseFetchRequest(body);
    if (req === null) {
      sysLog(logText('failed to bind upstream request: %s', 'invalid request body'));
      apiErrorStatus(res, 400, newMessage('Invalid request parameter format'));
      return;
    }

    const timeout = req.timeout <= 0 ? DEFAULT_TIMEOUT_SECONDS : req.timeout;
    const upstreams: InternalUpstream[] = [];

    if (req.upstreams.length > 0) {
      for (const upstream of req.upstreams) {
        if (upstream.baseUrl.startsWith('http')) {
          upstreams.push({
            ...upstream,
            endpoint: upstream.endpoint === '' ? DEFAULT_ENDPOINT : upstream.endpoint,
            baseUrl: upstream.baseUrl.replace(/\/+$/, ''),
          });
        }
      }
    } else if (req.channelIds.length > 0) {
      let dbChannels: Channel[];
      try {
        dbChannels = await this.database.main.channel.findMany({ where: { id: { in: req.channelIds } } });
      } catch (error) {
        sysLog(logText('failed to query channels: %s', errorMessage(error)));
        apiErrorStatus(res, 500, newMessage('Failed to query channels'));
        return;
      }
      for (const channel of dbChannels) {
        const base = channelBaseURL(channel);
        if (base.startsWith('http')) {
          upstreams.push({
            id: channel.id,
            name: channel.name,
            baseUrl: base.replace(/\/+$/, ''),
            endpoint: '',
            setting: channel.setting,
          });
        }
      }
    }

    if (upstreams.length === 0) {
      apiErrorT(res, 'No valid upstream channel');
      return;
    }

    const results: UpstreamResult[] = new Array<UpstreamResult>(upstreams.length);
    let cursor = 0;
    const workers = Array.from(
      { length: Math.min(MAX_CONCURRENT_FETCHES, upstreams.length) },
      () => (async () => {
        while (cursor < upstreams.length) {
          const index = cursor++;
          results[index] = await this.fetchOne(upstreams[index], timeout);
        }
      })(),
    );
    await Promise.all(workers);

    const localData = effectivePricingSyncData(await this.localPricingSyncData());

    const testResults = [];
    const successfulChannels: { name: string; data: Record<string, unknown> }[] = [];
    for (const result of results) {
      if (result.err !== undefined) {
        testResults.push(marshalTestResult({ name: result.name, status: 'error', error: result.err }));
      } else {
        testResults.push(marshalTestResult({ name: result.name, status: 'success' }));
        successfulChannels.push({ name: result.name, data: effectivePricingSyncData(result.data ?? {}) });
      }
    }

    const differences = buildDifferences(localData, successfulChannels);

    interface ModelSyncPrices {
      current: Record<string, unknown>;
      upstreams: Record<string, Record<string, unknown>>;
    }
    const models = new Set(Object.keys(differences));
    if (req.includeUnchanged) {
      for (const channel of successfulChannels) {
        for (const field of PRICING_SYNC_FIELDS) {
          for (const name of Object.keys(asRecord(channel.data[field]))) models.add(name);
        }
      }
    }
    const prices: Record<string, ModelSyncPrices> = {};
    for (const name of models) {
      const row: ModelSyncPrices = { current: modelPricingSyncValues(localData, name), upstreams: {} };
      let expressionPriority = asRecord(localData[BILLING_MODE_FIELD])[name] === BILLING_MODE_TIERED_EXPR;
      for (const channel of successfulChannels) {
        if (asRecord(channel.data[BILLING_MODE_FIELD])[name] === BILLING_MODE_TIERED_EXPR) {
          expressionPriority = true;
          break;
        }
      }
      for (const channel of successfulChannels) {
        const candidate = modelPricingSyncValues(channel.data, name);
        if (expressionPriority && candidate[BILLING_MODE_FIELD] !== BILLING_MODE_TIERED_EXPR) continue;
        if (Object.hasOwn(candidate, 'model_ratio')
          || Object.hasOwn(candidate, 'model_price')
          || Object.hasOwn(candidate, BILLING_EXPR_FIELD)) {
          row.upstreams[channel.name] = candidate;
        }
      }
      if (Object.keys(row.upstreams).length > 0) prices[name] = row;
    }

    const differencesOut: Record<string, Record<string, unknown>> = {};
    for (const [modelName, fields] of Object.entries(differences)) {
      differencesOut[modelName] = {};
      for (const [ratioType, item] of Object.entries(fields)) {
        differencesOut[modelName][ratioType] = marshalDifferenceItem(item);
      }
    }

    res.status(200).json({
      success: true,
      data: {
        differences: differencesOut,
        prices,
        test_results: testResults,
      },
    });
  }

  /**
   * `controller/ratio_sync.go:getLocalPricingSyncData` — the gateway's own
   * pricing maps, including the billing-engine mode/expression copies that
   * follow the builtin tiered expressions.
   */
  private async localPricingSyncData(): Promise<Record<string, unknown>> {
    const settings = await loadPricingSettings(this.database.main);
    const data: Record<string, unknown> = {
      model_ratio: settings.modelRatios,
      completion_ratio: settings.completionRatios,
      cache_ratio: settings.cacheRatios,
      create_cache_ratio: settings.createCacheRatios,
      model_price: settings.modelPrices,
      image_ratio: settings.imageRatios,
      audio_ratio: settings.audioRatios,
      audio_completion_ratio: settings.audioCompletionRatios,
    };
    const modes: Record<string, string> = { ...settings.billingModes };
    for (const model of Object.keys(BUILTIN_BILLING_EXPR)) {
      if (!Object.hasOwn(modes, model) && billingModeForModel(model, settings) === BILLING_MODE_TIERED_EXPR) {
        modes[model] = BILLING_MODE_TIERED_EXPR;
      }
    }
    if (Object.keys(modes).length > 0) data[BILLING_MODE_FIELD] = modes;
    const expressions: Record<string, string> = { ...settings.billingExprs };
    for (const model of Object.keys(BUILTIN_BILLING_EXPR)) {
      if (Object.hasOwn(expressions, model)) continue;
      const expression = billingExpressionForModel(model, settings);
      if (expression !== undefined) expressions[model] = expression;
    }
    if (Object.keys(expressions).length > 0) data[BILLING_EXPR_FIELD] = expressions;
    return data;
  }

  private async fetchOne(upstream: InternalUpstream, timeoutSeconds: number): Promise<UpstreamResult> {
    const isOpenRouter = upstream.endpoint === 'openrouter';
    let endpoint = upstream.endpoint;
    let fullURL: string;
    if (isOpenRouter) {
      fullURL = upstream.baseUrl + '/v1/models';
    } else if (endpoint.startsWith('http://') || endpoint.startsWith('https://')) {
      fullURL = endpoint;
    } else {
      if (endpoint === '') endpoint = DEFAULT_ENDPOINT;
      else if (!endpoint.startsWith('/')) endpoint = '/' + endpoint;
      fullURL = upstream.baseUrl + endpoint;
    }
    const isModelsDev = isModelsDevAPIEndpoint(fullURL);
    const uniqueName = upstream.id !== 0 ? `${upstream.name}(${upstream.id})` : upstream.name;
    const fail = (message: string): UpstreamResult => ({ name: uniqueName, err: message });

    try {
      const headers: Record<string, string> = {};
      // OpenRouter requires Bearer token auth
      if (isOpenRouter) {
        if (upstream.id === 0) return fail('OpenRouter requires a valid channel with API key');
        const row = await this.database.main.channel.findUnique({ where: { id: upstream.id } });
        if (row === null) return fail('failed to get channel key: channel not found');
        let usingKey: string;
        try {
          usingKey = (await selectChannelCredential(this.database.main, row)).usingKey;
        } catch (error) {
          return fail(`failed to get enabled channel key: ${errorMessage(error)}`);
        }
        if (usingKey.trim() === '') return fail('no API key configured for this channel');
        headers['Authorization'] = `Bearer ${usingKey.trim()}`;
      }

      // The request context deadline covers every retry attempt, as Go's does.
      const controller = new AbortController();
      const timer = setTimeout(
        () => controller.abort(new Error('context deadline exceeded')),
        timeoutSeconds * 1000,
      );
      let response: ChannelHttpResponse;
      try {
        let lastError: Error | null = null;
        response = null as unknown as ChannelHttpResponse;
        // Simple retry: at most 3 attempts, exponential backoff.
        for (let attempt = 0; attempt < 3; attempt += 1) {
          try {
            response = await sendChannelHttp({ setting: upstream.setting }, {
              method: 'GET',
              url: fullURL,
              headers,
              timeoutMs: timeoutSeconds * 1000,
              maxBytes: MAX_RATIO_CONFIG_BYTES,
              signal: controller.signal,
            });
            lastError = null;
            break;
          } catch (error) {
            lastError = error instanceof Error ? error : new Error(String(error));
            if (attempt < 2) {
              await new Promise<void>((resolve) => setTimeout(resolve, 200 * (1 << attempt)));
            }
          }
        }
        if (lastError !== null) {
          sysLog(logText('http error on %s: %s', upstream.name, lastError.message));
          return fail(lastError.message);
        }
      } finally {
        clearTimeout(timer);
      }

      if (response.status !== 200) {
        sysLog(logText('non-200 from %s: %s', upstream.name, String(response.status)));
        return fail(String(response.status));
      }

      // Content-Type validation: unexpected types are logged, not rejected.
      const contentType = response.headers['content-type'];
      const ct = Array.isArray(contentType) ? contentType[0] ?? '' : contentType ?? '';
      if (ct !== '' && !ct.toLowerCase().includes('application/json')) {
        sysLog(logText('unexpected content-type from %s: %s', upstream.name, ct));
      }

      const bodyText = response.body.toString('utf8');

      // type3: OpenRouter /v1/models -> convert per-token pricing to ratios
      if (isOpenRouter) {
        try {
          return { name: uniqueName, data: convertOpenRouterToRatioData(bodyText) };
        } catch (error) {
          sysLog(logText('OpenRouter parse failed from %s: %s', upstream.name, errorMessage(error)));
          return fail(errorMessage(error));
        }
      }

      // type4: models.dev /api.json -> convert provider model pricing to ratios
      if (isModelsDev) {
        try {
          return { name: uniqueName, data: convertModelsDevToRatioData(bodyText) };
        } catch (error) {
          sysLog(logText('models.dev parse failed from %s: %s', upstream.name, errorMessage(error)));
          return fail(errorMessage(error));
        }
      }

      return parseRatioConfigResponse(bodyText, uniqueName, upstream.name);
    } catch (error) {
      return fail(errorMessage(error));
    }
  }
}
