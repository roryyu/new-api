import { Buffer } from 'node:buffer';

import { marshal, unmarshal } from '../common/json';

type JsonNodeType =
  | 'object'
  | 'array'
  | 'string'
  | 'number'
  | 'true'
  | 'false'
  | 'null'
  | 'raw'
  | 'missing';

interface JsonMember {
  key: string;
  rawKey: string;
  value: JsonNode;
}

interface JsonNode {
  type: JsonNodeType;
  raw: string;
  value: string | number | boolean | null;
  members?: JsonMember[];
  items?: JsonNode[];
  modifierRaw?: string;
}

export interface AffinityJsonResult {
  exists: boolean;
  text: string;
}

interface JsonParser {
  source: string;
  offset: number;
}

interface ObjectComponent {
  key: string;
  wild: boolean;
  more: boolean;
  rest: string;
  piped: boolean;
  pipe: string;
}

interface QueryCondition {
  on: boolean;
  all: boolean;
  path: string;
  operator: string;
  operand: string;
}

interface ArrayComponent {
  part: string;
  hash: boolean;
  alog: boolean;
  alogKey: string;
  query: QueryCondition;
  more: boolean;
  rest: string;
  piped: boolean;
  pipe: string;
}

interface ModifierCall {
  name: string;
  arg: string;
  rest: string;
}

interface SubSelection {
  name: string;
  path: string;
}

interface PrettyOptions {
  width: number;
  prefix: string;
  indent: string;
  sortKeys: boolean;
}

const MISSING_NODE: JsonNode = { type: 'missing', raw: '', value: null };
const BUILTIN_MODIFIERS = new Set([
  'reverse',
  'ugly',
  'pretty',
  'this',
  'valid',
  'flatten',
  'join',
  'keys',
  'values',
  'tostr',
  'fromstr',
  'group',
  'dig',
]);

export function extractAffinityJson(source: string, path: string): AffinityJsonResult {
  if (path === '') return { exists: false, text: '' };
  try {
    const root = parseSourceNode(source);
    const selected = selectPath(root, path);
    if (!nodeExists(selected)) return { exists: false, text: '' };
    return { exists: true, text: affinityNodeText(selected) };
  } catch {
    return { exists: false, text: '' };
  }
}

function parseSourceNode(source: string): JsonNode {
  const offset = skipLooseSpace(source, 0);
  if (offset >= source.length) return { ...MISSING_NODE, modifierRaw: source };
  const char = source[offset];
  if (char === '{' || char === '[') {
    const parsed = parseLooseNode(source, offset, source.length)?.node ?? rawNode(source.slice(offset));
    return { ...parsed, raw: source, modifierRaw: source };
  }
  const open = firstContainerOpen(source);
  if (open >= 0) {
    const parsed = parseLooseNode(source, open, source.length)?.node ?? rawNode(source.slice(open));
    return { ...parsed, raw: source.slice(open), modifierRaw: source };
  }
  return { ...parseOutNode(source), modifierRaw: source };
}

function firstContainerOpen(source: string): number {
  const object = source.indexOf('{');
  const array = source.indexOf('[');
  if (object < 0) return array;
  if (array < 0) return object;
  return Math.min(object, array);
}

function parseDocument(source: string): JsonNode {
  const parser: JsonParser = { source, offset: 0 };
  const root = parseNode(parser);
  skipSpace(parser);
  if (parser.offset !== source.length) throw new SyntaxError('invalid JSON document');
  return root;
}

function parseNode(parser: JsonParser): JsonNode {
  skipSpace(parser);
  const start = parser.offset;
  const char = parser.source[start];
  if (char === '{') return parseObject(parser, start);
  if (char === '[') return parseArray(parser, start);
  if (char === '"') {
    const value = parseString(parser);
    return finishNode(parser, start, 'string', value);
  }
  for (const [literal, type, value] of [
    ['true', 'true', true],
    ['false', 'false', false],
    ['null', 'null', null],
  ] as const) {
    if (parser.source.startsWith(literal, start)) {
      parser.offset += literal.length;
      return finishNode(parser, start, type, value);
    }
  }
  const number = parser.source.slice(start).match(/^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/);
  if (number === null) throw new SyntaxError('invalid JSON value');
  parser.offset += number[0].length;
  return finishNode(parser, start, 'number', Number(number[0]));
}

function parseObject(parser: JsonParser, start: number): JsonNode {
  parser.offset += 1;
  const members: JsonMember[] = [];
  skipSpace(parser);
  if (parser.source[parser.offset] === '}') {
    parser.offset += 1;
    return objectNode(members, parser.source.slice(start, parser.offset));
  }
  let closed = false;
  while (parser.offset < parser.source.length) {
    skipSpace(parser);
    if (parser.source[parser.offset] !== '"') throw new SyntaxError('invalid JSON object key');
    const keyStart = parser.offset;
    const key = parseString(parser);
    const rawKey = parser.source.slice(keyStart, parser.offset);
    skipSpace(parser);
    if (parser.source[parser.offset++] !== ':') throw new SyntaxError('invalid JSON object');
    members.push({ key, rawKey, value: parseNode(parser) });
    skipSpace(parser);
    const separator = parser.source[parser.offset++];
    if (separator === '}') {
      closed = true;
      break;
    }
    if (separator !== ',') throw new SyntaxError('invalid JSON object');
  }
  if (!closed) throw new SyntaxError('unterminated JSON object');
  return objectNode(members, parser.source.slice(start, parser.offset));
}

function parseArray(parser: JsonParser, start: number): JsonNode {
  parser.offset += 1;
  const items: JsonNode[] = [];
  skipSpace(parser);
  if (parser.source[parser.offset] === ']') {
    parser.offset += 1;
    return arrayNode(items, parser.source.slice(start, parser.offset));
  }
  let closed = false;
  while (parser.offset < parser.source.length) {
    items.push(parseNode(parser));
    skipSpace(parser);
    const separator = parser.source[parser.offset++];
    if (separator === ']') {
      closed = true;
      break;
    }
    if (separator !== ',') throw new SyntaxError('invalid JSON array');
  }
  if (!closed) throw new SyntaxError('unterminated JSON array');
  return arrayNode(items, parser.source.slice(start, parser.offset));
}

function parseString(parser: JsonParser): string {
  const start = parser.offset;
  parser.offset += 1;
  while (parser.offset < parser.source.length) {
    const char = parser.source[parser.offset++];
    if (char === '\\') parser.offset += 1;
    else if (char === '"') {
      const raw = parser.source.slice(start, parser.offset);
      unmarshal(raw);
      return decodeEscapedText(raw.slice(1, -1));
    }
  }
  throw new SyntaxError('unterminated JSON string');
}

function finishNode(
  parser: JsonParser,
  start: number,
  type: JsonNodeType,
  value: string | number | boolean | null,
): JsonNode {
  return { type, raw: parser.source.slice(start, parser.offset), value };
}

function skipSpace(parser: JsonParser): void {
  while (parser.offset < parser.source.length && /[\t\n\r ]/.test(parser.source[parser.offset])) parser.offset += 1;
}

function nodeExists(node: JsonNode): boolean {
  return node.type !== 'missing';
}

function selectPath(node: JsonNode, path: string): JsonNode {
  if (path.startsWith('@')) {
    const call = parseModifierCall(path);
    if (call !== null) {
      const raw = node.modifierRaw ?? node.raw;
      const modified = applyModifier(call.name, call.arg, raw);
      return call.rest === '' || !['|', '.'].includes(call.rest[0]) ? modified : selectPath(modified, call.rest.slice(1));
    }
  }
  if (path.startsWith('!')) {
    const literal = parseLiteral(path);
    if (literal !== null) {
      return literal.rest === '' || !['|', '.'].includes(literal.rest[0]) ? literal.node : selectPath(literal.node, literal.rest.slice(1));
    }
  }
  if (path.startsWith('[') || path.startsWith('{')) {
    const selections = readSubSelections(node, path);
    if (selections !== null) {
      if (selections.rest !== '' && selections.rest[0] !== '|' && selections.rest[0] !== '.') {
        return selectPath(node, selections.rest);
      }
      let selected: JsonNode;
      if (path[0] === '[') {
        selected = nodeFromRaw(`[${selections.values.map(({ value }) => value.raw).join(',')}]`);
      } else {
        selected = nodeFromRaw(`{${selections.values.map(({ name, value }) => `${name}:${value.raw}`).join(',')}}`);
      }
      return selections.rest === '' ? selected : selectPath(selected, selections.rest.slice(1));
    }
    return selectPath(node, '');
  }
  if (node.type === 'object') return selectObject(node, path);
  if (node.type === 'array') return selectArray(node, path);
  return MISSING_NODE;
}

function selectObject(node: JsonNode, path: string): JsonNode {
  const component = readObjectComponent(path);
  for (const member of node.members ?? []) {
    const matches = component.wild
      ? globMatch(member.key, component.key)
      : member.key === component.key;
    if (!matches) continue;
    let selected = member.value;
    if (component.more) {
      selected = selected.type === 'object' || selected.type === 'array'
        ? selectPath(selected, component.rest)
        : MISSING_NODE;
      if (!nodeExists(selected)) continue;
    }
    return component.piped ? selectPath(selected, component.pipe) : selected;
  }
  return component.piped ? selectPath(MISSING_NODE, component.pipe) : MISSING_NODE;
}

function selectArray(node: JsonNode, path: string): JsonNode {
  const component = readArrayComponent(path);
  const items = node.items ?? [];
  if (component.hash && component.query.on) {
    return selectArrayQuery(node, component);
  }
  if (component.hash && component.alog) {
    const split = splitPipe(component.alogKey);
    const pathPart = split.ok ? split.left : component.alogKey;
    const values: JsonNode[] = [];
    for (const item of items) {
      const selected = selectPath(item, pathPart);
      if (nodeExists(selected)) values.push(selected);
    }
    let selected = arrayNode(values);
    if (split.ok) selected = selectPath(selected, split.right);
    else if (component.piped) selected = selectPath(selected, component.pipe);
    return selected;
  }
  if (component.hash && component.part === '#') {
    const selected = numberNode(items.length);
    return component.piped ? selectPath(selected, component.pipe) : selected;
  }
  const index = arrayIndex(component.part);
  if (index === null || index >= items.length) {
    return component.piped ? selectPath(MISSING_NODE, component.pipe) : MISSING_NODE;
  }
  let selected = items[index];
  if (component.more) {
    selected = selected.type === 'object' || selected.type === 'array'
      ? selectPath(selected, component.rest)
      : MISSING_NODE;
  }
  return component.piped ? selectPath(selected, component.pipe) : selected;
}

function selectArrayQuery(node: JsonNode, component: ArrayComponent): JsonNode {
  const items = node.items ?? [];
  const split = component.more ? splitPipe(component.rest) : { left: '', right: '', ok: false };
  const rest = split.ok ? split.left : component.rest;
  const matched: JsonNode[] = [];
  let queryMatched = false;
  for (const item of items) {
    if (!matchesQuery(item, component.query)) continue;
    queryMatched = true;
    const selected = component.more
      ? item.type === 'object' || item.type === 'array'
        ? selectPath(item, rest)
        : MISSING_NODE
      : item;
    if (!component.query.all) {
      if (split.ok) return selectPath(selected, split.right);
      return component.piped ? selectPath(selected, component.pipe) : selected;
    }
    if (nodeExists(selected)) matched.push(selected);
  }
  if (!component.query.all) {
    return component.piped ? selectPath(MISSING_NODE, component.pipe) : MISSING_NODE;
  }
  let selected = arrayNode(matched);
  if (queryMatched && split.ok) selected = selectPath(selected, split.right);
  else if (component.piped) selected = selectPath(selected, component.pipe);
  return selected;
}

function readObjectComponent(path: string): ObjectComponent {
  const component: ObjectComponent = { key: '', wild: false, more: false, rest: '', piped: false, pipe: '' };
  let key = '';
  for (let index = 0; index < path.length; index += 1) {
    const char = path[index];
    if (char === '|') {
      component.key = key;
      component.piped = true;
      component.pipe = path.slice(index + 1);
      return component;
    }
    if (char === '.') {
      component.key = key;
      const rest = path.slice(index + 1);
      if (dotPipe(rest)) {
        component.piped = true;
        component.pipe = rest;
      } else {
        component.more = true;
        component.rest = rest;
      }
      return component;
    }
    if (char === '*' || char === '?') component.wild = true;
    if (char === '\\') {
      index += 1;
      if (index < path.length) key += path[index];
    } else {
      key += char;
    }
  }
  component.key = key;
  return component;
}

function readArrayComponent(path: string): ArrayComponent {
  const component: ArrayComponent = {
    part: path,
    hash: false,
    alog: false,
    alogKey: '',
    query: { on: false, all: false, path: '', operator: '', operand: '' },
    more: false,
    rest: '',
    piped: false,
    pipe: '',
  };
  for (let index = 0; index < path.length; index += 1) {
    const char = path[index];
    if (char === '|') {
      component.part = path.slice(0, index);
      component.piped = true;
      component.pipe = path.slice(index + 1);
      return component;
    }
    if (char === '.') {
      component.part = path.slice(0, index);
      const rest = path.slice(index + 1);
      if (!component.hash && dotPipe(rest)) {
        component.piped = true;
        component.pipe = rest;
      } else {
        component.more = true;
        component.rest = rest;
      }
      return component;
    }
    if (char !== '#' || index !== 0 || path.length === 1) continue;
    component.hash = true;
    if (path[1] === '.') {
      component.alog = true;
      component.alogKey = path.slice(2);
      return component;
    }
    if (path[1] === '(' || path[1] === '[') {
      component.query.on = true;
      const parsed = parseQuery(path);
      if (parsed === null) {
        component.part = path;
        return component;
      }
      component.query = parsed.query;
      component.query.all = path[parsed.end] === '#';
      index = parsed.end - 1;
    }
  }
  return component;
}

function dotPipe(path: string): boolean {
  if (path.startsWith('[') || path.startsWith('{')) return true;
  if (!path.startsWith('@')) return false;
  let index = 1;
  while (index < path.length && !['.', '|', ':'].includes(path[index])) index += 1;
  return BUILTIN_MODIFIERS.has(path.slice(1, index));
}

function arrayIndex(path: string): number | null {
  if (!/^[0-9]+$/.test(path)) return null;
  const index = Number(path);
  return Number.isSafeInteger(index) ? index : null;
}

function parseQuery(path: string): { query: QueryCondition; end: number } | null {
  let depth = 1;
  let operatorAt = 0;
  let operandEscaped = false;
  let index = 2;
  for (; index < path.length; index += 1) {
    const char = path[index];
    if (depth === 1 && operatorAt === 0 && ['!', '=', '<', '>', '%'].includes(char)) {
      operatorAt = index;
      continue;
    }
    if (char === '\\') {
      index += 1;
      continue;
    }
    if (char === '(' || char === '[') {
      depth += 1;
      continue;
    }
    if (char === ')' || char === ']') {
      depth -= 1;
      if (depth === 0) break;
      continue;
    }
    if (char === '"') {
      for (index += 1; index < path.length; index += 1) {
        if (path[index] === '\\') {
          operandEscaped = true;
          index += 1;
        } else if (path[index] === '"') {
          break;
        }
      }
    }
  }
  if (depth > 0) return null;
  const query: QueryCondition = { on: true, all: false, path: '', operator: '', operand: '' };
  if (operatorAt === 0) {
    query.path = trimText(path.slice(2, index));
    return { query, end: index + 1 };
  }
  query.path = trimText(path.slice(2, operatorAt));
  let value = trimText(path.slice(operatorAt, index));
  let operatorLength = 1;
  if (value.length > 1) {
    if ((value[1] === '=' && ['!', '<', '>'].includes(value[0])) || (value[0] === '!' && value[1] === '%')) {
      operatorLength = 2;
    } else if (value[0] === '=' && value[1] === '=') {
      value = value.slice(1);
    } else if (value[0] === '!') {
      operatorLength = 0;
    }
  }
  query.operator = value.slice(0, operatorLength);
  query.operand = trimText(value.slice(operatorLength));
  if (query.operand.length >= 2 && query.operand.startsWith('"') && query.operand.endsWith('"')) {
    const raw = query.operand.slice(1, -1);
    query.operand = operandEscaped ? decodeQueryString(raw) : raw;
  }
  return { query, end: index + 1 };
}

function decodeQueryString(source: string): string {
  for (let index = 0; index < source.length; index += 1) {
    if (source.charCodeAt(index) < 0x20) return decodeEscapedText(source.slice(0, index));
  }
  return decodeEscapedText(source);
}

function decodeEscapedText(source: string): string {
  let result = '';
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    if (char !== '\\') {
      result += char;
      continue;
    }
    if (index + 1 >= source.length) return result;
    const escaped = source[index + 1];
    switch (escaped) {
      case '"': case '\\': case '/': result += escaped; index += 1; break;
      case 'b': result += '\b'; index += 1; break;
      case 'f': result += '\f'; index += 1; break;
      case 'n': result += '\n'; index += 1; break;
      case 'r': result += '\r'; index += 1; break;
      case 't': result += '\t'; index += 1; break;
      case 'u': {
        const first = parseHex4(source, index + 2);
        if (first === null) return result;
        index += 6;
        let codePoint = first;
        if (first >= 0xd800 && first <= 0xdfff) {
          codePoint = 0xfffd;
          if (source[index] === '\\' && source[index + 1] === 'u') {
            const second = parseHex4(source, index + 2);
            if (second !== null) {
              if (first <= 0xdbff && second >= 0xdc00 && second <= 0xdfff) {
                codePoint = 0x10000 + ((first - 0xd800) << 10) + second - 0xdc00;
              }
              index += 6;
            }
          }
        }
        result += String.fromCodePoint(codePoint);
        break;
      }
      default: return result;
    }
  }
  return result;
}

function parseHex4(source: string, start: number): number | null {
  if (start + 4 > source.length) return null;
  let value = 0;
  for (let index = start; index < start + 4; index += 1) {
    const char = source[index];
    const digit = char >= '0' && char <= '9' ? char.charCodeAt(0) - 0x30
      : char >= 'a' && char <= 'f' ? char.charCodeAt(0) - 0x57
        : char >= 'A' && char <= 'F' ? char.charCodeAt(0) - 0x37 : -1;
    if (digit < 0) return null;
    value = (value << 4) | digit;
  }
  return value;
}

function trimText(source: string): string {
  return source.replace(/^[\x00-\x20]+|[\x00-\x20]+$/g, '');
}

function goTrimSpace(source: string): string {
  return source.replace(/^[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+|[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+$/g, '');
}

function matchesQuery(element: JsonNode, query: QueryCondition): boolean {
  let value = element.type === 'object' || element.type === 'array'
    ? selectPath(element, query.path)
    : query.path === '' ? element : MISSING_NODE;
  let operand = query.operand;
  if (operand.startsWith('~')) {
    let matches = false;
    switch (operand.slice(1)) {
      case '*': matches = nodeExists(value); break;
      case 'null': matches = value.type === 'null' || value.type === 'missing'; break;
      case 'true': matches = queryTruthy(value); break;
      case 'false': matches = queryFalsy(value); break;
      default: return false;
    }
    operand = 'true';
    value = matches ? booleanNode(true) : booleanNode(false);
  }
  if (!nodeExists(value) || query.operator === '') return nodeExists(value);
  if (value.type === 'string') {
    const left = String(value.value);
    switch (query.operator) {
      case '=': return left === operand;
      case '!=': return left !== operand;
      case '<': return compareBytes(left, operand) < 0;
      case '<=': return compareBytes(left, operand) <= 0;
      case '>': return compareBytes(left, operand) > 0;
      case '>=': return compareBytes(left, operand) >= 0;
      case '%': return globMatch(left, operand);
      case '!%': return !globMatch(left, operand);
      default: return false;
    }
  }
  if (value.type === 'number') {
    const right = goParseFloat(operand);
    const left = Number(value.value);
    switch (query.operator) {
      case '=': return left === right;
      case '!=': return left !== right;
      case '<': return left < right;
      case '<=': return left <= right;
      case '>': return left > right;
      case '>=': return left >= right;
      default: return false;
    }
  }
  if (value.type === 'true') {
    switch (query.operator) {
      case '=': return operand === 'true';
      case '!=': return operand !== 'true';
      case '>': return operand === 'false';
      case '>=': return true;
      default: return false;
    }
  }
  if (value.type === 'false') {
    switch (query.operator) {
      case '=': return operand === 'false';
      case '!=': return operand !== 'false';
      case '<': return operand === 'true';
      case '<=': return true;
      default: return false;
    }
  }
  return false;
}

function queryTruthy(node: JsonNode): boolean {
  if (node.type === 'true') return true;
  if (node.type === 'number') return Number(node.value) !== 0;
  if (node.type === 'string') {
    const value = String(node.value);
    return value === '1' || value === 't' || value === 'T' || value === 'TRUE' || value === 'true' || value === 'True';
  }
  return false;
}

function queryFalsy(node: JsonNode): boolean {
  if (node.type === 'missing' || node.type === 'null' || node.type === 'false') return true;
  if (node.type === 'number') return Number(node.value) === 0;
  if (node.type === 'string') {
    const value = String(node.value);
    return value === '0' || value === 'f' || value === 'F' || value === 'FALSE' || value === 'false' || value === 'False';
  }
  return false;
}

function globMatch(value: string, pattern: string): boolean {
  const text = Array.from(value);
  const parts = Array.from(pattern);
  let textIndex = 0;
  let patternIndex = 0;
  let starPattern = -1;
  let starText = 0;
  while (true) {
    if (patternIndex < parts.length) {
      const part = parts[patternIndex];
      if (part === '*') {
        starPattern = patternIndex;
        starText = textIndex;
        patternIndex += 1;
        continue;
      }
      if (part === '?' && textIndex < text.length) {
        textIndex += 1;
        patternIndex += 1;
        continue;
      }
      if (part === '\\' && patternIndex + 1 < parts.length && textIndex < text.length &&
          text[textIndex] === parts[patternIndex + 1]) {
        textIndex += 1;
        patternIndex += 2;
        continue;
      }
      if (!['*', '?', '\\'].includes(part) && textIndex < text.length && text[textIndex] === part) {
        textIndex += 1;
        patternIndex += 1;
        continue;
      }
    } else if (textIndex === text.length) {
      return true;
    }
    if (starPattern < 0 || starText >= text.length) return false;
    starText += 1;
    textIndex = starText;
    patternIndex = starPattern + 1;
  }
}

function splitPipe(path: string): { left: string; right: string; ok: boolean } {
  if (path === '') return { left: '', right: '', ok: false };
  if (path.startsWith('{')) {
    let end: number;
    if (path.length > 1 && path[1] === '"') end = quotedEnd(path, 1);
    else end = balancedEnd(path, 2, 1);
    if (end < 0) return { left: '', right: '', ok: false };
    return path[end] === '|'
      ? { left: path.slice(0, end), right: path.slice(end + 1), ok: true }
      : { left: '', right: '', ok: false };
  }
  for (let index = 0; index < path.length; index += 1) {
    const char = path[index];
    if (char === '\\') {
      index += 1;
      continue;
    }
    if (char === '|') return { left: path.slice(0, index), right: path.slice(index + 1), ok: true };
    if (char === '.') {
      if (index + 1 >= path.length) return { left: '', right: '', ok: false };
      if (path[index + 1] !== '#') continue;
      index += 2;
      if (index >= path.length) return { left: '', right: '', ok: false };
      if (path[index] === '(' || path[index] === '[') index = selectorEnd(path, index);
    }
  }
  return { left: '', right: '', ok: false };
}

function selectorEnd(path: string, start: number): number {
  const open = path[start];
  const close = open === '[' ? ']' : ')';
  let depth = 1;
  for (let index = start + 1; index < path.length; index += 1) {
    const char = path[index];
    if (char === '\\') {
      index += 1;
      continue;
    }
    if (char === open) depth += 1;
    else if (char === close) {
      depth -= 1;
      if (depth === 0) return index;
    } else if (char === '"') {
      const end = quotedEnd(path, index);
      if (end < 0) return path.length;
      index = end - 1;
    }
  }
  return path.length;
}

function quotedEnd(path: string, start: number): number {
  for (let index = start + 1; index < path.length; index += 1) {
    if (path[index] === '\\') index += 1;
    else if (path[index] === '"') return index + 1;
  }
  return -1;
}

function balancedEnd(path: string, start: number, depth: number): number {
  for (let index = start; index < path.length; index += 1) {
    const char = path[index];
    if (char === '"') {
      const end = quotedEnd(path, index);
      if (end < 0) return -1;
      index = end - 1;
    } else if (['{', '[', '('].includes(char)) {
      depth += 1;
    } else if (['}', ']', ')'].includes(char)) {
      depth -= 1;
      if (depth === 0) return index + 1;
    }
  }
  return -1;
}

function readSubSelections(root: JsonNode, path: string): { values: { name: string; value: JsonNode }[]; rest: string } | null {
  const selections: SubSelection[] = [];
  let modifier = 0;
  let colon = 0;
  let start = 1;
  let depth = 1;
  for (let index = 1; index < path.length; index += 1) {
    let end = false;
    const char = path[index];
    if (char === '\\') {
      index += 1;
      continue;
    }
    if (char === '@' && modifier === 0 && (path[index - 1] === '.' || path[index - 1] === '|')) modifier = index;
    else if (char === ':' && modifier === 0 && colon === 0 && depth === 1) colon = index;
    else if (char === ',' && depth === 1) end = true;
    else if (char === '"') {
      const quoted = quotedEnd(path, index);
      if (quoted < 0) return null;
      index = quoted - 1;
    } else if (['[', '(', '{'].includes(char)) depth += 1;
    else if ([']', ')', '}'].includes(char)) {
      depth -= 1;
      end = depth === 0;
    }
    if (!end) continue;
    selections.push(colon === 0
      ? { name: '', path: path.slice(start, index) }
      : { name: path.slice(start, colon), path: path.slice(colon + 1, index) });
    if (depth === 0) {
      const values: { name: string; value: JsonNode }[] = [];
      for (const selection of selections) {
        const value = selectPath(root, selection.path);
        if (!nodeExists(value)) continue;
        values.push({ name: subSelectionName(selection, path[0]), value });
      }
      return { values, rest: path.slice(index + 1) };
    }
    modifier = 0;
    colon = 0;
    start = index + 1;
  }
  return null;
}

function subSelectionName(selection: SubSelection, kind: string): string {
  if (selection.name !== '') {
    if (selection.name.startsWith('"')) {
      try {
        const parsed = parseDocument(selection.name);
        if (parsed.type === 'string') return selection.name;
      } catch {
        return marshal(selection.name);
      }
    }
    return marshal(selection.name);
  }
  const component = lastPathComponent(selection.path);
  return kind === '[' || simpleName(component) ? marshal(component) : marshal('_');
}

function lastPathComponent(path: string): string {
  for (let index = path.length - 1; index >= 0; index -= 1) {
    if ((path[index] === '|' || path[index] === '.') && (index === 0 || path[index - 1] !== '\\')) {
      return path.slice(index + 1);
    }
  }
  return path;
}

function simpleName(value: string): boolean {
  for (const char of value) {
    if (char.charCodeAt(0) < 0x20 || ['[', ']', '{', '}', '(', ')', '#', '|', '!'].includes(char)) return false;
  }
  return true;
}

function parseLiteral(path: string): { node: JsonNode; rest: string } | null {
  const source = path.slice(1);
  if (source === '') return null;
  if (['{', '[', '"', '+', '-', '0', '1', '2', '3', '4', '5', '6', '7', '8', '9'].includes(source[0])) {
    const raw = squashText(source, true);
    return { node: parseOutNode(raw), rest: source.slice(raw.length) };
  }
  let end = 1;
  while (end < source.length && source[end] !== '|' && source[end] !== '.') end += 1;
  const name = source.slice(0, end);
  switch (name.toLowerCase()) {
    case 'true':
    case 'false':
    case 'null':
    case 'nan':
    case 'inf':
      return { node: parseOutNode(name), rest: source.slice(end) };
    default: return null;
  }
}

function parseModifierCall(path: string): ModifierCall | null {
  let index = 1;
  while (index < path.length && ![':', '|', '.'].includes(path[index])) index += 1;
  const name = path.slice(1, index);
  if (!BUILTIN_MODIFIERS.has(name)) return null;
  if (path[index] !== ':') return { name, arg: '', rest: path.slice(index) };
  let rest = path.slice(index + 1);
  if (rest === '') return { name, arg: '', rest: '' };
  let length = 0;
  if (['{', '[', '"'].includes(rest[0]) && nodeExists(parseOutNode(rest))) {
    length = squashText(rest, false).length;
  } else {
    while (length < rest.length && rest[length] !== '|') {
      if (['{', '[', '"', '('].includes(rest[length])) length += squashText(rest.slice(length), false).length - 1;
      length += 1;
    }
  }
  const arg = rest.slice(0, length);
  rest = rest.slice(length);
  return { name, arg, rest };
}

function squashText(source: string, open: boolean): string {
  let index = 0;
  let depth = 0;
  if (open || source[0] !== '"') {
    index = 1;
    depth = 1;
  }
  for (; index < source.length; index += 1) {
    const char = source[index];
    if (char === '"') {
      const end = quotedEnd(source, index);
      if (end < 0) return source;
      if (depth === 0) return source.slice(0, end);
      index = end - 1;
    } else if (['{', '[', '('].includes(char)) {
      depth += 1;
    } else if (['}', ']', ')'].includes(char)) {
      depth -= 1;
      if (depth === 0) return source.slice(0, index + 1);
    }
  }
  return source;
}

function applyModifier(name: string, arg: string, raw: string): JsonNode {
  const input = modifierInputNode(raw);
  switch (name) {
    case 'this': return parseOutNode(raw);
    case 'valid': return isValidNode(input, raw) ? parseOutNode(raw) : MISSING_NODE;
    case 'reverse': return reverseNode(input, raw);
    case 'ugly': return parseOutNode(uglyText(raw));
    case 'pretty': return prettyNode(input, arg, raw.length);
    case 'keys': return keysNode(raw);
    case 'values': return valuesNode(raw);
    case 'flatten': return input.type === 'array' ? flattenNode(input, modifierOptionBool(arg, 'deep')) : parseOutNode(raw);
    case 'join': return input.type === 'array' ? joinNode(input, modifierOptionBool(arg, 'preserve')) : parseOutNode(raw);
    case 'group': return input.type === 'object' ? groupNode(input, raw.length) : MISSING_NODE;
    case 'dig': return digNode(input, arg, raw);
    case 'tostr': return {
      type: 'string',
      raw: quoteGoString(raw),
      value: raw,
    };
    case 'fromstr': {
      if (!isValidNode(input, raw)) return MISSING_NODE;
      return parseOutNode(goResultString(parseGoNode(raw)));
    }
    default: return MISSING_NODE;
  }
}

function modifierInputNode(raw: string): JsonNode {
  const offset = skipLooseSpace(raw, 0);
  if (offset >= raw.length) return MISSING_NODE;
  if (raw[offset] === '{' || raw[offset] === '[') {
    const parsed = parseLooseNode(raw, offset, raw.length)?.node ?? rawNode(raw.slice(offset));
    return { ...parsed, raw };
  }
  return parseOutNode(raw);
}

function isValidNode(node: JsonNode, raw: string): boolean {
  if (node.type === 'missing' || node.type === 'raw') return false;
  try {
    parseDocument(raw);
    return true;
  } catch {
    return false;
  }
}

function reverseNode(node: JsonNode, raw: string): JsonNode {
  if (node.type === 'array') return arrayNode([...(node.items ?? [])].reverse());
  if (node.type === 'object') return objectNode([...(node.members ?? [])].reverse());
  return parseOutNode(raw);
}

function uglyText(source: string): string {
  let result = '';
  let inString = false;
  let escaped = false;
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    if (escaped) escaped = false;
    else if (inString) {
      escaped = char === '\\';
      inString = char !== '"';
    } else if (char.charCodeAt(0) <= 0x20) {
      continue;
    } else if (char === '"') {
      inString = true;
    }
    result += char;
  }
  return result;
}

function keysNode(raw: string): JsonNode {
  const parsed = parseGoNode(raw);
  if (parsed.type === 'missing') return arrayNode([]);
  if (parsed.type === 'object') {
    return arrayNode((parsed.members ?? []).map((member) => ({
      type: 'string',
      raw: member.rawKey,
      value: member.key,
    })));
  }
  if (parsed.type === 'array') return arrayNode((parsed.items ?? []).map(() => nullNode()));
  return arrayNode([nullNode()]);
}

function valuesNode(raw: string): JsonNode {
  const parsed = parseGoNode(raw);
  if (parsed.type === 'missing') return arrayNode([]);
  if (parsed.type === 'array') return parseOutNode(raw);
  if (parsed.type === 'object') return arrayNode((parsed.members ?? []).map((member) => member.value));
  return arrayNode([parsed]);
}

function flattenNode(node: JsonNode, deep: boolean): JsonNode {
  if (node.type !== 'array') return node;
  if (!deep) {
    const parts: string[] = [];
    for (const item of node.items ?? []) {
      if (item.type === 'array') {
        const inner = innerRaw(item.raw);
        if (inner !== '') parts.push(inner);
      } else {
        parts.push(item.raw);
      }
    }
    return nodeFromRaw(`[${parts.join(',')}]`);
  }
  const parts: string[] = [];
  const stack = [...(node.items ?? [])].reverse();
  while (stack.length > 0) {
    const item = stack.pop()!;
    if (item.type === 'array') {
      for (let index = (item.items?.length ?? 0) - 1; index >= 0; index -= 1) stack.push(item.items![index]);
    } else {
      parts.push(item.raw);
    }
  }
  return arrayNodeFromRaw(parts);
}

function innerRaw(source: string): string {
  const trimmed = goTrimSpace(source);
  return goTrimSpace(trimmed.slice(1, -1));
}

function joinNode(node: JsonNode, preserve: boolean): JsonNode {
  if (node.type !== 'array') return node;
  if (preserve) {
    const parts: string[] = [];
    for (const item of node.items ?? []) {
      if (item.type !== 'object') continue;
      parts.push(item.raw.slice(1, -1));
    }
    return nodeFromRaw(`{${parts.join(',')}}`);
  }
  const members: JsonMember[] = [];
  const positions = new Map<string, number>();
  for (const item of node.items ?? []) {
    if (item.type !== 'object') continue;
    for (const member of item.members ?? []) {
      const position = positions.get(member.key);
      if (position === undefined) {
        positions.set(member.key, members.length);
        members.push({ ...member });
      } else {
        members[position] = { ...members[position], value: member.value };
      }
    }
  }
  return objectNode(members);
}

function groupNode(node: JsonNode, inputLength: number): JsonNode {
  if (node.type !== 'object') return MISSING_NODE;
  const groups: JsonMember[][] = [];
  for (const member of node.members ?? []) {
    if (member.value.type !== 'array') continue;
    for (let index = 0; index < (member.value.items?.length ?? 0); index += 1) {
      while (groups.length <= index) groups.push([]);
      groups[index].push({ key: member.key, rawKey: member.rawKey, value: member.value.items![index] });
    }
  }
  if (groups.length === 0) return arrayNode([]);
  const raw = `[${groups.map((group) => objectNode(group).raw).join(',')}]`;
  return raw.length > outputLimit(inputLength) ? MISSING_NODE : nodeFromRaw(raw);
}

function digNode(node: JsonNode, arg: string, raw: string): JsonNode {
  const found: JsonNode[] = [];
  let size = 2;
  const limit = outputLimit(raw.length);
  const visit = (current: JsonNode): boolean => {
    const selected = selectPath(current, arg);
    if (nodeExists(selected)) {
      found.push(selected);
      size += selected.raw.length + 1;
    }
    return size <= limit;
  };
  const parsed = parseGoNode(raw);
  if (!visit(parsed)) return MISSING_NODE;
  const stack: JsonNode[] = node.type === 'object' || node.type === 'array' ? [node] : [];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (current !== node && !visit(current)) return MISSING_NODE;
    const children = current.type === 'object'
      ? (current.members ?? []).map((member) => member.value)
      : current.type === 'array' ? current.items ?? [] : [];
    for (let index = children.length - 1; index >= 0; index -= 1) stack.push(children[index]);
  }
  return arrayNode(found);
}

function outputLimit(inputLength: number): number {
  return (64 << 20) + 16 * inputLength;
}

function prettyNode(node: JsonNode, arg: string, inputLength: number): JsonNode {
  if (node.type === 'missing') return MISSING_NODE;
  const options = modifierOptions(arg);
  const pretty: PrettyOptions = {
    width: modifierOptionInt(options.get('width')),
    prefix: onlySpace(modifierOptionString(options.get('prefix'))),
    indent: options.has('indent') ? onlySpace(modifierOptionString(options.get('indent'))) : '  ',
    sortKeys: modifierOptionBoolNode(options.get('sortKeys')),
  };
  const formatted = `${pretty.prefix}${formatPrettyValue(node, pretty, 0, pretty.prefix.length, false, false)}\n`;
  return formatted.length > outputLimit(inputLength) ? MISSING_NODE : nodeFromRaw(formatted);
}

function modifierOptions(arg: string): Map<string, JsonNode> {
  const options = new Map<string, JsonNode>();
  const parsed = parseGoNode(arg);
  if (parsed.type !== 'object') return options;
  for (const member of parsed.members ?? []) {
    options.set(member.key, member.value);
  }
  return options;
}

function modifierOptionBool(arg: string, key: string): boolean {
  return modifierOptionBoolNode(modifierOptions(arg).get(key));
}

function modifierOptionBoolNode(node: JsonNode | undefined): boolean {
  if (node === undefined) return false;
  if (node.type === 'true') return true;
  if (node.type === 'number') return Number(node.value) !== 0;
  if (node.type === 'string') return queryTruthy(node);
  return false;
}

function modifierOptionInt(node: JsonNode | undefined): number {
  if (node === undefined) return 80;
  if (node.type === 'true') return 1;
  if (node.type === 'string') {
    const value = String(node.value);
    return /^-?[0-9]+$/.test(value) ? Number(value) : 0;
  }
  if (node.type === 'number') return Number.isFinite(Number(node.value)) ? Math.trunc(Number(node.value)) : 0;
  return 0;
}

function modifierOptionString(node: JsonNode | undefined): string {
  return node === undefined ? '' : goResultString(node);
}

function onlySpace(value: string): string {
  let result = '';
  for (let index = 0; index < value.length; index += 1) {
    if ([' ', '\t', '\n', '\r'].includes(value[index])) result += value[index];
  }
  return result;
}

function formatPrettyValue(
  node: JsonNode,
  options: PrettyOptions,
  depth: number,
  column: number,
  member: boolean,
  first: boolean,
): string {
  if (node.type === 'array') {
    const items = node.items ?? [];
    if (items.length === 0) return '[]';
    const fitColumn = column + (first || member ? 1 : 0);
    if (options.width > 0 && options.width - fitColumn > 3) {
      const oneLine = prettyOneLine(node);
      if (oneLine !== null && oneLine.length <= options.width - fitColumn) return oneLine;
    }
    const lines = ['['];
    for (let index = 0; index < items.length; index += 1) {
      const indent = options.prefix + options.indent.repeat(depth + 1);
      const value = formatPrettyValue(items[index], options, depth + 1, indent.length, false, index === 0);
      lines.push(`${indent}${value}${index + 1 < items.length ? ',' : ''}`);
    }
    lines.push(`${options.prefix}${options.indent.repeat(depth)}]`);
    return lines.join('\n');
  }
  if (node.type === 'object') {
    let members = [...(node.members ?? [])];
    if (members.length === 0) return '{}';
    if (options.sortKeys) {
      members.sort((left, right) => compareBytes(left.key, right.key) || comparePrettyNodes(left.value, right.value, options, depth + 1));
    }
    const lines = ['{'];
    for (let index = 0; index < members.length; index += 1) {
      const item = members[index];
      const indent = options.prefix + options.indent.repeat(depth + 1);
      const head = `${indent}${item.rawKey}: `;
      const value = formatPrettyValue(item.value, options, depth + 1, head.length, true, false);
      lines.push(`${head}${value}${index + 1 < members.length ? ',' : ''}`);
    }
    lines.push(`${options.prefix}${options.indent.repeat(depth)}}`);
    return lines.join('\n');
  }
  return node.raw;
}

function prettyOneLine(node: JsonNode): string | null {
  if (node.type === 'array') {
    const parts: string[] = [];
    for (const item of node.items ?? []) {
      const part = prettyOneLine(item);
      if (part === null) return null;
      parts.push(part);
    }
    return `[${parts.join(', ')}]`;
  }
  if (node.type === 'object' || node.type === 'missing') return null;
  return node.raw;
}

function comparePrettyNodes(left: JsonNode, right: JsonNode, options: PrettyOptions, depth: number): number {
  const ranks: Record<string, number> = { null: 0, false: 1, number: 2, string: 3, true: 4, object: 5, array: 5, raw: 5, missing: 0 };
  const rankDifference = ranks[left.type] - ranks[right.type];
  if (rankDifference !== 0) return rankDifference;
  if (left.type === 'string') return compareBytes(String(left.value), String(right.value));
  if (left.type === 'number') return Number(left.value) - Number(right.value);
  if (left.type === 'object' || left.type === 'array') {
    return compareBytes(
      formatPrettyValue(left, options, depth, 0, true, false),
      formatPrettyValue(right, options, depth, 0, true, false),
    );
  }
  return compareBytes(left.raw, right.raw);
}

function parseOutNode(source: string): JsonNode {
  let offset = 0;
  while (offset < source.length && source.charCodeAt(offset) <= 0x20) offset += 1;
  if (offset >= source.length) return MISSING_NODE;
  const char = source[offset];
  if (char === '{' || char === '[') {
    const parsed = nodeFromRaw(source.slice(offset));
    return { ...parsed, raw: source.slice(offset) };
  }
  if (char === '"') {
    const end = scanStringEnd(source, offset);
    const valueEnd = end < 0 ? source.length : end;
    const raw = source.slice(offset, valueEnd);
    const inner = end < 0 ? raw.slice(1) : raw.slice(1, -1);
    return { type: 'string', raw, value: decodeEscapedText(inner) };
  }
  if (char === 't' || char === 'f' || (char === 'n' && (offset + 1 >= source.length || source[offset + 1] === 'u'))) {
    let end = offset + 1;
    while (end < source.length && /[a-z]/.test(source[end])) end += 1;
    const raw = source.slice(offset, end);
    if (char === 't') return { type: 'true', raw, value: true };
    if (char === 'f') return { type: 'false', raw, value: false };
    return { type: 'null', raw, value: null };
  }
  if (['+', '-', '0', '1', '2', '3', '4', '5', '6', '7', '8', '9', 'i', 'I', 'N'].includes(char) ||
      (char === 'n' && offset + 1 < source.length && source[offset + 1] !== 'u')) {
    let end = offset + 1;
    while (end < source.length && source.charCodeAt(end) > 0x20 && ![',', ']', '}'].includes(source[end])) end += 1;
    const raw = source.slice(offset, end);
    return { type: 'number', raw, value: goParseFloat(raw) };
  }
  return MISSING_NODE;
}

function parseGoNode(source: string): JsonNode {
  const offset = skipLooseSpace(source, 0);
  if (offset >= source.length) return MISSING_NODE;
  const char = source[offset];
  if (char === '{' || char === '[') {
    const parsed = parseLooseNode(source, offset, source.length)?.node ?? rawNode(source.slice(offset));
    return { ...parsed, raw: source.slice(offset) };
  }
  if (char === '"') {
    const end = scanStringEnd(source, offset);
    const valueEnd = end < 0 ? source.length : end;
    const raw = source.slice(offset, valueEnd);
    const inner = end < 0 ? raw.slice(1) : raw.slice(1, -1);
    return { type: 'string', raw, value: decodeEscapedText(inner) };
  }
  if (char === 't') return { type: 'true', raw: source.slice(offset, Math.min(source.length, offset + 4)), value: true };
  if (char === 'f' || char === 'n' || char === '-' || (char >= '0' && char <= '9')) {
    const end = scanLooseValueEnd(source, offset, source.length);
    if (end <= offset) return MISSING_NODE;
    const raw = source.slice(offset, end);
    if (char === 'f') return { type: 'false', raw, value: false };
    if (char === 'n') return { type: 'null', raw, value: null };
    return { type: 'number', raw, value: goParseFloat(raw) };
  }
  return MISSING_NODE;
}

function nodeFromRaw(source: string): JsonNode {
  try {
    return parseDocument(source);
  } catch {
    const offset = skipLooseSpace(source, 0);
    const parsed = offset < source.length ? parseLooseNode(source, offset, source.length) : null;
    return parsed?.node ?? rawNode(source);
  }
}

function parseLooseNode(source: string, start: number, limit: number): { node: JsonNode; end: number } | null {
  const char = source[start];
  if (char === '{' || char === '[') {
    const containerEnd = scanContainerEnd(source, start, limit);
    const end = containerEnd < 0 ? limit : containerEnd;
    const object = char === '{';
    const members: JsonMember[] = [];
    const items: JsonNode[] = [];
    let offset = start + 1;
    while (offset < end) {
      offset = skipLooseSpace(source, offset);
      if (offset >= end || source[offset] === '}' || source[offset] === ']') break;
      let rawKey = '';
      let key = '';
      if (object) {
        if (source[offset] !== '"') break;
        const keyEnd = scanStringEnd(source, offset);
        if (keyEnd < 0 || keyEnd > end) break;
        rawKey = source.slice(offset, keyEnd);
        key = decodeEscapedText(rawKey.slice(1, -1));
        offset = skipLooseSpace(source, keyEnd);
        if (source[offset] !== ':') break;
        offset = skipLooseSpace(source, offset + 1);
      }
      if (offset >= end) break;
      const valueEnd = scanLooseValueEnd(source, offset, end);
      if (valueEnd <= offset) break;
      const value = parseLooseNode(source, offset, valueEnd);
      if (value === null) break;
      if (object) members.push({ key, rawKey, value: value.node });
      else items.push(value.node);
      offset = skipLooseSpace(source, valueEnd);
      if (source[offset] === ',') {
        offset += 1;
        continue;
      }
      break;
    }
    const raw = source.slice(start, end);
    return {
      node: object ? objectNode(members, raw) : arrayNode(items, raw),
      end,
    };
  }
  const end = scanLooseValueEnd(source, start, limit);
  if (end <= start) return null;
  const raw = source.slice(start, end);
  if (char === '"') {
    const closed = end > start + 1 && source[end - 1] === '"';
    return {
      node: { type: 'string', raw, value: decodeEscapedText(closed ? raw.slice(1, -1) : raw.slice(1)) },
      end,
    };
  }
  if (char === 't') return { node: { type: 'true', raw, value: true }, end };
  if (char === 'f') return { node: { type: 'false', raw, value: false }, end };
  if (char === 'n') return { node: { type: 'null', raw, value: null }, end };
  if (char === '-' || (char >= '0' && char <= '9')) {
    return { node: { type: 'number', raw, value: goParseFloat(raw) }, end };
  }
  return null;
}

function scanLooseValueEnd(source: string, start: number, limit: number): number {
  const char = source[start];
  if (char === '"') {
    const end = scanStringEnd(source, start);
    return end < 0 || end > limit ? -1 : end;
  }
  if (char === '{' || char === '[') return scanContainerEnd(source, start, limit);
  let end = start;
  while (end < limit && source.charCodeAt(end) > 0x20 && ![',', ']', '}'].includes(source[end])) end += 1;
  return end;
}

function scanStringEnd(source: string, start: number): number {
  for (let index = start + 1; index < source.length; index += 1) {
    if (source[index] === '\\') index += 1;
    else if (source[index] === '"') return index + 1;
  }
  return -1;
}

function scanContainerEnd(source: string, start: number, limit: number): number {
  let depth = 0;
  for (let index = start; index < limit; index += 1) {
    const char = source[index];
    if (char === '"') {
      const end = scanStringEnd(source, index);
      if (end < 0 || end > limit) return -1;
      index = end - 1;
    } else if (char === '{' || char === '[') {
      depth += 1;
    } else if (char === '}' || char === ']') {
      depth -= 1;
      if (depth === 0) return index + 1;
    }
  }
  return -1;
}

function skipLooseSpace(source: string, start: number): number {
  let offset = start;
  while (offset < source.length && [' ', '\t', '\n', '\r'].includes(source[offset])) offset += 1;
  return offset;
}

function rawNode(source: string): JsonNode {
  return { type: 'raw', raw: source, value: null };
}

function affinityNodeText(node: JsonNode): string {
  if (node.type === 'string') return goTrimSpace(String(node.value));
  if (node.type === 'number') {
    const raw = goTrimSpace(node.raw);
    return /^-?[0-9]+$/.test(raw) ? raw : goFloatString(Number(node.value));
  }
  if (node.type === 'true') return 'true';
  if (node.type === 'false') return 'false';
  return goTrimSpace(node.raw);
}

function goResultString(node: JsonNode): string {
  if (node.type === 'string') return String(node.value);
  if (node.type === 'number') {
    const raw = goTrimSpace(node.raw);
    return /^-?[0-9]+$/.test(raw) ? raw : goFloatString(Number(node.value));
  }
  if (node.type === 'true') return 'true';
  if (node.type === 'false') return 'false';
  if (node.type === 'null' || node.type === 'missing') return '';
  return node.raw;
}

function goParseFloat(source: string): number {
  if (/^[+-]?nan$/i.test(source)) return Number.NaN;
  if (/^[+]?inf(?:inity)?$/i.test(source)) return Number.POSITIVE_INFINITY;
  if (/^-inf(?:inity)?$/i.test(source)) return Number.NEGATIVE_INFINITY;
  if (/^[+-]?0[xX]_?(?:(?:[0-9a-fA-F](?:_?[0-9a-fA-F])*)(?:\.(?:[0-9a-fA-F](?:_?[0-9a-fA-F])*)?)?|\.(?:[0-9a-fA-F](?:_?[0-9a-fA-F])*))[pP][+-]?[0-9](?:_?[0-9])*$/.test(source)) {
    return parseHexFloat(source);
  }
  if (!/^[+-]?(?:(?:[0-9](?:_?[0-9])*)(?:\.(?:[0-9](?:_?[0-9])*)?)?|\.(?:[0-9](?:_?[0-9])*))(?:[eE][+-]?[0-9](?:_?[0-9])*)?$/.test(source)) return 0;
  return Number(source.replace(/_/g, ''));
}

function parseHexFloat(source: string): number {
  const match = source.replace(/_/g, '').match(/^([+-]?)0x([0-9a-f]+(?:\.[0-9a-f]*)?|\.[0-9a-f]+)p([+-]?\d+)$/i);
  if (match === null) return 0;
  const negative = match[1] === '-';
  const [integer, fraction = ''] = match[2].split('.');
  const mantissa = BigInt(`0x${integer}${fraction}`);
  const sign = negative ? 1n << 63n : 0n;
  if (mantissa === 0n) return negative ? -0 : 0;
  const exponent = Number(match[3]);
  if (exponent === Number.POSITIVE_INFINITY) return negative ? Number.NEGATIVE_INFINITY : Number.POSITIVE_INFINITY;
  if (exponent === Number.NEGATIVE_INFINITY) return negative ? -0 : 0;
  const bitLength = mantissa.toString(2).length;
  const unbiased = bitLength - 1 + exponent;
  if (unbiased > 1023) return negative ? Number.NEGATIVE_INFINITY : Number.POSITIVE_INFINITY;
  if (unbiased < -1022) {
    const shift = exponent + 1074;
    const significand = shift >= 0 ? mantissa << BigInt(shift) : roundRightShift(mantissa, -shift);
    if (significand === 0n) return negative ? -0 : 0;
    if (significand >= 1n << 52n) return float64FromBits(sign | 1n << 52n);
    return float64FromBits(sign | significand);
  }
  const shift = bitLength - 53;
  let significand = shift > 0 ? roundRightShift(mantissa, shift) : mantissa << BigInt(-shift);
  let normalizedExponent = unbiased;
  if (significand === 1n << 53n) {
    significand >>= 1n;
    normalizedExponent += 1;
  }
  if (normalizedExponent > 1023) return negative ? Number.NEGATIVE_INFINITY : Number.POSITIVE_INFINITY;
  const bits = sign | BigInt(normalizedExponent + 1023) << 52n | significand - (1n << 52n);
  return float64FromBits(bits);
}

function roundRightShift(value: bigint, shift: number): bigint {
  if (shift > value.toString(2).length) return 0n;
  const divisor = 1n << BigInt(shift);
  let quotient = value / divisor;
  const remainder = value % divisor;
  const half = divisor >> 1n;
  if (remainder > half || (remainder === half && (quotient & 1n) !== 0n)) quotient += 1n;
  return quotient;
}

function float64FromBits(bits: bigint): number {
  const buffer = new ArrayBuffer(8);
  const view = new DataView(buffer);
  view.setBigUint64(0, bits, false);
  return view.getFloat64(0, false);
}

function goFloatString(value: number): string {
  if (Number.isNaN(value)) return 'NaN';
  if (value === Number.POSITIVE_INFINITY) return '+Inf';
  if (value === Number.NEGATIVE_INFINITY) return '-Inf';
  if (Object.is(value, -0)) return '-0';
  const text = String(value);
  if (!/[eE]/.test(text)) return text;
  const negative = text.startsWith('-');
  const unsigned = negative ? text.slice(1) : text;
  const [coefficient, exponentText] = unsigned.split(/[eE]/);
  const exponent = Number(exponentText);
  const [integer, fraction = ''] = coefficient.split('.');
  const digits = integer + fraction;
  const decimal = integer.length + exponent;
  let expanded: string;
  if (decimal <= 0) expanded = `0.${'0'.repeat(-decimal)}${digits}`;
  else if (decimal >= digits.length) expanded = `${digits}${'0'.repeat(decimal - digits.length)}`;
  else expanded = `${digits.slice(0, decimal)}.${digits.slice(decimal)}`;
  return negative ? `-${expanded}` : expanded;
}

function quoteGoString(value: string): string {
  return marshal(value).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

function compareBytes(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left), Buffer.from(right));
}

function numberNode(value: number): JsonNode {
  return { type: 'number', raw: String(value), value };
}

function booleanNode(value: boolean): JsonNode {
  return { type: value ? 'true' : 'false', raw: String(value), value };
}

function nullNode(): JsonNode {
  return { type: 'null', raw: 'null', value: null };
}

function objectNode(members: JsonMember[], raw?: string): JsonNode {
  return {
    type: 'object',
    raw: raw ?? `{${members.map((member) => `${member.rawKey}:${member.value.raw}`).join(',')}}`,
    value: null,
    members,
  };
}

function arrayNode(items: JsonNode[], raw?: string): JsonNode {
  return {
    type: 'array',
    raw: raw ?? `[${items.map((item) => item.raw).join(',')}]`,
    value: null,
    items,
  };
}

function arrayNodeFromRaw(parts: string[]): JsonNode {
  return nodeFromRaw(`[${parts.join(',')}]`);
}
