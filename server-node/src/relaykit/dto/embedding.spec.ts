/**
 * Tests for `embedding.ts` — the port of `relaykit/dto/embedding.go`.
 *
 * `GetTokenCountMeta` (embedding.go:35-67) is the money path: an embedding input
 * may mix bare strings with chat-style parts, and Go counts a text part as text
 * and an image or video part as a file, in that order joined with `\n`. The rest
 * of the file is the tag contract of embedding.go:22-33, which decides what an
 * OpenAI-compatible upstream sees after `ConvertEmbeddingRequest` returns the
 * request struct itself (relay/channel/siliconflow/adaptor.go:119).
 */

import { Base64FileSource, UrlFileSource } from '../types/file-source';
import { fileMetaIsUrl, FileType, type FileMeta } from '../types/request-meta';
import { EmbeddingRequest, marshalEmbeddingRequest, parseEmbeddingRequest } from './embedding';
import { MEDIA_CONTENT_FIELDS, MediaContent } from './openai-request';
import { decodeDto, marshalDto } from './marshal';

/**
 * The two passes the relay makes: `common.Unmarshal` into `dto.EmbeddingRequest`,
 * then `kitutil.Marshal` of that struct back out. A field Go never filled keeps
 * its zero value, so an untagged `string` still serializes as "".
 */
function roundTrip(body: Record<string, unknown>): Record<string, unknown> {
  return marshalEmbeddingRequest(parseEmbeddingRequest(body));
}

describe('EmbeddingRequest.getTokenCountMeta', () => {
  // Transcribed from TestEmbeddingTokenCountMetaCountsChatStyleParts
  // (token_count_meta_test.go:102-118): the exact combined text and file list.
  it('counts chat-style parts like chat message content', () => {
    const imageData = 'data:image/png;base64,iVBORw0KGgo=';
    const request = parseEmbeddingRequest({
      model: 'm',
      input: [
        'a cat',
        { type: 'text', text: 'on a mat' },
        { type: 'image_url', image_url: { url: imageData, detail: 'low' } },
        { type: 'video_url', video_url: { url: 'https://example.com/cat.mp4' } },
      ],
    });

    const meta = request.getTokenCountMeta();
    expect(meta.combineText).toBe('a cat\non a mat');
    expect(meta.files).toEqual([
      { fileType: FileType.Image, source: new Base64FileSource(imageData, ''), detail: 'low' },
      { fileType: FileType.Video, source: new UrlFileSource('https://example.com/cat.mp4') },
    ]);
  });

  it.each([
    // embedding.go:79-96 ParseInput: only string members count, and a shape that
    // is neither a string nor a list yields nothing.
    ['a single string', 'hello', ['hello']],
    ['a list of strings', ['one', 'two'], ['one', 'two']],
    ['a list with non-string members', ['a', 7, null, ['nested'], 'b'], ['a', 'b']],
    ['an empty list', [], []],
    ['an object (neither string nor []any)', { text: 'hi' }, []],
    ['a number', 7, []],
    ['a boolean', true, []],
  ])('parseInput over %s yields exactly the strings', (_name, input, want) => {
    const request = parseEmbeddingRequest({ model: 'm', input });
    expect(request.parseInput()).toEqual(want);
    expect(request.getTokenCountMeta().combineText).toBe(want.join('\n'));
  });

  it('has no text at all when input is absent', () => {
    // embedding.go:80-82: a nil interface returns an empty slice, not ["null"].
    const request = new EmbeddingRequest();
    expect(request.parseInput()).toEqual([]);
    expect(request.getTokenCountMeta()).toEqual({ combineText: '', files: [] });
  });

  it('collects a text part even when its neighbours are not objects', () => {
    // embedding.go:42 skips anything that is not an object before Any2Type, while
    // :89-93 has already taken every string member of the list.
    const request = parseEmbeddingRequest({ model: 'm', input: [{ type: 'text', text: 'on a mat' }, 7, ['nested']] });
    expect(request.getTokenCountMeta()).toEqual({ combineText: 'on a mat', files: [] });
  });

  it.each([
    // embedding.go:49-60 has branches only for text, image_url and video_url.
    ['an input_audio part', [{ type: 'input_audio', input_audio: { data: 'QUJD', format: 'mp3' } }]],
    ['a file part', [{ type: 'file', file: { file_data: 'QUJD' } }]],
    ['an unknown part type', [{ type: 'thing_with_no_branch' }]],
    ['a part whose type is missing', [{ text: 'no type member' }]],
    ['a part whose type is not a string', [{ type: 7, text: 'seven' }]],
  ])('contributes nothing for %s', (_name, input) => {
    expect(parseEmbeddingRequest({ model: 'm', input }).getTokenCountMeta()).toEqual({ combineText: '', files: [] });
  });

  it.each([
    // MediaContent.ToFileSource is nil for an empty url (openai_request.go:596,618),
    // so neither text nor a file is recorded.
    ['image_url', [{ type: 'image_url', image_url: { url: '' } }]],
    ['video_url', [{ type: 'video_url', video_url: { url: '' } }]],
    ['image_url with no media member', [{ type: 'image_url' }]],
    ['video_url with no media member', [{ type: 'video_url' }]],
    ['image_url whose media member is null', [{ type: 'image_url', image_url: null }]],
    ['image_url whose media member is a number', [{ type: 'image_url', image_url: 7 }]],
  ])('drops a %s part that carries no url', (_name, input) => {
    expect(parseEmbeddingRequest({ model: 'm', input }).getTokenCountMeta()).toEqual({ combineText: '', files: [] });
  });

  it('reads an http(s) image url as a URL source and inline data as base64', () => {
    // types.NewFileSourceFromData (openai_request.go:599) decides how the file is
    // later fetched, so the kind recorded here is a billing-relevant fact.
    const request = parseEmbeddingRequest({
      model: 'm',
      input: [
        { type: 'image_url', image_url: { url: 'https://example.com/cat.png' } },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
      ],
    });
    const files = request.getTokenCountMeta().files as FileMeta[];
    expect(files.map(fileMetaIsUrl)).toEqual([true, false]);
    expect(files[0].source.getRawData()).toBe('https://example.com/cat.png');
    expect(files[1].source.getRawData()).toBe('data:image/png;base64,AAAA');
  });

  it('keeps the declared order of texts before files', () => {
    // ParseInput runs first (embedding.go:36), then the part loop appends (:41-61),
    // so a trailing text part still lands after the leading bare strings.
    const request = parseEmbeddingRequest({
      model: 'm',
      input: ['first', { type: 'image_url', image_url: { url: 'https://x/y.png' } }, { type: 'text', text: 'last' }],
    });
    expect(request.getTokenCountMeta().combineText).toBe('first\nlast');
  });

  it('accepts a MediaContent instance, the shape the converters produce', () => {
    // embedding.go:42 requires map[string]any, so a typed instance contributes
    // nothing; only JSON-parsed members can become parts.
    const request = new EmbeddingRequest();
    request.input = [new MediaContent({ type: 'text', text: 'from a converter' })];
    expect(request.getTokenCountMeta().combineText).toBe('');
  });
});

describe('the EmbeddingRequest wire contract', () => {
  it.each([
    // Absent fields land on their Go zero values: untagged strings always write,
    // `omitempty` scalars drop, and `input` has no omitempty, so it writes too.
    [{ model: 'text-embedding-3-small', input: 'hi' }, { model: 'text-embedding-3-small', input: 'hi' }],
    // An explicit zero/false-ish value must reach the provider.
    [
      { model: 'm', input: '', dimensions: 0, seed: 0, temperature: 0, top_p: 0 },
      { model: 'm', input: '', dimensions: 0, seed: 0, temperature: 0, top_p: 0 },
    ],
    // "" for input is a present `any` holding an empty string; a null decodes into
    // a nil interface, which an untagged `any` still writes as null.
    [{ model: 'm', input: '' }, { model: 'm', input: '' }],
    [{ model: 'm', input: null }, { model: 'm', input: null }],
    [
      {
        model: 'm',
        input: ['a', 'b'],
        encoding_format: 'float',
        dimensions: 256,
        user: 'u-1',
        seed: 42,
        temperature: 0.5,
        top_p: 0.9,
        frequency_penalty: -1,
        presence_penalty: 1,
      },
      {
        model: 'm',
        input: ['a', 'b'],
        encoding_format: 'float',
        dimensions: 256,
        user: 'u-1',
        seed: 42,
        temperature: 0.5,
        top_p: 0.9,
        frequency_penalty: -1,
        presence_penalty: 1,
      },
    ],
  ])('re-marshals %j to %j', (body, want) => {
    expect(roundTrip(body)).toEqual(want);
  });

  it('writes the untagged model as an empty string when the client omitted it', () => {
    // embedding.go:23 has no omitempty, unlike EncodingFormat/User at :25,:27.
    const result = roundTrip({ input: 'hi' });
    expect(result).toEqual({ model: '', input: 'hi' });
  });

  it('drops an empty encoding_format and user rather than sending them', () => {
    expect(roundTrip({ model: 'm', input: 'i', encoding_format: '', user: '' })).toEqual({
      model: 'm',
      input: 'i',
    });
  });

  it('filters undeclared members out of the outbound request', () => {
    // A plain struct decode has nowhere to put a member the type does not declare,
    // so a client `engine` or `truncate` never reaches an OpenAI-format upstream.
    expect(roundTrip({ model: 'm', input: 'i', engine: 'private', truncate: 'none' })).toEqual({
      model: 'm',
      input: 'i',
    });
  });

  it('does not filter inside the `any` input, which Go forwards untouched', () => {
    // Input is `any` (embedding.go:24): whatever JSON.parse produced is what the
    // provider gets, private members included.
    const request = parseEmbeddingRequest({ model: 'm', input: [{ type: 'text', text: 'a', cache_control: { type: 'ephemeral' } }] });
    expect(marshalEmbeddingRequest(request).input).toEqual([
      { type: 'text', text: 'a', cache_control: { type: 'ephemeral' } },
    ]);
  });

  it('leaves a wrongly typed scalar at the Go zero value instead of failing', () => {
    // encoding/json records the type error and the host keeps decoding past it, so
    // Dimensions/Seed stay nil rather than throwing.
    const request = parseEmbeddingRequest({ model: 'm', input: 'i', dimensions: 'small', seed: 'abc', user: 7 });
    expect(request.dimensions).toBeUndefined();
    expect(request.seed).toBeUndefined();
    expect(request.user).toBe('');
  });
});

describe('EmbeddingRequest transport and model mapping', () => {
  it('never streams', () => {
    // embedding.go:69-71 returns false regardless of the request.
    expect(new EmbeddingRequest().isStream()).toBe(false);
    expect(parseEmbeddingRequest({ model: 'm', input: 'i', stream: true }).isStream()).toBe(false);
  });

  it('keeps the client model when the mapping is empty', () => {
    // embedding.go:73-77: `if modelName != ""`.
    const request = parseEmbeddingRequest({ model: 'text-embedding-3-small', input: 'i' });
    request.setModelName('');
    expect(request.model).toBe('text-embedding-3-small');
    request.setModelName('text-embedding-ada-002');
    expect(request.model).toBe('text-embedding-ada-002');
  });

  it('prices the mapped model without changing the counted text', () => {
    // SetModelName runs before counting, and CombineText is unaffected by it.
    const request = new EmbeddingRequest();
    request.input = ['a cat', 'a dog'];
    request.setModelName('vendor-embedding');
    expect(request.getTokenCountMeta().combineText).toBe('a cat\na dog');
  });
});

describe('MediaContent read through its declared keys', () => {
  it('drops members the media protocol does not declare', () => {
    // openai_request.go:516-525 declares seven keys; Anything else is dropped by
    // the typed decode, which is what embedding.ts:109-130 mirrors.
    expect(
      decodeDto(MEDIA_CONTENT_FIELDS, {
        type: 'image_url',
        image_url: { url: 'https://x/c.png', detail: 'high' },
        cache_control: { type: 'ephemeral' },
        private: 'drop-me',
      }),
    ).toEqual({
      type: 'image_url',
      image_url: { url: 'https://x/c.png', detail: 'high' },
      cache_control: { type: 'ephemeral' },
    });
  });

  it('marshals a parsed part with only the keys Go would send', () => {
    // Type has no omitempty; Text/media members do, so an unset one vanishes.
    expect(
      marshalDto(
        MEDIA_CONTENT_FIELDS,
        decodeDto(MEDIA_CONTENT_FIELDS, { type: 'text', text: 'a', image_url: null }),
      ),
    ).toEqual({ type: 'text', text: 'a' });
  });
});
