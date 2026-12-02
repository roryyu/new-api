/**
 * Tests for `audio.ts` — the port of `relaykit/dto/audio.go`.
 *
 * Three behaviours carry the money: which counter prices a speech request
 * (`GetTokenCountMeta`, audio.go:32-41), whether the upstream call is streamed
 * (`IsStream`, audio.go:43-45 — only `stream_format: "sse"`), and what the body
 * looks like after Go's decoder has had it, because `AudioRequest` has no
 * `UnmarshalJSON`: each tag of audio.go:12-27 acts on its own field, so value-type
 * strings are always written, `*float64 Speed` keeps an explicit `0`, and the eight
 * `json.RawMessage` members forward the client's value untouched.
 */

import { newFileSourceFromData } from '../types/file-source';
import { TokenType } from '../types/request-meta';
import { AudioRequest, parseAudioRequest } from './audio';
import { MEDIA_CONTENT_FIELDS, MediaContent } from './openai-request';
import { decodeDto, marshalDto, withZeroValue, type DtoField } from './marshal';

/**
 * The Go tags of audio.go:12-27 as a field table: `string`/`*float64` with or
 * without `omitempty` plus eight `json.RawMessage` members. No row has `dto`,
 * because the struct declares no nested struct type.
 */
const AUDIO_REQUEST_FIELDS: readonly DtoField[] = [
  { key: 'model', field: 'model', omit: 'value' }, // audio.go:12 — string, no omitempty
  { key: 'input', field: 'input', omit: 'value' }, // :13
  { key: 'voice', field: 'voice', omit: 'value' }, // :14
  { key: 'instructions', field: 'instructions', omit: 'zero' }, // :15 — string + omitempty
  { key: 'response_format', field: 'response_format', omit: 'zero' }, // :16
  { key: 'speed', field: 'speed', omit: 'ptr' }, // :17 — *float64 + omitempty
  { key: 'stream_format', field: 'stream_format', omit: 'zero' }, // :18
  { key: 'metadata', field: 'metadata', omit: 'nil' }, // :19 — json.RawMessage + omitempty
  { key: 'task_type', field: 'task_type', omit: 'nil' }, // :21
  { key: 'language', field: 'language', omit: 'nil' }, // :22
  { key: 'ref_audio', field: 'ref_audio', omit: 'nil' }, // :23
  { key: 'ref_text', field: 'ref_text', omit: 'nil' }, // :24
  { key: 'x_vector_only_mode', field: 'x_vector_only_mode', omit: 'nil' }, // :25
  { key: 'max_new_tokens', field: 'max_new_tokens', omit: 'nil' }, // :26
  { key: 'initial_codec_chunk_frames', field: 'initial_codec_chunk_frames', omit: 'nil' }, // :27
];

/** `common.Unmarshal` into `dto.AudioRequest`, then `kitutil.Marshal` back out. */
function roundTrip(body: Record<string, unknown>): Record<string, unknown> {
  // Go's decoder leaves a struct VALUE, so every field it does not fill keeps its
  // zero value; that is why an absent `voice` still marshals as "" (:14).
  return marshalDto(AUDIO_REQUEST_FIELDS, withZeroValue(decodeDto(AUDIO_REQUEST_FIELDS, body)));
}

describe('the AudioRequest wire contract', () => {
  it.each([
    // Absent value-type strings are still written (:12-14); absent `omitempty`
    // fields drop; an absent RawMessage drops.
    [{ model: 'tts-1', input: 'hi' }, { model: 'tts-1', input: 'hi', voice: '' }],
    // An empty but declared optional is dropped by Go's omitempty, not sent as "".
    [
      { model: '', input: '', voice: '', instructions: '', response_format: '', stream_format: '' },
      { model: '', input: '', voice: '' },
    ],
    // Explicit zero / false / null all stay present where the Go type can hold them.
    [
      { model: 'm', input: 'i', voice: 'v', speed: 0, metadata: null, max_new_tokens: 0, x_vector_only_mode: false },
      { model: 'm', input: 'i', voice: 'v', speed: 0, metadata: null, max_new_tokens: 0, x_vector_only_mode: false },
    ],
    [
      {
        model: 'gpt-4o-mini-tts',
        input: 'say',
        voice: 'alloy',
        instructions: 'Be brief.',
        response_format: 'mp3',
        speed: 1.75,
        stream_format: 'sse',
        metadata: { session_id: 's-1' },
        task_type: 'voice_clone',
        language: 'en',
        ref_audio: 'data:audio/wav;base64,AAAA',
        ref_text: 'hello',
        max_new_tokens: 2048,
        initial_codec_chunk_frames: 0,
      },
      {
        model: 'gpt-4o-mini-tts',
        input: 'say',
        voice: 'alloy',
        instructions: 'Be brief.',
        response_format: 'mp3',
        speed: 1.75,
        stream_format: 'sse',
        metadata: { session_id: 's-1' },
        task_type: 'voice_clone',
        language: 'en',
        ref_audio: 'data:audio/wav;base64,AAAA',
        ref_text: 'hello',
        max_new_tokens: 2048,
        initial_codec_chunk_frames: 0,
      },
    ],
  ])('re-marshals %j unchanged', (body, want) => {
    expect(roundTrip(body)).toEqual(want);
  });

  it('drops a RawMessage member that was absent instead of sending a null', () => {
    // A nil json.RawMessage with omitempty writes nothing; sending `null` would be
    // a different request to a vLLM-Omni server.
    const result = roundTrip({ model: 'm', input: 'i', voice: 'v' });
    expect(result).not.toHaveProperty('metadata');
    expect(result).not.toHaveProperty('task_type');
    expect(result).not.toHaveProperty('initial_codec_chunk_frames');
  });

  it('keeps a RawMessage member the client sent as null, which is four bytes to Go', () => {
    expect(roundTrip({ model: 'm', input: 'i', voice: 'v', ref_text: null, language: null })).toEqual({
      model: 'm',
      input: 'i',
      voice: 'v',
      ref_text: null,
      language: null,
    });
  });

  it('leaves a wrongly typed scalar at the Go zero value instead of failing', () => {
    // encoding/json records an UnmarshalTypeError that the host discards
    // (relay/helper/valid_request.go), so the field keeps its zero value.
    const request = parseAudioRequest({
      model: 42,
      input: true,
      voice: {},
      speed: 'fast',
      stream_format: [],
    });
    expect(request.model).toBe('');
    expect(request.input).toBe('');
    expect(request.voice).toBe('');
    expect(request.speed).toBeUndefined();
    expect(request.stream_format).toBe('');
  });
});

describe('AudioRequest.getTokenCountMeta', () => {
  it.each([
    ['gpt-4o-mini-tts', TokenType.Tokenizer],
    ['gpt-4.1-mini', TokenType.Tokenizer],
    ['azure-speech-gpt', TokenType.Tokenizer],
    ['GPT-4O-TTS', TokenType.TextNumber], // case-sensitive substring test, audio.go:37
    ['tts-1', TokenType.TextNumber],
    ['tts-1-hd', TokenType.TextNumber],
    ['cosyvoice-v2', TokenType.TextNumber],
    ['', TokenType.TextNumber],
  ])('prices %s through the %s counter', (model, tokenType) => {
    const request = new AudioRequest();
    request.model = model;
    request.input = 'say this';
    expect(request.getTokenCountMeta()).toEqual({ combineText: 'say this', tokenType });
  });

  it('bills only the input text, not the instructions or voice', () => {
    // audio.go:32-41 reads Model and Input alone.
    const request = parseAudioRequest({
      model: 'tts-1',
      input: 'hi',
      voice: 'alloy',
      instructions: 'a very long style prompt that must not be billed',
    });
    expect(request.getTokenCountMeta()).toEqual({ combineText: 'hi', tokenType: TokenType.TextNumber });
  });
});

describe('AudioRequest.isStream', () => {
  it.each([
    ['sse', true],
    ['json', false],
    ['audio', false],
    ['', false],
  ])('treats stream_format %s as streaming=%s', (streamFormat, want) => {
    // audio.go:44 compares against the literal "sse"; nothing else streams.
    const request = new AudioRequest();
    request.stream_format = streamFormat;
    expect(request.isStream()).toBe(want);
  });

  it('does not stream because another flag asks for it', () => {
    // audio.go:28-29 leaves the raw `stream` member commented out, so a client
    // `stream: true` cannot reach the DTO and cannot flip the transport.
    const request = parseAudioRequest({ model: 'gpt-4o-mini-tts', input: 'hi', response_format: 'opus', stream: true });
    expect(request.stream_format).toBe('');
    expect(request.isStream()).toBe(false);
  });
});

describe('AudioRequest.setModelName', () => {
  it('ignores an empty mapping and otherwise replaces the client model', () => {
    // audio.go:47-51: `if modelName != ""`.
    const request = new AudioRequest();
    request.model = 'tts-1';
    request.setModelName('');
    expect(request.model).toBe('tts-1');
    request.setModelName('gpt-4o-mini-tts');
    expect(request.model).toBe('gpt-4o-mini-tts');
  });

  it('switches the counter together with the mapped model name', () => {
    // Mapping runs before GetTokenCountMeta, so the same input text is priced by a
    // different counter once the channel maps it onto a gpt model.
    const request = new AudioRequest();
    request.input = 'hello world';
    request.setModelName('gpt-4o-mini-tts');
    expect(request.getTokenCountMeta()).toEqual({ combineText: 'hello world', tokenType: TokenType.Tokenizer });
  });
});

describe('the vLLM-Omni raw members', () => {
  it('keeps each parsed value with its JSON kind intact', () => {
    const request = parseAudioRequest({
      model: 'vllm-omni',
      input: 'hi',
      metadata: { session_id: 's-1' },
      task_type: 'voice_clone',
      language: ['en', 'zh'],
      ref_audio: 12,
      x_vector_only_mode: false,
      max_new_tokens: 0,
    });
    expect(request.metadata).toEqual({ session_id: 's-1' });
    expect(request.task_type).toBe('voice_clone');
    expect(request.language).toEqual(['en', 'zh']);
    expect(request.ref_audio).toBe(12);
    expect(request.x_vector_only_mode).toBe(false);
    expect(request.max_new_tokens).toBe(0);
  });

  it('leaves an absent raw member unset rather than zero-filled', () => {
    const request = parseAudioRequest({ model: 'vllm-omni', input: 'hi' });
    expect(request.metadata).toBeUndefined();
    expect(request.x_vector_only_mode).toBeUndefined();
    expect(request.initial_codec_chunk_frames).toBeUndefined();
  });

  it('forwards a nested ref_audio object without filtering its undeclared members', () => {
    // audio.go:23 declares json.RawMessage, not a struct type, so unlike a nested
    // DTO this value is open-ended data and private provider keys survive.
    const request = parseAudioRequest({ ref_audio: { url: 'https://x/a.wav', private: 'keep-me' } });
    expect(request.ref_audio).toEqual({ url: 'https://x/a.wav', private: 'keep-me' });
  });
});

describe('MediaContent reading shared with the chat ports', () => {
  it('marshals a part read through the declared media type with only its non-optional keys', () => {
    // openai_request.go:517-518: Type has no omitempty, Text does; every other
    // member is `any`/RawMessage with omitempty and therefore drops when unset.
    expect(marshalDto(MEDIA_CONTENT_FIELDS, new MediaContent() as unknown as Record<string, unknown>)).toEqual({
      type: '',
    });
  });

  it('reads an inline data URL as base64 and an http(s) URL as a URL source', () => {
    // types.NewFileSourceFromData (openai_request.go:599) decides how the media is
    // fetched, and embedding.ts relies on it for the files it bills.
    expect(newFileSourceFromData('https://x/c.png', '').isUrl()).toBe(true);
    expect(newFileSourceFromData('data:image/png;base64,AAAA', '').isUrl()).toBe(false);
  });
});
