import { Prisma, type Channel } from '../../generated/sqlite';

import { CHANNEL_STATUS_ENABLED } from '../common/constants';
import { unmarshal } from '../common/json';
import { RelayError } from '../relay/errors';

export interface ChannelCredential {
  channel: Channel;
  usingKey: string;
  multiKeyIndex: number;
  isMultiKey: boolean;
}

export interface MultiKeyInfo {
  isMultiKey: boolean;
  mode: string;
  pollingIndex: number;
  statuses: Record<number, number>;
  statusesNull: boolean;
  disabledReasons: Record<number, string>;
  disabledTimes: Record<number, bigint>;
  raw: Record<string, unknown>;
}

const channelLocks = new Map<number, Promise<void>>();

export async function withChannelKeyLock<T>(channelId: number, action: () => Promise<T>): Promise<T> {
  const previous = channelLocks.get(channelId) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => { release = resolve; });
  channelLocks.set(channelId, current);
  await previous;
  try {
    return await action();
  } finally {
    release();
    if (channelLocks.get(channelId) === current) channelLocks.delete(channelId);
  }
}

export function channelInfoRecord(value: unknown): Record<string, unknown> {
  if (typeof value === 'string') {
    try {
      const parsed = unmarshal(value);
      return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
        ? parsed as Record<string, unknown>
        : {};
    } catch {
      return {};
    }
  }
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

export function isMultiKeyInfo(value: unknown): boolean {
  return channelInfoRecord(value).is_multi_key === true;
}

function numericMap(value: unknown): Record<number, number> {
  const result: Record<number, number> = {};
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return result;
  for (const [key, status] of Object.entries(value)) {
    if (/^(0|[1-9]\d*)$/.test(key) && typeof status === 'number' && Number.isInteger(status)) {
      result[Number(key)] = status;
    }
  }
  return result;
}

function stringMap(value: unknown): Record<number, string> {
  const result: Record<number, string> = {};
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return result;
  for (const [key, text] of Object.entries(value)) {
    if (/^(0|[1-9]\d*)$/.test(key) && typeof text === 'string') result[Number(key)] = text;
  }
  return result;
}

function bigintMap(value: unknown): Record<number, bigint> {
  const result: Record<number, bigint> = {};
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return result;
  for (const [key, timestamp] of Object.entries(value)) {
    if (!/^(0|[1-9]\d*)$/.test(key)) continue;
    if (typeof timestamp === 'bigint') result[Number(key)] = timestamp;
    else if (typeof timestamp === 'number' && Number.isSafeInteger(timestamp)) result[Number(key)] = BigInt(timestamp);
    else if (typeof timestamp === 'string' && /^-?\d+$/.test(timestamp)) result[Number(key)] = BigInt(timestamp);
  }
  return result;
}

export function multiKeyInfo(value: unknown): MultiKeyInfo {
  const raw = channelInfoRecord(value);
  return {
    isMultiKey: raw.is_multi_key === true,
    mode: typeof raw.multi_key_mode === 'string' ? raw.multi_key_mode : '',
    pollingIndex: typeof raw.multi_key_polling_index === 'number' && Number.isInteger(raw.multi_key_polling_index)
      ? raw.multi_key_polling_index
      : 0,
    statuses: numericMap(raw.multi_key_status_list),
    statusesNull: !Object.hasOwn(raw, 'multi_key_status_list') || raw.multi_key_status_list === null,
    disabledReasons: stringMap(raw.multi_key_disabled_reason),
    disabledTimes: bigintMap(raw.multi_key_disabled_time),
    raw,
  };
}

export function multiKeyJson(info: MultiKeyInfo): Prisma.InputJsonValue {
  const result: Record<string, unknown> = {
    ...info.raw,
    is_multi_key: info.isMultiKey,
    multi_key_mode: info.mode,
    multi_key_polling_index: info.pollingIndex,
    multi_key_status_list: info.statusesNull
      ? null
      : Object.fromEntries(Object.entries(info.statuses).map(([key, value]) => [key, value])),
  };
  delete result['multi_key_disabled_reason'];
  delete result['multi_key_disabled_time'];
  if (Object.keys(info.disabledReasons).length > 0) {
    result['multi_key_disabled_reason'] = Object.fromEntries(
      Object.entries(info.disabledReasons).map(([key, value]) => [key, value]),
    );
  }
  if (Object.keys(info.disabledTimes).length > 0) {
    result['multi_key_disabled_time'] = Object.fromEntries(
      Object.entries(info.disabledTimes).map(([key, value]) => [key, Number(value)]),
    );
  }
  return result as Prisma.InputJsonValue;
}

export function channelKeys(key: string): string[] {
  if (key === '') return [];
  const trimmed = key.replace(
    /^[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+|[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+$/g,
    '',
  );
  if (trimmed.startsWith('[')) {
    try {
      const parsed = unmarshal(trimmed);
      if (Array.isArray(parsed)) return rawArrayElements(trimmed);
    } catch {}
  }
  return key.replace(/^\n+|\n+$/g, '').split('\n');
}

function rawArrayElements(source: string): string[] {
  const result: string[] = [];
  let start = 1;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = 1; index < source.length; index += 1) {
    const char = source[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
    } else if (char === '[' || char === '{') {
      depth += 1;
    } else if (char === ']' || char === '}') {
      if (char === ']' && depth === 0) {
        const item = source.slice(start, index).trim();
        if (item !== '') result.push(item);
        return result;
      }
      depth -= 1;
    } else if (char === ',' && depth === 0) {
      result.push(source.slice(start, index).trim());
      start = index + 1;
    }
  }
  return result;
}

export class ChannelCredentialError extends RelayError {
  constructor(readonly channel: Channel, message: string) {
    super(500, { message, type: 'new_api_error', param: '', code: 'channel:no_available_key' });
    this.name = 'ChannelCredentialError';
  }
}

export async function selectChannelCredential(
  database: Pick<Prisma.TransactionClient, 'channel'>,
  selected: Channel,
): Promise<ChannelCredential> {
  const info = multiKeyInfo(selected.channel_info);
  if (!info.isMultiKey) {
    return { channel: selected, usingKey: selected.key, multiKeyIndex: 0, isMultiKey: false };
  }
  return withChannelKeyLock(selected.id, async () => {
    if (info.mode === 'polling') {
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const row = await database.channel.findUnique({ where: { id: selected.id } });
        if (row === null) throw new ChannelCredentialError(selected, 'no keys available');
        const latest = multiKeyInfo(row.channel_info);
        const keys = channelKeys(row.key);
        const enabled = enabledKeyIndexes(keys, latest.statuses);
        if (keys.length === 0) throw new ChannelCredentialError(row, 'no keys available');
        if (enabled.length === 0) throw new ChannelCredentialError(row, 'no enabled keys');
        const start = latest.pollingIndex >= 0 && latest.pollingIndex < keys.length ? latest.pollingIndex : 0;
        const index = enabled.find((candidate) => candidate >= start) ?? enabled[0];
        latest.pollingIndex = (index + 1) % keys.length;
        const updated = await database.channel.updateMany({
          where: {
            id: row.id,
            // A bare JSON value in a `where` is read as higher-order pattern
            // filters, so the compare-and-swap on the previous `channel_info`
            // goes through `equals`, the only form that means value equality.
            channel_info: { equals: row.channel_info === null ? Prisma.JsonNull : row.channel_info },
          },
          data: { channel_info: multiKeyJson(latest) },
        });
        if (updated.count > 0) {
          return { channel: { ...row, key: keys[index] }, usingKey: keys[index], multiKeyIndex: index, isMultiKey: true };
        }
      }
      throw new Error('channel_info kept changing during key selection');
    }

    const row = await database.channel.findUnique({ where: { id: selected.id } });
    if (row === null) throw new ChannelCredentialError(selected, 'no keys available');
    const latest = multiKeyInfo(row.channel_info);
    const keys = channelKeys(row.key);
    const enabled = enabledKeyIndexes(keys, latest.statuses);
    if (keys.length === 0) throw new ChannelCredentialError(row, 'no keys available');
    if (enabled.length === 0) throw new ChannelCredentialError(row, 'no enabled keys');
    const index = latest.mode === 'random'
      ? enabled[Math.floor(Math.random() * enabled.length)]
      : enabled[0];
    return { channel: { ...row, key: keys[index] }, usingKey: keys[index], multiKeyIndex: index, isMultiKey: true };
  });
}

export function enabledKeyIndexes(keys: string[], statuses: Record<number, number>): number[] {
  const enabled: number[] = [];
  for (let index = 0; index < keys.length; index += 1) {
    if (!Object.hasOwn(statuses, index) || statuses[index] === CHANNEL_STATUS_ENABLED) enabled.push(index);
  }
  return enabled;
}

export function findKeyIndex(keys: string[], usingKey: string): number {
  return keys.findIndex((key) => key === usingKey);
}

