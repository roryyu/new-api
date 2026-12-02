/**
 * The lenient scalars against Go's `encoding/json` behaviour.
 *
 * The four accepted `IntValue` inputs are transcribed from
 * `relaykit/dto/values_test.go`. The rest follows from the standard library
 * itself: `literalStore` ignores `null` for a primitive target (go1.26.0,
 * src/encoding/json/decode.go:904 — "otherwise, ignore null for
 * primitives/string"), so every one of the three keeps its zero value, and the
 * rejection text is `UnmarshalTypeError.Error()` without a struct or field,
 * `json: cannot unmarshal <kind> into Go value of type <type>` (decode.go:139).
 */

import { toBoolValue, toIntValue, toStringValue } from './values';

describe('toStringValue', () => {
  it('keeps a string and takes a number as its text', () => {
    expect(toStringValue('abc')).toBe('abc');
    expect(toStringValue('')).toBe('');
    expect(toStringValue(42)).toBe('42');
    expect(toStringValue(-1.5)).toBe('-1.5');
  });

  it('takes null as the empty string, because encoding/json ignores it', () => {
    expect(toStringValue(null)).toBe('');
  });

  it('fails like encoding/json on the kinds a string cannot hold', () => {
    expect(() => toStringValue(true)).toThrow('json: cannot unmarshal bool into Go value of type string');
    expect(() => toStringValue({})).toThrow('json: cannot unmarshal object into Go value of type string');
    expect(() => toStringValue([1])).toThrow('json: cannot unmarshal array into Go value of type string');
  });
});

describe('toIntValue', () => {
  // The truth table from relaykit/dto/values_test.go.
  it.each([
    { name: 'integer', input: 1768488160, expected: 1768488160 },
    { name: 'float', input: 1786588600.0, expected: 1786588600 },
    { name: 'scientific', input: 1.76848816e9, expected: 1768488160 },
    { name: 'string integer', input: '42', expected: 42 },
  ])('$name', ({ input, expected }) => {
    expect(toIntValue(input)).toBe(expected);
  });

  it('truncates toward zero as Go int(f) does', () => {
    expect(toIntValue(42.9)).toBe(42);
    expect(toIntValue(-42.9)).toBe(-42);
  });

  it('takes null as zero', () => {
    expect(toIntValue(null)).toBe(0);
  });

  it('reports Atoi failures for a string that is not an integer', () => {
    expect(() => toIntValue('1.5')).toThrow('strconv.Atoi: parsing "1.5": invalid syntax');
    expect(() => toIntValue('abc')).toThrow('strconv.Atoi: parsing "abc": invalid syntax');
    expect(() => toIntValue('')).toThrow('strconv.Atoi: parsing "": invalid syntax');
    expect(() => toIntValue('99999999999999999999')).toThrow('strconv.Atoi: parsing "99999999999999999999": value out of range');
  });

  it('accepts the int64 bounds Go parses into', () => {
    expect(toIntValue('9223372036854775807')).toBe(9223372036854775807);
    expect(toIntValue('-9223372036854775808')).toBe(-9223372036854775808);
    expect(toIntValue('+42')).toBe(42);
  });

  it('falls through to the string attempt for a kind that is not a number', () => {
    expect(() => toIntValue(true)).toThrow('json: cannot unmarshal bool into Go value of type string');
    expect(() => toIntValue({})).toThrow('json: cannot unmarshal object into Go value of type string');
  });
});

describe('toBoolValue', () => {
  it('takes a boolean and the two words', () => {
    expect(toBoolValue(true)).toBe(true);
    expect(toBoolValue(false)).toBe(false);
    expect(toBoolValue('true')).toBe(true);
    expect(toBoolValue('false')).toBe(false);
  });

  it('takes null as false', () => {
    expect(toBoolValue(null)).toBe(false);
  });

  it('reports the target type of the attempt that finally fails', () => {
    // A word that is neither true nor false can only fail as a bool.
    expect(() => toBoolValue('yes')).toThrow('json: cannot unmarshal string into Go value of type bool');
    // A number never reaches the bool attempt: the string attempt fails first.
    expect(() => toBoolValue(1)).toThrow('json: cannot unmarshal number into Go value of type string');
    expect(() => toBoolValue([])).toThrow('json: cannot unmarshal array into Go value of type string');
  });
});
