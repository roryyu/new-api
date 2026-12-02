/**
 * `relay/channel/providerplugin/chain.go` and `stream.go` — the request chain and
 * stream conversion a task plugin's provider route runs between the client and
 * the upstream provider.
 *
 * The host owns transport, authentication and billing; this module owns the
 * sequence: send a request, let the plugin convert the response into either the
 * client reply or the next request of the chain, renew a rejected credential or
 * token once, and convert an upstream stream or WebSocket session event by event.
 * Every rule of the hook results lives in `provider-relay-hooks.ts`; every byte
 * limit comes from `ProviderRelayLimits`.
 */

type Bytes = Buffer<ArrayBufferLike>;

import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';

import { marshal } from '../../common/json';
import {
  PluginUpstreamError,
  hasProviderHook,
  type ConvertedForm,
  type ConvertedRequest,
  type ConvertedResponse,
  type PluginCredentialContext,
  type PluginHookContext,
  type ProviderHookCallOptions,
  type ProviderRelayLimits,
  type StreamEvent,
  type StreamResult,
  type WebSocketRequest,
} from '../../plugin-runtime/provider-relay-hooks';
import type { LoadedPlugin } from '../../plugin-runtime/runtime';
import { EVENT_STREAM_CONTENT_TYPE, EventStreamReader } from './provider-event-stream';

/** `providerplugin.MaxFollowUps`. */
export const MAX_FOLLOW_UPS = 32;

/** `providerplugin.rejectedBodyLimit` (`MaxRejectedBodyBytes`). */
export const MAX_REJECTED_BODY_BYTES = 64 * 1024;

/** The HTTP request this module asks the host to send. */
export interface PluginRelaySend {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: Bytes | null;
}

/** The upstream reply, with its body either read (`body`) or streaming (`stream`). */
export interface PluginRelayUpstream {
  status: number;
  headers: Record<string, string>;
  body?: Bytes;
  stream?: AsyncIterable<Bytes>;
}

/** The reply the host sends to the client. */
export interface PluginRelayClientResponse {
  status: number;
  headers: Record<string, string>;
  contentType: string;
  stream?: AsyncIterable<Bytes>;
  body?: Bytes;
}

/** An upstream WebSocket session, dialed by the host. */
export interface PluginWebSocketSession {
  read(): Promise<{ text?: string; binary?: Buffer } | null>;
  write(message: { text?: string; binary?: Buffer; isBinary?: boolean }): Promise<void>;
  close(): Promise<void>;
}

export interface ProviderRelayDeps {
  plugin: LoadedPlugin;
  hooks: {
    convertRequest(plugin: unknown, ctx: PluginHookContext, input: unknown, options?: ProviderHookCallOptions): Promise<ConvertedRequest>;
    prepareRequest(plugin: unknown, ctx: PluginHookContext, input: unknown, options?: ProviderHookCallOptions): Promise<{ effects?: unknown; path?: string; url?: string }>;
    convertResponse(plugin: unknown, ctx: PluginHookContext, status: number, headers: Record<string, string>, body: Bytes, options?: ProviderHookCallOptions): Promise<{ converted?: ConvertedResponse; upstreamError?: PluginUpstreamError }>;
    convertStreamEvent(plugin: unknown, ctx: PluginHookContext, event: StreamEvent | null, done: boolean, options?: ProviderHookCallOptions): Promise<{ result: StreamResult; state?: unknown; upstreamError?: PluginUpstreamError }>;
    signRequest(plugin: unknown, ctx: PluginCredentialContext, method: string, url: string, headers: Record<string, string>, bodySha256: string, options?: ProviderHookCallOptions): Promise<{ headers?: Record<string, string>; query?: Record<string, string> }>;
    credentialRejected?(plugin: unknown, ctx: PluginHookContext, status: number, headers: Record<string, string>, body: string, options?: ProviderHookCallOptions): Promise<boolean>;
  };
  limits: ProviderRelayLimits;
  /** `Adaptor.send` / `channel.DoRequest` — the proxied HTTP request of one step. */
  send(request: PluginRelaySend): Promise<PluginRelayUpstream>;
  /** `Adaptor.dialWebSocket`, only when a route opens a session. */
  dialWebSocket?(request: WebSocketRequest): Promise<PluginWebSocketSession>;
  hookContext(): PluginHookContext;
  credentialContext(): PluginCredentialContext;
  /** `Adaptor.SetupRequestHeader`: the headers the host built for the route (auth, overrides). */
  baseHeaders?(): Record<string, string>;
  callOptions(): ProviderHookCallOptions;
  /** `Adaptor.canRenew`: a credential that can log in again or a token that can be exchanged. */
  canRenew(): boolean;
  /** `Adaptor.renew`: re-prepare the key; false when it failed. */
  renew(): Promise<boolean>;
  /** `Adaptor.addTools` — billable tool names and their counts. */
  addTools(tools?: Record<string, number>): void;
  /** The client's method and whether it asked for a stream. */
  clientMethod: string;
  clientStream: boolean;
  /** `relaycommon.RelayInfo.IsStream` plus the route's own stream choice. */
  originModel: string;
  requestPath: string;
  /** Client multipart files that `$file` markers and form parts refer to. */
  files?: Record<string, FileSource>;
  /** `Adaptor.prepare`'s header effects from `prepareRequest`, first request only. */
  headerEffects?: unknown[];
  /** Headers the host already put on the request (auth, overrides); the plugin may not replace these. */
  protectedHeaders?: string[];
  /** `Adaptor.GetRequestURL` for the step's path/url, with the route query. */
  resolveURL(step: { path?: string; url?: string }): string;
  onUpstreamError?(error: PluginUpstreamError, fallbackStatus: number): PluginRelayClientResponse;
}

/** A client file a form part or `$file` marker refers to. */
export interface FileSource {
  filename: string;
  contentType: string;
  read(): Promise<Bytes>;
}

/** `stepOutcome`: the client reply, or the next request with the state it carries. */
interface StepOutcome {
  response?: PluginRelayClientResponse;
  next?: ConvertedRequest;
  state?: unknown;
  tools?: Record<string, number>;
}

/**
 * `Adaptor.runChain`: send the first request and every request the plugin chains
 * after it, and return the reply for the client. A rejected credential or token
 * is renewed once per client request, and the request it rejected goes again.
 */
export async function runProviderRelay(deps: ProviderRelayDeps, first: ConvertedRequest): Promise<PluginRelayClientResponse> {
  let step = first;
  let state = first.state;
  let renewed = false;
  let body: Bytes | null;
  let contentType: string;
  try {
    ({ body, contentType } = await requestBodyOf(first, deps.files));
  } catch (error) {
    throw relayError(`plugin convertRequest body: ${messageOf(error)}`);
  }
  for (let followUps = 0; ; ) {
    const upstream = await sendStep(deps, step, body, contentType, followUps === 0);
    const canRenew = deps.canRenew();
    let rejected = canRenew && (await rejectedByAuth(deps, upstream));
    const outcome = await readStep(deps, step, state, upstream, followUps === 0);
    rejected = rejected || (canRenew && outcome.response?.status === 401);
    if (rejected && !renewed) {
      renewed = true;
      if (await deps.renew()) {
        if (upstream.stream) await closeStream(upstream.stream);
        continue;
      }
    }
    deps.addTools(outcome.tools);
    if (outcome.next === undefined) {
      if (outcome.response === undefined) throw relayError('plugin chain ended without a response');
      return outcome.response;
    }
    if (++followUps > MAX_FOLLOW_UPS) {
      throw relayError(`plugin chained more than ${MAX_FOLLOW_UPS} requests`);
    }
    step = outcome.next;
    state = outcome.state;
    try {
      ({ body, contentType } = await nextRequestBody(step, deps.files));
    } catch (error) {
      throw relayError(`plugin ${keyOf(deps.plugin)} next request: ${messageOf(error)}`);
    }
    if (step.delayMs !== undefined && step.delayMs > 0) await sleep(step.delayMs, deps.callOptions().signal);
  }
}

/** `chain.go`'s dial failure, with the HTTP status of the rejected handshake. */
export class WebSocketDialError extends Error {
  constructor(message: string, public readonly status: number) {
    super(message);
  }
}

/**
 * `Adaptor.openWebSocket`: dial the upstream session a `convertRequest` result asks
 * for, send the messages it queued, and convert the frames it receives. A rejected
 * handshake renews the credential or token once and dials again.
 */
export async function openRelayWebSocket(deps: ProviderRelayDeps, first: ConvertedRequest): Promise<PluginRelayClientResponse> {
  const request = first.webSocket;
  if (request === undefined) throw relayError('plugin request has no upstream WebSocket session');
  if (deps.dialWebSocket === undefined) throw relayError(`plugin ${keyOf(deps.plugin)} has no upstream WebSocket transport`);
  let session: PluginWebSocketSession;
  try {
    session = await deps.dialWebSocket(request);
  } catch (error) {
    const rejected = error instanceof WebSocketDialError && error.status === 401;
    if (!rejected || !deps.canRenew() || !(await deps.renew())) throw error;
    session = await deps.dialWebSocket(request);
  }
  for (const message of request.messages ?? []) {
    try {
      await session.write(message);
    } catch (error) {
      await session.close();
      throw relayError(`upstream WebSocket write failed: ${messageOf(error)}`);
    }
  }
  return new StreamConverter(deps, first.state, session, request).respond();
}

/** `sendStep`: one request of the chain as `DoApiRequest` sends it. */
async function sendStep(deps: ProviderRelayDeps, step: ConvertedRequest, body: Buffer | null, contentType: string, first: boolean): Promise<PluginRelayUpstream> {
  const method = step.method !== undefined && step.method !== ''
    ? step.method
    : first
      ? deps.clientMethod
      : stepHasBody(step)
        ? 'POST'
        : 'GET';
  const url = new URL(deps.resolveURL({ path: step.path, url: step.url }));
  const headers: Record<string, string> = { ...(deps.baseHeaders?.() ?? {}) };
  if (contentType !== '') headers['Content-Type'] = contentType;
  for (const [name, value] of Object.entries(step.headers ?? {})) {
    if (name.trim().toLowerCase() === 'content-type' || isProtectedHeader(name, deps.protectedHeaders)) {
      throw relayError(`plugin ${keyOf(deps.plugin)} request header ${name} is set by the host`);
    }
    headers[name] = value;
  }
  if (body === null) delete headers['Content-Type'];
  if (first && deps.headerEffects !== undefined) applyHeaderEffects(headers, deps.headerEffects);
  const signURL = await deps.hooks.signRequest(
    deps.plugin,
    deps.credentialContext(),
    method,
    url.toString(),
    headers,
    bodyHash(body ?? Buffer.alloc(0)),
    deps.callOptions(),
  );
  for (const [name, value] of Object.entries(signURL.headers ?? {})) headers[name] = value;
  for (const [name, value] of Object.entries(signURL.query ?? {})) url.searchParams.set(name, value);
  return deps.send({ method, url: url.toString(), headers, body });
}

/** `readStep`: the outcome of one upstream reply. */
async function readStep(deps: ProviderRelayDeps, step: ConvertedRequest, state: unknown, upstream: PluginRelayUpstream, first: boolean): Promise<StepOutcome> {
  const success = upstream.status >= 200 && upstream.status < 300;
  if (success && step.nativeResponse) {
    return { response: { status: upstream.status, headers: upstream.headers, contentType: contentTypeOf(upstream.headers), body: upstream.body, stream: upstream.stream } };
  }
  if (success && streamedResponse(upstream, step, deps.clientStream, first)) {
    const converter = new StreamConverter(deps, state, upstream.stream ?? Readable.toWeb(Readable.from(upstream.body ?? Buffer.alloc(0))) as AsyncIterable<Bytes>, undefined, upstream.headers);
    return { response: await converter.respond() };
  }
  let raw: Buffer;
  try {
    raw = upstream.body ?? await readAll(upstream.stream ?? EMPTY_STREAM, deps.limits.maxBodyBytes);
  } catch (error) {
    if (!success && error instanceof BodyTooLargeError) return { response: { status: upstream.status, headers: upstream.headers, contentType: contentTypeOf(upstream.headers), body: error.partial } };
    throw error;
  }
  const hookCtx = { ...deps.hookContext(), state };
  const { converted, upstreamError } = await deps.hooks.convertResponse(deps.plugin, hookCtx, upstream.status, upstream.headers, raw, deps.callOptions());
  if (upstreamError !== undefined) {
    return { response: deps.onUpstreamError?.(upstreamError, upstream.status) ?? upstreamErrorResponse(upstreamError, upstream.status) };
  }
  if (converted === undefined) throw relayError(`plugin ${keyOf(deps.plugin)} convertResponse returned nothing`);
  if (converted.next !== undefined) return { next: converted.next, state: converted.state, tools: converted.tools };
  if (!success) return { response: { status: upstream.status, headers: upstream.headers, contentType: contentTypeOf(upstream.headers), body: raw } };
  return {
    response: {
      status: 200,
      headers: upstream.headers,
      contentType: converted.contentType ?? 'application/json',
      body: converted.body ?? Buffer.alloc(0),
    },
    tools: converted.tools,
  };
}

/** `streamedResponse`: the request's own stream choice, else the client's for the first request, else an event-stream content type. */
export function streamedResponse(upstream: { headers: Record<string, string> }, step: ConvertedRequest, clientStream: boolean, first: boolean): boolean {
  if (step.stream !== undefined) return step.stream;
  if (first && clientStream) return true;
  const contentType = (upstream.headers['content-type'] ?? '').toLowerCase();
  return contentType.startsWith('text/event-stream') || contentType.startsWith(EVENT_STREAM_CONTENT_TYPE);
}

/** `bodyHash`: the hex SHA-256 of a request body, which `signRequest` gets. */
export function bodyHash(body: Buffer): string {
  return createHash('sha256').update(body).digest('hex');
}

/** `nextRequestBody`: a chained request's body and content type. */
async function nextRequestBody(step: ConvertedRequest, files?: Record<string, FileSource>): Promise<{ body: Bytes | null; contentType: string }> {
  const { body, contentType } = await requestBodyOf(step, files);
  if (body === null || step.body === undefined) return { body, contentType };
  return { body: await replaceFileMarkers(body, files ?? {}), contentType };
}

/** `ConvertedRequest.HasBody`. */
function stepHasBody(step: ConvertedRequest): boolean {
  return step.body !== undefined || step.form !== undefined || step.file !== undefined;
}

/**
 * `Adaptor.upstreamBody`: the body and content type of a converted request —
 * its JSON body, a multipart form of its fields and files, or one client file.
 */
export async function requestBodyOf(step: ConvertedRequest, files?: Record<string, FileSource>): Promise<{ body: Bytes | null; contentType: string }> {
  if (step.body !== undefined) return { body: step.body, contentType: step.contentType ?? 'application/json' };
  if (step.file !== undefined) {
    const file = files?.[step.file];
    if (file === undefined) throw new Error(`request file ${step.file} is missing`);
    return { body: await file.read(), contentType: file.contentType };
  }
  if (step.form === undefined) return { body: null, contentType: '' };
  if (step.contentType !== undefined) throw new Error('a form request sets no content type');
  const single = singleFormFile(step.form, files ?? {});
  if (single !== null) return { body: await single.read(), contentType: singleContentType(single) };
  const boundary = `----PluginFormBoundary${createHash('md5').update(marshal(step.form)).digest('hex')}`;
  const parts: Buffer[] = [];
  const fields = Object.entries(step.form.fields ?? {}).sort(([a], [b]) => (a < b ? -1 : 1));
  for (const [name, value] of fields) {
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${escapeQuotes(name)}"\r\n\r\n${value}\r\n`));
  }
  for (const file of step.form.files ?? []) {
    const source = files?.[file.from];
    if (source === undefined) throw new Error(`request file ${file.from} is missing`);
    const contentType = file.contentType ?? source.contentType ?? 'application/octet-stream';
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${escapeQuotes(file.field)}"; filename="${escapeQuotes(file.filename ?? source.filename)}"\r\nContent-Type: ${contentType}\r\n\r\n`));
    parts.push(await source.read());
    parts.push(Buffer.from('\r\n'));
  }
  parts.push(Buffer.from(`--${boundary}--\r\n`));
  return { body: Buffer.concat(parts), contentType: `multipart/form-data; boundary=${boundary}` };
}

/** The one file of a form with no fields, which becomes the whole body. */
function singleFormFile(form: ConvertedForm, files: Record<string, FileSource>): FileSource | null {
  if (Object.keys(form.fields ?? {}).length > 0) return null;
  const files0 = form.files;
  if (files0 === undefined || files0.length !== 1) return null;
  return files[files0[0].from];
}

function singleContentType(file: FileSource): string {
  return file.contentType || 'application/octet-stream';
}

/**
 * `Adaptor.replaceFileMarkers`: replace every `{"$file": ref, "encoding": ...}`
 * object in a JSON body with the referenced client file's contents.
 */
export async function replaceFileMarkers(body: Buffer, files: Record<string, FileSource>): Promise<Bytes> {
  const markers = await fileMarkers(body.toString('utf8'), files);
  if (markers.length === 0) return body;
  const pieces: Buffer<ArrayBufferLike>[] = [];
  let offset = 0;
  for (const marker of markers) {
    pieces.push(body.subarray(offset, marker.start));
    pieces.push(marker.value);
    offset = marker.end;
  }
  pieces.push(body.subarray(offset));
  return Buffer.concat(pieces);
}

/** `Adaptor.fileMarkers`: the byte ranges of the markers and their replacements. */
async function fileMarkers(text: string, files: Record<string, FileSource>): Promise<Array<{ start: number; end: number; value: Buffer }>> {
  const found: Array<{ start: number; end: number; value: Buffer }> = [];
  const pattern = /\{\s*"\$file"\s*:\s*"([^"]+)"\s*,\s*"encoding"\s*:\s*"(base64|dataUrl)"\s*\}/g;
  let match: RegExpExecArray | null;
  let total = 0;
  while ((match = pattern.exec(text)) !== null) {
    const file = files[match[1]];
    if (file === undefined) throw new Error(`request file ${match[1]} is missing`);
    const raw = await file.read();
    total += raw.length;
    if (total > 1024 * 1024 * 1024) throw new Error('request files exceed 1GiB');
    const value = match[2] === 'base64' ? Buffer.from(raw.toString('base64')) : Buffer.from(`data:${file.contentType};base64,${raw.toString('base64')}`);
    found.push({ start: Buffer.byteLength(text.slice(0, match.index)), end: Buffer.byteLength(text.slice(0, match.index + match[0].length)), value });
  }
  return found;
}

/** `Adaptor.rejected` for the host-side check: 401 always, others need the hook. */
async function rejectedByAuth(deps: ProviderRelayDeps, upstream: PluginRelayUpstream): Promise<boolean> {
  if (upstream.status === 401) return true;
  if (upstream.status >= 200 && upstream.status < 300) return false;
  const hook = deps.hooks.credentialRejected;
  if (hook === undefined || !hasProviderHook(deps.plugin, 'credentialRejected')) return false;
  const raw = upstream.body ?? (await readPrefix(upstream.stream ?? EMPTY_STREAM, MAX_REJECTED_BODY_BYTES));
  try {
    return await hook(deps.plugin, deps.hookContext(), upstream.status, upstream.headers, raw.toString('utf8'), deps.callOptions());
  } catch {
    return false;
  }
}

/** `Adaptor.upstreamErrorResponse`: the plugin's error as an OpenAI-shaped reply. */
export function upstreamErrorResponse(error: PluginUpstreamError, fallbackStatus: number): PluginRelayClientResponse {
  const status = error.status !== 0 ? error.status : fallbackStatus !== 0 ? fallbackStatus : 500;
  const body = Buffer.from(marshal({ error: { message: error.message, type: error.errorType || 'upstream_error', code: error.errorCode || status } }));
  return { status, headers: {}, contentType: 'application/json', body };
}

const EMPTY_STREAM: AsyncIterable<Buffer<ArrayBufferLike>> = (async function* emptyStream() {})();

function escapeQuotes(value: string): string {
  return value.replace(/["\\\r\n]/g, '\\$&');
}

function contentTypeOf(headers: Record<string, string>): string {
  return headers['content-type'] ?? 'application/json';
}

function isProtectedHeader(name: string, protectedHeaders?: string[]): boolean {
  const lower = name.trim().toLowerCase();
  if ((protectedHeaders ?? []).includes(lower)) return true;
  return ['authorization', 'cookie', 'host', 'content-length', 'content-type', 'content-encoding', 'proxy-authorization'].includes(lower);
}

/** `requestpatch.Apply` for header.patch effects on the outgoing headers. */
function applyHeaderEffects(headers: Record<string, string>, effects: unknown[]): void {
  for (const effect of effects) {
    if (!isRecord(effect) || effect.type !== 'header.patch') continue;
    for (const name of Array.isArray(effect.remove) ? effect.remove : []) delete headers[String(name).toLowerCase()];
    for (const [name, value] of Object.entries(isRecord(effect.set) ? effect.set : {})) headers[name] = String(value);
  }
}

/** `readStep`'s `io.LimitReader`: read at most `limit + 1` bytes. */
async function readAll(source: AsyncIterable<Bytes>, limit: number): Promise<Bytes> {
  const pieces: Buffer<ArrayBufferLike>[] = [];
  let size = 0;
  for await (const chunk of source) {
    size += chunk.length;
    if (size > limit) throw new BodyTooLargeError(Buffer.concat([...pieces, chunk.subarray(0, chunk.length - (size - limit))]));
    pieces.push(chunk);
  }
  return Buffer.concat(pieces);
}

async function readPrefix(source: AsyncIterable<Bytes>, limit: number): Promise<Bytes> {
  const pieces: Buffer<ArrayBufferLike>[] = [];
  let size = 0;
  for await (const chunk of source) {
    pieces.push(chunk);
    size += chunk.length;
    if (size >= limit) break;
  }
  return Buffer.concat(pieces).subarray(0, limit);
}

async function closeStream(source: AsyncIterable<Bytes>): Promise<void> {
  const iterator = source[Symbol.asyncIterator]();
  await iterator.return?.();
}

class BodyTooLargeError extends Error {
  constructor(readonly partial: Buffer) {
    super('upstream response is too large');
  }
}

// ---------------------------------------------------------------------------
// stream.go
// ---------------------------------------------------------------------------

/**
 * `streamConverter`: read an upstream stream or WebSocket session event by event,
 * convert each one with `convertStreamEvent`, and serve what the plugin returns —
 * events as server-sent events for a streaming client, otherwise chunks or the
 * whole body.
 */
export class StreamConverter {
  private pending: Buffer[] = [];
  private pendingSize = 0;
  private done = false;
  private chunked = false;
  private hasBody = false;
  private body: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  private contentType = '';
  private closed = false;

  constructor(
    private readonly deps: ProviderRelayDeps,
    private readonly state: unknown,
    private readonly source: AsyncIterable<Bytes> | PluginWebSocketSession,
    private readonly webSocket?: WebSocketRequest,
    private readonly headers: Record<string, string> = {},
  ) {}

  /** `respond` minus the keep-alive pinger, which the host's SSE writer owns. */
  async respond(): Promise<PluginRelayClientResponse> {
    const first = await this.nextOutput();
    if (first === null) throw relayError(`plugin ${keyOf(this.deps.plugin)} convertStreamEvent ended without a body for a non-streaming request`);
    const headers = { ...this.headers };
    delete headers['content-length'];
    delete headers['content-encoding'];
    if (this.deps.clientStream) return { status: 200, headers, contentType: 'text/event-stream', stream: this.readStream() };
    if (this.hasBody) return { status: 200, headers, contentType: this.contentType, body: this.body };
    return { status: 200, headers, contentType: this.contentType, stream: this.readStream() };
  }

  private async *readStream(): AsyncIterable<Bytes> {
    try {
      for (;;) {
        while (this.pendingSize > 0) yield this.takePending();
        if (this.done || this.hasBody) return;
        const output = await this.convertNext();
        if (output === null) return;
        if (this.deps.clientStream && this.pendingSize === 0) yield Buffer.from('\n');
      }
    } finally {
      await this.close();
    }
  }

  private takePending(): Buffer {
    const chunk = this.pending.shift() ?? Buffer.alloc(0);
    this.pendingSize = Math.max(0, this.pendingSize - chunk.length);
    return chunk;
  }

  private queue(chunk: Buffer): void {
    if (chunk.length === 0) return;
    this.pending.push(chunk);
    this.pendingSize += chunk.length;
  }

  /** Converts events until the plugin returns its first output. */
  private async nextOutput(): Promise<boolean | null> {
    for (;;) {
      if (this.pendingSize > 0 || this.hasBody) return true;
      if (this.done) return null;
      if (await this.convertNext() === null) return null;
      if (this.deps.clientStream && this.pendingSize > 0) return true;
    }
  }

  /** `convertNext`: one upstream event, or the end of the stream, through the hook. */
  private async convertNext(): Promise<'output' | 'upstream-error' | null> {
    const read = await this.readEvent();
    let result: StreamResult;
    let state: unknown;
    let upstreamError: PluginUpstreamError | undefined;
    if (read === null) {
      this.done = true;
      ({ result, state, upstreamError } = await this.deps.hooks.convertStreamEvent(this.deps.plugin, this.hookContext(), null, true, this.deps.callOptions()));
    } else {
      ({ result, state, upstreamError } = await this.deps.hooks.convertStreamEvent(this.deps.plugin, this.hookContext(), read, false, this.deps.callOptions()));
    }
    if (state !== undefined) this.stateRef = state;
    if (upstreamError !== undefined) {
      this.error = upstreamError;
      return 'upstream-error';
    }
    this.deps.addTools(result.tools);
    this.enqueue(result);
    if (this.webSocket !== undefined || this.source !== undefined && isSession(this.source)) {
      for (const message of result.send ?? []) await (this.source as PluginWebSocketSession).write(message);
      if (result.close || this.hasBody) await (this.source as PluginWebSocketSession).close();
    } else if ((result.send ?? []).length > 0 || result.close) {
      throw relayError(`plugin ${keyOf(this.deps.plugin)} convertStreamEvent result: send and close need an upstream WebSocket`);
    } else if (this.hasBody) {
      await this.close();
    }
    return 'output';
  }

  private error?: PluginUpstreamError;
  private events?: AsyncIterator<StreamEvent>;
  private stateRef: unknown;

  private hookContext(): PluginHookContext {
    return { ...this.deps.hookContext(), state: this.stateRef ?? this.state };
  }

  /** `queue`: events for a streaming client, chunks or the body for the rest. */
  private enqueue(result: StreamResult): void {
    if (this.deps.clientStream) {
      if ((result.events ?? []).length === 0) throw relayError('chunks and body answer a non-streaming request; return events');
      for (const event of result.events ?? []) {
        if (event.event !== undefined && event.event !== '') this.queue(Buffer.from(`event: ${event.event}\n`));
        for (const line of (event.data ?? '').split('\n')) this.queue(Buffer.from(`data: ${line.replace(/\r$/, '')}\n`));
        this.queue(Buffer.from('\n'));
      }
      return;
    }
    if ((result.events ?? []).length > 0) throw relayError('events answer a streaming request; return chunks or a body');
    if (result.hasBody) {
      if (this.chunked) throw relayError('a body cannot follow chunks');
      this.hasBody = true;
      this.body = result.body ?? Buffer.alloc(0);
      this.contentType = result.contentType ?? 'application/json';
      return;
    }
    for (const chunk of result.chunks ?? []) {
      if (!this.chunked) {
        this.chunked = true;
        this.contentType = result.contentType ?? 'application/octet-stream';
      }
      this.queue(chunk);
    }
  }

  /** `source.next`: one event of the byte stream, the event stream, or the session. */
  private async readEvent(): Promise<StreamEvent | null> {
    if (isSession(this.source)) return this.readSession();
    const contentType = (this.headers["content-type"] ?? "").toLowerCase();
    this.events ??= (contentType.startsWith(EVENT_STREAM_CONTENT_TYPE)
      ? eventStreamEvents(this.source as AsyncIterable<Bytes>, this.deps.limits.maxEventBytes)
      : lineEvents(this.source as AsyncIterable<Bytes>, contentType.startsWith("text/event-stream")))[Symbol.asyncIterator]();
    const next = await this.events.next();
    return next.done ? null : next.value;
  }


  private async readSession(): Promise<StreamEvent | null> {
    const message = await (this.source as PluginWebSocketSession).read();
    if (message === null) return null;
    if (message.binary !== undefined) {
      if (message.binary.length > this.deps.limits.maxEventBytes) throw relayError(`upstream WebSocket message exceeds ${this.deps.limits.maxEventBytes} bytes`);
      return { binary: message.binary };
    }
    return { data: message.text ?? '' };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (isSession(this.source)) await (this.source as PluginWebSocketSession).close();
    else await closeStream(this.source);
  }
}

function isSession(source: AsyncIterable<Bytes> | PluginWebSocketSession): source is PluginWebSocketSession {
  return typeof (source as PluginWebSocketSession).read === 'function';
}

/** `lineSource`: server-sent events, or the non-empty lines of a byte stream. */
export async function* lineEvents(source: AsyncIterable<Bytes>, sse: boolean): AsyncIterable<StreamEvent> {
  let buffer: Bytes = Buffer.alloc(0);
  let data: string[] = [];
  let hasData = false;
  let event = '';
  const limit = 128 * 1024 * 1024;
  for await (const chunk of source) {
    buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
    if (buffer.length > limit) throw relayError(`upstream stream line exceeds ${limit} bytes`);
    for (;;) {
      const index = buffer.indexOf(0x0a);
      if (index === -1) break;
      const line = buffer.subarray(0, index).toString('utf8').replace(/\r$/, '');
      buffer = buffer.subarray(index + 1);
      if (!sse) {
        if (line.trim() !== '') yield { data: line };
        continue;
      }
      if (line === '') {
        if (hasData || event !== '') {
          yield { event: event || undefined, data: data.join('\n') };
          data = [];
          hasData = false;
          event = '';
        }
        continue;
      }
      if (line.startsWith(':')) continue;
      const [name, value] = splitLine(line);
      if (name === 'event') event = value;
      else if (name === 'data') {
        data.push(value);
        hasData = true;
      }
    }
  }
  const rest = buffer.toString('utf8').replace(/\r$/, '');
  if (!sse) {
    if (rest.trim() !== '') yield { data: rest };
    return;
  }
  if (rest !== '') {
    const [name, value] = splitLine(rest);
    if (name === 'event') event = value;
    else if (name === 'data') {
      data.push(value);
      hasData = true;
    }
  }
  if (hasData || event !== '') yield { event: event || undefined, data: data.join('\n') };
}

function splitLine(line: string): [string, string] {
  const index = line.indexOf(':');
  if (index === -1) return [line, ''];
  return [line.slice(0, index), line.slice(index + 1).replace(/^ /, '')];
}

/** `eventStreamReader` over an async byte source. */
export async function* eventStreamEvents(source: AsyncIterable<Bytes>, limit: number): AsyncIterable<StreamEvent> {
  const queue = new ChunkQueue(source);
  const reader = new EventStreamReader(limit, (byteLength) => queue.fill(byteLength));
  for (;;) {
    const message = await reader.next();
    if (message === null) return;
    yield message.event === '' ? { data: message.data } : { event: message.event, data: message.data };
  }
}

class ChunkQueue {
  constructor(private readonly source: AsyncIterable<Bytes>) {}
  private iterator?: AsyncIterator<Buffer>;

  async fill(byteLength: number): Promise<Buffer | null> {
    this.iterator ??= this.source[Symbol.asyncIterator]();
    const { value, done } = await this.iterator.next();
    if (done) return null;
    void byteLength;
    return value;
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => signal?.removeEventListener('abort', abort), ms);
    const abort = () => {
      clearTimeout(timer);
      reject(new Error('client left during the plugin chain delay'));
    };
    signal?.addEventListener('abort', abort, { once: true });
  });
}

function keyOf(plugin: unknown): string {
  return (plugin as { key?: string }).key ?? 'unknown';
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** A `types.NewError` with the bad-response code the chain failures use. */
export class ProviderRelayError extends Error {
  constructor(message: string, readonly code = 'bad_response_status_code') {
    super(message);
    this.name = 'ProviderRelayError';
  }
}

function relayError(message: string): Error {
  return new ProviderRelayError(message);
}
