// Recursive-descent / precedence-climbing parser for NorthTalk Compact (.nt).
// Produces a distinct Compact AST and rejects unsupported syntax with no partial output.
import type {
  AssignOp,
  AssignTarget,
  BinaryBuildExpr,
  BinaryBuildField,
  BinaryFieldType,
  BinaryOp,
  BinaryPattern,
  BinaryPatternField,
  BinarySizeExpr,
  BoolExpr,
  CallArg,
  CatchClause,
  ChunkKind,
  CollectingClause,
  CompactDecl,
  CompactExpr,
  CompactPattern,
  CompactProgram,
  CompactShapeExpr,
  CompactStmt,
  CountingClause,
  DocCommentLine,
  ForBinding,
  ForMapField,
  HandlerModifier,
  IfBranch,
  ListItem,
  ListPatternItem,
  MapEntry,
  MapPatternEntry,
  MatchArm,
  NothingExpr,
  NumberExpr,
  OfferClause,
  OnParamNode,
  ParamNode,
  ParamShapeRef,
  PathExpr,
  PathSegmentNode,
  ResultTargetNode,
  ShapeFieldNode,
  StringExpr,
  TargetStep,
  TellOpLine,
  TextPatternAlt,
  TextPatternAtom,
  TextPatternElem,
  TextPatternExpr,
  TextPatternModifier,
  UseItemNode,
  WaitBlockBranch,
  WaitEventPattern,
} from './ast';
import {
  makeDiagnostic,
  type CompactDiagnostic,
  type CompactDiagnosticCode,
} from './diagnostics';
import { tokenize, type Token } from './lexer';
import { isValidArgumentLabel, NORTHTALK_RESERVED } from './names';
import { resolveLimits, type TranspileLimits } from './limits';
import { mergeSpans, type Span } from './source';
import { validateUnitSpelling } from './units';

export type ParseResult =
  | {
      readonly diagnostics: readonly [];
      readonly ok: true;
      readonly program: CompactProgram;
    }
  | {
      readonly diagnostics: readonly CompactDiagnostic[];
      readonly ok: false;
    };

const CHUNK_WORD_TO_KIND: Readonly<Record<string, ChunkKind>> = {
  byte: 'byte',
  bytes: 'byte',
  character: 'character',
  characters: 'character',
  element: 'element',
  elements: 'element',
  item: 'item',
  items: 'item',
  line: 'line',
  lines: 'line',
  word: 'word',
  words: 'word',
};

const BINARY_INTEGER_TYPES = new Set([
  'int8',
  'int16',
  'int32',
  'int64',
  'uint8',
  'uint16',
  'uint32',
  'uint64',
]);

const BINARY_SIZE_UNITS = new Set<'bit' | 'bits' | 'byte' | 'bytes'>([
  'bit',
  'bits',
  'byte',
  'bytes',
]);

const COMPARISON_BINARY_OPS = new Set<BinaryOp>([
  '==',
  '!=',
  '<',
  '<=',
  '>',
  '>=',
  'in',
  'not in',
  'contains',
  'begins with',
  'ends with',
  'comes before',
  'comes after',
]);

const TEXT_PATTERN_KEYWORDS = new Set([
  'character',
  'characters',
  'digit',
  'digits',
  'letter',
  'letters',
  'punctuation',
  'space',
  'spaces',
  'text',
  'whitespace',
  'word',
  'words',
]);

const INFIX_WORD_OPS = new Set([
  'and',
  'as',
  'at',
  'begins',
  'by',
  'can',
  'comes',
  'contains',
  'div',
  'ends',
  'in',
  'is',
  'matches',
  'or',
]);

const LITERAL_KEYWORDS = new Set(['true', 'false', 'nothing']);

const STATEMENT_KEYWORDS = new Set([
  'if',
  'else',
  'for',
  'while',
  'until',
  'repeat',
  'loop',
  'break',
  'continue',
  'return',
  'throw',
  'append',
  'prepend',
  'delete',
  'send',
  'ask',
  'tell',
  'wait',
  'call',
  'set',
  'let',
  'match',
]);

const RESULT_CALL_VERBS = new Set(['wait', 'ask', 'call', 'send']);

const ASSIGN_OPS = new Set<AssignOp>(['=', '+=', '-=', '*=', '/=']);

const BINARY_PRECEDENCE: ReadonlyMap<BinaryOp | '..', number> = new Map([
  ['??', 1],
  ['||', 2],
  ['&&', 3],
  ['==', 4],
  ['!=', 4],
  ['<', 5],
  ['<=', 5],
  ['>', 5],
  ['>=', 5],
  ['in', 5],
  ['not in', 5],
  ['contains', 5],
  ['begins with', 5],
  ['ends with', 5],
  ['comes before', 5],
  ['comes after', 5],
  ['&', 6],
  ['..', 7],
  ['+', 8],
  ['-', 8],
  ['*', 9],
  ['/', 9],
  ['%', 9],
  ['div', 9],
  ['**', 10],
]);

const isBinaryOpToken = (tok: Token): BinaryOp | '..' | null => {
  if (
    tok.kind === 'ident' &&
    (tok.value === 'div' || tok.value === 'in' || tok.value === 'contains')
  ) {
    return tok.value;
  }
  if (
    tok.kind === 'op' &&
    BINARY_PRECEDENCE.has(tok.value as BinaryOp | '..')
  ) {
    return tok.value as BinaryOp | '..';
  }
  return null;
};

const PARSE_ABORT = Symbol('parseAbort');

class Parser {
  private pos = 0;
  private depth = 0;
  private inBinaryBuildValue = false;
  private inBinarySizeParen = false;
  private inMatchGuard = false;
  private nodeCount = 0;
  private readonly exprHeight = new WeakMap<CompactExpr, number>();
  readonly diagnostics: CompactDiagnostic[] = [];

  constructor(
    private readonly tokens: readonly Token[],
    private readonly limits: TranspileLimits,
    private readonly filename?: string,
  ) {}

  private peek(offset = 0): Token {
    const idx = Math.min(this.pos + offset, this.tokens.length - 1);
    return this.tokens[idx]!;
  }

  private advance(): Token {
    const tok = this.peek();
    if (this.pos < this.tokens.length - 1) {
      this.pos++;
    }
    return tok;
  }

  private skipNewlines(): void {
    while (this.peek().kind === 'nl') {
      this.advance();
    }
  }

  private fail(
    code: CompactDiagnosticCode,
    message: string,
    span: Span,
  ): never {
    this.diagnostics.push(makeDiagnostic(code, message, span, this.filename));
    throw PARSE_ABORT;
  }

  private bumpNode(span: Span): void {
    this.nodeCount++;
    if (this.nodeCount > this.limits.maxNodes) {
      this.fail(
        'limit exceeded',
        `syntax tree exceeds maximum node count (${this.limits.maxNodes})`,
        span,
      );
    }
  }

  private heightOf(expr: CompactExpr): number {
    return this.exprHeight.get(expr) ?? 1;
  }

  private recordExpr<T extends CompactExpr>(node: T, childHeight: number): T {
    const height = childHeight + 1;
    if (this.depth + height > this.limits.maxDepth) {
      this.fail(
        'limit exceeded',
        `nesting depth exceeds limit (${this.limits.maxDepth})`,
        node.span,
      );
    }
    this.exprHeight.set(node, height);
    return node;
  }

  private enterDepth<T>(span: Span, fn: () => T): T {
    this.depth++;
    if (this.depth > this.limits.maxDepth) {
      this.fail(
        'limit exceeded',
        `nesting depth exceeds limit (${this.limits.maxDepth})`,
        span,
      );
    }
    try {
      return fn();
    } finally {
      this.depth--;
    }
  }

  private expectOp(value: string): Token {
    const tok = this.peek();
    if (tok.kind === 'op' && tok.value === value) {
      return this.advance();
    }
    if (tok.kind === 'op' && tok.value === ';') {
      this.fail(
        'unsupported syntax',
        'semicolons are not used in Compact; end statements with a line break',
        tok.span,
      );
    }
    this.fail(
      'unexpected token',
      `expected '${value}', found ${this.describe(tok)}`,
      tok.span,
    );
  }

  private expectIdent(context: string): Token {
    const tok = this.peek();
    if (tok.kind === 'ident') {
      return this.advance();
    }
    this.fail(
      'unexpected token',
      `expected ${context}, found ${this.describe(tok)}`,
      tok.span,
    );
  }

  private expectBindingIdent(context: string): Token {
    const tok = this.expectIdent(context);
    if (LITERAL_KEYWORDS.has(tok.value)) {
      this.fail(
        'unexpected token',
        `'${tok.value}' cannot be used as a ${context}`,
        tok.span,
      );
    }
    return tok;
  }

  private expectKeyword(word: string): Token {
    const tok = this.peek();
    if (tok.kind === 'ident' && tok.value === word) {
      return this.advance();
    }
    this.fail(
      'unexpected token',
      `expected '${word}', found ${this.describe(tok)}`,
      tok.span,
    );
  }

  private describe(tok: Token): string {
    if (tok.kind === 'eof') {
      return 'end of file';
    }
    if (tok.kind === 'nl') {
      return 'line break';
    }
    return `'${tok.raw}'`;
  }

  private isStatementBoundary(tok: Token): boolean {
    return (
      tok.kind === 'nl' ||
      tok.kind === 'eof' ||
      (tok.kind === 'op' && tok.value === '}')
    );
  }

  parseProgram(): CompactProgram {
    const startSpan = this.peek().span;
    const declarations: CompactDecl[] = [];
    this.skipNewlines();
    while (this.peek().kind !== 'eof') {
      declarations.push(this.parseDeclaration());
      if (this.peek().kind === 'eof') {
        break;
      }
      if (this.peek().kind === 'op' && this.peek().value === ';') {
        this.fail(
          'unsupported syntax',
          'semicolons are not used in Compact; separate declarations with a line break',
          this.peek().span,
        );
      }
      if (this.peek().kind !== 'nl') {
        this.fail(
          'unexpected token',
          `expected line break between declarations, found ${this.describe(this.peek())}`,
          this.peek().span,
        );
      }
      this.skipNewlines();
    }
    const endSpan =
      declarations.length > 0 ? declarations.at(-1)!.span : startSpan;
    this.bumpNode(startSpan);
    return {
      kind: 'Program',
      declarations,
      span: mergeSpans(startSpan, endSpan),
    };
  }

  private parseDeclaration(): CompactDecl {
    const tok = this.peek();
    const docs: readonly DocCommentLine[] = tok.docs ?? [];
    if (tok.kind !== 'ident') {
      if (tok.kind === 'op' && tok.value === ';') {
        this.fail(
          'unsupported syntax',
          'semicolons are not used in Compact',
          tok.span,
        );
      }
      this.fail(
        'unexpected token',
        `expected a top-level declaration ('use', 'on', 'fn', 'state', 'const', 'shape', or 'private'), found ${this.describe(tok)}`,
        tok.span,
      );
    }

    let isPrivate = false;
    let startSpan = tok.span;
    if (tok.value === 'private') {
      isPrivate = true;
      startSpan = this.advance().span;
      const afterPrivate = this.peek();
      if (afterPrivate.kind !== 'ident') {
        this.fail(
          'unexpected token',
          `expected 'fn', 'const', 'shape', or 'on' after 'private', found ${this.describe(afterPrivate)}`,
          afterPrivate.span,
        );
      }
      if (afterPrivate.value === 'state' || afterPrivate.value === 'use') {
        this.fail(
          'unexpected token',
          `'${afterPrivate.value}' declarations cannot be marked 'private'`,
          afterPrivate.span,
        );
      }
    }

    const head = this.peek();
    switch (head.value) {
      case 'use':
        return this.parseUseDecl(docs);
      case 'shape':
        return this.parseShapeDecl(docs, isPrivate, startSpan);
      case 'on':
        return this.parseOnDecl(docs, isPrivate, startSpan);
      case 'fn':
        return this.parseFnDecl(docs, isPrivate, startSpan);
      case 'state':
        return this.parseStateDecl(docs);
      case 'const':
        return this.parseConstDecl(docs, isPrivate, startSpan);
      default:
        this.fail(
          'unexpected token',
          `expected a top-level declaration ('use', 'on', 'fn', 'state', 'const', 'shape', or 'private'), found '${head.value}'`,
          head.span,
        );
    }
  }

  private parseUseDecl(docs: readonly DocCommentLine[]): CompactDecl {
    const kw = this.advance();
    if (!(this.peek().kind === 'op' && this.peek().value === '{')) {
      this.fail(
        'unexpected token',
        "expected '{' in use declaration (for example: use { trim as tidy } from text)",
        this.peek().span,
      );
    }
    this.advance();
    this.skipNewlines();
    const items: UseItemNode[] = [];
    while (!(this.peek().kind === 'op' && this.peek().value === '}')) {
      if (this.peek().kind === 'eof') {
        this.fail(
          'unexpected token',
          "expected '}' to close import list",
          this.peek().span,
        );
      }
      const nameTok = this.expectIdent('imported name');
      let alias: string | undefined;
      let aliasSpan: Span | undefined;
      if (this.peek().kind === 'ident' && this.peek().value === 'as') {
        this.advance();
        const aliasTok = this.expectIdent('import alias');
        alias = aliasTok.value;
        aliasSpan = aliasTok.span;
      }
      const itemSpan = aliasSpan
        ? mergeSpans(nameTok.span, aliasSpan)
        : nameTok.span;
      this.bumpNode(itemSpan);
      items.push({
        name: nameTok.value,
        nameSpan: nameTok.span,
        ...(alias ? { alias, aliasSpan } : {}),
        span: itemSpan,
      });
      this.skipNewlines();
      if (this.peek().kind === 'op' && this.peek().value === ',') {
        this.advance();
        this.skipNewlines();
      } else {
        break;
      }
    }
    if (items.length === 0) {
      this.fail(
        'unexpected token',
        'use declaration must import at least one name',
        this.peek().span,
      );
    }
    this.expectOp('}');
    this.expectKeyword('from');
    const fromTok = this.expectIdent('library name');
    const span = mergeSpans(kw.span, fromTok.span);
    this.bumpNode(span);
    return {
      kind: 'UseDecl',
      items,
      from: fromTok.value,
      fromSpan: fromTok.span,
      docs,
      span,
    };
  }

  private parseParamShapeRef(): ParamShapeRef {
    const first = this.expectIdent('shape or kind name');
    if (
      first.value === 'civil' &&
      this.peek().kind === 'ident' &&
      this.peek().value === 'date'
    ) {
      const second = this.advance();
      return {
        name: 'civil date',
        span: mergeSpans(first.span, second.span),
      };
    }
    return { name: first.value, span: first.span };
  }

  private parseShapeDecl(
    docs: readonly DocCommentLine[],
    isPrivate: boolean,
    startSpan: Span,
  ): CompactDecl {
    this.advance(); // 'shape'
    const nameTok = this.expectBindingIdent('shape name');
    this.expectOp('=');
    this.skipNewlines();
    const shape = this.parseShapeExpr(false);
    const span = mergeSpans(startSpan, shape.span);
    this.bumpNode(span);
    return {
      kind: 'ShapeDecl',
      name: nameTok.value,
      nameSpan: nameTok.span,
      shape,
      ...(isPrivate ? { private: true } : {}),
      docs,
      span,
    };
  }

  private parseShapeExpr(ignoreNewlines: boolean): CompactShapeExpr {
    if (ignoreNewlines) {
      this.skipNewlines();
    }
    const first = this.parseShapeTerm(ignoreNewlines);
    const members: CompactShapeExpr[] = [first];
    for (;;) {
      if (ignoreNewlines) {
        this.skipNewlines();
      }
      if (this.peek().kind === 'op' && this.peek().value === '|') {
        const pipe = this.advance();
        this.skipNewlines();
        members.push(
          this.enterDepth(pipe.span, () => this.parseShapeTerm(ignoreNewlines)),
        );
      } else {
        break;
      }
    }
    if (members.length === 1) {
      return first;
    }
    const span = mergeSpans(first.span, members.at(-1)!.span);
    this.bumpNode(span);
    return { kind: 'ShapeUnion', members, span };
  }

  private parseShapeTerm(ignoreNewlines: boolean): CompactShapeExpr {
    const tok = this.peek();
    if (tok.kind === 'ident' && tok.value === 'optional') {
      const kw = this.advance();
      const inner = this.enterDepth(kw.span, () =>
        this.parseShapeTerm(ignoreNewlines),
      );
      const span = mergeSpans(kw.span, inner.span);
      this.bumpNode(span);
      return { kind: 'ShapeOptional', inner, span };
    }
    if (
      tok.kind === 'ident' &&
      tok.value === 'list' &&
      this.peek(1).kind === 'ident' &&
      this.peek(1).value === 'of'
    ) {
      const kw = this.advance();
      this.advance(); // 'of'
      const element = this.enterDepth(kw.span, () =>
        this.parseShapeTerm(ignoreNewlines),
      );
      const span = mergeSpans(kw.span, element.span);
      this.bumpNode(span);
      return { kind: 'ShapeList', element, span };
    }

    let term = this.parseShapePrimary();
    if (this.peek().kind === 'op' && this.peek().value === '?') {
      const qTok = this.advance();
      const span = mergeSpans(term.span, qTok.span);
      this.bumpNode(span);
      term = { kind: 'ShapeOptional', inner: term, span };
    }
    return term;
  }

  private parseShapePrimary(): CompactShapeExpr {
    const tok = this.peek();

    if (tok.kind === 'ident' && tok.value === 'object') {
      if (this.peek(1).kind === 'ident' && this.peek(1).value === 'of') {
        const kw = this.advance();
        this.advance(); // 'of'
        const kindTok = this.expectIdent('object kind name');
        const span = mergeSpans(kw.span, kindTok.span);
        this.bumpNode(span);
        return {
          kind: 'ShapeObject',
          objectKind: kindTok.value,
          objectKindSpan: kindTok.span,
          span,
        };
      }
      if (
        this.peek(1).kind === 'ident' &&
        this.peek(1).span.start.line === tok.span.end.line
      ) {
        const kw = this.advance();
        const kindTok = this.advance();
        const span = mergeSpans(kw.span, kindTok.span);
        this.bumpNode(span);
        return {
          kind: 'ShapeObject',
          objectKind: kindTok.value,
          objectKindSpan: kindTok.span,
          span,
        };
      }
    }
    if (
      tok.kind === 'ident' &&
      tok.value === 'quantity' &&
      this.peek(1).kind === 'ident' &&
      this.peek(1).value === 'of'
    ) {
      const kw = this.advance();
      this.advance(); // 'of'
      const kindTok = this.expectIdent('unit kind name');
      const span = mergeSpans(kw.span, kindTok.span);
      this.bumpNode(span);
      return {
        kind: 'ShapeQuantity',
        unitKind: kindTok.value,
        unitKindSpan: kindTok.span,
        span,
      };
    }

    if (tok.kind === 'op' && tok.value === '(') {
      const open = this.advance();
      return this.enterDepth(open.span, () => {
        this.skipNewlines();
        const inner = this.parseShapeExpr(true);
        this.skipNewlines();
        const close = this.expectOp(')');
        const span = mergeSpans(open.span, close.span);
        this.bumpNode(span);
        return { kind: 'ShapeParen', inner, span };
      });
    }

    if (tok.kind === 'op' && tok.value === '[') {
      const open = this.advance();
      return this.enterDepth(open.span, () => {
        this.skipNewlines();
        const element = this.parseShapeExpr(true);
        this.skipNewlines();
        const close = this.expectOp(']');
        const span = mergeSpans(open.span, close.span);
        this.bumpNode(span);
        return { kind: 'ShapeList', element, span };
      });
    }

    if (tok.kind === 'op' && tok.value === '{') {
      return this.parseShapeMap();
    }

    if (tok.kind === 'string') {
      const strTok = this.advance();
      const literal: StringExpr = {
        kind: 'StringExpr',
        value: strTok.value,
        quoteStyle: strTok.quoteStyle ?? 'double',
        span: strTok.span,
      };
      this.bumpNode(strTok.span);
      return { kind: 'ShapeLiteral', literal, span: strTok.span };
    }

    // Reciprocal unit such as `1/s` inside a Shape declaration.
    if (
      tok.kind === 'number' &&
      tok.value === '1' &&
      this.peek(1).kind === 'op' &&
      this.peek(1).value === '/' &&
      !this.peek(1).spaceBefore &&
      this.peek(2).kind === 'ident' &&
      !this.peek(2).spaceBefore
    ) {
      return this.parseShapeCompoundUnit();
    }

    if (tok.kind === 'number' || (tok.kind === 'op' && tok.value === '-')) {
      const neg = tok.kind === 'op' && tok.value === '-';
      const negTok = neg ? this.advance() : undefined;
      const numTok = this.peek();
      if (numTok.kind !== 'number') {
        this.fail(
          'unexpected token',
          `expected number in shape literal, found ${this.describe(numTok)}`,
          numTok.span,
        );
      }
      this.advance();
      let unit: { readonly raw: string; readonly span: Span } | undefined;
      if (this.peek().kind === 'unit') {
        const uTok = this.advance();
        unit = { raw: uTok.value, span: uTok.span };
      }
      const litSpan = unit ? mergeSpans(numTok.span, unit.span) : numTok.span;
      const literal: NumberExpr = {
        kind: 'NumberExpr',
        raw: numTok.value,
        ...(unit ? { unit } : {}),
        span: litSpan,
      };
      const span = negTok ? mergeSpans(negTok.span, litSpan) : litSpan;
      this.bumpNode(span);
      return {
        kind: 'ShapeLiteral',
        literal,
        ...(neg ? { negative: true } : {}),
        span,
      };
    }

    if (tok.kind === 'ident') {
      if (tok.value === 'true' || tok.value === 'false') {
        const boolTok = this.advance();
        const literal: BoolExpr = {
          kind: 'BoolExpr',
          value: boolTok.value === 'true',
          span: boolTok.span,
        };
        this.bumpNode(boolTok.span);
        return { kind: 'ShapeLiteral', literal, span: boolTok.span };
      }
      if (tok.value === 'nothing') {
        const nTok = this.advance();
        const literal: NothingExpr = { kind: 'NothingExpr', span: nTok.span };
        this.bumpNode(nTok.span);
        return { kind: 'ShapeLiteral', literal, span: nTok.span };
      }
      if (
        tok.value === 'civil' &&
        this.peek(1).kind === 'ident' &&
        this.peek(1).value === 'date'
      ) {
        const first = this.advance();
        const second = this.advance();
        const span = mergeSpans(first.span, second.span);
        this.bumpNode(span);
        return { kind: 'ShapeName', name: 'civil date', span };
      }
      // Compound unit such as `m/s^2` or `km/hr` or `N*m`.
      if (
        this.peek(1).kind === 'op' &&
        (this.peek(1).value === '/' ||
          this.peek(1).value === '*' ||
          this.peek(1).value === '^') &&
        !this.peek(1).spaceBefore
      ) {
        return this.parseShapeCompoundUnit();
      }
      const idTok = this.advance();
      this.bumpNode(idTok.span);
      return { kind: 'ShapeName', name: idTok.value, span: idTok.span };
    }

    this.fail(
      'unexpected token',
      `expected shape expression, found ${this.describe(tok)}`,
      tok.span,
    );
  }

  private parseShapeCompoundUnit(): CompactShapeExpr {
    const first = this.advance();
    let raw = first.raw;
    let endSpan = first.span;
    while (
      this.peek().kind === 'op' &&
      (this.peek().value === '/' ||
        this.peek().value === '*' ||
        this.peek().value === '^') &&
      !this.peek().spaceBefore
    ) {
      const opTok = this.advance();
      const next = this.peek();
      if (next.kind !== 'ident' && next.kind !== 'number') {
        this.fail(
          'bad unit',
          `invalid compound unit '${raw}${opTok.raw}'`,
          mergeSpans(first.span, opTok.span),
        );
      }
      this.advance();
      raw += opTok.raw + next.raw;
      endSpan = next.span;
    }
    const span = mergeSpans(first.span, endSpan);
    const err = validateUnitSpelling(raw);
    if (err) {
      this.fail('bad unit', err, span);
    }
    this.bumpNode(span);
    return { kind: 'ShapeName', name: raw, span };
  }

  private parseShapeMap(): CompactShapeExpr {
    const open = this.expectOp('{');
    return this.enterDepth(open.span, () => {
      const fields: ShapeFieldNode[] = [];
      let isOpen = false;
      this.skipNewlines();
      while (!(this.peek().kind === 'op' && this.peek().value === '}')) {
        if (this.peek().kind === 'eof') {
          this.fail(
            'unexpected token',
            "expected '}' to close shape map",
            this.peek().span,
          );
        }
        if (this.peek().kind === 'op' && this.peek().value === '...') {
          this.advance();
          isOpen = true;
          this.skipNewlines();
          if (this.peek().kind === 'op' && this.peek().value === ',') {
            this.advance();
            this.skipNewlines();
          }
          break;
        }
        const keyTok = this.peek();
        if (keyTok.kind !== 'ident' && keyTok.kind !== 'string') {
          this.fail(
            'unexpected token',
            `expected shape field name, found ${this.describe(keyTok)}`,
            keyTok.span,
          );
        }
        this.advance();
        let optional = false;
        if (this.peek().kind === 'op' && this.peek().value === '?') {
          this.advance();
          optional = true;
        }
        this.expectOp(':');
        this.skipNewlines();
        const fieldShape = this.parseShapeExpr(true);
        const fieldSpan = mergeSpans(keyTok.span, fieldShape.span);
        this.bumpNode(fieldSpan);
        fields.push({
          key: keyTok.value,
          keySpan: keyTok.span,
          optional,
          shape: fieldShape,
          span: fieldSpan,
        });
        this.skipNewlines();
        if (this.peek().kind === 'op' && this.peek().value === ',') {
          this.advance();
          this.skipNewlines();
        } else {
          break;
        }
      }
      const close = this.expectOp('}');
      const span = mergeSpans(open.span, close.span);
      this.bumpNode(span);
      return { kind: 'ShapeMap', fields, open: isOpen, span };
    });
  }

  private parsePattern(): CompactPattern {
    let pattern = this.parsePatternPrimary();
    if (this.peek().kind === 'ident' && this.peek().value === 'as') {
      this.advance();
      const aliasTok = this.expectBindingIdent('pattern alias');
      const span = mergeSpans(pattern.span, aliasTok.span);
      this.bumpNode(span);
      pattern = {
        kind: 'AliasPattern',
        pattern,
        alias: aliasTok.value,
        aliasSpan: aliasTok.span,
        span,
      };
    }
    return pattern;
  }

  private parsePatternPrimary(): CompactPattern {
    const tok = this.peek();

    if (tok.kind === 'op' && tok.value === '^') {
      const caret = this.advance();
      const nameTok = this.expectBindingIdent('pinned variable name');
      const span = mergeSpans(caret.span, nameTok.span);
      this.bumpNode(span);
      return {
        kind: 'PinPattern',
        name: nameTok.value,
        nameSpan: nameTok.span,
        span,
      };
    }

    if (tok.kind === 'op' && tok.value === '[') {
      const open = this.advance();
      return this.enterDepth(open.span, () => {
        const items: ListPatternItem[] = [];
        this.skipNewlines();
        while (!(this.peek().kind === 'op' && this.peek().value === ']')) {
          if (this.peek().kind === 'eof') {
            this.fail(
              'unexpected token',
              "expected ']' to close list pattern",
              this.peek().span,
            );
          }
          if (this.peek().kind === 'op' && this.peek().value === '...') {
            const dots = this.advance();
            let binding: string | undefined;
            let bindingSpan: Span | undefined;
            if (
              this.peek().kind === 'ident' &&
              !LITERAL_KEYWORDS.has(this.peek().value)
            ) {
              const nameTok = this.advance();
              binding = nameTok.value;
              bindingSpan = nameTok.span;
            }
            const itemSpan = bindingSpan
              ? mergeSpans(dots.span, bindingSpan)
              : dots.span;
            this.bumpNode(itemSpan);
            items.push({
              kind: 'RestItem',
              ...(binding ? { binding, bindingSpan } : {}),
              span: itemSpan,
            });
          } else {
            const inner = this.parsePattern();
            this.bumpNode(inner.span);
            items.push({
              kind: 'PatternItem',
              pattern: inner,
              span: inner.span,
            });
          }
          this.skipNewlines();
          if (this.peek().kind === 'op' && this.peek().value === ',') {
            this.advance();
            this.skipNewlines();
          } else {
            break;
          }
        }
        const close = this.expectOp(']');
        const span = mergeSpans(open.span, close.span);
        this.bumpNode(span);
        return { kind: 'ListPattern', items, span };
      });
    }

    if (tok.kind === 'op' && tok.value === '{') {
      const open = this.advance();
      return this.enterDepth(open.span, () => {
        const entries: MapPatternEntry[] = [];
        this.skipNewlines();
        while (!(this.peek().kind === 'op' && this.peek().value === '}')) {
          if (this.peek().kind === 'eof') {
            this.fail(
              'unexpected token',
              "expected '}' to close map pattern",
              this.peek().span,
            );
          }
          const keyTok = this.peek();
          if (keyTok.kind !== 'ident' && keyTok.kind !== 'string') {
            this.fail(
              'unexpected token',
              `expected map pattern key, found ${this.describe(keyTok)}`,
              keyTok.span,
            );
          }
          this.advance();
          if (this.peek().kind === 'op' && this.peek().value === ':') {
            this.advance();
            this.skipNewlines();
            const valuePattern = this.parsePattern();
            const entrySpan = mergeSpans(keyTok.span, valuePattern.span);
            this.bumpNode(entrySpan);
            entries.push({
              key: keyTok.value,
              keySpan: keyTok.span,
              pattern: valuePattern,
              shorthand: false,
              span: entrySpan,
            });
          } else {
            if (keyTok.kind !== 'ident' || LITERAL_KEYWORDS.has(keyTok.value)) {
              this.fail(
                'unexpected token',
                `expected ':' after map pattern key ${this.describe(keyTok)}`,
                this.peek().span,
              );
            }
            const identPat: CompactPattern = {
              kind: 'IdentPattern',
              name: keyTok.value,
              span: keyTok.span,
            };
            this.bumpNode(keyTok.span);
            entries.push({
              key: keyTok.value,
              keySpan: keyTok.span,
              pattern: identPat,
              shorthand: true,
              span: keyTok.span,
            });
          }
          this.skipNewlines();
          if (this.peek().kind === 'op' && this.peek().value === ',') {
            this.advance();
            this.skipNewlines();
          } else {
            break;
          }
        }
        const close = this.expectOp('}');
        const span = mergeSpans(open.span, close.span);
        this.bumpNode(span);
        return { kind: 'MapPattern', entries, span };
      });
    }

    if (tok.kind === 'string') {
      const strTok = this.advance();
      const literal: StringExpr = {
        kind: 'StringExpr',
        value: strTok.value,
        quoteStyle: strTok.quoteStyle ?? 'double',
        span: strTok.span,
      };
      this.bumpNode(strTok.span);
      return { kind: 'LiteralPattern', literal, span: strTok.span };
    }

    if (tok.kind === 'number' || (tok.kind === 'op' && tok.value === '-')) {
      const neg = tok.kind === 'op' && tok.value === '-';
      const negTok = neg ? this.advance() : undefined;
      const numTok = this.peek();
      if (numTok.kind !== 'number') {
        this.fail(
          'unexpected token',
          `expected number in pattern, found ${this.describe(numTok)}`,
          numTok.span,
        );
      }
      this.advance();
      let unit: { readonly raw: string; readonly span: Span } | undefined;
      if (this.peek().kind === 'unit') {
        const uTok = this.advance();
        unit = { raw: uTok.value, span: uTok.span };
      }
      const litSpan = unit ? mergeSpans(numTok.span, unit.span) : numTok.span;
      const literal: NumberExpr = {
        kind: 'NumberExpr',
        raw: numTok.value,
        ...(unit ? { unit } : {}),
        span: litSpan,
      };
      const span = negTok ? mergeSpans(negTok.span, litSpan) : litSpan;
      this.bumpNode(span);
      return {
        kind: 'LiteralPattern',
        literal,
        ...(neg ? { negative: true } : {}),
        span,
      };
    }

    if (tok.kind === 'path') {
      const path = this.parsePathLiteral(this.advance());
      let inner: CompactPattern | undefined;
      if (this.peek().kind === 'ident' && this.peek().value === 'is') {
        const isTok = this.advance();
        inner = this.enterDepth(isTok.span, () => this.parsePattern());
      }
      const span = inner ? mergeSpans(path.span, inner.span) : path.span;
      this.bumpNode(span);
      return {
        kind: 'PathPattern',
        path,
        ...(inner ? { pattern: inner } : {}),
        span,
      };
    }

    if (tok.kind === 'patopen') {
      const pattern = this.parseTextPattern();
      this.bumpNode(pattern.span);
      return {
        kind: 'TextPatternPattern',
        pattern,
        span: pattern.span,
      };
    }

    if (tok.kind === 'binopen') {
      return this.parseBinaryPattern();
    }

    if (tok.kind === 'ident') {
      const idTok = this.advance();
      if (idTok.value === '_') {
        this.bumpNode(idTok.span);
        return { kind: 'WildcardPattern', span: idTok.span };
      }
      if (idTok.value === 'true' || idTok.value === 'false') {
        const literal: BoolExpr = {
          kind: 'BoolExpr',
          value: idTok.value === 'true',
          span: idTok.span,
        };
        this.bumpNode(idTok.span);
        return { kind: 'LiteralPattern', literal, span: idTok.span };
      }
      if (idTok.value === 'nothing') {
        const literal: NothingExpr = { kind: 'NothingExpr', span: idTok.span };
        this.bumpNode(idTok.span);
        return { kind: 'LiteralPattern', literal, span: idTok.span };
      }
      this.bumpNode(idTok.span);
      return { kind: 'IdentPattern', name: idTok.value, span: idTok.span };
    }

    this.fail(
      'unexpected token',
      `expected pattern, found ${this.describe(tok)}`,
      tok.span,
    );
  }

  private startsPattern(tok: Token): boolean {
    if (
      tok.kind === 'ident' ||
      tok.kind === 'string' ||
      tok.kind === 'number' ||
      tok.kind === 'path' ||
      tok.kind === 'patopen' ||
      tok.kind === 'binopen'
    ) {
      return true;
    }
    return (
      tok.kind === 'op' &&
      (tok.value === '[' ||
        tok.value === '{' ||
        tok.value === '^' ||
        tok.value === '-')
    );
  }

  private parseOnParamList(allowShapes: boolean): {
    readonly closeSpan: Span;
    readonly params: readonly OnParamNode[];
  } {
    this.expectOp('(');
    const params: OnParamNode[] = [];
    let hasLabelled: boolean | undefined;
    this.skipNewlines();
    while (!(this.peek().kind === 'op' && this.peek().value === ')')) {
      if (this.peek().kind === 'eof') {
        this.fail(
          'unexpected token',
          "expected ')' to close parameter list",
          this.peek().span,
        );
      }
      let label: string | undefined;
      let labelSpan: Span | undefined;
      const cur = this.peek();
      const next = this.peek(1);
      if (
        params.length > 0 &&
        cur.kind === 'ident' &&
        !LITERAL_KEYWORDS.has(cur.value) &&
        cur.value !== '_' &&
        !(next.kind === 'ident' && next.value === 'as') &&
        this.startsPattern(next)
      ) {
        if (!isValidArgumentLabel(cur.value)) {
          this.fail(
            'unexpected token',
            `'${cur.value}' is a reserved word and cannot be used as an argument label`,
            cur.span,
          );
        }
        this.advance();
        label = cur.value;
        labelSpan = cur.span;
      }
      if (params.length > 0) {
        const isLabelled = label !== undefined;
        if (hasLabelled === undefined) {
          hasLabelled = isLabelled;
        } else if (hasLabelled !== isLabelled) {
          this.fail(
            'unexpected token',
            'cannot mix labelled and positional handler parameters',
            labelSpan ?? this.peek().span,
          );
        }
      }

      const pattern = this.parsePattern();
      let shape: ParamShapeRef | undefined;
      if (
        allowShapes &&
        this.peek().kind === 'op' &&
        this.peek().value === ':'
      ) {
        this.advance();
        this.skipNewlines();
        shape = this.parseParamShapeRef();
      }
      if (
        allowShapes &&
        this.peek().kind === 'op' &&
        this.peek().value === '='
      ) {
        this.fail(
          'unsupported syntax',
          'handler parameters cannot have default values; defaults are supported on fn parameters',
          this.peek().span,
        );
      }
      const paramSpan = mergeSpans(
        labelSpan ?? pattern.span,
        shape?.span ?? pattern.span,
      );
      this.bumpNode(paramSpan);
      params.push({
        kind: 'OnParam',
        ...(label ? { label, labelSpan } : {}),
        pattern,
        ...(shape ? { shape } : {}),
        span: paramSpan,
      });
      this.skipNewlines();
      if (this.peek().kind === 'op' && this.peek().value === ',') {
        this.advance();
        this.skipNewlines();
      } else {
        break;
      }
    }
    const close = this.expectOp(')');
    return { params, closeSpan: close.span };
  }

  private parseOnDecl(
    docs: readonly DocCommentLine[],
    isPrivate: boolean,
    startSpan: Span,
  ): CompactDecl {
    this.advance(); // 'on'
    let fallback = false;
    let name: string;
    let nameSpan: Span;
    if (
      this.peek().kind === 'ident' &&
      this.peek().value === 'any' &&
      this.peek(1).kind === 'ident' &&
      this.peek(1).value === 'message'
    ) {
      const anyTok = this.advance();
      const msgTok = this.advance();
      fallback = true;
      name = 'any message';
      nameSpan = mergeSpans(anyTok.span, msgTok.span);
    } else {
      const nameTok = this.expectIdent('handler name');
      name = nameTok.value;
      nameSpan = nameTok.span;
    }

    const { params } = this.parseOnParamList(true);
    if (fallback && (params.length !== 1 || params[0]!.label !== undefined)) {
      this.fail(
        'unexpected token',
        'fallback handler `on any message(...)` requires exactly one unlabelled parameter',
        nameSpan,
      );
    }

    let guard: CompactExpr | undefined;
    if (this.peek().kind === 'ident' && this.peek().value === 'where') {
      this.advance();
      guard = this.parseExpression(false);
    }

    const modifiers: HandlerModifier[] = [];
    for (;;) {
      let sawComma = false;
      if (this.peek().kind === 'op' && this.peek().value === ',') {
        this.advance();
        sawComma = true;
      }
      const mTok = this.peek();
      if (
        mTok.kind === 'ident' &&
        (mTok.value === 'queued' ||
          mTok.value === 'dropping' ||
          mTok.value === 'replacing' ||
          mTok.value === 'deciding')
      ) {
        this.advance();
        modifiers.push({ kind: mTok.value, span: mTok.span });
        continue;
      }
      if (mTok.kind === 'ident' && mTok.value === 'during') {
        this.advance();
        const dName = this.expectBindingIdent('message name after during');
        modifiers.push({
          kind: 'during',
          name: dName.value,
          nameSpan: dName.span,
          span: mergeSpans(mTok.span, dName.span),
        });
        continue;
      }
      if (sawComma) {
        this.fail(
          'unexpected token',
          `expected handler modifier ('queued', 'dropping', 'replacing', 'deciding', or 'during <name>') after ','`,
          mTok.span,
        );
      }
      break;
    }

    const { body, closeBraceSpan } = this.parseBlock();
    let finallyBody: readonly CompactStmt[] | undefined;
    let finallyKeywordSpan: Span | undefined;
    let finallyCloseBraceSpan: Span | undefined;
    let look = 0;
    while (this.peek(look).kind === 'nl') {
      look++;
    }
    if (
      this.peek(look).kind === 'ident' &&
      this.peek(look).value === 'finally'
    ) {
      this.pos += look;
      const finKw = this.advance();
      const finBlk = this.parseBlock();
      finallyKeywordSpan = finKw.span;
      finallyBody = finBlk.body;
      finallyCloseBraceSpan = finBlk.closeBraceSpan;
    }

    const span = mergeSpans(startSpan, finallyCloseBraceSpan ?? closeBraceSpan);
    this.bumpNode(span);
    return {
      kind: 'OnDecl',
      name,
      nameSpan,
      ...(fallback ? { fallback: true } : {}),
      params,
      ...(guard ? { guard } : {}),
      ...(modifiers.length > 0 ? { modifiers } : {}),
      ...(isPrivate ? { private: true } : {}),
      body,
      ...(finallyBody !== undefined
        ? { finallyBody, finallyKeywordSpan, finallyCloseBraceSpan }
        : {}),
      docs,
      closeBraceSpan,
      span,
    };
  }

  private parseFnDecl(
    docs: readonly DocCommentLine[],
    isPrivate: boolean,
    startSpan: Span,
  ): CompactDecl {
    this.advance(); // 'fn'
    const nameTok = this.expectIdent('function name');
    this.expectOp('(');
    const params: ParamNode[] = [];
    this.skipNewlines();
    while (!(this.peek().kind === 'op' && this.peek().value === ')')) {
      if (this.peek().kind === 'eof') {
        this.fail(
          'unexpected token',
          "expected ')' to close parameter list",
          this.peek().span,
        );
      }
      const paramTok = this.expectBindingIdent('parameter name');
      let shape: ParamShapeRef | undefined;
      if (this.peek().kind === 'op' && this.peek().value === ':') {
        this.advance();
        this.skipNewlines();
        shape = this.parseParamShapeRef();
      }
      let defaultExpr: CompactExpr | undefined;
      if (this.peek().kind === 'op' && this.peek().value === '=') {
        this.advance();
        this.skipNewlines();
        defaultExpr = this.parseExpression(true);
      }
      const paramSpan = mergeSpans(
        paramTok.span,
        defaultExpr?.span ?? shape?.span ?? paramTok.span,
      );
      this.bumpNode(paramSpan);
      params.push({
        kind: 'Param',
        name: paramTok.value,
        span: paramTok.span,
        ...(shape ? { shape } : {}),
        ...(defaultExpr ? { default: defaultExpr } : {}),
      });
      this.skipNewlines();
      if (this.peek().kind === 'op' && this.peek().value === ',') {
        this.advance();
        this.skipNewlines();
      } else {
        break;
      }
    }
    this.expectOp(')');

    const { body, closeBraceSpan } = this.parseBlock();
    const span = mergeSpans(startSpan, closeBraceSpan);
    this.bumpNode(span);
    return {
      kind: 'FnDecl',
      name: nameTok.value,
      nameSpan: nameTok.span,
      params,
      ...(isPrivate ? { private: true } : {}),
      body,
      docs,
      closeBraceSpan,
      span,
    };
  }

  private parseStateDecl(docs: readonly DocCommentLine[]): CompactDecl {
    const kw = this.advance();
    const nameTok = this.expectBindingIdent('state variable name');
    if (this.peek().kind === 'op' && this.peek().value === '=') {
      this.advance();
      const init = this.parseExpression(false);
      const span = mergeSpans(kw.span, init.span);
      this.bumpNode(span);
      return {
        kind: 'StateDecl',
        name: nameTok.value,
        nameSpan: nameTok.span,
        init,
        docs,
        span,
      };
    }
    const span = mergeSpans(kw.span, nameTok.span);
    this.bumpNode(span);
    return {
      kind: 'StateDecl',
      name: nameTok.value,
      nameSpan: nameTok.span,
      docs,
      span,
    };
  }

  private parseConstDecl(
    docs: readonly DocCommentLine[],
    isPrivate: boolean,
    startSpan: Span,
  ): CompactDecl {
    this.advance(); // 'const'
    const nameTok = this.expectBindingIdent('constant name');
    this.expectOp('=');
    const init = this.parseExpression(false);
    const span = mergeSpans(startSpan, init.span);
    this.bumpNode(span);
    return {
      kind: 'ConstDecl',
      name: nameTok.value,
      nameSpan: nameTok.span,
      ...(isPrivate ? { private: true } : {}),
      init,
      docs,
      span,
    };
  }

  private parseBlock(): {
    readonly body: readonly CompactStmt[];
    readonly closeBraceSpan: Span;
  } {
    const open = this.expectOp('{');
    return this.enterDepth(open.span, () => {
      const body: CompactStmt[] = [];
      this.skipNewlines();
      while (!(this.peek().kind === 'op' && this.peek().value === '}')) {
        if (this.peek().kind === 'eof') {
          this.fail(
            'unexpected token',
            "expected '}' to close block",
            this.peek().span,
          );
        }
        body.push(this.parseStatement());
        if (this.peek().kind === 'op' && this.peek().value === '}') {
          break;
        }
        if (this.peek().kind === 'op' && this.peek().value === ';') {
          this.fail(
            'unsupported syntax',
            'semicolons are not used in Compact; end statements with a line break',
            this.peek().span,
          );
        }
        if (this.peek().kind !== 'nl') {
          this.fail(
            'unexpected token',
            `expected line break or '}' after statement, found ${this.describe(this.peek())}`,
            this.peek().span,
          );
        }
        this.skipNewlines();
      }
      const close = this.expectOp('}');
      return { body, closeBraceSpan: close.span };
    });
  }

  private parseOptionalCounting(): CountingClause | undefined {
    const tok = this.peek();
    if (tok.kind === 'ident' && tok.value === 'counting') {
      const kw = this.advance();
      const nameTok = this.expectBindingIdent('counting variable name');
      const span = mergeSpans(kw.span, nameTok.span);
      this.bumpNode(span);
      return {
        keywordSpan: kw.span,
        name: nameTok.value,
        nameSpan: nameTok.span,
        span,
      };
    }
    return undefined;
  }

  private parseOptionalCollecting(): CollectingClause | undefined {
    const tok = this.peek();
    if (tok.kind === 'ident' && tok.value === 'collecting') {
      const kw = this.advance();
      const expr = this.parseExpression(false);
      this.expectKeyword('into');
      const targetTok = this.expectBindingIdent('collecting target variable');
      const span = mergeSpans(kw.span, targetTok.span);
      this.bumpNode(span);
      return {
        keywordSpan: kw.span,
        expr,
        target: targetTok.value,
        targetSpan: targetTok.span,
        span,
      };
    }
    return undefined;
  }

  private parseLetStmt(): CompactStmt {
    const kw = this.advance(); // 'let'
    const pattern = this.parsePattern();
    this.expectOp('=');
    const value = this.parseExpression(false);
    const span = mergeSpans(kw.span, value.span);
    this.bumpNode(span);
    return {
      kind: 'LetStmt',
      keywordSpan: kw.span,
      pattern,
      value,
      span,
    };
  }

  private parseMatchStmt(): CompactStmt {
    const kw = this.advance(); // 'match'
    const subject = this.parseExpression(false);
    let ignoringCase = false;
    if (
      this.peek().kind === 'ident' &&
      this.peek().value === 'ignoring' &&
      this.peek(1).kind === 'ident' &&
      this.peek(1).value === 'case'
    ) {
      this.advance();
      this.advance();
      ignoringCase = true;
    }
    const open = this.expectOp('{');
    return this.enterDepth(open.span, () => {
      const arms: MatchArm[] = [];
      this.skipNewlines();
      while (!(this.peek().kind === 'op' && this.peek().value === '}')) {
        if (this.peek().kind === 'eof') {
          this.fail(
            'unexpected token',
            "expected '}' to close match block",
            this.peek().span,
          );
        }
        const armStart = this.peek().span;
        let contains = false;
        if (this.peek().kind === 'ident' && this.peek().value === 'contains') {
          const next = this.peek(1);
          if (next.kind === 'patopen') {
            this.advance();
            contains = true;
          } else if (
            !(
              (next.kind === 'op' && next.value === '=>') ||
              (next.kind === 'ident' &&
                (next.value === 'where' || next.value === 'as'))
            ) &&
            this.startsPattern(next)
          ) {
            this.fail(
              'unexpected token',
              "expected a Text Pattern '<...>' after 'contains' in match arm",
              next.span,
            );
          }
        }
        const pattern = this.parsePattern();
        let guard: CompactExpr | undefined;
        if (this.peek().kind === 'ident' && this.peek().value === 'where') {
          this.advance();
          const prevInGuard = this.inMatchGuard;
          this.inMatchGuard = true;
          try {
            guard = this.parseExpression(false);
          } finally {
            this.inMatchGuard = prevInGuard;
          }
        }
        const arrowTok = this.expectOp('=>');
        let body: readonly CompactStmt[];
        let armEnd: Span;
        if (this.peek().kind === 'op' && this.peek().value === '{') {
          const blk = this.parseBlock();
          body = blk.body;
          armEnd = blk.closeBraceSpan;
        } else {
          const stmt = this.parseStatement();
          body = [stmt];
          armEnd = stmt.span;
        }
        const armSpan = mergeSpans(armStart, armEnd);
        this.bumpNode(armSpan);
        arms.push({
          kind: 'MatchArm',
          ...(contains ? { contains: true } : {}),
          pattern,
          ...(guard ? { guard } : {}),
          arrowSpan: arrowTok.span,
          body,
          span: armSpan,
        });
        if (this.peek().kind === 'op' && this.peek().value === '}') {
          break;
        }
        if (this.peek().kind === 'op' && this.peek().value === ';') {
          this.fail(
            'unsupported syntax',
            'semicolons are not used in Compact; end match arms with a line break',
            this.peek().span,
          );
        }
        if (this.peek().kind !== 'nl') {
          this.fail(
            'unexpected token',
            `expected line break or '}' after match arm, found ${this.describe(this.peek())}`,
            this.peek().span,
          );
        }
        this.skipNewlines();
      }
      const close = this.expectOp('}');
      const span = mergeSpans(kw.span, close.span);
      this.bumpNode(span);
      return {
        kind: 'MatchStmt',
        keywordSpan: kw.span,
        subject,
        ...(ignoringCase ? { ignoringCase: true } : {}),
        arms,
        closeBraceSpan: close.span,
        span,
      };
    });
  }

  private isReplaceStart(): boolean {
    const next = this.peek(1);
    if (next.kind === 'eof' || next.kind === 'nl') {
      return false;
    }
    if (next.kind === 'op' && ASSIGN_OPS.has(next.value as AssignOp)) {
      return false;
    }
    let depth = 0;
    let sawIn = false;
    for (let offset = 1; ; offset++) {
      const t = this.peek(offset);
      if (t.kind === 'eof') {
        return false;
      }
      if (depth === 0) {
        if (
          t.kind === 'nl' ||
          (t.kind === 'op' && (t.value === '}' || t.value === ';'))
        ) {
          return false;
        }
        if (!sawIn && t.kind === 'op' && ASSIGN_OPS.has(t.value as AssignOp)) {
          return false;
        }
        if (t.kind === 'ident') {
          if (!sawIn && t.value === 'in') {
            sawIn = true;
            continue;
          }
          if (sawIn && t.value === 'with') {
            return true;
          }
        }
      }
      if (
        t.kind === 'patopen' ||
        (t.kind === 'op' &&
          (t.value === '(' || t.value === '[' || t.value === '{'))
      ) {
        depth++;
      } else if (
        t.kind === 'patclose' ||
        (t.kind === 'op' &&
          (t.value === ')' || t.value === ']' || t.value === '}'))
      ) {
        if (depth === 0) {
          return false;
        }
        depth--;
      }
    }
  }

  private parseReplaceStmt(): CompactStmt {
    const kw = this.advance(); // 'replace'
    let first = false;
    if (this.peek().kind === 'ident' && this.peek().value === 'first') {
      this.advance();
      first = true;
    }
    const pattern = this.parseBinary(6, false);
    this.expectKeyword('in');
    const targetExpr = this.parsePathAccess(false);
    const target = this.toAssignTarget(targetExpr);
    this.expectKeyword('with');
    const replacement = this.parseExpression(false);
    let ignoringCase = false;
    let endSpan = replacement.span;
    if (
      this.peek().kind === 'ident' &&
      this.peek().value === 'ignoring' &&
      this.peek(1).kind === 'ident' &&
      this.peek(1).value === 'case'
    ) {
      this.advance();
      const caseTok = this.advance();
      ignoringCase = true;
      endSpan = caseTok.span;
    }
    const span = mergeSpans(kw.span, endSpan);
    this.bumpNode(span);
    return {
      kind: 'ReplaceStmt',
      keywordSpan: kw.span,
      first,
      pattern,
      target,
      replacement,
      ...(ignoringCase ? { ignoringCase: true } : {}),
      span,
    };
  }

  private parseIfStmt(): CompactStmt {
    const firstKw = this.advance();
    const firstCond = this.parseExpression(false);
    const firstBlock = this.parseBlock();
    const branches: IfBranch[] = [
      {
        keywordSpan: firstKw.span,
        cond: firstCond,
        body: firstBlock.body,
        closeBraceSpan: firstBlock.closeBraceSpan,
        span: mergeSpans(firstKw.span, firstBlock.closeBraceSpan),
      },
    ];
    let elseBody: readonly CompactStmt[] | undefined;
    let elseKeywordSpan: Span | undefined;
    let lastClose = firstBlock.closeBraceSpan;

    for (;;) {
      // Allow `else` on the same line or on the next line after `}`.
      let look = 0;
      while (this.peek(look).kind === 'nl') {
        look++;
      }
      const maybeElse = this.peek(look);
      if (!(maybeElse.kind === 'ident' && maybeElse.value === 'else')) {
        break;
      }
      this.pos += look;
      const elseKw = this.advance();
      if (this.peek().kind === 'ident' && this.peek().value === 'if') {
        const elifKw = this.advance();
        const cond = this.parseExpression(false);
        const block = this.parseBlock();
        branches.push({
          keywordSpan: mergeSpans(elseKw.span, elifKw.span),
          cond,
          body: block.body,
          closeBraceSpan: block.closeBraceSpan,
          span: mergeSpans(elseKw.span, block.closeBraceSpan),
        });
        lastClose = block.closeBraceSpan;
      } else {
        const block = this.parseBlock();
        elseKeywordSpan = elseKw.span;
        elseBody = block.body;
        lastClose = block.closeBraceSpan;
        break;
      }
    }

    const span = mergeSpans(firstKw.span, lastClose);
    this.bumpNode(span);
    return {
      kind: 'IfStmt',
      branches,
      ...(elseBody !== undefined ? { elseBody, elseKeywordSpan } : {}),
      closeBraceSpan: lastClose,
      span,
    };
  }

  private parseForMapBinding(): ForBinding {
    const open = this.expectOp('{');
    const fields: ForMapField[] = [];
    this.skipNewlines();
    while (!(this.peek().kind === 'op' && this.peek().value === '}')) {
      if (this.peek().kind === 'eof') {
        this.fail(
          'unexpected token',
          "expected '}' to close map binding",
          this.peek().span,
        );
      }
      const keyTok = this.peek();
      if (keyTok.kind !== 'ident' && keyTok.kind !== 'string') {
        this.fail(
          'unexpected token',
          `expected map binding key, found ${this.describe(keyTok)}`,
          keyTok.span,
        );
      }
      this.advance();
      this.skipNewlines();
      if (this.peek().kind === 'op' && this.peek().value === ':') {
        this.advance();
        this.skipNewlines();
        const bindTok = this.expectBindingIdent('binding name');
        const fieldSpan = mergeSpans(keyTok.span, bindTok.span);
        this.bumpNode(fieldSpan);
        fields.push({
          key: keyTok.value,
          keySpan: keyTok.span,
          binding: bindTok.value,
          bindingSpan: bindTok.span,
          shorthand: false,
          span: fieldSpan,
        });
      } else if (keyTok.kind === 'ident') {
        if (LITERAL_KEYWORDS.has(keyTok.value)) {
          this.fail(
            'unexpected token',
            `'${keyTok.value}' cannot be used as a binding name`,
            keyTok.span,
          );
        }
        this.bumpNode(keyTok.span);
        fields.push({
          key: keyTok.value,
          keySpan: keyTok.span,
          binding: keyTok.value,
          bindingSpan: keyTok.span,
          shorthand: true,
          span: keyTok.span,
        });
      } else {
        this.fail(
          'unexpected token',
          "expected ':' after string key in map binding",
          this.peek().span,
        );
      }
      this.skipNewlines();
      if (this.peek().kind === 'op' && this.peek().value === ',') {
        this.advance();
        this.skipNewlines();
      } else {
        break;
      }
    }
    const close = this.expectOp('}');
    const span = mergeSpans(open.span, close.span);
    this.bumpNode(span);
    return { kind: 'MapBinding', fields, span };
  }

  private parseForStmt(): CompactStmt {
    const kw = this.advance();
    let indexBinding:
      { readonly name: string; readonly span: Span } | undefined;
    let binding: ForBinding;

    if (this.peek().kind === 'op' && this.peek().value === '{') {
      binding = this.parseForMapBinding();
    } else {
      const first = this.expectBindingIdent('loop variable');
      if (this.peek().kind === 'op' && this.peek().value === ',') {
        this.advance();
        indexBinding = { name: first.value, span: first.span };
        if (this.peek().kind === 'op' && this.peek().value === '{') {
          binding = this.parseForMapBinding();
        } else {
          const valTok = this.expectBindingIdent('loop value variable');
          binding = {
            kind: 'IdentBinding',
            name: valTok.value,
            span: valTok.span,
          };
        }
      } else {
        binding = {
          kind: 'IdentBinding',
          name: first.value,
          span: first.span,
        };
      }
    }

    this.expectKeyword('in');
    const iterable = this.parseExpression(false);
    let step: CompactExpr | undefined;
    if (this.peek().kind === 'ident' && this.peek().value === 'by') {
      this.advance();
      step = this.parseExpression(false);
    }
    const counting = this.parseOptionalCounting();
    const collecting = this.parseOptionalCollecting();

    // Check duplicate binding names within the same loop header.
    const seen = new Set<string>();
    const checkDup = (name: string, span: Span): void => {
      if (seen.has(name)) {
        this.fail('name clash', `duplicate loop binding name '${name}'`, span);
      }
      seen.add(name);
    };
    if (indexBinding) {
      checkDup(indexBinding.name, indexBinding.span);
    }
    if (binding.kind === 'IdentBinding') {
      checkDup(binding.name, binding.span);
    } else {
      for (const field of binding.fields) {
        checkDup(field.binding, field.bindingSpan);
      }
    }
    if (counting) {
      checkDup(counting.name, counting.nameSpan);
    }
    if (collecting) {
      checkDup(collecting.target, collecting.targetSpan);
    }

    const { body, closeBraceSpan } = this.parseBlock();
    const span = mergeSpans(kw.span, closeBraceSpan);
    this.bumpNode(span);
    return {
      kind: 'ForStmt',
      keywordSpan: kw.span,
      ...(indexBinding ? { indexBinding } : {}),
      binding,
      iterable,
      ...(step ? { step } : {}),
      ...(counting ? { counting } : {}),
      ...(collecting ? { collecting } : {}),
      body,
      closeBraceSpan,
      span,
    };
  }

  private parseWhileOrUntilStmt(kind: 'WhileStmt' | 'UntilStmt'): CompactStmt {
    const kw = this.advance();
    const cond = this.parseExpression(false);
    const counting = this.parseOptionalCounting();
    const collecting = this.parseOptionalCollecting();
    if (counting && collecting && counting.name === collecting.target) {
      this.fail(
        'name clash',
        `duplicate loop binding name '${collecting.target}'`,
        collecting.targetSpan,
      );
    }
    const { body, closeBraceSpan } = this.parseBlock();
    const span = mergeSpans(kw.span, closeBraceSpan);
    this.bumpNode(span);
    return {
      kind,
      keywordSpan: kw.span,
      cond,
      ...(counting ? { counting } : {}),
      ...(collecting ? { collecting } : {}),
      body,
      closeBraceSpan,
      span,
    };
  }

  private parseRepeatStmt(): CompactStmt {
    const kw = this.advance();
    const count = this.parseExpression(false);
    const counting = this.parseOptionalCounting();
    const collecting = this.parseOptionalCollecting();
    if (counting && collecting && counting.name === collecting.target) {
      this.fail(
        'name clash',
        `duplicate loop binding name '${collecting.target}'`,
        collecting.targetSpan,
      );
    }
    const { body, closeBraceSpan } = this.parseBlock();
    const span = mergeSpans(kw.span, closeBraceSpan);
    this.bumpNode(span);
    return {
      kind: 'RepeatStmt',
      keywordSpan: kw.span,
      count,
      ...(counting ? { counting } : {}),
      ...(collecting ? { collecting } : {}),
      body,
      closeBraceSpan,
      span,
    };
  }

  private parseLoopStmt(): CompactStmt {
    const kw = this.advance();
    const counting = this.parseOptionalCounting();
    const collecting = this.parseOptionalCollecting();
    if (counting && collecting && counting.name === collecting.target) {
      this.fail(
        'name clash',
        `duplicate loop binding name '${collecting.target}'`,
        collecting.targetSpan,
      );
    }
    const { body, closeBraceSpan } = this.parseBlock();
    const span = mergeSpans(kw.span, closeBraceSpan);
    this.bumpNode(span);
    return {
      kind: 'LoopStmt',
      keywordSpan: kw.span,
      ...(counting ? { counting } : {}),
      ...(collecting ? { collecting } : {}),
      body,
      closeBraceSpan,
      span,
    };
  }

  private parseAppendOrPrependStmt(
    kind: 'AppendStmt' | 'PrependStmt',
  ): CompactStmt {
    const kw = this.advance();
    let spread = false;
    let spreadSpan: Span | undefined;
    if (this.peek().kind === 'op' && this.peek().value === '...') {
      const dots = this.advance();
      spread = true;
      spreadSpan = dots.span;
    }
    const value = this.parseExpression(false);
    this.expectKeyword('to');
    const targetExpr = this.parsePathAccess(false);
    const target = this.toAssignTarget(targetExpr);
    const span = mergeSpans(kw.span, target.span);
    this.bumpNode(span);
    return {
      kind,
      keywordSpan: kw.span,
      spread,
      ...(spreadSpan ? { spreadSpan } : {}),
      value,
      target,
      span,
    };
  }

  private parseDeleteStmt(): CompactStmt {
    const kw = this.advance();
    const targetExpr = this.parsePathAccess(false);
    const target = this.toAssignTarget(targetExpr);
    const span = mergeSpans(kw.span, target.span);
    this.bumpNode(span);
    return {
      kind: 'DeleteStmt',
      keywordSpan: kw.span,
      target,
      span,
    };
  }

  private toAssignTarget(
    expr: CompactExpr,
    allowTargetRoot = false,
  ): AssignTarget {
    const steps: TargetStep[] = [];
    let cur: CompactExpr = expr;
    for (;;) {
      if (cur.kind === 'NameExpr') {
        steps.reverse();
        return {
          kind: 'AssignTarget',
          root: cur.name,
          rootSpan: cur.span,
          steps,
          span: expr.span,
        };
      }
      if (cur.kind === 'TargetExpr') {
        if (!allowTargetRoot) {
          this.fail(
            'not a container',
            "'the target' can only be written via 'set' (for example: set the target.label = \"Go\")",
            cur.span,
          );
        }
        steps.reverse();
        return {
          kind: 'AssignTarget',
          root: 'target',
          rootSpan: cur.span,
          steps,
          targetRoot: true,
          span: expr.span,
        };
      }
      if (cur.kind === 'MemberExpr') {
        if (cur.optional) {
          this.fail(
            'not a container',
            'optional member access (?.) is not a writable container',
            cur.dotSpan,
          );
        }
        steps.push({
          kind: 'MemberStep',
          property: cur.property,
          propertySpan: cur.propertySpan,
          dotSpan: cur.dotSpan,
          span: cur.span,
        });
        cur = cur.target;
        continue;
      }
      if (cur.kind === 'IndexExpr') {
        steps.push({
          kind: 'IndexStep',
          index: cur.index,
          bracketSpan: cur.bracketSpan,
          span: cur.span,
        });
        cur = cur.target;
        continue;
      }
      if (cur.kind === 'ChunkExpr') {
        steps.push({
          kind: 'ChunkStep',
          chunkKind: cur.chunkKind,
          isSlice: cur.isSlice,
          ...(cur.index ? { index: cur.index } : {}),
          ...(cur.start ? { start: cur.start } : {}),
          ...(cur.end ? { end: cur.end } : {}),
          ...(cur.delimiter ? { delimiter: cur.delimiter } : {}),
          bracketSpan: cur.bracketSpan,
          span: cur.span,
        });
        cur = cur.target;
        continue;
      }
      if (cur.kind === 'PathAccessExpr') {
        steps.push({
          kind: 'PathStep',
          path: cur.path,
          atSpan: cur.atSpan,
          span: cur.span,
        });
        cur = cur.target;
        continue;
      }
      if (cur.kind === 'SliceExpr') {
        this.fail(
          'unsupported syntax',
          'slice writes are not yet supported; slice targets are read-only pending slice-write specification',
          cur.bracketSpan,
        );
      }
      this.fail(
        'not a container',
        'assignment or mutation target must be a variable, member, chunk, path, or bracket path',
        expr.span,
      );
    }
  }

  private parseCallArgs(options: {
    readonly allowLabels: boolean;
    readonly allowSpread: boolean;
  }): { readonly args: readonly CallArg[]; readonly closeSpan: Span } {
    const open = this.expectOp('(');
    return this.enterDepth(open.span, () => {
      const args: CallArg[] = [];
      let hasLabelled: boolean | undefined;
      this.skipNewlines();
      while (!(this.peek().kind === 'op' && this.peek().value === ')')) {
        if (this.peek().kind === 'eof') {
          this.fail(
            'unexpected token',
            "expected ')' to close arguments",
            this.peek().span,
          );
        }
        let spread = false;
        let spreadSpan: Span | undefined;
        let label: string | undefined;
        let labelSpan: Span | undefined;

        if (this.peek().kind === 'op' && this.peek().value === '...') {
          if (!options.allowSpread) {
            this.fail(
              'unsupported syntax',
              'spread arguments (...) are only supported in send',
              this.peek().span,
            );
          }
          if (hasLabelled === true) {
            this.fail(
              'unexpected token',
              'cannot combine spread arguments (...) with labelled arguments',
              this.peek().span,
            );
          }
          const dots = this.advance();
          spread = true;
          spreadSpan = dots.span;
          this.skipNewlines();
        } else if (
          this.peek().kind === 'ident' &&
          this.peek(1).kind === 'op' &&
          this.peek(1).value === ':'
        ) {
          if (!options.allowLabels) {
            this.fail(
              'unsupported syntax',
              'labelled arguments are only supported on call, send, ask, and tell',
              this.peek(1).span,
            );
          }
          if (args.length === 0) {
            this.fail(
              'unexpected token',
              'the first argument cannot carry a label; labels follow the first argument',
              this.peek().span,
            );
          }
          if (args.some(a => a.spread)) {
            this.fail(
              'unexpected token',
              'cannot combine spread arguments (...) with labelled arguments',
              this.peek().span,
            );
          }
          const lbl = this.advance();
          this.advance(); // ':'
          if (!isValidArgumentLabel(lbl.value)) {
            this.fail(
              'unexpected token',
              `'${lbl.value}' is a reserved word and cannot be used as an argument label`,
              lbl.span,
            );
          }
          label = lbl.value;
          labelSpan = lbl.span;
          this.skipNewlines();
        }

        if (args.length > 0 && !spread) {
          const isLabelled = label !== undefined;
          if (hasLabelled === undefined) {
            hasLabelled = isLabelled;
          } else if (hasLabelled !== isLabelled) {
            this.fail(
              'unexpected token',
              'cannot mix labelled and positional arguments after the first argument',
              labelSpan ?? this.peek().span,
            );
          }
        }

        const expr = this.parseExpression(true);
        const argSpan = mergeSpans(
          labelSpan ?? spreadSpan ?? expr.span,
          expr.span,
        );
        this.bumpNode(argSpan);
        args.push({
          expr,
          ...(label ? { label, labelSpan } : {}),
          ...(spread ? { spread: true, spreadSpan } : {}),
          span: argSpan,
        });
        this.skipNewlines();
        if (this.peek().kind === 'op' && this.peek().value === ',') {
          this.advance();
          this.skipNewlines();
        } else {
          break;
        }
      }
      const close = this.expectOp(')');
      return { args, closeSpan: close.span };
    });
  }

  /** Checks whether `(` at `this.pos + offset` closes directly before a statement boundary. */
  private callClosesAtStatementBoundary(openOffset: number): boolean {
    let idx = openOffset;
    let parens = 0;
    for (;;) {
      const t = this.peek(idx);
      if (t.kind === 'eof') {
        return false;
      }
      if (t.kind === 'op' && t.value === '(') {
        parens++;
      } else if (t.kind === 'op' && t.value === ')') {
        parens--;
        if (parens === 0) {
          return this.isStatementBoundary(this.peek(idx + 1));
        }
      }
      idx++;
    }
  }

  private parseCommandCallStmt(
    startSpan: Span,
    wait: boolean,
    resultTarget?: ResultTargetNode,
  ): CompactStmt {
    const kw = this.advance(); // 'call'
    const nameTok = this.expectIdent('handler name');
    if (NORTHTALK_RESERVED.has(nameTok.value)) {
      this.fail(
        'reserved public name',
        `'${nameTok.value}' is a reserved NorthTalk word and cannot name a handler`,
        nameTok.span,
      );
    }
    const { args, closeSpan } = this.parseCallArgs({
      allowLabels: true,
      allowSpread: false,
    });
    const span = mergeSpans(startSpan, closeSpan);
    this.bumpNode(span);
    return {
      kind: 'CommandCallStmt',
      keywordSpan: kw.span,
      name: nameTok.value,
      nameSpan: nameTok.span,
      args,
      wait,
      ...(resultTarget ? { resultTarget } : {}),
      span,
    };
  }

  private parseSendStmt(
    startSpan: Span,
    wait: boolean,
    resultTarget?: ResultTargetNode,
  ): CompactStmt {
    const kw = this.advance(); // 'send'
    let receiver = this.parsePrimary();
    let chainDepth = 0;
    for (;;) {
      const tok = this.peek();
      if (
        tok.kind === 'op' &&
        tok.value === '.' &&
        this.peek(1).kind === 'op' &&
        this.peek(1).value === '('
      ) {
        this.advance(); // '.'
        const openMsg = this.expectOp('(');
        this.skipNewlines();
        const computedMessage = this.parseExpression(true);
        this.skipNewlines();
        const closeMsg = this.expectOp(')');
        const { args, closeSpan } = this.parseCallArgs({
          allowLabels: false,
          allowSpread: true,
        });
        const msgSpan = mergeSpans(openMsg.span, closeMsg.span);
        const span = mergeSpans(startSpan, closeSpan);
        this.bumpNode(span);
        return {
          kind: 'SendStmt',
          keywordSpan: kw.span,
          receiver,
          message: '',
          messageSpan: msgSpan,
          computedMessage,
          args,
          wait,
          ...(resultTarget ? { resultTarget } : {}),
          span,
        };
      }
      if (
        tok.kind === 'op' &&
        tok.value === '.' &&
        this.peek(1).kind === 'ident' &&
        this.peek(2).kind === 'op' &&
        this.peek(2).value === '(' &&
        !this.peek(2).spaceBefore &&
        this.callClosesAtStatementBoundary(2)
      ) {
        this.advance(); // '.'
        const msgTok = this.advance();
        const { args, closeSpan } = this.parseCallArgs({
          allowLabels: true,
          allowSpread: true,
        });
        const span = mergeSpans(startSpan, closeSpan);
        this.bumpNode(span);
        return {
          kind: 'SendStmt',
          keywordSpan: kw.span,
          receiver,
          message: msgTok.value,
          messageSpan: msgTok.span,
          args,
          wait,
          ...(resultTarget ? { resultTarget } : {}),
          span,
        };
      }
      if (
        (tok.kind === 'op' &&
          (tok.value === '[' || tok.value === '.' || tok.value === '?.')) ||
        (tok.kind === 'op' && tok.value === '(' && !tok.spaceBefore)
      ) {
        chainDepth++;
        if (this.depth + chainDepth > this.limits.maxDepth) {
          this.fail(
            'limit exceeded',
            `nesting depth exceeds limit (${this.limits.maxDepth})`,
            tok.span,
          );
        }
        receiver = this.parseSinglePostfixStep(receiver, false);
        continue;
      }
      this.fail(
        'unexpected token',
        "expected '.message(args)' or '.(expr)(args)' in send statement (for example: send target.ping())",
        tok.span,
      );
    }
  }

  private parseAskParts(): {
    readonly args: readonly CallArg[];
    readonly closeSpan: Span;
    readonly grant: string;
    readonly grantSpan: Span;
    readonly keywordSpan: Span;
    readonly operation: string;
    readonly operationSpan: Span;
  } {
    const kw = this.advance(); // 'ask'
    const grantTok = this.expectIdent('grant name');
    this.expectOp('.');
    const opTok = this.expectIdent('operation name');
    const { args, closeSpan } = this.parseCallArgs({
      allowLabels: true,
      allowSpread: false,
    });
    return {
      keywordSpan: kw.span,
      grant: grantTok.value,
      grantSpan: grantTok.span,
      operation: opTok.value,
      operationSpan: opTok.span,
      args,
      closeSpan,
    };
  }

  private parseAskStmt(
    startSpan: Span,
    wait: boolean,
    resultTarget?: ResultTargetNode,
  ): CompactStmt {
    const parts = this.parseAskParts();
    const span = mergeSpans(startSpan, parts.closeSpan);
    this.bumpNode(span);
    return {
      kind: 'AskStmt',
      keywordSpan: parts.keywordSpan,
      grant: parts.grant,
      grantSpan: parts.grantSpan,
      operation: parts.operation,
      operationSpan: parts.operationSpan,
      args: parts.args,
      wait,
      ...(resultTarget ? { resultTarget } : {}),
      span,
    };
  }

  private parseTellStmt(): CompactStmt {
    const kw = this.advance(); // 'tell'
    const grantTok = this.expectIdent('grant name');
    if (this.peek().kind === 'op' && this.peek().value === '{') {
      const open = this.advance();
      return this.enterDepth(open.span, () => {
        const lines: TellOpLine[] = [];
        this.skipNewlines();
        while (!(this.peek().kind === 'op' && this.peek().value === '}')) {
          if (this.peek().kind === 'eof') {
            this.fail(
              'unexpected token',
              "expected '}' to close tell block",
              this.peek().span,
            );
          }
          const lineStart = this.peek().span;
          let resultTarget: ResultTargetNode | undefined;
          if (
            this.peek().kind === 'ident' &&
            !LITERAL_KEYWORDS.has(this.peek().value) &&
            this.peek(1).kind === 'op' &&
            this.peek(1).value === '='
          ) {
            const tTok = this.advance();
            this.advance(); // '='
            resultTarget = { name: tTok.value, span: tTok.span };
          }
          let wait = false;
          if (
            this.peek().kind === 'ident' &&
            this.peek().value === 'wait' &&
            this.peek(1).kind === 'ident'
          ) {
            this.advance();
            wait = true;
          }
          const opTok = this.expectIdent('operation name');
          const { args, closeSpan } = this.parseCallArgs({
            allowLabels: true,
            allowSpread: false,
          });
          const lineSpan = mergeSpans(lineStart, closeSpan);
          this.bumpNode(lineSpan);
          lines.push({
            operation: opTok.value,
            operationSpan: opTok.span,
            args,
            wait,
            ...(resultTarget ? { resultTarget } : {}),
            span: lineSpan,
          });
          if (this.peek().kind === 'op' && this.peek().value === '}') {
            break;
          }
          if (this.peek().kind === 'op' && this.peek().value === ';') {
            this.fail(
              'unsupported syntax',
              'semicolons are not used in Compact; end tell operations with a line break',
              this.peek().span,
            );
          }
          if (this.peek().kind !== 'nl') {
            this.fail(
              'unexpected token',
              `expected line break or '}' after tell operation, found ${this.describe(this.peek())}`,
              this.peek().span,
            );
          }
          this.skipNewlines();
        }
        const close = this.expectOp('}');
        const span = mergeSpans(kw.span, close.span);
        this.bumpNode(span);
        return {
          kind: 'TellBlockStmt',
          keywordSpan: kw.span,
          grant: grantTok.value,
          grantSpan: grantTok.span,
          lines,
          closeBraceSpan: close.span,
          span,
        };
      });
    }
    this.expectOp('.');
    const opTok = this.expectIdent('operation name');
    const { args, closeSpan } = this.parseCallArgs({
      allowLabels: true,
      allowSpread: false,
    });
    const span = mergeSpans(kw.span, closeSpan);
    this.bumpNode(span);
    return {
      kind: 'TellStmt',
      keywordSpan: kw.span,
      grant: grantTok.value,
      grantSpan: grantTok.span,
      operation: opTok.value,
      operationSpan: opTok.span,
      args,
      span,
    };
  }

  private parseSetStmt(): CompactStmt {
    const kw = this.advance(); // 'set'
    const targetExpr = this.parsePostfix(false);
    const target = this.toAssignTarget(targetExpr, true);
    if (target.steps.length === 0) {
      this.fail(
        'not a container',
        'set target must name a Host Object property (for example: set button.label = "Go")',
        target.span,
      );
    }
    const pathStep = target.steps.find(s => s.kind === 'PathStep');
    if (pathStep) {
      this.fail(
        'not a container',
        'set writes Host Object properties and cannot use path access (at)',
        pathStep.atSpan,
      );
    }
    this.expectOp('=');
    const value = this.parseExpression(false);
    const span = mergeSpans(kw.span, value.span);
    this.bumpNode(span);
    return {
      kind: 'SetStmt',
      keywordSpan: kw.span,
      target,
      value,
      span,
    };
  }

  private parseWaitEventPattern(): WaitEventPattern {
    const nameTok = this.expectIdent('event name');
    const { params, closeSpan } = this.parseOnParamList(false);
    const span = mergeSpans(nameTok.span, closeSpan);
    this.bumpNode(span);
    return {
      name: nameTok.value,
      nameSpan: nameTok.span,
      params,
      span,
    };
  }

  private parseWaitStmt(
    startSpan?: Span,
    resultTarget?: ResultTargetNode,
  ): CompactStmt {
    const kw = this.advance(); // 'wait'
    const overallStart = startSpan ?? kw.span;
    const next = this.peek();
    if (next.kind === 'ident') {
      if (
        next.value === 'all' ||
        next.value === 'first' ||
        next.value === 'each'
      ) {
        const mode = next.value;
        this.advance();
        if (
          mode !== 'all' &&
          this.peek().kind === 'ident' &&
          this.peek().value === 'of' &&
          this.peek(1).kind === 'op' &&
          this.peek(1).value === '{'
        ) {
          this.advance();
        }
        const { body, closeBraceSpan } = this.parseBlock();
        const span = mergeSpans(overallStart, closeBraceSpan);
        this.bumpNode(span);
        return {
          kind: 'WaitJoinStmt',
          keywordSpan: kw.span,
          mode,
          body,
          ...(resultTarget ? { resultTarget } : {}),
          closeBraceSpan,
          span,
        };
      }
      if (next.value === 'for') {
        this.advance(); // 'for'
        if (this.peek().kind === 'op' && this.peek().value === '{') {
          const open = this.advance();
          return this.enterDepth(open.span, () => {
            const branches: WaitBlockBranch[] = [];
            this.skipNewlines();
            while (!(this.peek().kind === 'op' && this.peek().value === '}')) {
              if (this.peek().kind === 'eof') {
                this.fail(
                  'unexpected token',
                  "expected '}' to close wait block",
                  this.peek().span,
                );
              }
              const bStart = this.peek().span;
              if (
                this.peek().kind === 'ident' &&
                this.peek().value === 'after'
              ) {
                this.advance(); // 'after'
                const prevInGuard = this.inMatchGuard;
                this.inMatchGuard = true;
                let duration: CompactExpr;
                try {
                  duration = this.parseExpression(false);
                } finally {
                  this.inMatchGuard = prevInGuard;
                }
                const arrowTok = this.expectOp('=>');
                let body: readonly CompactStmt[];
                let endSpan: Span;
                if (this.peek().kind === 'op' && this.peek().value === '{') {
                  const blk = this.parseBlock();
                  body = blk.body;
                  endSpan = blk.closeBraceSpan;
                } else {
                  const stmt = this.parseStatement();
                  body = [stmt];
                  endSpan = stmt.span;
                }
                const bSpan = mergeSpans(bStart, endSpan);
                this.bumpNode(bSpan);
                branches.push({
                  kind: 'WaitAfterBranch',
                  duration,
                  arrowSpan: arrowTok.span,
                  body,
                  span: bSpan,
                });
              } else {
                let from: CompactExpr | undefined;
                if (
                  this.peek().kind === 'ident' &&
                  this.peek().value === 'from'
                ) {
                  this.advance(); // 'from'
                  from = this.parseBinary(1, false);
                  this.expectOp(':');
                }
                const event = this.parseWaitEventPattern();
                let guard: CompactExpr | undefined;
                if (
                  this.peek().kind === 'ident' &&
                  this.peek().value === 'where'
                ) {
                  this.advance();
                  const prevInGuard = this.inMatchGuard;
                  this.inMatchGuard = true;
                  try {
                    guard = this.parseExpression(false);
                  } finally {
                    this.inMatchGuard = prevInGuard;
                  }
                }
                const arrowTok = this.expectOp('=>');
                let body: readonly CompactStmt[];
                let endSpan: Span;
                if (this.peek().kind === 'op' && this.peek().value === '{') {
                  const blk = this.parseBlock();
                  body = blk.body;
                  endSpan = blk.closeBraceSpan;
                } else {
                  const stmt = this.parseStatement();
                  body = [stmt];
                  endSpan = stmt.span;
                }
                const bSpan = mergeSpans(bStart, endSpan);
                this.bumpNode(bSpan);
                branches.push({
                  kind: 'WaitEventBranch',
                  ...(from ? { from } : {}),
                  event,
                  ...(guard ? { guard } : {}),
                  arrowSpan: arrowTok.span,
                  body,
                  span: bSpan,
                });
              }
              if (this.peek().kind === 'op' && this.peek().value === '}') {
                break;
              }
              if (this.peek().kind === 'op' && this.peek().value === ';') {
                this.fail(
                  'unsupported syntax',
                  'semicolons are not used in Compact; end wait branches with a line break',
                  this.peek().span,
                );
              }
              if (this.peek().kind !== 'nl') {
                this.fail(
                  'unexpected token',
                  `expected line break or '}' after wait branch, found ${this.describe(this.peek())}`,
                  this.peek().span,
                );
              }
              this.skipNewlines();
            }
            const close = this.expectOp('}');
            const span = mergeSpans(overallStart, close.span);
            this.bumpNode(span);
            return {
              kind: 'WaitBlockStmt',
              keywordSpan: kw.span,
              branches,
              ...(resultTarget ? { resultTarget } : {}),
              closeBraceSpan: close.span,
              span,
            };
          });
        }
        return this.parseWaitEventRest(
          kw,
          overallStart,
          undefined,
          resultTarget,
        );
      }
      if (
        next.value === 'from' &&
        (resultTarget !== undefined || this.hasTopLevelKeywordOnLine(1, 'for'))
      ) {
        this.advance(); // 'from'
        const from = this.parseExpression(false);
        this.expectKeyword('for');
        return this.parseWaitEventRest(kw, overallStart, from, resultTarget);
      }
      if (next.value === 'send') {
        return this.parseSendStmt(overallStart, true, resultTarget);
      }
      if (next.value === 'ask') {
        return this.parseAskStmt(overallStart, true, resultTarget);
      }
      if (next.value === 'call') {
        return this.parseCommandCallStmt(overallStart, true, resultTarget);
      }
    }
    const duration = this.parseExpression(false);
    const span = mergeSpans(kw.span, duration.span);
    this.bumpNode(span);
    return {
      kind: 'WaitStmt',
      keywordSpan: kw.span,
      duration,
      span,
    };
  }

  private parseWaitEventRest(
    kw: Token,
    overallStart: Span,
    from: CompactExpr | undefined,
    resultTarget?: ResultTargetNode,
  ): CompactStmt {
    const event = this.parseWaitEventPattern();
    let timeout: CompactExpr | undefined;
    let guard: CompactExpr | undefined;
    if (this.peek().kind === 'ident' && this.peek().value === 'or') {
      this.advance();
      timeout = this.parseExpression(false);
    }
    if (this.peek().kind === 'ident' && this.peek().value === 'where') {
      this.advance();
      guard = this.parseExpression(false);
    }
    const endSpan = guard?.span ?? timeout?.span ?? event.span;
    const span = mergeSpans(overallStart, endSpan);
    this.bumpNode(span);
    return {
      kind: 'WaitEventStmt',
      keywordSpan: kw.span,
      ...(from ? { from } : {}),
      event,
      ...(timeout ? { timeout } : {}),
      ...(guard ? { guard } : {}),
      ...(resultTarget ? { resultTarget } : {}),
      span,
    };
  }

  /**
   * Scans forward from `startOffset` on the current logical line (tracking
   * balanced `()`, `[]`, `{}`) and returns true if `keyword` appears at depth 0
   * before a statement boundary (`nl`, `eof`, `;`, or unmatched `}`).
   */
  private hasTopLevelKeywordOnLine(
    startOffset: number,
    keyword: string,
  ): boolean {
    let idx = startOffset;
    let paren = 0;
    let bracket = 0;
    let brace = 0;
    while (true) {
      const t = this.peek(idx);
      if (t.kind === 'eof') {
        return false;
      }
      if (paren === 0 && bracket === 0 && brace === 0) {
        if (t.kind === 'ident' && t.value === keyword) {
          return true;
        }
        if (
          t.kind === 'nl' ||
          (t.kind === 'op' && (t.value === ';' || t.value === '}'))
        ) {
          return false;
        }
      }
      if (t.kind === 'op') {
        if (t.value === '(') {
          paren++;
        } else if (t.value === ')') {
          if (paren === 0) {
            return false;
          }
          paren--;
        } else if (t.value === '[') {
          bracket++;
        } else if (t.value === ']') {
          if (bracket === 0) {
            return false;
          }
          bracket--;
        } else if (t.value === '{') {
          brace++;
        } else if (t.value === '}') {
          brace--;
        }
      }
      idx++;
    }
  }

  /**
   * Returns true when `timeout` at `this.pos` begins a `timeout <expr> { ... }`
   * block rather than a variable assignment (`timeout = ...`) or call (`timeout(x)`).
   */
  private isTimeoutBlockStart(): boolean {
    const next = this.peek(1);
    if (
      this.isStatementBoundary(next) ||
      (next.kind === 'op' && ASSIGN_OPS.has(next.value as AssignOp))
    ) {
      return false;
    }
    let idx = 1;
    let paren = 0;
    let bracket = 0;
    let brace = 0;
    while (true) {
      const t = this.peek(idx);
      if (t.kind === 'eof') {
        return false;
      }
      if (paren === 0 && bracket === 0 && brace === 0) {
        if (t.kind === 'op' && t.value === '{') {
          return idx > 1;
        }
        if (
          t.kind === 'nl' ||
          (t.kind === 'op' && (t.value === ';' || t.value === '}'))
        ) {
          return false;
        }
      }
      if (t.kind === 'op') {
        if (t.value === '(') {
          paren++;
        } else if (t.value === ')') {
          if (paren === 0) {
            return false;
          }
          paren--;
        } else if (t.value === '[') {
          bracket++;
        } else if (t.value === ']') {
          if (bracket === 0) {
            return false;
          }
          bracket--;
        } else if (t.value === '{') {
          brace++;
        } else if (t.value === '}') {
          brace--;
        }
      }
      idx++;
    }
  }

  private parseTimeoutBlockStmt(): CompactStmt {
    const firstKw = this.advance(); // 'timeout' or 'with'
    let keywordSpan = firstKw.span;
    if (firstKw.value === 'with') {
      const tKw = this.expectKeyword('timeout');
      keywordSpan = mergeSpans(firstKw.span, tKw.span);
      if (this.peek().kind === 'ident' && this.peek().value === 'of') {
        const ofKw = this.advance();
        keywordSpan = mergeSpans(firstKw.span, ofKw.span);
      }
    }
    const duration = this.parseExpression(false);
    const { body, closeBraceSpan } = this.parseBlock();
    const span = mergeSpans(firstKw.span, closeBraceSpan);
    this.bumpNode(span);
    return {
      kind: 'TimeoutBlockStmt',
      keywordSpan,
      duration,
      body,
      closeBraceSpan,
      span,
    };
  }

  private isCatchMapPattern(): boolean {
    if (!(this.peek().kind === 'op' && this.peek().value === '{')) {
      return false;
    }
    let idx = 1;
    let depth = 1;
    while (depth > 0) {
      const t = this.peek(idx);
      if (t.kind === 'eof') {
        return false;
      }
      if (t.kind === 'op' && t.value === '{') {
        depth++;
      } else if (t.kind === 'op' && t.value === '}') {
        depth--;
      }
      idx++;
    }
    const after = this.peek(idx);
    return (
      (after.kind === 'op' && after.value === '{') ||
      (after.kind === 'ident' &&
        (after.value === 'where' || after.value === 'as'))
    );
  }

  private parseTryStmt(): CompactStmt {
    const kw = this.advance(); // 'try'
    const tryBlk = this.parseBlock();
    const offers: OfferClause[] = [];
    const catches: CatchClause[] = [];
    let finallyBody: readonly CompactStmt[] | undefined;
    let finallyKeywordSpan: Span | undefined;
    let finallyCloseBraceSpan: Span | undefined;
    let lastClose = tryBlk.closeBraceSpan;

    for (;;) {
      let look = 0;
      while (this.peek(look).kind === 'nl') {
        look++;
      }
      const next = this.peek(look);
      if (next.kind !== 'ident') {
        break;
      }
      if (next.value === 'offer') {
        if (catches.length > 0 || finallyBody !== undefined) {
          this.fail(
            'unexpected token',
            "'offer' clauses must appear before 'recover', 'catch', and 'finally' clauses",
            next.span,
          );
        }
        this.pos += look;
        const oKw = this.advance();
        const nameTok = this.expectBindingIdent('offer name');
        const params: { readonly name: string; readonly span: Span }[] = [];
        if (this.peek().kind === 'op' && this.peek().value === '(') {
          this.advance();
          this.skipNewlines();
          while (!(this.peek().kind === 'op' && this.peek().value === ')')) {
            if (this.peek().kind === 'eof') {
              this.fail(
                'unexpected token',
                "expected ')' to close offer parameters",
                this.peek().span,
              );
            }
            const pTok = this.expectBindingIdent('offer parameter name');
            params.push({ name: pTok.value, span: pTok.span });
            this.skipNewlines();
            if (this.peek().kind === 'op' && this.peek().value === ',') {
              this.advance();
              this.skipNewlines();
            } else {
              break;
            }
          }
          this.expectOp(')');
        }
        const blk = this.parseBlock();
        const oSpan = mergeSpans(oKw.span, blk.closeBraceSpan);
        this.bumpNode(oSpan);
        offers.push({
          keywordSpan: oKw.span,
          name: nameTok.value,
          nameSpan: nameTok.span,
          params,
          body: blk.body,
          closeBraceSpan: blk.closeBraceSpan,
          span: oSpan,
        });
        lastClose = blk.closeBraceSpan;
        continue;
      }
      if (next.value === 'recover' || next.value === 'catch') {
        if (finallyBody !== undefined) {
          this.fail(
            'unexpected token',
            `'${next.value}' clauses must appear before 'finally'`,
            next.span,
          );
        }
        this.pos += look;
        const cKw = this.advance();
        const beforeUnwind = next.value === 'recover';
        const pattern: CompactPattern =
          (this.peek().kind === 'op' &&
            this.peek().value === '{' &&
            !this.isCatchMapPattern()) ||
          (this.peek().kind === 'ident' && this.peek().value === 'where')
            ? { kind: 'WildcardPattern', span: cKw.span }
            : this.parsePattern();
        let guard: CompactExpr | undefined;
        if (this.peek().kind === 'ident' && this.peek().value === 'where') {
          this.advance();
          guard = this.parseExpression(false);
        }
        const blk = this.parseBlock();
        const cSpan = mergeSpans(cKw.span, blk.closeBraceSpan);
        this.bumpNode(cSpan);
        catches.push({
          keywordSpan: cKw.span,
          ...(beforeUnwind ? { beforeUnwind: true } : {}),
          pattern,
          ...(guard ? { guard } : {}),
          body: blk.body,
          closeBraceSpan: blk.closeBraceSpan,
          span: cSpan,
        });
        lastClose = blk.closeBraceSpan;
        continue;
      }
      if (next.value === 'finally') {
        if (finallyBody !== undefined) {
          this.fail(
            'unexpected token',
            "duplicate 'finally' clause in try statement",
            next.span,
          );
        }
        this.pos += look;
        const fKw = this.advance();
        const blk = this.parseBlock();
        finallyKeywordSpan = fKw.span;
        finallyBody = blk.body;
        finallyCloseBraceSpan = blk.closeBraceSpan;
        lastClose = blk.closeBraceSpan;
        break;
      }
      break;
    }

    const span = mergeSpans(kw.span, lastClose);
    this.bumpNode(span);
    return {
      kind: 'TryStmt',
      keywordSpan: kw.span,
      body: tryBlk.body,
      offers,
      catches,
      ...(finallyBody !== undefined
        ? { finallyBody, finallyKeywordSpan, finallyCloseBraceSpan }
        : {}),
      closeBraceSpan: lastClose,
      span,
    };
  }

  private parseChooseOfferStmt(): CompactStmt {
    const kw = this.advance(); // 'choose'
    if (
      this.peek().kind === 'ident' &&
      this.peek().value === 'offer' &&
      this.peek(1).kind === 'ident'
    ) {
      this.advance();
    }
    const nameTok = this.expectBindingIdent('offer name');
    const args: CompactExpr[] = [];
    let hasParens = false;
    let endSpan = nameTok.span;
    if (this.peek().kind === 'op' && this.peek().value === '(') {
      hasParens = true;
      const open = this.advance();
      this.enterDepth(open.span, () => {
        this.skipNewlines();
        while (!(this.peek().kind === 'op' && this.peek().value === ')')) {
          if (this.peek().kind === 'eof') {
            this.fail(
              'unexpected token',
              "expected ')' to close offer arguments",
              this.peek().span,
            );
          }
          args.push(this.parseExpression(true));
          this.skipNewlines();
          if (this.peek().kind === 'op' && this.peek().value === ',') {
            this.advance();
            this.skipNewlines();
          } else {
            break;
          }
        }
        const close = this.expectOp(')');
        endSpan = close.span;
      });
    }
    const span = mergeSpans(kw.span, endSpan);
    this.bumpNode(span);
    return {
      kind: 'ChooseOfferStmt',
      keywordSpan: kw.span,
      name: nameTok.value,
      nameSpan: nameTok.span,
      args,
      hasParens,
      span,
    };
  }

  private parsePassStmt(): CompactStmt {
    const kw = this.advance(); // 'pass'
    if (this.isStatementBoundary(this.peek())) {
      this.bumpNode(kw.span);
      return { kind: 'PassStmt', keywordSpan: kw.span, span: kw.span };
    }
    if (
      this.peek().kind === 'ident' &&
      this.peek().value === 'any' &&
      this.peek(1).kind === 'ident' &&
      this.peek(1).value === 'message'
    ) {
      this.advance();
      const msgTok = this.advance();
      const span = mergeSpans(kw.span, msgTok.span);
      this.bumpNode(span);
      return {
        kind: 'PassStmt',
        keywordSpan: kw.span,
        fallback: true,
        span,
      };
    }
    const msgTok = this.expectIdent('message name');
    const labels: { readonly name: string; readonly span: Span }[] = [];
    let endSpan = msgTok.span;
    while (this.peek().kind === 'ident') {
      const lTok = this.advance();
      if (!isValidArgumentLabel(lTok.value)) {
        this.fail(
          'unexpected token',
          `'${lTok.value}' is not a valid argument label in pass`,
          lTok.span,
        );
      }
      labels.push({ name: lTok.value, span: lTok.span });
      endSpan = lTok.span;
    }
    const span = mergeSpans(kw.span, endSpan);
    this.bumpNode(span);
    return {
      kind: 'PassStmt',
      keywordSpan: kw.span,
      message: msgTok.value,
      messageSpan: msgTok.span,
      ...(labels.length > 0 ? { labels } : {}),
      span,
    };
  }

  private parseVetoStmt(): CompactStmt {
    const kw = this.advance(); // 'veto'
    if (this.isStatementBoundary(this.peek())) {
      this.bumpNode(kw.span);
      return { kind: 'VetoStmt', keywordSpan: kw.span, span: kw.span };
    }
    const value = this.parseExpression(false);
    const span = mergeSpans(kw.span, value.span);
    this.bumpNode(span);
    return {
      kind: 'VetoStmt',
      keywordSpan: kw.span,
      value,
      span,
    };
  }

  private isVerbStart(verb: string): boolean {
    const next = this.peek(1);
    if (
      next.kind === 'op' &&
      (ASSIGN_OPS.has(next.value as AssignOp) || next.value === '(')
    ) {
      return false;
    }
    if (this.isStatementBoundary(next)) {
      return false;
    }
    if (verb === 'ask') {
      return (
        next.kind === 'ident' &&
        this.peek(2).kind === 'op' &&
        this.peek(2).value === '.'
      );
    }
    if (verb === 'tell') {
      return (
        next.kind === 'ident' &&
        this.peek(2).kind === 'op' &&
        (this.peek(2).value === '.' || this.peek(2).value === '{')
      );
    }
    if (verb === 'call') {
      return (
        next.kind === 'ident' &&
        this.peek(2).kind === 'op' &&
        this.peek(2).value === '('
      );
    }
    if (verb === 'choose') {
      return next.kind === 'ident';
    }
    if (verb === 'timeout') {
      return !(
        next.kind === 'op' &&
        (next.value === '.' || next.value === '?.' || next.value === '[')
      );
    }
    return true;
  }

  private parseStatement(): CompactStmt {
    const tok = this.peek();
    if (tok.kind === 'op' && tok.value === ';') {
      this.fail(
        'unsupported syntax',
        'semicolons are not used in Compact',
        tok.span,
      );
    }
    if (tok.kind === 'ident') {
      // Bare-variable Result Target: `x = wait ...`, `x = ask ...`, `x = call ...`, `x = send ...`.
      if (
        !LITERAL_KEYWORDS.has(tok.value) &&
        this.peek(1).kind === 'op' &&
        this.peek(1).value === '=' &&
        this.peek(2).kind === 'ident' &&
        RESULT_CALL_VERBS.has(this.peek(2).value)
      ) {
        const verb = this.peek(2).value;
        const afterVerb = this.peek(3);
        const isResultCall =
          (verb === 'wait' &&
            afterVerb.kind === 'ident' &&
            (afterVerb.value === 'send' ||
              afterVerb.value === 'ask' ||
              afterVerb.value === 'call' ||
              afterVerb.value === 'all' ||
              afterVerb.value === 'first' ||
              afterVerb.value === 'each' ||
              afterVerb.value === 'for' ||
              afterVerb.value === 'from')) ||
          (verb === 'ask' &&
            afterVerb.kind === 'ident' &&
            this.peek(4).kind === 'op' &&
            this.peek(4).value === '.') ||
          (verb === 'call' &&
            afterVerb.kind === 'ident' &&
            this.peek(4).kind === 'op' &&
            this.peek(4).value === '(') ||
          (verb === 'send' &&
            afterVerb.kind !== 'op' &&
            !this.isStatementBoundary(afterVerb));
        if (isResultCall) {
          const savedPos = this.pos;
          const targetTok = this.advance();
          const eqTok = this.advance();
          const resultTarget: ResultTargetNode = {
            name: targetTok.value,
            span: targetTok.span,
          };
          if (verb === 'wait') {
            return this.parseWaitStmt(targetTok.span, resultTarget);
          }
          if (verb === 'send') {
            return this.parseSendStmt(targetTok.span, false, resultTarget);
          }
          if (verb === 'call') {
            return this.parseCommandCallStmt(
              targetTok.span,
              false,
              resultTarget,
            );
          }
          // `x = ask g.op(...)`: standalone Result Target only if the call
          // ends the statement; if followed by an operator (e.g. `+ 1`),
          // rewind and parse as an ordinary assignment with embedded `AskExpr`.
          const askStmt = this.parseAskStmt(
            targetTok.span,
            false,
            resultTarget,
          );
          if (this.isStatementBoundary(this.peek())) {
            return askStmt;
          }
          this.pos = savedPos;
          void eqTok;
        }
      }

      switch (tok.value) {
        case 'try':
          if (this.peek(1).kind === 'op' && this.peek(1).value === '{') {
            return this.parseTryStmt();
          }
          break;
        case 'choose':
          if (this.isVerbStart('choose')) {
            return this.parseChooseOfferStmt();
          }
          break;
        case 'pass': {
          const next = this.peek(1);
          if (this.isStatementBoundary(next) || next.kind === 'ident') {
            return this.parsePassStmt();
          }
          break;
        }
        case 'veto': {
          const next = this.peek(1);
          if (!(next.kind === 'op' && ASSIGN_OPS.has(next.value as AssignOp))) {
            return this.parseVetoStmt();
          }
          break;
        }
        case 'timeout':
          if (this.isTimeoutBlockStart()) {
            return this.parseTimeoutBlockStmt();
          }
          break;
        case 'with':
          if (
            this.peek(1).kind === 'ident' &&
            this.peek(1).value === 'timeout'
          ) {
            return this.parseTimeoutBlockStmt();
          }
          break;
        case 'if':
          return this.parseIfStmt();
        case 'else':
          return this.fail(
            'unexpected token',
            "'else' without matching 'if'",
            tok.span,
          );
        case 'for':
          return this.parseForStmt();
        case 'while':
          return this.parseWhileOrUntilStmt('WhileStmt');
        case 'until':
          return this.parseWhileOrUntilStmt('UntilStmt');
        case 'repeat':
          return this.parseRepeatStmt();
        case 'loop':
          return this.parseLoopStmt();
        case 'break': {
          const kw = this.advance();
          this.bumpNode(kw.span);
          return { kind: 'BreakStmt', span: kw.span };
        }
        case 'continue': {
          const kw = this.advance();
          this.bumpNode(kw.span);
          return { kind: 'ContinueStmt', span: kw.span };
        }
        case 'append':
          return this.parseAppendOrPrependStmt('AppendStmt');
        case 'prepend':
          return this.parseAppendOrPrependStmt('PrependStmt');
        case 'delete':
          return this.parseDeleteStmt();
        case 'let':
          return this.parseLetStmt();
        case 'match':
          return this.parseMatchStmt();
        case 'replace':
          if (this.isReplaceStart()) {
            return this.parseReplaceStmt();
          }
          break;
        case 'call':
          if (this.isVerbStart('call')) {
            return this.parseCommandCallStmt(tok.span, false);
          }
          break;
        case 'send':
          if (this.isVerbStart('send')) {
            return this.parseSendStmt(tok.span, false);
          }
          break;
        case 'ask':
          if (this.isVerbStart('ask')) {
            return this.parseAskStmt(tok.span, false);
          }
          break;
        case 'tell':
          if (this.isVerbStart('tell')) {
            return this.parseTellStmt();
          }
          break;
        case 'set':
          if (this.isVerbStart('set')) {
            return this.parseSetStmt();
          }
          break;
        case 'wait':
          if (this.isVerbStart('wait')) {
            return this.parseWaitStmt();
          }
          break;
        case 'return': {
          const kw = this.advance();
          const after = this.peek();
          if (this.isStatementBoundary(after)) {
            this.bumpNode(kw.span);
            return { kind: 'ReturnStmt', keywordSpan: kw.span, span: kw.span };
          }
          if (after.kind === 'op' && after.value === ';') {
            this.fail(
              'unsupported syntax',
              'semicolons are not used in Compact',
              after.span,
            );
          }
          const value = this.parseExpression(false);
          const span = mergeSpans(kw.span, value.span);
          this.bumpNode(span);
          return { kind: 'ReturnStmt', keywordSpan: kw.span, value, span };
        }
        case 'throw': {
          const kw = this.advance();
          const value = this.parseExpression(false);
          const span = mergeSpans(kw.span, value.span);
          this.bumpNode(span);
          return { kind: 'ThrowStmt', keywordSpan: kw.span, value, span };
        }
        case 'say':
          if (this.peek(1).kind === 'op' && this.peek(1).value === '(') {
            const kw = this.advance();
            this.expectOp('(');
            this.skipNewlines();
            if (this.peek().kind === 'op' && this.peek().value === ')') {
              this.fail(
                'unexpected token',
                'say() requires an argument',
                this.peek().span,
              );
            }
            const arg = this.parseExpression(true);
            this.skipNewlines();
            const close = this.expectOp(')');
            const span = mergeSpans(kw.span, close.span);
            this.bumpNode(span);
            return { kind: 'SayStmt', keywordSpan: kw.span, arg, span };
          }
          break;
        default:
          break;
      }
    }

    // Parse an expression; it must either be an assignment LHS or a call statement.
    const expr = this.parseExpression(false);
    const afterExpr = this.peek();
    if (
      afterExpr.kind === 'op' &&
      ASSIGN_OPS.has(afterExpr.value as AssignOp)
    ) {
      const target = this.toAssignTarget(expr);
      const opTok = this.advance();
      const value = this.parseExpression(false);
      if (
        opTok.value === '=' &&
        target.steps.length === 0 &&
        !target.targetRoot &&
        value.kind === 'CallExpr' &&
        this.peek().kind === 'ident' &&
        this.peek().value === 'and' &&
        this.peek(1).kind === 'ident' &&
        this.peek(1).value === 'wait'
      ) {
        this.advance(); // 'and'
        const waitTok = this.advance(); // 'wait'
        const span = mergeSpans(target.span, waitTok.span);
        this.bumpNode(span);
        return {
          kind: 'CallStmt',
          call: value,
          resultTarget: { name: target.root, span: target.rootSpan },
          wait: true,
          waitKeywordSpan: waitTok.span,
          span,
        };
      }
      const span = mergeSpans(target.span, value.span);
      this.bumpNode(span);
      return {
        kind: 'AssignStmt',
        target,
        op: opTok.value as AssignOp,
        opSpan: opTok.span,
        value,
        span,
      };
    }

    if (expr.kind === 'CallExpr') {
      if (
        this.peek().kind === 'ident' &&
        this.peek().value === 'and' &&
        this.peek(1).kind === 'ident' &&
        this.peek(1).value === 'wait'
      ) {
        this.advance(); // 'and'
        const waitTok = this.advance(); // 'wait'
        const span = mergeSpans(expr.span, waitTok.span);
        this.bumpNode(span);
        return {
          kind: 'CallStmt',
          call: expr,
          wait: true,
          waitKeywordSpan: waitTok.span,
          span,
        };
      }
      this.bumpNode(expr.span);
      return { kind: 'CallStmt', call: expr, span: expr.span };
    }

    this.fail(
      'unsupported syntax',
      'bare expression statements other than calls and say(...) are not supported',
      expr.span,
    );
  }

  parseSingleExpr(): CompactExpr {
    this.skipNewlines();
    const expr = this.parseExpression(true);
    this.skipNewlines();
    if (this.peek().kind !== 'eof') {
      this.fail(
        'unexpected token',
        `unexpected ${this.describe(this.peek())} in expression`,
        this.peek().span,
      );
    }
    return expr;
  }

  /** Checks whether `(` at `this.pos` begins a lambda parameter list `(...) =>`. */
  private isLambdaParenList(): boolean {
    if (!(this.peek().kind === 'op' && this.peek().value === '(')) {
      return false;
    }
    let idx = 1;
    const skipNl = (): void => {
      while (this.peek(idx).kind === 'nl') {
        idx++;
      }
    };
    skipNl();
    if (this.peek(idx).kind === 'op' && this.peek(idx).value === ')') {
      idx++;
      return this.peek(idx).kind === 'op' && this.peek(idx).value === '=>';
    }
    for (;;) {
      const param = this.peek(idx);
      if (param.kind !== 'ident' || LITERAL_KEYWORDS.has(param.value)) {
        return false;
      }
      idx++;
      skipNl();
      const sep = this.peek(idx);
      if (sep.kind === 'op' && sep.value === ',') {
        idx++;
        skipNl();
        if (this.peek(idx).kind === 'op' && this.peek(idx).value === ')') {
          idx++;
          return this.peek(idx).kind === 'op' && this.peek(idx).value === '=>';
        }
        continue;
      }
      if (sep.kind === 'op' && sep.value === ')') {
        idx++;
        return this.peek(idx).kind === 'op' && this.peek(idx).value === '=>';
      }
      return false;
    }
  }

  private parseLambdaBody(
    params: readonly ParamNode[],
    startSpan: Span,
    arrowSpan: Span,
    ignoreNewlines: boolean,
  ): CompactExpr {
    return this.enterDepth(arrowSpan, () => {
      if (this.peek().kind === 'op' && this.peek().value === '{') {
        const { body, closeBraceSpan } = this.parseBlock();
        const span = mergeSpans(startSpan, closeBraceSpan);
        this.bumpNode(span);
        return this.recordExpr(
          {
            kind: 'LambdaExpr',
            params,
            arrowSpan,
            body: { kind: 'block', stmts: body, closeBraceSpan },
            span,
          },
          0,
        );
      }
      const expr = this.parseExpression(ignoreNewlines);
      const span = mergeSpans(startSpan, expr.span);
      this.bumpNode(span);
      return this.recordExpr(
        {
          kind: 'LambdaExpr',
          params,
          arrowSpan,
          body: { kind: 'expr', expr },
          span,
        },
        this.heightOf(expr),
      );
    });
  }

  private parseExpression(ignoreNewlines: boolean): CompactExpr {
    if (ignoreNewlines) {
      this.skipNewlines();
    }

    // Single-parameter unparenthesised lambda: `x => expr` or `x => { ... }`.
    const tok = this.peek();
    if (
      tok.kind === 'ident' &&
      !LITERAL_KEYWORDS.has(tok.value) &&
      !STATEMENT_KEYWORDS.has(tok.value) &&
      this.peek(1).kind === 'op' &&
      this.peek(1).value === '=>'
    ) {
      const paramTok = this.advance();
      const arrowTok = this.advance();
      this.bumpNode(paramTok.span);
      const param: ParamNode = {
        kind: 'Param',
        name: paramTok.value,
        span: paramTok.span,
      };
      return this.parseLambdaBody(
        [param],
        paramTok.span,
        arrowTok.span,
        ignoreNewlines,
      );
    }

    // Parenthesised lambda: `() => ...`, `(a, b) => ...`.
    if (!this.inMatchGuard && this.isLambdaParenList()) {
      const open = this.advance();
      const params: ParamNode[] = [];
      this.skipNewlines();
      while (!(this.peek().kind === 'op' && this.peek().value === ')')) {
        const paramTok = this.expectBindingIdent('lambda parameter');
        this.bumpNode(paramTok.span);
        params.push({
          kind: 'Param',
          name: paramTok.value,
          span: paramTok.span,
        });
        this.skipNewlines();
        if (this.peek().kind === 'op' && this.peek().value === ',') {
          this.advance();
          this.skipNewlines();
        } else {
          break;
        }
      }
      this.expectOp(')');
      const arrowTok = this.expectOp('=>');
      return this.parseLambdaBody(
        params,
        open.span,
        arrowTok.span,
        ignoreNewlines,
      );
    }

    const cond = this.parseBinary(1, ignoreNewlines);
    if (ignoreNewlines) {
      this.skipNewlines();
    }
    if (this.peek().kind === 'op' && this.peek().value === '?') {
      const qTok = this.advance();
      const condHeight = this.heightOf(cond);
      return this.enterDepth(qTok.span, () => {
        this.skipNewlines();
        const thenExpr = this.parseExpression(true);
        this.skipNewlines();
        const colonTok = this.expectOp(':');
        this.skipNewlines();
        const elseExpr = this.parseExpression(ignoreNewlines);
        const span = mergeSpans(cond.span, elseExpr.span);
        this.bumpNode(span);
        return this.recordExpr(
          {
            kind: 'TernaryExpr',
            cond,
            questionSpan: qTok.span,
            thenExpr,
            colonSpan: colonTok.span,
            elseExpr,
            span,
          },
          Math.max(
            condHeight,
            this.heightOf(thenExpr),
            this.heightOf(elseExpr),
          ),
        );
      });
    }
    return cond;
  }

  private parseBinary(minPrec: number, ignoreNewlines: boolean): CompactExpr {
    if (ignoreNewlines) {
      this.skipNewlines();
    }
    let left = this.parseUnary(ignoreNewlines);
    let chainDepth = 0;

    for (;;) {
      if (ignoreNewlines) {
        this.skipNewlines();
      }
      const tok = this.peek();

      if (!this.inMatchGuard && tok.kind === 'op' && tok.value === '=>') {
        this.fail(
          'unexpected token',
          "expected a parameter list before '=>'",
          tok.span,
        );
      }
      if (tok.kind === 'ident' && tok.value === 'is') {
        const prec = 5;
        if (prec < minPrec) {
          break;
        }
        const opTok = this.advance();
        let negated = false;
        if (this.peek().kind === 'ident' && this.peek().value === 'not') {
          this.advance();
          negated = true;
        }
        const shape = this.parseParamShapeRef();
        const span = mergeSpans(left.span, shape.span);
        this.bumpNode(span);
        left = this.recordExpr(
          {
            kind: 'IsExpr',
            expr: left,
            opSpan: opTok.span,
            shape,
            ...(negated ? { negated: true } : {}),
            span,
          },
          this.heightOf(left),
        );
        continue;
      }
      if (
        tok.kind === 'ident' &&
        tok.value === 'can' &&
        this.peek(1).kind === 'ident' &&
        this.peek(1).value === 'be'
      ) {
        const prec = 5;
        if (prec < minPrec) {
          break;
        }
        const canTok = this.advance();
        const beTok = this.advance();
        if (
          this.peek().kind === 'ident' &&
          (this.peek().value === 'a' || this.peek().value === 'an') &&
          this.peek(1).kind === 'ident' &&
          !INFIX_WORD_OPS.has(this.peek(1).value) &&
          this.peek(1).value !== 'ignoring'
        ) {
          this.advance();
        }
        const shape = this.parseParamShapeRef();
        const span = mergeSpans(left.span, shape.span);
        this.bumpNode(span);
        left = this.recordExpr(
          {
            kind: 'CanBeExpr',
            expr: left,
            opSpan: mergeSpans(canTok.span, beTok.span),
            shape,
            span,
          },
          this.heightOf(left),
        );
        continue;
      }
      if (tok.kind === 'ident' && tok.value === 'matches') {
        const prec = 5;
        if (prec < minPrec) {
          break;
        }
        const opTok = this.advance();
        this.skipNewlines();
        const pattern = this.enterDepth(opTok.span, () =>
          this.parseBinary(prec + 1, ignoreNewlines),
        );
        let ignoringCase = false;
        let endSpan = pattern.span;
        if (
          this.peek().kind === 'ident' &&
          this.peek().value === 'ignoring' &&
          this.peek(1).kind === 'ident' &&
          this.peek(1).value === 'case'
        ) {
          this.advance();
          const caseTok = this.advance();
          ignoringCase = true;
          endSpan = caseTok.span;
        }
        const span = mergeSpans(left.span, endSpan);
        this.bumpNode(span);
        left = this.recordExpr(
          {
            kind: 'MatchesExpr',
            target: left,
            opSpan: opTok.span,
            pattern,
            ...(ignoringCase ? { ignoringCase: true } : {}),
            span,
          },
          Math.max(this.heightOf(left), this.heightOf(pattern)),
        );
        continue;
      }

      let op: BinaryOp | '..' | null = null;
      let multiWord = false;
      if (
        tok.kind === 'ident' &&
        tok.value === 'not' &&
        this.peek(1).kind === 'ident' &&
        this.peek(1).value === 'in'
      ) {
        op = 'not in';
        multiWord = true;
      } else if (
        tok.kind === 'ident' &&
        tok.value === 'begins' &&
        this.peek(1).kind === 'ident' &&
        this.peek(1).value === 'with'
      ) {
        op = 'begins with';
        multiWord = true;
      } else if (
        tok.kind === 'ident' &&
        tok.value === 'ends' &&
        this.peek(1).kind === 'ident' &&
        this.peek(1).value === 'with'
      ) {
        op = 'ends with';
        multiWord = true;
      } else if (
        tok.kind === 'ident' &&
        tok.value === 'comes' &&
        this.peek(1).kind === 'ident' &&
        (this.peek(1).value === 'before' || this.peek(1).value === 'after')
      ) {
        op = this.peek(1).value === 'before' ? 'comes before' : 'comes after';
        multiWord = true;
      } else {
        op = isBinaryOpToken(tok);
      }
      if (op === null) {
        break;
      }
      const prec = BINARY_PRECEDENCE.get(op)!;
      if (prec < minPrec) {
        break;
      }
      chainDepth++;
      const leftHeight = this.heightOf(left);
      if (
        this.depth + Math.max(chainDepth, leftHeight + 1) >
        this.limits.maxDepth
      ) {
        this.fail(
          'limit exceeded',
          `nesting depth exceeds limit (${this.limits.maxDepth})`,
          tok.span,
        );
      }
      const opFirst = this.advance();
      const opSecond = multiWord ? this.advance() : undefined;
      const opSpan = opSecond
        ? mergeSpans(opFirst.span, opSecond.span)
        : opFirst.span;
      // Trailing binary operator continues across line breaks.
      this.skipNewlines();
      const nextMinPrec = op === '**' ? prec : prec + 1;
      const right = this.enterDepth(opSpan, () =>
        this.parseBinary(nextMinPrec, ignoreNewlines),
      );
      let ignoringCase = false;
      let endSpan = right.span;
      if (
        op !== '..' &&
        COMPARISON_BINARY_OPS.has(op) &&
        this.peek().kind === 'ident' &&
        this.peek().value === 'ignoring' &&
        this.peek(1).kind === 'ident' &&
        this.peek(1).value === 'case'
      ) {
        this.advance();
        const caseTok = this.advance();
        ignoringCase = true;
        endSpan = caseTok.span;
      }
      const span = mergeSpans(left.span, endSpan);
      this.bumpNode(span);

      if (op === '..') {
        left = this.recordExpr(
          {
            kind: 'RangeExpr',
            start: left,
            dotsSpan: opSpan,
            end: right,
            span,
          },
          Math.max(leftHeight, this.heightOf(right)),
        );
        if (ignoreNewlines) {
          this.skipNewlines();
        }
        if (this.peek().kind === 'op' && this.peek().value === '..') {
          this.fail(
            'unexpected token',
            'range operators (..) cannot be chained',
            this.peek().span,
          );
        }
      } else {
        left = this.recordExpr(
          {
            kind: 'BinaryExpr',
            op,
            opSpan,
            left,
            right,
            ...(ignoringCase ? { ignoringCase: true } : {}),
            span,
          },
          Math.max(leftHeight, this.heightOf(right)),
        );
      }
    }

    return left;
  }

  private parseUnary(ignoreNewlines: boolean): CompactExpr {
    const tok = this.peek();
    if (tok.kind === 'op' && (tok.value === '-' || tok.value === '!')) {
      const op: '-' | '!' = tok.value;
      const opTok = this.advance();
      // Unary `-` wraps power (`-x ** 2` -> `-(x ** 2)`), while `!` binds tightly as unary.
      const operand = this.enterDepth(opTok.span, () =>
        op === '-'
          ? this.parseBinary(BINARY_PRECEDENCE.get('**')!, ignoreNewlines)
          : this.parseUnary(ignoreNewlines),
      );
      const span = mergeSpans(opTok.span, operand.span);
      this.bumpNode(span);
      return this.recordExpr(
        {
          kind: 'UnaryExpr',
          op,
          opSpan: opTok.span,
          operand,
          span,
        },
        this.heightOf(operand),
      );
    }
    return this.parseConversion(ignoreNewlines);
  }

  private startsBinaryFieldTypeAt(offset: number): boolean {
    const t = this.peek(offset);
    if (t.kind === 'ident' && BINARY_INTEGER_TYPES.has(t.value)) {
      return true;
    }
    if (t.kind === 'number') {
      return true;
    }
    if (t.kind === 'op' && (t.value === '(' || t.value === '^')) {
      return true;
    }
    if (
      t.kind === 'ident' &&
      this.peek(offset + 1).kind === 'ident' &&
      BINARY_SIZE_UNITS.has(
        this.peek(offset + 1).value as 'bit' | 'bits' | 'byte' | 'bytes',
      )
    ) {
      return true;
    }
    return false;
  }

  private parseConversion(ignoreNewlines: boolean): CompactExpr {
    let expr = this.parsePathAccess(ignoreNewlines);
    for (;;) {
      if (ignoreNewlines) {
        this.skipNewlines();
      }
      const tok = this.peek();
      if (tok.kind === 'ident' && tok.value === 'as') {
        if (this.inBinaryBuildValue && this.startsBinaryFieldTypeAt(1)) {
          break;
        }
        const opTok = this.advance();
        const targetTok = this.peek();
        if (targetTok.kind === 'unit') {
          this.advance();
          const span = mergeSpans(expr.span, targetTok.span);
          this.bumpNode(span);
          expr = this.recordExpr(
            {
              kind: 'AsExpr',
              expr,
              opSpan: opTok.span,
              target: targetTok.value,
              targetSpan: targetTok.span,
              isUnit: true,
              span,
            },
            this.heightOf(expr),
          );
          continue;
        }
        if (
          targetTok.kind === 'ident' &&
          targetTok.value === 'civil' &&
          this.peek(1).kind === 'ident' &&
          this.peek(1).value === 'date'
        ) {
          const t1 = this.advance();
          const t2 = this.advance();
          const targetSpan = mergeSpans(t1.span, t2.span);
          const span = mergeSpans(expr.span, targetSpan);
          this.bumpNode(span);
          expr = this.recordExpr(
            {
              kind: 'AsExpr',
              expr,
              opSpan: opTok.span,
              target: 'civil date',
              targetSpan,
              isUnit: false,
              span,
            },
            this.heightOf(expr),
          );
          continue;
        }
        const idTok = this.expectIdent('conversion target kind or unit');
        const span = mergeSpans(expr.span, idTok.span);
        this.bumpNode(span);
        expr = this.recordExpr(
          {
            kind: 'AsExpr',
            expr,
            opSpan: opTok.span,
            target: idTok.value,
            targetSpan: idTok.span,
            isUnit: false,
            span,
          },
          this.heightOf(expr),
        );
        continue;
      }
      break;
    }
    return expr;
  }

  private parsePathAccess(ignoreNewlines: boolean): CompactExpr {
    let expr = this.parsePostfix(ignoreNewlines);
    for (;;) {
      if (ignoreNewlines) {
        this.skipNewlines();
      }
      const tok = this.peek();
      if (tok.kind === 'ident' && tok.value === 'at') {
        const atTok = this.advance();
        if (ignoreNewlines) {
          this.skipNewlines();
        }
        const path = this.enterDepth(atTok.span, () =>
          this.parsePostfix(ignoreNewlines),
        );
        const span = mergeSpans(expr.span, path.span);
        this.bumpNode(span);
        expr = this.recordExpr(
          {
            kind: 'PathAccessExpr',
            target: expr,
            atSpan: atTok.span,
            path,
            span,
          },
          Math.max(this.heightOf(expr), this.heightOf(path)),
        );
        continue;
      }
      break;
    }
    return expr;
  }

  private tryPeekChunkKind(): {
    readonly consumed: number;
    readonly kind: ChunkKind;
  } | null {
    const t0 = this.peek();
    if (t0.kind !== 'ident') {
      return null;
    }
    let kind: ChunkKind | undefined;
    let consumed = 0;
    if (
      t0.value === 'code' &&
      this.peek(1).kind === 'ident' &&
      (this.peek(1).value === 'point' || this.peek(1).value === 'points')
    ) {
      kind = 'code point';
      consumed = 2;
    } else if (Object.hasOwn(CHUNK_WORD_TO_KIND, t0.value)) {
      kind = CHUNK_WORD_TO_KIND[t0.value];
      consumed = 1;
    }
    if (!kind) {
      return null;
    }
    const after = this.peek(consumed);
    if (
      after.kind === 'number' ||
      after.kind === 'string' ||
      after.kind === 'template' ||
      after.kind === 'path' ||
      after.kind === 'patopen'
    ) {
      return { kind, consumed };
    }
    if (after.kind === 'ident' && !INFIX_WORD_OPS.has(after.value)) {
      return { kind, consumed };
    }
    if (after.kind === 'op') {
      if (
        after.spaceBefore &&
        (after.value === ':' ||
          after.value === '[' ||
          after.value === '{' ||
          after.value === '!' ||
          after.value === '(')
      ) {
        return { kind, consumed };
      }
      if (after.value === '-' && after.spaceBefore && !after.spaceAfter) {
        return { kind, consumed };
      }
    }
    return null;
  }

  private parsePostfix(ignoreNewlines: boolean): CompactExpr {
    let expr = this.parsePrimary();
    let chainDepth = 0;
    for (;;) {
      if (ignoreNewlines) {
        this.skipNewlines();
      }
      const tok = this.peek();
      if (
        (tok.kind === 'op' &&
          (tok.value === '[' || tok.value === '.' || tok.value === '?.')) ||
        (tok.kind === 'op' && tok.value === '(' && !tok.spaceBefore)
      ) {
        chainDepth++;
        const targetHeight = this.heightOf(expr);
        if (
          this.depth + Math.max(chainDepth, targetHeight + 1) >
          this.limits.maxDepth
        ) {
          this.fail(
            'limit exceeded',
            `nesting depth exceeds limit (${this.limits.maxDepth})`,
            tok.span,
          );
        }
        expr = this.parseSinglePostfixStep(expr, ignoreNewlines);
        continue;
      }
      break;
    }
    return expr;
  }

  private parseSinglePostfixStep(
    expr: CompactExpr,
    _ignoreNewlines: boolean,
  ): CompactExpr {
    const tok = this.peek();
    const targetHeight = this.heightOf(expr);
    if (tok.kind === 'op' && tok.value === '[') {
      const open = this.advance();
      return this.enterDepth(open.span, () => {
        this.skipNewlines();
        if (this.peek().kind === 'op' && this.peek().value === ']') {
          this.fail(
            'unexpected token',
            'expected an index or slice expression inside []',
            this.peek().span,
          );
        }

        // Chunk selector or chunk slice: `report[line 2]`, `sentence[word 1:4]`,
        // `row[item 1 delimited by ";"]`.
        const chunkHead = this.tryPeekChunkKind();
        if (chunkHead) {
          for (let c = 0; c < chunkHead.consumed; c++) {
            this.advance();
          }
          this.skipNewlines();
          let isSlice = false;
          let index: CompactExpr | undefined;
          let start: CompactExpr | undefined;
          let end: CompactExpr | undefined;
          if (this.peek().kind === 'op' && this.peek().value === ':') {
            isSlice = true;
            this.advance();
            this.skipNewlines();
            if (
              !(this.peek().kind === 'op' && this.peek().value === ']') &&
              !(
                this.peek().kind === 'ident' &&
                this.peek().value === 'delimited'
              )
            ) {
              end = this.parseExpression(true);
              this.skipNewlines();
            }
          } else {
            const first = this.parseExpression(true);
            this.skipNewlines();
            if (this.peek().kind === 'op' && this.peek().value === ':') {
              isSlice = true;
              start = first;
              this.advance();
              this.skipNewlines();
              if (
                !(this.peek().kind === 'op' && this.peek().value === ']') &&
                !(
                  this.peek().kind === 'ident' &&
                  this.peek().value === 'delimited'
                )
              ) {
                end = this.parseExpression(true);
                this.skipNewlines();
              }
            } else {
              index = first;
            }
          }
          if (this.peek().kind === 'op' && this.peek().value === ':') {
            this.fail(
              'unsupported syntax',
              'stepped slice syntax ([a:b:c]) is not supported',
              this.peek().span,
            );
          }
          let delimiter: CompactExpr | undefined;
          if (
            this.peek().kind === 'ident' &&
            this.peek().value === 'delimited'
          ) {
            this.advance();
            this.expectKeyword('by');
            delimiter = this.parseExpression(true);
            this.skipNewlines();
          }
          const close = this.expectOp(']');
          const bracketSpan = mergeSpans(open.span, close.span);
          const span = mergeSpans(expr.span, close.span);
          this.bumpNode(span);
          return this.recordExpr(
            {
              kind: 'ChunkExpr',
              target: expr,
              chunkKind: chunkHead.kind,
              isSlice,
              ...(index ? { index } : {}),
              ...(start ? { start } : {}),
              ...(end ? { end } : {}),
              ...(delimiter ? { delimiter } : {}),
              bracketSpan,
              span,
            },
            Math.max(
              targetHeight,
              index ? this.heightOf(index) : 0,
              start ? this.heightOf(start) : 0,
              end ? this.heightOf(end) : 0,
              delimiter ? this.heightOf(delimiter) : 0,
            ),
          );
        }
        // Leading `:` -> slice with omitted start (`xs[:end]` or `xs[:]`).
        if (this.peek().kind === 'op' && this.peek().value === ':') {
          const colonTok = this.advance();
          this.skipNewlines();
          let end: CompactExpr | undefined;
          if (!(this.peek().kind === 'op' && this.peek().value === ']')) {
            end = this.parseExpression(true);
            this.skipNewlines();
          }
          if (this.peek().kind === 'op' && this.peek().value === ':') {
            this.fail(
              'unsupported syntax',
              'stepped slice syntax ([a:b:c]) is not supported',
              this.peek().span,
            );
          }
          const close = this.expectOp(']');
          const bracketSpan = mergeSpans(open.span, close.span);
          const span = mergeSpans(expr.span, close.span);
          this.bumpNode(span);
          return this.recordExpr(
            {
              kind: 'SliceExpr',
              target: expr,
              ...(end ? { end } : {}),
              colonSpan: colonTok.span,
              bracketSpan,
              span,
            },
            Math.max(targetHeight, end ? this.heightOf(end) : 0),
          );
        }

        const first = this.parseExpression(true);
        this.skipNewlines();

        // Slice with explicit start (`xs[start:end]` or `xs[start:]`).
        if (this.peek().kind === 'op' && this.peek().value === ':') {
          const colonTok = this.advance();
          this.skipNewlines();
          let end: CompactExpr | undefined;
          if (!(this.peek().kind === 'op' && this.peek().value === ']')) {
            end = this.parseExpression(true);
            this.skipNewlines();
          }
          if (this.peek().kind === 'op' && this.peek().value === ':') {
            this.fail(
              'unsupported syntax',
              'stepped slice syntax ([a:b:c]) is not supported',
              this.peek().span,
            );
          }
          const close = this.expectOp(']');
          const bracketSpan = mergeSpans(open.span, close.span);
          const span = mergeSpans(expr.span, close.span);
          this.bumpNode(span);
          return this.recordExpr(
            {
              kind: 'SliceExpr',
              target: expr,
              start: first,
              ...(end ? { end } : {}),
              colonSpan: colonTok.span,
              bracketSpan,
              span,
            },
            Math.max(
              targetHeight,
              this.heightOf(first),
              end ? this.heightOf(end) : 0,
            ),
          );
        }

        if (!(this.peek().kind === 'op' && this.peek().value === ']')) {
          this.fail(
            'unexpected token',
            `expected ']' to close subscript, found ${this.describe(this.peek())}`,
            this.peek().span,
          );
        }
        const close = this.advance();
        const bracketSpan = mergeSpans(open.span, close.span);
        const span = mergeSpans(expr.span, close.span);
        this.bumpNode(span);
        return this.recordExpr(
          {
            kind: 'IndexExpr',
            target: expr,
            index: first,
            bracketSpan,
            span,
          },
          Math.max(targetHeight, this.heightOf(first)),
        );
      });
    }
    if (tok.kind === 'op' && (tok.value === '.' || tok.value === '?.')) {
      const dot = this.advance();
      this.skipNewlines();
      const prop = this.expectIdent('property name');
      const span = mergeSpans(expr.span, prop.span);
      this.bumpNode(span);
      return this.recordExpr(
        {
          kind: 'MemberExpr',
          target: expr,
          property: prop.value,
          propertySpan: prop.span,
          optional: dot.value === '?.',
          dotSpan: dot.span,
          span,
        },
        targetHeight,
      );
    }
    const open = this.advance(); // '('
    return this.enterDepth(open.span, () => {
      const args: CompactExpr[] = [];
      let maxChildHeight = targetHeight;
      this.skipNewlines();
      while (!(this.peek().kind === 'op' && this.peek().value === ')')) {
        if (this.peek().kind === 'eof') {
          this.fail(
            'unexpected token',
            "expected ')' to close call arguments",
            this.peek().span,
          );
        }
        if (this.peek().kind === 'op' && this.peek().value === '...') {
          this.fail(
            'unsupported syntax',
            'spread arguments (...) are only supported in send',
            this.peek().span,
          );
        }
        if (
          this.peek().kind === 'ident' &&
          this.peek(1).kind === 'op' &&
          this.peek(1).value === ':'
        ) {
          this.fail(
            'unsupported syntax',
            'labelled arguments are only supported on call, send, ask, and tell',
            this.peek(1).span,
          );
        }
        const arg = this.parseExpression(true);
        maxChildHeight = Math.max(maxChildHeight, this.heightOf(arg));
        args.push(arg);
        this.skipNewlines();
        if (this.peek().kind === 'op' && this.peek().value === ',') {
          this.advance();
          this.skipNewlines();
        } else {
          break;
        }
      }
      const close = this.expectOp(')');
      const parenSpan = mergeSpans(open.span, close.span);
      const span = mergeSpans(expr.span, close.span);
      this.bumpNode(span);
      return this.recordExpr(
        {
          kind: 'CallExpr',
          callee: expr,
          args,
          parenSpan,
          span,
        },
        maxChildHeight,
      );
    });
  }

  private parsePrimary(): CompactExpr {
    const tok = this.peek();

    if (tok.kind === 'number') {
      const numTok = this.advance();
      const maybeUnit = this.peek();
      if (maybeUnit.kind === 'unit') {
        const unitTok = this.advance();
        const span = mergeSpans(numTok.span, unitTok.span);
        this.bumpNode(span);
        return {
          kind: 'NumberExpr',
          raw: numTok.value,
          unit: { raw: unitTok.value, span: unitTok.span },
          span,
        };
      }
      this.bumpNode(numTok.span);
      return { kind: 'NumberExpr', raw: numTok.value, span: numTok.span };
    }

    if (tok.kind === 'string') {
      const strTok = this.advance();
      this.bumpNode(strTok.span);
      return {
        kind: 'StringExpr',
        value: strTok.value,
        quoteStyle: strTok.quoteStyle ?? 'double',
        span: strTok.span,
      };
    }

    if (tok.kind === 'template') {
      const tmplTok = this.advance();
      return this.enterDepth(tmplTok.span, () => {
        let maxChildHeight = 0;
        const parts = (tmplTok.parts ?? []).map(part => {
          if (part.kind === 'text') {
            return part;
          }
          const sub = new Parser(part.tokens, this.limits, this.filename);
          sub.depth = this.depth;
          sub.nodeCount = this.nodeCount;
          try {
            const expr = sub.parseSingleExpr();
            this.nodeCount = sub.nodeCount;
            maxChildHeight = Math.max(maxChildHeight, sub.heightOf(expr));
            return { kind: 'expr' as const, expr, span: part.span };
          } catch (error) {
            if (error === PARSE_ABORT) {
              this.diagnostics.push(...sub.diagnostics);
              throw error;
            }
            throw error;
          }
        });
        this.bumpNode(tmplTok.span);
        return this.recordExpr(
          { kind: 'TemplateExpr', parts, span: tmplTok.span },
          maxChildHeight,
        );
      });
    }

    if (tok.kind === 'path') {
      return this.parsePathLiteral(this.advance());
    }

    if (tok.kind === 'patopen') {
      return this.parseTextPattern();
    }

    if (tok.kind === 'binopen') {
      return this.parseBinaryBuild();
    }

    if (this.inBinarySizeParen && tok.kind === 'op' && tok.value === '^') {
      const caret = this.advance();
      const nameTok = this.expectBindingIdent('pinned variable name');
      const span = mergeSpans(caret.span, nameTok.span);
      this.bumpNode(span);
      return {
        kind: 'PinExpr',
        name: nameTok.value,
        nameSpan: nameTok.span,
        span,
      };
    }

    if (tok.kind === 'ident') {
      if (
        tok.value === 'the' &&
        this.peek(1).kind === 'ident' &&
        this.peek(1).value === 'target'
      ) {
        const t1 = this.advance();
        const t2 = this.advance();
        const span = mergeSpans(t1.span, t2.span);
        this.bumpNode(span);
        return { kind: 'TargetExpr', span };
      }
      if (
        tok.value === 'every' &&
        this.peek(1).kind === 'ident' &&
        this.peek(1).value === 'match' &&
        this.peek(2).kind === 'ident' &&
        this.peek(2).value === 'of'
      ) {
        const kw = this.advance();
        this.advance(); // 'match'
        this.advance(); // 'of'
        const pattern = this.parseBinary(6, false);
        this.expectKeyword('in');
        const target = this.parseBinary(6, false);
        let ignoringCase = false;
        let endSpan = target.span;
        if (
          this.peek().kind === 'ident' &&
          this.peek().value === 'ignoring' &&
          this.peek(1).kind === 'ident' &&
          this.peek(1).value === 'case'
        ) {
          this.advance();
          const caseTok = this.advance();
          ignoringCase = true;
          endSpan = caseTok.span;
        }
        const span = mergeSpans(kw.span, endSpan);
        this.bumpNode(span);
        return this.recordExpr(
          {
            kind: 'EveryMatchExpr',
            pattern,
            target,
            ...(ignoringCase ? { ignoringCase: true } : {}),
            span,
          },
          Math.max(this.heightOf(pattern), this.heightOf(target)),
        );
      }
      if (tok.value === 'replace' && this.isReplaceStart()) {
        const kw = this.advance();
        let first = false;
        if (this.peek().kind === 'ident' && this.peek().value === 'first') {
          this.advance();
          first = true;
        }
        const pattern = this.parseBinary(6, false);
        this.expectKeyword('in');
        const target = this.parseBinary(6, false);
        this.expectKeyword('with');
        const replacement = this.parseExpression(false);
        let ignoringCase = false;
        let endSpan = replacement.span;
        if (
          this.peek().kind === 'ident' &&
          this.peek().value === 'ignoring' &&
          this.peek(1).kind === 'ident' &&
          this.peek(1).value === 'case'
        ) {
          this.advance();
          const caseTok = this.advance();
          ignoringCase = true;
          endSpan = caseTok.span;
        }
        const span = mergeSpans(kw.span, endSpan);
        this.bumpNode(span);
        return this.recordExpr(
          {
            kind: 'ReplaceExpr',
            keywordSpan: kw.span,
            first,
            pattern,
            target,
            replacement,
            ...(ignoringCase ? { ignoringCase: true } : {}),
            span,
          },
          Math.max(
            this.heightOf(pattern),
            this.heightOf(target),
            this.heightOf(replacement),
          ),
        );
      }
      if (
        tok.value === 'ask' &&
        this.peek(1).kind === 'ident' &&
        this.peek(2).kind === 'op' &&
        this.peek(2).value === '.'
      ) {
        const parts = this.parseAskParts();
        const span = mergeSpans(parts.keywordSpan, parts.closeSpan);
        this.bumpNode(span);
        const maxArgHeight = parts.args.reduce(
          (max, arg) => Math.max(max, this.heightOf(arg.expr)),
          0,
        );
        return this.recordExpr(
          {
            kind: 'AskExpr',
            keywordSpan: parts.keywordSpan,
            grant: parts.grant,
            grantSpan: parts.grantSpan,
            operation: parts.operation,
            operationSpan: parts.operationSpan,
            args: parts.args,
            span,
          },
          maxArgHeight,
        );
      }
      if (
        tok.value === 'wait' &&
        this.peek(1).kind === 'ident' &&
        (this.peek(1).value === 'ask' ||
          this.peek(1).value === 'send' ||
          this.peek(1).value === 'call')
      ) {
        this.fail(
          'unsupported syntax',
          "suspending 'wait' call cannot be used inside an expression; assign to a bare variable or use a standalone statement",
          tok.span,
        );
      }
      const idTok = this.advance();
      if (idTok.value === 'true' || idTok.value === 'false') {
        this.bumpNode(idTok.span);
        return {
          kind: 'BoolExpr',
          value: idTok.value === 'true',
          span: idTok.span,
        };
      }
      if (idTok.value === 'nothing') {
        this.bumpNode(idTok.span);
        return { kind: 'NothingExpr', span: idTok.span };
      }
      this.bumpNode(idTok.span);
      return { kind: 'NameExpr', name: idTok.value, span: idTok.span };
    }

    if (tok.kind === 'op' && tok.value === '(') {
      const open = this.advance();
      return this.enterDepth(open.span, () => {
        this.skipNewlines();
        if (this.peek().kind === 'op' && this.peek().value === ')') {
          const close = this.advance();
          this.fail(
            'unexpected token',
            'empty parentheses are not a valid expression',
            mergeSpans(open.span, close.span),
          );
        }
        const inner = this.parseExpression(true);
        this.skipNewlines();
        if (this.peek().kind === 'op' && this.peek().value === ',') {
          this.fail(
            'unexpected token',
            'unexpected comma inside parenthesised expression (did you forget => for a lambda?)',
            this.peek().span,
          );
        }
        const close = this.expectOp(')');
        const span = mergeSpans(open.span, close.span);
        this.bumpNode(span);
        return this.recordExpr(
          { kind: 'ParenExpr', expr: inner, span },
          this.heightOf(inner),
        );
      });
    }

    if (tok.kind === 'op' && tok.value === '[') {
      const open = this.advance();
      return this.enterDepth(open.span, () => {
        const elements: ListItem[] = [];
        this.skipNewlines();
        while (!(this.peek().kind === 'op' && this.peek().value === ']')) {
          if (this.peek().kind === 'eof') {
            this.fail(
              'unexpected token',
              "expected ']' to close list literal",
              this.peek().span,
            );
          }
          let spread = false;
          let spreadSpan: Span | undefined;
          if (this.peek().kind === 'op' && this.peek().value === '...') {
            const dots = this.advance();
            spread = true;
            spreadSpan = dots.span;
            this.skipNewlines();
          }
          const itemExpr = this.parseExpression(true);
          const itemSpan = spreadSpan
            ? mergeSpans(spreadSpan, itemExpr.span)
            : itemExpr.span;
          this.bumpNode(itemSpan);
          elements.push({
            expr: itemExpr,
            spread,
            ...(spreadSpan ? { spreadSpan } : {}),
            span: itemSpan,
          });
          this.skipNewlines();
          if (
            !spread &&
            elements.length === 1 &&
            this.peek().kind === 'ident' &&
            this.peek().value === 'for'
          ) {
            this.advance(); // 'for'
            this.skipNewlines();
            let indexBinding:
              { readonly name: string; readonly span: Span } | undefined;
            let binding: ForBinding;
            if (this.peek().kind === 'op' && this.peek().value === '{') {
              binding = this.parseForMapBinding();
            } else {
              const firstBind = this.expectBindingIdent(
                'comprehension variable',
              );
              this.skipNewlines();
              if (this.peek().kind === 'op' && this.peek().value === ',') {
                this.advance();
                this.skipNewlines();
                indexBinding = { name: firstBind.value, span: firstBind.span };
                if (this.peek().kind === 'op' && this.peek().value === '{') {
                  binding = this.parseForMapBinding();
                } else {
                  const valTok = this.expectBindingIdent(
                    'comprehension value variable',
                  );
                  binding = {
                    kind: 'IdentBinding',
                    name: valTok.value,
                    span: valTok.span,
                  };
                }
              } else {
                binding = {
                  kind: 'IdentBinding',
                  name: firstBind.value,
                  span: firstBind.span,
                };
              }
            }
            this.skipNewlines();
            this.expectKeyword('in');
            const iterable = this.parseExpression(true);
            this.skipNewlines();
            let step: CompactExpr | undefined;
            if (this.peek().kind === 'ident' && this.peek().value === 'by') {
              this.advance();
              step = this.parseExpression(true);
              this.skipNewlines();
            }
            let filter: CompactExpr | undefined;
            if (this.peek().kind === 'ident' && this.peek().value === 'if') {
              this.advance();
              filter = this.parseExpression(true);
              this.skipNewlines();
            }
            const seen = new Set<string>();
            const checkDup = (name: string, span: Span): void => {
              if (seen.has(name)) {
                this.fail(
                  'name clash',
                  `duplicate comprehension binding name '${name}'`,
                  span,
                );
              }
              seen.add(name);
            };
            if (indexBinding) {
              checkDup(indexBinding.name, indexBinding.span);
            }
            if (binding.kind === 'IdentBinding') {
              checkDup(binding.name, binding.span);
            } else {
              for (const field of binding.fields) {
                checkDup(field.binding, field.bindingSpan);
              }
            }
            const close = this.expectOp(']');
            const span = mergeSpans(open.span, close.span);
            this.bumpNode(span);
            return this.recordExpr(
              {
                kind: 'ComprehensionExpr',
                expr: itemExpr,
                ...(indexBinding ? { indexBinding } : {}),
                binding,
                iterable,
                ...(step ? { step } : {}),
                ...(filter ? { filter } : {}),
                span,
              },
              Math.max(
                this.heightOf(itemExpr),
                this.heightOf(iterable),
                step ? this.heightOf(step) : 0,
                filter ? this.heightOf(filter) : 0,
              ),
            );
          }
          if (this.peek().kind === 'op' && this.peek().value === ',') {
            this.advance();
            this.skipNewlines();
          } else {
            break;
          }
        }
        const close = this.expectOp(']');
        const span = mergeSpans(open.span, close.span);
        this.bumpNode(span);
        const maxElHeight = elements.reduce(
          (max, el) => Math.max(max, this.heightOf(el.expr)),
          0,
        );
        return this.recordExpr(
          { kind: 'ListExpr', elements, span },
          maxElHeight,
        );
      });
    }

    if (tok.kind === 'op' && tok.value === '{') {
      const open = this.advance();
      return this.enterDepth(open.span, () => {
        const entries: MapEntry[] = [];
        this.skipNewlines();
        while (!(this.peek().kind === 'op' && this.peek().value === '}')) {
          if (this.peek().kind === 'eof') {
            this.fail(
              'unexpected token',
              "expected '}' to close map literal",
              this.peek().span,
            );
          }
          if (this.peek().kind === 'op' && this.peek().value === '...') {
            const dots = this.advance();
            this.skipNewlines();
            const expr = this.parseExpression(true);
            const entrySpan = mergeSpans(dots.span, expr.span);
            this.bumpNode(entrySpan);
            entries.push({
              kind: 'spread',
              expr,
              spreadSpan: dots.span,
              span: entrySpan,
            });
            this.skipNewlines();
            if (this.peek().kind === 'op' && this.peek().value === ',') {
              this.advance();
              this.skipNewlines();
            } else {
              break;
            }
            continue;
          }
          const keyTok = this.peek();
          if (keyTok.kind !== 'ident' && keyTok.kind !== 'string') {
            this.fail(
              'unexpected token',
              `expected map key, found ${this.describe(keyTok)}`,
              keyTok.span,
            );
          }
          this.advance();
          this.skipNewlines();
          if (this.peek().kind === 'op' && this.peek().value === ':') {
            this.advance();
            this.skipNewlines();
            const value = this.parseExpression(true);
            const entrySpan = mergeSpans(keyTok.span, value.span);
            this.bumpNode(entrySpan);
            entries.push({
              kind: 'field',
              key: keyTok.value,
              keySpan: keyTok.span,
              value,
              shorthand: false,
              span: entrySpan,
            });
          } else if (keyTok.kind === 'ident') {
            if (LITERAL_KEYWORDS.has(keyTok.value)) {
              this.fail(
                'unexpected token',
                `expected ':' after '${keyTok.value}' in map literal`,
                this.peek().span,
              );
            }
            this.bumpNode(keyTok.span);
            entries.push({
              kind: 'field',
              key: keyTok.value,
              keySpan: keyTok.span,
              value: {
                kind: 'NameExpr',
                name: keyTok.value,
                span: keyTok.span,
              },
              shorthand: true,
              span: keyTok.span,
            });
          } else {
            this.fail(
              'unexpected token',
              "expected ':' after string map key",
              this.peek().span,
            );
          }
          this.skipNewlines();
          if (this.peek().kind === 'op' && this.peek().value === ',') {
            this.advance();
            this.skipNewlines();
          } else {
            break;
          }
        }
        const close = this.expectOp('}');
        const span = mergeSpans(open.span, close.span);
        this.bumpNode(span);
        const maxValHeight = entries.reduce(
          (max, entry) =>
            Math.max(
              max,
              this.heightOf(entry.kind === 'spread' ? entry.expr : entry.value),
            ),
          0,
        );
        return this.recordExpr(
          { kind: 'MapExpr', entries, span },
          maxValHeight,
        );
      });
    }

    this.fail(
      'unexpected token',
      `expected an expression, found ${this.describe(tok)}`,
      tok.span,
    );
  }

  private parsePathLiteral(pathTok: Token): PathExpr {
    return this.enterDepth(pathTok.span, () => {
      let maxChildHeight = 0;
      const segments: PathSegmentNode[] = (pathTok.pathSegments ?? []).map(
        seg => {
          if (seg.kind === 'key') {
            return {
              kind: 'PathKey',
              quoted: seg.quoted,
              value: seg.value,
              span: seg.span,
            };
          }
          if (seg.kind === 'index') {
            return {
              kind: 'PathIndex',
              raw: seg.raw,
              span: seg.span,
            };
          }
          const sub = new Parser(seg.tokens, this.limits, this.filename);
          sub.depth = this.depth;
          sub.nodeCount = this.nodeCount;
          try {
            const expr = sub.parseSingleExpr();
            this.nodeCount = sub.nodeCount;
            maxChildHeight = Math.max(maxChildHeight, sub.heightOf(expr));
            return {
              kind: seg.kind === 'splice' ? 'PathSplice' : 'PathHole',
              expr,
              span: seg.span,
            };
          } catch (error) {
            if (error === PARSE_ABORT) {
              this.diagnostics.push(...sub.diagnostics);
              throw error;
            }
            throw error;
          }
        },
      );
      this.bumpNode(pathTok.span);
      return this.recordExpr(
        { kind: 'PathExpr', segments, span: pathTok.span },
        maxChildHeight,
      ) as PathExpr;
    });
  }

  private parseTextPattern(): TextPatternExpr {
    const open = this.advance(); // 'patopen'
    return this.enterDepth(open.span, () => {
      const items: TextPatternAlt[] = [];
      this.skipNewlines();
      while (this.peek().kind !== 'patclose') {
        if (this.peek().kind === 'eof') {
          this.fail(
            'unexpected token',
            "expected '>' to close text pattern",
            this.peek().span,
          );
        }
        items.push(this.parseTextPatternAlt());
        this.skipNewlines();
        if (this.peek().kind === 'op' && this.peek().value === ',') {
          this.advance();
          this.skipNewlines();
        } else {
          break;
        }
      }
      if (this.peek().kind !== 'patclose') {
        this.fail(
          'unexpected token',
          `expected '>' or ',' in text pattern, found ${this.describe(this.peek())}`,
          this.peek().span,
        );
      }
      const close = this.advance();
      const span = mergeSpans(open.span, close.span);
      this.bumpNode(span);
      return { kind: 'TextPatternExpr', items, span };
    });
  }

  private parseTextPatternAlt(): TextPatternAlt {
    const branches: TextPatternElem[] = [this.parseTextPatternElem()];
    while (this.peek().kind === 'ident' && this.peek().value === 'or') {
      this.advance();
      this.skipNewlines();
      branches.push(this.parseTextPatternElem());
    }
    const span = mergeSpans(branches[0]!.span, branches.at(-1)!.span);
    this.bumpNode(span);
    return { branches, span };
  }

  private parseTextPatternElem(): TextPatternElem {
    const atom = this.parseTextPatternAtom();
    const modifiers: TextPatternModifier[] = [];
    let endSpan = atom.span;
    for (;;) {
      const t = this.peek();
      if (t.kind === 'ident' && t.value === 'lazily') {
        const m = this.advance();
        modifiers.push('lazily');
        endSpan = m.span;
        continue;
      }
      if (
        t.kind === 'ident' &&
        t.value === 'ignoring' &&
        this.peek(1).kind === 'ident' &&
        this.peek(1).value === 'case'
      ) {
        this.advance();
        const m = this.advance();
        modifiers.push('ignoring case');
        endSpan = m.span;
        continue;
      }
      if (
        t.kind === 'ident' &&
        t.value === 'as' &&
        this.peek(1).kind === 'ident'
      ) {
        this.advance();
        const k1 = this.advance();
        if (
          k1.value === 'civil' &&
          this.peek().kind === 'ident' &&
          this.peek().value === 'date'
        ) {
          const k2 = this.advance();
          modifiers.push('as civil date');
          endSpan = k2.span;
        } else {
          modifiers.push(`as ${k1.value}`);
          endSpan = k1.span;
        }
        continue;
      }
      break;
    }
    const span = mergeSpans(atom.span, endSpan);
    this.bumpNode(span);
    return { atom, modifiers, span };
  }

  private parseTextPatternAtom(): TextPatternAtom {
    const tok = this.peek();

    if (tok.kind === 'string') {
      const strTok = this.advance();
      const literal: StringExpr = {
        kind: 'StringExpr',
        value: strTok.value,
        quoteStyle: strTok.quoteStyle ?? 'double',
        span: strTok.span,
      };
      this.bumpNode(strTok.span);
      return { kind: 'PatLiteral', literal, span: strTok.span };
    }

    if (tok.kind === 'patSplice') {
      const spTok = this.advance();
      const sub = new Parser(
        spTok.spliceTokens ?? [],
        this.limits,
        this.filename,
      );
      sub.depth = this.depth + 1;
      sub.nodeCount = this.nodeCount;
      try {
        const expr = sub.parseSingleExpr();
        this.nodeCount = sub.nodeCount;
        this.bumpNode(spTok.span);
        return { kind: 'PatSplice', expr, span: spTok.span };
      } catch (error) {
        if (error === PARSE_ABORT) {
          this.diagnostics.push(...sub.diagnostics);
          throw error;
        }
        throw error;
      }
    }

    if (tok.kind === 'op' && tok.value === '(') {
      const open = this.advance();
      return this.enterDepth(open.span, () => {
        const items: TextPatternAlt[] = [];
        this.skipNewlines();
        if (this.peek().kind === 'op' && this.peek().value === ')') {
          this.fail(
            'unexpected token',
            'empty group () is not allowed in a text pattern',
            this.peek().span,
          );
        }
        while (!(this.peek().kind === 'op' && this.peek().value === ')')) {
          if (this.peek().kind === 'eof' || this.peek().kind === 'patclose') {
            this.fail(
              'unexpected token',
              "expected ')' to close text pattern group",
              this.peek().span,
            );
          }
          items.push(this.parseTextPatternAlt());
          this.skipNewlines();
          if (this.peek().kind === 'op' && this.peek().value === ',') {
            this.advance();
            this.skipNewlines();
          } else {
            break;
          }
        }
        const close = this.expectOp(')');
        const span = mergeSpans(open.span, close.span);
        this.bumpNode(span);
        return { kind: 'PatGroup', items, span };
      });
    }

    if (tok.kind === 'number') {
      const numTok = this.advance();
      const inner = this.enterDepth(numTok.span, () =>
        this.parseTextPatternAtom(),
      );
      const span = mergeSpans(numTok.span, inner.span);
      this.bumpNode(span);
      return { kind: 'PatCount', count: numTok.value, inner, span };
    }

    if (tok.kind === 'ident') {
      // Capture: `name: <alt>`.
      if (this.peek(1).kind === 'op' && this.peek(1).value === ':') {
        const nameTok = this.advance();
        this.advance(); // ':'
        this.skipNewlines();
        const body = this.enterDepth(nameTok.span, () =>
          this.parseTextPatternAlt(),
        );
        const span = mergeSpans(nameTok.span, body.span);
        this.bumpNode(span);
        return {
          kind: 'PatCapture',
          name: nameTok.value,
          nameSpan: nameTok.span,
          body,
          span,
        };
      }

      // Repetitions: `one or more of`, `zero or more of`, `optional`.
      if (
        (tok.value === 'one' || tok.value === 'zero') &&
        this.peek(1).kind === 'ident' &&
        this.peek(1).value === 'or' &&
        this.peek(2).kind === 'ident' &&
        this.peek(2).value === 'more' &&
        this.peek(3).kind === 'ident' &&
        this.peek(3).value === 'of'
      ) {
        const kw = this.advance();
        this.advance(); // 'or'
        this.advance(); // 'more'
        this.advance(); // 'of'
        this.skipNewlines();
        const inner = this.enterDepth(kw.span, () =>
          this.parseTextPatternAtom(),
        );
        const mode = tok.value === 'one' ? 'one or more of' : 'zero or more of';
        const span = mergeSpans(kw.span, inner.span);
        this.bumpNode(span);
        return { kind: 'PatRepeat', mode, inner, span };
      }
      if (tok.value === 'optional') {
        const kw = this.advance();
        this.skipNewlines();
        const inner = this.enterDepth(kw.span, () =>
          this.parseTextPatternAtom(),
        );
        const span = mergeSpans(kw.span, inner.span);
        this.bumpNode(span);
        return { kind: 'PatRepeat', mode: 'optional', inner, span };
      }

      // Two-word classes: `uppercase letter(s)`, `lowercase letter(s)`.
      if (
        (tok.value === 'uppercase' || tok.value === 'lowercase') &&
        this.peek(1).kind === 'ident' &&
        (this.peek(1).value === 'letter' || this.peek(1).value === 'letters')
      ) {
        const t1 = this.advance();
        const t2 = this.advance();
        const span = mergeSpans(t1.span, t2.span);
        this.bumpNode(span);
        return { kind: 'PatClass', text: `${t1.value} ${t2.value}`, span };
      }

      // Anchors: `text start/end`, `line start/end`, `word break`.
      if (
        (tok.value === 'text' || tok.value === 'line') &&
        this.peek(1).kind === 'ident' &&
        (this.peek(1).value === 'start' || this.peek(1).value === 'end')
      ) {
        const t1 = this.advance();
        const t2 = this.advance();
        const span = mergeSpans(t1.span, t2.span);
        this.bumpNode(span);
        return { kind: 'PatAnchor', text: `${t1.value} ${t2.value}`, span };
      }
      if (
        tok.value === 'word' &&
        this.peek(1).kind === 'ident' &&
        this.peek(1).value === 'break'
      ) {
        const t1 = this.advance();
        const t2 = this.advance();
        const span = mergeSpans(t1.span, t2.span);
        this.bumpNode(span);
        return { kind: 'PatAnchor', text: 'word break', span };
      }

      // Typed element: `a number` (or `an <kind>`).
      if (
        (tok.value === 'a' || tok.value === 'an') &&
        this.peek(1).kind === 'ident'
      ) {
        const t1 = this.advance();
        const t2 = this.advance();
        const span = mergeSpans(t1.span, t2.span);
        this.bumpNode(span);
        return { kind: 'PatTyped', text: `${t1.value} ${t2.value}`, span };
      }

      // Single-word Text Pattern keywords.
      if (TEXT_PATTERN_KEYWORDS.has(tok.value)) {
        const kw = this.advance();
        this.bumpNode(kw.span);
        return { kind: 'PatKeyword', word: kw.value, span: kw.span };
      }
    }

    this.fail(
      'unexpected token',
      `expected text pattern element, found ${this.describe(tok)}`,
      tok.span,
    );
  }

  private parseBinaryFieldType(): BinaryFieldType {
    const tok = this.peek();
    if (tok.kind === 'ident' && BINARY_INTEGER_TYPES.has(tok.value)) {
      const intTok = this.advance();
      let byteOrder: 'big' | 'little' | undefined;
      let endSpan = intTok.span;
      if (
        this.peek().kind === 'ident' &&
        (this.peek().value === 'little' || this.peek().value === 'big')
      ) {
        const orderTok = this.advance();
        byteOrder = orderTok.value as 'big' | 'little';
        endSpan = orderTok.span;
      }
      const span = mergeSpans(intTok.span, endSpan);
      this.bumpNode(span);
      return {
        kind: 'BinIntType',
        intType: intTok.value,
        ...(byteOrder ? { byteOrder } : {}),
        span,
      };
    }

    let size: BinarySizeExpr;
    if (tok.kind === 'number') {
      const nTok = this.advance();
      this.bumpNode(nTok.span);
      size = { kind: 'BinSizeNumber', raw: nTok.value, span: nTok.span };
    } else if (tok.kind === 'op' && tok.value === '^') {
      const caret = this.advance();
      const nameTok = this.expectBindingIdent('pinned size variable');
      const span = mergeSpans(caret.span, nameTok.span);
      this.bumpNode(span);
      size = {
        kind: 'BinSizePin',
        name: nameTok.value,
        nameSpan: nameTok.span,
        span,
      };
    } else if (tok.kind === 'op' && tok.value === '(') {
      const open = this.advance();
      size = this.enterDepth(open.span, () => {
        const prevPin = this.inBinarySizeParen;
        const prevBuild = this.inBinaryBuildValue;
        this.inBinarySizeParen = true;
        this.inBinaryBuildValue = false;
        let expr: CompactExpr;
        try {
          expr = this.parseExpression(true);
        } finally {
          this.inBinarySizeParen = prevPin;
          this.inBinaryBuildValue = prevBuild;
        }
        this.skipNewlines();
        const close = this.expectOp(')');
        const span = mergeSpans(open.span, close.span);
        this.bumpNode(span);
        return { kind: 'BinSizeParen', expr, span };
      });
    } else if (tok.kind === 'ident') {
      const nameTok = this.advance();
      this.bumpNode(nameTok.span);
      size = { kind: 'BinSizeName', name: nameTok.value, span: nameTok.span };
    } else {
      this.fail(
        'unexpected token',
        `expected binary field type or size, found ${this.describe(tok)}`,
        tok.span,
      );
    }

    const unitTok = this.peek();
    if (
      unitTok.kind !== 'ident' ||
      !BINARY_SIZE_UNITS.has(unitTok.value as 'bit' | 'bits' | 'byte' | 'bytes')
    ) {
      this.fail(
        'unexpected token',
        `expected binary size unit ('bit', 'bits', 'byte', or 'bytes'), found ${this.describe(unitTok)}`,
        unitTok.span,
      );
    }
    this.advance();
    let asText = false;
    let endSpan = unitTok.span;
    if (
      this.peek().kind === 'ident' &&
      this.peek().value === 'as' &&
      this.peek(1).kind === 'ident' &&
      this.peek(1).value === 'text'
    ) {
      this.advance();
      const textTok = this.advance();
      asText = true;
      endSpan = textTok.span;
    }
    const span = mergeSpans(size.span, endSpan);
    this.bumpNode(span);
    return {
      kind: 'BinSizeType',
      size,
      unit: unitTok.value as 'bit' | 'bits' | 'byte' | 'bytes',
      ...(asText ? { asText: true } : {}),
      span,
    };
  }

  private parseBinaryPattern(): BinaryPattern {
    const open = this.advance(); // 'binopen'
    return this.enterDepth(open.span, () => {
      const fields: BinaryPatternField[] = [];
      this.skipNewlines();
      while (this.peek().kind !== 'binclose') {
        if (this.peek().kind === 'eof') {
          this.fail(
            'unexpected token',
            "expected '>>' to close binary pattern",
            this.peek().span,
          );
        }
        const cur = this.peek();
        if (cur.kind === 'op' && cur.value === '...') {
          const dots = this.advance();
          let binding: string | undefined;
          let bindingSpan: Span | undefined;
          let endSpan = dots.span;
          if (
            this.peek().kind === 'ident' &&
            this.peek().value !== 'as' &&
            !LITERAL_KEYWORDS.has(this.peek().value)
          ) {
            const bTok = this.advance();
            binding = bTok.value;
            bindingSpan = bTok.span;
            endSpan = bTok.span;
          }
          let asText = false;
          if (
            this.peek().kind === 'ident' &&
            this.peek().value === 'as' &&
            this.peek(1).kind === 'ident' &&
            this.peek(1).value === 'text'
          ) {
            this.advance();
            const textTok = this.advance();
            asText = true;
            endSpan = textTok.span;
          }
          const fSpan = mergeSpans(dots.span, endSpan);
          this.bumpNode(fSpan);
          fields.push({
            kind: 'BinRestField',
            ...(binding ? { binding, bindingSpan } : {}),
            ...(asText ? { asText: true } : {}),
            span: fSpan,
          });
        } else if (cur.kind === 'number') {
          const nTok = this.advance();
          this.bumpNode(nTok.span);
          fields.push({
            kind: 'BinNumberField',
            raw: nTok.value,
            span: nTok.span,
          });
        } else if (cur.kind === 'string') {
          const sTok = this.advance();
          const literal: StringExpr = {
            kind: 'StringExpr',
            value: sTok.value,
            quoteStyle: sTok.quoteStyle ?? 'double',
            span: sTok.span,
          };
          this.bumpNode(sTok.span);
          fields.push({
            kind: 'BinStringField',
            literal,
            span: sTok.span,
          });
        } else if (cur.kind === 'ident') {
          const nameTok = this.advance();
          this.expectOp(':');
          const fieldType = this.parseBinaryFieldType();
          const fSpan = mergeSpans(nameTok.span, fieldType.span);
          this.bumpNode(fSpan);
          fields.push({
            kind: 'BinTypedField',
            name: nameTok.value,
            nameSpan: nameTok.span,
            fieldType,
            span: fSpan,
          });
        } else {
          this.fail(
            'unexpected token',
            `expected binary pattern field, found ${this.describe(cur)}`,
            cur.span,
          );
        }
        this.skipNewlines();
        if (this.peek().kind === 'op' && this.peek().value === ',') {
          this.advance();
          this.skipNewlines();
        } else {
          break;
        }
      }
      if (this.peek().kind !== 'binclose') {
        this.fail(
          'unexpected token',
          `expected '>>' or ',' in binary pattern, found ${this.describe(this.peek())}`,
          this.peek().span,
        );
      }
      const close = this.advance();
      const span = mergeSpans(open.span, close.span);
      this.bumpNode(span);
      return { kind: 'BinaryPattern', fields, span };
    });
  }

  private parseBinaryBuild(): BinaryBuildExpr {
    const open = this.advance(); // 'binopen'
    return this.enterDepth(open.span, () => {
      const fields: BinaryBuildField[] = [];
      let maxChildHeight = 0;
      this.skipNewlines();
      while (this.peek().kind !== 'binclose') {
        if (this.peek().kind === 'eof') {
          this.fail(
            'unexpected token',
            "expected '>>' to close binary expression",
            this.peek().span,
          );
        }
        const prevBuild = this.inBinaryBuildValue;
        this.inBinaryBuildValue = true;
        let value: CompactExpr;
        try {
          value = this.parseExpression(true);
        } finally {
          this.inBinaryBuildValue = prevBuild;
        }
        maxChildHeight = Math.max(maxChildHeight, this.heightOf(value));
        let fieldType: BinaryFieldType | undefined;
        if (this.peek().kind === 'ident' && this.peek().value === 'as') {
          this.advance();
          fieldType = this.parseBinaryFieldType();
        }
        const fSpan = fieldType
          ? mergeSpans(value.span, fieldType.span)
          : value.span;
        this.bumpNode(fSpan);
        fields.push({
          value,
          ...(fieldType ? { fieldType } : {}),
          span: fSpan,
        });
        this.skipNewlines();
        if (this.peek().kind === 'op' && this.peek().value === ',') {
          this.advance();
          this.skipNewlines();
        } else {
          break;
        }
      }
      if (this.peek().kind !== 'binclose') {
        this.fail(
          'unexpected token',
          `expected '>>' or ',' in binary expression, found ${this.describe(this.peek())}`,
          this.peek().span,
        );
      }
      const close = this.advance();
      const span = mergeSpans(open.span, close.span);
      this.bumpNode(span);
      return this.recordExpr(
        { kind: 'BinaryBuildExpr', fields, span },
        maxChildHeight,
      );
    });
  }
}

/** Parses Compact source text into a Compact syntax tree. */
export const parse = (
  source: string,
  options?: {
    readonly filename?: string;
    readonly limits?: Partial<TranspileLimits>;
  },
): ParseResult => {
  const limits = resolveLimits(options?.limits);
  const lexed = tokenize(source, { filename: options?.filename, limits });
  if (!lexed.ok) {
    return lexed;
  }
  const parser = new Parser(lexed.tokens, limits, options?.filename);
  try {
    const program = parser.parseProgram();
    return { ok: true, program, diagnostics: [] };
  } catch (error) {
    if (error === PARSE_ABORT) {
      return { ok: false, diagnostics: parser.diagnostics };
    }
    throw error;
  }
};
