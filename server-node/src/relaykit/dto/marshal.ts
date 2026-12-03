/**
 * Marshal for a DTO described by a field
 * table. The original implementation decides per field from its type and tag, which is why this port
 * carries an explicit table instead of relying on `JSON.stringify`: a plain
 * stringify drops every key whose value is `undefined`, so an optional field a
 * client sent as `null` or `0` would vanish before it reached the provider.
 *
 * The inverse for parsing is deliberately small: a body read as text is only
 * `JSON.parse`, and a `json.RawMessage` member holds the parsed value. The original implementation keeps
 * the bytes it saw, so a literal like `1.76848816E9` comes back from here
 * normalised as `1768488160`. Same value, different spelling — the divergence
 * class already accepted in `dto/values.ts`.
 */

/**
 * One serialized field of a DTO. `key` is the wire name from the struct tag,
 * `field` the property on the TS object, and `rule` stands for the original tag plus
 * the field's declared type:
 *
 * - `nil` — `json.RawMessage` with `omitempty`: emitted when present, and a
 *   literal `null` is present too, because a raw message keeps the bytes it saw.
 * - `ptr` — `*T`, `any` or a map field with `omitempty`: emitted when present,
 *   and an explicit `0`, `0.0`, `false` or `""` is still present. A JSON `null`
 *   decodes into a nil pointer or interface, so it leaves no trace.
 * - `required` — a pointer or `json.RawMessage` without `omitempty`: always
 * emitted, `null` when absent, since the original implementation marshals a nil pointer that way.
 * - `zero` — a value-type scalar (`string`, `int`, `uint`, `float64`, `bool`)
 *   with `omitempty`: omitted at the zero value.
 * - `value` — a value type (a scalar or a nested struct) without `omitempty`:
 *   always emitted, `''`/`0`/`false`/`{}` for its own unset fields.
 * - `empty` — a slice, map or struct-slice with `omitempty`: omitted when
 *   absent, `null` or empty.
 * - `list` — a slice without `omitempty`: `null` when absent, `[]` when empty.
 * - `never` — `json:"-"`, or an unexported field the original implementation's encoder cannot reach:
 *   never serialized.
 */
export type DtoOmitRule = 'nil' | 'ptr' | 'required' | 'zero' | 'value' | 'empty' | 'list' | 'never';

export interface DtoField {
  key: string;
  field: string;
  omit: DtoOmitRule;
  /**
   * The table of the field's declared nested struct type, element-wise when the
   * value is a slice of them. It is what lets a decode drop members the protocol
   * does not declare and a re-encode drop the nested zero values, as a typed the original implementation
   * struct does; a field without it holds open-ended data.
   */
  dto?: readonly DtoField[];
}

const dtoFields = new Map<string, readonly DtoField[]>();

/**
 * A DTO class registers its table so nested instances serialize from their wire
 * keys: `MediaContent` arrives either as one of these instances or as the plain
 * object `JSON.parse` produced, and an instance's own properties include fields
 * that are not part of the protocol.
 */
export function registerDtoFields(ctor: { name: string }, table: readonly DtoField[]): void {
  dtoFields.set(ctor.name, table);
}

/** The table a DTO class registered, or `undefined` when its keys are open-ended. */
export function dtoFieldsFor(value: unknown): readonly DtoField[] | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const ctor = (value as { constructor?: { name: string } }).constructor;
  return ctor === undefined ? undefined : dtoFields.get(ctor.name);
}

/**
 * The original implementation marshals a nested struct value that is declared but never set as its zero
 * value, which no longer has anything to do with the pointer it was read
 * through. An absent nested DTO is therefore tagged before serialization.
 */
export const ZERO_DTO_TAG = Symbol('dtoZero');

export function withZeroValue<T extends object>(value: T): T {
  return Object.defineProperty({ ...value }, ZERO_DTO_TAG, { value: true, enumerable: false }) as T;
}

function isTaggedZero(value: unknown): boolean {
  return typeof value === 'object' && value !== null && (value as Record<symbol, unknown>)[ZERO_DTO_TAG] === true;
}

export function marshalDto(table: readonly DtoField[], value: Record<string, unknown>): Record<string, unknown> {
  // The original implementation marshals the zero value of every field of a struct value that is itself
  // present, so an unset nested struct still has to be written out whole.
  const zeroFilled = isTaggedZero(value);
  const result: Record<string, unknown> = {};
  for (const entry of table) {
    let current = value[entry.field];
    if (current === undefined && zeroFilled) current = zeroOf(entry);
    if (!isEmitted(entry.omit, current)) continue;
    result[entry.key] = emitValue(entry, normalize(entry.omit, current));
  }
  return result;
}

/**
 * The original implementation's `Unmarshal` into a struct: only the declared wire keys survive, a JSON
 * `null` leaves a pointer, interface, map or value-type field at its zero value,
 * and a nested struct is filtered the same way. `json.RawMessage` is the
 * exception — it keeps the bytes it saw, `null` included.
 */
export function decodeDto(table: readonly DtoField[], value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {};
  const source = value as Record<string, unknown>;
  const result: Record<string, unknown> = {};
  for (const entry of table) {
    if (entry.omit === 'never') continue;
    if (!Object.prototype.hasOwnProperty.call(source, entry.key)) continue;
    let member = source[entry.key];
    if (member === null && (entry.omit === 'ptr' || entry.omit === 'zero' || entry.omit === 'value')) {
      member = undefined;
    }
    if (member === undefined) continue;
    // Only the members the declared nested struct type has survive, as.
    if (entry.dto !== undefined) member = decodeNested(entry.dto, member);
    result[entry.key] = member;
  }
  return result;
}

function decodeNested(table: readonly DtoField[], member: unknown): unknown {
  if (Array.isArray(member)) return member.map((item) => decodeNested(table, item));
  if (typeof member !== 'object' || member === null) return member;
  return decodeDto(table, member as Record<string, unknown>);
}

/** The zero value of one field, used only inside a present-but-unset struct. */
function zeroOf(entry: DtoField): unknown {
  switch (entry.omit) {
    case 'nil':
    case 'ptr':
    case 'empty':
    case 'never':
      return undefined;
    case 'zero':
      return '';
    case 'required':
    case 'list':
      return null;
    default:
      return entry.dto === undefined ? '' : withZeroValue({});
  }
}

function emitValue(entry: DtoField, value: unknown): unknown {
  if (entry.dto === undefined) return emitNested(value);
  // A nested struct value that is declared but never set marshals as its own
  // zero value, which is why an absent one still writes every unemptied key.
  if (value === undefined) return marshalDto(entry.dto, withZeroValue({}));
  if (Array.isArray(value)) return value.map((item) => marshalMember(entry.dto as readonly DtoField[], item));
  return marshalMember(entry.dto, value);
}

function marshalMember(table: readonly DtoField[], value: unknown): unknown {
  if (typeof value !== 'object' || value === null) return value;
  // Reached through a declared struct type, so this object IS a struct value:
  // the keys it leaves out are their zero values, which the original implementation still serializes.
  return marshalDto(table, withZeroValue(value as Record<string, unknown>));
}

function emitNested(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(emitNested);
  if (typeof value !== 'object' || value === null) return value;
  const table = dtoFieldsFor(value);
  return table === undefined ? value : marshalDto(table, value as Record<string, unknown>);
}

function isEmitted(omit: DtoOmitRule, current: unknown): boolean {
  switch (omit) {
    case 'nil':
      return current !== undefined;
    case 'ptr':
      return current !== undefined && current !== null;
    case 'empty':
      return isNonEmpty(current);
    case 'zero':
      return current !== undefined && !isGoZeroValue(current);
    case 'never':
      return false;
    default:
      return true;
  }
}

/** The original implementation's `omitempty` for a slice or map: nil, or a length of zero. */
function isNonEmpty(current: unknown): boolean {
  if (current === undefined || current === null) return false;
  if (Array.isArray(current)) return current.length > 0;
  if (typeof current === 'object') return Object.keys(current).length > 0;
  return true;
}

function normalize(omit: DtoOmitRule, current: unknown): unknown {
  if (current === undefined && (omit === 'required' || omit === 'list')) return null;
  if ((omit === 'empty' || omit === 'list') && Array.isArray(current)) return [...current];
  return current;
}

/** The original implementation's zero value for the kinds an `omitempty` value-type field can hold. */
function isGoZeroValue(current: unknown): boolean {
  return current === '' || current === 0 || current === false || current === null;
}
