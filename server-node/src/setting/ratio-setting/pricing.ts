import type { Prisma } from '../../../generated/sqlite';

import { unmarshal } from '../../common/json';
import { pricingError } from '../../relay/errors';
import { BUILTIN_BILLING_EXPR } from '../billing-setting/builtin-billing';
import { defaultRelayModelSettings, formatMatchingModelName, type RelayModelSettings } from '../../model/relay-model';
import { billingModelNameCandidates, loadRelayModelSettings } from '../model-settings';
import { loadClaudeSettings } from '../claude-settings';
import { loadGeminiSettings } from '../gemini-settings';
import {
  DEFAULT_AUDIO_COMPLETION_RATIOS,
  DEFAULT_AUDIO_RATIOS,
  DEFAULT_CACHE_RATIO,
  DEFAULT_CACHE_RATIOS,
  DEFAULT_COMPLETION_RATIOS,
  DEFAULT_CREATE_CACHE_RATIO,
  DEFAULT_CREATE_CACHE_RATIOS,
  DEFAULT_IMAGE_RATIO,
  DEFAULT_IMAGE_RATIOS,
  DEFAULT_MODEL_PRICES,
  DEFAULT_MODEL_RATIOS,
} from './default-pricing';

export interface LegacyPricing {
  modelRatio: number;
  completionRatio: number;
  cacheRatio: number;
  createCacheRatio: number;
  imageRatio: number;
  audioRatio: number;
  audioCompletionRatio: number;
}

export type ResolvedPricing =
  | { kind: 'expression'; modelName: string; expression: string; groupRatio: number }
  | { kind: 'request'; modelName: string; price: number; groupRatio: number }
  | { kind: 'token'; modelName: string; legacy: LegacyPricing; groupRatio: number };

export interface PricingSettings {
  billingModes: Record<string, string>;
  billingExprs: Record<string, string>;
  pluginBillingExprs?: Record<string, string>;
  modelPrices: Record<string, number>;
  modelRatios: Record<string, number>;
  completionRatios: Record<string, number>;
  cacheRatios: Record<string, number>;
  createCacheRatios: Record<string, number>;
  imageRatios: Record<string, number>;
  audioRatios: Record<string, number>;
  audioCompletionRatios: Record<string, number>;
  configuredModelRatios: ReadonlySet<string>;
  configuredModelPrices: ReadonlySet<string>;
  relayModelSettings?: RelayModelSettings;
  claudeThinkingAdapterEnabled?: boolean;
  geminiThinkingAdapterEnabled?: boolean;
}

export async function loadPricingSettings(executor: Prisma.TransactionClient): Promise<PricingSettings> {
  const [rows, relayModelSettings, claudeSettings, geminiSettings] = await Promise.all([
    executor.option.findMany({
      where: {
        key: {
          in: [
            'billing_setting.billing_mode',
            'billing_setting.billing_expr',
            'billing_setting.plugin_billing_expr',
            'ModelPrice',
            'ModelRatio',
            'CompletionRatio',
            'CacheRatio',
            'CreateCacheRatio',
            'ImageRatio',
            'AudioRatio',
            'AudioCompletionRatio',
          ],
        },
      },
      select: { key: true, value: true },
    }),
    loadRelayModelSettings(executor),
    loadClaudeSettings(executor),
    loadGeminiSettings(executor),
  ]);
  const options = new Map(rows.map((row) => [row.key, row.value]));
  const configuredRatios = numberMap(options.get('ModelRatio'), {});
  const configuredPrices = numberMap(options.get('ModelPrice'), {});
  const modelRatios = options.get('ModelRatio') === undefined
    ? { ...DEFAULT_MODEL_RATIOS }
    : configuredRatios;
  const modelPrices = options.get('ModelPrice') === undefined
    ? { ...DEFAULT_MODEL_PRICES }
    : configuredPrices;
  return {
    billingModes: stringMap(options.get('billing_setting.billing_mode')),
    billingExprs: stringMap(options.get('billing_setting.billing_expr')),
    pluginBillingExprs: stringMap(options.get('billing_setting.plugin_billing_expr')),
    modelPrices,
    modelRatios,
    completionRatios: numberMap(options.get('CompletionRatio'), DEFAULT_COMPLETION_RATIOS),
    cacheRatios: numberMap(options.get('CacheRatio'), DEFAULT_CACHE_RATIOS),
    createCacheRatios: numberMap(options.get('CreateCacheRatio'), DEFAULT_CREATE_CACHE_RATIOS),
    imageRatios: numberMap(options.get('ImageRatio'), DEFAULT_IMAGE_RATIOS),
    audioRatios: numberMap(options.get('AudioRatio'), DEFAULT_AUDIO_RATIOS),
    audioCompletionRatios: numberMap(options.get('AudioCompletionRatio'), DEFAULT_AUDIO_COMPLETION_RATIOS),
    configuredModelRatios: new Set(Object.keys(configuredRatios)),
    configuredModelPrices: new Set(Object.keys(configuredPrices)),
    relayModelSettings,
    claudeThinkingAdapterEnabled: claudeSettings.thinkingAdapterEnabled,
    geminiThinkingAdapterEnabled: geminiSettings.thinkingAdapterEnabled,
  };
}

export function resolvePricing(model: string, groupRatio: number, settings: PricingSettings): ResolvedPricing {
  const modelName = formatMatchingModelName(resolveBillingModelName(model, settings));
  const explicitMode = settings.billingModes[modelName];
  const configuredLegacy =
    settings.configuredModelRatios.has(modelName) || settings.configuredModelPrices.has(modelName);
  const builtin = BUILTIN_BILLING_EXPR[modelName];
  const mode = explicitMode ?? (builtin !== undefined && !configuredLegacy ? 'tiered_expr' : 'ratio');
  if (mode === 'tiered_expr') {
    const expression = settings.billingExprs[modelName] ?? builtin;
    if (expression === undefined || expression.trim() === '') {
      throw pricingError(`model ${modelName} is configured as tiered_expr but has no billing expression`);
    }
    return { kind: 'expression', modelName, expression, groupRatio };
  }

  if (Object.hasOwn(settings.modelPrices, modelName)) {
    return { kind: 'request', modelName, price: settings.modelPrices[modelName], groupRatio };
  }
  if (Object.hasOwn(settings.modelRatios, modelName)) {
    return {
      kind: 'token',
      modelName,
      groupRatio,
      legacy: {
        modelRatio: settings.modelRatios[modelName],
        completionRatio: completionRatio(modelName, settings.completionRatios),
        cacheRatio: settings.cacheRatios[modelName] ?? DEFAULT_CACHE_RATIO,
        createCacheRatio: settings.createCacheRatios[modelName] ?? DEFAULT_CREATE_CACHE_RATIO,
        imageRatio: settings.imageRatios[modelName] ?? DEFAULT_IMAGE_RATIO,
        audioRatio: settings.audioRatios[modelName] ?? 1,
        audioCompletionRatio: settings.audioCompletionRatios[modelName] ?? 1,
      },
    };
  }
  throw pricingError(`model ${modelName} price is not configured`);
}

export function billingModeForModel(model: string, settings: PricingSettings): string {
  const modelName = formatMatchingModelName(model);
  const explicitMode = settings.billingModes[modelName];
  const configuredLegacy =
    settings.configuredModelRatios.has(modelName) || settings.configuredModelPrices.has(modelName);
  const builtin = BUILTIN_BILLING_EXPR[modelName];
  return explicitMode ?? (builtin !== undefined && !configuredLegacy ? 'tiered_expr' : 'ratio');
}

export function billingExpressionForModel(model: string, settings: PricingSettings): string | undefined {
  const modelName = formatMatchingModelName(model);
  return settings.billingExprs[modelName] ?? (billingModeForModel(modelName, settings) === 'tiered_expr'
    ? BUILTIN_BILLING_EXPR[modelName]
    : undefined);
}

export function resolveBillingModelName(model: string, settings: PricingSettings): string {
  const candidates = billingModelNameCandidates(
    model,
    settings.relayModelSettings ?? defaultRelayModelSettings(),
    settings.claudeThinkingAdapterEnabled ?? true,
    settings.geminiThinkingAdapterEnabled ?? false,
  );
  const matched = candidates.find((candidate) => {
    const name = formatMatchingModelName(candidate);
    return settings.configuredModelPrices.has(name) ||
      settings.configuredModelRatios.has(name) ||
      settings.billingModes[name] === 'tiered_expr';
  });
  return matched ?? model;
}

function completionRatio(model: string, configured: Record<string, number>): number {
  if (model.includes('/') && Object.hasOwn(configured, model)) return configured[model];
  const hardcoded = hardcodedCompletionRatio(model);
  if (hardcoded.locked) return hardcoded.ratio;
  return Object.hasOwn(configured, model) ? configured[model] : hardcoded.ratio;
}

/**
 * `ratio_setting.ResolveCompletionRatio` (model_ratio.go:456): relay's enforced
 * (locked) ratio wins, then the configured value, then the hardcoded fallback.
 * It consults no mutable setting, so a pricing draft resolves the same way the
 * relay prices the model.
 */
export function resolveCompletionRatioInfo(
  name: string,
  configured: number | undefined,
): { ratio: number; locked: boolean } {
  const formatted = formatMatchingModelName(name);
  if (formatted.includes('/') && configured !== undefined) return { ratio: configured, locked: false };
  const hardcoded = hardcodedCompletionRatio(formatted);
  if (hardcoded.locked) return { ratio: hardcoded.ratio, locked: true };
  if (configured !== undefined) return { ratio: configured, locked: false };
  return { ratio: hardcoded.ratio, locked: false };
}

/** Port of `getHardcodedCompletionModelRatio`, including its locked flag. */
export function hardcodedCompletionRatio(name: string): { ratio: number; locked: boolean } {
  if (name.endsWith('-all') || name.endsWith('-gizmo-*')) return { ratio: 2, locked: false };
  if (name.startsWith('gpt-')) {
    if (name.startsWith('gpt-4o')) {
      if (name === 'gpt-4o-2024-05-13') return { ratio: 3, locked: true };
      if (name.startsWith('gpt-4o-mini-tts')) return { ratio: 20, locked: false };
      return { ratio: 4, locked: false };
    }
    if (name.startsWith('gpt-5')) {
      if (!name.includes('.')) return { ratio: 8, locked: true };
      if (name.startsWith('gpt-5.4')) {
        return { ratio: name.startsWith('gpt-5.4-nano') ? 6.25 : 6, locked: true };
      }
      return { ratio: 6, locked: false };
    }
    if (name.startsWith('gpt-4.5-preview')) return { ratio: 2, locked: true };
    if (name.startsWith('gpt-4-turbo') || name.endsWith('gpt-4-1106') || name.endsWith('gpt-4-1105')) {
      return { ratio: 3, locked: true };
    }
    return { ratio: 2, locked: false };
  }
  if (name.startsWith('o1') || name.startsWith('o3')) return { ratio: 4, locked: true };
  if (name === 'chatgpt-4o-latest') return { ratio: 3, locked: true };
  if (name.includes('claude-3')) return { ratio: 5, locked: true };
  if (
    name.includes('claude-sonnet-4') ||
    name.includes('claude-opus-4') ||
    name.includes('claude-haiku-4')
  ) {
    return { ratio: 5, locked: true };
  }
  if (name.startsWith('gpt-3.5')) {
    if (name === 'gpt-3.5-turbo' || name.endsWith('0125')) return { ratio: 3, locked: true };
    if (name.endsWith('1106')) return { ratio: 2, locked: true };
    return { ratio: 4 / 3, locked: true };
  }
  if (name.startsWith('mistral-')) return { ratio: 3, locked: true };
  if (name.startsWith('gemini-')) {
    if (name.startsWith('gemini-1.5') || name.startsWith('gemini-2.0')) return { ratio: 4, locked: true };
    if (name.startsWith('gemini-2.5-pro')) return { ratio: 8, locked: false };
    if (name.startsWith('gemini-2.5-flash')) {
      if (name.startsWith('gemini-2.5-flash-preview')) return { ratio: 3.5 / 0.15, locked: false };
      if (name.startsWith('gemini-2.5-flash-lite')) return { ratio: 4, locked: false };
      return { ratio: 2.5 / 0.3, locked: false };
    }
    if (name.startsWith('gemini-robotics-er-1.5')) return { ratio: 2.5 / 0.3, locked: false };
    if (name.startsWith('gemini-3-pro')) {
      return { ratio: name.startsWith('gemini-3-pro-image') ? 60 : 6, locked: false };
    }
    return { ratio: 4, locked: false };
  }
  if (name.startsWith('command')) {
    switch (name) {
      case 'command-r':
        return { ratio: 3, locked: true };
      case 'command-r-plus':
        return { ratio: 5, locked: true };
      case 'command-r-08-2024':
      case 'command-r-plus-08-2024':
        return { ratio: 4, locked: true };
      default:
        return { ratio: 4, locked: false };
    }
  }
  if (name.startsWith('ERNIE-Speed-') || name.startsWith('ERNIE-Lite-')) return { ratio: 2, locked: true };
  if (name.startsWith('ERNIE-Character') || name.startsWith('ERNIE-Functions')) return { ratio: 2, locked: true };
  switch (name) {
    case 'llama2-70b-4096':
      return { ratio: 0.8 / 0.64, locked: true };
    case 'llama3-8b-8192':
      return { ratio: 2, locked: true };
    case 'llama3-70b-8192':
      return { ratio: 0.79 / 0.59, locked: true };
    default:
      return { ratio: 1, locked: false };
  }
}

function optionObject(value: string): Record<string, unknown> {
  const parsed = unmarshal(value);
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('pricing setting must be a JSON object');
  }
  return parsed as Record<string, unknown>;
}

function numberMap(value: string | undefined, defaults: Record<string, number>): Record<string, number> {
  if (value === undefined) return { ...defaults };
  const result: Record<string, number> = {};
  for (const [name, raw] of Object.entries(optionObject(value))) {
    if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) {
      throw new Error(`invalid pricing value for ${name}`);
    }
    result[name] = raw;
  }
  return result;
}

function stringMap(value: string | undefined): Record<string, string> {
  if (value === undefined) return {};
  const result: Record<string, string> = {};
  for (const [name, raw] of Object.entries(optionObject(value))) {
    if (typeof raw !== 'string') throw new Error(`invalid billing setting for ${name}`);
    result[name] = raw;
  }
  return result;
}
