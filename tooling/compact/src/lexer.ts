// Modal, span-preserving lexer for NorthTalk Compact (.nt).
// Browser-safe: no Node, Bun, filesystem, or DOM APIs.
import type { DocCommentLine } from './ast';
import {
  makeDiagnostic,
  type CompactDiagnostic,
  type CompactDiagnosticCode,
} from './diagnostics';
import { resolveLimits, utf8ByteLength, type TranspileLimits } from './limits';
import {
  findLoneSurrogate,
  SourceIndex,
  START_SPAN,
  type Span,
} from './source';
import { isKnownUnitWord, UNIT_SHAPE, validateUnitSpelling } from './units';

export type TokenKind =
  | 'binclose'
  | 'binopen'
  | 'eof'
  | 'ident'
  | 'nl'
  | 'number'
  | 'op'
  | 'patclose'
  | 'path'
  | 'patopen'
  | 'patSplice'
  | 'string'
  | 'template'
  | 'unit';

export type TemplateTokenPart =
  | { readonly kind: 'text'; readonly span: Span; readonly value: string }
  | {
      readonly kind: 'expr';
      readonly span: Span;
      readonly tokens: readonly Token[];
    };

export type PathTokenSegment =
  | {
      readonly kind: 'key';
      readonly quoted: boolean;
      readonly span: Span;
      readonly value: string;
    }
  | { readonly kind: 'index'; readonly raw: string; readonly span: Span }
  | {
      readonly kind: 'hole' | 'splice';
      readonly span: Span;
      readonly tokens: readonly Token[];
    };

export type CommentTrivia = {
  readonly kind: 'block' | 'doc' | 'line';
  readonly raw: string;
  readonly span: Span;
  readonly text: string;
};

export type Token = {
  readonly docs?: readonly DocCommentLine[];
  readonly kind: TokenKind;
  readonly leadingComments?: readonly CommentTrivia[];
  readonly parts?: readonly TemplateTokenPart[];
  readonly pathSegments?: readonly PathTokenSegment[];
  readonly quoteStyle?: 'single' | 'double' | 'raw';
  readonly raw: string;
  readonly spaceAfter: boolean;
  readonly spaceBefore: boolean;
  readonly span: Span;
  readonly spliceTokens?: readonly Token[];
  readonly value: string;
};

export type LexResult =
  | {
      readonly diagnostics: readonly [];
      readonly ok: true;
      readonly tokens: readonly Token[];
    }
  | { readonly diagnostics: readonly CompactDiagnostic[]; readonly ok: false };

const MULTI_OPS = [
  '...',
  '..',
  '??',
  '?.',
  '=>',
  '**',
  '==',
  '!=',
  '<=',
  '>=',
  '&&',
  '||',
  '+=',
  '-=',
  '*=',
  '/=',
] as const;

const SINGLE_OPS = new Set([
  '+',
  '-',
  '*',
  '/',
  '%',
  '&',
  '|',
  '^',
  '=',
  '<',
  '>',
  '!',
  '?',
  ':',
  '.',
  ',',
  '(',
  ')',
  '[',
  ']',
  '{',
  '}',
  ';',
]);

const isIdentStart = (ch: string | undefined): boolean =>
  ch !== undefined &&
  ((ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || ch === '_');

const isIdentPart = (ch: string | undefined): boolean =>
  ch !== undefined && (isIdentStart(ch) || (ch >= '0' && ch <= '9'));

const isDigit = (ch: string | undefined): boolean =>
  ch !== undefined && ch >= '0' && ch <= '9';

const isHexDigit = (ch: string | undefined): boolean =>
  ch !== undefined &&
  ((ch >= '0' && ch <= '9') ||
    (ch >= 'a' && ch <= 'f') ||
    (ch >= 'A' && ch <= 'F'));

const isLineBreakChar = (ch: string | undefined): boolean =>
  ch === '\n' || ch === '\r';

const isHorizontalSpace = (ch: string | undefined): boolean =>
  ch === ' ' || ch === '\t';

type LineBreakStep = { readonly length: number };

const lineBreakAt = (text: string, pos: number): LineBreakStep | null => {
  if (text[pos] === '\r') {
    return { length: text[pos + 1] === '\n' ? 2 : 1 };
  }
  if (text[pos] === '\n') {
    return { length: 1 };
  }
  return null;
};

type DecodeResult =
  | { readonly ok: true; readonly value: string }
  | {
      readonly code: CompactDiagnosticCode;
      readonly message: string;
      readonly offset: number;
      readonly ok: false;
    };

/** Decodes Compact / NorthTalk backtick escape sequences on a slice with source offsets. */
const decodeEscapes = (
  text: string,
  startOffset: number,
  endOffset: number,
  marginStrip?: {
    readonly margin: string;
    readonly startsAtLineStart: boolean;
  },
): DecodeResult => {
  // First normalize physical line breaks (and apply margin stripping if requested)
  // while keeping a parallel offset map for accurate escape error reporting.
  const chars: string[] = [];
  const offsets: number[] = [];

  if (marginStrip) {
    const { margin } = marginStrip;
    let i = startOffset;
    let atLineStart = marginStrip.startsAtLineStart;
    while (i < endOffset) {
      if (atLineStart) {
        // Check if this is a whitespace-only line before the next newline or end.
        let wsEnd = i;
        while (wsEnd < endOffset && isHorizontalSpace(text[wsEnd])) {
          wsEnd++;
        }
        const atEndOrBreak =
          wsEnd === endOffset || isLineBreakChar(text[wsEnd]);
        if (atEndOrBreak && wsEnd - i < margin.length) {
          // Whitespace-only line shorter than margin must be a prefix of margin.
          for (let m = 0; m < wsEnd - i; m++) {
            if (text[i + m] !== margin[m]) {
              return {
                ok: false,
                code: 'invalid text indentation',
                message: 'indentation does not match closing fence margin',
                offset: i + m,
              };
            }
          }
          i = wsEnd;
          atLineStart = false;
          continue;
        }
        // Content line must begin with the exact margin prefix.
        for (let m = 0; m < margin.length; m++) {
          if (i + m >= endOffset || text[i + m] !== margin[m]) {
            return {
              ok: false,
              code: 'invalid text indentation',
              message: 'indentation does not match closing fence margin',
              offset: i + m,
            };
          }
        }
        i += margin.length;
        atLineStart = false;
      }
      if (i >= endOffset) {
        break;
      }
      const lb = lineBreakAt(text, i);
      if (lb) {
        chars.push('\n');
        offsets.push(i);
        i += lb.length;
        atLineStart = true;
      } else {
        chars.push(text[i]!);
        offsets.push(i);
        i++;
      }
    }
  } else {
    let i = startOffset;
    while (i < endOffset) {
      const lb = lineBreakAt(text, i);
      if (lb) {
        chars.push('\n');
        offsets.push(i);
        i += lb.length;
      } else {
        chars.push(text[i]!);
        offsets.push(i);
        i++;
      }
    }
  }

  let out = '';
  const outOffsets: number[] = [];
  const append = (piece: string, srcOffset: number): void => {
    out += piece;
    for (let k = 0; k < piece.length; k++) {
      outOffsets.push(srcOffset);
    }
  };
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i]!;
    if (ch !== '\\') {
      append(ch, offsets[i]!);
      continue;
    }
    const slashOffset = offsets[i]!;
    if (i + 1 >= chars.length) {
      return {
        ok: false,
        code: 'invalid text escape',
        message: 'incomplete escape sequence',
        offset: slashOffset,
      };
    }
    const next = chars[i + 1]!;
    if (next === '\n' || next === '\u2028' || next === '\u2029') {
      // Line continuation produces no character.
      i++;
      continue;
    }
    switch (next) {
      case 'b':
        append('\b', slashOffset);
        i++;
        continue;
      case 'f':
        append('\f', slashOffset);
        i++;
        continue;
      case 'n':
        append('\n', slashOffset);
        i++;
        continue;
      case 'r':
        append('\r', slashOffset);
        i++;
        continue;
      case 't':
        append('\t', slashOffset);
        i++;
        continue;
      case 'v':
        append('\v', slashOffset);
        i++;
        continue;
      case '0':
        if (isDigit(chars[i + 2])) {
          return {
            ok: false,
            code: 'invalid text escape',
            message: 'legacy octal escape is not allowed',
            offset: slashOffset,
          };
        }
        append('\0', slashOffset);
        i++;
        continue;
      case '1':
      case '2':
      case '3':
      case '4':
      case '5':
      case '6':
      case '7':
      case '8':
      case '9':
        return {
          ok: false,
          code: 'invalid text escape',
          message: 'numeric escape is not allowed',
          offset: slashOffset,
        };
      case 'x': {
        const h1 = chars[i + 2];
        const h2 = chars[i + 3];
        if (!isHexDigit(h1) || !isHexDigit(h2)) {
          return {
            ok: false,
            code: 'invalid text escape',
            message: String.raw`expected two hexadecimal digits after \x`,
            offset: slashOffset,
          };
        }
        append(
          String.fromCharCode(Number.parseInt(`${h1}${h2}`, 16)),
          slashOffset,
        );
        i += 3;
        continue;
      }
      case 'u': {
        if (chars[i + 2] === '{') {
          let j = i + 3;
          let hex = '';
          while (j < chars.length && isHexDigit(chars[j])) {
            hex += chars[j]!;
            j++;
          }
          if (hex.length === 0 || chars[j] !== '}') {
            return {
              ok: false,
              code: 'invalid text escape',
              message: String.raw`malformed \u{...} unicode escape`,
              offset: slashOffset,
            };
          }
          const cp = Number.parseInt(hex, 16);
          if (cp > 0x10_ff_ff) {
            return {
              ok: false,
              code: 'invalid text escape',
              message: 'unicode escape exceeds U+10FFFF',
              offset: slashOffset,
            };
          }
          append(
            cp <= 0xff_ff ? String.fromCharCode(cp) : String.fromCodePoint(cp),
            slashOffset,
          );
          i = j;
          continue;
        }
        const h1 = chars[i + 2];
        const h2 = chars[i + 3];
        const h3 = chars[i + 4];
        const h4 = chars[i + 5];
        if (
          !isHexDigit(h1) ||
          !isHexDigit(h2) ||
          !isHexDigit(h3) ||
          !isHexDigit(h4)
        ) {
          return {
            ok: false,
            code: 'invalid text escape',
            message: String.raw`expected four hexadecimal digits after \u`,
            offset: slashOffset,
          };
        }
        const codeUnit = Number.parseInt(`${h1}${h2}${h3}${h4}`, 16);
        append(String.fromCharCode(codeUnit), slashOffset);
        i += 5;
        continue;
      }
      default: {
        // Identity escape: if next is a high surrogate, preserve the surrogate pair.
        const code = next.charCodeAt(0);
        if (code >= 0xd8_00 && code <= 0xdb_ff && i + 2 < chars.length) {
          append(next + chars[i + 2]!, slashOffset);
          i += 2;
        } else {
          append(next, slashOffset);
          i++;
        }
      }
    }
  }

  const loneIndex = findLoneSurrogate(out);
  if (loneIndex >= 0) {
    return {
      ok: false,
      code: 'invalid text escape',
      message: 'unpaired UTF-16 surrogate in escape sequence',
      offset: outOffsets[loneIndex] ?? startOffset,
    };
  }

  return { ok: true, value: out };
};

/** Validates and strips margin from a raw fenced string (`"""..."""`). */
const stripRawMargin = (
  text: string,
  contentStart: number,
  contentEnd: number,
  margin: string,
): DecodeResult => {
  let out = '';
  let i = contentStart;
  let atLineStart = true;
  while (i < contentEnd) {
    if (atLineStart) {
      let wsEnd = i;
      while (wsEnd < contentEnd && isHorizontalSpace(text[wsEnd])) {
        wsEnd++;
      }
      const atEndOrBreak = wsEnd === contentEnd || isLineBreakChar(text[wsEnd]);
      if (atEndOrBreak && wsEnd - i < margin.length) {
        for (let m = 0; m < wsEnd - i; m++) {
          if (text[i + m] !== margin[m]) {
            return {
              ok: false,
              code: 'invalid text indentation',
              message: 'indentation does not match closing fence margin',
              offset: i + m,
            };
          }
        }
        i = wsEnd;
        atLineStart = false;
        continue;
      }
      for (let m = 0; m < margin.length; m++) {
        if (i + m >= contentEnd || text[i + m] !== margin[m]) {
          return {
            ok: false,
            code: 'invalid text indentation',
            message: 'indentation does not match closing fence margin',
            offset: i + m,
          };
        }
      }
      i += margin.length;
      atLineStart = false;
    }
    if (i >= contentEnd) {
      break;
    }
    const lb = lineBreakAt(text, i);
    if (lb) {
      out += '\n';
      i += lb.length;
      atLineStart = true;
    } else {
      out += text[i]!;
      i++;
    }
  }
  return { ok: true, value: out };
};

type LexState = {
  readonly diagnostics: CompactDiagnostic[];
  readonly filename?: string;
  readonly index: SourceIndex;
  readonly limits: TranspileLimits;
  readonly src: string;
  tokenCount: number;
};

const addError = (
  state: LexState,
  code: CompactDiagnosticCode,
  message: string,
  startOffset: number,
  endOffset = startOffset + 1,
): void => {
  state.diagnostics.push(
    makeDiagnostic(
      code,
      message,
      state.index.span(startOffset, Math.min(endOffset, state.src.length)),
      state.filename,
    ),
  );
};

const checkTokenLimit = (state: LexState, offset: number): boolean => {
  state.tokenCount++;
  if (state.tokenCount > state.limits.maxTokens) {
    addError(
      state,
      'limit exceeded',
      `source exceeds maximum token count (${state.limits.maxTokens})`,
      offset,
    );
    return false;
  }
  return true;
};

/**
 * Finds the matching closing `}` of an interpolation hole `${...}`, respecting
 * nested braces, strings, raw fences, templates and comments.
 */
const scanHoleEnd = (
  state: LexState,
  openBraceOffset: number,
  limitEnd: number,
  depth: number,
): number => {
  const s = state.src;
  let i = openBraceOffset + 1;
  let braceDepth = 1;
  while (i < limitEnd) {
    const ch = s[i]!;
    if (ch === '{') {
      braceDepth++;
      if (depth + braceDepth > state.limits.maxDepth) {
        addError(
          state,
          'limit exceeded',
          `nesting depth exceeds limit (${state.limits.maxDepth})`,
          i,
        );
        return -1;
      }
      i++;
      continue;
    }
    if (ch === '}') {
      braceDepth--;
      if (braceDepth === 0) {
        return i;
      }
      i++;
      continue;
    }
    if (ch === '/' && s[i + 1] === '/') {
      i += 2;
      while (i < limitEnd && !isLineBreakChar(s[i])) {
        i++;
      }
      continue;
    }
    if (ch === '/' && s[i + 1] === '*') {
      const start = i;
      i += 2;
      let closed = false;
      while (i < limitEnd) {
        if (s[i] === '*' && s[i + 1] === '/') {
          i += 2;
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) {
        addError(
          state,
          'unterminated comment',
          'unterminated block comment',
          start,
          start + 2,
        );
        return -1;
      }
      continue;
    }
    if (ch === '"' && s[i + 1] === '"' && s[i + 2] === '"') {
      const fenceStart = i;
      let width = 3;
      while (i + width < limitEnd && s[i + width] === '"') {
        width++;
      }
      i += width;
      let closed = false;
      while (i < limitEnd) {
        if (s[i] === '"') {
          let run = 1;
          while (i + run < limitEnd && s[i + run] === '"') {
            run++;
          }
          if (run === width) {
            i += run;
            closed = true;
            break;
          }
          if (run > width) {
            addError(
              state,
              'invalid text delimiter',
              'quote run inside raw text is longer than opening fence',
              i,
              i + run,
            );
            return -1;
          }
          i += run;
        } else {
          i++;
        }
      }
      if (!closed) {
        addError(
          state,
          'unterminated text',
          'unterminated raw text literal',
          fenceStart,
          fenceStart + width,
        );
        return -1;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      const start = i;
      i++;
      let closed = false;
      while (i < limitEnd) {
        if (s[i] === '\\') {
          const lb = lineBreakAt(s, i + 1);
          i += lb ? 1 + lb.length : 2;
          continue;
        }
        if (isLineBreakChar(s[i])) {
          break;
        }
        if (s[i] === quote) {
          i++;
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) {
        addError(
          state,
          'unterminated text',
          'unterminated string literal',
          start,
          start + 1,
        );
        return -1;
      }
      continue;
    }
    if (ch === '`') {
      const start = i;
      i++;
      let closed = false;
      while (i < limitEnd) {
        if (s[i] === '\\') {
          const lb = lineBreakAt(s, i + 1);
          i += lb ? 1 + lb.length : 2;
          continue;
        }
        if (s[i] === '$' && s[i + 1] === '{') {
          if (depth + 1 > state.limits.maxDepth) {
            addError(
              state,
              'limit exceeded',
              `nesting depth exceeds limit (${state.limits.maxDepth})`,
              i,
              i + 2,
            );
            return -1;
          }
          const innerEnd = scanHoleEnd(state, i + 1, limitEnd, depth + 1);
          if (innerEnd < 0) {
            return -1;
          }
          i = innerEnd + 1;
          continue;
        }
        if (s[i] === '`') {
          i++;
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) {
        addError(
          state,
          'unterminated text',
          'unterminated template literal',
          start,
          start + 1,
        );
        return -1;
      }
      continue;
    }
    i++;
  }
  addError(
    state,
    'unterminated interpolation',
    'unterminated interpolation hole',
    openBraceOffset - 1,
    openBraceOffset + 1,
  );
  return -1;
};

// Keywords that always introduce an operand on their right.
const ALWAYS_OPERAND_AFTER = new Set([
  'append',
  'ask',
  'call',
  'catch',
  'collecting',
  'contains',
  'delete',
  'else',
  'every',
  'for',
  'if',
  'ignoring',
  'let',
  'match',
  'not',
  'offer',
  'prepend',
  'recover',
  'repeat',
  'replace',
  'return',
  'send',
  'set',
  'tell',
  'throw',
  'until',
  'veto',
  'wait',
  'where',
  'while',
]);

// Keywords that introduce an operand when they appear in operator position
// (i.e. after an operand, NOT when used as a bare identifier like `return at / 2`).
const INFIX_OPERAND_AFTER = new Set([
  'and',
  'as',
  'at',
  'before',
  'begins',
  'by',
  'comes',
  'div',
  'ends',
  'from',
  'in',
  'into',
  'is',
  'matches',
  'of',
  'or',
  'to',
  'with',
]);

const lexPathLiteral = (
  state: LexState,
  startPos: number,
  endOffset: number,
  depth: number,
): {
  readonly endPos: number;
  readonly segments: PathTokenSegment[];
} | null => {
  const s = state.src;
  const segments: PathTokenSegment[] = [];
  const startsSeg = (i: number): boolean =>
    i < endOffset &&
    (isIdentStart(s[i]) ||
      isDigit(s[i]) ||
      s[i] === '"' ||
      s[i] === "'" ||
      (s[i] === '$' && s[i + 1] === '{') ||
      (s[i] === '-' && isDigit(s[i + 1])));
  const runsOn = (i: number): boolean =>
    i < endOffset &&
    (isIdentPart(s[i]) ||
      s[i] === '"' ||
      s[i] === "'" ||
      (s[i] === '$' && s[i + 1] === '{'));

  let i = startPos + 1;
  if (!startsSeg(i)) {
    return { endPos: i, segments };
  }
  for (;;) {
    const segStart = i;
    if (isDigit(s[i]) || (s[i] === '-' && isDigit(s[i + 1]))) {
      if (s[i] === '-') {
        i++;
      }
      while (i < endOffset && isDigit(s[i])) {
        i++;
      }
      segments.push({
        kind: 'index',
        raw: s.slice(segStart, i),
        span: state.index.span(segStart, i),
      });
    } else if (isIdentStart(s[i])) {
      i++;
      while (i < endOffset && isIdentPart(s[i])) {
        i++;
      }
      segments.push({
        kind: 'key',
        quoted: false,
        value: s.slice(segStart, i),
        span: state.index.span(segStart, i),
      });
    } else if (s[i] === '"' || s[i] === "'") {
      const quote = s[i]!;
      i++;
      const contentStart = i;
      let closed = false;
      while (i < endOffset) {
        if (s[i] === '\\') {
          const escLb = lineBreakAt(s, i + 1);
          i += escLb ? 1 + escLb.length : 2;
          continue;
        }
        if (isLineBreakChar(s[i])) {
          break;
        }
        if (s[i] === quote) {
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) {
        addError(
          state,
          'unterminated text',
          'unterminated quoted segment in path literal',
          segStart,
          segStart + 1,
        );
        return null;
      }
      const decoded = decodeEscapes(s, contentStart, i);
      if (!decoded.ok) {
        addError(state, decoded.code, decoded.message, decoded.offset);
        return null;
      }
      i++; // closing quote
      segments.push({
        kind: 'key',
        quoted: true,
        value: decoded.value,
        span: state.index.span(segStart, i),
      });
    } else if (s[i] === '$' && s[i + 1] === '{') {
      const openBrace = i + 1;
      const closeBrace = scanHoleEnd(state, openBrace, endOffset, depth + 1);
      if (closeBrace < 0) {
        return null;
      }
      let exprStart = openBrace + 1;
      let isSplice = false;
      if (s.startsWith('...', exprStart)) {
        isSplice = true;
        exprStart += 3;
      }
      const innerTokens = lexRange(state, exprStart, closeBrace, depth + 1);
      if (!innerTokens) {
        return null;
      }
      const meaningful = innerTokens.filter(
        t => t.kind !== 'nl' && t.kind !== 'eof',
      );
      if (meaningful.length === 0) {
        addError(
          state,
          'empty interpolation',
          'path interpolation hole cannot be empty',
          segStart,
          closeBrace + 1,
        );
        return null;
      }
      i = closeBrace + 1;
      segments.push({
        kind: isSplice ? 'splice' : 'hole',
        tokens: innerTokens,
        span: state.index.span(segStart, i),
      });
    } else {
      addError(
        state,
        'bad path',
        'a path literal segment must be a word, integer, quoted text, or interpolation hole',
        i,
        Math.min(endOffset, i + 1),
      );
      return null;
    }

    if (runsOn(i)) {
      addError(
        state,
        'bad path',
        'path literal segment runs directly into another segment without /',
        i,
        Math.min(endOffset, i + 1),
      );
      return null;
    }

    if (i < endOffset && s[i] === '/' && s[i + 1] !== '/' && s[i + 1] !== '*') {
      i++;
      continue;
    }
    return { endPos: i, segments };
  }
};

const lexRange = (
  state: LexState,
  startOffset: number,
  endOffset: number,
  depth: number,
): Token[] | null => {
  const s = state.src;
  const tokens: Token[] = [];
  let pos = startOffset;
  let pendingDocs: DocCommentLine[] = [];
  let pendingComments: CommentTrivia[] = [];
  let expectsOperand = true;
  let parenBracketDepth = 0;
  let patDepth = 0;
  let patOpenOffset = -1;
  const binOpenOffsets: number[] = [];
  let prevNonNlKind: TokenKind | undefined;
  let prevNonNlValue = '';

  if (pos === 0 && s.charCodeAt(0) === 0xfe_ff) {
    pos = 1;
  }

  const pushTok = (
    kind: TokenKind,
    value: string,
    tokStart: number,
    tokEnd: number,
    spaceBefore: boolean,
    extra?: Partial<Token>,
  ): boolean => {
    if (!checkTokenLimit(state, tokStart)) {
      return false;
    }
    const next = tokEnd < endOffset ? s[tokEnd] : undefined;
    const spaceAfter =
      next === undefined || isHorizontalSpace(next) || isLineBreakChar(next);
    const docs =
      kind !== 'nl' && pendingDocs.length > 0 ? pendingDocs : undefined;
    if (docs) {
      pendingDocs = [];
    }
    const leadingComments =
      pendingComments.length > 0 ? pendingComments : undefined;
    if (leadingComments) {
      pendingComments = [];
    }
    const prevTok = tokens.at(-1);
    tokens.push({
      kind,
      value,
      raw: s.slice(tokStart, tokEnd),
      span: state.index.span(tokStart, tokEnd),
      spaceBefore,
      spaceAfter,
      ...(docs ? { docs } : {}),
      ...(leadingComments ? { leadingComments } : {}),
      ...extra,
    });
    if (kind === 'nl') {
      if (
        parenBracketDepth === 0 &&
        patDepth === 0 &&
        binOpenOffsets.length === 0
      ) {
        expectsOperand = true;
      }
    } else {
      const wasExpectingOperand = expectsOperand;
      if (kind === 'op') {
        if (value === '(' || value === '[') {
          parenBracketDepth++;
          expectsOperand = true;
        } else if (value === ')' || value === ']') {
          if (parenBracketDepth > 0) {
            parenBracketDepth--;
          }
          expectsOperand = false;
        } else if (value === '}') {
          expectsOperand = false;
        } else {
          expectsOperand = true;
        }
      } else if (kind === 'patopen' || kind === 'binopen') {
        expectsOperand = true;
      } else if (kind === 'binclose') {
        expectsOperand = false;
      } else if (kind === 'ident') {
        const isMember =
          prevNonNlKind === 'op' &&
          (prevNonNlValue === '.' || prevNonNlValue === '?.');
        const atStmtStart =
          parenBracketDepth === 0 &&
          patDepth === 0 &&
          binOpenOffsets.length === 0 &&
          (!prevTok ||
            prevTok.kind === 'nl' ||
            (prevTok.kind === 'op' && prevTok.value === '{'));
        if (isMember) {
          expectsOperand = false;
        } else if (
          ALWAYS_OPERAND_AFTER.has(value) ||
          ((value === 'timeout' || value === 'after') && atStmtStart) ||
          (value === 'of' &&
            prevNonNlKind === 'ident' &&
            prevNonNlValue === 'match') ||
          (value === 'first' &&
            prevNonNlKind === 'ident' &&
            prevNonNlValue === 'replace')
        ) {
          expectsOperand = true;
        } else if (!wasExpectingOperand && INFIX_OPERAND_AFTER.has(value)) {
          expectsOperand = true;
        } else {
          expectsOperand = false;
        }
      } else {
        expectsOperand = false;
      }
      prevNonNlKind = kind;
      prevNonNlValue = value;
    }
    return true;
  };

  while (pos < endOffset) {
    let spaceBefore = pos === startOffset || isLineBreakChar(s[pos - 1]);
    let blockCommentHadNewline = false;
    let blockNewlineOffset = pos;

    // Skip spaces, tabs and comments (retaining comment spans as leading trivia).
    while (pos < endOffset) {
      if (isHorizontalSpace(s[pos])) {
        spaceBefore = true;
        pos++;
        continue;
      }
      if (s[pos] === '/' && s[pos + 1] === '/') {
        const isDoc = s[pos + 2] === '/' && s[pos + 3] !== '/';
        const commentStart = pos;
        pos += isDoc ? 3 : 2;
        const textStart = pos;
        while (pos < endOffset && !isLineBreakChar(s[pos])) {
          pos++;
        }
        const span = state.index.span(commentStart, pos);
        const text = s.slice(textStart, pos);
        pendingComments.push({
          kind: isDoc ? 'doc' : 'line',
          raw: s.slice(commentStart, pos),
          text,
          span,
        });
        if (isDoc) {
          pendingDocs.push({ text, span });
        }
        spaceBefore = true;
        continue;
      }
      if (s[pos] === '/' && s[pos + 1] === '*') {
        const commentStart = pos;
        pos += 2;
        const bodyStart = pos;
        let closed = false;
        while (pos < endOffset) {
          if (s[pos] === '*' && s[pos + 1] === '/') {
            pos += 2;
            closed = true;
            break;
          }
          const lb = lineBreakAt(s, pos);
          if (lb) {
            if (!blockCommentHadNewline) {
              blockCommentHadNewline = true;
              blockNewlineOffset = pos;
            }
            pos += lb.length;
          } else {
            pos++;
          }
        }
        if (!closed) {
          addError(
            state,
            'unterminated comment',
            'unterminated block comment',
            commentStart,
            commentStart + 2,
          );
          return null;
        }
        pendingComments.push({
          kind: 'block',
          raw: s.slice(commentStart, pos),
          text: s.slice(bodyStart, pos - 2),
          span: state.index.span(commentStart, pos),
        });
        spaceBefore = true;
        continue;
      }
      break;
    }

    if (blockCommentHadNewline && pos < endOffset && !isLineBreakChar(s[pos])) {
      if (
        !pushTok('nl', '\n', blockNewlineOffset, blockNewlineOffset + 1, true)
      ) {
        return null;
      }
    }

    if (pos >= endOffset) {
      break;
    }

    // Line break token.
    const lb = lineBreakAt(s, pos);
    if (lb) {
      if (!pushTok('nl', '\n', pos, pos + lb.length, spaceBefore)) {
        return null;
      }
      pos += lb.length;
      // Blank line detaches pending doc comments (as in NorthTalk).
      if (pendingDocs.length > 0) {
        let peek = pos;
        while (peek < endOffset && isHorizontalSpace(s[peek])) {
          peek++;
        }
        if (peek < endOffset && isLineBreakChar(s[peek])) {
          pendingDocs = [];
        }
      }
      continue;
    }

    const ch = s[pos]!;

    // Raw fenced text: 3+ double quotes.
    if (ch === '"' && s[pos + 1] === '"' && s[pos + 2] === '"') {
      const openStart = pos;
      let width = 3;
      while (pos + width < endOffset && s[pos + width] === '"') {
        width++;
      }
      let cursor = pos + width;
      const openLb = lineBreakAt(s, cursor);
      const marginMode = openLb !== null;
      const contentStart = marginMode ? cursor + openLb.length : cursor;
      cursor = contentStart;
      let closeStart = -1;
      while (cursor < endOffset) {
        if (s[cursor] === '"') {
          let run = 1;
          while (cursor + run < endOffset && s[cursor + run] === '"') {
            run++;
          }
          if (run === width) {
            closeStart = cursor;
            break;
          }
          if (run > width) {
            addError(
              state,
              'invalid text delimiter',
              'quote run inside raw text is longer than opening fence',
              cursor,
              cursor + run,
            );
            return null;
          }
          cursor += run;
        } else {
          cursor++;
        }
      }
      if (closeStart < 0) {
        addError(
          state,
          'unterminated text',
          'unterminated raw text literal',
          openStart,
          openStart + width,
        );
        return null;
      }
      const closeEnd = closeStart + width;
      let decoded: string;
      if (marginMode) {
        // Find start of closing fence's physical line.
        let lineStart = closeStart;
        while (lineStart > contentStart && !isLineBreakChar(s[lineStart - 1])) {
          lineStart--;
        }
        const margin = s.slice(lineStart, closeStart);
        for (let m = 0; m < margin.length; m++) {
          if (!isHorizontalSpace(margin[m])) {
            addError(
              state,
              'invalid text indentation',
              'closing fence in margin-stripped raw text may only be preceded by spaces or tabs',
              lineStart + m,
            );
            return null;
          }
        }
        let bodyEnd = lineStart;
        if (bodyEnd > contentStart) {
          if (
            s[bodyEnd - 1] === '\n' &&
            bodyEnd - 2 >= contentStart &&
            s[bodyEnd - 2] === '\r'
          ) {
            bodyEnd -= 2;
          } else if (isLineBreakChar(s[bodyEnd - 1])) {
            bodyEnd -= 1;
          }
        }
        const stripped = stripRawMargin(s, contentStart, bodyEnd, margin);
        if (!stripped.ok) {
          addError(state, stripped.code, stripped.message, stripped.offset);
          return null;
        }
        decoded = stripped.value;
      } else {
        decoded = s.slice(contentStart, closeStart).replaceAll(/\r\n?/g, '\n');
      }
      if (
        !pushTok('string', decoded, openStart, closeEnd, spaceBefore, {
          quoteStyle: 'raw',
        })
      ) {
        return null;
      }
      pos = closeEnd;
      continue;
    }

    // Single- or double-quoted string with escapes.
    if (ch === '"' || ch === "'") {
      const quote = ch;
      const openStart = pos;
      pos++;
      const contentStart = pos;
      let closed = false;
      while (pos < endOffset) {
        if (s[pos] === '\\') {
          const escLb = lineBreakAt(s, pos + 1);
          pos += escLb ? 1 + escLb.length : 2;
          continue;
        }
        if (isLineBreakChar(s[pos])) {
          break;
        }
        if (s[pos] === quote) {
          closed = true;
          break;
        }
        pos++;
      }
      if (!closed) {
        addError(
          state,
          'unterminated text',
          'unterminated string literal',
          openStart,
          openStart + 1,
        );
        return null;
      }
      const contentEnd = pos;
      pos++; // closing quote
      const decoded = decodeEscapes(s, contentStart, contentEnd);
      if (!decoded.ok) {
        addError(state, decoded.code, decoded.message, decoded.offset);
        return null;
      }
      if (
        !pushTok('string', decoded.value, openStart, pos, spaceBefore, {
          quoteStyle: quote === '"' ? 'double' : 'single',
        })
      ) {
        return null;
      }
      continue;
    }

    // Backtick interpolated template literal.
    if (ch === '`') {
      const openStart = pos;
      pos++;
      const openLb = lineBreakAt(s, pos);
      const marginMode = openLb !== null;
      const contentStart = marginMode ? pos + openLb.length : pos;
      let cursor = contentStart;
      type RawChunk =
        | {
            readonly end: number;
            readonly kind: 'text';
            readonly start: number;
          }
        | {
            readonly exprEnd: number;
            readonly exprStart: number;
            readonly kind: 'hole';
            readonly openOffset: number;
          };
      const rawChunks: RawChunk[] = [];
      let textChunkStart = contentStart;
      let closeOffset = -1;
      while (cursor < endOffset) {
        if (s[cursor] === '\\') {
          const escLb = lineBreakAt(s, cursor + 1);
          cursor += escLb ? 1 + escLb.length : 2;
          continue;
        }
        if (s[cursor] === '$' && s[cursor + 1] === '{') {
          if (depth + 1 > state.limits.maxDepth) {
            addError(
              state,
              'limit exceeded',
              `nesting depth exceeds limit (${state.limits.maxDepth})`,
              cursor,
              cursor + 2,
            );
            return null;
          }
          if (cursor > textChunkStart) {
            rawChunks.push({
              kind: 'text',
              start: textChunkStart,
              end: cursor,
            });
          }
          const holeClose = scanHoleEnd(
            state,
            cursor + 1,
            endOffset,
            depth + 1,
          );
          if (holeClose < 0) {
            return null;
          }
          rawChunks.push({
            kind: 'hole',
            openOffset: cursor,
            exprStart: cursor + 2,
            exprEnd: holeClose,
          });
          cursor = holeClose + 1;
          textChunkStart = cursor;
          continue;
        }
        if (s[cursor] === '`') {
          closeOffset = cursor;
          break;
        }
        cursor++;
      }
      if (closeOffset < 0) {
        addError(
          state,
          'unterminated text',
          'unterminated template literal',
          openStart,
          openStart + 1,
        );
        return null;
      }

      let margin: string | undefined;
      let bodyEnd = closeOffset;
      if (marginMode) {
        let lineStart = closeOffset;
        while (lineStart > contentStart && !isLineBreakChar(s[lineStart - 1])) {
          lineStart--;
        }
        margin = s.slice(lineStart, closeOffset);
        for (let m = 0; m < margin.length; m++) {
          if (!isHorizontalSpace(margin[m])) {
            addError(
              state,
              'invalid text indentation',
              'closing backtick in margin-stripped template may only be preceded by spaces or tabs',
              lineStart + m,
            );
            return null;
          }
        }
        bodyEnd = lineStart;
        if (bodyEnd > contentStart) {
          if (
            s[bodyEnd - 1] === '\n' &&
            bodyEnd - 2 >= contentStart &&
            s[bodyEnd - 2] === '\r'
          ) {
            bodyEnd -= 2;
          } else if (isLineBreakChar(s[bodyEnd - 1])) {
            bodyEnd -= 1;
          }
        }
      }

      if (bodyEnd > textChunkStart) {
        rawChunks.push({ kind: 'text', start: textChunkStart, end: bodyEnd });
      }

      const parts: TemplateTokenPart[] = [];
      let chunkAtLineStart = true;
      for (const chunk of rawChunks) {
        if (chunk.kind === 'text') {
          const decoded = decodeEscapes(
            s,
            chunk.start,
            chunk.end,
            margin === undefined
              ? undefined
              : { margin, startsAtLineStart: chunkAtLineStart },
          );
          chunkAtLineStart = false;
          if (!decoded.ok) {
            addError(state, decoded.code, decoded.message, decoded.offset);
            return null;
          }
          parts.push({
            kind: 'text',
            value: decoded.value,
            span: state.index.span(chunk.start, chunk.end),
          });
        } else {
          chunkAtLineStart = false;
          const innerTokens = lexRange(
            state,
            chunk.exprStart,
            chunk.exprEnd,
            depth + 1,
          );
          if (!innerTokens) {
            return null;
          }
          const meaningful = innerTokens.filter(
            tok => tok.kind !== 'nl' && tok.kind !== 'eof',
          );
          if (meaningful.length === 0) {
            addError(
              state,
              'empty interpolation',
              'interpolation hole cannot be empty',
              chunk.openOffset,
              chunk.exprEnd + 1,
            );
            return null;
          }
          parts.push({
            kind: 'expr',
            tokens: innerTokens,
            span: state.index.span(chunk.openOffset, chunk.exprEnd + 1),
          });
        }
      }

      const closeEnd = closeOffset + 1;
      if (
        !pushTok(
          'template',
          s.slice(openStart, closeEnd),
          openStart,
          closeEnd,
          spaceBefore,
          { parts },
        )
      ) {
        return null;
      }
      pos = closeEnd;
      continue;
    }

    // Compound Unit directly after `as` (e.g. `speed as km/hr`, `a as m/s^2`, `f as 1/s`).
    if (
      patDepth === 0 &&
      prevNonNlKind === 'ident' &&
      prevNonNlValue === 'as' &&
      (isIdentStart(ch) || (ch === '1' && s[pos + 1] === '/'))
    ) {
      const rest = s.slice(pos, endOffset);
      const match = UNIT_SHAPE.exec(rest);
      if (match) {
        const candidate = match[0]!;
        if (
          candidate.includes('/') ||
          candidate.includes('*') ||
          candidate.includes('^')
        ) {
          const leadWord = candidate.startsWith('1/')
            ? /^[A-Za-z]+/.exec(candidate.slice(2))?.[0]
            : /^[A-Za-z]+/.exec(candidate)?.[0];
          if (leadWord && isKnownUnitWord(leadWord)) {
            const problem = validateUnitSpelling(candidate);
            const unitEnd = pos + candidate.length;
            if (problem !== null) {
              addError(state, 'bad unit', problem, pos, unitEnd);
              return null;
            }
            if (!pushTok('unit', candidate, pos, unitEnd, spaceBefore)) {
              return null;
            }
            pos = unitEnd;
            continue;
          }
        }
      }
    }

    // Numbers (decimal or lowercase 0x hex), followed optionally by a Unit token.
    if (isDigit(ch)) {
      const numStart = pos;
      if (ch === '0' && s[pos + 1] === 'X') {
        addError(
          state,
          'bad character',
          "hexadecimal literals must use lowercase '0x'",
          numStart,
          numStart + 2,
        );
        return null;
      }
      if (ch === '0' && s[pos + 1] === 'x') {
        pos += 2;
        const hexStart = pos;
        while (pos < endOffset && isHexDigit(s[pos])) {
          pos++;
        }
        if (pos === hexStart) {
          addError(
            state,
            'bad character',
            'expected hexadecimal digits after 0x',
            numStart,
            pos,
          );
          return null;
        }
      } else {
        while (pos < endOffset && isDigit(s[pos])) {
          pos++;
        }
        if (s[pos] === '.' && isDigit(s[pos + 1])) {
          pos++;
          while (pos < endOffset && isDigit(s[pos])) {
            pos++;
          }
        }
      }
      const numRaw = s.slice(numStart, pos);
      if (!pushTok('number', numRaw, numStart, pos, spaceBefore)) {
        return null;
      }

      // Immediately after a numeric literal (with optional horizontal space),
      // check for a Unit token matching Spec chapter 1 (not inside `<...>` text patterns or `<<...>>` binary forms).
      if (patDepth === 0 && binOpenOffsets.length === 0) {
        let unitPeek = pos;
        let unitSpaceBefore = false;
        while (unitPeek < endOffset && isHorizontalSpace(s[unitPeek])) {
          unitSpaceBefore = true;
          unitPeek++;
        }
        if (unitPeek < endOffset) {
          const rest = s.slice(unitPeek, endOffset);
          const match = UNIT_SHAPE.exec(rest);
          if (match) {
            const candidate = match[0]!;
            const leadWord = candidate.startsWith('1/')
              ? /^[A-Za-z]+/.exec(candidate.slice(2))?.[0]
              : /^[A-Za-z]+/.exec(candidate)?.[0];
            if (leadWord && isKnownUnitWord(leadWord)) {
              const problem = validateUnitSpelling(candidate);
              const unitEnd = unitPeek + candidate.length;
              if (problem !== null) {
                addError(state, 'bad unit', problem, unitPeek, unitEnd);
                return null;
              }
              if (
                !pushTok('unit', candidate, unitPeek, unitEnd, unitSpaceBefore)
              ) {
                return null;
              }
              pos = unitEnd;
            }
          }
        }
      }
      continue;
    }

    // Inside a `<...>` Text Pattern literal: handle `${expr}` splice, nested `<`, and closing `>`.
    if (patDepth > 0) {
      if (ch === '$' && s[pos + 1] === '{') {
        const spliceStart = pos;
        const closeBrace = scanHoleEnd(state, pos + 1, endOffset, depth + 1);
        if (closeBrace < 0) {
          return null;
        }
        const innerTokens = lexRange(state, pos + 2, closeBrace, depth + 1);
        if (!innerTokens) {
          return null;
        }
        const meaningful = innerTokens.filter(
          t => t.kind !== 'nl' && t.kind !== 'eof',
        );
        if (meaningful.length === 0) {
          addError(
            state,
            'empty interpolation',
            'text pattern splice cannot be empty',
            spliceStart,
            closeBrace + 1,
          );
          return null;
        }
        if (
          !pushTok(
            'patSplice',
            s.slice(spliceStart, closeBrace + 1),
            spliceStart,
            closeBrace + 1,
            spaceBefore,
            { spliceTokens: innerTokens },
          )
        ) {
          return null;
        }
        pos = closeBrace + 1;
        continue;
      }
      if (ch === '>') {
        const closeStart = pos;
        pos++;
        patDepth--;
        if (!pushTok('patclose', '>', closeStart, pos, spaceBefore)) {
          return null;
        }
        continue;
      }
      if (ch === '<') {
        addError(
          state,
          'unexpected token',
          "nested text patterns '<...>' are not allowed; use '${...}' to splice a pattern",
          pos,
          pos + 1,
        );
        return null;
      }
    }

    // Inside a `<<...>>` Binary Pattern / Build: handle closing `>>`.
    if (binOpenOffsets.length > 0 && patDepth === 0) {
      if (ch === '>' && s[pos + 1] === '>') {
        const closeStart = pos;
        pos += 2;
        binOpenOffsets.pop();
        if (!pushTok('binclose', '>>', closeStart, pos, spaceBefore)) {
          return null;
        }
        continue;
      }
    }

    // Binary Pattern / Build opener `<<` in operand position (allows nested
    // BinaryBuild expressions such as `<<1, <<2, 3>>>>`; nested BinaryPattern
    // forms are rejected by the parser).
    if (patDepth === 0 && expectsOperand && ch === '<' && s[pos + 1] === '<') {
      const openStart = pos;
      if (depth + binOpenOffsets.length + 1 > state.limits.maxDepth) {
        addError(
          state,
          'limit exceeded',
          `nesting depth exceeds limit (${state.limits.maxDepth})`,
          openStart,
          openStart + 2,
        );
        return null;
      }
      pos += 2;
      binOpenOffsets.push(openStart);
      if (!pushTok('binopen', '<<', openStart, pos, spaceBefore)) {
        return null;
      }
      continue;
    }

    // Text Pattern literal opener `<` in operand position (also valid inside
    // BinaryBuild expressions such as `<<(replace <"a"> in "aa" with "b")>>`).
    if (
      patDepth === 0 &&
      expectsOperand &&
      ch === '<' &&
      s[pos + 1] !== '=' &&
      s[pos + 1] !== '<'
    ) {
      const openStart = pos;
      pos++;
      patDepth++;
      patOpenOffset = openStart;
      if (!pushTok('patopen', '<', openStart, pos, spaceBefore)) {
        return null;
      }
      continue;
    }

    // Path Literal `/` in operand position (comments `//` and `/*` are already consumed above).
    if (patDepth === 0 && expectsOperand && ch === '/' && s[pos + 1] !== '=') {
      const pathStart = pos;
      const parsedPath = lexPathLiteral(state, pathStart, endOffset, depth);
      if (!parsedPath) {
        return null;
      }
      if (
        !pushTok(
          'path',
          s.slice(pathStart, parsedPath.endPos),
          pathStart,
          parsedPath.endPos,
          spaceBefore,
          { pathSegments: parsedPath.segments },
        )
      ) {
        return null;
      }
      pos = parsedPath.endPos;
      continue;
    }

    // Identifiers & keywords.
    if (isIdentStart(ch)) {
      const idStart = pos;
      pos++;
      while (pos < endOffset && isIdentPart(s[pos])) {
        pos++;
      }
      const word = s.slice(idStart, pos);
      if (!pushTok('ident', word, idStart, pos, spaceBefore)) {
        return null;
      }
      continue;
    }

    // Multi-character punctuators & operators.
    let matchedOp: string | undefined;
    for (const op of MULTI_OPS) {
      if (s.startsWith(op, pos) && pos + op.length <= endOffset) {
        matchedOp = op;
        break;
      }
    }
    if (matchedOp) {
      const opStart = pos;
      pos += matchedOp.length;
      if (!pushTok('op', matchedOp, opStart, pos, spaceBefore)) {
        return null;
      }
      continue;
    }

    // Single-character punctuators & operators.
    if (SINGLE_OPS.has(ch)) {
      const opStart = pos;
      pos++;
      if (!pushTok('op', ch, opStart, pos, spaceBefore)) {
        return null;
      }
      continue;
    }

    // Anything else is a bad character (including non-ASCII identifiers and non-leading BOM).
    const code = s.charCodeAt(pos);
    const step = code >= 0xd8_00 && code <= 0xdb_ff ? 2 : 1;
    addError(
      state,
      'bad character',
      `unexpected character '${s.slice(pos, pos + step)}'`,
      pos,
      pos + step,
    );
    return null;
  }

  if (patDepth > 0) {
    addError(
      state,
      'unexpected token',
      "unterminated text pattern '<...>'",
      patOpenOffset >= 0 ? patOpenOffset : endOffset,
      patOpenOffset >= 0 ? patOpenOffset + 1 : endOffset,
    );
    return null;
  }

  if (binOpenOffsets.length > 0) {
    const openOffset = binOpenOffsets.at(-1) ?? endOffset;
    addError(
      state,
      'unexpected token',
      "unterminated binary pattern '<<...>>'",
      openOffset,
      openOffset + 2,
    );
    return null;
  }

  tokens.push({
    kind: 'eof',
    value: '',
    raw: '',
    span: state.index.span(endOffset, endOffset),
    spaceBefore: true,
    spaceAfter: true,
    ...(pendingComments.length > 0 ? { leadingComments: pendingComments } : {}),
  });
  return tokens;
};

/** Tokenises Compact source with original 1-based line and Unicode scalar column spans. */
export const tokenize = (
  source: string,
  options?: {
    readonly filename?: string;
    readonly limits?: Partial<TranspileLimits>;
  },
): LexResult => {
  const limits = resolveLimits(options?.limits);
  const filename = options?.filename;

  const byteLen = utf8ByteLength(source);
  if (byteLen > limits.maxSourceBytes) {
    return {
      ok: false,
      diagnostics: [
        makeDiagnostic(
          'limit exceeded',
          `source size (${byteLen} bytes) exceeds limit (${limits.maxSourceBytes} bytes)`,
          START_SPAN,
          filename,
        ),
      ],
    };
  }

  const lone = findLoneSurrogate(source);
  if (lone >= 0) {
    const index = new SourceIndex(source.slice(0, lone));
    const pos = index.positionAt(lone);
    return {
      ok: false,
      diagnostics: [
        makeDiagnostic(
          'invalid source',
          'source contains an unpaired UTF-16 surrogate',
          { start: pos, end: pos },
          filename,
        ),
      ],
    };
  }

  const index = new SourceIndex(source);
  const state: LexState = {
    src: source,
    index,
    filename,
    limits,
    diagnostics: [],
    tokenCount: 0,
  };

  const tokens = lexRange(state, 0, source.length, 0);
  if (!tokens || state.diagnostics.length > 0) {
    return { ok: false, diagnostics: state.diagnostics };
  }
  return { ok: true, tokens, diagnostics: [] };
};
