// Folio adapter for `@northtalk/compact` (`.nt`). Kept free of LSP imports
// so the Play worker stays lean and never pulls in the language server.
import {
  authoredLocalName,
  isSyntheticLocal,
  mapGeneratedPosition,
  parse,
  transpile,
  transpileExpression,
  type CompactSourceMap,
} from '@northtalk/compact';
import type { ScriptSyntax } from './model';

export type PreparedFolioSource =
  | {
      readonly map?: CompactSourceMap;
      readonly ok: true;
      readonly source: string;
    }
  | {
      readonly diagnostics: readonly {
        readonly col: number;
        readonly line: number;
        readonly message: string;
      }[];
      readonly ok: false;
    };

/** Transpiles Compact source in memory for Folio; passes `.talk` through unchanged. */
export const prepareFolioSource = (
  source: string,
  syntax: ScriptSyntax | undefined,
  filename?: string,
): PreparedFolioSource => {
  if (syntax !== 'compact') {
    return { ok: true, source };
  }
  const result = transpile(source, {
    ...(filename === undefined ? {} : { filename }),
  });
  if (!result.ok) {
    return {
      ok: false,
      diagnostics: result.diagnostics.map(d => ({
        line: d.line,
        col: d.col,
        message: d.message,
      })),
    };
  }
  return { ok: true, source: result.source, map: result.map };
};

/** Lists `on` Handlers declared in a Compact Script, in source order. */
export const compactHandlers = (
  source: string,
): { arity: number; line: number; name: string }[] => {
  const parsed = parse(source);
  if (!parsed.ok) {
    return [];
  }
  const handlers: { arity: number; line: number; name: string }[] = [];
  for (const decl of parsed.program.declarations) {
    if (decl.kind === 'OnDecl') {
      handlers.push({
        name: decl.name,
        line: decl.span.start.line,
        arity: decl.params.length,
      });
    }
  }
  return handlers;
};

/** Whether a Compact Script declares an `on <message>(...)` Handler. */
export const compactDefinesHandler = (
  source: string,
  message: string,
): boolean => compactHandlers(source).some(h => h.name === message);

/** Maps a generated `.talk` 1-based `(line, col)` back to its authored `.nt` line. */
export const mapCompactLine = (
  map: CompactSourceMap | undefined,
  line: number,
  col = 1,
): number => {
  if (!map) {
    return line;
  }
  return mapGeneratedPosition(map, line, col)?.line ?? line;
};

/**
 * Hides synthetic `_nt_*` temporaries and restores renamed reserved-word local
 * names in Folio's stopped-frame Views.
 */
export const filterFolioLocals = <T>(
  locals: readonly [string, T][],
  map: CompactSourceMap | undefined,
): [string, T][] => {
  if (!map) {
    return locals.map(([name, value]) => [name, value]);
  }
  const out: [string, T][] = [];
  for (const [name, value] of locals) {
    if (isSyntheticLocal(map, name)) {
      continue;
    }
    out.push([authoredLocalName(map, name), value]);
  }
  return out;
};

/** Translates a watch expression for a Compact frame. */
export const compactWatchBody = (
  expression: string,
  map: CompactSourceMap | undefined,
): { body: string; ok: true } | { error: string; line?: number; ok: false } => {
  if (!map) {
    return { ok: true, body: `return ${expression}` };
  }
  const translated = transpileExpression(expression, {
    localRenames: map.localRenames,
  });
  if (!translated.ok) {
    const first = translated.diagnostics[0]!;
    return { ok: false, error: first.message, line: first.line };
  }
  return { ok: true, body: translated.body };
};

export { mapGeneratedPosition, type CompactSourceMap };
