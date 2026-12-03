/**
 * The small value helpers.
 *
 * `interface2String` is what the protocol readers call when a provider sent a
 * scalar where a string was expected, so its answer per JSON kind is the text
 * that ends up in an upstream request. The original implementation's `%v` fallback for a map or slice
 * prints `{k:v}` / `[a b]`, which no client expects; that branch is left as
 * JavaScript's own text and is only reachable for a body that put an object or
 * array in a scalar slot.
 */

/** `Interface2String`. */
export function interface2String(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    // The original implementation decodes every JSON number into float64, and `FormatFloat('f', -1, 64)`
    // is the shortest form that round-trips without exponent notation.
    return toGoFloatText(value);
  }
  return String(value);
}

/** The shortest decimal that round-trips, written out instead of `1e+21`. */
export function toGoFloatText(value: number): string {
  if (!Number.isFinite(value)) return String(value);
  const shortest = String(value);
  // An exponent form still round-trips; expand it the way 'f' does.
  if (!shortest.includes('e') && !shortest.includes('.')) {
    // The original implementation prints a whole float64 with `FormatFloat` as `1e+09` only above 1e21;
    // below that the plain digits are already the shortest 'f' form.
    return Math.abs(value) < 1e21 ? shortest : value.toFixed(0);
  }
  if (!shortest.includes('e')) return shortest;
  return expandExponential(value);
}

function expandExponential(value: number): string {
  const [digits, exponentText] = String(value).split('e');
  const exponent = Number(exponentText);
  const negative = value < 0;
  const unsigned = digits.replace('-', '');
  const [integerPart, fractionPart = ''] = unsigned.split('.');
  const allDigits = integerPart + fractionPart;
  const point = integerPart.length + exponent;
  let result: string;
  if (point <= 0) {
    result = `0.${'0'.repeat(-point)}${allDigits}`;
  } else if (point >= allDigits.length) {
    result = `${allDigits}${'0'.repeat(point - allDigits.length)}`;
  } else {
    result = `${allDigits.slice(0, point)}.${allDigits.slice(point)}`;
  }
  return negative ? `-${result}` : result;
}

/**
 * `String2Int`: the original implementation calls `strconv.Atoi` and returns zero when it reports any
 * error, so a value outside int64 is zero here too, not a clamped number.
 */
export function string2Int(value: string): number {
  if (!/^[-+]?\d+$/.test(value)) return 0;
  const parsed = BigInt(value);
  if (parsed < -9223372036854775808n || parsed > 9223372036854775807n) return 0;
  return Number(parsed);
}

/** `GetTimestamp`: the current Unix second. */
export function getTimestamp(): number {
  return Math.floor(Date.now() / 1000);
}
