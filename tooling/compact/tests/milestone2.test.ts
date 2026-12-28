import { describe, expect, test } from 'bun:test';
import {
  bytes,
  consoleCapability,
  createCore,
  list,
  map,
  num,
  path,
  text,
  type Value,
} from '@northtalk/ts';
import {
  formatDiagnostic,
  mapGeneratedPosition,
  transpile,
} from '../src/index';

const runCompact = (
  source: string,
  options?: {
    readonly args?: readonly Value[];
    readonly filename?: string;
    readonly handler?: string;
  },
) => {
  const filename = options?.filename ?? 'test.nt';
  const result = transpile(source, { filename });
  if (!result.ok) {
    throw new Error(
      `Transpile failed:\n${result.diagnostics.map(d => formatDiagnostic(d)).join('\n')}`,
    );
  }
  const core = createCore();
  const group = core.newGroup({ name: 'test' });
  const said: string[] = [];
  const consoleCap = consoleCapability(
    {
      write: (_call, value) => {
        said.push(value.asText() ?? value.toString());
      },
      read: () => {
        throw new Error('unexpected read');
      },
    },
    { write: { fuel: 0 }, read: { fuel: 0 } },
  );
  group.load({
    name: 'test',
    source: result.source,
    grants: { console: consoleCap.grant('all', undefined) },
    grantsAsUsed: true,
  });
  const handler = options?.handler ?? 'start';
  const args = options?.args ?? (handler === 'start' ? [list()] : []);
  group.script('test')!.deliver({ name: handler, args: [...args] });
  const pump = group.pump(0n);
  const runEnd = pump.reports.find(r => r.kind === 'run end');
  const vars = Object.fromEntries(
    group.inspect().scripts[0]!.vars.map(([k, v]) => [k, v.toString()]),
  );
  return { result, said, pump, runEnd, vars, group };
};

const loadCompactExpectError = (source: string, filename = 'err.nt') => {
  const result = transpile(source, { filename });
  if (!result.ok) {
    throw new Error(
      `Expected transpile ok, got:\n${result.diagnostics.map(d => formatDiagnostic(d)).join('\n')}`,
    );
  }
  const core = createCore();
  const group = core.newGroup({ name: 'test' });
  try {
    group.load({ name: 'test', source: result.source });
  } catch (error) {
    return { error, result };
  }
  throw new Error(`Expected Core load error, generated:\n${result.source}`);
};

describe('Milestone 2: core scripting, bindings, lambdas, branches, ternaries', () => {
  test('runs the basket example and prints 48.150 retaining trailing zero', () => {
    const src = [
      'fn total(items) {',
      '  sum = 0',
      '  for item in items {',
      '    sum += item.price * item.quantity',
      '  }',
      '  return sum > 50 ? sum * 0.9 : sum',
      '}',
      '',
      'on start(args) {',
      '  basket = [',
      '    {price: 12.50, quantity: 3},',
      '    {price: 8.00, quantity: 2},',
      '  ]',
      '  say(total(basket))',
      '}',
      '',
    ].join('\n');

    const { said, runEnd, result } = runCompact(src, { filename: 'basket.nt' });
    expect(runEnd?.kind === 'run end' && runEnd.outcome).toBe('completed');
    expect(said).toEqual(['48.150']);
    // Emits clean idiomatic NorthTalk without unnecessary temporaries.
    expect(result.source).toContain('repeat for each item in items');
    expect(result.source).toContain(
      'return if sum > 50 then sum * 0.9 else sum',
    );
  });

  test('supports state without initialiser, read-before-assignment, and fn defaults', () => {
    const src = [
      'state uninit',
      'state count = 1',
      'const baseTax = 0.2',
      'fn tax(amount, rate = baseTax) {',
      '  return amount * rate',
      '}',
      'fn readBeforeAssign(takeBranch) {',
      '  before = localVal',
      '  if takeBranch {',
      '    localVal = 99',
      '  }',
      '  return [before, localVal]',
      '}',
      'on start(args) {',
      '  say(`${uninit}|${count}|${tax(100)}|${tax(100, 0.1)}`)',
      '  say(readBeforeAssign(false))',
      '  say(readBeforeAssign(true))',
      '}',
      '',
    ].join('\n');

    const { said } = runCompact(src);
    expect(said).toEqual([
      'nothing|1|20.0|10.0',
      '[nothing, nothing]',
      '[nothing, 99]',
    ]);
  });

  test('supports expression, block, zero-arg, single-ident, hoisted, and capturing lambdas', () => {
    const src = [
      'state calls = 0',
      'fn bump() {',
      '  calls += 1',
      '  return 1',
      '}',
      'on start(args) {',
      '  k = 3',
      '  triple = (x) => x * k',
      '  k = 100',
      '  zero = () => 7',
      '  addPair = (a, b) => a + b',
      '  inc = x => x + 1',
      '  blockFn = (n) => {',
      '    calls += n',
      '    return calls * 2',
      '  }',
      '  pickSecond = (xs) => xs[bump()]',
      '  curried = (a) => (b) => a * 10 + b',
      '  iife = ((n) => n + 5)(37)',
      '  add = 10',
      '  useReserved = (x) => x + add',
      '  shadowReserved = (add) => add * 2',
      '  say(`${triple(14)}|${zero()}|${addPair(4, 5)}|${inc(8)}`)',
      '  say(`${blockFn(4)}|${calls}|${pickSecond(["a", "b"])}|${calls}`)',
      '  say(`${curried(4)(2)}|${iife}|${useReserved(5)}|${shadowReserved(5)}`)',
      '}',
      '',
    ].join('\n');

    const { said } = runCompact(src);
    expect(said).toEqual(['42|7|9|9', '8|4|b|5', '42|42|15|10']);
  });

  test('enforces read-only captured locals in lambdas (including reserved local names)', () => {
    const { error } = loadCompactExpectError(
      [
        'on start(args) {',
        '  add = 1',
        '  f = (x) => {',
        '    add = 2',
        '    return add + x',
        '  }',
        '  say(f(1))',
        '}',
        '',
      ].join('\n'),
    );
    expect(String(error)).toContain("can't write");
  });

  test('supports if / else if / else, lazy else-if conditions, and nested ternaries', () => {
    const src = [
      'state log = []',
      'fn probe(tag, val) {',
      '  append tag to log',
      '  return val',
      '}',
      'fn classify(n) {',
      '  if n < 0 {',
      '    return "neg"',
      '  } else if probe("elif", [0, 1][probe("idx", 0)]) == n {',
      '    return "zero"',
      '  } else {',
      '    return "pos"',
      '  }',
      '}',
      'on start(args) {',
      '  say(classify(-5))',
      '  say(log)',
      '  say(classify(0))',
      '  say(log)',
      '  t1 = false ? 1 : true ? 2 : 3',
      '  t2 = nothing ?? false ? "yes" : "no"',
      '  t3 = true ? nothing ?? 42 : 0',
      '  say(`${t1}|${t2}|${t3}`)',
      '}',
      '',
    ].join('\n');

    const { said } = runCompact(src);
    expect(said).toEqual(['neg', '[]', 'zero', '["idx", "elif"]', '2|no|42']);
  });

  test('enforces strict booleans across branches, ternaries, loops, and short-circuit operators', () => {
    const cases = [
      'on go() {\n  if 0 { return 1 }\n  return 0\n}',
      'on go() {\n  if "" { return 1 }\n  return 0\n}',
      'on go() {\n  if nothing { return 1 }\n  return 0\n}',
      'on go() { return 1 ? "a" : "b" }',
      'on go() { return 1 && true }',
      'on go() { return true && 1 }',
      'on go() { return false || 0 }',
      'on go() { return true && [1, 2][0 + 0] }',
      'on go() { return false || [1, 2][0 + 0] }',
      'on go() { while 1 { break } }',
      'on go() { until 0 { break } }',
    ];
    for (const src of cases) {
      const { runEnd } = runCompact(src, { handler: 'go' });
      expect(runEnd?.kind === 'run end' && runEnd.error?.code).toBe(
        'wrong kind',
      );
    }
  });

  test('preserves lazy short-circuiting even when RHS requires hoisting or slicing', () => {
    const src = [
      'state calls = []',
      'fn idx(tag, v) {',
      '  append tag to calls',
      '  return v',
      '}',
      'on start(args) {',
      '  xs = [10, 20, 30]',
      '  a = 0 ?? xs[idx("zero-fallback", 0)]',
      '  b = false ?? xs[idx("false-fallback", 0)]',
      '  c = "" ?? xs[idx("empty-fallback", 0)]',
      '  d = nothing ?? xs[idx("nothing-fallback", 1)]',
      '  e = false && xs[idx("and-skip", 0)] == 10',
      '  f = true && xs[idx("and-run", 0)] == 10',
      '  g = true || xs[idx("or-skip", 0)] == 10',
      '  h = false || xs[idx("or-run", 2)] == 30',
      '  i = true ? 99 : xs[idx("tern-skip", 0)]',
      '  j = false ? xs[idx("tern-skip2", 0)] : xs[0:idx("tern-run", 2)]',
      '  say(`${a}|${b}|${c}|${d}|${e}|${f}|${g}|${h}|${i}|${j}`)',
      '  say(calls)',
      '}',
      '',
    ].join('\n');

    const { said } = runCompact(src);
    expect(said).toEqual([
      '0|false||20|false|true|true|true|99|[10, 20]',
      '["nothing-fallback", "and-run", "or-run", "tern-run"]',
    ]);
  });
});

describe('Milestone 2: collections, spreads, keys, value-preserving writes, append/prepend/delete', () => {
  test('supports spreads, shorthand, in, optional reads, and data.length vs data["length"]', () => {
    const src = [
      'on start(args) {',
      '  tail = [2, 3]',
      '  xs = [1, ...tail, 4]',
      '  name = "Ada"',
      '  base = {a: 1, b: 2}',
      '  merged = {...base, b: 20, name}',
      '  data = {length: 99}',
      '  user = {address: nothing}',
      '  city = user.address?.city ?? "Unknown"',
      '  say(`${xs}|${merged.a},${merged.b},${merged.name}`)',
      '  say(`${data.length}|${data["length"]}|${data?.length}`)',
      '  say(`${city}|${2 in xs}|${"name" in merged}|${5 in 1..10}`)',
      '}',
      '',
    ].join('\n');

    const { said } = runCompact(src);
    expect(said).toEqual([
      '[1, 2, 3, 4]|1,20,Ada',
      '1|99|99',
      'Unknown|true|true|true',
    ]);

    // Writing data.length is rejected as `not a container`; writing data["length"] updates key "length".
    const { error } = loadCompactExpectError(
      'on go() {\n  data = {length: 1}\n  data.length = 2\n}\n',
    );
    expect(String(error)).toContain('not a container');

    const okKeyWrite = runCompact(
      'on go() {\n  data = {length: 1}\n  data["length"] = 99\n  return [data.length, data["length"]]\n}\n',
      { handler: 'go' },
    );
    expect(
      okKeyWrite.runEnd?.kind === 'run end' &&
        okKeyWrite.runEnd.result?.toString(),
    ).toBe('[1, 99]');
  });

  test('preserves value semantics on writes, append, prepend, and delete', () => {
    const src = [
      'on start(args) {',
      '  fruit = ["apple", "pear", "fig"]',
      '  basket = fruit',
      '  basket[0] = "plum"',
      '  xs = [2, 3]',
      '  prepend 1 to xs',
      '  append 4 to xs',
      '  append ...[5, 6] to xs',
      '  prepend ...[-1, 0] to xs',
      '  delete xs[0]',
      '  delete xs[-1]',
      '  m = {a: 1, b: 2, c: 3}',
      '  mCopy = m',
      '  mCopy.b = 20',
      '  delete mCopy.a',
      '  nested = {users: [{tags: ["old"]}]}',
      '  append "vip" to nested.users[0].tags',
      '  prepend "lead" to nested.users[0].tags',
      '  delete nested.users[0].tags[1]',
      '  say(`${fruit[0]}|${basket[0]}`)',
      '  say(xs)',
      '  say(`${m.b}|${mCopy.b}|${"a" in m}|${"a" in mCopy}`)',
      '  say(nested.users[0].tags)',
      '}',
      '',
    ].join('\n');

    const { said } = runCompact(src);
    expect(said).toEqual([
      'apple|plum',
      '[0, 1, 2, 3, 4, 5]',
      '2|20|true|false',
      '["lead", "vip"]',
    ]);
  });

  test('leaves container unchanged on multi-level delete with missing ancestors', () => {
    const src = [
      'on go() {',
      '  m = {}',
      '  delete m["missing"]["inner"]',
      '  delete m.missing[0]',
      '  rows = [[1, 2]]',
      '  delete rows[5][0]',
      '  delete rows[0][0]',
      '  return [m, rows]',
      '}',
      '',
    ].join('\n');

    const { runEnd } = runCompact(src, { handler: 'go' });
    expect(runEnd?.kind === 'run end' && runEnd.result?.toString()).toBe(
      '[{}, [[2]]]',
    );
  });
});

describe('Milestone 2: zero-based subscripts, negative indexes, and end-exclusive slices', () => {
  test('handles lists, grapheme clusters, bytes, integer Ranges, Paths, and maps', () => {
    const src = [
      'fn getAt(x, k) {',
      '  return x[k]',
      '}',
      'fn sliceOf(x, a, b) {',
      '  return x[a:b]',
      '}',
      'on check(bVal, pVal) {',
      '  fruit = ["apple", "pear", "fig"]',
      '  cluster = "👨‍👩‍👧‍👦aé"',
      '  rng = 10..12',
      '  m = {length: 99, k: "v"}',
      '  say(`${fruit[0]}|${fruit[-1]}|${fruit[5]}|${fruit[-5]}`)',
      '  say(`${fruit[0:2]}|${fruit[1:]}|${fruit[:-1]}|${fruit[:0]}|${fruit[:]}|${fruit[2:1]}`)',
      '  say(`${fruit[-10:2]}|${fruit[1:100]}|${fruit[10:20]}|${fruit[-10:-5]}`)',
      '  say(`${cluster[0]}|${cluster[-1]}|${cluster[5]}|${cluster[0:2]}|${cluster[1:]}|${cluster[2:1]}`)',
      '  say(`${getAt(bVal, 0)}|${getAt(bVal, -1)}|${getAt(bVal, 9)}|${sliceOf(bVal, 0, 2)}|${sliceOf(bVal, 2, 2)}` )',
      '  say(`${(10..12)[0]}|${rng[-1]}|${rng[5]}|${(10..15)[1:4]}|${(5..4)[0:1]}`)',
      '  say(`${getAt(pVal, 0)}|${getAt(pVal, -1)}|${sliceOf(pVal, 0, 2)}|${sliceOf(pVal, 2, 1)}` )',
      '  say(`${getAt(m, "length")}|${getAt(m, "missing")}`)',
      '  pad = [1, 2]',
      '  pad[3] = 9',
      '  say(pad)',
      '  bMut = bVal',
      '  bMut[1] = 0x5A',
      '  delete bMut[0]',
      '  say(`${bVal}|${bMut}`)',
      '}',
      '',
    ].join('\n');

    const { said } = runCompact(src, {
      handler: 'check',
      args: [bytes(new Uint8Array([0x41, 0x42, 0x43])), path(['a', 'b', 'c'])],
    });
    expect(said).toEqual([
      'apple|fig|nothing|nothing',
      '["apple", "pear"]|["pear", "fig"]|["apple", "pear"]|[]|["apple", "pear", "fig"]|[]',
      '["apple", "pear"]|["pear", "fig"]|[]|[]',
      '👨‍👩‍👧‍👦|é||👨‍👩‍👧‍👦a|aé|',
      '65|67|nothing|<<0x41, 0x42>>|<<>>',
      '10|12|nothing|[11, 12, 13]|[]',
      'a|c|/a/b|/',
      '99|nothing',
      '[1, 2, nothing, 9]',
      '<<0x41, 0x42, 0x43>>|<<0x5A, 0x43>>',
    ]);
  });

  test('handles decimal integer indexes (0.0 / 1.0) and rejects invalid keys, bounds, and character OOB writes', () => {
    const ok = runCompact(
      'on go(x) {\n  return [x[0.0], x[1.0], x[0x01]]\n}\n',
      { handler: 'go', args: [list(text('a'), text('b'))] },
    );
    expect(ok.runEnd?.kind === 'run end' && ok.runEnd.result?.toString()).toBe(
      '["a", "b", "b"]',
    );

    const errorCases: readonly [string, string][] = [
      ['on go() {\n  xs = ["a"]\n  return xs["0"]\n}', 'wrong kind'],
      ['on go() {\n  xs = ["a"]\n  return xs[0.5]\n}', 'wrong kind'],
      ['on go() {\n  m = {a: 1}\n  return m[0]\n}', 'wrong kind'],
      ['on go() {\n  m = {a: 1}\n  return m[0:1]\n}', 'wrong kind'],
      ['on go() {\n  m = {a: 1}\n  return m[0:0]\n}', 'wrong kind'],
      ['on go() {\n  xs = [1, 2]\n  return xs["0":1]\n}', 'wrong kind'],
      ['on go() {\n  xs = [1, 2]\n  return xs[0:1.5]\n}', 'wrong kind'],
      ['on go() {\n  s = "abc"\n  s[3] = "x"\n  return s\n}', 'out of range'],
      [
        'on go() {\n  xs = [1, 2]\n  xs[-3] = 9\n  return xs\n}',
        'out of range',
      ],
      ['on go() {\n  r = 1..3\n  r[0] = 9\n  return r\n}', 'wrong kind'],
    ];

    for (const [src, code] of errorCases) {
      const { runEnd } = runCompact(src, { handler: 'go' });
      expect(runEnd?.kind === 'run end' && runEnd.error?.code).toBe(code);
    }
  });
});

describe('Milestone 2: effectful nested writes, order, failures, and hygiene', () => {
  test('evaluates rows[getRow()][getColumn()] = calculate() once left-to-right and preserves one root update', () => {
    const src = [
      'state log = []',
      'state rows = [[1, 2], [3, 4]]',
      'fn getRow() {',
      '  append "row" to log',
      '  return 1',
      '}',
      'fn getColumn() {',
      '  append "column" to log',
      '  return 0',
      '}',
      'fn calculate() {',
      '  append "value" to log',
      '  return 42',
      '}',
      'on start(args) {',
      '  rows[getRow()][getColumn()] = calculate()',
      '  say(log)',
      '  say(rows)',
      '}',
      '',
    ].join('\n');

    const { said } = runCompact(src);
    expect(said).toEqual(['["row", "column", "value"]', '[[1, 2], [42, 4]]']);
  });

  test('aborts early on operand failure and leaves root unchanged on write failure', () => {
    const failRow = runCompact(
      [
        'state log = []',
        'state rows = [[1]]',
        'fn getRow() { append "row" to log\n throw "row-fail" }',
        'fn getColumn() { append "column" to log\n return 0 }',
        'fn calculate() { append "value" to log\n return 42 }',
        'on start(args) { rows[getRow()][getColumn()] = calculate() }',
        '',
      ].join('\n'),
    );
    expect(
      failRow.runEnd?.kind === 'run end' && failRow.runEnd.error?.code,
    ).toBe('row-fail');
    expect(failRow.vars.log).toBe('["row"]');
    expect(failRow.vars.rows).toBe('[[1]]');

    const failCol = runCompact(
      [
        'state log = []',
        'state rows = [[1]]',
        'fn getRow() { append "row" to log\n return 0 }',
        'fn getColumn() { append "column" to log\n throw "col-fail" }',
        'fn calculate() { append "value" to log\n return 42 }',
        'on start(args) { rows[getRow()][getColumn()] = calculate() }',
        '',
      ].join('\n'),
    );
    expect(
      failCol.runEnd?.kind === 'run end' && failCol.runEnd.error?.code,
    ).toBe('col-fail');
    expect(failCol.vars.log).toBe('["row", "column"]');
    expect(failCol.vars.rows).toBe('[[1]]');

    const failVal = runCompact(
      [
        'state log = []',
        'state rows = [[1]]',
        'fn getRow() { append "row" to log\n return 0 }',
        'fn getColumn() { append "column" to log\n return 0 }',
        'fn calculate() { append "value" to log\n throw "val-fail" }',
        'on start(args) { rows[getRow()][getColumn()] = calculate() }',
        '',
      ].join('\n'),
    );
    expect(
      failVal.runEnd?.kind === 'run end' && failVal.runEnd.error?.code,
    ).toBe('val-fail');
    expect(failVal.vars.log).toBe('["row", "column", "value"]');
    expect(failVal.vars.rows).toBe('[[1]]');

    // Write failure (character OOB inside nested list) leaves root unchanged.
    const failWrite = runCompact(
      ['state rows = ["ab"]', 'on start(args) { rows[0][5] = "Z" }', ''].join(
        '\n',
      ),
    );
    expect(
      failWrite.runEnd?.kind === 'run end' && failWrite.runEnd.error?.code,
    ).toBe('out of range');
    expect(failWrite.vars.rows).toBe('["ab"]');
  });

  test('proves generated temporaries and renamed locals never capture user _nt_* names', () => {
    const src = [
      'fn idx() { return 0 }',
      'on start(args) {',
      '  _nt_key_0 = "u-key"',
      '  _nt_val_1 = "u-val"',
      '  _nt_w_2 = "u-w"',
      '  _nt_sc_0 = "u-sc"',
      '  _nt_slice_0 = "u-slice"',
      '  _nt_i_0 = "u-i"',
      '  _nt_add = "u-add"',
      '  add = [[10]]',
      '  add[idx()][idx()] = 99',
      '  s = [1, 2, 3][0:2]',
      '  v = nothing ?? [7][idx()]',
      '  for put, x in s {',
      '    last = put',
      '  }',
      '  say(`${_nt_key_0}|${_nt_val_1}|${_nt_w_2}|${_nt_sc_0}|${_nt_slice_0}|${_nt_i_0}|${_nt_add}`)',
      '  say(`${add}|${s}|${v}|${last}`)',
      '}',
      '',
    ].join('\n');

    const { said } = runCompact(src);
    expect(said).toEqual([
      'u-key|u-val|u-w|u-sc|u-slice|u-i|u-add',
      '[[99]]|[1, 2]|7|1',
    ]);
  });
});

describe('Milestone 2: loops, paired iteration, counting, snapshots, ranges, and steps', () => {
  test('exercises paired zero-based iteration, one-based counting, empty input, and break', () => {
    const src = [
      'on start(args) {',
      '  out = []',
      '  for i, v in ["a", "b", "c"] counting n {',
      '    append `${i}:${n}:${v}` to out',
      '  }',
      '  say(`${out}|after:${i},${n}`)',
      '',
      '  // Empty input leaves indexed binding untouched (nothing) while counting resets to 0.',
      '  for emptyIdx, emptyVal in [] counting emptyCount {',
      '    say("unreachable")',
      '  }',
      '  say(`empty:${emptyIdx},${emptyVal},${emptyCount}`)',
      '',
      '  // Pre-existing indexed binding is preserved on empty input.',
      '  priorIdx = 77',
      '  for priorIdx, x in [] {',
      '    say("unreachable")',
      '  }',
      '  say(`prior:${priorIdx}`)',
      '',
      '  // Break preserves the index and count of the pass that broke.',
      '  for bi, bv in [10, 20, 30, 40] counting bn {',
      '    if bv == 30 {',
      '      break',
      '    }',
      '  }',
      '  say(`break:${bi},${bn}`)',
      '}',
      '',
    ].join('\n');

    const { said } = runCompact(src);
    expect(said).toEqual([
      '["0:1:a", "1:2:b", "2:3:c"]|after:2,3',
      'empty:nothing,nothing,0',
      'prior:77',
      'break:2,3',
    ]);
  });

  test('exercises map entry iteration, snapshot semantics, inclusive ranges, signed steps, and all loop forms', () => {
    const src = [
      'on start(args) {',
      '  // Map entry destructuring in insertion order.',
      '  settings = {theme: "dark", tab: 2}',
      '  pairs = []',
      '  for idx, {key, value} in settings {',
      '    append `${idx}:${key}=${value}` to pairs',
      '  }',
      '  say(pairs)',
      '',
      '  // Snapshot iteration: mutating xs inside the loop does not alter the walk.',
      '  xs = [1, 2, 3]',
      '  walked = []',
      '  for item in xs {',
      '    append item to walked',
      '    append item * 10 to xs',
      '  }',
      '  say(`${walked}|${xs}`)',
      '',
      '  // Inclusive range and signed negative step.',
      '  down = []',
      '  for stepIdx, val in 10..1 by -2 {',
      '    append [stepIdx, val] to down',
      '  }',
      '  say(down)',
      '',
      '  // Step pointing away runs zero passes.',
      '  for awayIdx, val in 1..5 by -1 counting awayN {',
      '    say("unreachable")',
      '  }',
      '  say(`${awayIdx}|${awayN}`)',
      '',
      '  // repeat, while (including hoisted condition), until, loop, continue, break.',
      '  acc = 0',
      '  repeat 4 counting rn {',
      '    if rn == 2 {',
      '      continue',
      '    }',
      '    acc += rn',
      '  }',
      '  w = 0',
      '  nums = [3, 4, 0, 9]',
      '  while w < nums.length && nums[w + 0] > 0 counting wn {',
      '    w += 1',
      '  }',
      '  u = 0',
      '  until u == 3 {',
      '    u += 1',
      '  }',
      '  l = 0',
      '  loop counting ln {',
      '    l += ln',
      '    if ln == 3 {',
      '      break',
      '    }',
      '  }',
      '  say(`${acc}|${w},${wn}|${u}|${l}`)',
      '}',
      '',
    ].join('\n');

    const { said } = runCompact(src);
    expect(said).toEqual([
      '["0:theme=dark", "1:tab=2"]',
      '[1, 2, 3]|[1, 2, 3, 10, 20, 30]',
      '[[0, 10], [1, 8], [2, 6], [3, 4], [4, 2]]',
      'nothing|0',
      '8|2,2|3|6',
    ]);

    // Step of 0 raises `out of domain`.
    const zeroStep = runCompact('on go() { for x in 1..5 by 0 { say(x) } }', {
      handler: 'go',
    });
    expect(
      zeroStep.runEnd?.kind === 'run end' && zeroStep.runEnd.error?.code,
    ).toBe('out of domain');
  });

  test('maps runtime errors inside loops, slices, and nested writes back to authored positions', () => {
    const src = [
      'on start(args) {',
      '  rows = ["ab"]',
      '  rows[0][5] = "Z"',
      '}',
      '',
    ].join('\n');

    const { result, runEnd } = runCompact(src, { filename: 'oob.nt' });
    expect(runEnd?.kind === 'run end' && runEnd.error?.code).toBe(
      'out of range',
    );
    const at = runEnd?.kind === 'run end' ? runEnd.at : undefined;
    expect(at).toBeDefined();
    if (at) {
      const mapped = mapGeneratedPosition(result.map, at.line, at.col);
      expect(mapped?.line).toBe(3);
      expect(mapped?.filename).toBe('oob.nt');
    }
  });
});

describe('Milestone 2: semantic edge cases and hygiene regressions', () => {
  test('guards sequence subscripts against Range values on reads, writes, and deletes', () => {
    const cases = [
      'on go() {\n  xs = [1, 2, 3]\n  k = 1..2\n  return xs[k]\n}\n',
      'on go() {\n  xs = [1, 2, 3]\n  return xs[1..2]\n}\n',
      'on go() {\n  xs = [1, 2, 3]\n  k = 1..2\n  xs[k] = [8]\n  return xs\n}\n',
      'on go() {\n  xs = [1, 2, 3]\n  k = 1..2\n  delete xs[k]\n  return xs\n}\n',
      'fn pick(xs, k) {\n  return xs[k]\n}\non go() {\n  return pick([1, 2, 3], 1..2)\n}\n',
      'fn poke(xs, k) {\n  xs[k] = [8]\n  return xs\n}\non go() {\n  return poke([1, 2, 3], 1..2)\n}\n',
      'fn dropAt(xs, k) {\n  delete xs[k]\n  return xs\n}\non go() {\n  return dropAt([1, 2, 3], 1..2)\n}\n',
      'on go() {\n  m = {a: 1}\n  k = 1..2\n  return m[k]\n}\n',
    ];
    for (const src of cases) {
      const { runEnd } = runCompact(src, { handler: 'go' });
      expect(runEnd?.kind === 'run end' && runEnd.error?.code).toBe(
        'wrong kind',
      );
    }
  });

  test('dispatches `on start(msg)` dynamically across text, map, and list arguments', () => {
    const writeText = runCompact(
      'on start(x) {\n  x[0] = "Q"\n  return x\n}\n',
      { handler: 'start', args: [text('fast,pan')] },
    );
    expect(
      writeText.runEnd?.kind === 'run end' &&
        writeText.runEnd.result?.toString(),
    ).toBe('"Qast,pan"');

    const readText = runCompact(
      'on start(msg) {\n  return [msg[0], msg[0:2]]\n}\n',
      { handler: 'start', args: [text('hello')] },
    );
    expect(
      readText.runEnd?.kind === 'run end' && readText.runEnd.result?.toString(),
    ).toBe('["h", "he"]');

    const readMap = runCompact('on start(msg) {\n  return msg["a"]\n}\n', {
      handler: 'start',
      args: [map([['a', num(1)]])],
    });
    expect(
      readMap.runEnd?.kind === 'run end' && readMap.runEnd.result?.toString(),
    ).toBe('1');
  });

  test('uses unshadowable kind tests even when user code defines local or public `kindOf`', () => {
    const localShadow = runCompact(
      [
        'state xs = [1]',
        'fn first(v) {',
        '  kindOf = "any"',
        '  return v[0]',
        '}',
        'on go() {',
        '  kindOf = 42',
        '  xs[0] = 8',
        '  return [first("hello"), xs[0]]',
        '}',
        '',
      ].join('\n'),
      { handler: 'go' },
    );
    expect(
      localShadow.runEnd?.kind === 'run end' &&
        localShadow.runEnd.result?.toString(),
    ).toBe('["h", 8]');

    const fnShadow = runCompact(
      [
        'fn kindOf(x) {',
        '  return "mine"',
        '}',
        'fn first(v) {',
        '  return [v[0], v[0:2]]',
        '}',
        'on go() {',
        '  return first("hello")',
        '}',
        '',
      ].join('\n'),
      { handler: 'go' },
    );
    expect(
      fnShadow.runEnd?.kind === 'run end' && fnShadow.runEnd.result?.toString(),
    ).toBe('["h", "he"]');
  });

  test('snapshots mutable state callees and validates earlier spreads before hoisted entries', () => {
    const mutableCallee = runCompact(
      [
        'state cb = nothing',
        'fn tweak() {',
        '  cb = x => 42',
        '  return 0',
        '}',
        'on go() {',
        '  cb = x => 1',
        '  return cb([0][tweak()])',
        '}',
        '',
      ].join('\n'),
      { handler: 'go' },
    );
    expect(
      mutableCallee.runEnd?.kind === 'run end' &&
        mutableCallee.runEnd.result?.toString(),
    ).toBe('1');

    const badListSpread = runCompact(
      'fn tweak() {\n  throw "later"\n}\non go() {\n  return [...1, [0][tweak()]]\n}\n',
      { handler: 'go' },
    );
    expect(
      badListSpread.runEnd?.kind === 'run end' &&
        badListSpread.runEnd.error?.code,
    ).toBe('wrong kind');

    const badMapSpread = runCompact(
      'fn tweak() {\n  throw "later"\n}\non go() {\n  return {...1, k: [0][tweak()]}\n}\n',
      { handler: 'go' },
    );
    expect(
      badMapSpread.runEnd?.kind === 'run end' &&
        badMapSpread.runEnd.error?.code,
    ).toBe('wrong kind');
  });

  test('resets counting before preparing loop heads, shadows paired loop indexes in lambdas, and handles repeat(forever)', () => {
    const countingReset = runCompact(
      [
        'on go() {',
        '  n = 1',
        '  for x in [7, 8][n:] counting n {',
        '    y = x',
        '  }',
        '  m = 1',
        '  total = 0',
        '  repeat [2, 3][m] counting m {',
        '    total += 1',
        '  }',
        '  s = 1',
        '  steps = []',
        '  for v in 1..3 by [1, 2][s] counting s {',
        '    append v to steps',
        '  }',
        '  return [n, total, m, steps, s]',
        '}',
        '',
      ].join('\n'),
      { handler: 'go' },
    );
    expect(
      countingReset.runEnd?.kind === 'run end' &&
        countingReset.runEnd.result?.toString(),
    ).toBe('[2, 2, 2, [1, 2, 3], 3]');

    const lambdaShadow = runCompact(
      [
        'on go() {',
        '  i = 42',
        '  f = () => {',
        '    for i, x in [2] {}',
        '    return i',
        '  }',
        '  return [f(), i]',
        '}',
        '',
      ].join('\n'),
      { handler: 'go' },
    );
    expect(
      lambdaShadow.runEnd?.kind === 'run end' &&
        lambdaShadow.runEnd.result?.toString(),
    ).toBe('[0, 42]');

    const repeatForeverLocal = runCompact(
      [
        'on go() {',
        '  forever = 3',
        '  s = 0',
        '  repeat forever {',
        '    s += 1',
        '  }',
        '  return s',
        '}',
        '',
      ].join('\n'),
      { handler: 'go' },
    );
    expect(
      repeatForeverLocal.runEnd?.kind === 'run end' &&
        repeatForeverLocal.runEnd.result?.toString(),
    ).toBe('3');
  });

  test('keeps compound assignment target-read timing uniform on mutable state variables', () => {
    const res = runCompact(
      [
        'state t = 1',
        'fn two() {',
        '  t = 10',
        '  return 2',
        '}',
        'fn bump() {',
        '  t = 10',
        '  return [2]',
        '}',
        'on go() {',
        '  t = 1',
        '  t *= two()',
        '  a = t',
        '  t = 1',
        '  t *= bump()[0]',
        '  b = t',
        '  t = 1',
        '  t += two()',
        '  c = t',
        '  t = 1',
        '  t /= two()',
        '  d = t',
        '  return [a, b, c, d]',
        '}',
        '',
      ].join('\n'),
      { handler: 'go' },
    );
    expect(
      res.runEnd?.kind === 'run end' && res.runEnd.result?.toString(),
    ).toBe('[20, 20, 12, 5]');
  });

  test('transpiles multiple dynamic nested writes within default output limits and runs GRAMMAR.md example', () => {
    const mul = runCompact(
      [
        'fn mul(a, b, c, i, j, k) {',
        '  c[i][j] += a[i][k] * b[k][j]',
        '  c[i][j] += a[i][k] * b[k][j]',
        '  c[i][j] += a[i][k] * b[k][j]',
        '  return c',
        '}',
        'on go() {',
        '  return mul([[2]], [[3]], [[1]], 0, 0, 0)',
        '}',
        '',
      ].join('\n'),
      { handler: 'go' },
    );
    expect(
      mul.runEnd?.kind === 'run end' && mul.runEnd.result?.toString(),
    ).toBe('[[19]]');

    const grammarExample = runCompact(
      [
        'state log = []',
        'state rows = [[1, 2], [3, 4]]',
        'fn getRow() {',
        '  append "row" to log',
        '  return 1',
        '}',
        'fn getColumn() {',
        '  append "column" to log',
        '  return 0',
        '}',
        'fn calculate() {',
        '  append "value" to log',
        '  return 42',
        '}',
        'on start(args) {',
        '  rows[getRow()][getColumn()] = calculate()',
        '  scale = (n) => n * 2',
        '  for i, row in rows counting n {',
        '    say(`${i}/${n}: ${scale(row[0:1][0])}`)',
        '  }',
        '}',
        '',
      ].join('\n'),
    );
    expect(grammarExample.said).toEqual(['0/1: 2', '1/2: 84']);
  });
});
