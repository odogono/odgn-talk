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
  formatCompact,
  type FormatCompactOptions,
  type FormatCompactResult,
} from './format';
import {
  DEFAULT_LIMITS,
  resolveLimits,
  TRANSPILER_VERSION,
  utf8ByteLength,
  type TranspileLimits,
} from './limits';
import {
  parseCompactManifest,
  resolveOperation,
  STANDARD_GRANTS,
  type CompactManifest,
  type CompactManifestOperation,
  type ResolvedOperation,
} from './manifest';
import { parse } from './parser';
import { START_SPAN } from './source';
import {
  authoredLocalName,
  frameLocalRenames,
  isSyntheticLocal,
  mapGeneratedPosition,
  mapOriginalPosition,
  type CompactSourceMap,
  type LineColSpan,
  type MappedPosition,
  type SourceMapMetadata,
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

  let manifest: CompactManifest | undefined;
  if (options?.manifest !== undefined) {
    const parsedManifest = parseCompactManifest(options.manifest);
    if (!parsedManifest.ok) {
      return {
        ok: false,
        diagnostics: [
          makeDiagnostic(
            'invalid manifest',
            parsedManifest.message,
            START_SPAN,
            filename,
          ),
        ],
      };
    }
    manifest = parsedManifest.manifest;
  }

  const parsed = parse(source, { filename, limits });
  if (!parsed.ok) {
    return parsed;
  }

  return emitProgram(
    parsed.program,
    utf8ByteLength(source),
    limits,
    filename,
    undefined,
    manifest,
  );
};

export type TranspileExpressionOptions = {
  readonly limits?: Partial<TranspileLimits>;
  /** Map from generated local name -> authored Compact name (e.g. `sourceMap.localRenames`). */
  readonly localRenames?: Readonly<Record<string, string>>;
};

export type TranspileExpressionResult =
  | {
      readonly body: string;
      readonly diagnostics: readonly [];
      readonly ok: true;
    }
  | {
      readonly diagnostics: readonly CompactDiagnostic[];
      readonly ok: false;
    };

/**
 * Transpiles a single Compact expression (for example, a debugger watch) into a
 * `.talk` handler body ending with `return <expr>`, preserving left-to-right
 * evaluation, zero-based indexing, and renamed local variables.
 */
export const transpileExpression = (
  expression: string,
  options?: TranspileExpressionOptions,
): TranspileExpressionResult => {
  const trimmed = expression.trim();
  if (!trimmed) {
    return {
      ok: false,
      diagnostics: [
        makeDiagnostic(
          'unexpected token',
          'expected an expression',
          START_SPAN,
        ),
      ],
    };
  }
  const limits = resolveLimits(options?.limits);
  const wrapper = `fn __nt_watch__() {\n  return ${trimmed}\n}\n`;
  const parsed = parse(wrapper, { limits });
  if (!parsed.ok) {
    return {
      ok: false,
      diagnostics: parsed.diagnostics.map(d => ({
        ...d,
        line: Math.max(1, d.line - 1),
        col: d.line === 2 ? Math.max(1, d.col - 9) : d.col,
      })),
    };
  }
  // Invert generated -> authored renames into authored -> generated preset renames.
  let presetRenames: Record<string, string> | undefined;
  if (options?.localRenames) {
    presetRenames = {};
    for (const [generated, authored] of Object.entries(options.localRenames)) {
      presetRenames[authored] = generated;
    }
  }
  const emitted = emitProgram(
    parsed.program,
    utf8ByteLength(wrapper),
    limits,
    undefined,
    presetRenames,
  );
  if (!emitted.ok) {
    return {
      ok: false,
      diagnostics: emitted.diagnostics.map(d => ({
        ...d,
        line: Math.max(1, d.line - 1),
        col: d.line === 2 ? Math.max(1, d.col - 9) : d.col,
      })),
    };
  }
  const lines = emitted.source.split('\n');
  // Strip `function __nt_watch__` and trailing `end __nt_watch__`.
  let endIndex = lines.length;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i]!.startsWith('end ')) {
      endIndex = i;
      break;
    }
  }
  const body = lines.slice(1, endIndex).join('\n');
  return { ok: true, body, diagnostics: [] };
};

export {
  authoredLocalName,
  DEFAULT_LIMITS,
  formatCompact,
  formatDiagnostic,
  frameLocalRenames,
  isSyntheticLocal,
  mapGeneratedPosition,
  mapOriginalPosition,
  parse,
  parseCompactManifest,
  resolveOperation,
  STANDARD_GRANTS,
  TRANSPILER_VERSION,
};
export { ZERO_BASED_HELPERS_COMPACT } from './helpers';
export {
  NORTHTALK_RESERVED,
  suggestPublicName,
  walkTextPattern,
} from './names';
export {
  tokenize,
  type CommentTrivia,
  type LexResult,
  type Token,
  type TokenKind,
} from './lexer';
export type {
  BinaryBuildExpr,
  BinaryFieldType,
  BinaryPattern,
  BinaryPatternField,
  BinarySizeExpr,
  CatchClause,
  ChunkKind,
  CollectingClause,
  CompactDecl,
  CompactExpr,
  CompactPattern,
  CompactProgram,
  CompactShapeExpr,
  CompactStmt,
  DocCommentLine,
  HandlerModifier,
  OfferClause,
  PathSegmentNode,
  TellOpLine,
  TextPatternAtom,
  TextPatternExpr,
  WaitBlockBranch,
  WaitEventPattern,
} from './ast';
export type {
  CompactDiagnostic,
  CompactDiagnosticCode,
  CompactManifest,
  CompactManifestOperation,
  CompactSourceMap,
  FormatCompactOptions,
  FormatCompactResult,
  LineColSpan,
  MappedPosition,
  ResolvedOperation,
  SourceMapMetadata,
  SourceMapping,
  TranspileLimits,
};
export type { Position, Span } from './source';
