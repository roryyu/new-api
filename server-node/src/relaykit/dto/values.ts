/**
 * The three lenient JSON scalars.
 *
 * Providers answer the same field as a string, a number, or a boolean depending
 * on the route and the day, and a strict decode would drop the value. The original implementation models
 * that with `StringValue`, `IntValue`, and `BoolValue` custom unmarshalers; the
 * acceptance order and the failure each of them reports is what a client ends up
 * seeing, so it is reproduced here.
 *
 * `null` is a no-op for `encoding/json`: each of the three keeps its zero value
 * without an error. Two documented divergences:
 *
 * - the original implementation decodes a number into `json.Number`, which keeps the literal as written
 *   (`1.76848816E9`), while `JSON.parse` yields a number whose text is
 *   normalised (`1768488160`). Same value, different spelling in a re-marshalled
 *   request.
 * - the original implementation's `int` is 64-bit and its `float64` path is exact only to 53 bits, so a
 * number beyond `Number.MAX_SAFE_INTEGER` can already be rounded on the original implementation
 * side as well. The range check here is the original implementation's int64 bound, not 2^53.
 */

/** `encoding/json`'s wording, which these errors carry into a relay failure. */
export function cannotUnmarshal(value: unknown, goType: string): TypeError {
  return new TypeError(`json: cannot unmarshal ${describeJsonKind(value)} into Go value of type ${goType}`);
}

function describeJsonKind(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  switch (typeof value) {
    case 'object':
      return 'object';
    case 'number':
      return 'number';
    case 'boolean':
      return 'bool';
    case 'string':
      return 'string';
    default:
      return String(value);
  }
}

/** `StringValue`: take a string as itself, a number as its text, and fail like `encoding/json` on anything else. */
export function toStringValue(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return String(value);
  throw cannotUnmarshal(value, 'string');
}

const INT64_MIN = -9223372036854775808n;
const INT64_MAX = 9223372036854775807n;

/**
 * `IntValue`: an integer as itself, a float truncated toward zero (`int(f)`),
 * or a decimal string parsed by `strconv.Atoi`.
 */
export function toIntValue(value: unknown): number {
  if (value === null || value === undefined) return 0;
  if (typeof value === 'number') return Math.trunc(value);
  if (typeof value !== 'string') throw cannotUnmarshal(value, 'string');
  if (!/^[-+]?\d+$/.test(value)) {
    throw new TypeError(`strconv.Atoi: parsing "${value}": invalid syntax`);
  }
  const parsed = BigInt(value);
  if (parsed < INT64_MIN || parsed > INT64_MAX) {
    throw new TypeError(`strconv.Atoi: parsing "${value}": value out of range`);
  }
  return Number(parsed);
}

/** `BoolValue`: a boolean as itself, or the strings `true` and `false`. */
export function toBoolValue(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === 'boolean') return value;
  if (typeof value !== 'string') throw cannotUnmarshal(value, 'string');
  if (value === 'true') return true;
  if (value === 'false') return false;
  throw cannotUnmarshal(value, 'bool');
}
