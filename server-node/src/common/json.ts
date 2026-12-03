/**
 * The host's single door to the JSON engine.
 *
 * The original implementation's `common.Marshal` delegates to the codec the host installed, whose output
 * is `encoding/json`-compatible: the HTML-significant runes come out escaped,
 * and the keys of a `map[string]…` are written in sorted order. That ordering
 * is what makes an option value reproducible, so `marshal` takes it as an
 * option rather than leaving it to insertion order.
 *
 * `common.Unmarshal` and `common.UnmarshalJsonStr` are one function here: V8
 * parses text and bytes the same way, and both the original implementation forms surface a syntax error
 * to the caller, which is what the ported codecs already do.
 */

/**
 * The characters `encoding/json` escapes so its output is safe inside HTML. It
 * does not escape U+2028 or U+2029, which are legal raw inside a JSON string
 * there, so this port leaves them raw as well.
 */
const HTML_ESCAPES: Record<string, string> = {
  '<': '\\u003c',
  '>': '\\u003e',
  '&': '\\u0026',
};

/**
 * `common.Marshal`. `sortKeys` reproduces the original map's ordering; a struct's field
 * order is already the order the port declares, so those values pass `false`.
 */
export function marshal(value: unknown, sortKeys = false): string {
  const text = JSON.stringify(sortKeys ? sortValueKeys(value) : value);
  if (text === undefined) {
    // The original implementation's `json.Marshal` answers `unsupported value` for a function or
    // `undefined` instead of writing `null`; a caller storing text must stop.
    throw new TypeError('json: unsupported value');
  }
  return text.replace(/[<>&]/g, (character) => HTML_ESCAPES[character]);
}

function sortValueKeys(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => sortValueKeys(item));
  const source = value as Record<string, unknown>;
  const out = Object.create(null) as Record<string, unknown>;
  for (const key of Object.keys(source).sort()) out[key] = sortValueKeys(source[key]);
  return out;
}

/** `common.Unmarshal` / `common.UnmarshalJsonStr` for a document held as text. */
export function unmarshal(text: string): unknown {
  return JSON.parse(text);
}
