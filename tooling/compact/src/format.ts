// Option-free formatter for NorthTalk Compact (`.nt`).
// Browser-safe: uses only the Compact lexer and parser.
// Preserves `//`, `/* … */` and `///` comments, enforces two-space indentation,
// same-line opening braces, newline termination, double-quoted strings, and
// single-line vs multi-line comma conventions. Idempotent on all valid input.
import type {
  CompactDecl,
  CompactExpr,
  CompactProgram,
  CompactStmt,
} from './ast';
import type { CompactDiagnostic } from './diagnostics';
import { escapeTalkBacktick } from './emitter';
import { tokenize, type CommentTrivia, type Token } from './lexer';
import type { TranspileLimits } from './limits';
import { parse } from './parser';
import type { Span } from './source';

export type FormatCompactOptions = {
  readonly filename?: string;
  readonly limits?: Partial<TranspileLimits>;
};

export type FormatCompactResult =
  | {
      readonly diagnostics: readonly [];
      readonly ok: true;
      readonly source: string;
    }
  | {
      readonly diagnostics: readonly CompactDiagnostic[];
      readonly ok: false;
      readonly source: string;
    };

const indent = (depth: number): string => '  '.repeat(depth);

/** Encodes a decoded string value as a double-quoted Compact string literal. */
const encodeCompactDoubleString = (value: string): string => {
  let out = '"';
  for (let i = 0; i < value.length; i++) {
    const ch = value[i]!;
    switch (ch) {
      case '\\':
        out += '\\\\';
        break;
      case '"':
        out += String.raw`\"`;
        break;
      case '\b':
        out += String.raw`\b`;
        break;
      case '\f':
        out += String.raw`\f`;
        break;
      case '\n':
        out += String.raw`\n`;
        break;
      case '\r':
        out += String.raw`\r`;
        break;
      case '\t':
        out += String.raw`\t`;
        break;
      case '\v':
        out += String.raw`\v`;
        break;
      case '\0': {
        const next = value[i + 1];
        out +=
          next !== undefined && next >= '0' && next <= '9'
            ? String.raw`\u0000`
            : String.raw`\0`;
        break;
      }
      default:
        out += ch;
    }
  }
  return `${out}"`;
};

const collectComments = (
  tokens: readonly Token[],
  out: CommentTrivia[],
): void => {
  for (const token of tokens) {
    if (token.leadingComments) {
      for (const comment of token.leadingComments) {
        out.push(comment);
      }
    }
    if (token.parts) {
      for (const part of token.parts) {
        if (part.kind === 'expr') {
          collectComments(part.tokens, out);
        }
      }
    }
  }
};

/** Re-indents a multi-line block comment to sit cleanly at `depth`. */
const formatBlockComment = (raw: string, depth: number): string => {
  if (!raw.includes('\n') && !raw.includes('\r')) {
    return raw;
  }
  const lines = raw.replaceAll(/\r\n?/gu, '\n').split('\n');
  const pad = indent(depth);
  return lines
    .map((line, i) => {
      if (i === 0) {
        return line.trimEnd();
      }
      const trimmed = line.trim();
      if (!trimmed) {
        return '';
      }
      return trimmed.startsWith('*')
        ? `${pad} ${trimmed}`
        : `${pad}  ${trimmed}`;
    })
    .join('\n');
};

class CompactFormatter {
  private readonly comments: CommentTrivia[];
  private commentCursor = 0;

  constructor(
    private readonly source: string,
    private readonly program: CompactProgram,
    allComments: readonly CommentTrivia[],
  ) {
    // Exclude `///` doc lines already owned by declarations so they are emitted
    // once directly above their declaration.
    const docOffsets = new Set<number>();
    for (const decl of program.declarations) {
      for (const doc of decl.docs) {
        docOffsets.add(doc.span.start.offset);
      }
    }
    this.comments = allComments
      .filter(c => !docOffsets.has(c.span.start.offset))
      .sort((a, b) => a.span.start.offset - b.span.start.offset);
  }

  format(): string {
    const out: string[] = [];
    const decls = this.program.declarations;

    for (let i = 0; i < decls.length; i++) {
      const decl = decls[i]!;
      const prev = i > 0 ? decls[i - 1] : undefined;
      const declStartOffset =
        decl.docs[0]?.span.start.offset ?? decl.span.start.offset;
      const declStartLine =
        decl.docs[0]?.span.start.line ?? decl.span.start.line;

      if (prev) {
        const blockGap =
          prev.kind === 'OnDecl' ||
          prev.kind === 'FnDecl' ||
          decl.kind === 'OnDecl' ||
          decl.kind === 'FnDecl';
        const firstComment = this.peekBefore(declStartOffset);
        const nextLine = firstComment
          ? firstComment.span.start.line
          : declStartLine;
        const hadBlankLine = nextLine - prev.span.end.line > 1;
        if (blockGap || hadBlankLine) {
          out.push('');
        }
      }

      this.emitCommentsBefore(declStartOffset, declStartLine, 0, out);
      this.emitDeclaration(decl, out);
      this.attachTrailingComment(decl.span.end.line, out);
    }

    // Emit any remaining comments after the last declaration (or in a comment-only file).
    if (this.commentCursor < this.comments.length) {
      const prevDecl = decls.at(-1);
      const nextComment = this.comments[this.commentCursor]!;
      if (
        prevDecl &&
        nextComment.span.start.line - prevDecl.span.end.line > 1
      ) {
        out.push('');
      }
      this.emitRemainingComments(0, out);
    }

    if (out.length === 0) {
      return '';
    }
    return `${out.join('\n')}\n`;
  }

  private peekBefore(offset: number): CommentTrivia | undefined {
    const next = this.comments[this.commentCursor];
    return next && next.span.start.offset < offset ? next : undefined;
  }

  private hasCommentsIn(span: Span): boolean {
    for (let i = this.commentCursor; i < this.comments.length; i++) {
      const c = this.comments[i]!;
      if (c.span.start.offset >= span.end.offset) {
        break;
      }
      if (c.span.start.offset >= span.start.offset) {
        return true;
      }
    }
    return false;
  }

  private emitComment(
    comment: CommentTrivia,
    depth: number,
    out: string[],
  ): void {
    const pad = indent(depth);
    if (comment.kind === 'block') {
      out.push(`${pad}${formatBlockComment(comment.raw, depth)}`);
    } else {
      out.push(`${pad}${comment.raw.trimEnd()}`);
    }
  }

  private emitCommentsBefore(
    limitOffset: number,
    targetLine: number,
    depth: number,
    out: string[],
  ): void {
    let lastEndLine: number | undefined;
    while (this.commentCursor < this.comments.length) {
      const comment = this.comments[this.commentCursor]!;
      if (comment.span.start.offset >= limitOffset) {
        break;
      }
      if (
        lastEndLine !== undefined &&
        comment.span.start.line - lastEndLine > 1
      ) {
        out.push('');
      }
      this.emitComment(comment, depth, out);
      lastEndLine = comment.span.end.line;
      this.commentCursor++;
    }
    if (lastEndLine !== undefined && targetLine - lastEndLine > 1) {
      out.push('');
    }
  }

  private emitRemainingComments(depth: number, out: string[]): void {
    let lastEndLine: number | undefined;
    while (this.commentCursor < this.comments.length) {
      const comment = this.comments[this.commentCursor]!;
      if (
        lastEndLine !== undefined &&
        comment.span.start.line - lastEndLine > 1
      ) {
        out.push('');
      }
      this.emitComment(comment, depth, out);
      lastEndLine = comment.span.end.line;
      this.commentCursor++;
    }
  }

  private attachTrailingComment(line: number, out: string[]): void {
    while (this.commentCursor < this.comments.length) {
      const comment = this.comments[this.commentCursor]!;
      if (comment.span.start.line !== line) {
        break;
      }
      if (comment.kind === 'block' && comment.span.end.line > line) {
        break;
      }
      const text = comment.raw.trimEnd();
      if (out.length > 0) {
        out[out.length - 1] = `${out.at(-1)} ${text}`;
      } else {
        out.push(text);
      }
      this.commentCursor++;
    }
  }

  private emitDeclaration(decl: CompactDecl, out: string[]): void {
    for (const doc of decl.docs) {
      out.push(`///${doc.text}`.trimEnd());
    }
    if (decl.kind === 'StateDecl' || decl.kind === 'ConstDecl') {
      const keyword = decl.kind === 'StateDecl' ? 'state' : 'const';
      const init = this.formatExpr(decl.init, 0);
      out.push(`${keyword} ${decl.name} = ${init}`);
      return;
    }
    const keyword = decl.kind === 'OnDecl' ? 'on' : 'fn';
    const params = decl.params.map(p => p.name).join(', ');
    const header = `${keyword} ${decl.name}(${params})`;
    const hasInnerComments = this.hasCommentsIn({
      start: decl.nameSpan.end,
      end: decl.closeBraceSpan.start,
    });
    if (decl.body.length === 0 && !hasInnerComments) {
      out.push(`${header} {}`);
      return;
    }
    out.push(`${header} {`);
    // Attach any comment on the same line as `{`.
    const openBraceLine =
      decl.params.at(-1)?.span.end.line ?? decl.nameSpan.end.line;
    this.attachTrailingComment(openBraceLine, out);
    let prevStmtEndLine: number | undefined;
    for (const stmt of decl.body) {
      const nextComment = this.peekBefore(stmt.span.start.offset);
      const nextStartLine = nextComment
        ? nextComment.span.start.line
        : stmt.span.start.line;
      if (
        prevStmtEndLine !== undefined &&
        nextStartLine - prevStmtEndLine > 1
      ) {
        out.push('');
      }
      this.emitCommentsBefore(
        stmt.span.start.offset,
        stmt.span.start.line,
        1,
        out,
      );
      this.emitStatement(stmt, 1, out);
      this.attachTrailingComment(stmt.span.end.line, out);
      prevStmtEndLine = stmt.span.end.line;
    }
    // Emit any dangling comments inside the block before `}`.
    this.emitCommentsBefore(
      decl.closeBraceSpan.start.offset,
      decl.closeBraceSpan.start.line,
      1,
      out,
    );
    out.push('}');
  }

  private emitStatement(stmt: CompactStmt, depth: number, out: string[]): void {
    const pad = indent(depth);
    switch (stmt.kind) {
      case 'AssignStmt': {
        const value = this.formatExpr(stmt.value, depth);
        out.push(`${pad}${stmt.target} ${stmt.op} ${value}`);
        return;
      }
      case 'SayStmt': {
        const arg = this.formatExpr(stmt.arg, depth);
        out.push(`${pad}say(${arg})`);
        return;
      }
      case 'ReturnStmt': {
        if (!stmt.value) {
          out.push(`${pad}return`);
        } else {
          const value = this.formatExpr(stmt.value, depth);
          out.push(`${pad}return ${value}`);
        }
        return;
      }
      case 'ThrowStmt': {
        const value = this.formatExpr(stmt.value, depth);
        out.push(`${pad}throw ${value}`);
      }
    }
  }

  private formatExpr(expr: CompactExpr, depth: number): string {
    switch (expr.kind) {
      case 'NameExpr':
        return expr.name;
      case 'NumberExpr': {
        if (!expr.unit) {
          return expr.raw;
        }
        const hadSpace =
          expr.unit.span.start.offset >
          expr.span.start.offset + expr.raw.length;
        return hadSpace
          ? `${expr.raw} ${expr.unit.raw}`
          : `${expr.raw}${expr.unit.raw}`;
      }
      case 'BoolExpr':
        return expr.value ? 'true' : 'false';
      case 'NothingExpr':
        return 'nothing';
      case 'StringExpr':
        return expr.quoteStyle === 'raw'
          ? this.source.slice(expr.span.start.offset, expr.span.end.offset)
          : encodeCompactDoubleString(expr.value);
      case 'TemplateExpr': {
        let out = '`';
        for (const part of expr.parts) {
          out +=
            part.kind === 'text'
              ? escapeTalkBacktick(part.value)
              : `\${${this.formatExpr(part.expr, depth)}}`;
        }
        return `${out}\``;
      }
      case 'ListExpr': {
        if (expr.elements.length === 0) {
          return this.formatEmptyContainer('[', ']', expr.span, depth);
        }
        const multi =
          expr.span.start.line < expr.span.end.line ||
          this.hasCommentsIn(expr.span);
        if (!multi) {
          return `[${expr.elements.map(e => this.formatExpr(e, depth)).join(', ')}]`;
        }
        return this.formatMultilineList(expr.elements, expr.span, depth);
      }
      case 'MapExpr': {
        if (expr.entries.length === 0) {
          return this.formatEmptyContainer('{', '}', expr.span, depth);
        }
        const multi =
          expr.span.start.line < expr.span.end.line ||
          this.hasCommentsIn(expr.span);
        if (!multi) {
          const items = expr.entries.map(entry =>
            entry.shorthand
              ? entry.key
              : `${entry.key}: ${this.formatExpr(entry.value, depth)}`,
          );
          return `{${items.join(', ')}}`;
        }
        return this.formatMultilineMap(expr.entries, expr.span, depth);
      }
      case 'UnaryExpr':
        return `${expr.op}${this.formatExpr(expr.operand, depth)}`;
      case 'BinaryExpr':
        return `${this.formatExpr(expr.left, depth)} ${expr.op} ${this.formatExpr(expr.right, depth)}`;
      case 'IndexExpr':
        return `${this.formatExpr(expr.target, depth)}[${this.formatExpr(expr.index, depth)}]`;
      case 'MemberExpr':
        return `${this.formatExpr(expr.target, depth)}${expr.optional ? '?.' : '.'}${expr.property}`;
      case 'CallExpr': {
        const callee = this.formatExpr(expr.callee, depth);
        if (expr.args.length === 0) {
          return `${callee}()`;
        }
        const multi =
          expr.parenSpan.start.line < expr.span.end.line ||
          this.hasCommentsIn({
            start: expr.parenSpan.start,
            end: expr.span.end,
          });
        if (!multi) {
          return `${callee}(${expr.args.map(a => this.formatExpr(a, depth)).join(', ')})`;
        }
        return `${callee}${this.formatMultilineArgs(expr.args, expr.span, depth)}`;
      }
      case 'ParenExpr':
        return `(${this.formatExpr(expr.expr, depth)})`;
    }
  }

  private formatEmptyContainer(
    open: string,
    close: string,
    span: Span,
    depth: number,
  ): string {
    if (!this.hasCommentsIn(span)) {
      return `${open}${close}`;
    }
    const lines = [open];
    this.emitCommentsBefore(span.end.offset, span.end.line, depth + 1, lines);
    lines.push(`${indent(depth)}${close}`);
    return lines.join('\n');
  }

  private formatMultilineList(
    elements: readonly CompactExpr[],
    span: Span,
    depth: number,
  ): string {
    const lines = ['['];
    const itemDepth = depth + 1;
    for (const el of elements) {
      this.emitCommentsBefore(
        el.span.start.offset,
        el.span.start.line,
        itemDepth,
        lines,
      );
      lines.push(`${indent(itemDepth)}${this.formatExpr(el, itemDepth)},`);
      this.attachTrailingComment(el.span.end.line, lines);
    }
    this.emitCommentsBefore(span.end.offset, span.end.line, itemDepth, lines);
    lines.push(`${indent(depth)}]`);
    return lines.join('\n');
  }

  private formatMultilineMap(
    entries: readonly {
      readonly key: string;
      readonly shorthand: boolean;
      readonly span: Span;
      readonly value: CompactExpr;
    }[],
    span: Span,
    depth: number,
  ): string {
    const lines = ['{'];
    const itemDepth = depth + 1;
    for (const entry of entries) {
      this.emitCommentsBefore(
        entry.span.start.offset,
        entry.span.start.line,
        itemDepth,
        lines,
      );
      const rendered = entry.shorthand
        ? entry.key
        : `${entry.key}: ${this.formatExpr(entry.value, itemDepth)}`;
      lines.push(`${indent(itemDepth)}${rendered},`);
      this.attachTrailingComment(entry.span.end.line, lines);
    }
    this.emitCommentsBefore(span.end.offset, span.end.line, itemDepth, lines);
    lines.push(`${indent(depth)}}`);
    return lines.join('\n');
  }

  private formatMultilineArgs(
    args: readonly CompactExpr[],
    span: Span,
    depth: number,
  ): string {
    const lines = ['('];
    const itemDepth = depth + 1;
    for (const arg of args) {
      this.emitCommentsBefore(
        arg.span.start.offset,
        arg.span.start.line,
        itemDepth,
        lines,
      );
      lines.push(`${indent(itemDepth)}${this.formatExpr(arg, itemDepth)},`);
      this.attachTrailingComment(arg.span.end.line, lines);
    }
    this.emitCommentsBefore(span.end.offset, span.end.line, itemDepth, lines);
    lines.push(`${indent(depth)})`);
    return lines.join('\n');
  }
}

/**
 * Formats NorthTalk Compact (`.nt`) source according to the Compact style
 * conventions. On syntax errors, returns `{ ok: false, source, diagnostics }`.
 */
export const formatCompact = (
  source: string,
  options?: FormatCompactOptions,
): FormatCompactResult => {
  const lexed = tokenize(source, options);
  if (!lexed.ok) {
    return { ok: false, source, diagnostics: lexed.diagnostics };
  }
  const parsed = parse(source, options);
  if (!parsed.ok) {
    return { ok: false, source, diagnostics: parsed.diagnostics };
  }
  const comments: CommentTrivia[] = [];
  collectComments(lexed.tokens, comments);
  const formatted = new CompactFormatter(
    source,
    parsed.program,
    comments,
  ).format();
  return { ok: true, source: formatted, diagnostics: [] };
};
