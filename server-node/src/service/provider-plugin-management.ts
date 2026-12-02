import { createHash } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import { Readable } from 'node:stream';
import { Injectable } from '@nestjs/common';

import type { Channel } from '../../generated/sqlite';
import { CHANNEL_STATUS_ENABLED } from '../common/constants';
import { marshal, unmarshal } from '../common/json';
import { loadEnv } from '../config/env';
import { DatabaseService } from '../db/database';
import { pathEscape, queryEscape } from '../http/url-log';
import { multiKeyInfo } from '../model/channel-key';
import type { ChannelBalanceResult, ChannelBalanceWindow } from '../model/channel-balance';
import {
  normalizeLocalizedText,
  parsePluginCredential,
  pluginCredentialKeyLines,
  pluginRecord,
  type PluginCredential,
} from '../plugin-runtime/contract';
import {
  CONFIG_ADDRESS_PREFIX,
  channelConfigURL,
  channelRelayConfig,
  configAddressPath,
} from '../plugin-runtime/provider-relay-config';
import {
  ProviderRelayHooks,
  type ConvertInput,
  type ConvertedRequest,
  type PluginCredentialContext,
  type PluginHookContext,
  type ProviderHookCallOptions,
} from '../plugin-runtime/provider-relay-hooks';
import { applyEffects, decodeEffects, isProtectedHeader } from '../request-patch/effects';
import {
  openRelayWebSocket,
  runProviderRelay,
  WebSocketDialError,
  type FileSource,
  type PluginRelayClientResponse,
  type ProviderRelayDeps,
} from '../relay/upstream/provider-plugin-relay';
import { handshake } from '../relay/websocket/rfc6455';
import { PluginRuntime, type LoadedPlugin } from '../plugin-runtime/runtime';
import { parseChannelOtherSettings, parseChannelSettings, type AdvancedCustomConfig } from '../relaykit/dto/channel-settings';
import { applyHeaderOverrideValues } from '../relay/upstream/header-overrides';
import { channelRequestError, openChannelHttpStream, openChannelSocket, sendChannelHttp, type ChannelHttpMethod, type ChannelHttpResponse } from './channel-http';
import { PLUGIN_CREDENTIAL_HOOK_TIMEOUT_MS, PluginCredentialService, PluginKeyUpstreamError } from './plugin-credential';
import { loadArtifactFetchPolicy, validateArtifactTarget } from './task-artifact';
import { canonicalPluginHost, taskPluginBaseUrl, taskPluginBinding, taskPluginChannelConfig } from './task-plugin-config';

const MODEL_LIST_PATH = '/v1/models';
const MODEL_LIST_OPERATION_TIMEOUT_MS = 60_000;
const MAX_FOLLOW_UPS = 32;
const MAX_BALANCE_RESPONSE_BYTES = 1 << 20;
const MAX_HEADERS = 64;
const MAX_QUERY_PARAMETERS = 64;
const MAX_URL_BYTES = 64 << 10;
const MAX_HEADER_VALUE_BYTES = 8192;
const MAX_BALANCE_WINDOWS = 32;
const MAX_BALANCE_ERROR_RUNES = 512;
const MAX_CONVERTED_ERROR_RUNES = 4096;
const REQUEST_METHODS = new Set<ChannelHttpMethod>(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
const FORBIDDEN_HEADERS = new Set([
  'host', 'content-length', 'accept-encoding', 'connection', 'proxy-connection', 'keep-alive',
  'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade',
]);
const REQUEST_MEMBERS = new Set(['method', 'path', 'url', 'headers', 'body', 'contentType', 'state']);
const NEXT_REQUEST_MEMBERS = new Set(['method', 'path', 'url', 'headers', 'body', 'contentType', 'delayMs']);
const CONVERTED_RESULT_MEMBERS = new Set(['body', 'bodyBase64', 'contentType', 'error', 'next', 'state', 'tools']);
const BALANCE_MEMBERS = new Set(['amount', 'currency', 'unlimited', 'windows']);
const WINDOW_MEMBERS = new Set(['name', 'used', 'limit', 'unit', 'resetAt']);

export interface ProviderRelayAuth {
  type: 'none' | 'header' | 'query';
  name: string;
  value: string;
}

export interface ProviderRelayRoute {
  incomingPath: string;
  upstreamPath: string;
  converter: '' | 'none' | 'plugin';
  auth?: ProviderRelayAuth;
}

export interface ProviderPluginBalanceQueryResult {
  result: ChannelBalanceResult;
  line: string;
}

interface ManagementSession {
  channel: Channel;
  plugin: LoadedPlugin;
  baseUrl: string;
  config: Record<string, unknown>;
  proxy: string;
  allowedHosts: string[];
  transport: Pick<Channel, 'setting'>;
  signal?: AbortSignal;
}

interface PreparedPluginKey {
  index: number;
  line: string;
  credential: PluginCredential | null;
  token?: unknown;
  canRenew: boolean;
}

interface ManagementRequest {
  method?: ChannelHttpMethod;
  path?: string;
  url?: string;
  headers?: Record<string, string>;
  body?: Buffer;
  contentType?: string;
  state?: unknown;
  delayMs?: number;
}

/**
 * One AI relay request a provider plugin route serves: the request the host's
 * Advanced Custom code built (`url`, `headers`, `body`), the client path and
 * model the route matched, and the key slot the relay chose.
 */
export interface ProviderRelayInput {
  plugin: LoadedPlugin;
  /** `relaycommon.RelayInfo.RequestPath`. */
  path: string;
  /** The URL `GetRequestURL` built for the matched route. */
  url: string;
  method: string;
  model: string;
  stream: boolean;
  headers: Record<string, string>;
  body?: Buffer;
  form?: ConvertInput['form'];
  files?: Record<string, FileSource>;
  keyIndex?: number;
  keyLine?: string;
  /** The route's header auth name, whose value the plugin may not replace. */
  authHeaderName?: string;
  signal?: AbortSignal;
  /** `Adaptor.addTools` — billable tool names and their counts. */
  onTools?: (tools: Record<string, number>) => void;
}

type ConvertedResult =
  | { kind: 'body'; body: Buffer }
  | { kind: 'next'; request: ManagementRequest; state: unknown }
  | { kind: 'error'; message: string; status?: number; type?: string; code?: string };

type BalanceStep =
  | { kind: 'balance'; balance: ChannelBalanceResult }
  | { kind: 'next'; request: ManagementRequest; state: unknown }
  | { kind: 'error'; message: string };

@Injectable()
export class ProviderPluginManagementService {
  private readonly env = loadEnv();

  constructor(
    private readonly runtime: PluginRuntime,
    private readonly credentials: PluginCredentialService,
    private readonly database: DatabaseService,
  ) {}

  binding(channel: Channel): LoadedPlugin {
    return taskPluginBinding(channel, this.runtime);
  }

  /**
   * `jsplugin.Meta.ChannelRelayConfig` for a channel: the Advanced Custom
   * configuration its plugin's relay routes describe, with each `{config.<name>}`
   * upstream address replaced by the channel's own. `null` when the plugin declares
   * no relay routes, which is when a type-61 channel serves no AI relay at all.
   */
  relayRouteConfig(channel: Channel, plugin: LoadedPlugin): AdvancedCustomConfig | null {
    const other = parseChannelOtherSettings(unmarshal(channel.settings || '{}'));
    return channelRelayConfig(plugin, other.plugin_config);
  }

  staticModels(plugin: LoadedPlugin): string[] {
    const models = plugin.meta['models'];
    if (!Array.isArray(models)) return [];
    return [...new Set(models.filter((model): model is string => typeof model === 'string')
      .map((model) => model.trim())
      .filter((model) => model !== ''))];
  }

  reportsBalance(plugin: LoadedPlugin): boolean {
    return plugin.exportTypes['buildBalanceRequest'] === 'function' && plugin.exportTypes['parseBalance'] === 'function';
  }

  modelListRoute(plugin: LoadedPlugin): ProviderRelayRoute | null {
    const raw = plugin.meta['relay'];
    if (raw === undefined || raw === null) return null;
    if (!Array.isArray(raw)) throw new Error('plugin meta relay must be an array');
    const routes = raw.filter((route) => {
      if (route === null || typeof route !== 'object' || Array.isArray(route)) throw new Error('plugin relay routes must be objects');
      return (route as Record<string, unknown>)['incoming_path'] === MODEL_LIST_PATH;
    });
    if (routes.length > 1) throw new Error(`plugin has duplicate ${MODEL_LIST_PATH} relay routes`);
    if (routes.length === 0) return null;
    return this.parseRelayRoute(routes[0]);
  }

  async fetchModelList(channel: Channel, plugin: LoadedPlugin, route: ProviderRelayRoute, signal?: AbortSignal): Promise<Buffer> {
    const operationSignal = signal === undefined
      ? AbortSignal.timeout(MODEL_LIST_OPERATION_TIMEOUT_MS)
      : AbortSignal.any([signal, AbortSignal.timeout(MODEL_LIST_OPERATION_TIMEOUT_MS)]);
    const session = this.session(channel, plugin, operationSignal);
    let key: PreparedPluginKey | null = null;
    const requestSecrets: unknown[] = [];
    try {
      key = await this.selectUsableKey(session);
      const initialURL = this.routeURL(session, route);
      const converted = route.converter === 'plugin';
      let request: ManagementRequest = { method: 'GET' };
      let state: unknown = null;
      let renewed = false;
      for (let followUps = 0; ; ) {
        operationSignal.throwIfAborted();
        const prepared = await this.buildRequest(session, key, route, request, initialURL, session.baseUrl, false);
        requestSecrets.push(prepared.request.url, prepared.request.headers);
        let response: ChannelHttpResponse;
        try {
          response = await sendChannelHttp(session.transport, {
            ...prepared.request,
            signal: operationSignal,
            timeoutMs: 0,
            maxBytes: this.maxBodyBytes(),
            authorizeRedirect: (next, previous) => next.origin === previous.origin,
            validateRedirect: async (next, previous, method, hasBody) => {
              await validateArtifactTarget(next, await loadArtifactFetchPolicy(this.database));
              if (method !== 'GET' && hasBody && next.origin !== previous.origin) {
                throw new Error('model list redirect cannot replay a body to another origin');
              }
            },
          });
        } catch (error) {
          throw channelRequestError(error, key.credential === null ? key.line : '', prepared.request.url, prepared.request.headers);
        }
        if (response.status === 401 && key.canRenew && !renewed) {
          renewed = true;
          await this.renewKey(session, key);
          continue;
        }
        if (!converted) {
          if (response.status !== 200) throw new Error(`status code: ${response.status}`);
          return response.body;
        }
        let result: ConvertedResult;
        try {
          result = this.decodeConvertedResult(await this.callHook(
            session,
            'convertResponse',
            [this.modelContext(session, key, state), responseInput(response)],
            operationSignal,
          ), this.maxBodyBytes());
        } catch (error) {
          if (response.status < 200 || response.status >= 300) throw new Error(`status code: ${response.status}`);
          throw error;
        }
        if (result.kind === 'error') {
          if (result.status === 401 && key.canRenew && !renewed) {
            renewed = true;
            await this.renewKey(session, key);
            continue;
          }
          throw new PluginKeyUpstreamError(result.message, result.status, result.type, result.code);
        }
        if (result.kind === 'next') {
          followUps += 1;
          if (followUps > MAX_FOLLOW_UPS) throw new Error(`plugin chained more than ${MAX_FOLLOW_UPS} model list requests`);
          request = result.request;
          state = result.state;
          await waitDelay(request.delayMs, operationSignal);
          continue;
        }
        if (response.status < 200 || response.status >= 300) throw new Error(`status code: ${response.status}`);
        return result.body;
      }
    } catch (error) {
      throw this.safeError(error, [...this.keySecrets(session, key), ...requestSecrets]);
    }
  }

  async queryBalance(
    channel: Channel,
    plugin: LoadedPlugin,
    keyIndex: number,
    line: string,
    signal?: AbortSignal,
  ): Promise<ProviderPluginBalanceQueryResult> {
    const session = this.session(channel, plugin, signal);
    let key: PreparedPluginKey | null = null;
    const requestSecrets: unknown[] = [];
    try {
      key = await this.prepareKey(session, keyIndex, line);
      const built = await this.callHook(session, 'buildBalanceRequest', [this.balanceContext(session, key, null)], signal, false);
      let request = this.decodeRequest(built, 'buildBalanceRequest result', true);
      this.requireBalanceTarget(request);
      let state: unknown = request.state ?? null;
      let renewed = false;
      for (let followUps = 0; ; ) {
        signal?.throwIfAborted();
        const prepared = await this.buildRequest(session, key, null, request, session.baseUrl, session.baseUrl, true);
        requestSecrets.push(prepared.request.url, prepared.request.headers);
        let response: ChannelHttpResponse;
        try {
          response = await sendChannelHttp(session.transport, {
            ...prepared.request,
            signal,
            timeoutMs: 30_000,
            maxBytes: MAX_BALANCE_RESPONSE_BYTES,
            authorizeRedirect: (next) => this.allowedURL(next, session),
            validateRedirect: async (next, _previous, method, hasBody) => {
              await validateArtifactTarget(next, await loadArtifactFetchPolicy(this.database));
              if (method !== 'GET' && hasBody && !this.allowedURL(next, session)) {
                throw new Error('balance redirect cannot replay a body to an unauthorized host');
              }
            },
          });
        } catch (error) {
          throw channelRequestError(error, key.credential === null ? key.line : '', prepared.request.url, prepared.request.headers);
        }
        if (response.status === 401 && key.canRenew && !renewed) {
          renewed = true;
          await this.renewKey(session, key);
          continue;
        }
        const parsed = this.decodeBalanceStep(await this.callHook(
          session,
          'parseBalance',
          [this.balanceContext(session, key, state), responseInput(response)],
          signal,
          false,
        ));
        if (parsed.kind === 'error') throw new Error(parsed.message);
        if (parsed.kind === 'balance') return { result: parsed.balance, line: key.line };
        followUps += 1;
        if (followUps > MAX_FOLLOW_UPS) throw new Error(`plugin chained more than ${MAX_FOLLOW_UPS} balance requests`);
        request = parsed.request;
        this.requireBalanceTarget(request);
        state = parsed.state;
        await waitDelay(request.delayMs, signal);
      }
    } catch (error) {
      throw this.safeError(error, [...this.keySecrets(session, key), ...requestSecrets]);
    }
  }

  /**
   * `providerplugin.Adaptor.DoRequest` for one AI relay request: `convertRequest`
   * turns the request the host's Advanced Custom code built into the upstream
   * request, `prepareRequest` may patch it, and the chain of upstream requests
   * then produces the reply the client gets. The plugin speaks the client
   * protocol, so the reply is passed through without further conversion.
   */
  async relay(channel: Channel, input: ProviderRelayInput): Promise<Response> {
    const session = this.session(channel, input.plugin, input.signal);
    const key = input.keyLine === undefined
      ? await this.selectUsableKey(session)
      : await this.prepareKey(session, input.keyIndex ?? 0, input.keyLine);
    const limits = { maxBodyBytes: this.maxBodyBytes(), maxEventBytes: streamLimitBytes(this.env) };
    const hooks = new ProviderRelayHooks(this.runtime, limits);
    const options: ProviderHookCallOptions = {
      signal: input.signal,
      baseUrl: session.baseUrl,
      allowedHosts: session.allowedHosts,
      proxy: session.proxy,
    };
    const hookContext = (): PluginHookContext => ({
      baseUrl: session.baseUrl,
      path: input.path,
      config: session.config,
      ...(key.token === undefined ? {} : { token: key.token }),
    });
    const credentialContext = (): PluginCredentialContext => ({
      baseUrl: session.baseUrl,
      ...(key.credential === null ? { apiKey: key.line } : { credential: key.credential.data ?? null }),
      config: session.config,
      ...(key.token === undefined ? {} : { token: key.token }),
    });
    const protectedHeaders = [
      ...Object.keys(key.credential?.headers ?? {}).map((name) => name.trim().toLowerCase()),
      ...(input.authHeaderName === undefined ? [] : [input.authHeaderName.trim().toLowerCase()]),
    ];
    const secrets = [...this.keySecrets(session, key)];
    if (key.credential !== null) {
      // `Adaptor.SetupRequestHeader` for a credential line: its headers and query
      // replace the API key, so the route's `Bearer <credential>` must not go out.
      const target = new URL(input.url);
      for (const [name, value] of Object.entries(key.credential.query ?? {})) target.searchParams.set(name, value);
      input.url = target.toString();
      const headers: Record<string, string> = {};
      for (const [name, value] of Object.entries(input.headers)) {
        const lower = name.trim().toLowerCase();
        if (lower === 'authorization' || lower === (input.authHeaderName ?? '').toLowerCase()) continue;
        headers[name] = value;
      }
      for (const [name, value] of Object.entries(key.credential.headers ?? {})) headers[name.trim()] = value;
      input.headers = headers;
    }
    try {
      const deps: ProviderRelayDeps = {
        plugin: input.plugin,
        hooks,
        limits,
        clientMethod: input.method,
        clientStream: input.stream,
        originModel: input.model,
        requestPath: input.path,
        files: input.files,
        protectedHeaders,
        callOptions: () => options,
        baseHeaders: () => input.headers,
        hookContext,
        credentialContext,
        canRenew: () => key.canRenew,
        renew: async () => {
          try {
            await this.renewKey(session, key);
            return true;
          } catch {
            return false;
          }
        },
        addTools: (tools) => input.onTools?.(tools ?? {}),
        resolveURL: (target) => relayTargetURL(session, input.url, target),
        dialWebSocket: async (request) => {
          const target = new URL(relayTargetURL(session, input.url, { path: request.path, url: request.url }));
          if (!this.allowedURL(target, session)) throw new Error(`plugin request url ${target.origin} is not allowed for this channel`);
          target.protocol = target.protocol === 'https:' || target.protocol === 'wss:' ? 'wss:' : 'ws:';
          const headers: Record<string, string> = {};
          for (const [name, value] of Object.entries(input.headers)) {
            if (name.trim().toLowerCase() === 'content-type') continue;
            headers[name] = value;
          }
          for (const [name, value] of Object.entries(request.headers ?? {})) headers[name.trim()] = value;
          const signed = await hooks.signRequest(input.plugin, credentialContext(), 'GET', target.toString(), headers, createHash('sha256').update(Buffer.alloc(0)).digest('hex'), options);
          for (const [name, value] of Object.entries(signed.headers ?? {})) headers[name.trim()] = value;
          if (Object.keys(signed.query ?? {}).length > 0) {
            for (const [name, value] of Object.entries(signed.query ?? {})) target.searchParams.set(name, value);
          }
          const secretsOfDial = [target.toString(), headers];
          secrets.push(...secretsOfDial);
          const { socket, path } = await openChannelSocket(session.transport, target.toString(), input.signal);
          try {
            return await handshake(socket, { url: target, path }, {
              headers,
              protocols: request.protocols,
              maxMessageBytes: limits.maxEventBytes,
              signal: input.signal,
            });
          } catch (error) {
            const status = /status code: (\d{3})/.exec(error instanceof Error ? error.message : '');
            throw new WebSocketDialError(error instanceof Error ? error.message : String(error), status === null ? 502 : Number(status[1]));
          }
        },
        send: async (request) => {
          const response = await openChannelHttpStream(session.transport, {
            method: request.method as ChannelHttpMethod,
            url: request.url,
            headers: request.headers,
            ...(request.body === null ? {} : { body: request.body }),
            signal: input.signal,
            timeoutMs: 0,
            authorizeRedirect: (next, previous) => next.origin === previous.origin,
            validateRedirect: async (next, previous, method, hasBody) => {
              await validateArtifactTarget(next, await loadArtifactFetchPolicy(this.database));
              if (method !== 'GET' && hasBody && next.origin !== previous.origin) {
                throw new Error('relay redirect cannot replay a body to another origin');
              }
            },
          });
          secrets.push(request.url, request.headers);
          return { status: response.status, headers: firstHeaderValues(response.headers), stream: response.stream };
        },
      };
      const first = await hooks.convertRequest(input.plugin, hookContext(), {
        path: input.path,
        ...(input.form === undefined ? { body: input.body } : { form: input.form }),
        model: input.model,
        stream: input.stream,
      }, options);
      if (first.webSocket !== undefined) {
        return relayFetchResponse(await openRelayWebSocket(deps, first));
      }
      const step: ConvertedRequest = { ...first };
      let headerEffects: unknown[] | undefined;
      if (step.body !== undefined && step.form === undefined && step.file === undefined && isJsonBody(step.body)) {
        const target = relayTargetURL(session, input.url, step);
        const prepared = await hooks.prepareRequest(input.plugin, hookContext(), {
          path: input.path,
          upstreamPath: `${new URL(target).pathname}${new URL(target).search}`,
          model: input.model,
          stream: input.stream,
          body: step.body,
          headers: input.headers,
        }, options);
        if (prepared.path !== undefined || prepared.url !== undefined) {
          step.path = prepared.path;
          step.url = prepared.url;
        }
        if (prepared.effects !== undefined) {
          const effects = decodeEffects(prepared.effects);
          const headers = { ...input.headers };
          const before = step.body;
          const applied = applyEffects(before, headers, effects, {
            maxBodyBytes: limits.maxBodyBytes,
            protectedHeader: (name) => isRelayProtectedHeader(name, protectedHeaders),
          });
          assertSameBillingFields(before, applied.body ?? Buffer.alloc(0));
          step.body = applied.body;
          input.headers = headers;
          headerEffects = effects.filter((effect) => effect.type === 'header.patch');
        }
      }
      deps.headerEffects = headerEffects;
      const reply = await runProviderRelay(deps, step);
      return relayFetchResponse(reply);
    } catch (error) {
      throw this.safeError(error, secrets);
    }
  }

  private session(channel: Channel, plugin: LoadedPlugin, signal?: AbortSignal): ManagementSession {
    const baseUrl = taskPluginBaseUrl(channel, plugin);
    const other = parseChannelOtherSettings(unmarshal(channel.settings || '{}'));
    const config = taskPluginChannelConfig(plugin, other.plugin_config);
    const modern = pluginRecord(unmarshal(channel.settings || '{}'));
    const legacy = pluginRecord(unmarshal(channel.setting || '{}'));
    const settings = parseChannelSettings({ ...legacy, ...modern });
    const rawAllowedHosts = plugin.meta['allowedHosts'];
    const allowedHosts = Array.isArray(rawAllowedHosts)
      ? rawAllowedHosts.filter((host): host is string => typeof host === 'string')
      : [];
    return {
      channel,
      plugin,
      baseUrl,
      config,
      proxy: settings.proxy,
      allowedHosts,
      transport: { setting: marshal({ ...legacy, ...modern }) },
      signal,
    };
  }

  private parseRelayRoute(value: unknown): ProviderRelayRoute {
    const route = resultRecord(value, 'relay route');
    allowedMembers(route, 'relay route', ['incoming_path', 'upstream_path', 'converter', 'models', 'auth', 'pass_through_body_enabled']);
    const upstreamPath = optionalString(route['upstream_path'], 'relay upstream_path').trim();
    if (upstreamPath === '') throw new Error('relay upstream_path is required');
    if (upstreamPath.includes('{model}')) throw new Error(`relay upstream_path must not contain {model} for ${MODEL_LIST_PATH}`);
    if (route['models'] !== undefined && route['models'] !== null &&
      (!Array.isArray(route['models']) || route['models'].length > 0)) {
      throw new Error(`relay models must be empty for ${MODEL_LIST_PATH}`);
    }
    if (route['pass_through_body_enabled'] !== undefined &&
      (typeof route['pass_through_body_enabled'] !== 'boolean' || route['pass_through_body_enabled'])) {
      throw new Error(`relay pass_through_body_enabled must be false for ${MODEL_LIST_PATH}`);
    }
    const converter = optionalString(route['converter'], 'relay converter').trim();
    if (converter !== '' && converter !== 'none' && converter !== 'plugin') {
      throw new Error(`relay converter ${converter} does not support ${MODEL_LIST_PATH}`);
    }
    const result: ProviderRelayRoute = { incomingPath: MODEL_LIST_PATH, upstreamPath, converter };
    if (route['auth'] !== undefined && route['auth'] !== null) {
      if (typeof route['auth'] !== 'object' || Array.isArray(route['auth'])) throw new Error('relay auth must be an object');
      const auth = resultRecord(route['auth'], 'relay auth');
      allowedMembers(auth, 'relay auth', ['type', 'name', 'value']);
      const type = optionalString(auth['type'], 'relay auth type').trim();
      const name = optionalString(auth['name'], 'relay auth name').trim();
      const authValue = optionalString(auth['value'], 'relay auth value');
      if (type === 'none') result.auth = { type, name: '', value: '' };
      else if (type === 'header' || type === 'query') {
        if (name === '' || authValue.trim() === '') throw new Error('relay auth name and value are required');
        if (type === 'header') validateHeader(name, authValue);
        else validateQueryEntry(name, authValue);
        result.auth = { type, name, value: authValue };
      } else throw new Error(`invalid relay auth type ${type}`);
    }
    return result;
  }

  private async selectUsableKey(session: ManagementSession): Promise<PreparedPluginKey> {
    const lines = pluginCredentialKeyLines(session.channel.key, multiKeyInfo(session.channel.channel_info).isMultiKey);
    if (lines.length === 0) return this.prepareKey(session, 0, '');
    const statuses = multiKeyInfo(session.channel.channel_info).statuses;
    for (const [index, original] of lines.entries()) {
      if (statuses[index] !== undefined && statuses[index] !== CHANNEL_STATUS_ENABLED) continue;
      const credential = parsePluginCredential(original);
      if (credential === null) {
        const line = original.trim();
        if (line !== '') return this.prepareKey(session, index, line);
        continue;
      }
      if (credential.plugin !== session.plugin.key || credential.needs_login === true) continue;
      const line = await this.credentials.freshLine(session.channel, index, original, session.plugin, session.signal);
      const fresh = parsePluginCredential(line);
      if (fresh === null || fresh.plugin !== session.plugin.key || fresh.needs_login === true) {
        throw new Error('refreshed key is not a usable plugin credential');
      }
      return this.prepareKey(session, index, line);
    }
    throw new Error('channel has no usable key');
  }

  private async prepareKey(session: ManagementSession, index: number, line: string): Promise<PreparedPluginKey> {
    const credential = parsePluginCredential(line);
    if (credential !== null && credential.plugin !== session.plugin.key) {
      throw new Error('channel credential belongs to another plugin');
    }
    const key: PreparedPluginKey = {
      index,
      line,
      credential,
      canRenew: credential === null
        ? session.plugin.exportTypes['exchangeKey'] === 'function'
        : session.plugin.exportTypes['refresh'] === 'function',
    };
    if (credential === null && key.canRenew) {
      key.token = await this.credentials.pluginKeyToken(
        session.plugin, session.channel.id, line, session.config, session.baseUrl, session.proxy, session.signal,
      );
    }
    return key;
  }

  private async renewKey(session: ManagementSession, key: PreparedPluginKey): Promise<void> {
    if (!key.canRenew) throw new Error('plugin key cannot be renewed');
    if (key.credential !== null) {
      const line = await this.credentials.refresh(session.channel.id, key.index, key.line, session.signal);
      const credential = parsePluginCredential(line);
      if (credential === null || credential.plugin !== session.plugin.key || credential.needs_login === true) {
        throw new Error('refreshed key is not a usable plugin credential');
      }
      key.line = line;
      key.credential = credential;
      return;
    }
    this.credentials.invalidatePluginKeyToken(
      session.plugin, session.channel.id, key.line, session.config, session.baseUrl, key.token,
    );
    key.token = await this.credentials.pluginKeyToken(
      session.plugin, session.channel.id, key.line, session.config, session.baseUrl, session.proxy, session.signal,
    );
  }

  private routeURL(session: ManagementSession, route: ProviderRelayRoute): string {
    const target = route.upstreamPath.startsWith('/')
      ? joinPath(session.baseUrl, route.upstreamPath)
      : this.routeTarget(session, route.upstreamPath);
    return validateAbsoluteURL(target.toString(), 'relay upstream_path').toString();
  }

  private routeTarget(session: ManagementSession, upstreamPath: string): string {
    const template = configAddressPath(upstreamPath);
    if (template === null) {
      if (!upstreamPath.trim().startsWith(CONFIG_ADDRESS_PREFIX)) return upstreamPath;
      throw new Error('invalid relay upstream_path config template');
    }
    const name = template.name;
    const schema = pluginRecord(pluginRecord(session.plugin.meta['channelConfig'])['properties'])[name];
    if (pluginRecord(schema)['format'] !== 'url') throw new Error(`relay upstream_path names non-URL config field ${name}`);
    const address = channelConfigURL(session.config, name);
    const base = address === '' ? session.baseUrl : address;
    const suffix = template.rest;
    if (suffix === '') return base;
    return joinPath(base, suffix).toString();
  }

  private async buildRequest(
    session: ManagementSession,
    key: PreparedPluginKey,
    route: ProviderRelayRoute | null,
    request: ManagementRequest,
    initialURL: string,
    pathBase: string,
    balance: boolean,
  ): Promise<{ request: { method: ChannelHttpMethod; url: string; headers: Record<string, string>; body?: Buffer } }> {
    let target: URL;
    if (request.url !== undefined) target = validateAbsoluteURL(request.url, 'plugin request url');
    else if (request.path !== undefined) target = joinPath(pathBase, request.path);
    else {
      if (balance) throw new Error('balance request needs a path or url');
      target = new URL(initialURL);
    }
    if (balance) this.allowedURL(target, session);
    const headers = new Headers();
    if (route !== null && key.credential === null) this.applyRouteAuth(route, key.line, target, headers);
    if (request.body !== undefined) headers.set('Content-Type', request.contentType ?? 'application/json');
    const protectedHeaders = new Set(['content-type']);
    if (key.credential !== null) {
      for (const name of Object.keys(key.credential.headers ?? {})) protectedHeaders.add(name.trim().toLowerCase());
    } else if (route !== null && route.auth === undefined) protectedHeaders.add('authorization');
    else if (route?.auth?.type === 'header') protectedHeaders.add(route.auth.name.toLowerCase());
    for (const [name, value] of Object.entries(request.headers ?? {})) {
      validateHeader(name, value);
      if (protectedHeaders.has(name.trim().toLowerCase())) throw new Error(`plugin request header ${name} is set by the host`);
      headers.set(name.trim(), value);
    }
    if (key.credential !== null) {
      const credentialHeaders = key.credential.headers ?? {};
      validateHeaders(credentialHeaders, 'credential headers');
      for (const [name, value] of Object.entries(credentialHeaders)) headers.set(name.trim(), value);
    }
    try {
      applyHeaderOverrideValues(headers, headerOverrideValue(session.channel), key.credential === null ? key.line : '');
    } catch (error) {
      throw this.safeError(error, this.keySecrets(session, key));
    }
    if (key.credential !== null) {
      const query = key.credential.query ?? {};
      validateQuery(query, 'credential query');
      for (const [name, value] of Object.entries(query)) target.searchParams.set(name, value);
    }
    const method = request.method ?? (request.body === undefined ? 'GET' : 'POST');
    if (session.plugin.exportTypes['signRequest'] === 'function') {
      const input = {
        method,
        url: target.toString(),
        headers: Object.fromEntries(headers.entries()),
        bodySha256: createHash('sha256').update(request.body ?? Buffer.alloc(0)).digest('hex'),
      };
      const signed = resultRecord(await this.callHook(
        session,
        'signRequest',
        [this.credentialContext(session, key), input],
        session.signal,
      ), 'signRequest result');
      allowedMembers(signed, 'signRequest result', ['headers', 'query']);
      const signedHeaders = stringMap(signed['headers'], 'signRequest result headers');
      validateHeaders(signedHeaders, 'signRequest result headers');
      for (const [name, value] of Object.entries(signedHeaders)) headers.set(name.trim(), value);
      const signedQuery = stringMap(signed['query'], 'signRequest result query');
      validateQuery(signedQuery, 'signRequest result query');
      for (const [name, value] of Object.entries(signedQuery)) target.searchParams.set(name, value);
    }
    return {
      request: {
        method,
        url: target.toString(),
        headers: Object.fromEntries(headers.entries()),
        ...(request.body === undefined ? {} : { body: request.body }),
      },
    };
  }

  private applyRouteAuth(route: ProviderRelayRoute, apiKey: string, target: URL, headers: Headers): void {
    const auth = route.auth;
    if (auth === undefined) {
      headers.set('Authorization', `Bearer ${apiKey}`);
      return;
    }
    headers.delete('Authorization');
    if (auth.type === 'none') return;
    const value = auth.value.replaceAll('{api_key}', apiKey);
    if (auth.type === 'query') target.searchParams.set(auth.name, value);
    else headers.set(auth.name, value);
  }

  private allowedURL(url: URL, session: ManagementSession): boolean {
    if (canonicalPluginHost(url) === canonicalPluginHost(new URL(session.baseUrl))) return true;
    return session.allowedHosts.some((host) => {
      try {
        return canonicalPluginHost(url) === canonicalPluginHost(new URL(`${url.protocol}//${host.trim()}`));
      } catch {
        return false;
      }
    });
  }

  private modelContext(session: ManagementSession, key: PreparedPluginKey, state: unknown): Record<string, unknown> {
    return {
      baseUrl: session.baseUrl,
      path: MODEL_LIST_PATH,
      config: session.config,
      ...(key.token === undefined ? {} : { token: key.token }),
      state: state ?? null,
    };
  }

  private credentialContext(session: ManagementSession, key: PreparedPluginKey): Record<string, unknown> {
    return {
      baseUrl: session.baseUrl,
      ...(key.credential === null ? { apiKey: key.line } : { credential: key.credential.data ?? null }),
      config: session.config,
      ...(key.token === undefined ? {} : { token: key.token }),
    };
  }

  private balanceContext(session: ManagementSession, key: PreparedPluginKey, state: unknown): Record<string, unknown> {
    return { ...this.credentialContext(session, key), state: state ?? null };
  }

  private async callHook(
    session: ManagementSession,
    hook: string,
    args: unknown[],
    signal?: AbortSignal,
    allowFetch = false,
  ): Promise<unknown> {
    return this.runtime.call(session.plugin, hook, args[0], {
      hook,
      input: args[0],
      hookArgs: args,
      baseUrl: session.baseUrl,
      allowedHosts: session.allowedHosts,
      proxy: session.proxy,
      tlsInsecureSkipVerify: false,
      signal: signal ?? session.signal,
      timeoutMs: PLUGIN_CREDENTIAL_HOOK_TIMEOUT_MS,
      allowFetch,
    });
  }

  private decodeConvertedResult(value: unknown, maxBodyBytes: number): ConvertedResult {
    const result = resultRecord(value, 'convertResponse result');
    allowedMembers(result, 'convertResponse result', [...CONVERTED_RESULT_MEMBERS]);
    if (Object.hasOwn(result, 'error') && result['error'] !== null && result['error'] !== undefined) {
      if (Object.keys(result).length !== 1) throw new Error('convertResponse result error must be the only member');
      return { kind: 'error', ...this.converterError(result['error']) };
    }
    if (Object.hasOwn(result, 'next')) {
      allowedMembers(result, 'convertResponse result', ['next', 'state', 'tools']);
      validateTools(result['tools']);
      return {
        kind: 'next',
        request: this.decodeRequest(result['next'], 'convertResponse next request', false),
        state: decodeState(result['state']),
      };
    }
    allowedMembers(result, 'convertResponse result', ['body', 'bodyBase64', 'contentType', 'tools']);
    validateTools(result['tools']);
    const hasBody = Object.hasOwn(result, 'body') && result['body'] !== null && result['body'] !== undefined;
    const hasBase64 = Object.hasOwn(result, 'bodyBase64') && result['bodyBase64'] !== null && result['bodyBase64'] !== undefined;
    if (hasBody === hasBase64) throw new Error('convertResponse result requires exactly one of body or bodyBase64');
    optionalContentType(result['contentType']);
    let body: Buffer;
    if (hasBase64) {
      const encoded = optionalString(result['bodyBase64'], 'convertResponse result bodyBase64');
      body = decodeBase64(encoded);
    } else {
      const value = result['body'];
      body = Buffer.from(typeof value === 'string' ? value : marshal(value), 'utf8');
    }
    if (body.length > maxBodyBytes) throw new Error('convertResponse result body exceeds the request body limit');
    return { kind: 'body', body };
  }

  private converterError(value: unknown): { message: string; status?: number; type?: string; code?: string } {
    const error = resultRecord(value, 'converter error');
    allowedMembers(error, 'converter error', ['status', 'message', 'type', 'code']);
    const message = optionalString(error['message'], 'converter error message');
    if (message.trim() === '') throw new Error('converter error message must be non-empty');
    const type = truncateRunes(optionalString(error['type'], 'converter error type'), 256);
    const code = truncateRunes(optionalString(error['code'], 'converter error code'), 256);
    const status = error['status'] === undefined || error['status'] === null
      ? undefined
      : integer(error['status'], 'converter error status');
    if (status !== undefined && (status < 400 || status > 599)) throw new Error('converter error status must be between 400 and 599');
    return {
      message: truncateRunes(message, MAX_CONVERTED_ERROR_RUNES),
      ...(status === undefined ? {} : { status }),
      ...(type === '' ? {} : { type }),
      ...(code === '' ? {} : { code }),
    };
  }

  private decodeRequest(value: unknown, subject: string, initial: boolean): ManagementRequest {
    const object = resultRecord(value, subject);
    allowedMembers(object, subject, [...(initial ? REQUEST_MEMBERS : NEXT_REQUEST_MEMBERS)]);
    const request: ManagementRequest = {};
    if (object['method'] !== undefined && object['method'] !== null) {
      const method = optionalString(object['method'], `${subject} method`).trim().toUpperCase();
      if (!REQUEST_METHODS.has(method as ChannelHttpMethod)) throw new Error(`${subject} method is invalid`);
      request.method = method as ChannelHttpMethod;
    }
    if (object['path'] !== undefined && object['path'] !== null) {
      request.path = optionalString(object['path'], `${subject} path`);
      validatePath(request.path);
    }
    if (object['url'] !== undefined && object['url'] !== null) {
      request.url = optionalString(object['url'], `${subject} url`);
      validateAbsoluteURL(request.url, `${subject} url`);
    }
    if (request.path !== undefined && request.url !== undefined) throw new Error(`${subject} must not have both path and url`);
    request.headers = stringMap(object['headers'], `${subject} headers`);
    validateHeaders(request.headers, `${subject} headers`);
    if (Object.hasOwn(object, 'body') && object['body'] !== undefined) {
      const body = typeof object['body'] === 'string' ? object['body'] : marshal(object['body']);
      if (Buffer.byteLength(body) > this.maxBodyBytes()) throw new Error(`${subject} body exceeds the request body limit`);
      request.body = Buffer.from(body, 'utf8');
    }
    if (object['contentType'] !== undefined && object['contentType'] !== null) {
      request.contentType = optionalContentType(object['contentType']);
    }
    if (initial) request.state = decodeState(object['state']);
    else if (object['delayMs'] !== undefined && object['delayMs'] !== null) {
      request.delayMs = integer(object['delayMs'], `${subject} delayMs`);
      if (request.delayMs < 0 || request.delayMs > 10_000) throw new Error(`${subject} delayMs must be between 0 and 10000`);
    }
    if (request.body !== undefined && (request.method === 'GET' || request.method === 'HEAD')) {
      throw new Error(`${subject} GET and HEAD requests cannot have a body`);
    }
    return request;
  }

  private requireBalanceTarget(request: ManagementRequest): void {
    if (request.path === undefined && request.url === undefined) throw new Error('balance request needs a path or url');
  }

  private decodeBalanceStep(value: unknown): BalanceStep {
    const result = resultRecord(value, 'parseBalance result');
    if (Object.hasOwn(result, 'error') && result['error'] !== null && result['error'] !== undefined) {
      if (Object.keys(result).length !== 1) throw new Error('parseBalance result error must be the only member');
      const message = balanceErrorMessage(result['error']);
      return { kind: 'error', message };
    }
    if (Object.hasOwn(result, 'next')) {
      allowedMembers(result, 'parseBalance result', ['next', 'state']);
      return {
        kind: 'next',
        request: this.decodeRequest(result['next'], 'parseBalance next request', false),
        state: decodeState(result['state']),
      };
    }
    return { kind: 'balance', balance: decodeBalance(result) };
  }

  private keySecrets(session: ManagementSession, key: PreparedPluginKey | null): unknown[] {
    const secrets: unknown[] = [session.channel.key, headerOverrideValue(session.channel), session.config];
    const multiKey = multiKeyInfo(session.channel.channel_info).isMultiKey;
    for (const line of pluginCredentialKeyLines(session.channel.key, multiKey)) {
      secrets.push(line);
      try {
        const credential = parsePluginCredential(line);
        if (credential !== null) secrets.push(credential);
      } catch {}
    }
    if (key === null) return secrets;
    secrets.push(key.line, key.token, key.credential === null ? null : marshal(key.credential));
    return secrets;
  }

  private safeError(error: unknown, secrets: unknown[]): Error {
    let message = error instanceof Error ? error.message : String(error);
    const values = new Set<string>();
    collectStrings(secrets, values);
    for (const secret of values) {
      if (secret.trim() === '') continue;
      const escaped = queryEscape(secret);
      for (const spelling of new Set([secret, escaped, escaped.replaceAll('+', '%20'), pathEscape(secret)])) {
        if (spelling !== '') message = message.replaceAll(spelling, '[REDACTED]');
      }
    }
    const safeMessage = truncateRunes(message || 'plugin management request failed', MAX_CONVERTED_ERROR_RUNES);
    if (error instanceof PluginKeyUpstreamError) {
      return new PluginKeyUpstreamError(safeMessage, error.status, error.type, error.code);
    }
    return new Error(safeMessage);
  }

  private maxBodyBytes(): number {
    return bodyLimitBytes(this.env.relay.maxRequestBodyMb);
  }
}

function resultRecord(value: unknown, subject: string): Record<string, any> {  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${subject} must be an object`);
  return value as Record<string, any>;
}

function allowedMembers(object: Record<string, unknown>, subject: string, allowed: readonly string[]): void {
  const members = new Set(allowed);
  for (const name of Object.keys(object)) {
    if (!members.has(name)) throw new Error(`${subject} has unknown member ${name}`);
  }
}

function optionalString(value: unknown, subject: string): string {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw new Error(`${subject} must be a string`);
  return value;
}

function stringMap(value: unknown, subject: string): Record<string, string> {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error(`${subject} must be an object`);
  const object = value as Record<string, unknown>;
  const result: Record<string, string> = {};
  for (const [name, item] of Object.entries(object)) {
    if (typeof item !== 'string') throw new Error(`${subject} values must be strings`);
    result[name] = item;
  }
  return result;
}

function integer(value: unknown, subject: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value)) throw new Error(`${subject} must be an integer`);
  return value;
}

function finiteNumber(value: unknown, subject: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`${subject} must be a finite number`);
  return value;
}

function validateHeader(name: string, value: string): void {
  const trimmed = name.trim();
  if (name !== trimmed || !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(trimmed) || FORBIDDEN_HEADERS.has(trimmed.toLowerCase())) {
    throw new Error('invalid or forbidden plugin request header');
  }
  if (/[\r\n\0]/.test(value) || Buffer.byteLength(value) > MAX_HEADER_VALUE_BYTES) {
    throw new Error('invalid or oversized plugin request header value');
  }
}

function validateHeaders(headers: Record<string, string>, subject: string): void {
  if (Object.keys(headers).length > MAX_HEADERS) throw new Error(`${subject} allows at most ${MAX_HEADERS} headers`);
  for (const [name, value] of Object.entries(headers)) validateHeader(name, value);
}

function validateQueryEntry(name: string, value: string): void {
  if (name.trim() === '' || Buffer.byteLength(name) > 256 || Buffer.byteLength(value) > MAX_HEADER_VALUE_BYTES || /[\u0000-\u001f\u007f-\u009f]/.test(name + value)) {
    throw new Error('invalid or oversized plugin query parameter');
  }
}

function validateQuery(query: Record<string, string>, subject: string): void {
  if (Object.keys(query).length > MAX_QUERY_PARAMETERS) throw new Error(`${subject} allows at most ${MAX_QUERY_PARAMETERS} parameters`);
  for (const [name, value] of Object.entries(query)) validateQueryEntry(name, value);
}

function validatePath(path: string): void {
  if (!path.startsWith('/') || path.startsWith('//') || path.includes('#') || /[\\\u0000-\u001f\u007f-\u009f]/.test(path)) {
    throw new Error('plugin request path must start with a single / and have no scheme, host, fragment or .. segment');
  }
  try { new URL(path, 'http://plugin.invalid'); } catch { throw new Error('invalid plugin request path'); }
  let decoded: string;
  try { decoded = decodeURIComponent(path.split('?', 1)[0]); } catch { throw new Error('invalid plugin request path encoding'); }
  for (const segment of decoded.split('/')) {
    if (segment === '..') throw new Error('plugin request path must not contain .. segments');
  }
}

function validateAbsoluteURL(value: string, subject: string): URL {
  if (Buffer.byteLength(value) > MAX_URL_BYTES || /[\s#\u0000-\u001f\u007f-\u009f]/.test(value)) {
    throw new Error(`${subject} must be an absolute HTTP(S) URL without credentials or fragment`);
  }
  let url: URL;
  try { url = new URL(value); } catch { throw new Error(`${subject} must be an absolute HTTP(S) URL`); }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.hostname === '' || url.username !== '' || url.password !== '') {
    throw new Error(`${subject} must be an absolute HTTP(S) URL without credentials or fragment`);
  }
  return url;
}

function joinPath(base: string, path: string): URL {
  validatePath(path);
  const target = new URL(validateAbsoluteURL(base, 'base URL'));
  const relative = new URL(path, target.origin);
  target.pathname = `${target.pathname.replace(/\/+$/, '')}/${relative.pathname.replace(/^\/+/, '')}`;
  target.search = relative.search;
  target.hash = '';
  return target;
}

function optionalContentType(value: unknown): string {
  const contentType = optionalString(value, 'contentType');
  if (/[\r\n\0]/.test(contentType)) throw new Error('contentType must be a single-line string');
  return contentType;
}

function decodeState(value: unknown): unknown {
  const state = value ?? null;
  if (Buffer.byteLength(marshal(state)) > loadStateLimitBytes()) throw new Error('plugin state exceeds the configured limit');
  return state;
}

function decodeBase64(value: string): Buffer {
  if (value.length % 4 !== 0 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
    throw new Error('bodyBase64 must be strict standard base64');
  }
  const body = Buffer.from(value, 'base64');
  if (body.toString('base64') !== value) throw new Error('bodyBase64 must be strict standard base64');
  return body;
}

function responseInput(response: ChannelHttpResponse): Record<string, unknown> {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(response.headers)) {
    if (value !== undefined) headers[name] = Array.isArray(value) ? value[0] ?? '' : value;
  }
  const contentType = (headers['content-type'] ?? '').split(';', 1)[0].trim().toLowerCase();
  const text = contentType === 'application/json' || contentType === 'application/xml' ||
    contentType === 'application/x-ndjson' || contentType === 'application/x-www-form-urlencoded' ||
    contentType.startsWith('text/') || contentType.endsWith('+json') || contentType.endsWith('+xml');
  if (text) return { status: response.status, headers, body: response.body.toString('utf8') };
  if (contentType === '') {
    const decoded = response.body.toString('utf8');
    if (Buffer.from(decoded, 'utf8').equals(response.body)) return { status: response.status, headers, body: decoded };
  }
  return { status: response.status, headers, bodyBase64: response.body.toString('base64') };
}

function decodeBalance(value: unknown): ChannelBalanceResult {
  const object = resultRecord(value, 'parseBalance result');
  allowedMembers(object, 'parseBalance result', [...BALANCE_MEMBERS]);
  const result: ChannelBalanceResult = { amount: null, currency: '', unlimited: false, windows: [] };
  if (Object.hasOwn(object, 'amount') && object['amount'] !== null) {
    result.amount = finiteNumber(object['amount'], 'balance amount');
  }
  result.currency = optionalString(object['currency'], 'balance currency').trim().toUpperCase();
  if (result.amount !== null && !/^[A-Z]{3}$/.test(result.currency)) throw new Error('balance currency must be a three-letter code with an amount');
  if (result.currency !== '' && !/^[A-Z]{3}$/.test(result.currency)) throw new Error('balance currency must be a three-letter code');
  if (Object.hasOwn(object, 'unlimited') && object['unlimited'] !== null) {
    if (typeof object['unlimited'] !== 'boolean') throw new Error('balance unlimited must be a boolean');
    result.unlimited = object['unlimited'];
  }
  if (Object.hasOwn(object, 'windows') && object['windows'] !== null) {
    if (!Array.isArray(object['windows']) || object['windows'].length > MAX_BALANCE_WINDOWS) {
      throw new Error(`balance windows must be an array of at most ${MAX_BALANCE_WINDOWS} windows`);
    }
    result.windows = object['windows'].map((window, index) => decodeBalanceWindow(window, index));
  }
  if (result.amount === null && !result.unlimited && result.windows.length === 0) {
    throw new Error('balance result must have an amount, unlimited or windows');
  }
  return result;
}

function decodeBalanceWindow(value: unknown, index: number): ChannelBalanceWindow {
  const object = resultRecord(value, `balance windows[${index}]`);
  const subject = `balance windows[${index}]`;
  allowedMembers(object, subject, [...WINDOW_MEMBERS]);
  const name = normalizeLocalizedText(object['name'], `${subject} name`, 512);
  if (Object.keys(name).length === 0) throw new Error(`${subject} name is required`);
  const used = finiteNumber(object['used'], `${subject} used`);
  const limit = finiteNumber(object['limit'], `${subject} limit`);
  const unit = optionalString(object['unit'], `${subject} unit`);
  if (Buffer.byteLength(unit) > 32 || /[\u0000-\u001f\u007f-\u009f]/.test(unit)) throw new Error(`${subject} unit must be a short string`);
  const resetAt = object['resetAt'] === undefined || object['resetAt'] === null
    ? 0
    : integer(object['resetAt'], `${subject} resetAt`);
  if (!Number.isSafeInteger(resetAt)) throw new Error(`${subject} resetAt must be a safe integer`);
  if (resetAt < 0) throw new Error(`${subject} resetAt must be unix seconds`);
  return { name, used, limit, ...(unit === '' ? {} : { unit }), ...(resetAt === 0 ? {} : { resetAt }) };
}

function balanceErrorMessage(value: unknown): string {
  let message = '';
  if (typeof value === 'string') message = value;
  else if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const object = value as Record<string, unknown>;
    if (Object.keys(object).length !== 1 || !Object.hasOwn(object, 'message')) throw new Error('parseBalance error must be a message or {message}');
    message = optionalString(object['message'], 'parseBalance error message');
  } else throw new Error('parseBalance error must be a message or {message}');
  if (message.trim() === '') throw new Error('parseBalance error message must be non-empty');
  return truncateRunes(message, MAX_BALANCE_ERROR_RUNES);
}

function validateTools(value: unknown): void {
  if (value === undefined || value === null) return;
  const tools = resultRecord(value, 'convertResponse tools');
  if (Object.keys(tools).length > 64) throw new Error('convertResponse tools allows at most 64 names');
  for (const [name, count] of Object.entries(tools)) {
    if (name.trim() === '' || [...name].length > 128 || /[\u0000-\u001f\u007f-\u009f]/.test(name) ||
      !Number.isInteger(count) || (count as number) < 0 || (count as number) > 10_000) {
      throw new Error('convertResponse returned invalid tool counts');
    }
  }
}

function headerOverrideValue(channel: Channel): unknown {
  if (channel.header_override === null || channel.header_override === '') return {};
  try { return unmarshal(channel.header_override); } catch { return {}; }
}

function collectStrings(value: unknown, output: Set<string>): void {
  if (typeof value === 'string') {
    output.add(value);
    try {
      for (const item of new URL(value).searchParams.values()) output.add(item);
    } catch {}
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, output);
    return;
  }
  if (value !== null && typeof value === 'object') {
    for (const item of Object.values(value as Record<string, unknown>)) collectStrings(item, output);
  }
}

function truncateRunes(value: string, limit: number): string {
  const runes = [...value];
  return runes.length > limit ? runes.slice(0, limit).join('') : value;
}

function waitDelay(delayMs: number | undefined, signal?: AbortSignal): Promise<void> {
  if (delayMs === undefined || delayMs <= 0) {
    signal?.throwIfAborted();
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', aborted);
      resolve();
    }, delayMs);
    const aborted = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', aborted);
      reject(signal?.reason ?? new Error('request aborted'));
    };
    if (signal?.aborted) aborted();
    else signal?.addEventListener('abort', aborted, { once: true });
  });
}

function loadStateLimitBytes(): number {
  const value = process.env['STREAM_SCANNER_MAX_BUFFER_MB'] ?? '';
  const mb = /^[+-]?\d+$/.test(value) ? Number(value) : 128;
  return bodyLimitBytes(mb);
}

function bodyLimitBytes(mb: number): number {
  if (!Number.isFinite(mb) || mb <= 0) return 128 * 1024 * 1024;
  return Math.min(Math.floor(mb) * 1024 * 1024, Number.MAX_SAFE_INTEGER);
}

/** `providerplugin.streamLineLimit` — the byte bound on one stream event or state. */
function streamLimitBytes(env: ReturnType<typeof loadEnv>): number {
  const megabytes = env.relay.streamScannerMaxBufferMb;
  return megabytes > 0 ? megabytes << 20 : 128 << 20;
}

/** `Adaptor.GetRequestURL` for a chained step: its url, else its path, else the route target. */
function relayTargetURL(session: ManagementSession, routeURL: string, step: { path?: string; url?: string }): string {
  if (step.url !== undefined && step.url !== '') return validateAbsoluteURL(step.url, 'plugin request url').toString();
  if (step.path !== undefined && step.path !== '') return joinPath(session.baseUrl, step.path).toString();
  return routeURL;
}

/** `gjson.ValidBytes` — whether the host may run `prepareRequest` on the body. */
function isJsonBody(body: Buffer): boolean {
  if (body.length === 0) return false;
  try {
    const value: unknown = unmarshal(body.toString('utf8'));
    return value !== null && typeof value === 'object';
  } catch {
    return false;
  }
}

/** `relaycommon.IsRequestPluginProtectedHeader`: requestpatch protection plus credential headers. */
function isRelayProtectedHeader(name: string, protectedHeaders: readonly string[]): boolean {
  const lower = name.trim().toLowerCase();
  return isProtectedHeader(lower) || protectedHeaders.includes(lower) || RELAY_AUTH_HEADERS.includes(lower);
}

/** `relaycommon.billingFields` — the members that price the request. */
const RELAY_BILLING_FIELDS = [
  'model',
  'stream',
  'stream_options',
  'n',
  'generationConfig.candidateCount',
  'size',
  'quality',
  'resolution',
  'seconds',
  'duration',
  'service_tier',
] as const;

const RELAY_AUTH_HEADERS = ['x-api-key', 'api-key', 'x-goog-api-key'];

/** `relaycommon.SameBillingFields`: effects may not change a priced member. */
function assertSameBillingFields(before: Buffer, after: Buffer): void {
  let previous: unknown;
  let next: unknown;
  try {
    previous = unmarshal(before.toString('utf8'));
    next = unmarshal(after.toString('utf8'));
  } catch {
    return;
  }
  for (const field of RELAY_BILLING_FIELDS) {
    const wasPresent = hasBillingMember(previous, field);
    const isPresent = hasBillingMember(next, field);
    if (wasPresent !== isPresent || !sameJsonValue(memberAt(previous, field), memberAt(next, field))) {
      throw new Error(`effects must not change the billing field ${field}`);
    }
  }
}

function memberAt(value: unknown, path: string): unknown {
  let current = value;
  for (const key of path.split('.')) {
    if (current === null || typeof current !== 'object' || !Object.hasOwn(current, key)) return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}

function hasBillingMember(value: unknown, path: string): boolean {
  let current = value;
  for (const key of path.split('.')) {
    if (current === null || typeof current !== 'object' || !Object.hasOwn(current, key)) return false;
    current = (current as Record<string, unknown>)[key];
  }
  return true;
}

/** `reflect.DeepEqual` over JSON values, ignoring the order of object members. */
function sameJsonValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, index) => sameJsonValue(item, b[index]));
  }
  if (a !== null && b !== null && typeof a === 'object' && typeof b === 'object' && !Array.isArray(a) && !Array.isArray(b)) {
    const left = a as Record<string, unknown>;
    const right = b as Record<string, unknown>;
    const keys = Object.keys(left);
    return keys.length === Object.keys(right).length && keys.every((key) => Object.hasOwn(right, key) && sameJsonValue(left[key], right[key]));
  }
  return false;
}

/** `firstValues`: one value per header, the first the upstream sent. */
function firstHeaderValues(headers: IncomingHttpHeaders): Record<string, string> {
  const values: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    values[name.toLowerCase()] = Array.isArray(value) ? (value[0] ?? '') : String(value);
  }
  return values;
}

/** The engine's reply as the response object the relay transports already read. */
function relayFetchResponse(reply: PluginRelayClientResponse): Response {
  const headers = new Headers();
  for (const [name, value] of Object.entries(reply.headers)) {
    const lower = name.toLowerCase();
    if (lower === 'content-length' || lower === 'content-encoding') continue;
    headers.set(name, value);
  }
  headers.set('Content-Type', reply.contentType);
  if (reply.body !== undefined) return new Response(reply.body, { status: reply.status, headers });
  const source = reply.stream ?? (async function* noBytes() {})();
  return new Response(Readable.toWeb(Readable.from(source)) as unknown as ReadableStream, { status: reply.status, headers });
}
