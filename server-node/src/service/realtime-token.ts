/**
 * Realtime token counting — the Node port of `service.CountTokenRealtime`
 * (`service/token_counter.go:150-197`) and the audio duration conversions of
 * `service.CountAudioTokenInput` / `CountAudioTokenOutput`
 * (`service/token_counter.go:248-272`) plus `parseAudio`.
 *
 * A Realtime session has no request body, so every event the gateway forwards is
 * also the meter: text deltas and buffers are counted with the tokenizer, audio
 * payloads are counted from their decoded duration. The counts feed
 * `realtime-billing.ts`, never a client-visible number.
 */

import { quotaFromFloatChecked, type QuotaClamp } from '../common/quota-math';
import { count } from '../tokenkit/tokenizer';
import type { RealtimeEvent } from '../relaykit/dto/realtime';

/** The parts of `relaycommon.RelayInfo` the counter reads. */
export interface RealtimeTokenState {
  /** `RelayInfo.InputAudioFormat`, `pcm16` by default (`relay_info.go:488`). */
  inputAudioFormat: string;
  /** `RelayInfo.OutputAudioFormat`, `pcm16` by default (`relay_info.go:489`). */
  outputAudioFormat: string;
  /** `RelayInfo.IsFirstRequest` (`relay_info.go:490`). */
  isFirstRequest: boolean;
  /** `RelayInfo.RealtimeTools`, taken from `session.update`. */
  realtimeTools: unknown[];
}

/** `service.CountTokenRealtime`. */
export function countTokenRealtime(
  event: RealtimeEvent,
  model: string,
  state: RealtimeTokenState,
): { textTokens: number; audioTokens: number; clamp: QuotaClamp | null } {
  let textTokens = 0;
  let audioTokens = 0;
  let clamp: QuotaClamp | null = null;

  switch (event.type) {
    case 'session.update': {
      if (event.session !== undefined) textTokens += count(model, event.session.instructions ?? '');
      break;
    }
    case 'response.audio.delta': {
      const [tokens, next] = countAudioTokenOutput(event.delta ?? '', state.outputAudioFormat);
      clamp = next ?? clamp;
      audioTokens += tokens;
      break;
    }
    case 'response.audio_transcript.delta':
    case 'response.function_call_arguments.delta': {
      textTokens += count(model, event.delta ?? '');
      break;
    }
    case 'input_audio_buffer.append': {
      const [tokens, next] = countAudioTokenInput(event.audio ?? '', state.inputAudioFormat);
      clamp = next ?? clamp;
      audioTokens += tokens;
      break;
    }
    case 'conversation.item.created': {
      if (event.item !== undefined && event.item.type === 'message') {
        for (const content of event.item.content ?? []) {
          if (content.type === 'input_text') textTokens += count(model, content.text ?? '');
        }
      }
      break;
    }
    case 'response.done': {
      // Tool definitions ride every response after the first one, the same way
      // they ride the system prompt of a text request.
      if (!state.isFirstRequest) {
        for (const tool of state.realtimeTools) {
          textTokens += 8 + count(model, stringifyTool(tool));
        }
      }
      break;
    }
    default:
      break;
  }
  return { textTokens, audioTokens, clamp };
}

/** `service.CountAudioTokenInput` — 100 tokens per minute at 0.06s per token. */
export function countAudioTokenInput(
  audioBase64: string,
  audioFormat: string,
): [number, QuotaClamp | null] {
  if (audioBase64 === '') return [0, null];
  const duration = parseAudioDuration(audioBase64, audioFormat);
  if (duration === null) return [0, null];
  return quotaFromFloatChecked((duration / 60) * 100 / 0.06);
}

/** `service.CountAudioTokenOutput` — 200 tokens per minute at 0.24s per token. */
export function countAudioTokenOutput(
  audioBase64: string,
  audioFormat: string,
): [number, QuotaClamp | null] {
  if (audioBase64 === '') return [0, null];
  const duration = parseAudioDuration(audioBase64, audioFormat);
  if (duration === null) return [0, null];
  return quotaFromFloatChecked((duration / 60) * 200 / 0.24);
}

/**
 * `service.parseAudio` (`audioDuration` below), measured from the base64 payload
 * length instead of decoding it: only the byte count is used. Returns null when
 * the payload is not base64, the case where Go returns an error.
 */
export function parseAudioDuration(audioBase64: string, audioFormat: string): number | null {
  const bytes = base64ByteLength(audioBase64);
  if (bytes === null) return null;
  let samplesCount: number;
  let sampleRate: number;
  switch (audioFormat) {
    case 'pcm16':
      samplesCount = Math.floor(bytes / 2);
      sampleRate = 24000;
      break;
    case 'g711_ulaw':
    case 'g711_alaw':
      samplesCount = bytes;
      sampleRate = 8000;
      break;
    default:
      samplesCount = bytes;
      sampleRate = 8000;
      break;
  }
  return samplesCount / sampleRate;
}

function stringifyTool(tool: unknown): string {
  if (typeof tool === 'string') return tool;
  try {
    return JSON.stringify(tool) ?? String(tool);
  } catch {
    return String(tool);
  }
}

/** Length in bytes of a standard-alphabet base64 string, null when malformed. */
function base64ByteLength(value: string): number | null {
  const text = value.trim();
  if (text === '') return 0;
  const body = text.endsWith('=') ? text.slice(0, text.lastIndexOf('=')) : text;
  if (!/^[A-Za-z0-9+/]+$/.test(body)) return null;
  const padding = text.length - body.length;
  const groups = Math.floor(body.length / 4);
  const rest = body.length % 4;
  if (rest === 1) return null;
  if (rest === 0) return groups * 3 - (padding >= 1 ? Math.min(padding, 2) : 0);
  if (rest === 2) return groups * 3 + 1;
  return groups * 3 + 2;
}
