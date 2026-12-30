// LSP support for NorthTalk Compact (`.nt`): Unicode coordinate conversion,
// syntax-tree and fallback token indexing for malformed drafts, diagnostics
// mapping, completion, hover, navigation, formatting, rename and quick fixes.
import { coreVersions } from '@northtalk/ts';
import { builtinDocs } from '@northtalk/ts/session';
import {
  formatCompact,
  mapGeneratedPosition,
  NORTHTALK_RESERVED,
  parse,
  suggestPublicName,
  tokenize,
  transpile,
  walkTextPattern,
  type BinaryFieldType,
  type CompactDiagnostic,
  type CompactExpr,
  type CompactPattern,
  type CompactProgram,
  type CompactShapeExpr,
  type CompactSourceMap,
  type CompactStmt,
  type TextPatternExpr,
  type LineColSpan,
  type Span,
  type Token,
} from '@northtalk/compact';
import {
  grantText,
  messageText,
  operationText,
  dictionaryOperation,
} from '../dictionary';
import type { ClientFeatures } from './features';
import type { HostManifest } from './manifest';
import {
  overlaps,
  rangeAt,
  RpcError,
  starts,
  type Location,
  type LspDiagnostic,
  type Range,
  type TextEdit,
} from './protocol';
import type { Analysis, Document, WorkspaceSnapshot } from './workspace';

export type CompactAnalysis = {
  readonly diagnostics: readonly CompactDiagnostic[];
  readonly generatedSource?: string;
  readonly map?: CompactSourceMap;
  readonly program?: CompactProgram;
  readonly tokens?: readonly Token[];
};

export const isCompactDocument = (
  doc: Pick<Document, 'syntax' | 'uri'>,
): boolean => doc.syntax === 'compact' || doc.uri.endsWith('.nt');

// --------------------------------------------------- Unicode coordinate conversion

/**
 * Converts a 1-based physical line and 1-based Unicode scalar column (Compact's
 * and the Core's coordinate model) into a 0-based UTF-16 code-unit offset for
 * LSP `Position` / `Range` conversion.
 */
export const scalarLineColToOffset = (
  text: string,
  line: number,
  col: number,
): number => {
  const lineStarts = starts(text);
  const lineIndex = Math.max(0, Math.min(line - 1, lineStarts.length - 1));
  const lineStart = lineStarts[lineIndex]!;
  const rawEnd = lineStarts[lineIndex + 1] ?? text.length;
  let lineEnd = rawEnd;
  while (
    lineEnd > lineStart &&
    (text[lineEnd - 1] === '\n' || text[lineEnd - 1] === '\r')
  ) {
    lineEnd--;
  }
  const targetScalars = Math.max(0, col - 1);
  let scalars = 0;
  let offset = lineStart;
  while (offset < lineEnd && scalars < targetScalars) {
    const code = text.charCodeAt(offset);
    offset +=
      code >= 0xd8_00 && code <= 0xdb_ff && offset + 1 < lineEnd ? 2 : 1;
    scalars++;
  }
  return offset;
};

/** Converts a Compact `Span` (with UTF-16 offsets) to an LSP UTF-16 `Range`. */
export const compactSpanToLspRange = (text: string, span: Span): Range =>
  rangeAt(text, span.start.offset, span.end.offset);

/** Converts a `CompactSourceMap` `LineColSpan` (1-based scalar cols) to an LSP UTF-16 `Range`. */
export const lineColSpanToLspRange = (
  text: string,
  span: LineColSpan,
): Range => {
  const start = scalarLineColToOffset(text, span.line, span.col);
  const end = scalarLineColToOffset(text, span.endLine, span.endCol);
  return rangeAt(text, start, Math.max(start, end));
};

/** Maps a generated `.talk` 1-based `(line, col)` back to an LSP `Range` in authored `.nt` text. */
export const mapGeneratedToLspRange = (
  authoredText: string,
  map: CompactSourceMap,
  line: number,
  col: number,
): Range => {
  const mapped = mapGeneratedPosition(map, line, col);
  if (!mapped) {
    return rangeAt(authoredText, 0, 0);
  }
  return lineColSpanToLspRange(authoredText, mapped.original);
};

// --------------------------------------------------- parsing & symbol indexing

const toCompactManifestJson = (manifest: HostManifest) => ({
  kind: 'northtalk-host-manifest',
  version: '1',
  language: coreVersions.language,
  grants: [...manifest.grants.entries()].map(([name, ops]) => ({
    name,
    operations: [...ops.entries()].map(([opName, decl]) => ({
      name: opName,
      mode: decl.mode,
      command: decl.command === true,
      ...(decl.ask === 'for' ? { ask: 'for' } : {}),
      ...(decl.labels?.length ? { labels: decl.labels } : {}),
    })),
  })),
  libraries: manifest.libraries.map(l => ({ name: l.name })),
  objects: manifest.objects.map(name => ({ name })),
});

export const analyzeCompactSource = (
  text: string,
  uri: string,
  manifest?: HostManifest,
): CompactAnalysis => {
  const lexed = tokenize(text, { filename: uri });
  const parsed = parse(text, { filename: uri });
  const translated = transpile(text, {
    filename: uri,
    ...(manifest ? { manifest: toCompactManifestJson(manifest) } : {}),
  });
  return {
    tokens: lexed.ok ? lexed.tokens : undefined,
    program: parsed.ok ? parsed.program : undefined,
    ...(translated.ok
      ? {
          generatedSource: translated.source,
          map: translated.map,
          diagnostics: [],
        }
      : {
          diagnostics: translated.diagnostics,
        }),
  };
};

export const compactDiagnosticsToLsp = (
  text: string,
  diagnostics: readonly CompactDiagnostic[],
): LspDiagnostic[] =>
  diagnostics.map(d => ({
    range: compactSpanToLspRange(text, d.span),
    severity: 1,
    code: d.code,
    source:
      d.code === 'reserved public name' ||
      d.code === 'duplicate declaration' ||
      d.code === 'unknown operation'
        ? 'northtalk'
        : 'northtalk syntax',
    message: d.message,
  }));

type SymbolKind =
  | 'const'
  | 'fn'
  | 'import'
  | 'local'
  | 'offer'
  | 'on'
  | 'param'
  | 'shape'
  | 'state';

type CompactSymbol = {
  readonly docs: readonly string[];
  readonly kind: SymbolKind;
  readonly name: string;
  readonly params?: readonly string[];
  readonly scopeEnd: number;
  readonly scopeStart: number;
  readonly span: { readonly end: number; readonly start: number };
};

type CompactOccurrence = {
  readonly end: number;
  readonly isDeclaration: boolean;
  readonly name: string;
  readonly shorthandKey?: string;
  readonly start: number;
  readonly target: CompactSymbol | null;
};

type CompactIndex = {
  readonly occurrences: readonly CompactOccurrence[];
  readonly symbols: readonly CompactSymbol[];
};

const COMPACT_DECL_KEYWORDS = new Set([
  'use',
  'on',
  'fn',
  'state',
  'const',
  'shape',
  'private',
]);
const COMPACT_BODY_KEYWORDS = [
  'if',
  'else',
  'for',
  'while',
  'until',
  'repeat',
  'loop',
  'counting',
  'collecting',
  'into',
  'by',
  'in',
  'is',
  'at',
  'match',
  'let',
  'matches',
  'replace',
  'first',
  'with',
  'every',
  'of',
  'delimited',
  'ignoring',
  'case',
  'contains',
  'break',
  'continue',
  'append',
  'prepend',
  'delete',
  'call',
  'send',
  'wait',
  'all',
  'each',
  'after',
  'timeout',
  'ask',
  'tell',
  'set',
  'to',
  'from',
  'as',
  'where',
  'return',
  'throw',
  'try',
  'offer',
  'recover',
  'catch',
  'finally',
  'choose',
  'pass',
  'veto',
  'any',
  'message',
  'queued',
  'dropping',
  'replacing',
  'deciding',
  'during',
  'can',
  'be',
  'begins',
  'ends',
  'comes',
  'before',
  'not',
  'and',
  'or',
  'say',
  'true',
  'false',
  'nothing',
  'me',
  'it',
  'div',
];
// Keywords that cannot be assigned as a local variable target (`name = ...`)
// in Compact; contextual keywords such as `and`, `timeout`, or `after` remain
// valid local variable names.
const COMPACT_NON_ASSIGNABLE_KEYWORDS = new Set([
  ...COMPACT_DECL_KEYWORDS,
  'break',
  'catch',
  'continue',
  'else',
  'false',
  'finally',
  'for',
  'if',
  'let',
  'loop',
  'match',
  'nothing',
  'repeat',
  'return',
  'throw',
  'true',
  'try',
  'until',
  'while',
]);
const COMPACT_RENAME_FORBIDDEN = new Set([
  'use',
  'on',
  'fn',
  'state',
  'const',
  'shape',
  'private',
  'if',
  'else',
  'for',
  'while',
  'until',
  'repeat',
  'loop',
  'counting',
  'collecting',
  'match',
  'let',
  'matches',
  'by',
  'in',
  'is',
  'break',
  'continue',
  'append',
  'prepend',
  'delete',
  'call',
  'send',
  'wait',
  'ask',
  'tell',
  'set',
  'to',
  'from',
  'as',
  'where',
  'return',
  'throw',
  'say',
  'true',
  'false',
  'nothing',
  'div',
  '_',
]);

const patternParamLabel = (pattern: CompactPattern): string => {
  switch (pattern.kind) {
    case 'IdentPattern':
      return pattern.name;
    case 'AliasPattern':
      return pattern.alias;
    case 'WildcardPattern':
      return '_';
    case 'MapPattern':
      return '{…}';
    case 'ListPattern':
      return '[…]';
    case 'PinPattern':
      return `^${pattern.name}`;
    case 'LiteralPattern':
      return '…';
    case 'PathPattern':
      return '/…';
    case 'TextPatternPattern':
      return '<…>';
    case 'BinaryPattern':
      return '<<…>>';
  }
};

const selectorKey = (
  name: string,
  labels: readonly (string | undefined)[],
): string => {
  const present = labels.filter((l): l is string => l !== undefined);
  return present.length > 0 ? `${name}:${present.join(':')}:` : name;
};

const buildAstIndex = (text: string, program: CompactProgram): CompactIndex => {
  const symbols: CompactSymbol[] = [];
  const occurrences: CompactOccurrence[] = [];
  const topLevel = new Map<string, CompactSymbol>();
  const handlersBySelector = new Map<string, CompactSymbol>();
  const fileOffers = new Map<string, CompactSymbol>();
  const activeOffers: Map<string, CompactSymbol>[] = [];

  for (const decl of program.declarations) {
    if (decl.kind === 'UseDecl') {
      for (const item of decl.items) {
        if (item.alias && item.aliasSpan) {
          const sym: CompactSymbol = {
            name: item.alias,
            kind: 'import',
            docs: [],
            span: {
              start: item.aliasSpan.start.offset,
              end: item.aliasSpan.end.offset,
            },
            scopeStart: 0,
            scopeEnd: text.length,
          };
          symbols.push(sym);
          if (!topLevel.has(sym.name)) {
            topLevel.set(sym.name, sym);
          }
          occurrences.push({
            name: sym.name,
            start: sym.span.start,
            end: sym.span.end,
            isDeclaration: true,
            target: sym,
          });
        }
      }
      continue;
    }
    if (decl.kind === 'OnDecl') {
      const sel = selectorKey(
        decl.name,
        decl.params.slice(1).map(p => p.label),
      );
      const existing = handlersBySelector.get(sel);
      if (existing) {
        occurrences.push({
          name: decl.name,
          start: decl.nameSpan.start.offset,
          end: decl.nameSpan.end.offset,
          isDeclaration: true,
          target: existing,
        });
        continue;
      }
      const sym: CompactSymbol = {
        name: decl.name,
        kind: 'on',
        docs: decl.docs.map(d => d.text.trim()),
        params: decl.params.map(p => patternParamLabel(p.pattern)),
        span: {
          start: decl.nameSpan.start.offset,
          end: decl.nameSpan.end.offset,
        },
        scopeStart: 0,
        scopeEnd: text.length,
      };
      symbols.push(sym);
      handlersBySelector.set(sel, sym);
      if (!topLevel.has(sym.name)) {
        topLevel.set(sym.name, sym);
      }
      occurrences.push({
        name: sym.name,
        start: sym.span.start,
        end: sym.span.end,
        isDeclaration: true,
        target: sym,
      });
      continue;
    }
    const sym: CompactSymbol = {
      name: decl.name,
      kind:
        decl.kind === 'FnDecl'
          ? 'fn'
          : decl.kind === 'ShapeDecl'
            ? 'shape'
            : decl.kind === 'StateDecl'
              ? 'state'
              : 'const',
      docs: decl.docs.map(d => d.text.trim()),
      ...(decl.kind === 'FnDecl'
        ? { params: decl.params.map(p => p.name) }
        : {}),
      span: {
        start: decl.nameSpan.start.offset,
        end: decl.nameSpan.end.offset,
      },
      scopeStart: 0,
      scopeEnd: text.length,
    };
    symbols.push(sym);
    if (!topLevel.has(sym.name)) {
      topLevel.set(sym.name, sym);
    }
    occurrences.push({
      name: sym.name,
      start: sym.span.start,
      end: sym.span.end,
      isDeclaration: true,
      target: sym,
    });
  }

  const recordShapeRef = (name: string, span: Span): void => {
    const sym = topLevel.get(name);
    if (sym && (sym.kind === 'shape' || sym.kind === 'import')) {
      occurrences.push({
        name,
        start: span.start.offset,
        end: span.end.offset,
        isDeclaration: false,
        target: sym,
      });
    }
  };

  const visitShapeExpr = (shape: CompactShapeExpr): void => {
    switch (shape.kind) {
      case 'ShapeUnion':
        for (const member of shape.members) {
          visitShapeExpr(member);
        }
        return;
      case 'ShapeOptional':
      case 'ShapeParen':
        visitShapeExpr(shape.inner);
        return;
      case 'ShapeList':
        visitShapeExpr(shape.element);
        return;
      case 'ShapeMap':
        for (const field of shape.fields) {
          visitShapeExpr(field.shape);
        }
        return;
      case 'ShapeName':
        recordShapeRef(shape.name, shape.span);
        return;
      case 'ShapeObject':
      case 'ShapeQuantity':
      case 'ShapeLiteral':
        return;
    }
  };

  const registerLocal = (
    name: string,
    start: number,
    end: number,
    scopeStart: number,
    scopeEnd: number,
    kind: 'local' | 'param',
    locals: Map<string, CompactSymbol>,
  ): CompactSymbol => {
    const existing = locals.get(name);
    if (existing) {
      return existing;
    }
    const sym: CompactSymbol = {
      name,
      kind,
      docs: [],
      span: { start, end },
      scopeStart,
      scopeEnd,
    };
    symbols.push(sym);
    locals.set(name, sym);
    return sym;
  };

  const preRegisterBodyLocals = (
    stmts: readonly CompactStmt[],
    scopeStart: number,
    scopeEnd: number,
    locals: Map<string, CompactSymbol>,
    outerNames?: ReadonlySet<string>,
  ): void => {
    for (const stmt of stmts) {
      switch (stmt.kind) {
        case 'AssignStmt':
        case 'AppendStmt':
        case 'PrependStmt':
        case 'DeleteStmt':
        case 'ReplaceStmt': {
          const root = stmt.target.root;
          if (
            !stmt.target.targetRoot &&
            !locals.has(root) &&
            !topLevel.has(root) &&
            !outerNames?.has(root)
          ) {
            registerLocal(
              root,
              stmt.target.rootSpan.start.offset,
              stmt.target.rootSpan.end.offset,
              scopeStart,
              scopeEnd,
              'local',
              locals,
            );
          }
          if (
            stmt.kind === 'ReplaceStmt' &&
            stmt.pattern.kind === 'TextPatternExpr'
          ) {
            preRegisterTextPatternCaptures(
              stmt.pattern,
              scopeStart,
              scopeEnd,
              locals,
            );
          }
          break;
        }
        case 'LetStmt':
          preRegisterPatternLocals(stmt.pattern, scopeStart, scopeEnd, locals);
          break;
        case 'MatchStmt':
          for (const arm of stmt.arms) {
            preRegisterPatternLocals(arm.pattern, scopeStart, scopeEnd, locals);
            preRegisterBodyLocals(
              arm.body,
              scopeStart,
              scopeEnd,
              locals,
              outerNames,
            );
          }
          break;
        case 'CallStmt':
        case 'CommandCallStmt':
        case 'SendStmt':
        case 'AskStmt': {
          if (
            stmt.resultTarget &&
            !locals.has(stmt.resultTarget.name) &&
            !topLevel.has(stmt.resultTarget.name) &&
            !outerNames?.has(stmt.resultTarget.name)
          ) {
            registerLocal(
              stmt.resultTarget.name,
              stmt.resultTarget.span.start.offset,
              stmt.resultTarget.span.end.offset,
              scopeStart,
              scopeEnd,
              'local',
              locals,
            );
          }
          break;
        }
        case 'SetStmt':
        case 'TellStmt':
        case 'WaitStmt':
          break;
        case 'IfStmt':
          for (const branch of stmt.branches) {
            preRegisterBodyLocals(
              branch.body,
              scopeStart,
              scopeEnd,
              locals,
              outerNames,
            );
          }
          if (stmt.elseBody) {
            preRegisterBodyLocals(
              stmt.elseBody,
              scopeStart,
              scopeEnd,
              locals,
              outerNames,
            );
          }
          break;
        case 'ForStmt':
          if (stmt.indexBinding && !locals.has(stmt.indexBinding.name)) {
            registerLocal(
              stmt.indexBinding.name,
              stmt.indexBinding.span.start.offset,
              stmt.indexBinding.span.end.offset,
              scopeStart,
              scopeEnd,
              'local',
              locals,
            );
          }
          if (stmt.binding.kind === 'IdentBinding') {
            if (!locals.has(stmt.binding.name)) {
              registerLocal(
                stmt.binding.name,
                stmt.binding.span.start.offset,
                stmt.binding.span.end.offset,
                scopeStart,
                scopeEnd,
                'local',
                locals,
              );
            }
          } else {
            for (const field of stmt.binding.fields) {
              if (!locals.has(field.binding)) {
                registerLocal(
                  field.binding,
                  field.bindingSpan.start.offset,
                  field.bindingSpan.end.offset,
                  scopeStart,
                  scopeEnd,
                  'local',
                  locals,
                );
              }
            }
          }
          if (stmt.counting && !locals.has(stmt.counting.name)) {
            registerLocal(
              stmt.counting.name,
              stmt.counting.nameSpan.start.offset,
              stmt.counting.nameSpan.end.offset,
              scopeStart,
              scopeEnd,
              'local',
              locals,
            );
          }
          if (stmt.collecting && !locals.has(stmt.collecting.target)) {
            registerLocal(
              stmt.collecting.target,
              stmt.collecting.targetSpan.start.offset,
              stmt.collecting.targetSpan.end.offset,
              scopeStart,
              scopeEnd,
              'local',
              locals,
            );
          }
          preRegisterBodyLocals(
            stmt.body,
            scopeStart,
            scopeEnd,
            locals,
            outerNames,
          );
          break;
        case 'WhileStmt':
        case 'UntilStmt':
        case 'RepeatStmt':
        case 'LoopStmt':
          if (stmt.counting && !locals.has(stmt.counting.name)) {
            registerLocal(
              stmt.counting.name,
              stmt.counting.nameSpan.start.offset,
              stmt.counting.nameSpan.end.offset,
              scopeStart,
              scopeEnd,
              'local',
              locals,
            );
          }
          if (stmt.collecting && !locals.has(stmt.collecting.target)) {
            registerLocal(
              stmt.collecting.target,
              stmt.collecting.targetSpan.start.offset,
              stmt.collecting.targetSpan.end.offset,
              scopeStart,
              scopeEnd,
              'local',
              locals,
            );
          }
          preRegisterBodyLocals(
            stmt.body,
            scopeStart,
            scopeEnd,
            locals,
            outerNames,
          );
          break;
        case 'BreakStmt':
        case 'ContinueStmt':
        case 'SayStmt':
        case 'ReturnStmt':
        case 'ThrowStmt':
        case 'PassStmt':
        case 'VetoStmt':
        case 'ChooseOfferStmt':
          break;
        case 'TryStmt':
          preRegisterBodyLocals(
            stmt.body,
            scopeStart,
            scopeEnd,
            locals,
            outerNames,
          );
          for (const offer of stmt.offers) {
            for (const p of offer.params) {
              if (!locals.has(p.name)) {
                registerLocal(
                  p.name,
                  p.span.start.offset,
                  p.span.end.offset,
                  scopeStart,
                  scopeEnd,
                  'local',
                  locals,
                );
              }
            }
            preRegisterBodyLocals(
              offer.body,
              scopeStart,
              scopeEnd,
              locals,
              outerNames,
            );
          }
          for (const clause of stmt.catches) {
            preRegisterPatternLocals(
              clause.pattern,
              scopeStart,
              scopeEnd,
              locals,
            );
            preRegisterBodyLocals(
              clause.body,
              scopeStart,
              scopeEnd,
              locals,
              outerNames,
            );
          }
          if (stmt.finallyBody) {
            preRegisterBodyLocals(
              stmt.finallyBody,
              scopeStart,
              scopeEnd,
              locals,
              outerNames,
            );
          }
          break;
        case 'WaitJoinStmt':
          if (
            stmt.resultTarget &&
            !locals.has(stmt.resultTarget.name) &&
            !topLevel.has(stmt.resultTarget.name) &&
            !outerNames?.has(stmt.resultTarget.name)
          ) {
            registerLocal(
              stmt.resultTarget.name,
              stmt.resultTarget.span.start.offset,
              stmt.resultTarget.span.end.offset,
              scopeStart,
              scopeEnd,
              'local',
              locals,
            );
          }
          preRegisterBodyLocals(
            stmt.body,
            scopeStart,
            scopeEnd,
            locals,
            outerNames,
          );
          break;
        case 'WaitEventStmt':
          if (
            stmt.resultTarget &&
            !locals.has(stmt.resultTarget.name) &&
            !topLevel.has(stmt.resultTarget.name) &&
            !outerNames?.has(stmt.resultTarget.name)
          ) {
            registerLocal(
              stmt.resultTarget.name,
              stmt.resultTarget.span.start.offset,
              stmt.resultTarget.span.end.offset,
              scopeStart,
              scopeEnd,
              'local',
              locals,
            );
          }
          for (const param of stmt.event.params) {
            preRegisterPatternLocals(
              param.pattern,
              scopeStart,
              scopeEnd,
              locals,
            );
          }
          break;
        case 'WaitBlockStmt':
          if (
            stmt.resultTarget &&
            !locals.has(stmt.resultTarget.name) &&
            !topLevel.has(stmt.resultTarget.name) &&
            !outerNames?.has(stmt.resultTarget.name)
          ) {
            registerLocal(
              stmt.resultTarget.name,
              stmt.resultTarget.span.start.offset,
              stmt.resultTarget.span.end.offset,
              scopeStart,
              scopeEnd,
              'local',
              locals,
            );
          }
          for (const branch of stmt.branches) {
            if (branch.kind === 'WaitEventBranch') {
              for (const param of branch.event.params) {
                preRegisterPatternLocals(
                  param.pattern,
                  scopeStart,
                  scopeEnd,
                  locals,
                );
              }
            }
            preRegisterBodyLocals(
              branch.body,
              scopeStart,
              scopeEnd,
              locals,
              outerNames,
            );
          }
          break;
        case 'TimeoutBlockStmt':
          preRegisterBodyLocals(
            stmt.body,
            scopeStart,
            scopeEnd,
            locals,
            outerNames,
          );
          break;
        case 'TellBlockStmt':
          for (const line of stmt.lines) {
            if (
              line.resultTarget &&
              !locals.has(line.resultTarget.name) &&
              !topLevel.has(line.resultTarget.name) &&
              !outerNames?.has(line.resultTarget.name)
            ) {
              registerLocal(
                line.resultTarget.name,
                line.resultTarget.span.start.offset,
                line.resultTarget.span.end.offset,
                scopeStart,
                scopeEnd,
                'local',
                locals,
              );
            }
          }
          break;
      }
    }
  };

  const visitTarget = (
    target: Extract<CompactStmt, { kind: 'AssignStmt' }>['target'],
    locals: Map<string, CompactSymbol>,
  ): void => {
    if (!target.targetRoot) {
      const sym = locals.get(target.root) ?? topLevel.get(target.root) ?? null;
      occurrences.push({
        name: target.root,
        start: target.rootSpan.start.offset,
        end: target.rootSpan.end.offset,
        isDeclaration: sym?.span.start === target.rootSpan.start.offset,
        target: sym,
      });
    }
    for (const step of target.steps) {
      if (step.kind === 'IndexStep') {
        visitExpr(step.index, locals);
      } else if (step.kind === 'ChunkStep') {
        if (step.index) {
          visitExpr(step.index, locals);
        }
        if (step.start) {
          visitExpr(step.start, locals);
        }
        if (step.end) {
          visitExpr(step.end, locals);
        }
        if (step.delimiter) {
          visitExpr(step.delimiter, locals);
        }
      } else if (step.kind === 'PathStep') {
        visitExpr(step.path, locals);
      }
    }
  };

  const preRegisterTextPatternCaptures = (
    pat: TextPatternExpr,
    scopeStart: number,
    scopeEnd: number,
    locals: Map<string, CompactSymbol>,
  ): void => {
    walkTextPattern(pat, atom => {
      if (atom.kind === 'PatCapture' && !locals.has(atom.name)) {
        registerLocal(
          atom.name,
          atom.nameSpan.start.offset,
          atom.nameSpan.end.offset,
          scopeStart,
          scopeEnd,
          'local',
          locals,
        );
      }
    });
  };

  const preRegisterPatternLocals = (
    pattern: CompactPattern,
    scopeStart: number,
    scopeEnd: number,
    locals: Map<string, CompactSymbol>,
  ): void => {
    switch (pattern.kind) {
      case 'WildcardPattern':
      case 'LiteralPattern':
      case 'PinPattern':
        return;
      case 'IdentPattern':
        if (!locals.has(pattern.name)) {
          registerLocal(
            pattern.name,
            pattern.span.start.offset,
            pattern.span.end.offset,
            scopeStart,
            scopeEnd,
            'local',
            locals,
          );
        }
        return;
      case 'ListPattern':
        for (const item of pattern.items) {
          if (item.kind === 'RestItem') {
            if (item.binding && item.bindingSpan && !locals.has(item.binding)) {
              registerLocal(
                item.binding,
                item.bindingSpan.start.offset,
                item.bindingSpan.end.offset,
                scopeStart,
                scopeEnd,
                'local',
                locals,
              );
            }
          } else {
            preRegisterPatternLocals(
              item.pattern,
              scopeStart,
              scopeEnd,
              locals,
            );
          }
        }
        return;
      case 'MapPattern':
        for (const entry of pattern.entries) {
          preRegisterPatternLocals(entry.pattern, scopeStart, scopeEnd, locals);
        }
        return;
      case 'AliasPattern':
        preRegisterPatternLocals(pattern.pattern, scopeStart, scopeEnd, locals);
        if (!locals.has(pattern.alias)) {
          registerLocal(
            pattern.alias,
            pattern.aliasSpan.start.offset,
            pattern.aliasSpan.end.offset,
            scopeStart,
            scopeEnd,
            'local',
            locals,
          );
        }
        return;
      case 'PathPattern':
        if (pattern.pattern) {
          preRegisterPatternLocals(
            pattern.pattern,
            scopeStart,
            scopeEnd,
            locals,
          );
        }
        return;
      case 'TextPatternPattern':
        preRegisterTextPatternCaptures(
          pattern.pattern,
          scopeStart,
          scopeEnd,
          locals,
        );
        return;
      case 'BinaryPattern':
        for (const field of pattern.fields) {
          if (field.kind === 'BinRestField') {
            if (
              field.binding &&
              field.bindingSpan &&
              !locals.has(field.binding)
            ) {
              registerLocal(
                field.binding,
                field.bindingSpan.start.offset,
                field.bindingSpan.end.offset,
                scopeStart,
                scopeEnd,
                'local',
                locals,
              );
            }
          } else if (
            field.kind === 'BinTypedField' &&
            field.name !== '_' &&
            !locals.has(field.name)
          ) {
            registerLocal(
              field.name,
              field.nameSpan.start.offset,
              field.nameSpan.end.offset,
              scopeStart,
              scopeEnd,
              'local',
              locals,
            );
          }
        }
    }
  };

  const visitTextPatternExpr = (
    pat: TextPatternExpr,
    locals: Map<string, CompactSymbol>,
    recordCaptures: boolean,
  ): void => {
    walkTextPattern(pat, atom => {
      if (atom.kind === 'PatSplice') {
        visitExpr(atom.expr, locals);
      } else if (atom.kind === 'PatCapture' && recordCaptures) {
        const sym = locals.get(atom.name) ?? null;
        occurrences.push({
          name: atom.name,
          start: atom.nameSpan.start.offset,
          end: atom.nameSpan.end.offset,
          isDeclaration: sym?.span.start === atom.nameSpan.start.offset,
          target: sym,
        });
      }
    });
  };

  const visitExpr = (
    expr: CompactExpr,
    locals: Map<string, CompactSymbol>,
  ): void => {
    switch (expr.kind) {
      case 'NameExpr': {
        const target = locals.get(expr.name) ?? topLevel.get(expr.name) ?? null;
        occurrences.push({
          name: expr.name,
          start: expr.span.start.offset,
          end: expr.span.end.offset,
          isDeclaration: false,
          target,
        });
        return;
      }
      case 'NumberExpr':
      case 'BoolExpr':
      case 'NothingExpr':
      case 'StringExpr':
        return;
      case 'TemplateExpr':
        for (const part of expr.parts) {
          if (part.kind === 'expr') {
            visitExpr(part.expr, locals);
          }
        }
        return;
      case 'ListExpr':
        for (const el of expr.elements) {
          visitExpr(el.expr, locals);
        }
        return;
      case 'MapExpr':
        for (const entry of expr.entries) {
          if (entry.kind === 'spread') {
            visitExpr(entry.expr, locals);
          } else if (entry.shorthand && entry.value.kind === 'NameExpr') {
            const target =
              locals.get(entry.value.name) ??
              topLevel.get(entry.value.name) ??
              null;
            occurrences.push({
              name: entry.value.name,
              start: entry.value.span.start.offset,
              end: entry.value.span.end.offset,
              isDeclaration: false,
              shorthandKey: entry.key,
              target,
            });
          } else {
            visitExpr(entry.value, locals);
          }
        }
        return;
      case 'UnaryExpr':
        visitExpr(expr.operand, locals);
        return;
      case 'BinaryExpr':
        visitExpr(expr.left, locals);
        visitExpr(expr.right, locals);
        return;
      case 'RangeExpr':
        visitExpr(expr.start, locals);
        visitExpr(expr.end, locals);
        return;
      case 'TernaryExpr':
        visitExpr(expr.cond, locals);
        visitExpr(expr.thenExpr, locals);
        visitExpr(expr.elseExpr, locals);
        return;
      case 'LambdaExpr': {
        const childLocals = new Map(locals);
        const outerNames = new Set(locals.keys());
        for (const param of expr.params) {
          if (param.default) {
            visitExpr(param.default, locals);
          }
          const sym: CompactSymbol = {
            name: param.name,
            kind: 'param',
            docs: [],
            span: {
              start: param.span.start.offset,
              end: param.span.end.offset,
            },
            scopeStart: expr.span.start.offset,
            scopeEnd: expr.span.end.offset,
          };
          symbols.push(sym);
          childLocals.set(sym.name, sym);
          occurrences.push({
            name: sym.name,
            start: sym.span.start,
            end: sym.span.end,
            isDeclaration: true,
            target: sym,
          });
        }
        if (expr.body.kind === 'expr') {
          visitExpr(expr.body.expr, childLocals);
        } else {
          preRegisterBodyLocals(
            expr.body.stmts,
            expr.span.start.offset,
            expr.span.end.offset,
            childLocals,
            outerNames,
          );
          for (const inner of expr.body.stmts) {
            visitStmt(inner, childLocals);
          }
        }
        return;
      }
      case 'IndexExpr':
        visitExpr(expr.target, locals);
        visitExpr(expr.index, locals);
        return;
      case 'SliceExpr':
        visitExpr(expr.target, locals);
        if (expr.start) {
          visitExpr(expr.start, locals);
        }
        if (expr.end) {
          visitExpr(expr.end, locals);
        }
        return;
      case 'MemberExpr':
        visitExpr(expr.target, locals);
        return;
      case 'CallExpr':
        visitExpr(expr.callee, locals);
        for (const arg of expr.args) {
          visitExpr(arg, locals);
        }
        return;
      case 'AskExpr':
        for (const arg of expr.args) {
          visitExpr(arg.expr, locals);
        }
        return;
      case 'IsExpr':
        visitExpr(expr.expr, locals);
        recordShapeRef(expr.shape.name, expr.shape.span);
        return;
      case 'AsExpr':
        visitExpr(expr.expr, locals);
        return;
      case 'ComprehensionExpr': {
        visitExpr(expr.iterable, locals);
        if (expr.step) {
          visitExpr(expr.step, locals);
        }
        const compLocals = new Map(locals);
        if (expr.indexBinding) {
          const sym = registerLocal(
            expr.indexBinding.name,
            expr.indexBinding.span.start.offset,
            expr.indexBinding.span.end.offset,
            expr.span.start.offset,
            expr.span.end.offset,
            'local',
            compLocals,
          );
          occurrences.push({
            name: sym.name,
            start: expr.indexBinding.span.start.offset,
            end: expr.indexBinding.span.end.offset,
            isDeclaration: true,
            target: sym,
          });
        }
        if (expr.binding.kind === 'IdentBinding') {
          const sym = registerLocal(
            expr.binding.name,
            expr.binding.span.start.offset,
            expr.binding.span.end.offset,
            expr.span.start.offset,
            expr.span.end.offset,
            'local',
            compLocals,
          );
          occurrences.push({
            name: sym.name,
            start: expr.binding.span.start.offset,
            end: expr.binding.span.end.offset,
            isDeclaration: true,
            target: sym,
          });
        } else {
          for (const field of expr.binding.fields) {
            const sym = registerLocal(
              field.binding,
              field.bindingSpan.start.offset,
              field.bindingSpan.end.offset,
              expr.span.start.offset,
              expr.span.end.offset,
              'local',
              compLocals,
            );
            occurrences.push({
              name: sym.name,
              start: field.bindingSpan.start.offset,
              end: field.bindingSpan.end.offset,
              isDeclaration: true,
              ...(field.shorthand ? { shorthandKey: field.key } : {}),
              target: sym,
            });
          }
        }
        if (expr.filter) {
          visitExpr(expr.filter, compLocals);
        }
        visitExpr(expr.expr, compLocals);
        return;
      }
      case 'ChunkExpr':
        visitExpr(expr.target, locals);
        if (expr.index) {
          visitExpr(expr.index, locals);
        }
        if (expr.start) {
          visitExpr(expr.start, locals);
        }
        if (expr.end) {
          visitExpr(expr.end, locals);
        }
        if (expr.delimiter) {
          visitExpr(expr.delimiter, locals);
        }
        return;
      case 'PathExpr':
        for (const seg of expr.segments) {
          if (seg.kind === 'PathHole' || seg.kind === 'PathSplice') {
            visitExpr(seg.expr, locals);
          }
        }
        return;
      case 'PathAccessExpr':
        visitExpr(expr.target, locals);
        visitExpr(expr.path, locals);
        return;
      case 'TextPatternExpr':
        visitTextPatternExpr(expr, locals, false);
        return;
      case 'MatchesExpr':
      case 'EveryMatchExpr':
        visitExpr(expr.pattern, locals);
        visitExpr(expr.target, locals);
        return;
      case 'ReplaceExpr': {
        if (expr.pattern.kind === 'TextPatternExpr') {
          const repLocals = new Map(locals);
          preRegisterTextPatternCaptures(
            expr.pattern,
            expr.span.start.offset,
            expr.span.end.offset,
            repLocals,
          );
          visitTextPatternExpr(expr.pattern, repLocals, true);
          visitExpr(expr.target, locals);
          visitExpr(expr.replacement, repLocals);
        } else {
          visitExpr(expr.pattern, locals);
          visitExpr(expr.target, locals);
          visitExpr(expr.replacement, locals);
        }
        return;
      }
      case 'ParenExpr':
        visitExpr(expr.expr, locals);
        return;
      case 'BinaryBuildExpr':
        for (const field of expr.fields) {
          visitExpr(field.value, locals);
          visitBinarySize(field.fieldType, locals);
        }
        return;
      case 'CanBeExpr':
        visitExpr(expr.expr, locals);
        recordShapeRef(expr.shape.name, expr.shape.span);
        return;
      case 'TargetExpr':
        return;
      case 'PinExpr': {
        const target = locals.get(expr.name) ?? topLevel.get(expr.name) ?? null;
        occurrences.push({
          name: expr.name,
          start: expr.nameSpan.start.offset,
          end: expr.nameSpan.end.offset,
          isDeclaration: false,
          target,
        });
      }
    }
  };

  const visitBinarySize = (
    fieldType: BinaryFieldType | undefined,
    locals: Map<string, CompactSymbol>,
  ): void => {
    if (fieldType?.kind !== 'BinSizeType') {
      return;
    }
    const sz = fieldType.size;
    if (sz.kind === 'BinSizeParen') {
      visitExpr(sz.expr, locals);
    } else if (sz.kind === 'BinSizeName' || sz.kind === 'BinSizePin') {
      const target = locals.get(sz.name) ?? topLevel.get(sz.name) ?? null;
      const s = sz.kind === 'BinSizePin' ? sz.nameSpan : sz.span;
      occurrences.push({
        name: sz.name,
        start: s.start.offset,
        end: s.end.offset,
        isDeclaration: false,
        target,
      });
    }
  };

  const recordResultTarget = (
    target: { readonly name: string; readonly span: Span } | undefined,
    locals: Map<string, CompactSymbol>,
  ): void => {
    if (!target) {
      return;
    }
    const sym = locals.get(target.name) ?? topLevel.get(target.name) ?? null;
    occurrences.push({
      name: target.name,
      start: target.span.start.offset,
      end: target.span.end.offset,
      isDeclaration: sym?.span.start === target.span.start.offset,
      target: sym,
    });
  };

  const visitStmt = (
    stmt: CompactStmt,
    locals: Map<string, CompactSymbol>,
  ): void => {
    switch (stmt.kind) {
      case 'AssignStmt':
        visitExpr(stmt.value, locals);
        visitTarget(stmt.target, locals);
        return;
      case 'AppendStmt':
      case 'PrependStmt':
        visitExpr(stmt.value, locals);
        visitTarget(stmt.target, locals);
        return;
      case 'DeleteStmt':
        visitTarget(stmt.target, locals);
        return;
      case 'LetStmt':
        visitExpr(stmt.value, locals);
        visitPatternInBody(stmt.pattern, locals);
        return;
      case 'MatchStmt':
        visitExpr(stmt.subject, locals);
        for (const arm of stmt.arms) {
          visitPatternInBody(arm.pattern, locals);
          if (arm.guard) {
            visitExpr(arm.guard, locals);
          }
          for (const inner of arm.body) {
            visitStmt(inner, locals);
          }
        }
        return;
      case 'ReplaceStmt':
        if (stmt.pattern.kind === 'TextPatternExpr') {
          visitTextPatternExpr(stmt.pattern, locals, true);
        } else {
          visitExpr(stmt.pattern, locals);
        }
        visitTarget(stmt.target, locals);
        visitExpr(stmt.replacement, locals);
        return;
      case 'IfStmt':
        for (const branch of stmt.branches) {
          visitExpr(branch.cond, locals);
          for (const inner of branch.body) {
            visitStmt(inner, locals);
          }
        }
        if (stmt.elseBody) {
          for (const inner of stmt.elseBody) {
            visitStmt(inner, locals);
          }
        }
        return;
      case 'ForStmt':
        if (stmt.indexBinding) {
          const sym = locals.get(stmt.indexBinding.name) ?? null;
          occurrences.push({
            name: stmt.indexBinding.name,
            start: stmt.indexBinding.span.start.offset,
            end: stmt.indexBinding.span.end.offset,
            isDeclaration:
              sym?.span.start === stmt.indexBinding.span.start.offset,
            target: sym,
          });
        }
        if (stmt.binding.kind === 'IdentBinding') {
          const sym = locals.get(stmt.binding.name) ?? null;
          occurrences.push({
            name: stmt.binding.name,
            start: stmt.binding.span.start.offset,
            end: stmt.binding.span.end.offset,
            isDeclaration: sym?.span.start === stmt.binding.span.start.offset,
            target: sym,
          });
        } else {
          for (const field of stmt.binding.fields) {
            const sym = locals.get(field.binding) ?? null;
            occurrences.push({
              name: field.binding,
              start: field.bindingSpan.start.offset,
              end: field.bindingSpan.end.offset,
              isDeclaration: sym?.span.start === field.bindingSpan.start.offset,
              ...(field.shorthand ? { shorthandKey: field.key } : {}),
              target: sym,
            });
          }
        }
        visitExpr(stmt.iterable, locals);
        if (stmt.step) {
          visitExpr(stmt.step, locals);
        }
        if (stmt.counting) {
          const sym = locals.get(stmt.counting.name) ?? null;
          occurrences.push({
            name: stmt.counting.name,
            start: stmt.counting.nameSpan.start.offset,
            end: stmt.counting.nameSpan.end.offset,
            isDeclaration:
              sym?.span.start === stmt.counting.nameSpan.start.offset,
            target: sym,
          });
        }
        if (stmt.collecting) {
          visitExpr(stmt.collecting.expr, locals);
          const sym = locals.get(stmt.collecting.target) ?? null;
          occurrences.push({
            name: stmt.collecting.target,
            start: stmt.collecting.targetSpan.start.offset,
            end: stmt.collecting.targetSpan.end.offset,
            isDeclaration:
              sym?.span.start === stmt.collecting.targetSpan.start.offset,
            target: sym,
          });
        }
        for (const inner of stmt.body) {
          visitStmt(inner, locals);
        }
        return;
      case 'WhileStmt':
      case 'UntilStmt':
        visitExpr(stmt.cond, locals);
        if (stmt.counting) {
          const sym = locals.get(stmt.counting.name) ?? null;
          occurrences.push({
            name: stmt.counting.name,
            start: stmt.counting.nameSpan.start.offset,
            end: stmt.counting.nameSpan.end.offset,
            isDeclaration:
              sym?.span.start === stmt.counting.nameSpan.start.offset,
            target: sym,
          });
        }
        if (stmt.collecting) {
          visitExpr(stmt.collecting.expr, locals);
          const sym = locals.get(stmt.collecting.target) ?? null;
          occurrences.push({
            name: stmt.collecting.target,
            start: stmt.collecting.targetSpan.start.offset,
            end: stmt.collecting.targetSpan.end.offset,
            isDeclaration:
              sym?.span.start === stmt.collecting.targetSpan.start.offset,
            target: sym,
          });
        }
        for (const inner of stmt.body) {
          visitStmt(inner, locals);
        }
        return;
      case 'RepeatStmt':
        visitExpr(stmt.count, locals);
        if (stmt.counting) {
          const sym = locals.get(stmt.counting.name) ?? null;
          occurrences.push({
            name: stmt.counting.name,
            start: stmt.counting.nameSpan.start.offset,
            end: stmt.counting.nameSpan.end.offset,
            isDeclaration:
              sym?.span.start === stmt.counting.nameSpan.start.offset,
            target: sym,
          });
        }
        if (stmt.collecting) {
          visitExpr(stmt.collecting.expr, locals);
          const sym = locals.get(stmt.collecting.target) ?? null;
          occurrences.push({
            name: stmt.collecting.target,
            start: stmt.collecting.targetSpan.start.offset,
            end: stmt.collecting.targetSpan.end.offset,
            isDeclaration:
              sym?.span.start === stmt.collecting.targetSpan.start.offset,
            target: sym,
          });
        }
        for (const inner of stmt.body) {
          visitStmt(inner, locals);
        }
        return;
      case 'LoopStmt':
        if (stmt.counting) {
          const sym = locals.get(stmt.counting.name) ?? null;
          occurrences.push({
            name: stmt.counting.name,
            start: stmt.counting.nameSpan.start.offset,
            end: stmt.counting.nameSpan.end.offset,
            isDeclaration:
              sym?.span.start === stmt.counting.nameSpan.start.offset,
            target: sym,
          });
        }
        if (stmt.collecting) {
          visitExpr(stmt.collecting.expr, locals);
          const sym = locals.get(stmt.collecting.target) ?? null;
          occurrences.push({
            name: stmt.collecting.target,
            start: stmt.collecting.targetSpan.start.offset,
            end: stmt.collecting.targetSpan.end.offset,
            isDeclaration:
              sym?.span.start === stmt.collecting.targetSpan.start.offset,
            target: sym,
          });
        }
        for (const inner of stmt.body) {
          visitStmt(inner, locals);
        }
        return;
      case 'BreakStmt':
      case 'ContinueStmt':
        return;
      case 'CallStmt':
        visitExpr(stmt.call, locals);
        recordResultTarget(stmt.resultTarget, locals);
        return;
      case 'SayStmt':
        visitExpr(stmt.arg, locals);
        return;
      case 'ReturnStmt':
        if (stmt.value) {
          visitExpr(stmt.value, locals);
        }
        return;
      case 'SetStmt':
        visitExpr(stmt.value, locals);
        visitTarget(stmt.target, locals);
        return;
      case 'CommandCallStmt': {
        const sel = selectorKey(
          stmt.name,
          stmt.args.slice(1).map(a => a.label),
        );
        const handlerSym = handlersBySelector.get(sel) ?? null;
        occurrences.push({
          name: stmt.name,
          start: stmt.nameSpan.start.offset,
          end: stmt.nameSpan.end.offset,
          isDeclaration: false,
          target: handlerSym,
        });
        for (const arg of stmt.args) {
          visitExpr(arg.expr, locals);
        }
        recordResultTarget(stmt.resultTarget, locals);
        return;
      }
      case 'SendStmt':
        visitExpr(stmt.receiver, locals);
        if (stmt.computedMessage) {
          visitExpr(stmt.computedMessage, locals);
        }
        for (const arg of stmt.args) {
          visitExpr(arg.expr, locals);
        }
        recordResultTarget(stmt.resultTarget, locals);
        return;
      case 'AskStmt':
        for (const arg of stmt.args) {
          visitExpr(arg.expr, locals);
        }
        recordResultTarget(stmt.resultTarget, locals);
        return;
      case 'TellStmt':
        for (const arg of stmt.args) {
          visitExpr(arg.expr, locals);
        }
        return;
      case 'WaitStmt':
        visitExpr(stmt.duration, locals);
        return;
      case 'ThrowStmt':
        visitExpr(stmt.value, locals);
        return;
      case 'PassStmt':
        if (stmt.message && stmt.messageSpan) {
          const sel = selectorKey(
            stmt.message,
            (stmt.labels ?? []).map(l => l.name),
          );
          const handlerSym = handlersBySelector.get(sel) ?? null;
          occurrences.push({
            name: stmt.message,
            start: stmt.messageSpan.start.offset,
            end: stmt.messageSpan.end.offset,
            isDeclaration: false,
            target: handlerSym,
          });
        }
        return;
      case 'VetoStmt':
        if (stmt.value) {
          visitExpr(stmt.value, locals);
        }
        return;
      case 'TryStmt': {
        const tryOffers = new Map<string, CompactSymbol>();
        for (const offer of stmt.offers) {
          const offerSym: CompactSymbol = {
            name: offer.name,
            kind: 'offer',
            docs: [],
            params: offer.params.map(p => p.name),
            span: {
              start: offer.nameSpan.start.offset,
              end: offer.nameSpan.end.offset,
            },
            scopeStart: stmt.span.start.offset,
            scopeEnd: stmt.span.end.offset,
          };
          symbols.push(offerSym);
          tryOffers.set(offer.name, offerSym);
          if (!fileOffers.has(offer.name)) {
            fileOffers.set(offer.name, offerSym);
          }
          occurrences.push({
            name: offer.name,
            start: offer.nameSpan.start.offset,
            end: offer.nameSpan.end.offset,
            isDeclaration: true,
            target: offerSym,
          });
        }
        activeOffers.push(tryOffers);
        try {
          for (const inner of stmt.body) {
            visitStmt(inner, locals);
          }
          for (const offer of stmt.offers) {
            for (const p of offer.params) {
              const sym = locals.get(p.name) ?? null;
              occurrences.push({
                name: p.name,
                start: p.span.start.offset,
                end: p.span.end.offset,
                isDeclaration: sym?.span.start === p.span.start.offset,
                target: sym,
              });
            }
            for (const inner of offer.body) {
              visitStmt(inner, locals);
            }
          }
          for (const clause of stmt.catches) {
            visitPatternInBody(clause.pattern, locals);
            if (clause.guard) {
              visitExpr(clause.guard, locals);
            }
            for (const inner of clause.body) {
              visitStmt(inner, locals);
            }
          }
          if (stmt.finallyBody) {
            for (const inner of stmt.finallyBody) {
              visitStmt(inner, locals);
            }
          }
        } finally {
          activeOffers.pop();
        }
        return;
      }
      case 'ChooseOfferStmt': {
        let offerSym: CompactSymbol | null = null;
        for (let i = activeOffers.length - 1; i >= 0; i--) {
          const found = activeOffers[i]!.get(stmt.name);
          if (found) {
            offerSym = found;
            break;
          }
        }
        offerSym ??= fileOffers.get(stmt.name) ?? null;
        occurrences.push({
          name: stmt.name,
          start: stmt.nameSpan.start.offset,
          end: stmt.nameSpan.end.offset,
          isDeclaration: false,
          target: offerSym,
        });
        for (const arg of stmt.args) {
          visitExpr(arg, locals);
        }
        return;
      }
      case 'WaitJoinStmt':
        for (const inner of stmt.body) {
          visitStmt(inner, locals);
        }
        recordResultTarget(stmt.resultTarget, locals);
        return;
      case 'WaitEventStmt':
        if (stmt.from) {
          visitExpr(stmt.from, locals);
        }
        for (const param of stmt.event.params) {
          visitPatternInBody(param.pattern, locals);
        }
        if (stmt.timeout) {
          visitExpr(stmt.timeout, locals);
        }
        if (stmt.guard) {
          visitExpr(stmt.guard, locals);
        }
        recordResultTarget(stmt.resultTarget, locals);
        return;
      case 'WaitBlockStmt':
        for (const branch of stmt.branches) {
          if (branch.kind === 'WaitEventBranch') {
            if (branch.from) {
              visitExpr(branch.from, locals);
            }
            for (const param of branch.event.params) {
              visitPatternInBody(param.pattern, locals);
            }
            if (branch.guard) {
              visitExpr(branch.guard, locals);
            }
          } else {
            visitExpr(branch.duration, locals);
          }
          for (const inner of branch.body) {
            visitStmt(inner, locals);
          }
        }
        recordResultTarget(stmt.resultTarget, locals);
        return;
      case 'TimeoutBlockStmt':
        visitExpr(stmt.duration, locals);
        for (const inner of stmt.body) {
          visitStmt(inner, locals);
        }
        return;
      case 'TellBlockStmt':
        for (const line of stmt.lines) {
          for (const arg of line.args) {
            visitExpr(arg.expr, locals);
          }
          recordResultTarget(line.resultTarget, locals);
        }
    }
  };

  const registerPatternParams = (
    pattern: CompactPattern,
    scopeStart: number,
    scopeEnd: number,
    locals: Map<string, CompactSymbol>,
  ): void => {
    switch (pattern.kind) {
      case 'WildcardPattern':
      case 'LiteralPattern':
        return;
      case 'PinPattern': {
        const target =
          locals.get(pattern.name) ?? topLevel.get(pattern.name) ?? null;
        occurrences.push({
          name: pattern.name,
          start: pattern.nameSpan.start.offset,
          end: pattern.nameSpan.end.offset,
          isDeclaration: false,
          target,
        });
        return;
      }
      case 'IdentPattern': {
        const sym = registerLocal(
          pattern.name,
          pattern.span.start.offset,
          pattern.span.end.offset,
          scopeStart,
          scopeEnd,
          'param',
          locals,
        );
        occurrences.push({
          name: sym.name,
          start: pattern.span.start.offset,
          end: pattern.span.end.offset,
          isDeclaration: sym.span.start === pattern.span.start.offset,
          target: sym,
        });
        return;
      }
      case 'ListPattern':
        for (const item of pattern.items) {
          if (item.kind === 'RestItem') {
            if (item.binding && item.bindingSpan) {
              const sym = registerLocal(
                item.binding,
                item.bindingSpan.start.offset,
                item.bindingSpan.end.offset,
                scopeStart,
                scopeEnd,
                'param',
                locals,
              );
              occurrences.push({
                name: sym.name,
                start: item.bindingSpan.start.offset,
                end: item.bindingSpan.end.offset,
                isDeclaration: sym.span.start === item.bindingSpan.start.offset,
                target: sym,
              });
            }
          } else {
            registerPatternParams(item.pattern, scopeStart, scopeEnd, locals);
          }
        }
        return;
      case 'MapPattern':
        for (const entry of pattern.entries) {
          if (entry.shorthand && entry.pattern.kind === 'IdentPattern') {
            const sym = registerLocal(
              entry.pattern.name,
              entry.pattern.span.start.offset,
              entry.pattern.span.end.offset,
              scopeStart,
              scopeEnd,
              'param',
              locals,
            );
            occurrences.push({
              name: sym.name,
              start: entry.pattern.span.start.offset,
              end: entry.pattern.span.end.offset,
              isDeclaration: sym.span.start === entry.pattern.span.start.offset,
              shorthandKey: entry.key,
              target: sym,
            });
          } else {
            registerPatternParams(entry.pattern, scopeStart, scopeEnd, locals);
          }
        }
        return;
      case 'AliasPattern': {
        registerPatternParams(pattern.pattern, scopeStart, scopeEnd, locals);
        const sym = registerLocal(
          pattern.alias,
          pattern.aliasSpan.start.offset,
          pattern.aliasSpan.end.offset,
          scopeStart,
          scopeEnd,
          'param',
          locals,
        );
        occurrences.push({
          name: sym.name,
          start: pattern.aliasSpan.start.offset,
          end: pattern.aliasSpan.end.offset,
          isDeclaration: sym.span.start === pattern.aliasSpan.start.offset,
          target: sym,
        });
        return;
      }
      case 'PathPattern':
        visitExpr(pattern.path, locals);
        if (pattern.pattern) {
          registerPatternParams(pattern.pattern, scopeStart, scopeEnd, locals);
        }
        return;
      case 'TextPatternPattern':
        preRegisterTextPatternCaptures(
          pattern.pattern,
          scopeStart,
          scopeEnd,
          locals,
        );
        visitTextPatternExpr(pattern.pattern, locals, true);
        return;
      case 'BinaryPattern':
        for (const field of pattern.fields) {
          if (field.kind === 'BinRestField') {
            if (field.binding && field.bindingSpan) {
              const sym = registerLocal(
                field.binding,
                field.bindingSpan.start.offset,
                field.bindingSpan.end.offset,
                scopeStart,
                scopeEnd,
                'param',
                locals,
              );
              occurrences.push({
                name: sym.name,
                start: field.bindingSpan.start.offset,
                end: field.bindingSpan.end.offset,
                isDeclaration:
                  sym.span.start === field.bindingSpan.start.offset,
                target: sym,
              });
            }
          } else if (field.kind === 'BinTypedField') {
            visitBinarySize(field.fieldType, locals);
            if (field.name !== '_') {
              const sym = registerLocal(
                field.name,
                field.nameSpan.start.offset,
                field.nameSpan.end.offset,
                scopeStart,
                scopeEnd,
                'param',
                locals,
              );
              occurrences.push({
                name: sym.name,
                start: field.nameSpan.start.offset,
                end: field.nameSpan.end.offset,
                isDeclaration: sym.span.start === field.nameSpan.start.offset,
                target: sym,
              });
            }
          }
        }
    }
  };

  const visitPatternInBody = (
    pattern: CompactPattern,
    locals: Map<string, CompactSymbol>,
  ): void => {
    switch (pattern.kind) {
      case 'WildcardPattern':
      case 'LiteralPattern':
        return;
      case 'PinPattern': {
        const target =
          locals.get(pattern.name) ?? topLevel.get(pattern.name) ?? null;
        occurrences.push({
          name: pattern.name,
          start: pattern.nameSpan.start.offset,
          end: pattern.nameSpan.end.offset,
          isDeclaration: false,
          target,
        });
        return;
      }
      case 'IdentPattern': {
        const sym = locals.get(pattern.name) ?? null;
        occurrences.push({
          name: pattern.name,
          start: pattern.span.start.offset,
          end: pattern.span.end.offset,
          isDeclaration: sym?.span.start === pattern.span.start.offset,
          target: sym,
        });
        return;
      }
      case 'ListPattern':
        for (const item of pattern.items) {
          if (item.kind === 'RestItem') {
            if (item.binding && item.bindingSpan) {
              const sym = locals.get(item.binding) ?? null;
              occurrences.push({
                name: item.binding,
                start: item.bindingSpan.start.offset,
                end: item.bindingSpan.end.offset,
                isDeclaration:
                  sym?.span.start === item.bindingSpan.start.offset,
                target: sym,
              });
            }
          } else {
            visitPatternInBody(item.pattern, locals);
          }
        }
        return;
      case 'MapPattern':
        for (const entry of pattern.entries) {
          if (entry.shorthand && entry.pattern.kind === 'IdentPattern') {
            const sym = locals.get(entry.pattern.name) ?? null;
            occurrences.push({
              name: entry.pattern.name,
              start: entry.pattern.span.start.offset,
              end: entry.pattern.span.end.offset,
              isDeclaration:
                sym?.span.start === entry.pattern.span.start.offset,
              shorthandKey: entry.key,
              target: sym,
            });
          } else {
            visitPatternInBody(entry.pattern, locals);
          }
        }
        return;
      case 'AliasPattern': {
        visitPatternInBody(pattern.pattern, locals);
        const sym = locals.get(pattern.alias) ?? null;
        occurrences.push({
          name: pattern.alias,
          start: pattern.aliasSpan.start.offset,
          end: pattern.aliasSpan.end.offset,
          isDeclaration: sym?.span.start === pattern.aliasSpan.start.offset,
          target: sym,
        });
        return;
      }
      case 'PathPattern':
        visitExpr(pattern.path, locals);
        if (pattern.pattern) {
          visitPatternInBody(pattern.pattern, locals);
        }
        return;
      case 'TextPatternPattern':
        visitTextPatternExpr(pattern.pattern, locals, true);
        return;
      case 'BinaryPattern':
        for (const field of pattern.fields) {
          if (field.kind === 'BinRestField') {
            if (field.binding && field.bindingSpan) {
              const sym = locals.get(field.binding) ?? null;
              occurrences.push({
                name: field.binding,
                start: field.bindingSpan.start.offset,
                end: field.bindingSpan.end.offset,
                isDeclaration:
                  sym?.span.start === field.bindingSpan.start.offset,
                target: sym,
              });
            }
          } else if (field.kind === 'BinTypedField') {
            visitBinarySize(field.fieldType, locals);
            if (field.name !== '_') {
              const sym = locals.get(field.name) ?? null;
              occurrences.push({
                name: field.name,
                start: field.nameSpan.start.offset,
                end: field.nameSpan.end.offset,
                isDeclaration: sym?.span.start === field.nameSpan.start.offset,
                target: sym,
              });
            }
          }
        }
    }
  };

  for (const decl of program.declarations) {
    if (decl.kind === 'UseDecl') {
      continue;
    }
    if (decl.kind === 'ShapeDecl') {
      visitShapeExpr(decl.shape);
      continue;
    }
    if (decl.kind === 'StateDecl' || decl.kind === 'ConstDecl') {
      if (decl.init) {
        visitExpr(decl.init, new Map());
      }
      continue;
    }
    const locals = new Map<string, CompactSymbol>();
    if (decl.kind === 'OnDecl') {
      for (const param of decl.params) {
        registerPatternParams(
          param.pattern,
          decl.span.start.offset,
          decl.span.end.offset,
          locals,
        );
        if (param.shape) {
          recordShapeRef(param.shape.name, param.shape.span);
        }
      }
      if (decl.guard) {
        visitExpr(decl.guard, locals);
      }
      if (decl.modifiers) {
        for (const mod of decl.modifiers) {
          if (mod.kind === 'during') {
            const sym = registerLocal(
              mod.name,
              mod.nameSpan.start.offset,
              mod.nameSpan.end.offset,
              decl.span.start.offset,
              decl.span.end.offset,
              'param',
              locals,
            );
            occurrences.push({
              name: sym.name,
              start: mod.nameSpan.start.offset,
              end: mod.nameSpan.end.offset,
              isDeclaration: sym.span.start === mod.nameSpan.start.offset,
              target: sym,
            });
          }
        }
      }
    } else {
      for (const param of decl.params) {
        if (param.shape) {
          recordShapeRef(param.shape.name, param.shape.span);
        }
        if (param.default) {
          visitExpr(param.default, new Map());
        }
        const sym = registerLocal(
          param.name,
          param.span.start.offset,
          param.span.end.offset,
          decl.span.start.offset,
          decl.span.end.offset,
          'param',
          locals,
        );
        occurrences.push({
          name: sym.name,
          start: sym.span.start,
          end: sym.span.end,
          isDeclaration: true,
          target: sym,
        });
      }
    }
    preRegisterBodyLocals(
      decl.body,
      decl.span.start.offset,
      decl.span.end.offset,
      locals,
    );
    if (decl.kind === 'OnDecl' && decl.finallyBody) {
      preRegisterBodyLocals(
        decl.finallyBody,
        decl.span.start.offset,
        decl.span.end.offset,
        locals,
      );
    }
    for (const stmt of decl.body) {
      visitStmt(stmt, locals);
    }
    if (decl.kind === 'OnDecl' && decl.finallyBody) {
      for (const stmt of decl.finallyBody) {
        visitStmt(stmt, locals);
      }
    }
  }

  return { symbols, occurrences };
};

/**
 * Resilient scanner for malformed drafts where `parse()` failed: extracts
 * top-level `on`/`fn`/`state`/`const` declarations, parameters, local
 * assignments, and identifier occurrences so completion, hover and go-to-def
 * degrade gracefully while the user is typing.
 */
const buildFallbackIndex = (text: string): CompactIndex => {
  const symbols: CompactSymbol[] = [];
  const topLevel = new Map<string, CompactSymbol>();
  const lines = text.split(/\r\n|\r|\n/gu);
  const lineOffsets = starts(text);

  let pendingDocs: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const trimmed = line.trim();
    const docMatch = /^\/\/\/(.*)$/u.exec(trimmed);
    if (docMatch) {
      pendingDocs.push(docMatch[1]!.trim());
      continue;
    }
    const declMatch =
      /^[ \t]*(on|fn|state|const)[ \t]+([A-Za-z_][A-Za-z0-9_]*)(?:[ \t]*\(([^)]*)\))?/u.exec(
        line,
      );
    if (declMatch) {
      const kw = declMatch[1] as 'const' | 'fn' | 'on' | 'state';
      const name = declMatch[2]!;
      const nameIndex = line.indexOf(name, line.indexOf(kw) + kw.length);
      const start = lineOffsets[i]! + nameIndex;
      const params =
        declMatch[3] !== undefined
          ? declMatch[3]
              .split(',')
              .map(p => p.trim())
              .filter(p => /^[A-Za-z_][A-Za-z0-9_]*$/u.test(p))
          : undefined;
      const sym: CompactSymbol = {
        name,
        kind: kw,
        docs: pendingDocs,
        ...(params ? { params } : {}),
        span: { start, end: start + name.length },
        scopeStart: 0,
        scopeEnd: text.length,
      };
      symbols.push(sym);
      if (!topLevel.has(name)) {
        topLevel.set(name, sym);
      }
      if (declMatch[3] !== undefined) {
        const parenOffset = line.indexOf('(') + 1;
        for (const m of declMatch[3].matchAll(/[A-Za-z_][A-Za-z0-9_]*/gu)) {
          const pName = m[0];
          const pStart = lineOffsets[i]! + parenOffset + m.index;
          symbols.push({
            name: pName,
            kind: 'param',
            docs: [],
            span: { start: pStart, end: pStart + pName.length },
            scopeStart: lineOffsets[i]!,
            scopeEnd: text.length,
          });
        }
      }
    } else if (/^[ \t]*([A-Za-z_][A-Za-z0-9_]*)[ \t]*=(?!=)/u.test(line)) {
      const assign = /^[ \t]*([A-Za-z_][A-Za-z0-9_]*)[ \t]*=(?!=)/u.exec(line)!;
      const name = assign[1]!;
      if (!COMPACT_NON_ASSIGNABLE_KEYWORDS.has(name) && !topLevel.has(name)) {
        const start = lineOffsets[i]! + line.indexOf(name);
        symbols.push({
          name,
          kind: 'local',
          docs: [],
          span: { start, end: start + name.length },
          scopeStart: 0,
          scopeEnd: text.length,
        });
      }
    }
    if (trimmed !== '' && !trimmed.startsWith('//')) {
      pendingDocs = [];
    }
  }

  const occurrences: CompactOccurrence[] = [];
  for (const match of text.matchAll(/[A-Za-z_][A-Za-z0-9_]*/gu)) {
    const name = match[0];
    const start = match.index;
    const end = start + name.length;
    const before = text.slice(Math.max(0, start - 2), start);
    if (before.endsWith('.')) {
      continue;
    }
    const target =
      symbols.find(
        s => s.name === name && s.scopeStart <= start && start <= s.scopeEnd,
      ) ??
      topLevel.get(name) ??
      null;
    occurrences.push({
      name,
      start,
      end,
      isDeclaration: target?.span.start === start,
      target,
    });
  }
  return { symbols, occurrences };
};

const indexOf = (analysis: Analysis): CompactIndex =>
  analysis.compact?.program
    ? buildAstIndex(analysis.document.text, analysis.compact.program)
    : buildFallbackIndex(analysis.document.text);

/**
 * Authored occurrences of an exported declaration (`fn` or `const`) inside a
 * `.nt` Library, used by `.talk` callers for `references` and `rename`.
 * Returns `null` when the `.nt` Library has syntax errors (no reliable AST).
 */
export const compactLibraryOccurrences = (
  analysis: Analysis,
  exportName: string,
):
  | {
      declaration: boolean;
      end: number;
      shorthandKey?: string;
      start: number;
    }[]
  | null => {
  if (!analysis.compact?.program) {
    return null;
  }
  const index = buildAstIndex(analysis.document.text, analysis.compact.program);
  const target = index.symbols.find(
    s => (s.kind === 'fn' || s.kind === 'const') && s.name === exportName,
  );
  if (!target) {
    return [];
  }
  return index.occurrences
    .filter(o => o.target === target)
    .map(o => ({
      start: o.start,
      end: o.end,
      declaration: o.isDeclaration,
      ...(o.shorthandKey === undefined ? {} : { shorthandKey: o.shorthandKey }),
    }));
};

/** Checks whether renaming `target` in `index` to `newName` would capture or collide with an existing binding. */
const hasCompactScopeConflict = (
  index: CompactIndex,
  target: CompactSymbol,
  newName: string,
): boolean => {
  const isTopLevel =
    target.kind === 'fn' ||
    target.kind === 'on' ||
    target.kind === 'shape' ||
    target.kind === 'import' ||
    target.kind === 'state' ||
    target.kind === 'const';
  if (isTopLevel) {
    if (
      index.symbols.some(
        s =>
          s !== target &&
          s.name === newName &&
          (s.kind === 'fn' ||
            s.kind === 'on' ||
            s.kind === 'shape' ||
            s.kind === 'import' ||
            s.kind === 'state' ||
            s.kind === 'const'),
      )
    ) {
      return true;
    }
    const refOffsets = index.occurrences
      .filter(o => o.target === target && !o.isDeclaration)
      .map(o => o.start);
    return index.symbols.some(
      s =>
        (s.kind === 'local' || s.kind === 'param') &&
        s.name === newName &&
        refOffsets.some(pos => s.scopeStart <= pos && pos <= s.scopeEnd),
    );
  }
  if (
    index.symbols.some(
      s =>
        s !== target &&
        s.name === newName &&
        s.scopeStart === target.scopeStart &&
        s.scopeEnd === target.scopeEnd,
    )
  ) {
    return true;
  }
  return index.occurrences.some(
    o =>
      o.target !== target &&
      o.name === newName &&
      target.scopeStart <= o.start &&
      o.start <= target.scopeEnd,
  );
};

/** Whether renaming a `.nt` Library export to `newName` is disallowed or conflicts inside that Library. */
export const compactLibraryRenameError = (
  analysis: Analysis,
  exportName: string,
  newName: string,
): string | null => {
  if (!analysis.compact?.program) {
    return `Cannot rename inside ${analysis.document.uri} while it has syntax errors`;
  }
  if (
    COMPACT_RENAME_FORBIDDEN.has(newName) ||
    NORTHTALK_RESERVED.has(newName)
  ) {
    return `Public name '${newName}' conflicts with a Compact or NorthTalk reserved word`;
  }
  const index = buildAstIndex(analysis.document.text, analysis.compact.program);
  const target = index.symbols.find(
    s => (s.kind === 'fn' || s.kind === 'const') && s.name === exportName,
  );
  if (target && hasCompactScopeConflict(index, target, newName)) {
    return `The name ${newName} is already bound in ${analysis.document.uri}`;
  }
  return null;
};

const isWordChar = (ch: string | undefined): boolean =>
  ch !== undefined && /[A-Za-z0-9_]/u.test(ch);

/** Extracts the identifier under or immediately touching `offset`. */
const wordAt = (
  text: string,
  offset: number,
): { end: number; name: string; start: number } | null => {
  let start = offset;
  while (start > 0 && isWordChar(text[start - 1])) {
    start--;
  }
  let end = offset;
  while (end < text.length && isWordChar(text[end])) {
    end++;
  }
  if (start === end) {
    return null;
  }
  const name = text.slice(start, end);
  return /^[A-Za-z_]/u.test(name) ? { name, start, end } : null;
};

/** Detects `receiver.` or `receiver?.` right before `offset` (or before `wordStart`). */
const memberAccessBefore = (
  text: string,
  wordStart: number,
): { optional: boolean; receiver: string } | null => {
  const prefix = text.slice(0, wordStart);
  const match = /([A-Za-z_][A-Za-z0-9_]*)[ \t]*(\??)\.[ \t]*$/u.exec(prefix);
  if (!match) {
    return null;
  }
  return { receiver: match[1]!, optional: match[2] === '?' };
};

const objectKindOf = (receiver: string, manifest: HostManifest | null) => {
  if (!manifest) {
    return undefined;
  }
  const kindName =
    receiver === 'me'
      ? manifest.ownerKind
      : manifest.objectsKinds.get(receiver);
  return kindName ? manifest.objectKinds.get(kindName) : undefined;
};

const formatHover = (
  text: string,
  client: ClientFeatures,
): { contents: { kind: 'markdown' | 'plaintext'; value: string } } => ({
  contents: { kind: client.markdown ? 'markdown' : 'plaintext', value: text },
});

const symbolHeader = (sym: CompactSymbol): string => {
  switch (sym.kind) {
    case 'fn':
      return `fn ${sym.name}(${(sym.params ?? []).join(', ')})`;
    case 'on':
      return `on ${sym.name}(${(sym.params ?? []).join(', ')})`;
    case 'state':
      return `state ${sym.name}`;
    case 'const':
      return `const ${sym.name}`;
    case 'shape':
      return `shape ${sym.name}`;
    case 'import':
      return `import ${sym.name}`;
    case 'param':
      return `parameter ${sym.name}`;
    case 'local':
      return `local ${sym.name}`;
    case 'offer':
      return `offer ${sym.name}(${(sym.params ?? []).join(', ')})`;
  }
};

// --------------------------------------------------- LSP feature implementations

export const compactCompletion = (
  analysis: Analysis,
  offset: number,
  manifest: HostManifest | null,
  analyses: WorkspaceSnapshot,
) => {
  const text = analysis.document.text;
  const current = wordAt(text, offset);
  const wordStart = current?.start ?? offset;
  const member = memberAccessBefore(text, wordStart);

  // Member completion: `object.prop` or `grant.operation`.
  if (member) {
    const items: {
      detail?: string;
      documentation?: string;
      kind: number;
      label: string;
    }[] = [];
    const kind = objectKindOf(member.receiver, manifest);
    if (kind) {
      for (const [propName, prop] of kind.props) {
        items.push({
          label: propName,
          kind: 10, // Property
          detail: prop.readOnly ? `${kind.name} (read-only)` : kind.name,
        });
      }
    }
    const grantOps = manifest?.grants.get(member.receiver);
    if (grantOps) {
      for (const [opName, op] of grantOps) {
        items.push({
          label: opName,
          kind: 2, // Method
          detail: `${member.receiver}.${opName} (${op.mode})`,
          ...(op.description ? { documentation: op.description } : {}),
        });
      }
    }
    return { isIncomplete: false, items };
  }

  const seen = new Set<string>();
  const items: {
    detail?: string;
    documentation?: string;
    kind: number;
    label: string;
  }[] = [];
  const push = (item: (typeof items)[number]) => {
    if (seen.has(item.label)) {
      return;
    }
    seen.add(item.label);
    items.push(item);
  };

  // In-scope Compact declarations, params and locals.
  const index = indexOf(analysis);
  for (const sym of index.symbols) {
    if (sym.scopeStart <= offset && offset <= sym.scopeEnd) {
      push({
        label: sym.name,
        kind: sym.kind === 'fn' || sym.kind === 'on' ? 3 : 6,
        detail: symbolHeader(sym),
        ...(sym.docs.length ? { documentation: sym.docs.join('\n') } : {}),
      });
    }
  }

  // Host Manifest objects and grants.
  if (manifest) {
    for (const [objName, kindName] of manifest.objectsKinds) {
      push({ label: objName, kind: 6, detail: `Host Object (${kindName})` });
    }
    for (const [grantName, capName] of manifest.capabilities) {
      push({ label: grantName, kind: 9, detail: `Grant (${capName})` });
    }
  }

  // Workspace Library exports (both `.talk` and `.nt` Libraries).
  for (const [libName, libExports] of Object.entries(analyses.libraryExports)) {
    for (const [exportName, info] of Object.entries(libExports)) {
      const exportKind = typeof info === 'string' ? info : info.kind;
      push({
        label: exportName,
        kind: exportKind === 'constant' ? 21 : 3,
        detail: `${exportKind} (Library ${libName})`,
      });
    }
  }

  // Built-ins.
  for (const [name, doc] of Object.entries(builtinDocs)) {
    push({
      label: name,
      kind: doc.call.includes('(') ? 3 : 21,
      detail: doc.call,
      documentation: doc.gives,
    });
  }

  // Compact keywords.
  for (const kw of [...COMPACT_DECL_KEYWORDS, ...COMPACT_BODY_KEYWORDS]) {
    push({ label: kw, kind: 14, detail: 'keyword' });
  }

  return { isIncomplete: false, items };
};

export const compactHover = (
  analyses: WorkspaceSnapshot,
  analysis: Analysis,
  offset: number,
  manifest: HostManifest | null,
  client: ClientFeatures,
) => {
  const text = analysis.document.text;
  const word = wordAt(text, offset);
  if (!word) {
    return null;
  }
  const member = memberAccessBefore(text, word.start);
  if (member) {
    const kind = objectKindOf(member.receiver, manifest);
    const prop = kind?.props.get(word.name);
    if (kind && prop) {
      const shapeText =
        prop.shape.k === 'kind'
          ? prop.shape.kind
          : prop.shape.k === 'object'
            ? prop.shape.kind
            : prop.shape.k === 'quantity'
              ? prop.shape.unit
              : prop.shape.k;
      const access = prop.readOnly ? 'read-only ' : '';
      return formatHover(
        `${kind.name}.${word.name}: ${access}${shapeText}`,
        client,
      );
    }
    const op = manifest?.grants.get(member.receiver)?.get(word.name);
    if (op) {
      return formatHover(
        operationText(
          dictionaryOperation(member.receiver, op),
          client.markdown ? 'markdown' : 'plaintext',
        ),
        client,
      );
    }
    return null;
  }

  const format = client.markdown ? 'markdown' : 'plaintext';
  const index = indexOf(analysis);
  const occ = index.occurrences.find(o => o.start <= offset && offset <= o.end);
  const sym =
    occ?.target ??
    index.symbols.find(
      s =>
        s.name === word.name && s.scopeStart <= offset && offset <= s.scopeEnd,
    );
  if (sym) {
    const lines = [symbolHeader(sym)];
    if (sym.docs.length) {
      lines.push('', ...sym.docs);
    }
    if (sym.kind === 'on' && manifest?.messageDecls.has(sym.name)) {
      lines.push('', messageText(manifest.messageDecls.get(sym.name)!, format));
    }
    return formatHover(lines.join('\n'), client);
  }

  // Manifest object or grant hover.
  if (manifest) {
    const objKind = objectKindOf(word.name, manifest);
    if (objKind) {
      const props = [...objKind.props.keys()].join(', ');
      return formatHover(
        `${word.name}: ${objKind.name}${props ? `\nProperties: ${props}` : ''}`,
        client,
      );
    }
    const grantOps = manifest.grants.get(word.name);
    if (grantOps) {
      const capability = manifest.capabilities.get(word.name) ?? word.name;
      return formatHover(
        grantText(
          {
            name: word.name,
            capability,
            operations: [...grantOps.values()].map(op =>
              dictionaryOperation(word.name, op),
            ),
          },
          format,
        ),
        client,
      );
    }
  }

  // Built-in hover.
  const builtin = builtinDocs[word.name];
  if (builtin) {
    return formatHover(`${builtin.call}\n\n${builtin.gives}`, client);
  }

  // Workspace Library export hover (supports mixed `.talk` and `.nt` Libraries).
  for (const [libName, libExports] of Object.entries(analyses.libraryExports)) {
    const entry = libExports[word.name];
    if (entry !== undefined) {
      const exportKind = typeof entry === 'string' ? entry : entry.kind;
      return formatHover(
        `${exportKind} ${word.name} (from Library ${libName})`,
        client,
      );
    }
  }

  return null;
};

export const compactDefinition = (
  analyses: WorkspaceSnapshot,
  analysis: Analysis,
  offset: number,
): Location | null => {
  const text = analysis.document.text;
  const word = wordAt(text, offset);
  if (!word || memberAccessBefore(text, word.start)) {
    return null;
  }
  const index = indexOf(analysis);
  const occ = index.occurrences.find(o => o.start <= offset && offset <= o.end);
  if (occ?.target) {
    return {
      uri: analysis.document.uri,
      range: rangeAt(text, occ.target.span.start, occ.target.span.end),
    };
  }
  // Cross-file lookup in workspace Libraries (`.talk` or `.nt`).
  for (const candidate of analyses.values()) {
    if (!candidate.document.library || candidate === analysis) {
      continue;
    }
    if (candidate.compact) {
      const libIndex = indexOf(candidate);
      const decl = libIndex.symbols.find(
        s => (s.kind === 'fn' || s.kind === 'const') && s.name === word.name,
      );
      if (decl) {
        return {
          uri: candidate.document.uri,
          range: rangeAt(
            candidate.document.text,
            decl.span.start,
            decl.span.end,
          ),
        };
      }
    } else {
      const decl = candidate.names.find(
        n => n.role === 'declaration' && n.text === word.name,
      );
      if (decl) {
        return {
          uri: candidate.document.uri,
          range: rangeAt(
            candidate.document.text,
            decl.span.start,
            decl.span.end,
          ),
        };
      }
    }
  }
  return null;
};

type TalkImportHit = {
  readonly analysis: Analysis;
  readonly end: number;
  readonly isAliasedUse: boolean;
  readonly isShorthand: boolean;
  readonly start: number;
};

/** Finds `.talk` occurrences referencing `exportName` from `.nt` Library `libName` (respecting ADR 0201 aliases). */
const talkImporterHits = (
  analyses: WorkspaceSnapshot,
  libAnalysis: Analysis,
  libName: string,
  exportName: string,
): TalkImportHit[] => {
  const hits: TalkImportHit[] = [];
  for (const other of analyses.values()) {
    if (other === libAnalysis || other.compact) {
      continue;
    }
    const isShorthandAt = (start: number, end: number) =>
      other.nodes.some(
        n =>
          (n.rule === 'Map' ||
            (n.rule === 'PatternPrimary' &&
              n.children[0]?.kind === 'token' &&
              n.children[0].text === '{')) &&
          n.children.some(
            c =>
              c.kind === 'node' &&
              c.rule === 'Name' &&
              c.span.start === start &&
              c.span.end === end,
          ),
      );
    for (const n of other.names) {
      if (
        n.binding?.importedFrom?.library === libName &&
        n.binding.importedFrom.name === exportName
      ) {
        const aliased = n.binding.name !== n.binding.importedFrom.name;
        hits.push({
          analysis: other,
          start: n.span.start,
          end: n.span.end,
          isAliasedUse: aliased,
          isShorthand: isShorthandAt(n.span.start, n.span.end),
        });
        continue;
      }
      if (n.role === 'import' && n.text === exportName && !n.binding) {
        const item = other.nodes.find(
          node =>
            node.rule === 'UseItem' &&
            node.span.start <= n.span.start &&
            n.span.end <= node.span.end,
        );
        const imported =
          item &&
          other.names.find(
            cand =>
              item.span.start <= cand.span.start &&
              cand.span.end <= item.span.end &&
              cand.binding?.importedFrom?.library === libName &&
              cand.binding.importedFrom.name === exportName,
          );
        if (imported) {
          hits.push({
            analysis: other,
            start: n.span.start,
            end: n.span.end,
            isAliasedUse: false,
            isShorthand: false,
          });
        }
      }
    }
  }
  return hits;
};

export const compactReferences = (
  analyses: WorkspaceSnapshot,
  analysis: Analysis,
  offset: number,
  includeDeclaration: boolean,
): Location[] => {
  const text = analysis.document.text;
  const word = wordAt(text, offset);
  if (!word || memberAccessBefore(text, word.start)) {
    return [];
  }
  const index = indexOf(analysis);
  const occ = index.occurrences.find(o => o.start <= offset && offset <= o.end);
  const target = occ?.target;
  if (!target) {
    return [];
  }
  const out: Location[] = index.occurrences
    .filter(
      o => o.target === target && (includeDeclaration || !o.isDeclaration),
    )
    .map(o => ({
      uri: analysis.document.uri,
      range: rangeAt(text, o.start, o.end),
    }));

  if (
    analysis.document.library &&
    (target.kind === 'fn' || target.kind === 'const')
  ) {
    const hits = talkImporterHits(
      analyses,
      analysis,
      analysis.document.library,
      target.name,
    );
    for (const hit of hits) {
      out.push({
        uri: hit.analysis.document.uri,
        range: rangeAt(hit.analysis.document.text, hit.start, hit.end),
      });
    }
  }
  return out;
};

export const compactFormatting = (analysis: Analysis): TextEdit[] => {
  const text = analysis.document.text;
  const result = formatCompact(text, { filename: analysis.document.uri });
  if (!result.ok || result.source === text) {
    return [];
  }
  return [
    {
      range: rangeAt(text, 0, text.length),
      newText: result.source,
    },
  ];
};

export const compactPrepareRename = (
  analysis: Analysis,
  offset: number,
): { placeholder: string; range: Range } | null => {
  if (!analysis.compact?.program) {
    return null;
  }
  const text = analysis.document.text;
  const word = wordAt(text, offset);
  if (!word || memberAccessBefore(text, word.start)) {
    return null;
  }
  const index = buildAstIndex(text, analysis.compact.program);
  const occ = index.occurrences.find(o => o.start <= offset && offset <= o.end);
  if (!occ?.target) {
    return null;
  }
  return {
    range: rangeAt(text, occ.start, occ.end),
    placeholder: occ.name,
  };
};

const renameCompactSymbol = (
  analyses: WorkspaceSnapshot,
  analysis: Analysis,
  index: CompactIndex,
  target: CompactSymbol,
  newName: string,
): { changes: Record<string, TextEdit[]> } => {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(newName)) {
    throw new RpcError(-32_602, `Invalid identifier: ${newName}`);
  }
  if (COMPACT_RENAME_FORBIDDEN.has(newName)) {
    throw new RpcError(
      -32_602,
      `Name '${newName}' is a Compact keyword and cannot be used as an identifier`,
    );
  }
  const isPublicDecl =
    target.kind === 'fn' ||
    target.kind === 'on' ||
    target.kind === 'offer' ||
    target.kind === 'shape' ||
    target.kind === 'import' ||
    target.kind === 'state' ||
    target.kind === 'const';
  if (isPublicDecl && NORTHTALK_RESERVED.has(newName)) {
    throw new RpcError(
      -32_602,
      `Public name '${newName}' conflicts with a NorthTalk reserved word`,
    );
  }
  if (hasCompactScopeConflict(index, target, newName)) {
    throw new RpcError(-32_602, `The name ${newName} is already bound`);
  }

  const text = analysis.document.text;
  const changes: Record<string, TextEdit[]> = {};
  const addEdit = (uri: string, edit: TextEdit) => {
    const list = (changes[uri] ??= []);
    if (
      !list.some(
        e =>
          e.range.start.line === edit.range.start.line &&
          e.range.start.character === edit.range.start.character,
      )
    ) {
      list.push(edit);
    }
  };

  for (const o of index.occurrences) {
    if (o.target !== target) {
      continue;
    }
    addEdit(analysis.document.uri, {
      range: rangeAt(text, o.start, o.end),
      newText: o.shorthandKey ? `${o.shorthandKey}: ${newName}` : newName,
    });
  }

  if (
    analysis.document.library &&
    (target.kind === 'fn' || target.kind === 'const')
  ) {
    const libName = analysis.document.library;
    const hits = talkImporterHits(analyses, analysis, libName, target.name);
    for (const hit of hits) {
      if (hit.isAliasedUse) {
        continue;
      }
      const binding = hit.analysis.names.find(
        n => n.span.start === hit.start && n.span.end === hit.end,
      )?.binding;
      if (binding) {
        const conflict = hit.analysis.checked.tree.scopes
          .flatMap(s => s.bindings)
          .some(b => b.name === newName && b.span && b !== binding);
        if (conflict) {
          throw new RpcError(
            -32_602,
            `The name ${newName} is already bound in ${hit.analysis.document.uri}`,
          );
        }
      }
      const old = hit.analysis.document.text.slice(hit.start, hit.end);
      addEdit(hit.analysis.document.uri, {
        range: rangeAt(hit.analysis.document.text, hit.start, hit.end),
        newText: hit.isShorthand ? `${old}: ${newName}` : newName,
      });
    }
  }

  return { changes };
};

export const compactRename = (
  analyses: WorkspaceSnapshot,
  analysis: Analysis,
  offset: number,
  newName: string,
): { changes: Record<string, TextEdit[]> } => {
  if (!analysis.compact?.program) {
    throw new RpcError(
      -32_602,
      'Cannot rename while the document has syntax errors',
    );
  }
  const index = buildAstIndex(analysis.document.text, analysis.compact.program);
  const occ = index.occurrences.find(o => o.start <= offset && offset <= o.end);
  const target = occ?.target;
  if (!target) {
    throw new RpcError(-32_602, 'Nothing to rename at this position');
  }
  return renameCompactSymbol(analyses, analysis, index, target, newName);
};

export const compactCodeActions = (
  analyses: WorkspaceSnapshot,
  analysis: Analysis,
  selection: Range,
) => {
  const actions: {
    diagnostics: LspDiagnostic[];
    edit: { changes: Record<string, TextEdit[]> };
    kind: string;
    title: string;
  }[] = [];
  const program = analysis.compact?.program;
  const index = program
    ? buildAstIndex(analysis.document.text, program)
    : undefined;
  for (const diag of analysis.diagnostics) {
    if (
      diag.code !== 'reserved public name' ||
      !overlaps(diag.range, selection)
    ) {
      continue;
    }
    const match = /public [^']+'([^']+)'/u.exec(diag.message);
    if (!match) {
      continue;
    }
    const reserved = match[1]!;
    const base = suggestPublicName(reserved);
    const declSymbol = index?.symbols.find(
      s =>
        s.name === reserved &&
        (s.kind === 'fn' ||
          s.kind === 'on' ||
          s.kind === 'state' ||
          s.kind === 'const') &&
        rangeAt(analysis.document.text, s.span.start, s.span.end).start.line ===
          diag.range.start.line,
    );
    if (index && declSymbol) {
      let chosen = base;
      let edit: { changes: Record<string, TextEdit[]> } | undefined;
      for (let suffix = 1; suffix <= 50; suffix++) {
        const candidate = suffix === 1 ? base : `${base}${suffix}`;
        try {
          edit = renameCompactSymbol(
            analyses,
            analysis,
            index,
            declSymbol,
            candidate,
          );
          chosen = candidate;
          break;
        } catch {
          /* Try the next free name. */
        }
      }
      if (edit) {
        actions.push({
          title: `Rename '${reserved}' to '${chosen}'`,
          kind: 'quickfix',
          diagnostics: [diag],
          edit,
        });
      }
    } else {
      actions.push({
        title: `Rename '${reserved}' to '${base}'`,
        kind: 'quickfix',
        diagnostics: [diag],
        edit: {
          changes: {
            [analysis.document.uri]: [{ range: diag.range, newText: base }],
          },
        },
      });
    }
  }
  return actions;
};
