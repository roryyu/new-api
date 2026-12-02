import { globalConfig, type ConfigSchema } from '../config/config-manager';

export interface ChannelAffinityKeySource {
  type: string;
  key?: string;
  path?: string;
}

export interface ChannelAffinityRule {
  name: string;
  modelRegex: string[];
  pathRegex: string[];
  userAgentInclude?: string[];
  keySources: ChannelAffinityKeySource[];
  valueRegex: string;
  ttlSeconds: number;
  paramOverrideTemplate?: Record<string, unknown>;
  skipRetryOnFailure: boolean;
  sessionMode?: string;
  includeUsingGroup: boolean;
  includeModelName: boolean;
  includeRuleName: boolean;
}

export interface ChannelAffinitySetting {
  enabled: boolean;
  sessionMode: string;
  switchOnSuccess: boolean;
  keepOnChannelDisabled: boolean;
  maxEntries: number;
  defaultTTLSeconds: number;
  rules: ChannelAffinityRule[];
}

function passHeaderTemplate(headers: string[]): Record<string, unknown> {
  return {
    operations: [{ mode: 'pass_headers', value: headers, keep_origin: true }],
  };
}

export const channelAffinitySetting: ChannelAffinitySetting = {
  enabled: true,
  sessionMode: '',
  switchOnSuccess: true,
  keepOnChannelDisabled: false,
  maxEntries: 100_000,
  defaultTTLSeconds: 3600,
  rules: [
    {
      name: 'codex cli trace',
      modelRegex: ['^gpt-.*$'],
      pathRegex: ['/v1/responses'],
      keySources: [{ type: 'gjson', path: 'prompt_cache_key' }],
      valueRegex: '',
      ttlSeconds: 0,
      paramOverrideTemplate: passHeaderTemplate([
        'Originator', 'Session_id', 'Thread_id', 'Session-Id', 'Thread-Id',
        'X-Client-Request-Id', 'User-Agent', 'X-Codex-Beta-Features',
        'X-Codex-Turn-State', 'X-Codex-Turn-Metadata', 'X-Codex-Window-Id',
        'X-Codex-Parent-Thread-Id', 'X-OpenAI-Subagent', 'X-OpenAI-Memgen-Request',
        'X-ResponsesAPI-Include-Timing-Metrics', 'X-OpenAI-Internal-Codex-Responses-Lite',
      ]),
      skipRetryOnFailure: true,
      includeUsingGroup: true,
      includeModelName: false,
      includeRuleName: true,
    },
    {
      name: 'claude cli trace',
      modelRegex: ['^claude-.*$'],
      pathRegex: ['/v1/messages'],
      keySources: [{ type: 'gjson', path: 'metadata.user_id' }],
      valueRegex: '',
      ttlSeconds: 0,
      paramOverrideTemplate: passHeaderTemplate([
        'X-Stainless-Arch', 'X-Stainless-Lang', 'X-Stainless-Os',
        'X-Stainless-Package-Version', 'X-Stainless-Retry-Count', 'X-Stainless-Runtime',
        'X-Stainless-Runtime-Version', 'X-Stainless-Timeout', 'User-Agent', 'X-App',
        'Anthropic-Beta', 'Anthropic-Dangerous-Direct-Browser-Access', 'Anthropic-Version',
      ]),
      skipRetryOnFailure: true,
      includeUsingGroup: true,
      includeModelName: false,
      includeRuleName: true,
    },
  ],
};

const schema = {
  enabled: { key: 'enabled', kind: 'bool' },
  sessionMode: { key: 'session_mode', kind: 'string' },
  switchOnSuccess: { key: 'switch_on_success', kind: 'bool' },
  keepOnChannelDisabled: { key: 'keep_on_channel_disabled', kind: 'bool' },
  maxEntries: { key: 'max_entries', kind: 'int' },
  defaultTTLSeconds: { key: 'default_ttl_seconds', kind: 'int' },
  rules: { key: 'rules', kind: 'array' },
} as const satisfies ConfigSchema<ChannelAffinitySetting>;

globalConfig.register('channel_affinity_setting', channelAffinitySetting, schema);

export function getChannelAffinitySetting(): ChannelAffinitySetting {
  return channelAffinitySetting;
}
