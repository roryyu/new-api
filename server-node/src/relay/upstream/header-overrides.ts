import { unmarshal } from '../../common/json';
import { channelOverrideInvalid } from '../errors';

const HEADER_PASSTHROUGH_SKIP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade', 'cookie', 'host',
  'content-length', 'accept-encoding', 'authorization', 'x-api-key',
  'x-goog-api-key', 'sec-websocket-key', 'sec-websocket-version',
  'sec-websocket-extensions',
]);

export function applyHeaderOverrides(
  headers: Headers,
  channel: { key: string | null; header_override: string | null },
  clientHeaders?: Record<string, string>,
): void {
  if (channel.header_override === null || channel.header_override === '') return;
  let overrides: unknown;
  try {
    overrides = unmarshal(channel.header_override);
  } catch {
    return;
  }
  applyHeaderOverrideValues(headers, overrides, channel.key, clientHeaders);
}

export function applyHeaderOverrideValues(
  headers: Headers,
  overrides: unknown,
  apiKey: string | null,
  clientHeaders?: Record<string, string>,
): void {
  if (typeof overrides !== 'object' || overrides === null || Array.isArray(overrides)) return;

  let passAll = false;
  const patterns: RegExp[] = [];
  for (const rawName of Object.keys(overrides)) {
    const name = rawName.trim().toLowerCase();
    if (name === '*') {
      passAll = true;
      continue;
    }
    const match = /^(?:re|regex):(.*)$/.exec(name);
    if (match === null) continue;
    const pattern = match[1].trim();
    if (pattern === '') {
      throw channelOverrideInvalid('Header passthrough regex pattern is empty', 'channel:header_override_invalid');
    }
    try {
      patterns.push(new RegExp(pattern));
    } catch {
      throw channelOverrideInvalid('Invalid header passthrough regex', 'channel:header_override_invalid');
    }
  }

  if (passAll || patterns.length > 0) {
    for (const [rawName, rawValue] of Object.entries(clientHeaders ?? {})) {
      const name = rawName.trim().toLowerCase();
      const value = rawValue.trim();
      if (name === '' || value === '' || HEADER_PASSTHROUGH_SKIP.has(name)) continue;
      if (!passAll && !patterns.some((pattern) => pattern.test(name))) continue;
      setChannelHeader(headers, name, value);
    }
  }

  for (const [rawName, rawValue] of Object.entries(overrides)) {
    const name = rawName.trim().toLowerCase();
    if (name === '' || name === '*' || /^(?:re|regex):/.test(name)) continue;
    if (typeof rawValue !== 'string') {
      throw channelOverrideInvalid('Channel header override values must be strings', 'channel:header_override_invalid');
    }
    let value = rawValue.trim();
    if (value.startsWith('{client_header:')) {
      const match = /^\{client_header:([^{}]+)\}$/.exec(value);
      if (match === null) {
        throw channelOverrideInvalid('Invalid client_header placeholder', 'channel:header_override_invalid');
      }
      const clientValue = clientHeader(clientHeaders, match[1].trim());
      if (clientValue.trim() === '') continue;
      value = clientValue;
    } else {
      value = value.replaceAll('{api_key}', apiKey ?? '');
    }
    if (value.trim() === '') continue;
    setChannelHeader(headers, name, value);
  }
}

function setChannelHeader(headers: Headers, name: string, value: string): void {
  try {
    headers.set(name, value);
  } catch {
    throw channelOverrideInvalid('Invalid channel header override', 'channel:header_override_invalid');
  }
}

export function clientHeader(headers: Record<string, string> | undefined, name: string): string {
  if (headers === undefined) return '';
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === name.toLowerCase()) return value;
  }
  return '';
}
