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
  type SourceMapMetadata,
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

const isShortCircuitOp = (op: BinaryOp): boolean =>
  op === '??' || op === '&&' || op === '||';

const isComparisonOp = (op: BinaryOp): boolean =>
  op === '==' ||
  op === '!=' ||
  op === '<' ||
  op === '<=' ||
  op === '>' ||
  op === '>=';

const isTriviallyPure = (expr: CompactExpr): boolean =>
  expr.kind === 'NumberExpr' ||
  expr.kind === 'BoolExpr' ||
  expr.kind === 'NothingExpr' ||
  expr.kind === 'StringExpr';

type ReceiverKind = 'list' | 'map' | 'text' | 'unknown';

const staticReceiverKind = (
  expr: CompactExpr,
  knownLists: ReadonlySet<string>,
): ReceiverKind => {
  switch (expr.kind) {
    case 'StringExpr':
    case 'TemplateExpr':
      return 'text';
    case 'MapExpr':
      return 'map';
    case 'ListExpr':
      return 'list';
    case 'NameExpr':
      return knownLists.has(expr.name) ? 'list' : 'unknown';
    case 'ParenExpr':
      return staticReceiverKind(expr.expr, knownLists);
    default:
      return 'unknown';
  }
};

/** Collects handler/function parameters statically guaranteed to remain lists. */
const knownListParamsOf = (decl: CompactDecl): ReadonlySet<string> => {
  if (
    decl.kind !== 'OnDecl' ||
    decl.name !== 'start' ||
    decl.params.length !== 1
  ) {
    return new Set();
  }
  const argName = decl.params[0]!.name;
  for (const stmt of decl.body) {
    if (stmt.kind === 'AssignStmt' && stmt.target === argName) {
      return new Set();
    }
  }
  return new Set([argName]);
};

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

  finish(
    filename?: string,
    meta?: SourceMapMetadata,
  ): {
    readonly map: CompactSourceMap;
    readonly source: string;
  } {
    return {
      source: this.chunks.join(''),
      map: createSourceMap(this.mappings, filename, meta),
    };
  }
}

type HoistedBinding = {
  readonly anchorSpan: Span;
  readonly expr: CompactExpr;
  readonly tempName: string;
};

class Emitter {
  readonly diagnostics: CompactDiagnostic[] = [];
  private readonly writer: CodeWriter;
  private readonly allNames: Set<string>;
  private readonly publicNames: Set<string>;
  private readonly localRenames: Record<string, string> = {};
  private readonly bodyLocalRenames: Record<
    string,
    Readonly<Record<string, string>>
  > = {};
  private readonly syntheticLocals: string[] = [];

  constructor(
    private readonly program: CompactProgram,
    sourceBytes: number,
    limits: TranspileLimits,
    private readonly filename?: string,
    private readonly presetRenames?: Readonly<Record<string, string>>,
  ) {
    this.allNames = collectAllIdentifiers(program);
    if (presetRenames) {
      for (const generated of Object.values(presetRenames)) {
        this.allNames.add(generated);
      }
    }
    this.publicNames = new Set(program.declarations.map(d => d.name));
    this.writer = new CodeWriter(sourceBytes, limits, (message, span) => {
      this.fail('limit exceeded', message, span ?? program.span);
    });
  }

  private recordAllocator(
    allocator: BodyNameAllocator,
    bodyName?: string,
  ): void {
    const renames = allocator.getGeneratedToAuthoredRenames();
    Object.assign(this.localRenames, renames);
    if (bodyName && Object.keys(renames).length > 0) {
      this.bodyLocalRenames[bodyName] = {
        ...this.bodyLocalRenames[bodyName],
        ...renames,
      };
    }
    for (const name of allocator.getSyntheticNames()) {
      this.syntheticLocals.push(name);
    }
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
      const { source, map } = this.writer.finish(this.filename, {
        bodyLocalRenames: this.bodyLocalRenames,
        localRenames: this.localRenames,
        syntheticLocals: this.syntheticLocals,
      });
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
      const emptyLists = new Set<string>();
      const hoistMap = new Map<CompactExpr, string>();
      const hoisted = this.planHoisting(
        decl.init,
        emptyLists,
        allocator,
        hoistMap,
        false,
      );
      if (hoisted.length > 0) {
        this.fail(
          'unsupported syntax',
          'dynamic or effectful bracket indexing is not supported in top-level initialisers',
          hoisted[0]!.anchorSpan,
        );
      }
      this.writer.withSpan(decl.span, () => {
        this.writer.write(prefix, decl.span);
        this.writer.write(decl.name, decl.nameSpan);
        this.writer.write(' = ');
        this.emitExpr(decl.init, new Set(), emptyLists, allocator, hoistMap);
      });
      this.writer.write('\n');
      return;
    }

    const bodyLocals = collectBodyLocals(decl);
    const knownLists = knownListParamsOf(decl);
    const allocator = new BodyNameAllocator(this.allNames, this.presetRenames);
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
          const emitted = allocator.resolveLocal(param.name, true);
          this.writer.write(emitted, param.span);
        }
      }
      this.writer.write('\n');
      for (const stmt of decl.body) {
        this.emitStatement(stmt, bodyLocals, knownLists, allocator);
      }
      this.writer.write('end ', decl.closeBraceSpan);
      this.writer.write(decl.name, decl.closeBraceSpan);
      this.writer.write('\n');
    });
    this.recordAllocator(allocator, decl.name);
  }

  /** Whether an IndexExpr itself requires hoisting (for receiver dispatch or index order). */
  private indexSelfNeedsHoist(
    node: IndexExpr,
    knownLists: ReadonlySet<string>,
    inShortCircuitRhs: boolean,
  ): boolean {
    const recvKind = staticReceiverKind(node.target, knownLists);
    const stat = staticIndexInfo(node.index);
    if (recvKind === 'map') {
      return !isTriviallyPure(node.index);
    }
    if (recvKind === 'list' || recvKind === 'text') {
      if (stat !== null) {
        return false;
      }
      // Inside a short-circuit RHS, a pure variable name can be emitted inline
      // without hoisting; any other dynamic index requires hoisting.
      return !(inShortCircuitRhs && node.index.kind === 'NameExpr');
    }
    // Unknown receiver kind: pure NameExpr/literal target with pure literal
    // (or NameExpr inside short-circuit RHS) can use inline kind-dispatch safely.
    const pureTarget =
      isTriviallyPure(node.target) || node.target.kind === 'NameExpr';
    const pureIndex =
      isTriviallyPure(node.index) ||
      stat !== null ||
      (inShortCircuitRhs && node.index.kind === 'NameExpr');
    return !(pureTarget && pureIndex);
  }

  /** Whether any subexpression inside `expr` needs statement-level hoisting. */
  private subtreeNeedsHoist(
    expr: CompactExpr,
    knownLists: ReadonlySet<string>,
    inShortCircuitRhs: boolean,
  ): boolean {
    switch (expr.kind) {
      case 'NameExpr':
      case 'NumberExpr':
      case 'BoolExpr':
      case 'NothingExpr':
      case 'StringExpr':
        return false;
      case 'ParenExpr':
        return this.subtreeNeedsHoist(expr.expr, knownLists, inShortCircuitRhs);
      case 'UnaryExpr':
        return this.subtreeNeedsHoist(
          expr.operand,
          knownLists,
          inShortCircuitRhs,
        );
      case 'BinaryExpr':
        return (
          this.subtreeNeedsHoist(expr.left, knownLists, inShortCircuitRhs) ||
          this.subtreeNeedsHoist(
            expr.right,
            knownLists,
            inShortCircuitRhs || isShortCircuitOp(expr.op),
          )
        );
      case 'TemplateExpr':
        return expr.parts.some(
          part =>
            part.kind === 'expr' &&
            this.subtreeNeedsHoist(part.expr, knownLists, inShortCircuitRhs),
        );
      case 'ListExpr':
        return expr.elements.some(el =>
          this.subtreeNeedsHoist(el, knownLists, inShortCircuitRhs),
        );
      case 'MapExpr':
        return expr.entries.some(entry =>
          this.subtreeNeedsHoist(entry.value, knownLists, inShortCircuitRhs),
        );
      case 'MemberExpr':
        return this.subtreeNeedsHoist(
          expr.target,
          knownLists,
          inShortCircuitRhs,
        );
      case 'CallExpr':
        return (
          this.subtreeNeedsHoist(expr.callee, knownLists, inShortCircuitRhs) ||
          expr.args.some(arg =>
            this.subtreeNeedsHoist(arg, knownLists, inShortCircuitRhs),
          )
        );
      case 'IndexExpr':
        return (
          this.indexSelfNeedsHoist(expr, knownLists, inShortCircuitRhs) ||
          this.subtreeNeedsHoist(expr.target, knownLists, inShortCircuitRhs) ||
          this.subtreeNeedsHoist(expr.index, knownLists, inShortCircuitRhs)
        );
    }
  }

  /**
   * Plans left-to-right ANF temporaries for a statement expression so every
   * operand evaluated before a hoisted bracket read still runs in exact source
   * order and exactly once. Rejects hoisting inside short-circuit RHS branches.
   */
  private planHoisting(
    root: CompactExpr,
    knownLists: ReadonlySet<string>,
    allocator: BodyNameAllocator,
    hoistMap: Map<CompactExpr, string>,
    inShortCircuitRhs: boolean,
  ): HoistedBinding[] {
    const ordered: HoistedBinding[] = [];

    const hoistExpr = (
      node: CompactExpr,
      hint: string,
      anchorSpan: Span,
    ): void => {
      if (isTriviallyPure(node) || hoistMap.has(node)) {
        return;
      }
      const tempName = allocator.freshTemp(hint);
      hoistMap.set(node, tempName);
      ordered.push({ expr: node, tempName, anchorSpan });
    };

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
        case 'BinaryExpr': {
          const rightGuarded = guarded || isShortCircuitOp(node.op);
          if (isShortCircuitOp(node.op)) {
            if (this.subtreeNeedsHoist(node.right, knownLists, true)) {
              this.fail(
                'unsupported syntax',
                'dynamic or effectful bracket expression inside a short-circuit branch is not supported in Milestone 1',
                node.right.span,
              );
            }
            visit(node.left, guarded);
            return;
          }
          const rightNeeds = this.subtreeNeedsHoist(
            node.right,
            knownLists,
            rightGuarded,
          );
          visit(node.left, guarded);
          if (rightNeeds) {
            hoistExpr(node.left, 'val', node.left.span);
          }
          visit(node.right, rightGuarded);
          return;
        }
        case 'TemplateExpr': {
          const exprIndices: number[] = [];
          for (let i = 0; i < node.parts.length; i++) {
            const part = node.parts[i]!;
            if (
              part.kind === 'expr' &&
              this.subtreeNeedsHoist(part.expr, knownLists, guarded)
            ) {
              exprIndices.push(i);
            }
          }
          const lastHoist = exprIndices.at(-1) ?? -1;
          for (let i = 0; i < node.parts.length; i++) {
            const part = node.parts[i]!;
            if (part.kind !== 'expr') {
              continue;
            }
            visit(part.expr, guarded);
            if (i < lastHoist) {
              hoistExpr(part.expr, 'val', part.expr.span);
            }
          }
          return;
        }
        case 'ListExpr': {
          let lastHoist = -1;
          for (let i = 0; i < node.elements.length; i++) {
            if (
              this.subtreeNeedsHoist(node.elements[i]!, knownLists, guarded)
            ) {
              lastHoist = i;
            }
          }
          for (let i = 0; i < node.elements.length; i++) {
            const el = node.elements[i]!;
            visit(el, guarded);
            if (i < lastHoist) {
              hoistExpr(el, 'val', el.span);
            }
          }
          return;
        }
        case 'MapExpr': {
          let lastHoist = -1;
          for (let i = 0; i < node.entries.length; i++) {
            if (
              this.subtreeNeedsHoist(
                node.entries[i]!.value,
                knownLists,
                guarded,
              )
            ) {
              lastHoist = i;
            }
          }
          for (let i = 0; i < node.entries.length; i++) {
            const val = node.entries[i]!.value;
            visit(val, guarded);
            if (i < lastHoist) {
              hoistExpr(val, 'val', val.span);
            }
          }
          return;
        }
        case 'MemberExpr':
          visit(node.target, guarded);
          return;
        case 'CallExpr': {
          let lastHoist = -1;
          for (let i = 0; i < node.args.length; i++) {
            if (this.subtreeNeedsHoist(node.args[i]!, knownLists, guarded)) {
              lastHoist = i;
            }
          }
          visit(node.callee, guarded);
          if (lastHoist >= 0 && node.callee.kind !== 'NameExpr') {
            hoistExpr(node.callee, 'val', node.callee.span);
          }
          for (let i = 0; i < node.args.length; i++) {
            const arg = node.args[i]!;
            visit(arg, guarded);
            if (i < lastHoist) {
              hoistExpr(arg, 'val', arg.span);
            }
          }
          return;
        }
        case 'IndexExpr': {
          const selfNeeds = this.indexSelfNeedsHoist(node, knownLists, guarded);
          const indexNeeds = this.subtreeNeedsHoist(
            node.index,
            knownLists,
            guarded,
          );
          visit(node.target, guarded);
          if (selfNeeds || indexNeeds) {
            if (guarded) {
              this.fail(
                'unsupported syntax',
                'dynamic or effectful bracket expression inside a short-circuit branch is not supported in Milestone 1',
                node.bracketSpan,
              );
            }
            const recvKind = staticReceiverKind(node.target, knownLists);
            // Hoist non-pure target before evaluating index so target always runs first.
            if (
              !isTriviallyPure(node.target) &&
              !(
                (recvKind === 'list' || recvKind === 'text') &&
                node.target.kind === 'NameExpr' &&
                node.index.kind === 'NameExpr'
              )
            ) {
              hoistExpr(node.target, 'recv', node.target.span);
            }
            visit(node.index, guarded);
            if (selfNeeds) {
              const stat = staticIndexInfo(node.index);
              if (
                stat === null ||
                recvKind === 'unknown' ||
                recvKind === 'map'
              ) {
                hoistExpr(node.index, 'idx', node.bracketSpan);
              }
            }
          } else {
            visit(node.index, guarded);
          }
        }
      }
    };

    visit(root, inShortCircuitRhs);
    return ordered;
  }

  private emitHoisted(
    hoisted: readonly HoistedBinding[],
    bodyLocals: ReadonlySet<string>,
    knownLists: ReadonlySet<string>,
    allocator: BodyNameAllocator,
    hoistMap: ReadonlyMap<CompactExpr, string>,
  ): void {
    for (const item of hoisted) {
      this.writer.write('  ');
      this.writer.withSpan(
        item.expr.span,
        () => {
          this.writer.write('put ', item.anchorSpan, true);
          this.emitExpr(
            item.expr,
            bodyLocals,
            knownLists,
            allocator,
            hoistMap,
            item.expr,
          );
          this.writer.write(` into ${item.tempName}`, item.anchorSpan, true);
        },
        true,
      );
      this.writer.write('\n');
    }
  }

  private emitStatement(
    stmt: CompactStmt,
    bodyLocals: ReadonlySet<string>,
    knownLists: ReadonlySet<string>,
    allocator: BodyNameAllocator,
  ): void {
    const hoistMap = new Map<CompactExpr, string>();

    switch (stmt.kind) {
      case 'AssignStmt': {
        const hoisted = this.planHoisting(
          stmt.value,
          knownLists,
          allocator,
          hoistMap,
          false,
        );
        this.emitHoisted(hoisted, bodyLocals, knownLists, allocator, hoistMap);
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
              this.emitExpr(
                stmt.value,
                bodyLocals,
                knownLists,
                allocator,
                hoistMap,
              );
              this.writer.write(' into ', stmt.opSpan);
              this.writer.write(emittedTarget, stmt.targetSpan);
              break;
            case '+=':
              this.writer.write('add ', stmt.opSpan);
              this.emitExpr(
                stmt.value,
                bodyLocals,
                knownLists,
                allocator,
                hoistMap,
              );
              this.writer.write(' to ', stmt.opSpan);
              this.writer.write(emittedTarget, stmt.targetSpan);
              break;
            case '-=':
              this.writer.write('subtract ', stmt.opSpan);
              this.emitExpr(
                stmt.value,
                bodyLocals,
                knownLists,
                allocator,
                hoistMap,
              );
              this.writer.write(' from ', stmt.opSpan);
              this.writer.write(emittedTarget, stmt.targetSpan);
              break;
            case '*=':
              this.writer.write('multiply ', stmt.opSpan);
              this.writer.write(emittedTarget, stmt.targetSpan);
              this.writer.write(' by ', stmt.opSpan);
              this.emitExpr(
                stmt.value,
                bodyLocals,
                knownLists,
                allocator,
                hoistMap,
              );
              break;
            case '/=':
              this.writer.write('divide ', stmt.opSpan);
              this.writer.write(emittedTarget, stmt.targetSpan);
              this.writer.write(' by ', stmt.opSpan);
              this.emitExpr(
                stmt.value,
                bodyLocals,
                knownLists,
                allocator,
                hoistMap,
              );
              break;
          }
        });
        this.writer.write('\n');
        return;
      }
      case 'SayStmt': {
        const hoisted = this.planHoisting(
          stmt.arg,
          knownLists,
          allocator,
          hoistMap,
          false,
        );
        this.emitHoisted(hoisted, bodyLocals, knownLists, allocator, hoistMap);
        this.writer.write('  ');
        this.writer.withSpan(stmt.span, () => {
          this.writer.write('say ', stmt.keywordSpan);
          this.emitExpr(stmt.arg, bodyLocals, knownLists, allocator, hoistMap);
        });
        this.writer.write('\n');
        return;
      }
      case 'ReturnStmt': {
        if (stmt.value) {
          const hoisted = this.planHoisting(
            stmt.value,
            knownLists,
            allocator,
            hoistMap,
            false,
          );
          this.emitHoisted(
            hoisted,
            bodyLocals,
            knownLists,
            allocator,
            hoistMap,
          );
        }
        this.writer.write('  ');
        this.writer.withSpan(stmt.span, () => {
          if (stmt.value) {
            this.writer.write('return ', stmt.keywordSpan);
            this.emitExpr(
              stmt.value,
              bodyLocals,
              knownLists,
              allocator,
              hoistMap,
            );
          } else {
            this.writer.write('return', stmt.keywordSpan);
          }
        });
        this.writer.write('\n');
        return;
      }
      case 'ThrowStmt': {
        const hoisted = this.planHoisting(
          stmt.value,
          knownLists,
          allocator,
          hoistMap,
          false,
        );
        this.emitHoisted(hoisted, bodyLocals, knownLists, allocator, hoistMap);
        this.writer.write('  ');
        this.writer.withSpan(stmt.span, () => {
          this.writer.write('throw ', stmt.keywordSpan);
          this.emitExpr(
            stmt.value,
            bodyLocals,
            knownLists,
            allocator,
            hoistMap,
          );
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
      return allocator.resolveLocal(name, true);
    }
    if (this.publicNames.has(name)) {
      return name;
    }
    return allocator.resolveLocal(name, false);
  }

  private emitExpr(
    expr: CompactExpr,
    bodyLocals: ReadonlySet<string>,
    knownLists: ReadonlySet<string>,
    allocator: BodyNameAllocator,
    hoistMap: ReadonlyMap<CompactExpr, string>,
    skipHoistFor?: CompactExpr,
  ): void {
    if (expr !== skipHoistFor) {
      const hoistedName = hoistMap.get(expr);
      if (hoistedName !== undefined) {
        this.writer.write(hoistedName, expr.span, true);
        return;
      }
    }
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
              this.emitExpr(
                part.expr,
                bodyLocals,
                knownLists,
                allocator,
                hoistMap,
              );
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
            this.emitExpr(
              expr.elements[i]!,
              bodyLocals,
              knownLists,
              allocator,
              hoistMap,
            );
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
              entry.shorthand &&
              entry.value.kind === 'NameExpr' &&
              !hoistMap.has(entry.value)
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
              this.emitExpr(
                entry.value,
                bodyLocals,
                knownLists,
                allocator,
                hoistMap,
              );
            }
          }
          this.writer.write('}', expr.span);
        });
        return;
      }
      case 'ParenExpr': {
        this.writer.withSpan(expr.span, () => {
          this.writer.write('(');
          this.emitExpr(expr.expr, bodyLocals, knownLists, allocator, hoistMap);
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
            this.emitExpr(
              expr.operand,
              bodyLocals,
              knownLists,
              allocator,
              hoistMap,
            );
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
            this.emitExpr(
              expr.operand,
              bodyLocals,
              knownLists,
              allocator,
              hoistMap,
            );
            if (needParens) {
              this.writer.write(')');
            }
          }
        });
        return;
      }
      case 'BinaryExpr': {
        this.emitBinary(expr, bodyLocals, knownLists, allocator, hoistMap);
        return;
      }
      case 'IndexExpr': {
        this.emitIndex(expr, bodyLocals, knownLists, allocator, hoistMap);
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
            this.emitChunkTarget(
              expr.target,
              bodyLocals,
              knownLists,
              allocator,
              hoistMap,
            );
          } else {
            const needParens =
              expr.target.kind === 'BinaryExpr' ||
              expr.target.kind === 'UnaryExpr' ||
              expr.target.kind === 'IndexExpr' ||
              (expr.target.kind === 'MemberExpr' && expr.target.optional);
            if (needParens) {
              this.writer.write('(');
            }
            this.emitExpr(
              expr.target,
              bodyLocals,
              knownLists,
              allocator,
              hoistMap,
            );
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
          this.emitExpr(
            expr.callee,
            bodyLocals,
            knownLists,
            allocator,
            hoistMap,
          );
          if (needParens) {
            this.writer.write(')');
          }
          this.writer.write('(', expr.parenSpan);
          for (let i = 0; i < expr.args.length; i++) {
            if (i > 0) {
              this.writer.write(', ');
            }
            this.emitExpr(
              expr.args[i]!,
              bodyLocals,
              knownLists,
              allocator,
              hoistMap,
            );
          }
          this.writer.write(')', expr.parenSpan);
        });
      }
    }
  }

  private emitBinary(
    expr: BinaryExpr,
    bodyLocals: ReadonlySet<string>,
    knownLists: ReadonlySet<string>,
    allocator: BodyNameAllocator,
    hoistMap: ReadonlyMap<CompactExpr, string>,
  ): void {
    const parentPrec = COMPACT_PRECEDENCE[expr.op];
    const needsLeftParens = (child: CompactExpr): boolean => {
      if (hoistMap.has(child)) {
        return false;
      }
      if (child.kind === 'UnaryExpr' && child.op === '!') {
        // In .talk, `not` binds looser than `=`/`<`/`+` etc.
        return parentPrec >= 4;
      }
      if (child.kind === 'UnaryExpr' && child.op === '-' && expr.op === '**') {
        return true;
      }
      if (child.kind === 'BinaryExpr') {
        // Traditional NorthTalk forbids unparenthesized nested comparisons (`a < b = c`, `a = b < c`).
        if (isComparisonOp(expr.op) && isComparisonOp(child.op)) {
          return true;
        }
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
      if (hoistMap.has(child)) {
        return false;
      }
      if (child.kind === 'UnaryExpr') {
        return expr.op === '**' || child.op === '!';
      }
      if (child.kind === 'BinaryExpr') {
        if (isComparisonOp(expr.op) && isComparisonOp(child.op)) {
          return true;
        }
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
      this.emitExpr(expr.left, bodyLocals, knownLists, allocator, hoistMap);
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
      this.emitExpr(expr.right, bodyLocals, knownLists, allocator, hoistMap);
      if (rp) {
        this.writer.write(')');
      }
    });
  }

  private emitAtomicExprText(
    expr: CompactExpr,
    bodyLocals: ReadonlySet<string>,
    allocator: BodyNameAllocator,
    hoistMap: ReadonlyMap<CompactExpr, string>,
  ): string {
    const hoisted = hoistMap.get(expr);
    if (hoisted !== undefined) {
      return hoisted;
    }
    switch (expr.kind) {
      case 'NameExpr':
        return this.resolveName(expr.name, bodyLocals, allocator);
      case 'NumberExpr':
        return expr.unit ? `(${expr.raw} ${expr.unit.raw})` : expr.raw;
      case 'BoolExpr':
        return expr.value ? 'true' : 'false';
      case 'NothingExpr':
        return 'nothing';
      case 'StringExpr':
        return encodeTalkString(expr.value);
      case 'UnaryExpr':
        if (
          expr.op === '-' &&
          expr.operand.kind === 'NumberExpr' &&
          !expr.operand.unit
        ) {
          return `-${expr.operand.raw}`;
        }
        return '';
      default:
        return '';
    }
  }

  private emitIndex(
    expr: IndexExpr,
    bodyLocals: ReadonlySet<string>,
    knownLists: ReadonlySet<string>,
    allocator: BodyNameAllocator,
    hoistMap: ReadonlyMap<CompactExpr, string>,
  ): void {
    const recvKind = staticReceiverKind(expr.target, knownLists);
    const stat = staticIndexInfo(expr.index);

    if (recvKind === 'map') {
      this.writer.withSpan(expr.span, () => {
        this.writer.write('the (', expr.bracketSpan);
        this.emitExpr(expr.index, bodyLocals, knownLists, allocator, hoistMap);
        this.writer.write(') of ', expr.bracketSpan);
        this.emitChunkTarget(
          expr.target,
          bodyLocals,
          knownLists,
          allocator,
          hoistMap,
        );
      });
      return;
    }

    if (recvKind === 'list' || recvKind === 'text') {
      const chunkWord = recvKind === 'text' ? 'character ' : 'item ';
      this.writer.withSpan(expr.span, () => {
        this.writer.write(chunkWord, expr.bracketSpan);
        if (stat !== null) {
          const oneBased =
            stat.kind === 'nonneg'
              ? (stat.value + 1n).toString()
              : stat.value.toString();
          this.writer.write(oneBased, expr.index.span);
        } else {
          const refName = this.emitAtomicExprText(
            expr.index,
            bodyLocals,
            allocator,
            hoistMap,
          );
          this.writer.write(
            `(if ${refName} is a number and ${refName} >= 0 then ${refName} + 1 else ${refName})`,
            expr.bracketSpan,
            true,
          );
        }
        this.writer.write(' of ', expr.bracketSpan);
        this.emitChunkTarget(
          expr.target,
          bodyLocals,
          knownLists,
          allocator,
          hoistMap,
        );
      });
      return;
    }

    // Unknown receiver kind: dispatch at runtime across map, text, bytes, and
    // sequence kinds (list / range / path) so every kind obeys Compact indexing.
    const recvRef = this.emitAtomicExprText(
      expr.target,
      bodyLocals,
      allocator,
      hoistMap,
    );
    const keyRef = this.emitAtomicExprText(
      expr.index,
      bodyLocals,
      allocator,
      hoistMap,
    );
    const seqIndex =
      stat !== null
        ? stat.kind === 'nonneg'
          ? (stat.value + 1n).toString()
          : stat.value.toString()
        : isTriviallyPure(expr.index)
          ? keyRef
          : `(if ${keyRef} is a number and ${keyRef} >= 0 then ${keyRef} + 1 else ${keyRef})`;

    this.writer.withSpan(expr.span, () => {
      this.writer.write(
        `(if kindOf(${recvRef}) = "map" then the (${keyRef}) of ${recvRef} else if kindOf(${recvRef}) = "text" then character ${seqIndex} of ${recvRef} else if kindOf(${recvRef}) = "bytes" then byte ${seqIndex} of ${recvRef} else item ${seqIndex} of ${recvRef})`,
        expr.bracketSpan,
      );
    });
  }

  private emitChunkTarget(
    target: CompactExpr,
    bodyLocals: ReadonlySet<string>,
    knownLists: ReadonlySet<string>,
    allocator: BodyNameAllocator,
    hoistMap: ReadonlyMap<CompactExpr, string>,
  ): void {
    const needParens =
      !hoistMap.has(target) &&
      (target.kind === 'BinaryExpr' ||
        target.kind === 'UnaryExpr' ||
        (target.kind === 'MemberExpr' && target.optional));
    if (needParens) {
      this.writer.write('(');
    }
    this.emitExpr(target, bodyLocals, knownLists, allocator, hoistMap);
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
  presetRenames?: Readonly<Record<string, string>>,
): EmitResult =>
  new Emitter(program, sourceBytes, limits, filename, presetRenames).emit();
