// Spec chapter 1: lossless modal tokenization. Offsets use UTF-16; columns use scalars.
import { runTask, type Task } from './tasks';
import { grammar } from './generated/syntax';
import { assertScalarText } from './unicode';
import type { SyntaxErrorCode, Trivia } from './syntax';
import { parseUnit, unitEntry, UnitError } from './units';

export type Mode =
  | 'operand' // `<` opens a Text Pattern, `<<` opens a Binary Pattern
  | 'operator' // `<` is less-than, `<<` is lexed only to be refused, `>>` closes a Binary Pattern
  | 'pattern' // inside `<…>`: `>` always closes, one character at a time, and `${…}` splices
  | 'unit' // after a numeric literal: a Unit if one starts here, else as "operator"
  | 'type'; // after `as`: a Compound Unit if one starts here, else as "operand"

export type TokType =
  | 'num'
  | 'str'
  | 'template'
  | 'word'
  | 'op'
  | 'unit'
  | 'patopen'
  | 'patclose'
  | 'splice'
  | 'binopen'
  | 'path'
  | 'nl'
  | 'eof'
  | 'error';

export type Token = {
  code?: SyntaxErrorCode; // for "error": the syntax error code
  col: number;
  end: number;
  hole?: { at: number; end: number; start: number }; // for "splice"
  incomplete?: boolean;
  kind: 'token';
  leadingTrivia: readonly Trivia[];
  line: number;
  mode: Mode;
  parts?: TextPart[];
  pos: number;
  raw: string;
  segments?: PathSegment[]; // for "path"
  spaceBefore: boolean;
  t: TokType;
  v: string;
};

export type TextPart = {
  end: number;
  hole?: { at: number; end: number; start: number };
  start: number;
  value: string;
};

/** A Path Literal's key or position segment, as written (ADR 0184). */
export type PathStep = { k: 'index'; v: string } | { k: 'key'; v: string };
/** One segment of a Path Literal (ADR 0184). A hole's `start`..`end` is its expression. */
export type PathSegment =
  PathStep | { at: number; end: number; k: 'hole' | 'splice'; start: number };

export const RESERVED = new Set<string>(grammar.reserved);

/**
 * The mode the token after `t` is lexed in while scanning an Interpolation
 * Hole for its `}`: after an operand an operator, so `${a/b}` divides, and
 * otherwise an operand, so `${/a/b}` is a Path Literal (chapter 1).
 */
export const modeAfter = (t: Token): Mode =>
  t.t === 'num' ||
  t.t === 'str' ||
  t.t === 'template' ||
  t.t === 'unit' ||
  t.t === 'path' ||
  (t.t === 'word' && !RESERVED.has(t.v)) ||
  (t.t === 'op' && (t.v === ')' || t.v === ']' || t.v === '}'))
    ? 'operator'
    : 'operand';

// A Compound Unit's shape: factors joined by `*`, one `/`, exponents after `^`.
// The lexer takes the longest run of this shape, then checks it.
const UNIT_SHAPE =
  /^(?:1\/)?[A-Za-z]+(?:\^[+-]?\d*)?(?:[*/][A-Za-z]+(?:\^[+-]?\d*)?)*(?!\w)/;
const NAME = /^[A-Z_a-z]\w*/;
const NUMBER = /^(?:0x[\dA-Fa-f]+|\d+(?:\.\d+)?)/;
const OPS = [
  '...',
  '..',
  '&',
  '=',
  '+',
  '-',
  '*',
  '/',
  '^',
  '(',
  ')',
  '[',
  ']',
  '{',
  '}',
  ',',
  ':',
];

// Why a Unit-shaped run isn't a valid Unit, or null if it is one.
// A Unit as chapter 1 writes it, or why it's `bad unit`.
const unitProblem = (text: string): string | null => {
  try {
    parseUnit(text);
    return null;
  } catch (error) {
    if (error instanceof UnitError) {
      return error.message;
    }
    throw error;
  }
};

export class Lexer {
  private readonly fences = new Map<number, Token>();
  private readonly lineStarts: number[] = [0];
  private readonly surrogateOffsets: number[] = [];

  constructor(readonly src: string) {
    assertScalarText(src);
    for (let i = 0; i < src.length; i++) {
      const code = src.charCodeAt(i);
      if (code >= 0xdc_00 && code <= 0xdf_ff) {
        this.surrogateOffsets.push(i);
      }
      if (src[i] === '\n' || (src[i] === '\r' && src[i + 1] !== '\n')) {
        this.lineStarts.push(i + 1);
      }
    }
  }

  // Lines and columns are 1-based, and a column counts Unicode scalar values.
  // Lexing moves forward, so the last line found usually holds `pos`.
  private lastLine = 0;

  where(pos: number): { col: number; line: number } {
    const starts = this.lineStarts;
    let lo = this.lastLine;
    if (!(
      starts[lo]! <= pos &&
      (lo + 1 === starts.length || pos < starts[lo + 1]!)
    )) {
      lo = this.findLine(pos);
      this.lastLine = lo;
    }
    const start = starts[lo]!;
    const col =
      pos -
      start +
      1 -
      (this.surrogateOffsets.length
        ? this.surrogatesBefore(pos) - this.surrogatesBefore(start)
        : 0);
    return { line: lo + 1, col };
  }

  private findLine(pos: number): number {
    let lo = 0;
    let hi = this.lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.lineStarts[mid]! <= pos) {
        lo = mid;
      } else {
        hi = mid - 1;
      }
    }
    return lo;
  }

  private surrogatesBefore(pos: number): number {
    let lo = 0;
    let hi = this.surrogateOffsets.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.surrogateOffsets[mid]! < pos) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    return lo;
  }

  tok(
    t: TokType,
    v: string,
    pos: number,
    end: number,
    spaceBefore: boolean,
    mode: Mode,
    code?: SyntaxErrorCode,
    leadingTrivia: Trivia[] = [],
  ): Token {
    const { line, col } = this.where(pos);
    return {
      kind: 'token',
      raw: this.src.slice(pos, end),
      leadingTrivia,
      t,
      v,
      code,
      pos,
      end,
      line,
      col,
      spaceBefore,
      mode,
    };
  }

  // Skips spaces, tabs and comments. A line break is a token: whether it ends
  // a statement depends on bracket depth, which the parser knows.
  private trivia(start: number): { pos: number; trivia: Trivia[] } {
    const s = this.src;
    let pos = start;
    const trivia: Trivia[] = [];
    const add = (kind: Trivia['kind'], from: number) => {
      const { line, col } = this.where(from);
      trivia.push({
        kind,
        pos: from,
        end: pos,
        raw: s.slice(from, pos),
        line,
        col,
      });
    };
    if (pos === 0 && s.charCodeAt(0) === 0xfe_ff) {
      pos++;
      add('bom', 0);
    }
    for (;;) {
      const from = pos;
      if (s[pos] === ' ' || s[pos] === '\t') {
        do {
          pos++;
        } while (s[pos] === ' ' || s[pos] === '\t');
        add('space', from);
      } else if (s[pos] === '-' && s[pos + 1] === '-') {
        while (pos < s.length && s[pos] !== '\n' && s[pos] !== '\r') {
          pos++;
        }
        add('comment', from);
      } else {
        return { pos, trivia };
      }
    }
  }

  // Fences retain original spans; only values undergo margin/escape processing.
  private *fenced(open: number, space: boolean, mode: Mode): Task<Token> {
    const cached = this.fences.get(open);
    if (cached) {
      return { ...cached, spaceBefore: space, mode };
    }
    const token = (yield this.scanFenced(open, space, mode)) as Token;
    this.fences.set(open, token);
    return token;
  }

  private *scanFenced(open: number, space: boolean, mode: Mode): Task<Token> {
    const s = this.src;
    const raw = s[open] === '"';
    let width = 1;
    if (raw) {
      while (s[open + width] === '"') {
        width++;
      }
    }
    const begin = open + width;
    const block = s[begin] === '\r' || s[begin] === '\n';
    const parts: TextPart[] = [];
    let start = begin;
    let i = begin;
    const error = (
      code: SyntaxErrorCode,
      at: number,
      incomplete = false,
      width = 1,
    ) => ({
      ...this.tok(
        'error',
        code,
        at,
        Math.min(s.length, at + width),
        space,
        mode,
        code,
      ),
      incomplete,
      parts: incomplete ? [] : parts.filter(p => p.hole && p.hole.end < at),
    });
    while (i < s.length) {
      if ((!raw && s[i] === '`') || (raw && s[i] === '"')) {
        let count = 1;
        if (raw) {
          while (s[i + count] === '"') {
            count++;
          }
        }
        if (raw && count > width) {
          return error('invalid text delimiter', i);
        }
        if (count === width) {
          break;
        }
        i += count;
        continue;
      }
      if (!raw && s[i] === '\\') {
        i++;
        if (s[i] === '\r' && s[i + 1] === '\n') {
          i++;
        }
        i++;
        continue;
      }
      if (!raw && s.startsWith('${', i)) {
        const at = i;
        let cursor = i + 2;
        let depth = 0;
        let mode: Mode = 'operand';
        let inPattern = false;
        for (;;) {
          const next = this.trivia(cursor).pos;
          const scanMode: Mode = inPattern ? 'pattern' : mode;
          const t =
            s[next] === '`' || s.startsWith('"""', next)
              ? ((yield this.fenced(next, true, scanMode)) as Token)
              : this.lex(cursor, scanMode);
          if (t.t === 'error') {
            return {
              ...t,
              parts: t.incomplete
                ? []
                : [...parts.filter(p => p.hole), ...(t.parts ?? [])],
            };
          }
          if (t.t === 'eof') {
            // Reported at its dollar-brace opener, both characters (chapter 2).
            return error('unterminated interpolation', at, true, 2);
          }
          if (t.t === 'op' && t.v === '}' && depth === 0) {
            parts.push({
              start,
              end: at,
              value: '',
              hole: { at, start: at + 2, end: t.pos },
            });
            i = t.end;
            start = i;
            break;
          }
          if (t.t === 'op' && t.v === '{') {
            depth++;
            mode = 'operand';
          } else if (t.t === 'op' && t.v === '}') {
            depth--;
            mode = 'operator';
          } else if (t.t === 'patopen') {
            inPattern = true;
          } else if (t.t === 'patclose') {
            inPattern = false;
            mode = 'operator';
          } else if (!inPattern) {
            mode = modeAfter(t);
          }
          cursor = t.end;
        }
        continue;
      }
      i++;
    }
    if (i >= s.length) {
      return error('unterminated text', open, true);
    }
    parts.push({ start, end: i, value: '' });
    let margin = '';
    let closeLine = i;
    if (block) {
      while (
        closeLine > 0 &&
        s[closeLine - 1] !== '\n' &&
        s[closeLine - 1] !== '\r'
      ) {
        closeLine--;
      }
      margin = s.slice(closeLine, i);
      const mismatch = margin.search(/[^\t ]/);
      if (mismatch >= 0) {
        return error('invalid text indentation', closeLine + mismatch);
      }
    }
    for (const part of parts) {
      let from = part.start;
      let to = part.end;
      if (block && from === begin) {
        from += s[from] === '\r' && s[from + 1] === '\n' ? 2 : 1;
      }
      if (block && to === i) {
        to = closeLine;
        if (to > from && s[to - 1] === '\n') {
          to--;
        }
        if (to > from && s[to - 1] === '\r') {
          to--;
        }
      }
      const chars: string[] = [];
      const positions: number[] = [];
      for (let j = from; j < to;) {
        if (block && (j === 0 || s[j - 1] === '\n' || s[j - 1] === '\r')) {
          let k = 0;
          while (k < margin.length && j + k < to && s[j + k] === margin[k]) {
            k++;
          }
          if (k !== margin.length) {
            const c = s[j + k];
            const blank =
              c === '\n' || c === '\r' || (j + k === to && !part.hole);
            if (!blank) {
              return error('invalid text indentation', j + k);
            }
          }
          j += k;
          if (j >= to) {
            break;
          }
        }
        positions.push(j);
        if (s[j] === '\r') {
          chars.push('\n');
          j += s[j + 1] === '\n' ? 2 : 1;
        } else {
          chars.push(s[j++]!);
        }
      }
      const text = chars.join('');
      if (raw) {
        part.value = text;
        continue;
      }
      let value = '';
      const origins: number[] = [];
      // eslint-disable-next-line unicorn/consistent-function-scoping -- Captures this piece's value and source origins.
      const append = (v: string, at: number) => {
        value += v;
        for (let n = 0; n < v.length; n++) {
          origins.push(at);
        }
      };
      for (let j = 0; j < text.length; j++) {
        const at = positions[j]!;
        if (text[j] !== '\\') {
          append(text[j]!, at);
          continue;
        }
        const c = text[++j];
        if (c === undefined) {
          return error('invalid text escape', at);
        }
        if (c === '\n' || c === '\u2028' || c === '\u2029') {
          continue;
        }
        if (c === '0') {
          if (/\d/.test(text[j + 1] ?? '')) {
            return error('invalid text escape', at);
          }
          append('\0', at);
          continue;
        }
        if (/[1-9]/.test(c)) {
          return error('invalid text escape', at);
        }
        const simple: Record<string, string> = {
          b: '\b',
          f: '\f',
          n: '\n',
          r: '\r',
          t: '\t',
          v: '\v',
        };
        if (simple[c] !== undefined) {
          append(simple[c]!, at);
          continue;
        }
        if (c === 'x' || c === 'u') {
          let digits: string;
          if (c === 'u' && text[j + 1] === '{') {
            const end = text.indexOf('}', j + 2);
            if (end < 0) {
              return error('invalid text escape', at);
            }
            digits = text.slice(j + 2, end);
            j = end;
          } else {
            const length = c === 'x' ? 2 : 4;
            digits = text.slice(j + 1, j + 1 + length);
            j += length;
            if (digits.length !== length) {
              return error('invalid text escape', at);
            }
          }
          if (
            !/^[\dA-Fa-f]+$/.test(digits) ||
            Number.parseInt(digits, 16) > 0x10_ff_ff
          ) {
            return error('invalid text escape', at);
          }
          append(String.fromCodePoint(Number.parseInt(digits, 16)), at);
          continue;
        }
        append(c, at);
      }
      for (let j = 0; j < value.length; j++) {
        const c = value.charCodeAt(j);
        if (
          c >= 0xd8_00 &&
          c <= 0xdb_ff &&
          value.charCodeAt(j + 1) >= 0xdc_00 &&
          value.charCodeAt(j + 1) <= 0xdf_ff
        ) {
          j++;
          continue;
        }
        if (c >= 0xd8_00 && c <= 0xdf_ff) {
          return error('invalid text escape', origins[j]!);
        }
      }
      part.value = value;
    }
    return {
      ...this.tok(
        parts.length === 1 ? 'str' : 'template',
        parts[0]!.value,
        open,
        i + width,
        space,
        mode,
      ),
      parts,
    };
  }

  lex(start: number, mode: Mode): Token {
    const s = this.src;
    const { pos, trivia } = this.trivia(start);
    const sp =
      pos > start || pos === 0 || s[pos - 1] === '\n' || s[pos - 1] === '\r';
    const T = (t: TokType, v: string, len = v.length, code?: SyntaxErrorCode) =>
      this.tok(t, v, pos, pos + len, sp, mode, code, trivia);
    if (pos >= s.length) {
      return T('eof', '', 0);
    }
    const c = s[pos]!;
    const rest = s.slice(pos);

    if (c === '\n') {
      return T('nl', String.raw`\n`, 1);
    }
    if (c === '\r') {
      return T('nl', String.raw`\n`, s[pos + 1] === '\n' ? 2 : 1);
    }

    if (mode === 'unit' || mode === 'type') {
      const m = UNIT_SHAPE.exec(rest);
      const first = m?.[0].startsWith('1/')
        ? '1'
        : m?.[0].match(/^[A-Za-z]+/)?.[0];
      const compound = m && /[*/^]/.test(m[0]);
      // After a number any Unit starts here; after `as` only a Compound Unit
      // does, since a single word there may be a kind.
      if (
        m &&
        (first === '1' || unitEntry(first!) !== undefined) &&
        (mode === 'unit' || compound)
      ) {
        const problem = unitProblem(m[0]);
        if (problem) {
          return T('error', problem, m[0].length, 'bad unit');
        }
        return T('unit', m[0]);
      }
      // Fall through without rescanning trivia or changing the requested mode.
    }

    if (c === '/' && mode === 'operand') {
      return { ...this.path(pos, sp, mode), leadingTrivia: trivia };
    }
    if (c === '`' || rest.startsWith('"""')) {
      return { ...runTask(this.fenced(pos, sp, mode)), leadingTrivia: trivia };
    }
    if (c === '"') {
      let i = pos + 1;
      while (i < s.length && s[i] !== '"' && s[i] !== '\n' && s[i] !== '\r') {
        i++;
      }
      if (s[i] !== '"') {
        return T(
          'error',
          'text has no closing quote on its line',
          i - pos,
          'unterminated text',
        );
      }
      return this.tok(
        'str',
        s.slice(pos + 1, i),
        pos,
        i + 1,
        sp,
        mode,
        undefined,
        trivia,
      );
    }
    if (/\d/.test(c)) {
      return T('num', NUMBER.exec(rest)![0]);
    }
    if (/[A-Z_a-z]/.test(c)) {
      return T('word', NAME.exec(rest)![0]);
    }
    if (c === "'" && s[pos + 1] === 's' && !/\w/.test(s[pos + 2] ?? '')) {
      return T('op', "'s");
    }

    const interpretation =
      mode === 'unit' ? 'operator' : mode === 'type' ? 'operand' : mode;
    if (interpretation === 'pattern' && c === '$' && s[pos + 1] === '{') {
      const end = this.holeEnd(pos + 2);
      if (typeof end !== 'number') {
        return { ...end, leadingTrivia: trivia };
      }
      if (end < 0) {
        return T(
          'error',
          'unterminated interpolation',
          2,
          'unterminated interpolation',
        );
      }
      return {
        ...this.tok(
          'splice',
          s.slice(pos, end + 1),
          pos,
          end + 1,
          sp,
          mode,
          undefined,
          trivia,
        ),
        hole: { at: pos, start: pos + 2, end },
      };
    }

    if (c === '<') {
      if (interpretation === 'operand') {
        return s[pos + 1] === '<' ? T('binopen', '<<') : T('patopen', '<');
      }
      for (const op of ['<<', '<=', '<>', '<']) {
        if (rest.startsWith(op)) {
          return T('op', op);
        }
      }
    }
    if (c === '>') {
      if (interpretation === 'pattern') {
        return T('patclose', '>');
      }
      for (const op of ['>>', '>=', '>']) {
        if (rest.startsWith(op)) {
          return T('op', op);
        }
      }
    }
    for (const op of OPS) {
      if (rest.startsWith(op)) {
        return T('op', op);
      }
    }
    const ch = String.fromCodePoint(s.codePointAt(pos)!);
    return T(
      'error',
      `${JSON.stringify(ch)} starts no token`,
      ch.length,
      'bad character',
    );
  }

  // A Path Literal (chapter 1): `/` and segments, with no space inside. A
  // lone `/` is the empty Path. A segment that runs straight into another
  // segment's characters is `bad path`, at that character.
  private path(pos: number, sp: boolean, mode: Mode): Token {
    const s = this.src;
    const segments: PathSegment[] = [];
    const bad = (at: number, why: string): Token =>
      this.tok(
        'error',
        why,
        at,
        Math.min(s.length, at + 1),
        sp,
        mode,
        'bad path',
      );
    const starts = (i: number) =>
      /[\w"]/.test(s[i] ?? '') ||
      s.startsWith('${', i) ||
      (s[i] === '-' && /\d/.test(s[i + 1] ?? ''));
    const runsOn = (i: number) =>
      /[\w"]/.test(s[i] ?? '') || s.startsWith('${', i);
    const word = /[A-Z_a-z]\w*/y;
    const digits = /-?\d+/y;
    let i = pos + 1;
    if (!starts(i)) {
      return { ...this.tok('path', '/', pos, i, sp, mode), segments };
    }
    for (;;) {
      let m: RegExpExecArray | null;
      digits.lastIndex = i;
      word.lastIndex = i;
      if ((m = digits.exec(s))) {
        segments.push({ k: 'index', v: m[0] });
        i += m[0].length;
      } else if ((m = word.exec(s))) {
        segments.push({ k: 'key', v: m[0] });
        i += m[0].length;
      } else if (s[i] === '"') {
        let j = i + 1;
        while (j < s.length && s[j] !== '"' && s[j] !== '\n' && s[j] !== '\r') {
          j++;
        }
        if (s[j] !== '"') {
          return this.tok(
            'error',
            'text has no closing quote on its line',
            i,
            j,
            sp,
            mode,
            'unterminated text',
          );
        }
        segments.push({ k: 'key', v: s.slice(i + 1, j) });
        i = j + 1;
      } else if (s.startsWith('${', i)) {
        const at = i;
        const splice = s.startsWith('...', i + 2);
        const start = i + 2 + (splice ? 3 : 0);
        const end = this.holeEnd(start);
        if (typeof end !== 'number') {
          return end;
        }
        if (end < 0) {
          return this.tok(
            'error',
            'unterminated interpolation',
            at,
            Math.min(s.length, at + 2),
            sp,
            mode,
            'unterminated interpolation',
          );
        }
        segments.push({ k: splice ? 'splice' : 'hole', at, start, end });
        i = end + 1;
      } else {
        return bad(
          i,
          'a Path Literal segment is a word, an integer, quoted text or a hole',
        );
      }
      if (runsOn(i)) {
        return bad(
          i,
          'a Path Literal segment is one word, integer, text or hole',
        );
      }
      if (s[i] !== '/') {
        return {
          ...this.tok('path', s.slice(pos, i), pos, i, sp, mode),
          segments,
        };
      }
      if (!starts(i + 1)) {
        return bad(i, 'a Path Literal ends with a segment, not `/`');
      }
      i++;
    }
  }

  // Where a Path hole's `}` is, -1 at the end of the source, or the error
  // token inside it. Tokens are read as an Interpolation Hole reads them.
  private holeEnd(cursor: number): number | Token {
    let depth = 0;
    let mode: Mode = 'operand';
    let inPattern = false;
    for (;;) {
      const next = this.trivia(cursor).pos;
      const scanMode: Mode = inPattern ? 'pattern' : mode;
      const t =
        this.src[next] === '`' || this.src.startsWith('"""', next)
          ? runTask(this.fenced(next, true, scanMode))
          : this.lex(cursor, scanMode);
      if (t.t === 'eof') {
        return -1;
      }
      if (t.t === 'error') {
        return t;
      }
      if (t.t === 'op' && t.v === '}') {
        if (depth === 0) {
          return t.pos;
        }
        depth--;
        mode = 'operator';
      } else if (t.t === 'op' && t.v === '{') {
        depth++;
        mode = 'operand';
      } else if (t.t === 'patopen') {
        inPattern = true;
      } else if (t.t === 'patclose') {
        inPattern = false;
        mode = 'operator';
      } else if (!inPattern) {
        mode = modeAfter(t);
      }
      cursor = t.end;
    }
  }
}
