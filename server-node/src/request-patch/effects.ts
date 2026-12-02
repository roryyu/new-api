/**
 * `pkg/requestpatch/patch.go` — the request changes a plugin returns as
 * effects. A plugin never edits a request: the host checks every effect and
 * applies all of them or none. `json.patch` is an RFC 6902 JSON Patch on the
 * JSON body, `header.patch` changes the business headers.
 */

import { marshal } from '../common/json';

/** `requestpatch.MaxEffects`, `MaxOperations`, `MaxHeaders` and `maxDepth`. */
export const MAX_EFFECTS = 32;
export const MAX_OPERATIONS = 512;
export const MAX_HEADERS = 64;
const MAX_DEPTH = 128;
const MAX_HEADER_VALUE_BYTES = 8192;
const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/** `requestpatch.Effect` restricted to the two types `DecodeEffects` allows. */
export interface RequestEffect {
  type: 'json.patch' | 'header.patch';
  ops?: PatchOperation[];
  set?: Record<string, string>;
  remove?: string[];
}

/** `requestpatch.Operation`. */
export interface PatchOperation {
  op: string;
  path: string;
  from?: string;
  value?: unknown;
}

/** `common.ErrRequestBodyTooLarge`: a caller must map it to 413 without a retry. */
export class RequestBodyTooLargeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RequestBodyTooLargeError';
  }
}

/** `requestpatch.hopByHopHeaders` plus the credential and framing headers. */
const PROTECTED_HEADERS = new Set([
  'authorization', 'proxy-authorization', 'cookie', 'host', 'content-length', 'content-type',
  'content-encoding', 'connection', 'keep-alive', 'proxy-connection', 'proxy-authenticate',
  'te', 'trailer', 'transfer-encoding', 'upgrade',
]);

/** `requestpatch.IsProtectedHeader`. */
export function isProtectedHeader(name: string): boolean {
  return PROTECTED_HEADERS.has(name.trim().toLowerCase());
}

/**
 * `requestpatch.DecodeEffects` for an effects value the plugin returned as
 * JSON: `json.patch` and `header.patch` only, unknown members rejected.
 */
export function decodeEffects(value: unknown): RequestEffect[] {
  if (!Array.isArray(value)) throw new Error('effects must be an array');
  if (value.length > MAX_EFFECTS) throw new Error(`effects must not exceed ${MAX_EFFECTS} entries`);
  const effects: RequestEffect[] = [];
  let operations = 0;
  value.forEach((item, index) => {
    const subject = `effects[${index}]`;
    const object = asObject(item, subject);
    const type = object['type'];
    if (typeof type !== 'string' || type === '') throw new Error(`${subject}.type must be a string`);
    if (type !== 'json.patch' && type !== 'header.patch') {
      throw new Error(`${subject}.type ${JSON.stringify(type)} is not supported`);
    }
    if (type === 'json.patch') {
      onlyMembers(object, subject, ['type', 'ops']);
      const ops = decodeOperations(object['ops'], index);
      operations += ops.length;
      if (operations > MAX_OPERATIONS) throw new Error(`effects must not exceed ${MAX_OPERATIONS} json.patch operations`);
      effects.push({ type, ops });
      return;
    }
    onlyMembers(object, subject, ['type', 'set', 'remove']);
    const effect: RequestEffect = { type };
    if (object['set'] !== undefined && object['set'] !== null) {
      const set = asObject(object['set'], `${subject}.set`);
      const headers: Record<string, string> = {};
      for (const [name, item] of Object.entries(set)) {
        if (typeof item !== 'string') throw new Error(`${subject}.set must map header names to strings`);
        headers[name] = item;
      }
      effect.set = headers;
    }
    if (object['remove'] !== undefined && object['remove'] !== null) {
      if (!object['remove'].every((name: unknown) => typeof name === 'string')) {
        throw new Error(`${subject}.remove must be an array of header names`);
      }
      effect.remove = object['remove'] as string[];
    }
    if ((effect.set ? Object.keys(effect.set).length : 0) + (effect.remove?.length ?? 0) > MAX_HEADERS) {
      throw new Error(`${subject} must not change more than ${MAX_HEADERS} headers`);
    }
    effects.push(effect);
  });
  return effects;
}

function decodeOperations(value: unknown, effectIndex: number): PatchOperation[] {
  if (!Array.isArray(value)) throw new Error(`effects[${effectIndex}].ops must be an array`);
  return value.map((item, index) => {
    const subject = `effects[${effectIndex}].ops[${index}]`;
    const object = asObject(item, subject);
    const { op, path } = object;
    if (typeof op !== 'string') throw new Error(`${subject}.op must be a string`);
    if (typeof path !== 'string') throw new Error(`${subject}.path must be a string`);
    const allowed = ['op', 'path'];
    const operation: PatchOperation = { op, path };
    if (op === 'add' || op === 'replace' || op === 'test') {
      if (!Object.hasOwn(object, 'value')) throw new Error(`${subject}.value is required`);
      operation.value = object['value'];
      allowed.push('value');
    } else if (op === 'remove') {
      // remove takes no value
    } else if (op === 'move' || op === 'copy') {
      if (typeof object['from'] !== 'string') throw new Error(`${subject}.from must be a string`);
      operation.from = object['from'];
      allowed.push('from');
    } else throw new Error(`${subject}.op ${JSON.stringify(op)} is not supported`);
    onlyMembers(object, subject, allowed);
    return operation;
  });
}

function asObject(value: unknown, subject: string): Record<string, any> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${subject} must be an object`);
  }
  return value as Record<string, any>;
}

function onlyMembers(object: Record<string, unknown>, subject: string, allowed: readonly string[]): void {
  for (const name of Object.keys(object)) {
    if (!allowed.includes(name)) throw new Error(`${subject} has unknown member ${JSON.stringify(name)}`);
  }
}

/**
 * `requestpatch.Apply`: applies the effects in order to a copy of the body and
 * the headers and returns the copies. On any error nothing is applied, because
 * the caller keeps its own copies. A body is required when a `json.patch`
 * effect is present. A patch whose copies grow the body past the request body
 * limit fails with `RequestBodyTooLargeError`.
 */
export function applyEffects(
  body: Buffer | undefined,
  headers: Record<string, string>,
  effects: readonly RequestEffect[],
  options: { maxBodyBytes: number; protectedHeader?: (name: string) => boolean },
): { body?: Buffer; headers: Record<string, string> } {
  const nextHeaders = { ...headers };
  let document: unknown;
  let patched = false;
  let size = body?.length ?? 0;
  const limit = options.maxBodyBytes;
  for (const [index, effect] of effects.entries()) {
    try {
      if (effect.type === 'json.patch') {
        if (!patched) {
          document = parseDocument(body);
          patched = true;
        }
        for (const [opIndex, operation] of (effect.ops ?? []).entries()) {
          try {
            document = applyOperation(document, operation, limit - size, (grown) => { size += grown; });
          } catch (error) {
            throw new Error(`ops[${opIndex}] ${operation.op} ${operation.path}: ${messageOf(error)}`);
          }
        }
      } else {
        applyHeaderPatch(nextHeaders, effect, options.protectedHeader);
      }
    } catch (error) {
      throw new Error(`effects[${index}]: ${messageOf(error)}`);
    }
  }
  if (!patched) return { body, headers: nextHeaders };
  const encoded = Buffer.from(marshal(document, false), 'utf8');
  if (encoded.length > limit) {
    throw new RequestBodyTooLargeError(`the patched body would exceed ${Math.floor(limit / 1048576)} MB`);
  }
  return { body: encoded, headers: nextHeaders };
}

/** `requestpatch.applyHeaderPatch`. Header names are matched case-insensitively, as Go's `http.Header` does. */
function applyHeaderPatch(headers: Record<string, string>, effect: RequestEffect, protectedHeader?: (name: string) => boolean): void {
  const check = (name: string): string => {
    const trimmed = name.trim();
    if (!HEADER_NAME.test(trimmed)) throw new Error(`header name ${JSON.stringify(name)} is invalid`);
    if (isProtectedHeader(trimmed) || protectedHeader?.(trimmed)) throw new Error(`header ${JSON.stringify(trimmed)} is protected`);
    return trimmed.toLowerCase();
  };
  for (const name of effect.remove ?? []) {
    if (typeof name !== 'string') throw new Error('header name must be a string');
    delete headers[check(name)];
  }
  for (const [name, value] of Object.entries(effect.set ?? {})) {
    const key = check(name);
    if (/[\u0000-\u0008\u000a-\u001f\u007f]/.test(value) || Buffer.byteLength(value) > MAX_HEADER_VALUE_BYTES) {
      throw new Error(`header ${JSON.stringify(key)} has an invalid or oversized value`);
    }
    headers[key] = value;
  }
}

function parseDocument(body: Buffer | undefined): unknown {
  if (body === undefined || body.length === 0) throw new Error('json.patch needs a JSON body');
  try {
    return JSON.parse(body.toString('utf8'));
  } catch {
    throw new Error('json.patch needs a JSON body');
  }
}

function applyOperation(root: unknown, operation: PatchOperation, remaining: number, grow: (bytes: number) => void): unknown {
  const tokens = parsePointer(operation.path);
  switch (operation.op) {
    case 'add':
      return add(root, tokens, operation.value);
    case 'remove':
      if (tokens.length === 0) throw new Error('cannot remove the whole document');
      remove(root, tokens);
      return root;
    case 'replace':
      if (tokens.length === 0) return operation.value;
      setAt(resolve(root, tokens.slice(0, -1), tokens.slice(0, -1).length), last(tokens), operation.value);
      return root;
    case 'move': {
      const fromTokens = parsePointer(operation.from ?? '');
      if (isProperPrefix(fromTokens, tokens)) throw new Error('cannot move a value into itself');
      if (fromTokens.length === 0) {
        if (tokens.length === 0) return root;
        throw new Error('cannot move the whole document');
      }
      return add(root, tokens, remove(root, fromTokens));
    }
    case 'copy': {
      const value = resolve(root, parsePointer(operation.from ?? ''), 0);
      const bytes = Buffer.byteLength(marshal(value));
      if (bytes > remaining) throw new RequestBodyTooLargeError('the patched body would exceed the request body limit');
      grow(bytes);
      return add(root, tokens, JSON.parse(marshal(value)));
    }
    case 'test':
      if (!jsonEqual(resolve(root, tokens, 0), operation.value)) throw new Error('test failed');
      return root;
  }
  throw new Error('unsupported operation');
}

/** `requestpatch.parsePointer`. */
function parsePointer(pointer: string): string[] {
  if (pointer === '') return [];
  if (!pointer.startsWith('/')) throw new Error(`path ${JSON.stringify(pointer)} must be empty or start with /`);
  return pointer.slice(1).split('/').map((token) => {
    if (/~(?![01])/.test(token)) throw new Error(`path ${JSON.stringify(pointer)} has an invalid ~ escape`);
    return token.replaceAll('~1', '/').replaceAll('~0', '~');
  });
}

/** `requestpatch.arrayIndex`: digits without a leading zero, `-` only for an append. */
function arrayIndex(token: string, length: number, allowEnd: boolean): number {
  if (token === '-' && allowEnd) return length;
  if (!/^(?:0|[1-9][0-9]*)$/.test(token)) throw new Error(`array index ${JSON.stringify(token)} is invalid`);
  const index = Number(token);
  if (!Number.isSafeInteger(index) || index > length - (allowEnd ? 0 : 1)) throw new Error(`array index ${index} is out of range`);
  return index;
}

/** `requestpatch.resolve`, with `depth` so a failure names the first unusable token. */
function resolve(root: unknown, tokens: readonly string[], _depth: number): unknown {
  let current = root;
  for (const token of tokens) {
    if (Array.isArray(current)) current = current[arrayIndex(token, current.length, false)];
    else if (current !== null && typeof current === 'object') {
      if (!Object.hasOwn(current, token)) throw new Error(`member ${JSON.stringify(token)} does not exist`);
      current = (current as Record<string, unknown>)[token];
    } else throw new Error(`cannot reference ${JSON.stringify(token)} inside a scalar`);
  }
  return current;
}

function last(tokens: readonly string[]): string {
  return tokens[tokens.length - 1];
}

/** `requestpatch.add`. */
function add(root: unknown, tokens: readonly string[], value: unknown): unknown {
  if (tokens.length === 0) return value;
  const parent = resolve(root, tokens.slice(0, -1), 0);
  const token = last(tokens);
  if (Array.isArray(parent)) {
    parent.splice(arrayIndex(token, parent.length, true), 0, value);
    return root;
  }
  if (parent !== null && typeof parent === 'object') {
    (parent as Record<string, unknown>)[token] = value;
    return root;
  }
  throw new Error(`cannot add ${JSON.stringify(token)} inside a scalar`);
}

function setAt(parent: unknown, token: string, value: unknown): void {
  if (Array.isArray(parent)) parent[arrayIndex(token, parent.length, false)] = value;
  else if (parent !== null && typeof parent === 'object') {
    if (!Object.hasOwn(parent, token)) throw new Error(`member ${JSON.stringify(token)} does not exist`);
    (parent as Record<string, unknown>)[token] = value;
  } else throw new Error(`cannot replace ${JSON.stringify(token)} inside a scalar`);
}

/** `requestpatch.remove`. */
function remove(root: unknown, tokens: readonly string[]): unknown {
  const parent = resolve(root, tokens.slice(0, -1), 0);
  const token = last(tokens);
  if (Array.isArray(parent)) {
    const index = arrayIndex(token, parent.length, false);
    const [removed] = parent.splice(index, 1);
    return removed;
  }
  if (parent !== null && typeof parent === 'object') {
    if (!Object.hasOwn(parent, token)) throw new Error(`member ${JSON.stringify(token)} does not exist`);
    const removed = (parent as Record<string, unknown>)[token];
    delete (parent as Record<string, unknown>)[token];
    return removed;
  }
  throw new Error(`cannot remove ${JSON.stringify(token)} inside a scalar`);
}

function isProperPrefix(prefix: readonly string[], tokens: readonly string[]): boolean {
  if (prefix.length >= tokens.length) return false;
  return prefix.every((token, index) => token === tokens[index]);
}

/** `requestpatch.equal`: objects by member set, arrays by order, numbers by value. */
function jsonEqual(left: unknown, right: unknown): boolean {
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    return left.every((item, index) => jsonEqual(item, right[index]));
  }
  if (left !== null && typeof left === 'object') {
    if (right === null || typeof right !== 'object' || Array.isArray(right)) return false;
    const leftKeys = Object.keys(left);
    const rightKeys = Object.keys(right);
    if (leftKeys.length !== rightKeys.length) return false;
    return leftKeys.every((key) => Object.hasOwn(right, key) &&
      jsonEqual((left as Record<string, unknown>)[key], (right as Record<string, unknown>)[key]));
  }
  if (typeof left === 'number' || typeof right === 'number') {
    return typeof left === 'number' && typeof right === 'number' && left === right;
  }
  return left === right;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** `requestpatch.maxDepth`: a body the patch parses may not nest deeper. */
export function assertJsonDepth(value: unknown, depth = 0): void {
  if (depth > MAX_DEPTH) throw new Error(`JSON nests deeper than ${MAX_DEPTH} levels`);
  if (Array.isArray(value)) for (const item of value) assertJsonDepth(item, depth + 1);
  else if (value !== null && typeof value === 'object') {
    for (const item of Object.values(value)) assertJsonDepth(item, depth + 1);
  }
}
