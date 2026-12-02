import { marshal, unmarshal } from '../common/json';
import { RelayError } from '../relay/errors';
import type {
  RequestPluginReplyResult,
  RequestPluginReplySession,
} from './request-plugin';

export type RelayReplyFormat = 'openai' | 'openai_responses' | 'claude' | 'gemini';

export interface WholeReplyResult {
  body: unknown;
  error?: RelayError;
}

interface TextLocation {
  index: number;
  path: Array<string | number>;
  text: string;
}

interface StreamLocation extends TextLocation {
  delta: boolean;
}

interface StreamOutputState {
  pending: number;
  held: boolean;
  released: string;
  synthetic?: Record<string, unknown>;
}

interface ParsedEvent {
  raw: string;
  delimiter: string;
  event: string;
  data: string;
  prefix: string;
}

const REPLY_CHECK_INTERVAL = 32;

export function supportsReplyFormat(format: string): format is RelayReplyFormat {
  return format === 'openai' || format === 'openai_responses' || format === 'claude' || format === 'gemini';
}

export function responseRejected(format: RelayReplyFormat, message: string, status = 400): RelayError {
  return new RelayError(status, {
    message: message === '' ? 'Response stopped by policy' : message,
    type: status >= 500 ? 'api_error' : format === 'claude' ? 'api_error' : 'invalid_request_error',
    param: '',
    code: 'response_rejected',
  });
}

export async function applyWholeReply(
  session: RequestPluginReplySession | null,
  format: RelayReplyFormat,
  payload: unknown,
  status: number,
  contentType: string,
  signal?: AbortSignal,
): Promise<WholeReplyResult> {
  if (session === null || status < 200 || status >= 300 || !isJsonContentType(contentType)) return { body: payload };
  const locations = wholeTextLocations(format, payload);
  if (locations.length === 0) return { body: payload };
  const result = await session.push(locations.map((location) => ({
    index: location.index,
    text: location.text,
    final: true,
  })), signal);
  await session.finish(signal);
  if (result.failure !== undefined) {
    return { body: payload, error: responseRejected(format, result.failure.message, result.failure.status) };
  }
  if (result.stopped !== undefined) return { body: payload, error: responseRejected(format, result.stopped.message) };
  const updates = new Map(result.outputs.map((output) => [output.index, output.text]));
  if ([...updates.values()].every((text) => text === '')) {
    const unchanged = locations.every((location) => updates.get(location.index) === location.text);
    if (unchanged) return { body: payload };
  }
  const body = cloneValue(payload);
  for (const location of wholeTextLocations(format, body)) {
    const text = updates.get(location.index);
    if (text !== undefined) setAtPath(body, location.path, text);
  }
  return { body };
}

export class RequestPluginReplyStream {
  private readonly decoder = new TextDecoder();
  private readonly encoder = new TextEncoder();
  private readonly outputs = new Map<number, StreamOutputState>();
  private readonly responseIndexes = new Map<string, number>();
  private buffer = '';
  private queue: string[] = [];
  private stopped = false;
  private finished = false;
  private rejectionError: RelayError | null = null;

  constructor(
    private readonly session: RequestPluginReplySession,
    private readonly format: RelayReplyFormat,
    private readonly write: (chunk: Uint8Array) => Promise<void>,
    private readonly abort: () => void,
    private readonly signal?: AbortSignal,
  ) {}

  get wasStopped(): boolean {
    return this.stopped;
  }

  get stopError(): RelayError | null {
    return this.rejectionError;
  }

  async push(chunk: Uint8Array): Promise<void> {
    if (this.stopped || this.finished) return;
    this.buffer += this.decoder.decode(chunk, { stream: true });
    while (true) {
      const boundary = /\r\n\r\n|\n\n|\r\r/.exec(this.buffer);
      if (boundary === null) break;
      const raw = this.buffer.slice(0, boundary.index + boundary[0].length);
      this.buffer = this.buffer.slice(boundary.index + boundary[0].length);
      await this.processEvent(parseEvent(raw));
      if (this.stopped) return;
    }
  }

  async finish(): Promise<void> {
    if (this.stopped || this.finished) return;
    this.finished = true;
    this.buffer += this.decoder.decode();
    const result = await this.session.finish(this.signal);
    if (result.failure !== undefined || result.stopped !== undefined) {
      const message = result.failure?.message ?? result.stopped?.message ?? 'A request plugin failed';
      await this.stop(message, result.failure?.status);
      return;
    }
    for (const output of result.outputs) {
      if (output.text === '') continue;
      const state = this.output(output.index);
      await this.write(this.encoder.encode(syntheticEvent(this.format, output.index, output.text, state.synthetic)));
      state.released += output.text;
      state.pending = 0;
      state.held = false;
    }
    await this.flushQueue();
    if (this.buffer !== '') {
      await this.write(this.encoder.encode(this.buffer));
      this.buffer = '';
    }
  }

  private async processEvent(event: ParsedEvent): Promise<void> {
    if (event.data === '' || event.data === '[DONE]') {
      await this.forward(event.raw);
      return;
    }
    let payload: unknown;
    try {
      payload = unmarshal(event.data);
    } catch {
      await this.forward(event.raw);
      return;
    }
    const extracted = streamTextLocations(this.format, payload, this.responseIndexes);
    if (extracted.locations.length === 0) {
      await this.forward(event.raw);
      return;
    }
    const batches = new Map<number, { text: string; locations: StreamLocation[] }>();
    for (const location of extracted.locations) {
      if (!location.delta) continue;
      const batch = batches.get(location.index) ?? { text: '', locations: [] };
      batch.text += location.text;
      batch.locations.push(location);
      batches.set(location.index, batch);
    }
    const due = [...batches].filter(([index, batch]) => {
      const state = this.output(index);
      return extracted.final.has(index) || state.pending === 0 || state.pending + batch.text.length >= REPLY_CHECK_INTERVAL;
    });
    let result: RequestPluginReplyResult = { outputs: [] };
    if (due.length > 0) {
      result = await this.session.push(due.map(([index, batch]) => ({
        index,
        text: batch.text,
        final: extracted.final.get(index) === true,
      })), this.signal);
      if (result.failure !== undefined || result.stopped !== undefined) {
        await this.stop(result.failure?.message ?? result.stopped?.message ?? 'A request plugin failed', result.failure?.status);
        return;
      }
    }
    const updates = new Map(result.outputs.map((output) => [output.index, output.text]));
    let modified = false;
    for (const [index, batch] of batches) {
      const state = this.output(index);
      if (!due.some(([dueIndex]) => dueIndex === index)) {
        state.pending += batch.text.length;
        continue;
      }
      const released = updates.get(index) ?? '';
      const direct = !state.held && released === batch.text && batch.locations.length === 1;
      if (direct) {
        setAtPath(payload, batch.locations[0].path, released);
        modified = true;
      } else {
        for (const location of batch.locations) {
          setAtPath(payload, location.path, '');
          modified = true;
        }
      }
      state.pending = 0;
      state.held = released.length < batch.text.length;
      state.released += released;
      if (!direct && released !== '') {
        await this.flushQueue();
        await this.write(this.encoder.encode(syntheticEvent(this.format, index, released, state.synthetic)));
      }
    }
    for (const location of extracted.locations) {
      if (location.delta) continue;
      const state = this.output(location.index);
      setAtPath(payload, location.path, state.released !== '' ? state.released : location.text);
      modified = true;
    }
    if (modified) {
      await this.flushQueue();
      await this.write(this.encoder.encode(serializeEvent(event, payload)));
    } else {
      await this.forward(event.raw);
    }
  }

  private async forward(raw: string): Promise<void> {
    if ([...this.outputs.values()].some((state) => state.held)) {
      this.queue.push(raw);
      return;
    }
    await this.write(this.encoder.encode(raw));
  }

  private async flushQueue(): Promise<void> {
    if (this.queue.length === 0) return;
    const queued = this.queue;
    this.queue = [];
    for (const raw of queued) await this.write(this.encoder.encode(raw));
  }

  private async stop(message: string, status = 400): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.queue = [];
    this.buffer = '';
    const error = responseRejected(this.format, message, status);
    this.rejectionError = error;
    const payload = this.format === 'claude'
      ? { type: 'error', error: { type: error.error.type, message: error.message } }
      : { error: { message: error.message, type: error.error.type, code: error.code } };
    const frame = this.format === 'claude'
      ? `event: error\ndata: ${marshal(payload)}\n\n`
      : `data: ${marshal(payload)}\n\ndata: [DONE]\n\n`;
    await this.write(this.encoder.encode(frame));
    this.abort();
  }

  private output(index: number): StreamOutputState {
    let state = this.outputs.get(index);
    if (state === undefined) {
      state = { pending: 0, held: false, released: '' };
      this.outputs.set(index, state);
      const responseIndex = [...this.responseIndexes.entries()].find(([, value]) => value === index);
      if (responseIndex !== undefined) {
        const [output, content] = responseIndex[0].split(':').map(Number);
        state.synthetic = { output_index: output, content_index: content };
      }
    }
    return state;
  }
}

function wholeTextLocations(format: RelayReplyFormat, payload: unknown): TextLocation[] {
  const locations: TextLocation[] = [];
  let index = 0;
  if (format === 'openai' && isRecord(payload) && Array.isArray(payload['choices'])) {
    for (let choice = 0; choice < payload['choices'].length; choice += 1) {
      const message = recordAt(payload['choices'][choice], 'message');
      if (typeof message?.['content'] === 'string') {
        locations.push({ index: choice, path: ['choices', choice, 'message', 'content'], text: message['content'] });
      }
    }
  } else if (format === 'openai_responses' && isRecord(payload) && Array.isArray(payload['output'])) {
    for (let output = 0; output < payload['output'].length; output += 1) {
      const content = recordAt(payload['output'][output], 'content');
      if (!Array.isArray(content)) continue;
      for (let part = 0; part < content.length; part += 1) {
        if (typeof content[part]?.['text'] === 'string') {
          locations.push({ index, path: ['output', output, 'content', part, 'text'], text: content[part]['text'] });
          index += 1;
        }
      }
    }
  } else if (format === 'claude' && isRecord(payload) && Array.isArray(payload['content'])) {
    for (let part = 0; part < payload['content'].length; part += 1) {
      if (typeof payload['content'][part]?.['text'] === 'string') {
        locations.push({ index: part, path: ['content', part, 'text'], text: payload['content'][part]['text'] });
      }
    }
  } else if (format === 'gemini' && isRecord(payload) && Array.isArray(payload['candidates'])) {
    for (let candidate = 0; candidate < payload['candidates'].length; candidate += 1) {
      const parts = recordAt(recordAt(payload['candidates'][candidate], 'content'), 'parts');
      if (!Array.isArray(parts)) continue;
      for (let part = 0; part < parts.length; part += 1) {
        if (parts[part]?.['thought'] !== true && typeof parts[part]?.['text'] === 'string') {
          locations.push({ index, path: ['candidates', candidate, 'content', 'parts', part, 'text'], text: parts[part]['text'] });
          index += 1;
        }
      }
    }
  }
  return locations;
}

function streamTextLocations(
  format: RelayReplyFormat,
  payload: unknown,
  responseIndexes: Map<string, number>,
): { locations: StreamLocation[]; final: Map<number, boolean> } {
  const locations: StreamLocation[] = [];
  const final = new Map<number, boolean>();
  if (!isRecord(payload)) return { locations, final };
  if (format === 'openai' && Array.isArray(payload['choices'])) {
    for (let choice = 0; choice < payload['choices'].length; choice += 1) {
      const item = payload['choices'][choice];
      if (!isRecord(item)) continue;
      const index = integer(item['index']) ?? choice;
      const delta = recordAt(item, 'delta');
      if (typeof delta?.['content'] === 'string') {
        locations.push({ index, path: ['choices', choice, 'delta', 'content'], text: delta['content'], delta: true });
      }
      if (item['finish_reason'] !== null && item['finish_reason'] !== undefined) final.set(index, true);
    }
  } else if (format === 'openai_responses') {
    const type = payload['type'];
    if (type === 'response.output_text.delta' && typeof payload['delta'] === 'string') {
      const index = responseIndex(integer(payload['output_index']) ?? 0, integer(payload['content_index']) ?? 0, responseIndexes);
      locations.push({ index, path: ['delta'], text: payload['delta'], delta: true });
    } else if (type === 'response.content_part.added') {
      const part = recordAt(payload, 'part');
      const index = responseIndex(integer(payload['output_index']) ?? 0, integer(payload['content_index']) ?? 0, responseIndexes);
      if (typeof part?.['text'] === 'string') locations.push({ index, path: ['part', 'text'], text: part['text'], delta: true });
    } else if (type === 'response.output_text.done') {
      const index = responseIndex(integer(payload['output_index']) ?? 0, integer(payload['content_index']) ?? 0, responseIndexes);
      if (typeof payload['text'] === 'string') locations.push({ index, path: ['text'], text: payload['text'], delta: false });
      final.set(index, true);
    } else if (type === 'response.completed' || type === 'response.incomplete') {
      const response = recordAt(payload, 'response');
      const output = response?.['output'];
      if (Array.isArray(output)) {
        for (let item = 0; item < output.length; item += 1) {
          const content = recordAt(output[item], 'content');
          if (!Array.isArray(content)) continue;
          for (let part = 0; part < content.length; part += 1) {
            if (typeof content[part]?.['text'] !== 'string') continue;
            const index = responseIndex(item, part, responseIndexes);
            locations.push({ index, path: ['response', 'output', item, 'content', part, 'text'], text: content[part]['text'], delta: false });
            final.set(index, true);
          }
        }
      }
    }
  } else if (format === 'claude') {
    const type = payload['type'];
    if (type === 'content_block_start') {
      const content = recordAt(payload, 'content_block');
      const index = integer(payload['index']) ?? 0;
      if (typeof content?.['text'] === 'string') locations.push({ index, path: ['content_block', 'text'], text: content['text'], delta: true });
    } else if (type === 'content_block_delta') {
      const delta = recordAt(payload, 'delta');
      const index = integer(payload['index']) ?? 0;
      if (typeof delta?.['text'] === 'string') locations.push({ index, path: ['delta', 'text'], text: delta['text'], delta: true });
    } else if (type === 'content_block_stop') {
      final.set(integer(payload['index']) ?? 0, true);
    } else if (type === 'message_stop') {
      for (const index of responseIndexes.values()) final.set(index, true);
    }
  } else if (format === 'gemini' && Array.isArray(payload['candidates'])) {
    for (let candidate = 0; candidate < payload['candidates'].length; candidate += 1) {
      const item = payload['candidates'][candidate];
      if (!isRecord(item)) continue;
      const index = integer(item['index']) ?? candidate;
      const parts = recordAt(recordAt(item, 'content'), 'parts');
      if (Array.isArray(parts)) {
        for (let part = 0; part < parts.length; part += 1) {
          if (parts[part]?.['thought'] !== true && typeof parts[part]?.['text'] === 'string') {
            locations.push({ index, path: ['candidates', candidate, 'content', 'parts', part, 'text'], text: parts[part]['text'], delta: true });
          }
        }
      }
      if (item['finishReason'] !== null && item['finishReason'] !== undefined) final.set(index, true);
    }
  }
  return { locations, final };
}

function responseIndex(output: number, content: number, indexes: Map<string, number>): number {
  const key = `${output}:${content}`;
  const existing = indexes.get(key);
  if (existing !== undefined) return existing;
  const index = indexes.size;
  indexes.set(key, index);
  return index;
}

function syntheticEvent(format: RelayReplyFormat, index: number, text: string, meta?: Record<string, unknown>): string {
  let payload: Record<string, unknown>;
  if (format === 'openai') payload = { choices: [{ index, delta: { content: text }, finish_reason: null }] };
  else if (format === 'openai_responses') payload = { type: 'response.output_text.delta', ...meta, delta: text };
  else if (format === 'claude') payload = { type: 'content_block_delta', index, delta: { type: 'text_delta', text } };
  else payload = { candidates: [{ index, content: { parts: [{ text }] } }] };
  return `data: ${marshal(payload)}\n\n`;
}

function parseEvent(raw: string): ParsedEvent {
  const delimiterMatch = /\r\n\r\n|\n\n|\r\r$/.exec(raw);
  const delimiter = delimiterMatch?.[0] ?? '';
  const body = delimiter === '' ? raw : raw.slice(0, -delimiter.length);
  const lines = body.split(/\r\n|\n|\r/);
  const data: string[] = [];
  let event = '';
  let prefix = '';
  for (const line of lines) {
    if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
    else if (line.startsWith('event:')) event = line.slice(6).trim();
    else prefix += `${line}\n`;
  }
  return { raw, delimiter, event, data: data.join('\n'), prefix };
}

function serializeEvent(event: ParsedEvent, payload: unknown): string {
  return `${event.prefix}${event.event === '' ? '' : `event: ${event.event}\n`}data: ${marshal(payload)}${event.delimiter || '\n\n'}`;
}

function isJsonContentType(contentType: string): boolean {
  const mime = contentType.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  return mime === 'application/json' || mime.endsWith('+json');
}

function recordAt(value: unknown, key: string): Record<string, unknown> | undefined {
  return isRecord(value) && isRecord(value[key]) ? value[key] : undefined;
}

function integer(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function setAtPath(value: unknown, path: Array<string | number>, replacement: string): void {
  let current = value;
  for (let index = 0; index < path.length - 1; index += 1) {
    const key = path[index];
    if (isRecord(current) && (typeof key === 'string' || typeof key === 'number')) current = current[key];
    else if (Array.isArray(current) && typeof key === 'number') current = current[key];
    else return;
  }
  const key = path[path.length - 1];
  if (isRecord(current) && (typeof key === 'string' || typeof key === 'number')) current[key] = replacement;
  else if (Array.isArray(current) && typeof key === 'number') current[key] = replacement;
}

function cloneValue(value: unknown): unknown {
  return unmarshal(marshal(value));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
