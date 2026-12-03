/**
 * `GeneralErrorResponse.ToMessage` and `TryToOpenAIError` against the original implementation's priority
 * chain.
 *
 * The chain is what a client sees when a provider answers with a body no
 * adaptor expected, so each link needs a case that shows it wins over the links
 * below it and a case that shows it is skipped when it carries nothing.
 */

import { generalErrorMessage, parseOpenAiError, tryToOpenAiError } from './error';
import { jsonType, memberJsonType, memberToString, objectMember } from '../kit/json';

describe('generalErrorMessage', () => {
  it('takes the message out of an OpenAI-format error object', () => {
    expect(generalErrorMessage({ error: { message: 'bad key', type: 'authentication_error' } })).toBe('bad key');
  });

  it('skips an error object without a message', () => {
    expect(generalErrorMessage({ error: { type: 'server_error' }, message: 'fallback' })).toBe('fallback');
  });

  it('skips an error object whose message is not a string', () => {
    // The original implementation cannot unmarshal that into types.OpenAIError, so the chain continues.
    expect(generalErrorMessage({ error: { message: 7 }, msg: 'seven' })).toBe('seven');
  });

  it('takes a plain string error', () => {
    expect(generalErrorMessage({ error: 'quota exceeded' })).toBe('quota exceeded');
    expect(generalErrorMessage({ error: '', message: 'next' })).toBe('next');
  });

  it('shows any other kind of error as its text', () => {
    expect(generalErrorMessage({ error: null })).toBe('null');
    expect(generalErrorMessage({ error: 500 })).toBe('500');
    expect(generalErrorMessage({ error: true })).toBe('true');
    expect(generalErrorMessage({ error: ['a', 'b'] })).toBe('["a","b"]');
  });

  it('ignores an absent error, which the original implementation has no bytes for', () => {
    expect(generalErrorMessage({ message: 'only a message' })).toBe('only a message');
    expect(generalErrorMessage({ error: undefined, message: 'undefined is absent' })).toBe('undefined is absent');
  });

  it('walks the field chain order', () => {
    expect(generalErrorMessage({ msg: 'from msg' })).toBe('from msg');
    expect(generalErrorMessage({ err: 'from err' })).toBe('from err');
    expect(generalErrorMessage({ error_msg: 'from error_msg' })).toBe('from error_msg');
    expect(generalErrorMessage({ detail: 'from detail' })).toBe('from detail');
    expect(generalErrorMessage({ header: { message: 'from header' } })).toBe('from header');
    expect(generalErrorMessage({ response: { error: { message: 'from response' } } })).toBe('from response');
    expect(generalErrorMessage({ message: '', msg: '', err: '', error_msg: '', detail: '' })).toBe('');
    expect(generalErrorMessage({})).toBe('');
  });

  it('prefers an earlier link even when a later one is set', () => {
    expect(generalErrorMessage({ message: 'first', msg: 'second', detail: 'third' })).toBe('first');
    expect(generalErrorMessage({ error_msg: 'fourth', header: { message: 'sixth' } })).toBe('fourth');
  });

  it('reads a field of the wrong type as absent', () => {
    // The original implementation would fail the whole decode here; the port keeps answering with text.
    expect(generalErrorMessage({ message: 7, msg: 'seven' })).toBe('seven');
    expect(generalErrorMessage({ header: 'not an object', detail: 'still here' })).toBe('still here');
  });
});

describe('tryToOpenAiError', () => {
  it('returns the parsed error only when it carries a message', () => {
    expect(tryToOpenAiError({ error: { message: 'no balance', type: 'insufficient_quota', code: 'x' } })).toEqual({
      message: 'no balance',
      type: 'insufficient_quota',
      param: '',
      code: 'x',
    });
    expect(tryToOpenAiError({ error: { type: 'rate_limit' } })).toBeNull();
    expect(tryToOpenAiError({ error: 'text' })).toBeNull();
    expect(tryToOpenAiError({ error: null })).toBeNull();
    expect(tryToOpenAiError({})).toBeNull();
  });

  it('keeps metadata as the parsed value and code as any', () => {
    const parsed = tryToOpenAiError({ error: { message: 'm', metadata: { gh_job_id: '1' }, code: 429 } });
    expect(parsed?.metadata).toEqual({ gh_job_id: '1' });
    expect(parsed?.code).toBe(429);
  });
});

describe('parseOpenAiError', () => {
  it('fails the way the struct decode fails on a wrong-typed field', () => {
    expect(parseOpenAiError('text')).toBeNull();
    expect(parseOpenAiError(['a'])).toBeNull();
    expect(parseOpenAiError({ message: 'ok', type: 7 })).toBeNull();
    expect(parseOpenAiError({ message: 'ok', param: {} })).toBeNull();
  });

  it('defaults the absent fields the way the original implementation leaves them', () => {
    expect(parseOpenAiError({ message: 'only a message' })).toEqual({ message: 'only a message', type: '', param: '', code: null });
    expect(parseOpenAiError({ message: 'explicit null code', code: null })).toEqual({
      message: 'explicit null code',
      type: '',
      param: '',
      code: null,
    });
  });
});

describe('json helpers', () => {
  it('names the kinds GetJsonType answers with', () => {
    expect(jsonType({})).toBe('object');
    expect(jsonType([])).toBe('array');
    expect(jsonType('a')).toBe('string');
    expect(jsonType(true)).toBe('boolean');
    expect(jsonType(null)).toBe('null');
    expect(jsonType(1)).toBe('number');
    expect(memberJsonType({ error: null }, 'error')).toBe('null');
    expect(memberJsonType({}, 'error')).toBe('unknown');
    expect(memberJsonType('not an object', 'error')).toBe('unknown');
  });

  it('treats a null member as missing, as ObjectMember returns nil', () => {
    expect(objectMember({ a: null }, 'a')).toBeUndefined();
    expect(objectMember({ a: 1 }, 'a')).toBe(1);
  });

  it('decodes a string member and keeps others as text, as JsonRawMessageToString does', () => {
    expect(memberToString({ a: '"quoted"' }, 'a')).toBe('"quoted"');
    expect(memberToString({ a: 1 }, 'a')).toBe('1');
    expect(memberToString({ a: null }, 'a')).toBe('');
    expect(memberToString({}, 'a')).toBe('');
  });
});
