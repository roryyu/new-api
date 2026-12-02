import { Injectable } from '@nestjs/common';
import { Prisma, type Channel } from '../../generated/sqlite';

import {
  CHANNEL_STATUS_AUTO_DISABLED,
  CHANNEL_STATUS_ENABLED,
  CHANNEL_STATUS_MANUALLY_DISABLED,
} from '../common/constants';
import { marshal, unmarshal } from '../common/json';
import { logText } from '../common/log-text';
import { sysError } from '../common/sys-log';
import { DatabaseService } from '../db/database';
import { RelayError } from '../relay/errors';
import { maskSensitiveInfo } from '../relaykit/kit/mask';
import { parseGoBool } from '../setting/config/config-manager';
import { operationSetting } from '../setting/operation-setting/operation-setting';
import { NodeSyncService, SYNC_TOPIC_CHANNELS } from './node-sync';
import { NotificationService } from './notification';
import { parseStatusRanges } from './relay-retry';
import { WebSocketManagerService } from './websocket-manager';
import {
  channelKeys,
  enabledKeyIndexes,
  findKeyIndex,
  multiKeyInfo,
  multiKeyJson,
  withChannelKeyLock,
} from '../model/channel-key';

export interface ChannelDisablePolicy {
  enabled: boolean;
  statusRanges: Array<{ start: number; end: number }>;
  keywords: string[];
}

export interface ChannelHealthPolicy extends ChannelDisablePolicy {
  automaticEnable: boolean;
  disableThresholdMs: number;
}

export function parseChannelDisablePolicy(rows: Array<{ key: string; value: string }>): ChannelDisablePolicy {
  const options = new Map(rows.map((row) => [row.key, row.value]));
  const enabledText = options.get('AutomaticDisableChannelEnabled');
  const keywordsText = options.get('AutomaticDisableKeywords');
  const keywords = keywordsText === undefined
    ? operationSetting.automaticDisableKeywords
    : keywordsText.split('\n');
  return {
    enabled: enabledText === undefined ? false : parseGoBool(enabledText) ?? false,
    statusRanges: parseStatusRanges(options.get('AutomaticDisableStatusCodes') ?? '401', 'AutomaticDisableStatusCodes'),
    keywords: keywords.map((keyword) => keyword.trim().toLowerCase()).filter((keyword) => keyword !== ''),
  };
}

export function parseChannelHealthPolicy(rows: Array<{ key: string; value: string }>): ChannelHealthPolicy {
  const options = new Map(rows.map((row) => [row.key, row.value]));
  const enableText = options.get('AutomaticEnableChannelEnabled');
  const thresholdText = options.get('ChannelDisableThreshold') ?? '5';
  const threshold = Number(thresholdText);
  const disableThresholdMs = Number.isFinite(threshold) ? Math.trunc(threshold * 1000) : 5000;
  return {
    ...parseChannelDisablePolicy(rows),
    automaticEnable: enableText === undefined ? false : parseGoBool(enableText) ?? false,
    disableThresholdMs: disableThresholdMs === 0 ? 10_000_000 : disableThresholdMs,
  };
}

type RelayErrorSource = 'channel' | 'transport' | 'upstream' | 'local';

const upstreamResponseCodes = new Set([
  'read_response_body_failed',
  'bad_response_status_code',
  'bad_response',
  'bad_response_body',
  'empty_response',
  'aws_invoke_error',
]);

function relayErrorSource(error: RelayError, seen = new Set<RelayError>()): RelayErrorSource {
  if (seen.has(error)) return 'local';
  seen.add(error);
  if (error.code.startsWith('channel:')) return 'channel';
  if (error.code === 'do_request_failed') return 'transport';
  if (error.upstream || error.retryable || error.error.type !== 'new_api_error') return 'upstream';
  if (upstreamResponseCodes.has(error.code)) return 'upstream';
  if (error.cause instanceof RelayError && error.cause !== error) return relayErrorSource(error.cause, seen);
  return 'local';
}

export function shouldDisableChannel(error: RelayError, policy: ChannelDisablePolicy): boolean {
  if (!policy.enabled) return false;
  const source = relayErrorSource(error);
  if (source === 'channel') return true;
  if (source === 'local' || error.skipRetry) return false;
  if (
    error.status >= 100 &&
    error.status <= 599 &&
    policy.statusRanges.some((range) => error.status >= range.start && error.status <= range.end)
  ) {
    return true;
  }
  const message = error.message.toLowerCase();
  return policy.keywords.some((keyword) => message.includes(keyword));
}

function channelOtherInfo(text: string): Record<string, unknown> {
  try {
    const parsed = unmarshal(text);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {};
  } catch {
    return {};
  }
}

function disableReason(error: RelayError, upstreamAddresses: string[]): string {
  const message = maskSensitiveInfo(error.message, ...upstreamAddresses);
  if (error.status === 0) return message;
  if (message === '') return `status_code=${error.status}`;
  return `status_code=${error.status}, ${message}`;
}

export type ChannelDisabledListener = (channel: Channel, usingKey: string) => void;

export class ChannelHealthService {
  private readonly disabledListeners = new Set<ChannelDisabledListener>();

  constructor(
    private readonly database: DatabaseService,
    private readonly nodeSync: NodeSyncService,
    private readonly notification: NotificationService,
    private readonly webSockets: WebSocketManagerService,
  ) {}

  onChannelDisabled(listener: ChannelDisabledListener): () => void {
    this.disabledListeners.add(listener);
    return () => { this.disabledListeners.delete(listener); };
  }

  async processFailure(
    channel: Pick<Channel, 'id' | 'auto_ban' | 'base_url' | 'channel_info'>,
    error: unknown,
    policy: ChannelDisablePolicy,
    upstreamOrigin?: string,
    usingKey = '',
  ): Promise<boolean> {
    if (!(error instanceof RelayError)) return false;
    const addresses = [channel.base_url ?? '', upstreamOrigin ?? ''];
    const reason = disableReason(error, addresses);
    sysError(logText('channel error (channel #%d, status code: %d): %s', channel.id, error.status, reason));
    if (channel.auto_ban !== 1 || !shouldDisableChannel(error, policy)) return false;
    try {
      return await this.disable(channel.id, reason, usingKey);
    } catch (cause) {
      sysError(`failed to update channel status: channel_id=${channel.id}, error=${cause instanceof Error ? cause.name : 'unknown error'}`);
      return false;
    }
  }

  async disable(channelId: number, reason: string, usingKey = ''): Promise<boolean> {
    return this.updateStatus(channelId, usingKey, CHANNEL_STATUS_AUTO_DISABLED, reason);
  }

  async disableManually(channelId: number, reason: string): Promise<boolean> {
    return this.updateStatus(channelId, '', CHANNEL_STATUS_MANUALLY_DISABLED, reason);
  }

  async enable(channelId: number, usingKey = ''): Promise<boolean> {
    return this.updateStatus(channelId, usingKey, CHANNEL_STATUS_ENABLED, '');
  }

  private async updateStatus(channelId: number, usingKey: string, status: number, reason: string): Promise<boolean> {
    return withChannelKeyLock(channelId, async () => {
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const result = await this.database.main.$transaction(async (tx) => {
          const row = await tx.channel.findUnique({
            where: { id: channelId },
            select: { status: true, auto_ban: true, key: true, channel_info: true, other_info: true },
          });
          if (row === null) return 'unchanged';
          if (status === CHANNEL_STATUS_AUTO_DISABLED && row.status === CHANNEL_STATUS_MANUALLY_DISABLED) return 'unchanged';
          if (status === CHANNEL_STATUS_AUTO_DISABLED && row.auto_ban !== 1) return 'unchanged';
          const info = multiKeyInfo(row.channel_info);
          const otherInfo = channelOtherInfo(row.other_info);
          const overridesKeyExhaustion = info.isMultiKey &&
            usingKey === '' &&
            status === CHANNEL_STATUS_MANUALLY_DISABLED &&
            reason !== 'All keys are disabled' &&
            otherInfo['status_reason'] === 'All keys are disabled';
          if (row.status === status && !overridesKeyExhaustion) return 'unchanged';

          let nextStatus = status;
          let nextOtherInfo = otherInfo;
          let infoChanged = false;
          if (info.isMultiKey) {
            const keys = channelKeys(row.key);
            const keyIndex = findKeyIndex(keys, usingKey);
            if (keys.length > 0 && keyIndex < 0 && usingKey !== '') return 'unchanged';
            infoChanged = true;
            if (keys.length === 0) {
              nextStatus = status;
            } else if (keyIndex < 0) {
              nextStatus = status;
              nextOtherInfo = { ...otherInfo, status_reason: reason, status_time: Math.floor(Date.now() / 1000) };
            } else {
              if (status === CHANNEL_STATUS_ENABLED) {
                delete info.statuses[keyIndex];
              } else {
                info.statusesNull = false;
                info.statuses[keyIndex] = status;
                info.disabledReasons[keyIndex] = reason;
                info.disabledTimes[keyIndex] = BigInt(Math.floor(Date.now() / 1000));
              }
              if (enabledKeyIndexes(keys, info.statuses).length === 0) {
                nextStatus = CHANNEL_STATUS_AUTO_DISABLED;
                nextOtherInfo = { ...otherInfo, status_reason: 'All keys are disabled', status_time: Math.floor(Date.now() / 1000) };
              } else if (status === CHANNEL_STATUS_ENABLED) {
                nextStatus = CHANNEL_STATUS_ENABLED;
              }
            }
          } else {
            nextOtherInfo = { ...otherInfo, status_reason: reason, status_time: Math.floor(Date.now() / 1000) };
          }

          const overallChanged = row.status !== nextStatus;
          const otherChanged = marshal(otherInfo, true) !== marshal(nextOtherInfo, true);
          const updated = await tx.channel.updateMany({
            where: {
              id: channelId,
              status: row.status,
              ...(infoChanged
                ? { channel_info: { equals: row.channel_info === null ? Prisma.JsonNull : row.channel_info } }
                : {}),
              other_info: row.other_info,
            },
            data: {
              status: nextStatus,
              other_info: marshal(nextOtherInfo, true),
              ...(infoChanged ? { channel_info: multiKeyJson(info) } : {}),
            },
          });
          if (updated.count === 0) return 'conflict';
          if (overallChanged) {
            await tx.ability.updateMany({
              where: { channel_id: channelId },
              data: { enabled: nextStatus === CHANNEL_STATUS_ENABLED },
            });
          }
          return 'changed';
        });
        if (result === 'unchanged') return false;
        if (result === 'changed') {
          if (usingKey === '' && status !== CHANNEL_STATUS_AUTO_DISABLED) {
            try {
              await this.nodeSync.bump(SYNC_TOPIC_CHANNELS);
            } catch (error) {
              sysError(`failed to synchronize channel status: channel_id=${channelId}, error=${error instanceof Error ? error.name : 'unknown error'}`);
            }
          }
          const channel = await this.database.main.channel.findUnique({
            where: { id: channelId },
            select: { name: true, status: true },
          });
          if (status === CHANNEL_STATUS_AUTO_DISABLED && channel?.status !== CHANNEL_STATUS_ENABLED) {
            try {
              await this.webSockets.closeChannelsAndBroadcast([channelId]);
            } catch (error) {
              sysError(`failed to close channel WebSockets: channel_id=${channelId}, error=${error instanceof Error ? error.name : 'unknown error'}`);
            }
          }
          try {
            await this.notification.notifyChannel(channelId, channel?.name ?? '', status, reason);
          } catch (error) {
            sysError(`failed to notify channel watchers: channel_id=${channelId}, error=${error instanceof Error ? error.name : 'unknown error'}`);
          }
          if (status === CHANNEL_STATUS_AUTO_DISABLED) {
            const disabled = await this.database.main.channel.findUnique({ where: { id: channelId } });
            if (disabled !== null) {
              for (const listener of this.disabledListeners) {
                try { listener(disabled, usingKey); } catch (error) {
                  sysError(`plugin scheduled disable hook failed: channel_id=${channelId}, category=${error instanceof Error ? error.name : 'unknown error'}`);
                }
              }
            }
          }
          return true;
        }
      }
      throw new Error('channel status metadata kept changing during the update');
    });
  }

  async updateResponseTime(channelId: number, milliseconds: number): Promise<void> {
    await this.database.main.channel.updateMany({
      where: { id: channelId },
      data: { response_time: Math.max(0, Math.trunc(milliseconds)), test_time: BigInt(Math.floor(Date.now() / 1000)) },
    });
  }
}
