import type { Channel } from '../../../generated/sqlite';
import { unmarshal } from '../../common/json';
import {
  ADVANCED_CUSTOM_AUTH_TYPE_HEADER,
  ADVANCED_CUSTOM_AUTH_TYPE_NONE,
  ADVANCED_CUSTOM_AUTH_TYPE_QUERY,
  parseChannelOtherSettings,
  type AdvancedCustomConfig,
  type AdvancedCustomRoute,
} from '../../relaykit/dto/channel-settings';
import { invalidRequest } from '../errors';

export type AdvancedCustomChannel = Pick<Channel, 'base_url' | 'key'> &
  Partial<Pick<Channel, 'type' | 'setting' | 'settings' | 'other' | 'created_time'>>;

export function resolveAdvancedCustomRoute(
  channel: AdvancedCustomChannel,
  requestPath: string,
  originModel: string,
  configOverride?: AdvancedCustomConfig | null,
): AdvancedCustomRoute {
  let config: AdvancedCustomConfig;
  if (configOverride !== undefined && configOverride !== null) {
    // A provider plugin route: the config comes from the plugin's relay routes, not the channel.
    config = configOverride;
  } else {
    let settings: ReturnType<typeof parseChannelOtherSettings>;
    try {
      settings = parseChannelOtherSettings(unmarshal(channel.settings ?? '{}'));
    } catch {
      throw invalidRequest('Invalid advanced custom settings');
    }
    if (settings.advanced_custom === undefined) throw invalidRequest('advanced_custom is required');
    config = settings.advanced_custom;
  }
  try {
    config.validate();
  } catch (error) {
    throw invalidRequest(error instanceof Error ? error.message : 'Invalid advanced custom settings');
  }
  const route = config.matchPathForModel(requestPath, originModel);
  if (route === null) {
    throw invalidRequest(`advanced custom channel does not support request path ${requestPath} for model ${originModel}`);
  }
  return route;
}

export function applyAdvancedCustomRouteAuth(
  channel: Pick<Channel, 'key'>,
  route: AdvancedCustomRoute,
  url: string,
  headers: Headers,
): { url: string; secrets: string[] } {
  const auth = route.auth;
  if (auth === undefined) return { url, secrets: [] };
  const authType = auth.type.trim();
  const authValue = auth.value.replaceAll('{api_key}', channel.key ?? '');
  headers.delete('Authorization');
  if (authType === ADVANCED_CUSTOM_AUTH_TYPE_QUERY) {
    const target = new URL(url);
    target.searchParams.set(auth.name.trim(), authValue);
    return { url: target.toString(), secrets: [authValue] };
  }
  if (authType === ADVANCED_CUSTOM_AUTH_TYPE_HEADER) {
    try {
      headers.set(auth.name.trim(), authValue);
    } catch {
      throw invalidRequest('Invalid advanced custom auth header');
    }
    return { url, secrets: [authValue] };
  }
  if (authType !== ADVANCED_CUSTOM_AUTH_TYPE_NONE) {
    throw invalidRequest(`invalid advanced custom auth type: ${auth.type}`);
  }
  return { url, secrets: [] };
}

export function resolveRawTarget(baseUrl: string | null, target: string): string {
  const trimmedTarget = target.trim();
  if (trimmedTarget.startsWith('//')) throw invalidRequest('Invalid upstream path');
  if (!trimmedTarget.startsWith('/')) return rawBaseUrl(trimmedTarget).toString();
  const base = rawBaseUrl(baseUrl);
  const path = new URL(trimmedTarget, base.origin);
  base.pathname = `${base.pathname.replace(/\/+$/, '')}/${path.pathname.replace(/^\/+/, '')}`;
  base.search = path.search;
  base.hash = path.hash;
  return base.toString();
}

export function rawBaseUrl(value: string | null): URL {
  if (value === null || value.trim() === '') throw invalidRequest('Invalid upstream base URL');
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw invalidRequest('Invalid upstream base URL');
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username !== '' || url.password !== '') {
    throw invalidRequest('Invalid upstream base URL');
  }
  return url;
}
