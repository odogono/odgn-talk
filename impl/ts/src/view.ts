import type { PathStep } from './lexer';
// The constructs chapter 8 lowers, read from a checked semantic tree. Each
// production keeps its tokens' positions and resolved names; parentheses,
// trivia and the precedence ladder are gone. Conversion is post-order over an
// explicit stack, so deep source doesn't depend on the native call stack.
import { grammar } from './generated/syntax';
import {
  argumentPositions,
  hostCommands,
  toldLines,
  type Binding,
  type SemanticElement,
  type SemanticName,
  type SemanticNode,
  type SemanticToken,
} from './semantic';
import { shapeData, type ShapeData } from './shapes';

export type Pos = { col: number; line: number };
export type Leaf = SemanticName | SemanticToken;

/** A map literal's entry: a written key, or a spread at its `...` (ADR 0189). */
export type MapEntry =
  { key: string; value: Expr } | { key: null; pos: Pos; value: Expr };

export type Expr =
  | { k: 'number'; pos: Pos; text: string }
  | { k: 'quantity'; number: string; pos: Pos; unit: string }
  | { k: 'text'; pos: Pos; value: string }
  | { k: 'literal'; pos: Pos; value: 'true' | 'false' | 'nothing' }
  | { k: 'me'; pos: Pos }
  | { k: 'target'; pos: Pos }
  | { k: 'name'; name: SemanticName; pos: Pos }
  | { k: 'pin'; name: SemanticName; pos: Pos }
  | { fold: boolean; k: 'binary'; l: Expr; op: string; pos: Pos; r: Expr }
  | { fold: boolean; k: 'member'; l: Expr; neg: boolean; pos: Pos; r: Expr }
  | { k: 'is-kind'; kind: string; l: Expr; neg: boolean; pos: Pos }
  | { k: 'is-empty'; l: Expr; neg: boolean; pos: Pos }
  | { e: Expr; k: 'can-convert' | 'convert'; kind: string; pos: Pos }
  | { e: Expr; k: 'not' | 'negate'; pos: Pos }
  | { k: 'and' | 'or' | 'otherwise'; l: Expr; pos: Pos; r: Expr }
  | { cond: Expr; else: Expr; k: 'if-expr'; pos: Pos; then: Expr }
  | { base: Expr; k: 'key'; key: string; optional?: boolean; pos: Pos }
  | { base: Expr; k: 'computed'; key: Expr; optional?: boolean; pos: Pos }
  | {
      base: Expr;
      delimiter: Expr | null;
      k: 'property';
      name: string;
      pos: Pos;
    }
  | {
      base: Expr;
      delimiter: Expr | null;
      index: Expr | number;
      k: 'chunk';
      kind: string;
      pos: Pos;
    }
  | { base: Expr; index: Expr | number; k: 'element'; pos: Pos }
  | { base: Expr; k: 'element-count'; pos: Pos }
  | { items: { e: Expr; spread: boolean }[]; k: 'list'; pos: Pos }
  | { k: 'path'; pos: Pos; segments: PathSegment[] }
  | { base: Expr; k: 'path-get'; path: Expr; pos: Pos }
  | { entries: MapEntry[]; k: 'map'; pos: Pos }
  | { k: 'pattern'; pattern: TextPattern; pos: Pos }
  | { fields: BuildField[]; k: 'build'; pos: Pos }
  | { k: 'match-all'; pat: Expr; pos: Pos; src: Expr }
  | Replace
  | { args: Expr[]; k: 'call'; name: SemanticName; pos: Pos }
  | { args: Expr[]; callee: Expr; k: 'call-value'; pos: Pos }
  | Lambda
  | Whose
  | { k: 'whose-it'; pos: Pos };

/**
 * `every K of x whose c`, or `the o K of x whose c` (ADR 0074). `index` is
 * the ordinal's, -1 for `last`, or null for `every`; `at` is the chunk word.
 */
export type Whose = {
  at: Pos;
  cond: Expr;
  delimiter: Expr | null;
  index: number | null;
  k: 'whose';
  kind: string;
  pos: Pos;
  src: Expr;
};
type EveryHead = Pick<Whose, 'at' | 'delimiter' | 'kind' | 'src'>;

export type Replace = {
  first: boolean;
  k: 'replace';
  pat: Expr;
  pos: Pos;
  target: Expr;
  value: Expr;
};
export type Lambda = {
  body: Expr | Stmt[];
  end: Pos | null;
  k: 'lambda';
  params: Pattern[];
  pos: Pos;
  scope: number;
};

/** One segment of a Path Literal (ADR 0184): a key, a position, or a hole. */
export type PathSegment =
  PathStep | { e: Expr; k: 'hole' | 'splice'; pos: Pos };

export type TextPattern = { els: PatternElement[]; pos: Pos };
export type PatternElement =
  | { k: 'text'; value: string }
  | { e: PatternElement; k: 'count'; n: string }
  | { els: PatternElement[]; k: 'group' }
  | { e: Expr; k: 'splice' }
  | { e: PatternElement; k: 'capture'; name: SemanticName }
  | { k: 'words'; words: string }
  | {
      e: PatternElement;
      k: 'repeat';
      phrase: 'one or more of' | 'zero or more of' | 'optional';
    }
  | { k: 'typed'; kind: string }
  | { k: 'alternation'; options: PatternElement[] }
  | {
      as: string | null;
      e: PatternElement;
      fold: boolean;
      k: 'suffixed';
      lazily: boolean;
    };

export type Literal =
  | { k: 'number'; negative: boolean; text: string; unit: string | null }
  | { k: 'text'; value: string }
  | { k: 'word'; value: 'true' | 'false' | 'nothing' };
export type Pattern =
  | { k: 'bind'; name: SemanticName; pos: Pos }
  | { k: 'wildcard'; pos: Pos }
  | { k: 'as'; name: SemanticName; p: Pattern; pos: Pos }
  | { k: 'literal'; pos: Pos; value: Literal }
  | { k: 'pin'; name: SemanticName; pos: Pos }
  | {
      items: Pattern[];
      k: 'list';
      pos: Pos;
      rest: { name: SemanticName | null } | null;
    }
  | { entries: { key: string; value: Pattern }[]; k: 'map'; pos: Pos }
  | { k: 'text'; pattern: TextPattern; pos: Pos }
  | { k: 'path'; p: Pattern | null; path: Expr; pos: Pos }
  | { fields: BinaryField[]; k: 'binary'; pos: Pos };

export type Size =
  | { k: 'number'; text: string }
  | { k: 'pin'; name: SemanticName; pos: Pos }
  | { k: 'name'; name: SemanticName; pos: Pos }
  | { e: Expr; k: 'expr' };
export type FieldType =
  | { k: 'int'; order: string | null; type: string }
  | { asText: boolean; k: 'sized'; size: Size; unit: 'bits' | 'bytes' };
export type BinaryField =
  | { k: 'literal'; pos: Pos; value: Literal }
  | { asText: boolean; k: 'rest'; name: SemanticName | null; pos: Pos }
  | { k: 'field'; name: SemanticName | null; pos: Pos; type: FieldType };
export type BuildField = { pos: Pos; type: FieldType | null; value: Expr };

/** A Guard, and its first token, which its test is placed at. */
export type Guard = { e: Expr; pos: Pos };
export type Event = {
  message: string;
  pats: Pattern[];
  pos: Pos;
};
export type WaitBranch =
  | {
      body: Stmt[];
      event: Event;
      from: Expr | null;
      guard: Guard | null;
      k: 'when';
      pos: Pos;
    }
  | { body: Stmt[]; duration: Expr; k: 'after'; pos: Pos };
export type Counting = { pos: Pos; target: SemanticName };
export type Collecting = { pos: Pos; target: SemanticName; value: Expr };
export type RepeatHead =
  | { k: 'each'; pat: Pattern; src: Expr; step?: Expr }
  | { cond: Expr; k: 'while' | 'until' }
  | { k: 'forever' }
  | { count: Expr; k: 'times' };
export type Offer = {
  body: Stmt[];
  name: string;
  params: SemanticName[];
  pos: Pos;
};
export type Catch = {
  body: Stmt[];
  guard: Guard | null;
  pat: Pattern;
  pos: Pos;
  recovery: boolean;
};
export type Try = {
  body: Stmt[];
  catches: Catch[];
  finally: Stmt[] | null;
  k: 'try';
  offers: Offer[];
  pos: Pos;
};

export type JoinMode = 'all' | 'first' | 'each';

export type Stmt =
  | { args: Expr[]; k: 'choose-offer'; name: string; pos: Pos }
  | {
      k: 'put';
      pos: Pos;
      prep: 'into' | 'after' | 'before';
      spread: boolean;
      target: Expr;
      value: Expr;
    }
  | { k: 'let'; pat: Pattern; pos: Pos; value: Expr }
  | { k: 'set'; pos: Pos; target: Expr; value: Expr }
  | {
      k: 'arithmetic';
      op: 'add' | 'subtract' | 'multiply' | 'divide';
      pos: Pos;
      target: Expr;
      value: Expr;
    }
  | { k: 'delete'; pos: Pos; target: Expr }
  | {
      args: Expr[];
      into?: SemanticName;
      k: 'send';
      /** The message name, or for `send (e)` the expression that computes it. */
      message: string | Expr;
      pos: Pos;
      /** Which `with` items are spreads, when any is (ADR 0064). */
      spread?: boolean[];
      target: Expr;
      wait: boolean;
    }
  | {
      args: Expr[];
      grant: string;
      /** A Result Target (ADR 0114). */
      into?: SemanticName;
      k: 'ask' | 'tell';
      /** A labelled call's Argument Labels, checked at load only (ADR 0115). */
      labels?: string[];
      operation: string;
      pos: Pos;
      wait: boolean;
    }
  /** A `tell` block's lines, each the call the checker chose (ADR 0063). */
  | { k: 'tell-block'; lines: Stmt[]; pos: Pos }
  | { duration: Expr; k: 'wait'; pos: Pos }
  | {
      event: Event;
      from: Expr | null;
      guard: Guard | null;
      k: 'wait-for';
      pos: Pos;
      timeout: Expr | null;
    }
  | { branches: WaitBranch[]; k: 'wait-block'; pos: Pos }
  | {
      body: Stmt[];
      end: Pos;
      k: 'join';
      mode: JoinMode;
      pos: Pos;
    }
  /** A Timeout Block (ADR 0073). */
  | { body: Stmt[]; duration: Expr; k: 'timeout-block'; pos: Pos }
  | { k: 'return' | 'veto'; pos: Pos; value: Expr | null }
  | { k: 'pass'; message: string; pos: Pos }
  | { k: 'exit' | 'next'; pos: Pos }
  | { k: 'throw'; pos: Pos; value: Expr }
  | (Omit<Replace, 'k'> & { k: 'replace-statement' })
  | {
      call: Expr & ({ k: 'call' } | { k: 'call-value' });
      into?: SemanticName;
      k: 'call';
      pos: Pos;
      wait: boolean;
    }
  | {
      args: Expr[];
      into?: SemanticName;
      k: 'command';
      name: SemanticName;
      pos: Pos;
      wait: boolean;
    }
  | {
      arms: { body: Stmt[]; cond: Expr }[];
      else: Stmt[] | null;
      k: 'if';
      pos: Pos;
    }
  | {
      body: Stmt[];
      collect: Collecting | null;
      count: Counting | null;
      head: RepeatHead;
      k: 'repeat';
      pos: Pos;
    }
  | {
      branches: {
        body: Stmt[];
        guard: Guard | null;
        pat: Pattern;
        pos: Pos;
        search: boolean;
      }[];
      else: Stmt[] | null;
      fold: boolean;
      k: 'match';
      pos: Pos;
      subject: Expr;
    }
  | Try;

export type Parameter = {
  default: Expr | null;
  name: SemanticName;
  pos: Pos;
  shape: ShapeQualifier | null;
};
export type ShapeQualifier = { kind: string; pos: Pos };
export type Handler = {
  body: Stmt[];
  deciding: boolean;
  during: SemanticName | null;
  end: Pos;
  /** A Fallback Handler clause, named `any message` (ADR 0064). */
  fallback: boolean;
  finally: Stmt[] | null;
  finallyPos: Pos | null;
  guard: Guard | null;
  k: 'handler';
  name: string;
  params: Pattern[];
  policy?: 'queued' | 'dropping' | 'replacing';
  pos: Pos;
  private?: boolean;
  scope: number;
  /** Each parameter's Clause Shape, `p is a S`, or null (ADR 0171). */
  shapes: (ShapeQualifier | null)[];
};
export type Function = {
  /** The function's own binding, which calls and bare names resolve to. */
  binding: Binding;
  body: Stmt[];
  end: Pos;
  k: 'function';
  name: string;
  params: Parameter[];
  pos: Pos;
  private?: boolean;
  scope: number;
};
export type Decl =
  | {
      imports: { local: SemanticName; name: string }[];
      k: 'use';
      library: string;
    }
  | {
      k: 'constant';
      name: SemanticName;
      pos: Pos;
      private?: boolean;
      /** Declared with `shape`: `value` builds its Shape data (ADR 0168). */
      shape?: boolean;
      value: Expr;
    }
  | { init: Expr | null; k: 'variable'; name: SemanticName; pos: Pos }
  | Handler
  | Function;

const singular = new Map<string, string>(
  grammar.chunk.flatMap(c => [
    [c.singular, c.singular],
    [c.plural, c.singular],
  ]),
);
const properties = new Set<string>(grammar.properties);
const integerTypes = new Set<string>(grammar.binary_patterns.integer_types);
const ordinals = new Map(
  grammar.ordinals.map((o, i) => [o, o === 'last' ? -1 : i + 1]),
);
const comparisons: Record<string, string> = {
  '=': 'equal',
  '<>': 'not-equal',
  '<': 'less',
  '>': 'greater',
  '<=': 'less-or-equal',
  '>=': 'greater-or-equal',
};
// The English comparison words (ADR 0075), as the instructions they spell.
const orderingWords: Record<string, string> = {
  greater: 'greater',
  less: 'less',
  least: 'greater-or-equal',
  most: 'less-or-equal',
};
const negatedWords: Record<string, string> = {
  contain: 'contains',
  begin: 'begins-with',
  end: 'ends-with',
  match: 'matches',
};
const arithmetic: Record<string, string> = {
  '+': 'add',
  '-': 'subtract',
  '*': 'multiply',
  '/': 'divide',
  div: 'div',
  mod: 'mod',
  '^': 'power',
  '&': 'concat',
  '..': 'range',
};

/** A view construction that doesn't match the grammar: a Core bug, not a diagnostic. */
const shape = (node: SemanticNode): never => {
  throw new Error(
    `unexpected ${node.rule} shape at ${node.span.line}:${node.span.col}`,
  );
};
export const pos = (element: SemanticElement): Pos => ({
  line: element.span.line,
  col: element.span.col,
});
const isToken = (
  element: SemanticElement | undefined,
  text?: string,
): element is SemanticToken =>
  element?.kind === 'token' && (text === undefined || element.text === text);
// A call's Argument Labels, from its argument list, when it writes any.
const labelsOf = (list: SemanticElement | undefined): { labels?: string[] } => {
  const labels =
    list?.kind === 'node'
      ? list.children.flatMap(child =>
          child.kind === 'node' && child.rule === 'Label'
            ? [(child.children[0] as SemanticToken).text]
            : [],
        )
      : [];
  return labels.length ? { labels } : {};
};
// An Operation call's arguments at their declared positions, with Nothing
// for each Optional one its labels leave out (ADR 0160).
const positioned = (node: SemanticNode, args: Expr[], at: Pos): Expr[] => {
  const positions = argumentPositions.get(node);
  if (!positions) {
    return args;
  }
  const out: Expr[] = [];
  positions.forEach((position, i) => {
    while (out.length < position) {
      out.push({ k: 'literal', pos: at, value: 'nothing' });
    }
    out.push(args[i]!);
  });
  return out;
};
const words = (node: SemanticNode) =>
  node.children
    .map(child => (child.kind === 'node' ? '' : child.text))
    .join(' ');

/**
 * Convert a checked Source tree into its declarations. A selection inspects
 * each declaration's construct inside its optional Declaration/private wrapper,
 * so callers needing only imports or Decision bodies avoid converting the rest.
 */
export const viewSource = (
  root: SemanticNode,
  select?: (declaration: SemanticNode) => boolean,
): Decl[] => {
  if (select) {
    root = {
      ...root,
      children: root.children.filter(child => {
        if (child.kind !== 'node') {
          return false;
        }
        const first =
          child.children[isToken(child.children[0], 'private') ? 1 : 0];
        return select(
          child.rule === 'Declaration' && first?.kind === 'node'
            ? first
            : child,
        );
      }),
    };
  }
  const built = new Map<SemanticNode, unknown>();
  const work: [SemanticNode, boolean][] = [[root, false]];
  while (work.length) {
    const [node, ready] = work.pop()!;
    if (ready) {
      built.set(node, convert(node, built));
      continue;
    }
    work.push([node, true]);
    for (const child of node.children) {
      if (child.kind === 'node') {
        work.push([child, false]);
      }
    }
  }
  return built.get(root) as Decl[];
};

// One production, from its children's already-converted results.
const convert = (node: SemanticNode, built: Map<SemanticNode, unknown>) => {
  const { children } = node;
  const of = <T>(element: SemanticElement | undefined): T => {
    if (element?.kind !== 'node') {
      return shape(node);
    }
    return built.get(element) as T;
  };
  const nodeAt = (from: number, rule?: SemanticNode['rule']) => {
    for (let i = from; i < children.length; i++) {
      const child = children[i]!;
      if (child.kind === 'node' && (!rule || child.rule === rule)) {
        return i;
      }
    }
    return -1;
  };
  const first = children[0];
  const at = pos(node);
  switch (node.rule) {
    case 'Source':
      return children.flatMap(child =>
        child.kind === 'node' ? [of<Decl>(child)] : [],
      );
    case 'Declaration':
      return declaration(node, of);
    // A Shape declaration's value comes from its load check (ADR 0168).
    case 'ShapeExpr':
    case 'ShapeTerm':
    case 'ShapeMap':
    case 'ShapeField':
      return null;
    case 'UseItem': {
      const names = children
        .filter(child => child.kind === 'node')
        .map(child => of<SemanticName>(child));
      return {
        name: names[0]!.text,
        local: names[1] ?? names[0]!,
      };
    }
    case 'Use': {
      const from = children.findIndex(child => isToken(child, 'from'));
      const imports = children
        .slice(0, from)
        .filter(child => child.kind === 'node' && child.rule === 'UseItem')
        .map(child => of<{ local: SemanticName; name: string }>(child));
      const after = children
        .slice(from + 1)
        .filter(child => child.kind === 'node')
        .map(child => of<SemanticName>(child));
      return {
        k: 'use',
        library: after[0]!.text,
        imports,
      } satisfies Decl;
    }
    case 'Handler':
      return handler(node, of);
    case 'Function':
      return fn(node, of);
    case 'Parameter': {
      const expr = children.find(
        child => child.kind === 'node' && child.rule === 'Expression',
      );
      const isIndex = children.findIndex(child => isToken(child, 'is'));
      const kindNode = children.find(
        child => child.kind === 'node' && child.rule === 'Kind',
      );
      return {
        name: of<SemanticName>(first),
        shape:
          isIndex >= 0 && kindNode
            ? { kind: of<string>(kindNode), pos: pos(children[isIndex]!) }
            : null,
        default: expr ? of<Expr>(expr) : null,
        pos: at,
      } satisfies Parameter;
    }
    case 'Label':
      return (first as Leaf).text;
    // `into x`: the Name after `into` (ADR 0112).
    case 'ResultTarget':
      return of(children[1]);
    case 'Name':
    case 'MessageName':
      return first?.kind === 'node'
        ? of<SemanticName>(first)
        : (first as SemanticName);
    case 'Block':
      return children.map(child => of<Stmt>(child));
    case 'Body':
      return first?.kind === 'node' && first.rule === 'Block'
        ? of<Stmt[]>(first)
        : [of<Stmt>(first)];
    case 'Statement':
    case 'Container':
    case 'Expression':
      return of(first);
    case 'SimpleStatement':
      return simpleStatement(node, of);
    case 'ExpressionList':
      return children.flatMap(child =>
        child.kind === 'node' && child.rule === 'Expression'
          ? [of<Expr>(child)]
          : [],
      );
    case 'AndWait':
    case 'IgnoringCase':
    case 'AsText':
      return true;
    case 'Send': {
      const withAt = children.findIndex(child => isToken(child, 'with'));
      const toAt = children.findIndex(child => isToken(child, 'to'));
      const targetFirst = toAt === 1;
      const nameAt = targetFirst ? 4 : 1;
      const listAt = nodeAt(nameAt + 1, 'ExpressionList');
      // `send (e) …`: the bracketed expression computes the name (ADR 0057).
      const computed = isToken(children[1], '(');
      // A `...` leaf before a `with` item spreads it (ADR 0064).
      const list = withAt >= 0 ? children[withAt + 1] : undefined;
      const spread =
        !targetFirst && list?.kind === 'node'
          ? list.children.flatMap((child, i) =>
              child.kind === 'node'
                ? [isToken(list.children[i - 1], '...')]
                : [],
            )
          : [];
      return {
        ...(spread.includes(true) ? { spread } : {}),
        k: 'send',
        pos: at,
        message: computed
          ? of<Expr>(children[2])
          : of<SemanticName>(children[nameAt]).text,
        args: targetFirst
          ? listAt >= 0
            ? of<Expr[]>(children[listAt])
            : []
          : withAt >= 0
            ? of<Expr[]>(children[withAt + 1])
            : [],
        target: of<Expr>(children[toAt + 1]),
        ...resultInto(children, of),
        wait: nodeAt(0, 'AndWait') >= 0,
      } satisfies Stmt;
    }
    case 'AskTell': {
      const target = of<Expr>(children[1]);
      if (target.k !== 'name') {
        return shape(node);
      }
      const list = nodeAt(4, 'ExpressionList');
      const into = nodeAt(4, 'ResultTarget');
      return {
        k: isToken(first, 'ask') ? 'ask' : 'tell',
        pos: at,
        grant: target.name.text,
        operation: (children[3] as Leaf).text,
        args: positioned(node, list >= 0 ? of<Expr[]>(children[list]) : [], at),
        ...labelsOf(children[list]),
        ...(into >= 0 && { into: of<SemanticName>(children[into]) }),
        wait: nodeAt(4, 'AndWait') >= 0,
      } satisfies Stmt;
    }
    // A `tell` block reads its lines itself, since each needs its receiver.
    case 'OperationLine':
      return null;
    case 'TellBlock': {
      const target = of<Expr>(children[1]);
      if (target.k !== 'name') {
        return shape(node);
      }
      return {
        k: 'tell-block',
        pos: at,
        lines: children.flatMap(child => {
          if (child.kind !== 'node' || child.rule !== 'OperationLine') {
            return [];
          }
          const list = child.children.findIndex(
            c => c.kind === 'node' && c.rule === 'ExpressionList',
          );
          return [
            {
              k: toldLines.has(child) ? 'tell' : 'ask',
              pos: pos(child),
              grant: target.name.text,
              operation: (child.children[0] as Leaf).text,
              args: positioned(
                child,
                list >= 0 ? of<Expr[]>(child.children[list]) : [],
                pos(child),
              ),
              ...labelsOf(child.children[list]),
              ...resultInto(child.children, of),
              wait: child.children.some(
                c => c.kind === 'node' && c.rule === 'AndWait',
              ),
            } satisfies Stmt,
          ];
        }),
      } satisfies Stmt;
    }
    case 'Wait':
      return wait(node, of);
    case 'Event': {
      return {
        message: of<SemanticName>(first).text,
        pos: at,
        pats: children
          .slice(1)
          .flatMap(child =>
            child.kind === 'node' && child.rule === 'Pattern'
              ? [of<Pattern>(child)]
              : [],
          ),
      } satisfies Event;
    }
    case 'If':
      return ifStatement(node, of);
    case 'Repeat':
      return repeat(node, of);
    case 'Counting':
      return {
        pos: at,
        target: of<SemanticName>(children[1]),
      } satisfies Counting;
    case 'Collecting':
      return {
        pos: at,
        value: of<Expr>(children[1]),
        target: of<SemanticName>(children[3]),
      } satisfies Collecting;
    case 'Match':
      return match(node, of);
    case 'OfferParameter':
      return of<SemanticName>(first);
    case 'RecoveryMarker':
      return true;
    case 'OfferClause':
      return {
        name: of<SemanticName>(children[1]).text,
        params: children
          .filter(c => c.kind === 'node' && c.rule === 'OfferParameter')
          .map(c => of<SemanticName>(c)),
        body: blockAt(
          node,
          children.findIndex(c => c.kind === 'node' && c.rule === 'Block'),
          of,
        ),
        pos: at,
      } satisfies Offer;
    case 'ChooseOffer': {
      const list = nodeAt(0, 'ExpressionList');
      return {
        k: 'choose-offer',
        name: of<SemanticName>(children[2]).text,
        args: list >= 0 ? of<Expr[]>(children[list]) : [],
        pos: at,
      } satisfies Stmt;
    }
    case 'Try':
      return tryStatement(node, of);
    case 'TimeoutBlock':
      return {
        k: 'timeout-block',
        pos: at,
        duration: of<Expr>(children[3]),
        body: blockAt(
          node,
          children.findIndex(c => c.kind === 'node' && c.rule === 'Block'),
          of,
        ),
      } satisfies Stmt;
    case 'Replace': {
      const operands = children.filter(child => child.kind === 'node');
      return {
        k: 'replace',
        pos: at,
        first: isToken(children[1], 'first'),
        pat: of<Expr>(operands[0]),
        target: of<Expr>(operands[1]),
        value: of<Expr>(operands[2]),
      } satisfies Replace;
    }
    case 'Lambda': {
      const colon = children.findIndex(child => isToken(child, ':'));
      const block = nodeAt(1, 'Block');
      const end = children.findIndex(child => isToken(child, 'end'));
      const params = children
        .slice(1, colon >= 0 ? colon : block >= 0 ? block : end)
        .flatMap(child => (child.kind === 'node' ? [of<Pattern>(child)] : []));
      return {
        k: 'lambda',
        pos: at,
        scope: node.scope,
        params,
        body:
          colon >= 0
            ? of<Expr>(children[colon + 1])
            : block >= 0
              ? of<Stmt[]>(children[block])
              : [],
        end: colon >= 0 ? null : pos(children[end]!),
      } satisfies Lambda;
    }
    case 'IfExpression': {
      const exprs = children.filter(
        (child): child is SemanticNode =>
          child.kind === 'node' && child.rule === 'Expression',
      );
      return {
        k: 'if-expr',
        pos: at,
        cond: of<Expr>(exprs[0]),
        then: of<Expr>(exprs[1]),
        else: of<Expr>(exprs[2]),
      };
    }
    case 'Whose': {
      const cond = of<Expr>(children[2]);
      const whose = pos(children[1]!);
      if (first?.kind !== 'node' || first.rule !== 'EveryHead') {
        const head = of<Expr>(first);
        if (head.k === 'element' && typeof head.index === 'number') {
          return {
            k: 'whose',
            pos: whose,
            at: head.pos,
            kind: 'element',
            index: head.index,
            src: head.base,
            delimiter: null,
            cond,
          } satisfies Whose;
        }
        if (head.k !== 'chunk' || typeof head.index !== 'number') {
          return shape(node);
        }
        return {
          k: 'whose',
          pos: whose,
          at: head.pos,
          kind: head.kind,
          index: head.index,
          src: head.base,
          delimiter: head.delimiter,
          cond,
        } satisfies Whose;
      }
      return {
        k: 'whose',
        pos: whose,
        index: null,
        ...of<EveryHead>(first),
        cond,
      } satisfies Whose;
    }
    case 'EveryHead': {
      const ofAt = children.findIndex(child => isToken(child, 'of'));
      const kind = children
        .slice(1, ofAt)
        .map(child => (child as Leaf).text)
        .join(' ');
      return {
        at: pos(children[1]!),
        kind: kind === 'element' ? kind : (singular.get(kind) ?? shape(node)),
        src: of<Expr>(children[ofAt + 1]),
        delimiter: children[ofAt + 4] ? of<Expr>(children[ofAt + 4]) : null,
      } satisfies EveryHead;
    }
    case 'WhoseKey': {
      // A key or property of the chunk being tested.
      const key = (first as Leaf).text;
      const base: Expr = { k: 'whose-it', pos: at };
      return properties.has(key)
        ? { k: 'property', pos: at, name: key, base, delimiter: null }
        : { k: 'key', pos: at, key, base };
    }
    case 'Default':
    case 'Or':
    case 'And':
    case 'Concat':
    case 'Range':
    case 'Additive':
    case 'Multiplicative':
    case 'Power': {
      // Power is right-associative; its right operand is a Unary (which may wrap Power).
      let left = of<Expr>(first);
      for (let i = 1; i + 1 < children.length; i += 2) {
        const op = children[i] as SemanticToken;
        const right = of<Expr>(children[i + 1]);
        left =
          op.text === 'and' || op.text === 'or' || op.text === 'otherwise'
            ? { k: op.text, pos: pos(op), l: left, r: right }
            : {
                k: 'binary',
                pos: pos(op),
                op: arithmetic[op.text]!,
                l: left,
                r: right,
                fold: false,
              };
      }
      return left;
    }
    case 'Not':
    case 'Unary':
      return isToken(first)
        ? {
            k: first.text === 'not' ? 'not' : 'negate',
            pos: pos(first),
            e: of<Expr>(children[1]),
          }
        : of(first);
    case 'Comparison':
      return comparison(node, of);
    case 'Conversion': {
      let e = of<Expr>(first);
      for (let i = 1; i + 1 < children.length; i += 2) {
        const kind = children[i + 1]!;
        e = {
          k: 'convert',
          pos: pos(children[i]!),
          e,
          kind: kind.kind === 'node' ? words(kind) : kind.text,
        };
      }
      return e;
    }
    case 'PathAccess': {
      let e = of<Expr>(first);
      for (let i = 1; i + 1 < children.length; i += 2) {
        e = {
          k: 'path-get',
          pos: pos(children[i]!),
          base: e,
          path: of<Expr>(children[i + 1]),
        };
      }
      return e;
    }
    case 'PathLiteral': {
      const segments: PathSegment[] = [];
      for (let i = 0; i < children.length; i++) {
        const child = children[i]!;
        if (child.kind !== 'token') {
          continue;
        }
        if (child.type === 'str') {
          segments.push({ k: 'key', v: child.text });
        } else if (child.type === 'path' && child.text) {
          segments.push({ k: 'index', v: child.text });
        } else if (child.text === '${' || child.text === '${...') {
          segments.push({
            k: child.text === '${' ? 'hole' : 'splice',
            pos: pos(child),
            e: of<Expr>(children[i + 1]),
          });
        }
      }
      return { k: 'path', pos: at, segments } satisfies Expr;
    }
    case 'PathPattern':
      return {
        k: 'path',
        pos: at,
        path: of<Expr>(first),
        p: children.length > 2 ? of<Pattern>(children[2]) : null,
      } satisfies Pattern;
    case 'Kind':
    case 'Key':
      return words(node);
    case 'ChunkLevel': {
      const e = of<Expr>(first);
      if (children.length === 1) {
        return e;
      }
      if (e.k !== 'chunk' && e.k !== 'property') {
        return shape(node);
      }
      return { ...e, delimiter: of<Expr>(children[3]) };
    }
    case 'Postfix': {
      let e = of<Expr>(first);
      for (let i = 1; i < children.length;) {
        const step = children[i]!;
        if (step.kind === 'node' && step.rule === 'CallArgs') {
          e = {
            k: 'call-value',
            pos: pos(step),
            callee: e,
            args: of<Expr[]>(step),
          };
          i += 1;
          continue;
        }
        const key = of<string>(children[i + 1]);
        e = properties.has(key)
          ? {
              k: 'property',
              pos: pos(step),
              name: key,
              base: e,
              delimiter: null,
            }
          : { k: 'key', pos: pos(step), key, base: e };
        i += 2;
      }
      return e;
    }
    case 'CallArgs': {
      const list = nodeAt(1, 'ExpressionList');
      return list >= 0 ? of<Expr[]>(children[list]) : [];
    }
    case 'Call': {
      const list = nodeAt(1, 'ExpressionList');
      return {
        k: 'call',
        pos: at,
        name: first as SemanticName,
        args: list >= 0 ? of<Expr[]>(children[list]) : [],
      } satisfies Expr;
    }
    case 'Interpolated': {
      let result: Expr = { k: 'text', value: (first as Leaf).text, pos: at };
      for (let i = 1; i < children.length; i += 3) {
        const holePos = pos(children[i]!);
        result = {
          k: 'binary',
          op: 'concat',
          l: result,
          r: of<Expr>(children[i + 1]),
          pos: holePos,
          fold: false,
        };
        const value = (children[i + 2] as Leaf).text;
        if (value) {
          result = {
            k: 'binary',
            op: 'concat',
            l: result,
            r: { k: 'text', value, pos: holePos },
            pos: holePos,
            fold: false,
          };
        }
      }
      return result;
    }
    case 'Primary':
      return primary(node, of);
    case 'Chunk': {
      const index = nodeAt(0);
      const kind = children
        .slice(0, index)
        .map(child => (child as Leaf).text)
        .join(' ');
      if (kind === 'element' || kind === 'elements') {
        return {
          k: 'element',
          pos: at,
          index: of<Expr>(children[index]),
          base: of<Expr>(children.at(-1)),
        } satisfies Expr;
      }
      return {
        k: 'chunk',
        pos: at,
        kind: singular.get(kind) ?? shape(node),
        index: of<Expr>(children[index]),
        base: of<Expr>(children.at(-1)),
        delimiter: null,
      } satisfies Expr;
    }
    case 'The':
      return the(node, of);
    case 'List': {
      const items: { e: Expr; spread: boolean }[] = [];
      for (let i = 1; i < children.length; i++) {
        const child = children[i]!;
        if (child.kind === 'node') {
          items.push({
            e: of<Expr>(child),
            spread: isToken(children[i - 1], '...'),
          });
        }
      }
      return { k: 'list', pos: at, items } satisfies Expr;
    }
    case 'MapKey':
      return (first as Leaf).text;
    case 'Map': {
      // A keyed entry, a shorthand Name or a `...` spread (ADR 0189).
      const entries: MapEntry[] = [];
      for (let i = 1; i < children.length; i++) {
        const child = children[i]!;
        if (isToken(child, '...')) {
          entries.push({
            key: null,
            pos: pos(child),
            value: of<Expr>(children[++i]),
          });
        } else if (child.kind === 'node' && child.rule === 'MapKey') {
          entries.push({
            key: of<string>(child),
            value: of<Expr>(children[++i]),
          });
        } else if (child.kind === 'node' && child.rule === 'Name') {
          const name = of<SemanticName>(child);
          entries.push({
            key: name.text,
            value: { k: 'name', pos: pos(child), name },
          });
        }
      }
      return { k: 'map', pos: at, entries } satisfies Expr;
    }
    case 'Pattern': {
      const p = of<Pattern>(first);
      return children.length > 1
        ? ({
            k: 'as',
            pos: at,
            p,
            name: of<SemanticName>(children[2]),
          } satisfies Pattern)
        : p;
    }
    case 'PatternPrimary':
      return patternPrimary(node, of);
    case 'TextPattern':
    case 'PatternGroup':
      return {
        pos: at,
        els: children.flatMap(child =>
          child.kind === 'node' ? [of<PatternElement>(child)] : [],
        ),
      } satisfies TextPattern;
    case 'Alternation': {
      const options = children.flatMap(child =>
        child.kind === 'node' ? [of<PatternElement>(child)] : [],
      );
      return options.length === 1
        ? options[0]
        : ({ k: 'alternation', options } satisfies PatternElement);
    }
    case 'Element': {
      const e = of<PatternElement>(first);
      if (children.length === 1) {
        return e;
      }
      let as: string | null = null;
      let fold = false;
      let lazily = false;
      for (let i = 1; i < children.length; i++) {
        const child = children[i]!;
        if (child.kind === 'node') {
          if (child.rule === 'IgnoringCase') {
            fold = true;
          } else {
            as = of<string>(child);
          }
        } else if (child.text === 'lazily') {
          lazily = true;
        }
      }
      return { k: 'suffixed', e, as, fold, lazily } satisfies PatternElement;
    }
    case 'Atom':
      return atom(node, of);
    case 'BinaryPattern':
      return {
        k: 'binary',
        pos: at,
        fields: children.flatMap(child =>
          child.kind === 'node' ? [of<BinaryField>(child)] : [],
        ),
      } satisfies Pattern;
    case 'Field':
      return field(node, of);
    case 'FieldType':
      return fieldType(node, of);
    case 'BinaryBuild': {
      const fields: BuildField[] = [];
      for (let i = 1; i < children.length; i++) {
        const child = children[i]!;
        if (child.kind !== 'node' || child.rule === 'FieldType') {
          continue;
        }
        const typed = isToken(children[i + 1], 'as');
        fields.push({
          pos: pos(child),
          value: of<Expr>(child),
          type: typed ? of<FieldType>(children[i + 2]) : null,
        });
      }
      return { k: 'build', pos: at, fields } satisfies Expr;
    }
  }
  return shape(node);
};

type Of = <T>(element: SemanticElement | undefined) => T;

const guardAt = (element: SemanticElement | undefined, of: Of): Guard => ({
  e: of<Expr>(element),
  pos: pos(element!),
});

const declaration = (node: SemanticNode, of: Of): Decl => {
  const [first, , third, fourth, fifth] = node.children;
  if (first?.kind === 'node') {
    return of<Decl>(first);
  }
  if (isToken(first, 'private')) {
    return { ...of<Decl>(node.children[1]), private: true } as Decl;
  }
  if (isToken(first, 'constant')) {
    return {
      k: 'constant',
      pos: pos(node),
      name: of<SemanticName>(node.children[1]),
      value: of<Expr>(fourth),
    };
  }
  if (isToken(first, 'shape')) {
    const at = pos(node);
    const data = shapeData.get(node);
    return {
      k: 'constant',
      pos: at,
      name: of<SemanticName>(node.children[1]),
      shape: true,
      value: data
        ? shapeExpr(data, at)
        : { k: 'literal', pos: at, value: 'nothing' },
    };
  }
  return {
    k: 'variable',
    pos: pos(node),
    name: of<SemanticName>(third),
    init: fifth ? of<Expr>(fifth) : null,
  };
};

// Shape data as the literal that builds it, in chapter 9's canonical order:
// a field's `key`, `shape`, then `optional`, and a map's `open` last.
const shapeExpr = (data: ShapeData, at: Pos): Expr => {
  const text = (value: string): Expr => ({ k: 'text', pos: at, value });
  const map = (entries: [string, Expr][]): Expr => ({
    k: 'map',
    pos: at,
    entries: entries.map(([key, value]) => ({ key, value })),
  });
  const list = (items: Expr[]): Expr => ({
    k: 'list',
    pos: at,
    items: items.map(e => ({ e, spread: false })),
  });
  const yes: Expr = { k: 'literal', pos: at, value: 'true' };
  if (typeof data === 'string') {
    return text(data);
  }
  if ('ref' in data) {
    const binding = data.ref;
    return {
      k: 'name',
      pos: at,
      name: {
        kind: 'name',
        role: 'value',
        text: binding.name,
        binding,
        span: { line: at.line, col: at.col, start: 0, end: 0 },
      },
    };
  }
  if ('literal' in data) {
    const lit = data.literal;
    const inner: Expr =
      lit.k === 'text'
        ? text(lit.value)
        : lit.k === 'bool'
          ? { k: 'literal', pos: at, value: lit.value }
          : lit.k === 'quantity'
            ? lit.neg
              ? {
                  k: 'negate',
                  pos: at,
                  e: {
                    k: 'quantity',
                    pos: at,
                    number: lit.text,
                    unit: lit.unit,
                  },
                }
              : {
                  k: 'quantity',
                  pos: at,
                  number: lit.text,
                  unit: lit.unit,
                }
            : lit.neg
              ? {
                  k: 'negate',
                  pos: at,
                  e: { k: 'number', pos: at, text: lit.text },
                }
              : { k: 'number', pos: at, text: lit.text };
    return map([['literal', inner]]);
  }
  if ('quantity' in data) {
    return map([['quantity', text(data.quantity)]]);
  }
  if ('unitKind' in data) {
    return map([['unitKind', text(data.unitKind)]]);
  }
  if ('object' in data) {
    return map([['object', text(data.object)]]);
  }
  if ('list' in data) {
    return map([['list', shapeExpr(data.list, at)]]);
  }
  if ('optional' in data) {
    return map([['optional', shapeExpr(data.optional, at)]]);
  }
  if ('oneOf' in data) {
    return map([['oneOf', list(data.oneOf.map(s => shapeExpr(s, at)))]]);
  }
  return map([
    [
      'map',
      list(
        data.map.map(field =>
          map([
            ['key', text(field.key)],
            ['shape', shapeExpr(field.shape, at)],
            ...(field.optional ? [['optional', yes] as [string, Expr]] : []),
          ]),
        ),
      ),
    ],
    ...(data.open ? [['open', yes] as [string, Expr]] : []),
  ]);
};

// The statements after a block's opening keyword, which an empty block omits.
const blockAt = (node: SemanticNode, i: number, of: Of): Stmt[] => {
  const child = node.children[i];
  return child?.kind === 'node' &&
    (child.rule === 'Block' || child.rule === 'Body')
    ? of<Stmt[]>(child)
    : [];
};

const handler = (node: SemanticNode, of: Of): Handler => {
  const { children } = node;
  // `on any message m`: the Fallback Handler (ADR 0064).
  const fallback = isToken(children[1], 'any');
  const params: Pattern[] = [];
  const shapes: (ShapeQualifier | null)[] = [];
  let guard: Guard | null = null;
  let during: SemanticName | null = null;
  let body: Stmt[] = [];
  let fin: Stmt[] | null = null;
  let finallyPos: Pos | null = null;
  let end = pos(node);
  for (let i = 2; i < children.length; i++) {
    const child = children[i]!;
    if (child.kind === 'node') {
      if (child.rule === 'Pattern') {
        params.push(of<Pattern>(child));
        shapes.push(null);
      } else if (child.rule === 'Kind') {
        // The Clause Shape of the parameter before it; `is` is two or three
        // leaves back, after any `not` (ADR 0171).
        const is = isToken(children[i - 2], 'is') ? i - 2 : i - 3;
        shapes[shapes.length - 1] = {
          kind: of<string>(child),
          pos: pos(children[is]!),
        };
      } else if (child.rule === 'Block') {
        body = of<Stmt[]>(child);
      }
    } else if (child.text === 'during') {
      during = children[++i] as SemanticName;
    } else if (child.text === 'where') {
      guard = guardAt(children[++i], of);
    } else if (child.text === 'finally' && child.kind === 'token') {
      finallyPos = pos(child);
      fin = blockAt(node, i + 1, of);
      if (fin.length) {
        i++;
      }
    } else if (child.text === 'end' && child.kind === 'token') {
      end = pos(child);
      break;
    }
  }
  return {
    k: 'handler',
    during,
    deciding: children.some(c => c.kind === 'token' && c.text === 'deciding'),
    policy: children
      .filter(c => c.kind === 'token')
      .map(c => c.text)
      .find(t =>
        ['queued', 'dropping', 'replacing'].includes(t),
      ) as Handler['policy'],
    pos: pos(node),
    name: fallback ? 'any message' : of<SemanticName>(children[1]).text,
    fallback,
    scope: node.scope,
    params,
    shapes,
    guard,
    body,
    finally: fin,
    finallyPos,
    end,
  };
};

const fn = (node: SemanticNode, of: Of): Function => {
  const { children } = node;
  const params: Parameter[] = [];
  let body: Stmt[] = [];
  let end = pos(node);
  for (const child of children.slice(2)) {
    if (child.kind === 'node') {
      if (child.rule === 'Parameter') {
        params.push(of<Parameter>(child));
      } else if (child.rule === 'Block') {
        body = of<Stmt[]>(child);
      }
    } else if (child.text === 'end' && child.kind === 'token') {
      end = pos(child);
      break;
    }
  }
  return {
    k: 'function',
    pos: pos(node),
    name: of<SemanticName>(children[1]).text,
    binding: of<SemanticName>(children[1]).binding!,
    scope: node.scope,
    params,
    body,
    end,
  };
};

const resultInto = (
  children: readonly SemanticElement[],
  of: Of,
): { into?: SemanticName } => {
  const into = children.find(
    c => c.kind === 'node' && c.rule === 'ResultTarget',
  );
  return into ? { into: of<SemanticName>(into) } : {};
};

const simpleStatement = (node: SemanticNode, of: Of): Stmt => {
  const { children } = node;
  const first = children[0]!;
  const at = pos(node);
  if (first.kind === 'node') {
    switch (first.rule) {
      case 'Call':
      case 'Postfix':
        return {
          k: 'call',
          pos: at,
          call: of<Expr & ({ k: 'call' } | { k: 'call-value' })>(first),
          ...resultInto(children, of),
          wait: children.some(
            child => child.kind === 'node' && child.rule === 'AndWait',
          ),
        };
      case 'Replace':
        return { ...of<Replace>(first), k: 'replace-statement' };
      default:
        return of<Stmt>(first);
    }
  }
  if (first.kind === 'name') {
    const list = children.findIndex(
      child => child.kind === 'node' && child.rule === 'ExpressionList',
    );
    const command = hostCommands.get(node);
    if (command) {
      // A Host Command is the `tell` or `ask` the checker chose (ADR 0094).
      return {
        k: toldLines.has(node) ? 'tell' : 'ask',
        pos: at,
        grant: command.grant,
        operation: command.operation,
        args: positioned(node, list >= 0 ? of<Expr[]>(children[list]) : [], at),
        ...resultInto(children, of),
        wait: children.some(
          child => child.kind === 'node' && child.rule === 'AndWait',
        ),
      };
    }
    return {
      k: 'command',
      pos: at,
      name: first,
      args: list >= 0 ? of<Expr[]>(children[list]) : [],
      ...resultInto(children, of),
      wait: children.some(
        child => child.kind === 'node' && child.rule === 'AndWait',
      ),
    };
  }
  const operands = children.filter(child => child.kind === 'node');
  switch (first.text) {
    case 'put': {
      const prep = children.find(
        child =>
          isToken(child) && ['into', 'after', 'before'].includes(child.text),
      ) as SemanticToken;
      return {
        k: 'put',
        pos: at,
        spread: isToken(children[1], '...'),
        value: of<Expr>(operands[0]),
        prep: prep.text as 'into' | 'after' | 'before',
        target: of<Expr>(operands[1]),
      };
    }
    case 'let':
      return {
        k: 'let',
        pos: at,
        pat: of<Pattern>(operands[0]),
        value: of<Expr>(operands[1]),
      };
    case 'set':
      return {
        k: 'set',
        pos: at,
        target: of<Expr>(operands[0]),
        value: of<Expr>(operands[1]),
      };
    case 'add':
    case 'subtract':
      return {
        k: 'arithmetic',
        op: first.text,
        pos: at,
        value: of<Expr>(operands[0]),
        target: of<Expr>(operands[1]),
      };
    case 'multiply':
    case 'divide':
      return {
        k: 'arithmetic',
        op: first.text,
        pos: at,
        target: of<Expr>(operands[0]),
        value: of<Expr>(operands[1]),
      };
    case 'delete':
      return { k: 'delete', pos: at, target: of<Expr>(operands[0]) };
    case 'return':
    case 'veto':
      return {
        k: first.text,
        pos: at,
        value: operands[0] ? of<Expr>(operands[0]) : null,
      };
    case 'pass':
      return {
        k: 'pass',
        pos: at,
        // `pass any message` passes a Fallback Handler's message (ADR 0064).
        message: isToken(children[1], 'any')
          ? 'any message'
          : of<SemanticName>(operands[0]).text,
      };
    case 'exit':
    case 'next':
      return { k: first.text, pos: at };
    case 'throw':
      return { k: 'throw', pos: at, value: of<Expr>(operands[0]) };
  }
  return shape(node);
};

const wait = (node: SemanticNode, of: Of): Stmt => {
  const { children } = node;
  const at = pos(node);
  const oneLine = (event: Event, from: Expr | null, after: number): Stmt => {
    const or = children.findIndex(
      (child, i) => i >= after && isToken(child, 'or'),
    );
    const where = children.findIndex(
      (child, i) => i >= after && isToken(child, 'where'),
    );
    return {
      k: 'wait-for',
      pos: at,
      event,
      from,
      timeout: or < 0 ? null : of<Expr>(children[or + 1]),
      guard: where < 0 ? null : guardAt(children[where + 1], of),
    };
  };
  if (isToken(children[1], 'from')) {
    const forAt = children.findIndex(
      (child, i) => i > 1 && isToken(child, 'for'),
    );
    return oneLine(
      of<Event>(children[forAt + 1]),
      of<Expr>(children[2]),
      forAt + 2,
    );
  }
  if (!isToken(children[1], 'for')) {
    return { k: 'wait', pos: at, duration: of<Expr>(children[1]) };
  }
  if (isToken(children[2], 'all')) {
    return {
      k: 'join',
      mode: 'all',
      pos: at,
      end: pos(children.find(child => isToken(child, 'end'))!),
      body: blockAt(node, 3, of),
    };
  }
  if (
    (isToken(children[2], 'first') || isToken(children[2], 'each')) &&
    isToken(children[3], 'of')
  ) {
    return {
      k: 'join',
      mode: (children[2] as Leaf).text as 'first' | 'each',
      pos: at,
      end: pos(children.find(child => isToken(child, 'end'))!),
      body: blockAt(node, 4, of),
    };
  }
  const third = children[2];
  if (third?.kind === 'node') {
    return oneLine(of<Event>(third), null, 3);
  }
  const branches: WaitBranch[] = [];
  for (let i = 2; i < children.length; i++) {
    const child = children[i]!;
    if (isToken(child, 'when')) {
      let from: Expr | null = null;
      let evAt = i + 1;
      if (isToken(children[i + 1], 'from')) {
        from = of<Expr>(children[i + 2]);
        evAt = i + 4;
      }
      const event = of<Event>(children[evAt]);
      let j = evAt + 1;
      let guard: Guard | null = null;
      if (isToken(children[j], 'where')) {
        guard = guardAt(children[j + 1], of);
        j += 2;
      }
      // children[j] is `then`.
      const body = blockAt(node, j + 1, of);
      branches.push({ k: 'when', pos: pos(child), event, from, guard, body });
      i = children[j + 1]?.kind === 'node' ? j + 1 : j;
    } else if (isToken(child, 'after')) {
      const duration = of<Expr>(children[i + 1]);
      const body = blockAt(node, i + 3, of);
      branches.push({ k: 'after', pos: pos(child), duration, body });
      i = children[i + 3]?.kind === 'node' ? i + 3 : i + 2;
    } else if (isToken(child, 'end')) {
      break;
    }
  }
  return { k: 'wait-block', pos: at, branches };
};

const ifStatement = (node: SemanticNode, of: Of): Stmt => {
  const { children } = node;
  const at = pos(node);
  const cond = of<Expr>(children[1]);
  const then = children[3];
  if (then?.kind === 'node' && then.rule === 'SimpleStatement') {
    const els = children[5];
    return {
      k: 'if',
      pos: at,
      arms: [{ cond, body: [of<Stmt>(then)] }],
      else: els ? [of<Stmt>(els)] : null,
    };
  }
  const arms = [{ cond, body: blockAt(node, 3, of) }];
  let els: Stmt[] | null = null;
  for (let i = 3; i < children.length; i++) {
    const child = children[i]!;
    if (!isToken(child, 'else')) {
      if (isToken(child, 'end')) {
        break;
      }
      continue;
    }
    if (isToken(children[i + 1], 'if')) {
      arms.push({
        cond: of<Expr>(children[i + 2]),
        body: blockAt(node, i + 4, of),
      });
      i += 3;
    } else {
      els = blockAt(node, i + 1, of);
    }
  }
  return { k: 'if', pos: at, arms, else: els };
};

const repeat = (node: SemanticNode, of: Of): Stmt => {
  const { children } = node;
  const word = children[1]!;
  let head: RepeatHead;
  let next: number;
  if (isToken(word, 'for')) {
    const hasStep = isToken(children[6], 'by');
    head = {
      k: 'each',
      pat: of<Pattern>(children[3]),
      src: of<Expr>(children[5]),
      ...(hasStep ? { step: of<Expr>(children[7]) } : {}),
    };
    next = hasStep ? 8 : 6;
  } else if (isToken(word, 'while') || isToken(word, 'until')) {
    head = {
      k: (word as SemanticToken).text as 'while' | 'until',
      cond: of<Expr>(children[2]),
    };
    next = 3;
  } else if (isToken(word, 'forever')) {
    head = { k: 'forever' };
    next = 2;
  } else {
    head = { k: 'times', count: of<Expr>(word) };
    next = 3;
  }
  let cursor = next;
  let count: Counting | null = null;
  const maybeCount = children[cursor];
  if (maybeCount?.kind === 'node' && maybeCount.rule === 'Counting') {
    count = of<Counting>(maybeCount);
    cursor++;
  }
  let collect: Collecting | null = null;
  const maybeCollect = children[cursor];
  if (maybeCollect?.kind === 'node' && maybeCollect.rule === 'Collecting') {
    collect = of<Collecting>(maybeCollect);
    cursor++;
  }
  return {
    k: 'repeat',
    pos: pos(node),
    head,
    count,
    collect,
    body: blockAt(node, cursor, of),
  };
};

const match = (node: SemanticNode, of: Of): Stmt => {
  const { children } = node;
  const fold =
    children[2]?.kind === 'node' && children[2].rule === 'IgnoringCase';
  const branches: (Stmt & { k: 'match' })['branches'] = [];
  let els: Stmt[] | null = null;
  for (let i = fold ? 3 : 2; i < children.length; i++) {
    const child = children[i]!;
    if (isToken(child, 'when')) {
      const search = isToken(children[i + 1], 'contains');
      let j = search ? i + 2 : i + 1;
      const pat = of<Pattern>(children[j++]);
      let guard: Guard | null = null;
      if (isToken(children[j], 'where')) {
        guard = guardAt(children[j + 1], of);
        j += 2;
      }
      const body = blockAt(node, j + 1, of);
      branches.push({ pos: pos(child), search, pat, guard, body });
      i = children[j + 1]?.kind === 'node' ? j + 1 : j;
    } else if (isToken(child, 'else')) {
      els = blockAt(node, i + 1, of);
    }
  }
  return {
    k: 'match',
    pos: pos(node),
    subject: of<Expr>(children[1]),
    fold,
    branches,
    else: els,
  };
};

const tryStatement = (node: SemanticNode, of: Of): Try => {
  const { children } = node;
  const catches: Catch[] = [];
  let fin: Stmt[] | null = null;
  for (let i = 1; i < children.length; i++) {
    const child = children[i]!;
    if (isToken(child, 'catch')) {
      let j = i + 1;
      const pat = of<Pattern>(children[j++]);
      const recovery =
        children[j]?.kind === 'node' &&
        (children[j] as SemanticNode).rule === 'RecoveryMarker';
      if (recovery) {
        j++;
      }
      let guard: Guard | null = null;
      if (isToken(children[j], 'where')) {
        guard = guardAt(children[j + 1], of);
        j += 2;
      }
      const body = blockAt(node, j, of);
      catches.push({ pos: pos(child), pat, guard, body, recovery });
      i = children[j]?.kind === 'node' ? j : j - 1;
    } else if (isToken(child, 'finally')) {
      fin = blockAt(node, i + 1, of);
    }
  }
  return {
    k: 'try',
    pos: pos(node),
    body: blockAt(node, 1, of),
    catches,
    offers: children
      .filter(c => c.kind === 'node' && c.rule === 'OfferClause')
      .map(c => of<Offer>(c)),
    finally: fin,
  };
};

const comparison = (node: SemanticNode, of: Of): Expr => {
  const { children } = node;
  const l = of<Expr>(children[0]);
  if (children.length === 1) {
    return l;
  }
  const op = children[1] as SemanticToken;
  const at = pos(op);
  const fold = children.some(
    child => child.kind === 'node' && child.rule === 'IgnoringCase',
  );
  const operand = (i: number) => of<Expr>(children[i]);
  if (op.text in comparisons && op.type === 'op') {
    return {
      k: 'binary',
      pos: at,
      op: comparisons[op.text]!,
      l,
      r: operand(2),
      fold,
    };
  }
  switch (op.text) {
    case 'is': {
      const neg = isToken(children[2], 'not');
      const i = neg ? 3 : 2;
      const next = children[i]!;
      if (isToken(next, 'in')) {
        return { k: 'member', pos: at, neg, l, r: operand(i + 1), fold };
      }
      if (isToken(next, 'a') || isToken(next, 'an')) {
        return {
          k: 'is-kind',
          pos: at,
          neg,
          l,
          kind: of<string>(children[i + 1]),
        };
      }
      if (isToken(next, 'empty')) {
        return { k: 'is-empty', pos: at, neg, l };
      }
      // `is greater than`, `is at least` and the rest (ADR 0075).
      const [first, second] = [children[i], children[i + 1]];
      if (
        isToken(first) &&
        isToken(second) &&
        ['than', 'least', 'most'].includes(second.text)
      ) {
        const word = first.text === 'at' ? second : first;
        const e: Expr = {
          k: 'binary',
          pos: at,
          op: orderingWords[word.text]!,
          l,
          r: operand(i + 2),
          fold,
        };
        return neg ? { k: 'not', pos: at, e } : e;
      }
      return {
        k: 'binary',
        pos: at,
        op: neg ? 'not-equal' : 'equal',
        l,
        r: operand(i),
        fold,
      };
    }
    case 'can': {
      const kind = children.find(
        child => child.kind === 'node' && child.rule === 'Kind',
      );
      return { k: 'can-convert', pos: at, e: l, kind: of<string>(kind) };
    }
    case 'contains':
    case 'matches':
      return { k: 'binary', pos: at, op: op.text, l, r: operand(2), fold };
    case 'begins':
    case 'ends':
      return {
        k: 'binary',
        pos: at,
        op: `${op.text}-with`,
        l,
        r: operand(3),
        fold,
      };
    case 'comes':
      return {
        k: 'binary',
        pos: at,
        op: isToken(children[2], 'before') ? 'less' : 'greater',
        l,
        r: operand(3),
        fold,
      };
    case 'does': {
      // `does not contain b` is `not (a contains b)`, at the `does`.
      const word = (children[3] as SemanticToken).text;
      const e: Expr = {
        k: 'binary',
        pos: at,
        op: negatedWords[word]!,
        l,
        r: operand(word === 'begin' || word === 'end' ? 5 : 4),
        fold,
      };
      return { k: 'not', pos: at, e };
    }
  }
  return shape(node);
};

const primary = (node: SemanticNode, of: Of): Expr => {
  const { children } = node;
  const first = children[0]!;
  const at = pos(node);
  if (first.kind === 'node') {
    if (first.rule === 'TextPattern') {
      return { k: 'pattern', pos: at, pattern: of<TextPattern>(first) };
    }
    return of<Expr>(first);
  }
  if (first.kind === 'name') {
    return { k: 'name', pos: at, name: first };
  }
  switch (first.type) {
    case 'num':
      return children[1]
        ? {
            k: 'quantity',
            pos: at,
            number: first.text,
            unit: (children[1] as Leaf).text,
          }
        : { k: 'number', pos: at, text: first.text };
    case 'str':
      return { k: 'text', pos: at, value: first.text };
    case 'op':
      if (first.text === '(') {
        return of<Expr>(children[1]);
      }
      if (first.text === '^') {
        return { k: 'pin', pos: at, name: of<SemanticName>(children[1]) };
      }
      break;
    case 'word':
      switch (first.text) {
        case 'true':
        case 'false':
        case 'nothing':
          return { k: 'literal', pos: at, value: first.text };
        case 'me':
          return { k: 'me', pos: at };
        case 'every':
          return {
            k: 'match-all',
            pos: at,
            pat: of<Expr>(children[3]),
            src: of<Expr>(children[5]),
          };
      }
  }
  return shape(node);
};

const the = (node: SemanticNode, of: Of): Expr => {
  const { children } = node;
  const at = pos(node);
  const second = children[1]!;
  const base = () => of<Expr>(children.at(-1));
  if (isToken(second, 'optional')) {
    const key = children[2]!;
    if (isToken(key, '(')) {
      return {
        k: 'computed',
        pos: at,
        key: of<Expr>(children[3]),
        base: base(),
        optional: true,
      };
    }
    return {
      k: 'key',
      pos: at,
      key: key.kind === 'node' ? of<string>(key) : key.text,
      base: base(),
      optional: true,
    };
  }
  if (isToken(second, '(')) {
    return { k: 'computed', pos: at, key: of<Expr>(children[2]), base: base() };
  }
  const token = second as SemanticElement;
  if (token.kind === 'token' && token.type === 'str') {
    return { k: 'key', pos: at, key: token.text, base: base() };
  }
  if (isToken(second, 'target') && children.length === 2) {
    return { k: 'target', pos: at };
  }
  if (second.kind === 'node') {
    const key = of<string>(second);
    if (key === 'number' && isToken(children[3], 'elements')) {
      return { k: 'element-count', pos: at, base: base() };
    }
    return properties.has(key)
      ? { k: 'property', pos: at, name: key, base: base(), delimiter: null }
      : { k: 'key', pos: at, key, base: base() };
  }
  const index = ordinals.get(second.text);
  if (index !== undefined && isToken(children[2], 'element')) {
    return { k: 'element', pos: at, index, base: base() };
  }
  const ofAt = children.findIndex(child => isToken(child, 'of'));
  const kind = children
    .slice(2, ofAt)
    .map(child => (child as Leaf).text)
    .join(' ');
  if (index === undefined || !singular.has(kind)) {
    return shape(node);
  }
  return {
    k: 'chunk',
    pos: pos(children[2]!),
    kind: singular.get(kind)!,
    index,
    base: base(),
    delimiter: null,
  };
};

const literal = (children: readonly SemanticElement[]): Literal | null => {
  const first = children[0];
  if (first?.kind !== 'token') {
    return null;
  }
  if (first.type === 'str') {
    return { k: 'text', value: first.text };
  }
  if (
    first.type === 'word' &&
    ['true', 'false', 'nothing'].includes(first.text)
  ) {
    return { k: 'word', value: first.text as 'true' | 'false' | 'nothing' };
  }
  const negative = isToken(first, '-');
  const number = children[negative ? 1 : 0];
  if (number?.kind !== 'token' || number.type !== 'num') {
    return null;
  }
  const unit = children[negative ? 2 : 1];
  return {
    k: 'number',
    negative,
    text: number.text,
    unit: unit?.kind === 'token' && unit.type === 'unit' ? unit.text : null,
  };
};

const patternPrimary = (node: SemanticNode, of: Of): Pattern => {
  const { children } = node;
  const first = children[0]!;
  const at = pos(node);
  if (first.kind === 'name') {
    return { k: 'bind', pos: at, name: first };
  }
  if (first.kind === 'node') {
    return first.rule === 'TextPattern'
      ? { k: 'text', pos: at, pattern: of<TextPattern>(first) }
      : of<Pattern>(first);
  }
  if (isToken(first, '[')) {
    const items: Pattern[] = [];
    let rest: { name: SemanticName | null } | null = null;
    for (let i = 1; i < children.length; i++) {
      const child = children[i]!;
      if (isToken(child, '...')) {
        const name = children[i + 1];
        rest = { name: name?.kind === 'name' ? name : null };
      } else if (child.kind === 'node') {
        items.push(of<Pattern>(child));
      }
    }
    return { k: 'list', pos: at, items, rest };
  }
  if (isToken(first, '{')) {
    const entries: { key: string; value: Pattern }[] = [];
    for (let i = 1; i < children.length; i++) {
      const child = children[i]!;
      if (child.kind !== 'node') {
        continue;
      }
      if (child.rule === 'Name') {
        const name = of<SemanticName>(child);
        entries.push({
          key: name.text,
          value: { k: 'bind', pos: pos(child), name },
        });
      } else if (child.rule === 'MapKey') {
        entries.push({
          key: of<string>(child),
          value: of<Pattern>(children[++i]),
        });
      }
    }
    return { k: 'map', pos: at, entries };
  }
  if (isToken(first, '^')) {
    return { k: 'pin', pos: at, name: of<SemanticName>(children[1]) };
  }
  if (isToken(first, '_')) {
    return { k: 'wildcard', pos: at };
  }
  const value = literal(children);
  return value ? { k: 'literal', pos: at, value } : shape(node);
};

const atom = (node: SemanticNode, of: Of): PatternElement => {
  const { children } = node;
  const first = children[0]!;
  if (first.kind === 'node') {
    return { k: 'group', els: of<TextPattern>(first).els };
  }
  if (first.kind === 'name') {
    return { k: 'capture', name: first, e: of<PatternElement>(children[2]) };
  }
  switch (first.type) {
    case 'str':
      return { k: 'text', value: first.text };
    case 'num':
      return { k: 'count', n: first.text, e: of<PatternElement>(children[1]) };
    case 'op':
      return { k: 'splice', e: of<Expr>(children[1]) };
  }
  const last = children.at(-1)!;
  switch (first.text) {
    case 'one':
    case 'zero':
      return {
        k: 'repeat',
        phrase: `${first.text} or more of` as 'one or more of',
        e: of<PatternElement>(last),
      };
    case 'optional':
      if (last.kind === 'node') {
        return { k: 'repeat', phrase: 'optional', e: of<PatternElement>(last) };
      }
      break;
    case 'a':
    case 'an':
      if (last.kind === 'node') {
        return { k: 'typed', kind: of<string>(last) };
      }
  }
  return { k: 'words', words: words(node) };
};

const field = (node: SemanticNode, of: Of): BinaryField => {
  const { children } = node;
  const first = children[0]!;
  const at = pos(node);
  if (isToken(first, '...')) {
    const name = children[1];
    return {
      k: 'rest',
      pos: at,
      name: name?.kind === 'name' ? name : null,
      asText: children.at(-1)?.kind === 'node',
    };
  }
  if (isToken(children[1], ':')) {
    return {
      k: 'field',
      pos: at,
      name: first.kind === 'name' ? first : null,
      type: of<FieldType>(children[2]),
    };
  }
  const value = literal(children);
  return value ? { k: 'literal', pos: at, value } : shape(node);
};

const fieldType = (node: SemanticNode, of: Of): FieldType => {
  const { children } = node;
  const first = children[0]!;
  if (first.kind === 'token' && integerTypes.has(first.text)) {
    const order = children[1];
    return {
      k: 'int',
      type: first.text,
      order: order?.kind === 'token' ? order.text : null,
    };
  }
  let size: Size;
  let i: number;
  if (first.kind === 'name') {
    size = { k: 'name', pos: pos(first), name: first };
    i = 1;
  } else if (isToken(first, '^')) {
    size = { k: 'pin', pos: pos(first), name: of<SemanticName>(children[1]) };
    i = 2;
  } else if (isToken(first, '(')) {
    size = { k: 'expr', e: of<Expr>(children[1]) };
    i = 3;
  } else {
    size = { k: 'number', text: (first as SemanticElement as Leaf).text };
    i = 1;
  }
  const unit = (children[i] as Leaf).text;
  return {
    k: 'sized',
    size,
    unit: unit === 'bit' || unit === 'bits' ? 'bits' : 'bytes',
    asText: children[i + 1]?.kind === 'node',
  };
};
