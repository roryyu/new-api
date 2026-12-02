/**
 * controller/channel_inference.go — the vLLM/SGLang channel status endpoint.
 * Reads only fixed paths on an operator-configured channel; each endpoint can
 * fail independently and upstream errors never echo credentials.
 */

import { Injectable } from '@nestjs/common';

import type { Channel } from '../../generated/sqlite';
import { parseChannelSettings } from '../relaykit/dto/channel-settings';
import { CHANNEL_TYPE_SGLANG, CHANNEL_TYPE_VLLM } from '../common/constants';
import { unmarshal } from '../common/json';
import { DatabaseService } from '../db/database';
import { selectChannelCredential } from '../model/channel-key';
import { applyHeaderOverrideValues } from '../relay/upstream/header-overrides';
import { openChannelHttpStream, parseProxy } from './channel-http';

export interface InferenceEndpointStatus {
  status: number;
  error?: string;
}

export interface InferenceModel {
  id: string;
  root: string;
  max_model_len?: number | null;
}

export interface InferenceMetric {
  name: string;
  labels: Record<string, string>;
  value: number;
}

export interface InferenceStatus {
  sampled_at: number;
  endpoints: Record<string, InferenceEndpointStatus>;
  version: string;
  models: InferenceModel[];
  metrics: InferenceMetric[];
  raw_metrics: string;
}

const MAX_RESPONSE_BYTES = 4 << 20;

@Injectable()
export class InferenceStatusService {
  constructor(private readonly database: DatabaseService) {}

  async status(channel: Channel, signal?: AbortSignal): Promise<InferenceStatus> {
    if (channel.type !== CHANNEL_TYPE_VLLM && channel.type !== CHANNEL_TYPE_SGLANG) {
      throw new Error('This operation is only supported for vLLM or SGLang channels');
    }
    const baseURL = (channel.base_url ?? '').trim().replace(/\/+$/, '');
    let parsedURL: URL;
    try {
      parsedURL = new URL(baseURL);
    } catch {
      throw new Error('Invalid inference server address');
    }
    if (
      parsedURL.host === '' ||
      parsedURL.username !== '' ||
      parsedURL.password !== '' ||
      parsedURL.search !== '' ||
      parsedURL.hash !== '' ||
      (parsedURL.protocol !== 'http:' && parsedURL.protocol !== 'https:')
    ) {
      throw new Error('Invalid inference server address');
    }

    let key: string;
    try {
      key = (await selectChannelCredential(this.database.main, channel)).usingKey;
    } catch {
      throw new Error('No enabled channel key');
    }
    key = key.trim();

    const headers = new Headers();
    headers.set('Authorization', `Bearer ${key}`);
    try {
      applyHeaderOverrideValues(headers, headerOverrides(channel), key);
    } catch {
      throw new Error('Invalid channel header override');
    }
    if ((key === '' || key === 'EMPTY') && headers.get('Authorization') === `Bearer ${key}`) {
      headers.delete('Authorization');
    }

    try {
      parseProxy(parseChannelSettings(unmarshal(channel.setting ?? '{}')).proxy ?? '');
    } catch {
      throw new Error('Invalid channel proxy');
    }

    const versionPath = channel.type === CHANNEL_TYPE_SGLANG ? '/server_info' : '/version';
    const metricPrefix = channel.type === CHANNEL_TYPE_SGLANG ? 'sglang:' : 'vllm:';
    const paths = ['/health', versionPath, '/v1/models', '/metrics'];

    const results = await Promise.all(paths.map((path) => fetchEndpoint(channel, `${baseURL}${path}`, headers, signal)));
    if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error('request aborted');

    const status: InferenceStatus = {
      sampled_at: Date.now(),
      endpoints: {},
      version: '',
      models: [],
      metrics: [],
      raw_metrics: '',
    };
    for (let i = 0; i < paths.length; i += 1) {
      const path = paths[i];
      const result = results[i];
      if (result.error === '') {
        if (path === versionPath) {
          // /server_info includes the launch configuration. Decode only the
          // version so API keys and other server settings never reach the browser.
          const version = decodeVersion(result.body);
          if (version === null) result.error = 'invalid_response';
          else status.version = version;
        } else if (path === '/v1/models') {
          const models = decodeModels(result.body);
          if (models === null) result.error = 'invalid_response';
          else status.models = models;
        } else if (path === '/metrics') {
          try {
            const text = result.body.toString('utf8');
            status.metrics = parseInferenceMetrics(text, metricPrefix);
            status.raw_metrics = text;
            status.sampled_at = result.at;
          } catch {
            result.error = 'invalid_response';
          }
        }
      }
      status.endpoints[path] = result.error === '' ? { status: result.status } : { status: result.status, error: result.error };
    }
    return status;
  }
}

interface EndpointResult {
  status: number;
  body: Buffer;
  at: number;
  error: string;
}

async function fetchEndpoint(channel: Channel, url: string, headers: Headers, signal?: AbortSignal): Promise<EndpointResult> {
  const response = await openChannelHttpStream(channel, {
    method: 'GET',
    url,
    headers: Object.fromEntries(headers),
    signal,
    timeoutMs: 10_000,
    followRedirects: false,
  }).catch(() => null);
  if (response === null) return { status: 0, body: Buffer.alloc(0), at: 0, error: 'request_failed' };
  if (response.status !== 200) {
    response.stream.destroy();
    return { status: response.status, body: Buffer.alloc(0), at: 0, error: 'http_error' };
  }
  const chunks: Buffer[] = [];
  let size = 0;
  let readError: 'request_failed' | 'response_too_large' | null = null;
  await new Promise<void>((resolve) => {
    const onData = (chunk: Buffer): void => {
      size += chunk.length;
      if (size > MAX_RESPONSE_BYTES) {
        readError = 'response_too_large';
        response.stream.destroy();
        return;
      }
      chunks.push(chunk);
    };
    response.stream.on('data', onData);
    response.stream.once('end', resolve);
    response.stream.once('close', resolve);
    response.stream.once('error', () => {
      readError = 'request_failed';
      resolve();
    });
  });
  response.stream.destroy();
  if (readError !== null) return { status: response.status, body: Buffer.alloc(0), at: 0, error: readError };
  return { status: response.status, body: Buffer.concat(chunks), at: Date.now(), error: '' };
}

function headerOverrides(channel: Channel): unknown {
  if (channel.header_override === null || channel.header_override === '') return {};
  try {
    return unmarshal(channel.header_override);
  } catch {
    return {};
  }
}

function decodeVersion(body: Buffer): string | null {
  let parsed: unknown;
  try {
    parsed = unmarshal(body.toString('utf8'));
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const version = (parsed as Record<string, unknown>)['version'];
  return typeof version === 'string' && version !== '' ? version : null;
}

function decodeModels(body: Buffer): InferenceModel[] | null {
  let parsed: unknown;
  try {
    parsed = unmarshal(body.toString('utf8'));
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const data = (parsed as Record<string, unknown>)['data'];
  if (!Array.isArray(data)) return null;
  const models: InferenceModel[] = [];
  for (const item of data) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) return null;
    const record = item as Record<string, unknown>;
    let id = '';
    if (record['id'] !== undefined) {
      if (typeof record['id'] !== 'string') return null;
      id = record['id'];
    }
    let root = '';
    if (record['root'] !== undefined) {
      if (typeof record['root'] !== 'string') return null;
      root = record['root'];
    }
    let maxModelLen: number | null = null;
    if (record['max_model_len'] !== undefined && record['max_model_len'] !== null) {
      if (typeof record['max_model_len'] !== 'number' || !Number.isInteger(record['max_model_len'])) return null;
      maxModelLen = record['max_model_len'];
    }
    models.push({ id, root, max_model_len: maxModelLen });
  }
  return models;
}

/**
 * `controller/channel_inference.go parseInferenceMetrics` — a Prometheus text
 * exposition parser; keeps families whose name starts with `prefix` (or
 * `process_start_time_seconds`) and drops bucket/NaN/Inf/negative samples.
 */
export function parseInferenceMetrics(raw: string, prefix: string): InferenceMetric[] {
  const metrics: InferenceMetric[] = [];
  for (const sample of parsePrometheusText(raw)) {
    if (!sample.name.startsWith(prefix) && sample.name !== 'process_start_time_seconds') continue;
    if (sample.name.endsWith('_bucket') || Number.isNaN(sample.value) || !Number.isFinite(sample.value) || sample.value < 0) continue;
    metrics.push({ name: sample.name, labels: sample.labels, value: sample.value });
  }
  return metrics;
}

interface PrometheusSample {
  name: string;
  labels: Record<string, string>;
  value: number;
}

function parsePrometheusText(raw: string): PrometheusSample[] {
  const samples: PrometheusSample[] = [];
  for (const line of raw.split('\n')) {
    const content = line.replace(/\r$/, '');
    if (content === '') continue;
    if (content.startsWith('#')) {
      if (!/^# (HELP|TYPE) [a-zA-Z_:][a-zA-Z0-9_:]*( |$)/.test(content)) throw new Error('invalid comment');
      continue;
    }
    const { name, labels, rest } = parseSampleHead(content);
    const fields = rest.trim().split(/\s+/);
    if (fields.length === 0 || fields[0] === '') throw new Error('missing sample value');
    if (fields.length > 2) throw new Error('too many sample fields');
    samples.push({ name, labels, value: parsePrometheusFloat(fields[0]) });
  }
  return samples;
}

function parseSampleHead(line: string): { name: string; labels: Record<string, string>; rest: string } {
  const braceIndex = line.indexOf('{');
  if (braceIndex === -1) {
    const spaceIndex = line.search(/[\t ]/);
    if (spaceIndex === -1) throw new Error('missing sample value');
    const name = line.slice(0, spaceIndex);
    if (!isValidMetricName(name)) throw new Error('invalid metric name');
    return { name, labels: {}, rest: line.slice(spaceIndex) };
  }
  const name = line.slice(0, braceIndex);
  if (!isValidMetricName(name)) throw new Error('invalid metric name');
  const closeIndex = findClosingBrace(line, braceIndex);
  if (closeIndex === -1) throw new Error('unterminated label set');
  return { name, labels: parseLabels(line.slice(braceIndex + 1, closeIndex)), rest: line.slice(closeIndex + 1) };
}

function findClosingBrace(line: string, start: number): number {
  let inQuotes = false;
  let escaped = false;
  for (let i = start + 1; i < line.length; i += 1) {
    const ch = line[i];
    if (inQuotes) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inQuotes = false;
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === '}') {
      return i;
    }
  }
  return -1;
}

function parseLabels(raw: string): Record<string, string> {
  const labels: Record<string, string> = {};
  let i = 0;
  while (i < raw.length) {
    while (i < raw.length && /[\s,]/.test(raw[i])) i += 1;
    if (i >= raw.length) break;
    const eq = raw.indexOf('=', i);
    if (eq === -1) throw new Error('malformed label pair');
    const name = raw.slice(i, eq).trim();
    if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name)) throw new Error('invalid label name');
    let cursor = eq + 1;
    while (cursor < raw.length && /\s/.test(raw[cursor])) cursor += 1;
    if (raw[cursor] !== '"') throw new Error('label value must be quoted');
    cursor += 1;
    let value = '';
    let closed = false;
    while (cursor < raw.length) {
      const ch = raw[cursor];
      if (ch === '\\') {
        const next = raw[cursor + 1];
        if (next === 'n') value += '\n';
        else if (next === '\\' || next === '"') value += next;
        else throw new Error('invalid label escape');
        cursor += 2;
        continue;
      }
      if (ch === '"') {
        closed = true;
        cursor += 1;
        break;
      }
      value += ch;
      cursor += 1;
    }
    if (!closed) throw new Error('unterminated label value');
    labels[name] = value;
    i = cursor;
    if (raw[i] === ',') i += 1;
    else if (i < raw.length && !/\s/.test(raw[i])) throw new Error('expected comma between labels');
  }
  return labels;
}

function isValidMetricName(name: string): boolean {
  return /^[a-zA-Z_:][a-zA-Z0-9_:]*$/.test(name);
}

function parsePrometheusFloat(raw: string): number {
  if (raw === 'NaN') return Number.NaN;
  if (raw === '+Inf' || raw === 'Inf') return Number.POSITIVE_INFINITY;
  if (raw === '-Inf') return Number.NEGATIVE_INFINITY;
  if (/^[-+]?(0[xX][0-9a-fA-F]+|0[bB][01]+|0[oO][0-7]+)$/.test(raw)) throw new Error('invalid sample value');
  const value = Number(raw);
  if (Number.isNaN(value)) throw new Error('invalid sample value');
  return value;
}
