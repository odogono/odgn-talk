// Public entry for `@northtalk/compact`.
// Browser-safe: zero Node, Bun, filesystem, or DOM APIs.
import {
  formatDiagnostic,
  makeDiagnostic,
  type CompactDiagnostic,
  type CompactDiagnosticCode,
} from './diagnostics';
import { emitProgram } from './emitter';
import {
  DEFAULT_LIMITS,
  resolveLimits,
  TRANSPILER_VERSION,
  utf8ByteLength,
  type TranspileLimits,
} from './limits';
import {
  parseCompactManifest,
  STANDARD_GRANTS,
  type CompactManifest,
  type CompactManifestOperation,
} from './manifest';
import { parse } from './parser';
import { SourceIndex } from './source';
import {
  mapGeneratedPosition,
  type CompactSourceMap,
  type LineColSpan,
  type MappedPosition,
  type SourceMapping,
} from './sourcemap';

export type TranspileOptions = {
  readonly filename?: string;
  readonly limits?: Partial<TranspileLimits>;
  readonly manifest?: unknown;
};

export type TranspileResult =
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

/**
 * Transpiles NorthTalk Compact (`.nt`) source to deterministic `.talk` text
 * plus a generated-to-authored source map, or returns structured diagnostics
 * with no partial output on failure.
 */
export const transpile = (
  source: string,
  options?: TranspileOptions,
): TranspileResult => {
  const filename = options?.filename;
  const limits = resolveLimits(options?.limits);

  if (options?.manifest !== undefined) {
    const parsedManifest = parseCompactManifest(options.manifest);
    if (!parsedManifest.ok) {
      const index = new SourceIndex(source);
      return {
        ok: false,
        diagnostics: [
          makeDiagnostic(
            'invalid manifest',
            parsedManifest.message,
            index.span(0, 0),
            filename,
          ),
        ],
      };
    }
  }

  const parsed = parse(source, { filename, limits });
  if (!parsed.ok) {
    return parsed;
  }

  return emitProgram(parsed.program, utf8ByteLength(source), limits, filename);
};

export {
  DEFAULT_LIMITS,
  formatDiagnostic,
  mapGeneratedPosition,
  parse,
  parseCompactManifest,
  STANDARD_GRANTS,
  TRANSPILER_VERSION,
};
export { tokenize, type LexResult, type Token, type TokenKind } from './lexer';
export type {
  CompactDecl,
  CompactExpr,
  CompactProgram,
  CompactStmt,
  DocCommentLine,
} from './ast';
export type {
  CompactDiagnostic,
  CompactDiagnosticCode,
  CompactManifest,
  CompactManifestOperation,
  CompactSourceMap,
  LineColSpan,
  MappedPosition,
  SourceMapping,
  TranspileLimits,
};
export type { Position, Span } from './source';
