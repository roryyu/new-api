import { Injectable } from '@nestjs/common';

import { CHANNEL_TYPE_ADVANCED_CUSTOM, CHANNEL_TYPE_TASK_PLUGIN, isAdvancedCustomChannel } from '../common/constants';
import { unmarshal } from '../common/json';
import { formatMatchingModelName } from '../model/relay-model';
import { nativeEndpointTypes } from '../model/relay-model-metadata';
import { EndpointType } from '../relaykit/types/endpoint-type';
import { parseChannelOtherSettings, parseChannelSettings } from '../relaykit/dto/channel-settings';
import { asciiFold, pluginRecord } from '../plugin-runtime/contract';
import { channelRelayConfig } from '../plugin-runtime/provider-relay-config';
import { PluginRuntime, type LoadedPlugin } from '../plugin-runtime/runtime';
import { usedVars, usesChatQuantities, usesFixedPricing } from '../billingexpr/compile';
import { DatabaseService } from '../db/database';
import { TaskModelAliasService } from './task-model-alias';
import { relaysModel, taskExprCompatible, taskPriceExpr } from './task-plugin-pricing';
import { DEFAULT_MODEL_PRICES } from '../setting/ratio-setting/default-pricing';
import {
  billingExpressionForModel,
  billingModeForModel,
  hardcodedCompletionRatio,
  loadPricingSettings,
  type PricingSettings,
} from '../setting/ratio-setting/pricing';

/** `common.EndpointInfo` — the default upstream path and method per endpoint. */
export const DEFAULT_ENDPOINT_INFO: Readonly<Record<string, { path: string; method: string }>> = {
  [EndpointType.OpenAi]: { path: '/v1/chat/completions', method: 'POST' },
  [EndpointType.OpenAiResponse]: { path: '/v1/responses', method: 'POST' },
  [EndpointType.OpenAiResponseCompact]: { path: '/v1/responses/compact', method: 'POST' },
  [EndpointType.OpenAiAlphaSearch]: { path: '/v1/alpha/search', method: 'POST' },
  [EndpointType.DeepSeekToolsSearch]: { path: '/v1/tools/search', method: 'POST' },
  [EndpointType.DeepSeekToolsFetch]: { path: '/v1/tools/fetch', method: 'POST' },
  [EndpointType.Anthropic]: { path: '/v1/messages', method: 'POST' },
  [EndpointType.Gemini]: { path: '/v1beta/models/{model}:generateContent', method: 'POST' },
  [EndpointType.JinaRerank]: { path: '/v1/rerank', method: 'POST' },
  [EndpointType.ImageGeneration]: { path: '/v1/images/generations', method: 'POST' },
  [EndpointType.Embeddings]: { path: '/v1/embeddings', method: 'POST' },
};

/** `model/pricing_default.go` — prefix rules sorted longest-first at match time. */
const DEFAULT_VENDOR_RULES: Readonly<Record<string, string>> = {
  'gpt': 'OpenAI',
  'dall-e': 'OpenAI',
  'whisper': 'OpenAI',
  'o1': 'OpenAI',
  'o3': 'OpenAI',
  'claude': 'Anthropic',
  'gemini': 'Google',
  'moonshot': 'Moonshot',
  'kimi': 'Moonshot',
  'chatglm': '智谱',
  'glm-': '智谱',
  'qwen': '阿里巴巴',
  'deepseek': 'DeepSeek',
  'abab': 'MiniMax',
  'minimax': 'MiniMax',
  'ernie': '百度',
  'spark': '讯飞',
  'hunyuan': '腾讯',
  'command': 'Cohere',
  '@cf/': 'Cloudflare',
  '360': '360',
  'yi': '零一万物',
  'jina': 'Jina',
  'mistral': 'Mistral',
  'grok': 'xAI',
  'llama': 'Meta',
  'doubao': '字节跳动',
  'kling': '快手',
  'jimeng': '即梦',
  'vidu': 'Vidu',
};

const DEFAULT_VENDOR_ICONS: Readonly<Record<string, string>> = {
  'OpenAI': 'OpenAI',
  'Anthropic': 'Claude.Color',
  'Google': 'Gemini.Color',
  'Moonshot': 'Moonshot',
  '智谱': 'Zhipu.Color',
  '阿里巴巴': 'Qwen.Color',
  'DeepSeek': 'DeepSeek.Color',
  'MiniMax': 'Minimax.Color',
  '百度': 'Wenxin.Color',
  '讯飞': 'Spark.Color',
  '腾讯': 'Hunyuan.Color',
  'Cohere': 'Cohere.Color',
  'Cloudflare': 'Cloudflare.Color',
  '360': 'Ai360.Color',
  '零一万物': 'Yi.Color',
  'Jina': 'Jina',
  'Mistral': 'Mistral.Color',
  'xAI': 'XAI',
  'Meta': 'Ollama',
  '字节跳动': 'Doubao.Color',
  '快手': 'Kling.Color',
  '即梦': 'Jimeng.Color',
  'Vidu': 'Vidu',
  '微软': 'AzureAI',
  'Microsoft': 'AzureAI',
  'Azure': 'AzureAI',
};

const DEFAULT_VENDOR_DISPLAY_IDS: Readonly<Record<string, number>> = {
  '360': -1001,
  'Anthropic': -1002,
  'Cloudflare': -1003,
  'Cohere': -1004,
  'DeepSeek': -1005,
  'Google': -1006,
  'Jina': -1007,
  'Meta': -1008,
  'MiniMax': -1009,
  'Mistral': -1010,
  'Moonshot': -1011,
  'OpenAI': -1012,
  'Vidu': -1013,
  'xAI': -1014,
  '即梦': -1015,
  '字节跳动': -1016,
  '快手': -1017,
  '智谱': -1018,
  '百度': -1019,
  '腾讯': -1020,
  '讯飞': -1021,
  '阿里巴巴': -1022,
  '零一万物': -1023,
};

export interface PricingPluginVariantRow {
  plugin_key: string;
  plugin_name: string;
  icon?: string;
  billing_expr: string;
  billing_mode: string;
  billing_usage_schema?: Record<string, unknown>;
  billing_usage_examples?: unknown[];
}

export interface PricingRow {
  billing_plugin_variants?: PricingPluginVariantRow[];
  model_name: string;
  description?: string;
  icon?: string;
  tags?: string;
  vendor_id?: number;
  quota_type: number;
  model_ratio: number;
  model_price: number;
  owner_by: string;
  completion_ratio: number;
  cache_ratio?: number;
  create_cache_ratio?: number;
  image_ratio?: number;
  audio_ratio?: number;
  audio_completion_ratio?: number;
  enable_groups: string[];
  supported_endpoint_types: EndpointType[];
  billing_mode?: string;
  billing_expr?: string;
  billing_usage_schema?: Record<string, unknown>;
  billing_usage_examples?: unknown[];
  pricing_version?: string;
  ordinary_pricing?: boolean;
}

export interface PricingVendorRow {
  id: number;
  name: string;
  description?: string;
  icon?: string;
}

export interface PricingSnapshot {
  pricing: PricingRow[];
  vendors: PricingVendorRow[];
  supportedEndpointMap: Record<string, { path: string; method: string }>;
}

interface VendorRecord {
  id: number;
  name: string;
  description: string;
  icon: string;
}

interface ModelMetaRecord {
  model_name: string;
  description: string;
  icon: string;
  tags: string;
  vendor_id: number;
  endpoints: string;
  status: number;
  name_rule: number;
}

interface PricingChannel {
  id: number;
  type: number;
  settings: string;
  setting: string | null;
}

const PRICING_TTL_MS = 60_000;
const PRICING_VERSION = '5a90f2b86c08bd983a9a2e6d66c255f4eaef9c4bc934386d2b6ae84ef0ff1f1f';

@Injectable()
export class PricingService {
  private snapshot: PricingSnapshot | null = null;
  private builtAt = 0;
  private building: Promise<PricingSnapshot> | null = null;

  constructor(
    private readonly database: DatabaseService,
    private readonly runtime: PluginRuntime,
    private readonly aliases: TaskModelAliasService,
  ) {}

  /** `model.GetPricing` + `model.GetVendors` — one 60s-cached build. */
  async get(): Promise<PricingSnapshot> {
    const now = Date.now();
    if (this.snapshot !== null && now - this.builtAt < PRICING_TTL_MS) return this.snapshot;
    if (this.building !== null) return this.building;
    this.building = this.updatePricing().then((result) => {
      this.snapshot = result;
      this.builtAt = Date.now();
      this.building = null;
      return result;
    }).catch((error: unknown) => {
      this.building = null;
      throw error;
    });
    return this.building;
  }

  invalidate(): void {
    this.snapshot = null;
    this.builtAt = 0;
  }

  /** `model/pricing.go:217` `updatePricing`. */
  private async updatePricing(): Promise<PricingSnapshot> {
    const db = this.database.main;
    const generation = this.runtime.currentGeneration();
    const [abilities, models, vendors] = await Promise.all([
      db.ability.findMany({ where: { enabled: true }, select: { model: true, group: true, channel_id: true } }),
      db.model.findMany({ where: { deleted_at: null } }),
      db.vendor.findMany({ where: { deleted_at: null } }),
    ]);

    const channelIds = new Set<number>();
    for (const ability of abilities) channelIds.add(ability.channel_id);
    const channels: PricingChannel[] = channelIds.size === 0
      ? []
      : await db.channel.findMany({
          where: { id: { in: [...channelIds] } },
          select: { id: true, type: true, settings: true, setting: true },
        });
    const channelById = new Map(channels.map((channel) => [channel.id, channel]));

    const metaMap = resolveModelMetadata(models as ModelMetaRecord[], abilities.map((ability) => ability.model));
    const vendorMap = new Map<number, VendorRecord>();
    for (const vendor of vendors) {
      vendorMap.set(vendor.id, {
        id: vendor.id,
        name: vendor.name,
        description: vendor.description,
        icon: vendor.icon,
      });
    }
    initDefaultVendorMapping(metaMap, vendorMap, abilities);
    const vendorRows: PricingVendorRow[] = [...vendorMap.values()]
      .sort((left, right) => left.id - right.id)
      .map((vendor) => ({
        id: vendor.id,
        name: vendor.name,
        description: vendor.description === '' ? undefined : vendor.description,
        icon: vendor.icon === '' ? undefined : vendor.icon,
      }));

    const settings = await loadPricingSettings(db);

    const modelGroupsMap = new Map<string, string[]>();
    const ordinaryChannelModels = new Set<string>();
    for (const ability of abilities) {
      const groups = modelGroupsMap.get(ability.model);
      if (groups === undefined) modelGroupsMap.set(ability.model, [ability.group]);
      else if (!groups.includes(ability.group)) groups.push(ability.group);
      const channelType = channelById.get(ability.channel_id)?.type ?? 0;
      if (channelType === CHANNEL_TYPE_TASK_PLUGIN || ordinaryChannelModels.has(ability.model)) continue;
      const claimed = (generation?.modelPlugins.get(ability.model) ?? []).some((plugin) =>
        channelTypesOf(plugin).includes(channelType),
      );
      if (!claimed) ordinaryChannelModels.add(ability.model);
    }

    // Go keeps raw endpoint strings here (`modelSupportEndpointsStr`); the
    // EndpointType cast at the row matches Go's unchecked string conversion.
    const modelSupportEndpoints = new Map<string, string[]>();
    for (const ability of abilities) {
      const channel = channelById.get(ability.channel_id);
      const endpoints = endpointTypesForAbility(
        channel ?? { id: ability.channel_id, type: 0, settings: '', setting: null },
        ability.model,
        generation,
      );
      const existing = modelSupportEndpoints.get(ability.model) ?? [];
      for (const endpoint of endpoints) {
        if (!existing.includes(endpoint)) existing.push(endpoint);
      }
      modelSupportEndpoints.set(ability.model, existing);
    }
    for (const [model, meta] of metaMap) {
      if (meta.endpoints.trim() === '') continue;
      let raw: Record<string, unknown>;
      try {
        const parsed = unmarshal(meta.endpoints);
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
        raw = parsed as Record<string, unknown>;
      } catch {
        continue;
      }
      const endpoints = modelSupportEndpoints.get(model) ?? [];
      for (const [endpoint, value] of Object.entries(raw)) {
        const usable = typeof value === 'string' || (typeof value === 'object' && value !== null && !Array.isArray(value));
        if (endpoint === '' || !usable) continue;
        if (!endpoints.includes(endpoint)) endpoints.push(endpoint);
      }
      if (endpoints.length > 0) modelSupportEndpoints.set(model, endpoints);
    }

    const supportedEndpointMap: Record<string, { path: string; method: string }> = {};
    for (const endpoints of modelSupportEndpoints.values()) {
      for (const endpoint of endpoints) {
        const info = DEFAULT_ENDPOINT_INFO[endpoint];
        if (info !== undefined && supportedEndpointMap[endpoint] === undefined) supportedEndpointMap[endpoint] = { ...info };
      }
    }
    for (const meta of metaMap.values()) {
      if (meta.endpoints.trim() === '') continue;
      let raw: Record<string, unknown>;
      try {
        const parsed = unmarshal(meta.endpoints);
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
        raw = parsed as Record<string, unknown>;
      } catch {
        continue;
      }
      for (const [endpoint, value] of Object.entries(raw)) {
        if (typeof value === 'string') {
          supportedEndpointMap[endpoint] = { path: value, method: 'POST' };
        } else if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
          const entry = value as Record<string, unknown>;
          const info: { path: string; method: string } = { path: '', method: 'POST' };
          if (typeof entry['path'] === 'string') info.path = entry['path'];
          if (typeof entry['method'] === 'string') info.method = entry['method'].toUpperCase();
          supportedEndpointMap[endpoint] = info;
        }
      }
    }

    const pricing: PricingRow[] = [];
    for (const model of [...modelGroupsMap.keys()].sort()) {
      const row: PricingRow = {
        model_name: model,
        enable_groups: modelGroupsMap.get(model)!,
        supported_endpoint_types: (modelSupportEndpoints.get(model) ?? []) as EndpointType[],
        quota_type: 0,
        model_ratio: 0,
        model_price: 0,
        owner_by: '',
        completion_ratio: 0,
      };

      const meta = metaMap.get(model);
      if (meta !== undefined) {
        if (meta.status !== 1) continue;
        if (meta.description !== '') row.description = meta.description;
        if (meta.icon !== '') row.icon = meta.icon;
        if (meta.tags !== '') row.tags = meta.tags;
        if (meta.vendor_id !== 0) row.vendor_id = meta.vendor_id;
      }

      const pricingName = formatMatchingModelName(model);
      if (Object.hasOwn(settings.modelPrices, pricingName)) {
        row.model_price = settings.modelPrices[pricingName];
        row.quota_type = 1;
      } else {
        row.model_ratio = settings.modelRatios[pricingName] ?? 37.5;
        row.completion_ratio = completionRatio(pricingName, settings);
        row.quota_type = 0;
      }
      if (Object.hasOwn(settings.cacheRatios, pricingName)) row.cache_ratio = settings.cacheRatios[pricingName];
      if (Object.hasOwn(settings.createCacheRatios, pricingName)) row.create_cache_ratio = settings.createCacheRatios[pricingName];
      if (Object.hasOwn(settings.imageRatios, pricingName)) row.image_ratio = settings.imageRatios[pricingName];
      if (Object.hasOwn(settings.audioRatios, pricingName)) row.audio_ratio = settings.audioRatios[pricingName];
      if (Object.hasOwn(settings.audioCompletionRatios, pricingName)) row.audio_completion_ratio = settings.audioCompletionRatios[pricingName];

      if (billingModeForModel(model, settings) === 'tiered_expr') {
        const expr = billingExpressionForModel(model, settings);
        if (expr !== undefined && expr.trim() !== '') {
          row.billing_mode = 'tiered_expr';
          row.billing_expr = expr;
        }
      } else if (generation !== null) {
        const alias = await this.aliases.lookup(generation, model);
        if (alias !== null && alias.declared !== '' && billingModeForModel(alias.declared, settings) === 'tiered_expr') {
          const expr = billingExpressionForModel(alias.declared, settings);
          if (expr !== undefined && expr.trim() !== '') {
            row.billing_mode = 'tiered_expr';
            row.billing_expr = expr;
          }
        }
      }

      let usageModel = model;
      let plugin = generation?.byModel.get(model);
      if (plugin === undefined && generation !== null) {
        const alias = await this.aliases.lookup(generation, model);
        if (alias !== null) {
          plugin = generation.get(alias.pluginKey) ?? undefined;
          usageModel = alias.declared;
        }
      }
      if (plugin !== undefined) {
        const usage = usageForModelWithExamples(plugin, usageModel);
        if (Object.keys(usage.schema).length > 0) row.billing_usage_schema = usage.schema;
        if (usage.examples.length > 0) row.billing_usage_examples = usage.examples;
      }

      const providers = generation?.modelPlugins.get(model) ?? [];
      let hasProviderOverride = false;
      let relayed = false;
      for (const provider of providers) {
        if (settings.pluginBillingExprs?.[`${provider.key}::${model}`] !== undefined) hasProviderOverride = true;
        relayed = relayed || relaysModel(provider, model);
      }
      const tieredModel = row.billing_mode === 'tiered_expr';
      if (hasProviderOverride || relayed || tieredModel && (providers.length >= 2 || usesChatQuantities(row.billing_expr ?? ''))) {
        const perCall = row.quota_type === 1 || Object.hasOwn(DEFAULT_MODEL_PRICES, model);
        const variants: PricingPluginVariantRow[] = [];
        for (const provider of providers) {
          const usage = usageForModelWithExamples(provider, model);
          const configured = settings.pluginBillingExprs?.[`${provider.key}::${model}`];
          const overridden = configured !== undefined;
          const expression = configured
            ?? (billingModeForModel(model, settings) === 'tiered_expr' ? billingExpressionForModel(model, settings) : undefined)
            ?? '';
          const relay = relaysModel(provider, model);
          let mode = 'ratio';
          if (expression !== '' || billingModeForModel(model, settings) === 'tiered_expr' || relay && !perCall) {
            mode = 'tiered_expr';
          }
          let expr = expression;
          if (mode === 'tiered_expr' && (!taskExprCompatible(expr, usage.schema) || !taskPriceExpr(expr, overridden, relay))) {
            expr = '';
          }
          variants.push({
            plugin_key: provider.key,
            plugin_name: String(provider.meta['name'] ?? provider.key),
            icon: typeof provider.meta['icon'] === 'string' && provider.meta['icon'] !== '' ? provider.meta['icon'] as string : undefined,
            billing_expr: expr,
            billing_mode: mode,
            billing_usage_schema: Object.keys(usage.schema).length > 0 ? usage.schema : undefined,
            billing_usage_examples: usage.examples.length > 0 ? usage.examples : undefined,
          });
        }
        if (variants.length > 0) row.billing_plugin_variants = variants;
        const readsTaskUsage = (usedVars(row.billing_expr ?? '') ?? new Set<string>()).has('u');
        row.ordinary_pricing = (relayed || ordinaryChannelModels.has(model)) && !(tieredModel && readsTaskUsage);
      }

      pricing.push(row);
    }
    if (pricing.length > 0) pricing[0].pricing_version = PRICING_VERSION;

    return { pricing, vendors: vendorRows, supportedEndpointMap };
  }
}

/** `ratio_setting.GetCompletionRatio` — configured map first, then hardcoded rules. */
function completionRatio(model: string, settings: PricingSettings): number {
  if (model.includes('/') && Object.hasOwn(settings.completionRatios, model)) return settings.completionRatios[model];
  const hardcoded = hardcodedCompletionRatio(model);
  if (hardcoded.locked) return hardcoded.ratio;
  return Object.hasOwn(settings.completionRatios, model) ? settings.completionRatios[model] : hardcoded.ratio;
}

function channelTypesOf(plugin: LoadedPlugin): number[] {
  const raw = plugin.meta['channelTypes'];
  return Array.isArray(raw) ? raw.filter((type): type is number => typeof type === 'number') : [];
}

/** `model/pricing.go:128` `getPricingEndpointTypesForAbility`. */
function endpointTypesForAbility(
  channel: PricingChannel,
  model: string,
  generation: import('../plugin-runtime/routing').RoutingGeneration | null,
): EndpointType[] {
  const usesRelayRoutes = channel.type === CHANNEL_TYPE_ADVANCED_CUSTOM || channel.type === CHANNEL_TYPE_TASK_PLUGIN;
  if (!usesRelayRoutes) return nativeEndpointTypes(channel.type, model);
  let endpoints: EndpointType[] | null = null;
  if (isAdvancedCustomChannel(channel.type)) {
    try {
      const other = parseChannelOtherSettings(unmarshal(channel.settings));
      if (other.advanced_custom !== undefined) {
        endpoints = other.advanced_custom.supportedEndpointTypesForModel(model);
      }
    } catch {
      endpoints = null;
    }
  } else if (generation !== null) {
    // `channelRelayConfig` reads the `setting` column for the plugin key and the
    // `settings` column for the stored plugin config, as Go does.
    const other = parseChannelOtherSettings(unmarshal(channel.settings));
    const setting = parseChannelSettings(unmarshal(channel.setting ?? '{}'));
    const plugin = generation.get(setting.task_plugin_key);
    if (plugin !== null) {
      endpoints = channelRelayConfig(plugin, other.plugin_config)?.supportedEndpointTypesForModel(model) ?? null;
    }
  }
  if (endpoints !== null && (endpoints.length > 0 || channel.type === CHANNEL_TYPE_ADVANCED_CUSTOM)) {
    return endpoints;
  }
  return nativeEndpointTypes(channel.type, model);
}

/** `model/model_meta.go:79` `resolveModelMetadata` — exact, then prefix, suffix, contains. */
function resolveModelMetadata(records: ModelMetaRecord[], names: string[]): Map<string, ModelMetaRecord> {
  const resolved = new Map<string, ModelMetaRecord>();
  for (const record of records) {
    if (record.name_rule === 0) resolved.set(record.model_name, record);
  }
  for (const rule of [1, 3, 2]) {
    for (const record of records) {
      if (record.name_rule !== rule) continue;
      for (const name of names) {
        if (resolved.has(name) || !matchesModelRule(record, name)) continue;
        resolved.set(name, record);
      }
    }
  }
  return resolved;
}

function matchesModelRule(record: ModelMetaRecord, model: string): boolean {
  switch (record.name_rule) {
    case 1:
      return model.startsWith(record.model_name);
    case 3:
      return model.endsWith(record.model_name);
    case 2:
      return model.includes(record.model_name);
    default:
      return model === record.model_name;
  }
}

/** `model/pricing_default.go:73` `initDefaultVendorMapping`. */
function initDefaultVendorMapping(
  metaMap: Map<string, ModelMetaRecord>,
  vendorMap: Map<number, VendorRecord>,
  abilities: { model: string }[],
): void {
  const patterns = Object.keys(DEFAULT_VENDOR_RULES).sort((left, right) => {
    if (left.length !== right.length) return right.length - left.length;
    return left < right ? -1 : left > right ? 1 : 0;
  });
  for (const ability of abilities) {
    const modelName = ability.model;
    if (metaMap.has(modelName)) continue;
    const modelLower = modelName.toLowerCase();
    let vendorId = 0;
    for (const pattern of patterns) {
      if (modelLower.includes(pattern)) {
        vendorId = displayVendorId(DEFAULT_VENDOR_RULES[pattern], vendorMap);
        break;
      }
    }
    metaMap.set(modelName, {
      model_name: modelName,
      description: '',
      icon: '',
      tags: '',
      vendor_id: vendorId,
      endpoints: '',
      status: 1,
      name_rule: 0,
    });
  }
}

function displayVendorId(vendorName: string, vendorMap: Map<number, VendorRecord>): number {
  for (const vendor of vendorMap.values()) {
    if (vendor.name.toLowerCase() === vendorName.toLowerCase()) return vendor.id;
  }
  const id = DEFAULT_VENDOR_DISPLAY_IDS[vendorName];
  if (id === undefined || id === 0) return 0;
  vendorMap.set(id, { id, name: vendorName, description: '', icon: DEFAULT_VENDOR_ICONS[vendorName] ?? '' });
  return id;
}

/** `pkg/jsplugin/registry.go` `Meta.UsageForModels` — profile examples never inherit defaults. */
function usageForModelWithExamples(plugin: LoadedPlugin, model: string): { schema: Record<string, unknown>; examples: unknown[] } {
  const profiles = plugin.meta['usageProfiles'];
  if (Array.isArray(profiles)) {
    for (const raw of profiles) {
      const profile = pluginRecord(raw);
      const models = profile['models'];
      if (Array.isArray(models) && models.some((candidate) => typeof candidate === 'string' && asciiFold(candidate) === asciiFold(model))) {
        return {
          schema: pluginRecord(profile['schema']),
          examples: Array.isArray(profile['examples']) ? profile['examples'] : [],
        };
      }
    }
  }
  const examples = plugin.meta['usageExamples'];
  return {
    schema: pluginRecord(plugin.meta['usageSchema']),
    examples: Array.isArray(examples) ? examples : [],
  };
}
