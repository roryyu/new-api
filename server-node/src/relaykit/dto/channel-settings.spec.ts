/**
 * Every case transcribed with the original implementation's
 * exact expected values and error sentences.
 *
 * Two of the original implementation's cases cannot be asserted verbatim here:
 *
 * - `TestAdvancedCustomRouteModelRegexRulesAreCachedCompiled` inspects
 *   `advancedCustomModelRegexCache`, a package-level `sync.Map`. The cache is an
 *   implementation detail of this port, so the test pins what the cache exists
 *   for: a pattern keeps matching on later calls, and an invalid one never
 *   matches instead of throwing.
 * - `TestChannelOtherSettingsValidateToolLossPolicy` first calls the method on a
 *   nil `*ChannelOtherSettings`. A nil receiver has no analogue in TypeScript, so
 *   that line is covered by the unset-policy case.
 *
 * The engine difference these cases expose is documented on `validateRouteModelRule`:
 * The original implementation compiles model rules with RE2 through moego/regexp, which accepts an inline
 * flag group anywhere in the pattern, while V8 only accepts one at the top level
 * and throws otherwise. So the `re:(?i)^OAI-` rule that
 * `TestAdvancedCustomMatchPathForModelRegexRules` saves successfully is rejected
 * here as an invalid regex, and the matching half of that test runs with the
 * case-sensitive form both engines compile.
 */

import {
  ADVANCED_CUSTOM_BALANCE_PATH,
  ADVANCED_CUSTOM_CONVERTER_SGLANG_RERANK,
  ADVANCED_CUSTOM_MODEL_LIST_PATH,
  AdvancedCustomConfig,
  AdvancedCustomRoute,
  ChannelOtherSettings,
  ChannelSettings,
  HTTP_PROTOCOL_HTTP1,
  MAX_HTTP2_CONNECTION_SHARDS,
  marshalAdvancedCustomRoute,
  marshalChannelOtherSettings,
  marshalChannelSettings,
  parseChannelOtherSettings,
  parseChannelSettings,
} from './channel-settings';
import { EndpointType } from '../types/endpoint-type';

const NONE = 'none';
const CLAUDE_TO_CHAT = 'anthropic_messages_to_openai_chat_completions';
const CHAT_TO_CLAUDE = 'openai_chat_completions_to_anthropic_messages';
const CHAT_TO_RESPONSES = 'openai_chat_completions_to_openai_responses';
const RESPONSES_TO_CHAT = 'openai_responses_to_openai_chat_completions';
const RESPONSES_TO_GEMINI = 'openai_responses_to_gemini_generate_content';
const GEMINI_TO_CHAT = 'gemini_generate_content_to_openai_chat_completions';
const CHAT_TO_GEMINI = 'openai_chat_completions_to_gemini_generate_content';

const GEMINI_PATH = '/v1beta/models/{model}:generateContent';

function route(incomingPath: string, upstreamPath: string, converter?: string, models?: string[]): AdvancedCustomRoute {
  const entry = new AdvancedCustomRoute();
  entry.incoming_path = incomingPath;
  entry.upstream_path = upstreamPath;
  if (converter !== undefined) entry.converter = converter;
  if (models !== undefined) entry.models = models;
  return entry;
}

function configOf(...routes: AdvancedCustomRoute[]): AdvancedCustomConfig {
  const config = new AdvancedCustomConfig();
  config.routes = routes;
  return config;
}

/** `require.NoError(t, config.Validate())`. */
function validateOk(config: AdvancedCustomConfig): void {
  config.validate();
}

/** `require.Error` plus `assert.Contains(err.Error(), want)`. */
function validateFails(config: AdvancedCustomConfig, want: string): void {
  expect(() => config.validate()).toThrow(want);
}

describe('TestAdvancedCustomValidateResponsesToChatConverterPath', () => {
  it('accepts the responses-to-chat and responses-to-gemini routes', () => {
    validateOk(configOf(route('/v1/responses', '/v1/chat/completions', RESPONSES_TO_CHAT)));
    validateOk(configOf(route('/v1/responses', GEMINI_PATH, RESPONSES_TO_GEMINI)));
  });

  it.each([
    ['chat completions', '/v1/chat/completions'],
    ['responses compact', '/v1/responses/compact'],
  ])('rejects a responses-to-chat converter on %s', (_name, incomingPath) => {
    validateFails(
      configOf(route(incomingPath, '/v1/chat/completions', RESPONSES_TO_CHAT)),
      'converter does not match incoming_path',
    );
  });
});

describe('TestAdvancedCustomValidateModelListRouteConstraints', () => {
  it('accepts an explicit discovery route with a full URL upstream', () => {
    validateOk(configOf(route(ADVANCED_CUSTOM_MODEL_LIST_PATH, 'https://upstream.example/custom/models', NONE)));
  });

  it('rejects model matching rules on the discovery route', () => {
    validateFails(
      configOf(route(ADVANCED_CUSTOM_MODEL_LIST_PATH, '/v1/models', undefined, ['gpt-4o'])),
      'models must be empty',
    );
  });

  it('rejects a converter other than none on the discovery route', () => {
    validateFails(
      configOf(route(ADVANCED_CUSTOM_MODEL_LIST_PATH, '/v1/models', CHAT_TO_RESPONSES)),
      'converter must be none',
    );
  });

  it('rejects the model placeholder in the discovery upstream path', () => {
    validateFails(
      configOf(route(ADVANCED_CUSTOM_MODEL_LIST_PATH, '/v1/models/{model}')),
      'upstream_path must not contain {model}',
    );
  });

  it('rejects a second discovery route', () => {
    validateFails(
      configOf(
        route(ADVANCED_CUSTOM_MODEL_LIST_PATH, '/v1/models'),
        route(ADVANCED_CUSTOM_MODEL_LIST_PATH, '/provider/models'),
      ),
      'duplicates the /v1/models route at advanced_routes[0]',
    );
  });
});

describe('TestAdvancedCustomModelListRouteRequiresExactIncomingPath', () => {
  it('returns only the route configured as /v1/models', () => {
    const config = configOf(
      route('/v1/{model}', '/generic/{model}'),
      route(ADVANCED_CUSTOM_MODEL_LIST_PATH, '/provider/models'),
    );
    validateOk(config);
    expect(config.modelListRoute()?.upstream_path).toBe('/provider/models');
  });
});

describe('TestAdvancedCustomValidateBalanceRouteConstraints', () => {
  it('accepts an explicit balance route and returns it', () => {
    const valid = configOf(route(ADVANCED_CUSTOM_BALANCE_PATH, '/provider/balance', NONE));
    validateOk(valid);
    expect(valid.balanceRoute()?.upstream_path).toBe('/provider/balance');
  });

  it('rejects model matching rules on the balance route', () => {
    validateFails(
      configOf(route(ADVANCED_CUSTOM_BALANCE_PATH, '/provider/balance', undefined, ['gpt-4o'])),
      'models must be empty',
    );
  });

  it('rejects a converter other than none on the balance route', () => {
    validateFails(
      configOf(route(ADVANCED_CUSTOM_BALANCE_PATH, '/provider/balance', CHAT_TO_RESPONSES)),
      'converter must be none',
    );
  });

  it('rejects the model placeholder in the balance upstream path', () => {
    validateFails(
      configOf(route(ADVANCED_CUSTOM_BALANCE_PATH, '/provider/{model}/balance')),
      'upstream_path must not contain {model}',
    );
  });

  it('rejects a second balance route', () => {
    validateFails(
      configOf(
        route(ADVANCED_CUSTOM_BALANCE_PATH, '/provider/balance'),
        route(ADVANCED_CUSTOM_BALANCE_PATH, '/provider/credits'),
      ),
      'duplicates the /v1/dashboard/billing/credit_grants route at advanced_routes[0]',
    );
  });
});

describe('TestAdvancedCustomValidateDuplicateIncomingPath*', () => {
  it('accepts disjoint model lists under one incoming path', () => {
    validateOk(
      configOf(
        route('/v1/responses', '/v1/chat/completions', RESPONSES_TO_CHAT, ['gpt-4o']),
        route('/v1/responses', GEMINI_PATH, RESPONSES_TO_GEMINI, ['gemini-2.5-flash']),
      ),
    );
  });

  it('rejects overlapping models', () => {
    validateFails(
      configOf(
        route('/v1/responses', '/v1/chat/completions', RESPONSES_TO_CHAT, ['shared-model']),
        route('/v1/responses', GEMINI_PATH, RESPONSES_TO_GEMINI, ['shared-model']),
      ),
      'models overlaps with advanced_routes[0] for incoming_path /v1/responses: shared-model',
    );
  });

  it('rejects a second catch-all route', () => {
    validateFails(
      configOf(
        route('/v1/responses', '/v1/chat/completions', RESPONSES_TO_CHAT),
        route('/v1/responses', GEMINI_PATH, RESPONSES_TO_GEMINI),
      ),
      'catch-all already exists for incoming_path: /v1/responses',
    );
  });

  it('requires the catch-all route last', () => {
    validateFails(
      configOf(
        route('/v1/responses', '/v1/chat/completions', RESPONSES_TO_CHAT),
        route('/v1/responses', GEMINI_PATH, RESPONSES_TO_GEMINI, ['gemini-2.5-flash']),
      ),
      'catch-all route must be last for incoming_path: /v1/responses',
    );
  });

  it.each([
    ['empty regex', ['re:'], 'regex is empty'],
    ['invalid regex', ['re:['], 'regex is invalid'],
  ])('rejects an invalid model rule: %s', (_name, models, want) => {
    validateFails(
      configOf(route('/v1/responses', GEMINI_PATH, RESPONSES_TO_GEMINI, models)),
      `${want} for incoming_path /v1/responses: ${models[0]}`,
    );
  });

  it('rejects the same regex rule twice', () => {
    validateFails(
      configOf(
        route('/v1/responses', GEMINI_PATH, RESPONSES_TO_GEMINI, ['re:^gemini-']),
        route('/v1/responses', '/v1/chat/completions', RESPONSES_TO_CHAT, ['re:^gemini-']),
      ),
      'models overlaps with advanced_routes[0] for incoming_path /v1/responses: re:^gemini-',
    );
  });
});

describe('TestAdvancedCustomMatchPathForModel', () => {
  it('takes the exact-rule route, else the catch-all', () => {
    const config = configOf(
      route('/v1/responses', GEMINI_PATH, RESPONSES_TO_GEMINI, ['gemini-2.5-flash']),
      route('/v1/responses', '/v1/chat/completions', RESPONSES_TO_CHAT, ['gpt-4o']),
      route('/v1/responses', '/v1/responses', NONE),
    );
    validateOk(config);

    expect(config.matchPathForModel('/v1/responses', 'gemini-2.5-flash')?.converter).toBe(RESPONSES_TO_GEMINI);
    expect(config.matchPathForModel('/v1/responses', 'gpt-4o')?.converter).toBe(RESPONSES_TO_CHAT);
    expect(config.matchPathForModel('/v1/responses', 'unknown-model')?.converter).toBe(NONE);
  });

  it('does not match an exact rule against a prefix', () => {
    const config = configOf(
      route('/v1/responses', GEMINI_PATH, RESPONSES_TO_GEMINI, ['gemini']),
      route('/v1/responses', '/v1/responses', NONE),
    );
    validateOk(config);
    expect(config.matchPathForModel('/v1/responses', 'gemini-2.5-flash')?.converter).toBe(NONE);
  });

  it('takes the first route whose regex rule admits the model', () => {
    const config = configOf(
      route('/v1/responses', GEMINI_PATH, RESPONSES_TO_GEMINI, ['re:^gemini-']),
      route('/v1/responses', '/v1/chat/completions', RESPONSES_TO_CHAT, ['gemini-2.5-flash']),
    );
    validateOk(config);
    expect(config.matchPathForModel('/v1/responses', 'gemini-2.5-flash')?.converter).toBe(RESPONSES_TO_GEMINI);
  });

  // The original implementation compiles `(?i)^OAI-` with RE2, where an inline flag group is valid anywhere
  // in the pattern, and sends `oai-test` to the chat route. V8 only accepts one at
  // the top level, so this port rejects the rule at save time instead.
  it('rejects the inline-flag regex rule that RE2 accepts', () => {
    validateFails(
      configOf(
        route('/v1/responses', GEMINI_PATH, RESPONSES_TO_GEMINI, ['re:^gemini-']),
        route('/v1/responses', '/v1/chat/completions', RESPONSES_TO_CHAT, ['re:(?i)^OAI-']),
        route('/v1/responses', '/v1/responses', NONE),
      ),
      'models regex is invalid for incoming_path /v1/responses: re:(?i)^OAI-',
    );
  });

  it('applies the regex rules RE2 and V8 agree on', () => {
    const config = configOf(
      route('/v1/responses', GEMINI_PATH, RESPONSES_TO_GEMINI, ['re:^gemini-']),
      route('/v1/responses', '/v1/chat/completions', RESPONSES_TO_CHAT, ['re:^oai-']),
      route('/v1/responses', '/v1/responses', NONE),
    );
    validateOk(config);

    expect(config.matchPathForModel('/v1/responses', 'gemini-2.5-flash')?.converter).toBe(RESPONSES_TO_GEMINI);
    expect(config.matchPathForModel('/v1/responses', 'oai-test')?.converter).toBe(RESPONSES_TO_CHAT);
    expect(config.matchPathForModel('/v1/responses', 'OAI-test')?.converter).toBe(NONE);
    expect(config.matchPathForModel('/v1/responses', 'gpt-4o')?.converter).toBe(NONE);
  });
});

describe('TestAdvancedCustomRouteModelRegexRulesAreCachedCompiled', () => {
  const probe = route('/v1/responses', GEMINI_PATH, undefined, ['re:^cache-probe-']);

  it('keeps a compiled rule matching across calls', () => {
    expect(probe.acceptsModel('cache-probe-model')).toBe(true);
    expect(probe.acceptsModel('cache-probe-other')).toBe(true);
    expect(probe.acceptsModel('other-model')).toBe(false);
  });

  it('never matches an invalid rule, which the original implementation caches as nil', () => {
    expect(route('/v1/responses', GEMINI_PATH, undefined, ['re:(']).acceptsModel('anything')).toBe(false);
    expect(probe.acceptsModel('cache-probe-second')).toBe(true);
  });
});

describe('TestAdvancedCustomSupportedEndpointTypesForModel', () => {
  it('lists reachable endpoint types in route order, de-duplicated', () => {
    const config = configOf(
      route('/v1/responses', GEMINI_PATH, RESPONSES_TO_GEMINI, ['re:^gemini-']),
      route(GEMINI_PATH, GEMINI_PATH, undefined, ['re:^gemini-']),
      route('/v1beta/models/{model}:streamGenerateContent', '/v1beta/models/{model}:streamGenerateContent', undefined, [
        're:^gemini-',
      ]),
      route('/v1/chat/completions', '/v1/chat/completions', undefined, ['gpt-4o']),
      route('/v1/messages', '/v1/messages'),
      route('/custom/endpoint', '/custom/endpoint'),
    );
    validateOk(config);

    expect(config.supportedEndpointTypesForModel('gemini-2.5-flash')).toEqual([
      EndpointType.OpenAiResponse,
      EndpointType.Gemini,
      EndpointType.Anthropic,
    ]);
    expect(config.supportedEndpointTypesForModel('gpt-4o')).toEqual([EndpointType.OpenAi, EndpointType.Anthropic]);
    expect(config.supportedEndpointTypesForModel('other-model')).toEqual([EndpointType.Anthropic]);
  });
});

describe('TestAdvancedCustomValidateAlphaSearchConverterPath', () => {
  it('accepts the native alpha search route and reports its endpoint type', () => {
    const valid = configOf(route('/v1/alpha/search', '/v1/alpha/search', NONE));
    validateOk(valid);
    expect(valid.supportedEndpointTypesForModel('gpt-5.1')).toEqual([EndpointType.OpenAiAlphaSearch]);
  });

  it.each([CLAUDE_TO_CHAT, CHAT_TO_CLAUDE, CHAT_TO_RESPONSES, RESPONSES_TO_CHAT, RESPONSES_TO_GEMINI, GEMINI_TO_CHAT, CHAT_TO_GEMINI])(
    'rejects a converted alpha search route: %s',
    (converter) => {
      validateFails(
        configOf(route('/v1/alpha/search', '/v1/alpha/search', converter)),
        `converter does not match incoming_path: ${converter}`,
      );
    },
  );
});

describe('TestAdvancedCustomValidateRoutePassThroughBody', () => {
  const chatPassthrough = route('/v1/chat/completions', '/v1/chat/completions');
  chatPassthrough.pass_through_body_enabled = true;
  const rerankPassthrough = route('/v1/rerank', '/v1/rerank', ADVANCED_CUSTOM_CONVERTER_SGLANG_RERANK);
  rerankPassthrough.pass_through_body_enabled = true;
  const convertedRoute = route('/v1/messages', '/v1/chat/completions', CLAUDE_TO_CHAT);

  it('allows pass-through on native and rerank converters only', () => {
    const valid = configOf(chatPassthrough, rerankPassthrough, convertedRoute);
    validateOk(valid);

    expect(valid.matchPathForModel('/v1/chat/completions', 'gpt-4o')?.pass_through_body_enabled).toBe(true);
    expect(valid.matchPathForModel('/v1/messages', 'gpt-4o')?.pass_through_body_enabled).toBeFalsy();
  });

  it('omits the unset pass-through flag when marshaling a route', () => {
    expect(JSON.stringify(marshalAdvancedCustomRoute(convertedRoute))).not.toContain('pass_through_body_enabled');
  });

  it('rejects pass-through on a converting route', () => {
    const entry = route('/v1/messages', '/v1/chat/completions', CLAUDE_TO_CHAT);
    entry.pass_through_body_enabled = true;
    validateFails(configOf(entry), 'pass_through_body_enabled requires converter none');
  });

  it('rejects pass-through on the model list route', () => {
    const entry = route(ADVANCED_CUSTOM_MODEL_LIST_PATH, '/v1/models');
    entry.pass_through_body_enabled = true;
    validateFails(configOf(entry), 'pass_through_body_enabled must be false for /v1/models');
  });

  it('rejects pass-through on the balance route', () => {
    const entry = route(ADVANCED_CUSTOM_BALANCE_PATH, '/provider/balance');
    entry.pass_through_body_enabled = true;
    validateFails(
      configOf(entry),
      'pass_through_body_enabled must be false for /v1/dashboard/billing/credit_grants',
    );
  });
});

describe('TestChannelSettingsHTTPTransportJSONRoundTrip', () => {
  it('reads legacy settings and writes them back without the transport keys', () => {
    const legacy = '{"proxy":"http://127.0.0.1:8080","force_format":true}';
    const settings = parseChannelSettings(JSON.parse(legacy));
    expect(settings.proxy).toBe('http://127.0.0.1:8080');
    expect(settings.force_format).toBe(true);
    expect(settings.http_protocol).toBe('');
    expect(settings.http2_connection_shards ?? 0).toBe(0);

    const encoded = JSON.stringify(marshalChannelSettings(settings));
    expect(encoded).not.toContain('http_protocol');
    expect(encoded).not.toContain('http2_connection_shards');
    expect(encoded).not.toContain('tls_insecure_skip_verify');
  });

  it('writes the explicit transport fields and reads them back', () => {
    const explicit = new ChannelSettings();
    explicit.proxy = 'socks5://127.0.0.1:1080';
    explicit.http_protocol = HTTP_PROTOCOL_HTTP1;
    explicit.http2_connection_shards = 1;
    explicit.tls_insecure_skip_verify = true;

    const encoded = JSON.stringify(marshalChannelSettings(explicit));
    expect(encoded).toContain('"http_protocol":"http1"');
    expect(encoded).toContain('"tls_insecure_skip_verify":true');

    const decoded = parseChannelSettings(JSON.parse(encoded));
    expect(decoded.http_protocol).toBe(explicit.http_protocol);
    expect(decoded.http2_connection_shards).toBe(1);
    expect(decoded.tls_insecure_skip_verify).toBe(true);
  });

  it('writes a shard count without the protocol', () => {
    const sharded = new ChannelSettings();
    sharded.http2_connection_shards = 4;
    const encoded = JSON.stringify(marshalChannelSettings(sharded));
    expect(encoded).toContain('"http2_connection_shards":4');
    expect(encoded).not.toContain('http_protocol');
  });
});

describe('TestChannelSettingsValidateHTTPTransport', () => {
  function settings(values: Partial<ChannelSettings>): ChannelSettings {
    return Object.assign(new ChannelSettings(), values);
  }

  it('accepts unset, auto in any case, http1, and eight shards', () => {
    settings({}).validateHTTPTransport();
    settings({ http_protocol: 'AUTO' }).validateHTTPTransport();
    settings({ http_protocol: 'http1' }).validateHTTPTransport();
    settings({ http2_connection_shards: MAX_HTTP2_CONNECTION_SHARDS }).validateHTTPTransport();
  });

  it('rejects an unsupported protocol by name', () => {
    expect(() => settings({ http_protocol: 'http2' }).validateHTTPTransport()).toThrow(
      'invalid http_protocol: http2',
    );
  });

  it.each([
    ['negative', { http2_connection_shards: -1 }, 'invalid http2_connection_shards: -1'],
    ['above the maximum', { http2_connection_shards: 9 }, 'invalid http2_connection_shards: 9'],
    [
      'more than one under http1',
      { http_protocol: 'http1', http2_connection_shards: 2 },
      'http2_connection_shards must be 1 when http_protocol is http1',
    ],
  ])('rejects an out-of-range shard count (%s)', (_name, values, message) => {
    expect(() => settings(values).validateHTTPTransport()).toThrow(message);
  });
});

describe('TestChannelOtherSettingsValidateToolLossPolicy', () => {
  function other(values: Partial<ChannelOtherSettings>): ChannelOtherSettings {
    return Object.assign(new ChannelOtherSettings(), values);
  }

  it('accepts an unset or empty policy and the three known ones', () => {
    other({}).validateToolLossPolicy();
    other({ tool_loss_policy: 'allow' }).validateToolLossPolicy();
    other({ tool_loss_policy: 'safe' }).validateToolLossPolicy();
    other({ tool_loss_policy: 'strict' }).validateToolLossPolicy();
  });

  it('rejects an unknown policy by name', () => {
    expect(() => other({ tool_loss_policy: 'drop' }).validateToolLossPolicy()).toThrow(
      'invalid tool_loss_policy: drop',
    );
  });
});

describe('channel other settings JSON', () => {
  it('parses the nested route table, drops a null enterprise pointer, and keeps plugin_config', () => {
    const parsed = parseChannelOtherSettings(
      JSON.parse(
        '{"advanced_custom":{"advanced_routes":[{"incoming_path":"/v1/responses","upstream_path":"/v1/chat/completions","converter":"openai_responses_to_openai_chat_completions"}]},"plugin_config":{"a":1},"openrouter_enterprise":null,"tool_loss_policy":"safe"}',
      ),
    );
    expect(parsed.openrouter_enterprise).toBeUndefined();
    expect(parsed.isOpenRouterEnterprise()).toBe(false);
    expect(parsed.plugin_config).toEqual({ a: 1 });
    expect(parsed.advanced_custom?.routes[0].converter).toBe(RESPONSES_TO_CHAT);
    expect(parsed.advanced_custom?.routes[0].supportsPassThroughBody()).toBe(false);
    parsed.validateToolLossPolicy();

    expect(marshalChannelOtherSettings(parsed)).toEqual({
      advanced_custom: {
        advanced_routes: [
          {
            incoming_path: '/v1/responses',
            upstream_path: '/v1/chat/completions',
            converter: RESPONSES_TO_CHAT,
          },
        ],
      },
      plugin_config: { a: 1 },
      tool_loss_policy: 'safe',
    });
  });
});
