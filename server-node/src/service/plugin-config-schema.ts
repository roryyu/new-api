import { RE2 } from 're2-wasm';
import { marshal, unmarshal } from '../common/json';

const FIELD_TYPES = new Set(['string', 'number', 'integer', 'boolean', 'array', 'object']);
const NUMERIC_TYPES = new Set(['number', 'integer']);
const SCALAR_TYPES = new Set(['string', 'number', 'integer', 'boolean']);
const FORMATS: Record<string, string[]> = {
  string: ['textarea', 'regex', 'url', 'password', 'keywords'],
  object: ['json'],
};
const UNITS = new Set(['byte', 'pixel', 'character', 'second']);
const MAX_DEPTH = 4;
const MAX_INTEGER = 2 ** 53;
const MAX_MAP_ENTRIES = 1024;
const MAX_MAP_KEY_BYTES = 256;

export type PluginConfigMode = 'request' | 'channel';

export class PluginConfigSchemaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PluginConfigSchemaError';
  }
}

interface ConfigProperty {
  name: string;
  field: ConfigField;
}

export class ConfigField {
  readonly type: string;
  readonly normalized: Record<string, unknown>;
  readonly pattern?: RE2;
  readonly properties?: ConfigProperty[];
  readonly items?: ConfigField;
  readonly additionalProperties?: ConfigField;
  readonly required: string[];
  /** Sibling property names mapped to the values that show this field, as lists. */
  visibleWhen: Record<string, unknown[]>;
  readonly channel: boolean;
  readonly hasDefault: boolean;
  readonly defaultValue?: unknown;

  constructor(raw: Record<string, unknown>, path: string, depth: number, mode: PluginConfigMode, root = false) {
    if (depth > MAX_DEPTH) fail(path, `nests deeper than ${MAX_DEPTH} levels`);
    this.channel = mode === 'channel';
    if (!isRecord(raw)) fail(path, 'must be an object');
    this.type = String(raw['type']);
    if (typeof raw['type'] !== 'string' || !FIELD_TYPES.has(this.type)) fail(`${path}.type`, 'must be a supported config field type');
    if (root && (this.type !== 'object' || !isRecord(raw['properties']))) {
      fail(path, 'must be an object schema with properties');
    }
    for (const [member, value] of Object.entries(raw)) {
      if (root && !['type', 'properties', 'required'].includes(member)) fail(path, `has unknown member ${member}`);
      if (!root && !applies(member, this.type)) fail(`${path}.${member}`, `does not apply to type ${this.type}`);
      if (member === 'additionalProperties' && mode !== 'channel') fail(`${path}.additionalProperties`, 'applies only to channel config');
      if (member === 'format' && (typeof value !== 'string' || !(FORMATS[this.type] ?? []).includes(value))) {
        fail(`${path}.format`, 'is not supported for this field type');
      }
      if (member === 'unit' && (typeof value !== 'string' || !UNITS.has(value))) fail(`${path}.unit`, 'is not supported');
      if (member === 'minimum' || member === 'maximum') finiteNumber(value, `${path}.${member}`);
      if (['minLength', 'maxLength', 'minItems', 'maxItems'].includes(member)) count(value, `${path}.${member}`);
      if (member === 'uniqueItems' && typeof value !== 'boolean') fail(`${path}.uniqueItems`, 'must be a boolean');
    }
    if (!root) {
      if (!Object.hasOwn(raw, 'title')) fail(`${path}.title`, 'is required');
      localized(raw['title'], `${path}.title`, 256);
    }
    if (Object.hasOwn(raw, 'description')) localized(raw['description'], `${path}.description`, 512);

    const normalized: Record<string, unknown> = { type: this.type };
    if (!root) normalized['title'] = localizedValue(raw['title']);
    if (Object.hasOwn(raw, 'description')) normalized['description'] = localizedValue(raw['description']);
    for (const member of ['default', 'examples', 'enum', 'minimum', 'maximum', 'unit', 'minLength', 'maxLength', 'pattern', 'format', 'minItems', 'maxItems', 'uniqueItems']) {
      if (Object.hasOwn(raw, member)) normalized[member] = raw[member];
    }
    if (typeof normalized['minimum'] === 'number' && typeof normalized['maximum'] === 'number' && normalized['minimum'] > normalized['maximum']) {
      fail(`${path}.minimum`, 'must not exceed maximum');
    }
    for (const [low, high] of [['minLength', 'maxLength'], ['minItems', 'maxItems']]) {
      if (typeof normalized[low] === 'number' && typeof normalized[high] === 'number' && normalized[low] > normalized[high]) {
        fail(`${path}.${low}`, 'must not exceed the upper bound');
      }
    }
    if (Object.hasOwn(raw, 'pattern')) {
      if (typeof raw['pattern'] !== 'string') fail(`${path}.pattern`, 'must be a string');
      try {
        this.pattern = new RE2(raw['pattern'], 'u');
      } catch {
        fail(`${path}.pattern`, 'is not a valid RE2 regular expression');
      }
    }
    if (Object.hasOwn(raw, 'enum')) this.enumValues(raw['enum'], `${path}.enum`);
    if (Object.hasOwn(raw, 'enumTitles')) {
      const titles = raw['enumTitles'];
      if (!Array.isArray(titles) || !Array.isArray(raw['enum']) || titles.length !== raw['enum'].length) {
        fail(`${path}.enumTitles`, 'must be an array as long as enum');
      }
      normalized['enumTitles'] = titles.map((title, index) => {
        localized(title, `${path}.enumTitles[${index}]`, 256);
        return localizedValue(title);
      });
    }

    this.required = [];
    this.visibleWhen = {};
    if (Object.hasOwn(raw, 'items')) {
      if (Object.hasOwn(pluginRecord(raw['items']), 'visibleWhen')) fail(`${path}.items.visibleWhen`, 'applies only to a property');
      this.items = new ConfigField(pluginRecord(raw['items']), `${path}.items`, depth + 1, mode);
      normalized['items'] = this.items.normalized;
    }
    if (Object.hasOwn(raw, 'properties')) {
      if (!isRecord(raw['properties'])) fail(`${path}.properties`, 'must be an object');
      this.properties = [];
      normalized['properties'] = {};
      for (const [name, value] of Object.entries(raw['properties'] as Record<string, unknown>)) {
        if (name.trim() === '') fail(`${path}.properties`, 'names must not be empty');
        const field = new ConfigField(pluginRecord(value), `${path}.properties.${name}`, depth + 1, mode);
        this.properties.push({ name, field });
        (normalized['properties'] as Record<string, unknown>)[name] = field.normalized;
      }
      for (const property of this.properties) {
        const rawField = raw['properties'] as Record<string, Record<string, unknown>>;
        if (!Object.hasOwn(rawField[property.name] ?? {}, 'visibleWhen')) continue;
        property.field.visibleWhen = compileVisibleWhen(
          rawField[property.name]['visibleWhen'], property.name, this.properties, `${path}.properties.${property.name}.visibleWhen`,
        );
        property.field.normalized['visibleWhen'] = clone(property.field.visibleWhen);
      }
    } else if (Object.hasOwn(raw, 'visibleWhen')) {
      fail(`${path}.visibleWhen`, 'requires sibling properties');
    }
    if (Object.hasOwn(raw, 'additionalProperties')) {
      if (this.properties !== undefined) fail(path, 'cannot have both properties and additionalProperties');
      this.additionalProperties = new ConfigField(pluginRecord(raw['additionalProperties']), `${path}.additionalProperties`, depth + 1, mode);
      if (!['string', 'number', 'integer', 'boolean'].includes(this.additionalProperties.type)) {
        fail(`${path}.additionalProperties.type`, 'must be string, number, integer or boolean');
      }
      if (this.additionalProperties.hasDefault || Object.hasOwn(raw['additionalProperties'] as object, 'visibleWhen')) {
        fail(`${path}.additionalProperties`, 'takes no default or visibleWhen');
      }
      normalized['additionalProperties'] = this.additionalProperties.normalized;
    }
    if (Object.hasOwn(raw, 'required')) {
      const required = raw['required'];
      if (!Array.isArray(required) || this.properties === undefined) fail(`${path}.required`, 'must name declared properties');
      const seen = new Set<string>();
      for (const name of required) {
        if (typeof name !== 'string' || !this.properties.some((property) => property.name === name) || seen.has(name)) {
          fail(`${path}.required`, 'contains an invalid or duplicate property');
        }
        seen.add(name);
        this.required.push(name);
      }
      normalized['required'] = [...this.required];
    }
    this.normalized = normalized;
    this.hasDefault = Object.hasOwn(raw, 'default');
    if (this.hasDefault) {
      this.defaultValue = this.validate(clone(raw['default']), `${path}.default`);
      normalized['default'] = this.defaultValue;
    }
    if (Object.hasOwn(raw, 'examples')) {
      if (!Array.isArray(raw['examples'])) fail(`${path}.examples`, 'must be an array');
      for (const [index, example] of raw['examples'].entries()) this.validate(clone(example), `${path}.examples[${index}]`);
      normalized['examples'] = clone(raw['examples']);
    }
  }

  private enumValues(value: unknown, path: string): void {
    if (!Array.isArray(value) || value.length === 0) fail(path, 'must be a non-empty array');
    const seen = new Set<string>();
    for (const item of value) {
      if (this.type === 'string' ? typeof item !== 'string' : !NUMERIC_TYPES.has(this.type) || typeof item !== 'number' || !Number.isFinite(item) || this.type === 'integer' && !Number.isInteger(item)) {
        fail(path, `values must have type ${this.type}`);
      }
      const encoded = marshal(item, true);
      if (seen.has(encoded)) fail(path, 'values must be unique');
      seen.add(encoded);
    }
  }

  validate(value: unknown, path: string): unknown {
    switch (this.type) {
      case 'string': {
        if (typeof value !== 'string') fail(path, 'must be a string');
        const length = runeCount(value);
        if (typeof this.normalized['minLength'] === 'number' && length < this.normalized['minLength']) fail(path, 'is shorter than minLength');
        if (typeof this.normalized['maxLength'] === 'number' && length > this.normalized['maxLength']) fail(path, 'is longer than maxLength');
        if (this.pattern !== undefined && !this.pattern.test(value)) fail(path, 'does not match the required pattern');
        if (this.normalized['format'] === 'url' && value !== '') {
          if (this.channel) {
            const address = channelAddress(value);
            if (address === null) fail(path, 'must be an absolute HTTP(S) channel URL without credentials, query or fragment');
            value = address;
          } else {
            let target: URL;
            try { target = new URL(value); } catch { fail(path, 'must be an absolute HTTP(S) URL without credentials or fragment'); }
            if ((target.protocol !== 'http:' && target.protocol !== 'https:') || target.hostname === '' || target.username !== '' || target.password !== '' || target.hash !== '' || value.endsWith('#')) {
              fail(path, 'must be an absolute HTTP(S) URL without credentials or fragment');
            }
          }
        }
        break;
      }
      case 'number':
      case 'integer': {
        const number = finiteNumber(value, path);
        if (this.type === 'integer' && (!Number.isInteger(number) || Math.abs(number) > MAX_INTEGER)) fail(path, 'must be an exactly representable integer');
        if (typeof this.normalized['minimum'] === 'number' && number < this.normalized['minimum']) fail(path, 'is below minimum');
        if (typeof this.normalized['maximum'] === 'number' && number > this.normalized['maximum']) fail(path, 'is above maximum');
        break;
      }
      case 'boolean':
        if (typeof value !== 'boolean') fail(path, 'must be a boolean');
        break;
      case 'array': {
        if (!Array.isArray(value)) fail(path, 'must be an array');
        if (typeof this.normalized['minItems'] === 'number' && value.length < this.normalized['minItems']) fail(path, 'has fewer than minItems items');
        if (typeof this.normalized['maxItems'] === 'number' && value.length > this.normalized['maxItems']) fail(path, 'has more than maxItems items');
        for (let index = 0; index < value.length; index += 1) {
          if (this.items !== undefined) value[index] = this.items.validate(value[index], `${path}[${index}]`);
        }
        if (this.normalized['uniqueItems'] === true) {
          const seen = new Set<string>();
          for (const [index, item] of value.entries()) {
            const encoded = marshal(item, true);
            if (seen.has(encoded)) fail(`${path}[${index}]`, 'repeats an earlier item');
            seen.add(encoded);
          }
        }
        break;
      }
      case 'object': {
        if (!isRecord(value)) fail(path, 'must be an object');
        if (this.additionalProperties !== undefined) {
          if (Object.keys(value).length > MAX_MAP_ENTRIES) fail(path, `must not have more than ${MAX_MAP_ENTRIES} entries`);
          for (const [name, item] of Object.entries(value)) {
            if (name.trim() === '' || Buffer.byteLength(name) > MAX_MAP_KEY_BYTES) fail(path, `keys must be model names of 1 to ${MAX_MAP_KEY_BYTES} bytes`);
            value[name] = this.additionalProperties.validate(item, `${path}[${marshal(name)}]`);
          }
        }
        if (this.properties === undefined) return value;
        for (const name of Object.keys(value)) if (!this.properties.some((property) => property.name === name)) fail(path, `has unknown property ${name}`);
        for (const property of this.properties) {
          if (Object.hasOwn(value, property.name)) value[property.name] = property.field.validate(value[property.name], `${path}.${property.name}`);
          else if (property.field.hasDefault) value[property.name] = property.field.validate(clone(property.field.defaultValue), `${path}.${property.name}`);
        }
        for (const name of this.required) if (!Object.hasOwn(value, name)) fail(`${path}.${name}`, 'is required');
        break;
      }
      default:
        fail(path, 'has an unsupported schema type');
    }
    if (Array.isArray(this.normalized['enum']) && !(this.normalized['enum'] as unknown[]).includes(value)) fail(path, 'must be one of the listed values');
    return value;
  }

  urlHosts(value: unknown, hosts: string[]): string[] {
    if (this.type === 'string') {
      if (this.normalized['format'] === 'url' && typeof value === 'string' && value !== '') {
        try { hosts.push(new URL(value).host); } catch {}
      }
    } else if (this.type === 'array' && Array.isArray(value) && this.items !== undefined) {
      for (const item of value) hosts = this.items.urlHosts(item, hosts);
    } else if (this.type === 'object' && isRecord(value) && this.properties !== undefined) {
      for (const property of this.properties) if (Object.hasOwn(value, property.name)) hosts = property.field.urlHosts(value[property.name], hosts);
    }
    return hosts;
  }
}

export class PluginConfigSchema {
  readonly root: ConfigField;
  readonly keywordFields: string[];

  constructor(raw: unknown, path: string, readonly mode: PluginConfigMode) {
    this.root = new ConfigField(pluginRecord(raw), path, 0, mode, true);
    this.keywordFields = [];
    for (const property of this.root.properties ?? []) {
      if (property.field.normalized['format'] === 'keywords' && mode === 'request') this.keywordFields.push(property.name);
      else if (containsKeywords(property.field)) fail(`${path}.properties.${property.name}`, 'format keywords applies only to top-level request config properties');
    }
  }

  get normalized(): Record<string, unknown> {
    return clone(this.root.normalized);
  }

  validateRequest(value: unknown): Record<string, unknown> {
    if (this.mode !== 'request') throw new Error('request validation requires a request config schema');
    return this.root.validate(configObject(value), 'config') as Record<string, unknown>;
  }

  validateChannelStored(value: unknown): Record<string, unknown> {
    const input = configObject(value);
    if (this.mode !== 'channel') throw new Error('channel validation requires a channel config schema');
    const properties = new Set((this.root.properties ?? []).map((property) => property.name));
    const given = new Set(Object.keys(input).filter((name) => properties.has(name)));
    const filtered = Object.fromEntries([...given].map((name) => [name, input[name]]));
    const validated = this.root.validate(filtered, 'plugin_config') as Record<string, unknown>;
    for (const name of Object.keys(validated)) if (!given.has(name)) delete validated[name];
    return validated;
  }

  channelFor(value: unknown): Record<string, unknown> {
    if (this.mode !== 'channel') throw new Error('channel config requires a channel config schema');
    let object: Record<string, unknown>;
    try { object = configObject(value); } catch { object = {}; }
    const properties = new Set((this.root.properties ?? []).map((property) => property.name));
    for (const name of Object.keys(object)) if (!properties.has(name)) delete object[name];
    for (const property of this.root.properties ?? []) {
      if (!Object.hasOwn(object, property.name) && property.field.hasDefault) object[property.name] = clone(property.field.defaultValue);
    }
    try {
      return this.root.validate(object, 'plugin_config') as Record<string, unknown>;
    } catch {
      return object;
    }
  }

  urlHosts(value: unknown): string[] {
    return this.root.urlHosts(value, []);
  }
}

export function compilePluginConfigSchema(raw: unknown, path: string, mode: PluginConfigMode): PluginConfigSchema {
  return new PluginConfigSchema(raw, path, mode);
}

export function configObject(value: unknown): Record<string, unknown> {
  if (value === undefined || value === null) return {};
  if (!isRecord(value)) fail('plugin_config', 'must be a JSON object');
  return clone(value);
}

export function keywordSummary(value: string): { count: number; longest: number } {
  const words = [...new Set(value.split('\n').map((item) => item.trim()).filter((item) => item !== ''))];
  return { count: words.length, longest: words.reduce((longest, item) => Math.max(longest, item.length), 0) };
}

export function keywordConfigView(config: Record<string, unknown>, fields: readonly string[]): Record<string, unknown> {
  const view = clone(config);
  for (const field of fields) if (typeof view[field] === 'string') view[field] = keywordSummary(view[field]);
  return view;
}

function compileVisibleWhen(value: unknown, name: string, properties: ConfigProperty[], path: string): Record<string, unknown[]> {
  if (!isRecord(value) || Object.keys(value).length === 0) fail(path, 'must be a non-empty object');
  const result: Record<string, unknown[]> = {};
  for (const [siblingName, condition] of Object.entries(value)) {
    const sibling = properties.find((property) => property.name === siblingName);
    if (siblingName === name || sibling === undefined) fail(`${path}.${siblingName}`, 'must name another property of the same object');
    if (!SCALAR_TYPES.has(sibling.field.type)) fail(`${path}.${siblingName}`, 'must name a string, number, integer or boolean property');
    const values = Array.isArray(condition) ? condition : [condition];
    if (values.length === 0) fail(`${path}.${siblingName}`, 'must not be empty');
    const seen = new Set<string>();
    result[siblingName] = values.map((item) => {
      sibling.field.validate(clone(item), `${path}.${siblingName}`);
      const encoded = marshal(item, true);
      if (seen.has(encoded)) fail(`${path}.${siblingName}`, 'values must be unique');
      seen.add(encoded);
      return clone(item);
    });
  }
  return result;
}

function containsKeywords(field: ConfigField): boolean {
  if (field.normalized['format'] === 'keywords') return true;
  if (field.items !== undefined && containsKeywords(field.items)) return true;
  if (field.additionalProperties !== undefined && containsKeywords(field.additionalProperties)) return true;
  return field.properties?.some((property) => containsKeywords(property.field)) === true;
}

function applies(member: string, type: string): boolean {
  if (['title', 'description', 'default', 'examples', 'visibleWhen', 'type'].includes(member)) return true;
  if (['enum', 'enumTitles'].includes(member)) return type === 'string' || NUMERIC_TYPES.has(type);
  if (['minimum', 'maximum', 'unit'].includes(member)) return NUMERIC_TYPES.has(type);
  if (['minLength', 'maxLength', 'pattern', 'format'].includes(member)) return type === 'string' || member === 'format' && type === 'object';
  if (['items', 'minItems', 'maxItems', 'uniqueItems'].includes(member)) return type === 'array';
  if (['properties', 'required', 'additionalProperties'].includes(member)) return type === 'object';
  return false;
}

function localized(value: unknown, path: string, maxRunes: number): Record<string, string> {
  const source = typeof value === 'string' ? { en: value } : value;
  if (!isRecord(source)) fail(path, 'must contain localized text');
  const entries = Object.entries(source);
  if (entries.length === 0 || entries.length > 16) fail(path, 'must contain between 1 and 16 locales');
  const result: Record<string, string> = {};
  for (const [rawLocale, rawText] of entries) {
    if (!/^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})*$/.test(rawLocale)) fail(path, 'has an invalid locale');
    const [language, ...parts] = rawLocale.split('-');
    const locale = [language.toLowerCase(), ...parts.map((part) => part.length === 4
      ? part[0].toUpperCase() + part.slice(1).toLowerCase()
      : part.length === 2 ? part.toUpperCase() : part.toLowerCase())].join('-');
    if (Object.hasOwn(result, locale)) fail(path, 'has duplicate locales after canonicalization');
    if (typeof rawText !== 'string') fail(path, 'values must be strings');
    const text = rawText.trim();
    if (text === '' || /[\u0000-\u001f\u007f-\u009f]/.test(text)) fail(path, 'values must be non-empty strings without control characters');
    if (runeCount(text) > maxRunes) fail(path, `values must not exceed ${maxRunes} characters`);
    result[locale] = text;
  }
  if (!Object.hasOwn(result, 'en')) fail(path, 'must include English');
  return result;
}

function localizedValue(value: unknown): Record<string, string> {
  return typeof value === 'string' ? { en: value.trim() } : localized(value, 'localized text', Number.MAX_SAFE_INTEGER);
}

function channelAddress(value: string): string | null {
  const text = value.trim();
  if (text === '') return null;
  if (/[\s\u0000-\u001f\u007f-\u009f?#]/.test(text)) return null;
  let target: URL;
  try { target = new URL(text); } catch { return null; }
  if ((target.protocol !== 'http:' && target.protocol !== 'https:') || target.hostname === '' || target.username !== '' || target.password !== '') return null;
  const hostname = target.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (/[^\x00-\x7f]/.test(hostname)) return null;
  const authority = /^[a-z]+:\/\/([^/]+)/i.exec(text)?.[1] ?? '';
  const port = target.port || (/:\d+$/.test(authority) ? authority.match(/:\d+$/)?.[0] ?? '' : '');
  const normalized = `${target.protocol}//${hostname.includes(':') ? `[${hostname}]` : hostname}${port}${target.pathname.replace(/\/+$/, '')}`;
  return normalized.length <= 191 ? normalized : null;
}

function finiteNumber(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) fail(path, 'must be a finite number');
  return value;
}

function count(value: unknown, path: string): number {
  const number = finiteNumber(value, path);
  if (!Number.isInteger(number) || number < 0 || number > 2_147_483_647) fail(path, 'must be a non-negative integer');
  return number;
}

function fail(path: string, message: string): never {
  throw new PluginConfigSchemaError(`${path} ${message}`);
}

function pluginRecord(value: unknown): Record<string, any> {
  if (!isRecord(value)) fail('plugin config schema', 'must be an object');
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function clone<T>(value: T): T {
  return unmarshal(marshal(value)) as T;
}

function runeCount(value: string): number {
  return [...value].length;
}
