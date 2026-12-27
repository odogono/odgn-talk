// Deterministic generated-to-authored source map using 1-based lines and
// 1-based Unicode scalar columns.
import { TRANSPILER_VERSION } from './limits';
import type { Span } from './source';

export type LineColSpan = {
  readonly col: number;
  readonly endCol: number;
  readonly endLine: number;
  readonly line: number;
};

export type SourceMapping = {
  readonly generated: LineColSpan;
  readonly original: LineColSpan;
  readonly synthetic?: boolean;
};

export type CompactSourceMap = {
  readonly filename?: string;
  readonly mappings: readonly SourceMapping[];
  readonly transpilerVersion: string;
  readonly version: 1;
};

export type MappedPosition = {
  readonly col: number;
  readonly filename?: string;
  readonly line: number;
  readonly original: LineColSpan;
  readonly synthetic: boolean;
};

export const spanToLineCol = (span: Span): LineColSpan => ({
  line: span.start.line,
  col: span.start.col,
  endLine: span.end.line,
  endCol: span.end.col,
});

const comparePos = (
  lineA: number,
  colA: number,
  lineB: number,
  colB: number,
): number => (lineA !== lineB ? lineA - lineB : colA - colB);

const contains = (span: LineColSpan, line: number, col: number): boolean => {
  const afterStart = comparePos(line, col, span.line, span.col) >= 0;
  if (!afterStart) {
    return false;
  }
  const atZeroWidth =
    span.line === span.endLine &&
    span.col === span.endCol &&
    line === span.line &&
    col === span.col;
  return atZeroWidth || comparePos(line, col, span.endLine, span.endCol) < 0;
};

const spanSize = (span: LineColSpan): number =>
  (span.endLine - span.line) * 1_000_000 + (span.endCol - span.col);

export const createSourceMap = (
  mappings: readonly SourceMapping[],
  filename?: string,
): CompactSourceMap => ({
  version: 1,
  transpilerVersion: TRANSPILER_VERSION,
  ...(filename === undefined ? {} : { filename }),
  mappings,
});

/**
 * Maps a generated `.talk` 1-based `(line, col)` position back to the authored
 * `.nt` position. Picks the narrowest containing mapping, preferring
 * non-synthetic spans on exact ties, then falls back to the nearest preceding
 * mapping on the same generated line.
 */
export const mapGeneratedPosition = (
  map: CompactSourceMap,
  line: number,
  col: number,
): MappedPosition | undefined => {
  if (line < 1 || col < 1) {
    return undefined;
  }

  let bestContain: SourceMapping | undefined;
  let bestContainSize = Infinity;

  for (const entry of map.mappings) {
    if (!contains(entry.generated, line, col)) {
      continue;
    }
    const size = spanSize(entry.generated);
    if (
      !bestContain ||
      size < bestContainSize ||
      (size === bestContainSize && bestContain.synthetic && !entry.synthetic)
    ) {
      bestContain = entry;
      bestContainSize = size;
    }
  }

  if (bestContain) {
    return {
      ...(map.filename === undefined ? {} : { filename: map.filename }),
      line: bestContain.original.line,
      col: bestContain.original.col,
      original: bestContain.original,
      synthetic: bestContain.synthetic === true,
    };
  }

  // Fallback for end-of-line positions: nearest preceding mapping on the same line.
  let bestBefore: SourceMapping | undefined;
  let bestBeforeCol = -1;
  let firstOnLine: SourceMapping | undefined;
  let firstOnLineCol = Infinity;

  for (const entry of map.mappings) {
    if (entry.generated.line !== line) {
      continue;
    }
    if (entry.generated.col < firstOnLineCol) {
      firstOnLine = entry;
      firstOnLineCol = entry.generated.col;
    }
    if (entry.generated.col <= col && entry.generated.col >= bestBeforeCol) {
      bestBefore = entry;
      bestBeforeCol = entry.generated.col;
    }
  }

  const chosen = bestBefore ?? firstOnLine;
  if (!chosen) {
    return undefined;
  }
  return {
    ...(map.filename === undefined ? {} : { filename: map.filename }),
    line: chosen.original.line,
    col: chosen.original.col,
    original: chosen.original,
    synthetic: chosen.synthetic === true,
  };
};
