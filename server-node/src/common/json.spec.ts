/**
 * `common/json.go` — the host's single door to the JSON engine. Option values
 * and stored payloads are compared as text, so the escaping, the map key order
 * and the errors are asserted as written output.
 */

import { marshal, unmarshal } from './json';

describe('marshal', () => {
  it('escapes the runes encoding/json escapes', () => {
    expect(marshal({ q: '<a>&' })).toBe('{"q":"\\u003ca\\u003e\\u0026"}');
    expect(marshal('<plain>')).toBe('"\\u003cplain\\u003e"');
    // U+2028 and U+2029 are legal raw inside a Go JSON string, so they stay raw.
    expect(marshal({ q: '\u2028\u2029' })).toBe('{"q":"\u2028\u2029"}');
  });

  it('sorts map keys only when asked to', () => {
    const value = { b: 1, a: { y: 2, x: [3, { n: 1, m: 2 }] } };
    expect(marshal(value)).toBe('{"b":1,"a":{"y":2,"x":[3,{"n":1,"m":2}]}}');
    expect(marshal(value, true)).toBe('{"a":{"x":[3,{"m":2,"n":1}],"y":2},"b":1}');
  });

  it('fails where Go json.Marshal fails', () => {
    expect(() => marshal(() => 1)).toThrow(TypeError);
    expect(() => marshal(undefined)).toThrow(TypeError);
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() => marshal(cyclic)).toThrow(TypeError);
  });

  it('writes the values a settings row holds', () => {
    expect(marshal({ modes: { 'm/a': 'p*1', 'm/b': 'a<b' } }, true)).toBe(
      '{"modes":{"m/a":"p*1","m/b":"a\\u003cb"}}',
    );
    expect(marshal(['a', 'b'])).toBe('["a","b"]');
    expect(marshal(null)).toBe('null');
  });
});

describe('unmarshal', () => {
  it('parses a document and reports a syntax error', () => {
    expect(unmarshal('{"a":[1,2],"b":null}')).toEqual({ a: [1, 2], b: null });
    expect(unmarshal('null')).toBeNull();
    expect(() => unmarshal('{')).toThrow(SyntaxError);
    expect(() => unmarshal('{"a":1}{"b":2}')).toThrow(SyntaxError);
  });
});
