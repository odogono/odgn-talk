// Option-free formatter for NorthTalk Compact (`.nt`).
// Browser-safe: uses only the Compact lexer and parser.
// Preserves `//`, `/* … */` and `///` comments, enforces two-space indentation,
// same-line opening braces, newline termination, double-quoted strings, and
// single-line vs multi-line comma conventions. Idempotent on all valid input.
import type {
  AssignTarget,
  BinaryFieldType,
  BinarySizeExpr,
  CallArg,
  CollectingClause,
  CompactDecl,
  CompactExpr,
  CompactPattern,
  CompactProgram,
  CompactShapeExpr,
  CompactStmt,
  CountingClause,
  ForBinding,
  ListItem,
  MapEntry,
  OnParamNode,
  ParamNode,
  PathExpr,
  TextPatternAlt,
  TextPatternAtom,
  TextPatternElem,
  TextPatternExpr,
  WaitEventPattern,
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
    if (token.pathSegments) {
      for (const seg of token.pathSegments) {
        if (seg.kind === 'hole' || seg.kind === 'splice') {
          collectComments(seg.tokens, out);
        }
      }
    }
    if (token.spliceTokens) {
      collectComments(token.spliceTokens, out);
    }
  }
};

/** Re-indents a multi-line block comment to sit cleanly at `depth`, preserving relative indentation. */
const formatBlockComment = (raw: string, depth: number): string => {
  if (!raw.includes('\n') && !raw.includes('\r')) {
    return raw.trimEnd();
  }
  const lines = raw.replaceAll(/\r\n?/gu, '\n').split('\n');
  const pad = indent(depth);
  const tail = lines.slice(1);
  const nonEmptyTail = tail.filter(line => line.trim().length > 0);
  const allStarred =
    nonEmptyTail.length > 0 &&
    nonEmptyTail.every(line => line.trimStart().startsWith('*'));
  if (allStarred) {
    return [
      lines[0]!.trimEnd(),
      ...tail.map(line => {
        const trimmed = line.trim();
        return trimmed ? `${pad} ${trimmed}` : '';
      }),
    ].join('\n');
  }
  const commonIndent = nonEmptyTail.reduce((min, line) => {
    const spaces = /^[ \t]*/u.exec(line)![0].length;
    return Math.min(min, spaces);
  }, Infinity);
  const strip = Number.isFinite(commonIndent) ? commonIndent : 0;
  return [
    lines[0]!.trimEnd(),
    ...tail.map(line => {
      if (!line.trim()) {
        return '';
      }
      return `${pad}${line.slice(strip).trimEnd()}`;
    }),
  ].join('\n');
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
      const nextDecl = decls[i + 1];
      const nextDeclOffset = nextDecl
        ? (nextDecl.docs[0]?.span.start.offset ?? nextDecl.span.start.offset)
        : undefined;
      this.attachTrailingComment(decl.span.end.line, out, nextDeclOffset);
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

  private attachTrailingComment(
    line: number,
    out: string[],
    beforeOffset?: number,
  ): void {
    while (this.commentCursor < this.comments.length) {
      const comment = this.comments[this.commentCursor]!;
      if (comment.span.start.offset >= (beforeOffset ?? Infinity)) {
        break;
      }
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
    if (decl.kind === 'UseDecl') {
      const items = decl.items
        .map(item => (item.alias ? `${item.name} as ${item.alias}` : item.name))
        .join(', ');
      out.push(`use { ${items} } from ${decl.from}`);
      return;
    }
    if (decl.kind === 'ShapeDecl') {
      const priv = decl.private ? 'private ' : '';
      out.push(
        `${priv}shape ${decl.name} = ${this.formatShapeExpr(decl.shape, 0)}`,
      );
      return;
    }
    if (decl.kind === 'StateDecl' || decl.kind === 'ConstDecl') {
      const priv = decl.kind === 'ConstDecl' && decl.private ? 'private ' : '';
      const keyword = decl.kind === 'StateDecl' ? 'state' : 'const';
      if (!decl.init) {
        out.push(`${priv}${keyword} ${decl.name}`);
      } else {
        const init = this.formatExpr(decl.init, 0);
        out.push(`${priv}${keyword} ${decl.name} = ${init}`);
      }
      return;
    }
    const priv = decl.private ? 'private ' : '';
    const keyword = decl.kind === 'OnDecl' ? 'on' : 'fn';
    const params =
      decl.kind === 'OnDecl'
        ? decl.params.map(p => this.formatOnParam(p)).join(', ')
        : decl.params.map(p => this.formatParam(p, 0)).join(', ');
    const guard =
      decl.kind === 'OnDecl' && decl.guard
        ? ` where ${this.formatExpr(decl.guard, 0)}`
        : '';
    const modifiers =
      decl.kind === 'OnDecl' && decl.modifiers && decl.modifiers.length > 0
        ? ` ${decl.modifiers
            .map(m => (m.kind === 'during' ? `during ${m.name}` : m.kind))
            .join(', ')}`
        : '';
    const header = `${priv}${keyword} ${decl.name}(${params})${guard}${modifiers}`;
    const hasInnerComments = this.hasCommentsIn({
      start: decl.nameSpan.end,
      end: decl.closeBraceSpan.start,
    });
    if (decl.body.length === 0 && !hasInnerComments) {
      out.push(`${header} {}`);
    } else {
      out.push(`${header} {`);
      // Attach any comment on the same line as `{`.
      const openBraceLine =
        (decl.kind === 'OnDecl' && decl.modifiers?.at(-1)?.span.end.line) ||
        (decl.kind === 'OnDecl' && decl.guard?.span.end.line) ||
        decl.params.at(-1)?.span.end.line ||
        decl.nameSpan.end.line;
      this.emitBlockBody(decl.body, openBraceLine, decl.closeBraceSpan, 0, out);
      out.push('}');
    }
    if (decl.kind === 'OnDecl' && decl.finallyBody !== undefined) {
      const finClose = decl.finallyCloseBraceSpan ?? decl.closeBraceSpan;
      const finKwLine =
        decl.finallyKeywordSpan?.end.line ?? decl.closeBraceSpan.end.line;
      const finHasComments = this.hasCommentsIn({
        start: decl.finallyKeywordSpan?.end ?? decl.closeBraceSpan.end,
        end: finClose.start,
      });
      if (decl.finallyBody.length === 0 && !finHasComments) {
        out[out.length - 1] = `${out.at(-1)} finally {}`;
      } else {
        out[out.length - 1] = `${out.at(-1)} finally {`;
        this.emitBlockBody(decl.finallyBody, finKwLine, finClose, 0, out);
        out.push('}');
      }
    }
  }

  private formatParam(param: ParamNode, depth: number): string {
    const typed = param.shape
      ? `${param.name}: ${param.shape.name}`
      : param.name;
    return param.default
      ? `${typed} = ${this.formatExpr(param.default, depth)}`
      : typed;
  }

  private formatOnParam(param: OnParamNode): string {
    const label = param.label ? `${param.label} ` : '';
    const pat = this.formatPattern(param.pattern);
    const shape = param.shape ? `: ${param.shape.name}` : '';
    return `${label}${pat}${shape}`;
  }

  private formatPattern(pattern: CompactPattern): string {
    switch (pattern.kind) {
      case 'WildcardPattern':
        return '_';
      case 'IdentPattern':
        return pattern.name;
      case 'PinPattern':
        return `^${pattern.name}`;
      case 'LiteralPattern':
        return `${pattern.negative ? '-' : ''}${this.formatExpr(pattern.literal, 0)}`;
      case 'ListPattern':
        return `[${pattern.items
          .map(item =>
            item.kind === 'RestItem'
              ? `...${item.binding ?? ''}`
              : this.formatPattern(item.pattern),
          )
          .join(', ')}]`;
      case 'MapPattern':
        return `{${pattern.entries
          .map(entry =>
            entry.shorthand
              ? entry.key
              : `${this.formatMapKey(entry)}: ${this.formatPattern(entry.pattern)}`,
          )
          .join(', ')}}`;
      case 'AliasPattern':
        return `${this.formatPattern(pattern.pattern)} as ${pattern.alias}`;
      case 'PathPattern':
        return pattern.pattern
          ? `${this.formatPathExpr(pattern.path, 0)} is ${this.formatPattern(pattern.pattern)}`
          : this.formatPathExpr(pattern.path, 0);
      case 'TextPatternPattern':
        return this.formatTextPatternExpr(pattern.pattern, 0);
      case 'BinaryPattern':
        return `<<${pattern.fields
          .map(field => {
            switch (field.kind) {
              case 'BinRestField':
                return `...${field.binding ?? ''}${field.asText ? ' as text' : ''}`;
              case 'BinNumberField':
                return field.raw;
              case 'BinStringField':
                return encodeCompactDoubleString(field.literal.value);
              case 'BinTypedField':
                return `${field.name}: ${this.formatBinaryFieldType(field.fieldType, 0)}`;
            }
          })
          .join(', ')}>>`;
    }
  }

  private formatBinarySize(size: BinarySizeExpr, depth: number): string {
    switch (size.kind) {
      case 'BinSizeNumber':
        return size.raw;
      case 'BinSizePin':
        return `^${size.name}`;
      case 'BinSizeName':
        return size.name;
      case 'BinSizeParen':
        return `(${this.formatExpr(size.expr, depth)})`;
    }
  }

  private formatBinaryFieldType(
    fieldType: BinaryFieldType,
    depth: number,
  ): string {
    if (fieldType.kind === 'BinIntType') {
      return fieldType.byteOrder
        ? `${fieldType.intType} ${fieldType.byteOrder}`
        : fieldType.intType;
    }
    return `${this.formatBinarySize(fieldType.size, depth)} ${fieldType.unit}${fieldType.asText ? ' as text' : ''}`;
  }

  private formatWaitEventPattern(event: WaitEventPattern): string {
    return `${event.name}(${event.params.map(p => this.formatOnParam(p)).join(', ')})`;
  }

  private formatShapeExpr(shape: CompactShapeExpr, depth: number): string {
    switch (shape.kind) {
      case 'ShapeUnion':
        return shape.members
          .map(member => this.formatShapeExpr(member, depth))
          .join(' | ');
      case 'ShapeOptional': {
        const inner = this.formatShapeExpr(shape.inner, depth);
        if (shape.inner.kind === 'ShapeOptional') {
          return `optional ${inner}`;
        }
        return shape.inner.kind === 'ShapeUnion' ? `(${inner})?` : `${inner}?`;
      }
      case 'ShapeList':
        return `[${this.formatShapeExpr(shape.element, depth)}]`;
      case 'ShapeObject':
        return `object ${shape.objectKind}`;
      case 'ShapeQuantity':
        return `quantity of ${shape.unitKind}`;
      case 'ShapeLiteral':
        return `${shape.negative ? '-' : ''}${this.formatExpr(shape.literal, depth)}`;
      case 'ShapeName':
        return shape.name;
      case 'ShapeParen':
        return `(${this.formatShapeExpr(shape.inner, depth)})`;
      case 'ShapeMap': {
        if (shape.fields.length === 0 && !shape.open) {
          return '{}';
        }
        const multi =
          shape.span.start.line < shape.span.end.line ||
          this.hasCommentsIn(shape.span);
        if (!multi) {
          const parts = shape.fields.map(
            f =>
              `${this.formatMapKey(f)}${f.optional ? '?' : ''}: ${this.formatShapeExpr(f.shape, depth)}`,
          );
          if (shape.open) {
            parts.push('...');
          }
          return `{${parts.join(', ')}}`;
        }
        const itemDepth = depth + 1;
        const lines = ['{'];
        for (const f of shape.fields) {
          this.emitCommentsBefore(
            f.span.start.offset,
            f.span.start.line,
            itemDepth,
            lines,
          );
          lines.push(
            `${indent(itemDepth)}${this.formatMapKey(f)}${f.optional ? '?' : ''}: ${this.formatShapeExpr(f.shape, itemDepth)},`,
          );
        }
        if (shape.open) {
          lines.push(`${indent(itemDepth)}...`);
        }
        this.emitCommentsBefore(
          shape.span.end.offset,
          shape.span.end.line,
          itemDepth,
          lines,
        );
        lines.push(`${indent(depth)}}`);
        return lines.join('\n');
      }
    }
  }

  private formatCallArgs(args: readonly CallArg[], depth: number): string {
    return args
      .map(arg => {
        const prefix = arg.label ? `${arg.label}: ` : arg.spread ? '...' : '';
        return `${prefix}${this.formatExpr(arg.expr, depth)}`;
      })
      .join(', ');
  }

  private formatAssignTarget(target: AssignTarget, depth: number): string {
    let out = target.targetRoot ? 'the target' : target.root;
    for (const step of target.steps) {
      if (step.kind === 'MemberStep') {
        out += `.${step.property}`;
      } else if (step.kind === 'IndexStep') {
        out += `[${this.formatExpr(step.index, depth)}]`;
      } else if (step.kind === 'ChunkStep') {
        const body = step.isSlice
          ? `${step.start ? this.formatExpr(step.start, depth) : ''}:${step.end ? this.formatExpr(step.end, depth) : ''}`
          : this.formatExpr(step.index!, depth);
        const delim = step.delimiter
          ? ` delimited by ${this.formatExpr(step.delimiter, depth)}`
          : '';
        out += `[${step.chunkKind} ${body}${delim}]`;
      } else {
        out += ` at ${this.formatExpr(step.path, depth)}`;
      }
    }
    return out;
  }

  private formatCounting(counting: CountingClause | undefined): string {
    return counting ? ` counting ${counting.name}` : '';
  }

  private formatCollecting(
    collecting: CollectingClause | undefined,
    depth: number,
  ): string {
    return collecting
      ? ` collecting ${this.formatExpr(collecting.expr, depth)} into ${collecting.target}`
      : '';
  }

  private formatForBinding(binding: ForBinding): string {
    if (binding.kind === 'IdentBinding') {
      return binding.name;
    }
    const fields = binding.fields.map(field =>
      field.shorthand
        ? field.key
        : `${this.formatMapKey(field)}: ${field.binding}`,
    );
    return `{${fields.join(', ')}}`;
  }

  private emitBlockBody(
    body: readonly CompactStmt[],
    openBraceLine: number,
    closeBraceSpan: Span,
    depth: number,
    out: string[],
  ): void {
    const innerDepth = depth + 1;
    const firstStmtOffset =
      body[0]?.span.start.offset ?? closeBraceSpan.start.offset;
    this.attachTrailingComment(openBraceLine, out, firstStmtOffset);
    let prevStmtEndLine: number | undefined;
    for (let i = 0; i < body.length; i++) {
      const stmt = body[i]!;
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
        innerDepth,
        out,
      );
      this.emitStatement(stmt, innerDepth, out);
      const nextStmtOffset =
        body[i + 1]?.span.start.offset ?? closeBraceSpan.start.offset;
      this.attachTrailingComment(stmt.span.end.line, out, nextStmtOffset);
      prevStmtEndLine = stmt.span.end.line;
    }
    this.emitCommentsBefore(
      closeBraceSpan.start.offset,
      closeBraceSpan.start.line,
      innerDepth,
      out,
    );
  }

  private emitStatement(stmt: CompactStmt, depth: number, out: string[]): void {
    const pad = indent(depth);
    switch (stmt.kind) {
      case 'AssignStmt': {
        const target = this.formatAssignTarget(stmt.target, depth);
        const value = this.formatExpr(stmt.value, depth);
        out.push(`${pad}${target} ${stmt.op} ${value}`);
        return;
      }
      case 'AppendStmt':
      case 'PrependStmt': {
        const kw = stmt.kind === 'AppendStmt' ? 'append' : 'prepend';
        const value = this.formatExpr(stmt.value, depth);
        const target = this.formatAssignTarget(stmt.target, depth);
        out.push(
          `${pad}${kw} ${stmt.spread ? '...' : ''}${value} to ${target}`,
        );
        return;
      }
      case 'DeleteStmt': {
        const target = this.formatAssignTarget(stmt.target, depth);
        out.push(`${pad}delete ${target}`);
        return;
      }
      case 'LetStmt': {
        const pat = this.formatPattern(stmt.pattern);
        const val = this.formatExpr(stmt.value, depth);
        out.push(`${pad}let ${pat} = ${val}`);
        return;
      }
      case 'MatchStmt': {
        const subj = this.formatExpr(stmt.subject, depth);
        const ic = stmt.ignoringCase ? ' ignoring case' : '';
        out.push(`${pad}match ${subj}${ic} {`);
        const openLine = stmt.subject.span.end.line;
        const firstArmOffset =
          stmt.arms[0]?.span.start.offset ?? stmt.closeBraceSpan.start.offset;
        this.attachTrailingComment(openLine, out, firstArmOffset);
        const armDepth = depth + 1;
        const armPad = indent(armDepth);
        let prevArmEndLine: number | undefined;
        for (let i = 0; i < stmt.arms.length; i++) {
          const arm = stmt.arms[i]!;
          const nextComment = this.peekBefore(arm.span.start.offset);
          const nextStartLine = nextComment
            ? nextComment.span.start.line
            : arm.span.start.line;
          if (
            prevArmEndLine !== undefined &&
            nextStartLine - prevArmEndLine > 1
          ) {
            out.push('');
          }
          this.emitCommentsBefore(
            arm.span.start.offset,
            arm.span.start.line,
            armDepth,
            out,
          );
          const contains = arm.contains ? 'contains ' : '';
          const pat = this.formatPattern(arm.pattern);
          const guard = arm.guard
            ? ` where ${this.formatExpr(arm.guard, armDepth)}`
            : '';
          const head = `${armPad}${contains}${pat}${guard} =>`;
          const hadBlock = this.source
            .slice(arm.arrowSpan.end.offset, arm.span.end.offset)
            .trimStart()
            .startsWith('{');
          if (!hadBlock && arm.body.length === 1) {
            const savedCommentCursor = this.commentCursor;
            const stmtLines: string[] = [];
            this.emitStatement(arm.body[0]!, 0, stmtLines);
            if (stmtLines.length === 1) {
              out.push(`${head} ${stmtLines[0]!.trimStart()}`);
            } else {
              this.commentCursor = savedCommentCursor;
              out.push(`${head} {`);
              for (const inner of arm.body) {
                this.emitStatement(inner, armDepth + 1, out);
              }
              out.push(`${armPad}}`);
            }
          } else {
            out.push(`${head} {`);
            const closeSpan: Span = {
              start: {
                line: arm.span.end.line,
                col: arm.span.end.col,
                offset: Math.max(
                  arm.arrowSpan.end.offset,
                  arm.span.end.offset - 1,
                ),
              },
              end: arm.span.end,
            };
            this.emitBlockBody(
              arm.body,
              arm.arrowSpan.end.line,
              closeSpan,
              armDepth,
              out,
            );
            out.push(`${armPad}}`);
          }
          const nextArmOffset =
            stmt.arms[i + 1]?.span.start.offset ??
            stmt.closeBraceSpan.start.offset;
          this.attachTrailingComment(arm.span.end.line, out, nextArmOffset);
          prevArmEndLine = arm.span.end.line;
        }
        this.emitCommentsBefore(
          stmt.closeBraceSpan.start.offset,
          stmt.closeBraceSpan.start.line,
          armDepth,
          out,
        );
        out.push(`${pad}}`);
        return;
      }
      case 'ReplaceStmt': {
        const first = stmt.first ? 'first ' : '';
        const pat = this.formatExpr(stmt.pattern, depth);
        const target = this.formatAssignTarget(stmt.target, depth);
        const rep = this.formatExpr(stmt.replacement, depth);
        const ic = stmt.ignoringCase ? ' ignoring case' : '';
        out.push(`${pad}replace ${first}${pat} in ${target} with ${rep}${ic}`);
        return;
      }
      case 'IfStmt': {
        for (let i = 0; i < stmt.branches.length; i++) {
          const branch = stmt.branches[i]!;
          const cond = this.formatExpr(branch.cond, depth);
          if (i === 0) {
            out.push(`${pad}if ${cond} {`);
          } else {
            out[out.length - 1] = `${out.at(-1)} else if ${cond} {`;
          }
          this.emitBlockBody(
            branch.body,
            branch.cond.span.end.line,
            branch.closeBraceSpan,
            depth,
            out,
          );
          out.push(`${pad}}`);
        }
        if (stmt.elseBody) {
          out[out.length - 1] = `${out.at(-1)} else {`;
          this.emitBlockBody(
            stmt.elseBody,
            stmt.elseKeywordSpan?.end.line ?? stmt.span.start.line,
            stmt.closeBraceSpan,
            depth,
            out,
          );
          out.push(`${pad}}`);
        }
        return;
      }
      case 'ForStmt': {
        const idxPrefix = stmt.indexBinding
          ? `${stmt.indexBinding.name}, `
          : '';
        const binding = this.formatForBinding(stmt.binding);
        const iterable = this.formatExpr(stmt.iterable, depth);
        const step = stmt.step
          ? ` by ${this.formatExpr(stmt.step, depth)}`
          : '';
        const counting = this.formatCounting(stmt.counting);
        const collecting = this.formatCollecting(stmt.collecting, depth);
        const openLine =
          stmt.collecting?.span.end.line ??
          stmt.counting?.span.end.line ??
          stmt.step?.span.end.line ??
          stmt.iterable.span.end.line;
        out.push(
          `${pad}for ${idxPrefix}${binding} in ${iterable}${step}${counting}${collecting} {`,
        );
        this.emitBlockBody(
          stmt.body,
          openLine,
          stmt.closeBraceSpan,
          depth,
          out,
        );
        out.push(`${pad}}`);
        return;
      }
      case 'WhileStmt':
      case 'UntilStmt': {
        const kw = stmt.kind === 'WhileStmt' ? 'while' : 'until';
        const cond = this.formatExpr(stmt.cond, depth);
        const counting = this.formatCounting(stmt.counting);
        const collecting = this.formatCollecting(stmt.collecting, depth);
        const openLine =
          stmt.collecting?.span.end.line ??
          stmt.counting?.span.end.line ??
          stmt.cond.span.end.line;
        out.push(`${pad}${kw} ${cond}${counting}${collecting} {`);
        this.emitBlockBody(
          stmt.body,
          openLine,
          stmt.closeBraceSpan,
          depth,
          out,
        );
        out.push(`${pad}}`);
        return;
      }
      case 'RepeatStmt': {
        const count = this.formatExpr(stmt.count, depth);
        const counting = this.formatCounting(stmt.counting);
        const collecting = this.formatCollecting(stmt.collecting, depth);
        const openLine =
          stmt.collecting?.span.end.line ??
          stmt.counting?.span.end.line ??
          stmt.count.span.end.line;
        out.push(`${pad}repeat ${count}${counting}${collecting} {`);
        this.emitBlockBody(
          stmt.body,
          openLine,
          stmt.closeBraceSpan,
          depth,
          out,
        );
        out.push(`${pad}}`);
        return;
      }
      case 'LoopStmt': {
        const counting = this.formatCounting(stmt.counting);
        const collecting = this.formatCollecting(stmt.collecting, depth);
        const openLine =
          stmt.collecting?.span.end.line ??
          stmt.counting?.span.end.line ??
          stmt.keywordSpan.end.line;
        out.push(`${pad}loop${counting}${collecting} {`);
        this.emitBlockBody(
          stmt.body,
          openLine,
          stmt.closeBraceSpan,
          depth,
          out,
        );
        out.push(`${pad}}`);
        return;
      }
      case 'BreakStmt':
        out.push(`${pad}break`);
        return;
      case 'ContinueStmt':
        out.push(`${pad}continue`);
        return;
      case 'CallStmt': {
        const prefix = stmt.resultTarget ? `${stmt.resultTarget.name} = ` : '';
        const suffix = stmt.wait ? ' and wait' : '';
        out.push(
          `${pad}${prefix}${this.formatExpr(stmt.call, depth)}${suffix}`,
        );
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
      case 'SetStmt': {
        const target = this.formatAssignTarget(stmt.target, depth);
        const value = this.formatExpr(stmt.value, depth);
        out.push(`${pad}set ${target} = ${value}`);
        return;
      }
      case 'CommandCallStmt': {
        const lhs = stmt.resultTarget ? `${stmt.resultTarget.name} = ` : '';
        const wait = stmt.wait ? 'wait ' : '';
        out.push(
          `${pad}${lhs}${wait}call ${stmt.name}(${this.formatCallArgs(stmt.args, depth)})`,
        );
        return;
      }
      case 'SendStmt': {
        const lhs = stmt.resultTarget ? `${stmt.resultTarget.name} = ` : '';
        const wait = stmt.wait ? 'wait ' : '';
        const recv = this.formatExpr(stmt.receiver, depth);
        const msgPart = stmt.computedMessage
          ? `(${this.formatExpr(stmt.computedMessage, depth)})`
          : stmt.message;
        out.push(
          `${pad}${lhs}${wait}send ${recv}.${msgPart}(${this.formatCallArgs(stmt.args, depth)})`,
        );
        return;
      }
      case 'AskStmt': {
        const lhs = stmt.resultTarget ? `${stmt.resultTarget.name} = ` : '';
        const wait = stmt.wait ? 'wait ' : '';
        out.push(
          `${pad}${lhs}${wait}ask ${stmt.grant}.${stmt.operation}(${this.formatCallArgs(stmt.args, depth)})`,
        );
        return;
      }
      case 'TellStmt': {
        out.push(
          `${pad}tell ${stmt.grant}.${stmt.operation}(${this.formatCallArgs(stmt.args, depth)})`,
        );
        return;
      }
      case 'WaitStmt': {
        out.push(`${pad}wait ${this.formatExpr(stmt.duration, depth)}`);
        return;
      }
      case 'ThrowStmt': {
        const value = this.formatExpr(stmt.value, depth);
        out.push(`${pad}throw ${value}`);
        return;
      }
      case 'PassStmt': {
        if (stmt.fallback) {
          out.push(`${pad}pass any message`);
        } else if (stmt.message) {
          const labels =
            stmt.labels && stmt.labels.length > 0
              ? ` ${stmt.labels.map(l => l.name).join(' ')}`
              : '';
          out.push(`${pad}pass ${stmt.message}${labels}`);
        } else {
          out.push(`${pad}pass`);
        }
        return;
      }
      case 'VetoStmt': {
        if (stmt.value) {
          out.push(`${pad}veto ${this.formatExpr(stmt.value, depth)}`);
        } else {
          out.push(`${pad}veto`);
        }
        return;
      }
      case 'TryStmt': {
        const tryClose: Span =
          stmt.offers[0]?.keywordSpan ??
          stmt.catches[0]?.keywordSpan ??
          stmt.finallyKeywordSpan ??
          stmt.closeBraceSpan;
        out.push(`${pad}try {`);
        this.emitBlockBody(
          stmt.body,
          stmt.keywordSpan.end.line,
          tryClose,
          depth,
          out,
        );
        out.push(`${pad}}`);
        for (const offer of stmt.offers) {
          const pList = offer.params.map(p => p.name).join(', ');
          out[out.length - 1] = `${out.at(-1)} offer ${offer.name}(${pList}) {`;
          this.emitBlockBody(
            offer.body,
            offer.nameSpan.end.line,
            offer.closeBraceSpan,
            depth,
            out,
          );
          out.push(`${pad}}`);
        }
        for (const clause of stmt.catches) {
          const kw = clause.beforeUnwind ? 'recover' : 'catch';
          const pat = this.formatPattern(clause.pattern);
          const guard = clause.guard
            ? ` where ${this.formatExpr(clause.guard, depth)}`
            : '';
          out[out.length - 1] = `${out.at(-1)} ${kw} ${pat}${guard} {`;
          this.emitBlockBody(
            clause.body,
            clause.guard?.span.end.line ?? clause.pattern.span.end.line,
            clause.closeBraceSpan,
            depth,
            out,
          );
          out.push(`${pad}}`);
        }
        if (stmt.finallyBody !== undefined) {
          out[out.length - 1] = `${out.at(-1)} finally {`;
          this.emitBlockBody(
            stmt.finallyBody,
            stmt.finallyKeywordSpan?.end.line ?? stmt.span.start.line,
            stmt.finallyCloseBraceSpan ?? stmt.closeBraceSpan,
            depth,
            out,
          );
          out.push(`${pad}}`);
        }
        return;
      }
      case 'ChooseOfferStmt': {
        const args = stmt.args.map(a => this.formatExpr(a, depth)).join(', ');
        const suffix =
          stmt.hasParens || stmt.args.length > 0 ? `(${args})` : '';
        out.push(`${pad}choose ${stmt.name}${suffix}`);
        return;
      }
      case 'WaitJoinStmt': {
        const lhs = stmt.resultTarget ? `${stmt.resultTarget.name} = ` : '';
        const hasComments = this.hasCommentsIn({
          start: stmt.keywordSpan.end,
          end: stmt.closeBraceSpan.start,
        });
        if (stmt.body.length === 0 && !hasComments) {
          out.push(`${pad}${lhs}wait ${stmt.mode} {}`);
          return;
        }
        out.push(`${pad}${lhs}wait ${stmt.mode} {`);
        this.emitBlockBody(
          stmt.body,
          stmt.keywordSpan.end.line,
          stmt.closeBraceSpan,
          depth,
          out,
        );
        out.push(`${pad}}`);
        return;
      }
      case 'WaitEventStmt': {
        const lhs = stmt.resultTarget ? `${stmt.resultTarget.name} = ` : '';
        const from = stmt.from
          ? `from ${this.formatExpr(stmt.from, depth)} `
          : '';
        const ev = this.formatWaitEventPattern(stmt.event);
        const timeout = stmt.timeout
          ? ` or ${this.formatExpr(stmt.timeout, depth)}`
          : '';
        const guard = stmt.guard
          ? ` where ${this.formatExpr(stmt.guard, depth)}`
          : '';
        out.push(`${pad}${lhs}wait ${from}for ${ev}${timeout}${guard}`);
        return;
      }
      case 'WaitBlockStmt': {
        const lhs = stmt.resultTarget ? `${stmt.resultTarget.name} = ` : '';
        out.push(`${pad}${lhs}wait for {`);
        const firstOffset =
          stmt.branches[0]?.span.start.offset ??
          stmt.closeBraceSpan.start.offset;
        this.attachTrailingComment(stmt.keywordSpan.end.line, out, firstOffset);
        const armDepth = depth + 1;
        const armPad = indent(armDepth);
        let prevEndLine: number | undefined;
        for (let i = 0; i < stmt.branches.length; i++) {
          const branch = stmt.branches[i]!;
          const nextComment = this.peekBefore(branch.span.start.offset);
          const nextStartLine = nextComment
            ? nextComment.span.start.line
            : branch.span.start.line;
          if (prevEndLine !== undefined && nextStartLine - prevEndLine > 1) {
            out.push('');
          }
          this.emitCommentsBefore(
            branch.span.start.offset,
            branch.span.start.line,
            armDepth,
            out,
          );
          let head: string;
          if (branch.kind === 'WaitAfterBranch') {
            head = `${armPad}after ${this.formatExpr(branch.duration, armDepth)} =>`;
          } else {
            const from = branch.from
              ? `from ${this.formatExpr(branch.from, armDepth)}: `
              : '';
            const ev = this.formatWaitEventPattern(branch.event);
            const guard = branch.guard
              ? ` where ${this.formatExpr(branch.guard, armDepth)}`
              : '';
            head = `${armPad}${from}${ev}${guard} =>`;
          }
          const hadBlock = this.source
            .slice(branch.arrowSpan.end.offset, branch.span.end.offset)
            .trimStart()
            .startsWith('{');
          if (!hadBlock && branch.body.length === 1) {
            const savedCommentCursor = this.commentCursor;
            const stmtLines: string[] = [];
            this.emitStatement(branch.body[0]!, 0, stmtLines);
            if (stmtLines.length === 1) {
              out.push(`${head} ${stmtLines[0]!.trimStart()}`);
            } else {
              this.commentCursor = savedCommentCursor;
              out.push(`${head} {`);
              for (const inner of branch.body) {
                this.emitStatement(inner, armDepth + 1, out);
              }
              out.push(`${armPad}}`);
            }
          } else {
            out.push(`${head} {`);
            const closeSpan: Span = {
              start: {
                line: branch.span.end.line,
                col: branch.span.end.col,
                offset: Math.max(
                  branch.arrowSpan.end.offset,
                  branch.span.end.offset - 1,
                ),
              },
              end: branch.span.end,
            };
            this.emitBlockBody(
              branch.body,
              branch.arrowSpan.end.line,
              closeSpan,
              armDepth,
              out,
            );
            out.push(`${armPad}}`);
          }
          const nextOffset =
            stmt.branches[i + 1]?.span.start.offset ??
            stmt.closeBraceSpan.start.offset;
          this.attachTrailingComment(branch.span.end.line, out, nextOffset);
          prevEndLine = branch.span.end.line;
        }
        this.emitCommentsBefore(
          stmt.closeBraceSpan.start.offset,
          stmt.closeBraceSpan.start.line,
          armDepth,
          out,
        );
        out.push(`${pad}}`);
        return;
      }
      case 'TimeoutBlockStmt': {
        const dur = this.formatExpr(stmt.duration, depth);
        out.push(`${pad}timeout ${dur} {`);
        this.emitBlockBody(
          stmt.body,
          stmt.duration.span.end.line,
          stmt.closeBraceSpan,
          depth,
          out,
        );
        out.push(`${pad}}`);
        return;
      }
      case 'TellBlockStmt': {
        out.push(`${pad}tell ${stmt.grant} {`);
        const lineDepth = depth + 1;
        const linePad = indent(lineDepth);
        const firstOffset =
          stmt.lines[0]?.span.start.offset ?? stmt.closeBraceSpan.start.offset;
        this.attachTrailingComment(stmt.grantSpan.end.line, out, firstOffset);
        for (let i = 0; i < stmt.lines.length; i++) {
          const line = stmt.lines[i]!;
          this.emitCommentsBefore(
            line.span.start.offset,
            line.span.start.line,
            lineDepth,
            out,
          );
          const lhs = line.resultTarget ? `${line.resultTarget.name} = ` : '';
          const wait = line.wait ? 'wait ' : '';
          out.push(
            `${linePad}${lhs}${wait}${line.operation}(${this.formatCallArgs(line.args, lineDepth)})`,
          );
          const nextOffset =
            stmt.lines[i + 1]?.span.start.offset ??
            stmt.closeBraceSpan.start.offset;
          this.attachTrailingComment(line.span.end.line, out, nextOffset);
        }
        this.emitCommentsBefore(
          stmt.closeBraceSpan.start.offset,
          stmt.closeBraceSpan.start.line,
          lineDepth,
          out,
        );
        out.push(`${pad}}`);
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
        if (expr.span.start.line < expr.span.end.line) {
          // Preserve multi-line template layout and margin-stripped lines,
          // formatting only the expressions inside `${…}` holes.
          let out = '';
          let cursor = expr.span.start.offset;
          for (const part of expr.parts) {
            if (part.kind === 'expr') {
              out += this.source.slice(cursor, part.span.start.offset);
              out += `\${${this.formatExpr(part.expr, depth)}}`;
              cursor = part.span.end.offset;
            }
          }
          out += this.source.slice(cursor, expr.span.end.offset);
          return out;
        }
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
          return `[${expr.elements.map(e => this.formatListItem(e, depth)).join(', ')}]`;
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
            this.formatMapEntry(entry, depth),
          );
          return `{${items.join(', ')}}`;
        }
        return this.formatMultilineMap(expr.entries, expr.span, depth);
      }
      case 'UnaryExpr':
        return `${expr.op}${this.formatExpr(expr.operand, depth)}`;
      case 'BinaryExpr':
        return `${this.formatExpr(expr.left, depth)} ${expr.op} ${this.formatExpr(expr.right, depth)}${expr.ignoringCase ? ' ignoring case' : ''}`;
      case 'RangeExpr':
        return `${this.formatExpr(expr.start, depth)}..${this.formatExpr(expr.end, depth)}`;
      case 'TernaryExpr':
        return `${this.formatExpr(expr.cond, depth)} ? ${this.formatExpr(expr.thenExpr, depth)} : ${this.formatExpr(expr.elseExpr, depth)}`;
      case 'LambdaExpr': {
        const head =
          expr.params.length === 1 && !expr.params[0]!.default
            ? expr.params[0]!.name
            : `(${expr.params.map(p => this.formatParam(p, depth)).join(', ')})`;
        if (expr.body.kind === 'expr') {
          return `${head} => ${this.formatExpr(expr.body.expr, depth)}`;
        }
        const hasInnerComments = this.hasCommentsIn({
          start: expr.arrowSpan.end,
          end: expr.body.closeBraceSpan.start,
        });
        if (expr.body.stmts.length === 0 && !hasInnerComments) {
          return `${head} => {}`;
        }
        const lines = [`${head} => {`];
        this.emitBlockBody(
          expr.body.stmts,
          expr.arrowSpan.end.line,
          expr.body.closeBraceSpan,
          depth,
          lines,
        );
        lines.push(`${indent(depth)}}`);
        return lines.join('\n');
      }
      case 'IndexExpr':
        return `${this.formatExpr(expr.target, depth)}[${this.formatExpr(expr.index, depth)}]`;
      case 'SliceExpr': {
        const start = expr.start ? this.formatExpr(expr.start, depth) : '';
        const end = expr.end ? this.formatExpr(expr.end, depth) : '';
        return `${this.formatExpr(expr.target, depth)}[${start}:${end}]`;
      }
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
      case 'AskExpr':
        return `ask ${expr.grant}.${expr.operation}(${this.formatCallArgs(expr.args, depth)})`;
      case 'IsExpr':
        return `${this.formatExpr(expr.expr, depth)} is ${expr.negated ? 'not ' : ''}${expr.shape.name}`;
      case 'AsExpr':
        return `${this.formatExpr(expr.expr, depth)} as ${expr.target}`;
      case 'ComprehensionExpr': {
        const idx = expr.indexBinding ? `${expr.indexBinding.name}, ` : '';
        const bind = this.formatForBinding(expr.binding);
        const iter = this.formatExpr(expr.iterable, depth);
        const step = expr.step
          ? ` by ${this.formatExpr(expr.step, depth)}`
          : '';
        const filter = expr.filter
          ? ` if ${this.formatExpr(expr.filter, depth)}`
          : '';
        return `[${this.formatExpr(expr.expr, depth)} for ${idx}${bind} in ${iter}${step}${filter}]`;
      }
      case 'ChunkExpr': {
        const body = expr.isSlice
          ? `${expr.start ? this.formatExpr(expr.start, depth) : ''}:${expr.end ? this.formatExpr(expr.end, depth) : ''}`
          : this.formatExpr(expr.index!, depth);
        const delim = expr.delimiter
          ? ` delimited by ${this.formatExpr(expr.delimiter, depth)}`
          : '';
        return `${this.formatExpr(expr.target, depth)}[${expr.chunkKind} ${body}${delim}]`;
      }
      case 'PathExpr':
        return this.formatPathExpr(expr, depth);
      case 'PathAccessExpr':
        return `${this.formatExpr(expr.target, depth)} at ${this.formatExpr(expr.path, depth)}`;
      case 'TextPatternExpr':
        return this.formatTextPatternExpr(expr, depth);
      case 'MatchesExpr':
        return `${this.formatExpr(expr.target, depth)} matches ${this.formatExpr(expr.pattern, depth)}${expr.ignoringCase ? ' ignoring case' : ''}`;
      case 'EveryMatchExpr':
        return `every match of ${this.formatExpr(expr.pattern, depth)} in ${this.formatExpr(expr.target, depth)}${expr.ignoringCase ? ' ignoring case' : ''}`;
      case 'ReplaceExpr':
        return `replace ${expr.first ? 'first ' : ''}${this.formatExpr(expr.pattern, depth)} in ${this.formatExpr(expr.target, depth)} with ${this.formatExpr(expr.replacement, depth)}${expr.ignoringCase ? ' ignoring case' : ''}`;
      case 'ParenExpr':
        return `(${this.formatExpr(expr.expr, depth)})`;
      case 'BinaryBuildExpr':
        return `<<${expr.fields
          .map(field => {
            const v = this.formatExpr(field.value, depth);
            return field.fieldType
              ? `${v} as ${this.formatBinaryFieldType(field.fieldType, depth)}`
              : v;
          })
          .join(', ')}>>`;
      case 'CanBeExpr':
        return `${this.formatExpr(expr.expr, depth)} can be ${expr.shape.name}`;
      case 'TargetExpr':
        return 'the target';
      case 'PinExpr':
        return `^${expr.name}`;
    }
  }

  private formatPathExpr(expr: PathExpr, depth: number): string {
    if (expr.segments.length === 0) {
      return '/';
    }
    let out = '';
    for (const seg of expr.segments) {
      out += '/';
      if (seg.kind === 'PathIndex') {
        out += seg.raw;
      } else if (seg.kind === 'PathKey') {
        out +=
          !seg.quoted && /^[A-Za-z_][A-Za-z0-9_]*$/u.test(seg.value)
            ? seg.value
            : encodeCompactDoubleString(seg.value);
      } else if (seg.kind === 'PathHole') {
        out += `\${${this.formatExpr(seg.expr, depth)}}`;
      } else {
        out += `\${...${this.formatExpr(seg.expr, depth)}}`;
      }
    }
    return out;
  }

  private formatTextPatternExpr(expr: TextPatternExpr, depth: number): string {
    const formatAtom = (atom: TextPatternAtom): string => {
      switch (atom.kind) {
        case 'PatLiteral':
          return encodeCompactDoubleString(atom.literal.value);
        case 'PatKeyword':
          return atom.word;
        case 'PatClass':
        case 'PatAnchor':
        case 'PatTyped':
          return atom.text;
        case 'PatRepeat':
          return `${atom.mode} ${formatAtom(atom.inner)}`;
        case 'PatCount':
          return `${atom.count} ${formatAtom(atom.inner)}`;
        case 'PatGroup':
          return `(${atom.items.map(formatAlt).join(', ')})`;
        case 'PatSplice':
          return `\${${this.formatExpr(atom.expr, depth)}}`;
        case 'PatCapture':
          return `${atom.name}: ${formatAlt(atom.body)}`;
      }
    };
    const formatElem = (elem: TextPatternElem): string =>
      elem.modifiers.length > 0
        ? `${formatAtom(elem.atom)} ${elem.modifiers.join(' ')}`
        : formatAtom(elem.atom);
    const formatAlt = (alt: TextPatternAlt): string =>
      alt.branches.map(formatElem).join(' or ');
    return `<${expr.items.map(formatAlt).join(', ')}>`;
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

  private formatMapKey(entry: {
    readonly key: string;
    readonly keySpan: Span;
  }): string {
    const first = this.source[entry.keySpan.start.offset];
    const wasQuoted = first === '"' || first === "'";
    if (wasQuoted || !/^[A-Z_a-z]\w*$/u.test(entry.key)) {
      return encodeCompactDoubleString(entry.key);
    }
    return entry.key;
  }

  private formatListItem(item: ListItem, depth: number): string {
    const rendered = this.formatExpr(item.expr, depth);
    return item.spread ? `...${rendered}` : rendered;
  }

  private formatMapEntry(entry: MapEntry, depth: number): string {
    if (entry.kind === 'spread') {
      return `...${this.formatExpr(entry.expr, depth)}`;
    }
    return entry.shorthand
      ? entry.key
      : `${this.formatMapKey(entry)}: ${this.formatExpr(entry.value, depth)}`;
  }

  private formatMultilineList(
    elements: readonly ListItem[],
    span: Span,
    depth: number,
  ): string {
    const lines = ['['];
    const itemDepth = depth + 1;
    for (let i = 0; i < elements.length; i++) {
      const el = elements[i]!;
      this.emitCommentsBefore(
        el.span.start.offset,
        el.span.start.line,
        itemDepth,
        lines,
      );
      lines.push(`${indent(itemDepth)}${this.formatListItem(el, itemDepth)},`);
      const nextOffset = elements[i + 1]?.span.start.offset ?? span.end.offset;
      this.attachTrailingComment(el.span.end.line, lines, nextOffset);
    }
    this.emitCommentsBefore(span.end.offset, span.end.line, itemDepth, lines);
    lines.push(`${indent(depth)}]`);
    return lines.join('\n');
  }

  private formatMultilineMap(
    entries: readonly MapEntry[],
    span: Span,
    depth: number,
  ): string {
    const lines = ['{'];
    const itemDepth = depth + 1;
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]!;
      this.emitCommentsBefore(
        entry.span.start.offset,
        entry.span.start.line,
        itemDepth,
        lines,
      );
      const rendered = this.formatMapEntry(entry, itemDepth);
      lines.push(`${indent(itemDepth)}${rendered},`);
      const nextOffset = entries[i + 1]?.span.start.offset ?? span.end.offset;
      this.attachTrailingComment(entry.span.end.line, lines, nextOffset);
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
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!;
      this.emitCommentsBefore(
        arg.span.start.offset,
        arg.span.start.line,
        itemDepth,
        lines,
      );
      lines.push(`${indent(itemDepth)}${this.formatExpr(arg, itemDepth)},`);
      const nextOffset = args[i + 1]?.span.start.offset ?? span.end.offset;
      this.attachTrailingComment(arg.span.end.line, lines, nextOffset);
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
