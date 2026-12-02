import { Injectable } from '@nestjs/common';
import type { Prisma } from '../../generated/sqlite';

import { unmarshal } from '../common/json';
import { DatabaseService } from '../db/database';
import { formatMatchingModelName, routingMatchModelName } from '../model/relay-model';
import { getStaticModelOwner, STATIC_MODEL_CREATED } from '../model/relay-model-catalog';
import { channelOwnerName, endpointTypesForChannel } from '../model/relay-model-metadata';
import type { OpenAiModel } from '../relaykit/dto/pricing';
import type { RelayAccess } from './relay-access';
import { BUILTIN_BILLING_EXPR } from '../setting/billing-setting/builtin-billing';
import { loadPricingSettings, type PricingSettings } from '../setting/ratio-setting/pricing';

@Injectable()
export class RelayModelService {
  constructor(private readonly database: DatabaseService) {}

  async list(access: RelayAccess): Promise<OpenAiModel[]> {
    return this.database.main.$transaction(async (tx) => {
      const [pricing, options] = await Promise.all([
        loadPricingSettings(tx),
        tx.option.findMany({
          where: { key: 'SelfUseModeEnabled' },
          select: { value: true },
        }),
      ]);
      const ownerGroups = access.group === 'auto' ? access.autoGroups : [access.group];
      const candidates: string[] = [];
      const seen = new Set<string>();
      for (const group of ownerGroups) {
        const rows = await tx.ability.findMany({
          where: { group, enabled: true },
          distinct: ['model'],
          select: { model: true },
        });
        for (const row of rows) {
          if (seen.has(row.model)) continue;
          seen.add(row.model);
          candidates.push(row.model);
        }
      }

      const acceptUnset = options.some((option) => option.value === 'true') || acceptsUnsetModel(access.user.setting);
      const modelNames = candidates.filter((model) => {
        if (access.modelLimits !== null) {
          const matching = routingMatchModelName(model);
          if (!access.modelLimits.has(model) && !access.modelLimits.has(matching)) return false;
        }
        return acceptUnset || hasModelBillingConfig(model, pricing);
      });
      if (modelNames.length === 0) return [];

      const visible = new Set(modelNames);
      const [ownerAbilities, endpointAbilities] = await Promise.all([
        tx.ability.findMany({
          where: { model: { in: modelNames }, group: { in: ownerGroups }, enabled: true },
          select: { model: true, channel_id: true, priority: true, weight: true },
        }),
        tx.ability.findMany({
          where: { enabled: true },
          select: { model: true, channel_id: true },
        }),
      ]);
      const channelIds = new Set<number>();
      for (const ability of [...ownerAbilities, ...endpointAbilities]) channelIds.add(ability.channel_id);
      const channels = channelIds.size === 0
        ? []
        : await tx.channel.findMany({
            where: { id: { in: [...channelIds] } },
            select: { id: true, type: true, status: true, settings: true },
          });
      const channelById = new Map(channels.map((channel) => [channel.id, channel]));
      const metadata = await tx.model.findMany({
        select: { model_name: true, name_rule: true, endpoints: true },
      });

      const preferredOwners = new Map<string, string>();
      const enabledChannelIds = new Set(channels.filter((channel) => channel.status === 1).map((channel) => channel.id));
      const sortedOwnerAbilities = ownerAbilities
        .filter((ability) => enabledChannelIds.has(ability.channel_id))
        .sort((left, right) => {
          const priority = compareBigInt(right.priority ?? 0n, left.priority ?? 0n);
          if (priority !== 0) return priority;
          const weight = compareBigInt(right.weight, left.weight);
          return weight !== 0 ? weight : left.channel_id - right.channel_id;
        });
      for (const ability of sortedOwnerAbilities) {
        if (preferredOwners.has(ability.model)) continue;
        const channel = channelById.get(ability.channel_id);
        if (channel !== undefined) preferredOwners.set(ability.model, channelOwnerName(channel.type));
      }

      const endpointsByModel = new Map(modelNames.map((model) => [model, [] as string[]]));
      for (const ability of endpointAbilities) {
        if (!visible.has(ability.model)) continue;
        const channel = channelById.get(ability.channel_id);
        const endpoints = endpointsByModel.get(ability.model)!;
        for (const endpoint of endpointTypesForChannel(channel?.type ?? 0, channel?.settings ?? '', ability.model)) {
          if (!endpoints.includes(endpoint)) endpoints.push(endpoint);
        }
      }
      appendMetadataEndpoints(modelNames, metadata, endpointsByModel);

      return modelNames.map((model) => ({
        id: model,
        object: 'model',
        created: STATIC_MODEL_CREATED,
        ownedBy: preferredOwners.get(model) ?? getStaticModelOwner(model) ?? 'custom',
        supportedEndpointTypes: endpointsByModel.get(model)!,
      }));
    });
  }

  retrieve(model: string): OpenAiModel | null {
    const owner = getStaticModelOwner(model);
    if (owner === undefined) return null;
    return {
      id: model,
      object: 'model',
      created: STATIC_MODEL_CREATED,
      ownedBy: owner,
      supportedEndpointTypes: null,
    };
  }
}

function acceptsUnsetModel(setting: string): boolean {
  try {
    const parsed = unmarshal(setting);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) &&
      (parsed as Record<string, unknown>)['accept_unset_model_ratio_model'] === true;
  } catch {
    return false;
  }
}

function hasModelBillingConfig(model: string, pricing: PricingSettings): boolean {
  const name = formatMatchingModelName(model);
  if (Object.hasOwn(pricing.modelPrices, name) || Object.hasOwn(pricing.modelRatios, name)) return true;
  const configuredLegacy =
    pricing.configuredModelRatios.has(name) || pricing.configuredModelPrices.has(name);
  const builtin = BUILTIN_BILLING_EXPR[name];
  const mode = pricing.billingModes[name] ?? (builtin !== undefined && !configuredLegacy ? 'tiered_expr' : 'ratio');
  if (mode !== 'tiered_expr') return false;
  const expression = pricing.billingExprs[name] ?? builtin;
  return expression !== undefined && expression.trim() !== '';
}

function compareBigInt(left: bigint, right: bigint): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

interface ModelMetadata {
  model_name: string;
  name_rule: number;
  endpoints: string;
}

function appendMetadataEndpoints(
  modelNames: string[],
  records: ModelMetadata[],
  endpointsByModel: Map<string, string[]>,
): void {
  const resolved = new Map<string, ModelMetadata>();
  for (const record of records) {
    if (record.name_rule === 0) resolved.set(record.model_name, record);
  }
  for (const rule of [1, 3, 2]) {
    for (const record of records) {
      if (record.name_rule !== rule) continue;
      for (const model of modelNames) {
        if (resolved.has(model) || !matchesModelRule(record, model)) continue;
        resolved.set(model, record);
      }
    }
  }
  for (const model of modelNames) {
    const record = resolved.get(model);
    if (record === undefined || record.endpoints.trim() === '') continue;
    try {
      const parsed = unmarshal(record.endpoints);
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) continue;
      const endpoints = endpointsByModel.get(model)!;
      for (const [endpoint, value] of Object.entries(parsed)) {
        if (endpoint === '' || endpoints.includes(endpoint)) continue;
        if (typeof value === 'string' || (typeof value === 'object' && value !== null && !Array.isArray(value))) {
          endpoints.push(endpoint);
        }
      }
    } catch {
      continue;
    }
  }
}

function matchesModelRule(record: ModelMetadata, model: string): boolean {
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
