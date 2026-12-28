// Folio adapter for `@northtalk/compact` (`.nt`). Kept free of LSP imports
// so the Play worker stays lean and never pulls in the language server.
import {
  mapGeneratedPosition,
  parse,
  transpile,
  type CompactSourceMap,
} from '@northtalk/compact';
import {
  compactWatchBody,
  filterCompactLocals,
  resolveCompactBreakpointPc,
  stepCompactController,
} from '@northtalk/tooling/compact-debug';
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

export {
  compactWatchBody,
  filterCompactLocals as filterFolioLocals,
  mapGeneratedPosition,
  resolveCompactBreakpointPc,
  stepCompactController,
  type CompactSourceMap,
};
