// Deterministic `.talk` emitter and generated-to-authored source map builder.
// Enforces output size and expansion limits; never evaluates user expressions.
import type {
  BinaryExpr,
  BinaryOp,
  CompactDecl,
  CompactExpr,
  CompactProgram,
  CompactStmt,
  DocCommentLine,
  IndexExpr,
} from './ast';
import { makeDiagnostic, type CompactDiagnostic } from './diagnostics';
import { utf8ByteLength, type TranspileLimits } from './limits';
import {
  BodyNameAllocator,
  checkPublicNames,
  collectAllIdentifiers,
  collectBodyLocals,
  NORTHTALK_RESERVED,
} from './names';
import type { Span } from './source';
import {
  createSourceMap,
  spanToLineCol,
  type CompactSourceMap,
  type SourceMapping,
} from './sourcemap';

export type EmitResult =
  | {
      readonly diagnostics: readonly [];
      readonly map: CompactSourceMap;
      readonly ok: true;
      readonly source: string;
    }
  | {
      readonly diagnostics: readonly CompactDiagnostic[];
      readonly ok: false;
    };

const EMIT_ABORT = Symbol('emitAbort');

/** Escapes decoded text for inside a NorthTalk backtick literal (`...`). */
export const escapeTalkBacktick = (text: string): string => {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    switch (ch) {
      case '\\':
        out += '\\\\';
        break;
      case '`':
        out += '\\`';
        break;
      case '$':
        out += text[i + 1] === '{' ? String.raw`\$` : '$';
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
      case '\0':
        out += String.raw`\u0000`;
        break;
      default:
        out += ch;
    }
  }
  return out;
};

/** Encodes a decoded string value as a valid, single-line NorthTalk string literal. */
export const encodeTalkString = (value: string): string => {
  let plain = true;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f || value[i] === '"') {
      plain = false;
      break;
    }
  }
  return plain ? `"${value}"` : `\`${escapeTalkBacktick(value)}\``;
};

const isPlainKey = (key: string): boolean =>
  /^[A-Z_a-z]\w*$/.test(key) && !NORTHTALK_RESERVED.has(key) && key !== '_';

const TALK_BINARY_OP: Readonly<Record<BinaryOp, string>> = {
  '+': '+',
  '-': '-',
  '*': '*',
  '/': '/',
  '%': 'mod',
  div: 'div',
  '**': '^',
  '&': '&',
  '==': '=',
  '!=': '<>',
  '<': '<',
  '<=': '<=',
  '>': '>',
  '>=': '>=',
  '&&': 'and',
  '||': 'or',
  '??': 'otherwise',
};

const COMPACT_PRECEDENCE: Readonly<Record<BinaryOp, number>> = {
  '??': 1,
  '||': 2,
  '&&': 3,
  '==': 4,
  '!=': 4,
  '<': 5,
  '<=': 5,
  '>': 5,
  '>=': 5,
  '&': 6,
  '+': 7,
  '-': 7,
  '*': 8,
  '/': 8,
  '%': 8,
  div: 8,
  '**': 9,
};

const NON_NEG_INT = /^\d+$/;

const staticIndexInfo = (
  index: CompactExpr,
):
  | { readonly kind: 'nonneg'; readonly value: bigint }
  | { readonly kind: 'neg'; readonly value: bigint }
  | null => {
  if (
    index.kind === 'NumberExpr' &&
    !index.unit &&
    NON_NEG_INT.test(index.raw)
  ) {
    return { kind: 'nonneg', value: BigInt(index.raw) };
  }
  if (
    index.kind === 'UnaryExpr' &&
    index.op === '-' &&
    index.operand.kind === 'NumberExpr' &&
    !index.operand.unit &&
    NON_NEG_INT.test(index.operand.raw)
  ) {
    const n = BigInt(index.operand.raw);
    return n === 0n
      ? { kind: 'nonneg', value: 0n }
      : { kind: 'neg', value: -n };
  }
  return null;
};

const isSimpleAtomicIndex = (index: CompactExpr): boolean =>
  staticIndexInfo(index) !== null;

const isShortCircuitOp = (op: BinaryOp): boolean =>
  op === '??' || op === '&&' || op === '||';

class CodeWriter {
  private readonly chunks: string[] = [];
  private readonly mappings: SourceMapping[] = [];
  private line = 1;
  private col = 1;
  private byteLength = 0;
  private readonly maxBytes: number;

  constructor(
    sourceBytes: number,
    limits: TranspileLimits,
    private readonly onLimit: (message: string, span?: Span) => never,
  ) {
    const ratioBudget = Math.max(
      limits.outputRatioFloor,
      sourceBytes * limits.maxOutputRatio,
    );
    this.maxBytes = Math.min(limits.maxOutputBytes, ratioBudget);
  }

  write(text: string, original?: Span, synthetic = false): void {
    if (text.length === 0) {
      return;
    }
    const added = utf8ByteLength(text);
    if (this.byteLength + added > this.maxBytes) {
      this.onLimit(
        `generated output exceeds size bound (${this.maxBytes} bytes)`,
        original,
      );
    }
    const startLine = this.line;
    const startCol = this.col;
    this.chunks.push(text);
    this.byteLength += added;
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      if (code === 0x0a) {
        this.line++;
        this.col = 1;
      } else if (code >= 0xd8_00 && code <= 0xdb_ff) {
        // Surrogate pair counts as 1 Unicode scalar column.
        this.col++;
        i++;
      } else {
        this.col++;
      }
    }
    if (original) {
      this.mappings.push({
        generated: {
          line: startLine,
          col: startCol,
          endLine: this.line,
          endCol: this.col,
        },
        original: spanToLineCol(original),
        ...(synthetic ? { synthetic: true } : {}),
      });
    }
  }

  withSpan(original: Span, fn: () => void, synthetic = false): void {
    const startLine = this.line;
    const startCol = this.col;
    fn();
    if (this.line !== startLine || this.col !== startCol) {
      this.mappings.push({
        generated: {
          line: startLine,
          col: startCol,
          endLine: this.line,
          endCol: this.col,
        },
        original: spanToLineCol(original),
        ...(synthetic ? { synthetic: true } : {}),
      });
    }
  }

  finish(filename?: string): {
    readonly map: CompactSourceMap;
    readonly source: string;
  } {
    return {
      source: this.chunks.join(''),
      map: createSourceMap(this.mappings, filename),
    };
  }
}

type HoistedIndex = {
  readonly indexExpr: IndexExpr;
  readonly tempName: string;
};

class Emitter {
  readonly diagnostics: CompactDiagnostic[] = [];
  private readonly writer: CodeWriter;
  private readonly allNames: Set<string>;
  private readonly publicNames: Set<string>;

  constructor(
    private readonly program: CompactProgram,
    sourceBytes: number,
    limits: TranspileLimits,
    private readonly filename?: string,
  ) {
    this.allNames = collectAllIdentifiers(program);
    this.publicNames = new Set(program.declarations.map(d => d.name));
    this.writer = new CodeWriter(sourceBytes, limits, (message, span) => {
      this.fail('limit exceeded', message, span ?? program.span);
    });
  }

  private fail(
    code: CompactDiagnostic['code'],
    message: string,
    span: Span,
  ): never {
    this.diagnostics.push(makeDiagnostic(code, message, span, this.filename));
    throw EMIT_ABORT;
  }

  emit(): EmitResult {
    const publicErrors = checkPublicNames(this.program, this.filename);
    if (publicErrors.length > 0) {
      return { ok: false, diagnostics: publicErrors };
    }
    try {
      for (let i = 0; i < this.program.declarations.length; i++) {
        if (i > 0) {
          this.writer.write('\n');
        }
        this.emitDeclaration(this.program.declarations[i]!);
      }
      const { source, map } = this.writer.finish(this.filename);
      return { ok: true, source, map, diagnostics: [] };
    } catch (error) {
      if (error === EMIT_ABORT) {
        return { ok: false, diagnostics: this.diagnostics };
      }
      throw error;
    }
  }

  private emitDocs(docs: readonly DocCommentLine[]): void {
    for (const doc of docs) {
      this.writer.write(`--|${doc.text}`, doc.span);
      this.writer.write('\n');
    }
  }

  private emitDeclaration(decl: CompactDecl): void {
    this.emitDocs(decl.docs);
    if (decl.kind === 'StateDecl' || decl.kind === 'ConstDecl') {
      const prefix =
        decl.kind === 'StateDecl' ? 'script variable ' : 'constant ';
      const allocator = new BodyNameAllocator(this.allNames);
      const hoisted = new Map<IndexExpr, string>();
      this.collectHoistedIndexes(decl.init, allocator, hoisted, false);
      if (hoisted.size > 0) {
        const first = [...hoisted.keys()][0]!;
        this.fail(
          'unsupported syntax',
          'dynamic bracket indexing is not supported in top-level initialisers',
          first.bracketSpan,
        );
      }
      this.writer.withSpan(decl.span, () => {
        this.writer.write(prefix, decl.span);
        this.writer.write(decl.name, decl.nameSpan);
        this.writer.write(' = ');
        this.emitExpr(decl.init, new Set(), allocator, hoisted);
      });
      this.writer.write('\n');
      return;
    }

    const bodyLocals = collectBodyLocals(decl);
    const allocator = new BodyNameAllocator(this.allNames);
    const keyword = decl.kind === 'OnDecl' ? 'on ' : 'function ';
    this.writer.withSpan(decl.span, () => {
      this.writer.write(keyword, decl.span);
      this.writer.write(decl.name, decl.nameSpan);
      if (decl.params.length > 0) {
        this.writer.write(' ');
        for (let i = 0; i < decl.params.length; i++) {
          if (i > 0) {
            this.writer.write(', ');
          }
          const param = decl.params[i]!;
          const emitted = allocator.resolveLocal(param.name);
          this.writer.write(emitted, param.span);
        }
      }
      this.writer.write('\n');
      for (const stmt of decl.body) {
        this.emitStatement(stmt, bodyLocals, allocator);
      }
      this.writer.write('end ', decl.closeBraceSpan);
      this.writer.write(decl.name, decl.closeBraceSpan);
      this.writer.write('\n');
    });
  }

  private collectHoistedIndexes(
    expr: CompactExpr,
    allocator: BodyNameAllocator,
    out: Map<IndexExpr, string>,
    inShortCircuitRhs: boolean,
  ): HoistedIndex[] {
    const ordered: HoistedIndex[] = [];
    const visit = (node: CompactExpr, guarded: boolean): void => {
      switch (node.kind) {
        case 'NameExpr':
        case 'NumberExpr':
        case 'BoolExpr':
        case 'NothingExpr':
        case 'StringExpr':
          return;
        case 'ParenExpr':
          visit(node.expr, guarded);
          return;
        case 'UnaryExpr':
          visit(node.operand, guarded);
          return;
        case 'BinaryExpr':
          visit(node.left, guarded);
          visit(node.right, guarded || isShortCircuitOp(node.op));
          return;
        case 'TemplateExpr':
          for (const part of node.parts) {
            if (part.kind === 'expr') {
              visit(part.expr, guarded);
            }
          }
          return;
        case 'ListExpr':
          for (const el of node.elements) {
            visit(el, guarded);
          }
          return;
        case 'MapExpr':
          for (const entry of node.entries) {
            visit(entry.value, guarded);
          }
          return;
        case 'MemberExpr':
          visit(node.target, guarded);
          return;
        case 'CallExpr':
          visit(node.callee, guarded);
          for (const arg of node.args) {
            visit(arg, guarded);
          }
          return;
        case 'IndexExpr': {
          visit(node.target, guarded);
          visit(node.index, guarded);
          if (!isSimpleAtomicIndex(node.index)) {
            if (guarded) {
              // Avoid hoisting an effectful index out of a short-circuit branch.
              // A pure variable name can be emitted inline without hoisting.
              if (node.index.kind !== 'NameExpr') {
                this.fail(
                  'unsupported syntax',
                  'dynamic index expression inside a short-circuit branch is not supported in Milestone 1',
                  node.bracketSpan,
                );
              }
            } else {
              const tempName = allocator.freshTemp('idx');
              out.set(node, tempName);
              ordered.push({ indexExpr: node, tempName });
            }
          }
        }
      }
    };
    visit(expr, inShortCircuitRhs);
    return ordered;
  }

  private emitHoisted(
    hoisted: readonly HoistedIndex[],
    bodyLocals: ReadonlySet<string>,
    allocator: BodyNameAllocator,
    hoistMap: ReadonlyMap<IndexExpr, string>,
  ): void {
    for (const item of hoisted) {
      this.writer.write('  ');
      this.writer.withSpan(
        item.indexExpr.index.span,
        () => {
          this.writer.write('put ', item.indexExpr.bracketSpan, true);
          this.emitExpr(item.indexExpr.index, bodyLocals, allocator, hoistMap);
          this.writer.write(
            ` into ${item.tempName}`,
            item.indexExpr.bracketSpan,
            true,
          );
        },
        true,
      );
      this.writer.write('\n');
    }
  }

  private emitStatement(
    stmt: CompactStmt,
    bodyLocals: ReadonlySet<string>,
    allocator: BodyNameAllocator,
  ): void {
    const hoistMap = new Map<IndexExpr, string>();

    switch (stmt.kind) {
      case 'AssignStmt': {
        const hoisted = this.collectHoistedIndexes(
          stmt.value,
          allocator,
          hoistMap,
          false,
        );
        this.emitHoisted(hoisted, bodyLocals, allocator, hoistMap);
        const emittedTarget = this.resolveName(
          stmt.target,
          bodyLocals,
          allocator,
        );
        this.writer.write('  ');
        this.writer.withSpan(stmt.span, () => {
          switch (stmt.op) {
            case '=':
              this.writer.write('put ', stmt.opSpan);
              this.emitExpr(stmt.value, bodyLocals, allocator, hoistMap);
              this.writer.write(' into ', stmt.opSpan);
              this.writer.write(emittedTarget, stmt.targetSpan);
              break;
            case '+=':
              this.writer.write('add ', stmt.opSpan);
              this.emitExpr(stmt.value, bodyLocals, allocator, hoistMap);
              this.writer.write(' to ', stmt.opSpan);
              this.writer.write(emittedTarget, stmt.targetSpan);
              break;
            case '-=':
              this.writer.write('subtract ', stmt.opSpan);
              this.emitExpr(stmt.value, bodyLocals, allocator, hoistMap);
              this.writer.write(' from ', stmt.opSpan);
              this.writer.write(emittedTarget, stmt.targetSpan);
              break;
            case '*=':
              this.writer.write('multiply ', stmt.opSpan);
              this.writer.write(emittedTarget, stmt.targetSpan);
              this.writer.write(' by ', stmt.opSpan);
              this.emitExpr(stmt.value, bodyLocals, allocator, hoistMap);
              break;
            case '/=':
              this.writer.write('divide ', stmt.opSpan);
              this.writer.write(emittedTarget, stmt.targetSpan);
              this.writer.write(' by ', stmt.opSpan);
              this.emitExpr(stmt.value, bodyLocals, allocator, hoistMap);
              break;
          }
        });
        this.writer.write('\n');
        return;
      }
      case 'SayStmt': {
        const hoisted = this.collectHoistedIndexes(
          stmt.arg,
          allocator,
          hoistMap,
          false,
        );
        this.emitHoisted(hoisted, bodyLocals, allocator, hoistMap);
        this.writer.write('  ');
        this.writer.withSpan(stmt.span, () => {
          this.writer.write('say ', stmt.keywordSpan);
          this.emitExpr(stmt.arg, bodyLocals, allocator, hoistMap);
        });
        this.writer.write('\n');
        return;
      }
      case 'ReturnStmt': {
        if (stmt.value) {
          const hoisted = this.collectHoistedIndexes(
            stmt.value,
            allocator,
            hoistMap,
            false,
          );
          this.emitHoisted(hoisted, bodyLocals, allocator, hoistMap);
        }
        this.writer.write('  ');
        this.writer.withSpan(stmt.span, () => {
          if (stmt.value) {
            this.writer.write('return ', stmt.keywordSpan);
            this.emitExpr(stmt.value, bodyLocals, allocator, hoistMap);
          } else {
            this.writer.write('return', stmt.keywordSpan);
          }
        });
        this.writer.write('\n');
        return;
      }
      case 'ThrowStmt': {
        const hoisted = this.collectHoistedIndexes(
          stmt.value,
          allocator,
          hoistMap,
          false,
        );
        this.emitHoisted(hoisted, bodyLocals, allocator, hoistMap);
        this.writer.write('  ');
        this.writer.withSpan(stmt.span, () => {
          this.writer.write('throw ', stmt.keywordSpan);
          this.emitExpr(stmt.value, bodyLocals, allocator, hoistMap);
        });
        this.writer.write('\n');
      }
    }
  }

  private resolveName(
    name: string,
    bodyLocals: ReadonlySet<string>,
    allocator: BodyNameAllocator,
  ): string {
    if (bodyLocals.has(name)) {
      return allocator.resolveLocal(name);
    }
    if (this.publicNames.has(name)) {
      return name;
    }
    return allocator.resolveLocal(name);
  }

  private emitExpr(
    expr: CompactExpr,
    bodyLocals: ReadonlySet<string>,
    allocator: BodyNameAllocator,
    hoistMap: ReadonlyMap<IndexExpr, string>,
  ): void {
    switch (expr.kind) {
      case 'NameExpr': {
        const resolved = this.resolveName(expr.name, bodyLocals, allocator);
        this.writer.write(resolved, expr.span);
        return;
      }
      case 'NumberExpr': {
        this.writer.withSpan(expr.span, () => {
          this.writer.write(expr.raw, expr.span);
          if (expr.unit) {
            this.writer.write(' ');
            this.writer.write(expr.unit.raw, expr.unit.span);
          }
        });
        return;
      }
      case 'BoolExpr': {
        this.writer.write(expr.value ? 'true' : 'false', expr.span);
        return;
      }
      case 'NothingExpr': {
        this.writer.write('nothing', expr.span);
        return;
      }
      case 'StringExpr': {
        this.writer.write(encodeTalkString(expr.value), expr.span);
        return;
      }
      case 'TemplateExpr': {
        this.writer.withSpan(expr.span, () => {
          this.writer.write('`', expr.span);
          for (const part of expr.parts) {
            if (part.kind === 'text') {
              this.writer.write(escapeTalkBacktick(part.value), part.span);
            } else {
              this.writer.write('${', part.span);
              this.emitExpr(part.expr, bodyLocals, allocator, hoistMap);
              this.writer.write('}', part.span);
            }
          }
          this.writer.write('`', expr.span);
        });
        return;
      }
      case 'ListExpr': {
        this.writer.withSpan(expr.span, () => {
          this.writer.write('[', expr.span);
          for (let i = 0; i < expr.elements.length; i++) {
            if (i > 0) {
              this.writer.write(', ');
            }
            this.emitExpr(expr.elements[i]!, bodyLocals, allocator, hoistMap);
          }
          this.writer.write(']', expr.span);
        });
        return;
      }
      case 'MapExpr': {
        this.writer.withSpan(expr.span, () => {
          this.writer.write('{', expr.span);
          for (let i = 0; i < expr.entries.length; i++) {
            if (i > 0) {
              this.writer.write(', ');
            }
            const entry = expr.entries[i]!;
            const resolvedValName =
              entry.shorthand && entry.value.kind === 'NameExpr'
                ? this.resolveName(entry.value.name, bodyLocals, allocator)
                : undefined;
            if (
              entry.shorthand &&
              resolvedValName === entry.key &&
              isPlainKey(entry.key)
            ) {
              this.writer.write(entry.key, entry.keySpan);
            } else {
              const keyText = isPlainKey(entry.key)
                ? entry.key
                : encodeTalkString(entry.key);
              this.writer.write(keyText, entry.keySpan);
              this.writer.write(': ');
              this.emitExpr(entry.value, bodyLocals, allocator, hoistMap);
            }
          }
          this.writer.write('}', expr.span);
        });
        return;
      }
      case 'ParenExpr': {
        this.writer.withSpan(expr.span, () => {
          this.writer.write('(');
          this.emitExpr(expr.expr, bodyLocals, allocator, hoistMap);
          this.writer.write(')');
        });
        return;
      }
      case 'UnaryExpr': {
        this.writer.withSpan(expr.span, () => {
          if (expr.op === '-') {
            this.writer.write('-', expr.opSpan);
            const needParens =
              expr.operand.kind === 'BinaryExpr' ||
              expr.operand.kind === 'UnaryExpr' ||
              expr.operand.kind === 'IndexExpr' ||
              expr.operand.kind === 'MemberExpr';
            if (needParens) {
              this.writer.write('(');
            }
            this.emitExpr(expr.operand, bodyLocals, allocator, hoistMap);
            if (needParens) {
              this.writer.write(')');
            }
          } else {
            this.writer.write('not ', expr.opSpan);
            const needParens =
              expr.operand.kind === 'BinaryExpr' ||
              expr.operand.kind === 'UnaryExpr';
            if (needParens) {
              this.writer.write('(');
            }
            this.emitExpr(expr.operand, bodyLocals, allocator, hoistMap);
            if (needParens) {
              this.writer.write(')');
            }
          }
        });
        return;
      }
      case 'BinaryExpr': {
        this.emitBinary(expr, bodyLocals, allocator, hoistMap);
        return;
      }
      case 'IndexExpr': {
        this.emitIndex(expr, bodyLocals, allocator, hoistMap);
        return;
      }
      case 'MemberExpr': {
        this.writer.withSpan(expr.span, () => {
          if (expr.optional) {
            this.writer.write('the optional ', expr.dotSpan);
            this.writer.write(
              isPlainKey(expr.property)
                ? expr.property
                : `(${encodeTalkString(expr.property)})`,
              expr.propertySpan,
            );
            this.writer.write(' of ', expr.dotSpan);
            this.emitChunkTarget(expr.target, bodyLocals, allocator, hoistMap);
          } else {
            const needParens =
              expr.target.kind === 'BinaryExpr' ||
              expr.target.kind === 'UnaryExpr' ||
              expr.target.kind === 'IndexExpr' ||
              (expr.target.kind === 'MemberExpr' && expr.target.optional);
            if (needParens) {
              this.writer.write('(');
            }
            this.emitExpr(expr.target, bodyLocals, allocator, hoistMap);
            if (needParens) {
              this.writer.write(')');
            }
            this.writer.write("'s ", expr.dotSpan);
            this.writer.write(expr.property, expr.propertySpan);
          }
        });
        return;
      }
      case 'CallExpr': {
        this.writer.withSpan(expr.span, () => {
          const needParens =
            expr.callee.kind === 'BinaryExpr' ||
            expr.callee.kind === 'UnaryExpr' ||
            expr.callee.kind === 'IndexExpr' ||
            (expr.callee.kind === 'MemberExpr' && expr.callee.optional);
          if (needParens) {
            this.writer.write('(');
          }
          this.emitExpr(expr.callee, bodyLocals, allocator, hoistMap);
          if (needParens) {
            this.writer.write(')');
          }
          this.writer.write('(', expr.parenSpan);
          for (let i = 0; i < expr.args.length; i++) {
            if (i > 0) {
              this.writer.write(', ');
            }
            this.emitExpr(expr.args[i]!, bodyLocals, allocator, hoistMap);
          }
          this.writer.write(')', expr.parenSpan);
        });
      }
    }
  }

  private emitBinary(
    expr: BinaryExpr,
    bodyLocals: ReadonlySet<string>,
    allocator: BodyNameAllocator,
    hoistMap: ReadonlyMap<IndexExpr, string>,
  ): void {
    const parentPrec = COMPACT_PRECEDENCE[expr.op];
    const needsLeftParens = (child: CompactExpr): boolean => {
      if (child.kind === 'UnaryExpr' && child.op === '!') {
        // In .talk, `not` binds looser than `=`/`<`/`+` etc.
        return parentPrec >= 4;
      }
      if (child.kind === 'UnaryExpr' && child.op === '-' && expr.op === '**') {
        return true;
      }
      if (child.kind === 'BinaryExpr') {
        const childPrec = COMPACT_PRECEDENCE[child.op];
        if (childPrec < parentPrec) {
          return true;
        }
        if (expr.op === '**' && child.op === '**') {
          return true;
        }
        // In .talk, `otherwise` has different precedence relative to `and`/`or`; parenthesise mixed logical/default chains.
        if (
          (expr.op === '??' && (child.op === '||' || child.op === '&&')) ||
          ((expr.op === '||' || expr.op === '&&') && child.op === '??')
        ) {
          return true;
        }
      }
      return false;
    };
    const needsRightParens = (child: CompactExpr): boolean => {
      if (child.kind === 'UnaryExpr') {
        return expr.op === '**' || child.op === '!';
      }
      if (child.kind === 'BinaryExpr') {
        const childPrec = COMPACT_PRECEDENCE[child.op];
        if (childPrec < parentPrec) {
          return true;
        }
        if (childPrec === parentPrec && expr.op !== '**') {
          return true;
        }
        if (
          (expr.op === '??' && (child.op === '||' || child.op === '&&')) ||
          ((expr.op === '||' || expr.op === '&&') && child.op === '??')
        ) {
          return true;
        }
      }
      return false;
    };

    this.writer.withSpan(expr.span, () => {
      const lp = needsLeftParens(expr.left);
      if (lp) {
        this.writer.write('(');
      }
      this.emitExpr(expr.left, bodyLocals, allocator, hoistMap);
      if (lp) {
        this.writer.write(')');
      }
      this.writer.write(' ');
      this.writer.write(TALK_BINARY_OP[expr.op], expr.opSpan);
      this.writer.write(' ');
      const rp = needsRightParens(expr.right);
      if (rp) {
        this.writer.write('(');
      }
      this.emitExpr(expr.right, bodyLocals, allocator, hoistMap);
      if (rp) {
        this.writer.write(')');
      }
    });
  }

  private emitIndex(
    expr: IndexExpr,
    bodyLocals: ReadonlySet<string>,
    allocator: BodyNameAllocator,
    hoistMap: ReadonlyMap<IndexExpr, string>,
  ): void {
    const stat = staticIndexInfo(expr.index);
    this.writer.withSpan(expr.span, () => {
      this.writer.write('item ', expr.bracketSpan);
      if (stat !== null) {
        const oneBased =
          stat.kind === 'nonneg'
            ? (stat.value + 1n).toString()
            : stat.value.toString();
        this.writer.write(oneBased, expr.index.span);
      } else {
        const hoistedTemp = hoistMap.get(expr);
        const refName =
          hoistedTemp ??
          (expr.index.kind === 'NameExpr'
            ? this.resolveName(expr.index.name, bodyLocals, allocator)
            : '');
        this.writer.write(
          `(if ${refName} is a number and ${refName} >= 0 then ${refName} + 1 else ${refName})`,
          expr.bracketSpan,
          true,
        );
      }
      this.writer.write(' of ', expr.bracketSpan);
      this.emitChunkTarget(expr.target, bodyLocals, allocator, hoistMap);
    });
  }

  private emitChunkTarget(
    target: CompactExpr,
    bodyLocals: ReadonlySet<string>,
    allocator: BodyNameAllocator,
    hoistMap: ReadonlyMap<IndexExpr, string>,
  ): void {
    const needParens =
      target.kind === 'BinaryExpr' ||
      target.kind === 'UnaryExpr' ||
      (target.kind === 'MemberExpr' && target.optional);
    if (needParens) {
      this.writer.write('(');
    }
    this.emitExpr(target, bodyLocals, allocator, hoistMap);
    if (needParens) {
      this.writer.write(')');
    }
  }
}

export const emitProgram = (
  program: CompactProgram,
  sourceBytes: number,
  limits: TranspileLimits,
  filename?: string,
): EmitResult => new Emitter(program, sourceBytes, limits, filename).emit();
