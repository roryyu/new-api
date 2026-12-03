/**
 * The registry that lets a row of the
 * `options` table replace a field of a settings struct.
 *
 * The original implementation walks the struct with `reflect` and uses each field's `json` tag as the
 * option key suffix (`general_setting.ping_interval_seconds`). TypeScript has no
 * struct reflection, so a module registers the same information as an explicit
 * schema, which keeps the keys and their kinds visible at the definition site.
 *
 * The per-field rules are the original implementation's, including the ones that are easy to lose:
 *
 * - A value that does not parse leaves the field at its previous value; the original implementation
 *   `continue`s without reporting (`updateConfigFromMap` never returns an error).
 * - Integers accept a float spelling such as `2.000000` and truncate it.
 * - An unsigned integer additionally rejects a negative float.
 * - A map field is decoded into a fresh map, so a key the new value dropped
 *   disappears, and `null` empties it. A slice is replaced by the decoded
 *   array. A struct, and the pointee a pointer already has, is decoded into the
 *   existing value, which keeps members the new value omits; `null` leaves a
 *   struct untouched and sets a pointer to nil.
 * - A pointer field is allocated before its value is decoded, so a value that
 *   fails to parse still replaces a nil pointer with a fresh zero struct.
 */

import { marshal, unmarshal } from '../../common/json';

/** The original implementation kinds a registered field can have. */
export type FieldKind = 'string' | 'bool' | 'int' | 'uint' | 'float' | 'map' | 'array' | 'struct' | 'ptr';

/** One persisted field: the `options` key suffix and the original implementation kind it decodes as. */
export interface FieldSpec {
  key: string;
  kind: FieldKind;
}

/** Every field of `T` that the options table may write, by property name. */
export type ConfigSchema<T> = Record<keyof T & string, FieldSpec>;

interface Entry {
  name: string;
  target: Record<string, unknown>;
  schema: ConfigSchema<never>;
}

/**
 * `strconv.ParseBool` — exactly these twelve spellings, so `yes` and `2` are
 * errors rather than true.
 */
const GO_TRUE = new Set(['1', 't', 'T', 'TRUE', 'true', 'True']);
const GO_FALSE = new Set(['0', 'f', 'F', 'FALSE', 'false', 'False']);

export function parseGoBool(value: string): boolean | null {
  if (GO_TRUE.has(value)) return true;
  if (GO_FALSE.has(value)) return false;
  return null;
}

/**
 * `strconv.ParseFloat` minus its hexadecimal form, which the gateway never
 * writes and no option value has used. Surrounding spaces are a syntax error
 * there, as they are here. An overflow such as `1e999` is a range error
 * and therefore does not reach the field. Exported because a validator checks
 * the same grammar the registry decodes with.
 */
export function parseGoFloat(value: string): number | null {
  const sign = value.startsWith('+') || value.startsWith('-') ? value[0] : '';
  const body = sign ? value.slice(1) : value;
  const lower = body.toLowerCase();
  if (lower === 'inf' || lower === 'infinity') return sign === '-' ? -Infinity : Infinity;
  if (lower === 'nan') return NaN;
  if (!/^(\d+(\.\d*)?|\.\d+)([eE][-+]?\d+)?$/.test(body)) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * The original implementation's integer syntax: an optional sign and digits, no spaces or separators.
 * `strconv.ParseInt` accepts the whole int64 range; a value beyond the integers
 * IEEE-754 represents exactly is skipped here, where the original implementation would store it. No
 * setting the gateway ships approaches that size.
 */
function parseGoInt(value: string): number | null {
  if (!/^[-+]?\d+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

/**
 * `strconv.FormatFloat(f, 'f', -1, 64)` — the shortest digits that round-trip,
 * always in plain decimal, never in the exponent form a JS number would use.
 */
export function formatGoFloat(value: number): string {
  if (Number.isNaN(value)) return 'NaN';
  if (value === Infinity) return '+Inf';
  if (value === -Infinity) return '-Inf';
  if (Object.is(value, -0)) return '-0';
  const plain = String(value);
  if (!plain.includes('e') && !plain.includes('E')) return plain;
  // Expand the exponent form the original implementation never prints: 1e-7 becomes 0.0000001.
  const [coefficient, exponentText] = plain.split(/e/i);
  const exponent = Number(exponentText);
  const sign = coefficient.startsWith('-') ? '-' : '';
  const digits = coefficient.replace('-', '').replace('.', '');
  const point = coefficient.includes('.') ? coefficient.indexOf('.') : 1;
  const target = point + exponent;
  const padded = sign + (target > digits.length
    ? digits.padEnd(target, '0')
    : target <= 0
      ? '0.' + '0'.repeat(-target) + digits
      : digits.slice(0, target) + '.' + digits.slice(target));
  // Only the fraction has trailing zeros to drop; trimming an integer's own
  // digits would turn 1e21 back into 1.
  if (!padded.includes('.')) return padded;
  return padded.replace(/0+$/, '').replace(/\.$/, '') || '0';
}

/** What one field's value decodes to: the value to store, or the signal to skip. */
type Decoded = { ok: true; value: unknown } | { ok: false };

const SKIP: Decoded = { ok: false };

/**
 * `updateConfigFromMap`'s per-kind decode. A JSON document that parses but has
 * element types the field cannot hold is accepted here where the original implementation's typed decoder
 * would reject it, because a schema of kinds cannot describe a map's value type
 * or a struct's members; the original implementation also leaves a partially decoded value in place on
 * such an error, which an all-or-nothing parse cannot reproduce.
 */
function decode(kind: FieldKind, value: string): Decoded {
  switch (kind) {
    case 'string':
      return { ok: true, value };
    case 'bool': {
      const parsed = parseGoBool(value);
      return parsed === null ? SKIP : { ok: true, value: parsed };
    }
    case 'int': {
      const asInt = parseGoInt(value);
      if (asInt !== null) return { ok: true, value: asInt };
      const asFloat = parseGoFloat(value);
      // The original implementation casts to int64, which truncates toward zero. A NaN or infinite
      // spelling is undefined behaviour for that cast, so it is skipped.
      return asFloat === null || !Number.isFinite(asFloat)
        ? SKIP
        : { ok: true, value: Math.trunc(asFloat) };
    }
    case 'uint': {
      // `strconv.ParseUint` accepts no sign, so only bare digits parse.
      if (/^\d+$/.test(value)) return { ok: true, value: Number(value) };
      const asFloat = parseGoFloat(value);
      if (asFloat === null || Number.isNaN(asFloat) || asFloat < 0) return SKIP;
      return { ok: true, value: Math.trunc(asFloat) };
    }
    case 'float': {
      const asFloat = parseGoFloat(value);
      return asFloat === null ? SKIP : { ok: true, value: asFloat };
    }
    case 'map':
    case 'array':
    case 'struct':
    case 'ptr': {
      let parsed: unknown;
      try {
        parsed = unmarshal(value);
      } catch {
        return SKIP;
      }
      // A JSON `null` is a successful decode for every kind. It zeroes a map
      // (held as an empty object, since the port's readers need an object to
      // index) and a slice, sets a pointer field to nil, and leaves a struct
      // field exactly as it was.
      if (parsed === null) {
        if (kind === 'ptr') return { ok: true, value: null };
        if (kind === 'map') return { ok: true, value: {} };
        if (kind === 'array') return { ok: true, value: [] };
        return SKIP;
      }
      if (kind === 'array') return Array.isArray(parsed) ? { ok: true, value: parsed } : SKIP;
      // Map, slice-of-map, struct and pointer fields all take a JSON object.
      if (typeof parsed !== 'object' || Array.isArray(parsed)) return SKIP;
      return { ok: true, value: parsed };
    }
  }
}

/**
 * `updateConfigFromMap` — apply the values this map carries, leaving a field
 * alone when the map has no key for it or its value does not parse.
 */
export function updateConfigFromMap<T extends object>(
  config: T,
  schema: ConfigSchema<T>,
  values: Record<string, string>,
): void {
  const target = config as Record<string, unknown>;
  for (const property of Object.keys(schema)) {
    const spec = schema[property as keyof T & string];
    const value = values[spec.key];
    if (value === undefined) continue;
    const current = target[property];
    const decoded = decode(spec.kind, value);
    if (!decoded.ok) {
      // The original implementation allocates a nil pointer field's pointee before it decodes, so a
      // value that fails to parse still turns the nil into a zero struct.
      if (spec.kind === 'ptr' && (current === null || current === undefined)) target[property] = {};
      continue;
    }
    if (spec.kind === 'ptr' && decoded.value === null) {
      target[property] = null;
      continue;
    }
    // The original implementation decodes a struct, and the pointee of a non-nil pointer, into the value
    // already there, so members the JSON omits keep theirs. A map is decoded
    // into a fresh map, which is why keys the new value dropped disappear.
    if (
      (spec.kind === 'struct' || spec.kind === 'ptr') &&
      current !== null &&
      typeof current === 'object' &&
      !Array.isArray(current)
    ) {
      Object.assign(current, decoded.value);
      continue;
    }
    target[property] = decoded.value;
  }
}

/** `configToMap` — the option values of one config, keyed by its field tags. */
export function configToMap<T extends object>(config: T, schema: ConfigSchema<T>): Record<string, string> {
  const target = config as Record<string, unknown>;
  const result: Record<string, string> = {};
  for (const property of Object.keys(schema)) {
    const spec = schema[property as keyof T & string];
    const value = target[property];
    switch (spec.kind) {
      case 'string':
        result[spec.key] = typeof value === 'string' ? value : String(value ?? '');
        break;
      case 'bool':
        result[spec.key] = value ? 'true' : 'false';
        break;
      case 'int':
      case 'uint':
        result[spec.key] = String(Math.trunc(Number(value) || 0));
        break;
      case 'float':
        result[spec.key] = formatGoFloat(Number(value));
        break;
      default:
        // The original implementation's `json.Marshal` escapes the HTML-significant runes, and the
        // option text an administrator sees keeps those escapes. A map's keys
        // come out in sorted order, which is what makes the text reproducible.
        result[spec.key] =
          value === null || value === undefined ? 'null' : marshal(value, spec.kind === 'map');
    }
  }
  return result;
}

/** `config.ConfigManager` — the registered configs and the option rows between them. */
export class ConfigManager {
  private readonly entries = new Map<string, Entry>();

  /** `Register` — make a config writable by `<name>.<key>` options. */
  register<T extends object>(name: string, config: T, schema: ConfigSchema<T>): void {
    this.entries.set(name, { name, target: config as Record<string, unknown>, schema: schema as ConfigSchema<never> });
  }

  /** `Get` — the config registered under this name. */
  get<T extends object>(name: string): T | undefined {
    return this.entries.get(name)?.target as T | undefined;
  }

  /** The registered names, in registration order. */
  names(): string[] {
    return [...this.entries.keys()];
  }

  /**
   * `LoadFromDB` — apply the option rows to the configs they name. An option for
   * an unregistered config, or a value its field cannot parse, changes nothing.
   */
  loadFromDb(options: Record<string, string>): void {
    for (const entry of this.entries.values()) {
      const prefix = `${entry.name}.`;
      const values: Record<string, string> = {};
      for (const [key, value] of Object.entries(options)) {
        if (key.startsWith(prefix)) values[key.slice(prefix.length)] = value;
      }
      if (Object.keys(values).length === 0) continue;
      updateConfigFromMap(entry.target, entry.schema, values);
    }
  }

  /**
   * `SaveToDB` — write every registered config through the caller's option
   * writer, which owns the transaction and the cache invalidation.
   */
  async saveToDb(update: (key: string, value: string) => void | Promise<void>): Promise<void> {
    for (const entry of this.entries.values()) {
      const configMap = configToMap(entry.target, entry.schema);
      for (const [key, value] of Object.entries(configMap)) {
        await update(`${entry.name}.${key}`, value);
      }
    }
  }

  /** `ExportAllConfigs` — every config as flat `<name>.<key>` values. */
  exportAllConfigs(): Record<string, string> {
    const result: Record<string, string> = {};
    for (const entry of this.entries.values()) {
      for (const [key, value] of Object.entries(configToMap(entry.target, entry.schema))) {
        result[`${entry.name}.${key}`] = value;
      }
    }
    return result;
  }
}

/** `config.GlobalConfig` — the registry every settings module registers into. */
export const globalConfig = new ConfigManager();
