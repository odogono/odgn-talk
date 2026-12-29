// CodeMirror 6 StreamLanguage for NorthTalk Compact (`.nt`).
import { StreamLanguage, type StreamParser } from '@codemirror/language';

const COMPACT_KEYWORDS = new Set([
  'on',
  'fn',
  'state',
  'const',
  'return',
  'throw',
  'say',
  'if',
  'else',
  'for',
  'in',
  'while',
  'until',
  'repeat',
  'loop',
  'break',
  'continue',
  'match',
  'let',
  'try',
  'catch',
  'finally',
  'offer',
  'recover',
  'choose',
  'use',
  'from',
  'as',
  'shape',
  'private',
  'send',
  'ask',
  'tell',
  'wait',
  'all',
  'each',
  'after',
  'timeout',
  'call',
  'set',
  'append',
  'prepend',
  'delete',
  'pass',
  'veto',
  'any',
  'message',
  'where',
  'queued',
  'dropping',
  'replacing',
  'deciding',
  'during',
  'div',
  'is',
  'can',
  'be',
  'begins',
  'ends',
  'comes',
  'before',
  'not',
  'and',
  'or',
  'matches',
  'by',
  'counting',
  'collecting',
  'into',
  'delimited',
  'at',
  'replace',
  'first',
  'with',
  'every',
  'of',
  'ignoring',
  'case',
  'contains',
  'optional',
  'little',
  'big',
  'to',
  'true',
  'false',
  'nothing',
  'me',
  'it',
]);

type CompactRegion =
  | { kind: 'blockComment' }
  | { kind: 'raw'; width: number }
  | { kind: 'template' }
  | { depth: number; kind: 'hole' };

type CompactState = { regions: CompactRegion[] };

export const northtalkCompactParser: StreamParser<CompactState> = {
  name: 'northtalk-compact',
  // Lets Mod-/ toggle `//` line comments and block comments use `/* ... */`.
  languageData: {
    commentTokens: { line: '//', block: { open: '/*', close: '*/' } },
  },
  startState: () => ({ regions: [] }),
  copyState: state => ({
    regions: state.regions.map(region => ({ ...region })),
  }),
  token(stream, state) {
    const region = state.regions.at(-1);

    if (region?.kind === 'blockComment') {
      while (!stream.eol()) {
        if (stream.match('*/')) {
          state.regions.pop();
          return 'comment';
        }
        stream.next();
      }
      return 'comment';
    }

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

    if (stream.eatSpace()) {
      return null;
    }

    // `///` doc comments and `//` line comments.
    if (stream.match('//')) {
      stream.skipToEnd();
      return 'comment';
    }

    // `/* ... */` block comments (may span lines).
    if (stream.match('/*')) {
      state.regions.push({ kind: 'blockComment' });
      while (!stream.eol()) {
        if (stream.match('*/')) {
          state.regions.pop();
          return 'comment';
        }
        stream.next();
      }
      return 'comment';
    }

    // Raw fenced strings `"""..."""`.
    const raw = stream.match(/^"{3,}/);
    if (raw && typeof raw !== 'boolean') {
      state.regions.push({ kind: 'raw', width: raw[0].length });
      return 'operator';
    }

    // Backtick interpolated templates.
    if (stream.match('`')) {
      state.regions.push({ kind: 'template' });
      return 'operator';
    }

    // Double-quoted and single-quoted strings with escapes.
    if (stream.peek() === '"' || stream.peek() === "'") {
      const quote = stream.next();
      while (!stream.eol()) {
        const ch = stream.next();
        if (ch === '\\') {
          stream.next();
        } else if (ch === quote) {
          break;
        }
      }
      return 'string';
    }

    // Braces inside template interpolation holes.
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

    // Hex or decimal numbers.
    if (stream.match(/^0x[\dA-Fa-f]+/) || stream.match(/^\d+(?:\.\d+)?/)) {
      return 'number';
    }

    // Identifiers and keywords.
    const word = stream.match(/^[A-Z_a-z]\w*/);
    if (word && typeof word !== 'boolean') {
      const name = word[0];
      const before = stream.string.slice(0, stream.start);
      const after = stream.string.slice(stream.pos);
      // A word before `:` after `{` or `,` is a map key, even if a keyword.
      const isMapKey = /[,{]\s*$/.test(before) && /^\s*:(?!:)/.test(after);
      // Property access after `.` or `?.` is a member name, not a keyword.
      const isProperty = /\??\.\s*$/.test(before);
      return !isMapKey && !isProperty && COMPACT_KEYWORDS.has(name)
        ? 'keyword'
        : 'variableName';
    }

    // Multi-char operators.
    if (
      stream.match(
        /^(?:\.\.\.|\.\.|\?\?|\?\.|=>|\*\*|==|!=|<=|>=|<<|>>|&&|\|\||\+=|-=|\*=|\/=)/,
      )
    ) {
      return 'operator';
    }

    stream.next();
    return 'operator';
  },
};

/** NorthTalk Compact (`.nt`) language: tokens and `//` / `/* *\/` comments. */
export const northtalkCompactLanguage = StreamLanguage.define(
  northtalkCompactParser,
);
