// LSP support for NorthTalk Compact (`.nt`): Unicode coordinate conversion,
// syntax-tree and fallback token indexing for malformed drafts, diagnostics
// mapping, completion, hover, navigation, formatting, rename and quick fixes.
import { builtinDocs } from '@northtalk/ts/session';
import {
  formatCompact,
  mapGeneratedPosition,
  NORTHTALK_RESERVED,
  parse,
  suggestPublicName,
  tokenize,
  transpile,
  type CompactDiagnostic,
  type CompactExpr,
  type CompactProgram,
  type CompactSourceMap,
  type CompactStmt,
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

export const analyzeCompactSource = (
  text: string,
  uri: string,
): CompactAnalysis => {
  const lexed = tokenize(text, { filename: uri });
  const parsed = parse(text, { filename: uri });
  const translated = transpile(text, { filename: uri });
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
      d.code === 'reserved public name' || d.code === 'duplicate declaration'
        ? 'northtalk'
        : 'northtalk syntax',
    message: d.message,
  }));

type SymbolKind = 'const' | 'fn' | 'local' | 'on' | 'param' | 'state';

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
  readonly start: number;
  readonly target: CompactSymbol | null;
};

type CompactIndex = {
  readonly occurrences: readonly CompactOccurrence[];
  readonly symbols: readonly CompactSymbol[];
};

const COMPACT_DECL_KEYWORDS = new Set(['on', 'fn', 'state', 'const']);
const COMPACT_BODY_KEYWORDS = [
  'return',
  'throw',
  'say',
  'true',
  'false',
  'nothing',
  'me',
  'it',
  'div',
];
const COMPACT_ALL_KEYWORDS = new Set([
  ...COMPACT_DECL_KEYWORDS,
  ...COMPACT_BODY_KEYWORDS,
]);

const buildAstIndex = (text: string, program: CompactProgram): CompactIndex => {
  const symbols: CompactSymbol[] = [];
  const occurrences: CompactOccurrence[] = [];
  const topLevel = new Map<string, CompactSymbol>();

  for (const decl of program.declarations) {
    const sym: CompactSymbol = {
      name: decl.name,
      kind:
        decl.kind === 'FnDecl'
          ? 'fn'
          : decl.kind === 'OnDecl'
            ? 'on'
            : decl.kind === 'StateDecl'
              ? 'state'
              : 'const',
      docs: decl.docs.map(d => d.text.trim()),
      ...(decl.kind === 'FnDecl' || decl.kind === 'OnDecl'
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
          visitExpr(el, locals);
        }
        return;
      case 'MapExpr':
        for (const entry of expr.entries) {
          visitExpr(entry.value, locals);
        }
        return;
      case 'UnaryExpr':
        visitExpr(expr.operand, locals);
        return;
      case 'BinaryExpr':
        visitExpr(expr.left, locals);
        visitExpr(expr.right, locals);
        return;
      case 'IndexExpr':
        visitExpr(expr.target, locals);
        visitExpr(expr.index, locals);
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
      case 'ParenExpr':
        visitExpr(expr.expr, locals);
    }
  };

  const visitStmt = (
    stmt: CompactStmt,
    locals: Map<string, CompactSymbol>,
  ): void => {
    switch (stmt.kind) {
      case 'AssignStmt': {
        visitExpr(stmt.value, locals);
        const target =
          locals.get(stmt.target) ?? topLevel.get(stmt.target) ?? null;
        occurrences.push({
          name: stmt.target,
          start: stmt.targetSpan.start.offset,
          end: stmt.targetSpan.end.offset,
          isDeclaration: target?.span.start === stmt.targetSpan.start.offset,
          target,
        });
        return;
      }
      case 'SayStmt':
        visitExpr(stmt.arg, locals);
        return;
      case 'ReturnStmt':
        if (stmt.value) {
          visitExpr(stmt.value, locals);
        }
        return;
      case 'ThrowStmt':
        visitExpr(stmt.value, locals);
    }
  };

  for (const decl of program.declarations) {
    if (decl.kind === 'StateDecl' || decl.kind === 'ConstDecl') {
      visitExpr(decl.init, new Map());
      continue;
    }
    const locals = new Map<string, CompactSymbol>();
    for (const param of decl.params) {
      const sym: CompactSymbol = {
        name: param.name,
        kind: 'param',
        docs: [],
        span: { start: param.span.start.offset, end: param.span.end.offset },
        scopeStart: decl.span.start.offset,
        scopeEnd: decl.span.end.offset,
      };
      symbols.push(sym);
      if (!locals.has(sym.name)) {
        locals.set(sym.name, sym);
      }
      occurrences.push({
        name: sym.name,
        start: sym.span.start,
        end: sym.span.end,
        isDeclaration: true,
        target: sym,
      });
    }
    // Pre-register body-scoped locals (first assignment defines local if not top-level/param).
    for (const stmt of decl.body) {
      if (
        stmt.kind === 'AssignStmt' &&
        !locals.has(stmt.target) &&
        !topLevel.has(stmt.target)
      ) {
        const sym: CompactSymbol = {
          name: stmt.target,
          kind: 'local',
          docs: [],
          span: {
            start: stmt.targetSpan.start.offset,
            end: stmt.targetSpan.end.offset,
          },
          scopeStart: decl.span.start.offset,
          scopeEnd: decl.span.end.offset,
        };
        symbols.push(sym);
        locals.set(sym.name, sym);
      }
    }
    for (const stmt of decl.body) {
      visitStmt(stmt, locals);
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
      if (!COMPACT_ALL_KEYWORDS.has(name) && !topLevel.has(name)) {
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
    case 'param':
      return `parameter ${sym.name}`;
    case 'local':
      return `local ${sym.name}`;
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

  // If this is a `.nt` Library export, also include references from `.talk` consumers.
  if (
    analysis.document.library &&
    (target.kind === 'fn' || target.kind === 'const')
  ) {
    const libName = analysis.document.library;
    for (const other of analyses.values()) {
      if (other === analysis || other.compact) {
        continue;
      }
      for (const n of other.names) {
        if (
          n.binding?.importedFrom?.library === libName &&
          n.binding.importedFrom.name === target.name
        ) {
          out.push({
            uri: other.document.uri,
            range: rangeAt(other.document.text, n.span.start, n.span.end),
          });
        }
      }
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
  const text = analysis.document.text;
  const word = wordAt(text, offset);
  if (!word || memberAccessBefore(text, word.start)) {
    return null;
  }
  const index = indexOf(analysis);
  const occ = index.occurrences.find(o => o.start <= offset && offset <= o.end);
  if (!occ?.target) {
    return null;
  }
  return {
    range: rangeAt(text, occ.start, occ.end),
    placeholder: occ.name,
  };
};

export const compactRename = (
  analyses: WorkspaceSnapshot,
  analysis: Analysis,
  offset: number,
  newName: string,
): { changes: Record<string, TextEdit[]> } => {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(newName)) {
    throw new RpcError(-32_602, `Invalid identifier: ${newName}`);
  }
  const index = indexOf(analysis);
  const occ = index.occurrences.find(o => o.start <= offset && offset <= o.end);
  const target = occ?.target;
  if (!target) {
    throw new RpcError(-32_602, 'Nothing to rename at this position');
  }
  const isPublicDecl =
    target.kind === 'fn' ||
    target.kind === 'on' ||
    target.kind === 'state' ||
    target.kind === 'const';
  if (isPublicDecl && (newName === '_' || NORTHTALK_RESERVED.has(newName))) {
    throw new RpcError(
      -32_602,
      `Public name '${newName}' conflicts with a NorthTalk reserved word`,
    );
  }
  const locations = compactReferences(analyses, analysis, offset, true);
  const changes: Record<string, TextEdit[]> = {};
  for (const loc of locations) {
    const list = (changes[loc.uri] ??= []);
    list.push({ range: loc.range, newText: newName });
  }
  return { changes };
};

export const compactCodeActions = (analysis: Analysis, selection: Range) => {
  const actions: {
    diagnostics: LspDiagnostic[];
    edit: { changes: Record<string, TextEdit[]> };
    kind: string;
    title: string;
  }[] = [];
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
    const suggestion = suggestPublicName(reserved);
    actions.push({
      title: `Rename '${reserved}' to '${suggestion}'`,
      kind: 'quickfix',
      diagnostics: [diag],
      edit: {
        changes: {
          [analysis.document.uri]: [{ range: diag.range, newText: suggestion }],
        },
      },
    });
  }
  return actions;
};
