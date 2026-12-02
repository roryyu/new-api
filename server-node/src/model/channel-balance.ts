import type { Channel } from '../../generated/sqlite';
import { marshal, unmarshal } from '../common/json';
import type { DatabaseService } from '../db/database';

export interface ChannelBalanceWindow {
  name: unknown;
  used: number;
  limit: number;
  unit?: string;
  resetAt?: number;
}

export interface ChannelBalanceResult {
  amount?: number | null;
  currency: string;
  unlimited: boolean;
  windows: ChannelBalanceWindow[];
}

export interface ChannelBalanceDetail extends ChannelBalanceResult {
  error?: string;
  keys?: Record<string, ChannelBalanceDetail>;
}

function otherInfo(text: string): Record<string, unknown> {
  try {
    const value = unmarshal(text);
    return value !== null && typeof value === 'object' && !Array.isArray(value)
      ? value as Record<string, unknown>
      : {};
  } catch {
    return {};
  }
}

function decodeDetail(value: unknown): ChannelBalanceDetail | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (record['amount'] !== undefined && record['amount'] !== null &&
    (typeof record['amount'] !== 'number' || !Number.isFinite(record['amount']))) return null;
  if (record['currency'] !== undefined && record['currency'] !== null && typeof record['currency'] !== 'string') return null;
  if (record['unlimited'] !== undefined && record['unlimited'] !== null && typeof record['unlimited'] !== 'boolean') return null;
  if (record['error'] !== undefined && record['error'] !== null && typeof record['error'] !== 'string') return null;
  const windowsValue = record['windows'];
  if (windowsValue !== undefined && windowsValue !== null && !Array.isArray(windowsValue)) return null;
  const windows: ChannelBalanceWindow[] = [];
  for (const item of (windowsValue ?? []) as unknown[]) {
    const window = decodeWindow(item);
    if (window === null) return null;
    windows.push(window);
  }
  const keys: Record<string, ChannelBalanceDetail> = {};
  const keysValue = record['keys'];
  if (keysValue !== undefined && keysValue !== null) {
    if (typeof keysValue !== 'object' || Array.isArray(keysValue)) return null;
    for (const [key, item] of Object.entries(keysValue as Record<string, unknown>)) {
      const detail = decodeDetail(item);
      if (detail === null) return null;
      keys[key] = detail;
    }
  }
  return {
    amount: typeof record['amount'] === 'number' ? record['amount'] : null,
    currency: typeof record['currency'] === 'string' ? record['currency'] : '',
    unlimited: record['unlimited'] === true,
    windows,
    ...(typeof record['error'] === 'string' && record['error'] !== '' ? { error: record['error'] } : {}),
    ...(Object.keys(keys).length > 0 ? { keys } : {}),
  };
}

function decodeWindow(value: unknown): ChannelBalanceWindow | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const window = value as Record<string, unknown>;
  for (const field of ['used', 'limit']) {
    if (window[field] !== undefined && window[field] !== null &&
      (typeof window[field] !== 'number' || !Number.isFinite(window[field]))) return null;
  }
  if (window['unit'] !== undefined && window['unit'] !== null && typeof window['unit'] !== 'string') return null;
  if (window['resetAt'] !== undefined && window['resetAt'] !== null &&
    (typeof window['resetAt'] !== 'number' || !Number.isSafeInteger(window['resetAt']) || window['resetAt'] < 0)) return null;
  const name = localizedText(window['name']);
  if (name === null) return null;
  return {
    name,
    used: typeof window['used'] === 'number' ? window['used'] : 0,
    limit: typeof window['limit'] === 'number' ? window['limit'] : 0,
    ...(typeof window['unit'] === 'string' && window['unit'] !== '' ? { unit: window['unit'] } : {}),
    ...(typeof window['resetAt'] === 'number' && window['resetAt'] !== 0 ? { resetAt: window['resetAt'] } : {}),
  };
}

function localizedText(value: unknown): Record<string, string> | null {
  if (value === undefined || value === null) return {};
  if (typeof value === 'string') return { en: value };
  if (typeof value !== 'object' || Array.isArray(value)) return null;
  const result: Record<string, string> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (typeof item !== 'string') return null;
    result[key] = item;
  }
  return result;
}

export function channelBalanceDetail(channel: Pick<Channel, 'other_info'>): ChannelBalanceDetail | null {
  return decodeDetail(otherInfo(channel.other_info)['balance_detail']);
}

export function sumPluginKeyBalances(keys: Record<string, ChannelBalanceDetail>): ChannelBalanceResult {
  const result: ChannelBalanceResult = { amount: null, currency: '', unlimited: false, windows: [] };
  let sum = 0;
  let counted = 0;
  let results = 0;
  let unlimited = 0;
  for (const key of Object.keys(keys).sort()) {
    const detail = keys[key];
    if ((detail.amount === null || detail.amount === undefined) && !detail.unlimited && detail.windows.length === 0) continue;
    results += 1;
    if (detail.unlimited) {
      unlimited += 1;
      continue;
    }
    if (detail.amount === null || detail.amount === undefined) continue;
    if (counted > 0 && detail.currency !== result.currency) {
      return { amount: null, currency: '', unlimited: false, windows: [] };
    }
    result.currency = detail.currency;
    sum += detail.amount;
    counted += 1;
  }
  if (results > 0 && unlimited === results) {
    result.unlimited = true;
    return result;
  }
  if (counted > 0 && Number.isFinite(sum)) result.amount = sum;
  return result;
}

export function pluginBalanceUSD(
  result: ChannelBalanceResult,
  conversion: { usdExchangeRate: number },
): number | undefined {
  if (result.amount === null || result.amount === undefined || result.unlimited) return undefined;
  if (result.currency === 'USD') return result.amount;
  if (result.currency !== 'CNY' || !Number.isFinite(conversion.usdExchangeRate) || conversion.usdExchangeRate <= 0) return undefined;
  const usd = result.amount / conversion.usdExchangeRate;
  return Number.isFinite(usd) ? usd : undefined;
}

export async function updateChannelBalanceDetail(
  database: DatabaseService,
  channelId: number,
  update: (stored: ChannelBalanceDetail | null) => { detail: ChannelBalanceDetail | null; balance?: number },
): Promise<ChannelBalanceDetail | null> {
  let detail: ChannelBalanceDetail | null = null;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const channel = await database.main.channel.findUnique({
      where: { id: channelId },
      select: { other_info: true, balance: true, balance_updated_time: true },
    });
    if (channel === null) throw new Error('channel not found');
    const next = update(channelBalanceDetail(channel));
    detail = next.detail;
    if (detail === null) return null;
    if (detail.windows === undefined) detail.windows = [];
    const info = otherInfo(channel.other_info);
    info['balance_detail'] = detail;
    const encoded = marshal(info, true);
    const now = BigInt(Math.floor(Date.now() / 1000));
    const data: { other_info: string; balance?: number; balance_updated_time?: bigint } = { other_info: encoded };
    if (!detail.error) data.balance_updated_time = now;
    if (next.balance !== undefined) data.balance = next.balance;
    const updated = await database.main.channel.updateMany({
      where: { id: channelId, other_info: channel.other_info },
      data,
    });
    if (updated.count > 0) return detail;
    const current = await database.main.channel.findUnique({
      where: { id: channelId },
      select: { other_info: true, balance: true, balance_updated_time: true },
    });
    if (current !== null && current.other_info === encoded &&
      (data.balance === undefined || current.balance === data.balance) &&
      (data.balance_updated_time === undefined || current.balance_updated_time === data.balance_updated_time)) {
      return detail;
    }
  }
  throw new Error('channel other_info kept changing during the update');
}
