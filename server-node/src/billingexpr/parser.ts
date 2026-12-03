/**
 * AST and parser for the billing expression language.
 *
 * The original implementation gateway evaluates stored expressions with expr-lang/expr. This port
 * implements the subset that billing expressions actually use, with the same
 * precedence, associativity, and short-circuit behaviour, because request-rule
 * tracing depends on the shape of the syntax tree rather than on the text.
 */

export type Node =
  | NumberNode
  | StringNode
  | BoolNode
  | NilNode
  | IdentifierNode
  | UnaryNode
  | BinaryNode
  | ConditionalNode
  | CallNode
  | MemberNode
  | IndexNode;

export interface NumberNode {
  kind: 'number';
  value: number;
  /** Literal was written without a fraction or exponent, e.g. `2`. */
  isInt: boolean;
}

export interface StringNode {
  kind: 'string';
  value: string;
}

export interface BoolNode {
  kind: 'bool';
  value: boolean;
}

export interface NilNode {
  kind: 'nil';
}

export interface IdentifierNode {
  kind: 'identifier';
  value: string;
}

export interface UnaryNode {
  kind: 'unary';
  op: string;
  expr: Node;
}

export interface BinaryNode {
  kind: 'binary';
  op: string;
  left: Node;
  right: Node;
}

export interface ConditionalNode {
  kind: 'conditional';
  cond: Node;
  exp1: Node;
  exp2: Node;
}

export interface CallNode {
  kind: 'call';
  callee: Node;
  args: Node[];
}

export interface MemberNode {
  kind: 'member';
  subject: Node;
  property: Node;
  optional: boolean;
}

export interface IndexNode {
  kind: 'index';
  subject: Node;
  index: Node;
  optional: boolean;
}

export class ExprParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ExprParseError';
  }
}

const TOKEN =
  /^(?:([0-9](?:[0-9_]*)(?:\.[0-9_]+)?(?:[eE][+-]?[0-9_]+)?)|("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')|([A-Za-z_][A-Za-z_0-9]*)|(\*\*|\/\/|<<|>>|===|!==|==|!=|<=|>=|&&|\|\||[+*/%()[\]{}.,:;!?<>=-]|.))/;

interface Token {
  type: 'number' | 'string' | 'name' | 'punct';
  text: string;
  pos: number;
}

function tokenize(src: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < src.length) {
    const ws = /\s/.exec(src.slice(i));
    if (ws && ws.index === 0) {
      i += 1;
      continue;
    }
    const match = TOKEN.exec(src.slice(i));
    if (!match) throw new ExprParseError(`unexpected character ${JSON.stringify(src[i])} at ${i}`);
    const [full, number, str, name, punct] = match;
    if (number !== undefined) tokens.push({ type: 'number', text: number, pos: i });
    else if (str !== undefined) tokens.push({ type: 'string', text: str, pos: i });
    else if (name !== undefined) tokens.push({ type: 'name', text: name, pos: i });
    else tokens.push({ type: 'punct', text: punct!, pos: i });
    i += full.length;
  }
  return tokens;
}

function unquoteString(literal: string): string {
  const quote = literal[0];
  const body = literal.slice(1, -1);
  let out = '';
  for (let i = 0; i < body.length; i++) {
    if (body[i] !== '\\') {
      out += body[i];
      continue;
    }
    const next = body[++i];
    switch (next) {
      case 'n':
        out += '\n';
        break;
      case 't':
        out += '\t';
        break;
      case 'r':
        out += '\r';
        break;
      case '\\':
        out += '\\';
        break;
      case "'":
        out += "'";
        break;
      case '"':
        out += '"';
        break;
      default:
        out += next ?? '';
    }
  }
  return out;
}

/**
 * Precedence climbing table mirroring expr-lang: `?:` is the loosest operator,
 * `&&`/`||` and comparisons follow the original implementation parser, `^`/`**` is right
 * associative, and member/call/index bind tightest.
 */
const BINARY_PRECEDENCE: Record<string, number> = {
  '||': 1,
  or: 1,
  '&&': 2,
  and: 2,
  '==': 3,
  '!=': 3,
  '===': 3,
  '!==': 3,
  '<': 3,
  '<=': 3,
  '>': 3,
  '>=': 3,
  in: 3,
  like: 3,
  '|': 4,
  '+': 5,
  '-': 5,
  '*': 6,
  '/': 6,
  '%': 6,
  '^': 7,
  '**': 7,
};

class Parser {
  private pos = 0;

  constructor(private readonly tokens: Token[]) {}

  parseExpression(): Node {
    return this.parseTernary();
  }

  /** Parse the whole source, rejecting trailing tokens the way expr-lang does. */
  parseProgram(): Node {
    const node = this.parseExpression();
    const trailing = this.peek();
    if (trailing !== undefined) {
      throw new ExprParseError(`unexpected trailing token ${JSON.stringify(trailing.text)}`);
    }
    return node;
  }

  private peek(): Token | undefined {
    return this.tokens[this.pos];
  }

  private atPunct(text: string): boolean {
    const token = this.peek();
    return token?.type === 'punct' && token.text === text;
  }

  private atName(text: string): boolean {
    const token = this.peek();
    return token?.type === 'name' && token.text === text;
  }

  private eat(): Token {
    const token = this.tokens[this.pos++];
    if (!token) throw new ExprParseError('unexpected end of expression');
    return token;
  }

  private parseTernary(): Node {
    const cond = this.parseBinary(1);
    if (!this.atPunct('?')) return cond;
    this.eat();
    const exp1 = this.parseTernary();
    if (!this.atPunct(':')) throw new ExprParseError('expected : in ternary expression');
    this.eat();
    const exp2 = this.parseTernary();
    return { kind: 'conditional', cond, exp1, exp2 };
  }

  private parseBinary(minPrecedence: number): Node {
    let left = this.parseUnary();
    for (;;) {
      const operator = this.currentOperator();
      if (operator === null) return left;
      const precedence = BINARY_PRECEDENCE[operator];
      if (precedence < minPrecedence) return left;
      this.eat();
      const nextMin = precedence + (operator === '^' || operator === '**' ? 0 : 1);
      const right = this.parseBinary(nextMin);
      if (operator === 'not' && this.atName('in')) {
        this.eat();
        left = { kind: 'binary', op: 'not in', left, right };
        continue;
      }
      left = { kind: 'binary', op: operator, left, right };
    }
  }

  private currentOperator(): string | null {
    const token = this.peek();
    if (!token) return null;
    if (token.type === 'punct' && BINARY_PRECEDENCE[token.text] !== undefined) return token.text;
    if (token.type === 'name' && BINARY_PRECEDENCE[token.text] !== undefined) return token.text;
    if (token.type === 'name' && token.text === 'not') return 'not';
    return null;
  }

  private parseUnary(): Node {
    if (this.atPunct('-') || this.atPunct('+') || this.atPunct('!') || this.atName('not')) {
      const token = this.eat();
      const op = token.text === 'not' ? '!' : token.text;
      return { kind: 'unary', op, expr: this.parseUnary() };
    }
    return this.parsePostfix(this.parsePrimary());
  }

  private parsePostfix(subject: Node): Node {
    let node = subject;
    for (;;) {
      if (this.atPunct('.')) {
        this.eat();
        const optional = this.atPunct('?');
        if (optional) this.eat();
        node = { kind: 'member', subject: node, property: this.parseMemberProperty(), optional };
        continue;
      }
      if (this.atPunct('[')) {
        this.eat();
        const optional = this.atPunct('?');
        if (optional) this.eat();
        const index = this.parseTernary();
        if (!this.atPunct(']')) throw new ExprParseError('expected ]');
        this.eat();
        node = { kind: 'index', subject: node, index, optional };
        continue;
      }
      if (this.atPunct('(')) {
        this.eat();
        const args: Node[] = [];
        while (!this.atPunct(')')) {
          args.push(this.parseTernary());
          if (this.atPunct(',')) this.eat();
          else break;
        }
        if (!this.atPunct(')')) throw new ExprParseError('expected )');
        this.eat();
        node = { kind: 'call', callee: node, args };
        continue;
      }
      return node;
    }
  }

  private parseMemberProperty(): Node {
    const token = this.peek();
    if (token?.type === 'name') {
      this.eat();
      return { kind: 'string', value: token.text };
    }
    if (token?.type === 'number') {
      this.eat();
      return { kind: 'number', value: this.numberValue(token.text), isInt: true };
    }
    if (this.atPunct('"') || this.atPunct("'")) {
      const quote = this.eat();
      if (!this.atPunct(quote.text)) throw new ExprParseError('expected closing quote');
      this.eat();
      return { kind: 'string', value: quote.text };
    }
    throw new ExprParseError('expected a property name after .');
  }

  private parsePrimary(): Node {
    const token = this.eat();
    switch (token.type) {
      case 'number':
        return { kind: 'number', value: this.numberValue(token.text), isInt: this.isIntLiteral(token.text) };
      case 'string':
        return { kind: 'string', value: unquoteString(token.text) };
      case 'name':
        if (token.text === 'true') return { kind: 'bool', value: true };
        if (token.text === 'false') return { kind: 'bool', value: false };
        if (token.text === 'nil' || token.text === 'null') return { kind: 'nil' };
        return { kind: 'identifier', value: token.text };
      default:
        if (token.text === '(') {
          const inner = this.parseTernary();
          if (!this.atPunct(')')) throw new ExprParseError('expected )');
          this.eat();
          return inner;
        }
        if (token.text === '[') {
          const items: Node[] = [];
          while (!this.atPunct(']')) {
            items.push(this.parseTernary());
            if (this.atPunct(',')) this.eat();
            else break;
          }
          if (!this.atPunct(']')) throw new ExprParseError('expected ]');
          this.eat();
          return { kind: 'call', callee: { kind: 'identifier', value: '__array' }, args: items };
        }
        throw new ExprParseError(`unexpected token ${JSON.stringify(token.text)} at ${token.pos}`);
    }
  }

  private numberValue(text: string): number {
    return Number(text.replace(/_/g, ''));
  }

  private isIntLiteral(text: string): boolean {
    const clean = text.replace(/_/g, '');
    return !clean.includes('.') && !/[eE]/.test(clean);
  }
}

export function parse(source: string): Node {
  if (source.trim() === '') throw new ExprParseError('empty expression');
  return new Parser(tokenize(source)).parseProgram();
}

/** Depth-first walk over every node, including branches short-circuiting may skip. */
export function walk(node: Node, visit: (node: Node) => void): void {
  visit(node);
  switch (node.kind) {
    case 'unary':
      walk(node.expr, visit);
      return;
    case 'binary':
      walk(node.left, visit);
      walk(node.right, visit);
      return;
    case 'conditional':
      walk(node.cond, visit);
      walk(node.exp1, visit);
      walk(node.exp2, visit);
      return;
    case 'call':
      walk(node.callee, visit);
      for (const arg of node.args) walk(arg, visit);
      return;
    case 'member':
      walk(node.subject, visit);
      walk(node.property, visit);
      return;
    case 'index':
      walk(node.subject, visit);
      walk(node.index, visit);
      return;
    default:
      // number, string, bool, nil, identifier carry no children.
      return;
  }
}

/** Serialize a node back to the canonical form stored in a request-rule trace. */
export function nodeSource(node: Node): string {
  switch (node.kind) {
    case 'number':
      return formatNumberLiteral(node);
    case 'string':
      return JSON.stringify(node.value);
    case 'bool':
      return node.value ? 'true' : 'false';
    case 'nil':
      return 'nil';
    case 'identifier':
      return node.value;
    case 'unary':
      return `${node.op}${parenthesize(node.expr, node.op === '-' ? 8 : 8)}`;
    case 'binary':
      return `${parenthesize(node.left, precedenceOf(node.op))} ${node.op} ${parenthesize(
        node.right,
        precedenceOf(node.op),
      )}`;
    case 'conditional':
      return `${parenthesize(node.cond, 1)} ? ${parenthesize(node.exp1, 1)} : ${parenthesize(node.exp2, 1)}`;
    case 'call':
      return `${nodeSource(node.callee)}(${node.args.map(nodeSource).join(', ')})`;
    case 'member':
      return `${nodeSource(node.subject)}.${nodeSource(node.property)}`;
    case 'index':
      return `${nodeSource(node.subject)}[${nodeSource(node.index)}]`;
  }
}

function formatNumberLiteral(node: NumberNode): string {
  return node.isInt && Number.isInteger(node.value) ? String(node.value) : String(node.value);
}

function precedenceOf(op: string): number {
  return BINARY_PRECEDENCE[op] ?? 0;
}

function parenthesize(node: Node, ownPrecedence: number): string {
  const text = nodeSource(node);
  if (node.kind === 'binary' && precedenceOf(node.op) < ownPrecedence) return `(${text})`;
  if (node.kind === 'conditional') return `(${text})`;
  return text;
}
