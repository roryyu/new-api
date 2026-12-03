/**
 * What one channel says about how the
 * gateway talks upstream: the transport knobs (`ChannelSettings`), the
 * per-provider switches (`ChannelOtherSettings`), and the hand-written route
 * table an advanced-custom channel serves (`AdvancedCustomConfig`).
 *
 * Three things make this more than a bag of options:
 *
 * - These structs are marshaled into the provider request path, so each field's
 * The original implementation tag decides whether an unset or zero value still reaches the upstream.
 *   The tables below reproduce that per-tag rule through `marshalDto`.
 * - Route matching runs on the request hot path (distributor affinity, ability
 *   filtering, channel-cache filtering, adaptor resolve), so a regex model rule
 *   is compiled once per pattern and an invalid one is cached as a never-match
 *   rather than recompiled per request.
 * - `Validate` reports the first error in strict route order, and its sentences
 *   are what an operator reads in the console when a channel is saved.
 */

import { parseGoUrl } from '../kit/go-url';
import { marshalDto, registerDtoFields, type DtoField, type DtoOmitRule } from './marshal';
import { cannotUnmarshal, toIntValue, toStringValue } from './values';
import { EndpointType, type EndpointType as EndpointTypeName } from '../types/endpoint-type';
import { ConversionLossPolicy } from '../types/conversion';

/** `dto.ChannelSettings`. */
export class ChannelSettings {
  task_plugin_key = '';
  force_format?: boolean;
  thinking_to_content?: boolean;
  /** The original implementation has no `omitempty` here, so an unset proxy is still written out. */
  proxy = '';
  pass_through_body_enabled?: boolean;
  responses_websocket_enabled?: boolean;
  system_prompt = '';
  system_prompt_override?: boolean;
  /**
   * The task plugins a New API channel (type 60) is extended with; `task_plugin_key`
   * stays the single type-61 binding and remains valid on a type-60 channel too.
   */
  task_extend_plugin_keys?: string[];
  /** Outbound HTTP version negotiation: `''`, `'auto'` (default) or `'http1'`. */
  http_protocol = '';
  /** HTTP/2 transports to spread traffic across, 1-8; zero or unset means 1. */
  http2_connection_shards?: number;
  tls_insecure_skip_verify?: boolean;
  /** Request plugin instance ids the channel binds, in run order. */
  request_plugins?: string[];

  /** `BindsTaskPlugin`: either the single binding or the extension list. */
  bindsTaskPlugin(key: string): boolean {
    if (key === '') return false;
    return this.task_plugin_key === key || (this.task_extend_plugin_keys ?? []).includes(key);
  }

  /** `TaskPluginBindings`: the sorted, de-duplicated set bound through either field. */
  taskPluginBindings(): string[] {
    const bindings: string[] = [];
    if (this.task_plugin_key !== '') bindings.push(this.task_plugin_key);
    for (const key of this.task_extend_plugin_keys ?? []) {
      if (key !== '' && !bindings.includes(key)) bindings.push(key);
    }
    bindings.sort();
    return bindings;
  }

  /** `ValidateHTTPTransport`: the save-time check for the two transport fields. */
  validateHTTPTransport(): void {
    const protocol = this.http_protocol.trim().toLowerCase();
    if (protocol !== '' && protocol !== HTTP_PROTOCOL_AUTO && protocol !== HTTP_PROTOCOL_HTTP1) {
      throw new Error(`invalid http_protocol: ${this.http_protocol}`);
    }
    const shards = this.http2_connection_shards ?? 0;
    if (shards < 0 || shards > MAX_HTTP2_CONNECTION_SHARDS) {
      throw new Error(`invalid http2_connection_shards: ${shards}`);
    }
    if (protocol === HTTP_PROTOCOL_HTTP1 && shards > 1) {
      throw new Error('http2_connection_shards must be 1 when http_protocol is http1');
    }
  }
}

const CHANNEL_SETTINGS_FIELDS: readonly DtoField[] = [
  { key: 'task_plugin_key', field: 'task_plugin_key', omit: 'zero' },
  { key: 'force_format', field: 'force_format', omit: 'zero' },
  { key: 'thinking_to_content', field: 'thinking_to_content', omit: 'zero' },
  { key: 'proxy', field: 'proxy', omit: 'value' },
  { key: 'pass_through_body_enabled', field: 'pass_through_body_enabled', omit: 'zero' },
  { key: 'responses_websocket_enabled', field: 'responses_websocket_enabled', omit: 'zero' },
  { key: 'system_prompt', field: 'system_prompt', omit: 'zero' },
  { key: 'system_prompt_override', field: 'system_prompt_override', omit: 'zero' },
  { key: 'task_extend_plugin_keys', field: 'task_extend_plugin_keys', omit: 'empty' },
  { key: 'http_protocol', field: 'http_protocol', omit: 'zero' },
  { key: 'http2_connection_shards', field: 'http2_connection_shards', omit: 'zero' },
  { key: 'tls_insecure_skip_verify', field: 'tls_insecure_skip_verify', omit: 'zero' },
  { key: 'request_plugins', field: 'request_plugins', omit: 'empty' },
];

registerDtoFields(ChannelSettings, CHANNEL_SETTINGS_FIELDS);

/** `MarshalJSON` for `dto.ChannelSettings`. */
export function marshalChannelSettings(settings: ChannelSettings): Record<string, unknown> {
  return marshalDto(CHANNEL_SETTINGS_FIELDS, settings as unknown as Record<string, unknown>);
}

/**
 * `encoding/json` decoding into the struct: a member whose kind the field cannot
 * hold fails the whole decode, which is what `cannotUnmarshal` reports. A JSON
 * `null` leaves the zero value untouched. The wire keys equal the property
 * names here, so the decoders are indexed by the table's own keys.
 */
export function parseChannelSettings(body: unknown): ChannelSettings {
  const settings = new ChannelSettings();
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return settings;
  readDeclared(
    settings as unknown as Record<string, unknown>,
    body as Record<string, unknown>,
    CHANNEL_SETTINGS_FIELDS,
    READERS_BY_RULE,
    CHANNEL_SETTINGS_READERS,
  );
  return settings;
}

/** One scalar member decoded by the same rules the original implementation's `literalStore` applies. */
function decodeInt(value: unknown): number | undefined {
  if (value === null) return 0;
  return toIntValue(value);
}

function decodeStringList(value: unknown): string[] | undefined {
  if (value === null || value === undefined) return undefined;
  if (!Array.isArray(value)) throw cannotUnmarshal(value, '[]string');
  return value.map((item) => toStringValue(item));
}

/**
 * Write each declared member through its reader and keep the undeclared ones as
 * they arrived, so a re-marshaled DTO carries only what the original implementation's struct declares.
 * The original implementation collects every `UnmarshalTypeError` and reports the first, but each reader
 * here throws on its own, so the first bad member aborts the decode anyway.
 */
function readDeclared(
  target: Record<string, unknown>,
  source: Record<string, unknown>,
  table: readonly DtoField[],
  readers: Readonly<Partial<Record<DtoOmitRule, (value: unknown) => unknown>>>,
  overrides: Readonly<Record<string, (value: unknown) => unknown>> = {},
): void {
  const known = new Set<string>();
  for (const entry of table) {
    if (entry.omit === 'never') continue;
    known.add(entry.key);
    if (!Object.hasOwn(source, entry.key)) continue;
    const value = source[entry.key];
    const reader = overrides[entry.key] ?? readers[entry.omit];
    if (reader === undefined) target[entry.field] = value;
    else target[entry.field] = reader(value);
  }
  for (const key of Object.keys(source)) {
    if (known.has(key)) continue;
    if (source[key] !== undefined) target[key] = source[key];
  }
}

export const HTTP_PROTOCOL_AUTO = 'auto';
export const HTTP_PROTOCOL_HTTP1 = 'http1';
export const MAX_HTTP2_CONNECTION_SHARDS = 8;

/** `dto.VertexKeyType`. */
export const VertexKeyType = {
  Json: 'json',
  ApiKey: 'api_key',
} as const;

/** `dto.AwsKeyType`. */
export const AwsKeyType = {
  AkSk: 'ak_sk',
  ApiKey: 'api_key',
} as const;

/** `dto.AwsApiType`. */
export const AwsApiType = {
  InvokeModel: 'invoke_model',
  Mantle: 'mantle',
} as const;

/** `dto.ChannelOtherSettings`. */
export class ChannelOtherSettings {
  azure_responses_version = '';
  vertex_key_type = '';
  /** Used only when `vertex_key_type` is `api_key`; JSON mode parses it from the service account. */
  vertex_project_id = '';
  /** Google model request-path version: `v1` (default) or `v1beta1`. */
  vertex_api_version = '';
  openrouter_enterprise?: boolean;
  claude_beta_query?: boolean;
  allow_service_tier?: boolean;
  allow_inference_geo?: boolean;
  allow_speed?: boolean;
  allow_safety_identifier?: boolean;
  disable_store?: boolean;
  allow_include_obfuscation?: boolean;
  disable_task_polling_sleep?: boolean;
  aws_key_type = '';
  aws_api_type = '';
  upstream_model_update_check_enabled?: boolean;
  upstream_model_update_auto_sync_enabled?: boolean;
  upstream_model_update_last_check_time?: number;
  upstream_model_update_last_detected_models?: string[];
  upstream_model_update_last_removed_models?: string[];
  upstream_model_update_ignored_models?: string[];
  advanced_custom?: AdvancedCustomConfig;
  /** Route Ollama chat completions to `/v1/chat/completions` instead of native `/api/chat`. */
  ollama_openai_chat?: boolean;
  /** Request-phase conversion rejection: `''`, `'allow'`, `'safe'` or `'strict'`. */
  tool_loss_policy = '';
  /** The config a type-61 channel gives its plugin, checked against the plugin's meta on save. */
  plugin_config?: unknown;

  /** `IsOpenRouterEnterprise`: unset means not enterprise. */
  isOpenRouterEnterprise(): boolean {
    return this.openrouter_enterprise === true;
  }

  /** `ValidateToolLossPolicy`: empty keeps the default allow policy. */
  validateToolLossPolicy(): void {
    const policy = this.tool_loss_policy.trim();
    if (
      policy === '' ||
      policy === ConversionLossPolicy.Allow ||
      policy === ConversionLossPolicy.Safe ||
      policy === ConversionLossPolicy.Strict
    ) {
      return;
    }
    throw new Error(`invalid tool_loss_policy: ${this.tool_loss_policy}`);
  }
}

const CHANNEL_OTHER_SETTINGS_FIELDS: readonly DtoField[] = [
  { key: 'azure_responses_version', field: 'azure_responses_version', omit: 'zero' },
  { key: 'vertex_key_type', field: 'vertex_key_type', omit: 'zero' },
  { key: 'vertex_project_id', field: 'vertex_project_id', omit: 'zero' },
  { key: 'vertex_api_version', field: 'vertex_api_version', omit: 'zero' },
  { key: 'openrouter_enterprise', field: 'openrouter_enterprise', omit: 'ptr' },
  { key: 'claude_beta_query', field: 'claude_beta_query', omit: 'zero' },
  { key: 'allow_service_tier', field: 'allow_service_tier', omit: 'zero' },
  { key: 'allow_inference_geo', field: 'allow_inference_geo', omit: 'zero' },
  { key: 'allow_speed', field: 'allow_speed', omit: 'zero' },
  { key: 'allow_safety_identifier', field: 'allow_safety_identifier', omit: 'zero' },
  { key: 'disable_store', field: 'disable_store', omit: 'zero' },
  { key: 'allow_include_obfuscation', field: 'allow_include_obfuscation', omit: 'zero' },
  { key: 'disable_task_polling_sleep', field: 'disable_task_polling_sleep', omit: 'zero' },
  { key: 'aws_key_type', field: 'aws_key_type', omit: 'zero' },
  { key: 'aws_api_type', field: 'aws_api_type', omit: 'zero' },
  { key: 'upstream_model_update_check_enabled', field: 'upstream_model_update_check_enabled', omit: 'zero' },
  { key: 'upstream_model_update_auto_sync_enabled', field: 'upstream_model_update_auto_sync_enabled', omit: 'zero' },
  { key: 'upstream_model_update_last_check_time', field: 'upstream_model_update_last_check_time', omit: 'zero' },
  { key: 'upstream_model_update_last_detected_models', field: 'upstream_model_update_last_detected_models', omit: 'empty' },
  { key: 'upstream_model_update_last_removed_models', field: 'upstream_model_update_last_removed_models', omit: 'empty' },
  { key: 'upstream_model_update_ignored_models', field: 'upstream_model_update_ignored_models', omit: 'empty' },
  { key: 'advanced_custom', field: 'advanced_custom', omit: 'ptr' },
  { key: 'ollama_openai_chat', field: 'ollama_openai_chat', omit: 'zero' },
  { key: 'tool_loss_policy', field: 'tool_loss_policy', omit: 'zero' },
  { key: 'plugin_config', field: 'plugin_config', omit: 'nil' },
];

registerDtoFields(ChannelOtherSettings, CHANNEL_OTHER_SETTINGS_FIELDS);

/** `MarshalJSON` for `dto.ChannelOtherSettings`. */
export function marshalChannelOtherSettings(settings: ChannelOtherSettings): Record<string, unknown> {
  return marshalDto(CHANNEL_OTHER_SETTINGS_FIELDS, settings as unknown as Record<string, unknown>);
}

/**
 * `UnmarshalJSON` for `dto.ChannelOtherSettings`. The original implementation decodes `int64` from a JSON
 * number, so a timestamp beyond 2^53 is already rounded by `JSON.parse`, and a
 * literal outside int64 wraps the way the original implementation's `uint64` cast wraps.
 */
export function parseChannelOtherSettings(body: unknown): ChannelOtherSettings {
  const settings = new ChannelOtherSettings();
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return settings;
  readDeclared(
    settings as unknown as Record<string, unknown>,
    body as Record<string, unknown>,
    CHANNEL_OTHER_SETTINGS_FIELDS,
    READERS_BY_RULE,
    CHANNEL_OTHER_SETTINGS_READERS,
  );
  return settings;
}

/** The reader each omit rule selects when the field's the original implementation type is not named. */
const READERS_BY_RULE: Readonly<Partial<Record<DtoOmitRule, (value: unknown) => unknown>>> = {
  nil: decodeRawMember,
  zero: decodeStringOrBool,
  value: decodeStringOrBool,
  empty: decodeStringList,
  list: decodeStringList,
};

/**
 * A `nil` member is a `json.RawMessage`, which the original implementation keeps as the bytes it saw;
 * here that is the parsed value, and the owning struct decides what to do with it.
 */
function decodeRawMember(value: unknown): unknown {
  return value === null ? undefined : value;
}

/** The readers that differ from what a field's omit rule implies, keyed by wire name. */
const CHANNEL_SETTINGS_READERS: Readonly<Record<string, (value: unknown) => unknown>> = {
  http2_connection_shards: decodeInt,
};

const CHANNEL_OTHER_SETTINGS_READERS: Readonly<Record<string, (value: unknown) => unknown>> = {
  openrouter_enterprise: decodeOptionalBool,
  upstream_model_update_last_check_time: decodeInt64,
  advanced_custom: decodeConfig,
};

/**
 * A `zero` or `value` scalar in these structs is a string or a bool, so one
 * reader covers both kinds: the original implementation reads whichever its field declares and rejects
 * the other.
 */
function decodeStringOrBool(value: unknown): string | boolean | undefined {
  if (typeof value === 'boolean') return value;
  return toStringValue(value);
}

function decodeOptionalBool(value: unknown): boolean | undefined {
  // `*bool`: a JSON null leaves the pointer nil, which is not the same answer as false.
  if (value === null) return undefined;
  if (typeof value !== 'boolean') throw cannotUnmarshal(value, 'bool');
  return value;
}

function decodeInt64(value: unknown): number | undefined {
  if (value === null) return 0;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return value;
    return wrapToInt64(Math.trunc(value));
  }
  if (typeof value === 'string') return toIntValue(value);
  throw cannotUnmarshal(value, 'int64');
}

function wrapToInt64(value: number): number {
  if (!Number.isSafeInteger(value)) return value;
  return Number(BigInt.asIntN(64, BigInt(value)));
}

function decodeConfig(value: unknown): AdvancedCustomConfig | undefined {
  if (value === null || value === undefined) return undefined;
  return parseAdvancedCustomConfig(value);
}

/** The converter id the original implementation exports; the rest of the ids it keeps unexported are below. */
export const ADVANCED_CUSTOM_CONVERTER_SGLANG_RERANK = 'jina_rerank_to_sglang';
const CONVERTER_NONE = 'none';
const CONVERTER_CLAUDE_TO_CHAT = 'anthropic_messages_to_openai_chat_completions';
const CONVERTER_CHAT_TO_CLAUDE = 'openai_chat_completions_to_anthropic_messages';
const CONVERTER_CHAT_TO_RESPONSES = 'openai_chat_completions_to_openai_responses';
const CONVERTER_RESPONSES_TO_CHAT = 'openai_responses_to_openai_chat_completions';
const CONVERTER_RESPONSES_TO_GEMINI = 'openai_responses_to_gemini_generate_content';
const CONVERTER_GEMINI_TO_CHAT = 'gemini_generate_content_to_openai_chat_completions';
const CONVERTER_CHAT_TO_GEMINI = 'openai_chat_completions_to_gemini_generate_content';
const CONVERTER_CLAUDE_TO_RESPONSES = 'claude_messages_to_openai_responses';
const CONVERTER_GEMINI_TO_RESPONSES = 'gemini_generate_content_to_openai_responses';
const CONVERTER_RESPONSES_TO_CLAUDE = 'openai_responses_to_claude_messages';
const CONVERTER_CLAUDE_TO_GEMINI = 'claude_messages_to_gemini_generate_content';
const CONVERTER_GEMINI_TO_CLAUDE = 'gemini_generate_content_to_claude_messages';

/** `dto.AdvancedCustomConverterSGLangRerank` and the converter ids the original implementation keeps unexported. */

export const ADVANCED_CUSTOM_AUTH_TYPE_NONE = 'none';
export const ADVANCED_CUSTOM_AUTH_TYPE_HEADER = 'header';
export const ADVANCED_CUSTOM_AUTH_TYPE_QUERY = 'query';

const MODEL_PLACEHOLDER = '{model}';
const MODEL_REGEX_PREFIX = 're:';

const ENDPOINT_PATH_OPENAI_CHAT = '/v1/chat/completions';
const ENDPOINT_PATH_OPENAI_RESPONSES = '/v1/responses';
const ENDPOINT_PATH_OPENAI_RESPONSES_COMPACT = '/v1/responses/compact';
const ENDPOINT_PATH_OPENAI_ALPHA_SEARCH = '/v1/alpha/search';
const ENDPOINT_PATH_DEEPSEEK_TOOLS_SEARCH = '/v1/tools/search';
const ENDPOINT_PATH_DEEPSEEK_TOOLS_FETCH = '/v1/tools/fetch';
const ENDPOINT_PATH_CLAUDE_MESSAGES = '/v1/messages';
const ENDPOINT_PATH_JINA_RERANK = '/v1/rerank';
const ENDPOINT_PATH_IMAGE_GENERATION = '/v1/images/generations';
const ENDPOINT_PATH_EMBEDDINGS = '/v1/embeddings';

/** `AdvancedCustomModelListPath` — the optional OpenAI Models discovery route. */
export const ADVANCED_CUSTOM_MODEL_LIST_PATH = '/v1/models';
/** `AdvancedCustomBalancePath` — the optional channel-management balance route. */
export const ADVANCED_CUSTOM_BALANCE_PATH = '/v1/dashboard/billing/credit_grants';

/** `dto.AdvancedCustomRouteAuth`. */
export class AdvancedCustomRouteAuth {
  type = '';
  name = '';
  value = '';
}

const AUTH_FIELDS: readonly DtoField[] = [
  { key: 'type', field: 'type', omit: 'zero' },
  { key: 'name', field: 'name', omit: 'zero' },
  { key: 'value', field: 'value', omit: 'zero' },
];

registerDtoFields(AdvancedCustomRouteAuth, AUTH_FIELDS);

/** `UnmarshalJSON` for `dto.AdvancedCustomRouteAuth`. */
export function parseAdvancedCustomRouteAuth(body: unknown): AdvancedCustomRouteAuth {
  const auth = new AdvancedCustomRouteAuth();
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return auth;
  readDeclared(auth as unknown as Record<string, unknown>, body as Record<string, unknown>, AUTH_FIELDS, READERS_BY_RULE);
  return auth;
}

/** `MarshalJSON` for `dto.AdvancedCustomRouteAuth`. */
export function marshalAdvancedCustomRouteAuth(auth: AdvancedCustomRouteAuth): Record<string, unknown> {
  return marshalDto(AUTH_FIELDS, auth as unknown as Record<string, unknown>);
}

/** `dto.AdvancedCustomRoute`. */
export class AdvancedCustomRoute {
  incoming_path = '';
  upstream_path = '';
  converter = '';
  models?: string[];
  auth?: AdvancedCustomRouteAuth;
  pass_through_body_enabled?: boolean;

  /** `SupportsPassThroughBody`: whether the converter leaves the request body untouched. */
  supportsPassThroughBody(): boolean {
    switch (this.converter.trim()) {
      case '':
      case CONVERTER_NONE:
      case ADVANCED_CUSTOM_CONVERTER_SGLANG_RERANK:
        return true;
      default:
        return false;
    }
  }

  /** `AcceptsModel`: an empty models list admits every model. */
  acceptsModel(model: string): boolean {
    return matchRouteModels(this.models, model.trim());
  }

  /**
   * `IsNative`: whether the route forwards without protocol conversion. Validate
   * normalises an empty converter to none, but a configuration that was never
   * saved still has the empty form.
   */
  isNative(): boolean {
    const converter = this.converter.trim();
    return converter === '' || converter === CONVERTER_NONE;
  }
}

const ROUTE_FIELDS: readonly DtoField[] = [
  { key: 'incoming_path', field: 'incoming_path', omit: 'zero' },
  { key: 'upstream_path', field: 'upstream_path', omit: 'zero' },
  { key: 'converter', field: 'converter', omit: 'zero' },
  { key: 'models', field: 'models', omit: 'empty' },
  { key: 'auth', field: 'auth', omit: 'ptr' },
  { key: 'pass_through_body_enabled', field: 'pass_through_body_enabled', omit: 'zero' },
];

registerDtoFields(AdvancedCustomRoute, ROUTE_FIELDS);

export function parseAdvancedCustomRoute(body: unknown): AdvancedCustomRoute {
  const route = new AdvancedCustomRoute();
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return route;
  readDeclared(
    route as unknown as Record<string, unknown>,
    body as Record<string, unknown>,
    ROUTE_FIELDS,
    READERS_BY_RULE,
    { auth: decodeRouteAuth },
  );
  return route;
}

/** `MarshalJSON` for `dto.AdvancedCustomRoute`. */
export function marshalAdvancedCustomRoute(route: AdvancedCustomRoute): Record<string, unknown> {
  return marshalDto(ROUTE_FIELDS, route as unknown as Record<string, unknown>);
}

function decodeRouteAuth(value: unknown): AdvancedCustomRouteAuth | undefined {
  if (value === null || value === undefined) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) throw cannotUnmarshal(value, 'struct');
  return parseAdvancedCustomRouteAuth(value);
}

/** `dto.AdvancedCustomConfig`. */
export class AdvancedCustomConfig {
  routes: AdvancedCustomRoute[] = [];

  /** `MatchPath`: the first route whose incoming path matches the request path. */
  matchPath(requestPath: string): AdvancedCustomRoute | null {
    for (const route of this.routes) {
      if (matchIncomingPath(route.incoming_path.trim(), requestPath)) return route;
    }
    return null;
  }

  /** `MatchPathForModel`: the first route matching both path and model, or the original implementation's zero route. */
  matchPathForModel(requestPath: string, model: string): AdvancedCustomRoute | null {
    const trimmedModel = model.trim();
    for (const route of this.routes) {
      if (!matchIncomingPath(route.incoming_path.trim(), requestPath)) continue;
      if (matchRouteModels(route.models, trimmedModel)) return route;
    }
    return null;
  }

  /** `ModelListRoute`: the explicitly configured discovery route, not a template that happens to match. */
  modelListRoute(): AdvancedCustomRoute | null {
    return this.findRouteByPath(ADVANCED_CUSTOM_MODEL_LIST_PATH);
  }

  /** `BalanceRoute`: the explicitly configured channel-management balance route. */
  balanceRoute(): AdvancedCustomRoute | null {
    return this.findRouteByPath(ADVANCED_CUSTOM_BALANCE_PATH);
  }

  /** `SupportsPath`. */
  supportsPath(requestPath: string): boolean {
    return this.matchPath(requestPath) !== null;
  }

  /** `SupportsPathForModel`. */
  supportsPathForModel(requestPath: string, model: string): boolean {
    return this.matchPathForModel(requestPath, model) !== null;
  }

  /** `SupportedEndpointTypesForModel`: the endpoint types the routes admit, in route order, de-duplicated. */
  supportedEndpointTypesForModel(model: string): EndpointTypeName[] {
    const trimmedModel = model.trim();
    const endpoints: EndpointTypeName[] = [];
    for (const route of this.routes) {
      if (!matchRouteModels(route.models, trimmedModel)) continue;
      const endpointType = endpointTypeFromIncomingPath(route.incoming_path.trim());
      if (endpointType === null) continue;
      if (!endpoints.includes(endpointType)) endpoints.push(endpointType);
    }
    return endpoints;
  }

  /** `Validate`. The original implementation trims and defaults the route it checks, then reports the first error. */
  validate(): void {
    if (this.routes.length === 0) {
      throw new Error('advanced_custom requires at least one route');
    }
    const paths = new Map<string, PathModelState>();
    let modelListRouteIndex = -1;
    let balanceRouteIndex = -1;
    for (const [index, route] of this.routes.entries()) {
      const incomingPath = (route.incoming_path ?? '').trim();
      route.incoming_path = incomingPath;
      const upstreamPath = (route.upstream_path ?? '').trim();
      route.upstream_path = upstreamPath;
      const trimmedConverter = (route.converter ?? '').trim();
      const converter = trimmedConverter === '' ? CONVERTER_NONE : trimmedConverter;
      route.converter = converter;
      const models = normalizeRouteModels(route.models);
      route.models = models;

      if (incomingPath === '') {
        throw new Error(`advanced_custom.advanced_routes[${index}].incoming_path is required`);
      }
      if (!incomingPath.startsWith('/')) {
        throw new Error(`advanced_custom.advanced_routes[${index}].incoming_path must start with /`);
      }
      if (incomingPath.includes('?')) {
        throw new Error(`advanced_custom.advanced_routes[${index}].incoming_path must not include query`);
      }
      if (incomingPath === ADVANCED_CUSTOM_MODEL_LIST_PATH || incomingPath === ADVANCED_CUSTOM_BALANCE_PATH) {
        const managementRouteName = incomingPath;
        let previousIndex = modelListRouteIndex;
        if (incomingPath === ADVANCED_CUSTOM_BALANCE_PATH) previousIndex = balanceRouteIndex;
        if (previousIndex >= 0) {
          throw new Error(
            `advanced_custom.advanced_routes[${index}] duplicates the ${managementRouteName} route at advanced_routes[${previousIndex}]`,
          );
        }
        if (incomingPath === ADVANCED_CUSTOM_MODEL_LIST_PATH) modelListRouteIndex = index;
        else balanceRouteIndex = index;
        if (models.length > 0) {
          throw new Error(
            `advanced_custom.advanced_routes[${index}].models must be empty for ${managementRouteName}`,
          );
        }
        if (converter !== CONVERTER_NONE) {
          throw new Error(
            `advanced_custom.advanced_routes[${index}].converter must be none for ${managementRouteName}`,
          );
        }
        if (upstreamPath.includes(MODEL_PLACEHOLDER)) {
          throw new Error(
            `advanced_custom.advanced_routes[${index}].upstream_path must not contain ${MODEL_PLACEHOLDER} for ${managementRouteName}`,
          );
        }
        if (route.pass_through_body_enabled === true) {
          throw new Error(
            `advanced_custom.advanced_routes[${index}].pass_through_body_enabled must be false for ${managementRouteName}`,
          );
        }
      }
      validateRouteModels(index, incomingPath, models, paths);

      if (upstreamPath === '') {
        throw new Error(`advanced_custom.advanced_routes[${index}].upstream_path is required`);
      }
      validateUpstreamTarget(index, upstreamPath);

      if (!isAdvancedCustomConverterAllowed(converter)) {
        throw new Error(`advanced_custom.advanced_routes[${index}].converter is not registered: ${converter}`);
      }
      validateConverterPath(index, incomingPath, converter);
      if (route.pass_through_body_enabled === true && !route.supportsPassThroughBody()) {
        throw new Error(
          `advanced_custom.advanced_routes[${index}].pass_through_body_enabled requires converter none: ${converter}`,
        );
      }
      validateRouteAuth(index, route.auth);
    }
  }

  private findRouteByPath(path: string): AdvancedCustomRoute | null {
    for (const route of this.routes) {
      if (route.incoming_path.trim() === path) return route;
    }
    return null;
  }
}

const CONFIG_FIELDS: readonly DtoField[] = [
  { key: 'advanced_routes', field: 'routes', omit: 'empty' },
];

registerDtoFields(AdvancedCustomConfig, CONFIG_FIELDS);

/** `MarshalJSON` for `dto.AdvancedCustomConfig`. */
export function marshalAdvancedCustomConfig(config: AdvancedCustomConfig): Record<string, unknown> {
  return marshalDto(CONFIG_FIELDS, config as unknown as Record<string, unknown>);
}

/** `UnmarshalJSON` for `dto.AdvancedCustomConfig`. */
export function parseAdvancedCustomConfig(body: unknown): AdvancedCustomConfig {
  const config = new AdvancedCustomConfig();
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return config;
  const source = body as Record<string, unknown>;
  const routes = source['advanced_routes'];
  if (routes === null || routes === undefined) return config;
  if (!Array.isArray(routes)) throw cannotUnmarshal(routes, '[]dto.AdvancedCustomRoute');
  config.routes = routes.map((item) => parseAdvancedCustomRoute(item));
  return config;
}

/** `advancedCustomPathModelState`: which route owns a catch-all and which owns each model rule. */
interface PathModelState {
  catchAllIndex: number;
  modelIndexes: Map<string, number>;
}

function validateRouteModels(
  index: number,
  incomingPath: string,
  models: string[],
  paths: Map<string, PathModelState>,
): void {
  let state = paths.get(incomingPath);
  if (state === undefined) {
    state = { catchAllIndex: -1, modelIndexes: new Map<string, number>() };
    paths.set(incomingPath, state);
  }
  if (models.length === 0) {
    if (state.catchAllIndex >= 0) {
      throw new Error(
        `advanced_custom.advanced_routes[${index}].models catch-all already exists for incoming_path: ${incomingPath}`,
      );
    }
    state.catchAllIndex = index;
    return;
  }
  if (state.catchAllIndex >= 0) {
    throw new Error(
      `advanced_custom.advanced_routes[${index}].models catch-all route must be last for incoming_path: ${incomingPath}`,
    );
  }
  const seenInRoute = new Set<string>();
  for (const model of models) {
    validateRouteModelRule(index, incomingPath, model);
    if (seenInRoute.has(model)) {
      throw new Error(
        `advanced_custom.advanced_routes[${index}].models contains duplicate model for incoming_path ${incomingPath}: ${model}`,
      );
    }
    seenInRoute.add(model);
    const existingIndex = state.modelIndexes.get(model);
    if (existingIndex !== undefined) {
      throw new Error(
        `advanced_custom.advanced_routes[${index}].models overlaps with advanced_routes[${existingIndex}] for incoming_path ${incomingPath}: ${model}`,
      );
    }
    state.modelIndexes.set(model, index);
  }
}

/**
 * `validateAdvancedCustomRouteModelRule`. The original implementation compiles with RE2 through
 * moego/regexp, whose syntax is not V8's: a pattern only one engine accepts, such
 * as the inline flag group `(?i)` after the first character, compiles and
 * fails here.
 */
function validateRouteModelRule(index: number, incomingPath: string, model: string): void {
  if (!model.startsWith(MODEL_REGEX_PREFIX)) return;
  const pattern = model.slice(MODEL_REGEX_PREFIX.length);
  if (pattern === '') {
    throw new Error(
      `advanced_custom.advanced_routes[${index}].models regex is empty for incoming_path ${incomingPath}: ${model}`,
    );
  }
  if (compileModelRegex(pattern) === null) {
    throw new Error(
      `advanced_custom.advanced_routes[${index}].models regex is invalid for incoming_path ${incomingPath}: ${model}`,
    );
  }
}

/** `normalizeAdvancedCustomRouteModels`: trimmed, and empty entries dropped. */
function normalizeRouteModels(models: readonly string[] | undefined): string[] {
  if (models === undefined) return [];
  return models.map((model) => model.trim()).filter((model) => model !== '');
}

function validateUpstreamTarget(index: number, upstreamPath: string): void {
  if (upstreamPath.startsWith('/')) {
    if (upstreamPath.startsWith('//')) {
      throw new Error(
        `advanced_custom.advanced_routes[${index}].upstream_path must be a full URL or a path starting with /`,
      );
    }
    return;
  }
  const parsed = parseGoUrl(upstreamPath);
  if (parsed === null || parsed.scheme === '' || parsed.host === '') {
    throw new Error(
      `advanced_custom.advanced_routes[${index}].upstream_path must be a full URL or a path starting with /`,
    );
  }
  const scheme = parsed.scheme.toLowerCase();
  if (scheme !== 'http' && scheme !== 'https') {
    throw new Error(`advanced_custom.advanced_routes[${index}].upstream_path must use http or https`);
  }
}

function validateConverterPath(index: number, incomingPath: string, converter: string): void {
  if (converter === ADVANCED_CUSTOM_CONVERTER_SGLANG_RERANK) {
    if (incomingPath === ENDPOINT_PATH_JINA_RERANK || incomingPath === '/rerank') return;
  }
  if (incomingPath === ENDPOINT_PATH_OPENAI_ALPHA_SEARCH) {
    if (converter === CONVERTER_NONE) return;
    throw new Error(
      `advanced_custom.advanced_routes[${index}].converter does not match incoming_path: ${converter}`,
    );
  }
  if (matchesConverterPath(converter, incomingPath)) return;
  throw new Error(
    `advanced_custom.advanced_routes[${index}].converter does not match incoming_path: ${converter}`,
  );
}

/** The converter families and the incoming path each one is registered for. */
const CONVERTER_INCOMING_PATHS: Readonly<Record<string, readonly string[]>> = {
  [CONVERTER_CLAUDE_TO_CHAT]: [ENDPOINT_PATH_CLAUDE_MESSAGES],
  [CONVERTER_CLAUDE_TO_RESPONSES]: [ENDPOINT_PATH_CLAUDE_MESSAGES],
  [CONVERTER_CHAT_TO_CLAUDE]: [ENDPOINT_PATH_OPENAI_CHAT],
  [CONVERTER_CHAT_TO_RESPONSES]: [ENDPOINT_PATH_OPENAI_CHAT],
  [CONVERTER_CHAT_TO_GEMINI]: [ENDPOINT_PATH_OPENAI_CHAT],
  [CONVERTER_RESPONSES_TO_CHAT]: [ENDPOINT_PATH_OPENAI_RESPONSES],
  [CONVERTER_RESPONSES_TO_GEMINI]: [ENDPOINT_PATH_OPENAI_RESPONSES],
  [CONVERTER_RESPONSES_TO_CLAUDE]: [ENDPOINT_PATH_OPENAI_RESPONSES],
  [CONVERTER_CLAUDE_TO_GEMINI]: [ENDPOINT_PATH_CLAUDE_MESSAGES],
};

const GEMINI_CONTENT_SUFFIXES = [':generateContent', ':streamGenerateContent'] as const;

function matchesConverterPath(converter: string, incomingPath: string): boolean {
  if (converter === CONVERTER_NONE) return true;
  if (converter === CONVERTER_GEMINI_TO_CHAT || converter === CONVERTER_GEMINI_TO_RESPONSES ||
    converter === CONVERTER_GEMINI_TO_CLAUDE) {
    return GEMINI_CONTENT_SUFFIXES.some((suffix) => incomingPath.includes(suffix));
  }
  return (CONVERTER_INCOMING_PATHS[converter] ?? []).includes(incomingPath);
}

function validateRouteAuth(index: number, auth: AdvancedCustomRouteAuth | undefined): void {
  if (auth === undefined) return;
  const authType = auth.type.trim();
  if (authType === ADVANCED_CUSTOM_AUTH_TYPE_NONE) return;
  if (authType === ADVANCED_CUSTOM_AUTH_TYPE_HEADER || authType === ADVANCED_CUSTOM_AUTH_TYPE_QUERY) {
    if (auth.name.trim() === '') {
      throw new Error(`advanced_custom.advanced_routes[${index}].auth.name is required`);
    }
    if (auth.value.trim() === '') {
      throw new Error(`advanced_custom.advanced_routes[${index}].auth.value is required`);
    }
    return;
  }
  throw new Error(`advanced_custom.advanced_routes[${index}].auth.type is invalid: ${auth.type}`);
}

/** `IsAdvancedCustomConverterAllowed`. */
export function isAdvancedCustomConverterAllowed(converter: string): boolean {
  switch (converter) {
    case CONVERTER_NONE:
    case ADVANCED_CUSTOM_CONVERTER_SGLANG_RERANK:
    case CONVERTER_CLAUDE_TO_CHAT:
    case CONVERTER_CHAT_TO_CLAUDE:
    case CONVERTER_CHAT_TO_RESPONSES:
    case CONVERTER_RESPONSES_TO_CHAT:
    case CONVERTER_RESPONSES_TO_GEMINI:
    case CONVERTER_GEMINI_TO_CHAT:
    case CONVERTER_CHAT_TO_GEMINI:
    case CONVERTER_CLAUDE_TO_RESPONSES:
    case CONVERTER_GEMINI_TO_RESPONSES:
    case CONVERTER_RESPONSES_TO_CLAUDE:
    case CONVERTER_CLAUDE_TO_GEMINI:
    case CONVERTER_GEMINI_TO_CLAUDE:
      return true;
    default:
      return false;
  }
}

function endpointTypeFromIncomingPath(incomingPath: string): EndpointTypeName | null {
  switch (incomingPath) {
    case ENDPOINT_PATH_OPENAI_CHAT:
      return EndpointType.OpenAi;
    case ENDPOINT_PATH_OPENAI_RESPONSES:
      return EndpointType.OpenAiResponse;
    case ENDPOINT_PATH_OPENAI_RESPONSES_COMPACT:
      return EndpointType.OpenAiResponseCompact;
    case ENDPOINT_PATH_OPENAI_ALPHA_SEARCH:
      return EndpointType.OpenAiAlphaSearch;
    case ENDPOINT_PATH_DEEPSEEK_TOOLS_SEARCH:
      return EndpointType.DeepSeekToolsSearch;
    case ENDPOINT_PATH_DEEPSEEK_TOOLS_FETCH:
      return EndpointType.DeepSeekToolsFetch;
    case ENDPOINT_PATH_CLAUDE_MESSAGES:
      return EndpointType.Anthropic;
    case ENDPOINT_PATH_JINA_RERANK:
      return EndpointType.JinaRerank;
    case ENDPOINT_PATH_IMAGE_GENERATION:
      return EndpointType.ImageGeneration;
    case ENDPOINT_PATH_EMBEDDINGS:
      return EndpointType.Embeddings;
    default:
      return isGeminiIncomingPath(incomingPath) ? EndpointType.Gemini : null;
  }
}

function isGeminiIncomingPath(incomingPath: string): boolean {
  if (!incomingPath.startsWith('/v1beta/models/')) return false;
  return GEMINI_CONTENT_SUFFIXES.some((suffix) => incomingPath.includes(suffix));
}

function matchRouteModels(models: readonly string[] | undefined, model: string): boolean {
  const normalizedModels = normalizeRouteModels(models);
  if (normalizedModels.length === 0) return true;
  return normalizedModels.some((allowedModel) => matchRouteModelRule(allowedModel, model));
}

/**
 * Compiled route model patterns, kept for the process lifetime. Route model
 * matching runs on the request hot path, so patterns must not be recompiled per
 * request; an invalid pattern is cached as null for the same reason.
 */
const modelRegexCache = new Map<string, RegExp | null>();

function compileModelRegex(pattern: string): RegExp | null {
  const cached = modelRegexCache.get(pattern);
  if (cached !== undefined) return cached;
  let compiled: RegExp | null;
  try {
    compiled = new RegExp(pattern);
  } catch {
    compiled = null;
  }
  modelRegexCache.set(pattern, compiled);
  return compiled;
}

/**
 * `matchAdvancedCustomRouteModelRule`. The original implementation compiles with RE2 through moego/regexp,
 * whose engine differs from V8's on a handful of constructs; see
 * `validateRouteModelRule`, which rejects an unusable pattern at save time.
 */
function matchRouteModelRule(rule: string, model: string): boolean {
  if (!rule.startsWith(MODEL_REGEX_PREFIX)) return rule === model;
  const pattern = rule.slice(MODEL_REGEX_PREFIX.length);
  if (pattern === '') return false;
  const compiled = compileModelRegex(pattern);
  return compiled !== null && compiled.test(model);
}

function matchIncomingPath(configuredPath: string, requestPath: string): boolean {
  if (matchIncomingPathTemplate(configuredPath, requestPath)) return true;
  if (configuredPath.includes(':generateContent')) {
    return matchIncomingPathTemplate(
      configuredPath.replace(':generateContent', ':streamGenerateContent'),
      requestPath,
    );
  }
  return false;
}

function matchIncomingPathTemplate(configuredPath: string, requestPath: string): boolean {
  if (!configuredPath.includes(MODEL_PLACEHOLDER)) return configuredPath === requestPath;
  const parts = configuredPath.split(MODEL_PLACEHOLDER);
  if (parts.length !== 2) return false;
  if (!requestPath.startsWith(parts[0]) || !requestPath.endsWith(parts[1])) return false;
  let model = requestPath.slice(parts[0].length);
  if (parts[1] !== '') model = model.slice(0, model.length - parts[1].length);
  return model !== '' && !model.includes('/');
}
