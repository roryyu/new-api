import type { IncomingMessage } from 'node:http';
import { isIP, type LookupFunction } from 'node:net';
import type { Request } from 'express';
import { Injectable } from '@nestjs/common';
import type { Task } from '../../generated/sqlite';
import { getChannelBaseURL } from '../common/constants';
import { marshal, unmarshal } from '../common/json';
import { loadEnv } from '../config/env';
import { DatabaseService } from '../db/database';
import { legacyVideoAvailable, taskPrivateData, TaskStatus } from '../model/task';
import { parseChannelOtherSettings, parseChannelSettings } from '../relaykit/dto/channel-settings';
import { RelayError } from '../relay/errors';
import { assertPublicMediaUrl, isPublicMediaAddress, resolveMediaAddresses, type MediaAddress } from '../relay/upstream/openai-transport';
import { isIpInCidrList, parseIp } from '../relaykit/kit/net-ip';
import { openChannelHttpStream, type ChannelHttpStreamResponse } from './channel-http';
import { TaskAdaptorRegistry, TaskPollingHttp, type TaskArtifact, type TaskArtifactClientRequest, type TaskContentRequest } from './task-adaptor';
import { PluginRuntime, type LoadedPlugin } from '../plugin-runtime/runtime';

const MAX_ARTIFACT_URL_BYTES = 64 * 1024;
const MAX_DATA_URL_BYTES = 64 * 1024 * 1024;
const MAX_DESCRIPTOR_BODY_BYTES = 1024 * 1024;
const COPY_HEADERS = ['content-type', 'content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified', 'content-disposition'] as const;

export interface TaskArtifactContent {
  buffer?: Buffer;
  mimeType?: string;
  upstream?: ChannelHttpStreamResponse;
}

@Injectable()
export class TaskArtifactService {
  private readonly env = loadEnv();

  constructor(
    private readonly database: DatabaseService,
    private readonly adaptors: TaskAdaptorRegistry,
    private readonly taskHttp: TaskPollingHttp,
    private readonly runtime: PluginRuntime,
  ) {}

  async project(task: Task, signal: AbortSignal, pinnedPlugin?: LoadedPlugin): Promise<TaskArtifact[]> {
    const privateData = taskPrivateData(task.private_data);
    const plugin = privateData.execution?.task_plugin;
    if (task.status !== TaskStatus.Success || privateData.result_discarded === true ||
        plugin === null || typeof plugin !== 'object' || typeof plugin['key'] !== 'string' || plugin['key'].trim() === '') return [];
    const adaptor = await this.initAdaptor(task, pinnedPlugin);
    if (adaptor.listArtifacts === undefined) return [];
    const artifacts = await adaptor.listArtifacts(task, signal);
    if (artifacts.length > 64) throw artifactError(500, 'artifact_plugin_error', 'Artifact preview plugin failed');
    const keys = new Set<string>();
    for (const artifact of artifacts) {
      if (artifact.key.trim() !== artifact.key || artifact.type.trim() !== artifact.type ||
          !/^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$/.test(artifact.key) || keys.has(artifact.key) ||
          !['video', 'audio', 'image', 'file'].includes(artifact.type) ||
          Buffer.byteLength(artifact.mime_type ?? '') > 255 || /[\r\n]/.test(artifact.mime_type ?? '')) {
        throw artifactError(500, 'artifact_plugin_error', 'Artifact preview plugin failed');
      }
      keys.add(artifact.key);
    }
    return artifacts;
  }

  async content(
    task: Task,
    artifactKey: string,
    method: 'GET' | 'HEAD',
    clientHeaders: Record<string, string>,
    signal: AbortSignal,
    request?: Request,
  ): Promise<TaskArtifactContent> {
    const privateData = taskPrivateData(task.private_data);
    if (privateData.result_discarded === true) throw artifactError(404, 'artifact_not_found', 'Task or artifact not found');
    if (task.status !== TaskStatus.Success) throw artifactError(409, 'artifact_not_ready', 'Task artifacts are not ready');
    const clientRequest: TaskArtifactClientRequest = { method, headers: clientHeaders };
    let descriptor: TaskContentRequest;
    if (privateData.execution?.task_plugin !== null && typeof privateData.execution?.task_plugin === 'object') {
      const artifacts = await this.project(task, signal);
      if (!artifacts.some((artifact) => artifact.key === artifactKey)) {
        throw artifactError(404, 'artifact_not_found', 'Task or artifact not found');
      }
      const adaptor = await this.initAdaptor(task);
      if (adaptor.buildContentRequest === undefined) throw artifactError(503, 'artifact_plugin_unavailable', 'Artifact content plugin is unavailable');
      const resolved = await adaptor.buildContentRequest(task, artifactKey, clientRequest, signal);
      if (resolved === null) throw artifactError(500, 'artifact_plugin_error', 'Artifact content plugin failed');
      descriptor = resolved;
    } else {
      if (artifactKey !== 'video' || !legacyVideoAvailable(task)) {
        throw artifactError(404, 'artifact_not_found', 'Task or artifact not found');
      }
      descriptor = { url: taskResultUrl(task), method, credentialless: true };
    }
    return this.fetch(task, descriptor, method, clientHeaders, signal, request);
  }

  async video(task: Task, method: 'GET' | 'HEAD', clientHeaders: Record<string, string>, signal: AbortSignal, request?: Request): Promise<TaskArtifactContent> {
    if (task.status !== TaskStatus.Success) throw artifactError(400, 'invalid_request_error', `Task is not completed yet, current status: ${task.status}`);
    const clientRequest: TaskArtifactClientRequest = { method, headers: clientHeaders };
    const privateData = taskPrivateData(task.private_data);
    if (privateData.result_discarded === true) throw artifactError(410, 'artifact_gone', 'Artifact content is no longer available');
    if (privateData.execution?.task_plugin !== null && typeof privateData.execution?.task_plugin === 'object') {
      let descriptor: TaskContentRequest | null = null;
      try {
        const artifact = (await this.project(task, signal)).find((candidate) => candidate.type === 'video');
        if (artifact !== undefined) {
          const adaptor = await this.initAdaptor(task);
          if (adaptor.buildContentRequest === undefined) throw new Error('artifact content hook is unavailable');
          descriptor = await adaptor.buildContentRequest(task, artifact.key, clientRequest, signal);
        }
      } catch {}
      if (descriptor !== null) return await this.fetch(task, descriptor, method, clientHeaders, signal, request);
    }
    const url = taskResultUrl(task);
    if (url === `/v1/videos/${task.task_id}/content` || url.startsWith(`/v1/tasks/${task.task_id}/artifacts/`) && url.endsWith('/content')) {
      throw artifactError(410, 'artifact_gone', 'Artifact content is no longer available');
    }
    return this.fetch(task, { url, method, credentialless: true }, method, clientHeaders, signal, request);
  }

  private async initAdaptor(task: Task, pinnedPlugin?: LoadedPlugin) {
    const channel = await this.database.main.channel.findUnique({ where: { id: task.channel_id } });
    if (channel === null) throw artifactError(503, 'artifact_plugin_unavailable', 'Artifact channel is unavailable');
    const metadata = taskPrivateData(task.private_data).execution?.task_plugin;
    const record = metadata !== null && typeof metadata === 'object' ? metadata as Record<string, unknown> : {};
    const key = typeof record['key'] === 'string' ? record['key'] : '';
    const plugin = pinnedPlugin ?? (key === '' ? null : this.runtime.get(key));
    if (plugin === null) throw artifactError(503, 'artifact_plugin_unavailable', 'Artifact preview plugin is unavailable');
    const adaptor = this.adaptors.get(task.platform, plugin);
    if (adaptor === null) throw artifactError(503, 'artifact_plugin_unavailable', 'Artifact preview plugin is unavailable');
    const settings = parseChannelSettings(decodeJson(channel.setting));
    adaptor.init({
      channelType: channel.type,
      channelId: channel.id,
      baseUrl: channel.base_url || getChannelBaseURL(channel.type),
      apiKey: taskPrivateData(task.private_data).key || channel.key,
      proxy: settings.proxy,
      settings,
      headersOverride: channel.header_override ?? '',
      channelOther: parseChannelOtherSettings(decodeJson(channel.settings)),
      http: this.taskHttp,
    });
    return adaptor;
  }

  private async fetch(
    task: Task,
    descriptor: TaskContentRequest,
    incomingMethod: 'GET' | 'HEAD',
    clientHeaders: Record<string, string>,
    signal: AbortSignal,
    request?: Request,
  ): Promise<TaskArtifactContent> {
    const raw = descriptor.url.trim();
    if (raw === '') throw artifactError(410, 'artifact_gone', 'Artifact content is no longer available');
    if (raw.startsWith('data:')) {
      if (Buffer.byteLength(raw) > MAX_DATA_URL_BYTES) throw rejected();
      const comma = raw.indexOf(',');
      const header = comma < 0 ? '' : raw.slice(0, comma);
      if (!header.startsWith('data:') || !header.includes(';base64')) throw upstreamContentError();
      const mimeType = header.slice(5).replace(/;base64$/, '') || 'video/mp4';
      if (Buffer.byteLength(mimeType) > 255 || !validHeaderValue(mimeType)) throw upstreamContentError();
      let bytes: Buffer;
      try { bytes = decodeArtifactBase64(raw.slice(comma + 1)); }
      catch { throw upstreamContentError(); }
      return { buffer: bytes, mimeType };
    }
    if (Buffer.byteLength(raw) > MAX_ARTIFACT_URL_BYTES) throw rejected();
    let target: URL;
    try {
      target = new URL(raw);
      assertArtifactUrl(target);
    } catch { throw rejected(); }
    const method = typeof descriptor.method === 'string' && descriptor.method.trim() !== ''
      ? descriptor.method.trim().toUpperCase()
      : incomingMethod;
    if (method !== 'GET' && method !== 'HEAD' && method !== 'POST') throw rejected();
    const body = descriptor.body === undefined ? undefined : Buffer.from(descriptor.body);
    if (body !== undefined && body.length > MAX_DESCRIPTOR_BODY_BYTES) throw rejected();
    if (descriptor.credentialless === true && (method === 'POST' || body !== undefined || Object.keys(descriptor.headers ?? {}).length > 0)) throw rejected();
    if (taskMediaPathLoops(target.pathname, task.task_id) || await this.isSelfUrl(target, request)) throw rejected();

    const channel = await this.database.main.channel.findUnique({ where: { id: task.channel_id } });
    if (channel === null) throw artifactError(503, 'artifact_plugin_unavailable', 'Artifact channel is unavailable');
    const settings = parseChannelSettings(decodeJson(channel.setting));
    const base = artifactBaseUrl(channel.base_url || getChannelBaseURL(channel.type));
    const trusted = hasPluginExecution(task) && descriptor.credentialless !== true && base !== null && sameMediaOrigin(base, target);
    const contentPath = descriptor.contentPath?.length ?? 0;
    const forwardedClientHeaders = contentPath === 0 ? clientHeaders : {};
    let headers: Record<string, string>;
    try { headers = validateArtifactHeaders(descriptor.headers ?? {}); }
    catch { throw rejected(); }
    Object.assign(headers, forwardedClientHeaders, { 'accept-encoding': 'identity' });
    const policy = trusted ? null : await this.fetchPolicy();
    let initialAddresses: MediaAddress[] = [];
    if (!trusted) {
      try { initialAddresses = await validateArtifactTarget(target, policy!); }
      catch { throw rejected(); }
    }
    const transportChannel = trusted || settings.proxy.trim() !== ''
      ? channel
      : { setting: marshal({ ...settings, proxy: '', tls_insecure_skip_verify: this.env.security.tlsInsecureSkipVerify }) };
    let upstream: ChannelHttpStreamResponse;
    try {
      upstream = await openChannelHttpStream(transportChannel, {
        url: target.toString(), method, headers, body, signal,
        timeoutMs: 0,
        responseHeaderTimeoutMs: 60_000,
        redirectHeaders: forwardedClientHeaders,
        resolveAddress: !trusted && policy!.enableSSRFProtection && policy!.applyIPFilterForDomain && settings.proxy.trim() === ''
          ? async (url) => {
              const addresses = url.toString() === target.toString() && initialAddresses.length > 0
                ? initialAddresses
                : await validateArtifactTarget(url, policy!);
              return pinnedMediaLookup(addresses);
            }
          : undefined,
        validateRedirect: async (next, previous) => {
          try {
            assertArtifactUrl(next);
            if (previous.protocol === 'https:' && next.protocol === 'http:') throw new Error('artifact request rejected');
            if (trusted) {
              if (base === null || !sameMediaOrigin(base, next)) throw new Error('artifact request rejected');
            } else {
              await validateArtifactTarget(next, policy!);
            }
            if (descriptor.credentialless !== true && !sameMediaOrigin(previous, next)) throw new Error('artifact request rejected');
            if (taskMediaPathLoops(next.pathname, task.task_id) || await this.isSelfUrl(next, request)) throw new Error('artifact request rejected');
          } catch {
            throw new Error('artifact request rejected');
          }
        },
        authorizeRedirect: (next, previous) => descriptor.credentialless === true || sameMediaOrigin(previous, next),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes('timed out')) throw artifactError(504, 'artifact_upstream_timeout', 'Artifact upstream request timed out');
      if (message.includes('artifact request rejected') || message.includes('stopped after 10 redirects') || message.includes('HTTPS downgrade')) throw rejected();
      throw artifactError(502, 'artifact_upstream_error', 'Failed to fetch artifact content');
    }
    const abortArtifactStream = (): void => { upstream.stream.destroy(); };
    const removeArtifactAbort = (): void => { signal.removeEventListener('abort', abortArtifactStream); };
    if (signal.aborted) abortArtifactStream();
    else signal.addEventListener('abort', abortArtifactStream, { once: true });
    upstream.stream.once('end', removeArtifactAbort);
    upstream.stream.once('close', removeArtifactAbort);
    if (contentPath > 0 && upstream.status === 200) {
      const maxMB = this.env.relay.maxFileDownloadMb > 0 ? this.env.relay.maxFileDownloadMb : 64;
      const limit = Math.floor(maxMB * 1024 * 1024 * 4 / 3) + 1024 * 1024;
      const chunks: Buffer[] = [];
      let size = 0;
      try {
        for await (const chunk of upstream.stream) {
          size += chunk.length;
          if (size > limit) throw rejected();
          chunks.push(chunk);
        }
      } catch (error) {
        upstream.stream.destroy();
        if (error instanceof RelayError) throw error;
        throw artifactError(502, 'artifact_upstream_error', 'Failed to fetch artifact content');
      }
      let root: unknown;
      try { root = unmarshal(Buffer.concat(chunks).toString('utf8')); }
      catch { throw upstreamContentError(); }
      const record = root !== null && typeof root === 'object' && !Array.isArray(root)
        ? root as Record<string, unknown>
        : {};
      if (record['error'] !== undefined && record['error'] !== null) throw artifactError(502, 'artifact_upstream_error', 'Artifact upstream returned an error');
      if (record['done'] !== true && record['status'] !== 'completed') throw artifactError(409, 'artifact_not_ready', 'Task artifacts are not ready');
      let value: unknown = root;
      for (const segment of descriptor.contentPath ?? []) {
        if (typeof segment === 'string' && value !== null && typeof value === 'object' && !Array.isArray(value)) value = (value as Record<string, unknown>)[segment];
        else if (typeof segment === 'number' && Array.isArray(value) && !Object.is(segment, -0)) value = value[segment];
        else throw artifactError(410, 'artifact_gone', 'Artifact content is no longer available');
      }
      if (typeof value !== 'string' || value === '') throw artifactError(410, 'artifact_gone', 'Artifact content is no longer available');
      const mimeType = descriptor.mimeType || 'video/mp4';
      if (Buffer.byteLength(mimeType) > 255 || !validHeaderValue(mimeType)) throw upstreamContentError();
      try { return { buffer: decodeArtifactBase64(value), mimeType }; }
      catch { throw upstreamContentError(); }
    }
    return { upstream, mimeType: descriptor.mimeType };
  }

  private fetchPolicy(): Promise<ArtifactFetchPolicy> {
    return loadArtifactFetchPolicy(this.database);
  }

  private async isSelfUrl(target: URL, request?: Request): Promise<boolean> {
    if (!isTaskMediaProxyPath(target.pathname)) return false;
    const forwardedProtocol = firstHeader(request?.get('x-forwarded-proto'));
    const scheme = forwardedProtocol || (request?.secure === true ? 'https' : 'http');
    const hosts = [request?.get('host')];
    const forwardedHost = firstHeader(request?.get('x-forwarded-host'));
    if (forwardedHost !== '') hosts.push(forwardedHost);
    for (const host of hosts) {
      if (host === undefined || host === '') continue;
      try {
        if (sameMediaOrigin(new URL(`${scheme}://${host}`), target)) return true;
      } catch {}
    }
    const rows = await this.database.main.option.findMany({ where: { key: { in: ['ServerAddress', 'TaskPublicAddress'] } }, select: { key: true, value: true } });
    for (const row of rows) {
      try {
        const own = new URL(row.value);
        if (sameMediaOrigin(own, target)) return true;
      } catch {}
    }
    return false;
  }
}

export function taskResultUrl(task: Task): string {
  return taskPrivateData(task.private_data).result_url || task.fail_reason;
}

export function applyTaskArtifactResponseHeaders(headers: IncomingMessage['headers']): Record<string, string> {
  const result: Record<string, string> = {};
  for (const name of COPY_HEADERS) {
    const value = headers[name];
    if (value !== undefined) result[name] = Array.isArray(value) ? value.join(', ') : value;
  }
  return result;
}

export function artifactError(status: number, code: string, message: string): RelayError {
  return new RelayError(status, { message, type: code, param: '', code });
}

function rejected(): RelayError {
  return artifactError(502, 'artifact_request_rejected', 'Artifact request was rejected');
}

function upstreamContentError(): RelayError {
  return artifactError(502, 'artifact_upstream_error', 'Failed to decode artifact content');
}

export async function loadArtifactFetchPolicy(database: DatabaseService): Promise<ArtifactFetchPolicy> {
  const row = await database.main.option.findUnique({ where: { key: 'fetch_setting' }, select: { value: true } });
  if (row === null || row.value === '') return defaultArtifactFetchPolicy();
  try {
    const value = unmarshal(row.value);
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return defaultArtifactFetchPolicy();
    const record = value as Record<string, unknown>;
    const policy = defaultArtifactFetchPolicy();
    policy.enableSSRFProtection = readPolicyBoolean(record, 'enable_ssrf_protection', policy.enableSSRFProtection);
    policy.allowPrivateIp = readPolicyBoolean(record, 'allow_private_ip', policy.allowPrivateIp);
    policy.domainFilterMode = readPolicyBoolean(record, 'domain_filter_mode', policy.domainFilterMode);
    policy.ipFilterMode = readPolicyBoolean(record, 'ip_filter_mode', policy.ipFilterMode);
    policy.applyIPFilterForDomain = readPolicyBoolean(record, 'apply_ip_filter_for_domain', policy.applyIPFilterForDomain);
    policy.domainList = readPolicyStringList(record, 'domain_list', policy.domainList);
    policy.ipList = readPolicyStringList(record, 'ip_list', policy.ipList);
    policy.allowedPorts = readPolicyStringList(record, 'allowed_ports', policy.allowedPorts);
    return policy;
  } catch { return defaultArtifactFetchPolicy(); }
}

export interface ArtifactFetchPolicy {
  enableSSRFProtection: boolean;
  allowPrivateIp: boolean;
  domainFilterMode: boolean;
  ipFilterMode: boolean;
  domainList: string[];
  ipList: string[];
  allowedPorts: string[];
  applyIPFilterForDomain: boolean;
}

const PRIVATE_ARTIFACT_IPV4 = [
  '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16',
  '172.16.0.0/12', '192.0.0.0/24', '192.0.2.0/24', '192.168.0.0/16', '198.18.0.0/15',
  '198.51.100.0/24', '203.0.113.0/24', '224.0.0.0/4', '240.0.0.0/4', '255.255.255.255/32',
];

const PRIVATE_ARTIFACT_IPV6 = [
  '::/128', '::1/128', '::ffff:0:0/96', '64:ff9b::/96', '100::/64', '2001::/23',
  '2001:db8::/32', 'fc00::/7', 'fe80::/10', 'ff00::/8',
];

const DENIED_ARTIFACT_HEADERS = new Set([
  'host', 'content-length', 'accept-encoding', 'connection', 'proxy-connection', 'keep-alive',
  'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade',
]);

function defaultArtifactFetchPolicy(): ArtifactFetchPolicy {
  return {
    enableSSRFProtection: true,
    allowPrivateIp: false,
    domainFilterMode: false,
    ipFilterMode: false,
    domainList: [],
    ipList: [],
    allowedPorts: ['80', '443', '8080', '8443'],
    applyIPFilterForDomain: true,
  };
}

function readPolicyBoolean(record: Record<string, unknown>, key: string, fallback: boolean): boolean {
  const value = record[key];
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'boolean') throw new Error('invalid fetch setting');
  return value;
}

function readPolicyStringList(record: Record<string, unknown>, key: string, fallback: readonly string[]): string[] {
  const value = record[key];
  if (value === undefined) return [...fallback];
  if (value === null) return [];
  if (!Array.isArray(value) || !value.every((entry) => typeof entry === 'string')) throw new Error('invalid fetch setting');
  return [...value];
}

function hasPluginExecution(task: Task): boolean {
  const plugin = taskPrivateData(task.private_data).execution?.task_plugin;
  return plugin !== null && typeof plugin === 'object' && typeof plugin['key'] === 'string' && plugin['key'].trim() !== '';
}

function firstHeader(value: unknown): string {
  if (Array.isArray(value)) return firstHeader(value[0]);
  return typeof value === 'string' ? value.split(',', 1)[0].trim() : '';
}

function assertArtifactUrl(url: URL): void {
  assertPublicMediaUrl(url);
  if (url.host === '' || url.hostname === '' || url.hash !== '') throw new Error('invalid artifact URL');
}

function artifactBaseUrl(raw: string): URL | null {
  try {
    if (raw.trim() !== raw) return null;
    const url = new URL(raw);
    assertArtifactUrl(url);
    return url;
  } catch {
    return null;
  }
}

function mediaHostname(url: URL): string {
  return url.hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '');
}

function mediaPort(url: URL): number {
  return Number(url.port || (url.protocol === 'https:' ? 443 : 80));
}

function sameMediaOrigin(left: URL, right: URL): boolean {
  return left.protocol.toLowerCase() === right.protocol.toLowerCase() &&
    mediaHostname(left) === mediaHostname(right) && mediaPort(left) === mediaPort(right);
}

function validHeaderValue(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code === 127 || code < 32 && code !== 9) return false;
  }
  return true;
}

function validateArtifactHeaders(value: unknown): Record<string, string> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid artifact headers');
  const entries = Object.entries(value);
  if (entries.length > 64) throw new Error('too many artifact headers');
  const headers: Record<string, string> = {};
  for (const [rawName, rawValue] of entries) {
    const name = rawName.trim();
    if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name) || typeof rawValue !== 'string' ||
        Buffer.byteLength(rawValue) > 8192 || !validHeaderValue(rawValue) || DENIED_ARTIFACT_HEADERS.has(name.toLowerCase())) {
      throw new Error('invalid artifact header');
    }
    headers[name.toLowerCase()] = rawValue;
  }
  return headers;
}

export async function validateArtifactTarget(url: URL, policy: ArtifactFetchPolicy): Promise<MediaAddress[]> {
  assertArtifactUrl(url);
  if (!policy.enableSSRFProtection) return [];
  const hostname = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const port = mediaPort(url);
  if (!artifactPortAllowed(port, policy.allowedPorts)) throw new Error('artifact port rejected');
  const family = isIP(hostname);
  if (family !== 0) {
    if (!artifactIpAllowed(hostname, policy)) throw new Error('artifact IP rejected');
    return policy.applyIPFilterForDomain ? [{ address: hostname, family }] : [];
  }
  if (!artifactDomainAllowed(hostname, policy)) throw new Error('artifact domain rejected');
  if (!policy.applyIPFilterForDomain) return [];
  const addresses = await resolveMediaAddresses(url);
  for (const entry of addresses) {
    if (!artifactIpAllowed(entry.address, policy)) throw new Error('artifact IP rejected');
  }
  return addresses;
}

function artifactPortAllowed(port: number, configs: readonly string[]): boolean {
  if (configs.length === 0) return true;
  let allowed = false;
  for (const raw of configs) {
    const config = raw.trim();
    if (config === '') continue;
    if (config.includes('-')) {
      const parts = config.split('-');
      if (parts.length !== 2) throw new Error('invalid artifact port range');
      const start = parsePort(parts[0].trim());
      const end = parsePort(parts[1].trim());
      if (start > end) throw new Error('invalid artifact port range');
      if (port >= start && port <= end) allowed = true;
    } else {
      if (port === parsePort(config)) allowed = true;
    }
  }
  return allowed;
}

function parsePort(value: string): number {
  if (!/^[+-]?[0-9]+$/.test(value)) throw new Error('invalid artifact port');
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('invalid artifact port');
  return port;
}

function artifactDomainAllowed(hostname: string, policy: ArtifactFetchPolicy): boolean {
  const domain = hostname.toLowerCase();
  let listed = false;
  for (const raw of policy.domainList) {
    const entry = raw.trim().toLowerCase();
    if (entry === '') continue;
    if (domain === entry || entry.startsWith('*.') && (domain === entry.slice(2) || domain.endsWith(`.${entry.slice(2)}`))) {
      listed = true;
      break;
    }
  }
  return policy.domainFilterMode ? listed : !listed;
}

function artifactIpAllowed(address: string, policy: ArtifactFetchPolicy): boolean {
  const parsed = parseIp(address);
  if (parsed === null) return false;
  const privateList = parsed.v4Representable ? PRIVATE_ARTIFACT_IPV4 : PRIVATE_ARTIFACT_IPV6;
  if (!policy.allowPrivateIp && isIpInCidrList(address, privateList)) return false;
  const listed = isIpInCidrList(address, policy.ipList);
  return policy.ipFilterMode ? listed : !listed;
}

function pinnedMediaLookup(addresses: readonly MediaAddress[]): LookupFunction {
  return (_hostname, options, callback) => {
    const family = typeof options === 'number' ? options : options.family;
    const candidates = addresses.filter((entry) => family === undefined || family === 0 || entry.family === family);
    if (candidates.length === 0) {
      callback(new Error('media address lookup returned no usable addresses'), '', 0);
      return;
    }
    if (typeof options !== 'number' && options.all === true) callback(null, candidates);
    else callback(null, candidates[0].address, candidates[0].family);
  };
}

function decodedMediaPath(pathname: string): string {
  try { return decodeURIComponent(pathname); }
  catch { return pathname; }
}

function isTaskMediaProxyPath(pathname: string): boolean {
  const path = decodedMediaPath(pathname);
  return path.startsWith('/v1/videos/') && path.endsWith('/content') ||
    path.startsWith('/v1/tasks/') && path.includes('/artifacts/') && path.endsWith('/content');
}

function taskMediaPathLoops(pathname: string, taskId: string): boolean {
  const path = decodedMediaPath(pathname);
  return path === `/v1/videos/${taskId}/content` ||
    path.startsWith(`/v1/tasks/${taskId}/artifacts/`) && path.endsWith('/content');
}

function decodeArtifactBase64(value: string): Buffer {
  const normalized = value.replace(/[\r\n]/g, '');
  const standardPadded = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
  const urlPadded = /^(?:[A-Za-z0-9_-]{4})*(?:[A-Za-z0-9_-]{2}==|[A-Za-z0-9_-]{3}=)?$/;
  if (standardPadded.test(normalized)) return Buffer.from(normalized, 'base64');
  if (urlPadded.test(normalized)) return Buffer.from(normalized.replaceAll('-', '+').replaceAll('_', '/'), 'base64');
  if (!normalized.includes('=') && normalized.length % 4 !== 1) {
    if (/^[A-Za-z0-9+/]+$/.test(normalized)) return Buffer.from(normalized, 'base64');
    if (/^[A-Za-z0-9_-]+$/.test(normalized)) return Buffer.from(normalized.replaceAll('-', '+').replaceAll('_', '/'), 'base64');
  }
  if (normalized === '') return Buffer.alloc(0);
  throw new Error('invalid base64');
}

function decodeJson(value: string | null): unknown {
  if (value === null || value === '') return {};
  try { return unmarshal(value); } catch { return {}; }
}
