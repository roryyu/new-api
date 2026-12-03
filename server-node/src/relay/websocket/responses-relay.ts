/**
 * The Responses API over WebSocket — `ResponsesWebSocketHelper` and its
 * session, with the URL/header rules for `RelayModeResponses`.
 *
 * One client WebSocket carries many generations. A `response.create` reserves
 * the single in-flight slot (a second create while one runs is answered with
 * an HTTP-409 error event and keeps the connection open), dials the upstream
 * once, and then the session is locked to that channel and model: later
 * creates reuse the locked upstream socket without re-selection. Upstream
 * events are filtered by `stream_id`, usage accumulates per response, and
 * every settled response writes its own consume log — the engine owns one
 * billing session per create, because the shared `BillingSession` settles
 * exactly once.
 */

import { createHash } from 'node:crypto';

import {
  CHANNEL_STATUS_ENABLED,
  CHANNEL_TYPE_ALI,
  CHANNEL_TYPE_AZURE,
  CHANNEL_TYPE_OPENAI,
  CHANNEL_TYPE_OPENROUTER,
  CHANNEL_TYPE_XAI,
  MAX_TOKENS_LIMIT,
  isAdvancedCustomChannel,
} from '../../common/constants';
import { loadEnv } from '../../config/env';
import { marshal, unmarshal } from '../../common/json';
import { logError, type LogContext } from '../../logger/logger';
import { count } from '../../tokenkit/tokenizer';
import {
  parseChannelOtherSettings,
  parseChannelSettings,
  type AdvancedCustomRoute,
} from '../../relaykit/dto/channel-settings';
import { OpenAIResponsesRequest } from '../../relaykit/dto/openai-request';
import { emptyUsage } from '../../relaykit/dto/billing-usage';
import type { Usage } from '../../relaykit/dto/openai-response';
import type { Channel } from '../../../generated/sqlite';
import { channelKeys, multiKeyInfo } from '../../model/channel-key';
import {
  channelModelName,
  ChannelSelectionError,
  type ChannelSelection,
  type RelayChannelRouter,
} from '../../model/channel-select';
import { applyHeaderOverrides } from '../../relay/upstream/header-overrides';
import { removeDisabledFields } from '../../relay/upstream/disabled-fields';
import { applyRelayParamOverride, validateOutboundBillingFields } from '../../relay/param-override-runtime';
import { modelNotFound, RelayError, invalidRequest, upstreamError } from '../../relay/errors';
import { estimateResponsesPromptTokens } from '../../service/responses-request';
import { openChannelSocket } from '../../service/channel-http';
import { parseOpenAIUsage } from '../../service/billing-usage';
import { BillingService, type BillingSession, type PreparedBilling, type Settlement } from '../../service/billing-session';
import type { DatabaseService } from '../../db/database';
import type { ChannelHealthService } from '../../service/channel-health';
import type { ConsumeLogEntry } from '../../service/consume-log';
import type { ModelRequestRateLimitService } from '../../service/model-rate-limit';
import type { RelayAccess } from '../../service/relay-access';
import { toWebSocketUrl } from './realtime-relay';
import { WebSocketConnection, WS_CLOSE_NORMAL, handshake, isNormalClose, type WsMessage } from './rfc6455';

/** Gorilla close codes the shared RFC 6455 module does not export. */
const WS_CLOSE_POLICY_VIOLATION = 1008;
const WS_CLOSE_INTERNAL_SERVER_ERROR = 1011;

const RESPONSE_CREATE_EVENT = 'response.create';
/** `responsesWSWriteTimeout` bounds every single upstream data write. */
const UPSTREAM_WRITE_TIMEOUT_MS = 30_000;
const MAX_IMAGE_COUNT = 128;
const MAX_RESPONSES_PROMPT_TOKENS_ESTIMATE = 2_147_483_647;

const RESPONSES_TERMINAL_EVENTS = new Set([
  'response.completed',
  'response.done',
  'response.failed',
  'response.incomplete',
  'response.cancelled',
  'response.canceled',
]);
const RESPONSES_TEXT_DELTAS = new Set([
  'response.output_text.delta',
  'response.function_call_arguments.delta',
  'response.reasoning_summary_text.delta',
  'response.reasoning_text.delta',
  'response.refusal.delta',
]);

interface ResponsesWsEnvelope {
  type: string;
  eventId: string;
  streamId: string;
}

interface NormalizedCreate {
  /** The HTTP-shaped request body with the WebSocket members removed. */
  request: Record<string, unknown>;
  generate: unknown;
  streamId: string;
  eventId: string;
  model: string;
}

interface ResponsesWsErrorEvent {
  status: number;
  eventId: string;
  streamId: string;
  responseId: string;
  error: Record<string, unknown> | null;
}

/**
 * The host capabilities a responses WebSocket session needs from the
 * controller: the same services the HTTP relay path uses.
 */
export interface ResponsesRelayOptions {
  ctx: LogContext;
  client: WebSocketConnection;
  access: RelayAccess;
  requestId: string;
  /** The client request path, as the original implementation relay sees it (`/v1/responses`). */
  requestPath: string;
  clientHeaders: Record<string, string>;
  azureDefaultApiVersion: string;
  router: RelayChannelRouter;
  billing: BillingService;
  database: DatabaseService;
  rateLimit: ModelRequestRateLimitService;
  channelHealth: ChannelHealthService;
  /** `selectResponsesWSChannel` — selection narrowed to Responses WebSocket channels. */
  selectChannel(model: string): Promise<ChannelSelection>;
  /** `service.DecideRelayRetry` as the controller computes it for this connection. */
  retryChannel(error: unknown): boolean;
  /** `service.RecordChannelAffinity` once upstream accepts the request. */
  recordChannelSuccess(channelId: number): Promise<void>;
  /** `service.ProcessChannelError` after a failed dial. */
  processChannelFailure(channel: Channel, error: unknown, usingKey: string): Promise<void>;
  /** `checkResponsesWSModelAccess` — the token model limit, also on the locked path. */
  authorizeModel(model: string): void;
  /** `wsmanager.Register(channelId, KindResponses, close)`. */
  registerChannelClose(channelId: number, close: (reason: string) => void): () => void;
  writeConsumeLog(settlement: Settlement, entry: Omit<ConsumeLogEntry, 'settlement'>): Promise<void>;
  /** Aborted when the session shuts down; unblocks a dial in progress. */
  signal: AbortSignal;
}

type CallEvent =
  | { kind: 'upstream'; message: WsMessage | null }
  | { kind: 'control'; body: string };

interface CallState {
  events: CallEvent[];
  waiter: (() => void) | null;
  done: boolean;
  /** The event that ends the response for the client, written by the finalizer. */
  terminal: WsMessage | null;
  closeCode: number;
  closeReason: string;
}

function newCallState(): CallState {
  return { events: [], waiter: null, done: false, terminal: null, closeCode: 0, closeReason: '' };
}

/**
 * `parseResponsesWSEnvelope` (lines 934-963): the envelope owns the stream
 * identity; for the legacy wrapped input the top-level `stream_id` wins over
 * `response.stream_id`.
 */
function parseResponsesWsEnvelope(text: string): ResponsesWsEnvelope {
  let value: unknown;
  try {
    value = unmarshal(text);
  } catch (error) {
    throw new Error(`invalid websocket event json: ${errorMessage(error)}`);
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('invalid websocket event json: event is not an object');
  }
  const envelope = value as Record<string, unknown>;
  let streamRaw = 'stream_id' in envelope ? envelope.stream_id : undefined;
  if (streamRaw === undefined) {
    const response = envelope.response;
    if (isRecord(response) && 'stream_id' in response) streamRaw = response.stream_id;
  }
  let streamId = '';
  if (streamRaw !== undefined) {
    // The original implementation re-unmarshals the raw member into a string: anything but a JSON
    // string, including an explicit null, is rejected.
    if (typeof streamRaw !== 'string' || streamRaw.length < 1 || streamRaw.length > 256) {
      throw new Error('stream_id must contain 1-256 ASCII letters, digits, underscores, hyphens, or periods');
    }
    for (const char of streamRaw) {
      if (!(char >= 'a' && char <= 'z' || char >= 'A' && char <= 'Z' || char >= '0' && char <= '9' ||
        char === '_' || char === '-' || char === '.')) {
        throw new Error('stream_id must contain only ASCII letters, digits, underscores, hyphens, or periods');
      }
    }
    streamId = streamRaw;
  }
  const type = typeof envelope.type === 'string' ? envelope.type.trim() : '';
  if (type === '') throw new Error('websocket event type is required');
  return {
    type,
    eventId: typeof envelope.event_id === 'string' ? envelope.event_id : '',
    streamId,
  };
}

function exceedsMaxTokensLimit(value: unknown): boolean {
  return typeof value === 'number' && value > MAX_TOKENS_LIMIT;
}

/**
 * `normalizeResponsesWSCreateEvent` (lines 969-1011): the body is the message
 * with the WebSocket members removed, and is decoded once as the typed
 * request; the envelope is not parsed again.
 */
function normalizeResponsesWsCreateEvent(text: string, envelope: ResponsesWsEnvelope): NormalizedCreate {
  let parsed: unknown;
  try {
    parsed = unmarshal(text);
  } catch (error) {
    throw new Error(`invalid websocket event json: ${errorMessage(error)}`);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('response.create request must be a JSON object');
  }
  const outer = parsed as Record<string, unknown>;
  const wrapped = outer.response !== undefined;
  // Edit the wrapped request on its own so outer fields cannot enter the HTTP body.
  let request: Record<string, unknown>;
  let generate: unknown = envelope.type === RESPONSE_CREATE_EVENT && outer.generate !== undefined
    ? outer.generate
    : null;
  if (wrapped) {
    const source = outer.response;
    if (!isRecord(source)) throw new Error('response.create request must be a JSON object');
    request = { ...source };
    if (generate === null && isRecord(request.generate)) generate = request.generate;
  } else {
    request = { ...outer };
    for (const key of ['type', 'event_id', 'background', 'stream', 'stream_options']) delete request[key];
  }
  for (const key of ['generate', 'stream_id']) delete request[key];
  const typed = Object.assign(new OpenAIResponsesRequest(), request) as OpenAIResponsesRequest;
  if (exceedsMaxTokensLimit(typed.max_output_tokens)) throw new Error('max_output_tokens is invalid');
  typed.stream = undefined;
  typed.stream_options = undefined;
  const model = typeof request.model === 'string' ? request.model : typed.model;
  return { request, generate, streamId: envelope.streamId, eventId: envelope.eventId, model };
}

/**
 * `buildResponsesWSCreateEvent` (lines 1013-1043): the normalized body never
 * carries stream_id; a channel parameter override may inject one, and it must
 * not shadow the envelope's value.
 */
function buildResponsesWsCreateEvent(
  outbound: Record<string, unknown>,
  generate: unknown,
  streamId: string,
): Record<string, unknown> {
  const event = { ...outbound };
  const keys = ['type', 'stream_id', 'event_id', 'background', 'stream', 'stream_options'];
  if (generate !== null && generate !== undefined) keys.push('generate');
  for (const key of keys) delete event[key];
  event.type = RESPONSE_CREATE_EVENT;
  if (streamId !== '') event.stream_id = streamId;
  if (generate !== null && generate !== undefined) event.generate = generate;
  return event;
}

/**
 * `buildResponsesWSErrorPayload` (lines 1045-1061). The original implementation's `ToOpenAIError`
 * additionally appends upstream addresses as error metadata; the Node
 * `RelayError` carries no upstream URL list, so none is attached here.
 */
function buildResponsesWsErrorPayload(eventId: string, streamId: string, error: RelayError): string {
  const status = error.status !== 0 ? error.status : 500;
  return marshal({
    type: 'error',
    status,
    ...(eventId !== '' ? { event_id: eventId } : {}),
    ...(streamId !== '' ? { stream_id: streamId } : {}),
    error: error.error,
  });
}

/**
 * `responsesWSErrorEndsRequest` (lines 622-650). A single generation is
 * active, but a cancel can fail independently: correlate available IDs first;
 * uncorrelated control or server errors require a bounded connection close.
 */
function responsesWsErrorEndsRequest(
  event: ResponsesWsErrorEvent,
  streamId: string,
  responseId: string,
  control: string | null,
): { terminal: boolean; ambiguous: boolean; controlError: boolean } {
  if (control !== null && control !== '') {
    let pending: Record<string, unknown> = {};
    try {
      const value: unknown = unmarshal(control);
      if (isRecord(value)) pending = value;
    } catch {}
    const pendingEventId = typeof pending.event_id === 'string' ? pending.event_id : '';
    const pendingResponseId = typeof pending.response_id === 'string' ? pending.response_id : '';
    const pendingStreamId = typeof pending.stream_id === 'string' ? pending.stream_id : '';
    if (event.eventId !== '' && event.eventId === pendingEventId) {
      return { terminal: false, ambiguous: false, controlError: true };
    }
    if (event.responseId !== '' && event.responseId === pendingResponseId && event.responseId !== responseId) {
      return { terminal: false, ambiguous: false, controlError: true };
    }
    const errorType = typeof event.error?.type === 'string' ? event.error.type : '';
    const errorCode = typeof event.error?.code === 'string' || typeof event.error?.code === 'number'
      ? String(event.error.code)
      : '';
    if ((event.streamId === '' || event.streamId === pendingStreamId) && errorType === 'invalid_request_error') {
      if (errorCode === 'response_not_found' || errorCode === 'response_not_active' || errorCode === 'response_already_completed') {
        return { terminal: false, ambiguous: false, controlError: true };
      }
    }
  }
  if (event.streamId !== '' && event.streamId !== streamId) return { terminal: false, ambiguous: false, controlError: false };
  if (responseId !== '' && event.responseId !== '' && event.responseId !== responseId) {
    return { terminal: false, ambiguous: false, controlError: false };
  }
  return { terminal: true, ambiguous: control !== null && control !== '' && event.responseId === '', controlError: false };
}

function parseResponsesWsErrorEvent(text: string): ResponsesWsErrorEvent {
  let value: unknown;
  try {
    value = unmarshal(text);
  } catch {
    value = null;
  }
  const record = isRecord(value) ? value : {};
  const error = isRecord(record.error) ? record.error : null;
  return {
    status: typeof record.status === 'number' && Number.isFinite(record.status) ? Math.trunc(record.status) : 0,
    eventId: typeof record.event_id === 'string' ? record.event_id : '',
    streamId: typeof record.stream_id === 'string' ? record.stream_id : '',
    responseId: typeof record.response_id === 'string' ? record.response_id : '',
    error,
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Best-effort `event_id` for error replies to unparseable envelopes. */
function eventIdOfRaw(text: string): string {
  try {
    const value: unknown = unmarshal(text);
    if (isRecord(value) && typeof value.event_id === 'string') return value.event_id;
  } catch {}
  return '';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function textOf(message: WsMessage): string {
  return message.text ?? message.binary?.toString('utf8') ?? '';
}

/** `relayconvert.ExtractOutputTextFromResponses` as the HTTP path reads it. */
function responsesOutputText(response: Record<string, unknown>): string {
  if (!Array.isArray(response.output)) return '';
  const parts: string[] = [];
  for (const output of response.output) {
    if (!isRecord(output) || output.type !== 'message') continue;
    if (typeof output.role === 'string' && output.role !== '' && output.role !== 'assistant') continue;
    for (const content of Array.isArray(output.content) ? output.content : []) {
      if (isRecord(content) && content.type === 'output_text' && typeof content.text === 'string') {
        parts.push(content.text);
      }
    }
  }
  return parts.join('');
}

function hashImageResult(result: string): string {
  return createHash('sha256').update(result).digest('hex').slice(0, 32);
}

/**
 * `service.ResponsesUsageAccumulator` as the
 * Node HTTP responses path bills it: terminal usage through `parseOpenAIUsage`,
 * output text deltas for the missing-usage estimate, the prompt estimate when
 * the stream started without a reported failure, image counts with alias
 * dedupe, and vendor tool counts read once at the terminal event. Unlike the
 * The original implementation relay info, protocol `web_search_call` output items are not billed here,
 * matching the Node HTTP stream handler.
 */
class ResponsesUsageAccumulator {
  private terminalUsage: Record<string, unknown> | null = null;
  private readonly textParts: string[] = [];
  private readonly imageAliases = new Set<string>();
  private toolCounts: ReadonlyMap<string, number> | null = null;
  private imageCount = 0;
  private started = false;
  private failed = false;
  private imageCommitted = false;

  constructor(
    private readonly model: string,
    private readonly estimatedPromptTokens: number,
    private readonly channelType: number,
  ) {}

  /** The image count a settled response bills; committed at `finish`. */
  get committedImageCount(): number {
    return this.imageCount;
  }

  get toolUsage(): ReadonlyMap<string, number> | null {
    return this.toolCounts;
  }

  observe(payload: Record<string, unknown>): void {
    const type = typeof payload.type === 'string' ? payload.type : '';
    this.started = true;
    if (type === 'error' || type === 'response.failed' || type === 'response.error') this.failed = true;
    const response = isRecord(payload.response) ? payload.response : null;
    if (response !== null && response.status === 'failed') this.failed = true;
    if (RESPONSES_TEXT_DELTAS.has(type) && typeof payload.delta === 'string') {
      this.textParts.push(payload.delta);
    }
    if (type === 'response.output_item.done') {
      const item = isRecord(payload.item) ? payload.item : null;
      if (item !== null && item.type === 'image_generation_call' && !this.imageCommitted) {
        this.observeImage(item, payload.output_index);
      }
      return;
    }
    if (!RESPONSES_TERMINAL_EVENTS.has(type) || response === null) return;
    if (isRecord(response.usage)) this.terminalUsage = response.usage;
    if (this.channelType === CHANNEL_TYPE_AZURE) this.captureAzureToolCounts(response);
    if (this.channelType === CHANNEL_TYPE_XAI) this.captureXaiToolCounts(response);
    if (this.channelType === CHANNEL_TYPE_ALI) this.captureAliToolCounts(response);
    if (this.textParts.length === 0) {
      // Some upstreams carry the output only on the terminal event.
      const text = responsesOutputText(response);
      if (text !== '') this.textParts.push(text);
    }
    // Images that completed before any terminal, failed ones included, were
    // delivered and stay billable.
    if (!this.imageCommitted && Array.isArray(response.output)) {
      for (const [index, item] of response.output.entries()) this.observeImage(item, index);
    }
    this.imageCommitted = true;
  }

  finish(): Usage {
    const usage = parseOpenAIUsage(this.terminalUsage) ?? emptyUsage();
    if (usage.completionTokens === 0 && this.textParts.length > 0) {
      usage.completionTokens = Math.min(MAX_RESPONSES_PROMPT_TOKENS_ESTIMATE, count(this.model, this.textParts.join('')));
    }
    // Upstream bills the prompt as soon as it starts generating, so a stream
    // that produced any event but no usage still owes its input tokens unless
    // upstream reported an explicit failure.
    const billsPrompt = usage.completionTokens !== 0 || (this.started && !this.failed);
    if (usage.promptTokens === 0 && billsPrompt) usage.promptTokens = this.estimatedPromptTokens;
    usage.inputTokens = usage.promptTokens;
    usage.outputTokens = usage.completionTokens;
    usage.totalTokens = usage.promptTokens + usage.completionTokens;
    return usage;
  }

  private observeImage(value: unknown, outputIndex: unknown): void {
    if (!isRecord(value) || value.type !== 'image_generation_call') return;
    if (typeof value.result !== 'string' || value.result.trim() === '') return;
    const status = typeof value.status === 'string' ? value.status.trim().toLowerCase() : '';
    if (['failed', 'cancelled', 'canceled', 'incomplete', 'partial'].includes(status)) return;
    const aliases: string[] = [];
    if (typeof value.id === 'string' && value.id !== '') aliases.push(`id:${value.id}`);
    if (typeof value.call_id === 'string' && value.call_id !== '') aliases.push(`call:${value.call_id}`);
    if (typeof outputIndex === 'number' && Number.isSafeInteger(outputIndex) && outputIndex >= 0) {
      aliases.push(`index:${outputIndex}`);
    }
    const hash = hashImageResult(value.result);
    if (hash !== '') aliases.push(`result:${hash}`);
    if (aliases.length === 0) return;
    if (aliases.every((alias) => this.imageAliases.has(alias))) return;
    for (const alias of aliases) this.imageAliases.add(alias);
    this.imageCount = Math.min(MAX_IMAGE_COUNT, this.imageCount + 1);
  }

  /** Azure reports cumulative web search counts on the terminal response. */
  private captureAzureToolCounts(response: Record<string, unknown>): void {
    for (const path of [
      ['tool_usage', 'web_search', 'num_requests'],
      ['response', 'tool_usage', 'web_search', 'num_requests'],
    ]) {
      let value: unknown = response;
      let found = true;
      for (const key of path) {
        if (!isRecord(value) || !Object.hasOwn(value, key)) {
          found = false;
          break;
        }
        value = value[key];
      }
      if (!found) continue;
      const countValue = typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : 0;
      this.toolCounts = new Map([
        ['bing_web_search', countValue],
        ['web_search', 0],
        ['web_search_preview', 0],
      ]);
      return;
    }
  }

  private captureAliToolCounts(response: Record<string, unknown>): void {
    for (const path of [
      ['usage', 'x_tools', 'web_search', 'count'],
      ['response', 'usage', 'x_tools', 'web_search', 'count'],
    ]) {
      let value: unknown = response;
      let found = true;
      for (const key of path) {
        if (!isRecord(value) || !Object.hasOwn(value, key)) {
          found = false;
          break;
        }
        value = value[key];
      }
      if (!found) continue;
      const countValue = typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : 0;
      this.toolCounts = new Map([
        ['search_strategy_agent', countValue],
        ['web_search', 0],
        ['web_search_preview', 0],
      ]);
      return;
    }
  }

  private captureXaiToolCounts(response: Record<string, unknown>): void {
    let details: unknown;
    for (const path of [
      ['usage', 'server_side_tool_usage_details'],
      ['response', 'usage', 'server_side_tool_usage_details'],
    ]) {
      let value: unknown = response;
      let found = true;
      for (const key of path) {
        if (!isRecord(value) || !Object.hasOwn(value, key)) {
          found = false;
          break;
        }
        value = value[key];
      }
      if (found) {
        details = value;
        break;
      }
    }
    if (!isRecord(details)) return;
    const counts = new Map<string, number>();
    for (const [field, name] of [
      ['web_search_calls', 'web_search'],
      ['x_posts_fetched', 'x_search_posts'],
      ['x_users_fetched', 'x_search_profiles'],
    ]) {
      if (!Object.hasOwn(details, field)) continue;
      const value = details[field];
      counts.set(name, typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : 0);
      if (field === 'web_search_calls') counts.set('web_search_preview', 0);
    }
    this.toolCounts = counts;
  }
}

/** The narrow channel shape the upstream dial reads. */
type ResponsesChannel = Pick<
  Channel,
  'id' | 'type' | 'key' | 'base_url' | 'other' | 'setting' | 'settings' | 'header_override' | 'openai_organization'
>;

/**
 * `openai.Adaptor.GetRequestURL` for `RelayModeResponses`
 * Azure uses the versioned
 * `/openai/(v1/)responses` endpoint, everything else keeps the client request
 * path on the channel base URL.
 */
export function responsesUpstreamUrl(
  channel: ResponsesChannel,
  requestPath: string,
  azureDefaultApiVersion: string,
): string {
  const raw = channel.base_url ?? '';
  const base = toWebSocketUrl(raw);
  if (base === '') throw new Error('channel has no base url for the responses endpoint');
  if (channel.type === CHANNEL_TYPE_AZURE) {
    const apiVersion = channel.other !== '' ? channel.other : azureDefaultApiVersion;
    let subUrl = '/openai/v1/responses';
    let version = 'preview';
    if (raw.includes('cognitiveservices.azure.com')) {
      subUrl = '/openai/responses';
      version = apiVersion;
    }
    let override = '';
    try {
      override = parseChannelOtherSettings(unmarshal(channel.settings ?? '{}')).azure_responses_version ?? '';
    } catch {}
    if (override !== '') version = override;
    return new URL(`${subUrl}?api-version=${version}`, base).toString();
  }
  const url = new URL(requestPath === '' ? '/v1/responses' : requestPath, base);
  if (base.startsWith('ws')) url.protocol = base.startsWith('wss:') ? 'wss:' : 'ws:';
  return url.toString();
}

/**
 * `openai.Adaptor.SetupRequestHeader` for non-realtime relay
 * for Responses WebSocket the key
 * always travels in the Authorization header; the client subprotocol is not
 * forwarded upstream.
 */
function responsesUpstreamHeaders(
  channel: ResponsesChannel,
  usingKey: string,
  clientHeaders: Record<string, string>,
): Record<string, string> {
  const headers = new Headers();
  headers.set('Content-Type', 'application/json');
  if (channel.type === CHANNEL_TYPE_AZURE) headers.set('api-key', usingKey);
  else if (channel.type === CHANNEL_TYPE_OPENAI && (channel.openai_organization ?? '') !== '') {
    headers.set('OpenAI-Organization', channel.openai_organization ?? '');
  }
  if (channel.type === CHANNEL_TYPE_OPENROUTER) {
    headers.set('HTTP-Referer', 'https://www.newapi.ai');
    headers.set('X-OpenRouter-Title', 'New API');
  }
  headers.set('Authorization', `Bearer ${usingKey}`);
  applyHeaderOverrides(headers, { key: usingKey, header_override: channel.header_override }, clientHeaders);
  return Object.fromEntries(headers.entries());
}

/** `channel.DoWssRequest`: dial plus handshake through the channel proxy. */
async function dialResponsesUpstream(
  channel: ResponsesChannel,
  usingKey: string,
  requestPath: string,
  azureDefaultApiVersion: string,
  clientHeaders: Record<string, string>,
  signal: AbortSignal,
): Promise<WebSocketConnection> {
  const target = responsesUpstreamUrl(channel, requestPath, azureDefaultApiVersion);
  const { socket, path } = await openChannelSocket({ setting: channel.setting }, target, signal);
  const url = new URL(target);
  try {
    return await handshake(socket, { url, path }, {
      headers: responsesUpstreamHeaders(channel, usingKey, clientHeaders),
      signal,
    });
  } catch (error) {
    socket.destroy();
    throw error;
  }
}

/**
 * `ResponsesWebSocketHelper` (lines 130-187): the client read loop. It owns
 * envelope parsing, control routing and the single in-flight create slot; the
 * per-create workers run concurrently so a cancel can arrive while a response
 * streams.
 */
export async function relayResponsesWebsocket(options: ResponsesRelayOptions): Promise<void> {
  const session = new ResponsesWsSession(options);
  try {
    await session.run();
  } finally {
    // The original implementation's deferred helper closes the peers and waits for the workers.
    await session.dispose();
  }
}

class ResponsesWsSession {
  private current: CallState | null = null;
  private target: WebSocketConnection | null = null;
  private unregister: (() => void) | null = null;
  private readonly workers = new Set<Promise<void>>();
  private readonly closedSignal = new AbortController();
  private closed = false;
  private nextEventIndex = 0;
  private readonly idleTimeoutMs: number;

  // The serial request worker owns these: the actual established connection.
  private lastResponseId = '';
  private lockedModel = '';
  private lockedChannelId = 0;
  private lockedGroup = '';
  private lockedKey = '';
  private lockedKeyIndex = -1;
  private lockedSelection: ChannelSelection | null = null;
  private lockedProxy = '';
  private lockedRoute: AdvancedCustomRoute | null = null;

  constructor(private readonly options: ResponsesRelayOptions) {
    // `appconstant.StreamingTimeout` resets on every upstream message.
    const timeout = loadEnv().relay.streamingTimeout;
    this.idleTimeoutMs = timeout > 0 ? timeout * 1000 : 300_000;
  }

  async run(): Promise<void> {
    const { client } = this.options;
    for (;;) {
      const message = await client.read();
      if (message === null) return;
      const text = textOf(message);
      let envelope: ResponsesWsEnvelope;
      try {
        envelope = parseResponsesWsEnvelope(text);
      } catch (error) {
        // The original implementation's partial unmarshal still populates EventID before failing on
        // an invalid type, so answer with the client's event id when present.
        this.sendError(eventIdOfRaw(text), '', invalidRequest(errorMessage(error)));
        continue;
      }
      if (envelope.type !== RESPONSE_CREATE_EVENT) {
        // Controls are owned by the active request too. In particular a
        // cancel arriving during authentication must not precede its
        // upstream create.
        const state = this.current;
        if (envelope.type !== 'response.cancel' || state === null) {
          this.sendError(envelope.eventId, envelope.streamId, invalidRequest(`unsupported websocket event "${envelope.type}"`));
          continue;
        }
        if (!this.pushControl(state, text)) {
          this.sendError(envelope.eventId, envelope.streamId, invalidRequest('a response control event is already pending'));
        }
        continue;
      }
      const state = newCallState();
      // `tryReserveCurrent`: a second in-flight create answers with the original implementation's
      // HTTP-409 error event and the connection stays open.
      if (this.current !== null) {
        this.sendError(
          envelope.eventId,
          envelope.streamId,
          new RelayError(409, {
            message: 'another response.create is already in progress on this websocket connection',
            type: 'invalid_request_error',
            param: '',
            code: 'invalid_request',
          }, true),
        );
        continue;
      }
      this.current = state;
      const requestID = `${this.options.requestId}-ws-${this.nextEventIndex}`;
      this.nextEventIndex += 1;
      const worker = this.runRequest(state, text, envelope, requestID).catch(() => {});
      this.workers.add(worker);
      void worker.finally(() => this.workers.delete(worker));
    }
  }

  /** The deferred helper of `ResponsesWebSocketHelper`: close the peers, wait for the workers. */
  async dispose(): Promise<void> {
    this.shutdown(WS_CLOSE_NORMAL, '');
    await Promise.allSettled([...this.workers]);
  }

  private pushControl(state: CallState, body: string): boolean {
    if (state.done) return false;
    // The original implementation uses a buffered channel of one; a second pending control is rejected.
    if (state.events.some((event) => event.kind === 'control')) return false;
    this.pushEvent(state, { kind: 'control', body });
    return true;
  }

  private pushEvent(state: CallState, event: CallEvent): void {
    if (state.done) return;
    state.events.push(event);
    const waiter = state.waiter;
    state.waiter = null;
    waiter?.();
  }

  private closeCall(state: CallState): void {
    state.done = true;
    const waiter = state.waiter;
    state.waiter = null;
    waiter?.();
  }

  /** The pump's wait: one upstream event, an idle timeout, or the session end. */
  private async nextCallEvent(state: CallState): Promise<CallEvent | 'timeout' | null> {
    const queued = state.events.shift();
    if (queued !== undefined) return queued;
    if (state.done || this.closed) return null;
    return await new Promise<CallEvent | 'timeout' | null>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const finish = (value: CallEvent | 'timeout' | null): void => {
        if (settled) return;
        settled = true;
        state.waiter = null;
        if (timer !== null) clearTimeout(timer);
        this.closedSignal.signal.removeEventListener('abort', onAbort);
        resolve(value);
      };
      const onEvent = (): void => {
        const next = state.events.shift();
        finish(next === undefined ? null : next);
      };
      const onAbort = (): void => finish(null);
      timer = setTimeout(() => finish('timeout'), this.idleTimeoutMs);
      state.waiter = onEvent;
      this.closedSignal.signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  /**
   * `runRequest` (lines 189-243): one create. Authentication was resolved once
   * per connection on upgrade; each create still reserves its own rate-limit
   * admission and its own billing session, because the shared session settles
   * exactly once.
   */
  private async runRequest(state: CallState, message: string, envelope: ResponsesWsEnvelope, requestID: string): Promise<void> {
    let create: NormalizedCreate | null = null;
    let parseError: Error | null = null;
    try {
      create = normalizeResponsesWsCreateEvent(message, envelope);
    } catch (error) {
      parseError = error instanceof Error ? error : new Error(String(error));
    }
    let apiError: RelayError | null = null;
    try {
      const reservation = await this.options.rateLimit.admit(
        this.options.access,
        requestID,
        this.options.clientHeaders['accept-language'] ?? '',
      );
      try {
        if (parseError !== null) apiError = invalidRequest(parseError.message);
        else if (create !== null) apiError = await this.runCall(state, create, requestID);
      } finally {
        // Finish the middleware count before publishing the terminal event.
        await reservation?.complete(apiError === null);
      }
    } catch (error) {
      // The original implementation recovers a panicking request into a skip-retry error and a close.
      apiError = error instanceof RelayError ? error : internalPanicError('responses websocket request panic', error);
      state.closeCode = WS_CLOSE_INTERNAL_SERVER_ERROR;
    }
    if (apiError !== null && (apiError.status === 401 || apiError.status === 403)) {
      state.closeCode = WS_CLOSE_POLICY_VIOLATION;
    }
    // The deferred finalizer: write the terminal or the error, then release
    // the slot. A failing request also shuts down before the release.
    let outgoing: WsMessage | null = state.terminal;
    if (apiError !== null) {
      try {
        outgoing = { text: buildResponsesWsErrorPayload(envelope.eventId, envelope.streamId, apiError) };
      } catch {
        outgoing = null;
      }
    }
    if (outgoing !== null) {
      try {
        await this.options.client.write(outgoing);
      } catch {
        state.closeCode = WS_CLOSE_INTERNAL_SERVER_ERROR;
      }
    }
    if (state.closeCode !== 0) this.shutdown(state.closeCode, state.closeReason);
    this.current = null;
    this.closeCall(state);
  }

  /**
   * `runCall` (lines 245-620): model access, channel selection or the locked
   * connection restore, the create payload, the response pump, and the
   * per-response settlement. Returns the error the finalizer reports. Failed
   * attempts are refunded here; a settled session's refund is a no-op.
   */
  private async runCall(state: CallState, create: NormalizedCreate, requestID: string): Promise<RelayError | null> {
    const { access, billing, database } = this.options;
    const modelName = create.model;
    if (modelName === '') return invalidRequest('model is required');
    if (this.lockedModel !== '' && modelName !== this.lockedModel) {
      return invalidRequest(`responses websocket connection is locked to model "${this.lockedModel}"`);
    }
    // Unlike HTTP, the model access check also runs for requests pinned to a
    // locked channel on purpose.
    try {
      this.options.authorizeModel(modelName);
    } catch (error) {
      return error instanceof RelayError ? error : invalidRequest(errorMessage(error));
    }

    let selection: ChannelSelection;
    let prepared: PreparedBilling;
    let session: BillingSession | null = null;
    let target: WebSocketConnection;
    let upstreamModel: string;
    const startedAt = Date.now();
    const estimatedPromptTokens = estimateResponsesPromptTokens(modelName, create.request);
    try {
      if (this.lockedChannelId !== 0) {
        await this.restoreConnectionContext(modelName);
        selection = this.lockedSelection as ChannelSelection;
        const billedAccess: RelayAccess = { ...access, group: selection.group };
        prepared = await billing.prepare(billedAccess, modelName, estimatedPromptTokens, create.request, this.options.clientHeaders);
        session = await billing.reserve(billedAccess, prepared, selection.channel.id);
        upstreamModel = channelModelName(selection.channel, modelName);
        target = this.target as WebSocketConnection;
        await this.writeTarget(this.buildCreatePayload(create, selection.channel, upstreamModel, selection.group));
      } else {
        // The retry loop over channel selection runs for the first create
        // only; once the connection locks, later creates reuse the channel.
        for (;;) {
          try {
            selection = await this.options.selectChannel(modelName);
          } catch (error) {
            if (error instanceof ChannelSelectionError) throw modelNotFound(modelName);
            throw error;
          }
          const billedAccess: RelayAccess = { ...access, group: selection.group };
          prepared = await billing.prepare(billedAccess, modelName, estimatedPromptTokens, create.request, this.options.clientHeaders);
          session = await billing.reserve(billedAccess, prepared, selection.channel.id);
          upstreamModel = channelModelName(selection.channel, modelName);
          try {
            const payload = this.buildCreatePayload(create, selection.channel, upstreamModel, selection.group);
            target = await dialResponsesUpstream(
              selection.channel,
              selection.usingKey,
              this.options.requestPath,
              this.options.azureDefaultApiVersion,
              this.options.clientHeaders,
              this.options.signal,
            );
            if (this.closed || !this.setTarget(target)) {
              await this.refundQuietly(session);
              return canceledError();
            }
            this.lockedModel = modelName;
            this.lockedChannelId = selection.channel.id;
            this.lockedGroup = selection.group;
            this.lockedKey = selection.usingKey;
            this.lockedKeyIndex = selection.multiKeyIndex;
            this.lockedSelection = selection;
            this.lockedProxy = parseChannelSettingsSafe(selection.channel.setting).proxy;
            this.lockedRoute = this.matchedRoute(selection.channel, this.options.requestPath, modelName);
            this.registerChannelClose(selection.channel.id);
            this.startTargetReader(target);
            await this.writeTarget(payload);
            break;
          } catch (error) {
            await this.refundQuietly(session);
            session = null;
            if (this.closed) return canceledError();
            const failure = error instanceof RelayError
              ? error
              : upstreamError(500, errorMessage(error), 'do_request_failed');
            try {
              await this.options.processChannelFailure(selection.channel, failure, selection.usingKey);
            } catch {}
            if (!this.options.retryChannel(failure)) return failure;
          }
        }
      }
    } catch (error) {
      // A failed request refunds its reservation, like the original implementation's
      // `RefundFailedRequestBilling`; a settled session's refund is a no-op.
      if (session !== null) await this.refundQuietly(session);
      if (error instanceof RelayError) return error;
      state.closeCode = WS_CLOSE_INTERNAL_SERVER_ERROR;
      return internalPanicError('responses websocket call panic', error);
    }

    try {
      return await this.pumpResponse({
        state,
        create,
        selection,
        session: session as BillingSession,
        prepared,
        billedAccess: { ...access, group: selection.group },
        model: modelName,
        upstreamModel,
        target,
        requestId: requestID,
        startedAt,
        estimatedPromptTokens,
      });
    } catch (error) {
      // A settlement failure ends like the original panic in `ConsumeResponsesQuota`:
      // the reservation is refunded and the connection closes.
      if (session !== null) await this.refundQuietly(session);
      if (error instanceof RelayError) return error;
      state.closeCode = WS_CLOSE_INTERNAL_SERVER_ERROR;
      return internalPanicError('responses websocket call panic', error);
    }
  }

  /**
   * The response pump: the original implementation's event loop (lines 439-619). It settles the
   * response and writes the consume log on every exit path; the request
   * plugins' reply check has no WebSocket analog in the Node port, so events
   * go out untouched like the original implementation's no-plugin path.
   */
  private async pumpResponse(input: {
    state: CallState;
    create: NormalizedCreate;
    selection: ChannelSelection;
    session: BillingSession;
    prepared: PreparedBilling;
    billedAccess: RelayAccess;
    model: string;
    upstreamModel: string;
    target: WebSocketConnection;
    requestId: string;
    startedAt: number;
    estimatedPromptTokens: number;
  }): Promise<RelayError | null> {
    const { state, create, selection, session, prepared, billedAccess, model, upstreamModel } = input;
    const { ctx, database } = this.options;
    const accumulator = new ResponsesUsageAccumulator(upstreamModel, input.estimatedPromptTokens, selection.channel.type);
    const audioBilling = model.startsWith('gpt-4o-audio');
    let accepted = false;
    let responseId = '';
    let pendingControl: string | null = null;
    let sentControl: string | null = null;
    let firstResponseAt = 0;

    const settleResponse = async (): Promise<void> => {
      const usage = accumulator.finish();
      const imageCount = accumulator.committedImageCount;
      const toolCounts = accumulator.toolUsage;
      const settlement = await session.settle(
        usage,
        database,
        imageCount >= 1 ? imageCount : undefined,
        audioBilling,
        null,
        toolCounts !== null && toolCounts.size > 0 ? toolCounts : undefined,
      );
      try {
        await this.options.writeConsumeLog(settlement, {
          access: billedAccess,
          prepared,
          channel: selection.channel,
          multiKey: { isMultiKey: selection.isMultiKey, index: selection.multiKeyIndex },
          requestedModel: model,
          upstreamModel,
          isStream: true,
          requestId: input.requestId,
          upstreamRequestId: '',
          useTimeSeconds: (Date.now() - input.startedAt) / 1000,
          ...(firstResponseAt > 0 ? { firstResponseMs: firstResponseAt - input.startedAt } : {}),
          requestPath: this.options.requestPath,
          affinity: this.options.router.affinityMatch,
          relayFormat: 'openai',
        });
      } catch (error) {
        // The quota is consumed; a failed log line must not turn into a refund.
        logError(ctx, `failed to write responses websocket consume log: ${errorMessage(error)}`);
      }
    };

    const settleOrFail = async (error: unknown): Promise<RelayError | null> => {
      try {
        await settleResponse();
        return null;
      } catch (settleError) {
        await this.refundQuietly(session);
        throw settleError instanceof Error ? settleError : new Error(String(settleError ?? error));
      }
    };

    for (;;) {
      const next = await this.nextCallEvent(state);
      if (next === null) {
        // The session ended: the client is gone.
        return await settleOrFail(null);
      }
      if (next === 'timeout') {
        state.closeCode = WS_CLOSE_INTERNAL_SERVER_ERROR;
        state.closeReason = 'upstream response timed out';
        return await settleOrFail(null);
      }
      if (next.kind === 'control') {
        if (pendingControl !== null || sentControl !== null) {
          let eventId = '';
          let streamId = '';
          try {
            const value: unknown = unmarshal(next.body);
            if (isRecord(value)) {
              if (typeof value.event_id === 'string') eventId = value.event_id;
              if (typeof value.stream_id === 'string') streamId = value.stream_id;
            }
          } catch {}
          this.sendError(eventId, streamId, invalidRequest('a response control event is already pending'));
          continue;
        }
        if (!accepted) {
          pendingControl = next.body;
          continue;
        }
        try {
          await this.writeTarget(next.body);
        } catch {
          this.shutdown(WS_CLOSE_INTERNAL_SERVER_ERROR, '');
        }
        sentControl = next.body;
        continue;
      }

      const message = next.message;
      if (message === null) {
        // The upstream connection closed under this response.
        state.closeCode = WS_CLOSE_INTERNAL_SERVER_ERROR;
        state.closeReason = 'upstream connection closed';
        return await settleOrFail(null);
      }
      if (firstResponseAt === 0) firstResponseAt = Date.now();
      let payload: Record<string, unknown> | null = null;
      try {
        const value: unknown = unmarshal(textOf(message));
        if (isRecord(value)) payload = value;
      } catch {}
      const type = payload !== null && typeof payload.type === 'string' ? payload.type : '';
      if (payload === null) {
        // The original implementation records the decode failure and forwards the raw frame.
        logError(ctx, 'invalid upstream websocket event');
      } else {
        if (type !== 'error' && typeof payload.stream_id === 'string' && payload.stream_id !== '' &&
          payload.stream_id !== create.streamId) {
          // Forward events for other streams untouched.
          try {
            await this.options.client.write(message);
          } catch {
            this.shutdown(WS_CLOSE_INTERNAL_SERVER_ERROR, '');
          }
          continue;
        }
        const response = isRecord(payload.response) ? payload.response : null;
        const eventResponseId = response !== null && typeof response.id === 'string' ? response.id : '';
        // A repeated terminal from the previous response must never finish a
        // subsequent request on this persistent connection.
        if (eventResponseId !== '' && eventResponseId === this.lastResponseId) continue;
        if (type === 'error') {
          const rejection = parseResponsesWsErrorEvent(textOf(message));
          if (rejection.responseId !== '' && rejection.responseId === this.lastResponseId) continue;
          const ends = responsesWsErrorEndsRequest(rejection, create.streamId, responseId, sentControl);
          if (!ends.terminal) {
            try {
              await this.options.client.write(message);
            } catch {
              this.shutdown(WS_CLOSE_INTERNAL_SERVER_ERROR, '');
            }
            // Only a control error in this stream resolves its pending control.
            if (ends.controlError) sentControl = null;
            continue;
          }
          if (accepted) {
            accumulator.observe(payload);
            this.lastResponseId = responseId;
            state.terminal = message;
            if (ends.ambiguous) state.closeCode = WS_CLOSE_INTERNAL_SERVER_ERROR;
            return await settleOrFail(null);
          }
          // The upstream rejected the create itself: the request fails before
          // it was accepted, like an HTTP relay error.
          await this.refundQuietly(session);
          const openAIError = rejection.error ?? {
            type: 'invalid_request_error',
            message: payload.message,
            code: payload.code,
          };
          const status = rejection.status >= 400 && rejection.status <= 599 ? rejection.status : 400;
          return new RelayError(status, {
            message: typeof openAIError.message === 'string' ? openAIError.message : 'Upstream request failed',
            type: typeof openAIError.type === 'string' ? openAIError.type : 'invalid_request_error',
            param: '',
            code: typeof openAIError.code === 'string' || typeof openAIError.code === 'number'
              ? String(openAIError.code)
              : 'upstream_rejected',
          }, true, true);
        }
        if (type.startsWith('response.')) {
          if (!accepted) {
            // Like HTTP, bind the session only once upstream accepted the request.
            try {
              await this.options.recordChannelSuccess(this.lockedChannelId);
            } catch {}
            accepted = true;
          }
          if (eventResponseId !== '') responseId = eventResponseId;
        }
        accumulator.observe(payload);
      }
      if (RESPONSES_TERMINAL_EVENTS.has(type)) {
        const response = payload !== null && isRecord(payload.response) ? payload.response : null;
        const eventResponseId = response !== null && typeof response.id === 'string' ? response.id : '';
        if (eventResponseId !== '') this.lastResponseId = eventResponseId;
        state.terminal = message;
        return await settleOrFail(null);
      }
      try {
        await this.options.client.write(message);
      } catch {
        this.shutdown(WS_CLOSE_INTERNAL_SERVER_ERROR, '');
      }
      if (accepted && pendingControl !== null) {
        try {
          await this.writeTarget(pendingControl);
        } catch {
          this.shutdown(WS_CLOSE_INTERNAL_SERVER_ERROR, '');
        }
        sentControl = pendingControl;
        pendingControl = null;
      }
    }
  }

  /** `buildResponsesWSCreatePayload` (lines 767-782) as the Node HTTP path prepares it. */
  private buildCreatePayload(
    create: NormalizedCreate,
    channel: Channel,
    upstreamModel: string,
    usingGroup: string,
  ): string {
    const outbound = applyRelayParamOverrideSafe(
      removeDisabledFields(channel, { ...create.request, model: upstreamModel }),
      {
        clientHeaders: this.options.clientHeaders,
        requestUrl: this.options.requestPath,
        userId: this.options.access.user.id,
        userGroup: this.options.access.user.group,
        tokenGroup: this.options.access.token.group || this.options.access.user.group,
        usingGroup,
        originModel: create.model,
        upstreamModel,
        retryIndex: this.options.router.attemptIndex,
        lastError: this.options.router.lastFailure,
        paramOverride: this.options.router.paramOverride(channel),
        headerOverride: channel.header_override,
      },
    );
    const event = buildResponsesWsCreateEvent(outbound, create.generate, create.streamId);
    validateOutboundBillingFields(event);
    return marshal(event);
  }

  /**
   * `restoreConnectionContext` (lines 652-720). The original implementation additionally revalidates the
   * multi-key status list, the provider-plugin pin and the full advanced-custom
   * route; the Node port rechecks what its channel row exposes (status,
   * Responses WebSocket setting, credential, base URL, proxy and the
   * advanced-custom route shape).
   */
  private async restoreConnectionContext(model: string): Promise<void> {
    const channel = await this.options.database.main.channel.findFirst({ where: { id: this.lockedChannelId } });
    if (channel === null || channel.status !== CHANNEL_STATUS_ENABLED || !responsesWebSocketEnabled(channel)) {
      throw accessDeniedError('Responses WebSocket is disabled for this channel');
    }
    const keyEnabled = channel.key === this.lockedKey || this.multiKeyKeyEnabled(channel);
    if (!keyEnabled) throw accessDeniedError('the upstream connection credential is no longer enabled');
    const settings = parseChannelSettingsSafe(channel.setting);
    if ((channel.base_url ?? '') !== (this.lockedSelection?.channel.base_url ?? '') || settings.proxy !== this.lockedProxy) {
      throw accessDeniedError('upstream connection settings changed; reconnect required');
    }
    const route = this.matchedRoute(channel, this.options.requestPath, model);
    if (routeUpstreamShape(route) !== routeUpstreamShape(this.lockedRoute)) {
      throw accessDeniedError('upstream route changed; reconnect required');
    }
    if (this.options.access.pinnedChannelId === 0 && this.options.access.group === 'auto' &&
      !this.options.access.autoGroups.includes(this.lockedGroup)) {
      throw accessDeniedError('the connection group is no longer allowed');
    }
    this.lockedSelection = { ...this.lockedSelection as ChannelSelection, channel };
    this.lockedProxy = settings.proxy;
  }

  private multiKeyKeyEnabled(channel: Channel): boolean {
    const info = multiKeyInfo(channel.channel_info);
    if (!info.isMultiKey) return false;
    const keys = channelKeys(channel.key);
    const status = info.statuses[this.lockedKeyIndex];
    return this.lockedKeyIndex >= 0 && this.lockedKeyIndex < keys.length && keys[this.lockedKeyIndex] === this.lockedKey &&
      (info.statusesNull || status === undefined || status === 0 || status === CHANNEL_STATUS_ENABLED);
  }

  private matchedRoute(channel: Channel, requestPath: string, model: string): AdvancedCustomRoute | null {
    if (!isAdvancedCustomChannel(channel.type)) return null;
    try {
      return parseChannelOtherSettings(unmarshal(channel.settings ?? '{}')).advanced_custom
        ?.matchPathForModel(requestPath, model) ?? null;
    } catch {
      return null;
    }
  }

  /** `startTargetReader` (lines 784-822): the idle connection's pump. */
  private startTargetReader(target: WebSocketConnection): void {
    const reader = this.targetReader(target).catch(() => {});
    this.workers.add(reader);
    void reader.finally(() => this.workers.delete(reader));
  }

  private async targetReader(target: WebSocketConnection): Promise<void> {
    for (;;) {
      const message = await target.read();
      const state = this.current;
      if (state !== null && !state.done) {
        this.pushEvent(state, { kind: 'upstream', message });
        if (message !== null) continue;
        return;
      }
      // No request owns this message. An idle upstream that closed normally
      // ends the client session with the same code.
      if (message === null) {
        const code = isNormalClose(target.closeCode) ? target.closeCode : WS_CLOSE_INTERNAL_SERVER_ERROR;
        this.shutdown(code, 'upstream connection closed');
        return;
      }
      try {
        await this.options.client.write(message);
      } catch {
        this.shutdown(WS_CLOSE_INTERNAL_SERVER_ERROR, '');
        return;
      }
    }
  }

  /** `setTarget` (lines 846-856): false when the session ended while dialing. */
  private setTarget(target: WebSocketConnection): boolean {
    if (this.closed) {
      void target.close(WS_CLOSE_NORMAL, '').catch(() => target.destroy());
      return false;
    }
    this.target = target;
    return true;
  }

  /** `writeTarget` (lines 858-869): one bounded upstream data write. */
  private async writeTarget(text: string): Promise<void> {
    const target = this.target;
    if (target === null) throw new Error('responses websocket upstream is not connected');
    await writeBounded(target, text);
  }

  /** `sendError` (lines 880-888): best effort; a closed client drops it. */
  private sendError(eventId: string, streamId: string, error: RelayError): void {
    let payload: string;
    try {
      payload = buildResponsesWsErrorPayload(eventId, streamId, error);
    } catch {
      return;
    }
    void this.options.client.write({ text: payload }).catch(() => {});
  }

  private registerChannelClose(channelId: number): void {
    const unregister = this.options.registerChannelClose(channelId, (reason) => {
      this.shutdown(WS_CLOSE_POLICY_VIOLATION, reason);
    });
    if (this.closed) {
      unregister();
      return;
    }
    this.unregister = unregister;
  }

  /**
   * `shutdown` (lines 890-912): ends the connection once. Each peer gets a
   * close frame that says why, and both sockets close even if a write failed.
   */
  private shutdown(code: number, reason: string): void {
    if (this.closed) return;
    this.closed = true;
    this.closedSignal.abort();
    const unregister = this.unregister;
    this.unregister = null;
    unregister?.();
    const client = this.options.client;
    const target = this.target;
    this.target = null;
    if (!client.isClosed) void client.close(code, reason).catch(() => client.destroy());
    if (target !== null) void target.close(code, reason).catch(() => target.destroy());
  }

  private async refundQuietly(session: BillingSession): Promise<void> {
    // `refund` is a no-op once the session settled, so a failure after a
    // successful response never double-credits the wallet.
    try {
      await session.refund(this.options.database);
    } catch {}
  }
}

// -- file-bottom helpers ------------------------------------------------------

/** One upstream write, bounded like `responsesWSWriteTimeout`. */
async function writeBounded(target: WebSocketConnection, text: string): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    await new Promise<void>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('upstream write timed out')), UPSTREAM_WRITE_TIMEOUT_MS);
      target.write({ text }).then(resolve, reject);
    });
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

function accessDeniedError(message: string): RelayError {
  return new RelayError(403, { message, type: 'permission_error', param: '', code: 'access_denied' }, true);
}

/** The original implementation answers a dial raced by a session end with `context.Canceled`. */
function canceledError(): RelayError {
  return new RelayError(500, {
    message: 'context canceled',
    type: 'new_api_error',
    param: '',
    code: 'internal_error',
  }, true);
}

function internalPanicError(where: string, error: unknown): RelayError {
  return new RelayError(500, {
    message: `${where}: ${errorMessage(error)}`,
    type: 'new_api_error',
    param: '',
    code: 'internal_error',
  }, true);
}

function routeUpstreamShape(route: AdvancedCustomRoute | null): string {
  if (route === null) return '';
  const auth = route.auth;
  return [
    route.upstream_path.trim(),
    route.isNative() ? '1' : '0',
    auth === undefined ? '' : `${auth.type}\u0000${auth.name}\u0000${auth.value}`,
  ].join('\u0001');
}

/** `dto.FilterResponsesWebSocket`: the channel setting the selection filter checks. */
export function responsesWebSocketEnabled(channel: Pick<Channel, 'setting'>): boolean {
  return parseChannelSettingsSafe(channel.setting).responses_websocket_enabled === true;
}

function parseChannelSettingsSafe(setting: string | null): ReturnType<typeof parseChannelSettings> {
  try {
    return parseChannelSettings(unmarshal(setting ?? '{}'));
  } catch {
    return parseChannelSettings({});
  }
}

function applyRelayParamOverrideSafe(
  outbound: Record<string, unknown>,
  context: Parameters<typeof applyRelayParamOverride>[1],
): Record<string, unknown> {
  try {
    const overridden = applyRelayParamOverride(outbound, context);
    if (overridden !== undefined) {
      validateOutboundBillingFields(overridden.body);
      return overridden.body;
    }
  } catch (error) {
    if (error instanceof RelayError) throw error;
    throw invalidRequest(errorMessage(error));
  }
  return outbound;
}
