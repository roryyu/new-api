import { unmarshal } from '../common/json';
import { CHANNEL_TYPE_TASK_PLUGIN } from '../common/constants';
import { normalizeBaseUrl, pluginRecord } from '../plugin-runtime/contract';
import type { LoadedPlugin, PluginRuntime } from '../plugin-runtime/runtime';

export class TaskPluginConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TaskPluginConfigError';
  }
}

export function validateTaskPluginChannelConfig(plugin: LoadedPlugin, stored: unknown): Record<string, unknown> {
  if (plugin.channelSchema === undefined) return {};
  return plugin.channelSchema.validateChannelStored(stored);
}

export function taskPluginChannelConfig(plugin: LoadedPlugin, stored: unknown): Record<string, unknown> {
  if (plugin.channelSchema === undefined) return {};
  return plugin.channelSchema.channelFor(stored);
}

export function taskPluginBaseUrl(channel: { base_url: string | null }, plugin: LoadedPlugin): string {
  const value = (channel.base_url ?? '').trim() || String(plugin.meta['baseUrl'] ?? '').trim();
  if (value === '') throw new TaskPluginConfigError('channel base URL is required');
  try {
    return normalizeBaseUrl(value);
  } catch {
    throw new TaskPluginConfigError('channel base URL must be an absolute HTTP(S) URL without credentials, query or fragment');
  }
}

export function canonicalPluginHost(value: URL): string {
  const host = value.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const port = value.port;
  if (port === '' || port === '80' && value.protocol === 'http:' || port === '443' && value.protocol === 'https:') return host;
  return host.includes(':') ? `[${host}]:${port}` : `${host}:${port}`;
}

export function taskPluginBinding(channel: { type: number; setting: string | null }, runtime: PluginRuntime): LoadedPlugin {
  if (channel.type !== CHANNEL_TYPE_TASK_PLUGIN) throw new TaskPluginConfigError('channel is not a task plugin channel');
  let settings: unknown;
  try { settings = unmarshal(channel.setting ?? '{}'); } catch { throw new TaskPluginConfigError('channel plugin settings are invalid'); }
  const key = pluginRecord(settings)['task_plugin_key'];
  if (typeof key !== 'string' || key.trim() === '') throw new TaskPluginConfigError('channel is not bound to a task plugin');
  const plugin = runtime.get(key.trim());
  if (plugin === null) throw new TaskPluginConfigError('the bound task plugin is not loaded');
  return plugin;
}
