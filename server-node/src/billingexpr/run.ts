/**
 */

import { compileFromCacheByHash, type CompiledEntry, type RequestRuleTraceDefinition } from './compile';
import {
  BOOL,
  FLOAT,
  INT,
  NIL,
  STRING,
  asNumber,
  evaluate,
  type EvalFunction,
  type EvalValue,
  type Runtime,
  type TaggedValue,
} from './eval';
import { getFromJson } from './jsonpath';
import { formatGoValue } from '../relaykit/kit/go-format';
import {
  EMPTY_REQUEST_INPUT,
  exprHashString,
  type RequestInput,
  type TokenParams,
  type TraceResult,
} from './types';

/** `relaykit/dto.MaxImageN`. */
export const MAX_IMAGE_N = 128;

export class ExprRunError extends Error {
  constructor(message: string) {
    super(`expr run error: ${message}`);
    this.name = 'ExprRunError';
  }
}

export function runExpr(exprString: string, params: TokenParams): [number, TraceResult] {
  return runExprWithRequest(exprString, params, EMPTY_REQUEST_INPUT);
}

export function runExprWithRequest(
  exprString: string,
  params: TokenParams,
  request: RequestInput,
): [number, TraceResult] {
  return runByHash(exprString, exprHashString(exprString), params, request);
}

export function runExprByHash(
  exprString: string,
  hash: string,
  params: TokenParams,
): [number, TraceResult] {
  return runByHash(exprString, hash, params, EMPTY_REQUEST_INPUT);
}

export function runExprByHashWithRequest(
  exprString: string,
  hash: string,
  params: TokenParams,
  request: RequestInput,
): [number, TraceResult] {
  return runByHash(exprString, hash, params, request);
}

function runByHash(
  exprString: string,
  hash: string,
  params: TokenParams,
  request: RequestInput,
): [number, TraceResult] {
  const entry = compileFromCacheByHash(exprString, hash);
  return runProgram(entry, params, request);
}

function runProgram(
  entry: CompiledEntry,
  params: TokenParams,
  request: RequestInput,
): [number, TraceResult] {
  const trace: TraceResult = {
    billingUnit: 'token',
    matchedTier: '',
    cost: 0,
    requestRules: entry.requestRules.map(copyRule),
  };

  const headers = normalizeHeaders(request.headers);
  const parsedBody = parseBody(request.body);

  let imageCount = 1;
  if (entry.usedVars.has('image_count')) {
    if (request.imageCount !== null && request.imageCount !== undefined) {
      imageCount = request.imageCount;
    }
    if (imageCount < 1 || imageCount > MAX_IMAGE_N) {
      throw new ExprRunError(`image_count must be between 1 and ${MAX_IMAGE_N}`);
    }
    trace.imageCount = imageCount;
  }

  const runtime = buildRuntime(entry.requestRules, trace, params, request, headers, parsedBody, imageCount);
  const result = evaluate(entry.ast, runtime);
  // `expr.AsFloat64()` converts an integer result, so only a non-number fails
  // the `out.(float64)` assertion in the original implementation's runProgram.
  if (typeof result.v !== 'number') {
    throw new ExprRunError(`expr result is ${typeName(result.v)}, want float64`);
  }
  // trace.cost keeps the value the matched tier reported, not the program
  // result, because request multipliers apply after the tier callback.
  return [result.v as number, trace];
}

function copyRule(rule: RequestRuleTraceDefinition): { cond: string; multiplier: number; matched: boolean } {
  return { cond: rule.cond, multiplier: rule.multiplier, matched: false };
}

function typeName(value: EvalValue): string {
  if (value === null) return '<nil>';
  if (Array.isArray(value)) return '[]interface {}';
  return typeof value === 'object' ? 'map[string]interface {}' : typeof value;
}

function parseBody(body: Buffer | string | null): unknown {
  if (body === null || body === undefined) return null;
  const text = typeof body === 'string' ? body : body.toString('utf8');
  if (text === '') return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function normalizeHeaders(headers: Record<string, string>): Record<string, string> {
  const normalized: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers ?? {})) {
    const k = key.trim().toLowerCase();
    const v = value.trim();
    if (k === '' || v === '') continue;
    normalized[k] = v;
  }
  return normalized;
}

function buildRuntime(
  requestRules: RequestRuleTraceDefinition[],
  trace: TraceResult,
  params: TokenParams,
  request: RequestInput,
  headers: Record<string, string>,
  parsedBody: unknown,
  imageCount: number,
): Runtime {
  const vars: Record<string, TaggedValue> = {
    image_count: FLOAT(imageCount),
    p: FLOAT(params.p),
    c: FLOAT(params.c),
    len: FLOAT(params.len),
    cr: FLOAT(params.cr),
    cc: FLOAT(params.cc),
    cc1h: FLOAT(params.cc1h),
    cc12h: FLOAT(params.cc12h),
    img: FLOAT(params.img),
    img_cr: FLOAT(params.imgCr),
    img_o: FLOAT(params.imgO),
    ai: FLOAT(params.ai),
    ao: FLOAT(params.ao),
  };

  const traceRule = (args: TaggedValue[], multiplierIndex: number): TaggedValue => {
    const ruleIndex = asNumber(args[0], '_trace');
    const matched = typeof args[1].v === 'boolean' ? args[1].v : false;
    if (matched && ruleIndex >= 0 && ruleIndex < trace.requestRules.length) {
      trace.requestRules[ruleIndex].matched = true;
    }
    if (!matched) return FLOAT(1);
    const multiplier = args[2];
    if (multiplierIndex === 1 && !multiplier.int) return INT(asNumber(multiplier, '_trace_int'));
    return multiplier;
  };

  const funcs: Record<string, EvalFunction> = {
    tier: (args) => {
      const name = args[0].v;
      if (typeof name !== 'string') throw new ExprRunError('tier expects a string name');
      trace.matchedTier = name;
      const value = FLOAT(asNumber(args[1], 'tier'));
      trace.cost = value.v as number;
      return value;
    },
    fixed: (args) => {
      const amount = asNumber(args[0], 'fixed');
      trace.billingUnit = 'request';
      trace.fixedPrice = amount;
      return FLOAT(amount * 1_000_000);
    },
    _trace: (args) => traceRule(args, 0),
    _trace_int: (args) => traceRule(args, 1),
    header: (args) => {
      const key = args[0].v;
      if (typeof key !== 'string') throw new ExprRunError('header expects a string key');
      return STRING(headers[key.trim().toLowerCase()] ?? '');
    },
    param: (args) => {
      const path = args[0].v;
      if (typeof path !== 'string') throw new ExprRunError('param expects a string path');
      const trimmed = path.trim();
      if (trimmed === '' || request.body === null || request.body === undefined) return NIL;
      const found = getFromJson(parsedBody, trimmed);
      if (!found.exists) return NIL;
      return tagJsonValue(found.value);
    },
    u: (args) => {
      const name = args[0].v;
      if (typeof name !== 'string') throw new ExprRunError('u expects a string key');
      if (request.usage === null || request.usage === undefined) return NIL;
      return tagJsonValue(request.usage[name.trim()] ?? null);
    },
    has: (args) => {
      const source = args[0];
      const substr = args[1];
      if (typeof substr.v !== 'string') throw new ExprRunError('has expects a string needle');
      if (source.v === null || substr.v === '') return BOOL(false);
      return BOOL(formatGoValue(source.v).includes(substr.v));
    },
    hour: (args) => INT(zonedParts(stringArg(args[0], 'hour')).hour),
    minute: (args) => INT(zonedParts(stringArg(args[0], 'minute')).minute),
    weekday: (args) => INT(zonedParts(stringArg(args[0], 'weekday')).weekday),
    month: (args) => INT(zonedParts(stringArg(args[0], 'month')).month),
    day: (args) => INT(zonedParts(stringArg(args[0], 'day')).day),
    max: (args) => FLOAT(Math.max(asNumber(args[0], 'max'), asNumber(args[1], 'max'))),
    min: (args) => FLOAT(Math.min(asNumber(args[0], 'min'), asNumber(args[1], 'min'))),
    abs: (args) => FLOAT(Math.abs(asNumber(args[0], 'abs'))),
    ceil: (args) => FLOAT(Math.ceil(asNumber(args[0], 'ceil'))),
    floor: (args) => FLOAT(Math.floor(asNumber(args[0], 'floor'))),
  };

  return { vars, funcs };
}

function stringArg(value: TaggedValue, context: string): string {
  if (typeof value.v !== 'string') throw new ExprRunError(`${context} expects a string timezone`);
  return value.v;
}

/**
 * gjson and ojson hand JSON numbers back as `float64`, so a number read through
 * `param()` or `u()` is never an integer-typed operand.
 */
function tagJsonValue(value: unknown): TaggedValue {
  if (value === null || value === undefined) return NIL;
  if (typeof value === 'number') return FLOAT(value);
  if (typeof value === 'boolean') return BOOL(value);
  if (typeof value === 'string') return STRING(value);
  return { v: value as EvalValue, int: false };
}

interface ZonedParts {
  hour: number;
  minute: number;
  weekday: number;
  month: number;
  day: number;
}

/**
 * `time.LoadLocation` failure falls back to UTC in the original implementation gateway, and an empty
 * timezone argument means UTC as well.
 */
function zonedParts(timezone: string): ZonedParts {
  const trimmed = timezone.trim();
  const now = new Date();
  if (trimmed === '') return readParts(now, 'UTC');
  try {
    return readParts(now, trimmed);
  } catch {
    return readParts(now, 'UTC');
  }
}

function readParts(now: Date, timeZone: string): ZonedParts {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  const parts: Record<string, string> = {};
  for (const part of formatter.formatToParts(now)) {
    if (part.type !== 'literal') parts[part.type] = part.value;
  }
  const year = Number(parts.year);
  const month = Number(parts.month);
  const day = Number(parts.day);
  // The original implementation's time.Weekday counts Sunday as 0, the same as Date.UTC's day index.
  const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  return {
    hour: Number(parts.hour),
    minute: Number(parts.minute),
    weekday,
    month,
    day,
  };
}
