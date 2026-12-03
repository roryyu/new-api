/**
 * The `param()` path evaluator.
 *
 * The original implementation gateway reads request-body paths through `MoeForge/moego/ojson`, a
 * gjson-compatible engine. This module implements the path forms billing
 * expressions in this repository actually use, with gjson's "not found yields
 * nothing" semantics rather than throwing:
 *
 *   a.b.c        nested object keys
 *   a.0.b        array index
 *   a.#          array length
 *   a.#(cond)    array length restricted to elements matching `cond`
 *
 * gjson features outside this set (pipes such as `|@sum`, wildcards `*`,
 * `#(...)` with `@this`, or escaped `?` operators) are intentionally not
 * supported: they resolve to "does not exist", and the expression-save API
 * rejects them before an administrator can store one.
 */

export interface JsonQuery {
  exists: boolean;
  value: unknown;
}

const NOTHING: JsonQuery = { exists: false, value: null };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Split a path on `.` while keeping `#(a>b)` groups and `\.`-escaped keys intact. */
function splitPath(path: string): string[] {
  const segments: string[] = [];
  let current = '';
  let depth = 0;
  let quote: string | null = null;
  for (let i = 0; i < path.length; i++) {
    const char = path[i];
    if (quote !== null) {
      current += char;
      if (char === '\\' && i + 1 < path.length) current += path[++i];
      else if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      current += char;
      continue;
    }
    // gjson reads `\x` as the literal character, so `a\.b` is one key named `a.b`.
    if (char === '\\') {
      if (i + 1 < path.length) current += path[++i];
      continue;
    }
    if (char === '(') depth++;
    if (char === ')') depth--;
    if (char === '.' && depth === 0) {
      segments.push(current);
      current = '';
      continue;
    }
    current += char;
  }
  segments.push(current);
  return segments;
}

export function getFromJson(root: unknown, path: string): JsonQuery {
  let node: unknown = root;
  for (const segment of splitPath(path)) {
    if (segment === '') return NOTHING;
    if (segment === '#') {
      if (!Array.isArray(node)) return NOTHING;
      return { exists: true, value: node.length };
    }
    if (segment.startsWith('#(') && segment.endsWith(')')) {
      if (!Array.isArray(node)) return NOTHING;
      const condition = parseQueryCondition(segment.slice(2, -1));
      if (condition === null) return NOTHING;
      let count = 0;
      for (const element of node) {
        if (condition(element)) count++;
      }
      return { exists: true, value: count };
    }
    if (Array.isArray(node)) {
      const index = Number(segment);
      if (!Number.isInteger(index) || index < 0 || index >= node.length) return NOTHING;
      node = node[index];
      continue;
    }
    if (isPlainObject(node)) {
      if (!Object.hasOwn(node, segment)) return NOTHING;
      node = node[segment];
      continue;
    }
    return NOTHING;
  }
  return { exists: true, value: node === null ? null : node };
}

/** Select the first value produced by a gjson-compatible query path. */
export function getFirstFromJson(root: unknown, path: string): JsonQuery {
  if (path === '') return NOTHING;
  let nodes: unknown[] = [root];
  for (const segment of splitPath(path)) {
    if (segment === '') return NOTHING;
    const next: unknown[] = [];
    for (const node of nodes) {
      if (segment === '#') {
        if (Array.isArray(node)) next.push(node.length);
        continue;
      }
      if (segment.startsWith('#(') && segment.endsWith(')')) {
        if (!Array.isArray(node)) continue;
        const condition = parseQueryCondition(segment.slice(2, -1));
        if (condition === null) return NOTHING;
        for (const element of node) {
          if (condition(element)) next.push(element);
        }
        continue;
      }
      if (Array.isArray(node)) {
        const index = Number(segment);
        if (Number.isInteger(index) && index >= 0 && index < node.length) next.push(node[index]);
        continue;
      }
      if (isPlainObject(node) && Object.hasOwn(node, segment)) next.push(node[segment]);
    }
    if (next.length === 0) return NOTHING;
    nodes = next;
  }
  return { exists: true, value: nodes[0] };
}

type ElementPredicate = (element: unknown) => boolean;

interface Comparison {
  field: string;
  thisValue: boolean;
  op: string;
  operand: number | string | boolean | null;
}

/**
 * gjson counts elements whose field satisfies a comparison. Supported:
 * `field op literal`, `@this op literal`, and those joined by `&&` / `||`.
 */
function parseQueryCondition(source: string): ElementPredicate | null {
  const groups: Comparison[][] = [];
  for (const groupText of source.split('||')) {
    const group: Comparison[] = [];
    for (const part of groupText.split('&&')) {
      const comparison = parseComparison(part.trim());
      if (comparison === null) return null;
      group.push(comparison);
    }
    if (group.length === 0) return null;
    groups.push(group);
  }
  if (groups.length === 0) return null;
  return (element: unknown): boolean => groups.some((group) => group.every((c) => matches(element, c)));
}

function parseComparison(text: string): Comparison | null {
  const operator = ['<=', '>=', '==', '!=', '<', '>'].find((candidate) => text.includes(candidate));
  if (operator === undefined) return null;
  const [rawField, rawOperand] = text.split(operator);
  if (rawField === undefined || rawOperand === undefined) return null;
  const field = rawField.trim();
  const operandText = rawOperand.trim();
  let operand: number | string | boolean | null;
  if (operandText.startsWith('"') || operandText.startsWith("'")) {
    operand = operandText.slice(1, -1);
  } else if (operandText === 'true' || operandText === 'false') {
    operand = operandText === 'true';
  } else if (operandText === 'null') {
    operand = null;
  } else if (operandText !== '' && Number.isFinite(Number(operandText))) {
    operand = Number(operandText);
  } else {
    return null;
  }
  return { field, thisValue: field === '@this', op: operator, operand };
}

function matches(element: unknown, comparison: Comparison): boolean {
  const left = comparison.thisValue ? element : getFromJson(element, comparison.field).value;
  const right = comparison.operand;
  switch (comparison.op) {
    case '==':
      return left === right;
    case '!=':
      return left !== right;
    case '<':
      return compareOrder(left, right) < 0;
    case '<=':
      return compareOrder(left, right) <= 0;
    case '>':
      return compareOrder(left, right) > 0;
    case '>=':
      return compareOrder(left, right) >= 0;
    default:
      return false;
  }
}

function compareOrder(left: unknown, right: unknown): number {
  if (typeof left === 'number' && typeof right === 'number') return left - right;
  if (typeof left === 'string' && typeof right === 'string') {
    return left < right ? -1 : left > right ? 1 : 0;
  }
  return Number.NaN;
}
