import { Injectable } from '@nestjs/common';
import type { Request, Response } from 'express';

import { marshal, unmarshal } from '../common/json';
import { quotaPerUnit } from '../common/constants';
import { RelayError } from '../relay/errors';
import type { Settlement } from './billing-session';
import type { RelayAccess } from './relay-access';
import {
  RequestPluginService,
  type RequestPluginAttempt,
  type RequestPluginPlan,
  type RequestPluginReportRecord,
  type RequestPluginReplySession,
} from './request-plugin';
import {
  RequestPluginReplyStream,
  applyWholeReply,
  supportsReplyFormat,
  type RelayReplyFormat,
  type WholeReplyResult,
} from './request-plugin-reply';
import { TaskReportService } from './task-report';
import { parseTaskMultipart, type TaskMultipartForm } from './task-request-body';

const MAX_CAPTURE_BYTES = 1024 * 1024;

export interface RequestPluginTransportState {
  plan: RequestPluginPlan;
  headers: Record<string, string>;
}

export interface RelayRequestPluginLifecycle {
  readonly plan: RequestPluginPlan;
  readonly requestBody: unknown;
  setModel(model: string): void;
  setAttempt(attempt: RequestPluginAttempt): void;
  runRequest(body: unknown, reasoningEffort: string, signal?: AbortSignal): Promise<string | undefined>;
  openReply(format: string, stream: boolean): RequestPluginReplySession | null;
  applyWholeReply(
    session: RequestPluginReplySession | null,
    format: string,
    payload: unknown,
    status: number,
    contentType: string,
    signal?: AbortSignal,
  ): Promise<WholeReplyResult>;
  replyStream(
    session: RequestPluginReplySession,
    format: string,
    write: (chunk: Uint8Array) => Promise<void>,
    abort: () => void,
    signal?: AbortSignal,
  ): RequestPluginReplyStream | null;
  transportState(): RequestPluginTransportState;
  setSettlement(settlement: Settlement): void;
  setFirstResponseAt(timestamp: number): void;
  fail(error: unknown): void;
}

@Injectable()
export class RequestPluginRelayService {
  constructor(
    private readonly plugins: RequestPluginService,
    private readonly reports: TaskReportService,
  ) {}

  async begin(
    req: Request,
    res: Response,
    access: RelayAccess,
    requestId: string,
    format: string,
    startedAt: number,
  ): Promise<RelayRequestPluginLifecycle> {
    const rawBody = (req as Request & { rawBody?: Buffer }).rawBody;
    const contentType = typeof req.headers['content-type'] === 'string' ? req.headers['content-type'] : '';
    const multipart = contentType.split(';', 1)[0]?.trim().toLowerCase() === 'multipart/form-data'
      ? parseTaskMultipart(Buffer.isBuffer(rawBody) ? rawBody : Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0), contentType)
      : undefined;
    const initialBody = multipart?.fields ?? req.body;
    const plan = await this.plugins.createPlan({
      requestId,
      format,
      path: req.path,
      model: requestModel(initialBody),
      user: { id: access.user.id, username: access.user.username },
      token: { id: access.token.id, name: access.token.name },
      startedAt,
    });
    const lifecycle = new RelayRequestPluginLifecycleImpl(
      plan,
      res,
      access,
      requestId,
      format,
      startedAt,
      initialBody,
      multipart,
      req.headers,
      this.reports,
    );
    try {
      if (multipart !== undefined) {
        const ingress = await plan.runIngress({
          body: initialBody,
          headers: lifecycle.requestHeaders,
          form: true,
          multipart,
        });
        lifecycle.setRequestBody(ingress.body, ingress.multipart);
        const rewritten = ingress.multipart?.raw ?? multipart.raw;
        req.body = rewritten;
        (req as Request & { rawBody?: Buffer }).rawBody = rewritten;
      } else if (isRecord(initialBody)) {
        const ingress = await plan.runIngress({
          body: initialBody,
          headers: lifecycle.requestHeaders,
          json: true,
        });
        lifecycle.setRequestBody(ingress.body);
        req.body = ingress.body;
        const rewritten = Buffer.from(marshal(ingress.body));
        if (rawBody === undefined || marshal(initialBody) !== rewritten.toString('utf8')) {
          (req as Request & { rawBody?: Buffer }).rawBody = rewritten;
        }
      }
    } catch (error) {
      lifecycle.fail(error);
      throw error;
    }
    return lifecycle;
  }
}

class RelayRequestPluginLifecycleImpl implements RelayRequestPluginLifecycle {
  readonly requestHeaders: Record<string, string>;
  requestBody: unknown;
  private requestMultipart: TaskMultipartForm | undefined;
  private settlement: Settlement | undefined;
  private firstResponseAt: number | undefined;
  private error: unknown;
  private finalized = false;
  private readonly chunks: Buffer[] = [];
  private capturedBytes = 0;
  private retainedBytes = 0;
  private readonly originalWrite: Response['write'];
  private readonly originalEnd: Response['end'];
  private readonly onFinish = (): void => { this.finalize(); };
  private readonly onClose = (): void => { this.finalize(); };

  constructor(
    readonly plan: RequestPluginPlan,
    private readonly res: Response,
    private readonly access: RelayAccess,
    private readonly requestId: string,
    private readonly format: string,
    private readonly startedAt: number,
    requestBody: unknown,
    requestMultipart: TaskMultipartForm | undefined,
    headers: Request['headers'],
    private readonly reports: TaskReportService,
  ) {
    this.requestBody = requestBody;
    this.requestMultipart = requestMultipart;
    this.requestHeaders = {};
    for (const [name, value] of Object.entries(headers)) {
      if (typeof value === 'string') this.requestHeaders[name.toLowerCase()] = value;
    }
    this.originalWrite = res.write.bind(res);
    this.originalEnd = res.end.bind(res);
    res.write = ((chunk: unknown, encodingOrCallback?: unknown, callback?: unknown): boolean => {
      this.capture(chunk, encodingOrCallback);
      if (typeof encodingOrCallback === 'function') return this.originalWrite(chunk as never, encodingOrCallback as never);
      if (encodingOrCallback !== undefined) return this.originalWrite(chunk as never, encodingOrCallback as never, callback as never);
      return this.originalWrite(chunk as never);
    }) as Response['write'];
    res.end = ((chunk?: unknown, encodingOrCallback?: unknown, callback?: unknown): Response => {
      if (chunk !== undefined && chunk !== null) this.capture(chunk, encodingOrCallback);
      let result: Response;
      if (typeof encodingOrCallback === 'function') result = this.originalEnd(chunk as never, encodingOrCallback as never);
      else if (encodingOrCallback !== undefined) result = this.originalEnd(chunk as never, encodingOrCallback as never, callback as never);
      else result = this.originalEnd(chunk as never);
      queueMicrotask(() => this.finalize());
      return result;
    }) as Response['end'];
    res.once('finish', this.onFinish);
    res.once('close', this.onClose);
  }

  setRequestBody(body: unknown, multipart?: TaskMultipartForm): void {
    this.requestBody = body;
    if (multipart !== undefined) this.requestMultipart = multipart;
  }

  setModel(model: string): void {
    this.plan.setModel(model);
  }

  setAttempt(attempt: RequestPluginAttempt): void {
    this.plan.setAttempt(attempt);
  }

  async runRequest(body: unknown, reasoningEffort: string, signal?: AbortSignal): Promise<string | undefined> {
    const result = await this.plan.runRequest({
      body,
      headers: {},
      json: true,
      reasoningEffort,
    }, signal);
    return this.plan.hasReasoningEffect() ? result.reasoningEffort : undefined;
  }

  openReply(format: string, stream: boolean): RequestPluginReplySession | null {
    if (!supportsReplyFormat(format) || !this.plan.hasReplyHook()) return null;
    return this.plan.openReply(stream);
  }

  applyWholeReply(
    session: RequestPluginReplySession | null,
    format: string,
    payload: unknown,
    status: number,
    contentType: string,
    signal?: AbortSignal,
  ): Promise<WholeReplyResult> {
    if (!supportsReplyFormat(format)) return Promise.resolve({ body: payload });
    return applyWholeReply(session, format, payload, status, contentType, signal);
  }

  replyStream(
    session: RequestPluginReplySession,
    format: string,
    write: (chunk: Uint8Array) => Promise<void>,
    abort: () => void,
    signal?: AbortSignal,
  ): RequestPluginReplyStream | null {
    if (!supportsReplyFormat(format)) return null;
    return new RequestPluginReplyStream(session, format as RelayReplyFormat, write, abort, signal);
  }

  transportState(): RequestPluginTransportState {
    return { plan: this.plan, headers: {} };
  }

  setSettlement(settlement: Settlement): void {
    this.settlement = settlement;
  }

  setFirstResponseAt(timestamp: number): void {
    this.firstResponseAt ??= timestamp;
  }

  fail(error: unknown): void {
    this.error = error;
  }

  private capture(chunk: unknown, encodingOrCallback?: unknown): void {
    let bytes: Buffer;
    if (Buffer.isBuffer(chunk)) bytes = chunk;
    else if (typeof chunk === 'string') bytes = Buffer.from(chunk, typeof encodingOrCallback === 'string' ? encodingOrCallback as BufferEncoding : undefined);
    else if (chunk instanceof Uint8Array) bytes = Buffer.from(chunk);
    else return;
    this.capturedBytes += bytes.length;
    const remaining = MAX_CAPTURE_BYTES - this.retainedBytes;
    if (remaining > 0) {
      this.chunks.push(bytes.subarray(0, remaining));
      this.retainedBytes += Math.min(bytes.length, remaining);
    }
  }

  private finalize(): void {
    if (this.finalized || !this.res.writableEnded && !this.res.destroyed) return;
    this.finalized = true;
    this.res.write = this.originalWrite;
    this.res.end = this.originalEnd;
    this.res.removeListener('finish', this.onFinish);
    this.res.removeListener('close', this.onClose);
    if (!this.plan.hasReportHook()) return;
    const stored = this.plan.captureTaskReport({
      body: this.requestBody,
      headers: this.requestHeaders,
      json: this.requestMultipart === undefined,
      ...(this.requestMultipart === undefined ? {} : { multipart: this.requestMultipart }),
    });
    if (stored === null) return;
    const quota = this.settlement?.quota ?? 0;
    const record: RequestPluginReportRecord = {
      requestId: this.requestId,
      user: { id: this.access.user.id, username: this.access.user.username },
      token: { id: this.access.token.id, name: this.access.token.name },
      startedAt: this.startedAt,
      durationMs: Math.max(0, Date.now() - this.startedAt),
      ...(this.firstResponseAt === undefined ? {} : { firstResponseMs: Math.max(0, this.firstResponseAt - this.startedAt) }),
      request: { body: stored.request ?? null, ...(stored.media?.length ? { media: stored.media } : {}) },
      response: this.responseSnapshot(),
      ...(this.settlement === undefined ? {} : { usage: reportUsage(this.settlement) }),
      cost: { quota, usd: quota / quotaPerUnit.value },
      ...(this.error === undefined ? {} : { error: reportError(this.error) }),
      // captureTaskReport fills `record` with capPublicRecord output; the field is
      // typed loosely because the same shape is persisted as task JSON.
      requestPlugins: stored.record as RequestPluginReportRecord['requestPlugins'],
    };
    try {
      this.reports.reportSubmission(this.plan, record);
    } catch {}
  }

  private responseSnapshot(): Record<string, unknown> {
    const body = Buffer.concat(this.chunks, this.retainedBytes);
    const truncated = this.capturedBytes > body.length;
    const contentType = String(this.res.getHeader('content-type') ?? '');
    const stream = contentType.split(';', 1)[0]?.trim().toLowerCase() === 'text/event-stream';
    const snapshot: Record<string, unknown> = {
      status: this.res.statusCode,
      contentType,
      stream,
      bytes: this.capturedBytes,
      truncated,
    };
    if (truncated) return snapshot;
    if (stream) {
      const events = capturedEvents(body.toString('utf8'));
      if (events.length > 0) snapshot['events'] = events;
    } else if (body.length > 0 && isJsonContentType(contentType)) {
      try {
        snapshot['body'] = unmarshal(body.toString('utf8'));
      } catch {}
    } else if (body.length > 0 && isTextContentType(contentType)) {
      snapshot['body'] = body.toString('utf8');
    }
    return snapshot;
  }
}

export async function runRequestPluginOutbound(
  state: RequestPluginTransportState,
  headers: Headers,
  body: Record<string, unknown>,
  format: string,
  signal: AbortSignal,
  rawBody?: string,
): Promise<Record<string, unknown>> {
  state.plan.setUpstreamFormat(format);
  const passthrough = rawBody !== undefined;
  const result = await state.plan.runOutbound({
    body: passthrough ? rawBody : body,
    headers: state.headers,
    json: !passthrough,
  }, signal);
  syncPluginHeaders(headers, state.headers, result.headers);
  state.headers = result.headers;
  return passthrough ? body : isRecord(result.body) ? result.body : body;
}

export async function runRequestPluginEgress(
  state: RequestPluginTransportState,
  headers: Headers,
  body: Record<string, unknown>,
  signal: AbortSignal,
  rawBody?: string,
): Promise<void> {
  const json = rawBody === undefined || isJsonText(rawBody);
  const result = await state.plan.runEgress({
    body: rawBody ?? body,
    headers: state.headers,
    json,
  }, signal);
  syncPluginHeaders(headers, state.headers, result.headers);
  state.headers = result.headers;
}

function isJsonText(value: string): boolean {
  try {
    unmarshal(value);
    return true;
  } catch {
    return false;
  }
}

function syncPluginHeaders(headers: Headers, previous: Record<string, string>, next: Record<string, string>): void {
  for (const name of Object.keys(previous)) {
    if (!Object.hasOwn(next, name)) headers.delete(name);
  }
  for (const [name, value] of Object.entries(next)) headers.set(name, value);
}

function requestModel(body: unknown): string {
  return isRecord(body) && typeof body['model'] === 'string' ? body['model'] : '';
}

function reportUsage(settlement: Settlement): Record<string, number> {
  const usage = settlement.billingUsage ?? null;
  const result: Record<string, number> = {
    promptTokens: settlement.promptTokens,
    completionTokens: settlement.completionTokens,
  };
  if (usage === null) return result;
  const values = {
    cacheTokens: usage.promptTokensDetails.cachedTokens,
    cacheWriteTokens: usage.promptTokensDetails.cacheWriteTokens,
    cacheCreationTokens: usage.promptTokensDetails.cachedCreationTokens,
    cacheCreationTokens5m: usage.claudeCacheCreation5mTokens,
    cacheCreationTokens1h: usage.claudeCacheCreation1hTokens,
    inputTokensTotal: usage.inputTokens,
    textInput: usage.promptTokensDetails.textTokens,
    textOutput: usage.completionTokenDetails.textTokens,
    audioInput: usage.promptTokensDetails.audioTokens,
    audioOutput: usage.completionTokenDetails.audioTokens,
    imageOutput: usage.completionTokenDetails.imageTokens,
    imageCacheTokens: usage.promptTokensDetails.imageTokens,
  };
  for (const [key, value] of Object.entries(values)) if (value !== 0) result[key] = value;
  if (settlement.imageCount !== null) result['imageCount'] = settlement.imageCount;
  return result;
}

function reportError(error: unknown): Record<string, unknown> {
  if (error instanceof RelayError) {
    return { status: error.status, code: error.code, type: error.error.type, message: error.message };
  }
  return { status: 500, code: 'internal_error', type: 'new_api_error', message: 'Internal server error' };
}

function capturedEvents(text: string): Array<Record<string, unknown>> {
  const events: Array<Record<string, unknown>> = [];
  const boundary = /\r\n\r\n|\n\n|\r\r/g;
  let match = boundary.exec(text);
  while (match !== null) {
    const block = text.slice(0, match.index);
    text = text.slice(match.index + match[0].length);
    boundary.lastIndex = 0;
    const data: string[] = [];
    let event = '';
    for (const line of block.split(/\r\n|\n|\r/)) {
      if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
      else if (line.startsWith('event:')) event = line.slice(6).trim();
    }
    const value = data.join('\n');
    if (value !== '' && value !== '[DONE]') {
      let parsed: unknown = value;
      try {
        parsed = unmarshal(value);
      } catch {}
      events.push({ ...(event === '' ? {} : { event }), data: parsed });
    }
    match = boundary.exec(text);
  }
  return events;
}

function isJsonContentType(contentType: string): boolean {
  const mime = contentType.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  return mime === 'application/json' || mime.endsWith('+json');
}

function isTextContentType(contentType: string): boolean {
  const mime = contentType.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  return mime.startsWith('text/') || mime === 'application/xml' || mime.endsWith('+xml');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
