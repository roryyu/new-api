/**
 * Minimal `fmt` compatibility for log and audit strings, so a line written
 * by the Node gateway reads exactly like one written by the historical the original implementation
 * gateway.
 */

/** Format a float64 the way the original implementation's `%g` does with default (shortest) precision. */
export function formatGoFloat(value: number): string {
  if (Number.isNaN(value)) return 'NaN';
  if (value === Infinity) return '+Inf';
  if (value === -Infinity) return '-Inf';
  if (value === 0) return Object.is(value, -0) ? '-0' : '0';

  const exponent = Math.floor(Math.log10(Math.abs(value)));
  // The original implementation switches to %e when the decimal exponent is < -4 or >= 21.
  if (exponent < -4 || exponent >= 21) {
    return value.toExponential().replace(/e([+-])(\d)$/, 'e$10$2');
  }
  return String(value);
}

/** Format an integer the way the original implementation's `%d` does. */
export function formatGoInt(value: number): string {
  return String(Math.trunc(value));
}

/**
 * Format a decoded JSON value the way the original implementation's `fmt.Sprint` prints the `any` it
 * holds, because `has(source, substr)` compares against that text. Maps sort
 * their keys and slices print inside brackets, exactly as the original implementation gateway does.
 */
export function formatGoValue(value: unknown): string {
  if (value === null || value === undefined) return '<nil>';
  if (typeof value === 'string') return value;
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') return formatGoFloat(value);
  if (typeof value === 'bigint') return value.toString();
  if (Array.isArray(value)) return `[${value.map(formatGoValue).join(' ')}]`;
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    return `map[${entries.map(([key, item]) => `${key}:${formatGoValue(item)}`).join(' ')}]`;
  }
  return String(value);
}

/** The shortest the original implementation type name for a decoded value, used in `%!d`-style complaints. */
function goTypeName(value: unknown): string {
  if (value === null || value === undefined) return '<nil>';
  switch (typeof value) {
    case 'string':
      return 'string';
    case 'boolean':
      return 'bool';
    case 'bigint':
      return 'int64';
    case 'number':
      return Number.isInteger(value) ? 'int' : 'float64';
    default:
      return Array.isArray(value) ? '[]interface' : 'map';
  }
}

function quoteGo(value: string): string {
  let out = '"';
  for (const char of value) {
    const code = char.codePointAt(0) as number;
    switch (char) {
      case '"':
        out += '\\"';
        continue;
      case '\\':
        out += '\\\\';
        continue;
      case '\n':
        out += '\\n';
        continue;
      case '\r':
        out += '\\r';
        continue;
      case '\t':
        out += '\\t';
        continue;
    }
    // The original implementation escapes everything unicode.IsPrint rejects.
    if (/[\p{Cc}\p{Cf}\p{Cs}]/u.test(char)) {
      if (code < 0x100) out += `\\x${code.toString(16).padStart(2, '0')}`;
      else if (code < 0x10000) out += `\\u${code.toString(16).padStart(4, '0')}`;
      else out += `\\U${code.toString(16).padStart(8, '0')}`;
      continue;
    }
    out += char;
  }
  return `${out}"`;
}

/**
 * The original implementation's `%f`: fixed notation, six digits by default, never exponential. Above
 * 1e21 JavaScript's `toFixed` would switch to exponential, so the decimal point
 * is shifted across the digit string instead; no log line in this codebase
 * reaches that magnitude.
 */
function formatFixed(value: number, precision: number): string {
  if (Number.isNaN(value)) return 'NaN';
  if (value === Infinity) return '+Inf';
  if (value === -Infinity) return '-Inf';
  if (Math.abs(value) < 1e21) return value.toFixed(precision);

  const sign = value < 0 ? '-' : '';
  const [mantissa, exponentText] = Math.abs(value).toExponential().split('e');
  const exponent = Number(exponentText);
  const digits = mantissa.replace('.', '');
  if (exponent >= digits.length - 1) {
    const zeros = exponent - (digits.length - 1);
    return `${sign}${digits}${'0'.repeat(zeros)}.${'0'.repeat(precision)}`;
  }
  const cut = exponent + 1;
  return `${sign}${digits.slice(0, cut)}.${digits.slice(cut).padEnd(precision, '0')}`;
}

interface Spec {
  flags: string;
  width: string;
  precision: number | null;
}

const VERB =
  /%(?:\[([0-9]+)\])?([-+ #0]*)([0-9]*)(?:\.([0-9]+))?([sdvqoxXgGtfeEaA%])/g;

/**
 * `fmt.Sprintf` for the verbs this codebase's log catalog uses (`%s %d %q %v
 * %+v %f %.Nf %g %t`), plus width, flags, explicit argument indexes, and the original implementation's
 * own `%!d(MISSING)` / `%!(EXTRA ...)` markers so an argument mismatch is
 * visible in the log rather than silent. Objects here are plain JSON, so `%+v`
 * prints like `%v`.
 */
export function sprintf(format: string, ...args: unknown[]): string {
  if (format === '') return '';
  let out = '';
  let last = 0;
  let next = 0;
  VERB.lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = VERB.exec(format)) !== null) {
    out += format.slice(last, match.index);
    last = VERB.lastIndex;
    const [, index, flagText, widthText, precisionText, verb] = match;
    if (verb === '%') {
      out += '%';
      continue;
    }
    const spec: Spec = { flags: flagText, width: widthText, precision: precisionText === undefined ? null : Number(precisionText) };

    let value: unknown;
    if (index !== undefined) {
      const position = Number(index) - 1;
      if (position < 0 || position >= args.length) {
        out += missing(verb, spec);
        continue;
      }
      value = args[position];
    } else if (next < args.length) {
      value = args[next++];
    } else {
      out += missing(verb, spec);
      continue;
    }
    out += pad(applyVerb(verb, spec, value), spec);
  }
  out += format.slice(last);

  // The original implementation reports surplus arguments instead of dropping them.
  const extra = args.slice(next);
  if (extra.length > 0) {
    out += ` %!(EXTRA ${extra.map((arg) => `${goTypeName(arg)}=${formatGoValue(arg)}`).join(', ')})`;
  }
  return out;
}

function missing(verb: string, spec: Spec): string {
  return `%${spec.flags}${spec.width}${verb}(MISSING)`;
}

function applyVerb(verb: string, spec: Spec, value: unknown): string {
  const plus = spec.flags.includes('+');
  const alternate = spec.flags.includes('#');
  switch (verb) {
    case 's': {
      if (typeof value === 'string') return spec.precision === null ? value : value.slice(0, spec.precision);
      if (value === null || value === undefined) return '%!s(<nil>)';
      if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
        return formatGoValue(value);
      }
      return `%!s(${goTypeName(value)}=${formatGoValue(value)})`;
    }
    case 'd': {
      if (typeof value === 'bigint') return (plus && value >= 0n ? '+' : '') + value.toString();
      if (typeof value !== 'number') return `%!d(${goTypeName(value)}=${formatGoValue(value)})`;
      const integer = Math.trunc(value);
      return (plus && integer >= 0 ? '+' : '') + String(integer);
    }
    case 'b':
    case 'o':
    case 'x':
    case 'X': {
      if (typeof value !== 'number' && typeof value !== 'bigint') {
        return `%!${verb}(${goTypeName(value)}=${formatGoValue(value)})`;
      }
      const negative = value < 0;
      const digits = (negative ? -BigInt(value) : BigInt(value)).toString(verb === 'b' ? 2 : verb === 'o' ? 8 : 16);
      const text = verb === 'x' ? digits : verb === 'X' ? digits.toUpperCase() : digits;
      const prefix = alternate && (verb === 'x' || verb === 'X') ? (verb === 'X' ? '0X' : '0x') : '';
      const sign = negative ? '-' : plus ? '+' : '';
      return `${sign}${prefix}${text}`;
    }
    case 'q':
      if (typeof value === 'string') return quoteGo(value);
      if (typeof value === 'number') return `'${String.fromCodePoint(Math.trunc(value))}'`;
      return `%!q(${goTypeName(value)}=${formatGoValue(value)})`;
    case 't':
      if (typeof value !== 'boolean') return `%!t(${goTypeName(value)}=${formatGoValue(value)})`;
      return value ? 'true' : 'false';
    case 'v':
      return formatGoValue(value);
    case 'g':
    case 'G':
    case 'a':
    case 'A': {
      if (typeof value !== 'number') return `%!${verb.toLowerCase()}(${goTypeName(value)}=${formatGoValue(value)})`;
      const text = formatGoFloat(value);
      return verb === 'G' || verb === 'A' ? text.toUpperCase() : text;
    }
    case 'e':
    case 'E': {
      if (typeof value !== 'number') return `%!${verb.toLowerCase()}(${goTypeName(value)}=${formatGoValue(value)})`;
      const text = value.toExponential(spec.precision ?? 6).replace(/e([+-])(\d)$/, 'e$10$2');
      return verb === 'E' ? text.toUpperCase() : text;
    }
    case 'f':
    case 'F': {
      if (typeof value !== 'number') return `%!${verb.toLowerCase()}(${goTypeName(value)}=${formatGoValue(value)})`;
      const text = formatFixed(value, spec.precision ?? 6);
      return plus && value >= 0 ? `+${text}` : text;
    }
    case 'I':
    case 'U':
      return formatGoValue(value);
    default:
      return `%!${verb}(${goTypeName(value)}=${formatGoValue(value)})`;
  }
}

function pad(text: string, spec: Spec): string {
  const width = parseInt(spec.width, 10);
  if (!Number.isFinite(width) || text.length >= width) return text;
  const left = spec.flags.includes('-');
  const zero = spec.flags.includes('0') && !left;
  if (left) return text + ' '.repeat(width - text.length);
  if (zero) {
    const sign = /^[+-]/.test(text) ? text[0] : '';
    return sign + '0'.repeat(width - text.length) + text.slice(sign.length);
  }
  return ' '.repeat(width - text.length) + text;
}
