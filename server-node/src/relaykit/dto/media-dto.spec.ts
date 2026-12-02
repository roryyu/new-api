/**
 * The media-shaped DTO ports in one suite: `embedding.go`, `audio.go`,
 * `rerank.go`, `realtime.go`, `openai_compaction.go` and
 * `openai_responses_compaction_request.go`.
 *
 * What is under test is the money path these files own — the text each request
 * hands to token counting (`getTokenCountMeta`) and the counts a response carries
 * back — plus the decoding rules that decide whether a field reaches that text at
 * all. `TestEmbeddingTokenCountMetaCountsChatStyleParts` from
 * `token_count_meta_test.go` is transcribed as-is; the chat, Claude and Gemini
 * cases of the sibling suite belong to `openai-request.ts`, `claude.ts` and
 * `gemini.ts`, whose specs already cover them.
 */

import { Base64FileSource, UrlFileSource } from '../types/file-source';
import { FileType, TokenType } from '../types/request-meta';
import { EmbeddingRequest, type EmbeddingResponse } from './embedding';
import { AudioRequest, parseAudioRequest } from './audio';
import { RerankRequest, parseRerankRequest } from './rerank';
import { RealtimeEventType, RealtimeResponseEventType, type RealtimeEvent } from './realtime';
import { getResponsesCompactionOpenAiError, parseOpenAIResponsesCompactionResponse } from './openai-compaction';
import { OpenAIResponsesCompactionRequest, parseOpenAIResponsesCompactionRequest } from './openai-responses-compaction-request';
import { MediaContent } from './openai-request';
import type { Usage } from './openai-response';

describe('EmbeddingRequest.getTokenCountMeta', () => {
  // Transcribed from TestEmbeddingTokenCountMetaCountsChatStyleParts
  // (token_count_meta_test.go:104-117).
  it('counts chat-style parts like chat message content', () => {
    const imageData = 'data:image/png;base64,iVBORw0KGgo=';
    const request = parseEmbeddingRequestFromJson(
      `{"model":"m","input":["a cat",{"type":"text","text":"on a mat"},` +
        `{"type":"image_url","image_url":{"url":"${imageData}","detail":"low"}},` +
        `{"type":"video_url","video_url":{"url":"https://example.com/cat.mp4"}}]}`,
    );

    const meta = request.getTokenCountMeta();
    expect(meta.combineText).toBe('a cat\non a mat');
    expect(meta.files).toEqual([
      { fileType: FileType.Image, source: new Base64FileSource(imageData, ''), detail: 'low' },
      { fileType: FileType.Video, source: new UrlFileSource('https://example.com/cat.mp4') },
    ]);
  });

  it('wraps a single string input as one text with no files', () => {
    const request = parseEmbeddingRequestFromJson(`{"model":"m","input":"hello"}`);
    expect(request.parseInput()).toEqual(['hello']);
    expect(request.getTokenCountMeta()).toEqual({ combineText: 'hello', files: [] });
  });

  it('skips a non-string member of a list input', () => {
    // embedding.go:89-93 only appends members that are strings.
    const request = parseEmbeddingRequestFromJson(`{"model":"m","input":["a",7,null,"b"]}`);
    expect(request.parseInput()).toEqual(['a', 'b']);
    expect(request.getTokenCountMeta().combineText).toBe('a\nb');
  });

  it('has no text at all for an object input', () => {
    // Neither the string case nor the []any case matches, so ParseInput is empty.
    const request = parseEmbeddingRequestFromJson(`{"model":"m","input":{"text":"hi"}}`);
    expect(request.parseInput()).toEqual([]);
    expect(request.getTokenCountMeta().combineText).toBe('');
  });

  it('drops an image or video part whose url is empty', () => {
    // MediaContent.ToFileSource returns nil for "" (openai_request.go), so the
    // part contributes neither text nor a file.
    const request = parseEmbeddingRequestFromJson(
      `{"model":"m","input":[{"type":"image_url","image_url":{"url":""}},{"type":"video_url","video_url":{"url":""}}]}`,
    );
    expect(request.getTokenCountMeta()).toEqual({ combineText: '', files: [] });
  });

  it('keeps a part of another content type out of both texts and files', () => {
    // embedding.go:49-60 has no branch for input_audio or file.
    const request = parseEmbeddingRequestFromJson(
      `{"model":"m","input":[{"type":"input_audio","input_audio":{"data":"QUJD","format":"mp3"}}]}`,
    );
    expect(request.getTokenCountMeta()).toEqual({ combineText: '', files: [] });
  });

  it('counts a bare string member even when a neighbouring member is not an object', () => {
    // embedding.go:89-93 appends every string member of the list, so "oops" is
    // billed text; the non-object members are only skipped by the part loop at :42.
    const request = parseEmbeddingRequestFromJson(`{"model":"m","input":["a cat","oops",["nested"],7]}`);
    expect(request.getTokenCountMeta()).toEqual({ combineText: 'a cat\noops', files: [] });
  });

  it('skips a part member that is not an object', () => {
    // embedding.go:42 skips anything that is not map[string]any before Any2Type,
    // so a list member cannot contribute a file unless it is an object.
    const request = parseEmbeddingRequestFromJson(
      `{"model":"m","input":[{"type":"text","text":"on a mat"},7,["nested"]]}`,
    );
    expect(request.getTokenCountMeta()).toEqual({ combineText: 'on a mat', files: [] });
  });

  it('reads the optional scalars and leaves absent ones unset', () => {
    const request = parseEmbeddingRequestFromJson(
      `{"model":"m","input":"x","dimensions":8,"seed":0,"temperature":0.5,"top_p":0,"user":"u"}`,
    );
    expect(request.dimensions).toBe(8);
    // An explicit zero is a present pointer, which matters when the request is
    // re-marshalled for the provider.
    expect(request.seed).toBe(0);
    expect(request.top_p).toBe(0);
    expect(request.user).toBe('u');
    expect(request.presence_penalty).toBeUndefined();
    expect(request.encoding_format).toBe('');
  });

  it('never streams and keeps the client model on an empty mapping', () => {
    const request = new EmbeddingRequest();
    request.model = 'text-embedding-3-small';
    expect(request.isStream()).toBe(false);
    request.setModelName('');
    expect(request.model).toBe('text-embedding-3-small');
    request.setModelName('text-embedding-ada-002');
    expect(request.model).toBe('text-embedding-ada-002');
  });

  it('counts nothing for a MediaContent instance in the input list', () => {
    // embedding.go:42 asserts `item.(map[string]any)`, and a value a converter
    // built in memory is not one, so its text is not counted — which is also what
    // Go does for an `Input` holding []MediaContent rather than []any.
    const request = new EmbeddingRequest();
    request.input = [new MediaContent({ type: 'text', text: 'from a converter' })];
    expect(request.getTokenCountMeta()).toEqual({ combineText: '', files: [] });
  });
});

describe('AudioRequest', () => {
  it.each([
    ['gpt-4o-mini-tts', TokenType.Tokenizer],
    ['tts-1-hd', TokenType.TextNumber],
    ['azure-speech-gpt', TokenType.Tokenizer],
  ])('prices %s through the %s counter', (model, tokenType) => {
    // audio.go:37 — only a model name containing "gpt" goes to the tokenizer.
    const request = new AudioRequest();
    request.model = model;
    request.input = 'say this';
    expect(request.getTokenCountMeta()).toEqual({ combineText: 'say this', tokenType });
  });

  it('streams only when stream_format is sse', () => {
    const request = parseAudioRequest({ model: 'gpt-4o-realtime-preview', stream_format: 'sse' });
    expect(request.isStream()).toBe(true);
    expect(parseAudioRequest({ model: 'tts-1', stream_format: 'json' }).isStream()).toBe(false);
    expect(parseAudioRequest({ model: 'tts-1' }).isStream()).toBe(false);
  });

  it('forwards the vLLM-Omni raw members untouched and omits absent ones', () => {
    const request = parseAudioRequest({
      model: 'vllm-omni',
      input: 'hi',
      metadata: { session_id: 's-1' },
      task_type: 'voice_clone',
      language: 'en',
      ref_audio: 'data:audio/wav;base64,AAAA',
      ref_text: null,
      max_new_tokens: 0,
    });
    expect(request.metadata).toEqual({ session_id: 's-1' });
    expect(request.task_type).toBe('voice_clone');
    expect(request.ref_text).toBeNull();
    expect(request.max_new_tokens).toBe(0);
    // Go leaves an absent json.RawMessage empty, so x_vector_only_mode stays unset.
    expect(request.x_vector_only_mode).toBeUndefined();
    expect(request.initial_codec_chunk_frames).toBeUndefined();
  });

  it('leaves a wrongly typed scalar at the Go zero value instead of failing', () => {
    const request = parseAudioRequest({ model: 42, input: true, voice: {}, speed: 'fast' });
    expect(request.model).toBe('');
    expect(request.input).toBe('');
    expect(request.voice).toBe('');
    expect(request.speed).toBeUndefined();
  });

  it('keeps the client model on an empty mapping', () => {
    const request = new AudioRequest();
    request.model = 'tts-1';
    request.setModelName('');
    expect(request.model).toBe('tts-1');
    request.setModelName('gpt-4o-mini-tts');
    expect(request.model).toBe('gpt-4o-mini-tts');
  });
});

describe('RerankRequest', () => {
  it('joins every document with its query using Go value text', () => {
    // rerank.go:28-38 uses fmt.Sprintf("%v"), so a map prints map[k:v] sorted by
    // key and a slice prints inside brackets without commas.
    const request = new RerankRequest();
    request.documents = [{ text: 'cats sleep', title: 'a' }, ['one', 'two']];
    request.query = 'which one';
    expect(request.getTokenCountMeta().combineText).toBe("map[text:cats sleep title:a]\n[one two]\nwhich one");
  });

  it('omits an empty query so no trailing newline is counted', () => {
    const request = new RerankRequest();
    request.documents = ['doc'];
    expect(request.getTokenCountMeta().combineText).toBe('doc');
  });

  it('renders a scalar document the way Go prints it', () => {
    const request = new RerankRequest();
    request.documents = [null, 2, true];
    expect(request.getTokenCountMeta().combineText).toBe('<nil>\n2\ntrue');
  });

  it('treats an omitted return_documents as false', () => {
    expect(parseRerankRequest({ query: 'q', documents: ['d'] }).getReturnDocuments()).toBe(false);
    expect(parseRerankRequest({ query: 'q', documents: ['d'], return_documents: false }).getReturnDocuments()).toBe(false);
    expect(parseRerankRequest({ query: 'q', documents: ['d'], return_documents: true }).getReturnDocuments()).toBe(true);
  });

  it('leaves a count Go cannot read as int unset rather than clamping it', () => {
    const request = parseRerankRequest({
      query: 'q',
      documents: ['d'],
      top_n: 3,
      max_chunk_per_doc: 1.5,
      overlap_tokens: '99999999999999999999',
    });
    expect(request.top_n).toBe(3);
    // A fractional number and an out-of-range decimal string both fail Go's int64
    // path, which leaves the pointer nil instead of clamping.
    expect(request.max_chunk_per_doc).toBeUndefined();
    expect(request.overlap_tokens).toBeUndefined();
  });

  it('never streams and keeps the client model on an empty mapping', () => {
    const request = new RerankRequest();
    request.model = 'bge-reranker-v2-m3';
    expect(request.isStream()).toBe(false);
    request.setModelName('');
    expect(request.model).toBe('bge-reranker-v2-m3');
  });
});

describe('realtime event types', () => {
  it('carries the client-frame names CountTokenRealtime switches on', () => {
    expect(RealtimeEventType.SessionUpdate).toBe('session.update');
    expect(RealtimeEventType.ConversationCreate).toBe('conversation.item.create');
    expect(RealtimeEventType.InputAudioBufferAppend).toBe('input_audio_buffer.append');
    expect(RealtimeEventType.ResponseCreate).toBe('response.create');
    expect(RealtimeEventType.Error).toBe('error');
  });

  it('carries the server-frame names the realtime handler compares against', () => {
    expect(RealtimeResponseEventType.ResponseDone).toBe('response.done');
    expect(RealtimeResponseEventType.SessionUpdated).toBe('session.updated');
    expect(RealtimeResponseEventType.SessionCreated).toBe('session.created');
    expect(RealtimeResponseEventType.ResponseAudioDelta).toBe('response.audio.delta');
    expect(RealtimeResponseEventType.ResponseAudioTranscriptionDelta).toBe('response.audio_transcript.delta');
    expect(RealtimeResponseEventType.ResponseFunctionCallArgumentsDelta).toBe('response.function_call_arguments.delta');
    expect(RealtimeResponseEventType.ResponseFunctionCallArgumentsDone).toBe('response.function_call_arguments.done');
    expect(RealtimeResponseEventType.ConversationItemCreated).toBe('conversation.item.created');
  });

  it('reads a session.update frame and its tools the way relay_realtime.go does', () => {
    const frame = decodeRealtimeEvent(`{"event_id":"evt_1","type":"session.update","session":{
      "modalities":["text","audio"],"instructions":"Be brief.","voice":"alloy",
      "input_audio_format":"pcm16","output_audio_format":"pcm16",
      "input_audio_transcription":{"model":"whisper-1"},"turn_detection":null,
      "tools":[{"type":"function","name":"read_file","description":"Read a file","parameters":{"type":"object"}}],
      "tool_choice":"auto","temperature":0.7}}`);
    expect(frame.type).toBe(RealtimeEventType.SessionUpdate);
    expect(frame.session?.instructions).toBe('Be brief.');
    expect(frame.session?.input_audio_transcription.model).toBe('whisper-1');
    // info.RealtimeTools keeps the tool list exactly as received for later pricing.
    expect(frame.session?.tools).toHaveLength(1);
    expect(frame.session?.tools[0].parameters).toEqual({ type: 'object' });
    expect(frame.session?.turn_detection).toBeNull();
  });

  it('reads a response.done usage frame without inventing missing details', () => {
    const frame = decodeRealtimeEvent(
      `{"type":"response.done","response":{"usage":{"total_tokens":30,"input_tokens":20,"output_tokens":10,
        "input_token_details":{"text_tokens":12,"audio_tokens":8},"output_token_details":{"text_tokens":4}}}}`,
    );
    const usage = frame.response!.usage!;
    expect(usage.total_tokens).toBe(30);
    expect(usage.input_token_details).toEqual({ text_tokens: 12, audio_tokens: 8 });
    expect(usage.output_token_details.audio_tokens).toBeUndefined();
  });

  it('reads a conversation.item.created message frame for input_text counting', () => {
    const frame = decodeRealtimeEvent(`{"type":"conversation.item.created","item":{
      "id":"msg_1","type":"message","role":"user","content":[
        {"type":"input_text","text":"show main.go"},{"type":"input_audio","audio":"QUJD"}]}}`);
    expect(frame.item?.content[0].text).toBe('show main.go');
    expect(frame.item?.content[1].audio).toBe('QUJD');
    expect(frame.item?.name).toBeUndefined();
  });
});

describe('OpenAIResponsesCompactionResponse', () => {
  it('reads created_at leniently across the shapes providers answer with', () => {
    expect(parseOpenAIResponsesCompactionResponse({ created_at: 1768488160 }).created_at).toBe(1768488160);
    expect(parseOpenAIResponsesCompactionResponse({ created_at: '1768488160' }).created_at).toBe(1768488160);
    expect(parseOpenAIResponsesCompactionResponse({ created_at: 1768488160.9 }).created_at).toBe(1768488160);
    expect(parseOpenAIResponsesCompactionResponse({ created_at: '-5' }).created_at).toBe(-5);
    // A value encoding/json cannot read leaves the int at zero and the error is
    // reported by the caller, so the field must not throw here.
    expect(parseOpenAIResponsesCompactionResponse({ created_at: 'not-a-number' }).created_at).toBe(0);
    expect(parseOpenAIResponsesCompactionResponse({ created_at: null }).created_at).toBe(0);
  });

  it('pulls the error member through the shared OpenAI error reading', () => {
    const response = parseOpenAIResponsesCompactionResponse({
      id: 'cmp_1',
      object: 'response.compaction',
      created_at: 1,
      error: { message: 'no key', type: 'invalid_request_error', code: 'bad_key' },
    });
    expect(response.id).toBe('cmp_1');
    expect(getResponsesCompactionOpenAiError(response)).toEqual({
      message: 'no key',
      type: 'invalid_request_error',
      param: '',
      code: 'bad_key',
    });
    expect(getResponsesCompactionOpenAiError(parseOpenAIResponsesCompactionResponse({})) ?? null).toBeNull();
  });

  it('keeps output and usage as the provider sent them', () => {
    const response = parseOpenAIResponsesCompactionResponse({
      output: [{ type: 'compaction', content: 'summary' }],
      usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
    });
    expect(response.output).toEqual([{ type: 'compaction', content: 'summary' }]);
    expect(response.usage).toEqual({ prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 });
    expect(response.error).toBeUndefined();
  });
});

describe('OpenAIResponsesCompactionRequest', () => {
  it('counts instructions then input, joined with a newline', () => {
    const request = parseOpenAIResponsesCompactionRequest({
      model: 'gpt-5.1-codex-mini',
      instructions: 'Be brief.',
      input: [{ type: 'message', role: 'user', content: 'show main.go' }],
    });
    expect(request.getTokenCountMeta().combineText).toBe('"Be brief."\n[{"type":"message","role":"user","content":"show main.go"}]');
  });

  it('counts a JSON string instruction as its raw quoted bytes', () => {
    const request = parseOpenAIResponsesCompactionRequest({ model: 'm', instructions: 'Be brief.' });
    expect(request.getTokenCountMeta().combineText).toBe('"Be brief."');
  });

  it('counts nothing when neither member was sent', () => {
    expect(parseOpenAIResponsesCompactionRequest({ model: 'm' }).getTokenCountMeta().combineText).toBe('');
  });

  it('keeps the four raw bytes of an explicit null, which Go still counts', () => {
    // A json.RawMessage member holds `null` as four bytes, so len() > 0 and the
    // estimate covers them; only an absent member contributes nothing.
    const request = parseOpenAIResponsesCompactionRequest({ model: 'm', input: null });
    expect(request.getTokenCountMeta().combineText).toBe('null');
    expect(parseOpenAIResponsesCompactionRequest({ model: 'm' }).getTokenCountMeta().combineText).toBe('');
  });

  it('forwards the Codex parity members untouched and decodes reasoning', () => {
    const request = parseOpenAIResponsesCompactionRequest({
      model: 'm',
      previous_response_id: 'resp_1',
      service_tier: 'priority',
      tools: [{ type: 'web_search' }],
      parallel_tool_calls: false,
      reasoning: { effort: 'low', context: 'auto', mode: 3 },
      prompt_cache_key: 'pk-1',
      prompt_cache_retention: '24h',
      text: { format: { type: 'text' } },
    });
    expect(request.previous_response_id).toBe('resp_1');
    expect(request.service_tier).toBe('priority');
    expect(request.parallel_tool_calls).toBe(false);
    expect(request.tools).toEqual([{ type: 'web_search' }]);
    expect(request.prompt_cache_key).toBe('pk-1');
    expect(request.text).toEqual({ format: { type: 'text' } });
    expect(request.reasoning).toEqual({ effort: 'low', context: 'auto', mode: 3 });
  });

  it('leaves a reasoning member the JSON cannot reach unset', () => {
    expect(parseOpenAIResponsesCompactionRequest({ model: 'm', reasoning: 'high' }).reasoning).toBeUndefined();
    expect(parseOpenAIResponsesCompactionRequest({ model: 'm', reasoning: [] }).reasoning).toBeUndefined();
  });

  it('never streams and keeps the client model on an empty mapping', () => {
    const request = new OpenAIResponsesCompactionRequest();
    request.model = 'gpt-5.1-codex-mini';
    expect(request.isStream()).toBe(false);
    request.setModelName('');
    expect(request.model).toBe('gpt-5.1-codex-mini');
  });
});

describe('response DTO shapes', () => {
  it('describes an embeddings response the way an adaptor rebuilds it', () => {
    // relay/channel/ali/embedding.go builds Object/Data/Model plus the embedded Usage.
    const usage: Usage = { promptTokens: 7, totalTokens: 7 } as Usage;
    const response: EmbeddingResponse = {
      object: 'list',
      data: [{ object: 'embedding', index: 0, embedding: [0.1, 0.2] }],
      model: 'text-embedding-v3',
      usage,
    };
    expect(response.data[0].embedding).toEqual([0.1, 0.2]);
    expect(response.usage.promptTokens).toBe(7);
  });
});

/** `kitutil.UnmarshalJsonStr` over the embedding body: the declared members only, plus the parsed `input`. */
function parseEmbeddingRequestFromJson(text: string): EmbeddingRequest {
  const body = JSON.parse(text) as Record<string, unknown>;
  const request = new EmbeddingRequest();
  if (typeof body.model === 'string') request.model = body.model;
  // Input is `any`, so whatever the client sent is what the readers see.
  if (body.input !== undefined) request.input = body.input;
  if (typeof body.encoding_format === 'string') request.encoding_format = body.encoding_format;
  if (typeof body.dimensions === 'number') request.dimensions = body.dimensions;
  if (typeof body.user === 'string') request.user = body.user;
  for (const key of ['seed', 'temperature', 'top_p', 'frequency_penalty', 'presence_penalty'] as const) {
    if (typeof body[key] === 'number') request[key] = body[key];
  }
  return request;
}

/** `common.Unmarshal` for a realtime frame, decoded against the ported interfaces. */
function decodeRealtimeEvent(text: string): RealtimeEvent {
  return JSON.parse(text) as RealtimeEvent;
}
