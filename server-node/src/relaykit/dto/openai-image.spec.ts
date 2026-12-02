/**
 * Tests for `openai-image.ts`, `legacy-dalle-image.ts` and `openai-video.ts`.
 *
 * The cases come from the Go behaviour those files specify: the zero-value
 * round trip pinned by `openai_request_zero_value_test.go:332`, the `ImageCount`
 * bounds, the retired DALL·E validation sentences and price ratios, and
 * `SetProgressStr`'s `%`-trimmed `strconv.Atoi`.
 */

import {
  MAX_IMAGE_N,
  ImageRequest,
  marshalImageRequest,
  marshalImageResponse,
  parseImageRequest,
} from './openai-image';
import { legacyDallePriceRatio, normalizeLegacyDalleImageRequest } from './legacy-dalle-image';
import { VideoStatus, OpenAIVideoError, marshalOpenAIVideo, newOpenAIVideo } from './openai-video';

function requestFrom(json: string): ImageRequest {
  return parseImageRequest(JSON.parse(json));
}

describe('parseImageRequest', () => {
  it('keeps gpt-image-2.6 fields through a parse and marshal round trip', () => {
    const raw = `{"model":"gpt-image-2.6-flare","prompt":"p","complexity":"low","markup":{"image_url":"https://x/o.png"},"svg":{"model":"m"},"frame_count":2,"frame_duration_ms":0}`;
    expect(marshalImageRequest(requestFrom(raw))).toEqual(JSON.parse(raw));
  });

  it('keeps an explicit zero and false that Go marshals back to upstream', () => {
    const request = requestFrom(`{"model":"gpt-image-1","prompt":"p","n":0,"stream":false,"watermark":false}`);
    expect(request.n).toBe(0);
    expect(request.stream).toBe(false);
    expect(marshalImageRequest(request)).toEqual({
      model: 'gpt-image-1',
      prompt: 'p',
      n: 0,
      stream: false,
      watermark: false,
    });
  });

  it('collects undeclared members into extra and never serializes them', () => {
    const request = requestFrom(`{"model":"dall-e-3","prompt":"p","session_id":"s-1","n":2}`);
    expect(request.extra).toEqual({ session_id: 's-1' });
    expect(marshalImageRequest(request)).not.toHaveProperty('session_id');
  });

  it.each([
    ['-1', 'json: cannot unmarshal number -1 into Go value of type uint'],
    ['1.5', 'json: cannot unmarshal number 1.5 into Go value of type uint'],
    ['"42"', 'json: cannot unmarshal string into Go value of type uint'],
    ['true', 'json: cannot unmarshal bool into Go value of type uint'],
  ])('rejects an n that Go cannot read as uint: %s', (literal, message) => {
    expect(() => requestFrom(`{"model":"m","prompt":"p","n":${literal}}`)).toThrow(TypeError);
    expect(() => requestFrom(`{"model":"m","prompt":"p","n":${literal}}`)).toThrow(message);
  });

  it('treats a null n as the nil pointer Go leaves behind', () => {
    expect(requestFrom(`{"model":"m","prompt":"p","n":null}`).n).toBeUndefined();
  });

  it.each([
    ['1', 'json: cannot unmarshal number into Go value of type bool'],
    ['"true"', 'json: cannot unmarshal string into Go value of type bool'],
    ['[]', 'json: cannot unmarshal array into Go value of type bool'],
  ])('rejects a stream flag of %s, which encoding/json will not read as a bool', (literal, message) => {
    expect(() => requestFrom(`{"model":"m","prompt":"p","stream":${literal}}`)).toThrow(message);
  });

  it('reads the two boolean literals of a *bool stream flag', () => {
    expect(requestFrom(`{"model":"m","prompt":"p","stream":true}`).isStream()).toBe(true);
    expect(requestFrom(`{"model":"m","prompt":"p","stream":false}`).isStream()).toBe(false);
    expect(requestFrom(`{"model":"m","prompt":"p","stream":null}`).isStream()).toBe(false);
  });

  it('emits a raw member that the client sent as null, as RawMessage("null") does', () => {
    const request = requestFrom(`{"model":"m","prompt":"p","style":null}`);
    expect(marshalImageRequest(request)).toEqual({ model: 'm', prompt: 'p', style: null });
  });
});

describe('ImageRequest.imageCount', () => {
  it.each([
    ['omitted n', undefined, false, 1],
    ['zero n falls back to one', 0, false, 1],
    ['explicit n', 3, false, 3],
    ['provider n is ignored unless asked for', 2, false, 2],
    ['provider n wins when asked for', 2, true, 5],
  ] as [string, number | undefined, boolean, number][])('%s', (_name, n, useProvider, want) => {
    const request = new ImageRequest();
    request.n = n;
    request.billing_parameters = { n: 5 };
    expect(request.imageCount(useProvider)).toBe(want);
  });

  it('caps the resolved count at MaxImageN', () => {
    const request = new ImageRequest();
    request.n = MAX_IMAGE_N + 1;
    expect(() => request.imageCount(false)).toThrow('n must be an integer between 1 and 128');
  });

  it.each([
    ['zero with the provider parameters in use', 0, true, 'parameters.n must be an integer between 1 and 128'],
    ['above the cap', MAX_IMAGE_N + 1, false, 'parameters.n must be an integer between 1 and 128'],
  ] as [string, number, boolean, string][])('rejects a provider n that is %s', (_name, provided, useProvider, message) => {
    const request = new ImageRequest();
    request.billing_parameters = { n: provided };
    expect(() => request.imageCount(useProvider)).toThrow(message);
  });

  it('leaves a zero provider n alone while the top-level count is used', () => {
    const request = new ImageRequest();
    request.n = 2;
    request.billing_parameters = { n: 0 };
    expect(request.imageCount(false)).toBe(2);
  });
});

describe('ImageRequest.getTokenCountMeta', () => {
  it('carries the prompt, the fixed cap, the legacy ratio and n as separate ratios', () => {
    const request = requestFrom(`{"model":"dall-e-3","prompt":"a cat","size":"1024x1792","quality":"hd","n":2}`);
    expect(request.getTokenCountMeta()).toEqual({
      combineText: 'a cat',
      maxTokens: 1584,
      imagePriceRatio: 3,
      billingRatios: { n: 2 },
    });
  });

  it('defaults a missing n to one image', () => {
    const request = requestFrom(`{"model":"gpt-image-1","prompt":"p"}`);
    expect(request.getTokenCountMeta().billingRatios).toEqual({ n: 1 });
  });
});

describe('ImageRequest.setModelName', () => {
  it('ignores an empty name', () => {
    const request = requestFrom(`{"model":"dall-e-2","prompt":"p"}`);
    request.setModelName('');
    expect(request.model).toBe('dall-e-2');
    request.setModelName('gpt-image-1');
    expect(request.model).toBe('gpt-image-1');
  });
});

describe('marshalImageResponse', () => {
  it('always emits data and created, and metadata only when present', () => {
    expect(marshalImageResponse({ created: 1768488160 })).toEqual({ data: null, created: 1768488160 });
    expect(
      marshalImageResponse({
        data: [{ url: 'https://x/1.png', b64_json: '', revised_prompt: '' }],
        created: 0,
        metadata: { revid: 'r-1' },
      }),
    ).toEqual({
      data: [{ url: 'https://x/1.png', b64_json: '', revised_prompt: '' }],
      created: 0,
      metadata: { revid: 'r-1' },
    });
  });
});

describe('normalizeLegacyDalleImageRequest', () => {
  it('defaults the size and quality the retired models required', () => {
    const two = requestFrom(`{"model":"dall-e-2","prompt":"p"}`);
    normalizeLegacyDalleImageRequest(two);
    expect(two.size).toBe('1024x1024');
    expect(two.quality).toBe('');

    const three = requestFrom(`{"model":"dall-e-3","prompt":"p"}`);
    normalizeLegacyDalleImageRequest(three);
    expect(three.quality).toBe('standard');
    expect(three.size).toBe('1024x1024');
  });

  it.each([
    ['dall-e-2', '1024x1792', 'size must be one of 256x256, 512x512, or 1024x1024 for dall-e-2 or dall-e'],
    ['dall-e', '512x1024', 'size must be one of 256x256, 512x512, or 1024x1024 for dall-e-2 or dall-e'],
    ['dall-e-3', '256x256', 'size must be one of 1024x1024, 1024x1792 or 1792x1024 for dall-e-3'],
  ])('rejects a %s size of %s', (model, size, message) => {
    expect(() => normalizeLegacyDalleImageRequest(requestFrom(`{"model":"${model}","prompt":"p","size":"${size}"}`))).toThrow(
      message,
    );
  });

  it('leaves other models untouched', () => {
    const request = requestFrom(`{"model":"gpt-image-1","prompt":"p"}`);
    normalizeLegacyDalleImageRequest(request);
    expect(request.size).toBe('');
    expect(request.quality).toBe('');
  });
});

describe('legacyDallePriceRatio', () => {
  it.each([
    ['gpt-image-1', '', '', 1],
    ['dall-e-2', '256x256', '', 0.4],
    ['dall-e-2', '512x512', '', 0.45],
    ['dall-e-2', '1024x1024', '', 1],
    ['dall-e-2', '1024x1792', 'hd', 2],
    ['dall-e-3', '1024x1024', 'standard', 1],
    ['dall-e-3', '1024x1024', 'hd', 2],
    ['dall-e-3', '1024x1792', 'hd', 3],
    ['dall-e-3', '1792x1024', 'hd', 3],
    ['dall-e-3', '1792x1024', 'standard', 2],
  ] as [string, string, string, number][])('%s / %s / %s', (model, size, quality, want) => {
    const request = new ImageRequest();
    request.model = model;
    request.size = size;
    request.quality = quality;
    expect(legacyDallePriceRatio(request)).toBe(want);
  });
});

describe('OpenAIVideo', () => {
  it('starts as a queued video object', () => {
    const video = newOpenAIVideo();
    expect(video.object).toBe('video');
    expect(video.status).toBe(VideoStatus.Queued);
    expect(marshalOpenAIVideo(video)).toEqual({ id: '', object: 'video', model: '', status: 'queued', progress: 0, created_at: 0 });
  });

  it.each([
    ['45%', 45],
    ['45', 45],
    ['++45', 0],
    ['45%%', 0],
    ['99999999999999999999', 0],
    ['', 0],
  ] as [string, number][])('reads progress %s as %s', (text, want) => {
    const video = newOpenAIVideo();
    video.setProgressStr(text);
    expect(video.progress).toBe(want);
  });

  it('creates the metadata map on first use and keeps later writes', () => {
    const video = newOpenAIVideo();
    expect(video.metadata).toBeUndefined();
    video.setMetadata('size', '1024x1024');
    video.setMetadata('seconds', '8');
    expect(video.metadata).toEqual({ size: '1024x1024', seconds: '8' });
  });

  it('emits the error object and omits unset optional scalars', () => {
    const video = newOpenAIVideo();
    video.status = VideoStatus.Failed;
    video.completed_at = 0;
    video.expires_at = 1768488160;
    const error = new OpenAIVideoError();
    error.message = 'no frames';
    error.code = 'server_error';
    video.error = error;
    expect(marshalOpenAIVideo(video)).toEqual({
      id: '',
      object: 'video',
      model: '',
      status: 'failed',
      progress: 0,
      created_at: 0,
      expires_at: 1768488160,
      error: { message: 'no frames', code: 'server_error' },
    });
  });
});
