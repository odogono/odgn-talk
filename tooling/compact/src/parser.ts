// Recursive-descent / precedence-climbing parser for NorthTalk Compact (.nt).
// Produces a distinct Compact AST and rejects unsupported syntax with no partial output.
import type {
  AssignOp,
  BinaryOp,
  CompactDecl,
  CompactExpr,
  CompactProgram,
  CompactStmt,
  DocCommentLine,
  MapEntry,
  ParamNode,
} from './ast';
import {
  makeDiagnostic,
  type CompactDiagnostic,
  type CompactDiagnosticCode,
} from './diagnostics';
import { tokenize, type Token } from './lexer';
import { resolveLimits, type TranspileLimits } from './limits';
import { mergeSpans, type Span } from './source';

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

const DEFERRED_DECL_KEYWORDS = new Set(['use', 'shape', 'private']);

const DEFERRED_STMT_KEYWORDS = new Set([
  'if',
  'else',
  'for',
  'while',
  'until',
  'repeat',
  'loop',
  'break',
  'continue',
  'match',
  'let',
  'try',
  'catch',
  'finally',
  'offer',
  'recover',
  'choose',
  'send',
  'ask',
  'tell',
  'wait',
  'call',
  'set',
  'append',
  'prepend',
  'delete',
  'pass',
  'veto',
]);

const DEFERRED_EXPR_OPERATORS = new Set(['in', 'is', 'as', 'matches']);

const ASSIGN_OPS = new Set<AssignOp>(['=', '+=', '-=', '*=', '/=']);

const BINARY_PRECEDENCE: ReadonlyMap<BinaryOp, number> = new Map([
  ['??', 1],
  ['||', 2],
  ['&&', 3],
  ['==', 4],
  ['!=', 4],
  ['<', 5],
  ['<=', 5],
  ['>', 5],
  ['>=', 5],
  ['&', 6],
  ['+', 7],
  ['-', 7],
  ['*', 8],
  ['/', 8],
  ['%', 8],
  ['div', 8],
  ['**', 9],
]);

const isBinaryOpToken = (tok: Token): BinaryOp | null => {
  if (tok.kind === 'ident' && tok.value === 'div') {
    return 'div';
  }
  if (tok.kind === 'op' && BINARY_PRECEDENCE.has(tok.value as BinaryOp)) {
    return tok.value as BinaryOp;
  }
  return null;
};

const PARSE_ABORT = Symbol('parseAbort');

class Parser {
  private pos = 0;
  private depth = 0;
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

  private describe(tok: Token): string {
    if (tok.kind === 'eof') {
      return 'end of file';
    }
    if (tok.kind === 'nl') {
      return 'line break';
    }
    return `'${tok.raw}'`;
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
        `expected a top-level declaration ('on', 'fn', 'state', or 'const'), found ${this.describe(tok)}`,
        tok.span,
      );
    }
    if (DEFERRED_DECL_KEYWORDS.has(tok.value)) {
      this.fail(
        'unsupported syntax',
        `'${tok.value}' declarations are not supported in Milestone 1`,
        tok.span,
      );
    }
    switch (tok.value) {
      case 'on':
        return this.parseHandlerOrFn('OnDecl', docs);
      case 'fn':
        return this.parseHandlerOrFn('FnDecl', docs);
      case 'state':
        return this.parseBindingDecl('StateDecl', docs);
      case 'const':
        return this.parseBindingDecl('ConstDecl', docs);
      default:
        this.fail(
          'unexpected token',
          `expected a top-level declaration ('on', 'fn', 'state', or 'const'), found '${tok.value}'`,
          tok.span,
        );
    }
  }

  private parseHandlerOrFn(
    kind: 'OnDecl' | 'FnDecl',
    docs: readonly DocCommentLine[],
  ): CompactDecl {
    const kw = this.advance();
    const nameTok = this.expectIdent(
      kind === 'OnDecl' ? 'handler name' : 'function name',
    );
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
      const paramTok = this.expectIdent('parameter name');
      if (this.peek().kind === 'op' && this.peek().value === ':') {
        this.fail(
          'unsupported syntax',
          'parameter Shape annotations are not supported in Milestone 1',
          this.peek().span,
        );
      }
      if (this.peek().kind === 'op' && this.peek().value === '=') {
        this.fail(
          'unsupported syntax',
          'parameter defaults are not supported in Milestone 1',
          this.peek().span,
        );
      }
      this.bumpNode(paramTok.span);
      params.push({ kind: 'Param', name: paramTok.value, span: paramTok.span });
      this.skipNewlines();
      if (this.peek().kind === 'op' && this.peek().value === ',') {
        this.advance();
        this.skipNewlines();
      } else {
        break;
      }
    }
    this.expectOp(')');

    // Reject Milestone 2+ handler/function modifiers explicitly.
    const next = this.peek();
    if (
      next.kind === 'ident' &&
      (next.value === 'where' ||
        next.value === 'queued' ||
        next.value === 'dropping' ||
        next.value === 'replacing' ||
        next.value === 'deciding' ||
        next.value === 'during')
    ) {
      this.fail(
        'unsupported syntax',
        `handler modifier '${next.value}' is not supported in Milestone 1`,
        next.span,
      );
    }

    const { body, closeBraceSpan } = this.parseBlock();
    const span = mergeSpans(kw.span, closeBraceSpan);
    this.bumpNode(span);
    return {
      kind,
      name: nameTok.value,
      nameSpan: nameTok.span,
      params,
      body,
      docs,
      closeBraceSpan,
      span,
    };
  }

  private parseBindingDecl(
    kind: 'StateDecl' | 'ConstDecl',
    docs: readonly DocCommentLine[],
  ): CompactDecl {
    const kw = this.advance();
    const nameTok = this.expectIdent(
      kind === 'StateDecl' ? 'state variable name' : 'constant name',
    );
    this.expectOp('=');
    const init = this.parseExpr(1, false);
    const span = mergeSpans(kw.span, init.span);
    this.bumpNode(span);
    return {
      kind,
      name: nameTok.value,
      nameSpan: nameTok.span,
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

  private parseStatement(): CompactStmt {
    const tok = this.peek();
    if (tok.kind === 'op' && tok.value === ';') {
      this.fail(
        'unsupported syntax',
        'semicolons are not used in Compact',
        tok.span,
      );
    }
    if (tok.kind !== 'ident') {
      this.fail(
        'unexpected token',
        `expected a statement, found ${this.describe(tok)}`,
        tok.span,
      );
    }
    if (DEFERRED_STMT_KEYWORDS.has(tok.value)) {
      this.fail(
        'unsupported syntax',
        `'${tok.value}' statements are not supported in Milestone 1`,
        tok.span,
      );
    }

    if (tok.value === 'return') {
      const kw = this.advance();
      const after = this.peek();
      if (
        after.kind === 'nl' ||
        after.kind === 'eof' ||
        (after.kind === 'op' && after.value === '}')
      ) {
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
      const value = this.parseExpr(1, false);
      const span = mergeSpans(kw.span, value.span);
      this.bumpNode(span);
      return { kind: 'ReturnStmt', keywordSpan: kw.span, value, span };
    }

    if (tok.value === 'throw') {
      const kw = this.advance();
      const value = this.parseExpr(1, false);
      const span = mergeSpans(kw.span, value.span);
      this.bumpNode(span);
      return { kind: 'ThrowStmt', keywordSpan: kw.span, value, span };
    }

    if (
      tok.value === 'say' &&
      this.peek(1).kind === 'op' &&
      this.peek(1).value === '('
    ) {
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
      const arg = this.parseExpr(1, true);
      this.skipNewlines();
      const close = this.expectOp(')');
      const span = mergeSpans(kw.span, close.span);
      this.bumpNode(span);
      return { kind: 'SayStmt', keywordSpan: kw.span, arg, span };
    }

    // Simple assignment: `name = expr`, `name += expr`, etc.
    const next = this.peek(1);
    if (next.kind === 'op' && ASSIGN_OPS.has(next.value as AssignOp)) {
      const targetTok = this.advance();
      const opTok = this.advance();
      const value = this.parseExpr(1, false);
      const span = mergeSpans(targetTok.span, value.span);
      this.bumpNode(span);
      return {
        kind: 'AssignStmt',
        target: targetTok.value,
        targetSpan: targetTok.span,
        op: opTok.value as AssignOp,
        opSpan: opTok.span,
        value,
        span,
      };
    }

    // Detect indexed or member assignment attempts (`a[0] = 1`, `a.b = 1`) for clear Milestone 2 diagnostics.
    const expr = this.parseExpr(1, false);
    const afterExpr = this.peek();
    if (
      afterExpr.kind === 'op' &&
      ASSIGN_OPS.has(afterExpr.value as AssignOp)
    ) {
      this.fail(
        'unsupported syntax',
        'indexed and member assignments are not supported in Milestone 1',
        afterExpr.span,
      );
    }
    this.fail(
      'unsupported syntax',
      'bare expression statements other than say(...) are not supported in Milestone 1',
      expr.span,
    );
  }

  parseSingleExpr(): CompactExpr {
    this.skipNewlines();
    const expr = this.parseExpr(1, true);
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

  private parseExpr(minPrec: number, ignoreNewlines: boolean): CompactExpr {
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

      // Explicit rejections for deferred binary / infix constructs.
      if (tok.kind === 'op' && tok.value === '?') {
        this.fail(
          'unsupported syntax',
          'ternary conditional expressions (? :) are not supported in Milestone 1',
          tok.span,
        );
      }
      if (tok.kind === 'op' && tok.value === '..') {
        this.fail(
          'unsupported syntax',
          'range expressions (..) are not supported in Milestone 1',
          tok.span,
        );
      }
      if (tok.kind === 'op' && tok.value === '=>') {
        this.fail(
          'unsupported syntax',
          'lambda expressions (=>) are not supported in Milestone 1',
          tok.span,
        );
      }
      if (tok.kind === 'ident' && DEFERRED_EXPR_OPERATORS.has(tok.value)) {
        this.fail(
          'unsupported syntax',
          `'${tok.value}' expressions are not supported in Milestone 1`,
          tok.span,
        );
      }

      const op = isBinaryOpToken(tok);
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
      const opTok = this.advance();
      // Trailing binary operator continues across line breaks.
      this.skipNewlines();
      const nextMinPrec = op === '**' ? prec : prec + 1;
      const right = this.enterDepth(opTok.span, () =>
        this.parseExpr(nextMinPrec, ignoreNewlines),
      );
      const span = mergeSpans(left.span, right.span);
      this.bumpNode(span);
      left = this.recordExpr(
        {
          kind: 'BinaryExpr',
          op,
          opSpan: opTok.span,
          left,
          right,
          span,
        },
        Math.max(leftHeight, this.heightOf(right)),
      );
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
          ? this.parseExpr(BINARY_PRECEDENCE.get('**')!, ignoreNewlines)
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
    return this.parsePostfix(ignoreNewlines);
  }

  private parsePostfix(ignoreNewlines: boolean): CompactExpr {
    let expr = this.parsePrimary();
    let chainDepth = 0;
    for (;;) {
      if (ignoreNewlines) {
        this.skipNewlines();
      }
      const tok = this.peek();
      if (tok.kind === 'op' && tok.value === '[') {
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
        const open = this.advance();
        expr = this.enterDepth(open.span, () => {
          this.skipNewlines();
          if (this.peek().kind === 'op' && this.peek().value === ':') {
            this.fail(
              'unsupported syntax',
              'slice expressions ([:]) are not supported in Milestone 1',
              this.peek().span,
            );
          }
          if (this.peek().kind === 'op' && this.peek().value === ']') {
            this.fail(
              'unexpected token',
              'expected an index expression inside []',
              this.peek().span,
            );
          }
          const index = this.parseExpr(1, true);
          this.skipNewlines();
          if (this.peek().kind === 'op' && this.peek().value === ':') {
            this.fail(
              'unsupported syntax',
              'slice expressions ([:]) are not supported in Milestone 1',
              this.peek().span,
            );
          }
          if (!(this.peek().kind === 'op' && this.peek().value === ']')) {
            // E.g. `report[line 2]` chunk selector.
            this.fail(
              'unsupported syntax',
              'chunk selectors and multi-part bracket forms are not supported in Milestone 1',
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
              index,
              bracketSpan,
              span,
            },
            Math.max(targetHeight, this.heightOf(index)),
          );
        });
        continue;
      }
      if (tok.kind === 'op' && (tok.value === '.' || tok.value === '?.')) {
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
        const dot = this.advance();
        this.skipNewlines();
        const prop = this.expectIdent('property name');
        const span = mergeSpans(expr.span, prop.span);
        this.bumpNode(span);
        expr = this.recordExpr(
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
        continue;
      }
      if (tok.kind === 'op' && tok.value === '(' && !tok.spaceBefore) {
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
        const open = this.advance();
        expr = this.enterDepth(open.span, () => {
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
                'spread arguments (...) are not supported in Milestone 1',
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
                'labelled call arguments are not supported in Milestone 1',
                this.peek(1).span,
              );
            }
            const arg = this.parseExpr(1, true);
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
        continue;
      }
      break;
    }
    return expr;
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

    if (tok.kind === 'ident') {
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
      if (DEFERRED_STMT_KEYWORDS.has(idTok.value)) {
        this.fail(
          'unsupported syntax',
          `'${idTok.value}' is not supported in Milestone 1`,
          idTok.span,
        );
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
          if (this.peek().kind === 'op' && this.peek().value === '=>') {
            this.fail(
              'unsupported syntax',
              'lambda expressions (=>) are not supported in Milestone 1',
              this.peek().span,
            );
          }
          this.fail(
            'unexpected token',
            'empty parentheses are not a valid expression',
            mergeSpans(open.span, close.span),
          );
        }
        const inner = this.parseExpr(1, true);
        this.skipNewlines();
        if (this.peek().kind === 'op' && this.peek().value === ',') {
          // Probably `(a, b) => ...`
          this.fail(
            'unsupported syntax',
            'tuple or multi-parameter lambda syntax is not supported in Milestone 1',
            this.peek().span,
          );
        }
        const close = this.expectOp(')');
        if (this.peek().kind === 'op' && this.peek().value === '=>') {
          this.fail(
            'unsupported syntax',
            'lambda expressions (=>) are not supported in Milestone 1',
            this.peek().span,
          );
        }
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
        const elements: CompactExpr[] = [];
        this.skipNewlines();
        while (!(this.peek().kind === 'op' && this.peek().value === ']')) {
          if (this.peek().kind === 'eof') {
            this.fail(
              'unexpected token',
              "expected ']' to close list literal",
              this.peek().span,
            );
          }
          if (this.peek().kind === 'op' && this.peek().value === '...') {
            this.fail(
              'unsupported syntax',
              'list spread (...) is not supported in Milestone 1',
              this.peek().span,
            );
          }
          elements.push(this.parseExpr(1, true));
          this.skipNewlines();
          if (this.peek().kind === 'ident' && this.peek().value === 'for') {
            this.fail(
              'unsupported syntax',
              'list comprehensions are not supported in Milestone 1',
              this.peek().span,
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
          (max, el) => Math.max(max, this.heightOf(el)),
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
            this.fail(
              'unsupported syntax',
              'map spread (...) is not supported in Milestone 1',
              this.peek().span,
            );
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
            const value = this.parseExpr(1, true);
            const entrySpan = mergeSpans(keyTok.span, value.span);
            this.bumpNode(entrySpan);
            entries.push({
              key: keyTok.value,
              keySpan: keyTok.span,
              value,
              shorthand: false,
              span: entrySpan,
            });
          } else if (keyTok.kind === 'ident') {
            this.bumpNode(keyTok.span);
            entries.push({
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
          (max, entry) => Math.max(max, this.heightOf(entry.value)),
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
