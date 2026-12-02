/**
 * `relaykit/dto/realtime.go` — the OpenAI Realtime API event envelope.
 *
 * These are protocol data rather than billing data: the gateway forwards the
 * event bytes it read, and only the counts below feed token estimation. The wire
 * keys stay snake_case, so an event decoded from a client frame can be re-emitted
 * without a field table.
 */

import type { OpenAiError } from '../types/error';

/** The client-to-server `RealtimeEventType*` / `RealtimeEvent*` constants. */
export const RealtimeEventType = {
  Error: 'error',
  SessionUpdate: 'session.update',
  ConversationCreate: 'conversation.item.create',
  ResponseCreate: 'response.create',
  InputAudioBufferAppend: 'input_audio_buffer.append',
} as const;

export type RealtimeEventType = (typeof RealtimeEventType)[keyof typeof RealtimeEventType];

/** The server-to-client `RealtimeEventType*` / `RealtimeEvent*` constants. */
export const RealtimeResponseEventType = {
  ResponseDone: 'response.done',
  SessionUpdated: 'session.updated',
  SessionCreated: 'session.created',
  ResponseAudioDelta: 'response.audio.delta',
  ResponseAudioTranscriptionDelta: 'response.audio_transcript.delta',
  ResponseFunctionCallArgumentsDelta: 'response.function_call_arguments.delta',
  ResponseFunctionCallArgumentsDone: 'response.function_call_arguments.done',
  ConversationItemCreated: 'conversation.item.created',
} as const;

export type RealtimeResponseEventType =
  (typeof RealtimeResponseEventType)[keyof typeof RealtimeResponseEventType];

/** `dto.RealtimeEvent`. */
export interface RealtimeEvent {
  event_id: string;
  type: string;
  session?: RealtimeSession;
  item?: RealtimeItem;
  error?: OpenAiError;
  response?: RealtimeResponse;
  delta?: string;
  audio?: string;
}

/** `dto.RealtimeResponse`. */
export interface RealtimeResponse {
  usage?: RealtimeUsage;
}

/** `dto.RealtimeUsage`. */
export interface RealtimeUsage {
  total_tokens: number;
  input_tokens: number;
  output_tokens: number;
  input_token_details: InputTokenDetails;
  output_token_details: OutputTokenDetails;
}

/** `dto.RealtimeSession`. */
export interface RealtimeSession {
  modalities: string[];
  instructions: string;
  voice: string;
  input_audio_format: string;
  output_audio_format: string;
  input_audio_transcription: InputAudioTranscription;
  /** `any` in Go: either a string mode or an object turn-detection config. */
  turn_detection?: unknown;
  tools: RealTimeTool[];
  tool_choice: string;
  temperature: number;
}

/** `dto.InputAudioTranscription`. */
export interface InputAudioTranscription {
  model: string;
}

/** `dto.RealTimeTool`. */
export interface RealTimeTool {
  type: string;
  name: string;
  description: string;
  /** `any` in Go. */
  parameters?: unknown;
}

/** `dto.RealtimeItem`. */
export interface RealtimeItem {
  id: string;
  type: string;
  status: string;
  role: string;
  content: RealtimeContent[];
  name?: string;
  /** `any` in Go. */
  tool_calls?: unknown;
  call_id?: string;
}

/** `dto.RealtimeContent`. */
export interface RealtimeContent {
  type: string;
  text?: string;
  /** Base64-encoded audio bytes. */
  audio?: string;
  transcript?: string;
}

/** `dto.InputTokenDetails` as the realtime event carries it. */
export interface InputTokenDetails {
  cached_tokens?: number;
  text_tokens?: number;
  audio_tokens?: number;
  image_tokens?: number;
}

/** `dto.OutputTokenDetails` as the realtime event carries it. */
export interface OutputTokenDetails {
  text_tokens?: number;
  audio_tokens?: number;
}
