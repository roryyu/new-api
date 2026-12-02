/**
 * `relaykit/dto/audio.go` — the speech and transcription request DTOs.
 *
 * `getTokenCountMeta` decides which counter prices the request: only a model name
 * containing `gpt` goes through the tokenizer, everything else is billed on the
 * character count of `input`, so that substring test is an accounting rule rather
 * than a label. The vLLM-Omni raw-message members are forwarded untouched, which
 * is why they hold the parsed value and stay absent unless the client sent them.
 */

import { TokenType, type TokenCountMeta } from '../types/request-meta';

/** `dto.AudioRequest`. */
export class AudioRequest {
  model = '';
  input = '';
  voice = '';
  instructions = '';
  response_format = '';
  speed?: number;
  stream_format = '';
  /** `json.RawMessage` members: the parsed value, absent when the client omitted it. */
  metadata?: unknown;
  // vllm-omini
  task_type?: unknown;
  language?: unknown;
  ref_audio?: unknown;
  ref_text?: unknown;
  x_vector_only_mode?: unknown;
  max_new_tokens?: unknown;
  initial_codec_chunk_frames?: unknown;

  getTokenCountMeta(): TokenCountMeta {
    return {
      combineText: this.input,
      tokenType: this.model.includes('gpt') ? TokenType.Tokenizer : TokenType.TextNumber,
    };
  }

  /** Go's `IsStream(c *http.Request)` ignores its argument; SSE is the only streaming form. */
  isStream(): boolean {
    return this.stream_format === 'sse';
  }

  setModelName(modelName: string): void {
    if (modelName !== '') this.model = modelName;
  }
}

const AUDIO_RAW_KEYS = [
  'metadata',
  'task_type',
  'language',
  'ref_audio',
  'ref_text',
  'x_vector_only_mode',
  'max_new_tokens',
  'initial_codec_chunk_frames',
] as const;

/**
 * `AudioRequest` as Go's decoder leaves it. A member whose JSON kind cannot reach
 * the field's type keeps the Go zero value there instead of failing, because
 * nothing in relaykit reports the decode error; `relay/helper/valid_request.go`
 * then applies the `model is required` and transcription `response_format`
 * defaults, which belong to the host rather than to this DTO.
 */
export function parseAudioRequest(body: unknown): AudioRequest {
  const request = new AudioRequest();
  if (!isRecord(body)) return request;
  request.model = readString(body, 'model');
  request.input = readString(body, 'input');
  request.voice = readString(body, 'voice');
  request.instructions = readString(body, 'instructions');
  request.response_format = readString(body, 'response_format');
  request.stream_format = readString(body, 'stream_format');
  if (typeof body.speed === 'number') request.speed = body.speed;
  for (const key of AUDIO_RAW_KEYS) {
    if (body[key] !== undefined) request[key] = body[key];
  }
  return request;
}

/** `dto.AudioResponse`. */
export interface AudioResponse {
  text: string;
}

/** `dto.WhisperVerboseJSONResponse`. */
export interface WhisperVerboseJSONResponse {
  task?: string;
  language?: string;
  duration?: number;
  text?: string;
  segments?: Segment[];
}

/** `dto.Segment`. */
export interface Segment {
  id: number;
  seek: number;
  start: number;
  end: number;
  text: string;
  tokens: number[];
  temperature: number;
  avg_logprob: number;
  compression_ratio: number;
  no_speech_prob: number;
}

function readString(source: Record<string, unknown>, key: string): string {
  const value = source[key];
  return typeof value === 'string' ? value : '';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
