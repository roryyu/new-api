import { Injectable } from '@nestjs/common';

import { compileFromCache, usedUsageKeys, usedVars, usesChatQuantities, usesFixedPricing } from '../billingexpr/compile';
import { DatabaseService } from '../db/database';
import { asciiFold, pluginRecord } from '../plugin-runtime/contract';
import { PluginRuntime, type LoadedPlugin } from '../plugin-runtime/runtime';
import type { RoutingGeneration } from '../plugin-runtime/routing';
import { formatMatchingModelName } from '../model/relay-model';
import { parseAdvancedCustomRoute } from '../relaykit/dto/channel-settings';
import { billingExpressionForModel, billingModeForModel, loadPricingSettings, type PricingSettings } from '../setting/ratio-setting/pricing';
import { TaskModelAliasService } from './task-model-alias';

export interface TaskPluginPricingIssue {
  model_name: string;
  plugin_key: string;
  plugin_name: string;
  reason: 'unconfigured' | 'incompatible' | 'stale';
}

interface PricingVariant {
  plugin: LoadedPlugin;
  configured: string;
  effective: string;
  compatible: boolean;
  relay: boolean;
  stale: boolean;
}

@Injectable()
export class TaskPluginPricingService {
  constructor(
    private readonly database: DatabaseService,
    private readonly runtime: PluginRuntime,
    private readonly aliases: TaskModelAliasService,
  ) {}

  async issues(pluginKey = ''): Promise<TaskPluginPricingIssue[]> {
    const generation = this.runtime.currentGeneration();
    const settings = await loadPricingSettings(this.database.main);
    const enabledModels = await this.database.main.ability.findMany({
      where: { enabled: true },
      select: { model: true },
      distinct: ['model'],
    });
    const served = new Set<string>();
    for (const row of enabledModels) {
      const canonical = generation?.canonicalModel(row.model);
      if (canonical !== null && canonical !== undefined) {
        served.add(canonical);
        continue;
      }
      if (generation === null) continue;
      const alias = await this.aliases.lookup(generation, row.model);
      if (alias?.declared) served.add(alias.declared);
    }

    const names = new Set<string>();
    for (const plugin of generation?.plugins ?? []) {
      if (pluginKey !== '' && plugin.key !== pluginKey) continue;
      for (const model of pluginModels(plugin)) if (served.has(model)) names.add(model);
    }

    const stopped = new Map<string, string[]>();
    for (const key of Object.keys(settings.pluginBillingExprs ?? {})) {
      const split = splitPluginBillingKey(key);
      if (split === null || pluginKey !== '' && split.plugin !== pluginKey) continue;
      names.add(split.model);
      if (generation?.get(split.plugin) !== null && generation?.get(split.plugin) !== undefined) continue;
      if (stopped.has(split.plugin)) continue;
      stopped.set(split.plugin, await this.installedModels(split.plugin));
    }

    const issues: TaskPluginPricingIssue[] = [];
    for (const model of [...names].sort()) {
      const variants = await this.variants(model, pluginKey, generation, settings);
      const pricingName = formatMatchingModelName(model);
      const perCall = Object.hasOwn(settings.modelPrices, pricingName) && billingModeForModel(model, settings) !== 'tiered_expr';
      for (const variant of variants) {
        const overridden = variant.configured !== '';
        let reason: TaskPluginPricingIssue['reason'] = 'unconfigured';
        if (variant.stale && (stopped.get(variant.plugin.key) ?? []).includes(model)) continue;
        if (variant.stale) reason = 'stale';
        else if (!served.has(model) || variant.compatible) continue;
        else if (variant.effective !== '' && !usesFixedPricing(variant.effective) && taskPriceExpr(variant.effective, overridden, variant.relay)) reason = 'incompatible';
        else if (perCall && !overridden) continue;
        issues.push({
          model_name: model,
          plugin_key: variant.plugin.key,
          plugin_name: String(variant.plugin.meta['name'] ?? variant.plugin.key),
          reason,
        });
      }
    }
    return issues;
  }

  private async variants(model: string, pluginKey: string, generation: RoutingGeneration | null, settings: PricingSettings): Promise<PricingVariant[]> {
    const plugins = new Map<string, LoadedPlugin>();
    for (const plugin of generation?.plugins ?? []) {
      if ((pluginKey !== '' && plugin.key !== pluginKey) || !pluginModels(plugin).includes(model)) continue;
      plugins.set(plugin.key, plugin);
    }
    for (const key of Object.keys(settings.pluginBillingExprs ?? {})) {
      const split = splitPluginBillingKey(key);
      if (split === null || split.model !== model || (pluginKey !== '' && split.plugin !== pluginKey) || plugins.has(split.plugin)) continue;
      plugins.set(split.plugin, {
        key: split.plugin, version: '', source: '', sourceHash: '', code: '', exports: [], exportTypes: {},
        meta: { key: split.plugin, name: split.plugin, models: [] },
      });
    }
    const result: PricingVariant[] = [];
    for (const plugin of plugins.values()) {
      const configured = settings.pluginBillingExprs?.[`${plugin.key}::${model}`] ?? '';
      const overridden = configured !== '';
      const effective = overridden
        ? configured
        : billingModeForModel(model, settings) === 'tiered_expr' ? billingExpressionForModel(model, settings) ?? '' : '';
      const live = generation?.get(plugin.key) !== null && generation?.get(plugin.key) !== undefined;
      const stale = !live || !pluginModels(plugin).includes(model);
      if (stale) {
        result.push({ plugin, configured, effective, compatible: false, relay: false, stale: true });
        continue;
      }
      const schema = usageForModel(plugin, model);
      const relay = relaysModel(plugin, model);
      const compatible = taskExprCompatible(effective, schema) && taskPriceExpr(effective, overridden, relay);
      result.push({ plugin, configured, effective, compatible, relay, stale: false });
    }
    return result.sort((left, right) => left.plugin.key < right.plugin.key ? -1 : left.plugin.key > right.plugin.key ? 1 : 0);
  }

  private async installedModels(key: string): Promise<string[]> {
    const row = await this.database.main.taskPlugin.findFirst({
      where: { key, active: true },
      select: { key: true, version: true, source: true },
    });
    if (row === null) {
      return pluginModels(this.runtime.managementSnapshot().factory.get(key) ?? {
        key, version: '', source: '', sourceHash: '', code: '', exports: [], exportTypes: {}, meta: {},
      });
    }
    let plugin: LoadedPlugin;
    try {
      plugin = await this.runtime.compileSource(row.source, { key: row.key, version: row.version });
    } catch {
      return [];
    }
    try {
      return pluginModels(plugin);
    } finally {
      await this.runtime.disposePlugin(plugin);
    }
  }
}

function splitPluginBillingKey(key: string): { plugin: string; model: string } | null {
  const separator = key.indexOf('::');
  if (separator <= 0 || separator === key.length - 2) return null;
  return { plugin: key.slice(0, separator), model: key.slice(separator + 2) };
}

function pluginModels(plugin: LoadedPlugin): string[] {
  const models = plugin.meta['models'];
  return Array.isArray(models) ? models.filter((model): model is string => typeof model === 'string') : [];
}

function usageForModel(plugin: LoadedPlugin, model: string): Record<string, unknown> {
  const profiles = plugin.meta['usageProfiles'];
  if (Array.isArray(profiles)) {
    for (const raw of profiles) {
      const profile = pluginRecord(raw);
      const models = profile['models'];
      if (Array.isArray(models) && models.some((candidate) => typeof candidate === 'string' && asciiFold(candidate) === asciiFold(model))) {
        return pluginRecord(profile['schema']);
      }
    }
  }
  return pluginRecord(plugin.meta['usageSchema']);
}

export function taskExprCompatible(expression: string, schema: Record<string, unknown>): boolean {
  if (expression.trim() === '' || usesFixedPricing(expression) || usesChatQuantities(expression)) return false;
  try { compileFromCache(expression); } catch { return false; }
  const used = usedUsageKeys(expression);
  return used !== null && [...used].every((key) => Object.hasOwn(schema, key));
}

export function taskPriceExpr(expression: string, overridden: boolean, relay: boolean): boolean {
  if (usesChatQuantities(expression)) return false;
  return overridden || !relay || usedVars(expression)?.has('u') === true;
}

export function relaysModel(plugin: LoadedPlugin, model: string): boolean {
  const routes = plugin.meta['relay'];
  if (!Array.isArray(routes)) return false;
  return routes.some((raw) => {
    const route = parseAdvancedCustomRoute(raw);
    const path = route.incoming_path.trim();
    return path !== '' && path !== '/v1/models' && path !== '/v1/balance' && route.acceptsModel(model);
  });
}
