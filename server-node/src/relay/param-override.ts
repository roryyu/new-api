import { marshal, unmarshal } from '../common/json';
import { formatGoValue } from '../relaykit/kit/go-format';
import { ErrorCode } from '../relaykit/types/error';

export interface ParamOverrideResult {
  body: Record<string, unknown>;
  headerOverride: Record<string, unknown>;
  removedHeaders: string[];
}

export class ParamOverrideError extends Error {
  readonly code: string;
  readonly status: number;
  readonly type: string;
  readonly skipRetry: boolean;
  readonly retryable: boolean;

  constructor(
    message: string,
    code: string = ErrorCode.ChannelParamOverrideInvalid,
    status = 500,
    type = 'new_api_error',
    skipRetry = true,
    retryable = false,
  ) {
    super(message);
    this.name = 'ParamOverrideError';
    this.code = code;
    this.status = status;
    this.type = type;
    this.skipRetry = skipRetry;
    this.retryable = retryable;
  }
}

export class ParamOverrideRequestValueError extends ParamOverrideError {
  constructor(readonly path: string, message: string) {
    super(path === '' ? message : `comparison failed for path ${path}: ${message}`, ErrorCode.InvalidRequest, 400, 'invalid_request_error', true);
    this.name = 'ParamOverrideRequestValueError';
  }
}

interface ConditionOperation {
  path: string;
  mode: string;
  value: unknown;
  invert: boolean;
  passMissingKey: boolean;
}

interface ParamOperation {
  path: string;
  mode: string;
  value: unknown;
  keepOrigin: boolean;
  from: string;
  to: string;
  conditions: ConditionOperation[];
  logic: string;
}

interface PruneOptions {
  conditions: ConditionOperation[];
  logic: string;
  recursive: boolean;
}

interface PrunedPath {
  segments: string[];
}

interface SyncTarget {
  kind: 'json' | 'header';
  key: string;
}

interface HeaderValue {
  value: string;
  hasValue: boolean;
}

interface CompiledOverrideRegex {
  expression: RegExp;
  hasNamedGroups: boolean;
}

interface RegexFlags {
  i: boolean;
  m: boolean;
  s: boolean;
  u: boolean;
}

interface RegexFrame {
  flags: RegexFlags;
  closes: number;
  synthetic: boolean;
}

const PARAM_OVERRIDE_ERROR_CODE = ErrorCode.ChannelParamOverrideInvalid;
const HEADER_OVERRIDE_KEY = 'header_override';
const REQUEST_HEADERS_KEY = 'request_headers';
const GO_LEADING_SPACE = /^[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+/;
const GO_TRAILING_SPACE = /[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+$/;
const POSIX_CLASSES: Readonly<Record<string, string>> = {
  alnum: 'A-Za-z0-9',
  alpha: 'A-Za-z',
  ascii: '\\x00-\\x7f',
  blank: '\\t\\x20',
  cntrl: '\\x00-\\x1f\\x7f',
  digit: '0-9',
  graph: '\\x21-\\x7e',
  lower: 'a-z',
  print: '\\x20-\\x7e',
  punct: '\\x21-\\x2f\\x3a-\\x40\\x5b-\\x60\\x7b-\\x7e',
  space: '\\t\\n\\v\\f\\r\\x20',
  upper: 'A-Z',
  word: 'A-Za-z0-9_',
  xdigit: 'A-Fa-f0-9',
};
const OVERRIDE_REGEX_CACHE = new Map<string, CompiledOverrideRegex>();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function cloneJson<T>(value: T): T {
  if (value === undefined) return unmarshal('null') as T;
  return unmarshal(marshal(value)) as T;
}

function setMember(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

function uniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values)];
}

function trimGoSpace(value: string): string {
  return value.replace(GO_LEADING_SPACE, '').replace(GO_TRAILING_SPACE, '');
}

function parseJsonPath(path: string): string[] {
  if (path === '' || path === '@this') return [];
  const segments: string[] = [];
  let current = '';
  for (let index = 0; index < path.length; index += 1) {
    const character = path[index];
    if (character === '\\') {
      if (index + 1 >= path.length) {
        current += '\\';
        continue;
      }
      current += path[index + 1];
      index += 1;
      continue;
    }
    if (character === '.') {
      segments.push(current);
      current = '';
      continue;
    }
    current += character;
  }
  segments.push(current);
  return segments;
}

function readJsonPath(root: unknown, segments: readonly string[]): unknown {
  let current = root;
  for (const segment of segments) {
    if (Array.isArray(current)) {
      if (!/^\d+$/.test(segment)) return undefined;
      const index = Number(segment);
      if (!Number.isSafeInteger(index) || index >= current.length) return undefined;
      current = current[index];
      continue;
    }
    if (!isRecord(current) || !Object.hasOwn(current, segment)) return undefined;
    current = current[segment];
  }
  return current;
}

function resolveNegativeIndexes(root: unknown, segments: string[]): string[] {
  const resolved = [...segments];
  for (let index = 1; index < resolved.length; index += 1) {
    if (!/^-\d+$/.test(resolved[index])) continue;
    const array = readJsonPath(root, resolved.slice(0, index));
    if (!Array.isArray(array)) continue;
    const actual = array.length + Number(resolved[index]);
    if (actual >= 0 && actual < array.length) resolved[index] = String(actual);
  }
  return resolved;
}

function writeNestedPath(root: unknown, segments: readonly string[], value: unknown): unknown {
  if (segments.length === 0) return value;
  const segment = segments[0];
  const last = segments.length === 1;
  if (Array.isArray(root)) {
    if (!/^\d+$/.test(segment)) throw new ParamOverrideError(`invalid array index: ${segment}`);
    const index = Number(segment);
    if (!Number.isSafeInteger(index) || index > root.length) {
      throw new ParamOverrideError(`array index out of range: ${segment}`);
    }
    if (last) {
      if (index === root.length) root.push(value);
      else root[index] = value;
      return root;
    }
    let child = index < root.length ? root[index] : undefined;
    if (!Array.isArray(child) && !isRecord(child)) {
      child = /^\d+$/.test(segments[1]) ? [] : {};
      if (index === root.length) root.push(child);
      else root[index] = child;
    }
    writeNestedPath(child, segments.slice(1), value);
    return root;
  }
  if (!isRecord(root)) throw new ParamOverrideError(`path parent is not an object or array: ${segment}`);
  if (last) {
    setMember(root, segment, value);
    return root;
  }
  let child = Object.hasOwn(root, segment) ? root[segment] : undefined;
  if (!Array.isArray(child) && !isRecord(child)) {
    child = /^\d+$/.test(segments[1]) ? [] : {};
    setMember(root, segment, child);
  }
  writeNestedPath(child, segments.slice(1), value);
  return root;
}

function writeJsonPath(body: Record<string, unknown>, segments: readonly string[], value: unknown): void {
  if (segments.length === 0) {
    if (!isRecord(value)) throw new ParamOverrideError('request body root must remain an object');
    for (const key of Object.keys(body)) delete body[key];
    for (const [key, item] of Object.entries(value)) setMember(body, key, item);
    return;
  }
  writeNestedPath(body, segments, value);
}

function deleteJsonPath(body: Record<string, unknown>, segments: readonly string[]): void {
  if (segments.length === 0) return;
  const parent = readJsonPath(body, segments.slice(0, -1));
  const segment = segments[segments.length - 1];
  if (Array.isArray(parent)) {
    if (!/^\d+$/.test(segment)) return;
    const index = Number(segment);
    if (Number.isSafeInteger(index) && index < parent.length) parent.splice(index, 1);
    return;
  }
  if (isRecord(parent)) delete parent[segment];
}

function collectWildcardPaths(
  node: unknown,
  segments: readonly string[],
  prefix: readonly string[],
  paths: string[][],
): void {
  if (segments.length === 0) {
    paths.push([...prefix]);
    return;
  }
  const segment = segments[0].trim();
  if (segment === '') return;
  const last = segments.length === 1;
  if (segment === '*') {
    if (Array.isArray(node)) {
      for (let index = 0; index < node.length; index += 1) {
        collectWildcardPaths(node[index], segments.slice(1), [...prefix, String(index)], paths);
      }
      return;
    }
    if (!isRecord(node)) return;
    for (const key of Object.keys(node).sort()) {
      collectWildcardPaths(node[key], segments.slice(1), [...prefix, key], paths);
    }
    return;
  }
  if (Array.isArray(node)) {
    if (!/^\d+$/.test(segment)) return;
    const index = Number(segment);
    if (!Number.isSafeInteger(index) || index >= node.length) return;
    collectWildcardPaths(node[index], segments.slice(1), [...prefix, segment], paths);
    return;
  }
  if (!isRecord(node)) return;
  if (last) {
    paths.push([...prefix, segment]);
    return;
  }
  if (!Object.hasOwn(node, segment)) return;
  collectWildcardPaths(node[segment], segments.slice(1), [...prefix, segment], paths);
}

function resolveOperationPaths(body: Record<string, unknown>, path: string): string[][] {
  const segments = resolveNegativeIndexes(body, parseJsonPath(path));
  if (!segments.includes('*')) return [segments];
  const paths: string[][] = [];
  collectWildcardPaths(body, segments, [], paths);
  const seen = new Set<string>();
  return paths.filter((candidate) => {
    const key = marshal(candidate);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function parseConditions(raw: unknown): ConditionOperation[] {
  if (isRecord(raw)) {
    const conditions: ConditionOperation[] = [];
    for (const [rawPath, value] of Object.entries(raw)) {
      const path = rawPath.trim();
      if (path === '') continue;
      conditions.push({ path, mode: 'full', value, invert: false, passMissingKey: false });
    }
    if (conditions.length === 0) throw new ParamOverrideError('conditions object must contain at least one key');
    return conditions;
  }
  if (!Array.isArray(raw)) throw new ParamOverrideError('conditions must be an array or object');
  const conditions: ConditionOperation[] = [];
  for (const item of raw) {
    if (!isRecord(item)) throw new ParamOverrideError('condition must be object');
    const path = typeof item.path === 'string' ? item.path : '';
    const mode = typeof item.mode === 'string' ? item.mode : '';
    if (path.trim() === '' || mode.trim() === '') throw new ParamOverrideError('condition path/mode is required');
    conditions.push({
      path,
      mode,
      value: Object.hasOwn(item, 'value') ? item.value : undefined,
      invert: item.invert === true,
      passMissingKey: item.pass_missing_key === true,
    });
  }
  return conditions;
}

function tryParseOperations(override: Record<string, unknown>): ParamOperation[] | null {
  if (!Object.hasOwn(override, 'operations') || !Array.isArray(override.operations)) return null;
  const operations: ParamOperation[] = [];
  for (const raw of override.operations) {
    if (!isRecord(raw) || typeof raw.mode !== 'string') return null;
    let conditions: ConditionOperation[] = [];
    if (Object.hasOwn(raw, 'conditions')) {
      try {
        conditions = parseConditions(raw.conditions);
      } catch {
        return null;
      }
    }
    operations.push({
      path: typeof raw.path === 'string' ? raw.path : '',
      mode: raw.mode,
      value: Object.hasOwn(raw, 'value') ? raw.value : undefined,
      keepOrigin: raw.keep_origin === true,
      from: typeof raw.from === 'string' ? raw.from : '',
      to: typeof raw.to === 'string' ? raw.to : '',
      conditions,
      logic: typeof raw.logic === 'string' ? raw.logic : 'OR',
    });
  }
  return operations;
}

function comparisonString(value: unknown, sortKeys: boolean): string {
  return typeof value === 'string' ? value : marshal(value, sortKeys);
}

function compareFull(actual: unknown, target: unknown): boolean {
  if (actual === null || target === null) return actual === null && target === null;
  if (typeof actual === 'boolean' || typeof target === 'boolean') {
    return typeof actual === 'boolean' && typeof target === 'boolean' && actual === target;
  }
  if (typeof actual !== typeof target) {
    throw new ParamOverrideRequestValueError('', `compare for different types, got ${typeof actual} and ${typeof target}`);
  }
  if (typeof actual === 'number' && typeof target === 'number') return actual === target;
  if (typeof actual === 'string' && typeof target === 'string') return actual === target;
  return comparisonString(actual, false) === comparisonString(target, true);
}

function translateUnicodeProperty(name: string): string {
  try {
    new RegExp(`\\p{${name}}`, 'u');
    return `\\p{${name}}`;
  } catch {
    try {
      new RegExp(`\\p{Script=${name}}`, 'u');
      return `\\p{Script=${name}}`;
    } catch {
      throw new ParamOverrideError(`invalid Unicode property: ${name}`);
    }
  }
}

function escapeRegexLiteral(character: string): string {
  return '\\^$.*+?()[]{}|'.includes(character) ? `\\${character}` : character;
}

function escapeClassLiteral(character: string): string {
  return '\\[]^'.includes(character) ? `\\${character}` : character;
}

function readHexEscape(pattern: string, start: number, braced: boolean): { source: string; end: number } {
  if (braced) {
    const end = pattern.indexOf('}', start);
    if (end < 0) throw new ParamOverrideError('invalid hexadecimal escape');
    const digits = pattern.slice(start, end);
    if (!/^[0-9a-fA-F]+$/.test(digits)) throw new ParamOverrideError('invalid hexadecimal escape');
    const value = Number.parseInt(digits, 16);
    if (value > 0x10ffff) throw new ParamOverrideError('invalid Unicode code point');
    return { source: `\\u{${digits}}`, end: end + 1 };
  }
  const digits = pattern.slice(start, start + 2);
  if (!/^[0-9a-fA-F]{2}$/.test(digits)) throw new ParamOverrideError('invalid hexadecimal escape');
  return { source: `\\x${digits}`, end: start + 2 };
}

function readOctalEscape(pattern: string, start: number): { source: string; end: number } {
  let end = start;
  while (end < pattern.length && end - start < 3 && /[0-7]/.test(pattern[end])) end += 1;
  if (end === start) throw new ParamOverrideError('invalid octal escape');
  const value = Number.parseInt(pattern.slice(start, end), 8);
  if (value > 0x10ffff) throw new ParamOverrideError('invalid octal escape');
  return { source: `\\u{${value.toString(16)}}`, end };
}

function translateRegexEscape(pattern: string, start: number, inClass: boolean): { source: string; end: number } {
  const character = pattern[start];
  if (character === undefined) throw new ParamOverrideError('trailing backslash in regex');
  if (character === 'p' || character === 'P') {
    let propertyName: string;
    let end: number;
    if (pattern[start + 1] === '{') {
      const close = pattern.indexOf('}', start + 2);
      if (close < 0) throw new ParamOverrideError('invalid Unicode property escape');
      propertyName = pattern.slice(start + 2, close);
      end = close + 1;
    } else {
      propertyName = pattern[start + 1] ?? '';
      end = start + 2;
    }
    const property = translateUnicodeProperty(propertyName);
    return { source: character === 'P' ? `\\P${property.slice(2)}` : property, end };
  }
  if (character === 'x') return readHexEscape(pattern, start + 1, pattern[start + 1] === '{');
  if (/[0-7]/.test(character)) return readOctalEscape(pattern, start);
  if (character === 'a') return { source: '\\x07', end: start + 1 };
  if (inClass && character === 'b') return { source: '\\x08', end: start + 1 };
  if ('bfnrtvBdDsSwW'.includes(character)) return { source: `\\${character}`, end: start + 1 };
  if (character === 'A' && !inClass) return { source: '(?<![\\s\\S])', end: start + 1 };
  if (character === 'z' && !inClass) return { source: '(?![\\s\\S])', end: start + 1 };
  if (character === 'C' && !inClass) return { source: '[\\s\\S]', end: start + 1 };
  if (/[a-zA-Z]/.test(character)) throw new ParamOverrideError(`invalid regex escape: \\${character}`);
  if (inClass && '\\[]^-'.includes(character)) return { source: `\\${character}`, end: start + 1 };
  return { source: inClass ? escapeClassLiteral(character) : escapeRegexLiteral(character), end: start + 1 };
}

function translateCharacterClass(pattern: string, start: number): { source: string; end: number } {
  let index = start + 1;
  let negated = false;
  if (pattern[index] === '^') {
    negated = true;
    index += 1;
  }
  const parts: string[] = [];
  let first = true;
  let negatedPosix: string | null = null;
  while (index < pattern.length) {
    const character = pattern[index];
    if (character === ']' && !first) {
      if (negatedPosix !== null) return { source: `[^${POSIX_CLASSES[negatedPosix]}]`, end: index + 1 };
      return { source: `[${negated ? '^' : ''}${parts.join('')}]`, end: index + 1 };
    }
    if (character === '[' && pattern[index + 1] === ':') {
      const end = pattern.indexOf(':]', index + 2);
      if (end < 0) throw new ParamOverrideError('invalid POSIX character class');
      const name = pattern.slice(index + 2, end);
      const negative = name.startsWith('^');
      const className = negative ? name.slice(1) : name;
      const ranges = POSIX_CLASSES[className];
      if (ranges === undefined) throw new ParamOverrideError(`invalid POSIX character class: ${name}`);
      if (negative) {
        if (parts.length !== 0 || pattern[end + 2] !== ']') {
          throw new ParamOverrideError('negated POSIX class must be the entire class');
        }
        negatedPosix = className;
      } else {
        parts.push(ranges);
      }
      index = end + 2;
      first = false;
      continue;
    }
    if (character === '\\') {
      const escaped = translateRegexEscape(pattern, index + 1, true);
      parts.push(escaped.source);
      index = escaped.end;
      first = false;
      continue;
    }
    parts.push(escapeClassLiteral(character));
    index += 1;
    first = false;
  }
  throw new ParamOverrideError('unclosed character class');
}

function copyRegexFlags(flags: RegexFlags): RegexFlags {
  return { i: flags.i, m: flags.m, s: flags.s, u: flags.u };
}

function regexFlagDifference(before: RegexFlags, after: RegexFlags): string {
  let enabled = '';
  let disabled = '';
  if (before.i !== after.i) {
    if (after.i) enabled += 'i';
    else disabled += 'i';
  }
  if (before.m !== after.m) {
    if (after.m) enabled += 'm';
    else disabled += 'm';
  }
  if (before.s !== after.s) {
    if (after.s) enabled += 's';
    else disabled += 's';
  }
  return enabled + (disabled === '' ? '' : `-${disabled}`);
}

function scopedRegexFlags(flags: RegexFlags): string {
  return `${flags.i ? 'i' : ''}${flags.m ? 'm' : ''}${flags.s ? 's' : ''}`;
}

function openRegexGroup(
  output: string,
  stack: RegexFrame[],
  flags: RegexFlags,
  prefix: string,
): string {
  const modifiers = scopedRegexFlags(flags);
  if (modifiers === '') {
    stack.push({ flags: copyRegexFlags(flags), closes: 1, synthetic: false });
    return output + prefix;
  }
  stack.push({ flags: copyRegexFlags(flags), closes: 2, synthetic: false });
  return output + `(?${modifiers}:` + prefix;
}

function translateGoRegex(pattern: string): { source: string; hasNamedGroups: boolean } {
  let output = '';
  let flags: RegexFlags = { i: false, m: false, s: false, u: false };
  const stack: RegexFrame[] = [];
  let canQuantify = false;
  let hasNamedGroups = false;
  let index = 0;
  while (index < pattern.length) {
    const character = pattern[index];
    if (character === '\\') {
      if (pattern[index + 1] === 'Q') {
        const end = pattern.indexOf('\\E', index + 2);
        const literalEnd = end < 0 ? pattern.length : end;
        for (const literal of pattern.slice(index + 2, literalEnd)) output += escapeRegexLiteral(literal);
        index = end < 0 ? pattern.length : end + 2;
        canQuantify = true;
        continue;
      }
      const escaped = translateRegexEscape(pattern, index + 1, false);
      output += escaped.source;
      canQuantify = !escaped.source.startsWith('(?');
      index = escaped.end;
      continue;
    }
    if (character === '[') {
      const translated = translateCharacterClass(pattern, index);
      output += translated.source;
      index = translated.end;
      canQuantify = true;
      continue;
    }
    if (character === '(') {
      if (pattern[index + 1] !== '?') {
        output = openRegexGroup(output, stack, flags, '(');
        index += 1;
        canQuantify = false;
        continue;
      }
      if (pattern.startsWith('(?:', index)) {
        output = openRegexGroup(output, stack, flags, '(?:');
        index += 3;
        canQuantify = false;
        continue;
      }
      let name: string | null = null;
      if (pattern.startsWith('(?P<', index)) {
        const end = pattern.indexOf('>', index + 4);
        if (end < 0) throw new ParamOverrideError('invalid named capture');
        name = pattern.slice(index + 4, end);
        if (!/^[A-Za-z0-9_]+$/.test(name)) throw new ParamOverrideError('invalid capture name');
        hasNamedGroups = true;
        output = openRegexGroup(output, stack, flags, `(?<${name}>`);
        index = end + 1;
        canQuantify = false;
        continue;
      }
      if (pattern[index + 2] === '<' && pattern[index + 3] !== '=' && pattern[index + 3] !== '!') {
        const end = pattern.indexOf('>', index + 3);
        if (end < 0) throw new ParamOverrideError('invalid named capture');
        name = pattern.slice(index + 3, end);
        if (!/^[A-Za-z0-9_]+$/.test(name)) throw new ParamOverrideError('invalid capture name');
        hasNamedGroups = true;
        output = openRegexGroup(output, stack, flags, `(?<${name}>`);
        index = end + 1;
        canQuantify = false;
        continue;
      }
      let cursor = index + 2;
      let enabled = true;
      let sawFlag = false;
      const updated = copyRegexFlags(flags);
      while (cursor < pattern.length && pattern[cursor] !== ')' && pattern[cursor] !== ':') {
        const flag = pattern[cursor];
        if (flag === '-') {
          if (!sawFlag || !enabled) throw new ParamOverrideError('invalid inline regex flags');
          enabled = false;
        } else if (flag === 'i' || flag === 'm' || flag === 's' || flag === 'U') {
          if (flag === 'U') updated.u = enabled;
          else updated[flag] = enabled;
          sawFlag = true;
        } else {
          throw new ParamOverrideError(`unsupported regex group: (?${flag}`);
        }
        cursor += 1;
      }
      if (!sawFlag || (pattern[cursor] !== ')' && pattern[cursor] !== ':')) {
        throw new ParamOverrideError('invalid inline regex flags');
      }
      const scoped = pattern[cursor] === ':';
      const difference = regexFlagDifference(flags, updated);
      const changed = difference !== '' || flags.u !== updated.u;
      if (scoped) {
        output += changed ? `(?${difference}:` : '(?:';
        stack.push({ flags: updated, closes: 1, synthetic: false });
        cursor += 1;
      } else {
        if (changed) {
          output += `(?${difference}:`;
          stack.push({ flags: updated, closes: 1, synthetic: true });
        }
        flags = updated;
        cursor += 1;
      }
      index = cursor;
      canQuantify = false;
      continue;
    }
    if (character === ')') {
      while (stack.length > 0 && stack[stack.length - 1].synthetic) {
        const frame = stack.pop() as RegexFrame;
        output += ')'.repeat(frame.closes);
      }
      const frame = stack.pop();
      if (frame === undefined) throw new ParamOverrideError('unexpected closing parenthesis');
      output += ')'.repeat(frame.closes);
      flags = copyRegexFlags(frame.flags);
      index += 1;
      canQuantify = true;
      continue;
    }
    if (character === '*' || character === '+' || character === '?') {
      if (!canQuantify) throw new ParamOverrideError(`invalid regex quantifier: ${character}`);
      let lazy = false;
      if (pattern[index + 1] === '?') {
        lazy = true;
        index += 1;
      }
      const resultLazy = flags.u ? !lazy : lazy;
      output += character + (resultLazy ? '?' : '');
      index += 1;
      canQuantify = false;
      continue;
    }
    if (character === '{') {
      const match = /^\{(\d+)(,(\d*))?\}/.exec(pattern.slice(index));
      if (match !== null && canQuantify) {
        let lazy = false;
        const end = index + match[0].length;
        if (pattern[end] === '?') {
          lazy = true;
          index = end;
        } else {
          index = end - 1;
        }
        const resultLazy = flags.u ? !lazy : lazy;
        output += match[0] + (resultLazy ? '?' : '');
        index += 1;
        canQuantify = false;
        continue;
      }
      output += '\\{';
      index += 1;
      canQuantify = true;
      continue;
    }
    if (character === '|') {
      output += '|';
      canQuantify = false;
      index += 1;
      continue;
    }
    if (character === '^') {
      output += '^';
      canQuantify = false;
      index += 1;
      continue;
    }
    if (character === '$') {
      output += flags.m ? '$' : '(?![\\s\\S])';
      canQuantify = false;
      index += 1;
      continue;
    }
    output += character === '.' ? '.' : escapeRegexLiteral(character);
    canQuantify = true;
    index += 1;
  }
  if (stack.some((frame) => !frame.synthetic)) throw new ParamOverrideError('unclosed regex group');
  while (stack.length > 0) {
    const frame = stack.pop() as RegexFrame;
    output += ')'.repeat(frame.closes);
  }
  return { source: output, hasNamedGroups };
}

function compileOverrideRegex(pattern: string, global: boolean): CompiledOverrideRegex {
  const key = `${global ? 'g' : 't'}:${pattern}`;
  const cached = OVERRIDE_REGEX_CACHE.get(key);
  if (cached !== undefined) return cached;
  try {
    const translated = translateGoRegex(pattern);
    const compiled: CompiledOverrideRegex = {
      expression: new RegExp(translated.source, `u${global ? 'g' : ''}`),
      hasNamedGroups: translated.hasNamedGroups,
    };
    OVERRIDE_REGEX_CACHE.set(key, compiled);
    return compiled;
  } catch (error) {
    const message = error instanceof Error ? error.message : formatGoValue(error);
    throw new ParamOverrideError(`invalid regex pattern: ${message}`);
  }
}

function expandGoReplacement(
  replacement: string,
  match: string,
  captures: readonly (string | undefined)[],
  groups: Record<string, string | undefined> | undefined,
): string {
  let output = '';
  for (let index = 0; index < replacement.length; index += 1) {
    if (replacement[index] !== '$') {
      output += replacement[index];
      continue;
    }
    if (replacement[index + 1] === '$') {
      output += '$';
      index += 1;
      continue;
    }
    let name = '';
    let end = index + 1;
    if (replacement[end] === '{') {
      const close = replacement.indexOf('}', end + 1);
      if (close < 0) {
        output += '$';
        continue;
      }
      name = replacement.slice(end + 1, close);
      end = close + 1;
    } else {
      while (end < replacement.length && /[A-Za-z0-9_]/.test(replacement[end])) {
        name += replacement[end];
        end += 1;
      }
    }
    if (name === '') {
      output += '$';
      continue;
    }
    if (/^\d+$/.test(name)) {
      const capture = Number(name);
      output += capture === 0 ? match : (captures[capture - 1] ?? '');
    } else {
      output += groups?.[name] ?? '';
    }
    index = end - 1;
  }
  return output;
}

function regexReplaceAll(value: string, compiled: CompiledOverrideRegex, replacement: string): string {
  compiled.expression.lastIndex = 0;
  return value.replace(compiled.expression, (match: string, ...args: unknown[]) => {
    const offset = compiled.hasNamedGroups ? 3 : 2;
    const captures = (compiled.hasNamedGroups ? args.slice(0, -offset) : args.slice(1, -offset)) as (string | undefined)[];
    const groups = compiled.hasNamedGroups
      ? args[args.length - 3] as Record<string, string | undefined>
      : undefined;
    return expandGoReplacement(replacement, match, captures, groups);
  });
}

function compareCondition(actual: unknown, condition: ConditionOperation): boolean {
  const target = condition.value === undefined ? null : condition.value;
  const mode = condition.mode.toLowerCase();
  if (mode === 'full') return compareFull(actual, target);
  if (mode === 'prefix') return comparisonString(actual, false).startsWith(comparisonString(target, true));
  if (mode === 'suffix') return comparisonString(actual, false).endsWith(comparisonString(target, true));
  if (mode === 'contains') return comparisonString(actual, false).includes(comparisonString(target, true));
  if (mode === 'regex') {
    if (typeof target !== 'string') throw new ParamOverrideError('regex pattern must be a string');
    const compiled = compileOverrideRegex(target, false);
    compiled.expression.lastIndex = 0;
    return compiled.expression.test(comparisonString(actual, false));
  }
  if (mode === 'gt' || mode === 'gte' || mode === 'lt' || mode === 'lte') {
    if (typeof target !== 'number') throw new ParamOverrideError('numeric comparison requires both values to be numbers');
    if (typeof actual !== 'number') {
      throw new ParamOverrideRequestValueError('', 'numeric comparison requires both values to be numbers');
    }
    if (mode === 'gt') return actual > target;
    if (mode === 'gte') return actual >= target;
    if (mode === 'lt') return actual < target;
    return actual <= target;
  }
  throw new ParamOverrideError(`unsupported comparison mode: ${mode}`);
}

function checkSingleCondition(body: unknown, context: Record<string, unknown>, condition: ConditionOperation): boolean {
  const bodySegments = resolveNegativeIndexes(body, parseJsonPath(condition.path));
  let actual = readJsonPath(body, bodySegments);
  if (actual === undefined) actual = readJsonPath(context, parseJsonPath(condition.path));
  if (actual === undefined) return condition.passMissingKey;
  let result: boolean;
  try {
    result = compareCondition(actual, condition);
  } catch (error) {
    if (error instanceof ParamOverrideRequestValueError) {
      throw new ParamOverrideRequestValueError(condition.path, error.message);
    }
    const message = error instanceof Error ? error.message : formatGoValue(error);
    throw new ParamOverrideError(`comparison failed for path ${condition.path}: ${message}`);
  }
  return condition.invert ? !result : result;
}

function checkConditions(
  body: unknown,
  context: Record<string, unknown>,
  conditions: readonly ConditionOperation[],
  logic: string,
): boolean {
  if (conditions.length === 0) return true;
  const results = conditions.map((condition) => checkSingleCondition(body, context, condition));
  return logic.toUpperCase() === 'AND' ? results.every(Boolean) : results.some(Boolean);
}

function normalizeHeaderName(name: string): string {
  return name.trim().toLowerCase();
}

function isPassthroughRule(name: string): boolean {
  return name === '*' || name.startsWith('re:') || name.startsWith('regex:');
}

function sanitizeHeaderMap(value: unknown, preserveRules: boolean): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  if (!isRecord(value)) return result;
  for (const [rawName, rawValue] of Object.entries(value)) {
    const name = normalizeHeaderName(rawName);
    if (name === '') continue;
    const text = formatGoValue(rawValue).trim();
    if (text === '') {
      if (preserveRules && isPassthroughRule(name)) setMember(result, name, '');
      continue;
    }
    setMember(result, name, text);
  }
  return result;
}

function ensureHeaderOverride(context: Record<string, unknown>): Record<string, unknown> {
  if (isRecord(context[HEADER_OVERRIDE_KEY])) return context[HEADER_OVERRIDE_KEY];
  const result: Record<string, unknown> = {};
  setMember(context, HEADER_OVERRIDE_KEY, result);
  return result;
}

function getHeaderValue(context: Record<string, unknown>, rawName: string): string | undefined {
  const name = normalizeHeaderName(rawName);
  if (name === '') return undefined;
  if (!isRecord(context[REQUEST_HEADERS_KEY])) setMember(context, REQUEST_HEADERS_KEY, {});
  const sources = [ensureHeaderOverride(context), context[REQUEST_HEADERS_KEY] as Record<string, unknown>];
  for (const source of sources) {
    if (!Object.hasOwn(source, name)) continue;
    const value = formatGoValue(source[name]).trim();
    if (value !== '') return value;
  }
  return undefined;
}

function splitHeaderTokens(value: string): string[] {
  return value.split(',').map((item) => item.trim()).filter((item) => item !== '');
}

function parseHeaderReplacementTokens(value: unknown): string[] {
  if (value === null || value === undefined) return [];
  if (typeof value === 'string') return splitHeaderTokens(value);
  if (Array.isArray(value)) {
    const tokens: string[] = [];
    for (const item of value) tokens.push(...parseHeaderReplacementTokens(item));
    return uniqueStrings(tokens);
  }
  if (isRecord(value)) throw new ParamOverrideError('header replacement value must be string, array or null');
  const token = formatGoValue(value).trim();
  return token === '' ? [] : [token];
}

function resolveMappedHeaderValue(context: Record<string, unknown>, name: string, mapping: Record<string, unknown>): HeaderValue {
  if (Object.keys(mapping).length === 0) throw new ParamOverrideError('header value mapping cannot be empty');
  const appendTokens = Object.hasOwn(mapping, '$append')
    ? parseHeaderReplacementTokens(mapping.$append)
    : [];
  const keepOnlyDeclared = mapping.$keep_only_declared === true;
  const source = getHeaderValue(context, name);
  const sourceTokens = source === undefined ? [] : splitHeaderTokens(source);
  const hasWildcard = Object.hasOwn(mapping, '*');
  const tokens: string[] = [];
  for (const token of sourceTokens) {
    let replacement: unknown;
    let hasReplacement = Object.hasOwn(mapping, token);
    if (hasReplacement) replacement = mapping[token];
    else if (hasWildcard && !keepOnlyDeclared) {
      replacement = mapping['*'];
      hasReplacement = true;
    }
    if (!hasReplacement) {
      if (!keepOnlyDeclared) tokens.push(token);
      continue;
    }
    tokens.push(...parseHeaderReplacementTokens(replacement));
  }
  tokens.push(...appendTokens);
  const result = uniqueStrings(tokens);
  return { value: result.join(','), hasValue: result.length > 0 };
}

function resolveHeaderValue(value: unknown): HeaderValue {
  if (value === null || value === undefined) throw new ParamOverrideError('header value is required');
  const text = formatGoValue(value).trim();
  return { value: text, hasValue: text !== '' };
}

function setHeaderOverride(
  context: Record<string, unknown>,
  removed: Set<string>,
  rawName: string,
  value: unknown,
  keepOrigin: boolean,
): void {
  const name = normalizeHeaderName(rawName);
  if (name === '') throw new ParamOverrideError('header name is required');
  const headers = ensureHeaderOverride(context);
  if (keepOrigin && Object.hasOwn(headers, name) && formatGoValue(headers[name]).trim() !== '') return;
  const resolved = isRecord(value)
    ? resolveMappedHeaderValue(context, name, value)
    : resolveHeaderValue(value);
  if (!resolved.hasValue) {
    delete headers[name];
    if (!isPassthroughRule(name)) removed.add(name);
    return;
  }
  setMember(headers, name, resolved.value);
  removed.delete(name);
}

function deleteHeaderOverride(context: Record<string, unknown>, removed: Set<string>, rawName: string): void {
  const name = normalizeHeaderName(rawName);
  if (name === '') throw new ParamOverrideError('header name is required');
  delete ensureHeaderOverride(context)[name];
  if (!isPassthroughRule(name)) removed.add(name);
}

function copyHeader(
  context: Record<string, unknown>,
  removed: Set<string>,
  fromName: string,
  toName: string,
  keepOrigin: boolean,
): boolean {
  const from = normalizeHeaderName(fromName);
  const to = normalizeHeaderName(toName);
  if (from === '' || to === '') throw new ParamOverrideError('copy_header from/to is required');
  const value = getHeaderValue(context, from);
  if (value === undefined) return false;
  const headers = ensureHeaderOverride(context);
  if (keepOrigin && Object.hasOwn(headers, to) && formatGoValue(headers[to]).trim() !== '') {
    removed.delete(to);
    return true;
  }
  setMember(headers, to, value);
  removed.delete(to);
  return true;
}

function moveHeader(
  context: Record<string, unknown>,
  removed: Set<string>,
  fromName: string,
  toName: string,
  keepOrigin: boolean,
): void {
  const from = normalizeHeaderName(fromName);
  const to = normalizeHeaderName(toName);
  if (from === '' || to === '') throw new ParamOverrideError('move_header from/to is required');
  if (!copyHeader(context, removed, from, to, keepOrigin)) return;
  deleteHeaderOverride(context, removed, from);
}

function parsePassThroughNames(raw: unknown): string[] {
  if (raw === null || raw === undefined) throw new ParamOverrideError('pass_headers value is required');
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed === '') throw new ParamOverrideError('pass_headers value is required');
    if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
      try {
        return parsePassThroughNames(unmarshal(trimmed));
      } catch (error) {
        if (error instanceof ParamOverrideError) throw error;
      }
    }
    const names = uniqueStrings(trimmed.split(',').map(normalizeHeaderName).filter((name) => name !== ''));
    if (names.length === 0) throw new ParamOverrideError('pass_headers value is invalid');
    return names;
  }
  if (Array.isArray(raw)) {
    const names = uniqueStrings(raw.map((item) => normalizeHeaderName(formatGoValue(item))).filter((name) => name !== ''));
    if (names.length === 0) throw new ParamOverrideError('pass_headers value is invalid');
    return names;
  }
  if (isRecord(raw)) {
    const candidates: string[] = [];
    for (const key of ['headers', 'names', 'header']) {
      if (!Object.hasOwn(raw, key)) continue;
      try {
        candidates.push(...parsePassThroughNames(raw[key]));
      } catch (error) {
        if (!(error instanceof ParamOverrideError)) throw error;
      }
    }
    const names = uniqueStrings(candidates.map(normalizeHeaderName).filter((name) => name !== ''));
    if (names.length === 0) throw new ParamOverrideError('pass_headers value is invalid');
    return names;
  }
  throw new ParamOverrideError('pass_headers value must be string, array or object');
}

function parseSyncTarget(spec: string): SyncTarget {
  const raw = spec.trim();
  if (raw === '') throw new ParamOverrideError('sync_fields target is required');
  const colon = raw.indexOf(':');
  if (colon < 0) return { kind: 'json', key: raw };
  const kind = raw.slice(0, colon).trim().toLowerCase();
  const key = raw.slice(colon + 1).trim();
  if (key === '') throw new ParamOverrideError(`sync_fields target key is required: ${raw}`);
  if (kind === 'json' || kind === 'body') return { kind: 'json', key };
  if (kind === 'header') return { kind: 'header', key };
  throw new ParamOverrideError(`sync_fields target prefix is invalid: ${raw}`);
}

function readSyncTarget(body: Record<string, unknown>, context: Record<string, unknown>, target: SyncTarget): unknown {
  if (target.kind === 'header') {
    const value = getHeaderValue(context, target.key);
    return value === undefined || value.trim() === '' ? undefined : value;
  }
  const segments = resolveNegativeIndexes(body, parseJsonPath(target.key));
  const value = readJsonPath(body, segments);
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string' && value.trim() === '') return undefined;
  return value;
}

function writeSyncTarget(
  body: Record<string, unknown>,
  context: Record<string, unknown>,
  removed: Set<string>,
  target: SyncTarget,
  value: unknown,
): void {
  if (target.kind === 'header') {
    setHeaderOverride(context, removed, target.key, value, false);
    return;
  }
  const segments = resolveNegativeIndexes(body, parseJsonPath(target.key));
  writeJsonPath(body, segments, cloneJson(value));
}

function syncFields(
  body: Record<string, unknown>,
  context: Record<string, unknown>,
  removed: Set<string>,
  fromSpec: string,
  toSpec: string,
): void {
  const from = parseSyncTarget(fromSpec);
  const to = parseSyncTarget(toSpec);
  const fromValue = readSyncTarget(body, context, from);
  const toValue = readSyncTarget(body, context, to);
  if (fromValue !== undefined && toValue === undefined) writeSyncTarget(body, context, removed, to, fromValue);
  else if (toValue !== undefined && fromValue === undefined) writeSyncTarget(body, context, removed, from, toValue);
}

function parsePruneOptions(raw: unknown): PruneOptions {
  const options: PruneOptions = { conditions: [], logic: 'AND', recursive: true };
  if (raw === null || raw === undefined) throw new ParamOverrideError('prune_objects value is required');
  if (typeof raw === 'string') {
    const value = raw.trim();
    if (value === '') throw new ParamOverrideError('prune_objects value is required');
    options.conditions.push({ path: 'type', mode: 'full', value, invert: false, passMissingKey: false });
    return options;
  }
  if (!isRecord(raw)) throw new ParamOverrideError('prune_objects value must be string or object');
  if (typeof raw.logic === 'string' && raw.logic.trim() !== '') options.logic = raw.logic;
  if (typeof raw.recursive === 'boolean') options.recursive = raw.recursive;
  if (Object.hasOwn(raw, 'conditions')) options.conditions.push(...parseConditions(raw.conditions));
  if (Object.hasOwn(raw, 'where')) {
    if (!isRecord(raw.where)) throw new ParamOverrideError('prune_objects where must be object');
    for (const [rawPath, value] of Object.entries(raw.where)) {
      const path = rawPath.trim();
      if (path === '') continue;
      options.conditions.push({ path, mode: 'full', value, invert: false, passMissingKey: false });
    }
  }
  if (Object.hasOwn(raw, 'type')) {
    options.conditions.push({ path: 'type', mode: 'full', value: raw.type, invert: false, passMissingKey: false });
  }
  if (options.conditions.length === 0) throw new ParamOverrideError('prune_objects conditions are required');
  return options;
}

function collectPrunedObjects(
  node: unknown,
  segments: readonly string[],
  context: Record<string, unknown>,
  options: PruneOptions,
  root: boolean,
  pruned: PrunedPath[],
): boolean {
  if (Array.isArray(node)) {
    for (let index = 0; index < node.length; index += 1) {
      const path = [...segments, String(index)];
      if (collectPrunedObjects(node[index], path, context, options, false, pruned)) {
        pruned.push({ segments: path });
      }
    }
    return false;
  }
  if (!isRecord(node)) return false;
  if (!root && checkConditions(node, context, options.conditions, options.logic)) return true;
  if (!options.recursive) return false;
  for (const [key, child] of Object.entries(node)) {
    const path = [...segments, key];
    if (collectPrunedObjects(child, path, context, options, false, pruned)) {
      pruned.push({ segments: path });
    }
  }
  return false;
}

function pruneObjects(
  body: Record<string, unknown>,
  context: Record<string, unknown>,
  segments: readonly string[],
  raw: unknown,
): void {
  const options = parsePruneOptions(raw);
  const target = readJsonPath(body, segments);
  if (target === undefined) return;
  const pruned: PrunedPath[] = [];
  collectPrunedObjects(target, segments, context, options, true, pruned);
  for (let index = pruned.length - 1; index >= 0; index -= 1) {
    deleteJsonPath(body, pruned[index].segments);
  }
}

function mergeJsonObject(
  body: Record<string, unknown>,
  segments: readonly string[],
  value: unknown,
  keepOrigin: boolean,
): void {
  if (value === null || value === undefined) return;
  if (!isRecord(value)) throw new ParamOverrideError('object merge value must be an object');
  for (const key of Object.keys(value).sort()) {
    const target = [...segments, key];
    const current = readJsonPath(body, target);
    if (keepOrigin && current !== undefined && current !== null) continue;
    writeJsonPath(body, target, cloneJson(value[key]));
  }
}

function modifyValue(
  body: Record<string, unknown>,
  segments: readonly string[],
  value: unknown,
  keepOrigin: boolean,
  prepend: boolean,
): void {
  const current = readJsonPath(body, segments);
  if (Array.isArray(current)) {
    const addition = Array.isArray(value) ? cloneJson(value) : [cloneJson(value)];
    const updated = prepend ? [...addition, ...current] : [...current, ...addition];
    writeJsonPath(body, segments, updated);
    return;
  }
  if (typeof current === 'string') {
    const text = formatGoValue(value);
    writeJsonPath(body, segments, prepend ? text + current : current + text);
    return;
  }
  if (isRecord(current)) {
    mergeJsonObject(body, segments, value, keepOrigin);
    return;
  }
  throw new ParamOverrideError('operation not supported for this value type');
}

function modifyStringAffix(
  body: Record<string, unknown>,
  segments: readonly string[],
  value: unknown,
  mode: 'trim_prefix' | 'trim_suffix' | 'ensure_prefix' | 'ensure_suffix',
): void {
  const current = readJsonPath(body, segments);
  if (typeof current !== 'string') throw new ParamOverrideError('operation not supported for this value type');
  if (value === null || value === undefined) throw new ParamOverrideError(`${mode.split('_')[0]} value is required`);
  const affix = formatGoValue(value);
  if (mode.startsWith('ensure') && affix === '') throw new ParamOverrideError('ensure value is required');
  if (mode === 'trim_prefix') writeJsonPath(body, segments, current.startsWith(affix) ? current.slice(affix.length) : current);
  else if (mode === 'trim_suffix') writeJsonPath(body, segments, current.endsWith(affix) ? current.slice(0, current.length - affix.length) : current);
  else if (mode === 'ensure_prefix') writeJsonPath(body, segments, current.startsWith(affix) ? current : affix + current);
  else writeJsonPath(body, segments, current.endsWith(affix) ? current : current + affix);
}

function transformString(
  body: Record<string, unknown>,
  segments: readonly string[],
  transform: (value: string) => string,
): void {
  const current = readJsonPath(body, segments);
  if (typeof current !== 'string') throw new ParamOverrideError('operation not supported for this value type');
  writeJsonPath(body, segments, transform(current));
}

function parseReturnError(value: unknown): ParamOverrideError {
  let message = '';
  let code: string = ErrorCode.InvalidRequest;
  let status = 400;
  let type = 'invalid_request_error';
  let skipRetry = true;
  if (typeof value === 'string') message = value.trim();
  else if (isRecord(value)) {
    if (typeof value.message === 'string') message = value.message.trim();
    if (message === '' && typeof value.msg === 'string') message = value.msg.trim();
    if (Object.hasOwn(value, 'code')) {
      const candidate = formatGoValue(value.code).trim();
      if (candidate !== '') code = candidate;
    }
    if (typeof value.type === 'string' && value.type.trim() !== '') type = value.type.trim();
    if (typeof value.skip_retry === 'boolean') skipRetry = value.skip_retry;
    const rawStatus = Object.hasOwn(value, 'status_code') ? value.status_code : value.status;
    if (rawStatus !== undefined) {
      if (typeof rawStatus !== 'number' || !Number.isSafeInteger(rawStatus)) {
        throw new ParamOverrideError('return_error status must be an integer');
      }
      status = rawStatus;
    }
  } else {
    throw new ParamOverrideError('return_error value must be string or object');
  }
  if (message === '') throw new ParamOverrideError('return_error message is required');
  if (status < 100 || status > 511) throw new ParamOverrideError(`return_error status code out of range: ${status}`);
  return new ParamOverrideError(message, code, status, type, skipRetry, true);
}

function applyBodyOperation(
  body: Record<string, unknown>,
  context: Record<string, unknown>,
  removed: Set<string>,
  operation: ParamOperation,
): void {
  const mode = operation.mode;
  if (!['delete', 'set', 'prepend', 'append', 'trim_prefix', 'trim_suffix', 'ensure_prefix', 'ensure_suffix',
    'trim_space', 'to_lower', 'to_upper', 'replace', 'regex_replace', 'prune_objects'].includes(mode)) return;
  const paths = resolveOperationPaths(body, operation.path);
  for (const segments of paths) {
    if (mode === 'delete') {
      deleteJsonPath(body, segments);
    } else if (mode === 'set') {
      if (operation.keepOrigin && readJsonPath(body, segments) !== undefined) continue;
      writeJsonPath(body, segments, cloneJson(operation.value));
    } else if (mode === 'prepend' || mode === 'append') {
      modifyValue(body, segments, operation.value, operation.keepOrigin, mode === 'prepend');
    } else if (mode === 'trim_prefix' || mode === 'trim_suffix' || mode === 'ensure_prefix' || mode === 'ensure_suffix') {
      modifyStringAffix(body, segments, operation.value, mode);
    } else if (mode === 'trim_space') {
      transformString(body, segments, trimGoSpace);
    } else if (mode === 'to_lower') {
      transformString(body, segments, (value) => value.toLowerCase());
    } else if (mode === 'to_upper') {
      transformString(body, segments, (value) => value.toUpperCase());
    } else if (mode === 'replace') {
      if (operation.from === '') throw new ParamOverrideError('replace from is required');
      transformString(body, segments, (value) => value.replaceAll(operation.from, operation.to));
    } else if (mode === 'regex_replace') {
      if (operation.from === '') throw new ParamOverrideError('regex pattern is required');
      const compiled = compileOverrideRegex(operation.from, true);
      transformString(body, segments, (value) => regexReplaceAll(value, compiled, operation.to));
    } else {
      pruneObjects(body, context, segments, operation.value);
    }
  }
}

function applyOperation(
  body: Record<string, unknown>,
  context: Record<string, unknown>,
  removed: Set<string>,
  operation: ParamOperation,
): void {
  if (!checkConditions(body, context, operation.conditions, operation.logic)) return;
  const mode = operation.mode;
  if (mode === 'return_error') throw parseReturnError(operation.value);
  if (mode === 'set_header') {
    setHeaderOverride(context, removed, operation.path, operation.value, operation.keepOrigin);
    return;
  }
  if (mode === 'delete_header') {
    deleteHeaderOverride(context, removed, operation.path);
    return;
  }
  if (mode === 'copy_header' || mode === 'move_header') {
    const from = operation.from.trim() || operation.path.trim();
    const to = operation.to.trim() || operation.path.trim();
    if (mode === 'copy_header') copyHeader(context, removed, from, to, operation.keepOrigin);
    else moveHeader(context, removed, from, to, operation.keepOrigin);
    return;
  }
  if (mode === 'pass_headers') {
    for (const name of parsePassThroughNames(operation.value)) {
      if (!copyHeader(context, removed, name, name, operation.keepOrigin)) continue;
    }
    return;
  }
  if (mode === 'sync_fields') {
    syncFields(body, context, removed, operation.from, operation.to);
    return;
  }
  if (mode === 'copy' || mode === 'move') {
    if (mode === 'copy' && (operation.from === '' || operation.to === '')) {
      throw new ParamOverrideError('copy from/to is required');
    }
    const from = resolveNegativeIndexes(body, parseJsonPath(operation.from));
    const to = resolveNegativeIndexes(body, parseJsonPath(operation.to));
    const source = readJsonPath(body, from);
    if (source === undefined) throw new ParamOverrideError(`source path does not exist: ${operation.from}`);
    writeJsonPath(body, to, cloneJson(source));
    if (mode === 'move') deleteJsonPath(body, from);
    return;
  }
  applyBodyOperation(body, context, removed, operation);
  if (!['delete', 'set', 'prepend', 'append', 'trim_prefix', 'trim_suffix', 'ensure_prefix', 'ensure_suffix',
    'trim_space', 'to_lower', 'to_upper', 'replace', 'regex_replace', 'prune_objects'].includes(mode)) {
    throw new ParamOverrideError(`unknown operation: ${mode}`);
  }
}

export function applyParamOverride(
  body: Record<string, unknown>,
  override: unknown,
  context?: Record<string, unknown>,
): ParamOverrideResult {
  try {
    const resultBody = cloneJson(body);
    const resultContext = cloneJson(context ?? {});
    for (const key of [HEADER_OVERRIDE_KEY, REQUEST_HEADERS_KEY]) {
      if (isRecord(resultContext[key])) {
        setMember(resultContext, key, sanitizeHeaderMap(resultContext[key], key === HEADER_OVERRIDE_KEY));
      }
    }
    const removed = new Set<string>();
    if (override !== null && override !== undefined) {
      if (!isRecord(override)) throw new ParamOverrideError('param override must be an object');
      const operations = tryParseOperations(override);
      if (operations === null) {
        for (const [key, value] of Object.entries(override)) writeJsonPath(resultBody, [key], cloneJson(value));
      } else {
        for (const [key, value] of Object.entries(override)) {
          if (key.trim().toLowerCase() === 'operations') continue;
          writeJsonPath(resultBody, [key], cloneJson(value));
        }
        for (const operation of operations) applyOperation(resultBody, resultContext, removed, operation);
      }
    }
    const headerOverride = isRecord(resultContext[HEADER_OVERRIDE_KEY]) ? resultContext[HEADER_OVERRIDE_KEY] : {};
    return { body: resultBody, headerOverride, removedHeaders: [...removed].sort() };
  } catch (error) {
    if (error instanceof ParamOverrideError) throw error;
    const message = error instanceof Error ? error.message : formatGoValue(error);
    throw new ParamOverrideError(message, PARAM_OVERRIDE_ERROR_CODE, 400);
  }
}
