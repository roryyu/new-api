/**
 * `pkg/jsplugin/registry.go:144-225` and `pkg/jsplugin/config_schema.go:248-297` —
 * how a task plugin's declared relay routes (`meta.relay`) become the Advanced
 * Custom configuration a type-61 channel serves for ordinary AI relay.
 *
 * A manifest route may name the `plugin` converter, which is not a registered
 * converter: the plugin's own `convertRequest` / `convertResponse` /
 * `convertStreamEvent` hooks do that work around the host conversion. So the
 * derivation splits each route converter in two — the part the Advanced Custom
 * relay code runs (`plugin` becomes `none`, `x+plugin` becomes `x`) and whether
 * the hooks run. Advanced Custom channel settings reject `plugin`, which is why
 * the flag cannot travel inside the config.
 *
 * The second half is the channel's own address: a route whose `upstream_path`
 * starts with `{config.<name>}` starts with that URL property of the channel's
 * plugin config instead, so one plugin serves any vendor deployment.
 */

import {
  AdvancedCustomConfig,
  parseAdvancedCustomRoute,
  type AdvancedCustomRoute,
} from '../relaykit/dto/channel-settings';
import { taskPluginChannelConfig } from '../service/task-plugin-config';
import type { LoadedPlugin } from './runtime';

/** `jsplugin.ProviderConverter` — the relay converter the plugin's hooks implement. */
export const PROVIDER_CONVERTER = 'plugin';

/** `jsplugin.chainedConverterSuffix` — a registered converter chained with the hooks. */
const CHAINED_CONVERTER_SUFFIX = `+${PROVIDER_CONVERTER}`;

/** `jsplugin.configAddressPrefix` — the `{config.<name>}` upstream address template. */
export const CONFIG_ADDRESS_PREFIX = '{config.';

export interface SplitConverter {
  /** The converter the host's Advanced Custom code runs for the route. */
  hostConverter: string;
  /** Whether the plugin's convert hooks run around it. */
  hooks: boolean;
}

/**
 * `jsplugin.SplitProviderConverter`: `plugin` is `none` with the hooks,
 * `<converter>+plugin` that converter with the hooks, any other value itself
 * without them.
 */
export function splitProviderConverter(converter: string): SplitConverter {
  const trimmed = converter.trim();
  if (trimmed === PROVIDER_CONVERTER) return { hostConverter: 'none', hooks: true };
  if (trimmed.endsWith(CHAINED_CONVERTER_SUFFIX)) {
    return { hostConverter: trimmed.slice(0, trimmed.length - CHAINED_CONVERTER_SUFFIX.length), hooks: true };
  }
  return { hostConverter: trimmed, hooks: false };
}

export interface ConfigAddress {
  /** The `meta.channelConfig` property naming the URL. */
  name: string;
  /** The rest of the upstream path, empty or starting with `/`. */
  rest: string;
}

/** `jsplugin.configAddressPath`: split an upstream path of the form `{config.<name>}<rest>`. */
export function configAddressPath(upstreamPath: string): ConfigAddress | null {
  const trimmed = upstreamPath.trim();
  if (!trimmed.startsWith(CONFIG_ADDRESS_PREFIX)) return null;
  const closing = trimmed.indexOf('}', CONFIG_ADDRESS_PREFIX.length);
  if (closing === -1) return null;
  return { name: trimmed.slice(CONFIG_ADDRESS_PREFIX.length, closing), rest: trimmed.slice(closing + 1) };
}

/** `jsplugin.Meta.HasProviderPart`: the plugin declares relay routes. */
export function hasProviderPart(plugin: LoadedPlugin): boolean {
  return declaredRelayRoutes(plugin).length > 0;
}

/** `jsplugin.Meta.Relay`: the declared routes, parsed as Advanced Custom routes. */
export function relayRoutes(plugin: LoadedPlugin): AdvancedCustomRoute[] {
  return declaredRelayRoutes(plugin).map((item) => {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error('plugin relay routes must be objects');
    }
    return parseAdvancedCustomRoute(item);
  });
}

/** `meta.relay` as the manifest holds it; the routes are parsed only when used. */
function declaredRelayRoutes(plugin: LoadedPlugin): unknown[] {
  const raw = plugin.meta['relay'];
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new Error('plugin meta relay must be an array');
  return raw;
}

/**
 * `jsplugin.Meta.RelayConfig`: the routes as the Advanced Custom configuration of
 * one request, with every plugin-converter route replaced by its host converter.
 * `null` when the plugin has no provider part.
 */
export function relayConfig(plugin: LoadedPlugin): AdvancedCustomConfig | null {
  const routes = relayRoutes(plugin);
  if (routes.length === 0) return null;
  for (const route of routes) {
    const { hostConverter, hooks } = splitProviderConverter(route.converter);
    if (hooks) route.converter = hostConverter;
  }
  const config = new AdvancedCustomConfig();
  config.routes = routes;
  return config;
}

/**
 * `jsplugin.LoadedPlugin.ChannelConfigFor`: the channel's stored plugin config as
 * its hooks get it — only the properties `meta.channelConfig` declares, with the
 * defaults of absent ones applied, `{}` without a schema.
 */
export function channelConfigFor(plugin: LoadedPlugin, stored: unknown): Record<string, unknown> {
  return taskPluginChannelConfig(plugin, stored);
}

/** `jsplugin.ChannelConfigURL`: the trimmed url property `name`, empty when it has no value. */
export function channelConfigURL(config: Record<string, unknown>, name: string): string {
  const value = config[name];
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * `jsplugin.Meta.ChannelRelayConfig`: `relayConfig` for a channel, with each
 * `{config.<name>}` upstream path replaced by that address of the channel's
 * plugin config and the remainder kept, so it stays relative to the channel base
 * URL when the address is empty. `stored` is the channel's stored plugin config.
 */
export function channelRelayConfig(plugin: LoadedPlugin, stored: unknown): AdvancedCustomConfig | null {
  const relay = relayConfig(plugin);
  if (relay === null) return null;
  const config = channelConfigFor(plugin, stored);
  for (const [index, route] of relay.routes.entries()) {
    const address = configAddressPath(route.upstream_path);
    if (address === null) continue;
    const url = channelConfigURL(config, address.name);
    const rest = url === '' && address.rest === '' ? '/' : address.rest;
    relay.routes[index].upstream_path = url + rest;
  }
  return relay;
}
