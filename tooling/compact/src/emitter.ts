// Deterministic `.talk` emitter and generated-to-authored source map builder.
// Enforces output size and expansion limits; never evaluates user expressions.
import type {
  AppendStmt,
  AsExpr,
  AskExpr,
  AskStmt,
  AssignStmt,
  AssignTarget,
  BinaryBuildExpr,
  BinaryBuildField,
  BinaryExpr,
  BinaryFieldType,
  BinaryOp,
  BinarySizeExpr,
  CallArg,
  CanBeExpr,
  ChooseOfferStmt,
  ChunkExpr,
  ChunkKind,
  CollectingClause,
  CommandCallStmt,
  CompactDecl,
  CompactExpr,
  CompactPattern,
  CompactProgram,
  CompactShapeExpr,
  CompactStmt,
  ComprehensionExpr,
  DeleteStmt,
  DocCommentLine,
  EveryMatchExpr,
  ForStmt,
  IfStmt,
  IndexExpr,
  IsExpr,
  LambdaExpr,
  LetStmt,
  MatchesExpr,
  MatchStmt,
  ParamShapeRef,
  PassStmt,
  PathAccessExpr,
  PathExpr,
  PrependStmt,
  RangeExpr,
  ReplaceExpr,
  ReplaceStmt,
  SendStmt,
  SetStmt,
  SliceExpr,
  TargetStep,
  TellBlockStmt,
  TellStmt,
  TernaryExpr,
  TextPatternAlt,
  TextPatternAtom,
  TextPatternElem,
  TextPatternExpr,
  TimeoutBlockStmt,
  TryStmt,
  UntilStmt,
  VetoStmt,
  WaitBlockStmt,
  WaitEventPattern,
  WaitEventStmt,
  WaitJoinStmt,
  WaitStmt,
  WhileStmt,
} from './ast';
import { makeDiagnostic, type CompactDiagnostic } from './diagnostics';
import { utf8ByteLength, type TranspileLimits } from './limits';
import { resolveOperation, type CompactManifest } from './manifest';
import {
  BodyNameAllocator,
  checkPublicNames,
  collectAllIdentifiers,
  collectBodyBindings,
  collectOnBodyBindings,
  collectPatternBindings,
  collectTextPatternCaptures,
  NORTHTALK_RESERVED,
  suggestPublicName,
  walkTextPattern,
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
  in: 'is in',
  'not in': 'is not in',
  contains: 'contains',
  'begins with': 'begins with',
  'ends with': 'ends with',
  'comes before': 'comes before',
  'comes after': 'comes after',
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
  in: 5,
  'not in': 5,
  contains: 5,
  'begins with': 5,
  'ends with': 5,
  'comes before': 5,
  'comes after': 5,
  '&': 6,
  '+': 8,
  '-': 8,
  '*': 9,
  '/': 9,
  '%': 9,
  div: 9,
  '**': 10,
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
  op === '>=' ||
  op === 'in' ||
  op === 'not in' ||
  op === 'contains' ||
  op === 'begins with' ||
  op === 'ends with' ||
  op === 'comes before' ||
  op === 'comes after';

const isTriviallyPure = (expr: CompactExpr): boolean =>
  expr.kind === 'NumberExpr' ||
  expr.kind === 'BoolExpr' ||
  expr.kind === 'NothingExpr' ||
  expr.kind === 'StringExpr';

const isStaticAskLiteral = (expr: CompactExpr): boolean =>
  isTriviallyPure(expr) ||
  (expr.kind === 'UnaryExpr' &&
    expr.op === '-' &&
    expr.operand.kind === 'NumberExpr');

const endsWithBareNumber = (
  expr: CompactExpr,
  overrides: ReadonlyMap<CompactExpr, string>,
): boolean => {
  if (overrides.has(expr)) {
    return false;
  }
  switch (expr.kind) {
    case 'NumberExpr':
      return expr.unit === undefined;
    case 'UnaryExpr':
      return endsWithBareNumber(expr.operand, overrides);
    case 'BinaryExpr':
      return endsWithBareNumber(expr.right, overrides);
    case 'RangeExpr':
      return endsWithBareNumber(expr.end, overrides);
    case 'TernaryExpr':
      return endsWithBareNumber(expr.elseExpr, overrides);
    default:
      return false;
  }
};

const startsWithOptionalShape = (shape: CompactShapeExpr): boolean => {
  if (shape.kind === 'ShapeOptional') {
    return true;
  }
  if (shape.kind === 'ShapeUnion') {
    return (
      shape.members.length > 0 && startsWithOptionalShape(shape.members[0]!)
    );
  }
  return false;
};

const isPureMemberChain = (expr: CompactExpr, maxDepth = 4): boolean => {
  if (maxDepth < 0) {
    return false;
  }
  if (expr.kind === 'NameExpr') {
    return true;
  }
  if (expr.kind === 'MemberExpr' && !expr.optional) {
    return isPureMemberChain(expr.target, maxDepth - 1);
  }
  return false;
};

const encodeTalkPathKey = (value: string, quoted: boolean): string => {
  if (!quoted && /^[A-Z_a-z]\w*$/u.test(value)) {
    return value;
  }
  let plain = true;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f || value[i] === '"') {
      plain = false;
      break;
    }
  }
  return plain ? `"${value}"` : `\${\`${escapeTalkBacktick(value)}\`}`;
};

const isStaticPathExpr = (expr: CompactExpr): expr is PathExpr =>
  expr.kind === 'PathExpr' &&
  expr.segments.every(
    seg => seg.kind === 'PathKey' || seg.kind === 'PathIndex',
  );

const emitStaticPathText = (expr: PathExpr): string => {
  if (expr.segments.length === 0) {
    return '/';
  }
  let out = '';
  for (const seg of expr.segments) {
    if (seg.kind === 'PathIndex') {
      out += `/${seg.raw}`;
    } else if (seg.kind === 'PathKey') {
      out += `/${encodeTalkPathKey(seg.value, seg.quoted)}`;
    }
  }
  return out;
};

const collectActiveOverrides = (
  exprs: readonly CompactExpr[],
  overrides: ReadonlyMap<CompactExpr, string>,
  indexSeqTemps: WeakMap<IndexExpr, string>,
  chunkSeqTemps: WeakMap<ChunkExpr, string>,
): Set<string> => {
  const keep = new Set<string>();
  const visit = (expr: CompactExpr): void => {
    const ov = overrides.get(expr);
    if (ov !== undefined) {
      keep.add(ov);
      return;
    }
    switch (expr.kind) {
      case 'NameExpr':
      case 'NumberExpr':
      case 'BoolExpr':
      case 'NothingExpr':
      case 'StringExpr':
      case 'LambdaExpr':
        return;
      case 'ParenExpr':
        visit(expr.expr);
        return;
      case 'UnaryExpr':
        visit(expr.operand);
        return;
      case 'BinaryExpr':
        visit(expr.left);
        visit(expr.right);
        return;
      case 'RangeExpr':
        visit(expr.start);
        visit(expr.end);
        return;
      case 'TernaryExpr':
        visit(expr.cond);
        visit(expr.thenExpr);
        visit(expr.elseExpr);
        return;
      case 'TemplateExpr':
        for (const part of expr.parts) {
          if (part.kind === 'expr') {
            visit(part.expr);
          }
        }
        return;
      case 'ListExpr':
        for (const el of expr.elements) {
          visit(el.expr);
        }
        return;
      case 'MapExpr':
        for (const entry of expr.entries) {
          visit(entry.kind === 'spread' ? entry.expr : entry.value);
        }
        return;
      case 'MemberExpr':
        visit(expr.target);
        return;
      case 'IndexExpr': {
        const seq = indexSeqTemps.get(expr);
        if (seq !== undefined) {
          keep.add(seq);
        }
        visit(expr.target);
        visit(expr.index);
        return;
      }
      case 'SliceExpr':
        visit(expr.target);
        if (expr.start) {
          visit(expr.start);
        }
        if (expr.end) {
          visit(expr.end);
        }
        return;
      case 'CallExpr':
        visit(expr.callee);
        for (const arg of expr.args) {
          visit(arg);
        }
        return;
      case 'AskExpr':
        for (const arg of expr.args) {
          visit(arg.expr);
        }
        return;
      case 'IsExpr':
        visit(expr.expr);
        return;
      case 'AsExpr':
        visit(expr.expr);
        return;
      case 'ComprehensionExpr':
        visit(expr.iterable);
        if (expr.step) {
          visit(expr.step);
        }
        if (expr.filter) {
          visit(expr.filter);
        }
        visit(expr.expr);
        return;
      case 'ChunkExpr': {
        const seq = chunkSeqTemps.get(expr);
        if (seq !== undefined) {
          keep.add(seq);
        }
        visit(expr.target);
        if (expr.index) {
          visit(expr.index);
        }
        if (expr.start) {
          visit(expr.start);
        }
        if (expr.end) {
          visit(expr.end);
        }
        if (expr.delimiter) {
          visit(expr.delimiter);
        }
        return;
      }
      case 'PathExpr':
        for (const seg of expr.segments) {
          if (seg.kind === 'PathHole' || seg.kind === 'PathSplice') {
            visit(seg.expr);
          }
        }
        return;
      case 'PathAccessExpr':
        visit(expr.target);
        visit(expr.path);
        return;
      case 'TextPatternExpr':
        walkTextPattern(expr, atom => {
          if (atom.kind === 'PatSplice') {
            visit(atom.expr);
          }
        });
        return;
      case 'MatchesExpr':
      case 'EveryMatchExpr':
        visit(expr.pattern);
        visit(expr.target);
        return;
      case 'ReplaceExpr':
        visit(expr.pattern);
        visit(expr.target);
        visit(expr.replacement);
        return;
      case 'BinaryBuildExpr':
        for (const field of expr.fields) {
          visit(field.value);
          if (
            field.fieldType?.kind === 'BinSizeType' &&
            field.fieldType.size.kind === 'BinSizeParen'
          ) {
            visit(field.fieldType.size.expr);
          }
        }
        return;
      case 'CanBeExpr':
        visit(expr.expr);
        return;
      case 'TargetExpr':
      case 'PinExpr':
        return;
    }
  };
  for (const expr of exprs) {
    visit(expr);
  }
  return keep;
};

const CHUNK_PLURAL: Readonly<Record<ChunkKind, string>> = {
  byte: 'bytes',
  character: 'characters',
  'code point': 'code points',
  element: 'elements',
  item: 'items',
  line: 'lines',
  word: 'words',
};

const isWholeExprKind = (expr: CompactExpr): boolean =>
  expr.kind === 'TernaryExpr' ||
  expr.kind === 'LambdaExpr' ||
  expr.kind === 'EveryMatchExpr' ||
  expr.kind === 'ReplaceExpr';

type ReceiverKind = 'list' | 'map' | 'range' | 'text' | 'unknown';

type BodyScope = {
  readonly allocator: BodyNameAllocator;
  readonly assigned: ReadonlySet<string>;
  readonly compAliases?: ReadonlyMap<string, string>;
  readonly declared: ReadonlySet<string>;
  readonly knownKinds: Map<string, ReceiverKind>;
  readonly parent?: BodyScope;
  readonly singleRebindLocals: ReadonlySet<string>;
};

const staticReceiverKind = (
  expr: CompactExpr,
  scope: BodyScope,
): ReceiverKind => {
  switch (expr.kind) {
    case 'StringExpr':
    case 'TemplateExpr':
      return 'text';
    case 'MapExpr':
      return 'map';
    case 'ListExpr':
      return 'list';
    case 'RangeExpr':
      return 'range';
    case 'NameExpr':
      return scope.knownKinds.get(expr.name) ?? 'unknown';
    case 'ParenExpr':
      return staticReceiverKind(expr.expr, scope);
    default:
      return 'unknown';
  }
};

/** Counts bare variable rebindings (`x = ...`, `delete x`, loop bindings) across `stmts`. */
const countBareRebinds = (
  stmts: readonly CompactStmt[],
  counts: Map<string, number>,
): void => {
  const bump = (name: string): void => {
    counts.set(name, (counts.get(name) ?? 0) + 1);
  };
  for (const stmt of stmts) {
    switch (stmt.kind) {
      case 'AssignStmt':
      case 'DeleteStmt':
        if (
          stmt.target.steps.length === 0 ||
          stmt.target.steps.every(s => s.kind === 'PathStep')
        ) {
          bump(stmt.target.root);
        }
        break;
      case 'ReplaceStmt':
        if (stmt.target.steps.length === 0) {
          bump(stmt.target.root);
        }
        if (stmt.pattern.kind === 'TextPatternExpr') {
          const caps = new Set<string>();
          collectTextPatternCaptures(stmt.pattern, caps);
          for (const c of caps) {
            bump(c);
          }
        }
        break;
      case 'LetStmt': {
        const bound = new Set<string>();
        collectPatternBindings(stmt.pattern, bound);
        for (const b of bound) {
          bump(b);
        }
        break;
      }
      case 'MatchStmt':
        for (const arm of stmt.arms) {
          const bound = new Set<string>();
          collectPatternBindings(arm.pattern, bound);
          for (const b of bound) {
            bump(b);
          }
          countBareRebinds(arm.body, counts);
        }
        break;
      case 'CommandCallStmt':
      case 'SendStmt':
      case 'AskStmt':
        if (stmt.resultTarget) {
          bump(stmt.resultTarget.name);
        }
        break;
      case 'IfStmt':
        for (const branch of stmt.branches) {
          countBareRebinds(branch.body, counts);
        }
        if (stmt.elseBody) {
          countBareRebinds(stmt.elseBody, counts);
        }
        break;
      case 'ForStmt':
        if (stmt.indexBinding) {
          bump(stmt.indexBinding.name);
        }
        if (stmt.binding.kind === 'IdentBinding') {
          bump(stmt.binding.name);
        } else {
          for (const field of stmt.binding.fields) {
            bump(field.binding);
          }
        }
        if (stmt.counting) {
          bump(stmt.counting.name);
        }
        if (stmt.collecting) {
          bump(stmt.collecting.target);
        }
        countBareRebinds(stmt.body, counts);
        break;
      case 'WhileStmt':
      case 'UntilStmt':
      case 'RepeatStmt':
      case 'LoopStmt':
        if (stmt.counting) {
          bump(stmt.counting.name);
        }
        if (stmt.collecting) {
          bump(stmt.collecting.target);
        }
        countBareRebinds(stmt.body, counts);
        break;
      case 'TryStmt':
        countBareRebinds(stmt.body, counts);
        for (const offer of stmt.offers) {
          for (const p of offer.params) {
            bump(p.name);
          }
          countBareRebinds(offer.body, counts);
        }
        for (const clause of stmt.catches) {
          const bound = new Set<string>();
          collectPatternBindings(clause.pattern, bound);
          for (const b of bound) {
            bump(b);
          }
          countBareRebinds(clause.body, counts);
        }
        if (stmt.finallyBody) {
          countBareRebinds(stmt.finallyBody, counts);
        }
        break;
      case 'WaitJoinStmt':
        if (stmt.resultTarget) {
          bump(stmt.resultTarget.name);
        }
        countBareRebinds(stmt.body, counts);
        break;
      case 'WaitEventStmt':
        if (stmt.resultTarget) {
          bump(stmt.resultTarget.name);
        }
        for (const param of stmt.event.params) {
          const bound = new Set<string>();
          collectPatternBindings(param.pattern, bound);
          for (const b of bound) {
            bump(b);
          }
        }
        break;
      case 'WaitBlockStmt':
        if (stmt.resultTarget) {
          bump(stmt.resultTarget.name);
        }
        for (const branch of stmt.branches) {
          if (branch.kind === 'WaitEventBranch') {
            for (const param of branch.event.params) {
              const bound = new Set<string>();
              collectPatternBindings(param.pattern, bound);
              for (const b of bound) {
                bump(b);
              }
            }
          }
          countBareRebinds(branch.body, counts);
        }
        break;
      case 'TimeoutBlockStmt':
        countBareRebinds(stmt.body, counts);
        break;
      case 'CallStmt':
        if (stmt.resultTarget) {
          bump(stmt.resultTarget.name);
        }
        break;
      case 'TellBlockStmt':
        for (const line of stmt.lines) {
          if (line.resultTarget) {
            bump(line.resultTarget.name);
          }
        }
        break;
      default:
        break;
    }
  }
};

/** Locals assigned as bare targets exactly once in a body (safe for definite-kind tracking). */
const singleRebindLocalsOf = (
  stmts: readonly CompactStmt[],
  excluded: ReadonlySet<string>,
): Set<string> => {
  const counts = new Map<string, number>();
  countBareRebinds(stmts, counts);
  const single = new Set<string>();
  for (const [name, count] of counts) {
    if (count === 1 && !excluded.has(name)) {
      single.add(name);
    }
  }
  return single;
};

/** Checks whether any statement writes to or rebinds `name` (used for counting target guard). */
const stmtsWriteName = (
  stmts: readonly CompactStmt[],
  name: string,
): boolean => {
  for (const stmt of stmts) {
    switch (stmt.kind) {
      case 'AssignStmt':
      case 'AppendStmt':
      case 'PrependStmt':
      case 'DeleteStmt':
      case 'ReplaceStmt':
        if (stmt.target.root === name) {
          return true;
        }
        break;
      case 'LetStmt': {
        const bound = new Set<string>();
        collectPatternBindings(stmt.pattern, bound);
        if (bound.has(name)) {
          return true;
        }
        break;
      }
      case 'MatchStmt':
        for (const arm of stmt.arms) {
          const bound = new Set<string>();
          collectPatternBindings(arm.pattern, bound);
          if (bound.has(name) || stmtsWriteName(arm.body, name)) {
            return true;
          }
        }
        break;
      case 'CommandCallStmt':
      case 'SendStmt':
      case 'AskStmt':
        if (stmt.resultTarget?.name === name) {
          return true;
        }
        break;
      case 'IfStmt':
        for (const branch of stmt.branches) {
          if (stmtsWriteName(branch.body, name)) {
            return true;
          }
        }
        if (stmt.elseBody && stmtsWriteName(stmt.elseBody, name)) {
          return true;
        }
        break;
      case 'ForStmt':
        if (
          stmt.indexBinding?.name === name ||
          stmt.counting?.name === name ||
          stmt.collecting?.target === name ||
          (stmt.binding.kind === 'IdentBinding'
            ? stmt.binding.name === name
            : stmt.binding.fields.some(f => f.binding === name)) ||
          stmtsWriteName(stmt.body, name)
        ) {
          return true;
        }
        break;
      case 'WhileStmt':
      case 'UntilStmt':
      case 'RepeatStmt':
      case 'LoopStmt':
        if (
          stmt.counting?.name === name ||
          stmt.collecting?.target === name ||
          stmtsWriteName(stmt.body, name)
        ) {
          return true;
        }
        break;
      case 'TryStmt':
        if (stmtsWriteName(stmt.body, name)) {
          return true;
        }
        for (const offer of stmt.offers) {
          if (
            offer.params.some(p => p.name === name) ||
            stmtsWriteName(offer.body, name)
          ) {
            return true;
          }
        }
        for (const clause of stmt.catches) {
          const bound = new Set<string>();
          collectPatternBindings(clause.pattern, bound);
          if (bound.has(name) || stmtsWriteName(clause.body, name)) {
            return true;
          }
        }
        if (stmt.finallyBody && stmtsWriteName(stmt.finallyBody, name)) {
          return true;
        }
        break;
      case 'WaitJoinStmt':
        if (
          stmt.resultTarget?.name === name ||
          stmtsWriteName(stmt.body, name)
        ) {
          return true;
        }
        break;
      case 'WaitEventStmt':
        if (stmt.resultTarget?.name === name) {
          return true;
        }
        for (const param of stmt.event.params) {
          const bound = new Set<string>();
          collectPatternBindings(param.pattern, bound);
          if (bound.has(name)) {
            return true;
          }
        }
        break;
      case 'WaitBlockStmt':
        if (stmt.resultTarget?.name === name) {
          return true;
        }
        for (const branch of stmt.branches) {
          if (branch.kind === 'WaitEventBranch') {
            for (const param of branch.event.params) {
              const bound = new Set<string>();
              collectPatternBindings(param.pattern, bound);
              if (bound.has(name)) {
                return true;
              }
            }
          }
          if (stmtsWriteName(branch.body, name)) {
            return true;
          }
        }
        break;
      case 'TimeoutBlockStmt':
        if (stmtsWriteName(stmt.body, name)) {
          return true;
        }
        break;
      case 'CallStmt':
        if (stmt.resultTarget?.name === name) {
          return true;
        }
        break;
      case 'TellBlockStmt':
        if (stmt.lines.some(line => line.resultTarget?.name === name)) {
          return true;
        }
        break;
      default:
        break;
    }
  }
  return false;
};

const isAllMemberSteps = (steps: readonly TargetStep[]): boolean =>
  steps.every(s => s.kind === 'MemberStep');

const isNonNumericLiteral = (expr: CompactExpr): boolean =>
  expr.kind === 'StringExpr' ||
  expr.kind === 'BoolExpr' ||
  expr.kind === 'NothingExpr';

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
  private readonly stateNames: Set<string>;
  private readonly stateAndConstNames: Set<string>;
  private readonly indexSeqTemps = new WeakMap<IndexExpr, string>();
  private readonly chunkSeqTemps = new WeakMap<ChunkExpr, string>();
  private readonly targetChunkDelims = new WeakMap<TargetStep, string>();
  private readonly targetChunkSliceRefs = new WeakMap<
    TargetStep,
    {
      readonly endRef?: string;
      readonly endStatic: boolean;
      readonly startRef?: string;
      readonly startStatic: boolean;
    }
  >();
  private inCallArg = false;
  private inJoin = false;
  private enclosingHandler:
    | {
        readonly fallback: boolean;
        readonly labels: readonly string[];
        readonly name: string;
      }
    | undefined;

  constructor(
    private readonly program: CompactProgram,
    sourceBytes: number,
    limits: TranspileLimits,
    private readonly filename?: string,
    private readonly presetRenames?: Readonly<Record<string, string>>,
    private readonly manifest?: CompactManifest,
  ) {
    this.allNames = collectAllIdentifiers(program);
    if (presetRenames) {
      for (const generated of Object.values(presetRenames)) {
        this.allNames.add(generated);
      }
    }
    this.publicNames = new Set();
    for (const d of program.declarations) {
      if (d.kind === 'UseDecl') {
        for (const item of d.items) {
          this.publicNames.add(item.alias ?? item.name);
        }
      } else {
        this.publicNames.add(d.name);
      }
    }
    this.stateNames = new Set(
      program.declarations.filter(d => d.kind === 'StateDecl').map(d => d.name),
    );
    this.stateAndConstNames = new Set(
      program.declarations
        .filter(d => d.kind === 'StateDecl' || d.kind === 'ConstDecl')
        .map(d => d.name),
    );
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

  private emptyScope(): BodyScope {
    return {
      allocator: new BodyNameAllocator(this.allNames),
      declared: new Set(),
      assigned: new Set(),
      knownKinds: new Map(),
      singleRebindLocals: new Set(),
    };
  }

  private hasOuterLocal(scope: BodyScope, name: string): boolean {
    if (scope.declared.has(name)) {
      return true;
    }
    if (scope.assigned.has(name) && !this.publicNames.has(name)) {
      return true;
    }
    return scope.parent ? this.hasOuterLocal(scope.parent, name) : false;
  }

  private withInCallArg(active: boolean, fn: () => void): void {
    const prev = this.inCallArg;
    this.inCallArg = active;
    try {
      fn();
    } finally {
      this.inCallArg = prev;
    }
  }

  private resolveName(name: string, scope: BodyScope): string {
    const compAlias = scope.compAliases?.get(name);
    if (compAlias !== undefined) {
      return compAlias;
    }
    if (scope.declared.has(name)) {
      return scope.allocator.resolveLocal(name, true);
    }
    if (scope.parent && this.hasOuterLocal(scope.parent, name)) {
      return this.resolveName(name, scope.parent);
    }
    if (scope.assigned.has(name) && !this.publicNames.has(name)) {
      return scope.allocator.resolveLocal(name, true);
    }
    if (this.publicNames.has(name)) {
      return name;
    }
    return scope.allocator.resolveLocal(name, false);
  }

  private emitParamShapeRef(shape: ParamShapeRef): void {
    this.writer.write(' is a ', shape.span);
    this.writer.write(shape.name, shape.span);
  }

  private emitShapeExpr(shape: CompactShapeExpr): void {
    switch (shape.kind) {
      case 'ShapeUnion':
        this.writer.withSpan(shape.span, () => {
          for (let i = 0; i < shape.members.length; i++) {
            if (i > 0) {
              this.writer.write(' or ');
            }
            this.emitShapeExpr(shape.members[i]!);
          }
        });
        return;
      case 'ShapeOptional':
        this.writer.withSpan(shape.span, () => {
          this.writer.write('optional ', shape.span);
          const wrap = shape.inner.kind === 'ShapeUnion';
          if (wrap) {
            this.writer.write('(');
          }
          this.emitShapeExpr(shape.inner);
          if (wrap) {
            this.writer.write(')');
          }
        });
        return;
      case 'ShapeList':
        this.writer.withSpan(shape.span, () => {
          this.writer.write('list of ', shape.span);
          const wrap = shape.element.kind === 'ShapeUnion';
          if (wrap) {
            this.writer.write('(');
          }
          this.emitShapeExpr(shape.element);
          if (wrap) {
            this.writer.write(')');
          }
        });
        return;
      case 'ShapeObject':
        this.writer.withSpan(shape.span, () => {
          this.writer.write('object of ', shape.span);
          this.writer.write(shape.objectKind, shape.objectKindSpan);
        });
        return;
      case 'ShapeQuantity':
        this.writer.withSpan(shape.span, () => {
          this.writer.write('a quantity of ', shape.span);
          this.writer.write(shape.unitKind, shape.unitKindSpan);
        });
        return;
      case 'ShapeMap':
        this.writer.withSpan(shape.span, () => {
          this.writer.write('{');
          for (let i = 0; i < shape.fields.length; i++) {
            if (i > 0) {
              this.writer.write(', ');
            }
            const field = shape.fields[i]!;
            const keyText = isPlainKey(field.key)
              ? field.key
              : encodeTalkString(field.key);
            this.writer.write(keyText, field.keySpan);
            this.writer.write(': ');
            if (field.optional) {
              this.writer.write('optional ', field.span);
              if (startsWithOptionalShape(field.shape)) {
                this.emitGroupedLeadingOptionalShape(field.shape);
              } else {
                this.emitShapeExpr(field.shape);
              }
            } else if (startsWithOptionalShape(field.shape)) {
              // Required field whose value may be `nothing`: group leading
              // `optional` so NorthTalk does not treat the map key itself as optional.
              this.emitGroupedLeadingOptionalShape(field.shape);
            } else {
              this.emitShapeExpr(field.shape);
            }
          }
          if (shape.open) {
            if (shape.fields.length > 0) {
              this.writer.write(', ');
            }
            this.writer.write('...');
          }
          this.writer.write('}');
        });
        return;
      case 'ShapeLiteral':
        this.writer.withSpan(shape.span, () => {
          if (shape.negative) {
            this.writer.write('-', shape.span);
          }
          this.emitLiteralExpr(shape.literal);
        });
        return;
      case 'ShapeName':
        this.writer.write(shape.name, shape.span);
        return;
      case 'ShapeParen':
        this.writer.withSpan(shape.span, () => {
          this.writer.write('(');
          this.emitShapeExpr(shape.inner);
          this.writer.write(')');
        });
    }
  }

  private emitGroupedLeadingOptionalShape(shape: CompactShapeExpr): void {
    if (shape.kind === 'ShapeUnion') {
      this.writer.withSpan(shape.span, () => {
        for (let i = 0; i < shape.members.length; i++) {
          if (i > 0) {
            this.writer.write(' or ');
          }
          const member = shape.members[i]!;
          if (i === 0 && startsWithOptionalShape(member)) {
            this.emitGroupedLeadingOptionalShape(member);
          } else {
            this.emitShapeExpr(member);
          }
        }
      });
      return;
    }
    this.writer.withSpan(shape.span, () => {
      this.writer.write('(');
      this.emitShapeExpr(shape);
      this.writer.write(')');
    });
  }

  private emitLiteralExpr(
    lit:
      | Extract<CompactExpr, { kind: 'BoolExpr' }>
      | Extract<CompactExpr, { kind: 'NothingExpr' }>
      | Extract<CompactExpr, { kind: 'NumberExpr' }>
      | Extract<CompactExpr, { kind: 'StringExpr' }>,
  ): void {
    switch (lit.kind) {
      case 'NumberExpr':
        this.writer.write(lit.raw, lit.span);
        if (lit.unit) {
          this.writer.write(` ${lit.unit.raw}`, lit.unit.span);
        }
        return;
      case 'BoolExpr':
        this.writer.write(lit.value ? 'true' : 'false', lit.span);
        return;
      case 'NothingExpr':
        this.writer.write('nothing', lit.span);
        return;
      case 'StringExpr':
        this.writer.write(encodeTalkString(lit.value), lit.span);
    }
  }

  private emitPattern(pattern: CompactPattern, scope: BodyScope): void {
    switch (pattern.kind) {
      case 'WildcardPattern':
        this.writer.write('_', pattern.span);
        return;
      case 'IdentPattern': {
        const emitted = scope.allocator.resolveLocal(pattern.name, true);
        this.writer.write(emitted, pattern.span);
        return;
      }
      case 'PinPattern': {
        const resolved = this.resolveName(pattern.name, scope);
        this.writer.write(`^${resolved}`, pattern.span);
        return;
      }
      case 'LiteralPattern':
        this.writer.withSpan(pattern.span, () => {
          if (pattern.negative) {
            this.writer.write('-', pattern.span);
          }
          this.emitLiteralExpr(pattern.literal);
        });
        return;
      case 'ListPattern':
        this.writer.withSpan(pattern.span, () => {
          this.writer.write('[');
          for (let i = 0; i < pattern.items.length; i++) {
            if (i > 0) {
              this.writer.write(', ');
            }
            const item = pattern.items[i]!;
            if (item.kind === 'RestItem') {
              this.writer.write('...', item.span);
              if (item.binding) {
                const emitted = scope.allocator.resolveLocal(
                  item.binding,
                  true,
                );
                this.writer.write(emitted, item.bindingSpan ?? item.span);
              }
            } else {
              this.emitPattern(item.pattern, scope);
            }
          }
          this.writer.write(']');
        });
        return;
      case 'MapPattern':
        this.writer.withSpan(pattern.span, () => {
          this.writer.write('{');
          for (let i = 0; i < pattern.entries.length; i++) {
            if (i > 0) {
              this.writer.write(', ');
            }
            const entry = pattern.entries[i]!;
            const keyText = isPlainKey(entry.key)
              ? entry.key
              : encodeTalkString(entry.key);
            if (entry.shorthand && entry.pattern.kind === 'IdentPattern') {
              const emitted = scope.allocator.resolveLocal(
                entry.pattern.name,
                true,
              );
              if (emitted === entry.key && isPlainKey(entry.key)) {
                this.writer.write(emitted, entry.span);
              } else {
                this.writer.write(keyText, entry.keySpan);
                this.writer.write(': ');
                this.writer.write(emitted, entry.pattern.span);
              }
            } else {
              this.writer.write(keyText, entry.keySpan);
              this.writer.write(': ');
              this.emitPattern(entry.pattern, scope);
            }
          }
          this.writer.write('}');
        });
        return;
      case 'AliasPattern':
        this.writer.withSpan(pattern.span, () => {
          this.emitPattern(pattern.pattern, scope);
          this.writer.write(' as ');
          const emitted = scope.allocator.resolveLocal(pattern.alias, true);
          this.writer.write(emitted, pattern.aliasSpan);
        });
        return;
      case 'PathPattern':
        this.writer.withSpan(pattern.span, () => {
          this.emitPathExpr(pattern.path, scope, '', new Map());
          if (pattern.pattern) {
            this.writer.write(' is ');
            this.emitPattern(pattern.pattern, scope);
          }
        });
        return;
      case 'TextPatternPattern':
        this.emitTextPatternExpr(pattern.pattern, scope, '', new Map());
        return;
      case 'BinaryPattern':
        this.writer.withSpan(pattern.span, () => {
          this.writer.write('<<', pattern.span);
          for (let i = 0; i < pattern.fields.length; i++) {
            if (i > 0) {
              this.writer.write(', ');
            }
            const field = pattern.fields[i]!;
            switch (field.kind) {
              case 'BinRestField':
                this.writer.write('...', field.span);
                if (field.binding) {
                  this.writer.write(
                    scope.allocator.resolveLocal(field.binding, true),
                    field.bindingSpan ?? field.span,
                  );
                }
                if (field.asText) {
                  this.writer.write(' as text', field.span);
                }
                break;
              case 'BinNumberField':
                this.writer.write(field.raw, field.span);
                break;
              case 'BinStringField':
                this.writer.write(
                  encodeTalkString(field.literal.value),
                  field.span,
                );
                break;
              case 'BinTypedField': {
                const nameText =
                  field.name === '_'
                    ? '_'
                    : scope.allocator.resolveLocal(field.name, true);
                this.writer.write(nameText, field.nameSpan);
                this.writer.write(': ');
                if (
                  field.fieldType.kind === 'BinSizeType' &&
                  field.fieldType.size.kind === 'BinSizeParen' &&
                  !this.exprCanInlineInGuard(field.fieldType.size.expr, scope)
                ) {
                  this.fail(
                    'unsupported syntax',
                    'binary pattern size expressions cannot contain slices, ask expressions, or dynamic subscripts requiring temporary statements',
                    field.fieldType.size.span,
                  );
                }
                this.emitBinaryFieldType(field.fieldType, scope, '', new Map());
                break;
              }
            }
          }
          this.writer.write('>>', pattern.span);
        });
    }
  }

  private emitBinarySize(
    size: BinarySizeExpr,
    scope: BodyScope,
    indent: string,
    overrides: ReadonlyMap<CompactExpr, string>,
    inBuild = false,
  ): void {
    switch (size.kind) {
      case 'BinSizeNumber':
        this.writer.write(size.raw, size.span);
        return;
      case 'BinSizePin':
        this.writer.write(`^${this.resolveName(size.name, scope)}`, size.span);
        return;
      case 'BinSizeName': {
        const resolved = this.resolveName(size.name, scope);
        if (inBuild) {
          this.writer.write(`(${resolved})`, size.span);
        } else {
          this.writer.write(resolved, size.span);
        }
        return;
      }
      case 'BinSizeParen':
        this.writer.withSpan(size.span, () => {
          this.writer.write('(');
          this.withInCallArg(false, () => {
            this.emitExpr(size.expr, scope, indent, overrides);
          });
          this.writer.write(')');
        });
    }
  }

  private emitBinaryFieldType(
    fieldType: BinaryFieldType,
    scope: BodyScope,
    indent: string,
    overrides: ReadonlyMap<CompactExpr, string>,
    inBuild = false,
  ): void {
    if (fieldType.kind === 'BinIntType') {
      this.writer.write(fieldType.intType, fieldType.span);
      if (fieldType.byteOrder) {
        this.writer.write(` ${fieldType.byteOrder}`, fieldType.span);
      }
      return;
    }
    this.emitBinarySize(fieldType.size, scope, indent, overrides, inBuild);
    this.writer.write(` ${fieldType.unit}`, fieldType.span);
    if (fieldType.asText) {
      this.writer.write(' as text', fieldType.span);
    }
  }

  private emitDeclaration(decl: CompactDecl): void {
    this.emitDocs(decl.docs);
    if (decl.kind === 'UseDecl') {
      this.writer.withSpan(decl.span, () => {
        this.writer.write('use ', decl.span);
        for (let i = 0; i < decl.items.length; i++) {
          if (i > 0) {
            this.writer.write(', ');
          }
          const item = decl.items[i]!;
          this.writer.write(item.name, item.nameSpan);
          if (item.alias) {
            this.writer.write(' as ');
            this.writer.write(item.alias, item.aliasSpan ?? item.span);
          }
        }
        this.writer.write(' from ');
        this.writer.write(decl.from, decl.fromSpan);
      });
      this.writer.write('\n');
      return;
    }

    if (decl.kind === 'ShapeDecl') {
      this.writer.withSpan(decl.span, () => {
        if (decl.private) {
          this.writer.write('private ', decl.span);
        }
        this.writer.write('shape ', decl.span);
        this.writer.write(decl.name, decl.nameSpan);
        this.writer.write(' is ');
        this.emitShapeExpr(decl.shape);
      });
      this.writer.write('\n');
      return;
    }

    if (decl.kind === 'StateDecl' || decl.kind === 'ConstDecl') {
      const prefix =
        decl.kind === 'StateDecl'
          ? 'script variable '
          : decl.private
            ? 'private constant '
            : 'constant ';
      const scope = this.emptyScope();
      if (decl.init && this.exprNeedsPrep(decl.init, scope)) {
        this.fail(
          'unsupported syntax',
          'slicing or dynamic bracket indexing is not supported in top-level initialisers',
          decl.init.span,
        );
      }
      this.writer.withSpan(decl.span, () => {
        this.writer.write(prefix, decl.span);
        this.writer.write(decl.name, decl.nameSpan);
        if (decl.init) {
          this.writer.write(' = ');
          this.emitExpr(decl.init, scope, '', new Map());
        }
      });
      this.writer.write('\n');
      return;
    }

    if (decl.kind === 'OnDecl') {
      const bindings = collectOnBodyBindings(
        decl.params,
        decl.body,
        decl.modifiers,
        decl.finallyBody,
      );
      const knownKinds = new Map<string, ReceiverKind>();
      const excluded = new Set([...this.publicNames, ...bindings.declared]);
      const allHandlerStmts = decl.finallyBody
        ? [...decl.body, ...decl.finallyBody]
        : decl.body;
      const scope: BodyScope = {
        allocator: new BodyNameAllocator(this.allNames, this.presetRenames),
        declared: bindings.declared,
        assigned: bindings.assigned,
        knownKinds,
        singleRebindLocals: singleRebindLocalsOf(allHandlerStmts, excluded),
      };
      const isLabelled =
        decl.params.length > 1 && decl.params[1]!.label !== undefined;
      const labels = decl.params
        .slice(1)
        .map(p => p.label)
        .filter((l): l is string => l !== undefined);
      const prevHandler = this.enclosingHandler;
      this.enclosingHandler = {
        fallback: decl.fallback === true,
        name: decl.name,
        labels,
      };

      try {
        this.writer.withSpan(decl.span, () => {
          if (decl.private) {
            this.writer.write('private ', decl.span);
          }
          this.writer.write('on ', decl.span);
          this.writer.write(decl.name, decl.nameSpan);
          if (decl.params.length > 0) {
            this.writer.write(' ');
            for (let i = 0; i < decl.params.length; i++) {
              const param = decl.params[i]!;
              if (i > 0) {
                if (isLabelled && param.label) {
                  this.writer.write(' ');
                  this.writer.write(param.label, param.labelSpan ?? param.span);
                  this.writer.write(' ');
                } else {
                  this.writer.write(', ');
                }
              }
              this.emitPattern(param.pattern, scope);
              if (param.shape) {
                this.emitParamShapeRef(param.shape);
              }
            }
          }
          if (decl.guard) {
            if (!this.exprCanInlineInGuard(decl.guard, scope)) {
              this.fail(
                'unsupported syntax',
                'guard expressions cannot contain slices, ask expressions, or dynamic subscripts requiring temporary statements',
                decl.guard.span,
              );
            }
            this.writer.write(' where ');
            this.emitExpr(decl.guard, scope, '', new Map());
          }
          if (decl.modifiers) {
            for (const mod of decl.modifiers) {
              if (mod.kind === 'during') {
                const dName = scope.allocator.resolveLocal(mod.name, true);
                this.writer.write(`, during ${dName}`, mod.span);
              } else {
                this.writer.write(`, ${mod.kind}`, mod.span);
              }
            }
          }
          this.writer.write('\n');
          for (const stmt of decl.body) {
            this.emitStatement(stmt, scope, '  ');
            this.recordTopLevelKnownKind(stmt, scope);
          }
          if (decl.finallyBody !== undefined) {
            this.writer.write('finally\n', decl.finallyKeywordSpan);
            for (const stmt of decl.finallyBody) {
              this.emitStatement(stmt, scope, '  ');
            }
          }
          const endSpan = decl.finallyCloseBraceSpan ?? decl.closeBraceSpan;
          this.writer.write('end ', endSpan);
          this.writer.write(decl.name, endSpan);
          this.writer.write('\n');
        });
      } finally {
        this.enclosingHandler = prevHandler;
      }
      this.recordAllocator(scope.allocator, decl.name);
      return;
    }

    const bindings = collectBodyBindings(decl.params, decl.body);
    const knownKinds = new Map<string, ReceiverKind>();
    const excluded = new Set([...this.publicNames, ...bindings.declared]);
    const scope: BodyScope = {
      allocator: new BodyNameAllocator(this.allNames, this.presetRenames),
      declared: bindings.declared,
      assigned: bindings.assigned,
      knownKinds,
      singleRebindLocals: singleRebindLocalsOf(decl.body, excluded),
    };
    const defaultScope = this.emptyScope();

    this.writer.withSpan(decl.span, () => {
      if (decl.private) {
        this.writer.write('private ', decl.span);
      }
      this.writer.write('function ', decl.span);
      this.writer.write(decl.name, decl.nameSpan);
      if (decl.params.length > 0) {
        this.writer.write(' ');
        for (let i = 0; i < decl.params.length; i++) {
          if (i > 0) {
            this.writer.write(', ');
          }
          const param = decl.params[i]!;
          const emitted = scope.allocator.resolveLocal(param.name, true);
          this.writer.write(emitted, param.span);
          if (param.shape) {
            this.emitParamShapeRef(param.shape);
          }
          if (param.default) {
            if (this.exprNeedsPrep(param.default, defaultScope)) {
              this.fail(
                'unsupported syntax',
                'slicing or dynamic bracket indexing is not supported in parameter defaults',
                param.default.span,
              );
            }
            this.writer.write(' = ');
            this.emitExpr(param.default, defaultScope, '', new Map());
          }
        }
      }
      this.writer.write('\n');
      for (const stmt of decl.body) {
        this.emitStatement(stmt, scope, '  ');
        this.recordTopLevelKnownKind(stmt, scope);
      }
      this.writer.write('end ', decl.closeBraceSpan);
      this.writer.write(decl.name, decl.closeBraceSpan);
      this.writer.write('\n');
    });
    this.recordAllocator(scope.allocator, decl.name);
  }

  private recordTopLevelKnownKind(stmt: CompactStmt, scope: BodyScope): void {
    if (
      stmt.kind === 'AssignStmt' &&
      stmt.op === '=' &&
      stmt.target.steps.length === 0 &&
      scope.singleRebindLocals.has(stmt.target.root)
    ) {
      const kind = staticReceiverKind(stmt.value, scope);
      if (kind !== 'unknown') {
        scope.knownKinds.set(stmt.target.root, kind);
      }
    }
  }

  /** Whether an expression can be emitted inline inside a `where` guard. */
  private exprCanInlineInGuard(expr: CompactExpr, scope: BodyScope): boolean {
    switch (expr.kind) {
      case 'NameExpr':
      case 'NumberExpr':
      case 'BoolExpr':
      case 'NothingExpr':
      case 'StringExpr':
      case 'LambdaExpr':
        return true;
      case 'ParenExpr':
        return this.exprCanInlineInGuard(expr.expr, scope);
      case 'UnaryExpr':
        return this.exprCanInlineInGuard(expr.operand, scope);
      case 'BinaryExpr':
        return (
          this.exprCanInlineInGuard(expr.left, scope) &&
          this.exprCanInlineInGuard(expr.right, scope)
        );
      case 'RangeExpr':
        return (
          this.exprCanInlineInGuard(expr.start, scope) &&
          this.exprCanInlineInGuard(expr.end, scope)
        );
      case 'TernaryExpr':
        return (
          this.exprCanInlineInGuard(expr.cond, scope) &&
          this.exprCanInlineInGuard(expr.thenExpr, scope) &&
          this.exprCanInlineInGuard(expr.elseExpr, scope)
        );
      case 'TemplateExpr':
        return expr.parts.every(
          part =>
            part.kind !== 'expr' || this.exprCanInlineInGuard(part.expr, scope),
        );
      case 'ListExpr':
        return expr.elements.every(el =>
          this.exprCanInlineInGuard(el.expr, scope),
        );
      case 'MapExpr':
        return expr.entries.every(entry =>
          this.exprCanInlineInGuard(
            entry.kind === 'spread' ? entry.expr : entry.value,
            scope,
          ),
        );
      case 'MemberExpr':
        return this.exprCanInlineInGuard(expr.target, scope);
      case 'CallExpr':
        return (
          this.exprCanInlineInGuard(expr.callee, scope) &&
          expr.args.every(arg => this.exprCanInlineInGuard(arg, scope))
        );
      case 'IsExpr':
        return this.exprCanInlineInGuard(expr.expr, scope);
      case 'AsExpr':
        return this.exprCanInlineInGuard(expr.expr, scope);
      case 'PathExpr':
        return expr.segments.every(
          seg =>
            (seg.kind !== 'PathHole' && seg.kind !== 'PathSplice') ||
            this.exprCanInlineInGuard(seg.expr, scope),
        );
      case 'PathAccessExpr':
        return (
          this.exprCanInlineInGuard(expr.target, scope) &&
          this.exprCanInlineInGuard(expr.path, scope)
        );
      case 'TextPatternExpr':
        return this.textPatternExprs(expr).every(e =>
          this.exprCanInlineInGuard(e, scope),
        );
      case 'MatchesExpr':
      case 'EveryMatchExpr':
        return (
          this.exprCanInlineInGuard(expr.target, scope) &&
          this.exprCanInlineInGuard(expr.pattern, scope)
        );
      case 'ReplaceExpr':
        return (
          this.exprCanInlineInGuard(expr.pattern, scope) &&
          this.exprCanInlineInGuard(expr.target, scope) &&
          this.exprCanInlineInGuard(expr.replacement, scope)
        );
      case 'ChunkExpr':
        if (expr.isSlice) {
          return false;
        }
        return (
          this.exprCanInlineInGuard(expr.target, scope) &&
          expr.index !== undefined &&
          staticIndexInfo(expr.index) !== null &&
          (!expr.delimiter || this.exprCanInlineInGuard(expr.delimiter, scope))
        );
      case 'IndexExpr': {
        const recvKind = staticReceiverKind(expr.target, scope);
        const stat = staticIndexInfo(expr.index);
        if (recvKind === 'map') {
          return (
            isTriviallyPure(expr.index) &&
            this.exprCanInlineInGuard(expr.target, scope)
          );
        }
        if (
          recvKind === 'list' ||
          recvKind === 'text' ||
          recvKind === 'range'
        ) {
          return stat !== null && this.exprCanInlineInGuard(expr.target, scope);
        }
        const pureTarget =
          isTriviallyPure(expr.target) || isPureMemberChain(expr.target);
        const pureIndex =
          isTriviallyPure(expr.index) ||
          stat !== null ||
          isPureMemberChain(expr.index);
        return pureTarget && pureIndex;
      }
      case 'AskExpr':
      case 'ComprehensionExpr':
      case 'SliceExpr':
        return false;
      case 'CanBeExpr':
        return this.exprCanInlineInGuard(expr.expr, scope);
      case 'TargetExpr':
      case 'PinExpr':
        return true;
      case 'BinaryBuildExpr':
        return expr.fields.every(
          field =>
            this.exprCanInlineInGuard(field.value, scope) &&
            (field.fieldType?.kind !== 'BinSizeType' ||
              field.fieldType.size.kind !== 'BinSizeParen' ||
              this.exprCanInlineInGuard(field.fieldType.size.expr, scope)),
        );
    }
  }

  private textPatternExprs(pat: TextPatternExpr): CompactExpr[] {
    const out: CompactExpr[] = [];
    walkTextPattern(pat, atom => {
      if (atom.kind === 'PatSplice') {
        out.push(atom.expr);
      }
    });
    return out;
  }

  private hoistTextPatternSplices(
    pat: TextPatternExpr,
    scope: BodyScope,
    indent: string,
    overrides: Map<CompactExpr, string>,
  ): void {
    for (const sp of this.textPatternExprs(pat)) {
      this.prepareExpr(sp, scope, indent, overrides);
      if (!isTriviallyPure(sp) && !overrides.has(sp)) {
        this.hoistIntoTemp(sp, 'pat', sp.span, scope, indent, overrides);
      }
    }
  }

  /** Whether an IndexExpr itself requires statement-level hoisting. */
  private indexSelfNeedsHoist(node: IndexExpr, scope: BodyScope): boolean {
    const recvKind = staticReceiverKind(node.target, scope);
    const stat = staticIndexInfo(node.index);
    if (recvKind === 'map') {
      return !isTriviallyPure(node.index);
    }
    if (recvKind === 'list' || recvKind === 'text' || recvKind === 'range') {
      return stat === null;
    }
    const pureTarget =
      isTriviallyPure(node.target) || node.target.kind === 'NameExpr';
    const pureIndex = isTriviallyPure(node.index) || stat !== null;
    return !(pureTarget && pureIndex);
  }

  /** Whether evaluating `expr` requires emitting preparatory statements before it. */
  private exprNeedsPrep(expr: CompactExpr, scope: BodyScope): boolean {
    switch (expr.kind) {
      case 'NameExpr':
      case 'NumberExpr':
      case 'BoolExpr':
      case 'NothingExpr':
      case 'StringExpr':
      case 'LambdaExpr':
        return false;
      case 'ParenExpr':
        return this.exprNeedsPrep(expr.expr, scope);
      case 'UnaryExpr':
        return this.exprNeedsPrep(expr.operand, scope);
      case 'BinaryExpr':
        return (
          this.exprNeedsPrep(expr.left, scope) ||
          this.exprNeedsPrep(expr.right, scope)
        );
      case 'RangeExpr':
        return (
          this.exprNeedsPrep(expr.start, scope) ||
          this.exprNeedsPrep(expr.end, scope)
        );
      case 'TernaryExpr':
        return (
          this.exprNeedsPrep(expr.cond, scope) ||
          this.exprNeedsPrep(expr.thenExpr, scope) ||
          this.exprNeedsPrep(expr.elseExpr, scope)
        );
      case 'TemplateExpr':
        return expr.parts.some(
          part => part.kind === 'expr' && this.exprNeedsPrep(part.expr, scope),
        );
      case 'ListExpr':
        return expr.elements.some(el => this.exprNeedsPrep(el.expr, scope));
      case 'MapExpr':
        return expr.entries.some(entry =>
          this.exprNeedsPrep(
            entry.kind === 'spread' ? entry.expr : entry.value,
            scope,
          ),
        );
      case 'MemberExpr':
        return this.exprNeedsPrep(expr.target, scope);
      case 'CallExpr':
        return (
          this.exprNeedsPrep(expr.callee, scope) ||
          expr.args.some(arg => this.exprNeedsPrep(arg, scope))
        );
      case 'AskExpr':
        return true;
      case 'IsExpr':
      case 'AsExpr':
        return this.exprNeedsPrep(expr.expr, scope);
      case 'PathExpr':
        return expr.segments.some(
          seg =>
            (seg.kind === 'PathHole' || seg.kind === 'PathSplice') &&
            this.exprNeedsPrep(seg.expr, scope),
        );
      case 'PathAccessExpr':
        return (
          this.exprNeedsPrep(expr.target, scope) ||
          this.exprNeedsPrep(expr.path, scope)
        );
      case 'TextPatternExpr':
        return this.textPatternExprs(expr).some(e =>
          this.exprNeedsPrep(e, scope),
        );
      case 'MatchesExpr':
      case 'EveryMatchExpr':
        return (
          this.exprNeedsPrep(expr.target, scope) ||
          this.exprNeedsPrep(expr.pattern, scope)
        );
      case 'ReplaceExpr':
        return (
          this.exprNeedsPrep(expr.pattern, scope) ||
          this.exprNeedsPrep(expr.target, scope)
        );
      case 'ChunkExpr':
        if (expr.isSlice) {
          return true;
        }
        return (
          this.exprNeedsPrep(expr.target, scope) ||
          (expr.index !== undefined && staticIndexInfo(expr.index) === null) ||
          (expr.delimiter !== undefined &&
            this.exprNeedsPrep(expr.delimiter, scope))
        );
      case 'IndexExpr':
        return (
          this.indexSelfNeedsHoist(expr, scope) ||
          this.exprNeedsPrep(expr.target, scope) ||
          this.exprNeedsPrep(expr.index, scope)
        );
      case 'ComprehensionExpr':
      case 'SliceExpr':
        return true;
      case 'CanBeExpr':
        return this.exprNeedsPrep(expr.expr, scope);
      case 'TargetExpr':
      case 'PinExpr':
        return false;
      case 'BinaryBuildExpr':
        return expr.fields.some(
          field =>
            this.exprNeedsPrep(field.value, scope) ||
            (field.fieldType?.kind === 'BinSizeType' &&
              field.fieldType.size.kind === 'BinSizeParen' &&
              this.exprNeedsPrep(field.fieldType.size.expr, scope)),
        );
    }
  }

  /** Emits `put <expr> into <tempName>` and records `overrides.set(expr, tempName)`. */
  private hoistIntoTemp(
    expr: CompactExpr,
    hint: string,
    anchorSpan: Span,
    scope: BodyScope,
    indent: string,
    overrides: Map<CompactExpr, string>,
  ): string {
    const existing = overrides.get(expr);
    if (existing !== undefined) {
      return existing;
    }
    const tempName = scope.allocator.freshTemp(hint);
    this.writer.write(indent);
    this.writer.withSpan(
      expr.span,
      () => {
        this.writer.write('put ', anchorSpan, true);
        this.emitExpr(expr, scope, indent, overrides, expr);
        this.writer.write(` into ${tempName}`, anchorSpan, true);
      },
      true,
    );
    this.writer.write('\n');
    overrides.set(expr, tempName);
    return tempName;
  }

  /**
   * Lowers an expression into preparatory `.talk` statements at `indent`,
   * preserving strict left-to-right evaluation, single evaluation, short-circuiting,
   * and ternary laziness. Any expression replaced by a temp is recorded in `overrides`.
   */
  private prepareExpr(
    expr: CompactExpr,
    scope: BodyScope,
    indent: string,
    overrides: Map<CompactExpr, string>,
  ): void {
    if (!this.exprNeedsPrep(expr, scope)) {
      return;
    }
    switch (expr.kind) {
      case 'NameExpr':
      case 'NumberExpr':
      case 'BoolExpr':
      case 'NothingExpr':
      case 'StringExpr':
      case 'LambdaExpr':
        return;
      case 'ParenExpr':
        this.prepareExpr(expr.expr, scope, indent, overrides);
        return;
      case 'UnaryExpr':
        this.prepareExpr(expr.operand, scope, indent, overrides);
        return;
      case 'IsExpr':
      case 'AsExpr':
      case 'CanBeExpr':
        this.prepareExpr(expr.expr, scope, indent, overrides);
        return;
      case 'TargetExpr':
      case 'PinExpr':
        return;
      case 'BinaryBuildExpr': {
        const isBitField = (field: BinaryBuildField): boolean =>
          field.fieldType?.kind === 'BinSizeType' &&
          (field.fieldType.unit === 'bit' || field.fieldType.unit === 'bits');
        const fieldExprs = (field: BinaryBuildField): CompactExpr[] => {
          const list: CompactExpr[] = [field.value];
          if (
            field.fieldType?.kind === 'BinSizeType' &&
            field.fieldType.size.kind === 'BinSizeParen'
          ) {
            list.push(field.fieldType.size.expr);
          }
          return list;
        };
        // Partition fields into byte-aligned groups so contiguous bit fields stay
        // together while preceding byte-aligned fields validate before later prep runs.
        const groups: {
          readonly end: number;
          readonly needsPrep: boolean;
          readonly start: number;
        }[] = [];
        let idx = 0;
        while (idx < expr.fields.length) {
          const start = idx;
          if (isBitField(expr.fields[idx]!)) {
            while (
              idx + 1 < expr.fields.length &&
              isBitField(expr.fields[idx + 1]!)
            ) {
              idx++;
            }
          }
          const end = idx;
          let needsPrep = false;
          for (let k = start; k <= end; k++) {
            if (
              fieldExprs(expr.fields[k]!).some(p =>
                this.exprNeedsPrep(p, scope),
              )
            ) {
              needsPrep = true;
              break;
            }
          }
          groups.push({ start, end, needsPrep });
          idx++;
        }
        let lastNeedGroup = -1;
        for (let g = 0; g < groups.length; g++) {
          if (groups[g]!.needsPrep) {
            lastNeedGroup = g;
          }
        }
        if (lastNeedGroup === -1) {
          return;
        }
        const emitBinRange = (
          prefix: string | undefined,
          fromField: number,
          toField: number,
        ): string => {
          const dest = scope.allocator.freshTemp('bin');
          this.writer.write(indent);
          this.writer.withSpan(
            expr.span,
            () => {
              this.writer.write('put <<', expr.span, true);
              this.withInCallArg(false, () => {
                if (prefix !== undefined) {
                  this.writer.write(prefix, expr.span, true);
                }
                for (let k = fromField; k <= toField; k++) {
                  if (prefix !== undefined || k > fromField) {
                    this.writer.write(', ');
                  }
                  this.emitBinaryBuildField(
                    expr.fields[k]!,
                    scope,
                    indent,
                    overrides,
                  );
                }
              });
              this.writer.write(`>> into ${dest}`, expr.span, true);
            },
            true,
          );
          this.writer.write('\n');
          return dest;
        };

        let prefixTemp: string | undefined;
        let pendingStart = 0;
        for (let g = 0; g <= lastNeedGroup; g++) {
          const grp = groups[g]!;
          if (!grp.needsPrep) {
            continue;
          }
          if (grp.start > pendingStart) {
            prefixTemp = emitBinRange(prefixTemp, pendingStart, grp.start - 1);
            pendingStart = grp.start;
          }
          const parts: CompactExpr[] = [];
          for (let k = grp.start; k <= grp.end; k++) {
            parts.push(...fieldExprs(expr.fields[k]!));
          }
          let lastPartNeed = -1;
          for (let i = 0; i < parts.length; i++) {
            if (this.exprNeedsPrep(parts[i]!, scope)) {
              lastPartNeed = i;
            }
          }
          for (let i = 0; i < parts.length; i++) {
            const p = parts[i]!;
            this.prepareExpr(p, scope, indent, overrides);
            if (i < lastPartNeed && !isTriviallyPure(p)) {
              this.hoistIntoTemp(p, 'bin', p.span, scope, indent, overrides);
            }
          }
          if (g < lastNeedGroup) {
            prefixTemp = emitBinRange(prefixTemp, grp.start, grp.end);
            pendingStart = grp.end + 1;
          }
        }
        if (prefixTemp !== undefined) {
          const finalTemp = emitBinRange(
            prefixTemp,
            pendingStart,
            expr.fields.length - 1,
          );
          overrides.set(expr, finalTemp);
        }
        return;
      }
      case 'PathExpr': {
        let lastNeed = -1;
        for (let i = 0; i < expr.segments.length; i++) {
          const seg = expr.segments[i]!;
          if (
            (seg.kind === 'PathHole' || seg.kind === 'PathSplice') &&
            this.exprNeedsPrep(seg.expr, scope)
          ) {
            lastNeed = i;
          }
        }
        const emitPathRange = (
          prefix: string | undefined,
          fromIdx: number,
          toIdx: number,
        ): string => {
          const dest = scope.allocator.freshTemp('path');
          this.writer.write(indent);
          this.writer.withSpan(
            expr.span,
            () => {
              this.writer.write('put ', expr.span, true);
              if (prefix !== undefined) {
                this.writer.write(`/\${...${prefix}}`, expr.span, true);
              }
              for (let k = fromIdx; k <= toIdx; k++) {
                const s = expr.segments[k]!;
                this.writer.write('/', s.span);
                if (s.kind === 'PathIndex') {
                  this.writer.write(s.raw, s.span);
                } else if (s.kind === 'PathKey') {
                  this.writer.write(
                    encodeTalkPathKey(s.value, s.quoted),
                    s.span,
                  );
                } else if (s.kind === 'PathHole') {
                  this.writer.write('${', s.span);
                  this.emitExpr(s.expr, scope, indent, overrides);
                  this.writer.write('}', s.span);
                } else {
                  this.writer.write('${...', s.span);
                  this.emitExpr(s.expr, scope, indent, overrides);
                  this.writer.write('}', s.span);
                }
              }
              this.writer.write(` into ${dest}`, expr.span, true);
            },
            true,
          );
          this.writer.write('\n');
          return dest;
        };

        let prefixTemp: string | undefined;
        let pendingStart = 0;
        for (let i = 0; i <= lastNeed; i++) {
          const seg = expr.segments[i]!;
          if (
            (seg.kind !== 'PathHole' && seg.kind !== 'PathSplice') ||
            !this.exprNeedsPrep(seg.expr, scope)
          ) {
            continue;
          }
          // Validate all preceding segments before running a later hole's prep statements
          // so the first invalid segment stops the Path (Spec §4).
          if (i > pendingStart) {
            prefixTemp = emitPathRange(prefixTemp, pendingStart, i - 1);
            pendingStart = i;
          }
          this.prepareExpr(seg.expr, scope, indent, overrides);
          if (i < lastNeed) {
            prefixTemp = emitPathRange(prefixTemp, i, i);
            pendingStart = i + 1;
          }
        }
        if (prefixTemp !== undefined) {
          const finalTemp = emitPathRange(
            prefixTemp,
            pendingStart,
            expr.segments.length - 1,
          );
          overrides.set(expr, finalTemp);
        }
        return;
      }
      case 'PathAccessExpr': {
        this.prepareExpr(expr.target, scope, indent, overrides);
        if (
          this.exprNeedsPrep(expr.path, scope) &&
          !isTriviallyPure(expr.target)
        ) {
          this.hoistIntoTemp(
            expr.target,
            'recv',
            expr.target.span,
            scope,
            indent,
            overrides,
          );
        }
        this.prepareExpr(expr.path, scope, indent, overrides);
        return;
      }
      case 'TextPatternExpr': {
        const splices = this.textPatternExprs(expr);
        let lastNeed = -1;
        for (let i = 0; i < splices.length; i++) {
          if (this.exprNeedsPrep(splices[i]!, scope)) {
            lastNeed = i;
          }
        }
        for (let i = 0; i < splices.length; i++) {
          const sp = splices[i]!;
          this.prepareExpr(sp, scope, indent, overrides);
          if (i < lastNeed && !isTriviallyPure(sp)) {
            this.hoistIntoTemp(sp, 'pat', sp.span, scope, indent, overrides);
          }
        }
        return;
      }
      case 'MatchesExpr': {
        this.prepareExpr(expr.target, scope, indent, overrides);
        if (
          this.exprNeedsPrep(expr.pattern, scope) &&
          !isTriviallyPure(expr.target)
        ) {
          this.hoistIntoTemp(
            expr.target,
            'lhs',
            expr.target.span,
            scope,
            indent,
            overrides,
          );
        }
        this.prepareExpr(expr.pattern, scope, indent, overrides);
        return;
      }
      case 'EveryMatchExpr': {
        this.prepareExpr(expr.pattern, scope, indent, overrides);
        if (
          this.exprNeedsPrep(expr.target, scope) &&
          !isTriviallyPure(expr.pattern)
        ) {
          this.hoistIntoTemp(
            expr.pattern,
            'pat',
            expr.pattern.span,
            scope,
            indent,
            overrides,
          );
        }
        this.prepareExpr(expr.target, scope, indent, overrides);
        return;
      }
      case 'ReplaceExpr': {
        if (this.exprNeedsPrep(expr.target, scope)) {
          if (expr.pattern.kind === 'TextPatternExpr') {
            // Keep the literal TextPattern in place so replacement Captures stay bound,
            // while evaluating pattern splices in source order before the subject.
            this.hoistTextPatternSplices(
              expr.pattern,
              scope,
              indent,
              overrides,
            );
          } else {
            this.prepareExpr(expr.pattern, scope, indent, overrides);
            if (
              !isTriviallyPure(expr.pattern) &&
              !overrides.has(expr.pattern)
            ) {
              this.hoistIntoTemp(
                expr.pattern,
                'pat',
                expr.pattern.span,
                scope,
                indent,
                overrides,
              );
            }
          }
        } else {
          this.prepareExpr(expr.pattern, scope, indent, overrides);
        }
        this.prepareExpr(expr.target, scope, indent, overrides);
        return;
      }
      case 'ComprehensionExpr': {
        this.prepareComprehension(expr, scope, indent, overrides);
        return;
      }
      case 'ChunkExpr': {
        if (expr.isSlice) {
          this.prepareChunkSlice(expr, scope, indent, overrides);
        } else {
          this.prepareChunkIndex(expr, scope, indent, overrides);
        }
        return;
      }
      case 'AskExpr': {
        this.prepareCallArgs(expr.args, scope, indent, overrides);
        const askWord = this.resolveAskWord(
          expr.grant,
          expr.operation,
          expr.operationSpan,
        );
        // Evaluate non-literal arguments in the enclosing scope and run the
        // immediate `ask` inside an immediately-invoked lambda so the caller's
        // `it` stays untouched while literal arguments remain visible to the
        // Core's static load-time Shape checks (Spec §9).
        const paramNames: (string | null)[] = expr.args.map(arg =>
          !overrides.has(arg.expr) && isStaticAskLiteral(arg.expr)
            ? null
            : scope.allocator.freshTemp('arg', false),
        );
        const activeParams = paramNames.filter((p): p is string => p !== null);
        const resTemp = scope.allocator.freshTemp('ask');
        const innerIndent = `${indent}  `;
        const paramHeader =
          activeParams.length > 0 ? ` ${activeParams.join(', ')}` : '';
        const isLabelled =
          expr.args.length > 1 && expr.args[1]!.label !== undefined;
        this.writer.write(indent);
        this.writer.withSpan(
          expr.span,
          () => {
            this.writer.write(
              `put (given${paramHeader}\n`,
              expr.keywordSpan,
              true,
            );
            this.writer.write(innerIndent);
            this.writer.write('ask ', expr.keywordSpan);
            this.writer.write(expr.grant, expr.grantSpan);
            this.writer.write(` ${askWord} `, expr.operationSpan);
            this.writer.write(expr.operation, expr.operationSpan);
            if (expr.args.length > 0) {
              this.writer.write(' ');
              for (let i = 0; i < expr.args.length; i++) {
                const arg = expr.args[i]!;
                if (i > 0) {
                  if (isLabelled && arg.label) {
                    this.writer.write(' ');
                    this.writer.write(arg.label, arg.labelSpan ?? arg.span);
                    this.writer.write(' ');
                  } else {
                    this.writer.write(', ');
                  }
                }
                const pName = paramNames[i];
                if (pName !== null && pName !== undefined) {
                  this.writer.write(pName, arg.span);
                } else {
                  const wrapNum =
                    isLabelled &&
                    i + 1 < expr.args.length &&
                    endsWithBareNumber(arg.expr, overrides);
                  if (wrapNum) {
                    this.writer.write('(');
                  }
                  this.emitExpr(arg.expr, scope, innerIndent, overrides);
                  if (wrapNum) {
                    this.writer.write(')');
                  }
                }
              }
            }
            this.writer.write('\n');
            this.writer.write(`${innerIndent}return it\n`, expr.span, true);
            this.writer.write(`${indent}end given)(`, expr.span, true);
            let emittedCallArg = 0;
            for (let i = 0; i < expr.args.length; i++) {
              if (paramNames[i] === null) {
                continue;
              }
              if (emittedCallArg > 0) {
                this.writer.write(', ');
              }
              this.emitExpr(expr.args[i]!.expr, scope, indent, overrides);
              emittedCallArg++;
            }
            this.writer.write(`) into ${resTemp}\n`, expr.span, true);
          },
          true,
        );
        overrides.set(expr, resTemp);
        return;
      }
      case 'BinaryExpr': {
        if (isShortCircuitOp(expr.op)) {
          if (!this.exprNeedsPrep(expr.right, scope)) {
            this.prepareExpr(expr.left, scope, indent, overrides);
            return;
          }
          // Lower lazy short-circuit into an `if` statement so RHS prep runs only when taken.
          this.prepareExpr(expr.left, scope, indent, overrides);
          const tempName = scope.allocator.freshTemp('sc');
          this.writer.write(indent);
          this.writer.withSpan(
            expr.left.span,
            () => {
              this.writer.write('put ', expr.opSpan, true);
              this.emitExpr(expr.left, scope, indent, overrides);
              this.writer.write(` into ${tempName}`, expr.opSpan, true);
            },
            true,
          );
          this.writer.write('\n');

          const branchIndent = `${indent}  `;
          if (expr.op === '??') {
            this.writer.write(
              `${indent}if ${tempName} is nothing then\n`,
              expr.opSpan,
              true,
            );
            this.prepareExpr(expr.right, scope, branchIndent, overrides);
            this.writer.write(branchIndent);
            this.writer.withSpan(
              expr.right.span,
              () => {
                this.writer.write('put ', expr.opSpan, true);
                this.emitExpr(expr.right, scope, branchIndent, overrides);
                this.writer.write(` into ${tempName}`, expr.opSpan, true);
              },
              true,
            );
            this.writer.write('\n');
          } else if (expr.op === '&&') {
            this.writer.write(
              `${indent}if ${tempName} then\n`,
              expr.opSpan,
              true,
            );
            this.prepareExpr(expr.right, scope, branchIndent, overrides);
            this.writer.write(branchIndent);
            this.writer.withSpan(
              expr.right.span,
              () => {
                this.writer.write('put (', expr.opSpan, true);
                this.emitExpr(expr.right, scope, branchIndent, overrides);
                this.writer.write(
                  `) and true into ${tempName}`,
                  expr.opSpan,
                  true,
                );
              },
              true,
            );
            this.writer.write('\n');
          } else {
            this.writer.write(
              `${indent}if not ${tempName} then\n`,
              expr.opSpan,
              true,
            );
            this.prepareExpr(expr.right, scope, branchIndent, overrides);
            this.writer.write(branchIndent);
            this.writer.withSpan(
              expr.right.span,
              () => {
                this.writer.write('put (', expr.opSpan, true);
                this.emitExpr(expr.right, scope, branchIndent, overrides);
                this.writer.write(
                  `) or false into ${tempName}`,
                  expr.opSpan,
                  true,
                );
              },
              true,
            );
            this.writer.write('\n');
          }
          this.writer.write(`${indent}end if\n`, expr.opSpan, true);
          overrides.set(expr, tempName);
          return;
        }

        const rightNeeds = this.exprNeedsPrep(expr.right, scope);
        this.prepareExpr(expr.left, scope, indent, overrides);
        if (rightNeeds && !isTriviallyPure(expr.left)) {
          this.hoistIntoTemp(
            expr.left,
            'val',
            expr.left.span,
            scope,
            indent,
            overrides,
          );
        }
        this.prepareExpr(expr.right, scope, indent, overrides);
        return;
      }
      case 'RangeExpr': {
        const rightNeeds = this.exprNeedsPrep(expr.end, scope);
        this.prepareExpr(expr.start, scope, indent, overrides);
        if (rightNeeds && !isTriviallyPure(expr.start)) {
          this.hoistIntoTemp(
            expr.start,
            'val',
            expr.start.span,
            scope,
            indent,
            overrides,
          );
        }
        this.prepareExpr(expr.end, scope, indent, overrides);
        return;
      }
      case 'TernaryExpr': {
        const branchNeeds =
          this.exprNeedsPrep(expr.thenExpr, scope) ||
          this.exprNeedsPrep(expr.elseExpr, scope);
        this.prepareExpr(expr.cond, scope, indent, overrides);
        if (!branchNeeds) {
          return;
        }
        const tempName = scope.allocator.freshTemp('tern');
        const branchIndent = `${indent}  `;
        this.writer.write(indent);
        this.writer.withSpan(
          expr.cond.span,
          () => {
            this.writer.write('if ', expr.questionSpan, true);
            this.emitExpr(expr.cond, scope, indent, overrides);
            this.writer.write(' then', expr.questionSpan, true);
          },
          true,
        );
        this.writer.write('\n');
        this.prepareExpr(expr.thenExpr, scope, branchIndent, overrides);
        this.writer.write(branchIndent);
        this.writer.withSpan(
          expr.thenExpr.span,
          () => {
            this.writer.write('put ', expr.questionSpan, true);
            this.emitExpr(expr.thenExpr, scope, branchIndent, overrides);
            this.writer.write(` into ${tempName}`, expr.questionSpan, true);
          },
          true,
        );
        this.writer.write('\n');
        this.writer.write(`${indent}else\n`, expr.colonSpan, true);
        this.prepareExpr(expr.elseExpr, scope, branchIndent, overrides);
        this.writer.write(branchIndent);
        this.writer.withSpan(
          expr.elseExpr.span,
          () => {
            this.writer.write('put ', expr.colonSpan, true);
            this.emitExpr(expr.elseExpr, scope, branchIndent, overrides);
            this.writer.write(` into ${tempName}`, expr.colonSpan, true);
          },
          true,
        );
        this.writer.write('\n');
        this.writer.write(`${indent}end if\n`, expr.span, true);
        overrides.set(expr, tempName);
        return;
      }
      case 'TemplateExpr': {
        let lastNeed = -1;
        for (let i = 0; i < expr.parts.length; i++) {
          const part = expr.parts[i]!;
          if (part.kind === 'expr' && this.exprNeedsPrep(part.expr, scope)) {
            lastNeed = i;
          }
        }
        for (let i = 0; i < expr.parts.length; i++) {
          const part = expr.parts[i]!;
          if (part.kind !== 'expr') {
            continue;
          }
          this.prepareExpr(part.expr, scope, indent, overrides);
          if (i < lastNeed && !isTriviallyPure(part.expr)) {
            this.hoistIntoTemp(
              part.expr,
              'val',
              part.expr.span,
              scope,
              indent,
              overrides,
            );
          }
        }
        return;
      }
      case 'ListExpr': {
        let lastNeed = -1;
        for (let i = 0; i < expr.elements.length; i++) {
          if (this.exprNeedsPrep(expr.elements[i]!.expr, scope)) {
            lastNeed = i;
          }
        }
        for (let i = 0; i < expr.elements.length; i++) {
          const item = expr.elements[i]!;
          this.prepareExpr(item.expr, scope, indent, overrides);
          if (i < lastNeed) {
            if (item.spread) {
              // Materialise spread immediately so an invalid spread raises `wrong kind`
              // before later items are prepared or evaluated.
              const tempName = scope.allocator.freshTemp('spread');
              this.writer.write(indent);
              this.writer.withSpan(
                item.span,
                () => {
                  this.writer.write('put [...', item.spreadSpan, true);
                  this.emitExpr(item.expr, scope, indent, overrides);
                  this.writer.write(
                    `] into ${tempName}`,
                    item.spreadSpan,
                    true,
                  );
                },
                true,
              );
              this.writer.write('\n');
              overrides.set(item.expr, tempName);
            } else if (!isTriviallyPure(item.expr)) {
              this.hoistIntoTemp(
                item.expr,
                'val',
                item.expr.span,
                scope,
                indent,
                overrides,
              );
            }
          }
        }
        return;
      }
      case 'MapExpr': {
        let lastNeed = -1;
        for (let i = 0; i < expr.entries.length; i++) {
          const entry = expr.entries[i]!;
          const target = entry.kind === 'spread' ? entry.expr : entry.value;
          if (this.exprNeedsPrep(target, scope)) {
            lastNeed = i;
          }
        }
        for (let i = 0; i < expr.entries.length; i++) {
          const entry = expr.entries[i]!;
          const target = entry.kind === 'spread' ? entry.expr : entry.value;
          this.prepareExpr(target, scope, indent, overrides);
          if (i < lastNeed) {
            if (entry.kind === 'spread') {
              // Materialise spread immediately so an invalid spread raises `wrong kind`
              // before later entries are prepared or evaluated.
              const tempName = scope.allocator.freshTemp('spread');
              this.writer.write(indent);
              this.writer.withSpan(
                entry.span,
                () => {
                  this.writer.write('put {...', entry.spreadSpan, true);
                  this.emitExpr(target, scope, indent, overrides);
                  this.writer.write(
                    `} into ${tempName}`,
                    entry.spreadSpan,
                    true,
                  );
                },
                true,
              );
              this.writer.write('\n');
              overrides.set(target, tempName);
            } else if (!isTriviallyPure(target)) {
              this.hoistIntoTemp(
                target,
                'val',
                target.span,
                scope,
                indent,
                overrides,
              );
            }
          }
        }
        return;
      }
      case 'MemberExpr':
        this.prepareExpr(expr.target, scope, indent, overrides);
        return;
      case 'CallExpr': {
        let lastNeed = -1;
        for (let i = 0; i < expr.args.length; i++) {
          if (this.exprNeedsPrep(expr.args[i]!, scope)) {
            lastNeed = i;
          }
        }
        this.prepareExpr(expr.callee, scope, indent, overrides);
        // Snapshot computed callees and mutable `state` callees before preparing arguments
        // so argument side effects cannot change which function runs.
        if (
          lastNeed >= 0 &&
          (expr.callee.kind !== 'NameExpr' ||
            this.stateNames.has(expr.callee.name))
        ) {
          this.hoistIntoTemp(
            expr.callee,
            'val',
            expr.callee.span,
            scope,
            indent,
            overrides,
          );
        }
        for (let i = 0; i < expr.args.length; i++) {
          const arg = expr.args[i]!;
          this.prepareExpr(arg, scope, indent, overrides);
          if (i < lastNeed && !isTriviallyPure(arg)) {
            this.hoistIntoTemp(arg, 'val', arg.span, scope, indent, overrides);
          }
        }
        return;
      }
      case 'IndexExpr': {
        const selfNeeds = this.indexSelfNeedsHoist(expr, scope);
        const idxNeeds = this.exprNeedsPrep(expr.index, scope);
        this.prepareExpr(expr.target, scope, indent, overrides);
        if (selfNeeds || idxNeeds) {
          const recvKind = staticReceiverKind(expr.target, scope);
          if (
            !isTriviallyPure(expr.target) &&
            !(
              (recvKind === 'list' ||
                recvKind === 'text' ||
                recvKind === 'range') &&
              expr.target.kind === 'NameExpr' &&
              expr.index.kind === 'NameExpr'
            )
          ) {
            this.hoistIntoTemp(
              expr.target,
              'recv',
              expr.target.span,
              scope,
              indent,
              overrides,
            );
          }
          this.prepareExpr(expr.index, scope, indent, overrides);
          if (selfNeeds) {
            const stat = staticIndexInfo(expr.index);
            if (
              (stat === null || recvKind === 'unknown' || recvKind === 'map') &&
              !isTriviallyPure(expr.index)
            ) {
              const keyTemp = this.hoistIntoTemp(
                expr.index,
                'idx',
                expr.bracketSpan,
                scope,
                indent,
                overrides,
              );
              if (recvKind === 'unknown' && stat === null) {
                const seqTemp = scope.allocator.freshTemp('s');
                this.writer.write(
                  `${indent}put (if ${keyTemp} is a number and ${keyTemp} >= 0 then ${keyTemp} + 1 else ${keyTemp}) into ${seqTemp}\n`,
                  expr.bracketSpan,
                  true,
                );
                this.indexSeqTemps.set(expr, seqTemp);
              }
            }
          }
        } else {
          this.prepareExpr(expr.index, scope, indent, overrides);
        }
        return;
      }
      case 'SliceExpr': {
        this.prepareSlice(expr, scope, indent, overrides);
      }
    }
  }

  /** Lowers a comprehension `[expr for [i,] binding in iterable [by step] [if filter]]` via `repeat ... collecting`. */
  private prepareComprehension(
    expr: ComprehensionExpr,
    scope: BodyScope,
    indent: string,
    overrides: Map<CompactExpr, string>,
  ): void {
    // Evaluate iterable and step in the enclosing scope before binding comprehension locals.
    const iterOverrides = new Map<CompactExpr, string>();
    const stepNeeds = expr.step ? this.exprNeedsPrep(expr.step, scope) : false;
    this.prepareExpr(expr.iterable, scope, indent, iterOverrides);
    if (stepNeeds && !isTriviallyPure(expr.iterable)) {
      this.hoistIntoTemp(
        expr.iterable,
        'iter',
        expr.iterable.span,
        scope,
        indent,
        iterOverrides,
      );
    }
    if (expr.step) {
      this.prepareExpr(expr.step, scope, indent, iterOverrides);
    }

    // Scope comprehension bindings to fresh synthetic locals so they never leak
    // into enclosing locals or clash with top-level `state`/`const` declarations.
    const compAliases = new Map(scope.compAliases);
    const compKnownKinds = new Map(scope.knownKinds);
    const bindFresh = (name: string): void => {
      compAliases.set(name, scope.allocator.freshTemp('c', false));
      compKnownKinds.delete(name);
    };
    if (expr.indexBinding) {
      bindFresh(expr.indexBinding.name);
    }
    if (expr.binding.kind === 'IdentBinding') {
      bindFresh(expr.binding.name);
    } else {
      for (const field of expr.binding.fields) {
        bindFresh(field.binding);
      }
    }
    const compScope: BodyScope = {
      ...scope,
      compAliases,
      knownKinds: compKnownKinds,
    };

    const resTemp = scope.allocator.freshTemp('comp');
    const counterTemp = expr.indexBinding
      ? scope.allocator.freshTemp('i', false)
      : undefined;
    const exprNeeds = this.exprNeedsPrep(expr.expr, compScope);
    const valTemp = exprNeeds ? scope.allocator.freshTemp('el') : undefined;

    this.writer.write(indent);
    this.writer.withSpan(
      expr.span,
      () => {
        this.writer.write('repeat for each ', expr.span, true);
        this.emitForBinding(expr.binding, compScope);
        this.writer.write(' in ', expr.span, true);
        this.emitExpr(expr.iterable, scope, indent, iterOverrides);
        if (expr.step) {
          this.writer.write(' by ', expr.step.span, true);
          this.emitExpr(expr.step, scope, indent, iterOverrides);
        }
        if (counterTemp !== undefined) {
          this.writer.write(
            ` counting ${counterTemp}`,
            expr.indexBinding!.span,
            true,
          );
        }
        this.writer.write(' collecting ', expr.span, true);
        if (valTemp !== undefined) {
          this.writer.write(valTemp, expr.expr.span, true);
        } else {
          this.emitExpr(expr.expr, compScope, indent, new Map());
        }
        this.writer.write(` into ${resTemp}`, expr.span, true);
      },
      true,
    );
    this.writer.write('\n');

    const bodyIndent = `${indent}  `;
    if (expr.indexBinding && counterTemp !== undefined) {
      const idxName = this.resolveName(expr.indexBinding.name, compScope);
      this.writer.write(
        `${bodyIndent}put ${counterTemp} - 1 into ${idxName}\n`,
        expr.indexBinding.span,
        true,
      );
    }
    if (expr.filter) {
      const filterOverrides = new Map<CompactExpr, string>();
      this.prepareExpr(expr.filter, compScope, bodyIndent, filterOverrides);
      this.writer.write(bodyIndent);
      this.writer.withSpan(
        expr.filter.span,
        () => {
          this.writer.write('if not (', expr.filter!.span, true);
          this.emitExpr(expr.filter!, compScope, bodyIndent, filterOverrides);
          this.writer.write(') then next repeat', expr.filter!.span, true);
        },
        true,
      );
      this.writer.write('\n');
    }
    if (valTemp !== undefined) {
      const elOverrides = new Map<CompactExpr, string>();
      this.prepareExpr(expr.expr, compScope, bodyIndent, elOverrides);
      this.writer.write(bodyIndent);
      this.writer.withSpan(
        expr.expr.span,
        () => {
          this.writer.write('put ', expr.expr.span, true);
          this.emitExpr(expr.expr, compScope, bodyIndent, elOverrides);
          this.writer.write(` into ${valTemp}`, expr.expr.span, true);
        },
        true,
      );
      this.writer.write('\n');
    }
    this.writer.write(`${indent}end repeat\n`, expr.span, true);
    overrides.set(expr, resTemp);
  }

  /** Prepares a single-index ChunkExpr `target[chunk idx [delimited by d]]` left-to-right. */
  private prepareChunkIndex(
    expr: ChunkExpr,
    scope: BodyScope,
    indent: string,
    overrides: Map<CompactExpr, string>,
  ): void {
    const idx = expr.index!;
    const stat = staticIndexInfo(idx);
    const idxNeeds = stat === null;
    const delimNeeds =
      expr.delimiter !== undefined && this.exprNeedsPrep(expr.delimiter, scope);

    this.prepareExpr(expr.target, scope, indent, overrides);
    if ((idxNeeds || delimNeeds) && !isTriviallyPure(expr.target)) {
      this.hoistIntoTemp(
        expr.target,
        'recv',
        expr.target.span,
        scope,
        indent,
        overrides,
      );
    }

    if (idxNeeds) {
      this.prepareExpr(idx, scope, indent, overrides);
      const keyRef =
        isTriviallyPure(idx) && !overrides.has(idx)
          ? this.emitAtomicExprText(idx, scope, overrides)
          : this.hoistIntoTemp(
              idx,
              'idx',
              expr.bracketSpan,
              scope,
              indent,
              overrides,
            );
      const seqTemp = scope.allocator.freshTemp('pos');
      if (!isTriviallyPure(idx)) {
        this.writer.write(
          `${indent}if ${keyRef} is a range then put ${keyRef} + 0 into ${keyRef}\n`,
          expr.bracketSpan,
          true,
        );
      }
      this.writer.write(
        `${indent}put (if ${keyRef} is a number and ${keyRef} >= 0 then ${keyRef} + 1 else ${keyRef}) into ${seqTemp}\n`,
        expr.bracketSpan,
        true,
      );
      this.chunkSeqTemps.set(expr, seqTemp);
    }

    if (expr.delimiter) {
      this.prepareExpr(expr.delimiter, scope, indent, overrides);
    }
  }

  /** Emits length, integer check, negative-index resolution, and clamping for a chunk slice. */
  private emitChunkSliceBounds(
    containerRef: string,
    plural: string,
    delimClause: string,
    bounds: {
      readonly endRef?: string;
      readonly endSpan?: Span;
      readonly endStatic: boolean;
      readonly startRef?: string;
      readonly startSpan?: Span;
      readonly startStatic: boolean;
    },
    scope: BodyScope,
    indent: string,
    span: Span,
  ): { readonly eTemp: string; readonly sTemp: string } {
    const lenTemp = scope.allocator.freshTemp('len');
    const sTemp = scope.allocator.freshTemp('s');
    const eTemp = scope.allocator.freshTemp('e');

    this.writer.write(
      `${indent}put the length of (the ${plural} of ${containerRef}${delimClause}) into ${lenTemp}\n`,
      span,
      true,
    );

    if (bounds.startRef === undefined) {
      this.writer.write(`${indent}put 0 into ${sTemp}\n`, span, true);
    } else {
      if (!bounds.startStatic) {
        this.writer.write(
          `${indent}if not (${bounds.startRef} is an integer) then put item (${bounds.startRef}) of [] into ${sTemp}\n`,
          bounds.startSpan ?? span,
          true,
        );
      }
      this.writer.write(
        `${indent}put (if ${bounds.startRef} < 0 then ${bounds.startRef} + ${lenTemp} else ${bounds.startRef}) into ${sTemp}\n`,
        span,
        true,
      );
      this.writer.write(
        `${indent}put (if ${sTemp} < 0 then 0 else if ${sTemp} > ${lenTemp} then ${lenTemp} else ${sTemp}) into ${sTemp}\n`,
        span,
        true,
      );
    }

    if (bounds.endRef === undefined) {
      this.writer.write(`${indent}put ${lenTemp} into ${eTemp}\n`, span, true);
    } else {
      if (!bounds.endStatic) {
        this.writer.write(
          `${indent}if not (${bounds.endRef} is an integer) then put item (${bounds.endRef}) of [] into ${eTemp}\n`,
          bounds.endSpan ?? span,
          true,
        );
      }
      this.writer.write(
        `${indent}put (if ${bounds.endRef} < 0 then ${bounds.endRef} + ${lenTemp} else ${bounds.endRef}) into ${eTemp}\n`,
        span,
        true,
      );
      this.writer.write(
        `${indent}put (if ${eTemp} < 0 then 0 else if ${eTemp} > ${lenTemp} then ${lenTemp} else ${eTemp}) into ${eTemp}\n`,
        span,
        true,
      );
    }

    return { sTemp, eTemp };
  }

  /** Lowers a zero-based end-exclusive chunk slice `target[chunk start:end [delimited by d]]`. */
  private prepareChunkSlice(
    expr: ChunkExpr,
    scope: BodyScope,
    indent: string,
    overrides: Map<CompactExpr, string>,
  ): void {
    const span = expr.bracketSpan;
    const plural = CHUNK_PLURAL[expr.chunkKind];

    this.prepareExpr(expr.target, scope, indent, overrides);
    const recvRef = isTriviallyPure(expr.target)
      ? this.emitAtomicExprText(expr.target, scope, overrides)
      : this.hoistIntoTemp(
          expr.target,
          'recv',
          expr.target.span,
          scope,
          indent,
          overrides,
        );

    let startRef: string | undefined;
    let startStat: ReturnType<typeof staticIndexInfo> = null;
    if (expr.start) {
      this.prepareExpr(expr.start, scope, indent, overrides);
      startStat = staticIndexInfo(expr.start);
      startRef =
        startStat !== null
          ? startStat.value.toString()
          : this.hoistIntoTemp(
              expr.start,
              's',
              expr.start.span,
              scope,
              indent,
              overrides,
            );
    }

    let endRef: string | undefined;
    let endStat: ReturnType<typeof staticIndexInfo> = null;
    if (expr.end) {
      this.prepareExpr(expr.end, scope, indent, overrides);
      endStat = staticIndexInfo(expr.end);
      endRef =
        endStat !== null
          ? endStat.value.toString()
          : this.hoistIntoTemp(
              expr.end,
              'e',
              expr.end.span,
              scope,
              indent,
              overrides,
            );
    }

    let delimClause = '';
    if (expr.delimiter) {
      this.prepareExpr(expr.delimiter, scope, indent, overrides);
      const dRef =
        isTriviallyPure(expr.delimiter) && !overrides.has(expr.delimiter)
          ? this.emitAtomicExprText(expr.delimiter, scope, overrides)
          : this.hoistIntoTemp(
              expr.delimiter,
              'del',
              expr.delimiter.span,
              scope,
              indent,
              overrides,
            );
      delimClause = ` delimited by ${dRef}`;
    }

    const resTemp = scope.allocator.freshTemp('cslice');
    const { sTemp, eTemp } = this.emitChunkSliceBounds(
      recvRef,
      plural,
      delimClause,
      {
        ...(startRef !== undefined ? { startRef } : {}),
        ...(expr.start ? { startSpan: expr.start.span } : {}),
        startStatic: startStat !== null,
        ...(endRef !== undefined ? { endRef } : {}),
        ...(expr.end ? { endSpan: expr.end.span } : {}),
        endStatic: endStat !== null,
      },
      scope,
      indent,
      span,
    );

    const emptyExpr =
      expr.chunkKind === 'item'
        ? `(if ${recvRef} is a list or ${recvRef} is a range then [] else if ${recvRef} is a path then / else "")`
        : expr.chunkKind === 'element'
          ? '[]'
          : expr.chunkKind === 'byte'
            ? `bytes 1..0 of ${recvRef}`
            : '""';
    this.writer.write(`${indent}if ${eTemp} <= ${sTemp} then\n`, span, true);
    this.writer.write(
      `${indent}  put ${emptyExpr} into ${resTemp}\n`,
      span,
      true,
    );
    this.writer.write(`${indent}else\n`, span, true);
    if (expr.chunkKind === 'element') {
      this.writer.write(
        `${indent}  put items (${sTemp} + 1)..${eTemp} of (the elements of ${recvRef}) into ${resTemp}\n`,
        span,
      );
    } else {
      this.writer.write(
        `${indent}  put ${plural} (${sTemp} + 1)..${eTemp} of ${recvRef}${delimClause} into ${resTemp}\n`,
        span,
      );
    }
    this.writer.write(`${indent}end if\n`, span, true);
    overrides.set(expr, resTemp);
  }

  /** Lowers an end-exclusive slice `target[start:end]` into statements and stores in a fresh temp. */
  private prepareSlice(
    expr: SliceExpr,
    scope: BodyScope,
    indent: string,
    overrides: Map<CompactExpr, string>,
  ): void {
    const recvKind = staticReceiverKind(expr.target, scope);
    this.prepareExpr(expr.target, scope, indent, overrides);
    const recvRef = isTriviallyPure(expr.target)
      ? this.emitAtomicExprText(expr.target, scope, overrides)
      : this.hoistIntoTemp(
          expr.target,
          'recv',
          expr.target.span,
          scope,
          indent,
          overrides,
        );

    let startRef: string | undefined;
    let startStat: ReturnType<typeof staticIndexInfo> = null;
    if (expr.start) {
      this.prepareExpr(expr.start, scope, indent, overrides);
      startStat = staticIndexInfo(expr.start);
      startRef =
        startStat !== null
          ? startStat.value.toString()
          : this.hoistIntoTemp(
              expr.start,
              'start',
              expr.start.span,
              scope,
              indent,
              overrides,
            );
    }

    let endRef: string | undefined;
    let endStat: ReturnType<typeof staticIndexInfo> = null;
    if (expr.end) {
      this.prepareExpr(expr.end, scope, indent, overrides);
      endStat = staticIndexInfo(expr.end);
      endRef =
        endStat !== null
          ? endStat.value.toString()
          : this.hoistIntoTemp(
              expr.end,
              'end',
              expr.end.span,
              scope,
              indent,
              overrides,
            );
    }

    const resTemp = scope.allocator.freshTemp('slice');
    const lenTemp = scope.allocator.freshTemp('len');
    const span = expr.bracketSpan;

    // Validate map receivers explicitly before length/bounds, because `the length of map`
    // succeeds in NorthTalk while maps are never sliceable (even for empty slices `[0:0]`).
    if (recvKind === 'map') {
      this.writer.write(
        `${indent}put items 1..1 of ${recvRef} into ${resTemp}\n`,
        span,
      );
      overrides.set(expr, resTemp);
      return;
    }

    this.writer.write(
      `${indent}put the length of ${recvRef} into ${lenTemp}\n`,
      span,
      true,
    );

    // Validate dynamic bounds are integers (delegating exact error kind to Core).
    if (startRef !== undefined && startStat === null) {
      this.writer.write(
        `${indent}if not (${startRef} is an integer) then\n`,
        expr.start!.span,
        true,
      );
      this.writer.write(
        `${indent}  put item ${startRef} of [] into ${resTemp}\n`,
        expr.start!.span,
        true,
      );
      this.writer.write(`${indent}end if\n`, expr.start!.span, true);
    }
    if (endRef !== undefined && endStat === null) {
      this.writer.write(
        `${indent}if not (${endRef} is an integer) then\n`,
        expr.end!.span,
        true,
      );
      this.writer.write(
        `${indent}  put item ${endRef} of [] into ${resTemp}\n`,
        expr.end!.span,
        true,
      );
      this.writer.write(`${indent}end if\n`, expr.end!.span, true);
    }

    // Resolve negative bounds relative to length and clamp to [0, len].
    let sExpr: string;
    if (
      startRef === undefined ||
      (startStat !== null &&
        startStat.kind === 'nonneg' &&
        startStat.value === 0n)
    ) {
      sExpr = '0';
    } else if (startStat !== null && startStat.kind === 'nonneg') {
      const sTemp = scope.allocator.freshTemp('s');
      this.writer.write(
        `${indent}put (if ${startRef} > ${lenTemp} then ${lenTemp} else ${startRef}) into ${sTemp}\n`,
        span,
        true,
      );
      sExpr = sTemp;
    } else {
      const sTemp = scope.allocator.freshTemp('s');
      this.writer.write(
        `${indent}put (if ${startRef} < 0 then ${startRef} + ${lenTemp} else ${startRef}) into ${sTemp}\n`,
        span,
        true,
      );
      this.writer.write(
        `${indent}put (if ${sTemp} < 0 then 0 else if ${sTemp} > ${lenTemp} then ${lenTemp} else ${sTemp}) into ${sTemp}\n`,
        span,
        true,
      );
      sExpr = sTemp;
    }

    let eExpr: string;
    if (endRef === undefined) {
      eExpr = lenTemp;
    } else if (
      endStat !== null &&
      endStat.kind === 'nonneg' &&
      endStat.value === 0n
    ) {
      eExpr = '0';
    } else if (endStat !== null && endStat.kind === 'nonneg') {
      const eTemp = scope.allocator.freshTemp('e');
      this.writer.write(
        `${indent}put (if ${endRef} > ${lenTemp} then ${lenTemp} else ${endRef}) into ${eTemp}\n`,
        span,
        true,
      );
      eExpr = eTemp;
    } else {
      const eTemp = scope.allocator.freshTemp('e');
      this.writer.write(
        `${indent}put (if ${endRef} < 0 then ${endRef} + ${lenTemp} else ${endRef}) into ${eTemp}\n`,
        span,
        true,
      );
      this.writer.write(
        `${indent}put (if ${eTemp} < 0 then 0 else if ${eTemp} > ${lenTemp} then ${lenTemp} else ${eTemp}) into ${eTemp}\n`,
        span,
        true,
      );
      eExpr = eTemp;
    }

    // Reversed range `2..1` produces the exact empty value for text, bytes, list,
    // range and path, and raises `wrong kind` on non-sliceable kinds like maps.
    const rangeExpr = `(if ${eExpr} <= ${sExpr} then 2..1 else (${sExpr} + 1)..${eExpr})`;
    if (recvKind === 'text') {
      this.writer.write(
        `${indent}put characters ${rangeExpr} of ${recvRef} into ${resTemp}\n`,
        span,
      );
    } else if (recvKind === 'list' || recvKind === 'range') {
      this.writer.write(
        `${indent}put items ${rangeExpr} of ${recvRef} into ${resTemp}\n`,
        span,
      );
    } else {
      const rngTemp = scope.allocator.freshTemp('rng');
      this.writer.write(
        `${indent}put ${rangeExpr} into ${rngTemp}\n`,
        span,
        true,
      );
      this.writer.write(
        `${indent}put (if ${recvRef} is a text then characters ${rngTemp} of ${recvRef} else if ${recvRef} is a bytes then bytes ${rngTemp} of ${recvRef} else items ${rngTemp} of ${recvRef}) into ${resTemp}\n`,
        span,
      );
    }

    overrides.set(expr, resTemp);
  }

  private emitStatement(
    stmt: CompactStmt,
    scope: BodyScope,
    indent: string,
  ): void {
    switch (stmt.kind) {
      case 'AssignStmt':
        this.emitAssignStmt(stmt, scope, indent);
        return;
      case 'AppendStmt':
      case 'PrependStmt':
        this.emitAppendPrependStmt(stmt, scope, indent);
        return;
      case 'DeleteStmt':
        this.emitDeleteStmt(stmt, scope, indent);
        return;
      case 'LetStmt':
        this.emitLetStmt(stmt, scope, indent);
        return;
      case 'MatchStmt':
        this.emitMatchStmt(stmt, scope, indent);
        return;
      case 'ReplaceStmt':
        this.emitReplaceStmt(stmt, scope, indent);
        return;
      case 'IfStmt':
        this.emitIfStmt(stmt, scope, indent);
        return;
      case 'ForStmt':
        this.emitForStmt(stmt, scope, indent);
        return;
      case 'WhileStmt':
      case 'UntilStmt':
        this.emitWhileOrUntilStmt(stmt, scope, indent);
        return;
      case 'RepeatStmt': {
        const overrides = new Map<CompactExpr, string>();
        if (stmt.counting && this.exprNeedsPrep(stmt.count, scope)) {
          if (this.stateAndConstNames.has(stmt.counting.name)) {
            this.fail(
              'name clash',
              `counting target '${stmt.counting.name}' clashes with a top-level declaration`,
              stmt.counting.span,
            );
          }
          this.writer.write(
            `${indent}put 0 into ${this.resolveName(stmt.counting.name, scope)}\n`,
            stmt.counting.span,
            true,
          );
        }
        const collectTemp = this.prepareCollectingCheck(
          stmt.collecting,
          scope,
          indent,
          this.exprNeedsPrep(stmt.count, scope),
        );
        this.prepareExpr(stmt.count, scope, indent, overrides);
        this.writer.write(indent);
        this.writer.withSpan(stmt.span, () => {
          this.writer.write('repeat ', stmt.keywordSpan);
          const needForeverParens =
            !overrides.has(stmt.count) &&
            stmt.count.kind === 'NameExpr' &&
            this.resolveName(stmt.count.name, scope) === 'forever';
          if (needForeverParens) {
            this.writer.write('(');
          }
          this.emitExpr(stmt.count, scope, indent, overrides);
          if (needForeverParens) {
            this.writer.write(')');
          }
          this.writer.write(' times', stmt.keywordSpan);
          if (stmt.counting) {
            this.writer.write(
              ` counting ${this.resolveName(stmt.counting.name, scope)}`,
              stmt.counting.span,
            );
          }
          this.emitCollectingHead(stmt.collecting, collectTemp, scope, indent);
        });
        this.writer.write('\n');
        const bodyIndent = `${indent}  `;
        for (const inner of stmt.body) {
          this.emitStatement(inner, scope, bodyIndent);
        }
        this.emitCollectingTail(
          stmt.collecting,
          collectTemp,
          scope,
          bodyIndent,
        );
        this.writer.write(`${indent}end repeat\n`, stmt.closeBraceSpan);
        return;
      }
      case 'LoopStmt': {
        const collectTemp = this.prepareCollectingCheck(
          stmt.collecting,
          scope,
          indent,
          false,
        );
        this.writer.write(indent);
        this.writer.withSpan(stmt.span, () => {
          this.writer.write('repeat forever', stmt.keywordSpan);
          if (stmt.counting) {
            this.writer.write(
              ` counting ${this.resolveName(stmt.counting.name, scope)}`,
              stmt.counting.span,
            );
          }
          this.emitCollectingHead(stmt.collecting, collectTemp, scope, indent);
        });
        this.writer.write('\n');
        const bodyIndent = `${indent}  `;
        for (const inner of stmt.body) {
          this.emitStatement(inner, scope, bodyIndent);
        }
        this.emitCollectingTail(
          stmt.collecting,
          collectTemp,
          scope,
          bodyIndent,
        );
        this.writer.write(`${indent}end repeat\n`, stmt.closeBraceSpan);
        return;
      }
      case 'BreakStmt':
        this.writer.write(`${indent}exit repeat\n`, stmt.span);
        return;
      case 'ContinueStmt':
        this.writer.write(`${indent}next repeat\n`, stmt.span);
        return;
      case 'CallStmt': {
        const overrides = new Map<CompactExpr, string>();
        this.prepareExpr(stmt.call, scope, indent, overrides);
        // `.talk` CallStatements require a Name-rooted Postfix chain.
        // If the callee is not a Name-rooted chain (e.g. `fns[0](x)` or `(f())(x)`),
        // hoist the callee into a temp variable so `<temp>(args)` is a valid CallStatement.
        if (
          !this.isNameRootedCallCallee(stmt.call.callee, overrides) &&
          !overrides.has(stmt.call.callee)
        ) {
          this.hoistIntoTemp(
            stmt.call.callee,
            'fn',
            stmt.call.callee.span,
            scope,
            indent,
            overrides,
          );
        }
        if (stmt.wait && !this.inJoin) {
          const keep = collectActiveOverrides(
            [stmt.call],
            overrides,
            this.indexSeqTemps,
            this.chunkSeqTemps,
          );
          this.emitClearTempsBeforeSuspension(scope, indent, keep, stmt.span);
        }
        this.writer.write(indent);
        this.writer.withSpan(stmt.span, () => {
          this.emitExpr(stmt.call, scope, indent, overrides);
          if (stmt.resultTarget) {
            const targetName = this.resolveName(stmt.resultTarget.name, scope);
            this.writer.write(` into ${targetName}`, stmt.resultTarget.span);
          }
          if (stmt.wait) {
            this.writer.write(' and wait', stmt.waitKeywordSpan ?? stmt.span);
          }
        });
        this.writer.write('\n');
        return;
      }
      case 'SayStmt': {
        const overrides = new Map<CompactExpr, string>();
        this.prepareExpr(stmt.arg, scope, indent, overrides);
        this.writer.write(indent);
        this.writer.withSpan(stmt.span, () => {
          this.writer.write('say ', stmt.keywordSpan);
          this.withInCallArg(true, () => {
            this.emitExpr(stmt.arg, scope, indent, overrides);
          });
        });
        this.writer.write('\n');
        return;
      }
      case 'ReturnStmt': {
        const overrides = new Map<CompactExpr, string>();
        if (stmt.value) {
          this.prepareExpr(stmt.value, scope, indent, overrides);
        }
        this.writer.write(indent);
        this.writer.withSpan(stmt.span, () => {
          if (stmt.value) {
            this.writer.write('return ', stmt.keywordSpan);
            this.emitExpr(stmt.value, scope, indent, overrides);
          } else {
            this.writer.write('return', stmt.keywordSpan);
          }
        });
        this.writer.write('\n');
        return;
      }
      case 'CommandCallStmt':
        this.emitCommandCallStmt(stmt, scope, indent);
        return;
      case 'SendStmt':
        this.emitSendStmt(stmt, scope, indent);
        return;
      case 'AskStmt':
        this.emitAskStmt(stmt, scope, indent);
        return;
      case 'TellStmt':
        this.emitTellStmt(stmt, scope, indent);
        return;
      case 'SetStmt':
        this.emitSetStmt(stmt, scope, indent);
        return;
      case 'WaitStmt':
        this.emitWaitStmt(stmt, scope, indent);
        return;
      case 'ThrowStmt': {
        const overrides = new Map<CompactExpr, string>();
        this.prepareExpr(stmt.value, scope, indent, overrides);
        this.writer.write(indent);
        this.writer.withSpan(stmt.span, () => {
          this.writer.write('throw ', stmt.keywordSpan);
          this.emitExpr(stmt.value, scope, indent, overrides);
        });
        this.writer.write('\n');
        return;
      }
      case 'PassStmt':
        this.emitPassStmt(stmt, indent);
        return;
      case 'VetoStmt':
        this.emitVetoStmt(stmt, scope, indent);
        return;
      case 'TryStmt':
        this.emitTryStmt(stmt, scope, indent);
        return;
      case 'ChooseOfferStmt':
        this.emitChooseOfferStmt(stmt, scope, indent);
        return;
      case 'WaitJoinStmt':
        this.emitWaitJoinStmt(stmt, scope, indent);
        return;
      case 'WaitEventStmt':
        this.emitWaitEventStmt(stmt, scope, indent);
        return;
      case 'WaitBlockStmt':
        this.emitWaitBlockStmt(stmt, scope, indent);
        return;
      case 'TimeoutBlockStmt':
        this.emitTimeoutBlockStmt(stmt, scope, indent);
        return;
      case 'TellBlockStmt':
        this.emitTellBlockStmt(stmt, scope, indent);
    }
  }

  private prepareCallArgs(
    args: readonly CallArg[],
    scope: BodyScope,
    indent: string,
    overrides: Map<CompactExpr, string>,
  ): void {
    let lastNeed = -1;
    for (let i = 0; i < args.length; i++) {
      if (this.exprNeedsPrep(args[i]!.expr, scope)) {
        lastNeed = i;
      }
    }
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!;
      this.prepareExpr(arg.expr, scope, indent, overrides);
      if (i < lastNeed && !isTriviallyPure(arg.expr)) {
        this.hoistIntoTemp(arg.expr, 'arg', arg.span, scope, indent, overrides);
      }
    }
  }

  private emitCallArgExpr(
    expr: CompactExpr,
    scope: BodyScope,
    indent: string,
    overrides: ReadonlyMap<CompactExpr, string>,
  ): void {
    const wrap =
      !overrides.has(expr) &&
      (isWholeExprKind(expr) ||
        expr.kind === 'AsExpr' ||
        expr.kind === 'MatchesExpr' ||
        expr.kind === 'IsExpr' ||
        expr.kind === 'CanBeExpr' ||
        expr.kind === 'ChunkExpr' ||
        (expr.kind === 'BinaryExpr' &&
          (expr.op === '&&' ||
            expr.op === '||' ||
            expr.op === '??' ||
            expr.ignoringCase === true)));
    if (wrap) {
      this.writer.write('(');
      this.withInCallArg(false, () => {
        this.emitExpr(expr, scope, indent, overrides);
      });
      this.writer.write(')');
    } else {
      this.withInCallArg(true, () => {
        this.emitExpr(expr, scope, indent, overrides);
      });
    }
  }

  private emitCallArgs(
    args: readonly CallArg[],
    scope: BodyScope,
    indent: string,
    overrides: ReadonlyMap<CompactExpr, string>,
  ): void {
    const isLabelled = args.length > 1 && args[1]!.label !== undefined;
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!;
      if (i > 0) {
        if (isLabelled && arg.label) {
          this.writer.write(' ');
          this.writer.write(arg.label, arg.labelSpan ?? arg.span);
          this.writer.write(' ');
        } else {
          this.writer.write(', ');
        }
      }
      if (arg.spread) {
        this.writer.write('...', arg.spreadSpan ?? arg.span);
      }
      const wrapNum =
        isLabelled &&
        i + 1 < args.length &&
        endsWithBareNumber(arg.expr, overrides);
      if (wrapNum) {
        this.writer.write('(');
      }
      this.emitCallArgExpr(arg.expr, scope, indent, overrides);
      if (wrapNum) {
        this.writer.write(')');
      }
    }
  }

  private emitClearTempsBeforeSuspension(
    scope: BodyScope,
    indent: string,
    keepTemps: ReadonlySet<string>,
    span: Span,
  ): void {
    for (const tmp of scope.allocator.getClearableSyntheticNames()) {
      if (!keepTemps.has(tmp)) {
        this.writer.write(`${indent}put nothing into ${tmp}\n`, span, true);
      }
    }
  }

  private emitCommandCallStmt(
    stmt: CommandCallStmt,
    scope: BodyScope,
    indent: string,
  ): void {
    const overrides = new Map<CompactExpr, string>();
    this.prepareCallArgs(stmt.args, scope, indent, overrides);
    if (stmt.wait && !this.inJoin) {
      const keep = collectActiveOverrides(
        stmt.args.map(a => a.expr),
        overrides,
        this.indexSeqTemps,
        this.chunkSeqTemps,
      );
      this.emitClearTempsBeforeSuspension(scope, indent, keep, stmt.span);
    }
    this.writer.write(indent);
    this.writer.withSpan(stmt.span, () => {
      this.writer.write(stmt.name, stmt.nameSpan);
      if (stmt.args.length > 0) {
        this.writer.write(' ');
        this.emitCallArgs(stmt.args, scope, indent, overrides);
      }
      if (stmt.resultTarget) {
        const targetName = this.resolveName(stmt.resultTarget.name, scope);
        this.writer.write(' into ');
        this.writer.write(targetName, stmt.resultTarget.span);
      }
      if (stmt.wait) {
        this.writer.write(' and wait', stmt.keywordSpan);
      }
    });
    this.writer.write('\n');
  }

  private emitSendStmt(stmt: SendStmt, scope: BodyScope, indent: string): void {
    const overrides = new Map<CompactExpr, string>();
    // Keep bare `me` and non-state identifiers (such as Script names like
    // `approvals`, constants, locals, or Host Objects) directly in receiver
    // position; evaluate computed receivers and mutable `state` receivers
    // before any computed message or arguments so evaluation stays left-to-right.
    const isStableBareReceiver =
      stmt.receiver.kind === 'NameExpr' &&
      !this.stateNames.has(stmt.receiver.name);
    this.prepareExpr(stmt.receiver, scope, indent, overrides);
    if (
      !isStableBareReceiver &&
      (stmt.computedMessage !== undefined || stmt.args.length > 0)
    ) {
      this.hoistIntoTemp(
        stmt.receiver,
        'recv',
        stmt.receiver.span,
        scope,
        indent,
        overrides,
      );
    }
    if (stmt.computedMessage) {
      this.prepareExpr(stmt.computedMessage, scope, indent, overrides);
      const anyArgNeedsPrep = stmt.args.some(a =>
        this.exprNeedsPrep(a.expr, scope),
      );
      if (
        anyArgNeedsPrep &&
        !isTriviallyPure(stmt.computedMessage) &&
        !overrides.has(stmt.computedMessage)
      ) {
        this.hoistIntoTemp(
          stmt.computedMessage,
          'msg',
          stmt.computedMessage.span,
          scope,
          indent,
          overrides,
        );
      }
    }
    this.prepareCallArgs(stmt.args, scope, indent, overrides);
    if (stmt.wait && !this.inJoin) {
      const activeExprs: CompactExpr[] = [
        stmt.receiver,
        ...(stmt.computedMessage ? [stmt.computedMessage] : []),
        ...stmt.args.map(a => a.expr),
      ];
      const keep = collectActiveOverrides(
        activeExprs,
        overrides,
        this.indexSeqTemps,
        this.chunkSeqTemps,
      );
      this.emitClearTempsBeforeSuspension(scope, indent, keep, stmt.span);
    }

    const isLabelled =
      !stmt.computedMessage &&
      stmt.args.length > 1 &&
      stmt.args[1]!.label !== undefined;
    this.writer.write(indent);
    this.writer.withSpan(stmt.span, () => {
      if (isLabelled) {
        this.writer.write('send to ', stmt.keywordSpan);
        this.emitCallArgExpr(stmt.receiver, scope, indent, overrides);
        this.writer.write(': ');
        this.writer.write(stmt.message, stmt.messageSpan);
        this.writer.write(' ');
        this.emitCallArgs(stmt.args, scope, indent, overrides);
      } else {
        this.writer.write('send ', stmt.keywordSpan);
        if (stmt.computedMessage) {
          this.writer.write('(', stmt.messageSpan);
          this.withInCallArg(false, () => {
            this.emitExpr(stmt.computedMessage!, scope, indent, overrides);
          });
          this.writer.write(')', stmt.messageSpan);
        } else {
          this.writer.write(stmt.message, stmt.messageSpan);
        }
        if (stmt.args.length > 0) {
          this.writer.write(' with ');
          this.emitCallArgs(stmt.args, scope, indent, overrides);
        }
        this.writer.write(' to ');
        this.emitCallArgExpr(stmt.receiver, scope, indent, overrides);
      }
      if (stmt.resultTarget) {
        const targetName = this.resolveName(stmt.resultTarget.name, scope);
        this.writer.write(' into ');
        this.writer.write(targetName, stmt.resultTarget.span);
      }
      if (stmt.wait) {
        this.writer.write(' and wait', stmt.keywordSpan);
      }
    });
    this.writer.write('\n');
  }

  private resolveAskWord(
    grant: string,
    operation: string,
    operationSpan: Span,
  ): 'for' | 'to' {
    const resolved = resolveOperation(grant, operation, this.manifest);
    if (!resolved.ok) {
      this.fail('unknown operation', resolved.message, operationSpan);
    }
    return resolved.operation.ask === 'for' ? 'for' : 'to';
  }

  private emitAskStmt(stmt: AskStmt, scope: BodyScope, indent: string): void {
    const askWord = this.resolveAskWord(
      stmt.grant,
      stmt.operation,
      stmt.operationSpan,
    );
    const overrides = new Map<CompactExpr, string>();
    this.prepareCallArgs(stmt.args, scope, indent, overrides);
    if (stmt.wait && !this.inJoin) {
      const keep = collectActiveOverrides(
        stmt.args.map(a => a.expr),
        overrides,
        this.indexSeqTemps,
        this.chunkSeqTemps,
      );
      this.emitClearTempsBeforeSuspension(scope, indent, keep, stmt.span);
    }
    this.writer.write(indent);
    this.writer.withSpan(stmt.span, () => {
      this.writer.write('ask ', stmt.keywordSpan);
      this.writer.write(stmt.grant, stmt.grantSpan);
      this.writer.write(` ${askWord} `, stmt.operationSpan);
      this.writer.write(stmt.operation, stmt.operationSpan);
      if (stmt.args.length > 0) {
        this.writer.write(' ');
        this.emitCallArgs(stmt.args, scope, indent, overrides);
      }
      if (stmt.resultTarget) {
        const targetName = this.resolveName(stmt.resultTarget.name, scope);
        this.writer.write(' into ');
        this.writer.write(targetName, stmt.resultTarget.span);
      }
      if (stmt.wait) {
        this.writer.write(' and wait', stmt.keywordSpan);
      }
    });
    this.writer.write('\n');
  }

  private emitTellStmt(stmt: TellStmt, scope: BodyScope, indent: string): void {
    const resolved = resolveOperation(
      stmt.grant,
      stmt.operation,
      this.manifest,
    );
    if (!resolved.ok) {
      this.fail('unknown operation', resolved.message, stmt.operationSpan);
    }
    const overrides = new Map<CompactExpr, string>();
    this.prepareCallArgs(stmt.args, scope, indent, overrides);
    this.writer.write(indent);
    this.writer.withSpan(stmt.span, () => {
      this.writer.write('tell ', stmt.keywordSpan);
      this.writer.write(stmt.grant, stmt.grantSpan);
      this.writer.write(' to ', stmt.operationSpan);
      this.writer.write(stmt.operation, stmt.operationSpan);
      if (stmt.args.length > 0) {
        this.writer.write(' ');
        this.emitCallArgs(stmt.args, scope, indent, overrides);
      }
    });
    this.writer.write('\n');
  }

  private emitWaitStmt(stmt: WaitStmt, scope: BodyScope, indent: string): void {
    const overrides = new Map<CompactExpr, string>();
    this.prepareExpr(stmt.duration, scope, indent, overrides);
    const keep = collectActiveOverrides(
      [stmt.duration],
      overrides,
      this.indexSeqTemps,
      this.chunkSeqTemps,
    );
    this.emitClearTempsBeforeSuspension(scope, indent, keep, stmt.span);
    this.writer.write(indent);
    this.writer.withSpan(stmt.span, () => {
      this.writer.write('wait ', stmt.keywordSpan);
      this.emitExpr(stmt.duration, scope, indent, overrides);
    });
    this.writer.write('\n');
  }

  private emitPassStmt(stmt: PassStmt, indent: string): void {
    this.writer.write(indent);
    this.writer.withSpan(stmt.span, () => {
      this.writer.write('pass ', stmt.keywordSpan);
      if (stmt.fallback) {
        this.writer.write('any message', stmt.span);
      } else if (stmt.message) {
        if (stmt.message === '_' || NORTHTALK_RESERVED.has(stmt.message)) {
          this.fail(
            'reserved public name',
            `message name '${stmt.message}' is a NorthTalk reserved word and cannot be used in 'pass' (try '${suggestPublicName(stmt.message)}')`,
            stmt.messageSpan ?? stmt.span,
          );
        }
        this.writer.write(stmt.message, stmt.messageSpan ?? stmt.span);
        if (stmt.labels) {
          for (const lbl of stmt.labels) {
            this.writer.write(' ');
            this.writer.write(lbl.name, lbl.span);
          }
        }
      } else {
        if (!this.enclosingHandler) {
          this.fail(
            'unsupported syntax',
            "bare 'pass' can only be used inside an 'on' handler",
            stmt.span,
          );
        }
        if (this.enclosingHandler.fallback) {
          this.writer.write('any message', stmt.span);
        } else {
          this.writer.write(this.enclosingHandler.name, stmt.span);
          for (const lbl of this.enclosingHandler.labels) {
            this.writer.write(` ${lbl}`, stmt.span);
          }
        }
      }
    });
    this.writer.write('\n');
  }

  private emitVetoStmt(stmt: VetoStmt, scope: BodyScope, indent: string): void {
    const overrides = new Map<CompactExpr, string>();
    if (stmt.value) {
      this.prepareExpr(stmt.value, scope, indent, overrides);
    }
    this.writer.write(indent);
    this.writer.withSpan(stmt.span, () => {
      if (stmt.value) {
        this.writer.write('veto ', stmt.keywordSpan);
        this.emitExpr(stmt.value, scope, indent, overrides);
      } else {
        this.writer.write('veto', stmt.keywordSpan);
      }
    });
    this.writer.write('\n');
  }

  private emitTryStmt(stmt: TryStmt, scope: BodyScope, indent: string): void {
    const innerIndent = `${indent}  `;
    this.writer.write(`${indent}try\n`, stmt.keywordSpan);
    for (const inner of stmt.body) {
      this.emitStatement(inner, scope, innerIndent);
    }
    for (const offer of stmt.offers) {
      if (offer.name === '_' || NORTHTALK_RESERVED.has(offer.name)) {
        this.fail(
          'reserved public name',
          `offer name '${offer.name}' is a NorthTalk reserved word and cannot be used as an offer name (try '${suggestPublicName(offer.name)}')`,
          offer.nameSpan,
        );
      }
      this.writer.write(indent);
      this.writer.withSpan(offer.span, () => {
        this.writer.write('offer ', offer.keywordSpan);
        this.writer.write(offer.name, offer.nameSpan);
        if (offer.params.length > 0) {
          this.writer.write(' ');
          for (let i = 0; i < offer.params.length; i++) {
            if (i > 0) {
              this.writer.write(', ');
            }
            const p = offer.params[i]!;
            this.writer.write(
              scope.allocator.resolveLocal(p.name, true),
              p.span,
            );
          }
        }
      });
      this.writer.write('\n');
      for (const inner of offer.body) {
        this.emitStatement(inner, scope, innerIndent);
      }
    }
    for (const clause of stmt.catches) {
      this.writer.write(indent);
      this.writer.withSpan(clause.span, () => {
        this.writer.write('catch ', clause.keywordSpan);
        this.emitPattern(clause.pattern, scope);
        if (clause.beforeUnwind) {
          this.writer.write(' before unwind', clause.keywordSpan);
        }
        if (clause.guard) {
          if (!this.exprCanInlineInGuard(clause.guard, scope)) {
            this.fail(
              'unsupported syntax',
              'guard expressions cannot contain slices, ask expressions, or dynamic subscripts requiring temporary statements',
              clause.guard.span,
            );
          }
          this.writer.write(' where ');
          this.emitExpr(clause.guard, scope, indent, new Map());
        }
      });
      this.writer.write('\n');
      for (const inner of clause.body) {
        this.emitStatement(inner, scope, innerIndent);
      }
    }
    if (stmt.finallyBody !== undefined) {
      this.writer.write(`${indent}finally\n`, stmt.finallyKeywordSpan);
      for (const inner of stmt.finallyBody) {
        this.emitStatement(inner, scope, innerIndent);
      }
    }
    this.writer.write(`${indent}end try\n`, stmt.closeBraceSpan);
  }

  private emitChooseOfferStmt(
    stmt: ChooseOfferStmt,
    scope: BodyScope,
    indent: string,
  ): void {
    if (stmt.name === '_' || NORTHTALK_RESERVED.has(stmt.name)) {
      this.fail(
        'reserved public name',
        `offer name '${stmt.name}' is a NorthTalk reserved word and cannot be used as an offer name (try '${suggestPublicName(stmt.name)}')`,
        stmt.nameSpan,
      );
    }
    const overrides = new Map<CompactExpr, string>();
    let lastNeed = -1;
    for (let i = 0; i < stmt.args.length; i++) {
      if (this.exprNeedsPrep(stmt.args[i]!, scope)) {
        lastNeed = i;
      }
    }
    for (let i = 0; i < stmt.args.length; i++) {
      const arg = stmt.args[i]!;
      this.prepareExpr(arg, scope, indent, overrides);
      if (i < lastNeed && !isTriviallyPure(arg)) {
        this.hoistIntoTemp(arg, 'arg', arg.span, scope, indent, overrides);
      }
    }
    this.writer.write(indent);
    this.writer.withSpan(stmt.span, () => {
      this.writer.write('choose offer ', stmt.keywordSpan);
      this.writer.write(stmt.name, stmt.nameSpan);
      if (stmt.hasParens || stmt.args.length > 0) {
        this.writer.write('(');
        this.withInCallArg(false, () => {
          for (let i = 0; i < stmt.args.length; i++) {
            if (i > 0) {
              this.writer.write(', ');
            }
            this.emitExpr(stmt.args[i]!, scope, indent, overrides);
          }
        });
        this.writer.write(')');
      }
    });
    this.writer.write('\n');
  }

  private emitWaitEventPattern(
    event: WaitEventPattern,
    scope: BodyScope,
  ): void {
    if (event.name === '_' || NORTHTALK_RESERVED.has(event.name)) {
      this.fail(
        'reserved public name',
        `event message name '${event.name}' is a NorthTalk reserved word and cannot be used in 'wait for' (try '${suggestPublicName(event.name)}')`,
        event.nameSpan,
      );
    }
    this.writer.write(event.name, event.nameSpan);
    if (event.params.length > 0) {
      const isLabelled =
        event.params.length > 1 && event.params[1]!.label !== undefined;
      this.writer.write(' ');
      for (let i = 0; i < event.params.length; i++) {
        const param = event.params[i]!;
        if (i > 0) {
          if (isLabelled && param.label) {
            this.writer.write(' ');
            this.writer.write(param.label, param.labelSpan ?? param.span);
            this.writer.write(' ');
          } else {
            this.writer.write(', ');
          }
        }
        this.emitPattern(param.pattern, scope);
      }
    }
  }

  private emitWaitJoinStmt(
    stmt: WaitJoinStmt,
    scope: BodyScope,
    indent: string,
  ): void {
    const beforeTemps = scope.allocator.getClearableSyntheticNames().length;
    if (beforeTemps > 0 && !this.inJoin) {
      this.emitClearTempsBeforeSuspension(
        scope,
        indent,
        new Set(),
        stmt.keywordSpan,
      );
    }
    const header =
      stmt.mode === 'all'
        ? 'wait for all'
        : stmt.mode === 'first'
          ? 'wait for first of'
          : 'wait for each of';
    this.writer.write(`${indent}${header}\n`, stmt.keywordSpan);
    const bodyIndent = `${indent}  `;
    const prevInJoin = this.inJoin;
    this.inJoin = true;
    try {
      for (const inner of stmt.body) {
        this.emitStatement(inner, scope, bodyIndent);
      }
    } finally {
      this.inJoin = prevInJoin;
    }
    const allTemps = scope.allocator.getClearableSyntheticNames();
    if (allTemps.length > beforeTemps && !this.inJoin) {
      for (let i = beforeTemps; i < allTemps.length; i++) {
        this.writer.write(
          `${bodyIndent}put nothing into ${allTemps[i]!}\n`,
          stmt.closeBraceSpan,
          true,
        );
      }
    }
    this.writer.write(`${indent}end wait\n`, stmt.closeBraceSpan);
    if (stmt.resultTarget) {
      const targetName = this.resolveName(stmt.resultTarget.name, scope);
      this.writer.write(
        `${indent}put it into ${targetName}\n`,
        stmt.resultTarget.span,
      );
    }
  }

  private emitWaitEventStmt(
    stmt: WaitEventStmt,
    scope: BodyScope,
    indent: string,
  ): void {
    const overrides = new Map<CompactExpr, string>();
    if (stmt.from) {
      const isStableBareSender =
        stmt.from.kind === 'NameExpr' && !this.stateNames.has(stmt.from.name);
      this.prepareExpr(stmt.from, scope, indent, overrides);
      if (
        !isStableBareSender &&
        stmt.timeout &&
        this.exprNeedsPrep(stmt.timeout, scope) &&
        !isTriviallyPure(stmt.from)
      ) {
        this.hoistIntoTemp(
          stmt.from,
          'from',
          stmt.from.span,
          scope,
          indent,
          overrides,
        );
      }
    }
    if (stmt.timeout) {
      this.prepareExpr(stmt.timeout, scope, indent, overrides);
    }
    const activeExprs: CompactExpr[] = [
      ...(stmt.from ? [stmt.from] : []),
      ...(stmt.timeout ? [stmt.timeout] : []),
    ];
    const keep = collectActiveOverrides(
      activeExprs,
      overrides,
      this.indexSeqTemps,
      this.chunkSeqTemps,
    );
    this.emitClearTempsBeforeSuspension(scope, indent, keep, stmt.span);
    if (stmt.guard && !this.exprCanInlineInGuard(stmt.guard, scope)) {
      this.fail(
        'unsupported syntax',
        'guard expressions cannot contain slices, ask expressions, or dynamic subscripts requiring temporary statements',
        stmt.guard.span,
      );
    }
    this.writer.write(indent);
    this.writer.withSpan(stmt.span, () => {
      this.writer.write('wait ', stmt.keywordSpan);
      if (stmt.from) {
        this.writer.write('from ', stmt.keywordSpan);
        this.emitExpr(stmt.from, scope, indent, overrides);
        this.writer.write(' ', stmt.keywordSpan);
      }
      this.writer.write('for ', stmt.keywordSpan);
      this.emitWaitEventPattern(stmt.event, scope);
      if (stmt.timeout) {
        this.writer.write(' or ', stmt.timeout.span);
        this.emitExpr(stmt.timeout, scope, indent, overrides);
      }
      if (stmt.guard) {
        this.writer.write(' where ', stmt.guard.span);
        this.emitExpr(stmt.guard, scope, indent, new Map());
      }
    });
    this.writer.write('\n');
    if (stmt.resultTarget) {
      const targetName = this.resolveName(stmt.resultTarget.name, scope);
      this.writer.write(
        `${indent}put it into ${targetName}\n`,
        stmt.resultTarget.span,
      );
    }
  }

  private emitWaitBlockStmt(
    stmt: WaitBlockStmt,
    scope: BodyScope,
    indent: string,
  ): void {
    const overrides = new Map<CompactExpr, string>();
    const headExprs: {
      readonly expr: CompactExpr;
      readonly isFrom: boolean;
    }[] = [];
    for (const branch of stmt.branches) {
      if (branch.kind === 'WaitEventBranch' && branch.from) {
        headExprs.push({ expr: branch.from, isFrom: true });
      } else if (branch.kind === 'WaitAfterBranch') {
        headExprs.push({ expr: branch.duration, isFrom: false });
      }
    }
    let lastNeed = -1;
    for (let i = 0; i < headExprs.length; i++) {
      if (this.exprNeedsPrep(headExprs[i]!.expr, scope)) {
        lastNeed = i;
      }
    }
    for (let i = 0; i < headExprs.length; i++) {
      const { expr: e, isFrom } = headExprs[i]!;
      const isStableBareSender =
        isFrom && e.kind === 'NameExpr' && !this.stateNames.has(e.name);
      this.prepareExpr(e, scope, indent, overrides);
      if (i < lastNeed && !isTriviallyPure(e) && !isStableBareSender) {
        this.hoistIntoTemp(e, 'wait', e.span, scope, indent, overrides);
      }
    }
    const keep = collectActiveOverrides(
      headExprs.map(h => h.expr),
      overrides,
      this.indexSeqTemps,
      this.chunkSeqTemps,
    );
    this.emitClearTempsBeforeSuspension(scope, indent, keep, stmt.span);

    this.writer.write(`${indent}wait for\n`, stmt.keywordSpan);
    const armIndent = `${indent}  `;
    const bodyIndent = `${indent}    `;
    const targetName = stmt.resultTarget
      ? this.resolveName(stmt.resultTarget.name, scope)
      : undefined;
    for (const branch of stmt.branches) {
      if (branch.kind === 'WaitAfterBranch') {
        this.writer.write(armIndent);
        this.writer.withSpan(branch.span, () => {
          this.writer.write('after ', branch.span);
          this.emitExpr(branch.duration, scope, armIndent, overrides);
          this.writer.write(' then', branch.arrowSpan);
        });
        this.writer.write('\n');
      } else {
        if (branch.guard && !this.exprCanInlineInGuard(branch.guard, scope)) {
          this.fail(
            'unsupported syntax',
            'guard expressions cannot contain slices, ask expressions, or dynamic subscripts requiring temporary statements',
            branch.guard.span,
          );
        }
        this.writer.write(armIndent);
        this.writer.withSpan(branch.span, () => {
          this.writer.write('when ', branch.span);
          if (branch.from) {
            this.writer.write('from ', branch.from.span);
            this.emitExpr(branch.from, scope, armIndent, overrides);
            this.writer.write(': ', branch.from.span);
          }
          this.emitWaitEventPattern(branch.event, scope);
          if (branch.guard) {
            this.writer.write(' where ', branch.guard.span);
            this.emitExpr(branch.guard, scope, armIndent, new Map());
          }
          this.writer.write(' then', branch.arrowSpan);
        });
        this.writer.write('\n');
      }
      if (targetName !== undefined && stmt.resultTarget) {
        this.writer.write(
          `${bodyIndent}put it into ${targetName}\n`,
          stmt.resultTarget.span,
        );
      }
      for (const inner of branch.body) {
        this.emitStatement(inner, scope, bodyIndent);
      }
    }
    this.writer.write(`${indent}end wait\n`, stmt.closeBraceSpan);
  }

  private emitTimeoutBlockStmt(
    stmt: TimeoutBlockStmt,
    scope: BodyScope,
    indent: string,
  ): void {
    const overrides = new Map<CompactExpr, string>();
    this.prepareExpr(stmt.duration, scope, indent, overrides);
    this.writer.write(indent);
    this.writer.withSpan(stmt.span, () => {
      this.writer.write('with timeout of ', stmt.keywordSpan);
      this.emitExpr(stmt.duration, scope, indent, overrides);
    });
    this.writer.write('\n');
    const bodyIndent = `${indent}  `;
    for (const inner of stmt.body) {
      this.emitStatement(inner, scope, bodyIndent);
    }
    this.writer.write(`${indent}end timeout\n`, stmt.closeBraceSpan);
  }

  private emitTellBlockStmt(
    stmt: TellBlockStmt,
    scope: BodyScope,
    indent: string,
  ): void {
    for (const line of stmt.lines) {
      const resolved = resolveOperation(
        stmt.grant,
        line.operation,
        this.manifest,
      );
      if (!resolved.ok) {
        this.fail('unknown operation', resolved.message, line.operationSpan);
      }
    }

    const emitLine = (
      line: TellBlockStmt['lines'][number],
      pad: string,
      overrides: ReadonlyMap<CompactExpr, string>,
    ): void => {
      this.writer.write(pad);
      this.writer.withSpan(line.span, () => {
        this.writer.write(line.operation, line.operationSpan);
        if (line.args.length > 0) {
          this.writer.write(' ');
          this.emitCallArgs(line.args, scope, pad, overrides);
        }
        if (line.resultTarget) {
          const targetName = this.resolveName(line.resultTarget.name, scope);
          this.writer.write(' into ');
          this.writer.write(targetName, line.resultTarget.span);
        }
        if (line.wait) {
          this.writer.write(' and wait', line.span);
        }
      });
      this.writer.write('\n');
    };

    const anyNeedsPrep = stmt.lines.some(
      line =>
        line.args.some(a => this.exprNeedsPrep(a.expr, scope)) ||
        (line.wait &&
          !this.inJoin &&
          scope.allocator.getClearableSyntheticNames().length > 0),
    );
    if (!anyNeedsPrep) {
      this.writer.write(indent);
      this.writer.withSpan(stmt.keywordSpan, () => {
        this.writer.write('tell ', stmt.keywordSpan);
        this.writer.write(stmt.grant, stmt.grantSpan);
      });
      this.writer.write('\n');
      const lineIndent = `${indent}  `;
      for (const line of stmt.lines) {
        emitLine(line, lineIndent, new Map());
      }
      this.writer.write(`${indent}end tell\n`, stmt.closeBraceSpan);
      return;
    }

    // One or more lines need preparatory statements or temp clearing before
    // suspension: emit each line in its own `tell <grant>` block after prep so
    // Core's `tell` block rules and operation checking stay identical.
    const lineIndent = `${indent}  `;
    for (const line of stmt.lines) {
      const overrides = new Map<CompactExpr, string>();
      this.prepareCallArgs(line.args, scope, indent, overrides);
      if (line.wait && !this.inJoin) {
        const keep = collectActiveOverrides(
          line.args.map(a => a.expr),
          overrides,
          this.indexSeqTemps,
          this.chunkSeqTemps,
        );
        this.emitClearTempsBeforeSuspension(scope, indent, keep, line.span);
      }
      this.writer.write(`${indent}tell ${stmt.grant}\n`, stmt.keywordSpan);
      emitLine(line, lineIndent, overrides);
      this.writer.write(`${indent}end tell\n`, stmt.closeBraceSpan);
    }
  }

  private appendSetMember(inner: string, prop: string): string {
    const isSimpleChain = !inner.includes(' ');
    if (isSimpleChain && isPlainKey(prop)) {
      return `${inner}'s ${prop}`;
    }
    const key = isPlainKey(prop) ? prop : encodeTalkString(prop);
    return `the ${key} of ${inner}`;
  }

  private emitSetStmt(stmt: SetStmt, scope: BodyScope, indent: string): void {
    const rootName = stmt.target.targetRoot
      ? 'the target'
      : this.resolveName(stmt.target.root, scope);
    const hasIndex = stmt.target.steps.some(
      s => s.kind === 'IndexStep' || s.kind === 'ChunkStep',
    );
    if (!hasIndex) {
      const overrides = new Map<CompactExpr, string>();
      this.prepareExpr(stmt.value, scope, indent, overrides);
      let targetRef = rootName;
      for (const step of stmt.target.steps) {
        if (step.kind === 'MemberStep') {
          targetRef = this.appendSetMember(targetRef, step.property);
        }
      }
      this.writer.write(indent);
      this.writer.withSpan(stmt.span, () => {
        this.writer.write('set ', stmt.keywordSpan);
        this.writer.write(targetRef, stmt.target.span);
        this.writer.write(' to ');
        this.emitExpr(stmt.value, scope, indent, overrides);
      });
      this.writer.write('\n');
      return;
    }

    // Evaluate index expressions left-to-right, then RHS value, then emit set.
    type EvaluatedStep =
      | {
          readonly chunkKind: ChunkKind;
          readonly delimRef: string;
          readonly kind: 'chunk';
          readonly seqRef: string;
          readonly span: Span;
        }
      | {
          readonly keyTemp: string;
          readonly kind: 'dynamic';
          readonly seqTemp: string;
          readonly span: Span;
        }
      | { readonly kind: 'member'; readonly property: string }
      | { readonly kind: 'staticSeq'; readonly seq: string }
      | { readonly kind: 'staticText'; readonly value: string };

    const evaluated: EvaluatedStep[] = [];
    for (const step of stmt.target.steps) {
      if (step.kind === 'MemberStep') {
        evaluated.push({ kind: 'member', property: step.property });
        continue;
      }
      if (step.kind === 'PathStep') {
        this.fail(
          'not a container',
          'set writes Host Object properties and cannot use path access (at)',
          step.atSpan,
        );
      }
      if (step.kind === 'ChunkStep') {
        if (step.isSlice) {
          this.fail(
            'unsupported syntax',
            'chunk slice targets are not supported in set statements',
            step.bracketSpan,
          );
        }
        const idxExpr = step.index!;
        const stat = staticIndexInfo(idxExpr);
        let seqRef: string;
        if (stat !== null) {
          seqRef =
            stat.kind === 'nonneg'
              ? (stat.value + 1n).toString()
              : stat.value.toString();
        } else {
          const stepOverrides = new Map<CompactExpr, string>();
          this.prepareExpr(idxExpr, scope, indent, stepOverrides);
          const keyTemp = this.hoistIntoTemp(
            idxExpr,
            'idx',
            step.bracketSpan,
            scope,
            indent,
            stepOverrides,
          );
          const posTemp = scope.allocator.freshTemp('pos');
          this.writer.write(
            `${indent}if ${keyTemp} is a range then put ${keyTemp} + 0 into ${keyTemp}\n`,
            step.bracketSpan,
            true,
          );
          this.writer.write(
            `${indent}put (if ${keyTemp} is a number and ${keyTemp} >= 0 then ${keyTemp} + 1 else ${keyTemp}) into ${posTemp}\n`,
            step.bracketSpan,
            true,
          );
          seqRef = posTemp;
        }
        let delimRef = '';
        if (step.delimiter) {
          const dOverrides = new Map<CompactExpr, string>();
          this.prepareExpr(step.delimiter, scope, indent, dOverrides);
          delimRef =
            isTriviallyPure(step.delimiter) && !dOverrides.has(step.delimiter)
              ? this.emitAtomicExprText(step.delimiter, scope, dOverrides)
              : this.hoistIntoTemp(
                  step.delimiter,
                  'del',
                  step.delimiter.span,
                  scope,
                  indent,
                  dOverrides,
                );
        }
        evaluated.push({
          kind: 'chunk',
          chunkKind: step.chunkKind,
          seqRef,
          delimRef,
          span: step.bracketSpan,
        });
        continue;
      }
      const stat = staticIndexInfo(step.index);
      if (stat !== null) {
        const seq =
          stat.kind === 'nonneg'
            ? (stat.value + 1n).toString()
            : stat.value.toString();
        evaluated.push({ kind: 'staticSeq', seq });
        continue;
      }
      if (step.index.kind === 'StringExpr') {
        evaluated.push({ kind: 'staticText', value: step.index.value });
        continue;
      }
      const stepOverrides = new Map<CompactExpr, string>();
      this.prepareExpr(step.index, scope, indent, stepOverrides);
      const keyTemp = this.hoistIntoTemp(
        step.index,
        'idx',
        step.bracketSpan,
        scope,
        indent,
        stepOverrides,
      );
      const seqTemp = scope.allocator.freshTemp('pos');
      evaluated.push({
        kind: 'dynamic',
        keyTemp,
        seqTemp,
        span: step.bracketSpan,
      });
    }

    const valOverrides = new Map<CompactExpr, string>();
    this.prepareExpr(stmt.value, scope, indent, valOverrides);
    const valRef = this.hoistIntoTemp(
      stmt.value,
      'val',
      stmt.value.span,
      scope,
      indent,
      valOverrides,
    );

    const emitSteps = (
      idx: number,
      currentTarget: string,
      pad: string,
    ): void => {
      if (idx >= evaluated.length) {
        this.writer.write(
          `${pad}set ${currentTarget} to ${valRef}\n`,
          stmt.span,
        );
        return;
      }
      const step = evaluated[idx]!;
      if (step.kind === 'member') {
        emitSteps(
          idx + 1,
          this.appendSetMember(currentTarget, step.property),
          pad,
        );
        return;
      }
      if (step.kind === 'chunk') {
        const delim = step.delimRef ? ` delimited by ${step.delimRef}` : '';
        emitSteps(
          idx + 1,
          `${step.chunkKind} ${step.seqRef} of ${currentTarget}${delim}`,
          pad,
        );
        return;
      }
      if (step.kind === 'staticText') {
        emitSteps(
          idx + 1,
          `the ${encodeTalkString(step.value)} of ${currentTarget}`,
          pad,
        );
        return;
      }
      if (step.kind === 'staticSeq') {
        emitSteps(idx + 1, `item ${step.seq} of ${currentTarget}`, pad);
        return;
      }
      // Step 0 of `set` always targets a Host Object property (never a sequence),
      // so omit the `item` branch that the Core would reject as `not a container`.
      if (idx === 0) {
        emitSteps(1, `the (${step.keyTemp}) of ${currentTarget}`, pad);
        return;
      }
      const innerPad = `${pad}  `;
      this.writer.write(
        `${pad}if ${step.keyTemp} is a text then\n`,
        step.span,
        true,
      );
      emitSteps(idx + 1, `the (${step.keyTemp}) of ${currentTarget}`, innerPad);
      this.writer.write(`${pad}else\n`, step.span, true);
      this.writer.write(
        `${innerPad}if ${step.keyTemp} is a range then put ${step.keyTemp} + 0 into ${step.keyTemp}\n`,
        step.span,
        true,
      );
      this.writer.write(
        `${innerPad}if ${step.keyTemp} is a number and ${step.keyTemp} >= 0 then\n`,
        step.span,
        true,
      );
      this.writer.write(
        `${innerPad}  put ${step.keyTemp} + 1 into ${step.seqTemp}\n`,
        step.span,
        true,
      );
      this.writer.write(`${innerPad}else\n`, step.span, true);
      this.writer.write(
        `${innerPad}  put ${step.keyTemp} into ${step.seqTemp}\n`,
        step.span,
        true,
      );
      this.writer.write(`${innerPad}end if\n`, step.span, true);
      emitSteps(idx + 1, `item ${step.seqTemp} of ${currentTarget}`, innerPad);
      this.writer.write(`${pad}end if\n`, step.span, true);
    };

    emitSteps(0, rootName, indent);
  }

  private isNameRootedCallCallee(
    expr: CompactExpr,
    overrides: ReadonlyMap<CompactExpr, string>,
  ): boolean {
    if (overrides.has(expr)) {
      return true;
    }
    if (expr.kind === 'NameExpr') {
      return true;
    }
    if (expr.kind === 'MemberExpr' && !expr.optional) {
      return this.isNameRootedCallCallee(expr.target, overrides);
    }
    if (expr.kind === 'CallExpr') {
      return this.isNameRootedCallCallee(expr.callee, overrides);
    }
    return false;
  }

  private formatMemberChain(
    rootName: string,
    steps: readonly TargetStep[],
  ): string {
    let out = rootName;
    for (const step of steps) {
      if (step.kind === 'MemberStep') {
        out += `'s ${step.property}`;
      }
    }
    return out;
  }

  /** Emits a single-step mutation (`=`, `+=`, `-=`, `*=`, `/=`, `append`, `prepend`, `delete`) on `containerName`. */
  private emitSingleStepOp(
    containerName: string,
    step: TargetStep,
    keyRef: string,
    seqRef: string,
    mayBeRange: boolean,
    op:
      | {
          readonly kind: 'assign';
          readonly op: AssignStmt['op'];
          readonly valRef: string;
        }
      | {
          readonly kind: 'append' | 'prepend';
          readonly spread: boolean;
          readonly valRef: string;
        }
      | { readonly kind: 'delete' },
    knownKind: ReceiverKind,
    scope: BodyScope,
    indent: string,
    span: Span,
  ): void {
    const emitTargetOp = (targetRef: string, pad: string): void => {
      switch (op.kind) {
        case 'assign':
          switch (op.op) {
            case '=':
              this.writer.write(
                `${pad}put ${op.valRef} into ${targetRef}\n`,
                span,
              );
              break;
            case '+=':
              this.writer.write(
                `${pad}add ${op.valRef} to ${targetRef}\n`,
                span,
              );
              break;
            case '-=':
              this.writer.write(
                `${pad}subtract ${op.valRef} from ${targetRef}\n`,
                span,
              );
              break;
            case '*=':
              this.writer.write(
                `${pad}multiply ${targetRef} by ${op.valRef}\n`,
                span,
              );
              break;
            case '/=':
              this.writer.write(
                `${pad}divide ${targetRef} by ${op.valRef}\n`,
                span,
              );
              break;
          }
          break;
        case 'append':
          this.writer.write(
            `${pad}put ${op.spread ? '...' : ''}${op.valRef} after ${targetRef}\n`,
            span,
          );
          break;
        case 'prepend':
          this.writer.write(
            `${pad}put ${op.spread ? '...' : ''}${op.valRef} before ${targetRef}\n`,
            span,
          );
          break;
        case 'delete':
          this.writer.write(`${pad}delete ${targetRef}\n`, span);
          break;
      }
    };

    if (step.kind === 'MemberStep') {
      emitTargetOp(`${containerName}'s ${step.property}`, indent);
      return;
    }

    if (step.kind === 'PathStep') {
      emitTargetOp(`${containerName} at ${keyRef}`, indent);
      return;
    }

    if (step.kind === 'ChunkStep') {
      const delim = this.targetChunkDelims.get(step) ?? '';
      const delimClause = delim ? ` delimited by ${delim}` : '';
      if (!step.isSlice) {
        if (mayBeRange) {
          this.writer.write(
            `${indent}if ${keyRef} is a range then put ${keyRef} + 0 into ${keyRef}\n`,
            step.bracketSpan,
            true,
          );
        }
        emitTargetOp(
          `${step.chunkKind} ${seqRef} of ${containerName}${delimClause}`,
          indent,
        );
        return;
      }
      // Chunk slice write: normalize bounds against the chunk count and emit `<plural> (s+1)..e of <container>`.
      const plural = CHUNK_PLURAL[step.chunkKind];
      const sliceBounds = this.targetChunkSliceRefs.get(step)!;
      const { sTemp, eTemp } = this.emitChunkSliceBounds(
        containerName,
        plural,
        delimClause,
        sliceBounds,
        scope,
        indent,
        step.bracketSpan,
      );
      emitTargetOp(
        `${plural} (${sTemp} + 1)..${eTemp} of ${containerName}${delimClause}`,
        indent,
      );
      return;
    }

    if (knownKind === 'map') {
      emitTargetOp(`the (${keyRef}) of ${containerName}`, indent);
      return;
    }
    if (knownKind === 'text' || knownKind === 'list' || knownKind === 'range') {
      if (mayBeRange) {
        this.writer.write(
          `${indent}if ${keyRef} is a range then put ${keyRef} + 0 into ${keyRef}\n`,
          step.bracketSpan,
          true,
        );
      }
      const word = knownKind === 'text' ? 'character' : 'item';
      emitTargetOp(`${word} ${seqRef} of ${containerName}`, indent);
      return;
    }

    const innerIndent = `${indent}  `;
    this.writer.write(
      `${indent}if ${containerName} is a map then\n`,
      step.bracketSpan,
      true,
    );
    emitTargetOp(`the (${keyRef}) of ${containerName}`, innerIndent);
    this.writer.write(`${indent}else\n`, step.bracketSpan, true);
    if (mayBeRange) {
      this.writer.write(
        `${innerIndent}if ${keyRef} is a range then put ${keyRef} + 0 into ${keyRef}\n`,
        step.bracketSpan,
        true,
      );
    }
    this.writer.write(
      `${innerIndent}if ${containerName} is a text then\n`,
      step.bracketSpan,
      true,
    );
    emitTargetOp(`character ${seqRef} of ${containerName}`, `${innerIndent}  `);
    this.writer.write(
      `${innerIndent}else if ${containerName} is a bytes then\n`,
      step.bracketSpan,
      true,
    );
    emitTargetOp(`byte ${seqRef} of ${containerName}`, `${innerIndent}  `);
    this.writer.write(`${innerIndent}else\n`, step.bracketSpan, true);
    emitTargetOp(`item ${seqRef} of ${containerName}`, `${innerIndent}  `);
    this.writer.write(`${innerIndent}end if\n`, step.bracketSpan, true);
    this.writer.write(`${indent}end if\n`, step.bracketSpan, true);
  }

  /** Evaluates every IndexStep in `target` left-to-right into atomic key refs and precomputed sequence indexes. */
  private evalTargetKeys(
    target: AssignTarget,
    scope: BodyScope,
    indent: string,
    overrides: Map<CompactExpr, string>,
  ): {
    readonly keyRefs: readonly string[];
    readonly mayBeRanges: readonly boolean[];
    readonly seqRefs: readonly string[];
  } {
    const keyRefs: string[] = [];
    const seqRefs: string[] = [];
    const mayBeRanges: boolean[] = [];
    for (let i = 0; i < target.steps.length; i++) {
      const step = target.steps[i]!;
      if (step.kind === 'MemberStep') {
        keyRefs.push('');
        seqRefs.push('');
        mayBeRanges.push(false);
        continue;
      }
      if (step.kind === 'PathStep') {
        this.prepareExpr(step.path, scope, indent, overrides);
        const pathRef =
          isStaticPathExpr(step.path) && !overrides.has(step.path)
            ? emitStaticPathText(step.path)
            : isTriviallyPure(step.path) && !overrides.has(step.path)
              ? this.emitAtomicExprText(step.path, scope, overrides)
              : this.hoistIntoTemp(
                  step.path,
                  'path',
                  step.atSpan,
                  scope,
                  indent,
                  overrides,
                );
        keyRefs.push(pathRef);
        seqRefs.push('');
        mayBeRanges.push(false);
        continue;
      }
      if (step.kind === 'ChunkStep') {
        if (!step.isSlice) {
          const idxExpr = step.index!;
          this.prepareExpr(idxExpr, scope, indent, overrides);
          const stat = staticIndexInfo(idxExpr);
          const pureLiteral = isTriviallyPure(idxExpr) || stat !== null;
          const keyRef =
            pureLiteral && !overrides.has(idxExpr)
              ? this.emitAtomicExprText(idxExpr, scope, overrides)
              : this.hoistIntoTemp(
                  idxExpr,
                  'idx',
                  step.bracketSpan,
                  scope,
                  indent,
                  overrides,
                );
          let seqRef: string;
          if (stat !== null) {
            seqRef =
              stat.kind === 'nonneg'
                ? (stat.value + 1n).toString()
                : stat.value.toString();
          } else if (isNonNumericLiteral(idxExpr)) {
            seqRef = keyRef;
          } else {
            const seqTemp = scope.allocator.freshTemp('pos');
            this.writer.write(
              `${indent}put (if ${keyRef} is a number and ${keyRef} >= 0 then ${keyRef} + 1 else ${keyRef}) into ${seqTemp}\n`,
              step.bracketSpan,
              true,
            );
            seqRef = seqTemp;
          }
          if (step.delimiter) {
            this.prepareExpr(step.delimiter, scope, indent, overrides);
            const delimRef =
              isTriviallyPure(step.delimiter) && !overrides.has(step.delimiter)
                ? this.emitAtomicExprText(step.delimiter, scope, overrides)
                : this.hoistIntoTemp(
                    step.delimiter,
                    'del',
                    step.delimiter.span,
                    scope,
                    indent,
                    overrides,
                  );
            this.targetChunkDelims.set(step, delimRef);
          }
          keyRefs.push(keyRef);
          seqRefs.push(seqRef);
          mayBeRanges.push(!pureLiteral);
          continue;
        }
        // Chunk slice step.
        let startRef: string | undefined;
        let startStatic = false;
        if (step.start) {
          this.prepareExpr(step.start, scope, indent, overrides);
          const stat = staticIndexInfo(step.start);
          startStatic = stat !== null;
          startRef =
            stat !== null
              ? stat.value.toString()
              : this.hoistIntoTemp(
                  step.start,
                  's',
                  step.start.span,
                  scope,
                  indent,
                  overrides,
                );
        }
        let endRef: string | undefined;
        let endStatic = false;
        if (step.end) {
          this.prepareExpr(step.end, scope, indent, overrides);
          const stat = staticIndexInfo(step.end);
          endStatic = stat !== null;
          endRef =
            stat !== null
              ? stat.value.toString()
              : this.hoistIntoTemp(
                  step.end,
                  'e',
                  step.end.span,
                  scope,
                  indent,
                  overrides,
                );
        }
        if (step.delimiter) {
          this.prepareExpr(step.delimiter, scope, indent, overrides);
          const delimRef =
            isTriviallyPure(step.delimiter) && !overrides.has(step.delimiter)
              ? this.emitAtomicExprText(step.delimiter, scope, overrides)
              : this.hoistIntoTemp(
                  step.delimiter,
                  'del',
                  step.delimiter.span,
                  scope,
                  indent,
                  overrides,
                );
          this.targetChunkDelims.set(step, delimRef);
        }
        this.targetChunkSliceRefs.set(step, {
          ...(startRef !== undefined ? { startRef } : {}),
          startStatic,
          ...(endRef !== undefined ? { endRef } : {}),
          endStatic,
        });
        keyRefs.push('');
        seqRefs.push('');
        mayBeRanges.push(false);
        continue;
      }
      this.prepareExpr(step.index, scope, indent, overrides);
      const stat = staticIndexInfo(step.index);
      const pureLiteral = isTriviallyPure(step.index) || stat !== null;
      const keyRef =
        pureLiteral && !overrides.has(step.index)
          ? this.emitAtomicExprText(step.index, scope, overrides)
          : this.hoistIntoTemp(
              step.index,
              'key',
              step.bracketSpan,
              scope,
              indent,
              overrides,
            );
      let seqRef: string;
      if (stat !== null) {
        seqRef =
          stat.kind === 'nonneg'
            ? (stat.value + 1n).toString()
            : stat.value.toString();
      } else if (isNonNumericLiteral(step.index)) {
        seqRef = keyRef;
      } else {
        const seqTemp = scope.allocator.freshTemp('s');
        this.writer.write(
          `${indent}put (if ${keyRef} is a number and ${keyRef} >= 0 then ${keyRef} + 1 else ${keyRef}) into ${seqTemp}\n`,
          step.bracketSpan,
          true,
        );
        seqRef = seqTemp;
      }
      keyRefs.push(keyRef);
      seqRefs.push(seqRef);
      mayBeRanges.push(!pureLiteral);
    }
    return { keyRefs, seqRefs, mayBeRanges };
  }

  /** Emits a read of one step from `containerName` into `destTemp`. */
  private emitStepRead(
    containerName: string,
    step: TargetStep,
    keyRef: string,
    seqRef: string,
    mayBeRange: boolean,
    destTemp: string,
    scope: BodyScope,
    indent: string,
  ): void {
    if (step.kind === 'MemberStep') {
      this.writer.write(
        `${indent}put ${containerName}'s ${step.property} into ${destTemp}\n`,
        step.span,
        true,
      );
      return;
    }
    if (step.kind === 'PathStep') {
      this.writer.write(
        `${indent}put ${containerName} at ${keyRef} into ${destTemp}\n`,
        step.atSpan,
        true,
      );
      return;
    }
    if (step.kind === 'ChunkStep') {
      const delim = this.targetChunkDelims.get(step) ?? '';
      const delimClause = delim ? ` delimited by ${delim}` : '';
      if (!step.isSlice) {
        if (mayBeRange) {
          this.writer.write(
            `${indent}if ${keyRef} is a range then put ${keyRef} + 0 into ${keyRef}\n`,
            step.bracketSpan,
            true,
          );
        }
        this.writer.write(
          `${indent}put ${step.chunkKind} ${seqRef} of ${containerName}${delimClause} into ${destTemp}\n`,
          step.bracketSpan,
          true,
        );
        return;
      }
      const plural = CHUNK_PLURAL[step.chunkKind];
      const bounds = this.targetChunkSliceRefs.get(step)!;
      const { sTemp, eTemp } = this.emitChunkSliceBounds(
        containerName,
        plural,
        delimClause,
        bounds,
        scope,
        indent,
        step.bracketSpan,
      );
      this.writer.write(
        `${indent}put ${plural} (${sTemp} + 1)..${eTemp} of ${containerName}${delimClause} into ${destTemp}\n`,
        step.bracketSpan,
        true,
      );
      return;
    }
    const rangeBranch = mayBeRange
      ? `else if ${keyRef} is a range then ${keyRef} + 0 `
      : '';
    this.writer.write(
      `${indent}put (if ${containerName} is a map then the (${keyRef}) of ${containerName} ${rangeBranch}else if ${containerName} is a text then character ${seqRef} of ${containerName} else if ${containerName} is a bytes then byte ${seqRef} of ${containerName} else item ${seqRef} of ${containerName}) into ${destTemp}\n`,
      step.bracketSpan,
      true,
    );
  }

  /**
   * Shared multi-level container update: copies root into `_w0`, walks down to
   * the parent of the leaf, applies `leafOp`, rebuilds back up, and writes the
   * root once so any failure leaves the root unchanged.
   */
  private emitMultiLevelTargetOp(
    emittedRoot: string,
    target: AssignTarget,
    keyRefs: readonly string[],
    seqRefs: readonly string[],
    mayBeRanges: readonly boolean[],
    leafOp:
      | {
          readonly kind: 'assign';
          readonly op: AssignStmt['op'];
          readonly valRef: string;
        }
      | {
          readonly kind: 'append' | 'prepend';
          readonly spread: boolean;
          readonly valRef: string;
        },
    scope: BodyScope,
    indent: string,
    span: Span,
  ): void {
    const steps = target.steps;
    const wholes: string[] = [];
    for (let i = 0; i < steps.length; i++) {
      wholes.push(scope.allocator.freshTemp('w'));
    }
    this.writer.write(
      `${indent}put ${emittedRoot} into ${wholes[0]!}\n`,
      target.rootSpan,
      true,
    );
    for (let i = 0; i < steps.length - 1; i++) {
      this.emitStepRead(
        wholes[i]!,
        steps[i]!,
        keyRefs[i]!,
        seqRefs[i]!,
        mayBeRanges[i]!,
        wholes[i + 1]!,
        scope,
        indent,
      );
    }
    const last = steps.length - 1;
    this.emitSingleStepOp(
      wholes[last]!,
      steps[last]!,
      keyRefs[last]!,
      seqRefs[last]!,
      mayBeRanges[last]!,
      leafOp,
      'unknown',
      scope,
      indent,
      span,
    );
    for (let i = last - 1; i >= 0; i--) {
      this.emitSingleStepOp(
        wholes[i]!,
        steps[i]!,
        keyRefs[i]!,
        seqRefs[i]!,
        mayBeRanges[i]!,
        { kind: 'assign', op: '=', valRef: wholes[i + 1]! },
        'unknown',
        scope,
        indent,
        steps[i]!.span,
      );
    }
    this.writer.write(`${indent}put ${wholes[0]!} into ${emittedRoot}\n`, span);
  }

  private emitAssignStmt(
    stmt: AssignStmt,
    scope: BodyScope,
    indent: string,
  ): void {
    const emittedRoot = this.resolveName(stmt.target.root, scope);
    const steps = stmt.target.steps;

    // Fast path: bare variable or all-MemberStep chain (`user.address.city = v`).
    if (steps.length === 0 || isAllMemberSteps(steps)) {
      const overrides = new Map<CompactExpr, string>();
      this.prepareExpr(stmt.value, scope, indent, overrides);
      // Keep target-read timing uniform across +=, -=, *=, /=: evaluate the RHS
      // before reading a mutable `state` target (matching `add`/`subtract` and nested targets).
      if (
        (stmt.op === '*=' || stmt.op === '/=') &&
        this.stateNames.has(stmt.target.root) &&
        !isTriviallyPure(stmt.value) &&
        !overrides.has(stmt.value)
      ) {
        this.hoistIntoTemp(
          stmt.value,
          'val',
          stmt.value.span,
          scope,
          indent,
          overrides,
        );
      }
      const targetText =
        steps.length === 0
          ? emittedRoot
          : this.formatMemberChain(emittedRoot, steps);
      this.writer.write(indent);
      this.writer.withSpan(stmt.span, () => {
        switch (stmt.op) {
          case '=':
            this.writer.write('put ', stmt.opSpan);
            this.emitExpr(stmt.value, scope, indent, overrides);
            this.writer.write(' into ', stmt.opSpan);
            this.writer.write(targetText, stmt.target.span);
            break;
          case '+=':
            this.writer.write('add ', stmt.opSpan);
            this.emitExpr(stmt.value, scope, indent, overrides);
            this.writer.write(' to ', stmt.opSpan);
            this.writer.write(targetText, stmt.target.span);
            break;
          case '-=':
            this.writer.write('subtract ', stmt.opSpan);
            this.emitExpr(stmt.value, scope, indent, overrides);
            this.writer.write(' from ', stmt.opSpan);
            this.writer.write(targetText, stmt.target.span);
            break;
          case '*=':
            this.writer.write('multiply ', stmt.opSpan);
            this.writer.write(targetText, stmt.target.span);
            this.writer.write(' by ', stmt.opSpan);
            this.emitExpr(stmt.value, scope, indent, overrides);
            break;
          case '/=':
            this.writer.write('divide ', stmt.opSpan);
            this.writer.write(targetText, stmt.target.span);
            this.writer.write(' by ', stmt.opSpan);
            this.emitExpr(stmt.value, scope, indent, overrides);
            break;
        }
      });
      this.writer.write('\n');
      return;
    }

    // Evaluate all path keys left-to-right, THEN RHS value (exact source order).
    const overrides = new Map<CompactExpr, string>();
    const { keyRefs, seqRefs, mayBeRanges } = this.evalTargetKeys(
      stmt.target,
      scope,
      indent,
      overrides,
    );
    this.prepareExpr(stmt.value, scope, indent, overrides);
    const valRef =
      isTriviallyPure(stmt.value) && !overrides.has(stmt.value)
        ? this.emitAtomicExprText(stmt.value, scope, overrides)
        : this.hoistIntoTemp(
            stmt.value,
            'val',
            stmt.value.span,
            scope,
            indent,
            overrides,
          );

    // 1-level indexed write (`xs[k] = v`, `xs[k] += v`).
    if (steps.length === 1) {
      this.emitSingleStepOp(
        emittedRoot,
        steps[0]!,
        keyRefs[0]!,
        seqRefs[0]!,
        mayBeRanges[0]!,
        { kind: 'assign', op: stmt.op, valRef },
        scope.knownKinds.get(stmt.target.root) ?? 'unknown',
        scope,
        indent,
        stmt.span,
      );
      return;
    }

    this.emitMultiLevelTargetOp(
      emittedRoot,
      stmt.target,
      keyRefs,
      seqRefs,
      mayBeRanges,
      { kind: 'assign', op: stmt.op, valRef },
      scope,
      indent,
      stmt.span,
    );
  }

  private emitAppendPrependStmt(
    stmt: AppendStmt | PrependStmt,
    scope: BodyScope,
    indent: string,
  ): void {
    const opKind = stmt.kind === 'AppendStmt' ? 'append' : 'prepend';
    const talkDir = stmt.kind === 'AppendStmt' ? 'after' : 'before';
    const emittedRoot = this.resolveName(stmt.target.root, scope);
    const steps = stmt.target.steps;

    // Fast path: bare variable or all-MemberStep chain.
    if (steps.length === 0 || isAllMemberSteps(steps)) {
      const overrides = new Map<CompactExpr, string>();
      this.prepareExpr(stmt.value, scope, indent, overrides);
      const targetText =
        steps.length === 0
          ? emittedRoot
          : this.formatMemberChain(emittedRoot, steps);
      this.writer.write(indent);
      this.writer.withSpan(stmt.span, () => {
        this.writer.write('put ', stmt.keywordSpan);
        if (stmt.spread) {
          this.writer.write('...', stmt.spreadSpan);
        }
        this.emitExpr(stmt.value, scope, indent, overrides);
        this.writer.write(` ${talkDir} `, stmt.keywordSpan);
        this.writer.write(targetText, stmt.target.span);
      });
      this.writer.write('\n');
      return;
    }

    // Source order: `append <value> to <target>` evaluates <value> FIRST, then <target> indexes!
    const overrides = new Map<CompactExpr, string>();
    this.prepareExpr(stmt.value, scope, indent, overrides);
    const valRef =
      isTriviallyPure(stmt.value) && !overrides.has(stmt.value)
        ? this.emitAtomicExprText(stmt.value, scope, overrides)
        : this.hoistIntoTemp(
            stmt.value,
            'val',
            stmt.value.span,
            scope,
            indent,
            overrides,
          );
    const { keyRefs, seqRefs, mayBeRanges } = this.evalTargetKeys(
      stmt.target,
      scope,
      indent,
      overrides,
    );

    if (steps.length === 1) {
      this.emitSingleStepOp(
        emittedRoot,
        steps[0]!,
        keyRefs[0]!,
        seqRefs[0]!,
        mayBeRanges[0]!,
        { kind: opKind, spread: stmt.spread, valRef },
        scope.knownKinds.get(stmt.target.root) ?? 'unknown',
        scope,
        indent,
        stmt.span,
      );
      return;
    }

    this.emitMultiLevelTargetOp(
      emittedRoot,
      stmt.target,
      keyRefs,
      seqRefs,
      mayBeRanges,
      { kind: opKind, spread: stmt.spread, valRef },
      scope,
      indent,
      stmt.span,
    );
  }

  private emitDeleteStmt(
    stmt: DeleteStmt,
    scope: BodyScope,
    indent: string,
  ): void {
    const emittedRoot = this.resolveName(stmt.target.root, scope);
    const steps = stmt.target.steps;

    // Fast path: bare variable or all-MemberStep chain.
    if (steps.length === 0 || isAllMemberSteps(steps)) {
      const targetText =
        steps.length === 0
          ? emittedRoot
          : this.formatMemberChain(emittedRoot, steps);
      this.writer.write(indent);
      this.writer.withSpan(stmt.span, () => {
        this.writer.write('delete ', stmt.keywordSpan);
        this.writer.write(targetText, stmt.target.span);
      });
      this.writer.write('\n');
      return;
    }

    const overrides = new Map<CompactExpr, string>();
    const { keyRefs, seqRefs, mayBeRanges } = this.evalTargetKeys(
      stmt.target,
      scope,
      indent,
      overrides,
    );

    if (steps.length === 1) {
      this.emitSingleStepOp(
        emittedRoot,
        steps[0]!,
        keyRefs[0]!,
        seqRefs[0]!,
        mayBeRanges[0]!,
        { kind: 'delete' },
        scope.knownKinds.get(stmt.target.root) ?? 'unknown',
        scope,
        indent,
        stmt.span,
      );
      return;
    }

    // Multi-level delete: test each ancestor level first (missing key or out-of-range
    // index leaves root untouched without error; wrong kind still raises).
    const wholes: string[] = [];
    for (let i = 0; i < steps.length; i++) {
      wholes.push(scope.allocator.freshTemp('w'));
    }
    const okTemp = scope.allocator.freshTemp('ok');
    this.writer.write(`${indent}put true into ${okTemp}\n`, stmt.span, true);
    this.writer.write(
      `${indent}put ${emittedRoot} into ${wholes[0]!}\n`,
      stmt.target.rootSpan,
      true,
    );

    for (let i = 0; i < steps.length - 1; i++) {
      const step = steps[i]!;
      const cur = wholes[i]!;
      const next = wholes[i + 1]!;
      const pad = `${indent}  `;
      this.writer.write(`${indent}if ${okTemp} then\n`, step.span, true);
      if (step.kind === 'MemberStep') {
        const keyLit = encodeTalkString(step.property);
        this.writer.write(
          `${pad}if ${cur} is a map and not (${keyLit} is in ${cur}) then\n`,
          step.span,
          true,
        );
        this.writer.write(
          `${pad}  put false into ${okTemp}\n`,
          step.span,
          true,
        );
        this.writer.write(`${pad}else\n`, step.span, true);
        this.writer.write(
          `${pad}  put ${cur}'s ${step.property} into ${next}\n`,
          step.span,
          true,
        );
        this.writer.write(`${pad}end if\n`, step.span, true);
      } else if (step.kind === 'ChunkStep') {
        if (!step.isSlice) {
          const plural = CHUNK_PLURAL[step.chunkKind];
          const delim = this.targetChunkDelims.get(step) ?? '';
          const delimClause = delim ? ` delimited by ${delim}` : '';
          const lenTemp = scope.allocator.freshTemp('len');
          const normTemp = scope.allocator.freshTemp('norm');
          const kRef = keyRefs[i]!;
          const sRef = seqRefs[i]!;
          const mayBeRange = mayBeRanges[i]!;
          if (mayBeRange) {
            this.writer.write(
              `${pad}if ${kRef} is a range then put ${kRef} + 0 into ${kRef}\n`,
              step.bracketSpan,
              true,
            );
          }
          this.writer.write(
            `${pad}put the length of (the ${plural} of ${cur}${delimClause}) into ${lenTemp}\n`,
            step.bracketSpan,
            true,
          );
          this.writer.write(
            `${pad}put (if ${sRef} < 0 then ${sRef} + ${lenTemp} + 1 else ${sRef}) into ${normTemp}\n`,
            step.bracketSpan,
            true,
          );
          this.writer.write(
            `${pad}if ${normTemp} < 1 or ${normTemp} > ${lenTemp} then\n`,
            step.bracketSpan,
            true,
          );
          this.writer.write(
            `${pad}  put false into ${okTemp}\n`,
            step.bracketSpan,
            true,
          );
          this.writer.write(`${pad}else\n`, step.bracketSpan, true);
          this.emitStepRead(
            cur,
            step,
            kRef,
            sRef,
            false,
            next,
            scope,
            `${pad}  `,
          );
          this.writer.write(`${pad}end if\n`, step.bracketSpan, true);
        } else {
          const plural = CHUNK_PLURAL[step.chunkKind];
          const delim = this.targetChunkDelims.get(step) ?? '';
          const delimClause = delim ? ` delimited by ${delim}` : '';
          const bounds = this.targetChunkSliceRefs.get(step)!;
          const { sTemp, eTemp } = this.emitChunkSliceBounds(
            cur,
            plural,
            delimClause,
            bounds,
            scope,
            pad,
            step.bracketSpan,
          );
          this.writer.write(
            `${pad}if ${eTemp} <= ${sTemp} then\n`,
            step.bracketSpan,
            true,
          );
          this.writer.write(
            `${pad}  put false into ${okTemp}\n`,
            step.bracketSpan,
            true,
          );
          this.writer.write(`${pad}else\n`, step.bracketSpan, true);
          this.writer.write(
            `${pad}  put ${plural} (${sTemp} + 1)..${eTemp} of ${cur}${delimClause} into ${next}\n`,
            step.bracketSpan,
            true,
          );
          this.writer.write(`${pad}end if\n`, step.bracketSpan, true);
        }
      } else if (step.kind === 'PathStep') {
        this.emitStepRead(
          cur,
          step,
          keyRefs[i]!,
          seqRefs[i]!,
          mayBeRanges[i]!,
          next,
          scope,
          pad,
        );
      } else {
        const kRef = keyRefs[i]!;
        const sRef = seqRefs[i]!;
        const mayBeRange = mayBeRanges[i]!;
        const lenTemp = scope.allocator.freshTemp('len');
        const normTemp = scope.allocator.freshTemp('norm');
        this.writer.write(
          `${pad}if ${cur} is a map then\n`,
          step.bracketSpan,
          true,
        );
        this.writer.write(
          `${pad}  if ${kRef} is a text and not (${kRef} is in ${cur}) then\n`,
          step.bracketSpan,
          true,
        );
        this.writer.write(
          `${pad}    put false into ${okTemp}\n`,
          step.bracketSpan,
          true,
        );
        this.writer.write(`${pad}  else\n`, step.bracketSpan, true);
        this.writer.write(
          `${pad}    put the (${kRef}) of ${cur} into ${next}\n`,
          step.bracketSpan,
          true,
        );
        this.writer.write(`${pad}  end if\n`, step.bracketSpan, true);
        this.writer.write(
          `${pad}else if ${cur} is a list or ${cur} is a text or ${cur} is a bytes then\n`,
          step.bracketSpan,
          true,
        );
        this.writer.write(
          `${pad}  if ${kRef} is an integer then\n`,
          step.bracketSpan,
          true,
        );
        this.writer.write(
          `${pad}    put the length of ${cur} into ${lenTemp}\n`,
          step.bracketSpan,
          true,
        );
        this.writer.write(
          `${pad}    put (if ${kRef} < 0 then ${kRef} + ${lenTemp} else ${kRef}) into ${normTemp}\n`,
          step.bracketSpan,
          true,
        );
        this.writer.write(
          `${pad}    if ${normTemp} < 0 or ${normTemp} >= ${lenTemp} then\n`,
          step.bracketSpan,
          true,
        );
        this.writer.write(
          `${pad}      put false into ${okTemp}\n`,
          step.bracketSpan,
          true,
        );
        this.writer.write(`${pad}    else\n`, step.bracketSpan, true);
        this.emitStepRead(
          cur,
          step,
          kRef,
          sRef,
          mayBeRange,
          next,
          scope,
          `${pad}      `,
        );
        this.writer.write(`${pad}    end if\n`, step.bracketSpan, true);
        this.writer.write(`${pad}  else\n`, step.bracketSpan, true);
        this.emitStepRead(
          cur,
          step,
          kRef,
          sRef,
          mayBeRange,
          next,
          scope,
          `${pad}    `,
        );
        this.writer.write(`${pad}  end if\n`, step.bracketSpan, true);
        this.writer.write(`${pad}else\n`, step.bracketSpan, true);
        if (mayBeRange) {
          this.writer.write(
            `${pad}  if ${kRef} is a range then put ${kRef} + 0 into ${kRef}\n`,
            step.bracketSpan,
            true,
          );
        }
        // Non-container ancestor (e.g. nothing, number, range, path): raise wrong kind via delete.
        this.writer.write(
          `${pad}  delete item ${sRef} of ${cur}\n`,
          step.bracketSpan,
          true,
        );
        this.writer.write(`${pad}end if\n`, step.bracketSpan, true);
      }
      this.writer.write(`${indent}end if\n`, step.span, true);
    }

    const last = steps.length - 1;
    const innerIndent = `${indent}  `;
    this.writer.write(`${indent}if ${okTemp} then\n`, stmt.span, true);
    this.emitSingleStepOp(
      wholes[last]!,
      steps[last]!,
      keyRefs[last]!,
      seqRefs[last]!,
      mayBeRanges[last]!,
      { kind: 'delete' },
      'unknown',
      scope,
      innerIndent,
      stmt.span,
    );
    for (let i = last - 1; i >= 0; i--) {
      this.emitSingleStepOp(
        wholes[i]!,
        steps[i]!,
        keyRefs[i]!,
        seqRefs[i]!,
        mayBeRanges[i]!,
        { kind: 'assign', op: '=', valRef: wholes[i + 1]! },
        'unknown',
        scope,
        innerIndent,
        steps[i]!.span,
      );
    }
    this.writer.write(
      `${innerIndent}put ${wholes[0]!} into ${emittedRoot}\n`,
      stmt.span,
    );
    this.writer.write(`${indent}end if\n`, stmt.span, true);
  }

  private emitLetStmt(stmt: LetStmt, scope: BodyScope, indent: string): void {
    const overrides = new Map<CompactExpr, string>();
    this.prepareExpr(stmt.value, scope, indent, overrides);
    this.writer.write(indent);
    this.writer.withSpan(stmt.span, () => {
      this.writer.write('let ', stmt.keywordSpan);
      this.emitPattern(stmt.pattern, scope);
      this.writer.write(' be ', stmt.keywordSpan);
      this.emitExpr(stmt.value, scope, indent, overrides);
    });
    this.writer.write('\n');
  }

  private emitMatchStmt(
    stmt: MatchStmt,
    scope: BodyScope,
    indent: string,
  ): void {
    const overrides = new Map<CompactExpr, string>();
    this.prepareExpr(stmt.subject, scope, indent, overrides);
    this.writer.write(indent);
    this.writer.withSpan(stmt.span, () => {
      this.writer.write('match ', stmt.keywordSpan);
      this.emitExpr(stmt.subject, scope, indent, overrides);
      if (stmt.ignoringCase) {
        this.writer.write(' ignoring case', stmt.keywordSpan);
      }
    });
    this.writer.write('\n');

    const armIndent = `${indent}  `;
    const bodyIndent = `${indent}    `;
    for (let i = 0; i < stmt.arms.length; i++) {
      const arm = stmt.arms[i]!;
      const isTrailingElse =
        i === stmt.arms.length - 1 &&
        !arm.contains &&
        !arm.guard &&
        arm.pattern.kind === 'WildcardPattern';
      if (isTrailingElse) {
        this.writer.write(`${armIndent}else\n`, arm.span);
      } else {
        this.writer.write(armIndent);
        this.writer.withSpan(arm.span, () => {
          this.writer.write('when ', arm.span);
          if (arm.contains) {
            this.writer.write('contains ', arm.span);
          }
          this.emitPattern(arm.pattern, scope);
          if (arm.guard) {
            if (!this.exprCanInlineInGuard(arm.guard, scope)) {
              this.fail(
                'unsupported syntax',
                'guard expressions cannot contain slices, ask expressions, or dynamic subscripts requiring temporary statements',
                arm.guard.span,
              );
            }
            this.writer.write(' where ');
            this.emitExpr(arm.guard, scope, armIndent, new Map());
          }
          this.writer.write(' then', arm.arrowSpan);
        });
        this.writer.write('\n');
      }
      for (const inner of arm.body) {
        this.emitStatement(inner, scope, bodyIndent);
      }
    }
    this.writer.write(`${indent}end match\n`, stmt.closeBraceSpan);
  }

  private emitReplaceReplacement(
    replacement: CompactExpr,
    scope: BodyScope,
    indent: string,
    inExpr = false,
  ): void {
    if (!this.exprNeedsPrep(replacement, scope)) {
      const wrap =
        isWholeExprKind(replacement) ||
        (inExpr &&
          (replacement.kind === 'IsExpr' ||
            replacement.kind === 'CanBeExpr' ||
            replacement.kind === 'MatchesExpr' ||
            (replacement.kind === 'UnaryExpr' && replacement.op === '!') ||
            (replacement.kind === 'BinaryExpr' &&
              COMPACT_PRECEDENCE[replacement.op] < 6))) ||
        (replacement.kind === 'BinaryExpr' && replacement.op === '??');
      if (wrap) {
        this.writer.write('(');
      }
      this.emitExpr(replacement, scope, indent, new Map());
      if (wrap) {
        this.writer.write(')');
      }
      return;
    }
    // Wrap replacement requiring prep in a zero-arg IIFE so captures bound by
    // `replace` remain in scope for each match.
    const innerIndent = `${indent}  `;
    this.writer.write('(given\n', replacement.span, true);
    const repOverrides = new Map<CompactExpr, string>();
    this.prepareExpr(replacement, scope, innerIndent, repOverrides);
    this.writer.write(innerIndent);
    this.writer.withSpan(replacement.span, () => {
      this.writer.write('return ', replacement.span, true);
      this.emitExpr(replacement, scope, innerIndent, repOverrides);
    });
    this.writer.write('\n');
    this.writer.write(`${indent}end given)()`, replacement.span, true);
  }

  private emitReplaceStmt(
    stmt: ReplaceStmt,
    scope: BodyScope,
    indent: string,
  ): void {
    const emittedRoot = this.resolveName(stmt.target.root, scope);
    const steps = stmt.target.steps;
    const overrides = new Map<CompactExpr, string>();
    this.prepareExpr(stmt.pattern, scope, indent, overrides);

    if (steps.length === 0 || isAllMemberSteps(steps)) {
      const targetText =
        steps.length === 0
          ? emittedRoot
          : this.formatMemberChain(emittedRoot, steps);
      this.writer.write(indent);
      this.writer.withSpan(stmt.span, () => {
        this.writer.write(
          stmt.first ? 'replace first ' : 'replace ',
          stmt.keywordSpan,
        );
        this.emitExpr(stmt.pattern, scope, indent, overrides);
        this.writer.write(' in ', stmt.keywordSpan);
        this.writer.write(targetText, stmt.target.span);
        this.writer.write(' with ', stmt.keywordSpan);
        this.emitReplaceReplacement(stmt.replacement, scope, indent);
        if (stmt.ignoringCase) {
          this.writer.write(' ignoring case', stmt.keywordSpan);
        }
      });
      this.writer.write('\n');
      return;
    }

    // Indexed / chunk / path target: evaluate pattern splices or non-literal
    // pattern first (source order), then target keys, read leaf into temp,
    // apply replace to the temp, then write back once to the root.
    if (stmt.pattern.kind === 'TextPatternExpr') {
      this.hoistTextPatternSplices(stmt.pattern, scope, indent, overrides);
    } else if (!isTriviallyPure(stmt.pattern) && !overrides.has(stmt.pattern)) {
      this.hoistIntoTemp(
        stmt.pattern,
        'pat',
        stmt.pattern.span,
        scope,
        indent,
        overrides,
      );
    }
    const { keyRefs, seqRefs, mayBeRanges } = this.evalTargetKeys(
      stmt.target,
      scope,
      indent,
      overrides,
    );
    const wholes: string[] = [];
    for (let i = 0; i <= steps.length; i++) {
      wholes.push(scope.allocator.freshTemp('w'));
    }
    this.writer.write(
      `${indent}put ${emittedRoot} into ${wholes[0]!}\n`,
      stmt.target.rootSpan,
      true,
    );
    for (let i = 0; i < steps.length; i++) {
      this.emitStepRead(
        wholes[i]!,
        steps[i]!,
        keyRefs[i]!,
        seqRefs[i]!,
        mayBeRanges[i]!,
        wholes[i + 1]!,
        scope,
        indent,
      );
    }
    const leafTemp = wholes[steps.length]!;
    this.writer.write(indent);
    this.writer.withSpan(stmt.span, () => {
      this.writer.write(
        stmt.first ? 'replace first ' : 'replace ',
        stmt.keywordSpan,
      );
      this.emitExpr(stmt.pattern, scope, indent, overrides);
      this.writer.write(` in ${leafTemp} with `, stmt.keywordSpan);
      this.emitReplaceReplacement(stmt.replacement, scope, indent);
      if (stmt.ignoringCase) {
        this.writer.write(' ignoring case', stmt.keywordSpan);
      }
    });
    this.writer.write('\n');
    for (let i = steps.length - 1; i >= 0; i--) {
      this.emitSingleStepOp(
        wholes[i]!,
        steps[i]!,
        keyRefs[i]!,
        seqRefs[i]!,
        mayBeRanges[i]!,
        { kind: 'assign', op: '=', valRef: wholes[i + 1]! },
        'unknown',
        scope,
        indent,
        steps[i]!.span,
      );
    }
    this.writer.write(
      `${indent}put ${wholes[0]!} into ${emittedRoot}\n`,
      stmt.span,
    );
  }

  private emitForBinding(binding: ForStmt['binding'], scope: BodyScope): void {
    if (binding.kind === 'IdentBinding') {
      this.writer.write(this.resolveName(binding.name, scope), binding.span);
      return;
    }
    this.writer.write('{', binding.span);
    for (let i = 0; i < binding.fields.length; i++) {
      if (i > 0) {
        this.writer.write(', ');
      }
      const field = binding.fields[i]!;
      const resolvedBind = this.resolveName(field.binding, scope);
      if (
        field.shorthand &&
        resolvedBind === field.key &&
        isPlainKey(field.key)
      ) {
        this.writer.write(field.key, field.keySpan);
      } else {
        const keyText = isPlainKey(field.key)
          ? field.key
          : encodeTalkString(field.key);
        this.writer.write(keyText, field.keySpan);
        this.writer.write(': ');
        this.writer.write(resolvedBind, field.bindingSpan);
      }
    }
    this.writer.write('}', binding.span);
  }

  private prepareCollectingCheck(
    collecting: CollectingClause | undefined,
    scope: BodyScope,
    indent: string,
    headHasPrep: boolean,
  ): string | undefined {
    if (!collecting) {
      return undefined;
    }
    if (this.stateAndConstNames.has(collecting.target)) {
      this.fail(
        'name clash',
        `collecting target '${collecting.target}' clashes with a top-level declaration`,
        collecting.targetSpan,
      );
    }
    if (headHasPrep) {
      this.writer.write(
        `${indent}put [] into ${this.resolveName(collecting.target, scope)}\n`,
        collecting.targetSpan,
        true,
      );
    }
    return this.exprNeedsPrep(collecting.expr, scope)
      ? scope.allocator.freshTemp('col')
      : undefined;
  }

  private emitCollectingHead(
    collecting: CollectingClause | undefined,
    collectTemp: string | undefined,
    scope: BodyScope,
    indent: string,
  ): void {
    if (!collecting) {
      return;
    }
    this.writer.write(' collecting ', collecting.keywordSpan);
    if (collectTemp !== undefined) {
      this.writer.write(collectTemp, collecting.expr.span, true);
    } else {
      this.emitExpr(collecting.expr, scope, indent, new Map());
    }
    this.writer.write(' into ', collecting.keywordSpan);
    this.writer.write(
      this.resolveName(collecting.target, scope),
      collecting.targetSpan,
    );
  }

  private emitCollectingTail(
    collecting: CollectingClause | undefined,
    collectTemp: string | undefined,
    scope: BodyScope,
    bodyIndent: string,
  ): void {
    if (!collecting || collectTemp === undefined) {
      return;
    }
    const overrides = new Map<CompactExpr, string>();
    this.prepareExpr(collecting.expr, scope, bodyIndent, overrides);
    this.writer.write(bodyIndent);
    this.writer.withSpan(collecting.expr.span, () => {
      this.writer.write('put ', collecting.expr.span, true);
      this.emitExpr(collecting.expr, scope, bodyIndent, overrides);
      this.writer.write(` into ${collectTemp}`, collecting.expr.span, true);
    });
    this.writer.write('\n');
  }

  private emitIfStmt(stmt: IfStmt, scope: BodyScope, indent: string): void {
    const emitChain = (branchIdx: number, pad: string): void => {
      const branch = stmt.branches[branchIdx]!;
      const overrides = new Map<CompactExpr, string>();
      this.prepareExpr(branch.cond, scope, pad, overrides);
      this.writer.write(pad);
      this.writer.withSpan(branch.span, () => {
        this.writer.write('if ', branch.keywordSpan);
        this.emitExpr(branch.cond, scope, pad, overrides);
        this.writer.write(' then', branch.keywordSpan);
      });
      this.writer.write('\n');
      for (const inner of branch.body) {
        this.emitStatement(inner, scope, `${pad}  `);
      }

      // Emit subsequent `else if` branches inline when their condition needs no prep;
      // otherwise nest inside `else` so later conditions only evaluate if earlier ones were false.
      let idx = branchIdx + 1;
      while (idx < stmt.branches.length) {
        const nextBranch = stmt.branches[idx]!;
        if (this.exprNeedsPrep(nextBranch.cond, scope)) {
          this.writer.write(`${pad}else\n`, nextBranch.keywordSpan);
          emitChain(idx, `${pad}  `);
          this.writer.write(`${pad}end if\n`, stmt.closeBraceSpan);
          return;
        }
        this.writer.write(pad);
        this.writer.withSpan(nextBranch.span, () => {
          this.writer.write('else if ', nextBranch.keywordSpan);
          this.emitExpr(nextBranch.cond, scope, pad, new Map());
          this.writer.write(' then', nextBranch.keywordSpan);
        });
        this.writer.write('\n');
        for (const inner of nextBranch.body) {
          this.emitStatement(inner, scope, `${pad}  `);
        }
        idx++;
      }

      if (stmt.elseBody !== undefined) {
        this.writer.write(`${pad}else\n`, stmt.elseKeywordSpan);
        for (const inner of stmt.elseBody) {
          this.emitStatement(inner, scope, `${pad}  `);
        }
      }
      this.writer.write(`${pad}end if\n`, stmt.closeBraceSpan);
    };

    emitChain(0, indent);
  }

  private emitForStmt(stmt: ForStmt, scope: BodyScope, indent: string): void {
    if (
      stmt.indexBinding &&
      this.stateAndConstNames.has(stmt.indexBinding.name)
    ) {
      this.fail(
        'name clash',
        `loop index binding '${stmt.indexBinding.name}' clashes with a top-level declaration`,
        stmt.indexBinding.span,
      );
    }

    const overrides = new Map<CompactExpr, string>();
    const iterNeeds = this.exprNeedsPrep(stmt.iterable, scope);
    const stepNeeds = stmt.step ? this.exprNeedsPrep(stmt.step, scope) : false;
    if (stmt.counting && (iterNeeds || stepNeeds)) {
      if (this.stateAndConstNames.has(stmt.counting.name)) {
        this.fail(
          'name clash',
          `counting target '${stmt.counting.name}' clashes with a top-level declaration`,
          stmt.counting.span,
        );
      }
      this.writer.write(
        `${indent}put 0 into ${this.resolveName(stmt.counting.name, scope)}\n`,
        stmt.counting.span,
        true,
      );
    }
    const collectTemp = this.prepareCollectingCheck(
      stmt.collecting,
      scope,
      indent,
      iterNeeds || stepNeeds,
    );
    this.prepareExpr(stmt.iterable, scope, indent, overrides);
    if (stepNeeds && !isTriviallyPure(stmt.iterable)) {
      this.hoistIntoTemp(
        stmt.iterable,
        'iter',
        stmt.iterable.span,
        scope,
        indent,
        overrides,
      );
    }
    if (stmt.step) {
      this.prepareExpr(stmt.step, scope, indent, overrides);
    }

    const counterName = stmt.counting
      ? this.resolveName(stmt.counting.name, scope)
      : stmt.indexBinding
        ? scope.allocator.freshTemp('i', false)
        : undefined;

    this.writer.write(indent);
    this.writer.withSpan(stmt.span, () => {
      this.writer.write('repeat for each ', stmt.keywordSpan);
      this.emitForBinding(stmt.binding, scope);
      this.writer.write(' in ', stmt.keywordSpan);
      this.emitExpr(stmt.iterable, scope, indent, overrides);
      if (stmt.step) {
        this.writer.write(' by ', stmt.step.span);
        this.emitExpr(stmt.step, scope, indent, overrides);
      }
      if (counterName !== undefined) {
        this.writer.write(
          ` counting ${counterName}`,
          stmt.counting ? stmt.counting.span : stmt.indexBinding!.span,
          !stmt.counting,
        );
      }
      this.emitCollectingHead(stmt.collecting, collectTemp, scope, indent);
    });
    this.writer.write('\n');

    const bodyIndent = `${indent}  `;
    if (stmt.indexBinding && counterName !== undefined) {
      const idxName = this.resolveName(stmt.indexBinding.name, scope);
      this.writer.write(
        `${bodyIndent}put ${counterName} - 1 into ${idxName}\n`,
        stmt.indexBinding.span,
        true,
      );
    }
    for (const inner of stmt.body) {
      this.emitStatement(inner, scope, bodyIndent);
    }
    this.emitCollectingTail(stmt.collecting, collectTemp, scope, bodyIndent);
    this.writer.write(`${indent}end repeat\n`, stmt.closeBraceSpan);
  }

  private emitWhileOrUntilStmt(
    stmt: WhileStmt | UntilStmt,
    scope: BodyScope,
    indent: string,
  ): void {
    const keyword = stmt.kind === 'WhileStmt' ? 'while' : 'until';
    const collectTemp = this.prepareCollectingCheck(
      stmt.collecting,
      scope,
      indent,
      false,
    );
    if (!this.exprNeedsPrep(stmt.cond, scope)) {
      this.writer.write(indent);
      this.writer.withSpan(stmt.span, () => {
        this.writer.write(`repeat ${keyword} `, stmt.keywordSpan);
        this.emitExpr(stmt.cond, scope, indent, new Map());
        if (stmt.counting) {
          this.writer.write(
            ` counting ${this.resolveName(stmt.counting.name, scope)}`,
            stmt.counting.span,
          );
        }
        this.emitCollectingHead(stmt.collecting, collectTemp, scope, indent);
      });
      this.writer.write('\n');
      const bodyIndent = `${indent}  `;
      for (const inner of stmt.body) {
        this.emitStatement(inner, scope, bodyIndent);
      }
      this.emitCollectingTail(stmt.collecting, collectTemp, scope, bodyIndent);
      this.writer.write(`${indent}end repeat\n`, stmt.closeBraceSpan);
      return;
    }

    // Condition requires per-iteration prep statements: lower to `repeat forever`
    // with pre-test exit so prep runs fresh on every pass.
    let manualCount: string | undefined;
    if (stmt.counting) {
      if (this.stateAndConstNames.has(stmt.counting.name)) {
        this.fail(
          'name clash',
          `counting target '${stmt.counting.name}' clashes with a top-level declaration`,
          stmt.counting.span,
        );
      }
      if (stmtsWriteName(stmt.body, stmt.counting.name)) {
        this.fail(
          'name clash',
          `cannot write to counting variable '${stmt.counting.name}' inside its loop`,
          stmt.counting.span,
        );
      }
      manualCount = this.resolveName(stmt.counting.name, scope);
      this.writer.write(
        `${indent}put 0 into ${manualCount}\n`,
        stmt.counting.span,
        true,
      );
    }

    const bodyIndent = `${indent}  `;
    this.writer.write(indent);
    this.writer.withSpan(
      stmt.span,
      () => {
        this.writer.write('repeat forever', stmt.keywordSpan, true);
        this.emitCollectingHead(stmt.collecting, collectTemp, scope, indent);
      },
      true,
    );
    this.writer.write('\n');
    const overrides = new Map<CompactExpr, string>();
    this.prepareExpr(stmt.cond, scope, bodyIndent, overrides);
    this.writer.write(bodyIndent);
    this.writer.withSpan(
      stmt.cond.span,
      () => {
        if (stmt.kind === 'WhileStmt') {
          this.writer.write('if not (', stmt.keywordSpan, true);
          this.emitExpr(stmt.cond, scope, bodyIndent, overrides);
          this.writer.write(') then exit repeat', stmt.keywordSpan, true);
        } else {
          this.writer.write('if ', stmt.keywordSpan, true);
          this.emitExpr(stmt.cond, scope, bodyIndent, overrides);
          this.writer.write(' then exit repeat', stmt.keywordSpan, true);
        }
      },
      true,
    );
    this.writer.write('\n');
    if (manualCount !== undefined) {
      this.writer.write(
        `${bodyIndent}add 1 to ${manualCount}\n`,
        stmt.counting!.span,
        true,
      );
    }
    for (const inner of stmt.body) {
      this.emitStatement(inner, scope, bodyIndent);
    }
    this.emitCollectingTail(stmt.collecting, collectTemp, scope, bodyIndent);
    this.writer.write(`${indent}end repeat\n`, stmt.closeBraceSpan);
  }

  private emitExpr(
    expr: CompactExpr,
    scope: BodyScope,
    indent: string,
    overrides: ReadonlyMap<CompactExpr, string>,
    skipOverrideFor?: CompactExpr,
  ): void {
    if (expr !== skipOverrideFor) {
      const tempName = overrides.get(expr);
      if (tempName !== undefined) {
        this.writer.write(tempName, expr.span, true);
        return;
      }
    }
    switch (expr.kind) {
      case 'NameExpr': {
        const resolved = this.resolveName(expr.name, scope);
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
          this.withInCallArg(false, () => {
            for (const part of expr.parts) {
              if (part.kind === 'text') {
                this.writer.write(escapeTalkBacktick(part.value), part.span);
              } else {
                this.writer.write('${', part.span);
                this.emitExpr(part.expr, scope, indent, overrides);
                this.writer.write('}', part.span);
              }
            }
          });
          this.writer.write('`', expr.span);
        });
        return;
      }
      case 'ListExpr': {
        this.writer.withSpan(expr.span, () => {
          this.writer.write('[', expr.span);
          this.withInCallArg(false, () => {
            for (let i = 0; i < expr.elements.length; i++) {
              if (i > 0) {
                this.writer.write(', ');
              }
              const item = expr.elements[i]!;
              if (item.spread) {
                this.writer.write('...', item.spreadSpan);
              }
              this.emitExpr(item.expr, scope, indent, overrides);
            }
          });
          this.writer.write(']', expr.span);
        });
        return;
      }
      case 'MapExpr': {
        this.writer.withSpan(expr.span, () => {
          this.writer.write('{', expr.span);
          this.withInCallArg(false, () => {
            for (let i = 0; i < expr.entries.length; i++) {
              if (i > 0) {
                this.writer.write(', ');
              }
              const entry = expr.entries[i]!;
              if (entry.kind === 'spread') {
                this.writer.write('...', entry.spreadSpan);
                this.emitExpr(entry.expr, scope, indent, overrides);
                continue;
              }
              const resolvedValName =
                entry.shorthand &&
                entry.value.kind === 'NameExpr' &&
                !overrides.has(entry.value)
                  ? this.resolveName(entry.value.name, scope)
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
                this.emitExpr(entry.value, scope, indent, overrides);
              }
            }
          });
          this.writer.write('}', expr.span);
        });
        return;
      }
      case 'ParenExpr': {
        this.writer.withSpan(expr.span, () => {
          this.writer.write('(');
          this.withInCallArg(false, () => {
            this.emitExpr(expr.expr, scope, indent, overrides);
          });
          this.writer.write(')');
        });
        return;
      }
      case 'UnaryExpr': {
        this.writer.withSpan(expr.span, () => {
          if (expr.op === '-') {
            this.writer.write('-', expr.opSpan);
            const needParens =
              !overrides.has(expr.operand) &&
              (expr.operand.kind === 'BinaryExpr' ||
                expr.operand.kind === 'RangeExpr' ||
                expr.operand.kind === 'UnaryExpr' ||
                expr.operand.kind === 'IndexExpr' ||
                expr.operand.kind === 'MemberExpr' ||
                expr.operand.kind === 'ChunkExpr' ||
                expr.operand.kind === 'PathAccessExpr' ||
                expr.operand.kind === 'AsExpr' ||
                expr.operand.kind === 'IsExpr' ||
                expr.operand.kind === 'CanBeExpr' ||
                expr.operand.kind === 'MatchesExpr' ||
                isWholeExprKind(expr.operand));
            if (needParens) {
              this.writer.write('(');
            }
            this.emitExpr(expr.operand, scope, indent, overrides);
            if (needParens) {
              this.writer.write(')');
            }
          } else {
            this.writer.write('not ', expr.opSpan);
            const needParens =
              !overrides.has(expr.operand) &&
              (expr.operand.kind === 'BinaryExpr' ||
                expr.operand.kind === 'RangeExpr' ||
                expr.operand.kind === 'UnaryExpr' ||
                expr.operand.kind === 'IsExpr' ||
                expr.operand.kind === 'CanBeExpr' ||
                expr.operand.kind === 'MatchesExpr' ||
                (expr.operand.kind === 'ChunkExpr' &&
                  expr.operand.delimiter !== undefined) ||
                isWholeExprKind(expr.operand));
            if (needParens) {
              this.writer.write('(');
            }
            this.emitExpr(expr.operand, scope, indent, overrides);
            if (needParens) {
              this.writer.write(')');
            }
          }
        });
        return;
      }
      case 'BinaryExpr': {
        this.emitBinary(expr, scope, indent, overrides);
        return;
      }
      case 'RangeExpr': {
        this.emitRange(expr, scope, indent, overrides);
        return;
      }
      case 'TernaryExpr': {
        this.emitTernary(expr, scope, indent, overrides);
        return;
      }
      case 'LambdaExpr': {
        this.emitLambda(expr, scope, indent);
        return;
      }
      case 'IndexExpr': {
        this.emitIndex(expr, scope, indent, overrides);
        return;
      }
      case 'SliceExpr': {
        // SliceExpr is always lowered via prepareSlice; reaching here indicates a bug.
        return this.fail(
          'unsupported syntax',
          'slice expression could not be lowered in this context',
          expr.bracketSpan,
        );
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
            this.emitChunkTarget(expr.target, scope, indent, overrides);
          } else {
            const needParens =
              !overrides.has(expr.target) &&
              (expr.target.kind === 'BinaryExpr' ||
                expr.target.kind === 'RangeExpr' ||
                expr.target.kind === 'UnaryExpr' ||
                expr.target.kind === 'IndexExpr' ||
                expr.target.kind === 'ChunkExpr' ||
                expr.target.kind === 'PathAccessExpr' ||
                expr.target.kind === 'AsExpr' ||
                expr.target.kind === 'IsExpr' ||
                expr.target.kind === 'CanBeExpr' ||
                expr.target.kind === 'MatchesExpr' ||
                isWholeExprKind(expr.target) ||
                (expr.target.kind === 'MemberExpr' && expr.target.optional));
            if (needParens) {
              this.writer.write('(');
            }
            this.emitExpr(expr.target, scope, indent, overrides);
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
            !overrides.has(expr.callee) &&
            (expr.callee.kind === 'BinaryExpr' ||
              expr.callee.kind === 'IsExpr' ||
              expr.callee.kind === 'CanBeExpr' ||
              expr.callee.kind === 'MatchesExpr' ||
              expr.callee.kind === 'AsExpr' ||
              expr.callee.kind === 'PathAccessExpr' ||
              expr.callee.kind === 'ChunkExpr' ||
              expr.callee.kind === 'RangeExpr' ||
              expr.callee.kind === 'UnaryExpr' ||
              expr.callee.kind === 'IndexExpr' ||
              isWholeExprKind(expr.callee) ||
              (expr.callee.kind === 'MemberExpr' && expr.callee.optional));
          if (needParens) {
            this.writer.write('(');
          }
          this.emitExpr(expr.callee, scope, indent, overrides);
          if (needParens) {
            this.writer.write(')');
          }
          this.writer.write('(', expr.parenSpan);
          this.withInCallArg(false, () => {
            for (let i = 0; i < expr.args.length; i++) {
              if (i > 0) {
                this.writer.write(', ');
              }
              this.emitExpr(expr.args[i]!, scope, indent, overrides);
            }
          });
          this.writer.write(')', expr.parenSpan);
        });
        return;
      }
      case 'AskExpr':
        this.emitAskExpr(expr, scope, indent, overrides);
        return;
      case 'IsExpr':
        this.emitIsExpr(expr, scope, indent, overrides);
        return;
      case 'AsExpr':
        this.emitAsExpr(expr, scope, indent, overrides);
        return;
      case 'ChunkExpr':
        this.emitChunkExpr(expr, scope, indent, overrides);
        return;
      case 'PathExpr':
        this.emitPathExpr(expr, scope, indent, overrides);
        return;
      case 'PathAccessExpr':
        this.emitPathAccessExpr(expr, scope, indent, overrides);
        return;
      case 'TextPatternExpr':
        this.emitTextPatternExpr(expr, scope, indent, overrides);
        return;
      case 'MatchesExpr':
        this.emitMatchesExpr(expr, scope, indent, overrides);
        return;
      case 'EveryMatchExpr':
        this.emitEveryMatchExpr(expr, scope, indent, overrides);
        return;
      case 'ReplaceExpr':
        this.emitReplaceExpr(expr, scope, indent, overrides);
        return;
      case 'ComprehensionExpr':
        return this.fail(
          'unsupported syntax',
          'list comprehension could not be lowered in this context',
          expr.span,
        );
      case 'BinaryBuildExpr':
        this.emitBinaryBuildExpr(expr, scope, indent, overrides);
        return;
      case 'CanBeExpr':
        this.emitCanBeExpr(expr, scope, indent, overrides);
        return;
      case 'TargetExpr':
        this.writer.write('the target', expr.span);
        return;
      case 'PinExpr':
        this.writer.write(`^${this.resolveName(expr.name, scope)}`, expr.span);
    }
  }

  private emitBinaryBuildField(
    field: BinaryBuildField,
    scope: BodyScope,
    indent: string,
    overrides: ReadonlyMap<CompactExpr, string>,
  ): void {
    const wrapVal =
      !overrides.has(field.value) &&
      (isWholeExprKind(field.value) ||
        field.value.kind === 'IsExpr' ||
        field.value.kind === 'CanBeExpr' ||
        field.value.kind === 'MatchesExpr' ||
        (field.value.kind === 'UnaryExpr' && field.value.op === '!') ||
        (field.value.kind === 'BinaryExpr' &&
          COMPACT_PRECEDENCE[field.value.op] < 6));
    if (wrapVal) {
      this.writer.write('(');
    }
    this.emitExpr(field.value, scope, indent, overrides);
    if (wrapVal) {
      this.writer.write(')');
    }
    if (field.fieldType) {
      this.writer.write(' as ', field.fieldType.span);
      this.emitBinaryFieldType(field.fieldType, scope, indent, overrides, true);
    }
  }

  private emitBinaryBuildExpr(
    expr: BinaryBuildExpr,
    scope: BodyScope,
    indent: string,
    overrides: ReadonlyMap<CompactExpr, string>,
  ): void {
    this.writer.withSpan(expr.span, () => {
      this.writer.write('<<', expr.span);
      this.withInCallArg(false, () => {
        for (let i = 0; i < expr.fields.length; i++) {
          if (i > 0) {
            this.writer.write(', ');
          }
          this.emitBinaryBuildField(expr.fields[i]!, scope, indent, overrides);
        }
      });
      this.writer.write('>>', expr.span);
    });
  }

  private emitCanBeExpr(
    expr: CanBeExpr,
    scope: BodyScope,
    indent: string,
    overrides: ReadonlyMap<CompactExpr, string>,
  ): void {
    const needsParens =
      !overrides.has(expr.expr) &&
      (isWholeExprKind(expr.expr) ||
        expr.expr.kind === 'IsExpr' ||
        expr.expr.kind === 'CanBeExpr' ||
        expr.expr.kind === 'MatchesExpr' ||
        (expr.expr.kind === 'ChunkExpr' && expr.expr.delimiter !== undefined) ||
        (expr.expr.kind === 'UnaryExpr' && expr.expr.op === '!') ||
        (expr.expr.kind === 'BinaryExpr' &&
          COMPACT_PRECEDENCE[expr.expr.op] <= 5));
    this.writer.withSpan(expr.span, () => {
      if (needsParens) {
        this.writer.write('(');
      }
      this.emitExpr(expr.expr, scope, indent, overrides);
      if (needsParens) {
        this.writer.write(')');
      }
      this.writer.write(' can be a ', expr.opSpan);
      this.writer.write(expr.shape.name, expr.shape.span);
    });
  }

  private emitAsExpr(
    expr: AsExpr,
    scope: BodyScope,
    indent: string,
    overrides: ReadonlyMap<CompactExpr, string>,
  ): void {
    const needParens =
      !overrides.has(expr.expr) &&
      (expr.expr.kind === 'BinaryExpr' ||
        expr.expr.kind === 'RangeExpr' ||
        expr.expr.kind === 'UnaryExpr' ||
        expr.expr.kind === 'IsExpr' ||
        expr.expr.kind === 'CanBeExpr' ||
        expr.expr.kind === 'MatchesExpr' ||
        isWholeExprKind(expr.expr));
    this.writer.withSpan(expr.span, () => {
      if (needParens) {
        this.writer.write('(');
      }
      this.emitExpr(expr.expr, scope, indent, overrides);
      if (needParens) {
        this.writer.write(')');
      }
      this.writer.write(' as ', expr.opSpan);
      this.writer.write(expr.target, expr.targetSpan);
    });
  }

  private emitChunkExpr(
    expr: ChunkExpr,
    scope: BodyScope,
    indent: string,
    overrides: ReadonlyMap<CompactExpr, string>,
  ): void {
    if (expr.isSlice) {
      return this.fail(
        'unsupported syntax',
        'chunk slice could not be lowered in this context',
        expr.bracketSpan,
      );
    }
    const idx = expr.index!;
    const stat = staticIndexInfo(idx);
    const seqRef =
      this.chunkSeqTemps.get(expr) ??
      (stat !== null
        ? stat.kind === 'nonneg'
          ? (stat.value + 1n).toString()
          : stat.value.toString()
        : this.emitAtomicExprText(idx, scope, overrides));
    this.writer.withSpan(expr.span, () => {
      this.writer.write(`${expr.chunkKind} `, expr.bracketSpan);
      this.writer.write(seqRef, idx.span);
      this.writer.write(' of ', expr.bracketSpan);
      this.emitChunkTarget(expr.target, scope, indent, overrides);
      if (expr.delimiter) {
        this.writer.write(' delimited by ', expr.delimiter.span);
        this.emitExpr(expr.delimiter, scope, indent, overrides);
      }
    });
  }

  private emitPathExpr(
    expr: PathExpr,
    scope: BodyScope,
    indent: string,
    overrides: ReadonlyMap<CompactExpr, string>,
  ): void {
    this.writer.withSpan(expr.span, () => {
      if (expr.segments.length === 0) {
        this.writer.write('/', expr.span);
        return;
      }
      for (const seg of expr.segments) {
        this.writer.write('/', seg.span);
        if (seg.kind === 'PathIndex') {
          this.writer.write(seg.raw, seg.span);
        } else if (seg.kind === 'PathKey') {
          this.writer.write(encodeTalkPathKey(seg.value, seg.quoted), seg.span);
        } else if (seg.kind === 'PathHole') {
          this.writer.write('${', seg.span);
          this.withInCallArg(false, () => {
            this.emitExpr(seg.expr, scope, indent, overrides);
          });
          this.writer.write('}', seg.span);
        } else {
          this.writer.write('${...', seg.span);
          this.withInCallArg(false, () => {
            this.emitExpr(seg.expr, scope, indent, overrides);
          });
          this.writer.write('}', seg.span);
        }
      }
    });
  }

  private emitPathAccessExpr(
    expr: PathAccessExpr,
    scope: BodyScope,
    indent: string,
    overrides: ReadonlyMap<CompactExpr, string>,
  ): void {
    const emitBody = (): void => {
      const needTargetParens =
        !overrides.has(expr.target) &&
        (expr.target.kind === 'BinaryExpr' ||
          expr.target.kind === 'RangeExpr' ||
          expr.target.kind === 'UnaryExpr' ||
          expr.target.kind === 'IsExpr' ||
          expr.target.kind === 'CanBeExpr' ||
          expr.target.kind === 'MatchesExpr' ||
          expr.target.kind === 'AsExpr' ||
          isWholeExprKind(expr.target));
      const needPathParens =
        !overrides.has(expr.path) &&
        (expr.path.kind === 'BinaryExpr' ||
          expr.path.kind === 'RangeExpr' ||
          expr.path.kind === 'UnaryExpr' ||
          expr.path.kind === 'PathAccessExpr' ||
          isWholeExprKind(expr.path));
      if (needTargetParens) {
        this.writer.write('(');
      }
      this.emitExpr(expr.target, scope, indent, overrides);
      if (needTargetParens) {
        this.writer.write(')');
      }
      this.writer.write(' at ', expr.atSpan);
      if (needPathParens) {
        this.writer.write('(');
      }
      this.emitExpr(expr.path, scope, indent, overrides);
      if (needPathParens) {
        this.writer.write(')');
      }
    };
    this.writer.withSpan(expr.span, () => {
      if (this.inCallArg) {
        // NorthTalk parses bare `at` as an Argument Label in Command Calls,
        // `send`, `ask`, `tell`, and `say` (Spec §4 / ADR 0190).
        this.writer.write('(');
        this.withInCallArg(false, emitBody);
        this.writer.write(')');
      } else {
        emitBody();
      }
    });
  }

  private emitTextPatternExpr(
    expr: TextPatternExpr,
    scope: BodyScope,
    indent: string,
    overrides: ReadonlyMap<CompactExpr, string>,
  ): void {
    const emitAtom = (atom: TextPatternAtom): void => {
      switch (atom.kind) {
        case 'PatLiteral':
          this.writer.write(encodeTalkString(atom.literal.value), atom.span);
          return;
        case 'PatKeyword':
          this.writer.write(atom.word, atom.span);
          return;
        case 'PatClass':
        case 'PatAnchor':
        case 'PatTyped':
          this.writer.write(atom.text, atom.span);
          return;
        case 'PatRepeat':
          this.writer.write(`${atom.mode} `, atom.span);
          emitAtom(atom.inner);
          return;
        case 'PatCount':
          this.writer.write(`${atom.count} `, atom.span);
          emitAtom(atom.inner);
          return;
        case 'PatGroup':
          this.writer.write('(', atom.span);
          for (let i = 0; i < atom.items.length; i++) {
            if (i > 0) {
              this.writer.write(', ');
            }
            emitAlt(atom.items[i]!);
          }
          this.writer.write(')', atom.span);
          return;
        case 'PatSplice':
          this.writer.write('${', atom.span);
          this.withInCallArg(false, () => {
            this.emitExpr(atom.expr, scope, indent, overrides);
          });
          this.writer.write('}', atom.span);
          return;
        case 'PatCapture': {
          if (NORTHTALK_RESERVED.has(atom.name)) {
            this.fail(
              'reserved public name',
              `capture name '${atom.name}' is a NorthTalk reserved word and cannot be used as a Match capture key (try '${suggestPublicName(atom.name)}')`,
              atom.nameSpan,
            );
          }
          this.writer.write(atom.name, atom.nameSpan);
          this.writer.write(': ');
          emitAlt(atom.body);
        }
      }
    };
    const emitElem = (elem: TextPatternElem): void => {
      emitAtom(elem.atom);
      for (const mod of elem.modifiers) {
        this.writer.write(` ${mod}`, elem.span);
      }
    };
    const emitAlt = (alt: TextPatternAlt): void => {
      for (let i = 0; i < alt.branches.length; i++) {
        if (i > 0) {
          this.writer.write(' or ');
        }
        emitElem(alt.branches[i]!);
      }
    };
    this.writer.withSpan(expr.span, () => {
      this.writer.write('<', expr.span);
      for (let i = 0; i < expr.items.length; i++) {
        if (i > 0) {
          this.writer.write(', ');
        }
        emitAlt(expr.items[i]!);
      }
      this.writer.write('>', expr.span);
    });
  }

  private emitMatchesExpr(
    expr: MatchesExpr,
    scope: BodyScope,
    indent: string,
    overrides: ReadonlyMap<CompactExpr, string>,
  ): void {
    const needLeftParens =
      !overrides.has(expr.target) &&
      (isWholeExprKind(expr.target) ||
        expr.target.kind === 'IsExpr' ||
        expr.target.kind === 'CanBeExpr' ||
        expr.target.kind === 'MatchesExpr' ||
        (expr.target.kind === 'UnaryExpr' && expr.target.op === '!') ||
        (expr.target.kind === 'BinaryExpr' &&
          COMPACT_PRECEDENCE[expr.target.op] <= 5));
    const needRightParens =
      !overrides.has(expr.pattern) &&
      (isWholeExprKind(expr.pattern) ||
        expr.pattern.kind === 'IsExpr' ||
        expr.pattern.kind === 'CanBeExpr' ||
        expr.pattern.kind === 'MatchesExpr' ||
        (expr.pattern.kind === 'BinaryExpr' &&
          COMPACT_PRECEDENCE[expr.pattern.op] <= 5));
    this.writer.withSpan(expr.span, () => {
      if (needLeftParens) {
        this.writer.write('(');
      }
      this.emitExpr(expr.target, scope, indent, overrides);
      if (needLeftParens) {
        this.writer.write(')');
      }
      this.writer.write(' matches ', expr.opSpan);
      if (needRightParens) {
        this.writer.write('(');
      }
      this.emitExpr(expr.pattern, scope, indent, overrides);
      if (needRightParens) {
        this.writer.write(')');
      }
      if (expr.ignoringCase) {
        this.writer.write(' ignoring case', expr.opSpan);
      }
    });
  }

  private emitEveryMatchExpr(
    expr: EveryMatchExpr,
    scope: BodyScope,
    indent: string,
    overrides: ReadonlyMap<CompactExpr, string>,
  ): void {
    this.writer.withSpan(expr.span, () => {
      this.writer.write('(every match of ', expr.span);
      this.emitExpr(expr.pattern, scope, indent, overrides);
      this.writer.write(' in ', expr.span);
      this.emitExpr(expr.target, scope, indent, overrides);
      if (expr.ignoringCase) {
        this.writer.write(' ignoring case', expr.span);
      }
      this.writer.write(')', expr.span);
    });
  }

  private emitReplaceExpr(
    expr: ReplaceExpr,
    scope: BodyScope,
    indent: string,
    overrides: ReadonlyMap<CompactExpr, string>,
  ): void {
    const wrapTarget =
      !overrides.has(expr.target) &&
      (isWholeExprKind(expr.target) ||
        (expr.target.kind === 'BinaryExpr' && expr.target.op === '??'));
    this.writer.withSpan(expr.span, () => {
      this.writer.write(
        expr.first ? '(replace first ' : '(replace ',
        expr.keywordSpan,
      );
      this.emitExpr(expr.pattern, scope, indent, overrides);
      this.writer.write(' in ', expr.keywordSpan);
      if (wrapTarget) {
        this.writer.write('(');
      }
      this.emitExpr(expr.target, scope, indent, overrides);
      if (wrapTarget) {
        this.writer.write(')');
      }
      this.writer.write(' with ', expr.keywordSpan);
      this.emitReplaceReplacement(expr.replacement, scope, indent, true);
      if (expr.ignoringCase) {
        this.writer.write(' ignoring case', expr.keywordSpan);
      }
      this.writer.write(')', expr.keywordSpan);
    });
  }

  private emitAskExpr(
    expr: AskExpr,
    scope: BodyScope,
    indent: string,
    overrides: ReadonlyMap<CompactExpr, string>,
  ): void {
    const askWord = this.resolveAskWord(
      expr.grant,
      expr.operation,
      expr.operationSpan,
    );
    this.writer.withSpan(expr.span, () => {
      this.writer.write('(ask ', expr.keywordSpan);
      this.writer.write(expr.grant, expr.grantSpan);
      this.writer.write(` ${askWord} `, expr.operationSpan);
      this.writer.write(expr.operation, expr.operationSpan);
      if (expr.args.length > 0) {
        this.writer.write(' ');
        this.emitCallArgs(expr.args, scope, indent, overrides);
      }
      this.writer.write(')');
    });
  }

  private emitIsExpr(
    expr: IsExpr,
    scope: BodyScope,
    indent: string,
    overrides: ReadonlyMap<CompactExpr, string>,
  ): void {
    const needsParens =
      !overrides.has(expr.expr) &&
      (isWholeExprKind(expr.expr) ||
        expr.expr.kind === 'IsExpr' ||
        expr.expr.kind === 'CanBeExpr' ||
        expr.expr.kind === 'MatchesExpr' ||
        (expr.expr.kind === 'ChunkExpr' && expr.expr.delimiter !== undefined) ||
        (expr.expr.kind === 'UnaryExpr' && expr.expr.op === '!') ||
        (expr.expr.kind === 'BinaryExpr' &&
          COMPACT_PRECEDENCE[expr.expr.op] <= 5));
    this.writer.withSpan(expr.span, () => {
      if (needsParens) {
        this.writer.write('(');
      }
      this.emitExpr(expr.expr, scope, indent, overrides);
      if (needsParens) {
        this.writer.write(')');
      }
      const neg = expr.negated ? ' not' : '';
      if (expr.shape.name === 'nothing' || expr.shape.name === 'empty') {
        this.writer.write(` is${neg} `, expr.opSpan);
        this.writer.write(expr.shape.name, expr.shape.span);
      } else {
        this.writer.write(` is${neg} a `, expr.opSpan);
        this.writer.write(expr.shape.name, expr.shape.span);
      }
    });
  }

  private emitBinary(
    expr: BinaryExpr,
    scope: BodyScope,
    indent: string,
    overrides: ReadonlyMap<CompactExpr, string>,
  ): void {
    const parentPrec = COMPACT_PRECEDENCE[expr.op];
    const needsLeftParens = (child: CompactExpr): boolean => {
      if (overrides.has(child)) {
        return false;
      }
      if (isWholeExprKind(child)) {
        return true;
      }
      if (
        child.kind === 'IsExpr' ||
        child.kind === 'CanBeExpr' ||
        child.kind === 'MatchesExpr'
      ) {
        return isComparisonOp(expr.op) || parentPrec >= 5;
      }
      if (child.kind === 'ChunkExpr' && child.delimiter !== undefined) {
        return true;
      }
      if (child.kind === 'AsExpr') {
        return parentPrec >= 10;
      }
      if (child.kind === 'RangeExpr') {
        return parentPrec >= 7;
      }
      if (child.kind === 'UnaryExpr' && child.op === '!') {
        // In .talk, `not` binds looser than `=`/`<`/`+` etc.
        return parentPrec >= 4;
      }
      if (child.kind === 'UnaryExpr' && child.op === '-' && expr.op === '**') {
        return true;
      }
      if (child.kind === 'BinaryExpr') {
        // Traditional NorthTalk forbids unparenthesised nested comparisons (`a < b = c`, `a = b < c`).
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
      if (overrides.has(child)) {
        return false;
      }
      if (isWholeExprKind(child)) {
        return true;
      }
      if (
        child.kind === 'IsExpr' ||
        child.kind === 'CanBeExpr' ||
        child.kind === 'MatchesExpr'
      ) {
        return isComparisonOp(expr.op) || parentPrec >= 5;
      }
      if (child.kind === 'ChunkExpr' && child.delimiter !== undefined) {
        return true;
      }
      if (child.kind === 'AsExpr') {
        return parentPrec >= 10;
      }
      if (child.kind === 'RangeExpr') {
        return parentPrec >= 7;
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
      this.emitExpr(expr.left, scope, indent, overrides);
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
      this.emitExpr(expr.right, scope, indent, overrides);
      if (rp) {
        this.writer.write(')');
      }
      if (expr.ignoringCase) {
        this.writer.write(' ignoring case', expr.opSpan);
      }
    });
  }

  private emitRange(
    expr: RangeExpr,
    scope: BodyScope,
    indent: string,
    overrides: ReadonlyMap<CompactExpr, string>,
  ): void {
    const needsParens = (child: CompactExpr): boolean => {
      if (overrides.has(child)) {
        return false;
      }
      if (
        isWholeExprKind(child) ||
        child.kind === 'RangeExpr' ||
        child.kind === 'IsExpr' ||
        child.kind === 'CanBeExpr' ||
        child.kind === 'MatchesExpr' ||
        (child.kind === 'ChunkExpr' && child.delimiter !== undefined)
      ) {
        return true;
      }
      if (child.kind === 'BinaryExpr') {
        return COMPACT_PRECEDENCE[child.op] <= 7;
      }
      if (child.kind === 'UnaryExpr' && child.op === '!') {
        return true;
      }
      return false;
    };
    this.writer.withSpan(expr.span, () => {
      const lp = needsParens(expr.start);
      if (lp) {
        this.writer.write('(');
      }
      this.emitExpr(expr.start, scope, indent, overrides);
      if (lp) {
        this.writer.write(')');
      }
      this.writer.write('..', expr.dotsSpan);
      const rp = needsParens(expr.end);
      if (rp) {
        this.writer.write('(');
      }
      this.emitExpr(expr.end, scope, indent, overrides);
      if (rp) {
        this.writer.write(')');
      }
    });
  }

  private emitTernary(
    expr: TernaryExpr,
    scope: BodyScope,
    indent: string,
    overrides: ReadonlyMap<CompactExpr, string>,
  ): void {
    this.writer.withSpan(expr.span, () => {
      this.writer.write('if ', expr.questionSpan);
      const condParens =
        !overrides.has(expr.cond) && isWholeExprKind(expr.cond);
      if (condParens) {
        this.writer.write('(');
      }
      this.emitExpr(expr.cond, scope, indent, overrides);
      if (condParens) {
        this.writer.write(')');
      }
      this.writer.write(' then ', expr.questionSpan);
      this.emitExpr(expr.thenExpr, scope, indent, overrides);
      this.writer.write(' else ', expr.colonSpan);
      this.emitExpr(expr.elseExpr, scope, indent, overrides);
    });
  }

  private emitLambda(
    expr: LambdaExpr,
    parentScope: BodyScope,
    indent: string,
  ): void {
    const lambdaStmts = expr.body.kind === 'block' ? expr.body.stmts : [];
    const bindings = collectBodyBindings(expr.params, lambdaStmts);
    const excluded = new Set([...this.publicNames, ...bindings.declared]);
    const childAllocator = new BodyNameAllocator(this.allNames);
    // Force fresh Lambda-local names for paired loop indexes / counting targets
    // that shadow an outer local, since `put` into an unrenamed outer local fails
    // Core load with `can't write`.
    for (const name of bindings.syntheticLoopBindings) {
      if (!bindings.params.has(name) && this.hasOuterLocal(parentScope, name)) {
        childAllocator.forceShadowLocal(name);
      }
    }
    const childScope: BodyScope = {
      allocator: childAllocator,
      declared: bindings.declared,
      assigned: bindings.assigned,
      knownKinds: new Map(),
      singleRebindLocals: singleRebindLocalsOf(lambdaStmts, excluded),
      parent: parentScope,
    };

    const emitParams = (): void => {
      if (expr.params.length === 0) {
        return;
      }
      this.writer.write(' ');
      for (let i = 0; i < expr.params.length; i++) {
        if (i > 0) {
          this.writer.write(', ');
        }
        const param = expr.params[i]!;
        const emitted = childScope.allocator.resolveLocal(param.name, true);
        this.writer.write(emitted, param.span);
      }
    };

    this.writer.withSpan(expr.span, () => {
      if (
        expr.body.kind === 'expr' &&
        !this.exprNeedsPrep(expr.body.expr, childScope)
      ) {
        this.writer.write('given', expr.arrowSpan);
        emitParams();
        this.writer.write(': ', expr.arrowSpan);
        this.emitExpr(expr.body.expr, childScope, indent, new Map());
        return;
      }

      // Block lambda (either authored as `{ ... }` or expression lambda that needs hoisting).
      const innerIndent = `${indent}  `;
      this.writer.write('given', expr.arrowSpan);
      emitParams();
      this.writer.write('\n');
      if (expr.body.kind === 'expr') {
        const bodyExpr = expr.body.expr;
        const childOverrides = new Map<CompactExpr, string>();
        this.prepareExpr(bodyExpr, childScope, innerIndent, childOverrides);
        this.writer.write(innerIndent);
        this.writer.withSpan(bodyExpr.span, () => {
          this.writer.write('return ', expr.arrowSpan, true);
          this.emitExpr(bodyExpr, childScope, innerIndent, childOverrides);
        });
        this.writer.write('\n');
        this.writer.write(`${indent}end given`, expr.span);
      } else {
        for (const stmt of expr.body.stmts) {
          this.emitStatement(stmt, childScope, innerIndent);
          this.recordTopLevelKnownKind(stmt, childScope);
        }
        this.writer.write(`${indent}end given`, expr.body.closeBraceSpan);
      }
    });
    this.recordAllocator(childAllocator);
  }

  private emitAtomicExprText(
    expr: CompactExpr,
    scope: BodyScope,
    overrides: ReadonlyMap<CompactExpr, string>,
  ): string {
    const hoisted = overrides.get(expr);
    if (hoisted !== undefined) {
      return hoisted;
    }
    switch (expr.kind) {
      case 'NameExpr':
        return this.resolveName(expr.name, scope);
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
      case 'MemberExpr':
        if (!expr.optional && isPureMemberChain(expr)) {
          const base = this.emitAtomicExprText(expr.target, scope, overrides);
          return base ? `${base}'s ${expr.property}` : '';
        }
        return '';
      default:
        return '';
    }
  }

  private emitIndex(
    expr: IndexExpr,
    scope: BodyScope,
    indent: string,
    overrides: ReadonlyMap<CompactExpr, string>,
  ): void {
    const recvKind = staticReceiverKind(expr.target, scope);
    const stat = staticIndexInfo(expr.index);

    if (recvKind === 'map') {
      this.writer.withSpan(expr.span, () => {
        this.writer.write('the (', expr.bracketSpan);
        this.emitExpr(expr.index, scope, indent, overrides);
        this.writer.write(') of ', expr.bracketSpan);
        this.emitChunkTarget(expr.target, scope, indent, overrides);
      });
      return;
    }

    if (recvKind === 'list' || recvKind === 'text' || recvKind === 'range') {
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
          const refName = this.emitAtomicExprText(expr.index, scope, overrides);
          const rangeGuard = isTriviallyPure(expr.index)
            ? ''
            : `if ${refName} is a range then ${refName} + 0 else `;
          this.writer.write(
            `(${rangeGuard}if ${refName} is a number and ${refName} >= 0 then ${refName} + 1 else ${refName})`,
            expr.bracketSpan,
            true,
          );
        }
        this.writer.write(' of ', expr.bracketSpan);
        this.emitChunkTarget(expr.target, scope, indent, overrides);
      });
      return;
    }

    // Unknown receiver kind: dispatch at runtime across map, text, bytes, and
    // sequence kinds (list / range / path) using unshadowable `is a` kind tests
    // and rejecting Range values on sequence receivers.
    const recvRef = this.emitAtomicExprText(expr.target, scope, overrides);
    const keyRef = this.emitAtomicExprText(expr.index, scope, overrides);
    const precomputedSeq = this.indexSeqTemps.get(expr);
    const seqIndex =
      precomputedSeq !== undefined
        ? precomputedSeq
        : stat !== null
          ? stat.kind === 'nonneg'
            ? (stat.value + 1n).toString()
            : stat.value.toString()
          : isNonNumericLiteral(expr.index)
            ? keyRef
            : `(if ${keyRef} is a number and ${keyRef} >= 0 then ${keyRef} + 1 else ${keyRef})`;
    const rangeBranch =
      stat === null && !isTriviallyPure(expr.index)
        ? `else if ${keyRef} is a range then ${keyRef} + 0 `
        : '';

    this.writer.withSpan(expr.span, () => {
      this.writer.write(
        `(if ${recvRef} is a map then the (${keyRef}) of ${recvRef} ${rangeBranch}else if ${recvRef} is a text then character ${seqIndex} of ${recvRef} else if ${recvRef} is a bytes then byte ${seqIndex} of ${recvRef} else item ${seqIndex} of ${recvRef})`,
        expr.bracketSpan,
      );
    });
  }

  private emitChunkTarget(
    target: CompactExpr,
    scope: BodyScope,
    indent: string,
    overrides: ReadonlyMap<CompactExpr, string>,
  ): void {
    const needParens =
      !overrides.has(target) &&
      (target.kind === 'BinaryExpr' ||
        target.kind === 'RangeExpr' ||
        target.kind === 'UnaryExpr' ||
        target.kind === 'ChunkExpr' ||
        target.kind === 'PathAccessExpr' ||
        target.kind === 'AsExpr' ||
        target.kind === 'IsExpr' ||
        target.kind === 'CanBeExpr' ||
        target.kind === 'MatchesExpr' ||
        isWholeExprKind(target) ||
        (target.kind === 'MemberExpr' && target.optional));
    if (needParens) {
      this.writer.write('(');
    }
    this.emitExpr(target, scope, indent, overrides);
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
  manifest?: CompactManifest,
): EmitResult =>
  new Emitter(
    program,
    sourceBytes,
    limits,
    filename,
    presetRenames,
    manifest,
  ).emit();
