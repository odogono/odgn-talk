// Source coordinates using 1-based lines and 1-based Unicode scalar columns,
// matching Spec chapter 1 (LF, CRLF and CR line breaks; tab counts as 1).

export type Position = {
  /** 1-based Unicode scalar column on `line`. */
  readonly col: number;
  /** 1-based physical line number. */
  readonly line: number;
  /** 0-based UTF-16 code-unit offset in the source string. */
  readonly offset: number;
};

export type Span = {
  readonly end: Position;
  readonly start: Position;
};

/** Zero-allocation span for diagnostics at the start of source (line 1, col 1). */
export const START_SPAN: Span = Object.freeze({
  start: Object.freeze({ line: 1, col: 1, offset: 0 }),
  end: Object.freeze({ line: 1, col: 1, offset: 0 }),
});

export const spanOf = (start: Position, end: Position): Span => ({
  start,
  end,
});

export const mergeSpans = (a: Span, b: Span): Span => ({
  start: a.start,
  end: b.end,
});

/** Finds the first lone UTF-16 surrogate offset in `text`, or -1 if valid scalar text. */
export const findLoneSurrogate = (text: string): number => {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xd8_00 && code <= 0xdb_ff) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc_00 && next <= 0xdf_ff) {
        i++;
      } else {
        return i;
      }
    } else if (code >= 0xdc_00 && code <= 0xdf_ff) {
      return i;
    }
  }
  return -1;
};

/** Indexes line starts and surrogate pairs for O(log N) scalar-column lookup. */
export class SourceIndex {
  private readonly lineStarts: number[] = [0];
  private readonly lowSurrogates: number[] = [];

  constructor(readonly text: string) {
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      if (code >= 0xdc_00 && code <= 0xdf_ff) {
        this.lowSurrogates.push(i);
      }
      if (text[i] === '\n' || (text[i] === '\r' && text[i + 1] !== '\n')) {
        this.lineStarts.push(i + 1);
      }
    }
  }

  positionAt(offset: number): Position {
    const clamped = Math.max(0, Math.min(offset, this.text.length));
    const lineIndex = this.findLine(clamped);
    const lineStart = this.lineStarts[lineIndex]!;
    const surrogates = this.lowSurrogates.length
      ? this.lowSurrogatesBefore(clamped) - this.lowSurrogatesBefore(lineStart)
      : 0;
    return {
      line: lineIndex + 1,
      col: clamped - lineStart + 1 - surrogates,
      offset: clamped,
    };
  }

  span(startOffset: number, endOffset: number): Span {
    return {
      start: this.positionAt(startOffset),
      end: this.positionAt(endOffset),
    };
  }

  private findLine(offset: number): number {
    let lo = 0;
    let hi = this.lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.lineStarts[mid]! <= offset) {
        lo = mid;
      } else {
        hi = mid - 1;
      }
    }
    return lo;
  }

  private lowSurrogatesBefore(offset: number): number {
    let lo = 0;
    let hi = this.lowSurrogates.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.lowSurrogates[mid]! < offset) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    return lo;
  }
}
