import { createHash, sign } from 'node:crypto';
import { createGunzip, createInflate } from 'node:zlib';
import { StringDecoder } from 'node:string_decoder';
import { Readable } from 'node:stream';
import { loadEnv } from '../config/env';
import { Injectable } from '@nestjs/common';
import type { Prisma, Task } from '../../generated/sqlite';
import { marshal, unmarshal } from '../common/json';
import { logText } from '../common/log-text';
import { MAX_QUOTA, quotaFromFloat } from '../common/quota-math';
import { sysError, sysLog } from '../common/sys-log';
import {
  CHANNEL_TYPE_ALI,
  CHANNEL_TYPE_DOUBAO_VIDEO,
  CHANNEL_TYPE_GEMINI,
  CHANNEL_TYPE_JIMENG,
  CHANNEL_TYPE_KLING,
  CHANNEL_TYPE_MINIMAX,
  CHANNEL_TYPE_NEWAPI,
  CHANNEL_TYPE_OPENAI,
  CHANNEL_TYPE_TASK_PLUGIN,
  CHANNEL_TYPE_VIDU,
  CHANNEL_TYPE_VOLCENGINE,
} from '../common/constants';
import { taskPrivateData, taskUpstreamId, TaskStatus, toOpenAIVideo } from '../model/task';
import { parseChannelOtherSettings, parseChannelSettings } from '../relaykit/dto/channel-settings';
import { MAX_IMAGE_N } from '../relaykit/dto/openai-image';
import { applyHeaderOverrideValues } from '../relay/upstream/header-overrides';
import { parsePluginCredential, pluginCredentialKeyLines, type PluginCredential } from '../plugin-runtime/contract';
import { PluginRuntime, type LoadedPlugin } from '../plugin-runtime/runtime';
import { channelRequestError, sendChannelHttp, type ChannelHttpRequest, type ChannelHttpResponse, type ChannelHttpStreamResponse } from './channel-http';
import { pinnedAddressLookup } from './outbound-http';
import { PluginCredentialNeedsLoginError, PluginCredentialService } from './plugin-credential';
import { canonicalPluginHost } from './task-plugin-config';
import {
  TaskPollingHttp,
  type BatchTaskPollingAdaptor,
  type BatchTaskPollResult,
  type TaskArtifact,
  type TaskArtifactClientRequest,
  type TaskContentRequest,
  type TaskPollingInitContext,
  type TaskPollResult,
  type TaskSubmissionAdaptor,
  type TaskSubmissionContext,
  type TaskSubmissionSseClient,
  type TaskSubmitRequest,
  type TaskSubmitResult,
} from './task-adaptor';

const MAX_PLUGIN_STATE_BYTES = 1024 * 1024;
const ACTION_ALIASES: Record<string, string> = {
  generate: 'image_to_video',
  textGenerate: 'text_to_video',
  firstTailGenerate: 'first_tail_to_video',
  referenceGenerate: 'reference_to_video',
  remixGenerate: 'remix',
};
/** The original implementation taskPluginKeys: numeric platform = channel type. */
export const PLATFORM_BY_CHANNEL_TYPE = new Map<number, string>([
  [CHANNEL_TYPE_ALI, 'alibaba'],
  [CHANNEL_TYPE_KLING, 'kling'],
  [CHANNEL_TYPE_JIMENG, 'jimeng'],
  [CHANNEL_TYPE_VIDU, 'vidu'],
  [CHANNEL_TYPE_DOUBAO_VIDEO, 'doubao'],
  [CHANNEL_TYPE_VOLCENGINE, 'doubao'],
  [CHANNEL_TYPE_GEMINI, 'google'],
  [CHANNEL_TYPE_MINIMAX, 'hailuo'],
  [55, 'sora'],
  [CHANNEL_TYPE_OPENAI, 'sora'],
  [41, 'vertex-ai'],
]);

/** The original implementation taskPluginKeys: a platform alias is resolved to its plugin key. */
export function taskPluginKeyForPlatform(platform: string): string {
  if (platform === 'suno') return 'sunoapi';
  const type = Number(platform);
  return Number.isInteger(type) && PLATFORM_BY_CHANNEL_TYPE.has(type) ? PLATFORM_BY_CHANNEL_TYPE.get(type)! : platform;
}

interface RequestDescriptor {
  responseType?: string;
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: unknown;
  credentialless?: boolean;
  action?: string;
  model?: string;
  rewriteModel?: string;
  bodyType?: string;
  parts?: unknown[];
  contentPath?: unknown[];
  mimeType?: string;
}

interface AuthCacheEntry {
  authHeader: string;
  projectId: string;
  expiresAt: number;
}

function object(value: unknown): Record<string, any> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, any> : {};
}

function stringValue(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function resultStruct(value: unknown, name: string): Record<string, unknown> {
  if (value === null || value === undefined) return {};
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error(`${name} must be an object`);
  return value as Record<string, unknown>;
}

function resultField(record: Record<string, unknown>, name: string): unknown {
  const folded = name.toLowerCase();
  let value: unknown;
  for (const key of Object.keys(record)) {
    if (key.toLowerCase() === folded) value = record[key];
  }
  return value;
}

function resultString(record: Record<string, unknown>, name: string): string {
  const value = resultField(record, name);
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw new Error(`task result ${name} must be a string`);
  return value;
}

function normalizedTokenCount(value: unknown, name: string): number {
  if (value === undefined || value === null) return 0;
  if (typeof value !== 'number') throw new Error(`${name} must be a number`);
  return value <= 0 ? 0 : quotaFromFloat(value);
}

function int64Value(value: unknown, name: string): bigint {
  if (value === undefined || value === null) return 0n;
  if (typeof value !== 'number') throw new Error(`${name} must be an integer`);
  if (!Number.isFinite(value)) throw new Error(`${name} must be an integer`);
  const encoded = marshal(value);
  if (!/^-?\d+$/.test(encoded)) throw new Error(`${name} must be an integer`);
  const parsed = BigInt(encoded);
  if (parsed < -(1n << 63n) || parsed > (1n << 63n) - 1n) throw new Error(`${name} exceeds int64`);
  return parsed;
}

function validateUrl(raw: string, baseUrl: string, allowedHosts: string[]): URL {
  const target = new URL(raw);
  const base = new URL(baseUrl);
  if (target.protocol !== 'http:' && target.protocol !== 'https:') throw new Error('plugin request URL must be absolute');
  if (canonicalPluginHost(target) !== canonicalPluginHost(base) && !allowedHosts.some((host) => {
    try { return canonicalPluginHost(new URL(`${target.protocol}//${host.trim()}`)) === canonicalPluginHost(target); } catch { return false; }
  })) throw new Error(`plugin request host ${target.host} is not allowed`);
  return target;
}

function applyCredential(credential: PluginCredential | null, target: URL, headers: Record<string, string>): void {
  if (credential === null) return;
  for (const [name, value] of Object.entries(credential.headers ?? {})) headers[name] = value;
  for (const [name, value] of Object.entries(credential.query ?? {})) target.searchParams.set(name, value);
}

function responseHeaders(response: ChannelHttpResponse): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(response.headers)) {
    if (value !== undefined) result[name] = Array.isArray(value) ? value[0] : value;
  }
  return result;
}

function decodeBody(body: Buffer): unknown {
  const text = body.toString('utf8');
  try { return unmarshal(text); } catch { return text; }
}

function pluginState(value: unknown, pluginKey: string): Prisma.InputJsonValue | null | undefined {
  if (value === undefined || value === null) return undefined;
  const encoded = marshal(value);
  if (Buffer.byteLength(encoded) > MAX_PLUGIN_STATE_BYTES) {
    sysError(logText('task plugin %s rejected oversized poll state (%d bytes)', pluginKey, Buffer.byteLength(encoded)));
    return undefined;
  }
  return value as Prisma.InputJsonValue;
}

@Injectable()
export class TaskPluginAdaptorFactory {
  private readonly authCache = new Map<string, AuthCacheEntry>();

  constructor(
    private readonly runtime: PluginRuntime,
    private readonly pollingHttp: TaskPollingHttp,
    private readonly credentials: PluginCredentialService,
  ) {}

  create(platform: string, pinnedPlugin?: LoadedPlugin): TaskSubmissionAdaptor | null {
    const key = platform === 'suno' ? 'sunoapi' : PLATFORM_BY_CHANNEL_TYPE.get(Number(platform)) ?? platform;
    const plugin = pinnedPlugin ?? this.runtime.get(key);
    if (plugin === null) return null;
    return new TaskPluginAdaptor(this, this.pollingHttp, this.credentials, plugin, this.runtime);
  }

  generationFor(plugin: LoadedPlugin): number {
    const current = this.runtime.currentGeneration()?.get(plugin.key, plugin.version);
    return current === plugin ? this.runtime.currentGeneration()?.number ?? 0 : 0;
  }

  async resolveAuth(plugin: LoadedPlugin, key: string, proxy: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const type = stringValue(object(plugin.meta.auth).type).trim();
    if (type === '' || type === 'none' || type === 'api_key') return { authHeader: key };
    if (type !== 'oauth2_jwt') throw new Error(`unsupported plugin auth type ${type}`);
    const cacheKey = createHash('sha256').update(`${key}\0${proxy}`).digest('hex');
    const cached = this.authCache.get(cacheKey);
    if (cached !== undefined && cached.expiresAt > Date.now()) return { authHeader: cached.authHeader, projectId: cached.projectId };
    let credentials: Record<string, any>;
    try { credentials = object(unmarshal(key)); } catch { throw new Error('decode oauth2_jwt credentials failed'); }
    const now = Math.floor(Date.now() / 1000);
    const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
    const claims = Buffer.from(JSON.stringify({
      iss: credentials.client_email,
      scope: 'https://www.googleapis.com/auth/cloud-platform',
      aud: 'https://www.googleapis.com/oauth2/v4/token',
      exp: now + 35 * 60,
      iat: now,
    })).toString('base64url');
    const unsigned = `${header}.${claims}`;
    const signature = sign('RSA-SHA256', Buffer.from(unsigned), stringValue(credentials.private_key)).toString('base64url');
    const assertion = `${unsigned}.${signature}`;
    const tokenUrl = 'https://www.googleapis.com/oauth2/v4/token';
    const response = await sendChannelHttp(
      { setting: marshal({ proxy }) },
      { method: 'POST', url: tokenUrl, headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: Buffer.from(new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }).toString()), maxBytes: 1024 * 1024, signal },
    );
    if (response.status < 200 || response.status >= 300) throw channelRequestError(new Error(`oauth token status: ${response.status}`), '', tokenUrl);
    const token = stringValue(object(decodeBody(response.body)).access_token);
    if (token === '') throw new Error('oauth token response has no access token');
    const entry = { authHeader: `Bearer ${token}`, projectId: stringValue(credentials.project_id), expiresAt: Date.now() + 25 * 60_000 };
    this.authCache.set(cacheKey, entry);
    return { authHeader: entry.authHeader, projectId: entry.projectId };
  }
}

class TaskPluginAdaptor implements TaskSubmissionAdaptor {
  private context: TaskPollingInitContext | null = null;
  private pollKey = '';
  private pollBaseUrl = '';
  private pollProxy = '';
  private inlineFileBytes = 0;

  constructor(
    private readonly factory: TaskPluginAdaptorFactory,
    private readonly http: TaskPollingHttp,
    private readonly credentials: PluginCredentialService,
    private readonly plugin: LoadedPlugin,
    private readonly runtime: PluginRuntime,
  ) {}

  init(context: TaskPollingInitContext): void {
    this.context = context;
  }

  async buildSubmitRequest(context: TaskSubmissionContext, signal: AbortSignal): Promise<TaskSubmitRequest> {
    this.pollBaseUrl = this.context?.baseUrl ?? '';
    this.pollProxy = this.context?.settings.proxy ?? '';
    this.pollKey = await this.submitCredential(signal);
    const ctx = await this.driverContext(context, this.pollKey, signal);
    const descriptor = await this.descriptor('buildSubmitRequest', [ctx], this.pollBaseUrl, this.pollProxy, signal);
    this.inlineFileBytes = 0;
    const prepared = await this.prepareDescriptor(this.pollBaseUrl, this.pollKey, this.pollProxy, descriptor, signal, context);
    return {
      ...prepared,
      responseType: descriptor.responseType === 'sse' ? 'sse' : 'json',
      ...(descriptor.action === undefined ? {} : { action: descriptor.action }),
      ...(descriptor.model === undefined ? {} : { model: descriptor.model }),
      ...(descriptor.rewriteModel === undefined ? {} : { rewriteModel: descriptor.rewriteModel }),
    };
  }

  async submit(context: TaskSubmissionContext, response: ChannelHttpStreamResponse, client: TaskSubmissionSseClient, signal: AbortSignal): Promise<TaskSubmitResult> {
    const configuredTimeout = loadEnv().tasks.taskPluginProtocolTimeoutSeconds;
    const timeoutSeconds = configuredTimeout > 0 ? configuredTimeout : 600;
    const readSignal = AbortSignal.any([signal, AbortSignal.timeout(timeoutSeconds * 1000)]);
    const encoding = String(response.headers['content-encoding'] ?? '').toLowerCase();
    const decoder = encoding === 'gzip' ? createGunzip() : encoding === 'deflate' ? createInflate() : null;
    if (decoder !== null) response.stream.pipe(decoder);
    const readable = decoder ?? response.stream;
    const mediaType = String(response.headers['content-type'] ?? '').split(';', 1)[0].trim().toLowerCase();
    try {
      if (mediaType !== 'text/event-stream') {
        const chunks: Buffer[] = [];
        let size = 0;
        const limit = context.replyLimit ?? MAX_PLUGIN_STATE_BYTES;
        for await (const chunk of readable) {
          readSignal.throwIfAborted();
          const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          size += bytes.length;
          if (size > limit) throw new Error('task submit response exceeds size limit');
          chunks.push(bytes);
        }
        readSignal.throwIfAborted();
        const body = Buffer.concat(chunks);
        return await this.parseSubmitResponse(context, { status: response.status, headers: response.headers, body }, body, readSignal);
      }
      return await this.readSubmitEvents(context, readable, response, client, readSignal);
    } finally {
      readable.destroy();
      response.stream.destroy();
    }
  }

  async parseSubmitResponse(context: TaskSubmissionContext, response: ChannelHttpResponse, body: Buffer, signal: AbortSignal, keepReservation = false, allowEventStream = false): Promise<TaskSubmitResult> {
    const key = this.pollKey || this.context?.apiKey || '';
    const ctx = await this.driverContext(context, key, signal);
    if (!allowEventStream && String(response.headers['content-type'] ?? '').split(';', 1)[0].trim().toLowerCase() === 'text/event-stream') {
      throw new Error('unexpected SSE response for a JSON submission');
    }
    const parsed = resultStruct(await this.call('parseSubmitResponse', [ctx, {
      statusCode: response.status,
      headers: Object.fromEntries(Object.entries(response.headers).map(([name, value]) => [name, value === undefined ? [] : Array.isArray(value) ? value : [value]])),
      body: decodeBody(body),
    }], signal, this.hookContext()), 'parseSubmitResponse');
    if (Object.prototype.hasOwnProperty.call(parsed, 'clientResponse')) throw new Error('parseSubmitResponse must not return clientResponse');
    const taskId = resultString(parsed, 'taskId');
    if (taskId.trim() === '') throw new Error('parseSubmitResponse returned an empty task ID');
    const taskData = resultField(parsed, 'taskData');
    const immediateValue = resultField(parsed, 'immediate');
    const immediate = immediateValue === undefined || immediateValue === null
      ? null
      : normalizeTaskResult(immediateValue, '', false, this.plugin.key);
    const result: TaskSubmitResult = { taskId };
    if (taskData !== undefined && taskData !== null) {
      const encoded = marshal(taskData);
      const immediateTerminal = immediate?.status === TaskStatus.Success || immediate?.status === TaskStatus.Failure;
      const limit = immediateTerminal ? context.replyLimit ?? MAX_PLUGIN_STATE_BYTES : MAX_PLUGIN_STATE_BYTES;
      if (Buffer.byteLength(encoded) > limit) throw new Error('task submit data exceeds size limit');
      result.data = taskData as Prisma.InputJsonValue;
    }
    if (Object.prototype.hasOwnProperty.call(parsed, 'state')) result.state = pluginState(parsed.state, this.plugin.key);
    if (immediate !== null) {
      result.immediate = immediate;
      if (immediate.status === TaskStatus.Success && this.plugin.exports.includes('extractUsageOnComplete') && !keepReservation) {
        try {
          const completionContext: Record<string, unknown> = {
            taskId,
            publicTaskId: context.taskId,
            action: ACTION_ALIASES[context.action] ?? context.action,
            model: context.model,
            upstreamModel: context.upstreamModel || context.model,
            baseUrl: this.context?.baseUrl ?? '',
            data: result.data ?? null,
            state: result.state ?? null,
            config: this.channelConfig(),
          };
          if (this.context !== null && this.context.channelType !== CHANNEL_TYPE_TASK_PLUGIN && this.context.channelType !== CHANNEL_TYPE_NEWAPI) completionContext.channelOther = this.context.channelOther;
          await this.applyCredentials(completionContext, key, this.context?.settings.proxy ?? '', signal);
          await this.completionUsage(completionContext, immediate, result.data ?? null, signal);
        } catch (error) {
          sysLog(logText('task plugin %s completion usage failed; retaining reserved quota (%s)', this.plugin.key, error instanceof Error ? error.name : 'unknown'));
        }
      }
    }
    return result;
  }

  async adjustBillingOnSubmit(context: TaskSubmissionContext, result: TaskSubmitResult, signal: AbortSignal): Promise<Record<string, number>> {
    if (!this.plugin.exports.includes('extractUsageOnSubmit')) return {};
    const ctx = await this.driverContext(context, this.pollKey || this.context?.apiKey || '', signal);
    return (await this.usageValues('extractUsageOnSubmit', [ctx, result.data ?? null], signal, 'submit')).ratios;
  }

  async parseSubmitEvent(context: TaskSubmissionContext, response: ChannelHttpResponse, body: Buffer, signal: AbortSignal): Promise<TaskSubmitResult> {
    if (!this.plugin.exports.includes('parseSubmitEvent') && !this.plugin.exports.includes('parseSubmitEventDelta')) {
      throw new Error('SSE submission requires parseSubmitEvent or parseSubmitEventDelta');
    }
    if (!stringValue(response.headers['content-type']).toLowerCase().includes('text/event-stream')) throw new Error('task submit did not return an event stream');
    return this.readSubmitEvents(context, Readable.from([body]), response, null, signal);
  }

  private async readSubmitEvents(
    context: TaskSubmissionContext,
    readable: Readable,
    response: Pick<ChannelHttpStreamResponse, 'status' | 'headers'>,
    client: TaskSubmissionSseClient | null,
    signal: AbortSignal,
  ): Promise<TaskSubmitResult> {
    const ctx = await this.driverContext(context, this.pollKey || this.context?.apiKey || '', signal);
    const delta = this.plugin.meta.requiredCapabilities.includes('submit-sse-delta@1') ||
      !this.plugin.exports.includes('parseSubmitEvent') && this.plugin.exports.includes('parseSubmitEventDelta');
    const hook = delta ? 'parseSubmitEventDelta' : 'parseSubmitEvent';
    const limit = context.replyLimit ?? MAX_PLUGIN_STATE_BYTES;
    const idleMs = (loadEnv().relay.streamingTimeout > 0 ? loadEnv().relay.streamingTimeout : 30) * 1000;
    const decoder = new StringDecoder('utf8');
    let pending = '';
    let frame = '';
    let frameBytes = 0;
    let firstLine = true;
    let eventName = '';
    let lastId = '';
    let data: string[] = [];
    let state: Prisma.InputJsonValue | null = null;
    let accumulated: Prisma.InputJsonValue | null = null;
    let completed = false;
    let relayed = false;
    let readError: unknown = null;
    const aborted = (): void => {
      if (readError === null) readError = signal.reason ?? new Error('task submit stream aborted');
      readable.destroy();
    };
    signal.addEventListener('abort', aborted, { once: true });
    const idleTimer = setTimeout(() => {
      if (readError === null) readError = new Error('task submit stream idle timeout');
      readable.destroy();
    }, idleMs);
    idleTimer.unref();
    try {
      if (signal.aborted) aborted();
      readLoop: for await (const chunk of readable) {
        pending += decoder.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        for (;;) {
          const newline = pending.search(/[\r\n]/);
          if (newline < 0) break;
          const character = pending[newline];
          if (character === '\r' && newline === pending.length - 1) break;
          let line = pending.slice(0, newline);
          pending = pending.slice(newline + (character === '\r' && pending[newline + 1] === '\n' ? 2 : 1));
          if (firstLine) {
            line = line.replace(/^\uFEFF/, '');
            firstLine = false;
          }
          idleTimer.refresh();
          frameBytes += Buffer.byteLength(line) + 1;
          if (frameBytes > limit) {
            readError = new Error('task submit SSE event exceeds size limit');
            break readLoop;
          }
          frame += `${line}\n`;
          if (line !== '') {
            const colon = line.indexOf(':');
            const field = colon === -1 ? line : line.slice(0, colon);
            let value = colon === -1 ? '' : line.slice(colon + 1);
            if (value.startsWith(' ')) value = value.slice(1);
            if (field === 'data') data.push(value);
            else if (field === 'event') eventName = value;
            else if (field === 'id' && !value.includes('\0')) lastId = value;
            continue;
          }
          frameBytes = 0;
          if (client !== null) {
            try {
              relayed = await client.write(frame) || relayed;
            } catch {}
          }
          frame = '';
          if (data.length === 0) {
            eventName = '';
            continue;
          }
          const event = { event: eventName === '' ? 'message' : eventName, id: lastId, data: data.join('\n') };
          try {
            const parsed = object(await this.call(hook, [ctx, event, state], signal, this.hookContext()));
            if (!Object.hasOwn(parsed, 'state') || typeof parsed.done !== 'boolean') {
              throw new Error(`${hook} must return state and a boolean done`);
            }
            const encoded = marshal(parsed.state);
            if (Buffer.byteLength(encoded) > MAX_PLUGIN_STATE_BYTES) throw new Error('task submit stream state exceeds size limit');
            if (hook === 'parseSubmitEventDelta') {
              if (Object.keys(parsed).length !== 3 || !Array.isArray(parsed.changes)) {
                throw new Error('parseSubmitEventDelta must return only changes, state and done');
              }
              if (Buffer.byteLength(encoded) > 64 * 1024) throw new Error('submit event control state exceeds 64 KiB');
              try {
                accumulated = applyChanges(accumulated, parsed.changes, this.plugin.key);
              } catch (error) {
                accumulated = null;
                state = null;
                throw error;
              }
            }
            state = (parsed.state ?? null) as Prisma.InputJsonValue;
            const result = hook === 'parseSubmitEventDelta' ? accumulated : state;
            if (result !== null && Buffer.byteLength(marshal(result)) > MAX_PLUGIN_STATE_BYTES) {
              throw new Error('submit event result exceeds 1 MiB');
            }
            if (parsed.done) {
              completed = true;
              break readLoop;
            }
          } catch (error) {
            readError = error;
            break readLoop;
          }
          data = [];
          eventName = '';
        }
      }
      pending += decoder.end();
      if (pending !== '') {
        if (firstLine) pending = pending.replace(/^\uFEFF/, '');
        frameBytes += Buffer.byteLength(pending) + 1;
        if (frameBytes > limit && readError === null) readError = new Error('task submit SSE event exceeds size limit');
      }
    } catch (error) {
      if (readError === null) readError = error;
    } finally {
      clearTimeout(idleTimer);
      signal.removeEventListener('abort', aborted);
    }
    if (readError !== null && relayed) {
      try { client?.cut(); } catch {}
      sysLog(logText('task plugin %s relayed submit stream stopped early (%s)', this.plugin.key, readError instanceof Error ? readError.name : 'unknown'));
    }
    if (!completed && (readError !== null || !relayed)) {
      throw readError ?? new Error('submit event stream ended before completion');
    }
    const result = hook === 'parseSubmitEventDelta' ? accumulated : state;
    const responseBody = Buffer.from(marshal(result));
    try {
      const parsed = await this.parseSubmitResponse(context, {
        status: response.status,
        headers: response.headers,
        body: responseBody,
      }, responseBody, signal, readError !== null, true);
      return { ...parsed, settleAtReservation: readError !== null };
    } catch (error) {
      if (!relayed) throw error;
      sysLog(logText('task plugin %s could not read a relayed submit stream result (%s)', this.plugin.key, error instanceof Error ? error.name : 'unknown'));
      return {
        taskId: context.taskId,
        data: result,
        state,
        immediate: normalizeTaskResult({ status: TaskStatus.Success, progress: '100%' }, context.taskId),
        settleAtReservation: true,
      };
    }
  }

  async listArtifacts(task: Task, signal: AbortSignal): Promise<TaskArtifact[]> {
    if (task.status !== TaskStatus.Success || taskPrivateData(task.private_data).result_discarded) return [];
    const value = await this.call('listArtifacts', [{
      taskId: task.task_id,
      status: task.status,
      action: ACTION_ALIASES[task.action] ?? task.action,
      data: task.data ?? null,
      producerVersion: stringValue(object(taskPrivateData(task.private_data).execution?.task_plugin)['version']),
    }], signal, this.hookContext());
    if (!Array.isArray(value) || value.length > 64) throw new Error('listArtifacts must return at most 64 artifacts');
    const keys = new Set<string>();
    return value.map((raw) => {
      const artifact = object(raw);
      const key = stringValue(artifact.key);
      if (!/^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$/.test(key) || keys.has(key)) throw new Error('invalid or duplicate artifact key');
      keys.add(key);
      const type = stringValue(artifact.type);
      if (type !== 'video' && type !== 'audio' && type !== 'image' && type !== 'file') throw new Error('invalid artifact type');
      const mimeType = stringValue(artifact.mimeType);
      if (Buffer.byteLength(mimeType) > 255 || /[\r\n]/.test(mimeType)) throw new Error('invalid artifact MIME type');
      return { key, type, mime_type: mimeType };
    });
  }

  async buildContentRequest(task: Task, artifactKey: string, clientRequest: TaskArtifactClientRequest, signal: AbortSignal): Promise<TaskContentRequest | null> {
    if (this.context === null) throw new Error('task adaptor is not initialized');
    const artifacts = await this.listArtifacts(task, signal);
    if (!artifacts.some((artifact) => artifact.key === artifactKey)) return null;
    const artifact = artifacts.find((item) => item.key === artifactKey)!;
    const privateData = taskPrivateData(task.private_data);
    const key = await this.credentialLine(privateData.key || this.context.apiKey, privateData.credential_account ?? '', signal);
    const ctx = await this.queryContext(task, key, this.context.baseUrl, this.context.settings.proxy, signal);
    const descriptor = await this.descriptor('buildContentRequest', [{
      ...ctx,
      taskId: task.task_id,
      status: task.status,
      data: task.data ?? null,
      state: privateData.plugin_state ?? null,
      producerVersion: stringValue(object(taskPrivateData(task.private_data).execution?.task_plugin)['version']),
      upstreamTaskId: taskUpstreamId(task),
      artifactKey,
      clientRequest,
    }], this.context.baseUrl, this.context.settings.proxy, signal);
    const contentPath = normalizeContentPath(descriptor.contentPath);
    const mimeType = stringValue(descriptor.mimeType) || artifact.mime_type || 'video/mp4';
    const method = (stringValue(descriptor.method).trim() || clientRequest.method.trim() || 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD' && method !== 'POST') throw new Error('unsupported artifact content method');
    if (descriptor.credentialless === true) {
      if (method !== 'GET' && method !== 'HEAD') throw new Error('credentialless artifact requests must use GET or HEAD');
      if (descriptor.body !== undefined && descriptor.body !== null || Object.keys(descriptor.headers ?? {}).length > 0) throw new Error('credentialless artifact requests cannot contain headers or a body');
    }
    const prepared = await this.prepareDescriptor(this.context.baseUrl, key, this.context.settings.proxy, descriptor, signal);
    return { ...prepared, method, contentPath, mimeType, credentialless: descriptor.credentialless === true };
  }

  toOpenAIVideo(task: Task): Record<string, unknown> {
    if (object(this.plugin.meta.protocols).openai_video !== undefined) throw new Error('use the protocol renderer for OpenAI video tasks');
    return toOpenAIVideo(task);
  }

  fetchMode(): string {
    return stringValue(this.plugin.meta.fetchMode);
  }

  async fetchTask(baseUrl: string, key: string, task: Task, proxy: string, signal: AbortSignal): Promise<ChannelHttpResponse> {
    const privateData = taskPrivateData(task.private_data);
    const selected = await this.credentialLine(privateData.key || key, privateData.credential_account ?? '', signal);
    this.pollKey = selected;
    this.pollBaseUrl = baseUrl;
    this.pollProxy = proxy;
    const ctx = await this.queryContext(task, selected, baseUrl, proxy, signal);
    const descriptor = await this.descriptor('buildQueryRequest', [ctx], baseUrl, proxy, signal);
    return this.fetchDescriptor(baseUrl, selected, proxy, descriptor, signal);
  }

  async fetchBatchTasks(baseUrl: string, key: string, tasks: Task[], proxy: string, signal: AbortSignal): Promise<ChannelHttpResponse> {
    const first = tasks[0];
    const privateData = first === undefined ? taskPrivateData(null) : taskPrivateData(first.private_data);
    const selected = await this.credentialLine(key, privateData.credential_account ?? '', signal);
    this.pollKey = selected;
    this.pollBaseUrl = baseUrl;
    this.pollProxy = proxy;
    const taskContexts: Record<string, unknown>[] = [];
    for (const task of tasks) taskContexts.push(await this.queryContext(task, selected, baseUrl, proxy, signal));
    const ctx = await this.batchContext(selected, baseUrl, proxy, taskContexts, signal);
    const descriptor = await this.descriptor('buildBatchQueryRequest', [ctx], baseUrl, proxy, signal);
    return this.fetchDescriptor(baseUrl, selected, proxy, descriptor, signal);
  }

  async parseTaskResult(task: Task, response: ChannelHttpResponse, body: Buffer, signal: AbortSignal): Promise<TaskPollResult> {
    const ctx = await this.queryContext(task, this.pollKey || this.context?.apiKey || '', this.pollBaseUrl || this.context?.baseUrl || '', this.pollProxy, signal);
    const result = normalizeTaskResult(await this.call('parseTaskResult', [ctx, decodeBody(body), { status: response.status, headers: responseHeaders(response) }], signal, this.hookContext()), '', true, this.plugin.key);
    try {
      await this.completionUsage(ctx, result, decodeBody(body), signal);
    } catch (error) {
      sysLog(logText('task plugin %s completion usage failed (%s)', this.plugin.key, error instanceof Error ? error.name : 'unknown'));
    }
    return result;
  }

  async parseBatchResult(tasks: Task[], response: ChannelHttpResponse, body: Buffer, signal: AbortSignal): Promise<ReadonlyMap<string, BatchTaskPollResult>> {
    const input = decodeBody(body);
    const taskContexts: Record<string, unknown>[] = [];
    for (const task of tasks) taskContexts.push(await this.queryContext(task, this.pollKey || this.context?.apiKey || '', this.pollBaseUrl || this.context?.baseUrl || '', this.pollProxy, signal));
    const ctx = await this.batchContext(this.pollKey || this.context?.apiKey || '', this.pollBaseUrl || this.context?.baseUrl || '', this.pollProxy, taskContexts, signal);
    const parsed = await this.call('parseBatchResult', [ctx, input, { status: response.status, headers: responseHeaders(response) }], signal, this.hookContext());
    if (parsed === null || parsed === undefined) return new Map();
    if (!Array.isArray(parsed)) throw new Error('parseBatchResult must return an array');
    const results = new Map<string, BatchTaskPollResult>();
    for (const raw of parsed) {
      const item = resultStruct(raw, 'parseBatchResult item');
      const taskId = resultString(item, 'taskId');
      const status = resultString(item, 'status');
      const action = resultString(item, 'action');
      const progress = resultString(item, 'progress');
      const reason = resultString(item, 'reason');
      const url = resultString(item, 'url');
      const submitTime = int64Value(resultField(item, 'submitTime'), 'submitTime');
      const startTime = int64Value(resultField(item, 'startTime'), 'startTime');
      const finishTime = int64Value(resultField(item, 'finishTime'), 'finishTime');
      const data = resultField(item, 'data');
      const state = pluginState(resultField(item, 'state'), this.plugin.key) ?? null;
      if (taskId.trim() === '') continue;
      const result: TaskPollResult = { taskId, status, progress, reason, url, pluginState: state };
      const itemContext = taskContexts.find((candidate) => String(candidate.taskId) === taskId) ?? ctx;
      const usageItem = {
        taskId,
        action,
        status,
        progress,
        reason,
        url,
        submitTime: Number(submitTime),
        startTime: Number(startTime),
        finishTime: Number(finishTime),
        data: data ?? null,
        state: resultField(item, 'state') ?? null,
      };
      try {
        await this.completionUsage(itemContext, result, data ?? usageItem, signal);
      } catch (error) {
        sysLog(logText('task plugin %s completion usage failed (%s)', this.plugin.key, error instanceof Error ? error.name : 'unknown'));
      }
      results.set(taskId, {
        taskInfo: result,
        action: action || undefined,
        submitTime,
        startTime,
        finishTime,
        data: (data ?? null) as Prisma.InputJsonValue | null,
      });
    }
    return results;
  }

  adjustBillingOnComplete(): number {
    return 0;
  }

  async extractUsageFacts(context: TaskSubmissionContext, signal: AbortSignal): Promise<Record<string, unknown>> {
    if (!this.plugin.exports.includes('extractUsage')) return {};
    this.pollBaseUrl = this.context?.baseUrl ?? '';
    this.pollProxy = this.context?.settings.proxy ?? '';
    this.pollKey = await this.submitCredential(signal);
    const ctx = await this.driverContext(context, this.pollKey, signal);
    ctx['usagePurpose'] = 'facts';
    return (await this.usageValues('extractUsage', [ctx], signal, 'submit')).facts;
  }

  async estimateBilling(context: TaskSubmissionContext, signal: AbortSignal): Promise<Record<string, number>> {
    if (!this.plugin.exports.includes('extractUsage')) return {};
    this.pollBaseUrl = this.context?.baseUrl ?? '';
    this.pollProxy = this.context?.settings.proxy ?? '';
    this.pollKey = await this.submitCredential(signal);
    const ctx = await this.driverContext(context, this.pollKey, signal);
    ctx['usagePurpose'] = 'billing_ratios';
    return (await this.usageValues('extractUsage', [ctx], signal, 'submit')).ratios;
  }

  usageSchema(upstreamModel: string, model: string): Record<string, unknown> {
    const profiles = Array.isArray(this.plugin.meta.usageProfiles) ? this.plugin.meta.usageProfiles : [];
    const profile = profiles.find((candidate) => Array.isArray(object(candidate).models) && object(candidate).models.includes(upstreamModel))
      ?? profiles.find((candidate) => Array.isArray(object(candidate).models) && object(candidate).models.includes(model));
    return object(profile === undefined ? this.plugin.meta.usageSchema : object(profile).schema);
  }

  relaysModel(model: string): boolean {
    const models = Array.isArray(this.plugin.meta.models) ? this.plugin.meta.models : [];
    return models.includes(model);
  }

  pluginMetadata(): Record<string, unknown> {
    return {
      key: this.plugin.key,
      name: this.plugin.meta.name,
      version: this.plugin.version,
      api_version: this.plugin.meta.apiVersion,
      generation: this.factory.generationFor(this.plugin),
      author: this.plugin.meta.author,
    };
  }

  credentialAccount(): string {
    return stringValue(object(parsePluginCredential(this.pollKey)).account_id);
  }

  private async driverContext(submission: TaskSubmissionContext, key: string, signal: AbortSignal): Promise<Record<string, unknown>> {
    const ctx = await this.hookContext();
    return {
      ...ctx,
      baseUrl: this.pollBaseUrl || ctx.baseUrl,
      requestBody: submission.request,
      requestHeaders: submission.requestHeaders ?? {},
      action: submission.action,
      model: submission.model,
      upstreamModel: submission.upstreamModel,
      files: submission.files ?? [],
      ...(submission.originTaskId !== undefined && submission.originTaskId !== '' ? { originTaskId: submission.originTaskId } : {}),
      ...(submission.originTasks !== undefined ? { originTasks: submission.originTasks } : {}),
      publicTaskId: submission.taskId,
    };
  }

  private async submitCredential(signal: AbortSignal): Promise<string> {
    if (this.context === null) throw new Error('task adaptor is not initialized');
    if (this.context.channelType !== CHANNEL_TYPE_TASK_PLUGIN) {
      this.validateCredentialChannel(this.context.apiKey);
      return this.context.apiKey;
    }
    const credential = parsePluginCredential(this.context.apiKey);
    if (credential === null) return this.context.apiKey;
    if (credential.plugin !== this.plugin.key) throw new Error(`channel credential belongs to plugin ${credential.plugin}`);
    if (credential.needs_login === true) {
      await this.credentials.disableForLogin(this.context.channelId, this.context.apiKey);
      throw new PluginCredentialNeedsLoginError();
    }
    return this.credentials.freshLine({ id: this.context.channelId }, this.context.keyIndex ?? 0, this.context.apiKey, this.plugin, signal);
  }

  private async usageValues(hook: string, args: unknown[], signal: AbortSignal, mode: 'submit' | 'complete'): Promise<{ facts: Record<string, unknown>; ratios: Record<string, number> }> {
    const facts = object(await this.call(hook, args, signal, this.hookContext()));
    const ctx = object(args[0]);
    const schema = this.usageSchema(stringValue(ctx.upstreamModel), stringValue(ctx.model));
    const valid: Record<string, unknown> = {};
    const ratios: Record<string, number> = {};
    for (const [name, value] of Object.entries(facts)) {
      const field = object(schema[name]);
      if (Object.keys(field).length > 0) {
        const number = validatedUsageValue(name, value, field);
        valid[name] = number.value;
        if (typeof number.value === 'number' && number.value > 0 && mode === 'submit') ratios[name] = number.value;
        continue;
      }
      const numeric = typeof value === 'number' ? value : Number.NaN;
      const limit = canonicalUsageLimit(name);
      if (mode === 'submit') {
        if (typeof value === 'number') {
          validateUsageNumber(numeric, limit.canonical ? limit.value : 3600);
          valid[name] = numeric;
          if (numeric > 0) ratios[name] = numeric;
        } else {
          valid[name] = value;
        }
        continue;
      }
      if (limit.canonical) {
        if (typeof value !== 'number') throw new Error(`usage fact ${name} must be a number`);
        validateUsageNumber(numeric, limit.value);
        valid[name] = numeric;
      } else if (name === 'upstreamUnits' || name === 'completionTokens' || name === 'totalTokens') {
        if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw new Error(`usage fact ${name} must be finite and non-negative`);
        valid[name] = quotaFromFloat(value);
      } else {
        valid[name] = value;
      }
    }
    return { facts: valid, ratios };
  }

  private hookContext(): Record<string, unknown> {
    if (this.context === null) return {};
    const key = this.pollKey || this.context.apiKey;
    this.validateCredentialChannel(key);
    const credential = parsePluginCredential(key);
    return {
      baseUrl: this.context.baseUrl,
      apiKey: credential === null ? key : '',
      config: this.channelConfig(),
      ...(this.context.channelType !== CHANNEL_TYPE_TASK_PLUGIN && this.context.channelType !== CHANNEL_TYPE_NEWAPI
        ? { channelOther: this.context.channelOther }
        : {}),
      ...(credential === null ? {} : { credential: credential.data ?? null }),
    };
  }

  private channelConfig(): Record<string, unknown> {
    if (this.context === null || this.context.channelType !== CHANNEL_TYPE_TASK_PLUGIN) return {};
    const stored = object(parseChannelOtherSettings(this.context.channelOther).plugin_config);
    const properties = object(object(this.plugin.meta.channelConfig).properties);
    const config: Record<string, unknown> = {};
    for (const [name, schema] of Object.entries(properties)) {
      if (Object.prototype.hasOwnProperty.call(stored, name)) config[name] = stored[name];
      else if (Object.prototype.hasOwnProperty.call(object(schema), 'default')) config[name] = object(schema).default;
    }
    return config;
  }

  private async credentialLine(key: string, account: string, signal: AbortSignal): Promise<string> {
    if (this.context === null || this.context.channelType !== CHANNEL_TYPE_TASK_PLUGIN) {
      this.validateCredentialChannel(key);
      return key;
    }
    const lines = pluginCredentialKeyLines(key, true);
    if (lines.every((line) => parsePluginCredential(line) === null)) return key;
    for (const [index, line] of lines.entries()) {
      const credential = parsePluginCredential(line);
      if (credential === null || credential.plugin !== this.plugin.key || account !== '' && credential.account_id !== account) continue;
      if (credential.needs_login === true) throw new Error('plugin credential needs login');
      return this.credentials.freshLine({ id: this.context.channelId }, index, line, this.plugin, signal);
    }
    throw new Error(account === '' ? `channel key holds no credential of plugin ${this.plugin.key}` : 'channel key no longer holds the credential of the account that submitted the task');
  }

  private validateCredentialChannel(key: string): void {
    if (parsePluginCredential(key) !== null) throw new Error('a plugin credential is only valid on a task plugin channel');
  }

  private async queryContext(task: Task, key: string, baseUrl: string, proxy: string, signal: AbortSignal): Promise<Record<string, unknown>> {
    const privateData = taskPrivateData(task.private_data);
    if (privateData.key) key = privateData.key;
    const properties = object(task.properties);
    const originModel = stringValue(properties.origin_model_name ?? properties.originModelName);
    const ctx: Record<string, unknown> = {
      taskId: taskUpstreamId(task),
      publicTaskId: task.task_id,
      action: ACTION_ALIASES[task.action] ?? task.action,
      model: originModel,
      upstreamModel: stringValue(properties.upstream_model_name ?? properties.upstreamModelName) || originModel,
      baseUrl,
      data: task.data ?? null,
      state: privateData.plugin_state ?? null,
      config: this.channelConfig(),
    };
    if (this.context !== null && this.context.channelType !== CHANNEL_TYPE_TASK_PLUGIN && this.context.channelType !== CHANNEL_TYPE_NEWAPI) ctx.channelOther = this.context.channelOther;
    await this.applyCredentials(ctx, key, proxy, signal);
    return ctx;
  }

  private async batchContext(key: string, baseUrl: string, proxy: string, tasks: Record<string, unknown>[], signal: AbortSignal): Promise<Record<string, unknown>> {
    const ctx: Record<string, unknown> = { baseUrl, tasks, config: this.channelConfig() };
    await this.applyCredentials(ctx, key, proxy, signal);
    return ctx;
  }

  private async applyCredentials(ctx: Record<string, unknown>, key: string, proxy: string, signal: AbortSignal): Promise<void> {
    this.validateCredentialChannel(key);
    const channelType = this.context?.channelType ?? 0;
    if (channelType === CHANNEL_TYPE_NEWAPI) {
      ctx.upstream = { kind: 'new_api' };
      ctx.auth = { authHeader: `Bearer ${key}` };
      ctx.authHeader = `Bearer ${key}`;
      ctx.apiKey = key;
      return;
    }
    ctx.upstream = { kind: 'vendor' };
    const credential = parsePluginCredential(key);
    if (credential !== null) {
      if (credential.plugin !== this.plugin.key) throw new Error(`channel credential belongs to plugin ${credential.plugin}`);
      const authHeader = Object.entries(credential.headers ?? {}).find(([name]) => name.toLowerCase() === 'authorization')?.[1] ?? '';
      ctx.auth = { authHeader };
      ctx.authHeader = authHeader;
      ctx.credential = credential.data ?? null;
      return;
    }
    const auth = await this.factory.resolveAuth(this.plugin, key, proxy, signal);
    ctx.auth = auth;
    ctx.authHeader = auth.authHeader;
    const type = stringValue(object(this.plugin.meta.auth).type).trim();
    if (type === '' || type === 'none' || type === 'api_key') ctx.apiKey = key;
  }

  private async descriptor(hook: string, args: unknown[], baseUrl: string, proxy: string, signal: AbortSignal): Promise<RequestDescriptor> {
    const value = object(await this.call(hook, args, signal, { baseUrl, proxy }));
    if (typeof value.url !== 'string' || value.url.trim() === '') throw new Error(`plugin ${hook} returned an empty URL`);
    return value as RequestDescriptor;
  }

  private async fetchDescriptor(baseUrl: string, key: string, proxy: string, descriptor: RequestDescriptor, signal: AbortSignal): Promise<ChannelHttpResponse> {
    const prepared = await this.prepareDescriptor(baseUrl, key, proxy, descriptor, signal);
    const credential = parsePluginCredential(key);
    const trustedOrigin = new URL(baseUrl).origin;
    const settings = this.context?.settings ?? parseChannelSettings({});
    try {
      return await this.http.request(settings, {
        ...prepared,
        signal,
        followRedirects: true,
        resolveAddress: settings.proxy.trim() === ''
          ? async (url) => pinnedAddressLookup(url, url.origin === trustedOrigin)
          : undefined,
        authorizeRedirect: (next) => {
          try {
            validateUrl(next.toString(), baseUrl, stringArray(this.plugin.meta.allowedHosts));
            return true;
          } catch {
            return false;
          }
        },
        validateRedirect: async (next, _previous, redirectMethod, hasBody) => {
          await pinnedAddressLookup(next, next.origin === trustedOrigin);
          if (redirectMethod !== 'GET' && hasBody) {
            let authorized = false;
            try {
              validateUrl(next.toString(), baseUrl, stringArray(this.plugin.meta.allowedHosts));
              authorized = true;
            } catch {}
            if (!authorized) throw new Error('task query redirect cannot replay a body to an origin without credential authorization');
          }
        },
      });
    } catch (error) {
      throw channelRequestError(error, credential === null ? key : '', prepared.url, prepared.headers);
    }
  }

  private async prepareDescriptor(baseUrl: string, key: string, proxy: string, descriptor: RequestDescriptor, signal: AbortSignal, submission?: TaskSubmissionContext): Promise<ChannelHttpRequest> {
    const target = validateUrl(descriptor.url, baseUrl, stringArray(this.plugin.meta.allowedHosts));
    const headers = new Headers();
    for (const [name, value] of Object.entries(descriptor.headers ?? {})) validatePluginHeader(name, value);
    const credential = parsePluginCredential(key);
    if (credential !== null && credential.plugin !== this.plugin.key) throw new Error(`channel credential belongs to plugin ${credential.plugin}`);
    const credentialHeaders: Record<string, string> = {};
    const mutableTarget = new URL(target);
    applyCredential(credential, mutableTarget, credentialHeaders);
    for (const [name, value] of Object.entries(credentialHeaders)) {
      validatePluginHeader(name, value);
      headers.set(name, value);
    }
    if (this.context !== null) applyHeaderOverrideValues(headers, this.context.headersOverride, credential === null ? key : '');
    let body: Buffer | undefined;
    if (descriptor.bodyType === 'multipart' || descriptor.parts !== undefined) {
      if (!Array.isArray(descriptor.parts)) throw new Error('multipart task request parts must be an array');
      const form = new FormData();
      for (const rawPart of descriptor.parts) {
        const part = object(rawPart);
        const name = stringValue(part.name);
        if (name === '') throw new Error('multipart task request part name is required');
        if (part.fileRef !== undefined) {
          const reference = stringValue(part.fileRef);
          const file = submission?.files?.find((candidate) => candidate.ref === reference);
          const bytes = submission?.fileContents?.[reference];
          if (file === undefined || bytes === undefined) throw new Error(`uploaded file ${reference} is unavailable`);
          this.countInlineFile(bytes.length);
          form.append(name, new Blob([new Uint8Array(bytes)], { type: file.mimeType }), stringValue(part.filename) || file.filename);
        } else if (part.value !== undefined) {
          const value = this.expandFilePlaceholders(part.value, submission);
          form.append(name, typeof value === 'string' ? value : marshal(value, true));
        }
      }
      const encoded = new Response(form);
      body = Buffer.from(await encoded.arrayBuffer());
      headers.set('content-type', encoded.headers.get('content-type') || 'multipart/form-data');
    } else if (descriptor.body !== undefined && descriptor.body !== null) {
      const value = this.expandFilePlaceholders(descriptor.body, submission);
      const preservesOrder = this.plugin.meta.requiredCapabilities.includes('json-order@1');
      const hasFilePlaceholder = JSON.stringify(value).includes('"__fileRef":');
      body = Buffer.from(typeof value === 'string'
        ? value
        : preservesOrder && !hasFilePlaceholder ? JSON.stringify(value) : marshal(value, true));
    }
    const method = (stringValue(descriptor.method).trim() || 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD' && method !== 'POST') throw new Error(`unsupported task method ${method}`);
    if (this.context?.channelType === CHANNEL_TYPE_TASK_PLUGIN && this.plugin.exports.includes('signRequest')) {
      const headerObject = Object.fromEntries(headers.entries());
      const signed = object(await this.call('signRequest', [this.hookContext(), { method, url: mutableTarget.toString(), headers: headerObject, bodySha256: body === undefined ? createHash('sha256').update('').digest('hex') : createHash('sha256').update(body).digest('hex') }], signal, { baseUrl, proxy }));
      for (const [name, value] of Object.entries(object(signed.headers))) {
        validatePluginHeader(name, String(value));
        headers.set(name, String(value));
      }
      for (const [name, value] of Object.entries(object(signed.query))) mutableTarget.searchParams.set(name, String(value));
    }
    return { method, url: mutableTarget.toString(), headers: Object.fromEntries(headers.entries()), body };
  }

  private expandFilePlaceholders(value: unknown, submission?: TaskSubmissionContext): unknown {
    if (Array.isArray(value)) return value.map((item) => this.expandFilePlaceholders(item, submission));
    if (value === null || typeof value !== 'object') return value;
    const record = value as Record<string, unknown>;
    if (Object.hasOwn(record, '__fileRef')) {
      if (Object.keys(record).some((key) => !['__fileRef', 'encoding', 'mimeType', 'maxBytes'].includes(key))) {
        throw new Error('invalid file placeholder');
      }
      const reference = stringValue(record['__fileRef']);
      const encoding = stringValue(record['encoding']);
      if (reference.trim() === '') throw new Error('invalid file placeholder');
      if (encoding !== 'base64' && encoding !== 'dataUrl') throw new Error('unsupported uploaded file encoding');
      const configuredMB = loadEnv().relay.maxFileDownloadMb > 0 ? loadEnv().relay.maxFileDownloadMb : 64;
      const configuredBytes = configuredMB * 1024 * 1024;
      let maxBytes = configuredBytes;
      if (Object.hasOwn(record, 'maxBytes')) {
        const requested = record['maxBytes'];
        if (typeof requested !== 'number' || !Number.isSafeInteger(requested) || requested <= 0) throw new Error('invalid file placeholder');
        maxBytes = Math.min(requested, configuredBytes);
      }
      const file = submission?.files?.find((candidate) => candidate.ref === reference);
      const bytes = submission?.fileContents?.[reference];
      if (file === undefined || bytes === undefined) throw new Error(`uploaded file ${reference} is unavailable`);
      if (bytes.length > maxBytes) throw new Error('uploaded file exceeds the allowed size');
      this.countInlineFile(bytes.length);
      if (encoding === 'base64') return bytes.toString('base64');
      const mimeType = typeof record['mimeType'] === 'string' && record['mimeType'].trim() !== '' ? record['mimeType'] : file.mimeType;
      if (/[\r\n\0]/.test(mimeType)) throw new Error('invalid uploaded file media type');
      return `data:${mimeType};base64,${bytes.toString('base64')}`;
    }
    return Object.fromEntries(Object.entries(record).map(([key, item]) => [key, this.expandFilePlaceholders(item, submission)]));
  }

  private countInlineFile(size: number): void {
    const configuredMB = loadEnv().relay.maxFileDownloadMb > 0 ? loadEnv().relay.maxFileDownloadMb : 64;
    this.inlineFileBytes += size;
    if (this.inlineFileBytes > configuredMB * 1024 * 1024) throw new Error('uploaded files exceed the total inline size');
  }

  private async completionUsage(ctx: Record<string, unknown>, result: TaskPollResult, body: unknown, signal: AbortSignal): Promise<void> {
    if (!this.plugin.exports.includes('extractUsageOnComplete')) return;
    const valid = (await this.usageValues('extractUsageOnComplete', [ctx, taskHookResult(result), body], signal, 'complete')).facts;
    if (Object.keys(valid).length === 0) return;
    result.usageFacts = valid;
    const units = normalizedTokenCount(valid.upstreamUnits, 'upstreamUnits');
    if (units > 0) { result.completionTokens = units; result.totalTokens = units; return; }
    if (Object.prototype.hasOwnProperty.call(valid, 'completionTokens')) result.completionTokens = normalizedTokenCount(valid.completionTokens, 'completionTokens');
    if (Object.prototype.hasOwnProperty.call(valid, 'totalTokens')) result.totalTokens = normalizedTokenCount(valid.totalTokens, 'totalTokens');
  }

  private async call(hook: string, args: unknown[], signal: AbortSignal, context: Record<string, unknown> = {}): Promise<unknown> {
    return this.runtime.call(this.plugin, hook, args[0], {
      hookArgs: args,
      signal,
      baseUrl: stringValue(context.baseUrl) || this.context?.baseUrl,
      allowedHosts: stringArray(this.plugin.meta.allowedHosts),
      proxy: stringValue(context.proxy) || this.context?.settings.proxy,
      tlsInsecureSkipVerify: this.context?.settings.tls_insecure_skip_verify === true,
    });
  }
}

function validatedUsageValue(name: string, value: unknown, schema: Record<string, any>): { value: unknown } {
  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    if (typeof value !== 'string' || !schema.enum.includes(value)) throw new Error(`usage fact ${name} is not an allowed enum value`);
    return { value };
  }
  if (schema.type === 'boolean') {
    if (typeof value !== 'boolean') throw new Error(`usage fact ${name} must be boolean`);
    return { value };
  }
  if (typeof value !== 'number') throw new Error(`usage fact ${name} must be a number`);
  if (schema.unit === 'token' || schema.unit === 'credit') {
    if (!Number.isFinite(value) || value < 0) throw new Error(`usage fact ${name} must be finite and non-negative`);
    return { value: value > MAX_QUOTA ? MAX_QUOTA : value };
  }
  const limit = schema.unit === 'count' ? MAX_IMAGE_N : 3600;
  validateUsageNumber(value, limit);
  return { value };
}

function canonicalUsageLimit(key: string): { canonical: boolean; value: number } {
  switch (key.toLowerCase().replaceAll('_', '').replaceAll('-', '')) {
    case 'duration':
    case 'durationseconds':
    case 'second':
    case 'seconds':
      return { canonical: true, value: 3600 };
    case 'n':
    case 'count':
    case 'imagecount':
    case 'samplecount':
    case 'batchcount':
    case 'numimages':
      return { canonical: true, value: MAX_IMAGE_N };
    default:
      return { canonical: false, value: 3600 };
  }
}

function validateUsageNumber(value: number, limit: number): void {
  if (!Number.isFinite(value) || value < 0) throw new Error('plugin usage value must be a finite non-negative number');
  if (value > limit) throw new Error('plugin usage value exceeds the host limit');
}

function normalizeTaskResult(value: unknown, defaultTaskId = '', includeState = true, pluginKey = 'task'): TaskPollResult {
  const item = resultStruct(value, 'task result');
  return {
    code: Number(int64Value(resultField(item, 'code'), 'code')),
    taskId: resultString(item, 'taskId') || defaultTaskId,
    status: resultString(item, 'status'),
    reason: resultString(item, 'reason'),
    url: resultString(item, 'url'),
    remoteUrl: resultString(item, 'remoteUrl'),
    progress: resultString(item, 'progress'),
    completionTokens: normalizedTokenCount(resultField(item, 'completionTokens'), 'completionTokens'),
    totalTokens: normalizedTokenCount(resultField(item, 'totalTokens'), 'totalTokens'),
    pluginState: includeState ? pluginState(item.state, pluginKey) ?? null : null,
  };
}

function taskHookResult(result: TaskPollResult): Record<string, unknown> {
  const value: Record<string, unknown> = {
    code: result.code ?? 0,
    task_id: result.taskId ?? '',
    status: result.status,
  };
  if (result.reason) value['reason'] = result.reason;
  if (result.url) value['url'] = result.url;
  if (result.remoteUrl) value['remote_url'] = result.remoteUrl;
  if (result.progress) value['progress'] = result.progress;
  if (result.completionTokens && result.completionTokens > 0) value['completion_tokens'] = result.completionTokens;
  if (result.totalTokens && result.totalTokens > 0) value['total_tokens'] = result.totalTokens;
  if (result.usageFacts && Object.keys(result.usageFacts).length > 0) value['usage_facts'] = result.usageFacts;
  if (result.pluginState !== undefined && result.pluginState !== null) value['plugin_state'] = result.pluginState;
  return value;
}

function validatePluginHeader(name: string, value: unknown): void {
  const denied = new Set(['host', 'content-length', 'accept-encoding', 'connection', 'proxy-connection', 'keep-alive', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade']);
  if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name) || denied.has(name.toLowerCase())) throw new Error('invalid or forbidden plugin request header');
  if (typeof value !== 'string' || /[\r\n\0]/.test(value) || Buffer.byteLength(value) > 8192) throw new Error('invalid plugin request header value');
}

function applyChanges(initial: Prisma.InputJsonValue | null, changes: unknown[], pluginKey: string): Prisma.InputJsonValue | null {
  if (!Array.isArray(changes) || changes.length > 256) throw new Error('changes must be an array of at most 256 operations');
  let root: any = initial === null ? null : unmarshal(marshal(initial));
  for (const raw of changes) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('each change must be an object');
    const change = raw as Record<string, unknown>;
    if (Object.keys(change).length !== 3 || !Object.hasOwn(change, 'op') || !Object.hasOwn(change, 'path') || !Object.hasOwn(change, 'value')) {
      throw new Error('each change must contain only op, path and value');
    }
    const op = change.op;
    const path = change.path;
    if (op !== 'set' && op !== 'append' && op !== 'appendText') throw new Error('invalid submit event change operation');
    if (!Array.isArray(path) || path.length > 32) throw new Error('invalid submit event change path');
    const value = unmarshal(marshal(change.value));
    let target = root;
    let parent: any = null;
    let key: string | number = '';
    for (const [index, part] of path.entries()) {
      if (Array.isArray(target)) {
        if (typeof part !== 'number' || !Number.isSafeInteger(part) || part < 0 || part >= target.length) throw new Error('JSON array index is out of range');
        parent = target;
        key = part;
        target = target[part];
      } else if (target !== null && typeof target === 'object') {
        if (typeof part !== 'string' || Buffer.byteLength(part) > MAX_PLUGIN_STATE_BYTES) throw new Error('JSON object paths require valid string keys');
        parent = target;
        key = part;
        target = Object.hasOwn(target, part) ? target[part] : undefined;
      } else throw new Error('JSON change path traverses a scalar');
      if (target === undefined && !(index === path.length - 1 && op === 'set')) throw new Error('JSON change target does not exist');
    }
    if (path.length === 0) {
      if (op === 'append') throw new Error('append requires an array target');
      if (op === 'appendText') {
        if (typeof target !== 'string' || typeof value !== 'string') throw new Error('appendText requires strings');
        root = target + value.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '\uFFFD');
      } else root = value;
    } else if (op === 'append') {
      if (!Array.isArray(target)) throw new Error('append requires an array target');
      target.push(value);
    } else if (op === 'appendText') {
      if (typeof target !== 'string' || typeof value !== 'string') throw new Error('appendText requires strings');
      Object.defineProperty(parent, key, {
        value: target + value.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '\uFFFD'),
        enumerable: true, writable: true, configurable: true,
      });
    } else Object.defineProperty(parent, key, { value, enumerable: true, writable: true, configurable: true });
    const pending: unknown[] = [root];
    let nodes = 0;
    while (pending.length > 0) {
      const item = pending.pop();
      nodes += 1;
      if (nodes > 32768) throw new Error('submit event result exceeds node limit');
      if (item !== null && typeof item === 'object') for (const child of Object.values(item)) pending.push(child);
    }
    if (Buffer.byteLength(marshal(root)) > MAX_PLUGIN_STATE_BYTES) throw new Error(`task plugin ${pluginKey} returned oversized submit data`);
  }
  return root as Prisma.InputJsonValue | null;
}

function normalizeContentPath(value: unknown): Array<string | number> | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 32 || !value.every((part) => typeof part === 'string' || typeof part === 'number' && Number.isSafeInteger(part) && part >= 0)) throw new Error('invalid artifact content path');
  return value;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

export function resolveTaskPluginPlatform(channelType: number, explicit?: string): string | null {
  if (explicit !== undefined && explicit.trim() !== '') return explicit.trim();
  if (channelType === CHANNEL_TYPE_TASK_PLUGIN) return null;
  return PLATFORM_BY_CHANNEL_TYPE.get(channelType) ?? null;
}

export function taskPluginHttpRequest(request: ChannelHttpRequest): ChannelHttpRequest {
  return { ...request, maxBytes: Number.MAX_SAFE_INTEGER };
}
