/**
 * The seam between the relay transports and a type-61 channel's provider plugin.
 *
 * The original implementation wraps the Advanced Custom adaptor with `relay/channel/providerplugin`; the
 * Node transports are per-protocol services, so the wrap happens here: the route
 * comes from the plugin's declared relay routes, and the request the transport
 * built goes through the plugin's hooks instead of a plain `fetch`. Everything
 * else — protocol conversion, observers, billing — stays the transport's, exactly
 * as, where the plugin's output is handed to the client untouched.
 */

import type { Channel } from '../../../generated/sqlite';
import { CHANNEL_TYPE_TASK_PLUGIN } from '../../common/constants';
import { hasProviderPart } from '../../plugin-runtime/provider-relay-config';
import type { ConvertInput, RequestFileInfo } from '../../plugin-runtime/provider-relay-hooks';
import type { LoadedPlugin } from '../../plugin-runtime/runtime';
import { MAX_BILLABLE_TOOL_CALL_COUNT } from '../../service/billing-session';
import type { AdvancedCustomRoute } from '../../relaykit/dto/channel-settings';
import type { ProviderPluginManagementService } from '../../service/provider-plugin-management';
import { invalidRequest } from '../errors';
import type { AdvancedCustomChannel } from './advanced-custom-route';
import { resolveAdvancedCustomRoute } from './advanced-custom-route';
import type { FileSource } from './provider-plugin-relay';

/** The channel fields the plugin binding and its relay session read. */
export type ProviderPluginChannel = AdvancedCustomChannel & Partial<Pick<Channel, 'id' | 'channel_info'>>;

export interface ProviderPluginRoute {
  route: AdvancedCustomRoute;
  plugin: LoadedPlugin;
}

/**
 * `providerplugin.Adaptor.bind` plus the route match: the Advanced Custom route a
 * provider plugin serves for this path and model. `null` for any other channel
 * type, so the caller keeps its own resolution.
 */
export function providerPluginRelayRoute(
  management: ProviderPluginManagementService | undefined,
  channel: ProviderPluginChannel,
  requestPath: string,
  originModel: string,
): ProviderPluginRoute | null {
  if (management === undefined || (channel.type ?? 0) !== CHANNEL_TYPE_TASK_PLUGIN) return null;
  const row = channel as unknown as Channel;
  const plugin = management.binding(row);
  const config = management.relayRouteConfig(row, plugin);
  if (config === null || !hasProviderPart(plugin)) {
    throw invalidRequest(`plugin ${plugin.key} declares no relay routes`);
  }
  return { route: resolveAdvancedCustomRoute(row, requestPath, originModel, config), plugin };
}

/** The request a plugin converts: what the transport was about to send. */
export interface ProviderPluginSendInput {
  url: string;
  method: string;
  headers: Headers | Record<string, string>;
  body?: Buffer | string;
  form?: ConvertInput['form'];
  files?: Record<string, FileSource>;
  model: string;
  path: string;
  stream: boolean;
  authHeaderName?: string;
  keyIndex?: number;
  keyLine?: string;
  signal?: AbortSignal;
  onTools?: (tools: Record<string, number>) => void;
}

/**
 * Send the request through the plugin's hooks and return the reply the client
 * gets. `null` when the channel is not a provider-plugin relay channel, which is
 * when the caller sends it itself.
 */
export async function sendProviderPluginRelay(
  management: ProviderPluginManagementService | undefined,
  channel: ProviderPluginChannel,
  pluginRoute: ProviderPluginRoute | null,
  input: ProviderPluginSendInput,
): Promise<Response | null> {
  if (management === undefined || pluginRoute === null || (channel.type ?? 0) !== CHANNEL_TYPE_TASK_PLUGIN) return null;
  const headers = input.headers instanceof Headers ? Object.fromEntries(input.headers.entries()) : input.headers;
  return management.relay(channel as unknown as Channel, {
    plugin: pluginRoute.plugin,
    url: input.url,
    method: input.method,
    headers,
    ...(input.body === undefined ? {} : { body: typeof input.body === 'string' ? Buffer.from(input.body) : input.body }),
    ...(input.form === undefined ? {} : { form: input.form }),
    ...(input.files === undefined ? {} : { files: input.files }),
    model: input.model,
    path: input.path,
    stream: input.stream,
    ...(input.authHeaderName === undefined ? {} : { authHeaderName: input.authHeaderName }),
    ...(input.keyIndex === undefined ? {} : { keyIndex: input.keyIndex }),
    ...(input.keyLine === undefined ? {} : { keyLine: input.keyLine }),
    ...(input.signal === undefined ? {} : { signal: input.signal }),
    ...(input.onTools === undefined ? {} : { onTools: input.onTools }),
  });
}

/** `providerplugin.Adaptor.addTools`: add the tool calls one hook result counted. */
export function addPluginTools(target: Map<string, number>, tools: Record<string, number>): void {
  for (const [name, count] of Object.entries(tools)) {
    target.set(name, Math.min((target.get(name) ?? 0) + count, MAX_BILLABLE_TOOL_CALL_COUNT));
  }
}

/**
 * `providerplugin.Adaptor.DoResponse`: the counts a plugin made replace what the
 * response handler counted for the same tool.
 */
export function pluginToolCounts(
  tools: ReadonlyMap<string, number>,
  base: () => ReadonlyMap<string, number> | null | undefined,
): Map<string, number> {
  const merged = new Map(base() ?? undefined);
  for (const [name, count] of tools) merged.set(name, Math.min(count, MAX_BILLABLE_TOOL_CALL_COUNT));
  return merged;
}

export interface PluginRequestForm {
  form: NonNullable<ConvertInput['form']>;
  files: Record<string, FileSource>;
}

/**
 * `providerplugin.requestForm`: a client multipart request as `convertRequest`
 * sees it, with the upstream model in its `model` field and each file by
 * reference — the first file of a field is the field name, a later one
 * `field#index`.
 */
export function pluginRequestForm(form: FormData, model: string): PluginRequestForm {
  const values = new Map<string, string[]>();
  const uploads: { field: string; file: File }[] = [];
  for (const [name, value] of form.entries()) {
    if (typeof value === 'string') {
      const list = values.get(name);
      if (list === undefined) values.set(name, [value]);
      else list.push(value);
      continue;
    }
    uploads.push({ field: name, file: value });
  }
  if (values.has('model')) values.set('model', [model]);
  uploads.sort((a, b) => a.field.localeCompare(b.field));
  const files: Record<string, FileSource> = {};
  const fileInfos: RequestFileInfo[] = [];
  const used = new Map<string, number>();
  for (const { field, file } of uploads) {
    const index = used.get(field) ?? 0;
    used.set(field, index + 1);
    const ref = index === 0 ? field : `${field}#${index}`;
    const contentType = file.type !== '' ? file.type : 'application/octet-stream';
    files[ref] = { filename: file.name, contentType, read: async () => Buffer.from(await file.arrayBuffer()) };
    fileInfos.push({ field, filename: file.name, contentType, size: file.size });
  }
  return { form: { fields: Object.fromEntries(values), files: fileInfos }, files };
}
