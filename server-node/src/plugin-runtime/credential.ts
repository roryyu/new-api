import type { Channel, Prisma } from '../../generated/sqlite';

import {
  CHANNEL_STATUS_AUTO_DISABLED,
  CHANNEL_TYPE_TASK_PLUGIN,
} from '../common/constants';
import { marshal, unmarshal } from '../common/json';
import { newMessage } from '../common/message';
import { channelInfoRecord, channelKeys, multiKeyInfo, multiKeyJson } from '../model/channel-key';
import {
  normalizeLocalizedText,
  parsePluginCredential,
  type PluginCredential,
} from './contract';
import { PluginRuntimeError, type LoadedPlugin, type PluginRuntime } from './runtime';

const MAX_CHECK_KEY_MESSAGE_RUNES = 512;

export interface PluginCredentialSummary {
  type: string;
  plugin: string;
  account_id: string;
  label: string;
  expires_at: number;
  needs_login: boolean;
}

export function pluginCredentialSummary(credential: PluginCredential): PluginCredentialSummary {
  return {
    type: credential.type,
    plugin: credential.plugin,
    account_id: credential.account_id ?? '',
    label: credential.label ?? '',
    expires_at: credential.expires_at ?? 0,
    needs_login: credential.needs_login === true,
  };
}

export function redactPluginCredentialLines(key: string): string {
  if (!key.includes('plugin_credential')) return key;
  return key.split('\n').map((line) => {
    const credential = parsePluginCredential(line);
    return credential === null ? line : marshal(pluginCredentialSummary(credential));
  }).join('\n');
}

export function pluginCredentialPreview(line: string): { preview: string; credential: true } | null {
  const credential = parsePluginCredential(line);
  if (credential === null) return null;
  return { preview: credential.label || credential.account_id || '', credential: true };
}

function keyCredentialCandidates(key: string): string[] {
  return key === '' ? [] : [key, ...channelKeys(key)];
}

export function checkSubmittedPluginCredentials(channelType: number, pluginKey: string, key: string, storedKey: string): void {
  if (!key.includes('plugin_credential')) return;
  const stored = new Set(keyCredentialCandidates(storedKey).map((line) => line.trim()));
  for (const line of keyCredentialCandidates(key)) {
    let credential: PluginCredential | null;
    try { credential = parsePluginCredential(line); } catch { continue; }
    if (credential === null) continue;
    if (!stored.has(line.trim())) throw new Error('Plugin credentials can only be added by logging in');
    if (channelType !== CHANNEL_TYPE_TASK_PLUGIN || pluginKey !== credential.plugin) {
      throw new Error('Replace the plugin credentials in the key before changing the channel type or plugin');
    }
  }
}

export function dropPluginCredentials(channel: Channel): Channel {
  if (!channel.key.includes('plugin_credential')) return channel;
  const info = multiKeyInfo(channel.channel_info);
  if (!info.isMultiKey) {
    if (parsePluginCredential(channel.key) !== null) channel.key = '';
  } else {
    const keys = channelKeys(channel.key);
    const kept: string[] = [];
    const statuses: Record<number, number> = {};
    const reasons: Record<number, string> = {};
    const times: Record<number, bigint> = {};
    for (const [index, key] of keys.entries()) {
      if (parsePluginCredential(key) !== null) continue;
      const next = kept.length;
      kept.push(key);
      if (Object.hasOwn(info.statuses, index)) statuses[next] = info.statuses[index];
      if (Object.hasOwn(info.disabledReasons, index)) reasons[next] = info.disabledReasons[index];
      if (Object.hasOwn(info.disabledTimes, index)) times[next] = info.disabledTimes[index];
    }
    if (kept.length === keys.length) return channel;
    channel.key = kept.join('\n');
    info.statuses = statuses;
    info.statusesNull = false;
    info.disabledReasons = reasons;
    info.disabledTimes = times;
    info.pollingIndex = 0;
    info.raw['multi_key_size'] = kept.length;
    channel.channel_info = multiKeyJson(info) as Prisma.JsonValue;
  }
  if (channel.key.trim() === '') markPluginLoginNeeded(channel);
  return channel;
}

export function markPluginLoginNeeded(channel: Channel): void {
  if (channel.type !== CHANNEL_TYPE_TASK_PLUGIN) return;
  channel.status = CHANNEL_STATUS_AUTO_DISABLED;
  const otherInfo = channelInfoRecord(channel.other_info);
  otherInfo['status_reason'] = 'Plugin credential login required';
  otherInfo['status_time'] = Math.floor(Date.now() / 1000);
  channel.other_info = marshal(otherInfo, true);
}

export async function checkPluginKeys(
  runtime: PluginRuntime,
  plugin: LoadedPlugin,
  baseUrl: string,
  config: Record<string, unknown>,
  key: string,
  storedKey: string,
  language: string,
  signal?: AbortSignal,
): Promise<void> {
  if (!plugin.exports.includes('checkKey')) return;
  const stored = new Set(storedKey.split('\n').map((line) => line.trim()));
  const lines = key.replace(/^\n+|\n+$/g, '').split('\n');
  for (const [index, original] of lines.entries()) {
    const line = original.trim();
    if (line === '' || stored.has(line) || parsePluginCredential(line) !== null) continue;
    const context = { baseUrl, config };
    let text = '';
    try {
      const result = await runtime.callPath(plugin, ['checkKey'], [context, line], {
        hook: 'checkKey',
        input: context,
        baseUrl,
        allowFetch: false,
        timeoutMs: 60_000,
        signal,
      });
      if (result === null || result === undefined) continue;
      if (typeof result !== 'object' || Array.isArray(result)) throw new PluginRuntimeError('invalid_result', 'invalid checkKey result');
      const object = result as Record<string, unknown>;
      if (Object.keys(object).some((field) => field !== 'error')) throw new PluginRuntimeError('invalid_result', 'invalid checkKey result');
      if (object['error'] === null || object['error'] === undefined) continue;
      const localized = normalizeLocalizedText(object['error'], 'checkKey result error', MAX_CHECK_KEY_MESSAGE_RUNES);
      text = localized[language] ?? localized['en'];
    } catch (error) {
      text = error instanceof PluginRuntimeError && error.kind === 'throw'
        ? truncateRunes(error.message, MAX_CHECK_KEY_MESSAGE_RUNES)
        : 'checkKey failed';
    }
    if (lines.length === 1) throw newMessage('The plugin rejected the key: {{error}}', { error: text });
    throw newMessage('The plugin rejected key line {{line}}: {{error}}', { line: index + 1, error: text });
  }
}

export function channelPluginSetting(channel: Pick<Channel, 'setting'>): Record<string, unknown> {
  try {
    const value = unmarshal(channel.setting ?? '{}');
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

function truncateRunes(value: string, limit: number): string {
  const runes = Array.from(value);
  return runes.length > limit ? runes.slice(0, limit).join('') : value;
}
