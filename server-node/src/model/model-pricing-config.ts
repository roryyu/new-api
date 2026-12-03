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
 * (lines 24-758): the eleven pricing
 * option keys, the version hash the pricing editor saves against, the effective
 * price the console displays, the snapshot behind `/api/option/model_pricing`
 * and the locked, transactional write path both `/api/option` (single key) and
 * the model-level PATCH (a batch of drafts) share.
 *
 * `GetModelPricingIssues` is ported in `src/service/task-plugin-pricing.ts`, so
 * this file provides the snapshot the issues view reads through it. Node keeps
 * no in-memory pricing maps, so the original implementation's trailing `RefreshPricing` /
 * `InvalidateExposedDataCache` calls have no counterpart here: the pricing
 * loaders re-read the option rows per request.
 */

import { createHash } from 'node:crypto';
import type { Prisma, PrismaClient } from '../../generated/sqlite';

import { compileFromCache, usedVars, usesChatQuantities } from '../billingexpr/compile';
import { marshal, unmarshal } from '../common/json';
import { logText } from '../common/log-text';
import { sysError } from '../common/sys-log';
import { pluginRecord } from '../plugin-runtime/contract';
import type { LoadedPlugin } from '../plugin-runtime/runtime';
import {
  billingDetailsJson,
  resolveCacheWriteMode,
  resolveLegacyBillingDetails,
} from './model-pricing-description';
import { formatMatchingModelName } from './relay-model';
import { lockForUpdate, quoteIdentifier } from './sql-lock';
import type { DatabaseEngine } from '../db/dsn';
import { BUILTIN_BILLING_EXPR } from '../setting/billing-setting/builtin-billing';
import {
  BILLING_MODE_TIERED_EXPR,
  PLUGIN_BILLING_EXPR_OPTION,
  pluginBillingExprKey,
  smokeTestExpr,
  smokeTestTaskExpr,
  splitPluginBillingExprKey,
} from '../setting/billing-setting/tiered-billing';
import { operationSetting } from '../setting/operation-setting/operation-setting';
import {
  DEFAULT_AUDIO_COMPLETION_RATIOS,
  DEFAULT_AUDIO_RATIOS,
  DEFAULT_CACHE_RATIOS,
  DEFAULT_CACHE_RATIO,
  DEFAULT_COMPLETION_RATIOS,
  DEFAULT_CREATE_CACHE_RATIOS,
  DEFAULT_CREATE_CACHE_RATIO,
  DEFAULT_IMAGE_RATIOS,
  DEFAULT_IMAGE_RATIO,
  DEFAULT_MODEL_PRICES,
  DEFAULT_MODEL_RATIOS,
} from '../setting/ratio-setting/default-pricing';
import { resolveCompletionRatioInfo } from '../setting/ratio-setting/pricing';
import { relaysModel, taskExprCompatible, taskPriceExpr } from '../service/task-plugin-pricing';

/** One model's configuration, keyed by the existing option names (`PricingValues`). */
export type PricingValues = Record<string, unknown>;

/** `model.ModelPricingChange`. */
export interface ModelPricingChange {
  model_name: string;
  expected_version: string;
  pricing: PricingValues;
  reset?: boolean;
}

/** `model.ErrModelPricingConflict` — the PATCH handler maps it to HTTP 409. */
export class ModelPricingConflictError extends Error {
  constructor(modelName = '') {
    super(modelName === '' ? CONFLICT_TEXT : `${CONFLICT_TEXT}: ${modelName}`);
    this.name = 'ModelPricingConflictError';
  }
}

const CONFLICT_TEXT = 'model pricing changed; reload before saving';

/**
 * `modelPricingOptionKeys` (lines 69-73). Lock order is stable across
 * instances; the list is also the set of keys a pricing write persists.
 */
export const MODEL_PRICING_OPTION_KEYS: readonly string[] = [
  'AudioCompletionRatio', 'AudioRatio', 'CacheRatio', 'CompletionRatio',
  'CreateCacheRatio', 'ImageRatio', 'ModelPrice', 'ModelRatio',
  'billing_setting.billing_expr', 'billing_setting.billing_mode', PLUGIN_BILLING_EXPR_OPTION,
];

/** `IsModelPricingOption` (line 77). */
export function isModelPricingOption(key: string): boolean {
  return MODEL_PRICING_OPTION_KEYS.includes(key);
}

/** `ModelPricingVersion` (line 81): sha256 over the original implementation's map encoding. */
export function modelPricingVersion(values: PricingValues): string {
  return createHash('sha256').update(marshal(values, true), 'utf8').digest('hex');
}

/** `defaultPricingMaps` (line 86) plus `ratio_setting.GetDefaultPricingMaps`. */
export function defaultPricingMaps(): Record<string, Record<string, unknown>> {
  const result: Record<string, Record<string, unknown>> = {};
  for (const key of MODEL_PRICING_OPTION_KEYS) result[key] = {};
  const defaults: Record<string, Record<string, number>> = {
    ModelPrice: DEFAULT_MODEL_PRICES,
    ModelRatio: DEFAULT_MODEL_RATIOS,
    CompletionRatio: DEFAULT_COMPLETION_RATIOS,
    CacheRatio: DEFAULT_CACHE_RATIOS,
    CreateCacheRatio: DEFAULT_CREATE_CACHE_RATIOS,
    ImageRatio: DEFAULT_IMAGE_RATIOS,
    AudioRatio: DEFAULT_AUDIO_RATIOS,
    AudioCompletionRatio: DEFAULT_AUDIO_COMPLETION_RATIOS,
  };
  for (const [key, values] of Object.entries(defaults)) result[key] = { ...values };
  return result;
}

/** `readModelPricingMaps` (line 99). */
export async function readModelPricingMaps(
  db: Prisma.TransactionClient,
): Promise<{ values: Record<string, Record<string, unknown>>; existing: Set<string>; duplicated: string[] }> {
  const rows = await db.option.findMany({
    where: { key: { in: [...MODEL_PRICING_OPTION_KEYS] } },
    select: { key: true, value: true },
  });
  const values = defaultPricingMaps();
  const existing = new Set<string>();
  const counts = new Map<string, number>();
  for (const row of rows) {
    const entries = pricingObject(row.value, row.key);
    values[row.key] = entries;
    existing.add(row.key);
    counts.set(row.key, (counts.get(row.key) ?? 0) + 1);
  }
  const duplicated = MODEL_PRICING_OPTION_KEYS.filter((key) => (counts.get(key) ?? 0) > 1);
  return { values, existing, duplicated };
}

/** `modelPricingValues` (line 128): one model's editable draft out of the maps. */
export function modelPricingValues(values: Record<string, Record<string, unknown>>, name: string): PricingValues {
  const result: PricingValues = {};
  for (const key of MODEL_PRICING_OPTION_KEYS) {
    if (key === PLUGIN_BILLING_EXPR_OPTION) {
      const variants: Record<string, unknown> = {};
      for (const [variant, expression] of Object.entries(values[key])) {
        const split = splitPluginBillingExprKey(variant);
        if (split !== null && split.model === name) variants[split.plugin] = expression;
      }
      if (Object.keys(variants).length > 0) result[key] = variants;
      continue;
    }
    if (Object.hasOwn(values[key], name)) result[key] = values[key][name];
  }
  return result;
}

/** `replaceModelPricing` (line 152): write one draft back into the maps. */
export function replaceModelPricing(
  values: Record<string, Record<string, unknown>>,
  name: string,
  draft: PricingValues,
): void {
  for (const key of MODEL_PRICING_OPTION_KEYS) {
    if (key === PLUGIN_BILLING_EXPR_OPTION) {
      for (const variant of Object.keys(values[key])) {
        const split = splitPluginBillingExprKey(variant);
        if (split !== null && split.model === name) delete values[key][variant];
      }
      const variants = draft[key];
      if (variants !== null && typeof variants === 'object' && !Array.isArray(variants)) {
        for (const [plugin, expression] of Object.entries(variants as Record<string, unknown>)) {
          values[key][pluginBillingExprKey(plugin, name)] = expression;
        }
      }
      continue;
    }
    delete values[key][name];
    if (Object.hasOwn(draft, key)) values[key][name] = draft[key];
  }
}

/** `effectiveModelPricing` (line 173): defaults and engine rules applied, nothing persisted. */
export function effectiveModelPricing(values: Record<string, Record<string, unknown>>, name: string): PricingValues {
  const result = modelPricingValues(values, name);
  const alias = formatMatchingModelName(name);
  for (const key of ['ModelPrice', 'ModelRatio', 'CompletionRatio', 'AudioRatio', 'AudioCompletionRatio']) {
    delete result[key];
    if (Object.hasOwn(values[key], alias)) result[key] = values[key][alias];
  }
  let mode = typeof result['billing_setting.billing_mode'] === 'string' ? (result['billing_setting.billing_mode'] as string) : '';
  if (mode === '') {
    const hasPrice = Object.hasOwn(result, 'ModelPrice');
    const hasRatio = Object.hasOwn(result, 'ModelRatio');
    if (BUILTIN_BILLING_EXPR[name] !== undefined && !hasPrice && !hasRatio) mode = BILLING_MODE_TIERED_EXPR;
  }
  if (mode === BILLING_MODE_TIERED_EXPR) {
    result['billing_setting.billing_mode'] = mode;
    if (!Object.hasOwn(result, 'billing_setting.billing_expr') && BUILTIN_BILLING_EXPR[name] !== undefined) {
      result['billing_setting.billing_expr'] = BUILTIN_BILLING_EXPR[name];
    }
    return result;
  }
  if (Object.hasOwn(result, 'ModelPrice')) return result;
  if (!Object.hasOwn(result, 'ModelRatio') && operationSetting.selfUseModeEnabled) result['ModelRatio'] = 37.5;
  const configuredCompletion = typeof result['CompletionRatio'] === 'number' ? (result['CompletionRatio'] as number) : undefined;
  result['CompletionRatio'] = resolveCompletionRatioInfo(name, configuredCompletion).ratio;
  const fallbacks: Record<string, number> = {
    CacheRatio: DEFAULT_CACHE_RATIO,
    CreateCacheRatio: DEFAULT_CREATE_CACHE_RATIO,
    ImageRatio: DEFAULT_IMAGE_RATIO,
  };
  for (const [key, fallback] of Object.entries(fallbacks)) {
    if (!Object.hasOwn(result, key)) result[key] = fallback;
  }
  return result;
}

/** `PreviewModelPricing` (line 227) — no write side effects. */
export async function previewModelPricing(
  db: Prisma.TransactionClient,
  name: string,
  draft: PricingValues | null | undefined,
  plugins: ModelPricingPlugins,
): Promise<PricingValues> {
  if (draft === null || draft === undefined) throw new Error('pricing draft is required');
  const { values } = await readModelPricingMaps(db);
  await validateModelPricing(name, draft, modelPricingValues(values, name), plugins);
  replaceModelPricing(values, name, draft);
  return effectiveModelPricing(values, name);
}

// ---------------------------------------------------------------------------
// Snapshot (`GetModelPricingSnapshot`)
// ---------------------------------------------------------------------------

export interface ModelPricingPluginVariant {
  plugin_key: string;
  plugin_name: string;
  icon?: string;
  usage_schema: Record<string, unknown>;
  usage_examples?: unknown[];
  configured: string;
  effective: string;
  compatible: boolean;
  relay?: boolean;
  stale?: boolean;
}

export interface ModelPricingEntry {
  effective: PricingValues;
  cache_write_mode?: string;
  billing_details: Record<string, unknown>;
  plugin_variants?: ModelPricingPluginVariant[];
  model_name: string;
  version: string;
  configured: PricingValues;
  usage_schema?: Record<string, unknown>;
}

export interface ModelPricingSnapshot {
  entries: ModelPricingEntry[];
  options: Record<string, string>;
  empty_version: string;
}

/** The plugin views `GetModelPricingSnapshot` needs from the live generation. */
export interface ModelPricingPlugins {
  get(key: string): LoadedPlugin | null;
  byModel(model: string): LoadedPlugin | null;
  pluginsByModel(model: string): LoadedPlugin[];
  sharedModel(model: string): boolean;
  taskAlias(model: string): Promise<{ pluginKey: string; declared: string } | null>;
  /** `model.GetEnabledModels`, the enabled `abilities.model` distinct list. */
  enabledModels(): Promise<string[]>;
  /** `billing_setting.GetPluginBillingExprCopy` for the built-in display merge. */
  storedVariants: Record<string, string>;
}

/** `GetModelPricingSnapshot` (line 242). */
export async function getModelPricingSnapshot(
  db: Prisma.TransactionClient,
  names: string[],
  plugins: ModelPricingPlugins,
): Promise<ModelPricingSnapshot> {
  const { values } = await readModelPricingMaps(db);
  const builtins: Record<string, string> = { ...BUILTIN_BILLING_EXPR };
  const list = [...names];
  if (list.length === 0) {
    const nameSet = new Set<string>();
    for (const [key, entries] of Object.entries(values)) {
      for (const name of Object.keys(entries)) {
        if (key === PLUGIN_BILLING_EXPR_OPTION) {
          const split = splitPluginBillingExprKey(name);
          if (split === null) continue;
          nameSet.add(split.model);
          continue;
        }
        nameSet.add(name);
      }
    }
    // A built-in price is listed once it is saved or an enabled channel serves it.
    for (const name of await plugins.enabledModels()) {
      if (Object.hasOwn(builtins, name)) nameSet.add(name);
    }
    for (const name of Object.keys(builtins)) if (!nameSet.has(name)) delete builtins[name];
    list.push(...nameSet);
  }
  list.sort();
  const result: ModelPricingSnapshot = {
    entries: [],
    options: {},
    empty_version: modelPricingVersion({}),
  };
  for (const name of list) {
    const configured = modelPricingValues(values, name);
    const effective = effectiveModelPricing(values, name);
    // `ModelPricingEntry` embeds `ModelPricingDescription`, so every entry
    // carries the same display fields the previews return.
    const entry: ModelPricingEntry = {
      effective,
      cache_write_mode: resolveCacheWriteMode(name, configured),
      billing_details: billingDetailsJson(resolveLegacyBillingDetails(name, effective, configured)),
      model_name: name,
      version: modelPricingVersion(configured),
      configured,
    };
    const byModel = plugins.byModel(name);
    if (byModel !== null) {
      const usage = usageForModel(byModel, name);
      if (Object.keys(usage).length > 0) entry.usage_schema = usage;
    } else {
      const alias = await plugins.taskAlias(name);
      if (alias !== null) {
        const plugin = plugins.get(alias.pluginKey);
        if (plugin !== null) {
          const usage = usageForModel(plugin, alias.declared);
          if (Object.keys(usage).length > 0) entry.usage_schema = usage;
        }
      }
    }
    const configuredVariants = asRecord(configured[PLUGIN_BILLING_EXPR_OPTION]);
    const variants: ModelPricingPluginVariant[] = [];
    const keys = new Set<string>();
    for (const plugin of plugins.pluginsByModel(name)) keys.add(plugin.key);
    for (const key of Object.keys(configuredVariants)) keys.add(key);
    for (const key of [...keys].sort()) {
      const configuredExpr = typeof configuredVariants[key] === 'string' ? (configuredVariants[key] as string) : '';
      const overridden = Object.hasOwn(configuredVariants, key);
      const plugin = plugins.get(key);
      if (plugin === null || !pluginModels(plugin).includes(name)) {
        const variant: ModelPricingPluginVariant = {
          plugin_key: key,
          plugin_name: plugin === null ? key : String(plugin.meta['name'] ?? key),
          usage_schema: {},
          configured: configuredExpr,
          effective: '',
          compatible: false,
          stale: true,
        };
        if (plugin !== null && typeof plugin.meta['icon'] === 'string' && plugin.meta['icon'] !== '') variant.icon = plugin.meta['icon'];
        variants.push(variant);
        continue;
      }
      let expression = configuredExpr;
      if (!overridden && effective['billing_setting.billing_mode'] === BILLING_MODE_TIERED_EXPR) {
        expression = typeof effective['billing_setting.billing_expr'] === 'string' ? (effective['billing_setting.billing_expr'] as string) : '';
      }
      const relay = relaysModel(plugin, name);
      const schema = usageForModel(plugin, name);
      const examples = usageExamplesForModel(plugin, name);
      const variant: ModelPricingPluginVariant = {
        plugin_key: plugin.key,
        plugin_name: String(plugin.meta['name'] ?? plugin.key),
        usage_schema: schema,
        configured: configuredExpr,
        effective: expression,
        compatible: taskExprCompatible(expression, schema) && taskPriceExpr(expression, overridden, relay),
      };
      if (typeof plugin.meta['icon'] === 'string' && plugin.meta['icon'] !== '') variant.icon = plugin.meta['icon'];
      if (examples.length > 0) variant.usage_examples = examples;
      if (relay) variant.relay = true;
      variants.push(variant);
    }
    if (variants.length > 0) entry.plugin_variants = variants;
    result.entries.push(entry);
  }
  // Built-in expressions are display defaults only; per-model writes never
  // persist them, but the full-map editor still shows them.
  for (const [name, expression] of Object.entries(builtins)) {
    if (effectiveModelPricing(values, name)['billing_setting.billing_mode'] !== BILLING_MODE_TIERED_EXPR) continue;
    if (!Object.hasOwn(values['billing_setting.billing_mode'], name)) values['billing_setting.billing_mode'][name] = BILLING_MODE_TIERED_EXPR;
    if (!Object.hasOwn(values['billing_setting.billing_expr'], name)) values['billing_setting.billing_expr'][name] = expression;
  }
  for (const key of MODEL_PRICING_OPTION_KEYS) result.options[key] = marshal(values[key], true);
  return result;
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

/** `ValidateModelPricing` (line 486) for a stored-option read, used by `/api/option`. */
export async function validateStoredModelPricing(
  name: string,
  values: PricingValues,
  plugins: ModelPricingPlugins,
): Promise<void> {
  const variants: Record<string, unknown> = {};
  for (const [key, expression] of Object.entries(plugins.storedVariants)) {
    const split = splitPluginBillingExprKey(key);
    if (split !== null && split.model === name) variants[split.plugin] = expression;
  }
  const previous: PricingValues = { [PLUGIN_BILLING_EXPR_OPTION]: variants };
  const stored = storedBillingExpression(name, plugins);
  if (stored !== null) previous['billing_setting.billing_expr'] = stored;
  await validateModelPricing(name, values, previous, plugins);
}

/**
 * `validateModelPricing` (line 502). `previous` is the model's stored draft, so
 * an unchanged stale override cannot bypass validation through a stale cache.
 */
export async function validateModelPricing(
  name: string,
  values: PricingValues,
  previous: PricingValues,
  plugins: ModelPricingPlugins,
): Promise<void> {
  if (name.trim() === '') throw new Error('model name is required');
  const previousVariants = asRecord(previous[PLUGIN_BILLING_EXPR_OPTION]);
  const variants: Record<string, unknown> = {};
  if (Object.hasOwn(values, PLUGIN_BILLING_EXPR_OPTION)) {
    const supplied = values[PLUGIN_BILLING_EXPR_OPTION];
    if (supplied === null || typeof supplied !== 'object' || Array.isArray(supplied)) {
      throw new Error('plugin billing expressions must be a plugin-to-expression object');
    }
    Object.assign(variants, supplied as Record<string, unknown>);
    for (const [key, value] of Object.entries(variants)) {
      const expression = typeof value === 'string' ? value : '';
      if (typeof value !== 'string' || expression.trim() === '') {
        throw new Error(`model ${name}: plugin ${key}: billing expression is required`);
      }
      const plugin = plugins.get(key);
      const declared = plugin !== null && pluginModels(plugin).includes(name);
      // An unchanged override stays saveable after its plugin disappears or
      // stops declaring the model; a sole provider keeps it after narrowing its
      // usage profile.
      if (previousVariants[key] === expression && (!declared || !plugins.sharedModel(name))) continue;
      if (!declared) throw new Error(`model ${name}: plugin ${key} does not declare this model`);
      try {
        smokeTestTaskExpr(expression, usageForModel(plugin as LoadedPlugin, name));
      } catch (error) {
        throw new Error(`model ${name}: plugin ${key}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
  for (const [key, value] of Object.entries(values)) {
    if (key === PLUGIN_BILLING_EXPR_OPTION) continue;
    if (!isModelPricingOption(key)) throw new Error(`unsupported pricing field: ${key}`);
    if (key === 'billing_setting.billing_mode') {
      if (value !== 'ratio' && value !== BILLING_MODE_TIERED_EXPR) throw new Error('invalid billing mode');
      continue;
    }
    if (key === 'billing_setting.billing_expr') {
      const expression = typeof value === 'string' ? value : '';
      if (typeof value !== 'string' || expression.trim() === '') throw new Error('billing expression is required');
      // Even a model expression shadowed by every provider must compile; only
      // its schema-specific smoke tests can be skipped.
      try {
        compileFromCache(expression);
      } catch (error) {
        throw new Error(`model ${name}: ${error instanceof Error ? error.message : String(error)}`);
      }
      const unchanged = previous[key] === expression;
      if (!unchanged && usedVars(expression)?.has('u') === true && usesChatQuantities(expression)) {
        throw new Error(
          `model ${name}: an expression cannot read both u() usage facts and chat request quantities such as token counts or image_count`,
        );
      }
      try {
        await smokeTestModelExpression(name, expression, values, variants, previousVariants, unchanged, plugins);
      } catch (error) {
        throw new Error(`model ${name}: ${error instanceof Error ? error.message : String(error)}`);
      }
      continue;
    }
    const number = value;
    if (typeof number !== 'number' || !Number.isFinite(number) || number < 0) {
      throw new Error(`${key} must be a finite, non-negative number`);
    }
  }
  if (values['billing_setting.billing_mode'] === BILLING_MODE_TIERED_EXPR && !Object.hasOwn(values, 'billing_setting.billing_expr')) {
    if (BUILTIN_BILLING_EXPR[name] === undefined) throw new Error('billing expression is required');
  }
}

/** The model-expression half of `validateModelPricing` (lines 568-612). */
async function smokeTestModelExpression(
  name: string,
  expression: string,
  values: PricingValues,
  variants: Record<string, unknown>,
  previousVariants: Record<string, unknown>,
  unchanged: boolean,
  plugins: ModelPricingPlugins,
): Promise<void> {
  void values;
  const providers = plugins.pluginsByModel(name);
  if (providers.length > 0) {
    // A chat price is tested as one; the plugins it cannot price show as
    // unconfigured and reject tasks until they get a price.
    let chatPrice = false;
    for (const plugin of providers) {
      const overridden = Object.hasOwn(variants, plugin.key);
      const wasOverridden = Object.hasOwn(previousVariants, plugin.key);
      if (overridden || (unchanged && !wasOverridden && providers.length === 1)) continue;
      if (!taskPriceExpr(expression, false, relaysModel(plugin, name))) {
        chatPrice = true;
        continue;
      }
      smokeTestTaskExpr(expression, usageForModel(plugin, name));
    }
    if (chatPrice && !unchanged) smokeTestExpr(expression);
    return;
  }
  const alias = await plugins.taskAlias(name);
  if (alias !== null) {
    const plugin = plugins.get(alias.pluginKey);
    if (plugin === null) {
      smokeTestExpr(expression);
      return;
    }
    if (!taskPriceExpr(expression, false, relaysModel(plugin, name))) {
      if (!unchanged) smokeTestExpr(expression);
      return;
    }
    if (!unchanged || plugins.sharedModel(alias.declared)) smokeTestTaskExpr(expression, usageForModel(plugin, alias.declared));
    return;
  }
  if (!unchanged) {
    smokeTestExpr(expression);
    return;
  }
  // An unchanged stored usage expression with no plugin left has no schema to
  // test; preserve it rather than making it unsavable.
  const { usedUsageKeys } = await import('../billingexpr/compile');
  if ((usedUsageKeys(expression)?.size ?? 0) === 0) smokeTestExpr(expression);
}

function storedBillingExpression(name: string, plugins: ModelPricingPlugins): string | null {
  void plugins;
  // `billing_setting.GetBillingExpr` reads the persisted map first, then the
  // built-in for a model left in tiered_expr mode. The option write path passes
  // the stored row through `storedVariants`, so the caller's own row values are
  // authoritative here.
  const builtin = BUILTIN_BILLING_EXPR[name];
  return builtin === undefined ? null : builtin;
}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

export interface ModelPricingWriteOptions {
  db: PrismaClient;
  engine: DatabaseEngine;
  plugins: ModelPricingPlugins;
  /** `BumpSyncTopic(SyncTopicOptions)` plus the registered-config apply. */
  afterCommit: (applied: Record<string, string>) => Promise<void>;
}

/** `UpdateModelPricing` (line 630) — the model-level batch save. */
export async function updateModelPricing(changes: ModelPricingChange[], write: ModelPricingWriteOptions): Promise<void> {
  if (changes.length === 0) throw new Error('select model pricing changes before saving');
  const seen = new Set<string>();
  for (const change of changes) {
    if (seen.has(change.model_name)) throw new Error('duplicate model pricing change');
    seen.add(change.model_name);
    if (change.expected_version === '') throw new ModelPricingConflictError();
  }
  await mutateModelPricingOptions(write, async (values) => {
    const defaults = defaultPricingMaps();
    for (const change of changes) {
      const previous = modelPricingValues(values, change.model_name);
      if (modelPricingVersion(previous) !== change.expected_version) throw new ModelPricingConflictError(change.model_name);
      const pricing = change.reset === true ? modelPricingValues(defaults, change.model_name) : change.pricing;
      await validateModelPricing(change.model_name, pricing, previous, write.plugins);
      replaceModelPricing(values, change.model_name, pricing);
    }
  });
}

/** `UpdateModelPricingOptions` (line 666) — one legacy single-key option write. */
export async function updateModelPricingOptions(updates: Record<string, string>, write: ModelPricingWriteOptions): Promise<void> {
  await mutateModelPricingOptions(write, async (values) => {
    const previous: Record<string, Record<string, unknown>> = {};
    for (const key of MODEL_PRICING_OPTION_KEYS) previous[key] = { ...values[key] };
    const names = new Set<string>();
    for (const [key, raw] of Object.entries(updates)) {
      if (!isModelPricingOption(key)) throw new Error(`unsupported pricing field: ${key}`);
      const entries = pricingObject(raw, key);
      for (const entriesForKey of [values[key], entries]) {
        for (const name of Object.keys(entriesForKey)) {
          if (key === PLUGIN_BILLING_EXPR_OPTION) {
            const split = splitPluginBillingExprKey(name);
            if (split === null) throw new Error(`invalid plugin billing expression key: ${name}`);
            names.add(split.model);
            continue;
          }
          names.add(name);
        }
      }
      values[key] = entries;
    }
    for (const name of names) {
      await validateModelPricing(name, modelPricingValues(values, name), modelPricingValues(previous, name), write.plugins);
    }
  });
}

/**
 * `mutateModelPricingOptions` (line 704): a process mutex, a transaction with
 * the pricing rows locked, missing keys created from the built-in defaults,
 * every key written, then the committed values handed to the caller's sync hook.
 */
async function mutateModelPricingOptions(
  write: ModelPricingWriteOptions,
  mutate: (values: Record<string, Record<string, unknown>>) => Promise<void> | void,
): Promise<void> {
  await modelPricingMutationMutex(async () => {
    const committed = await write.db.$transaction(async (tx) => {
      await tx.option.create({ data: { key: MODEL_PRICING_LOCK_KEY, value: '' } }).catch((error: unknown) => {
        if ((error as { code?: string }).code !== 'P2002') throw error;
      });
      await lockForUpdate(tx, write.engine, 'options', `${quoteIdentifier(write.engine, 'key')} = ?`, [MODEL_PRICING_LOCK_KEY]);
      const placeholders = MODEL_PRICING_OPTION_KEYS.map(() => '?').join(', ');
      await lockForUpdate(
        tx,
        write.engine,
        'options',
        `${quoteIdentifier(write.engine, 'key')} IN (${placeholders})`,
        [...MODEL_PRICING_OPTION_KEYS],
      );
      const { values, existing, duplicated } = await readModelPricingMaps(tx);
      if (duplicated.length > 0) {
        sysError(logText('options table has duplicate pricing keys [%s]; the table is missing a primary key', duplicated.join(', ')));
      }
      const defaults = defaultPricingMaps();
      for (const key of MODEL_PRICING_OPTION_KEYS) {
        if (existing.has(key)) continue;
        await tx.option.create({ data: { key, value: marshal(defaults[key], true) } }).catch((error: unknown) => {
          if ((error as { code?: string }).code !== 'P2002') throw error;
        });
      }
      await mutate(values);
      for (const key of MODEL_PRICING_OPTION_KEYS) {
        await tx.option.upsert({ where: { key }, create: { key, value: marshal(values[key], true) }, update: { value: marshal(values[key], true) } });
      }
      return values;
    });
    const applied: Record<string, string> = {};
    for (const key of MODEL_PRICING_OPTION_KEYS) applied[key] = marshal(committed[key], true);
    await write.afterCommit(applied);
  });
}

/** `modelPricingMutationMu` (line 75) — one in-process serialization point. */
const MODEL_PRICING_LOCK_KEY = 'model_pricing_lock';

let mutationTail: Promise<void> = Promise.resolve();

function modelPricingMutationMutex<T>(run: () => Promise<T>): Promise<T> {
  const next = mutationTail.then(run, run);
  mutationTail = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

// ---------------------------------------------------------------------------
// Plugin metadata views (`pkg/jsplugin` meta accessors)
// ---------------------------------------------------------------------------

/** `plugin.Meta.Models`. */
export function pluginModels(plugin: LoadedPlugin): string[] {
  const models = plugin.meta['models'];
  return Array.isArray(models) ? models.filter((model): model is string => typeof model === 'string') : [];
}

/** `plugin.Meta.UsageForModel`'s schema half — a usage profile wins over the default. */
export function usageForModel(plugin: LoadedPlugin, model: string): Record<string, unknown> {
  const profiles = plugin.meta['usageProfiles'];
  if (Array.isArray(profiles)) {
    for (const raw of profiles) {
      const profile = pluginRecord(raw);
      const models = profile['models'];
      if (Array.isArray(models) && models.some((candidate) => typeof candidate === 'string' && candidate.toLowerCase() === model.toLowerCase())) {
        return pluginRecord(profile['schema']);
      }
    }
  }
  return pluginRecord(plugin.meta['usageSchema']);
}

function usageExamplesForModel(plugin: LoadedPlugin, model: string): unknown[] {
  const profiles = plugin.meta['usageProfiles'];
  if (Array.isArray(profiles)) {
    for (const raw of profiles) {
      const profile = pluginRecord(raw);
      const models = profile['models'];
      if (Array.isArray(models) && models.some((candidate) => typeof candidate === 'string' && candidate.toLowerCase() === model.toLowerCase())) {
        return Array.isArray(profile['examples']) ? profile['examples'] : [];
      }
    }
  }
  return Array.isArray(plugin.meta['usageExamples']) ? plugin.meta['usageExamples'] : [];
}

function asRecord(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

/** A JSON object of any values — the shape every pricing option row holds. */
function pricingObject(raw: string, key: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = unmarshal(raw);
  } catch (error) {
    throw new Error(`${key}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${key} must be a JSON object`);
  }
  return parsed as Record<string, unknown>;
}
