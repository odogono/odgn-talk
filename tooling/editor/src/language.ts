import {
  grammar,
  parseSourceRecovering,
  parseEntry,
  type SyntaxElement,
} from '@northtalk/ts/lean';
import { StreamLanguage, type StreamParser } from '@codemirror/language';

const KEYWORDS = new Set([
  ...(grammar as { reserved: string[] }).reserved,
  'use',
  'as',
  'constant',
  'script',
  'variable',
  'say',
  'with',
  'each',
  'all',
  'any',
  'ignoring',
  'case',
  'contains',
  'otherwise',
  'optional',
  'at',
]);

const RESERVED = new Set((grammar as { reserved: string[] }).reserved);
// Reserved Words that are operands themselves.
const OPERAND_WORDS = new Set(['it', 'me', 'true', 'false', 'nothing']);

// A Path Literal (ADR 0184) is lexed only where an operand starts (chapter
// 1, Modes), so `/` after a Name, a Number, text, a closer or an operand
// word divides. A contextual keyword such as `at` is a Name where an operand
// is expected, so `put at /2` divides a parameter named `at`.
const operandPosition = (before: string): boolean => {
  const text = before.trimEnd();
  const word = /[\p{L}\p{N}_]+$/u.exec(text)?.[0];
  if (word) {
    if (/^\d/.test(word) || OPERAND_WORDS.has(word) || !KEYWORDS.has(word)) {
      return false;
    }
    const rest = text.slice(0, -word.length);
    // A statement's first word is a keyword, not a Name.
    return RESERVED.has(word) || !rest.trim() || !operandPosition(rest);
  }
  return !/[")\]`}]$/.test(text);
};
const PATH_SEGMENT = /^\/(?:-?\d+|[\p{L}_][\p{L}\p{N}_]*|"[^"\n]*"?)/u;

type Region =
  | { kind: 'raw'; width: number }
  | { kind: 'template' }
  | { kind: 'path' }
  | { depth: number; kind: 'hole' };
type State = { labels: Set<number>; pending: string; regions: Region[] };

// Classify open label words through the Core's lossless parser, rather than
// maintaining a keyword list that would also colour argument variables.
const labelOffsets = (line: string, lineStart: number): Set<number> => {
  const prefix = /^\s*(?:on|function)\b/.test(line) ? '' : 'on highlight\n';
  const tree = parseSourceRecovering(`${prefix}${line}\nend\n`).tree;
  const labels = new Set<number>();
  const work: SyntaxElement[] = [tree];
  while (work.length) {
    const e = work.pop()!;
    if (e.kind === 'node') {
      if (e.rule === 'Label') {
        const token = e.children[0];
        if (token?.kind === 'token') {
          labels.add(token.pos - prefix.length - lineStart);
        }
      } else {
        work.push(...e.children);
      }
    }
  }
  return labels;
};

export const northtalkParser: StreamParser<State> = {
  name: 'northtalk',
  // Lets the default keymap's Mod-/ toggle `--` line comments.
  languageData: { commentTokens: { line: '--' } },
  startState: () => ({ labels: new Set(), pending: '', regions: [] }),
  copyState: state => ({
    labels: new Set(state.labels),
    pending: state.pending,
    regions: state.regions.map(region => ({ ...region })),
  }),
  blankLine(state) {
    if (state.pending) {
      state.pending += '\n';
    }
  },
  token(stream, state) {
    if (stream.sol()) {
      const source = state.pending + stream.string;
      state.labels = labelOffsets(source, state.pending.length);
      const parsed = parseEntry(`${source}\n`, () => true);
      // Carry unfinished argument expressions and patterns, not whole blocks.
      // An Argument Label at a physical line ending is an error, not continuation.
      const blockEnd = /^expected `(?:end|else|offer|catch|finally)`/.test(
        parsed.error?.message ?? '',
      );
      state.pending =
        parsed.error && parsed.incomplete && !blockEnd ? `${source}\n` : '';
    }
    let region = state.regions.at(-1);
    if (region?.kind === 'raw') {
      const quotes = stream.match(/^"{3,}/, false);
      if (
        quotes &&
        typeof quotes !== 'boolean' &&
        quotes[0].length >= region.width
      ) {
        stream.match(quotes[0]);
        if (quotes[0].length > region.width) {
          return 'invalid';
        }
        state.regions.pop();
        return 'operator';
      }
      while (!stream.eol() && !stream.match('"'.repeat(region.width), false)) {
        stream.next();
      }
      return 'string';
    }
    if (region?.kind === 'template') {
      if (stream.match('`')) {
        state.regions.pop();
        return 'operator';
      }
      if (stream.match('${')) {
        state.regions.push({ kind: 'hole', depth: 0 });
        return 'operator';
      }
      while (!stream.eol()) {
        if (stream.match('`', false) || stream.match('${', false)) {
          break;
        }
        if (stream.next() === '\\') {
          stream.next();
        }
      }
      return 'string';
    }
    if (region?.kind === 'path') {
      if (stream.match(/^\/?\${(?:\.{3})?/)) {
        state.regions.push({ kind: 'hole', depth: 0 });
        return 'operator';
      }
      if (stream.match(PATH_SEGMENT)) {
        // A line break ends a Path outside a hole.
        if (stream.eol()) {
          state.regions.pop();
        }
        return 'string.special';
      }
      // The Path ends here; dispatch on the region that encloses it.
      state.regions.pop();
      region = state.regions.at(-1);
    }
    if (
      stream.peek() === '/' &&
      operandPosition(stream.string.slice(0, stream.pos))
    ) {
      if (stream.match(/^\/(?=\${)/) || stream.match(PATH_SEGMENT)) {
        if (!stream.eol()) {
          state.regions.push({ kind: 'path' });
        }
      } else {
        stream.next();
      }
      return 'string.special';
    }
    if (stream.eatSpace()) {
      return null;
    }
    if (stream.match('--')) {
      stream.skipToEnd();
      return 'comment';
    }
    const raw = stream.match(/^"{3,}/);
    if (raw && typeof raw !== 'boolean') {
      state.regions.push({ kind: 'raw', width: raw[0].length });
      return 'operator';
    }
    if (stream.match('`')) {
      state.regions.push({ kind: 'template' });
      return 'operator';
    }
    if (stream.match('"')) {
      while (!stream.eol() && stream.next() !== '"') {
        // Ordinary quoted text ends on this line.
      }
      return 'string';
    }
    if (stream.match('${')) {
      state.regions.push({ kind: 'hole', depth: 0 });
      return 'operator';
    }
    if (region?.kind === 'hole') {
      if (stream.match('{')) {
        region.depth++;
        return 'operator';
      }
      if (stream.match('}')) {
        if (region.depth-- === 0) {
          state.regions.pop();
        }
        return 'operator';
      }
    }
    if (stream.match(/^\d[\d_]*(\.\d+)?/u)) {
      return 'number';
    }
    const word = stream.match(/^[\p{L}_][\p{L}\p{N}_]*/u);
    if (word && typeof word !== 'boolean') {
      if (state.labels.has(stream.start)) {
        return 'labelName';
      }
      const name = word[0];
      const before = stream.string.slice(0, stream.start);
      const after = stream.string.slice(stream.pos);
      const recoveryWord =
        (name === 'choose' && /^\s+offer\b/.test(after)) ||
        (name === 'before' &&
          /^\s*catch\b/.test(before) &&
          /^\s+unwind\b/.test(after)) ||
        (name === 'unwind' && /^\s*catch\b.*\bbefore\s+$/.test(before));
      // A word before `:` after `{` or `,` is a key, Reserved Words such as
      // `offer` included (ADR 0189).
      const key = /[,{]\s*$/.test(before) && /^\s*:(?!:)/.test(after);
      return !key && (recoveryWord || KEYWORDS.has(name.toLowerCase()))
        ? 'keyword'
        : 'variableName';
    }
    stream.next();
    return 'operator';
  },
};
/** NorthTalk's language: its tokens, and `--` line comments for Mod-/. */
export const northtalkLanguage = StreamLanguage.define(northtalkParser);
export {
  northtalkCompactLanguage,
  northtalkCompactParser,
} from './compact-language';
