/**
 * `pkg/jsplugin/provider.go:443-1525` — the relay hooks a provider plugin
 * exports: `convertRequest`, `prepareRequest`, `convertResponse`,
 * `convertStreamEvent`, `signRequest` and `credentialRejected`. The host builds
 * the hook's `ctx`, runs the export and checks its result before it lets the
 * result touch a request or a response, so a plugin can only ask for what these
 * decoders allow.
 */

import { marshal } from '../common/json';
import type { LoadedPlugin, PluginRuntime } from './runtime';

/** `jsplugin.MaxRejectedBodyBytes`: how much of an upstream error body `credentialRejected` reads. */
export const MAX_REJECTED_BODY_BYTES = 64 * 1024;

const MAX_STREAM_EVENTS = 1024;
const MAX_WEBSOCKET_MESSAGES = 1024;
const MAX_NEXT_DELAY_MS = 10_000;
const MAX_TOOL_NAMES = 64;
const MAX_TOOL_COUNT = 10_000;
const MAX_UPSTREAM_ERROR_MESSAGE = 4096;
const MAX_UPSTREAM_ERROR_CODE = 256;
const MAX_URL_BYTES = 64 * 1024;
const MAX_MAP_ENTRIES = 64;
const MAX_VALUE_BYTES = 8192;
const DENIED_HEADERS = new Set([
  'host', 'content-length', 'accept-encoding', 'connection', 'proxy-connection', 'keep-alive',
  'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade',
]);
const REQUEST_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);

/** `jsplugin.UpstreamError`: the gateway error a converter hook made of a vendor error. */
export class PluginUpstreamError extends Error {
  constructor(
    readonly status: number,
    readonly errorType: string,
    readonly errorCode: string,
    message: string,
  ) {
    super(message);
    this.name = 'PluginUpstreamError';
  }
}

/** `jsplugin.HookContext`, the `ctx` of a relay hook. `state` is `ctx.state` for the hooks that read a response. */
export interface PluginHookContext {
  baseUrl: string;
  path?: string;
  config: unknown;
  token?: unknown;
  state?: unknown;
}

/** `jsplugin.CredentialContext`, the `ctx` of a hook that may read the channel's credential. */
export interface PluginCredentialContext {
  baseUrl: string;
  credential?: unknown;
  apiKey?: string;
  config: unknown;
  token?: unknown;
}

/** `jsplugin.WebSocketMessage`: text, or binary. */
export interface WebSocketMessage {
  text?: string;
  binary?: Buffer;
}

/** `jsplugin.WebSocketRequest`: the upstream WebSocket session of a `convertRequest` result. */
export interface WebSocketRequest {
  path?: string;
  url?: string;
  headers?: Record<string, string>;
  protocols?: string[];
  messages?: WebSocketMessage[];
}

/** `jsplugin.ConvertedFormFile`. */
export interface ConvertedFormFile {
  field: string;
  from: string;
  filename?: string;
  contentType?: string;
}

/** `jsplugin.ConvertedForm`. */
export interface ConvertedForm {
  fields?: Record<string, string[]>;
  files?: ConvertedFormFile[];
}

/** `jsplugin.ConvertedRequest`: a request a hook asks the host to send. */
export interface ConvertedRequest {
  body?: Buffer;
  form?: ConvertedForm;
  file?: string;
  contentType?: string;
  path?: string;
  url?: string;
  method?: string;
  headers?: Record<string, string>;
  stream?: boolean;
  nativeResponse?: boolean;
  state?: unknown;
  webSocket?: WebSocketRequest;
  delayMs?: number;
}

/** `jsplugin.ConvertedRequest.HasBody`. */
export function convertedRequestHasBody(request: ConvertedRequest): boolean {
  return request.body !== undefined || request.form !== undefined || request.file !== undefined;
}

/** `jsplugin.RequestFile`: one uploaded client file, without its content. */
export interface RequestFileInfo {
  field: string;
  filename: string;
  contentType: string;
  size: number;
}

/** `jsplugin.ConvertInput`: the client request `convertRequest` converts. */
export interface ConvertInput {
  path: string;
  body?: Buffer;
  form?: { fields: Record<string, string[]>; files: RequestFileInfo[] };
  model: string;
  stream: boolean;
}

/** `jsplugin.PrepareInput`: the request `prepareRequest` sees. */
export interface PrepareInput {
  path: string;
  upstreamPath: string;
  model: string;
  stream: boolean;
  body: Buffer;
  headers: Record<string, string>;
}

/** `jsplugin.PreparedRequest`. */
export interface PreparedRequest {
  effects?: unknown;
  path?: string;
  url?: string;
}

/** `jsplugin.SignResult`: what `signRequest` adds to a request. */
export interface SignResult {
  headers?: Record<string, string>;
  query?: Record<string, string>;
}

/** `jsplugin.ConvertedResponse`. */
export interface ConvertedResponse {
  body?: Buffer;
  /** Empty for a `next` result; a body result defaults to `application/json`. */
  contentType?: string;
  next?: ConvertedRequest;
  state?: unknown;
  tools?: Record<string, number>;
}

/** `jsplugin.StreamEvent`: one upstream event of a stream or a WebSocket session. */
export interface StreamEvent {
  event?: string;
  data?: string;
  binary?: Buffer;
}

/** `jsplugin.StreamResult`: a `convertStreamEvent` result besides its state. */
export interface StreamResult {
  events?: StreamEvent[];
  chunks?: Buffer[];
  contentType?: string;
  body?: Buffer;
  hasBody?: boolean;
  send?: WebSocketMessage[];
  close?: boolean;
  tools?: Record<string, number>;
}

/** The two byte limits a hook result is measured against (`provider.go:1400-1412`). */
export interface ProviderRelayLimits {
  /** `maxConvertedBodyBytes`, from `MAX_REQUEST_BODY_MB`. */
  maxBodyBytes: number;
  /** `maxConvertedEventBytes`, from `STREAM_SCANNER_MAX_BUFFER_MB`. */
  maxEventBytes: number;
}

export interface ProviderHookCallOptions {
  signal?: AbortSignal;
  allowedHosts?: string[];
  proxy?: string;
  tlsInsecureSkipVerify?: boolean;
  /** The channel's base URL, which `utils.fetch` trusts without an allow-list entry. */
  baseUrl?: string;
  timeoutMs?: number;
  allowFetch?: boolean;
}

/** `LoadedPlugin.HasProviderHook`: the plugin exports the hook. */
export function hasProviderHook(plugin: LoadedPlugin, name: string): boolean {
  return plugin.exportTypes[name] === 'function';
}

/**
 * The relay hooks of one plugin runtime. Each method takes the plugin, the hook
 * context the host resolved for the request, and the per-call network allowance
 * the channel carries.
 */
export class ProviderRelayHooks {
  constructor(
    private readonly runtime: PluginRuntime,
    readonly limits: ProviderRelayLimits,
  ) {}

  hasHook(plugin: LoadedPlugin, name: string): boolean {
    return hasProviderHook(plugin, name);
  }

  /** `LoadedPlugin.CallConvertRequest`: `convertRequest(ctx, {body | form, model, stream})`. */
  async convertRequest(
    plugin: LoadedPlugin,
    hookCtx: PluginHookContext,
    input: ConvertInput,
    options: ProviderHookCallOptions = {},
  ): Promise<ConvertedRequest> {
    const request: Record<string, unknown> = { model: input.model, stream: input.stream };
    if (input.form !== undefined) {
      // `RequestForm.value()`: a field with one value is that value, not a one-element array.
      const fields: Record<string, unknown> = {};
      for (const [name, values] of Object.entries(input.form.fields)) {
        fields[name] = values.length === 1 ? values[0] : values;
      }
      request.form = {
        fields,
        files: input.form.files.map((file) => ({
          field: file.field,
          filename: file.filename,
          contentType: file.contentType,
          size: file.size,
        })),
      };
    } else {
      request.body = jsonBody(input.body ?? Buffer.alloc(0));
    }
    const context: PluginHookContext = { ...hookCtx, path: hookCtx.path === undefined || hookCtx.path === '' ? input.path : hookCtx.path };
    const value = await this.call(plugin, 'convertRequest', [hookContextValue(context, false), request], options);
    return decodeConvertedRequest(resultObject(value, 'convertRequest result'), 'convertRequest result', 'first', this.limits);
  }

  /** `LoadedPlugin.CallPrepareRequest`: `prepareRequest(ctx, {path, upstreamPath, model, stream, body, headers})`. */
  async prepareRequest(
    plugin: LoadedPlugin,
    hookCtx: PluginHookContext,
    input: PrepareInput,
    options: ProviderHookCallOptions = {},
  ): Promise<PreparedRequest> {
    const value = await this.call(plugin, 'prepareRequest', [
      hookContextValue(hookCtx, false),
      {
        path: input.path,
        upstreamPath: input.upstreamPath,
        model: input.model,
        stream: input.stream,
        body: jsonBody(input.body),
        headers: input.headers,
      },
    ], options);
    if (value === null || value === undefined) return {};
    const subject = 'prepareRequest result';
    const object = resultObject(value, subject);
    allowMembers(object, subject, ['effects', 'path', 'url']);
    const target = requestTarget(object, subject);
    const prepared: PreparedRequest = { ...target };
    if (object.effects !== undefined && object.effects !== null) prepared.effects = object.effects;
    return prepared;
  }

  /**
   * `LoadedPlugin.CallConvertResponse`: `convertResponse(ctx, {status, headers, body})`.
   * The result is the reply in the client protocol, the next request of a chain,
   * or the error the plugin made of the response.
   */
  async convertResponse(
    plugin: LoadedPlugin,
    hookCtx: PluginHookContext,
    status: number,
    headers: Record<string, string>,
    body: Buffer,
    options: ProviderHookCallOptions = {},
  ): Promise<{ converted?: ConvertedResponse; upstreamError?: PluginUpstreamError }> {
    const subject = 'convertResponse result';
    const value = await this.call(plugin, 'convertResponse', [
      hookContextValue(hookCtx, true),
      upstreamResponseValue(status, headers, body),
    ], options);
    const object = resultObject(value, subject);
    allowMembers(object, subject, ['body', 'bodyBase64', 'contentType', 'error', 'next', 'state', 'tools']);
    const upstreamError = decodeResultUpstreamError(object, 'convertResponse');
    if (upstreamError !== undefined) return { upstreamError };
    return { converted: decodeConvertedResponse(object, subject, this.limits) };
  }

  /**
   * `LoadedPlugin.CallConvertStreamEvent`: `convertStreamEvent(ctx, {event?, data})`,
   * `{dataBase64}` for a binary frame, or `{done: true}` for the final call. The
   * state a result carries replaces the hook context's; one without keeps it.
   */
  async convertStreamEvent(
    plugin: LoadedPlugin,
    hookCtx: PluginHookContext,
    event: StreamEvent | null,
    done: boolean,
    options: ProviderHookCallOptions = {},
  ): Promise<{ result: StreamResult; state?: unknown; upstreamError?: PluginUpstreamError }> {
    let input: Record<string, unknown>;
    if (done) input = { done: true };
    else if (event !== null && event.binary !== undefined) input = { dataBase64: event.binary.toString('base64') };
    else input = { data: event?.data ?? '', ...(event?.event ? { event: event.event } : {}) };
    const subject = 'convertStreamEvent result';
    const value = await this.call(plugin, 'convertStreamEvent', [hookContextValue(hookCtx, true), input], options);
    const object = resultObject(value, subject);
    allowMembers(object, subject, [
      'events', 'state', 'error', 'chunks', 'contentType', 'body', 'bodyBase64', 'send', 'close', 'tools',
    ]);
    const upstreamError = decodeResultUpstreamError(object, 'convertStreamEvent');
    if (upstreamError !== undefined) return { result: {}, state: hookCtx.state, upstreamError };
    const result = decodeStreamResult(object, this.limits);
    let state = hookCtx.state;
    if (Object.hasOwn(object, 'state')) {
      state = object.state ?? null;
      const size = Buffer.byteLength(marshal(state));
      if (size > this.limits.maxEventBytes) {
        throw new Error(`${subject} state exceeds ${this.limits.maxEventBytes} bytes`);
      }
    }
    return { result, state };
  }

  /** `LoadedPlugin.CallSignRequest`: `signRequest(ctx, {method, url, headers, bodySha256})`. */
  async signRequest(
    plugin: LoadedPlugin,
    hookCtx: PluginCredentialContext,
    method: string,
    requestURL: string,
    headers: Record<string, string>,
    bodySha256: string,
    options: ProviderHookCallOptions = {},
  ): Promise<SignResult> {
    const subject = 'signRequest result';
    const value = await this.call(plugin, 'signRequest', [
      credentialContextValue(hookCtx),
      { method, url: requestURL, headers, bodySha256 },
    ], options);
    const object = resultObject(value, subject);
    allowMembers(object, subject, ['headers', 'query']);
    return {
      headers: requestHeadersMember(object, 'headers', subject),
      query: queryMember(object, 'query', subject),
    };
  }

  /** `LoadedPlugin.CallCredentialRejected`: `credentialRejected(ctx, {status, headers, body})`. */
  async credentialRejected(
    plugin: LoadedPlugin,
    hookCtx: PluginHookContext,
    status: number,
    headers: Record<string, string>,
    body: string,
    options: ProviderHookCallOptions = {},
  ): Promise<boolean> {
    const value = await this.call(plugin, 'credentialRejected', [
      hookContextValue(hookCtx, false),
      { status, headers, body },
    ], options);
    if (typeof value !== 'boolean') throw new Error('credentialRejected must return a boolean');
    return value;
  }

  private call(plugin: LoadedPlugin, hook: string, args: unknown[], options: ProviderHookCallOptions): Promise<any> {
    return this.runtime.call(plugin, hook, args[0], {
      hook,
      input: args[0],
      hookArgs: args,
      baseUrl: options.baseUrl,
      allowedHosts: options.allowedHosts ?? [],
      proxy: options.proxy,
      tlsInsecureSkipVerify: options.tlsInsecureSkipVerify,
      signal: options.signal,
      timeoutMs: options.timeoutMs,
      allowFetch: options.allowFetch,
    });
  }
}

/** `HookContext.value`: no `state` member unless the hook reads one. */
function hookContextValue(ctx: PluginHookContext, withState: boolean): Record<string, unknown> {
  const value: Record<string, unknown> = { baseUrl: ctx.baseUrl, config: ctx.config ?? {} };
  if (ctx.path !== undefined && ctx.path !== '') value.path = ctx.path;
  if (rawMemberPresent(ctx.token)) value.token = ctx.token;
  if (withState) value.state = ctx.state ?? null;
  return value;
}

/** `CredentialContext.value`. */
function credentialContextValue(ctx: PluginCredentialContext): Record<string, unknown> {
  return {
    baseUrl: ctx.baseUrl,
    credential: ctx.credential ?? null,
    apiKey: ctx.apiKey ?? '',
    config: ctx.config ?? {},
    ...(rawMemberPresent(ctx.token) ? { token: ctx.token } : {}),
  };
}

/** A `json.RawMessage` member of the Go host is present only when it has bytes. */
function rawMemberPresent(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (Buffer.isBuffer(value)) return value.length > 0;
  if (typeof value === 'string') return value !== '';
  return true;
}

/** `UpstreamResponse.value`: the body as text when its content type is textual, else as base64. */
function upstreamResponseValue(status: number, headers: Record<string, string>, body: Buffer): Record<string, unknown> {
  const contentType = contentTypeOf(headers);
  if (isTextualBody(contentType, body)) return { status, headers, body: body.toString('utf8') };
  return { status, headers, bodyBase64: body.toString('base64') };
}

function contentTypeOf(headers: Record<string, string>): string {
  for (const [name, value] of Object.entries(headers)) {
    if (name.toLowerCase() === 'content-type') return value;
  }
  return '';
}

/** `jsplugin.textualBody`: a JSON, XML, NDJSON, form-encoded or `text/*` body, or none and valid UTF-8. */
function isTextualBody(contentType: string, body: Buffer): boolean {
  const mediaType = contentType.split(';', 1)[0].trim().toLowerCase();
  if (mediaType === '') return Buffer.from(body.toString('utf8')).equals(body);
  if (mediaType === 'application/json' || mediaType === 'application/xml' || mediaType === 'application/x-ndjson' ||
    mediaType === 'application/x-www-form-urlencoded') return true;
  return mediaType.startsWith('text/') || mediaType.endsWith('+json') || mediaType.endsWith('+xml');
}

/** `RawJSON(body)`: the plugin gets the request body as the JSON value it is. */
function jsonBody(body: Buffer): unknown {
  if (body.length === 0) return null;
  try {
    return JSON.parse(body.toString('utf8'));
  } catch {
    throw new Error('request body is not valid JSON');
  }
}

function resultObject(value: unknown, subject: string): Record<string, any> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${subject} must be an object`);
  }
  return value as Record<string, any>;
}

function allowMembers(object: Record<string, unknown>, subject: string, names: readonly string[]): void {
  for (const name of Object.keys(object)) {
    if (!names.includes(name)) throw new Error(`${subject} has unknown member ${JSON.stringify(name)}`);
  }
}

function optionalString(object: Record<string, unknown>, name: string, subject: string): string {
  const value = object[name];
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw new Error(`${subject} ${name} must be a string`);
  return value;
}

function integerValue(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) return undefined;
  return value;
}

function stringMapMember(object: Record<string, unknown>, name: string, subject: string): Record<string, string> | undefined {
  const value = object[name];
  if (value === undefined || value === null) return undefined;
  if (Array.isArray(value) || typeof value !== 'object') throw new Error(`${subject} ${name} must map names to strings`);
  const entries: Record<string, string> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (typeof item !== 'string') throw new Error(`${subject} ${name} ${JSON.stringify(key)} must be a string`);
    entries[key] = item;
  }
  return entries;
}

/** `jsplugin.ValidateRequestHeaders`: names and values that fit the transport, none the host sets. */
function requestHeadersMember(object: Record<string, unknown>, name: string, subject: string): Record<string, string> | undefined {
  const headers = stringMapMember(object, name, subject);
  if (headers === undefined) return undefined;
  if (Object.keys(headers).length > MAX_MAP_ENTRIES) throw new Error('at most 64 request headers are allowed');
  for (const [rawName, value] of Object.entries(headers)) {
    const headerName = rawName.trim();
    if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(headerName)) {
      throw new Error(`${subject} ${name} header name ${JSON.stringify(headerName)} is invalid`);
    }
    if (/[\u0000-\u0008\u000a-\u001f\u007f]/.test(value) || Buffer.byteLength(value) > MAX_VALUE_BYTES) {
      throw new Error(`${subject} ${name} header ${JSON.stringify(headerName)} has an invalid or oversized value`);
    }
    if (DENIED_HEADERS.has(headerName.toLowerCase())) {
      throw new Error(`${subject} ${name} header ${JSON.stringify(headerName)} is not allowed`);
    }
  }
  return headers;
}

function queryMember(object: Record<string, unknown>, name: string, subject: string): Record<string, string> | undefined {
  const query = stringMapMember(object, name, subject);
  if (query === undefined) return undefined;
  if (Object.keys(query).length > MAX_MAP_ENTRIES) throw new Error(`${subject} ${name} must not exceed 64 parameters`);
  for (const [key, value] of Object.entries(query)) {
    if (key.trim() === '' || Buffer.byteLength(key) > 256 || Buffer.byteLength(value) > MAX_VALUE_BYTES ||
      /[\u0000-\u001f\u007f-\u009f]/.test(key + value)) {
      throw new Error(`${subject} ${name} parameter ${JSON.stringify(key)} is invalid`);
    }
  }
  return query;
}

/** `requestTarget`: `path` replaces the route's upstream path, `url` the whole address. */
function requestTarget(object: Record<string, unknown>, subject: string): { path?: string; url?: string } {
  let path: string | undefined;
  let url: string | undefined;
  if (object.path !== undefined && object.path !== null) {
    if (typeof object.path !== 'string' || !originRelativePath(object.path)) {
      throw new Error(`${subject} path must start with a single / and have no scheme, host, fragment or .. segment`);
    }
    path = object.path;
  }
  if (object.url !== undefined && object.url !== null) {
    if (typeof object.url !== 'string' || !absoluteRequestURL(object.url)) {
      throw new Error(`${subject} url must be an absolute http(s) URL without credentials or fragment`);
    }
    if (path !== undefined) throw new Error(`${subject} must not have both path and url`);
    url = object.url;
  }
  const target: { path?: string; url?: string } = {};
  if (path !== undefined) target.path = path;
  if (url !== undefined) target.url = url;
  return target;
}

/** `jsplugin.originRelativePath`. */
function originRelativePath(path: string): boolean {
  if (!path.startsWith('/') || path.startsWith('//') || path.includes('#')) return false;
  let parsed: URL;
  try {
    parsed = new URL(path, 'http://localhost');
  } catch {
    return false;
  }
  if (parsed.searchParams.toString() === '' && parsed.hash !== '') return false;
  return !parsed.pathname.split('/').includes('..');
}

/** `jsplugin.absoluteRequestURL`. */
function absoluteRequestURL(text: string): boolean {
  if (Buffer.byteLength(text) > MAX_URL_BYTES || text.includes('#') || /[\s\u0000-\u001f\u007f-\u009f]/.test(text)) return false;
  let parsed: URL;
  try {
    parsed = new URL(text);
  } catch {
    return false;
  }
  return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.hostname !== '' &&
    parsed.username === '' && parsed.password === '';
}

/** `stateMember`: the JSON value a result carries as `state`, bounded by the event limit. */
function stateMember(object: Record<string, unknown>, subject: string, limits: ProviderRelayLimits): unknown {
  if (!Object.hasOwn(object, 'state')) return undefined;
  const state = object.state ?? null;
  if (Buffer.byteLength(marshal(state)) > limits.maxEventBytes) {
    throw new Error(`${subject} state exceeds ${limits.maxEventBytes} bytes`);
  }
  return state;
}

/**
 * `decodeConvertedRequest`: a request a hook returns. A first request needs one
 * of body, form, file and websocket unless its method is GET, HEAD or DELETE;
 * GET and HEAD take no body.
 */
function decodeConvertedRequest(
  object: Record<string, any>,
  subject: string,
  kind: 'first' | 'next' | 'balance',
  limits: ProviderRelayLimits,
): ConvertedRequest {
  const allowed = ['body', 'contentType', 'path', 'url', 'method', 'headers'];
  if (kind === 'first') allowed.push('form', 'file', 'stream', 'nativeResponse', 'state', 'websocket');
  else if (kind === 'next') allowed.push('form', 'file', 'stream', 'nativeResponse', 'delayMs');
  else allowed.push('state');
  allowMembers(object, subject, allowed);
  const shapes = ['body', 'form', 'file', 'websocket'].filter((name) => object[name] !== undefined && object[name] !== null);
  if (shapes.length > 1) throw new Error(`${subject} must have only one of body, form, file and websocket`);
  const converted: ConvertedRequest = {};
  const method = optionalString(object, 'method', subject);
  if (method !== '') {
    const upper = method.toUpperCase();
    if (!REQUEST_METHODS.has(upper)) {
      throw new Error(`${subject} method must be GET, HEAD, POST, PUT, PATCH, DELETE or OPTIONS`);
    }
    converted.method = upper;
  }
  const bodyless = converted.method === 'GET' || converted.method === 'HEAD';
  const hasWebSocket = object.websocket !== undefined && object.websocket !== null;
  if (bodyless && shapes.length > 0 && !hasWebSocket) {
    throw new Error(`${subject} with method ${converted.method} has no body, form or file`);
  }
  if (kind === 'first' && shapes.length === 0 && !bodyless && converted.method !== 'DELETE') {
    throw new Error(`${subject} must have exactly one of body, form and file`);
  }
  converted.contentType = optionalString(object, 'contentType', subject);
  if (/[\r\n]/.test(converted.contentType)) throw new Error(`${subject} contentType is invalid`);
  Object.assign(converted, requestTarget(object, subject));
  const headers = requestHeadersMember(object, 'headers', subject);
  if (headers !== undefined) converted.headers = headers;
  if (object.stream !== undefined && object.stream !== null) {
    if (typeof object.stream !== 'boolean') throw new Error(`${subject} stream must be a boolean`);
    converted.stream = object.stream;
  }
  if (object.nativeResponse !== undefined && object.nativeResponse !== null) {
    if (typeof object.nativeResponse !== 'boolean') throw new Error(`${subject} nativeResponse must be a boolean`);
    converted.nativeResponse = object.nativeResponse;
  }
  if (kind !== 'next') {
    const state = stateMember(object, subject, limits);
    if (state !== undefined) converted.state = state;
  }
  if (object.delayMs !== undefined && object.delayMs !== null) {
    const delayMs = integerValue(object.delayMs);
    if (delayMs === undefined || delayMs < 0 || delayMs > MAX_NEXT_DELAY_MS) {
      throw new Error(`${subject} delayMs must be an integer from 0 to ${MAX_NEXT_DELAY_MS}`);
    }
    converted.delayMs = delayMs;
  }
  if (hasWebSocket) {
    if (converted.contentType !== '' || converted.path !== undefined || converted.url !== undefined ||
      converted.headers !== undefined || converted.method !== undefined || converted.stream !== undefined ||
      converted.nativeResponse === true) {
      throw new Error(`${subject} with websocket has only websocket and state`);
    }
    converted.webSocket = decodeWebSocketRequest(object.websocket, `${subject} websocket`, limits);
  } else if (object.form !== undefined && object.form !== null) {
    if (converted.contentType !== '') {
      throw new Error(`${subject} with a form has no contentType: the host writes the multipart boundary`);
    }
    converted.form = decodeConvertedForm(object.form);
  } else if (object.file !== undefined && object.file !== null) {
    if (typeof object.file !== 'string' || object.file === '') throw new Error(`${subject} file must name a client file`);
    converted.file = object.file;
  } else if (object.body !== undefined && object.body !== null) {
    converted.body = convertedBody(object, subject, limits.maxBodyBytes);
  }
  if (converted.contentType === '') delete converted.contentType;
  return converted;
}

/** `decodeWebSocketRequest`: `{url | path, headers?, protocols?, messages?}`. */
function decodeWebSocketRequest(value: unknown, subject: string, limits: ProviderRelayLimits): WebSocketRequest {
  const object = resultObject(value, subject);
  allowMembers(object, subject, ['url', 'path', 'headers', 'protocols', 'messages']);
  const request: WebSocketRequest = { ...requestTarget(object, subject) };
  const headers = requestHeadersMember(object, 'headers', subject);
  if (headers !== undefined) request.headers = headers;
  if (object.protocols !== undefined && object.protocols !== null) {
    if (!Array.isArray(object.protocols) || object.protocols.length > 16) {
      throw new Error(`${subject} protocols must be an array of at most 16 tokens`);
    }
    request.protocols = object.protocols.map((item) => {
      if (typeof item !== 'string' || item === '' || Buffer.byteLength(item) > 256 || /[ ,\t\r\n]/.test(item)) {
        throw new Error(`${subject} protocols must be an array of at most 16 tokens`);
      }
      return item;
    });
  }
  const messages = decodeWebSocketMessages(object.messages, `${subject} messages`, limits);
  if (messages !== undefined) request.messages = messages;
  return request;
}

/** `decodeWebSocketMessages`: an array of text messages and `{bodyBase64}` binary ones. */
function decodeWebSocketMessages(value: unknown, subject: string, limits: ProviderRelayLimits): WebSocketMessage[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.length > MAX_WEBSOCKET_MESSAGES) {
    throw new Error(`${subject} must be an array of at most ${MAX_WEBSOCKET_MESSAGES} messages`);
  }
  let total = 0;
  return value.map((item, index) => {
    let message: WebSocketMessage;
    if (typeof item === 'string') message = { text: item };
    else if (item !== null && typeof item === 'object' && !Array.isArray(item) &&
      Object.keys(item).length === 1 && typeof (item as Record<string, unknown>).bodyBase64 === 'string') {
      const encoded = (item as Record<string, unknown>).bodyBase64 as string;
      if (encoded.length % 4 !== 0 || (encoded !== '' && !/^[A-Za-z0-9+/]*(?:={0,2})$/.test(encoded))) {
        throw new Error(`${subject}[${index}] bodyBase64 is not base64`);
      }
      message = { binary: Buffer.from(encoded, 'base64') };
    } else throw new Error(`${subject}[${index}] must be a string or {bodyBase64}`);
    total += message.text !== undefined ? Buffer.byteLength(message.text) : message.binary!.length;
    if (total > limits.maxBodyBytes) throw new Error(`${subject} exceed ${limits.maxBodyBytes} bytes`);
    return message;
  });
}

/** `decodeConvertedForm`: `{fields?: {name: string | string[]}, files?: [{field, from, filename?, contentType?}]}`. */
function decodeConvertedForm(value: unknown): ConvertedForm {
  const subject = 'convertRequest result form';
  const object = resultObject(value, subject);
  allowMembers(object, subject, ['fields', 'files']);
  const form: ConvertedForm = {};
  if (object.fields !== undefined && object.fields !== null) {
    if (Array.isArray(object.fields) || typeof object.fields !== 'object') throw new Error(`${subject} fields must be an object`);
    const fields: Record<string, string[]> = {};
    for (const [name, item] of Object.entries(object.fields as Record<string, unknown>)) {
      if (name === '' || /[\r\n]/.test(name)) throw new Error(`${subject} field name ${JSON.stringify(name)} is invalid`);
      if (typeof item === 'string') fields[name] = [item];
      else if (Array.isArray(item)) {
        fields[name] = item.map((element) => {
          if (typeof element !== 'string') throw new Error(`${subject} field ${JSON.stringify(name)} must be a string or an array of strings`);
          return element;
        });
      } else throw new Error(`${subject} field ${JSON.stringify(name)} must be a string or an array of strings`);
    }
    form.fields = fields;
  }
  if (object.files !== undefined && object.files !== null) {
    if (!Array.isArray(object.files)) throw new Error(`${subject} files must be an array`);
    form.files = object.files.map((item, index) => {
      const fileSubject = `${subject} files[${index}]`;
      const fileObject = resultObject(item, fileSubject);
      allowMembers(fileObject, fileSubject, ['field', 'from', 'filename', 'contentType']);
      const file: Partial<ConvertedFormFile> = {};
      for (const name of ['field', 'from', 'filename', 'contentType'] as const) {
        const text = optionalString(fileObject, name, fileSubject);
        const required = name === 'field' || name === 'from';
        if ((required && text === '') || /[\r\n]/.test(text)) throw new Error(`${fileSubject} ${name} is invalid`);
        if (text !== '') file[name] = text;
      }
      return file as ConvertedFormFile;
    });
  }
  return form;
}

/** `decodeConvertedResponse`: `{body | bodyBase64, contentType?}`, or `{next, state?}` for a chain. */
function decodeConvertedResponse(object: Record<string, any>, subject: string, limits: ProviderRelayLimits): ConvertedResponse {
  const tools = decodeToolCounts(object, subject);
  if (object.next !== undefined && object.next !== null) {
    for (const name of ['body', 'bodyBase64', 'contentType']) {
      if (object[name] !== undefined && object[name] !== null) throw new Error(`${subject} with next has no ${name}`);
    }
    const next = decodeConvertedRequest(resultObject(object.next, `${subject} next`), `${subject} next`, 'next', limits);
    return { next, state: stateMember(object, subject, limits), ...(tools === undefined ? {} : { tools }) };
  }
  if (Object.hasOwn(object, 'state')) throw new Error(`${subject} state belongs to a result with next`);
  const [contentType, body] = responseBody(object, subject, limits);
  return { body, contentType: contentType === '' ? 'application/json' : contentType, ...(tools === undefined ? {} : { tools }) };
}

/** `responseBody`: the body or bodyBase64 member of a result and its contentType. */
function responseBody(object: Record<string, any>, subject: string, limits: ProviderRelayLimits): [string, Buffer | undefined] {
  const contentType = optionalString(object, 'contentType', subject);
  if (/[\r\n]/.test(contentType)) throw new Error(`${subject} contentType is invalid`);
  const hasBase64 = object.bodyBase64 !== undefined && object.bodyBase64 !== null;
  if (hasBase64) {
    if (object.body !== undefined && object.body !== null) {
      throw new Error(`${subject} must have exactly one of body and bodyBase64`);
    }
    return [contentType, decodeBase64(object.bodyBase64, `${subject} bodyBase64`, limits.maxBodyBytes)];
  }
  return [contentType, convertedBody(object, subject, limits.maxBodyBytes)];
}

/** `jsplugin.base64Body`: a standard base64 member of at most `limit` bytes. */
function decodeBase64(value: unknown, subject: string, limit: number): Buffer {
  if (typeof value !== 'string') throw new Error(`${subject} must be a string`);
  if (Math.floor((value.length * 3) / 4) > limit + 2) throw new Error(`${subject} exceeds ${limit} bytes`);
  if (value.length % 4 !== 0 || (value !== '' && !/^[A-Za-z0-9+/]*(?:={0,2})$/.test(value))) {
    throw new Error(`${subject} is not base64`);
  }
  const body = Buffer.from(value, 'base64');
  if (body.length > limit) throw new Error(`${subject} exceeds ${limit} bytes`);
  return body;
}

/** `convertedBody`: a string body is its text, any other value is sent as its JSON text. */
function convertedBody(object: Record<string, unknown>, subject: string, limit: number): Buffer {
  const value = object.body;
  if (value === undefined || value === null) throw new Error(`${subject} body is required`);
  const body = typeof value === 'string' ? Buffer.from(value, 'utf8') : Buffer.from(marshal(value), 'utf8');
  if (body.length > limit) throw new Error(`${subject} body exceeds ${limit} bytes`);
  return body;
}

/** `decodeToolCounts`: tool calls per tool name. */
function decodeToolCounts(object: Record<string, unknown>, subject: string): Record<string, number> | undefined {
  const value = object.tools;
  if (value === undefined || value === null) return undefined;
  if (Array.isArray(value) || typeof value !== 'object' || Object.keys(value).length > MAX_TOOL_NAMES) {
    throw new Error(`${subject} tools must map at most ${MAX_TOOL_NAMES} tool names to counts`);
  }
  const tools: Record<string, number> = {};
  for (const [name, item] of Object.entries(value as Record<string, unknown>)) {
    if (name.trim() === '' || Buffer.byteLength(name) > 128 || /[\u0000-\u001f\u007f-\u009f]/.test(name)) {
      throw new Error(`${subject} tools names must be short single-line strings`);
    }
    const count = integerValue(item);
    if (count === undefined || count < 0 || count > MAX_TOOL_COUNT) {
      throw new Error(`${subject} tools[${JSON.stringify(name)}] must be an integer from 0 to ${MAX_TOOL_COUNT}`);
    }
    tools[name] = count;
  }  return tools;
}

/** `decodeStreamResult`: events, chunks or a body, plus send, close and tools. */
function decodeStreamResult(object: Record<string, any>, limits: ProviderRelayLimits): StreamResult {
  const subject = 'convertStreamEvent result';
  const outputs = ['events', 'chunks', 'body', 'bodyBase64'].filter((name) => object[name] !== undefined && object[name] !== null);
  if (outputs.length > 1 && !(outputs.length === 2 && object.body !== undefined && object.bodyBase64 !== undefined)) {
    throw new Error(`${subject} must have only one of events, chunks and body`);
  }
  const converted: StreamResult = {};
  const tools = decodeToolCounts(object, subject);
  if (tools !== undefined) converted.tools = tools;
  if (object.events !== undefined && object.events !== null) {
    if (object.contentType !== undefined && object.contentType !== null) {
      throw new Error(`${subject} contentType belongs to chunks or a body`);
    }
    converted.events = decodeStreamEvents(object.events, limits);
  } else if (object.chunks !== undefined && object.chunks !== null) {
    const contentType = optionalString(object, 'contentType', subject);
    if (/[\r\n]/.test(contentType)) throw new Error(`${subject} contentType is invalid`);
    converted.contentType = contentType;
    converted.chunks = decodeChunks(object.chunks, limits);
  } else if (object.body !== undefined && object.body !== null || object.bodyBase64 !== undefined && object.bodyBase64 !== null) {
    const [contentType, body] = responseBody(object, subject, limits);
    converted.contentType = contentType;
    converted.body = body;
    converted.hasBody = true;
  } else if (object.contentType !== undefined && object.contentType !== null) {
    throw new Error(`${subject} contentType belongs to chunks or a body`);
  }
  const send = decodeWebSocketMessages(object.send, `${subject} send`, limits);
  if (send !== undefined) converted.send = send;
  if (object.close !== undefined && object.close !== null) {
    if (typeof object.close !== 'boolean') throw new Error(`${subject} close must be a boolean`);
    converted.close = object.close;
  }
  return converted;
}

/** `decodeChunks`: `[{bodyBase64}]`, the binary output a result adds to the client body. */
function decodeChunks(value: unknown, limits: ProviderRelayLimits): Buffer[] {
  const subject = 'convertStreamEvent result chunks';
  if (!Array.isArray(value) || value.length > MAX_STREAM_EVENTS) {
    throw new Error(`${subject} must be an array of at most ${MAX_STREAM_EVENTS} {bodyBase64} objects`);
  }
  let total = 0;
  return value.map((item, index) => {
    if (item === null || typeof item !== 'object' || Array.isArray(item) || Object.keys(item).length !== 1 ||
      (item as Record<string, unknown>).bodyBase64 === undefined) {
      throw new Error(`${subject}[${index}] must be {bodyBase64}`);
    }
    const chunk = decodeBase64((item as Record<string, unknown>).bodyBase64, `${subject}[${index}].bodyBase64`, limits.maxEventBytes - total);
    total += chunk.length;
    return chunk;
  });
}

/** `decodeStreamEvents`: `[{event?, data}]`, the server-sent events a result returns. */
function decodeStreamEvents(value: unknown, limits: ProviderRelayLimits): StreamEvent[] {
  const subject = 'convertStreamEvent result events';
  if (!Array.isArray(value)) throw new Error(`${subject} must be an array of objects`);
  if (value.length > MAX_STREAM_EVENTS) {
    throw new Error('convertStreamEvent result must not return more than 1024 events');
  }
  let total = 0;
  return value.map((item, index) => {
    const object = resultObject(item, `${subject}[${index}]`);
    const event: StreamEvent = {};
    for (const [name, member] of Object.entries(object)) {
      if (name === 'event') {
        if (typeof member !== 'string' || /[\r\n]/.test(member)) {
          throw new Error(`${subject}[${index}].event must be a single-line string`);
        }
        event.event = member;
      } else if (name === 'data') {
        if (member === null) event.data = '';
        else if (typeof member === 'string') event.data = member;
        else event.data = marshal(member);
      } else throw new Error(`${subject}[${index}] has unknown member ${JSON.stringify(name)}`);
    }
    if (!Object.hasOwn(object, 'data')) throw new Error(`${subject}[${index}].data is required`);
    total += Buffer.byteLength(event.data ?? '');
    if (total > limits.maxEventBytes) throw new Error(`${subject} exceed ${limits.maxEventBytes} bytes`);
    return event;
  });
}

/** `resultUpstreamError`: the error member of a converter result, nil when it has none. */
function decodeResultUpstreamError(object: Record<string, unknown>, hook: string): PluginUpstreamError | undefined {
  const value = object.error;
  if (value === undefined || value === null) return undefined;
  const subject = `${hook} result error`;
  if (Object.keys(object).length > 1) throw new Error(`${subject} must be the only member`);
  const errorObject = resultObject(value, subject);
  allowMembers(errorObject, `${hook} error`, ['status', 'message', 'type', 'code']);
  let status = 0;
  if (errorObject.status !== undefined && errorObject.status !== null) {
    const number = integerValue(errorObject.status);
    if (number === undefined || number < 400 || number > 599) throw new Error(`${subject} status must be an integer from 400 to 599`);
    status = number;
  }
  const message = optionalString(errorObject, 'message', subject);
  if (message.trim() === '') throw new Error(`${subject} message must be a non-empty string`);
  return new PluginUpstreamError(status, truncateRunes(optionalString(errorObject, 'type', subject), MAX_UPSTREAM_ERROR_CODE),
    truncateRunes(optionalString(errorObject, 'code', subject), MAX_UPSTREAM_ERROR_CODE),
    truncateRunes(message, MAX_UPSTREAM_ERROR_MESSAGE));
}

function truncateRunes(text: string, limit: number): string {
  const runes = Array.from(text);
  return runes.length > limit ? runes.slice(0, limit).join('') : text;
}
