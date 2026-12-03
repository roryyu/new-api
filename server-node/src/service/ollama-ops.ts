/**
 * Ollama handlers and relay/channel/ollama's model
 * pull/delete/version calls. The original implementation runs these through a plain http.Client (no
 * channel proxy or TLS settings), so the service uses the runtime's fetch
 * directly and mirrors the original timeouts and error strings.
 */

import { Readable } from 'node:stream';
import { createInterface } from 'node:readline';
import { Injectable } from '@nestjs/common';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';

import type { Channel } from '../../generated/sqlite';
import { getChannelBaseURL } from '../common/constants';
import { marshal, unmarshal } from '../common/json';

const PULL_TIMEOUT_MS = 30 * 60 * 1000;
const PULL_STREAM_TIMEOUT_MS = 60 * 60 * 1000;
const VERSION_TIMEOUT_MS = 10_000;

export interface OllamaPullProgress {
  status: string;
  digest?: string;
  total?: number;
  completed?: number;
}

@Injectable()
export class OllamaOpsService {
  /** `ollama.PullOllamaModel` — non-streaming pull with a 30 minute budget. */
  async pull(channel: Channel, modelName: string, signal?: AbortSignal): Promise<void> {
    const response = await requestPlain(channelBaseURL(channel), 'POST', '/api/pull', ollamaHeaders(channel), Buffer.from(marshal({ name: modelName })), signal, PULL_TIMEOUT_MS)
      .catch((error: unknown) => { throw wrapRequestError(error); });
    if (response.status !== 200) {
      const body = await response.text().catch(() => '');
      throw new Error(`failed to pull model, status ${response.status}: ${body}`);
    }
    await response.body?.cancel().catch(() => undefined);
  }

  /** `ollama.PullOllamaModelStream` — NDJSON progress frames, 60 minute budget. */
  async pullStream(channel: Channel, modelName: string, onProgress: (progress: Buffer) => void, signal?: AbortSignal): Promise<void> {
    const response = await requestPlain(channelBaseURL(channel), 'POST', '/api/pull', ollamaHeaders(channel), Buffer.from(marshal({ name: modelName, stream: true })), signal, PULL_STREAM_TIMEOUT_MS)
      .catch((error: unknown) => { throw wrapRequestError(error); });
    if (response.status !== 200) {
      const body = await response.text().catch(() => '');
      throw new Error(`failed to pull model, status ${response.status}: ${body}`);
    }
    if (response.body === null) throw new Error('failed to read stream response: empty body');
    const successful = await consumePullStream(response.body, onProgress);
    if (!successful) throw new Error('model pull did not complete: no success status received');
  }

  /** `ollama.DeleteOllamaModel` — no client timeout, mirrored here. */
  async deleteModel(channel: Channel, modelName: string, signal?: AbortSignal): Promise<void> {
    const response = await requestPlain(channelBaseURL(channel), 'DELETE', '/api/delete', ollamaHeaders(channel), Buffer.from(marshal({ name: modelName })), signal, 0)
      .catch((error: unknown) => { throw wrapRequestError(error); });
    if (response.status !== 200) {
      const body = await response.text().catch(() => '');
      throw new Error(`failed to delete model, status ${response.status}: ${body}`);
    }
    await response.body?.cancel().catch(() => undefined);
  }

  /** `ollama.FetchOllamaVersion`. */
  async fetchVersion(channel: Channel, signal?: AbortSignal): Promise<string> {
    const base = channelBaseURL(channel).replace(/\/+$/, '');
    if (base === '') throw new Error('baseURL is empty');
    const response = await requestPlain(base, 'GET', '/api/version', ollamaHeaders(channel), undefined, signal, VERSION_TIMEOUT_MS)
      .catch((error: unknown) => { throw wrapRequestError(error); });
    const body = await response.text().catch((error: unknown) => { throw new Error(`failed to read response: ${errorText(error)}`); });
    if (response.status !== 200) throw new Error(`failed to query version, status ${response.status}: ${body}`);
    let parsed: unknown;
    try {
      parsed = unmarshal(body);
    } catch (error) {
      throw new Error(`failed to parse response: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('failed to parse response: version must be an object');
    }
    const version = (parsed as Record<string, unknown>)['version'];
    if (typeof version !== 'string') throw new Error('failed to parse response: version must be a string');
    if (version === '') throw new Error('no version information returned');
    return version;
  }
}

async function consumePullStream(body: WebReadableStream<Uint8Array>, onProgress: (progress: Buffer) => void): Promise<boolean> {
  const source = Readable.fromWeb(body as never);
  const lines = createInterface({ input: source, crlfDelay: Infinity });
  try {
    let successful = false;
    for await (const line of lines) {
      if (line.trim() === '') continue;
      const progress = decodePullProgress(line);
      if (progress === null) continue;
      onProgress(marshalPullProgress(progress));
      if (progress.status.toLowerCase() === 'error') throw new Error(`failed to pull model: ${line.trim()}`);
      if (progress.status.toLowerCase() === 'success') {
        successful = true;
        break;
      }
    }
    return successful;
  } catch (error) {
    if (error instanceof PullModelError) throw error;
    throw new Error(`failed to read stream response: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    lines.close();
    source.destroy();
  }
}

class PullModelError extends Error {}

function decodePullProgress(line: string): OllamaPullProgress | null {
  let parsed: unknown;
  try {
    parsed = unmarshal(line);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  const progress: OllamaPullProgress = { status: '' };
  if (record['status'] !== undefined) {
    if (typeof record['status'] !== 'string') return null;
    progress.status = record['status'];
  }
  if (record['digest'] !== undefined) {
    if (typeof record['digest'] !== 'string') return null;
    progress.digest = record['digest'];
  }
  for (const field of ['total', 'completed'] as const) {
    if (record[field] !== undefined) {
      if (typeof record[field] !== 'number' || !Number.isInteger(record[field])) return null;
      progress[field] = record[field];
    }
  }
  return progress;
}

/** Re-marshals with the original implementation struct's `omitempty` semantics for the SSE frame. */
function marshalPullProgress(progress: OllamaPullProgress): Buffer {
  return Buffer.from(marshal({
    status: progress.status,
    ...(progress.digest !== undefined && progress.digest !== '' ? { digest: progress.digest } : {}),
    ...(progress.total !== undefined && progress.total !== 0 ? { total: progress.total } : {}),
    ...(progress.completed !== undefined && progress.completed !== 0 ? { completed: progress.completed } : {}),
  }));
}

/** `model.Channel.GetBaseURL` with the controller's type-default fallback. */
function channelBaseURL(channel: Pick<Channel, 'base_url' | 'type'>): string {
  const base = channel.base_url ?? '';
  return base === '' ? getChannelBaseURL(channel.type) : base;
}

function ollamaHeaders(channel: Pick<Channel, 'key'>): Record<string, string> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  const key = channel.key.split('\n')[0] ?? '';
  if (key !== '') headers['Authorization'] = `Bearer ${key}`;
  return headers;
}

async function requestPlain(
  base: string,
  method: 'POST' | 'DELETE' | 'GET',
  path: string,
  headers: Record<string, string>,
  body: Buffer | undefined,
  signal: AbortSignal | undefined,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  const timer = timeoutMs > 0 ? setTimeout(() => controller.abort(new Error('request timed out')), timeoutMs) : null;
  if (signal !== undefined) {
    const external = (): void => controller.abort(signal.reason instanceof Error ? signal.reason : new Error('request aborted'));
    if (signal.aborted) external();
    else signal.addEventListener('abort', external, { once: true });
    try {
      return await fetch(`${base}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : new Uint8Array(body),
        signal: controller.signal,
      });
    } finally {
      if (timer !== null) clearTimeout(timer);
      signal.removeEventListener('abort', external);
    }
  }
  try {
    return await fetch(`${base}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : new Uint8Array(body),
      signal: controller.signal,
    });
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

function wrapRequestError(error: unknown): Error {
  if (error instanceof Error && error.name === 'AbortError') return error;
  return new Error(`request failed: ${error instanceof Error ? error.message : String(error)}`);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
