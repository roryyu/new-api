import { request as httpRequest, type IncomingHttpHeaders, type IncomingMessage } from 'node:http';
import { request as httpsRequest, type RequestOptions as HttpsRequestOptions } from 'node:https';
import { connect as tcpConnect, isIP, type Socket } from 'node:net';
import { connect as tlsConnect, type TLSSocket } from 'node:tls';
import { lookup } from 'node:dns/promises';
import type { LookupFunction } from 'node:net';
import { createGunzip, createInflate } from 'node:zlib';
import type { Channel } from '../../generated/sqlite';
import { unmarshal } from '../common/json';
import { pathEscape, queryEscape } from '../http/url-log';
import { parseChannelSettings } from '../relaykit/dto/channel-settings';

export interface ChannelHttpResponse {
  status: number;
  headers: IncomingHttpHeaders;
  body: Buffer;
}

export interface ChannelHttpStreamResponse {
  status: number;
  headers: IncomingHttpHeaders;
  stream: IncomingMessage;
}

export type ChannelHttpMethod = 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'OPTIONS';

export interface ChannelHttpRequest {
  method: ChannelHttpMethod;
  url: string;
  headers?: Record<string, string>;
  body?: Buffer;
  signal?: AbortSignal;
  timeoutMs?: number;
  responseHeaderTimeoutMs?: number;
  maxBytes?: number;
  followRedirects?: boolean;
  resolveAddress?: (url: URL) => Promise<LookupFunction>;
  redirectHeaders?: Record<string, string>;
  validateRedirect?: (url: URL, previousUrl: URL, method: ChannelHttpMethod, hasBody: boolean) => void | Promise<void>;
  authorizeRedirect?: (url: URL, previousUrl: URL) => boolean;
}

const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const SENSITIVE_HEADERS = new Set(['authorization', 'www-authenticate', 'cookie', 'cookie2', 'proxy-authorization', 'proxy-authenticate']);

function parseTarget(raw: string): { url: URL; secure: boolean } {
  const url = new URL(raw);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('unsupported protocol');
  if (url.username !== '' || url.password !== '') throw new Error('URL credentials are not allowed');
  return { url, secure: url.protocol === 'https:' };
}

function urlHostname(url: URL): string {
  return url.hostname.replace(/^\[|\]$/g, '');
}

function targetPort(target: URL): number {
  return Number(target.port || (target.protocol === 'https:' ? 443 : 80));
}

function requestSecrets(key: string, url: string, headers: Record<string, string> = {}): string[] {
  const secrets = [key.trim(), ...Object.values(headers)];
  try {
    for (const value of new URL(url).searchParams.values()) secrets.push(value);
  } catch {}
  return secrets;
}

function redact(message: string, secrets: readonly string[]): string {
  let result = message;
  for (const secret of new Set(secrets.map((value) => value.trim()))) {
    if (secret === '') continue;
    const escaped = queryEscape(secret);
    for (const spelling of new Set([secret, escaped, escaped.replaceAll('+', '%20'), pathEscape(secret)])) {
      if (spelling !== '') result = result.replaceAll(spelling, '[REDACTED]');
    }
  }
  return result;
}

export function channelRequestError(
  error: unknown,
  key: string,
  url: string,
  headers: Record<string, string> = {},
): Error {
  const message = error instanceof Error ? error.message : String(error);
  const sanitized = new Error(redact(message, requestSecrets(key, url, headers)));
  if (error instanceof Error) sanitized.name = error.name;
  return sanitized;
}

function channelSetting(channel: Pick<Channel, 'setting'>): ReturnType<typeof parseChannelSettings> {
  try {
    return parseChannelSettings(unmarshal(channel.setting ?? '{}'));
  } catch {
    return parseChannelSettings({});
  }
}

export function parseProxy(raw: string): URL | null {
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  const proxy = new URL(trimmed);
  const protocol = proxy.protocol.toLowerCase();
  if (!['http:', 'https:', 'socks5:', 'socks5h:'].includes(protocol)) throw new Error('unsupported proxy protocol');
  if (urlHostname(proxy) === '') throw new Error('proxy URL must include a host');
  if (proxy.port !== '') {
    const port = Number(proxy.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('proxy URL must include a valid port');
  }
  proxy.protocol = protocol;
  proxy.pathname = '';
  proxy.search = '';
  proxy.hash = '';
  if ((protocol === 'socks5:' || protocol === 'socks5h:') && proxy.port === '') proxy.port = '1080';
  return proxy;
}

class SocketReader {
  private buffered: Buffer = Buffer.alloc(0);
  private pending: { size: number; resolve: (value: Buffer) => void; reject: (error: Error) => void } | null = null;
  private failure: Error | null = null;
  private ended = false;

  constructor(private readonly socket: Socket) {
    socket.on('data', this.onData);
    socket.on('error', this.onError);
    socket.on('end', this.onEnd);
    socket.on('close', this.onClose);
    socket.resume();
  }

  read(size: number): Promise<Buffer> {
    if (this.failure !== null) return Promise.reject(this.failure);
    if (this.ended) return Promise.reject(new Error('proxy connection closed'));
    if (this.buffered.length >= size) {
      const result = this.buffered.subarray(0, size);
      this.buffered = this.buffered.subarray(size);
      return Promise.resolve(result);
    }
    return new Promise((resolve, reject) => {
      this.pending = { size, resolve, reject };
    });
  }

  finish(): void {
    this.socket.off('data', this.onData);
    this.socket.off('error', this.onError);
    this.socket.off('end', this.onEnd);
    this.socket.off('close', this.onClose);
    if (this.buffered.length > 0) this.socket.unshift(this.buffered);
    this.buffered = Buffer.alloc(0);
    this.socket.pause();
    this.pending?.reject(new Error('proxy connection closed'));
    this.pending = null;
  }

  private readonly onData = (chunk: Buffer): void => {
    this.buffered = this.buffered.length === 0 ? chunk : Buffer.concat([this.buffered, chunk]);
    this.fulfill();
  };

  private readonly onError = (error: Error): void => {
    this.failure = error;
    this.pending?.reject(error);
    this.pending = null;
  };

  private readonly onEnd = (): void => {
    this.ended = true;
    if (this.buffered.length === 0) {
      this.failure = new Error('proxy connection closed');
      this.pending?.reject(this.failure);
      this.pending = null;
    } else if (this.pending !== null && this.buffered.length < this.pending.size) {
      this.failure = new Error('proxy connection closed');
      this.pending.reject(this.failure);
      this.pending = null;
    } else {
      this.fulfill();
    }
  };

  private readonly onClose = (): void => {
    if (!this.ended) this.onEnd();
  };

  private fulfill(): void {
    const pending = this.pending;
    if (pending === null || this.buffered.length < pending.size) return;
    const result = this.buffered.subarray(0, pending.size);
    this.buffered = this.buffered.subarray(pending.size);
    this.pending = null;
    pending.resolve(result);
  }
}

async function readExactly(reader: SocketReader, size: number): Promise<Buffer> {
  return reader.read(size);
}

function ipv6Bytes(host: string): Buffer {
  let address = host;
  if (address.includes('.')) {
    const lastColon = address.lastIndexOf(':');
    const ipv4 = address.slice(lastColon + 1);
    const bytes = ipv4.split('.').map(Number);
    const high = ((bytes[0] << 8) | bytes[1]).toString(16);
    const low = ((bytes[2] << 8) | bytes[3]).toString(16);
    address = `${address.slice(0, lastColon + 1)}${high}:${low}`;
  }
  const halves = address.split('::');
  if (halves.length > 2) throw new Error('invalid IPv6 address');
  const left = halves[0] === '' ? [] : halves[0].split(':');
  const right = halves.length === 1 || halves[1] === '' ? [] : halves[1].split(':');
  const missing = 8 - left.length - right.length;
  if (halves.length === 1 && missing !== 0 || missing < 0) throw new Error('invalid IPv6 address');
  const groups = halves.length === 2 ? [...left, ...Array<string>(missing).fill('0'), ...right] : left;
  const bytes = Buffer.alloc(16);
  for (let index = 0; index < groups.length; index += 1) {
    const value = Number.parseInt(groups[index], 16);
    bytes[index * 2] = value >>> 8;
    bytes[index * 2 + 1] = value & 0xff;
  }
  return bytes;
}

function socksAddress(type: 1 | 3 | 4, host: string): Buffer {
  if (type === 1) return Buffer.concat([Buffer.from([1]), Buffer.from(host.split('.').map(Number))]);
  if (type === 4) return Buffer.concat([Buffer.from([4]), ipv6Bytes(host)]);
  const bytes = Buffer.from(host);
  if (bytes.length > 255) throw new Error('SOCKS target hostname is too long');
  return Buffer.concat([Buffer.from([3, bytes.length]), bytes]);
}

async function waitForSocket(socket: Socket, event: 'connect' | 'secureConnect', signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const cleanup = (): void => {
      socket.off(event, connected);
      socket.off('error', failed);
      signal?.removeEventListener('abort', aborted);
    };
    const connected = (): void => { cleanup(); resolve(); };
    const failed = (error: Error): void => { cleanup(); reject(error); };
    const aborted = (): void => {
      cleanup();
      socket.destroy();
      reject(signal?.reason ?? new Error('request aborted'));
    };
    socket.once(event, connected);
    socket.once('error', failed);
    if (signal?.aborted) aborted();
    else signal?.addEventListener('abort', aborted, { once: true });
  });
}

async function socksConnect(proxy: URL, target: URL, signal?: AbortSignal): Promise<Socket> {
  const socket = tcpConnect({ host: urlHostname(proxy), port: Number(proxy.port || 1080), signal });
  await waitForSocket(socket, 'connect', signal);
  const reader = new SocketReader(socket);
  try {
    const hasAuth = proxy.username !== '' || proxy.password !== '';
    const methods = hasAuth ? [0, 2] : [0];
    socket.write(Buffer.concat([Buffer.from([5, methods.length]), Buffer.from(methods)]));
    const greeting = await readExactly(reader, 2);
    if (greeting[0] !== 5 || greeting[1] === 0xff) throw new Error('SOCKS proxy authentication failed');
    if (greeting[1] === 2) {
      const username = decodeURIComponent(proxy.username);
      const password = decodeURIComponent(proxy.password);
      if (Buffer.byteLength(username) > 255 || Buffer.byteLength(password) > 255) throw new Error('SOCKS credentials are too long');
      socket.write(Buffer.concat([
        Buffer.from([1, Buffer.byteLength(username)]), Buffer.from(username),
        Buffer.from([Buffer.byteLength(password)]), Buffer.from(password),
      ]));
      const auth = await readExactly(reader, 2);
      if (auth[0] !== 1 || auth[1] !== 0) throw new Error('SOCKS proxy authentication failed');
    } else if (greeting[1] !== 0) {
      throw new Error('SOCKS proxy selected an unsupported authentication method');
    }
    const targetHost = urlHostname(target);
    let host = targetHost;
    let type: 1 | 3 | 4 = isIP(host) === 4 ? 1 : isIP(host) === 6 ? 4 : 3;
    if (proxy.protocol === 'socks5:' && type === 3) {
      const resolved = await lookup(host, { verbatim: true });
      host = resolved.address;
      type = resolved.family === 4 ? 1 : 4;
    }
    const port = targetPort(target);
    socket.write(Buffer.concat([
      Buffer.from([5, 1, 0]), socksAddress(type, host), Buffer.from([port >>> 8, port & 0xff]),
    ]));
    const reply = await readExactly(reader, 4);
    if (reply[0] !== 5 || reply[1] !== 0) throw new Error(`SOCKS proxy connection failed: ${reply[1]}`);
    const remaining = reply[3] === 1 ? 4 : reply[3] === 4 ? 16 : reply[3] === 3 ? (await readExactly(reader, 1))[0] : -1;
    if (remaining < 0) throw new Error('SOCKS proxy returned an invalid address type');
    await readExactly(reader, remaining + 2);
    return socket;
  } catch (error) {
    socket.destroy();
    throw error;
  } finally {
    reader.finish();
  }
}

async function httpProxyConnect(proxy: URL, target: URL, insecure: boolean, signal?: AbortSignal): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const secureProxy = proxy.protocol === 'https:';
    const options: HttpsRequestOptions = {
      host: urlHostname(proxy),
      port: Number(proxy.port || (secureProxy ? 443 : 80)),
      method: 'CONNECT',
      path: `${isIP(urlHostname(target)) === 6 ? `[${urlHostname(target)}]` : urlHostname(target)}:${targetPort(target)}`,
      signal,
      rejectUnauthorized: !insecure,
      agent: false,
      headers: proxy.username === '' ? {} : {
        'Proxy-Authorization': `Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString('base64')}`,
      },
    };
    const request = secureProxy ? httpsRequest(options) : httpRequest(options);
    request.once('connect', (response, socket) => {
      if (response.statusCode !== 200) {
        socket.destroy();
        reject(new Error(`proxy CONNECT failed: status code: ${response.statusCode}`));
        return;
      }
      resolve(socket);
    });
    request.once('error', reject);
    request.end();
  });
}

async function openSocket(
  target: { url: URL; secure: boolean },
  proxy: URL | null,
  insecure: boolean,
  signal?: AbortSignal,
  lookupAddress?: LookupFunction,
): Promise<Socket | TLSSocket> {
  let socket: Socket;
  if (proxy !== null && (proxy.protocol === 'http:' || proxy.protocol === 'https:')) {
    if (!target.secure) {
      socket = tcpConnect({
        host: urlHostname(proxy),
        port: Number(proxy.port || (proxy.protocol === 'https:' ? 443 : 80)),
        signal,
      });
      await waitForSocket(socket, 'connect', signal);
      if (proxy.protocol === 'https:') {
        const secureProxy = tlsConnect({
          socket,
          servername: isIP(urlHostname(proxy)) === 0 ? urlHostname(proxy) : undefined,
          rejectUnauthorized: !insecure,
        });
        await waitForSocket(secureProxy, 'secureConnect', signal);
        return secureProxy;
      }
      return socket;
    }
    const proxySocket = await httpProxyConnect(proxy, target.url, insecure, signal);
    const secureSocket = tlsConnect({
      socket: proxySocket,
      servername: isIP(urlHostname(target.url)) === 0 ? urlHostname(target.url) : undefined,
      rejectUnauthorized: !insecure,
    });
    await waitForSocket(secureSocket, 'secureConnect', signal);
    return secureSocket;
  }
  if (proxy !== null && (proxy.protocol === 'socks5:' || proxy.protocol === 'socks5h:')) {
    socket = await socksConnect(proxy, target.url, signal);
  } else {
    socket = tcpConnect({ host: urlHostname(target.url), port: targetPort(target.url), signal, lookup: lookupAddress });
    await waitForSocket(socket, 'connect', signal);
  }
  if (!target.secure) return socket;
  const secureSocket = tlsConnect({
    socket,
    servername: isIP(urlHostname(target.url)) === 0 ? urlHostname(target.url) : undefined,
    rejectUnauthorized: !insecure,
  });
  await waitForSocket(secureSocket, 'secureConnect', signal);
  return secureSocket;
}

function collectResponse(response: IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const encoding = String(response.headers['content-encoding'] ?? '').toLowerCase();
    const decoder = encoding === 'gzip' ? createGunzip() : encoding === 'deflate' ? createInflate() : null;
    const chunks: Buffer[] = [];
    let size = 0;
    let compressedSize = 0;
    let settled = false;
    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      response.destroy();
      decoder?.destroy();
      reject(error);
    };
    const onData = (chunk: Buffer): void => {
      if (settled) return;
      size += chunk.length;
      if (size > maxBytes) {
        fail(new Error('channel response too large'));
        return;
      }
      chunks.push(chunk);
    };
    const done = (): void => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    };
    if (decoder === null) {
      response.on('data', onData);
    } else {
      response.on('data', (chunk: Buffer) => {
        compressedSize += chunk.length;
        if (compressedSize > maxBytes * 8 + 64 * 1024) fail(new Error('channel response too large'));
      });
      decoder.on('data', onData);
      response.pipe(decoder);
    }
    response.on('end', () => decoder === null ? done() : decoder.end());
    response.on('aborted', () => fail(new Error('channel response aborted')));
    response.on('error', fail);
    decoder?.on('error', fail);
    decoder?.on('end', done);
  });
}

async function sendOnce(
  request: ChannelHttpRequest,
  target: { url: URL; secure: boolean },
  proxy: URL | null,
  insecure: boolean,
  signal: AbortSignal,
  lookupAddress: LookupFunction | undefined,
  streamResponse: false,
): Promise<ChannelHttpResponse>;
async function sendOnce(
  request: ChannelHttpRequest,
  target: { url: URL; secure: boolean },
  proxy: URL | null,
  insecure: boolean,
  signal: AbortSignal,
  lookupAddress: LookupFunction | undefined,
  streamResponse: true,
): Promise<ChannelHttpStreamResponse>;
async function sendOnce(
  request: ChannelHttpRequest,
  target: { url: URL; secure: boolean },
  proxy: URL | null,
  insecure: boolean,
  signal: AbortSignal,
  lookupAddress: LookupFunction | undefined,
  streamResponse: boolean,
): Promise<ChannelHttpResponse | ChannelHttpStreamResponse> {
  const socket = await openSocket(target, proxy, insecure, signal, lookupAddress);
  const transport = target.secure ? httpsRequest : httpRequest;
  const plainHttpProxy = proxy !== null && (proxy.protocol === 'http:' || proxy.protocol === 'https:') && !target.secure;
  const headers: Record<string, string> = { 'Accept-Encoding': 'gzip, deflate', ...request.headers };
  let hostOverride: string | undefined;
  for (const name of Object.keys(headers)) {
    if (name.toLowerCase() === 'host') {
      hostOverride = headers[name];
      delete headers[name];
    }
  }
  if (plainHttpProxy && proxy.username !== '') {
    headers['Proxy-Authorization'] = `Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString('base64')}`;
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (callback: () => void): void => {
      if (settled) return;
      settled = true;
      callback();
    };
    const outgoing = transport(target.url, {
      method: request.method,
      path: plainHttpProxy ? target.url.toString() : `${target.url.pathname}${target.url.search}`,
      headers,
      host: hostOverride,
      createConnection: () => socket,
      agent: false,
      signal,
    }, (response) => {
      if (streamResponse) {
        finish(() => resolve({ status: response.statusCode ?? 0, headers: response.headers, stream: response }));
        return;
      }
      collectResponse(response, request.maxBytes ?? 1024 * 1024).then((body) => {
        finish(() => resolve({ status: response.statusCode ?? 0, headers: response.headers, body }));
      }, (error) => finish(() => reject(error)));
    });
    outgoing.once('error', (error) => finish(() => { socket.destroy(); reject(error); }));
    if (request.body === undefined) outgoing.end();
    else outgoing.end(request.body);
  });
}

export async function sendChannelHttp(
  channel: Pick<Channel, 'setting'>,
  request: ChannelHttpRequest,
): Promise<ChannelHttpResponse> {
  return await performChannelHttp(channel, request, false) as ChannelHttpResponse;
}

export async function openChannelHttpStream(
  channel: Pick<Channel, 'setting'>,
  request: ChannelHttpRequest,
): Promise<ChannelHttpStreamResponse> {
  return await performChannelHttp(channel, request, true) as ChannelHttpStreamResponse;
}

/**
 * `channel.DoWssRequest`'s socket: a connection to the target through the
 * channel's proxy and TLS setting, for a caller that performs its own handshake.
 * The socket is destroyed when the signal aborts.
 */
export async function openChannelSocket(
  channel: Pick<Channel, 'setting'>,
  rawUrl: string,
  signal?: AbortSignal,
  resolveAddress?: () => Promise<LookupFunction | undefined>,
): Promise<{ socket: Socket; path: string }> {
  const settings = channelSetting(channel);
  const proxy = parseProxy(settings.proxy);
  const target = parseWebSocketTarget(rawUrl);
  const aborted = (): void => {
    socket.destroy();
  };
  const opened = await openSocket(target, proxy, settings.tls_insecure_skip_verify === true, signal, resolveAddress === undefined ? undefined : await resolveAddress());
  const socket = opened as Socket;
  signal?.addEventListener('abort', aborted, { once: true });
  socket.once('close', () => signal?.removeEventListener('abort', aborted));
  const plainHttpProxy = proxy !== null && (proxy.protocol === 'http:' || proxy.protocol === 'https:') && !target.secure;
  return {
    socket,
    path: plainHttpProxy ? target.url.toString() : `${target.url.pathname}${target.url.search}`,
  };
}

/** The target of a WebSocket dial: `ws`/`wss` or the `http`/`https` equivalent. */
function parseWebSocketTarget(raw: string): { url: URL; secure: boolean } {
  const httpUrl = raw.startsWith('ws://') ? `http://${raw.slice('ws://'.length)}` : raw;
  const secureUrl = raw.startsWith('wss://') ? `https://${raw.slice('wss://'.length)}` : httpUrl;
  const target = parseTarget(secureUrl);
  if (target.url.protocol !== 'http:' && target.url.protocol !== 'https:') throw new Error('unsupported protocol');
  return target;
}

async function performChannelHttp(
  channel: Pick<Channel, 'setting'>,
  request: ChannelHttpRequest,
  streamResponse: boolean,
): Promise<ChannelHttpResponse | ChannelHttpStreamResponse> {
  const settings = channelSetting(channel);
  const proxy = parseProxy(settings.proxy);
  const controller = new AbortController();
  const aborted = (): void => controller.abort(request.signal?.reason ?? new Error('request aborted'));
  if (request.signal?.aborted) aborted();
  else request.signal?.addEventListener('abort', aborted, { once: true });
  const timeoutMs = request.timeoutMs ?? 30_000;
  const timer = timeoutMs > 0 ? setTimeout(() => controller.abort(new Error('channel request timed out')), timeoutMs) : null;
  const headerTimeoutMs = request.responseHeaderTimeoutMs ?? 0;
  const headerTimer = headerTimeoutMs > 0 ? setTimeout(() => controller.abort(new Error('channel response headers timed out')), headerTimeoutMs) : null;
  let current = request;
  let credentialsStripped = false;
  try {
    for (let redirects = 0; redirects <= 10; redirects += 1) {
      controller.signal.throwIfAborted();
      const target = parseTarget(current.url);
      const lookupAddress = current.resolveAddress === undefined ? undefined : await current.resolveAddress(target.url);
      const response = streamResponse
        ? await sendOnce(current, target, proxy, settings.tls_insecure_skip_verify === true, controller.signal, lookupAddress, true)
        : await sendOnce(current, target, proxy, settings.tls_insecure_skip_verify === true, controller.signal, lookupAddress, false);
      const location = response.headers['location'];
      if (request.followRedirects === false || !REDIRECTS.has(response.status) || typeof location !== 'string') {
        if (headerTimer !== null) clearTimeout(headerTimer);
        return response;
      }
      if (redirects === 10) throw new Error('stopped after 10 redirects');
      if (streamResponse) (response as ChannelHttpStreamResponse).stream.resume();
      const next = new URL(location, target.url);
      if (next.protocol === 'http:' && target.url.protocol === 'https:') throw new Error('HTTPS downgrade is not allowed');
      const rewritesMethod = response.status === 301 || response.status === 302 || response.status === 303;
      const method = rewritesMethod && current.method !== 'GET' && current.method !== 'HEAD' ? 'GET' : current.method;
      let body = rewritesMethod ? undefined : current.body;
      await request.validateRedirect?.(next, target.url, method, body !== undefined);
      const destinationAuthorized = request.authorizeRedirect?.(next, target.url) ?? true;
      const headers = { ...current.headers };
      if (credentialsStripped || !destinationAuthorized) {
        credentialsStripped = true;
        body = undefined;
        for (const name of Object.keys(headers)) {
          if (!['accept', 'accept-language'].includes(name.toLowerCase())) delete headers[name];
        }
      } else if (next.origin !== target.url.origin) {
        for (const name of Object.keys(headers)) {
          if (SENSITIVE_HEADERS.has(name.toLowerCase())) delete headers[name];
        }
      }
      for (const [name, value] of Object.entries(current.redirectHeaders ?? {})) headers[name] = value;
      current = { ...current, method, url: next.toString(), headers, body };
    }
    throw new Error('stopped after 10 redirects');
  } catch (error) {
    throw channelRequestError(error, '', current.url, current.headers);
  } finally {
    if (timer !== null) clearTimeout(timer);
    if (headerTimer !== null) clearTimeout(headerTimer);
    request.signal?.removeEventListener('abort', aborted);
  }
}

export async function readChannelJson(
  channel: Pick<Channel, 'setting' | 'key'>,
  request: ChannelHttpRequest,
): Promise<unknown> {
  let response: ChannelHttpResponse;
  try {
    response = await sendChannelHttp(channel, {
      ...request,
      authorizeRedirect: request.authorizeRedirect ?? ((next, previous) => next.origin === previous.origin),
    });
  } catch (error) {
    throw channelRequestError(error, channel.key ?? '', request.url, request.headers);
  }
  if (response.status !== 200) throw channelRequestError(new Error(`status code: ${response.status}`), channel.key ?? '', request.url, request.headers);
  try {
    return unmarshal(response.body.toString('utf8'));
  } catch (error) {
    throw channelRequestError(error, channel.key ?? '', request.url, request.headers);
  }
}
