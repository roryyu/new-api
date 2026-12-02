import { describe, expect, it } from '@jest/globals';

import { compilePluginConfigSchema } from '../service/plugin-config-schema';
import {
  channelConfigFor,
  channelRelayConfig,
  configAddressPath,
  hasProviderPart,
  relayConfig,
  splitProviderConverter,
} from './provider-relay-config';
import type { LoadedPlugin } from './runtime';

const CHAT_PATH = '/v1/chat/completions';
const GEMINI_TO_CHAT = 'gemini_generate_content_to_openai_chat_completions';

/** A loaded plugin the way `runtime` publishes one: raw meta plus the compiled channel schema. */
function plugin(meta: Record<string, unknown>): LoadedPlugin {
  const loaded: LoadedPlugin = {
    key: 'vendor',
    version: '1.0.0',
    source: 'export const meta = {}',
    sourceHash: '0'.repeat(64),
    meta,
    exports: ['buildSubmitRequest'],
    exportTypes: {},
    code: '',
  };
  if (meta.channelConfig !== undefined) {
    loaded.channelSchema = compilePluginConfigSchema(meta.channelConfig, 'plugin meta channelConfig', 'channel');
  }
  return loaded;
}

function providerPlugin(upstreamPath: string, converter: string, channelConfig?: Record<string, unknown>): LoadedPlugin {
  const meta: Record<string, unknown> = {
    relay: [{ incoming_path: CHAT_PATH, upstream_path: upstreamPath, converter }],
  };
  if (channelConfig !== undefined) meta.channelConfig = channelConfig;
  return plugin(meta);
}

const URL_SCHEMA = {
  type: 'object',
  properties: {
    base: { type: 'string', title: 'Base URL', format: 'url', default: 'https://default.vendor' },
    region: { type: 'string', title: 'Region', default: 'us' },
  },
};

describe('plugin relay routes to advanced custom config', () => {
  it('gives a task-only plugin no provider part', () => {
    const onlyTask = plugin({ models: ['vendor-large'] });
    expect(hasProviderPart(onlyTask)).toBe(false);
    expect(relayConfig(onlyTask)).toBeNull();
    expect(channelRelayConfig(onlyTask, { base: 'https://api.vendor' })).toBeNull();
  });

  it('turns the plugin converter into none plus the hooks flag', () => {
    expect(splitProviderConverter('plugin')).toEqual({ hostConverter: 'none', hooks: true });
    const route = relayConfig(providerPlugin('/v1/chat', 'plugin'));
    expect(route?.routes).toHaveLength(1);
    expect(route?.routes[0]?.converter).toBe('none');
    expect(route?.routes[0]?.isNative()).toBe(true);
    expect(splitProviderConverter(route?.routes[0]?.converter ?? '').hooks).toBe(false);
  });

  it('turns a chained converter into the registered converter and keeps the manifest untouched', () => {
    expect(splitProviderConverter(`${GEMINI_TO_CHAT}+plugin`)).toEqual({ hostConverter: GEMINI_TO_CHAT, hooks: true });
    const source = providerPlugin('/v1/chat', `${GEMINI_TO_CHAT}+plugin`);
    const route = relayConfig(source);
    expect(route?.routes[0]?.converter).toBe(GEMINI_TO_CHAT);
    expect(source.meta['relay']).toEqual([{ incoming_path: CHAT_PATH, upstream_path: '/v1/chat', converter: `${GEMINI_TO_CHAT}+plugin` }]);
    expect(splitProviderConverter('  ').hostConverter).toBe('');
    expect(splitProviderConverter('none').hooks).toBe(false);
  });

  it('resolves a {config.<name>} upstream path through the channel config', () => {
    const withRemainder = channelRelayConfig(
      providerPlugin('{config.base}/v1/chat', GEMINI_TO_CHAT, URL_SCHEMA),
      { base: 'https://api.vendor', region: 'eu' },
    );
    expect(withRemainder?.routes[0]?.upstream_path).toBe('https://api.vendor/v1/chat');

    const bare = channelRelayConfig(providerPlugin('{config.base}', GEMINI_TO_CHAT, URL_SCHEMA), { base: 'https://api.vendor' });
    expect(bare?.routes[0]?.upstream_path).toBe('https://api.vendor');

    const declared = channelRelayConfig(providerPlugin('  {config.base}/v1', GEMINI_TO_CHAT, URL_SCHEMA), {});
    expect(declared?.routes[0]?.upstream_path).toBe('https://default.vendor/v1');
  });

  it('keeps an empty address relative to the channel base URL, using / when there is no remainder', () => {
    const empty = channelRelayConfig(providerPlugin('{config.base}', GEMINI_TO_CHAT, URL_SCHEMA), { base: '' });
    expect(empty?.routes[0]?.upstream_path).toBe('/');

    const emptyWithRemainder = channelRelayConfig(providerPlugin('{config.base}/v1/chat', GEMINI_TO_CHAT), { base: 'https://ignored' });
    expect(emptyWithRemainder?.routes[0]?.upstream_path).toBe('/v1/chat');
    expect(configAddressPath('{config.base}/v1/chat')).toEqual({ name: 'base', rest: '/v1/chat' });
    expect(configAddressPath('{config.base')).toBeNull();
    expect(configAddressPath('/v1/chat')).toBeNull();
  });

  it('applies channel config defaults, drops undeclared keys, and is {} without a schema', () => {
    expect(channelConfigFor(plugin({ channelConfig: URL_SCHEMA }), {
      base: 'https://api.vendor',
      undeclared: 'gone',
    })).toEqual({ base: 'https://api.vendor', region: 'us' });
    expect(channelConfigFor(plugin({}), { base: 'https://api.vendor' })).toEqual({});
    expect(channelConfigFor(plugin({ channelConfig: URL_SCHEMA }), 'not an object')).toEqual({
      base: 'https://default.vendor',
      region: 'us',
    });
  });
});
