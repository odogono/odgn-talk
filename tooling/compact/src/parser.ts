// Recursive-descent / precedence-climbing parser for NorthTalk Compact (.nt).
// Produces a distinct Compact AST and rejects unsupported syntax with no partial output.
import type {
  AssignOp,
  AssignTarget,
  BinaryOp,
  CompactDecl,
  CompactExpr,
  CompactProgram,
  CompactStmt,
  CountingClause,
  DocCommentLine,
  ForBinding,
  ForMapField,
  IfBranch,
  ListItem,
  MapEntry,
  ParamNode,
  TargetStep,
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
  'pass',
  'veto',
]);

const DEFERRED_EXPR_OPERATORS = new Set(['is', 'as', 'matches']);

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
]);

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
  if (tok.kind === 'ident' && (tok.value === 'div' || tok.value === 'in')) {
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
        `expected a top-level declaration ('on', 'fn', 'state', or 'const'), found ${this.describe(tok)}`,
        tok.span,
      );
    }
    if (DEFERRED_DECL_KEYWORDS.has(tok.value)) {
      this.fail(
        'unsupported syntax',
        `'${tok.value}' declarations are not supported in Milestone 2`,
        tok.span,
      );
    }
    switch (tok.value) {
      case 'on':
        return this.parseHandlerOrFn('OnDecl', docs);
      case 'fn':
        return this.parseHandlerOrFn('FnDecl', docs);
      case 'state':
        return this.parseStateDecl(docs);
      case 'const':
        return this.parseConstDecl(docs);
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
      const paramTok = this.expectBindingIdent('parameter name');
      if (this.peek().kind === 'op' && this.peek().value === ':') {
        this.fail(
          'unsupported syntax',
          'parameter Shape annotations are not supported in Milestone 2',
          this.peek().span,
        );
      }
      let defaultExpr: CompactExpr | undefined;
      if (this.peek().kind === 'op' && this.peek().value === '=') {
        if (kind === 'OnDecl') {
          this.fail(
            'unsupported syntax',
            'handler parameters cannot have default values; defaults are supported on fn parameters',
            this.peek().span,
          );
        }
        this.advance();
        this.skipNewlines();
        defaultExpr = this.parseExpression(true);
      }
      const paramSpan = defaultExpr
        ? mergeSpans(paramTok.span, defaultExpr.span)
        : paramTok.span;
      this.bumpNode(paramSpan);
      params.push({
        kind: 'Param',
        name: paramTok.value,
        span: paramTok.span,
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

    // Reject Milestone 3+ handler/function modifiers explicitly.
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
        `handler modifier '${next.value}' is not supported in Milestone 2`,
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

  private parseConstDecl(docs: readonly DocCommentLine[]): CompactDecl {
    const kw = this.advance();
    const nameTok = this.expectBindingIdent('constant name');
    this.expectOp('=');
    const init = this.parseExpression(false);
    const span = mergeSpans(kw.span, init.span);
    this.bumpNode(span);
    return {
      kind: 'ConstDecl',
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
      body,
      closeBraceSpan,
      span,
    };
  }

  private parseWhileOrUntilStmt(kind: 'WhileStmt' | 'UntilStmt'): CompactStmt {
    const kw = this.advance();
    const cond = this.parseExpression(false);
    const counting = this.parseOptionalCounting();
    const { body, closeBraceSpan } = this.parseBlock();
    const span = mergeSpans(kw.span, closeBraceSpan);
    this.bumpNode(span);
    return {
      kind,
      keywordSpan: kw.span,
      cond,
      ...(counting ? { counting } : {}),
      body,
      closeBraceSpan,
      span,
    };
  }

  private parseRepeatStmt(): CompactStmt {
    const kw = this.advance();
    const count = this.parseExpression(false);
    const counting = this.parseOptionalCounting();
    const { body, closeBraceSpan } = this.parseBlock();
    const span = mergeSpans(kw.span, closeBraceSpan);
    this.bumpNode(span);
    return {
      kind: 'RepeatStmt',
      keywordSpan: kw.span,
      count,
      ...(counting ? { counting } : {}),
      body,
      closeBraceSpan,
      span,
    };
  }

  private parseLoopStmt(): CompactStmt {
    const kw = this.advance();
    const counting = this.parseOptionalCounting();
    const { body, closeBraceSpan } = this.parseBlock();
    const span = mergeSpans(kw.span, closeBraceSpan);
    this.bumpNode(span);
    return {
      kind: 'LoopStmt',
      keywordSpan: kw.span,
      ...(counting ? { counting } : {}),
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
    const targetExpr = this.parsePostfix(false);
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
    const targetExpr = this.parsePostfix(false);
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

  private toAssignTarget(expr: CompactExpr): AssignTarget {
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
      if (cur.kind === 'SliceExpr') {
        this.fail(
          'unsupported syntax',
          'slice writes are not supported in Milestone 2; slice targets are read-only pending slice-write specification',
          cur.bracketSpan,
        );
      }
      this.fail(
        'not a container',
        'assignment or mutation target must be a variable, member, or bracket path',
        expr.span,
      );
    }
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
      if (DEFERRED_STMT_KEYWORDS.has(tok.value)) {
        this.fail(
          'unsupported syntax',
          `'${tok.value}' statements are not supported in Milestone 2`,
          tok.span,
        );
      }

      switch (tok.value) {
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
      !DEFERRED_STMT_KEYWORDS.has(tok.value) &&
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
    if (this.isLambdaParenList()) {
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

      if (tok.kind === 'op' && tok.value === '=>') {
        this.fail(
          'unexpected token',
          "expected a parameter list before '=>'",
          tok.span,
        );
      }
      if (tok.kind === 'ident' && DEFERRED_EXPR_OPERATORS.has(tok.value)) {
        this.fail(
          'unsupported syntax',
          `'${tok.value}' expressions are not supported in Milestone 2`,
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
        this.parseBinary(nextMinPrec, ignoreNewlines),
      );
      const span = mergeSpans(left.span, right.span);
      this.bumpNode(span);

      if (op === '..') {
        left = this.recordExpr(
          {
            kind: 'RangeExpr',
            start: left,
            dotsSpan: opTok.span,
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
            opSpan: opTok.span,
            left,
            right,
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
          if (this.peek().kind === 'op' && this.peek().value === ']') {
            this.fail(
              'unexpected token',
              'expected an index or slice expression inside []',
              this.peek().span,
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
            // E.g. `report[line 2]` chunk selector (Milestone 4).
            this.fail(
              'unsupported syntax',
              'chunk selectors and multi-part bracket forms are not supported in Milestone 2',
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
                'spread arguments (...) are not supported in Milestone 2',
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
                'labelled call arguments are not supported in Milestone 2',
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
          `'${idTok.value}' is not supported in Milestone 2`,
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
          if (this.peek().kind === 'ident' && this.peek().value === 'for') {
            this.fail(
              'unsupported syntax',
              'list comprehensions are not supported in Milestone 2',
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
