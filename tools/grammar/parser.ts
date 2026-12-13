// A predictive parser for the grammar of Spec chapter 2. Not normative (ADR
// 0028): it exists to check that the grammar in spec/data/grammar.ebnf stays
// predictive, with two tokens of lookahead and no backtracking, the way the
// #38 prototype did. It reads its word lists from spec/data/grammar.toml.
//
//   * No backtracking. There is no mark/reset, so a consumed token stays consumed.
//   * Two tokens of lookahead at most: `peek(0)` and `peek(1)`, and `peek(2)`
//     throws. Every decision that reads `peek(1)` goes through `la2(name)`,
//     and each name must be a `[[decision]]` in grammar.toml.
//   * The parser drives the lexer: every peek names the mode. A buffered token
//     that lexes differently in the mode asked for is recorded as a relex.
//   * The first syntax error stops the parse. Only it is normative.

import grammar from '../../spec/data/grammar.toml';
import { isUnitWord, Lexer, RESERVED, type Mode, type Token } from './lexer';

export type Node = {
  [key: string]: any;
  col?: number;
  k: string;
  line?: number;
};

export class SyntaxError extends Error {
  constructor(
    public tok: Token,
    public code: string,
    msg: string,
  ) {
    super(msg);
  }
}

const words = (list: string[]) => new Set(list.filter(w => !w.includes(' ')));
const SINGULAR = words(grammar.chunk.map((c: any) => c.singular));
const PLURAL = words(grammar.chunk.map((c: any) => c.plural));
const ORDINALS = new Set<string>(grammar.ordinals);
const PROPERTIES = new Set<string>(grammar.properties);
const FOLLOW = new Set<string>(grammar.follow);
const DECISIONS = new Set<string>(grammar.decision.map((d: any) => d.name));
const PAT_KEYWORDS = new Set<string>(grammar.text_patterns.keywords);
const PAT_CLASSES = new Map<string, Set<string>>();
for (const c of grammar.text_patterns.classes as string[]) {
  const [a, b] = c.split(' ');
  PAT_CLASSES.set(a!, (PAT_CLASSES.get(a!) ?? new Set()).add(b!));
}
const ANCHORS = new Map<string, Set<string>>();
for (const c of grammar.text_patterns.anchors as string[]) {
  const [a, b] = c.split(' ');
  ANCHORS.set(a!, (ANCHORS.get(a!) ?? new Set()).add(b!));
}
const INT_TYPES = new Set<string>(grammar.binary_patterns.integer_types);
const SIZE_UNITS = new Set<string>(grammar.binary_patterns.size_units);
const BYTE_ORDERS = new Set<string>(grammar.binary_patterns.byte_orders);
const HEAD_SUFFIXES = new Set(['queued', 'dropping', 'replacing', 'deciding']);
const COMPARISONS = new Set(['=', '<>', '<', '>', '<=', '>=']);
// The English comparison words (ADR 0075), as the operators they spell.
const ORDERING_WORDS: Record<string, string> = {
  'greater than': '>',
  'less than': '<',
  'at least': '>=',
  'at most': '<=',
};
const NEGATED_WORDS: Record<string, string> = {
  contain: 'contains',
  begin: 'begins with',
  end: 'ends with',
  match: 'matches',
};
// The Argument Label words (ADR 0055): any Name but the excluded ones, and the
// listed Reserved Words.
const LABEL_RESERVED = new Set<string>(grammar.labels.reserved);
const LABEL_EXCLUDED = new Set<string>(grammar.labels.excluded);
// Statement blocks' ending keywords, which never follow a Lambda's `end`.
const BLOCK_KEYWORDS = [
  'if',
  'repeat',
  'match',
  'try',
  'wait',
  'tell',
  'timeout',
];
const endSuffixExpected = (name: string, at: Token) =>
  `end of line or \`${name}\` after \`end\` (closing line ${at.line})`;
// The operand-starting Reserved Words.
const OPERAND_WORDS = new Set([
  'the',
  'not',
  'true',
  'false',
  'nothing',
  'it',
  'me',
  'given',
  'if',
  'replace',
]);
// Words that end a line in operator position and so continue it.
const CONTINUING_WORDS = new Set([
  'otherwise',
  'and',
  'or',
  'is',
  'mod',
  'div',
  'contains',
  'matches',
  'with',
  'be',
  // The last words of `does not contain`, `does not match`, `is greater
  // than`, `is less than`, `is at least` and `is at most` (ADR 0075).
  'contain',
  'match',
  'than',
  'least',
  'most',
]);

export type Stats = {
  relexes: {
    col: number;
    line: number;
    now: string;
    site: string;
    was: string;
  }[];
  sites: Map<string, number>;
};

export const newStats = (): Stats => ({ sites: new Map(), relexes: [] });

type Buffered = {
  start: number;
  tok: Token;
};

export class Parser {
  lx: Lexer;
  buf: Buffered[] = [];
  offset = 0; // the source offset after the last consumed token
  prev: Token | null = null;
  brackets: string[] = []; // the open brackets, innermost last
  build = 0; // inside a `<< … >>` build value, where `as uint16` is a field type
  size = 0; // inside a parenthesised Binary Pattern size, where `^n` is allowed
  callArgs = 0; // directly in a labelled call's arguments, where `at` may be a label
  whoseKeyAt = -1; // the offset of a Whose Clause condition's first token
  // A newline is skipped only while more brackets are open than the top of
  // this stack. A Lambda head and a block Lambda body push their own depth.
  nlBase: number[] = [0];
  site = '';

  constructor(
    src: string,
    public stats: Stats = newStats(),
  ) {
    this.lx = new Lexer(src);
  }

  // ---------------------------------------------------------------- tokens

  private opens(t: Token): string | null {
    if (t.t === 'patopen') {
      return '<';
    }
    if (t.t === 'binopen') {
      return '<<';
    }
    if (t.t === 'op' && (t.v === '(' || t.v === '[' || t.v === '{')) {
      return t.v;
    }
    return null;
  }

  private closes(t: Token, top: string | undefined): boolean {
    if (t.t === 'patclose') {
      return top === '<';
    }
    if (t.t !== 'op') {
      return false;
    }
    return (
      (t.v === ')' && top === '(') ||
      (t.v === ']' && top === '[') ||
      (t.v === '}' && top === '{') ||
      (t.v === '>>' && top === '<<')
    );
  }

  // A line goes on after a comma, or after a binary operator (chapter 1).
  private continues(t: Token | null): boolean {
    if (!t || t.mode !== 'operator') {
      return t?.t === 'op' && t.v === ',';
    }
    if (t.t === 'op') {
      return !["'s", ')', ']', '}', '>>', ':'].includes(t.v);
    }
    return t.t === 'word' && CONTINUING_WORDS.has(t.v);
  }

  private lexAt(
    start: number,
    mode: Mode,
    before: Token | null,
    depth: number,
  ): Buffered {
    for (;;) {
      const tok = this.lx.lex(start, mode);
      if (
        tok.t === 'nl' &&
        (depth > this.nlBase.at(-1)! || this.continues(before))
      ) {
        start = tok.end;
        continue;
      }
      return { tok, start };
    }
  }

  peek(k: 0 | 1 | 2, mode: Mode = 'operand'): Token {
    if (k > 1) {
      throw new Error(`a third token of lookahead at ${this.site}`);
    }
    while (this.buf.length <= k) {
      this.fill(this.buf.length, mode);
    }
    const b = this.buf[k]!;
    if (b.tok.mode !== mode && b.tok.t !== 'nl' && b.tok.t !== 'eof') {
      const again = this.lexAt(
        b.start,
        mode,
        k === 0 ? this.prev : this.buf[0]!.tok,
        this.depthAt(k),
      );
      const same =
        again.tok.t === b.tok.t &&
        again.tok.v === b.tok.v &&
        again.tok.end === b.tok.end;
      if (!same) {
        this.stats.relexes.push({
          site: this.site,
          line: b.tok.line,
          col: b.tok.col,
          was: `${b.tok.t}:${b.tok.v}`,
          now: `${again.tok.t}:${again.tok.v}`,
        });
        this.buf.length = k;
        this.buf.push(again);
      } else {
        b.tok.mode = mode;
      }
    }
    return this.buf[k]!.tok;
  }

  private depthAt(i: number): number {
    let d = this.brackets.length;
    if (i === 1) {
      const t0 = this.buf[0]!.tok;
      if (this.opens(t0)) {
        d++;
      } else if (this.closes(t0, this.brackets.at(-1))) {
        d--;
      }
    }
    return d;
  }

  private fill(i: number, mode: Mode) {
    const start = i === 0 ? this.offset : this.buf[0]!.tok.end;
    const before = i === 0 ? this.prev : this.buf[0]!.tok;
    this.buf.push(this.lexAt(start, mode, before, this.depthAt(i)));
  }

  next(mode: Mode = 'operand'): Token {
    const t = this.peek(0, mode);
    if (t.t === 'error') {
      throw new SyntaxError(t, t.code!, t.v);
    }
    this.buf.shift();
    this.offset = t.end;
    this.prev = { ...t, mode }; // a label spelt like an operator doesn't continue
    const o = this.opens(t);
    if (o) {
      this.brackets.push(o);
    } else if (this.closes(t, this.brackets.at(-1))) {
      this.brackets.pop();
    }
    return t;
  }

  // A decision that reads the second token, counted under its name.
  la2(site: string, mode: Mode = 'operand'): Token {
    if (!DECISIONS.has(site)) {
      throw new Error(`decision \`${site}\` isn't in grammar.toml`);
    }
    this.site = site;
    this.stats.sites.set(site, (this.stats.sites.get(site) ?? 0) + 1);
    return this.peek(1, mode);
  }

  fail(t: Token, expected: string): never {
    if (t.t === 'error') {
      throw new SyntaxError(t, t.code!, t.v);
    }
    if (this.unitWithoutNumber(t)) {
      throw new SyntaxError(
        t,
        'unit without number',
        `a Unit follows only a number: write \`x as ${t.v}\`, \`x * 1 ${t.v}\`, or the Unit in the Constant`,
      );
    }
    const got =
      t.t === 'nl'
        ? 'end of line'
        : t.t === 'eof'
          ? 'end of source'
          : `\`${t.v}\``;
    throw new SyntaxError(
      t,
      'unexpected token',
      `expected ${expected}, found ${got}`,
    );
  }

  // A Unit word straight after a Name or a closing bracket on its line, as
  // in `wait tick s`: a Unit follows only a number literal (#1694).
  unitWithoutNumber(t: Token): boolean {
    const p = this.prev;
    return (
      t.t === 'word' &&
      isUnitWord(t.v) &&
      p !== null &&
      p.line === t.line &&
      (this.isName(p) || (p.t === 'op' && (p.v === ')' || p.v === ']')))
    );
  }

  // Stamps a node with the position of the token its construct starts at,
  // or its operator's, for the source map (chapter 8).
  at<N extends Node>(t: Token, n: N): N {
    if (n.line === undefined) {
      n.line = t.line;
      n.col = t.col;
    }
    return n;
  }

  isWord(t: Token, ...ws: string[]) {
    return t.t === 'word' && (ws.length === 0 || ws.includes(t.v));
  }
  isName(t: Token) {
    return t.t === 'word' && !RESERVED.has(t.v) && t.v !== '_';
  }
  // A word that may be an Argument Label. It is decided on one token, in
  // operator position, after a complete parameter or argument.
  isLabel(t: Token) {
    return (
      t.t === 'word' &&
      (this.isName(t) || LABEL_RESERVED.has(t.v)) &&
      !LABEL_EXCLUDED.has(t.v)
    );
  }
  // `label arg label arg …` after a leading argument, for a Command Call, a
  // Handler head or an event.
  labelled(item: () => Node, labels: string[], items: Node[]) {
    while (this.isLabel(this.peek(0, 'operator'))) {
      labels.push(this.next('operand').v);
      items.push(item());
    }
  }
  isOp(t: Token, ...vs: string[]) {
    return t.t === 'op' && vs.includes(t.v);
  }
  atWord(...ws: string[]) {
    return this.isWord(this.peek(0), ...ws);
  }
  atOperatorWord(...ws: string[]) {
    return this.isWord(this.peek(0, 'operator'), ...ws);
  }
  atEnd(mode: Mode = 'operator') {
    const t = this.peek(0, mode);
    return t.t === 'nl' || t.t === 'eof';
  }
  expectWord(w: string, mode: Mode = 'operand'): Token {
    const t = this.peek(0, mode);
    if (!this.isWord(t, w)) {
      this.fail(t, `\`${w}\``);
    }
    return this.next(mode);
  }
  expectOp(v: string, mode: Mode = 'operator'): Token {
    const t = this.peek(0, mode);
    if (!this.isOp(t, v)) {
      this.fail(t, `\`${v}\``);
    }
    return this.next(mode);
  }
  // A Reserved Word where the grammar wants a Name (#2089): `role` is what
  // the Name would have been, as in "can't name a variable".
  reservedName(t: Token, role: string) {
    if (t.t === 'word' && RESERVED.has(t.v)) {
      throw new SyntaxError(
        t,
        'reserved word',
        `\`${t.v}\` is a Reserved Word, so it can't name ${role}`,
      );
    }
  }
  name(what = 'a name', mode: Mode = 'operand', role = 'a variable'): string {
    const t = this.peek(0, mode);
    if (!this.isName(t)) {
      this.reservedName(t, role);
      this.fail(t, what);
    }
    return this.next(mode).v;
  }
  // A Handler, message or event name: any name but `all` (a Join).
  messageName(what: string, role = 'a message'): string {
    const t = this.peek(0);
    if (this.isWord(t, 'all')) {
      this.fail(t, `${what} (\`all\` can't name a message)`);
    }
    return this.name(what, 'operand', role);
  }
  // The Selector `move:to:` for `move` with the label `to`. A message with no
  // labels keeps its plain name.
  selector(name: string, labels: string[]): string {
    return labels.length ? `${[name, ...labels].join(':')}:` : name;
  }
  endOfStatement() {
    const t = this.peek(0, 'operator');
    if (t.t === 'eof') {
      return;
    }
    if (t.t !== 'nl') {
      this.fail(t, 'end of line');
    }
    this.next('operator');
  }
  skipNL() {
    while (this.peek(0).t === 'nl') {
      this.next();
    }
  }
  // A bare `end`, or `end` and the Name or keyword of the block opened at
  // `at`.
  endSuffix(name: string, at: Token) {
    const t = this.peek(0);
    if (t.t === 'nl' || t.t === 'eof') {
      return;
    }
    if (!this.isWord(t, name)) {
      this.fail(t, endSuffixExpected(name, at));
    }
    this.next();
  }

  // Can this token, in operand position, start an expression?
  startsExpr(t: Token): boolean {
    if (
      ['num', 'str', 'template', 'patopen', 'binopen', 'path'].includes(t.t)
    ) {
      return true;
    }
    if (t.t === 'op') {
      return ['(', '[', '{', '-'].includes(t.v);
    }
    return t.t === 'word' && (this.isName(t) || OPERAND_WORDS.has(t.v));
  }

  // ---------------------------------------------------------------- top level

  source(): Node[] {
    const out: Node[] = [];
    this.skipNL();
    while (this.peek(0).t !== 'eof') {
      out.push(this.declaration());
      this.skipNL();
    }
    return out;
  }

  declaration(): Node {
    const t = this.peek(0);
    if (this.isWord(t, 'private')) {
      this.next();
      const u = this.peek(0);
      if (!this.isWord(u, 'on', 'function', 'constant', 'shape')) {
        this.fail(u, '`on`, `function`, `constant` or `shape` after `private`');
      }
      return { ...this.declaration(), private: true };
    }
    if (this.isWord(t, 'on')) {
      return this.handler();
    }
    if (this.isWord(t, 'function')) {
      return this.func();
    }
    if (this.isWord(t, 'use')) {
      return this.use();
    }
    if (this.isWord(t, 'constant')) {
      this.next();
      const name = this.name('a Constant name');
      this.expectOp('=');
      const value = this.expr();
      this.endOfStatement();
      return { k: 'Constant', name, value };
    }
    if (this.isWord(t, 'shape')) {
      this.next();
      const name = this.name('a Shape name');
      this.expectWord('is', 'operator');
      const shape = this.shapeExpr();
      this.endOfStatement();
      return { k: 'ShapeDecl', name, shape };
    }
    if (
      this.isWord(t, 'script') &&
      this.isWord(this.la2('script-variable'), 'variable')
    ) {
      this.next();
      this.next();
      const name = this.name('a Script Variable name');
      let init: Node | null = null;
      if (this.isOp(this.peek(0, 'operator'), '=')) {
        this.next('operator');
        init = this.expr();
      }
      this.endOfStatement();
      return { k: 'ScriptVariable', name, init };
    }
    this.fail(
      t,
      '`on`, `function`, `script variable`, `constant`, `shape`, `use` or `private`',
    );
  }

  // A Shape Expression (ADR 0168): Shape Terms joined by `or`, loosest.
  shapeExpr(): Node {
    const first = this.shapeTerm();
    if (!this.atOperatorWord('or')) {
      return first;
    }
    const alternatives = [first];
    while (this.atOperatorWord('or')) {
      this.next('operator');
      alternatives.push(this.shapeTerm());
    }
    return { k: 'ShapeOneOf', alternatives };
  }

  shapeTerm(): Node {
    const t = this.peek(0, 'type');
    if (t.t === 'unit' || t.t === 'error') {
      return { k: 'ShapeUnit', unit: this.next('type').v };
    }
    if (this.isOp(t, '(')) {
      this.next();
      const e = this.nested(() => this.shapeExpr());
      this.expectOp(')');
      return e;
    }
    if (this.isOp(t, '{')) {
      return this.shapeMap();
    }
    const lit = this.scalarLiteral('type', 'ShapeLiteral');
    if (lit) {
      return lit;
    }
    if (this.isWord(t, 'optional')) {
      this.next();
      return { k: 'ShapeOptional', shape: this.shapeTerm() };
    }
    if (this.isWord(t, 'list', 'object', 'a', 'an')) {
      const n = this.la2('shape-of', 'operator');
      if (this.isWord(t, 'list', 'object') && this.isWord(n, 'of')) {
        this.next();
        this.next('operator');
        return t.v === 'list'
          ? { k: 'ShapeList', shape: this.shapeTerm() }
          : { k: 'ShapeObject', kind: this.name('an Object Kind') };
      }
      if (this.isWord(t, 'a', 'an') && this.isWord(n, 'quantity')) {
        this.next();
        this.next('operator');
        this.expectWord('of', 'operator');
        return { k: 'ShapeUnitKind', kind: this.name('a Unit Kind') };
      }
    }
    return { k: 'ShapeName', name: this.kind() };
  }

  // `{key: Shape, …}`, with `...` last for an open map.
  shapeMap(): Node {
    this.next();
    const fields: Node[] = [];
    let open = false;
    if (!this.isOp(this.peek(0), '}')) {
      do {
        if (fields.length) {
          this.next('operator');
        }
        if (this.isOp(this.peek(0), '...')) {
          this.next();
          open = true;
          break;
        }
        const key = this.mapKey();
        // Read in Unit mode, so a Compound Unit after the key lexes once.
        const optional = this.isWord(this.peek(0, 'type'), 'optional');
        if (optional) {
          this.next('type');
        }
        fields.push({
          k: 'ShapeField',
          key,
          optional,
          shape: this.nested(() => this.shapeExpr()),
        });
      } while (this.isOp(this.peek(0, 'operator'), ','));
    }
    this.expectOp('}');
    return { k: 'ShapeMap', fields, open };
  }

  useItem(): { alias: string | null; name: string } {
    const name = this.name('an imported name');
    let alias: string | null = null;
    if (this.atOperatorWord('as')) {
      this.next('operator');
      alias = this.name('a name after `as`');
    }
    return { name, alias };
  }

  use(): Node {
    this.next();
    const items = [this.useItem()];
    while (this.isOp(this.peek(0, 'operator'), ',')) {
      this.next('operator');
      items.push(this.useItem());
    }
    this.expectWord('from', 'operator');
    const library = this.name('a Library name');
    this.endOfStatement();
    return { k: 'Use', items, library };
  }

  // `any message` after `on`, `pass` or a Handler's `end` names the Fallback
  // Handler; otherwise `any` is a Name (ADR 0064).
  atAnyMessage(): boolean {
    return (
      this.atWord('any') && this.isWord(this.la2('any-message'), 'message')
    );
  }

  handler(): Node {
    const on = this.next();
    // `on any message m`: the Fallback Handler, with exactly one pattern.
    const fallback = this.atAnyMessage();
    if (fallback) {
      this.next();
      this.next();
    }
    const name = fallback
      ? ''
      : this.messageName('a Handler name', 'a Handler');
    const params: Node[] = [];
    let guard: Node | null = null;
    const suffixes: string[] = [];
    let during: string | null = null;
    const t = this.peek(0);
    const labels: string[] = [];
    if (fallback) {
      params.push(this.headParam());
    } else if (!(
      t.t === 'nl' ||
      t.t === 'eof' ||
      this.isWord(t, 'where') ||
      this.isOp(t, ',')
    )) {
      params.push(this.headParam());
      this.labelled(() => this.headParam(), labels, params);
    }
    // Parameters, then a Guard, then suffixes. After a comma, a suffix word
    // is always a suffix, so it can't be a parameter name there.
    let inParams = params.length > 0 && !fallback;
    let canGuard = true;
    for (;;) {
      const c = this.peek(0, 'operator');
      if (inParams && this.isLabel(c)) {
        this.fail(c, 'an Argument Label after one leading parameter only');
      }
      if (canGuard && this.isWord(c, 'where')) {
        this.next('operator');
        guard = this.expr();
        inParams = canGuard = false;
        continue;
      }
      if (!this.isOp(c, ',')) {
        break;
      }
      this.next('operator');
      const w = this.peek(0);
      if (this.isWord(w) && HEAD_SUFFIXES.has(w.v)) {
        suffixes.push(this.next().v);
        inParams = canGuard = false;
      } else if (this.isWord(w, 'during') && this.isName(this.la2('during'))) {
        this.next();
        during = this.next().v;
        inParams = canGuard = false;
      } else if (fallback && guard === null && !suffixes.length && !during) {
        this.fail(w, 'a suffix (a Fallback Handler has one parameter)');
      } else if (inParams && labels.length) {
        this.fail(w, 'a suffix (no commas between labelled parameters)');
      } else if (inParams) {
        params.push(this.headParam());
      } else {
        this.fail(
          w,
          '`queued`, `dropping`, `replacing`, `deciding` or `during`',
        );
      }
    }
    this.endOfStatement();
    const body = this.block(['end', 'finally']);
    let fin: Node[] | null = null;
    if (this.atWord('finally')) {
      this.next();
      this.endOfStatement();
      fin = this.block(['end']);
    }
    const end = this.expectWord('end');
    if (!fallback) {
      this.endSuffix(name, on);
    } else if (this.atAnyMessage()) {
      this.next();
      this.next();
    } else if (!this.atEnd('operand')) {
      this.fail(this.peek(0), endSuffixExpected('any message', on));
    }
    this.endOfStatement();
    return {
      k: 'Handler',
      fallback,
      name: fallback ? 'any message' : this.selector(name, labels),
      params,
      guard,
      suffixes,
      during,
      body,
      finally: fin,
      line: on.line,
      col: on.col,
      end: { line: end.line, col: end.col },
    };
  }

  func(): Node {
    const fn = this.next();
    const name = this.name('a function name', 'operand', 'a function');
    const params: {
      default: Node | null;
      name: string;
      shape: Node | null;
    }[] = [];
    // A parameter is a name, an optional Parameter Shape `is a Kind`
    // (ADR 0192), and an optional `=` default (ADR 0035).
    const param = () => {
      const name = this.name('a parameter name', 'operand', 'a parameter');
      const q = this.shapeQualifier();
      const shape: Node | null = q ? { k: 'ParameterShape', ...q } : null;
      let dflt: Node | null = null;
      if (this.isOp(this.peek(0, 'operator'), '=')) {
        this.next('operator');
        dflt = this.expr();
      }
      params.push({ name, shape, default: dflt });
    };
    if (!this.atEnd('operand')) {
      param();
      while (this.isOp(this.peek(0, 'operator'), ',')) {
        this.next('operator');
        param();
      }
    }
    this.endOfStatement();
    const body = this.block(['end']);
    const end = this.expectWord('end');
    this.endSuffix(name, fn);
    this.endOfStatement();
    return {
      k: 'Function',
      name,
      params,
      body,
      line: fn.line,
      col: fn.col,
      end: { line: end.line, col: end.col },
    };
  }

  // ---------------------------------------------------------------- statements

  block(terms: string[]): Node[] {
    // A block's statements, a block Lambda's included, are never directly in
    // a call's arguments.
    const c = this.callArgs;
    this.callArgs = 0;
    try {
      return this.statements(terms);
    } finally {
      this.callArgs = c;
    }
  }

  statements(terms: string[]): Node[] {
    const out: Node[] = [];
    for (;;) {
      this.skipNL();
      const t = this.peek(0);
      if (t.t === 'eof') {
        this.fail(t, terms.map(w => `\`${w}\``).join(' or '));
      }
      if (this.isWord(t) && terms.includes(t.v)) {
        return out;
      }
      out.push(this.statement());
      this.endOfStatement();
    }
  }

  // A branch body: a newline and a block, or one simple statement on the line.
  body(terms: string[]): Node[] {
    if (this.atEnd()) {
      this.endOfStatement();
      return this.block(terms);
    }
    const s = [this.simpleStatement()];
    this.endOfStatement();
    return s;
  }

  statement(): Node {
    const t = this.peek(0);
    if (this.isWord(t, 'if')) {
      return this.at(t, this.ifStatement());
    }
    if (this.isWord(t, 'repeat')) {
      return this.at(t, this.repeat());
    }
    if (this.isWord(t, 'match')) {
      return this.at(t, this.match());
    }
    if (this.isWord(t, 'try')) {
      return this.at(t, this.tryStatement());
    }
    if (this.isWord(t, 'wait')) {
      return this.at(t, this.wait(true));
    }
    if (this.isWord(t, 'tell')) {
      return this.at(t, this.tell());
    }
    if (
      this.isWord(t, 'with') &&
      this.isWord(this.la2('with-timeout'), 'timeout')
    ) {
      return this.at(t, this.timeoutBlock());
    }
    return this.simpleStatement();
  }

  // A statement that fits on one line: any but `if`, `repeat`, `match`, `try`
  // and the block forms of `wait for`.
  simpleStatement(): Node {
    const t = this.peek(0);
    return this.at(t, this.simpleStatementAt(t));
  }

  simpleStatementAt(t: Token): Node {
    if (t.t !== 'word') {
      this.fail(t, 'a statement');
    }
    switch (t.v) {
      case 'put': {
        this.next();
        let spread = false;
        if (this.isOp(this.peek(0), '...')) {
          this.next();
          spread = true;
        }
        const value = this.expr();
        const p = this.peek(0, 'operator');
        const preps = spread
          ? ['after', 'before']
          : ['into', 'after', 'before'];
        if (!this.isWord(p, ...preps)) {
          this.fail(p, preps.map(w => `\`${w}\``).join(' or '));
        }
        this.next('operator');
        return { k: 'Put', spread, value, prep: p.v, target: this.container() };
      }
      case 'let': {
        this.next();
        const pat = this.pattern();
        this.expectWord('be', 'operator');
        return { k: 'Let', pat, value: this.expr() };
      }
      case 'set': {
        this.next();
        const target = this.container(true);
        this.expectWord('to', 'operator');
        return { k: 'Set', target, value: this.expr() };
      }
      case 'add':
      case 'subtract': {
        this.next();
        const value = this.expr();
        this.expectWord(t.v === 'add' ? 'to' : 'from', 'operator');
        return { k: t.v, value, target: this.container() };
      }
      case 'multiply':
      case 'divide': {
        this.next();
        const target = this.container();
        this.expectWord('by', 'operator');
        return { k: t.v, target, value: this.expr() };
      }
      case 'delete':
        this.next();
        return { k: 'Delete', target: this.container() };
      case 'send':
        return this.send();
      case 'ask':
      case 'tell':
        return this.askTell();
      case 'wait':
        return this.wait(false);
      case 'return':
      case 'veto': {
        this.next();
        return {
          k: t.v,
          value: this.startsExpr(this.peek(0)) ? this.expr() : null,
        };
      }
      case 'pass': {
        this.next();
        if (this.atAnyMessage()) {
          this.next();
          this.next();
          return { k: 'Pass', name: 'any message', fallback: true };
        }
        const name = this.messageName('a message name after `pass`');
        const labels: string[] = [];
        while (this.isLabel(this.peek(0, 'operator'))) {
          labels.push(this.next('operand').v);
        }
        return { k: 'Pass', name: this.selector(name, labels) };
      }
      case 'exit':
        this.next();
        this.expectWord('repeat');
        return { k: 'ExitRepeat' };
      case 'throw':
        this.next();
        return { k: 'Throw', value: this.expr() };
      case 'replace':
        return { ...this.replace(true), k: 'ReplaceStatement' };
      case 'choose':
        if (this.isWord(this.la2('choose-offer'), 'offer')) {
          return this.chooseOffer();
        }
        break;
      case 'next':
        if (this.isWord(this.la2('next-repeat'), 'repeat')) {
          this.next();
          this.next();
          return { k: 'NextRepeat' };
        }
    }
    if (RESERVED.has(t.v)) {
      this.fail(t, 'a statement');
    }
    if (t.v === '_') {
      this.fail(t, 'a statement');
    }
    // A Command Call, or a Name-rooted Postfix call statement (`f(x)`,
    // `multiplier(3)(14)`, `rule's onSave(doc)`; ADR 0197).
    const nameTok = this.next();
    const name = nameTok.v;
    const p = this.peek(0);
    const callOpen = this.isCallOpen(p);
    if (callOpen || this.isOp(p, "'s")) {
      const start = this.at(
        nameTok,
        callOpen ? this.call(name) : { k: 'Name', name },
      );
      const call = this.postfix(start);
      if (call.k !== 'Call' && call.k !== 'CallValue') {
        this.fail(this.peek(0, 'operator'), 'a call');
      }
      return {
        k: 'CallStatement',
        call,
        into: this.resultTarget(),
        wait: this.andWait(),
      };
    }
    return {
      ...this.commandPhrase(name),
      into: this.resultTarget(),
      wait: this.andWait(),
    };
  }

  // A Command Call's arguments: a list, or one argument and then `label arg`
  // pairs.
  commandPhrase(name: string): Node {
    const { args, labels } = this.callArguments();
    return { k: 'Command', name: this.selector(name, labels), args };
  }

  // A call's arguments: a list, or one argument and then `label arg` pairs.
  // Directly in them, `at` always yields to Argument Labels (ADR 0190).
  callArguments(): { args: Node[]; labels: string[] } {
    const c = this.callArgs;
    this.callArgs = 1;
    try {
      const args = this.startsExpr(this.peek(0)) ? [this.expr()] : [];
      const labels: string[] = [];
      if (args.length && this.isOp(this.peek(0, 'operator'), ',')) {
        this.next('operator');
        args.push(...this.exprList());
      } else if (args.length) {
        this.labelled(() => this.expr(), labels, args);
      }
      return { args, labels };
    } finally {
      this.callArgs = c;
    }
  }

  // A receiver-last `send`'s `with` list, whose items may spread a list as a
  // list literal's do (ADR 0064).
  sendList(): Node[] {
    const item = (): Node => {
      if (this.isOp(this.peek(0), '...')) {
        this.next();
        return { k: 'Spread', e: this.expr() };
      }
      return this.expr();
    };
    const out = [item()];
    while (this.isOp(this.peek(0, 'operator'), ',')) {
      this.next('operator');
      out.push(item());
    }
    return out;
  }

  exprList(): Node[] {
    const out = [this.expr()];
    while (this.isOp(this.peek(0, 'operator'), ',')) {
      this.next('operator');
      out.push(this.expr());
    }
    return out;
  }

  // Containers require a Name root; set may also read an implicit Object root.
  container(propertyTarget = false): Node {
    const t = this.peek(0);
    // `the` starts a property path, and a Constant root is `not a container`.
    if (!this.isWord(t, 'the', 'me', 'it', 'true', 'false', 'nothing')) {
      this.reservedName(t, 'a variable');
    }
    if (!this.startsExpr(t)) {
      this.fail(t, 'a Container');
    }
    let e = this.chunkLevel();
    const base = e;
    // `x at p` writes through a Path; `set` writes Host properties only.
    while (!propertyTarget && this.atPath()) {
      const op = this.next('operator');
      e = this.at(op, { k: 'At', base: e, path: this.chunkLevel() });
    }
    let root = base;
    // `set` may read through an Object Element Reference; nothing writes one.
    const path = ['Chunk', 'OrdinalChunk', 'Key', 'Group'];
    if (propertyTarget) {
      path.push('ObjectElement');
    }
    // An implicit root needs a key level along the path.
    let keyed = false;
    while (root && path.includes(root.k)) {
      keyed ||= root.k === 'Key';
      root = root.k === 'Group' ? root.e : (root.of ?? root.base);
    }
    const implicitRoot =
      root?.k === 'Target' ||
      (root?.k === 'Const' && (root.v === 'me' || root.v === 'it'));
    if (
      !root ||
      (root.k !== 'Name' && !(propertyTarget && keyed && implicitRoot))
    ) {
      throw new SyntaxError(
        t,
        'not a container',
        'a Container is a name, or a chunk or key rooted in one',
      );
    }
    return e;
  }

  andWait(): boolean {
    if (
      this.atOperatorWord('and') &&
      this.isWord(this.la2('and-wait'), 'wait')
    ) {
      this.next('operator');
      this.next();
      return true;
    }
    return false;
  }

  send(): Node {
    this.next();
    // `send to <target>: <command phrase>`. `to` is reserved, so it can't be
    // a message name, and one token decides.
    if (this.atWord('to')) {
      this.next();
      const target = this.expr();
      this.expectOp(':');
      const msg = this.messageName('a message name');
      const phrase = this.commandPhrase(msg);
      return {
        k: 'Send',
        msg: phrase.name,
        args: phrase.args,
        target,
        into: this.resultTarget(),
        wait: this.andWait(),
      };
    }
    // `send (<name>) with …`: a computed message name. `(` can't start a
    // Name, so one token decides (ADR 0057).
    let msg: string | null = null;
    let name: Node | null = null;
    if (this.isOp(this.peek(0), '(')) {
      this.next();
      name = this.nested(() => this.expr());
      this.expectOp(')');
    } else {
      msg = this.messageName('a message name');
    }
    let args: Node[] = [];
    if (this.atWord('with')) {
      this.next();
      args = this.sendList();
    }
    this.expectWord('to', 'operator');
    const target = this.expr();
    return {
      k: 'Send',
      msg,
      name,
      args,
      target,
      into: this.resultTarget(),
      wait: this.andWait(),
    };
  }

  // Receiver and Ask Word shared by statement `ask`/`tell` and expression
  // `(ask …)` (ADR 0185, ADR 0193). `tell` takes only `to`.
  operationHead(allowFor: boolean): { askFor?: true; target: Node } {
    const target = this.expr();
    const askFor = allowFor && this.atWord('for');
    if (askFor) {
      this.next();
    } else {
      this.expectWord('to', 'operator');
    }
    return { target, ...(askFor ? { askFor: true as const } : {}) };
  }

  askTell(): Node {
    const verb = this.next().v;
    return {
      k: verb,
      ...this.operationHead(verb === 'ask'),
      ...this.operation(verb === 'ask', verb === 'ask'),
    };
  }

  // `(ask g to/for op args)` in expression position (ADR 0193). Same receiver,
  // Ask Word, Operation name and `OperationArgs` rules as statement `ask`, with
  // neither a Result Target nor `and wait`.
  askExpr(): Node {
    const at = this.next();
    return this.at(at, {
      k: 'AskExpr',
      ...this.operationHead(true),
      ...this.operation(false, false),
    });
  }

  // `tell g to op args`, or, where a block may go, a `tell g` block of
  // Operation lines (ADR 0063). After the receiver, `to` or the end of the
  // line decides on one token.
  tell(): Node {
    const at = this.next();
    const target = this.expr();
    if (!this.atEnd()) {
      this.expectWord('to', 'operator');
      return { k: 'tell', target, ...this.operation(false) };
    }
    this.endOfStatement();
    const lines: Node[] = [];
    for (;;) {
      this.skipNL();
      const t = this.peek(0);
      if (t.t === 'eof') {
        this.fail(t, '`end`');
      }
      // `end` always closes the block, so it is never an Operation here.
      if (this.isWord(t, 'end')) {
        break;
      }
      lines.push(
        this.at(t, { k: 'OperationLine', ...this.operation(true, true) }),
      );
      this.endOfStatement();
    }
    this.next();
    this.endSuffix('tell', at);
    return { k: 'TellBlock', target, lines };
  }

  // `with timeout of d`, a block, then `end` or `end timeout` (ADR 0073).
  timeoutBlock(): Node {
    const at = this.next();
    this.next();
    this.expectWord('of');
    const duration = this.expr();
    const t = this.peek(0, 'operator');
    if (t.t !== 'nl') {
      this.fail(t, 'end of line after the duration of `with timeout of`');
    }
    this.endOfStatement();
    const body = this.block(['end']);
    this.expectWord('end');
    this.endSuffix('timeout', at);
    return { k: 'TimeoutBlock', duration, body };
  }

  // An Operation name, which may be any word, even a Reserved Word, then its
  // arguments, a list or one argument and then `label arg` pairs (ADR 0115),
  // a Result Target where `targets` allows it, and `and wait` where `waits`
  // allows it.
  operation(
    waits: boolean,
    targets = false,
  ): {
    args: Node[];
    into?: Node;
    labels: string[];
    op: string;
    wait: boolean;
  } {
    const t = this.peek(0);
    if (t.t !== 'word' || t.v === '_') {
      this.fail(t, 'an Operation name');
    }
    const op = this.next().v;
    const { args, labels } = this.callArguments();
    const into = targets ? this.resultTarget() : undefined;
    return { op, args, labels, into, wait: waits ? this.andWait() : false };
  }

  resultTarget(): Node | undefined {
    if (!this.atOperatorWord('into')) {
      return undefined;
    }
    this.next('operator');
    const n = this.peek(0);
    return this.at(n, { k: 'Name', name: this.name('a name') });
  }

  // `wait d`, `wait for ev [or d]`, and, where a block may go, the block
  // `wait for` and the Join.
  wait(blockAllowed: boolean): Node {
    const w = this.next();
    let from: Node | null = null;
    if (this.atWord('from')) {
      this.next();
      from = this.expr();
      this.expectWord('for', 'operator');
    } else if (!this.atWord('for')) {
      return { k: 'Wait', duration: this.expr() };
    } else {
      this.next();
      const joinMode = this.atWord('all')
        ? 'all'
        : (this.atWord('first') || this.atWord('each')) &&
            this.isWord(this.la2('join-of'), 'of')
          ? this.peek(0).v
          : null;
      if (joinMode || this.atEnd('operand')) {
        if (!blockAllowed) {
          this.fail(
            this.peek(0),
            'an event (a block `wait for` needs a line of its own)',
          );
        }
      }
      if (joinMode) {
        this.next();
        if (joinMode !== 'all') {
          this.next();
        }
        const t = this.peek(0, 'operator');
        if (t.t !== 'nl') {
          this.fail(
            t,
            `end of line after \`wait for ${joinMode === 'all' ? 'all' : `${joinMode} of`}\``,
          );
        }
        this.endOfStatement();
        const body = this.block(['end']);
        this.expectWord('end');
        this.endSuffix('wait', w);
        return { k: 'Join', mode: joinMode, body };
      }
      if (this.atEnd('operand')) {
        this.endOfStatement();
        const branches: Node[] = [];
        for (;;) {
          this.skipNL();
          const t = this.peek(0);
          if (this.isWord(t, 'when')) {
            this.next();
            let branchFrom: Node | null = null;
            if (this.atWord('from')) {
              this.next();
              branchFrom = this.expr();
              this.expectOp(':', 'operator');
            }
            const ev = this.event(branchFrom);
            let guard: Node | null = null;
            if (this.atOperatorWord('where')) {
              this.next('operator');
              guard = this.expr();
            }
            this.expectWord('then', 'operator');
            branches.push({
              ...ev,
              k: 'WhenEvent',
              guard,
              body: this.body(['when', 'after', 'end']),
            });
          } else if (this.isWord(t, 'after')) {
            this.next();
            const d = this.expr();
            this.expectWord('then', 'operator');
            branches.push({
              k: 'After',
              duration: d,
              body: this.body(['when', 'after', 'end']),
            });
          } else if (this.isWord(t, 'end')) {
            this.next();
            this.endSuffix('wait', w);
            return { k: 'WaitForBlock', branches };
          } else {
            this.fail(t, '`when`, `after` or `end wait`');
          }
        }
      }
    }
    const ev = this.event(from);
    let timeout: Node | null = null;
    if (this.atOperatorWord('or')) {
      this.next('operator');
      timeout = this.expr();
    }
    // A Guard comes after any timeout, so the timeout ends at `where` and an
    // `or` in the Guard is boolean (ADR 0109).
    let guard: Node | null = null;
    if (this.atOperatorWord('where')) {
      this.next('operator');
      guard = this.expr();
    }
    return { ...ev, k: 'WaitFor', timeout, guard };
  }

  // `paid {order: o}`, `move p from a to b`
  event(from: Node | null = null): Node {
    const name = this.messageName('an event name');
    const pats: Node[] = [];
    const labels: string[] = [];
    const t = this.peek(0);
    if (!(
      t.t === 'nl' ||
      t.t === 'eof' ||
      this.isWord(t, 'where', 'then', 'or')
    )) {
      pats.push(this.pattern());
      while (this.isLabel(this.peek(0, 'operator'))) {
        labels.push(this.next('operand').v);
        pats.push(this.pattern());
      }
      while (!labels.length && this.isOp(this.peek(0, 'operator'), ',')) {
        this.next('operator');
        pats.push(this.pattern());
      }
    }
    return { k: 'Event', name: this.selector(name, labels), pats, from };
  }

  ifStatement(): Node {
    const at = this.next();
    const cond = this.expr();
    this.expectWord('then', 'operator');
    if (!this.atEnd()) {
      const then = this.simpleStatement();
      let els: Node | null = null;
      if (this.atOperatorWord('else')) {
        this.next('operator');
        els = this.simpleStatement();
      }
      return {
        k: 'If',
        cond,
        then: [then],
        else: els ? [els] : null,
        block: false,
      };
    }
    this.endOfStatement();
    const then = this.block(['else', 'end']);
    const elses: Node[] = [];
    let els: Node[] | null = null;
    while (this.atWord('else')) {
      this.next();
      if (this.atWord('if')) {
        this.next();
        const c = this.expr();
        this.expectWord('then', 'operator');
        this.endOfStatement();
        elses.push({ k: 'ElseIf', cond: c, body: this.block(['else', 'end']) });
        continue;
      }
      this.endOfStatement();
      els = this.block(['end']);
      break;
    }
    this.expectWord('end');
    this.endSuffix('if', at);
    return { k: 'If', cond, then, elses, else: els, block: true };
  }

  // HyperTalk's counted loop, `repeat with i from 1 to n` (#2097). `with`
  // alone is a Name, so `repeat with times` still counts.
  repeatWith(t: Token) {
    if (!this.isWord(t, 'with')) {
      return;
    }
    const n = this.la2('repeat-with', 'operator');
    if (this.isName(n) && !FOLLOW.has(n.v)) {
      throw new SyntaxError(
        t,
        'repeat with',
        `NorthTalk has no \`repeat with\`; count with \`repeat for each i in 1..n\``,
      );
    }
  }
  repeat(): Node {
    const at = this.next();
    const t = this.peek(0);
    let head: Node;
    if (this.isWord(t, 'for')) {
      this.next();
      this.expectWord('each');
      const pat = this.pattern();
      this.expectWord('in', 'operator');
      const src = this.expr();
      let step: Node | null = null;
      if (this.atOperatorWord('by')) {
        this.next('operator');
        step = this.expr();
      }
      head = { k: 'ForEach', pat, src, step };
    } else if (this.isWord(t, 'while', 'until')) {
      this.next();
      head = { k: t.v, cond: this.expr() };
    } else if (this.isWord(t, 'forever')) {
      this.next();
      head = { k: 'Forever' };
    } else {
      this.repeatWith(t);
      const n = this.expr();
      this.expectWord('times', 'operator');
      head = { k: 'Times', n };
    }
    // `counting i` after any head, before `collecting` (ADR 0198). `counting`
    // is in the FOLLOW set, so the head's expression has already ended.
    let count: Node | null = null;
    if (this.atOperatorWord('counting')) {
      const at = this.next('operator');
      count = this.at(at, {
        k: 'Counting',
        name: this.name('a name'),
      });
    }
    // `collecting e into v` after any head (ADR 0059). `collecting` is in
    // the FOLLOW set, so the head's expression has already ended before it.
    let collect: Node | null = null;
    if (this.atOperatorWord('collecting')) {
      const at = this.next('operator');
      const value = this.expr();
      this.expectWord('into', 'operator');
      collect = this.at(at, {
        k: 'Collecting',
        value,
        into: this.name('a name'),
      });
    }
    this.endOfStatement();
    const body = this.block(['end']);
    this.expectWord('end');
    this.endSuffix('repeat', at);
    return {
      k: 'Repeat',
      head,
      ...(count ? { count } : {}),
      ...(collect ? { collect } : {}),
      body,
    };
  }

  match(): Node {
    const at = this.next();
    const subject = this.expr();
    const ignoringCase = this.ignoringCase();
    this.endOfStatement();
    const branches: Node[] = [];
    let sawElse = false;
    for (;;) {
      this.skipNL();
      const t = this.peek(0);
      if (this.isWord(t, 'when') && !sawElse) {
        const wt = this.next();
        let search = false;
        if (
          this.atWord('contains') &&
          this.la2('when-contains').t === 'patopen'
        ) {
          this.next();
          search = true;
        }
        const pat = this.pattern();
        let guard: Node | null = null;
        if (this.atOperatorWord('where')) {
          this.next('operator');
          guard = this.expr();
        }
        this.expectWord('then', 'operator');
        branches.push({
          k: 'When',
          search,
          pat,
          guard,
          body: this.body(['when', 'else', 'end']),
          line: wt.line,
          col: wt.col,
        });
      } else if (this.isWord(t, 'else') && !sawElse) {
        this.next();
        sawElse = true;
        branches.push({ k: 'Else', body: this.body(['end']) });
      } else if (this.isWord(t, 'end')) {
        this.next();
        this.endSuffix('match', at);
        return { k: 'Match', subject, ignoringCase, branches };
      } else {
        this.fail(t, sawElse ? '`end match`' : '`when`, `else` or `end match`');
      }
    }
  }

  tryStatement(): Node {
    const at = this.next();
    this.endOfStatement();
    const body = this.block(['offer', 'catch', 'finally', 'end']);
    const offers: Node[] = [];
    while (this.atWord('offer')) {
      offers.push(this.offerClause());
    }
    const catches: Node[] = [];
    while (this.atWord('catch')) {
      const ct = this.next();
      const pat = this.pattern();
      const recovery = this.atOperatorWord('before');
      if (recovery) {
        this.next('operator');
        this.expectWord('unwind');
      }
      let guard: Node | null = null;
      if (this.atOperatorWord('where')) {
        this.next('operator');
        guard = this.expr();
      }
      this.endOfStatement();
      catches.push({
        k: 'Catch',
        recovery,
        pat,
        guard,
        body: this.block(['catch', 'finally', 'end']),
        line: ct.line,
        col: ct.col,
      });
    }
    let fin: Node[] | null = null;
    if (this.atWord('finally')) {
      this.next();
      this.endOfStatement();
      fin = this.block(['end']);
    }
    this.expectWord('end');
    this.endSuffix('try', at);
    return { k: 'Try', body, offers, catches, finally: fin };
  }

  offerClause(): Node {
    const at = this.expectWord('offer');
    const name = this.name();
    const params: string[] = [];
    if (!['nl', 'eof'].includes(this.peek(0).t)) {
      params.push(this.name());
      while (this.isOp(this.peek(0, 'operator'), ',')) {
        this.next('operator');
        params.push(this.name());
      }
    }
    this.endOfStatement();
    return {
      k: 'Offer',
      line: at.line,
      col: at.col,
      name,
      params,
      body: this.block(['offer', 'catch', 'finally', 'end']),
    };
  }

  chooseOffer(): Node {
    this.expectWord('choose');
    this.expectWord('offer');
    const name = this.name();
    let args: Node[] = [];
    const open = this.peek(0, 'operator');
    if (this.isCallOpen(open)) {
      this.next('operator');
      if (!this.isOp(this.peek(0), ')')) {
        args = this.exprList();
      }
      this.expectOp(')', 'operator');
    }
    return { k: 'ChooseOffer', name, args };
  }

  // `replace [first] <p> in c with e`. As a statement `c` is a Container.
  replace(statement: boolean): Node {
    this.next();
    let first = false;
    if (this.atWord('first') && !this.isWord(this.la2('replace-first'), 'in')) {
      this.next();
      first = true;
    }
    const pat = this.chunkLevel();
    this.expectWord('in', 'operator');
    const target = statement ? this.container() : this.or();
    this.expectWord('with', 'operator');
    const value = statement ? this.expr() : this.concat();
    return { k: 'Replace', first, pat, target, value };
  }

  ignoringCase(mode: Mode = 'operator'): boolean {
    if (
      this.isWord(this.peek(0, mode), 'ignoring') &&
      this.isWord(this.la2('ignoring-case', mode), 'case')
    ) {
      this.next(mode);
      this.next(mode);
      return true;
    }
    return false;
  }

  // ---------------------------------------------------------------- expressions

  expr(): Node {
    if (this.atWord('given')) {
      return this.lambda();
    }
    if (this.atWord('if')) {
      return this.ifExpression();
    }
    // A Whose Clause is a whole Expression, as a Lambda is (ADR 0074): an
    // Every Head is decided at the start of one, and an ordinal Chunk
    // Expression takes `whose` only when it is the whole operand.
    const t = this.peek(0);
    if (this.isWord(t, 'every')) {
      const n = this.la2('every-chunk', 'operator');
      if (
        this.isWord(n) &&
        (SINGULAR.has(n.v) || n.v === 'code' || n.v === 'element')
      ) {
        return this.everyHead();
      }
    }
    const e = this.defaultExpression();
    if (
      (e.k === 'OrdinalChunk' || (e.k === 'ObjectElement' && e.ord)) &&
      this.atOperatorWord('whose')
    ) {
      const op = this.next('operator');
      return this.at(op, { k: 'Whose', of: e, cond: this.whoseCondition() });
    }
    return e;
  }

  // `given p1, p2: expr`, or `given p1, p2` at the end of a line, then
  // statements, then `end` with an optional `given`.
  lambda(): Node {
    const at = this.next();
    return this.at(at, this.lambdaAt(at));
  }

  lambdaAt(at: Token): Node {
    this.nlBase.push(this.brackets.length);
    const params: Node[] = [];
    const t0 = this.peek(0);
    if (!(this.isOp(t0, ':') || t0.t === 'nl' || t0.t === 'eof')) {
      params.push(this.pattern());
      while (this.isOp(this.peek(0, 'operator'), ',')) {
        this.next('operator');
        params.push(this.pattern());
      }
    }
    const t = this.peek(0, 'operator');
    if (this.isOp(t, ':')) {
      this.next('operator');
      this.nlBase.pop();
      // A Lambda ends its expression, so no label can follow its body.
      return { k: 'Lambda', params, body: this.nested(() => this.expr()) };
    }
    if (t.t !== 'nl') {
      this.fail(t, '`,`, `:` or end of line after a Lambda parameter');
    }
    this.endOfStatement();
    const body = this.block(['end']);
    const end = this.expectWord('end');
    // Restore enclosing bracket continuations before peeking past a bare end.
    this.nlBase.pop();
    // The enclosing expression may continue after a bare `end` on its line,
    // but another block's keyword can't.
    const suffix = this.peek(0, 'operator');
    if (
      suffix.line === end.line &&
      this.isWord(suffix, 'given', ...BLOCK_KEYWORDS)
    ) {
      if (!this.isWord(suffix, 'given')) {
        this.fail(suffix, endSuffixExpected('given', at));
      }
      this.next('operator');
    }
    return {
      k: 'LambdaBlock',
      params,
      body,
      end: { line: end.line, col: end.col },
    };
  }

  // `if cond then a else b` (ADR 0186). `cond` and `then` are delimited by
  // `then` and `else`, so `at` inside them is always Path Access; `else`
  // inherits the enclosing call-argument context so a trailing `at` label
  // still reads as one.
  ifExpression(): Node {
    const at = this.next();
    const cond = this.nested(() => this.expr());
    this.expectWord('then', 'operator');
    const thenExpr = this.nested(() => this.expr());
    this.expectWord('else', 'operator');
    const elseExpr = this.expr();
    return this.at(at, {
      k: 'IfExpr',
      cond,
      then: thenExpr,
      else: elseExpr,
    });
  }

  defaultExpression(): Node {
    let l = this.or();
    while (this.atOperatorWord('otherwise')) {
      const op = this.next('operator');
      l = this.at(op, { k: 'otherwise', l, r: this.or() });
    }
    return l;
  }

  or(): Node {
    let l = this.and();
    while (this.atOperatorWord('or')) {
      const op = this.next('operator');
      l = this.at(op, { k: 'or', l, r: this.and() });
    }
    return l;
  }

  and(): Node {
    let l = this.not();
    while (
      this.atOperatorWord('and') &&
      !this.isWord(this.la2('and-wait'), 'wait')
    ) {
      const op = this.next('operator');
      l = this.at(op, { k: 'and', l, r: this.not() });
    }
    return l;
  }

  not(): Node {
    if (this.atWord('not')) {
      const op = this.next();
      return this.at(op, { k: 'not', e: this.not() });
    }
    return this.comparison();
  }

  comparison(): Node {
    const l = this.concat();
    const t = this.peek(0, 'operator');
    let node: Node | null = null;
    if (t.t === 'op' && COMPARISONS.has(t.v)) {
      this.next('operator');
      node = { k: t.v, l, r: this.concat() };
    } else if (this.isWord(t, 'is')) {
      this.next('operator');
      let neg = false;
      if (this.atWord('not')) {
        this.next();
        neg = true;
      }
      const u = this.peek(0);
      if (this.isWord(u, 'in')) {
        this.next();
        node = { k: 'is in', neg, l, r: this.concat() };
      } else if (
        this.isWord(u, 'a', 'an') &&
        this.isKindWord(this.la2('is-a', 'operator'))
      ) {
        this.next();
        node = { k: 'is a', neg, l, kind: this.kind() };
      } else if (this.isWord(u, 'empty')) {
        this.next();
        node = { k: 'is empty', neg, l };
      } else if (
        this.isWord(u, 'greater', 'less', 'at') &&
        this.isWord(
          this.la2('ordering-words', 'operator'),
          ...(u.v === 'at' ? ['least', 'most'] : ['than']),
        )
      ) {
        this.next('operator');
        const w = this.next('operator');
        node = {
          k: ORDERING_WORDS[`${u.v} ${w.v}`]!,
          neg,
          l,
          r: this.concat(),
        };
      } else {
        node = { k: 'is', neg, l, r: this.concat() };
      }
    } else if (
      this.isWord(t, 'can') &&
      this.isWord(this.la2('can-be', 'operator'), 'be')
    ) {
      this.next('operator');
      this.next('operator');
      if (this.atWord('a', 'an')) {
        this.next();
      }
      node = { k: 'can be', l, kind: this.kind() };
    } else if (this.isWord(t, 'contains', 'matches')) {
      this.next('operator');
      node = { k: t.v, l, r: this.concat() };
    } else if (
      this.isWord(t, 'begins', 'ends') &&
      this.isWord(this.la2('begins-with', 'operator'), 'with')
    ) {
      this.next('operator');
      this.next('operator');
      node = { k: `${t.v} with`, l, r: this.concat() };
    } else if (
      this.isWord(t, 'comes') &&
      this.isWord(this.la2('comes', 'operator'), 'before', 'after')
    ) {
      this.next('operator');
      const w = this.next('operator');
      node = { k: w.v === 'before' ? '<' : '>', l, r: this.concat() };
    } else if (
      this.isWord(t, 'does') &&
      this.isWord(this.la2('does-not', 'operator'), 'not')
    ) {
      this.next('operator');
      this.next('operator');
      const w = this.peek(0, 'operator');
      if (!this.isWord(w, 'contain', 'begin', 'end', 'match')) {
        this.fail(w, '`contain`, `begin with`, `end with` or `match`');
      }
      this.next('operator');
      if (w.v === 'begin' || w.v === 'end') {
        this.expectWord('with', 'operator');
      }
      node = { k: NEGATED_WORDS[w.v]!, neg: true, l, r: this.concat() };
    }
    if (!node) {
      return l;
    }
    this.at(t, node);
    if (this.ignoringCase()) {
      node.ignoringCase = true;
    }
    return node;
  }

  concat(): Node {
    let l = this.range();
    while (this.isOp(this.peek(0, 'operator'), '&')) {
      const op = this.next('operator');
      l = this.at(op, { k: '&', l, r: this.range() });
    }
    return l;
  }

  range(): Node {
    const l = this.additive();
    if (this.isOp(this.peek(0, 'operator'), '..')) {
      const op = this.next('operator');
      return this.at(op, { k: '..', l, r: this.additive() });
    }
    return l;
  }

  additive(): Node {
    let l = this.multiplicative();
    for (;;) {
      const t = this.peek(0, 'operator');
      if (!this.isOp(t, '+', '-')) {
        return l;
      }
      this.next('operator');
      l = this.at(t, { k: t.v, l, r: this.multiplicative() });
    }
  }

  multiplicative(): Node {
    let l = this.unary();
    for (;;) {
      const t = this.peek(0, 'operator');
      if (!(this.isOp(t, '*', '/') || this.isWord(t, 'mod', 'div'))) {
        return l;
      }
      this.next('operator');
      l = this.at(t, { k: t.v, l, r: this.unary() });
    }
  }

  unary(): Node {
    if (this.isOp(this.peek(0), '-')) {
      const op = this.next();
      return this.at(op, { k: 'neg', e: this.unary() });
    }
    return this.power();
  }

  power(): Node {
    const l = this.conversion();
    if (this.isOp(this.peek(0, 'operator'), '^')) {
      const op = this.next('operator');
      return this.at(op, { k: '^', l, r: this.unary() });
    }
    return l;
  }

  // Postfix `as`: tighter than every binary operator, looser than `of` and `'s`.
  conversion(): Node {
    let e = this.atLevel();
    for (;;) {
      if (!this.atOperatorWord('as')) {
        return e;
      }
      if (this.build) {
        // A field type starts with an integer type, or a size: no kind starts
        // with a number, `(` or `^`.
        const n = this.la2('as-in-build', 'type');
        if (INT_TYPES.has(n.v) || n.t === 'num' || this.isOp(n, '(', '^')) {
          return e;
        }
      }
      const op = this.next('operator');
      const t = this.peek(0, 'type');
      e = this.at(op, {
        k: 'as',
        e,
        type:
          t.t === 'unit' || t.t === 'error' ? this.next('type').v : this.kind(),
      });
    }
  }

  // A word that can start a kind: a Name, or `function`, the one Reserved
  // Word that names a kind.
  isKindWord(t: Token): boolean {
    return this.isName(t) || this.isWord(t, 'function');
  }

  // `x at p`: left-associative, tighter than `as`, looser than an `of` chain.
  atLevel(): Node {
    let e = this.chunkLevel();
    while (this.atPath()) {
      const op = this.next('operator');
      e = this.at(op, { k: 'At', base: e, path: this.chunkLevel() });
    }
    return e;
  }

  // `at` is Path Access, except directly in a Command Call's or Operation
  // call's arguments, where it always yields to Argument Labels (ADR 0190).
  atPath(): boolean {
    return !this.callArgs && this.atOperatorWord('at');
  }

  // A Path Literal's segments; each hole is an ordinary nested expression.
  pathLiteral(t: Token): Node {
    const segments = t.segments!.map(g => {
      if (g.k === 'key' || g.k === 'index') {
        return g;
      }
      const inner = new Parser(this.lx.src, this.stats);
      inner.offset = g.start;
      inner.brackets = ['{'];
      const first = this.lx.lex(g.start, 'operand');
      if (first.pos === g.end) {
        throw new SyntaxError(
          { ...first, ...this.lx.where(g.at), pos: g.at },
          'empty interpolation',
          'empty interpolation',
        );
      }
      const e = inner.expr();
      if (inner.peek(0, 'operator').pos !== g.end) {
        inner.fail(inner.peek(0, 'operator'), 'end of interpolation');
      }
      return { k: g.k, e };
    });
    return { k: 'Path', segments, line: t.line, col: t.col };
  }

  // A kind or Unit name: any word but a Reserved Word, `function`, or `civil date`.
  kind(mode: Mode = 'operand'): string {
    const t = this.peek(0, mode);
    if (!this.isKindWord(t)) {
      this.fail(t, 'a kind or Unit');
    }
    if (
      this.isWord(t, 'civil') &&
      this.isWord(
        this.la2('kind', mode === 'operand' ? 'operator' : mode),
        'date',
      )
    ) {
      this.next(mode);
      this.next(mode);
      return 'civil date';
    }
    return this.next(mode).v;
  }

  // A postfix expression, and a `delimited by` for the outermost Chunk
  // Expression of an `of` chain.
  chunkLevel(): Node {
    const e = this.postfix(this.primary());
    if (
      this.atOperatorWord('delimited') &&
      this.isWord(this.la2('delimited-by', 'operator'), 'by')
    ) {
      if (
        !['Chunk', 'OrdinalChunk', 'Property'].includes(e.k) ||
        (e.k === 'Property' &&
          !PLURAL.has(e.key.split(' ')[0]) &&
          e.key !== 'code points')
      ) {
        this.fail(
          this.peek(0, 'operator'),
          'a Chunk Expression before `delimited by`',
        );
      }
      this.next('operator');
      this.next();
      return { ...e, delimiter: this.postfix(this.primary()) };
    }
    return e;
  }

  postfix(e: Node): Node {
    for (;;) {
      const p = this.peek(0, 'operator');
      if (this.isOp(p, "'s")) {
        const op = this.next('operator');
        const key = this.propertyOrKey("a key after `'s`");
        e = this.at(op, {
          k: PROPERTIES.has(key) ? 'Property' : 'Key',
          key,
          base: e,
        });
        continue;
      }
      if (this.isCallOpen(p)) {
        const op = this.next('operator');
        e = this.at(op, {
          k: 'CallValue',
          callee: e,
          args: this.callArgsList(),
        });
        continue;
      }
      return e;
    }
  }

  // After `'s` or `the`: any word, Reserved Words included, or `code points`.
  propertyOrKey(what: string): string {
    const t = this.peek(0);
    if (t.t !== 'word') {
      this.fail(t, what);
    }
    if (
      this.isWord(t, 'code') &&
      this.isWord(this.la2('code-point', 'operator'), 'points')
    ) {
      this.next();
      this.next();
      return 'code points';
    }
    return this.next().v;
  }

  isCallOpen(t: Token): boolean {
    return this.isOp(t, '(') && !t.spaceBefore;
  }

  callArgsList(): Node[] {
    const args: Node[] = [];
    if (!this.isOp(this.peek(0), ')')) {
      args.push(...this.nested(() => this.exprList()));
    }
    this.expectOp(')');
    return args;
  }

  call(name: string): Node {
    this.next('operator'); // the `(` straight after the name
    return { k: 'Call', fn: name, args: this.callArgsList() };
  }

  // Brackets end a build value, so `as uint16` inside them is a conversion.
  nested<T>(f: () => T): T {
    const b = this.build;
    const c = this.callArgs;
    this.build = 0;
    this.callArgs = 0;
    try {
      return f();
    } finally {
      this.build = b;
      this.callArgs = c;
    }
  }

  // After a chunk word: does the next token start its index?
  startsIndex(t: Token): boolean {
    if (t.t === 'num' || t.t === 'str' || t.t === 'template') {
      return true;
    }
    if (t.t === 'op') {
      // A `-` starts an index only written as a minus sign: a space before,
      // none after (ADR 0188). So `line - 1` and `line-1` subtract.
      if (t.v === '-') {
        return t.spaceBefore && !t.spaceAfter;
      }
      return t.v === '[' || (t.v === '(' && t.spaceBefore);
    }
    return (
      t.t === 'word' &&
      (this.isName(t) || ['the', 'it', 'me'].includes(t.v)) &&
      !FOLLOW.has(t.v)
    );
  }

  primary(): Node {
    const t = this.peek(0);
    return this.at(t, this.primaryAt(t));
  }

  primaryAt(t: Token): Node {
    switch (t.t) {
      case 'num': {
        this.next();
        const u = this.peek(0, 'unit');
        if (u.t === 'unit' || u.t === 'error') {
          return { k: 'Quantity', n: t.v, unit: this.next('unit').v };
        }
        return { k: 'Num', v: t.v };
      }
      case 'template': {
        this.next();
        let result: Node = {
          k: 'Text',
          v: t.parts![0]!.value,
          line: t.line,
          col: t.col,
        };
        for (let index = 0; index < t.parts!.length - 1; index++) {
          const hole = t.parts![index]!.hole!;
          const inner = new Parser(this.lx.src, this.stats);
          inner.offset = hole.start;
          inner.brackets = ['{'];
          const at = this.lx.lex(hole.start, 'operand');
          if (at.pos === hole.end) {
            throw new SyntaxError(
              { ...at, ...this.lx.where(hole.at), pos: hole.at },
              'empty interpolation',
              'empty interpolation',
            );
          }
          const expression = inner.expr();
          if (inner.peek(0, 'operator').pos !== hole.end) {
            inner.fail(inner.peek(0, 'operator'), 'end of interpolation');
          }
          const where = this.lx.where(hole.at);
          result = { k: '&', l: result, r: expression, ...where };
          const value = t.parts![index + 1]!.value;
          if (value) {
            result = {
              k: '&',
              l: result,
              r: { k: 'Text', v: value, ...where },
              ...where,
            };
          }
        }
        return result;
      }
      case 'str':
        this.next();
        return { k: 'Text', v: t.v };
      case 'path':
        this.next();
        return this.pathLiteral(t);
      case 'patopen':
        this.next();
        return this.textPattern();
      case 'binopen':
        this.next();
        return this.binaryBuild();
      case 'op':
        if (t.v === '(') {
          this.next();
          if (this.atWord('ask')) {
            const e = this.nested(() => this.askExpr());
            this.expectOp(')');
            return e;
          }
          const e = this.nested(() => this.expr());
          this.expectOp(')');
          return { k: 'Group', e };
        }
        if (t.v === '[') {
          return this.listLiteral();
        }
        if (t.v === '{') {
          return this.mapLiteral();
        }
        if (t.v === '^' && this.size) {
          this.next();
          return { k: 'Pin', name: this.name() };
        }
        return this.fail(t, 'an expression');
      case 'word':
        return this.wordPrimary(t);
    }
    this.fail(t, 'an expression');
  }

  wordPrimary(t: Token): Node {
    const w = t.v;
    if (['true', 'false', 'nothing', 'it', 'me'].includes(w)) {
      this.next();
      return { k: 'Const', v: w };
    }
    if (w === 'the') {
      return this.the();
    }
    if (w === 'replace') {
      return this.replace(false);
    }
    if (!this.isName(t)) {
      this.fail(t, 'an expression');
    }
    if (w === 'every') {
      if (this.isWord(this.la2('every-match', 'operator'), 'match')) {
        this.next();
        this.next();
        this.expectWord('of', 'operator');
        const pat = this.chunkLevel();
        this.expectWord('in', 'operator');
        return { k: 'MatchSearch', pat, src: this.concat() };
      }
    } else if (w === 'code') {
      const n = this.la2('code-point', 'operator');
      if (this.isWord(n, 'point', 'points')) {
        this.next();
        this.next();
        return this.chunk(n.v === 'point' ? 'code point' : 'code points');
      }
    } else if (SINGULAR.has(w) || PLURAL.has(w)) {
      if (this.startsIndex(this.la2('chunk-word', 'operator'))) {
        this.next();
        return this.chunk(w);
      }
    } else if (w === 'element' || w === 'elements') {
      if (this.startsIndex(this.la2('chunk-word', 'operator'))) {
        this.next();
        return this.objectElement();
      }
    }
    this.next();
    const p = this.peek(0, 'operator');
    if (this.isCallOpen(p)) {
      return this.call(w);
    }
    if (t.pos === this.whoseKeyAt) {
      return {
        k: PROPERTIES.has(w) ? 'Property' : 'Key',
        key: w,
        base: { k: 'Const', v: 'it' },
      };
    }
    return { k: 'Name', name: w };
  }

  // `every item of xs whose c`: an Every Head, which must have a Whose Clause
  // (ADR 0074).
  everyHead(): Node {
    this.next();
    const word = this.next();
    let kind = word.v;
    if (kind === 'code') {
      this.expectWord('point');
      kind = 'code point';
    }
    this.expectWord('of', 'operator');
    // The head is the outermost Chunk Expression, so it takes the chain's
    // `delimited by`, as `the items of x delimited by d` does.
    const src = this.postfix(this.primary());
    let delimiter: Node | undefined;
    if (
      kind !== 'element' &&
      this.atOperatorWord('delimited') &&
      this.isWord(this.la2('delimited-by', 'operator'), 'by')
    ) {
      this.next('operator');
      this.next();
      delimiter = this.postfix(this.primary());
    }
    const op = this.expectWord('whose', 'operator');
    return this.at(op, {
      k: 'Whose',
      every: true,
      at: { line: word.line, col: word.col },
      kind,
      src,
      delimiter,
      cond: this.whoseCondition(),
    });
  }

  // A Name operand that is the condition's first token is a Whose Key, a key
  // or property of `it`: `whose amount > 100 GBP` (ADR 0074).
  whoseCondition(): Node {
    const t = this.peek(0);
    // A Reserved Word that can't start an Expression would be the key (#2095).
    if (!this.startsExpr(t)) {
      this.reservedName(t, 'a key');
    }
    this.whoseKeyAt = t.pos;
    return this.expr();
  }

  // `item 2 of x`, `characters 2..4 of w`
  chunk(kind: string): Node {
    const index = this.range();
    this.expectWord('of', 'operator');
    return { k: 'Chunk', kind, index, of: this.postfix(this.primary()) };
  }

  // `element 3 of p`, `element ("cell_" & n) of p` (#1143)
  objectElement(): Node {
    const index = this.range();
    this.expectWord('of', 'operator');
    return { k: 'ObjectElement', index, of: this.postfix(this.primary()) };
  }

  the(): Node {
    this.next();
    let t = this.peek(0);
    const optional =
      this.isWord(t, 'optional') &&
      !this.isWord(this.la2('optional-key', 'operator'), 'of');
    if (optional) {
      this.next();
      t = this.peek(0);
    }
    const k = optional ? 'OptionalKey' : 'Key';
    if (this.isOp(t, '(')) {
      this.next();
      const key = this.nested(() => this.expr());
      this.expectOp(')');
      this.expectWord('of', 'operator');
      return { k, key, computed: true, base: this.postfix(this.primary()) };
    }
    if (t.t === 'str') {
      this.next();
      this.expectWord('of', 'operator');
      return { k, key: t.v, base: this.postfix(this.primary()) };
    }
    if (!optional && (this.isWord(t, 'target') || ORDINALS.has(t.v))) {
      const n = this.la2(t.v === 'target' ? 'target' : 'ordinal', 'operator');
      if (t.v === 'target' && !this.isWord(n, 'of')) {
        this.next();
        return { k: 'Target' };
      }
      if (ORDINALS.has(t.v) && this.isWord(n, 'element')) {
        this.next();
        this.next();
        this.expectWord('of', 'operator');
        return {
          k: 'ObjectElement',
          ord: t.v,
          of: this.postfix(this.primary()),
        };
      }
      if (
        ORDINALS.has(t.v) &&
        this.isWord(n) &&
        (SINGULAR.has(n.v) || n.v === 'code')
      ) {
        this.next();
        let kind = this.next().v;
        if (kind === 'code') {
          this.expectWord('point');
          kind = 'code point';
        }
        this.expectWord('of', 'operator');
        return {
          k: 'OrdinalChunk',
          ord: t.v,
          kind,
          of: this.postfix(this.primary()),
        };
      }
    }
    const key = this.propertyOrKey(
      optional ? 'an optional map key' : 'a key or property name',
    );
    this.expectWord('of', 'operator');
    if (
      !optional &&
      key === 'number' &&
      this.isWord(this.peek(0), 'elements') &&
      this.isWord(this.la2('element-count', 'operator'), 'of')
    ) {
      this.next();
      this.next('operator');
      return { k: 'ElementCount', of: this.postfix(this.primary()) };
    }
    return {
      k: optional ? k : PROPERTIES.has(key) ? 'Property' : 'Key',
      key,
      base: this.postfix(this.primary()),
    };
  }

  listLiteral(): Node {
    this.next();
    const items: Node[] = [];
    if (!this.isOp(this.peek(0), ']')) {
      do {
        if (items.length) {
          this.next('operator');
        }
        if (this.isOp(this.peek(0), '...')) {
          this.next();
          items.push({ k: 'Spread', e: this.nested(() => this.expr()) });
        } else {
          items.push(this.nested(() => this.expr()));
        }
      } while (this.isOp(this.peek(0, 'operator'), ','));
    }
    this.expectOp(']');
    return { k: 'List', items };
  }

  // A word or text followed by `:` is a key, Reserved Words included.
  mapKey(): string {
    const t = this.peek(0);
    if (
      (t.t === 'str' || t.t === 'word') &&
      this.isOp(this.la2('map-key', 'operator'), ':')
    ) {
      this.next();
      this.next('operator');
      return t.v;
    }
    this.fail(t, 'a key and `:`');
  }

  mapLiteral(): Node {
    this.next();
    const entries: Node[] = [];
    if (!this.isOp(this.peek(0), '}')) {
      do {
        if (entries.length) {
          this.next('operator');
        }
        // A spread, a shorthand `{name}` or a keyed entry (ADR 0189).
        const t = this.peek(0);
        if (this.isOp(t, '...')) {
          this.next();
          entries.push(
            this.at(t, { k: 'Spread', e: this.nested(() => this.expr()) }),
          );
          continue;
        }
        if (t.t === 'word') {
          const after = this.la2('map-key', 'operator');
          if (this.isOp(after, ',') || this.isOp(after, '}')) {
            const name = this.name('a key');
            entries.push({
              k: 'Entry',
              key: name,
              value: this.at(t, { k: 'Name', name }),
            });
            continue;
          }
        }
        const key = this.mapKey();
        entries.push({
          k: 'Entry',
          key,
          value: this.nested(() => this.expr()),
        });
      } while (this.isOp(this.peek(0, 'operator'), ','));
    }
    this.expectOp('}');
    return { k: 'Map', entries };
  }

  // ---------------------------------------------------------------- Destructuring

  // Optional `is [not] (a|an) Kind`: shared by Handler Clause Shapes (ADR 0171)
  // and function Parameter Shapes (ADR 0192). `is not` parses; the loader
  // refuses it as `negated shape`.
  shapeQualifier(): {
    col: number;
    kind: string;
    line: number;
    neg: boolean;
  } | null {
    if (!this.atOperatorWord('is')) {
      return null;
    }
    const is = this.next('operator');
    let neg = false;
    if (this.atWord('not')) {
      this.next();
      neg = true;
    }
    const a = this.peek(0);
    if (!this.isWord(a, 'a', 'an')) {
      this.fail(a, '`a` or `an` and a kind or Shape name');
    }
    this.next();
    return {
      neg,
      kind: this.kind(),
      line: is.line,
      col: is.col,
    };
  }

  // A scalar Literal: static text, signed number or Quantity, true, false or
  // nothing. Shared by ShapeTerm (ADR 0191) and PatternPrimary.
  scalarLiteral(mode: Mode, kind: 'Literal' | 'ShapeLiteral'): Node | null {
    const t = this.peek(0, mode);
    if (t.t === 'str') {
      this.next(mode);
      return { k: kind, lit: 'text', v: t };
    }
    if (this.isOp(t, '-') || t.t === 'num') {
      const neg = this.isOp(t, '-');
      if (neg) {
        this.next(mode);
      }
      const n = neg ? this.peek(0) : t;
      if (n.t !== 'num') {
        this.fail(n, 'a number');
      }
      this.next(neg ? 'operand' : mode);
      const u = this.peek(0, 'unit');
      const unit =
        u.t === 'unit' || u.t === 'error' ? this.next('unit').v : null;
      return {
        k: kind,
        lit: unit ? 'quantity' : 'number',
        neg,
        v: n.v,
        unit,
      };
    }
    if (this.isWord(t, 'true', 'false')) {
      this.next(mode);
      return { k: kind, lit: 'bool', v: t.v };
    }
    if (this.isWord(t, 'nothing')) {
      this.next(mode);
      return { k: kind, lit: 'nothing', v: t.v };
    }
    return null;
  }

  // A Handler parameter: a pattern, then an optional Clause Shape,
  // `is a Kind` (ADR 0171). `is not a` parses; the loader refuses it.
  headParam(): Node {
    const p = this.pattern();
    const q = this.shapeQualifier();
    return q ? { k: 'ClauseShape', p, ...q } : p;
  }

  pattern(): Node {
    const t = this.peek(0);
    let p = this.at(t, this.patternPrimary());
    if (this.atOperatorWord('as')) {
      this.next('operator');
      p = { k: 'BindAs', p, name: this.name('a name after `as`') };
    }
    return p;
  }

  patternPrimary(): Node {
    const t = this.peek(0);
    if (this.isOp(t, '[')) {
      this.next();
      const items: Node[] = [];
      if (!this.isOp(this.peek(0), ']')) {
        do {
          if (items.length) {
            this.next('operator');
          }
          if (this.isOp(this.peek(0), '...')) {
            this.next();
            const n = this.peek(0);
            items.push({
              k: 'Rest',
              name: this.isName(n) ? this.next().v : null,
            });
          } else {
            items.push(this.pattern());
          }
        } while (this.isOp(this.peek(0, 'operator'), ','));
      }
      this.expectOp(']');
      return { k: 'ListPattern', items };
    }
    if (this.isOp(t, '{')) {
      this.next();
      const entries: Node[] = [];
      if (!this.isOp(this.peek(0), '}')) {
        do {
          if (entries.length) {
            this.next('operator');
          }
          const k = this.peek(0);
          if (
            k.t === 'word' &&
            !this.isOp(this.la2('map-key', 'operator'), ':')
          ) {
            entries.push({
              k: 'Entry',
              key: this.name('a key'),
              value: { k: 'Bind', name: k.v },
            });
          } else {
            entries.push({
              k: 'Entry',
              key: this.mapKey(),
              value: this.pattern(),
            });
          }
        } while (this.isOp(this.peek(0, 'operator'), ','));
      }
      this.expectOp('}');
      return { k: 'MapPattern', entries };
    }
    if (t.t === 'patopen') {
      this.next();
      return this.textPattern();
    }
    if (t.t === 'path') {
      // A Path Pattern: the value there matches the pattern after `is`, or
      // without `is`, the Path only has to exist.
      this.next();
      const path = this.pathLiteral(t);
      if (!this.atOperatorWord('is')) {
        return { k: 'PathPattern', path, p: null };
      }
      this.next('operator');
      return { k: 'PathPattern', path, p: this.pattern() };
    }
    if (t.t === 'binopen') {
      this.next();
      return this.binaryPattern();
    }
    if (this.isOp(t, '^')) {
      this.next();
      return { k: 'Pin', name: this.name() };
    }
    const lit = this.scalarLiteral('operand', 'Literal');
    if (lit) {
      return lit;
    }
    if (this.isWord(t, '_')) {
      this.next();
      return { k: 'Wildcard' };
    }
    if (this.isName(t)) {
      this.next();
      return { k: 'Bind', name: t.v };
    }
    this.reservedName(t, 'a variable');
    this.fail(t, 'a pattern');
  }

  // ---------------------------------------------------------------- Text Patterns

  textPattern(): Node {
    const els: Node[] = [];
    if (this.peek(0, 'pattern').t !== 'patclose') {
      els.push(this.patAlt());
      while (this.isOp(this.peek(0, 'pattern'), ',')) {
        this.next('pattern');
        els.push(this.patAlt());
      }
    }
    const c = this.peek(0, 'pattern');
    if (c.t !== 'patclose') {
      this.fail(c, '`,` or `>`');
    }
    this.next('pattern');
    return { k: 'TextPattern', els };
  }

  patAlt(): Node {
    let l = this.patPost();
    while (this.isWord(this.peek(0, 'pattern'), 'or')) {
      this.next('pattern');
      l = { k: 'or', l, r: this.patPost() };
    }
    return l;
  }

  patPost(): Node {
    let e = this.patAtom();
    for (;;) {
      const t = this.peek(0, 'pattern');
      if (this.isWord(t, 'as')) {
        this.next('pattern');
        e = { k: 'as', e, type: this.kind('pattern') };
      } else if (this.isWord(t, 'lazily')) {
        this.next('pattern');
        e = { k: 'lazily', e };
      } else if (this.ignoringCase('pattern')) {
        e = { k: 'ignoring case', e };
      } else {
        return e;
      }
    }
  }

  patAtom(): Node {
    const t = this.peek(0, 'pattern');
    if (t.t === 'str') {
      this.next('pattern');
      return { k: 'Text', v: t.v };
    }
    if (t.t === 'num') {
      this.next('pattern');
      return { k: 'Count', n: t.v, e: this.patAtom() };
    }
    if (this.isOp(t, '(')) {
      this.next('pattern');
      const els = [this.patAlt()];
      while (this.isOp(this.peek(0, 'pattern'), ',')) {
        this.next('pattern');
        els.push(this.patAlt());
      }
      this.expectOp(')', 'pattern');
      return { k: 'Group', els };
    }
    if (t.t === 'splice') {
      this.next('pattern');
      const hole = t.hole!;
      const inner = new Parser(this.lx.src, this.stats);
      inner.offset = hole.start;
      inner.brackets = ['{'];
      const first = inner.peek(0);
      if (first.pos === hole.end) {
        throw new SyntaxError(
          { ...first, ...this.lx.where(hole.at), pos: hole.at },
          'empty interpolation',
          'empty interpolation',
        );
      }
      const e = inner.expr();
      if (inner.peek(0, 'operator').pos !== hole.end) {
        inner.fail(inner.peek(0, 'operator'), 'end of interpolation');
      }
      return { k: 'Splice', e };
    }
    if (t.t !== 'word') {
      this.fail(t, 'a Text Pattern element');
    }
    const n = this.la2('capture', 'pattern');
    if (this.isOp(n, ':')) {
      if (!this.isName(t)) {
        this.reservedName(t, 'a Capture');
        this.fail(t, 'a Capture name');
      }
      this.next('pattern');
      this.next('pattern');
      return {
        k: 'Capture',
        name: t.v,
        e: this.patAlt(),
        line: t.line,
        col: t.col,
      };
    }
    if (ANCHORS.has(t.v) && this.isWord(n) && ANCHORS.get(t.v)!.has(n.v)) {
      this.site = 'pattern-anchor';
      this.stats.sites.set(
        'pattern-anchor',
        (this.stats.sites.get('pattern-anchor') ?? 0) + 1,
      );
      this.next('pattern');
      this.next('pattern');
      return { k: 'Anchor', v: `${t.v} ${n.v}` };
    }
    if (PAT_CLASSES.has(t.v)) {
      this.next('pattern');
      const c = this.peek(0, 'pattern');
      if (!(this.isWord(c) && PAT_CLASSES.get(t.v)!.has(c.v))) {
        this.fail(c, `\`letter\` or \`letters\` after \`${t.v}\``);
      }
      this.next('pattern');
      return { k: 'Class', v: `${t.v} ${c.v}` };
    }
    if (this.isWord(t, 'one', 'zero')) {
      this.next('pattern');
      this.expectWord('or', 'pattern');
      this.expectWord('more', 'pattern');
      this.expectWord('of', 'pattern');
      return { k: `${t.v} or more of`, e: this.patAtom() };
    }
    if (this.isWord(t, 'optional')) {
      this.next('pattern');
      return { k: 'optional', e: this.patAtom() };
    }
    if (this.isWord(t, 'a', 'an')) {
      this.next('pattern');
      return { k: 'Typed', kind: this.kind('pattern') };
    }
    if (PAT_KEYWORDS.has(t.v)) {
      this.next('pattern');
      return { k: 'Keyword', v: t.v };
    }
    this.fail(
      t,
      'a Text Pattern element, a Capture (`name:`), a group (`(…)`) or a splice (`${…}`)',
    );
  }

  // ---------------------------------------------------------------- Binary Patterns

  binaryPattern(): Node {
    const fields: Node[] = [];
    if (!this.isOp(this.peek(0, 'operator'), '>>')) {
      do {
        if (fields.length) {
          this.next('operator');
        }
        fields.push(this.binaryField());
      } while (this.isOp(this.peek(0, 'operator'), ','));
    }
    this.expectOp('>>');
    return { k: 'BinaryPattern', fields };
  }

  binaryField(): Node {
    const t = this.peek(0);
    return this.at(t, this.binaryFieldAt(t));
  }

  binaryFieldAt(t: Token): Node {
    if (this.isOp(t, '...')) {
      this.next();
      const n = this.peek(0, 'operator');
      const name =
        this.isName(n) && n.v !== 'as' ? this.next('operator').v : null;
      return { k: 'Rest', name, asText: this.asText() };
    }
    if (t.t === 'num' || t.t === 'str') {
      this.next();
      return { k: 'Literal', v: t.v };
    }
    if (
      t.t === 'word' &&
      this.isOp(this.la2('binary-field', 'operator'), ':')
    ) {
      if (!this.isName(t) && t.v !== '_') {
        this.fail(t, 'a field name');
      }
      this.next();
      this.next('operator');
      return { k: 'Field', name: t.v, type: this.binaryType() };
    }
    this.fail(t, 'a Binary Pattern field (`name: type`, a literal or `...`)');
  }

  asText(): boolean {
    if (!this.atOperatorWord('as')) {
      return false;
    }
    this.next('operator');
    this.expectWord('text');
    return true;
  }

  binaryType(): Node {
    const t = this.peek(0);
    if (this.isWord(t) && INT_TYPES.has(t.v)) {
      this.next();
      const o = this.peek(0, 'operator');
      return {
        k: 'Int',
        type: t.v,
        order:
          this.isWord(o) && BYTE_ORDERS.has(o.v)
            ? this.next('operator').v
            : null,
      };
    }
    let size: Node;
    if (t.t === 'num') {
      size = { k: 'Num', v: this.next().v };
    } else if (this.isOp(t, '^')) {
      this.next();
      size = { k: 'Pin', name: this.name() };
    } else if (this.isOp(t, '(')) {
      this.next();
      this.size++;
      try {
        size = this.expr();
      } finally {
        this.size--;
      }
      this.expectOp(')');
    } else if (this.isName(t)) {
      size = { k: 'Name', name: this.next().v };
    } else {
      this.fail(t, 'a field type (`uint16`, `n bytes` or `n bits`)');
    }
    const u = this.peek(0, 'operator');
    if (!(this.isWord(u) && SIZE_UNITS.has(u.v))) {
      this.fail(u, '`bytes` or `bits` after a field size');
    }
    this.next('operator');
    return { k: 'Sized', size, unit: u.v, asText: this.asText() };
  }

  binaryBuild(): Node {
    const fields: Node[] = [];
    // A field starts in operand position, so a nested `<<` opens a build.
    if (!this.isOp(this.peek(0, 'operand'), '>>')) {
      do {
        if (fields.length) {
          this.next('operator');
        }
        this.build++;
        let value: Node;
        try {
          value = this.concat();
        } finally {
          this.build--;
        }
        let type: Node | null = null;
        if (this.atOperatorWord('as')) {
          this.next('operator');
          type = this.binaryType();
        }
        fields.push({ k: 'BuildField', value, type });
      } while (this.isOp(this.peek(0, 'operator'), ','));
    }
    this.expectOp('>>');
    return { k: 'BinaryBuild', fields };
  }
}

export const parse = (
  src: string,
  stats: Stats = newStats(),
): { ast: Node[] | null; error: SyntaxError | null; stats: Stats } => {
  const p = new Parser(src, stats);
  try {
    return { ast: p.source(), error: null, stats };
  } catch (error) {
    if (error instanceof SyntaxError) {
      return { ast: null, error, stats };
    }
    throw error;
  }
};
