/**
 * The OpenAI Realtime relay — the Node port of
 * `relay/channel/openai/relay_realtime.go` (`OpenaiRealtimeHandler`), the dial of
 * `relay/channel/api_request.go:449-508` (`DoWssRequest`) and the URL/header rules
 * of `relay/channel/openai/adaptor.go:113-236`.
 *
 * A Realtime session is a pair of pumps. Client events are counted on the way up
 * (they are input the user asked for), upstream events are counted on the way down
 * (they are output the model produced), and every `response.done` bills what has
 * accumulated since the last one, because a session can run for half an hour and a
 * wallet cannot wait for it to end.
 */

import { CHANNEL_TYPE_AZURE, CHANNEL_TYPE_OPENAI, CHANNEL_TYPE_OPENROUTER } from '../../common/constants';
import { marshal, unmarshal } from '../../common/json';
import { logError, logInfo, type LogContext } from '../../logger/logger';
import { parseChannelOtherSettings } from '../../relaykit/dto/channel-settings';
import { applyHeaderOverrides } from '../upstream/header-overrides';
import type { RealtimeEvent, RealtimeUsage } from '../../relaykit/dto/realtime';
import type { BillingSession } from '../../service/billing-session';
import type { DatabaseService } from '../../db/database';
import { addRealtimeUsage, chargeRealtimeUsage, emptyRealtimeUsage, normalizeRealtimeUsage } from '../../service/realtime-billing';
import { countTokenRealtime, type RealtimeTokenState } from '../../service/realtime-token';
import type { QuotaClamp } from '../../common/quota-math';
import { openChannelSocket } from '../../service/channel-http';
import {
  WebSocketConnection,
  WS_CLOSE_GOING_AWAY,
  handshake,
  isNormalClose,
  type WsMessage,
} from './rfc6455';

/** `relay/channel/api_request.go:515-523` (`toWebSocketURL`). */
export function toWebSocketUrl(rawUrl: string): string {
  if (rawUrl.startsWith('https://')) return `wss://${rawUrl.slice('https://'.length)}`;
  if (rawUrl.startsWith('http://')) return `ws://${rawUrl.slice('http://'.length)}`;
  return rawUrl;
}

export interface RealtimeChannel {
  id: number;
  type: number;
  key: string | null;
  base_url: string | null;
  other: string;
  setting: string | null;
  settings: string;
  header_override: string | null;
  openai_organization?: string | null;
  created_time?: bigint | number;
}

/**
 * `openai.Adaptor.GetRequestURL` for `RelayModeRealtime`
 * (`relay/channel/openai/adaptor.go:113-176`): the base URL becomes ws(s), Azure
 * uses the deployment-scoped realtime endpoint, everything else keeps the client
 * request path.
 */
export function realtimeUpstreamUrl(
  channel: RealtimeChannel,
  requestUrl: string,
  upstreamModel: string,
  azureDefaultApiVersion: string,
): string {
  const raw = channel.base_url ?? '';
  let base = raw;
  if (base.startsWith('https://')) base = `wss://${base.slice('https://'.length)}`;
  else if (base.startsWith('http://')) base = `ws://${base.slice('http://'.length)}`;
  if (base === '') throw new Error('channel has no base url for the realtime endpoint');
  const url = new URL(requestUrl === '' ? '/v1/realtime' : requestUrl, base);
  if (base.startsWith('ws')) url.protocol = base.startsWith('wss:') ? 'wss:' : 'ws:';
  if (channel.type !== CHANNEL_TYPE_AZURE) return url.toString();

  const apiVersion = channel.other !== '' ? channel.other : azureDefaultApiVersion;
  let deployment = upstreamModel;
  // Azure dropped dotted deployment names for channels created before 2025-05-10.
  if (Number(channel.created_time ?? 0) < AZURE_NO_REMOVE_DOT_TIME_SECONDS) deployment = deployment.replaceAll('.', '');
  url.pathname = '/openai/realtime';
  url.search = '';
  url.searchParams.set('deployment', deployment);
  url.searchParams.set('api-version', apiVersion);
  return url.toString();
}

const AZURE_NO_REMOVE_DOT_TIME_SECONDS = Date.parse('2025-05-10T00:00:00Z') / 1000;

/** The OpenAI Realtime beta marker; GA models are rejected by upstream when sent it. */
const LEGACY_REALTIME_BETA = '-realtime-preview';

/**
 * `openai.Adaptor.SetupRequestHeader` for realtime
 * (`relay/channel/openai/adaptor.go:191-236`). When the client negotiated a
 * subprotocol, the key travels in it (`openai-insecure-api-key.*`) and no
 * Authorization header is sent; otherwise the key goes in Authorization.
 */
export function realtimeUpstreamHeaders(
  channel: RealtimeChannel,
  usingKey: string,
  clientHeaders: Record<string, string>,
  upstreamModel: string,
): Record<string, string> {
  const headers = new Headers();
  if (channel.type === CHANNEL_TYPE_AZURE) headers.set('api-key', usingKey);
  else if (channel.type === CHANNEL_TYPE_OPENAI && (channel.openai_organization ?? '') !== '') {
    headers.set('OpenAI-Organization', channel.openai_organization ?? '');
  }
  if (channel.type === CHANNEL_TYPE_OPENROUTER) {
    headers.set('HTTP-Referer', 'https://www.newapi.ai');
    headers.set('X-OpenRouter-Title', 'New API');
  }
  const legacyBeta = upstreamModel.includes(LEGACY_REALTIME_BETA);
  const offered = (clientHeaders['sec-websocket-protocol'] ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item !== '');
  if (offered.length > 0) {
    const items = ['realtime', `openai-insecure-api-key.${usingKey}`];
    if (legacyBeta) items.push('openai-beta.realtime-v1');
    headers.set('Sec-WebSocket-Protocol', items.join(','));
  } else {
    if (legacyBeta) headers.set('openai-beta', 'realtime=v1');
    headers.set('Authorization', `Bearer ${usingKey}`);
  }
  const contentType = clientHeaders['content-type'] ?? '';
  if (contentType !== '') headers.set('Content-Type', contentType);
  applyHeaderOverrides(headers, { key: usingKey, header_override: channel.header_override }, clientHeaders);
  return Object.fromEntries(headers.entries());
}

/** `channel.DoWssRequest`: dial plus handshake through the channel proxy. */
export async function dialRealtimeUpstream(
  channel: RealtimeChannel,
  usingKey: string,
  requestUrl: string,
  upstreamModel: string,
  azureDefaultApiVersion: string,
  clientHeaders: Record<string, string>,
  signal: AbortSignal,
  resolveAddress?: () => Promise<never>,
): Promise<WebSocketConnection> {
  const target = realtimeUpstreamUrl(channel, requestUrl, upstreamModel, azureDefaultApiVersion);
  const { socket, path } = await openChannelSocket({ setting: channel.setting }, target, signal, resolveAddress);
  const url = new URL(target);
  try {
    return await handshake(socket, { url, path }, {
      headers: realtimeUpstreamHeaders(channel, usingKey, clientHeaders, upstreamModel),
      signal,
    });
  } catch (error) {
    socket.destroy();
    throw error;
  }
}

export interface RealtimeRelayOptions {
  ctx: LogContext;
  client: WebSocketConnection;
  target: WebSocketConnection;
  channel: RealtimeChannel;
  session: BillingSession;
  database: DatabaseService;
  upstreamModel: string;
  state: RealtimeTokenState;
  signal: AbortSignal;
}

export interface RealtimeRelayResult {
  /** `sumUsage` — everything the session billed, for the consume log. */
  usage: RealtimeUsage;
  clamp: QuotaClamp | null;
  /** `RelayInfo.FirstResponseTime`, as an epoch in milliseconds (0 when none). */
  firstResponseAt: number;
  /** Why the session ended, when it ended abnormally. */
  error: Error | null;
}

/**
 * `openai.OpenaiRealtimeHandler`. Both pumps run until either socket ends, the
 * request aborts, or a charge fails; the survivor is then torn down.
 */
export async function relayRealtime(options: RealtimeRelayOptions): Promise<RealtimeRelayResult> {
  const { ctx, client, target, session, database, upstreamModel, state } = options;
  // Upstream usage of responses not billed yet.
  const usage = { current: emptyRealtimeUsage() };
  // Usage this gateway counted itself, for upstreams that report nothing.
  const localUsage = { current: emptyRealtimeUsage() };
  const sumUsage = emptyRealtimeUsage();
  let clamp: QuotaClamp | null = null;
  let firstResponseAt = 0;
  // A box, not a bare variable: both pumps write it through `stop`, and the
  // settlement below has to see the value the last pump assigned.
  const failure: { reason: Error | null } = { reason: null };
  const stopped = new AbortController();
  const stop = (error?: Error): void => {
    if (failure.reason === null) failure.reason = error ?? null;
    stopped.abort();
  };
  if (options.signal.aborted) stop();
  else options.signal.addEventListener('abort', () => stop(), { once: true });

  // Each socket has exactly one writer per pump, so no lock is needed here as
  // long as no request plugin answers from the other pump.
  const charge = async (pending: RealtimeUsage): Promise<number> => {
    try {
      const result = await chargeRealtimeUsage(session, pending, database);
      clamp = result.clamp ?? clamp;
      return result.quota;
    } catch (error) {
      stop(error instanceof Error ? error : new Error(String(error)));
      return 0;
    }
  };
  /** `preConsumeUsage`: fold the block into the session total, then bill it. */
  const bill = async (pending: RealtimeUsage): Promise<number> => {
    addRealtimeUsage(sumUsage, pending);
    return charge(pending);
  };

  const clientPump = async (): Promise<void> => {
    for (;;) {
      if (stopped.signal.aborted) return;
      const message = await client.read();
      if (message === null) {
        if (!isNormalClose(client.closeCode)) stop(new Error(`error reading from client: close ${client.closeCode}`));
        return;
      }
      let event: RealtimeEvent;
      try {
        event = parseRealtimeEvent(message);
      } catch (error) {
        stop(new Error(`error unmarshalling message: ${errorMessage(error)}`));
        return;
      }
      if (event.type === 'session.update' && event.session?.tools !== undefined && event.session.tools !== null) {
        state.realtimeTools = event.session.tools;
      }
      const counted = countTokenRealtime(event, upstreamModel, state);
      clamp = counted.clamp ?? clamp;
      logCount(ctx, event.type, counted.textTokens, counted.audioTokens);
      addTo(localUsage.current, counted, 'input');
      if (await write(ctx, target, message, 'target', stop)) return;
    }
  };

  const targetPump = async (): Promise<void> => {
    for (;;) {
      if (stopped.signal.aborted) return;
      const message = await target.read();
      if (message === null) {
        if (!isNormalClose(target.closeCode)) stop(new Error(`error reading from target: close ${target.closeCode}`));
        return;
      }
      if (firstResponseAt === 0) firstResponseAt = Date.now();
      let event: RealtimeEvent;
      try {
        event = parseRealtimeEvent(message);
      } catch (error) {
        stop(new Error(`error unmarshalling message: ${errorMessage(error)}`));
        return;
      }

      let quota = 0;
      if (event.type === 'response.done') {
        const reported = event.response?.usage;
        if (reported !== undefined && reported !== null) {
          // The upstream bill covers the input this gateway counted, so the local
          // tally is dropped rather than added on top of it.
          addRealtimeUsage(usage.current, normalizeRealtimeUsage(reported));
          quota = await bill(usage.current);
          usage.current = emptyRealtimeUsage();
          localUsage.current = emptyRealtimeUsage();
        } else {
          const counted = countTokenRealtime(event, upstreamModel, state);
          clamp = counted.clamp ?? clamp;
          logCount(ctx, event.type, counted.textTokens, counted.audioTokens);
          addTo(localUsage.current, counted, 'input');
          state.isFirstRequest = false;
          quota = await bill(localUsage.current);
          localUsage.current = emptyRealtimeUsage();
        }
        logInfo(ctx, `realtime streaming sumUsage: ${marshal(sumUsage)}`);
        if (quota > 0) logInfo(ctx, `realtime response billed ${quota} quota`);
      } else if (event.type === 'session.updated' || event.type === 'session.created') {
        // A session event only carries the audio formats the frames are measured
        // with; it costs nothing itself.
        const details = event.session;
        if (details !== undefined) {
          if ((details.input_audio_format ?? '') !== '') state.inputAudioFormat = details.input_audio_format;
          if ((details.output_audio_format ?? '') !== '') state.outputAudioFormat = details.output_audio_format;
        }
      } else {
        const counted = countTokenRealtime(event, upstreamModel, state);
        clamp = counted.clamp ?? clamp;
        logCount(ctx, event.type, counted.textTokens, counted.audioTokens);
        addTo(localUsage.current, counted, 'output');
      }

      if (await write(ctx, client, message, 'client', stop)) return;
    }
  };

  await Promise.race([clientPump(), targetPump(), new Promise<void>((resolve) => {
    stopped.signal.addEventListener('abort', () => resolve(), { once: true });
  })]);

  // Whatever a half-finished response counted still has to be paid for.
  if (usage.current.total_tokens !== 0) await bill(usage.current);
  if (localUsage.current.total_tokens !== 0) await bill(localUsage.current);

  const reason = failure.reason;
  if (reason !== null) logError(ctx, `realtime error: ${reason.message}`);
  closeBoth(client, target, reason === null ? 1000 : WS_CLOSE_GOING_AWAY);
  return { usage: sumUsage, clamp, firstResponseAt, error: reason };
}

function addTo(usage: RealtimeUsage, counted: { textTokens: number; audioTokens: number }, side: 'input' | 'output'): void {
  const tokens = counted.textTokens + counted.audioTokens;
  usage.total_tokens += tokens;
  if (side === 'input') {
    usage.input_tokens += tokens;
    usage.input_token_details.text_tokens = (usage.input_token_details.text_tokens ?? 0) + counted.textTokens;
    usage.input_token_details.audio_tokens = (usage.input_token_details.audio_tokens ?? 0) + counted.audioTokens;
    return;
  }
  usage.output_tokens += tokens;
  usage.output_token_details.text_tokens = (usage.output_token_details.text_tokens ?? 0) + counted.textTokens;
  usage.output_token_details.audio_tokens = (usage.output_token_details.audio_tokens ?? 0) + counted.audioTokens;
}

function parseRealtimeEvent(message: WsMessage): RealtimeEvent {
  const text = message.text ?? message.binary?.toString('utf8') ?? '';
  const value = unmarshal(text);
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('event is not an object');
  return value as RealtimeEvent;
}

async function write(
  ctx: LogContext,
  socket: WebSocketConnection,
  message: WsMessage,
  side: 'client' | 'target',
  stop: (error?: Error) => void,
): Promise<boolean> {
  try {
    await socket.write(message);
    return false;
  } catch (error) {
    stop(new Error(`error writing to ${side}: ${errorMessage(error)}`));
    return true;
  }
}

function logCount(ctx: LogContext, type: string, textTokens: number, audioTokens: number): void {
  if (textTokens === 0 && audioTokens === 0) return;
  logInfo(ctx, `type: ${type}, textToken: ${textTokens}, audioToken: ${audioTokens}`);
}

function closeBoth(client: WebSocketConnection, target: WebSocketConnection, code: number): void {
  for (const socket of [client, target]) {
    if (socket.isClosed) continue;
    void socket.close(code, '').catch(() => socket.destroy());
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
