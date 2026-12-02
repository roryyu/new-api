import type { Channel, Prisma } from '../../generated/sqlite';

import { CHANNEL_STATUS_ENABLED, CHANNEL_TYPE_OPENAI, isAdvancedCustomChannel } from '../common/constants';
import { unmarshal } from '../common/json';
import { parseChannelOtherSettings } from '../relaykit/dto/channel-settings';
import { ChannelAffinityService, type ChannelAffinityContext, type ChannelAffinityMatch } from '../service/channel-affinity';
import { getChannelAffinitySetting } from '../setting/operation-setting/channel-affinity-setting';
import type { ParamOverrideFailure } from '../relay/param-override-runtime';
import { formatMatchingModelName, routingMatchModelName } from './relay-model';
import { selectChannelCredential } from './channel-key';
import type { DatabaseService } from '../db/database';

export type ChannelSelectionFilter = (channel: Pick<Channel, 'id' | 'type' | 'settings' | 'setting'>) => boolean;

export interface ChannelSelection {
  channel: Channel;
  group: string;
  retry: number;
  usingKey: string;
  multiKeyIndex: number;
  isMultiKey: boolean;
}

export class ChannelSelectionError extends Error {
  constructor(readonly model: string) {
    super('no available channel');
    this.name = 'ChannelSelectionError';
  }
}

export class ChannelAffinityBindingError extends Error {
  constructor() {
    super('strict session binding unavailable');
    this.name = 'ChannelAffinityBindingError';
  }
}

export interface RelayChannelAffinityRequest {
  headers: Record<string, unknown>;
  body: unknown;
  context: ChannelAffinityContext;
}

export class RelayChannelRouter {
  private groupIndex = 0;
  private retry = 0;
  private retryOffset = 0;
  private selected = false;
  private attempt = 0;
  private affinityResolved = false;
  private strictBindingUsed = false;
  private firstChannelId = 0;
  private affinity: ChannelAffinityMatch | null = null;
  private lastError: ParamOverrideFailure | null = null;

  constructor(
    private readonly group: string,
    private readonly autoGroups: string[],
    private readonly crossGroupRetry: boolean,
    private readonly pinnedChannelId: number,
    private readonly retryTimes: number,
    private readonly affinityService: ChannelAffinityService,
    private readonly channelFilter?: ChannelSelectionFilter,
    private readonly lockedChannelId = 0,
  ) {}

  async select(
    executor: Prisma.TransactionClient,
    model: string,
    channelType: number | readonly number[],
    requestPath: string,
    affinityRequest?: RelayChannelAffinityRequest,
  ): Promise<ChannelSelection> {
    this.selected = false;
    this.attempt += 1;
    if (!this.affinityResolved && this.retry === 0 && this.pinnedChannelId === 0 && this.lockedChannelId === 0 && affinityRequest !== undefined) {
      this.affinityResolved = true;
      this.affinity = await this.affinityService.resolve(
        model,
        this.group,
        requestPath,
        affinityRequest.headers,
        affinityRequest.body,
        affinityRequest.context,
      );
      this.strictBindingUsed = this.affinity?.sessionMode === 'strict';
      if (this.affinity?.channelId) {
        const groups = this.group === 'auto' ? this.autoGroups : [this.group];
        for (let index = 0; index < groups.length; index += 1) {
          try {
            const selection = await selectRelayChannel(
              executor,
              groups[index],
              model,
              0,
              this.affinity.channelId,
              channelType,
              requestPath,
              this.channelFilter,
            );
            this.groupIndex = index;
            this.retry = 0;
            this.retryOffset = 1;
            this.selected = true;
            if (this.firstChannelId === 0) this.firstChannelId = selection.channel.id;
            this.affinity = { ...this.affinity, selectedGroup: groups[index], channelId: this.affinity.channelId };
            return selection;
          } catch (error) {
            if (!(error instanceof ChannelSelectionError)) throw error;
          }
        }
        if (!getChannelAffinitySetting().keepOnChannelDisabled) await this.affinityService.clear(this.affinity);
        if (this.affinity.sessionMode === 'strict') throw new ChannelAffinityBindingError();
      }
    }

    if (this.group !== 'auto') {
      const selection = await selectRelayChannel(
        executor,
        this.group,
        model,
        Math.max(this.retry - this.retryOffset, 0),
        this.pinnedChannelId,
        channelType,
        requestPath,
        this.channelFilter,
        this.lockedChannelId,
      );
      this.selected = true;
      if (this.firstChannelId === 0) this.firstChannelId = selection.channel.id;
      return selection;
    }
    for (let index = this.groupIndex; index < this.autoGroups.length; index += 1) {
      const currentGroup = index === this.groupIndex;
      const retry = currentGroup ? Math.max(this.retry - this.retryOffset, 0) : 0;
      try {
        const selection = await selectRelayChannel(
          executor,
          this.autoGroups[index],
          model,
          retry,
          this.pinnedChannelId,
          channelType,
          requestPath,
          this.channelFilter,
        );
        this.groupIndex = index;
        if (!currentGroup) {
          this.retry = 0;
          this.retryOffset = 0;
        }
        this.selected = true;
        if (this.firstChannelId === 0) this.firstChannelId = selection.channel.id;
        return selection;
      } catch (error) {
        if (!(error instanceof ChannelSelectionError)) throw error;
        this.groupIndex = index + 1;
        this.retry = 0;
        this.retryOffset = 0;
      }
    }
    throw new ChannelSelectionError(model);
  }

  get attemptIndex(): number {
    return Math.max(this.attempt - 1, 0);
  }

  canRetry(): boolean {
    if (!this.selected || this.pinnedChannelId > 0 || this.strictBindingUsed) return false;
    if (this.group !== 'auto' || !this.crossGroupRetry) return this.retry < this.retryTimes;
    return this.retry < this.retryTimes || this.groupIndex + 1 < this.autoGroups.length;
  }

  advance(): void {
    if (this.group === 'auto' && this.crossGroupRetry && this.retry >= this.retryTimes) {
      this.groupIndex += 1;
      this.retry = 0;
      this.retryOffset = 0;
      return;
    }
    this.retry += 1;
  }

  get affinityMatch(): ChannelAffinityMatch | null {
    return this.affinity;
  }

  async record(channelId: number): Promise<void> {
    if (this.affinity === null) return;
    const recordedChannelId = getChannelAffinitySetting().switchOnSuccess ? channelId : this.firstChannelId;
    if (recordedChannelId > 0) await this.affinityService.record(this.affinity, recordedChannelId);
  }

  recordFailure(error: ParamOverrideFailure): void {
    this.lastError = error;
  }

  get lastFailure(): ParamOverrideFailure | null {
    return this.lastError;
  }

  paramOverride(channel: Channel): Record<string, unknown> | undefined {
    let base: Record<string, unknown> = {};
    if (channel.param_override !== null && channel.param_override !== '') {
      try {
        const parsed = unmarshal(channel.param_override);
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
          base = parsed as Record<string, unknown>;
        }
      } catch {}
    }
    const template = this.affinity?.paramOverrideTemplate ?? {};
    if (Object.keys(template).length === 0) return Object.keys(base).length === 0 ? undefined : base;
    const merged: Record<string, unknown> = { ...base };
    for (const [key, value] of Object.entries(template)) {
      if (key.trim().toLowerCase() === 'operations' && Array.isArray(value)) {
        const existing = Array.isArray(merged[key]) ? merged[key] as unknown[] : [];
        merged[key] = [...value, ...existing];
      } else if (!Object.hasOwn(merged, key)) {
        merged[key] = value;
      }
    }
    return merged;
  }
}

export async function selectRelayChannel(
  executor: Prisma.TransactionClient,
  group: string,
  model: string,
  retry = 0,
  pinnedChannelId = 0,
  channelType: number | readonly number[] = CHANNEL_TYPE_OPENAI,
  requestPath = '',
  channelFilter?: ChannelSelectionFilter,
  lockedChannelId = 0,
): Promise<ChannelSelection> {
  if (group === '' || model === '') throw new ChannelSelectionError(model);
  const typeFilter = typeof channelType === 'number' ? channelType : { in: [...channelType] };
  const channelPin = pinnedChannelId > 0 ? pinnedChannelId : lockedChannelId;
  if (channelPin > 0) {
    const channel = await executor.channel.findFirst({
      where: { id: channelPin, status: CHANNEL_STATUS_ENABLED, type: typeFilter },
    });
    if (channel === null || (channelFilter !== undefined && !channelFilter(channel)) ||
      !(await channelServesModel(executor, group, model, channel.id)) || !channelSupportsRequest(channel, model, requestPath)) {
      throw new ChannelSelectionError(model);
    }
    return channelSelection(executor, channel, group, pinnedChannelId > 0 ? 0 : retry);
  }

  let abilities = await eligibleAbilities(executor, group, model, channelType, requestPath, channelFilter);
  if (abilities.length === 0) {
    const normalized = routingMatchModelName(model);
    if (normalized !== '' && normalized !== model) abilities = await eligibleAbilities(executor, group, normalized, channelType, requestPath, channelFilter);
  }
  if (abilities.length === 0) throw new ChannelSelectionError(model);

  const priorities = [...new Set(abilities.map((ability) => Number(ability.priority ?? 0n)))].sort((a, b) => b - a);
  const targetPriority = priorities[Math.min(Math.max(retry, 0), priorities.length - 1)];
  const candidates = abilities.filter((ability) => Number(ability.priority ?? 0n) === targetPriority);
  const weights = candidates.map((ability) => Number(ability.weight));
  const weightSum = weights.reduce((sum, weight) => sum + weight, 0);
  const smoothingFactor = weightSum !== 0 && weightSum / weights.length < 10 ? 100 : 1;
  const smoothingAdjustment = weightSum === 0 ? 100 : 0;
  const totalWeight = (weightSum === 0 ? weights.length * 100 : weightSum) * smoothingFactor;
  let weight = Math.floor(Math.random() * totalWeight);
  let channelId = candidates[0].channel_id;
  for (let index = 0; index < candidates.length; index += 1) {
    weight -= weights[index] * smoothingFactor + smoothingAdjustment;
    if (weight < 0) {
      channelId = candidates[index].channel_id;
      break;
    }
  }
  const channel = await executor.channel.findFirst({
    where: { id: channelId, status: CHANNEL_STATUS_ENABLED, type: typeFilter },
  });
  if (channel === null || (channelFilter !== undefined && !channelFilter(channel))) throw new ChannelSelectionError(model);
  return channelSelection(executor, channel, group, retry);
}

async function channelSelection(
  executor: Prisma.TransactionClient | DatabaseService['main'],
  channel: Channel,
  group: string,
  retry: number,
): Promise<ChannelSelection> {
  const credential = await selectChannelCredential(executor, channel);
  return {
    channel: credential.channel,
    group,
    retry,
    usingKey: credential.usingKey,
    multiKeyIndex: credential.multiKeyIndex,
    isMultiKey: credential.isMultiKey,
  };
}

async function eligibleAbilities(
  executor: Prisma.TransactionClient,
  group: string,
  model: string,
  channelType: number | readonly number[],
  requestPath: string,
  channelFilter?: ChannelSelectionFilter,
): Promise<Array<{ channel_id: number; priority: bigint | null; weight: bigint }>> {
  const typeFilter = typeof channelType === 'number' ? channelType : { in: [...channelType] };
  const rows = await executor.ability.findMany({
    where: { group, model, enabled: true },
    orderBy: [{ priority: 'desc' }, { weight: 'desc' }],
    select: { channel_id: true, priority: true, weight: true },
  });
  if (rows.length === 0) return [];
  const channels = await executor.channel.findMany({
    where: {
      id: { in: rows.map((row) => row.channel_id) },
      status: CHANNEL_STATUS_ENABLED,
      type: typeFilter,
    },
    // `channelFilter` binds a channel to a task plugin through `setting`, so the
    // pre-filter query has to load it or the binding check fails closed.
    select: { id: true, type: true, settings: true, setting: true },
  });
  const enabled = new Set(channels.filter((channel) =>
    (channelFilter === undefined || channelFilter(channel)) && channelSupportsRequest(channel, model, requestPath),
  ).map((channel) => channel.id));
  return rows.filter((row) => enabled.has(row.channel_id));
}

async function channelServesModel(
  executor: Prisma.TransactionClient,
  group: string,
  model: string,
  channelId: number,
): Promise<boolean> {
  for (const candidate of new Set([model, routingMatchModelName(model)])) {
    const ability = await executor.ability.findFirst({
      where: { group, model: candidate, channel_id: channelId, enabled: true },
      select: { channel_id: true },
    });
    if (ability !== null) return true;
  }
  return false;
}

function channelSupportsRequest(
  channel: Pick<Channel, 'type' | 'settings'>,
  model: string,
  requestPath: string,
): boolean {
  if (requestPath === '' || !isAdvancedCustomChannel(channel.type)) return true;
  try {
    const config = parseChannelOtherSettings(unmarshal(channel.settings ?? '{}')).advanced_custom;
    if (config === undefined) return false;
    for (const candidate of new Set([model, routingMatchModelName(model)])) {
      if (config.supportsPathForModel(requestPath, candidate)) return true;
    }
  } catch {}
  return false;
}

export function channelModelName(channel: Channel, model: string): string {
  if (channel.model_mapping === null || channel.model_mapping === '') return model;
  try {
    const mapping = unmarshal(channel.model_mapping);
    if (mapping === null || typeof mapping !== 'object' || Array.isArray(mapping)) return model;
    const values = mapping as Record<string, unknown>;
    for (const candidate of [model, formatMatchingModelName(model), routingMatchModelName(model)]) {
      if (typeof values[candidate] === 'string' && values[candidate] !== '') return values[candidate];
    }
  } catch {
    return model;
  }
  return model;
}
