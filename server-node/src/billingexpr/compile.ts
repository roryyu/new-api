/**
 * Port of `pkg/billingexpr/compile.go`, `fixed.go` and the compile-time half of
 * `pkg/billingexpr/expr.md`.
 *
 * Validation runs on the original tree before any trace instrumentation, so an
 * unreachable fixed-price branch cannot bypass the one-pricing-leaf-per-
 * execution invariant.
 */

import { exprHashString } from './types';
import { nodeSource, parse, walk, type CallNode, type ConditionalNode, type Node } from './parser';

export const MAX_CACHE_SIZE = 256;
export const DEFAULT_EXPR_VERSION = 1;

export const REQUEST_RULE_TRACE_FUNCTION = '_trace';
export const REQUEST_RULE_TRACE_INT_FUNCTION = '_trace_int';

/** Names a stored expression may never use, because the engine owns them. */
const RESERVED_IDENTIFIERS = new Set([REQUEST_RULE_TRACE_FUNCTION, REQUEST_RULE_TRACE_INT_FUNCTION]);

/** Probes that make a conditional a request-dependent multiplier worth tracing. */
const REQUEST_PROBES = new Set([
  'param',
  'header',
  'hour',
  'minute',
  'weekday',
  'month',
  'day',
]);

export interface RequestRuleTraceDefinition {
  cond: string;
  multiplier: number;
}

/** The v1 compile environment, mirroring `compileEnvPrototypeV1`. */
export const COMPILE_ENV_V1: Record<string, 'var' | 'func'> = {
  image_count: 'var',
  p: 'var',
  c: 'var',
  len: 'var',
  cr: 'var',
  cc: 'var',
  cc1h: 'var',
  cc12h: 'var',
  img: 'var',
  img_cr: 'var',
  img_o: 'var',
  ai: 'var',
  ao: 'var',
  tier: 'func',
  fixed: 'func',
  _trace: 'func',
  _trace_int: 'func',
  header: 'func',
  param: 'func',
  u: 'func',
  has: 'func',
  hour: 'func',
  minute: 'func',
  weekday: 'func',
  month: 'func',
  day: 'func',
  max: 'func',
  min: 'func',
  abs: 'func',
  ceil: 'func',
  floor: 'func',
};

export class ExprCompileError extends Error {
  constructor(message: string) {
    super(`expr compile error: ${message}`);
    this.name = 'ExprCompileError';
  }
}

export interface CompiledEntry {
  ast: Node;
  usedVars: Set<string>;
  usedUsageKeys: Set<string>;
  requestRules: RequestRuleTraceDefinition[];
  version: number;
  fixedPricing: boolean;
}

/** `"v1:tier(...)"` → `{ version: 1, body: "tier(...)" }`; no prefix means v1. */
export function parseExprVersion(exprString: string): { version: number; body: string } {
  if (exprString.startsWith('v1:')) return { version: 1, body: exprString.slice(3) };
  return { version: DEFAULT_EXPR_VERSION, body: exprString };
}

const cache = new Map<string, CompiledEntry>();

export function compileFromCache(exprString: string): CompiledEntry {
  return compileEntry(exprString, exprHashString(exprString));
}

export function compileFromCacheByHash(exprString: string, hash: string): CompiledEntry {
  return compileEntry(exprString, hash);
}

function compileEntry(exprString: string, hash: string): CompiledEntry {
  const cached = cache.get(hash);
  if (cached !== undefined) return cached;

  const { version, body } = parseExprVersion(exprString);
  const original = parseExpression(body);

  // Checks run on the original tree: the trace callbacks the instrumenter
  // injects are engine-owned names, and validation must see branches that
  // short-circuiting would skip.
  validateEnvironment(original);

  const fixedPricing = hasIdentifier(original, 'fixed');
  if (fixedPricing) validateFixedPricingTree(original);

  const { ast, requestRules } = instrumentRequestRules(original);

  const entry: CompiledEntry = {
    ast,
    usedVars: extractUsedVars(ast),
    usedUsageKeys: extractUsedUsageKeys(ast),
    requestRules,
    version,
    fixedPricing,
  };

  if (cache.size >= MAX_CACHE_SIZE) cache.clear();
  cache.set(hash, entry);
  return entry;
}

function parseExpression(body: string): Node {
  try {
    return parse(body);
  } catch (error) {
    throw new ExprCompileError((error as Error).message);
  }
}

export function exprVersion(exprString: string): number {
  if (exprString === '') return DEFAULT_EXPR_VERSION;
  const cached = cache.get(exprHashString(exprString));
  if (cached !== undefined) return cached.version;
  return parseExprVersion(exprString).version;
}

export function invalidateCache(): void {
  cache.clear();
}

export function usedVars(exprString: string): Set<string> | null {
  return usedVarsByHash(exprString, exprHashString(exprString));
}

export function usedVarsByHash(exprString: string, hash: string): Set<string> | null {
  if (exprString === '') return null;
  let entry: CompiledEntry;
  try {
    entry = compileEntry(exprString, hash);
  } catch {
    return null;
  }
  return entry.usedVars;
}

/**
 * Quantities a chat request fills: the token counts of its response and the
 * image count it asks for. Task usage billing has none of them, so there the
 * token counts would read 0 and `image_count` 1.
 */
const CHAT_QUANTITY_VARS = [
  'p',
  'c',
  'len',
  'cr',
  'cc',
  'cc1h',
  'cc12h',
  'img',
  'img_cr',
  'img_o',
  'ai',
  'ao',
  'image_count',
];

/** Whether an expression reads a chat quantity, including in skipped branches. */
export function usesChatQuantities(exprString: string): boolean {
  const vars = usedVars(exprString);
  if (vars === null) return false;
  return CHAT_QUANTITY_VARS.some((name) => vars.has(name));
}

export function usedUsageKeys(exprString: string): Set<string> | null {
  if (exprString === '') return null;
  const hash = exprHashString(exprString);
  let entry: CompiledEntry;
  try {
    entry = compileEntry(exprString, hash);
  } catch {
    return null;
  }
  return entry.usedUsageKeys;
}

export function usesFixedPricing(expression: string): boolean {
  return usesFixedPricingByHash(expression, exprHashString(expression));
}

export function usesFixedPricingByHash(expression: string, hash: string): boolean {
  try {
    return compileEntry(expression, hash).fixedPricing;
  } catch {
    return false;
  }
}

function extractUsedVars(ast: Node): Set<string> {
  const vars = new Set<string>();
  walk(ast, (node) => {
    if (node.kind === 'identifier' && !RESERVED_IDENTIFIERS.has(node.value)) vars.add(node.value);
  });
  return vars;
}

/**
 * Literal keys referenced by `u("...")`. Dynamic arguments are omitted because
 * they cannot be validated statically.
 */
function extractUsedUsageKeys(ast: Node): Set<string> {
  const keys = new Set<string>();
  walk(ast, (node) => {
    if (node.kind !== 'call' || node.args.length !== 1) return;
    if (node.callee.kind !== 'identifier' || node.callee.value !== 'u') return;
    const literal = node.args[0];
    if (literal.kind !== 'string') return;
    keys.add(literal.value.trim());
  });
  return keys;
}

function hasIdentifier(ast: Node, name: string): boolean {
  let found = false;
  walk(ast, (node) => {
    if (node.kind === 'identifier' && node.value === name) found = true;
  });
  return found;
}

function usesRequestProbe(node: Node): boolean {
  let found = false;
  walk(node, (part) => {
    if (part.kind === 'identifier' && REQUEST_PROBES.has(part.value)) found = true;
  });
  return found;
}

function requestRuleNumber(node: Node): number | null {
  return node.kind === 'number' ? node.value : null;
}

/**
 * Adds trace side effects to request multipliers without changing the stored
 * expression or its numeric result. A traced factor has the exact shape
 * `<request probe> ? <numeric literal> : 1`.
 */
function instrumentRequestRules(ast: Node): { ast: Node; requestRules: RequestRuleTraceDefinition[] } {
  const requestRules: RequestRuleTraceDefinition[] = [];

  const rebuild = (node: Node): Node => {
    if (node.kind === 'conditional') {
      const multiplier = requestRuleNumber(node.exp1);
      const fallback = node.exp2.kind === 'number' ? node.exp2.value : null;
      if (
        usesRequestProbe(node.cond) &&
        multiplier !== null &&
        fallback !== null &&
        fallback === 1
      ) {
        const ruleIndex = requestRules.length;
        requestRules.push({ cond: nodeSource(node.cond), multiplier });
        const { exp1, exp2 } = node;
        const bothIntegers =
          exp1.kind === 'number' && exp1.isInt && exp2.kind === 'number' && exp2.isInt;
        const traceFunction = bothIntegers
          ? REQUEST_RULE_TRACE_INT_FUNCTION
          : REQUEST_RULE_TRACE_FUNCTION;
        const multiplierNode: Node = bothIntegers
          ? exp1
          : { kind: 'number', value: multiplier, isInt: false };
        return {
          kind: 'call',
          callee: { kind: 'identifier', value: traceFunction },
          args: [
            { kind: 'number', value: ruleIndex, isInt: true },
            rebuild(node.cond),
            multiplierNode,
          ],
        } satisfies CallNode;
      }
    }
    return rebuildChildren(node, rebuild);
  };

  return { ast: rebuild(ast), requestRules };
}

function rebuildChildren(node: Node, rebuild: (node: Node) => Node): Node {
  switch (node.kind) {
    case 'unary':
      return { ...node, expr: rebuild(node.expr) };
    case 'binary':
      return { ...node, left: rebuild(node.left), right: rebuild(node.right) };
    case 'conditional':
      return {
        ...node,
        cond: rebuild(node.cond),
        exp1: rebuild(node.exp1),
        exp2: rebuild(node.exp2),
      };
    case 'call':
      return { ...node, callee: rebuild(node.callee), args: node.args.map(rebuild) };
    case 'member':
      return { ...node, subject: rebuild(node.subject) };
    case 'index':
      return { ...node, subject: rebuild(node.subject), index: rebuild(node.index) };
    default:
      return node;
  }
}

/** Identifiers must exist in the version's environment; reserved names never may. */
function validateEnvironment(ast: Node): void {
  walk(ast, (node) => {
    if (node.kind !== 'identifier') return;
    if (RESERVED_IDENTIFIERS.has(node.value)) {
      throw new ExprCompileError(`identifier ${JSON.stringify(node.value)} is reserved for internal use`);
    }
    if (COMPILE_ENV_V1[node.value] === undefined && node.value !== '__array') {
      throw new ExprCompileError(`unknown name ${node.value}`);
    }
  });
}

/** `expr.AsFloat64()` converts an integer result, so only names are validated here. */

const FIXED_PRICING_ERROR =
  'fixed pricing requires tier(name, fixed(amount)) leaves, conditional tiers and request multipliers; token and fixed charges cannot be combined in one leaf';

function containsPricingMarker(node: Node): boolean {
  return hasIdentifier(node, 'tier') || hasIdentifier(node, 'fixed');
}

function isRequestPriceMultiplier(node: Node): boolean {
  if (node.kind === 'identifier' && node.value === 'image_count') return true;
  if (node.kind !== 'conditional') return false;
  if (!usesRequestProbe(node.cond) || containsPricingMarker(node.cond)) return false;
  const multiplier = requestRuleNumber(node.exp1);
  const fallback = requestRuleNumber(node.exp2);
  return (
    multiplier !== null &&
    fallback !== null &&
    fallback === 1 &&
    multiplier >= 0 &&
    Number.isFinite(multiplier)
  );
}

/**
 * Enforces one pricing leaf per execution: combining tiers, or multiplying a
 * fixed price by tokens, would make both the charge and its billing-unit trace
 * ambiguous.
 */
function validateFixedPricingTree(node: Node): void {
  switch (node.kind) {
    case 'conditional': {
      const conditional: ConditionalNode = node;
      if (containsPricingMarker(conditional.cond)) break;
      validateFixedPricingTree(conditional.exp1);
      validateFixedPricingTree(conditional.exp2);
      return;
    }
    case 'binary': {
      if (node.op !== '*') break;
      if (isRequestPriceMultiplier(node.right)) {
        validateFixedPricingTree(node.left);
        return;
      }
      if (isRequestPriceMultiplier(node.left)) {
        validateFixedPricingTree(node.right);
        return;
      }
      break;
    }
    case 'call': {
      const callee = node.callee;
      if (callee.kind !== 'identifier' || callee.value !== 'tier') break;
      if (node.args.length !== 2 || containsPricingMarker(node.args[0])) break;
      const price = node.args[1];
      if (price.kind === 'call' && price.callee.kind === 'identifier' && price.callee.value === 'fixed') {
        if (price.args.length !== 1) break;
        const amount = requestRuleNumber(price.args[0]);
        if (amount !== null && amount >= 0 && Number.isFinite(amount) && Number.isFinite(amount * 1_000_000)) {
          return;
        }
        throw new ExprCompileError(
          'fixed price must be a finite, non-negative numeric literal with a finite v1 value',
        );
      }
      if (!containsPricingMarker(price)) return;
      break;
    }
    default:
      break;
  }
  throw new ExprCompileError(FIXED_PRICING_ERROR);
}
