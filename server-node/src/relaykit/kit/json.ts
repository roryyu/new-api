/**
 * The JSON helpers the kit relies on.
 *
 * The original implementation's versions take `json.RawMessage`, so they answer from the bytes as
 * written: an absent member is empty, `null` is four bytes, and the type is the
 * first non-space character. Here a document is already parsed, so membership
 * comes from `Object.hasOwn` and the type from the value's own kind. The one
 * place bytes beat a parsed value is `jsonText`, where the original implementation would return the
 * literal it saw (`42.0`, `[ "a" ]`) and a parsed value can only be
 * re-serialised (`42`, `["a"]`). The original implementation's `SetCodec` swap has no analogue here: V8's
 * `JSON` is the only engine in the process, so there is nothing to install.
 */

export type JsonTypeName = 'unknown' | 'object' | 'array' | 'string' | 'boolean' | 'null' | 'number';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** `GetJsonType` for a value that is known to be present. */
export function jsonType(value: unknown): JsonTypeName {
  if (value === null || value === undefined) return 'null';
  if (Array.isArray(value)) return 'array';
  switch (typeof value) {
    case 'object':
      return 'object';
    case 'string':
      return 'string';
    case 'boolean':
      return 'boolean';
    default:
      return 'number';
  }
}

/** `GetJsonType` for a member of a parsed document: `unknown` when it is absent. */
export function memberJsonType(body: unknown, key: string): JsonTypeName {
  if (!isRecord(body) || !Object.hasOwn(body, key)) return 'unknown';
  // A body built in code rather than parsed has `undefined` for a field the
  // provider did not send; the original implementation would have no bytes for it either.
  if (body[key] === undefined) return 'unknown';
  return jsonType(body[key]);
}

/** The member itself, or `undefined` when it is missing or `null`, as `ObjectMember` returns nil. */
export function objectMember(body: unknown, key: string): unknown {
  if (!isRecord(body) || !Object.hasOwn(body, key)) return undefined;
  const value = body[key];
  return value === null ? undefined : value;
}

/**
 * `JsonRawMessageToString`: a string member as its value, any other member as
 * text, and nothing for a missing or `null` member.
 */
export function memberToString(body: unknown, key: string): string {
  const value = objectMember(body, key);
  if (value === undefined) return '';
  if (typeof value === 'string') return value;
  return jsonText(value);
}

/** The text the original implementation would have in hand for a value it re-marshals from bytes. */
export function jsonText(value: unknown): string {
  const encoded = JSON.stringify(value);
  return encoded === undefined ? 'null' : encoded;
}
