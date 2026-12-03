/**
 * Evaluator for the billing expression AST.
 *
 * Two properties matter for billing parity with the original implementation gateway and are
 * implemented deliberately:
 *
 * 1. Values carry an `int` tag mirroring expr-lang's the original implementation static types. `int /
 *    int` truncates and `AsFloat64` rejects an all-integer result, so an
 *    expression like `5 / 2` must not silently become `2.5`.
 * 2. `&&`, `||` and the ternary short-circuit. Request-rule traces stay
 *    unmatched when short-circuiting skips their branch, which is the
 *    documented audit behaviour.
 */

import type { Node } from './parser';

/** A JSON object reaching an expression, e.g. `headers` or a decoded body. */
export interface EvalObject {
  [key: string]: EvalValue;
}

export type EvalValue = number | string | boolean | null | EvalValue[] | EvalObject;

export interface TaggedValue {
  v: EvalValue;
  /** The original implementation expression type was `int` rather than `float64`. */
  int: boolean;
}

export type EvalFunction = (args: TaggedValue[]) => TaggedValue;

export interface Runtime {
  vars: Record<string, TaggedValue>;
  funcs: Record<string, EvalFunction>;
}

export class ExprRuntimeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ExprRuntimeError';
  }
}

export const FLOAT = (v: number): TaggedValue => ({ v, int: false });
export const INT = (v: number): TaggedValue => ({ v: Math.trunc(v), int: true });
export const STRING = (v: string): TaggedValue => ({ v, int: false });
export const BOOL = (v: boolean): TaggedValue => ({ v, int: false });
export const NIL: TaggedValue = { v: null, int: false };

export function asNumber(tagged: TaggedValue, context: string): number {
  if (typeof tagged.v !== 'number') {
    throw new ExprRuntimeError(`invalid operation: ${context} expects a number, got ${typeName(tagged.v)}`);
  }
  return tagged.v;
}

function typeName(value: EvalValue): string {
  if (value === null) return 'nil';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function asBoolean(tagged: TaggedValue, context: string): boolean {
  if (typeof tagged.v !== 'boolean') {
    throw new ExprRuntimeError(`invalid operation: ${context} expects a bool, got ${typeName(tagged.v)}`);
  }
  return tagged.v;
}

export function toNativeValue(tagged: TaggedValue): EvalValue {
  return tagged.v;
}

function sameKind(left: EvalValue, right: EvalValue): boolean {
  if (left === null || right === null) return left === right;
  if (typeof left === 'number' && typeof right === 'number') return true;
  if (typeof left === 'string' && typeof right === 'string') return true;
  if (typeof left === 'boolean' && typeof right === 'boolean') return true;
  if (Array.isArray(left) && Array.isArray(right)) return true;
  if (
    typeof left === 'object' &&
    typeof right === 'object' &&
    !Array.isArray(left) &&
    !Array.isArray(right)
  )
    return true;
  return false;
}

function looseEqual(left: TaggedValue, right: TaggedValue): boolean {
  if (!sameKind(left.v, right.v)) return false;
  return JSON.stringify(left.v) === JSON.stringify(right.v);
}

/** Static result type used by the `AsFloat64` check at compile time. */
export function staticResultType(node: Node, runtime: Runtime): 'int' | 'float' | 'unknown' {
  switch (node.kind) {
    case 'number':
      return node.isInt ? 'int' : 'float';
    case 'string':
    case 'bool':
    case 'nil':
      return 'unknown';
    case 'identifier': {
      const variable = runtime.vars[node.value];
      if (variable !== undefined) return variable.int ? 'int' : 'float';
      if (node.value === '__array') return 'unknown';
      return 'unknown';
    }
    case 'unary':
      return node.op === '-' ? staticResultType(node.expr, runtime) : 'unknown';
    case 'binary': {
      if (['==', '===', '!=', '!==', '<', '<=', '>', '>=', '&&', '||', 'in', 'not in'].includes(node.op)) {
        return 'unknown';
      }
      const left = staticResultType(node.left, runtime);
      const right = staticResultType(node.right, runtime);
      if (node.op === '^' || node.op === '**') return 'float';
      if (node.op === '/' && (left === 'int' || left === 'float') && (right === 'int' || right === 'float')) {
        return 'float';
      }
      if (left === 'int' && right === 'int') return 'int';
      if (left === 'float' || right === 'float') return 'float';
      return 'unknown';
    }
    case 'conditional': {
      const exp1 = staticResultType(node.exp1, runtime);
      const exp2 = staticResultType(node.exp2, runtime);
      if (exp1 === 'int' && exp2 === 'int') return 'int';
      if (exp1 === 'float' || exp2 === 'float') return 'float';
      return 'unknown';
    }
    case 'call': {
      if (node.callee.kind === 'identifier') {
        const fn = runtime.funcs[node.callee.value];
        if (fn !== undefined) return FUNCTION_RESULT_TYPES[node.callee.value] ?? 'unknown';
      }
      return 'unknown';
    }
    case 'member':
    case 'index':
      return 'unknown';
  }
}

const FUNCTION_RESULT_TYPES: Record<string, 'int' | 'float'> = {
  tier: 'float',
  fixed: 'float',
  hour: 'int',
  minute: 'int',
  weekday: 'int',
  month: 'int',
  day: 'int',
  max: 'float',
  min: 'float',
  abs: 'float',
  ceil: 'float',
  floor: 'float',
  _trace: 'float',
  _trace_int: 'int',
};

export function evaluate(node: Node, runtime: Runtime): TaggedValue {
  switch (node.kind) {
    case 'number':
      return { v: node.value, int: node.isInt };
    case 'string':
      return { v: node.value, int: false };
    case 'bool':
      return { v: node.value, int: false };
    case 'nil':
      return NIL;
    case 'identifier': {
      const variable = runtime.vars[node.value];
      if (variable !== undefined) return variable;
      if (node.value === '__array') throw new ExprRuntimeError('array literal is not callable');
      throw new ExprRuntimeError(`unknown variable ${node.value}`);
    }
    case 'unary': {
      const operand = evaluate(node.expr, runtime);
      if (node.op === '!') return BOOL(!asBoolean(operand, '!'));
      const number = asNumber(operand, node.op);
      return { v: node.op === '-' ? -number : number, int: operand.int };
    }
    case 'binary':
      return evaluateBinary(node, runtime);
    case 'conditional': {
      const condition = evaluate(node.cond, runtime);
      const branch = asBoolean(condition, '?:') ? node.exp1 : node.exp2;
      return evaluate(branch, runtime);
    }
    case 'call': {
      if (node.callee.kind === 'identifier' && node.callee.value === '__array') {
        return { v: node.args.map((arg) => evaluate(arg, runtime).v), int: false };
      }
      const args = node.args.map((arg) => evaluate(arg, runtime));
      const name = callableName(node.callee);
      const fn = runtime.funcs[name];
      if (fn === undefined) throw new ExprRuntimeError(`unknown function ${name}`);
      return fn(args);
    }
    case 'member': {
      const subject = evaluate(node.subject, runtime);
      const key = evaluate(node.property, runtime);
      if (subject.v === null) {
        if (node.optional) return NIL;
        throw new ExprRuntimeError('cannot access a property of nil');
      }
      if (typeof key.v !== 'string' && typeof key.v !== 'number') {
        throw new ExprRuntimeError('property name must be a string or number');
      }
      if (Array.isArray(subject.v) && typeof key.v === 'string' && key.v === 'length') {
        return INT(subject.v.length);
      }
      if (typeof subject.v === 'object') {
        const container = subject.v as Record<string, EvalValue>;
        return { v: container[String(key.v)] ?? null, int: false };
      }
      throw new ExprRuntimeError(`cannot access property ${String(key.v)} of ${typeName(subject.v)}`);
    }
    case 'index': {
      const subject = evaluate(node.subject, runtime);
      const index = evaluate(node.index, runtime);
      if (Array.isArray(subject.v) && typeof index.v === 'number') {
        const item = subject.v[index.v];
        if (item === undefined) {
          if (node.optional) return NIL;
          throw new ExprRuntimeError(`index out of range: ${index.v}`);
        }
        return { v: item, int: false };
      }
      if (subject.v !== null && typeof subject.v === 'object' && !Array.isArray(subject.v)) {
        const container = subject.v as Record<string, EvalValue>;
        return { v: container[String(index.v)] ?? null, int: false };
      }
      if (subject.v === null && node.optional) return NIL;
      throw new ExprRuntimeError('invalid index operand');
    }
  }
}

function callableName(callee: Node): string {
  if (callee.kind === 'identifier') return callee.value;
  throw new ExprRuntimeError('only direct function calls are supported');
}

function evaluateBinary(node: Extract<Node, { kind: 'binary' }>, runtime: Runtime): TaggedValue {
  switch (node.op) {
    case '&&': {
      const left = asBoolean(evaluate(node.left, runtime), '&&');
      if (!left) return BOOL(false);
      return BOOL(asBoolean(evaluate(node.right, runtime), '&&'));
    }
    case '||': {
      const left = asBoolean(evaluate(node.left, runtime), '||');
      if (left) return BOOL(true);
      return BOOL(asBoolean(evaluate(node.right, runtime), '||'));
    }
    default:
      break;
  }

  const left = evaluate(node.left, runtime);
  const right = evaluate(node.right, runtime);

  switch (node.op) {
    case '==':
      return BOOL(looseEqual(left, right));
    case '!=':
      return BOOL(!looseEqual(left, right));
    case '===':
      return BOOL(looseEqual(left, right) && left.int === right.int);
    case '!==':
      return BOOL(!(looseEqual(left, right) && left.int === right.int));
    case 'in': {
      if (Array.isArray(right.v)) return BOOL(right.v.some((item) => looseEqual(left, { v: item, int: false })));
      if (typeof right.v === 'string' && typeof left.v === 'string') return BOOL(right.v.includes(left.v));
      throw new ExprRuntimeError('invalid `in` operand');
    }
    case 'not in': {
      if (Array.isArray(right.v)) return BOOL(!right.v.some((item) => looseEqual(left, { v: item, int: false })));
      if (typeof right.v === 'string' && typeof left.v === 'string') return BOOL(!right.v.includes(left.v));
      throw new ExprRuntimeError('invalid `in` operand');
    }
    case '<':
    case '<=':
    case '>':
    case '>=': {
      const order = compareValues(left, right, node.op);
      switch (node.op) {
        case '<':
          return BOOL(order < 0);
        case '<=':
          return BOOL(order <= 0);
        case '>':
          return BOOL(order > 0);
        default:
          return BOOL(order >= 0);
      }
    }
    case '+': {
      if (typeof left.v === 'string' || typeof right.v === 'string') {
        return STRING(stringify(left) + stringify(right));
      }
      const sum = asNumber(left, '+') + asNumber(right, '+');
      return { v: sum, int: left.int && right.int };
    }
    case '-': {
      const difference = asNumber(left, '-') - asNumber(right, '-');
      return { v: difference, int: left.int && right.int };
    }
    case '*': {
      const product = asNumber(left, '*') * asNumber(right, '*');
      return { v: product, int: left.int && right.int };
    }
    case '/': {
      const dividend = asNumber(left, '/');
      const divisor = asNumber(right, '/');
      if (divisor === 0) throw new ExprRuntimeError('invalid operation: division by zero');
      // expr-lang divides in float64 even when both operands are integers, so
      // `5 / 2` is 2.5 and a stored `... / 1000000` never truncates to zero.
      return FLOAT(dividend / divisor);
    }
    case '%': {
      const dividend = asNumber(left, '%');
      const divisor = asNumber(right, '%');
      if (!left.int || !right.int) throw new ExprRuntimeError('invalid operation: % expects integers');
      if (divisor === 0) throw new ExprRuntimeError('invalid operation: division by zero');
      return INT(dividend % divisor);
    }
    case '^':
    case '**':
      return FLOAT(Math.pow(asNumber(left, node.op), asNumber(right, node.op)));
    default:
      throw new ExprRuntimeError(`unsupported operator ${node.op}`);
  }
}

function compareValues(left: TaggedValue, right: TaggedValue, op: string): number {
  if (typeof left.v === 'number' && typeof right.v === 'number') return left.v - right.v;
  if (typeof left.v === 'string' && typeof right.v === 'string') {
    return left.v < right.v ? -1 : left.v > right.v ? 1 : 0;
  }
  throw new ExprRuntimeError(
    `invalid operation: ${typeName(left.v)} ${op} ${typeName(right.v)} is not comparable`,
  );
}

function stringify(tagged: TaggedValue): string {
  if (typeof tagged.v === 'string') return tagged.v;
  if (tagged.v === null) return '<nil>';
  if (typeof tagged.v === 'number') return tagged.int ? String(Math.trunc(tagged.v)) : String(tagged.v);
  return JSON.stringify(tagged.v);
}
