// Milestone 4 integration and dual-Core parity tests (#2668):
// 1. `match` & `let` destructuring (ordered branches, `where`, aliases, rest,
//    wildcards, `contains`, `ignoring case`, guard-failure binding isolation).
// 2. Filtered comprehensions & statement `collecting` (skipped passes, early
//    exits, partial results after errors, lazy-branch comprehension isolation).
// 3. Zero-based chunk selectors, chunk slices, `delimited by`, nested writes,
//    padding (`chunk-write-padding`), whitespace preservation, evaluation order,
//    single root update, and parsing disambiguation.
// 4. One-based Path Literals, `at` access/writes/deletes, Path patterns,
//    `pointerPath` agreement, empty `1..0` -> `[0:0]` conversion, absent
//    captures, and Unicode grapheme boundaries.
// 5. Prototype explicit zero-based search and match-bound helpers
//    (`findIndex`, `findOffset`, `findLastOffset`, `matchSliceBounds`,
//    `matchSlice`) usable from both `.nt` and `.talk` without editing stdlib.toml.
// 6. Text patterns (`<...>`, `matches`, `every match of`, `replace` stmt & expr),
//    attached/spaced quantities, compound Units, `as` conversions, and exponents.
// 7. Paired fixtures on TS and Zig WASM Cores, source-mapped failures, Fuel
//    cost measurements, and adapted corpus cases.
import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import type { Core, Report, Value } from '@northtalk/ts';
// eslint-disable-next-line import-x/no-namespace -- dual-Core harness takes the whole package.
import * as tsCore from '@northtalk/ts';
// eslint-disable-next-line import-x/no-namespace -- dual-Core harness takes the whole package.
import * as wasmCore from '@northtalk/ts/wasm';
import { artifact } from '../../../impl/ts/tests/reactor-artifact';
import {
  formatDiagnostic,
  mapGeneratedPosition,
  transpile,
  ZERO_BASED_HELPERS_COMPACT,
  type CompactSourceMap,
} from '../src/index';

type NorthTalkPkg = {
  readonly bytes: typeof tsCore.bytes;
  createCore(o?: { wasm?: unknown }): Core | Promise<Core>;
  readonly list: typeof tsCore.list;
  readonly map: typeof tsCore.map;
  readonly nothing: typeof tsCore.nothing;
  readonly num: typeof tsCore.num;
  readonly shape: typeof tsCore.shape;
  readonly text: typeof tsCore.text;
};

const wasmPath = artifact;
const hasWasm = existsSync(wasmPath);
const wasmUrl = hasWasm ? pathToFileURL(wasmPath) : undefined;

const isLoadError = (error: unknown): error is tsCore.LoadError =>
  typeof error === 'object' &&
  error !== null &&
  'diagnostics' in error &&
  Array.isArray((error as { diagnostics: unknown }).diagnostics);

const mustTranspile = (
  source: string,
  filename: string,
): { readonly map: CompactSourceMap; readonly source: string } => {
  const res = transpile(source, { filename });
  if (!res.ok) {
    throw new Error(
      `Transpile failed for ${filename}:\n${res.diagnostics.map(d => formatDiagnostic(d)).join('\n')}`,
    );
  }
  return { source: res.source, map: res.map };
};

const makeCore = async (nt: NorthTalkPkg, useWasm: boolean): Promise<Core> =>
  nt.createCore(useWasm ? { wasm: wasmUrl } : undefined);

const makeConsole = (core: Core, nt: NorthTalkPkg, said: string[]) =>
  core.defineCapability<undefined>()('console', {
    write: {
      mode: 'fire-and-forget',
      args: [nt.shape.any],
      cost: { fuel: 0 },
      fire: (_call, value) => {
        said.push(value.asText() ?? value.toString());
      },
    },
    read: {
      mode: 'suspending',
      args: [],
      result: nt.shape.text,
      cost: { fuel: 0 },
      start: () => {
        throw new Error('unexpected read');
      },
    },
  });

type RunOutcome = {
  readonly alloc: number;
  readonly errorCode?: string;
  readonly errorLoc?: { readonly col: number; readonly line: number };
  readonly fuel: number;
  readonly outcome?: string;
  readonly reports: readonly Report[];
  readonly result?: string;
  readonly said: readonly string[];
  readonly trace: readonly string[];
  readonly vars: Readonly<Record<string, string>>;
};

const runSource = async (
  nt: NorthTalkPkg,
  useWasm: boolean,
  source: string,
  message = 'go',
  args: readonly Value[] = [],
  libraries: readonly { readonly name: string; readonly source: string }[] = [],
): Promise<RunOutcome> => {
  const core = await makeCore(nt, useWasm);
  const said: string[] = [];
  const trace: string[] = [];
  const consoleCap = makeConsole(core, nt, said);
  const group = core.newGroup({
    name: 'm4',
    trace: line => trace.push(line),
  });
  const compiledLibs = [];
  for (const lib of libraries) {
    const compiled = core.compileLibrary(
      { name: lib.name, version: '1', source: lib.source },
      compiledLibs,
    );
    group.addLibrary(compiled);
    compiledLibs.push(compiled);
  }
  const script = group.load({
    name: 'main',
    source,
    grants: { console: consoleCap.grant('all', undefined) },
  });
  script.deliver({ name: message, args: [...args] });
  const pump = group.pump(0n);
  const vars: Record<string, string> = {};
  const inspected = group.inspect().scripts.find(s => s.name === 'main');
  for (const [k, v] of inspected?.vars ?? []) {
    vars[k] = v.toString();
  }
  const runEnd = pump.reports.find(r => r.kind === 'run end');
  const fuel = runEnd?.kind === 'run end' ? runEnd.fuel : 0;
  const alloc = runEnd?.kind === 'run end' ? runEnd.alloc : 0;
  return {
    said,
    trace,
    vars,
    fuel,
    alloc,
    reports: pump.reports,
    outcome: runEnd?.kind === 'run end' ? runEnd.outcome : undefined,
    result:
      runEnd?.kind === 'run end' && runEnd.result !== undefined
        ? runEnd.result.toString()
        : undefined,
    errorCode: runEnd?.kind === 'run end' ? runEnd.error?.code : undefined,
    errorLoc:
      runEnd?.kind === 'run end' && runEnd.at
        ? {
            line: runEnd.at.line,
            col: runEnd.at.col,
          }
        : undefined,
  };
};

const runCompact = async (
  nt: NorthTalkPkg,
  useWasm: boolean,
  compactSource: string,
  filename = 'm4.nt',
  message = 'go',
  args: readonly Value[] = [],
  libraries: readonly { readonly name: string; readonly source: string }[] = [],
): Promise<
  RunOutcome & { readonly map: CompactSourceMap; readonly talkSource: string }
> => {
  const { source, map } = mustTranspile(compactSource, filename);
  const res = await runSource(nt, useWasm, source, message, args, libraries);
  return { ...res, map, talkSource: source };
};

// ---------------------------------------------------------------------------
// 1. `match` & `let` destructuring
// ---------------------------------------------------------------------------

describe('Milestone 4.1: match and let destructuring', () => {
  test('supports ordered branches, destructuring, where guards, aliases, rest, wildcards, contains, ignoring case, and guard-failure isolation', async () => {
    const src = `state log = []

fn classify(val, target) {
  match val {
    ^target => return "pinned"
    [first, ...rest] as whole where first > 10 => {
      return \`big:\${first}:\${rest.length}:\${whole.length}\`
    }
    [first, ..._] => return \`small:\${first}\`
    {kind: "event", payload: {id}} where id > 0 => return \`event:\${id}\`
    {kind: "event"} => return "event:other"
    _ => return "fallback"
  }
}

on go() {
  // Ordered branches & guard-failure binding isolation:
  // outer \`x\` keeps its value when a match arm pattern binds \`x\` but its guard fails.
  x = "outer"
  match [1, 2] {
    [x, y] where x > 5 => append \`wrong:\${x}:\${y}\` to log
    [a, b] => append \`ok:\${x}:\${a}:\${b}\` to log
  }
  append classify(42, 42) to log
  append classify([20, 30, 40], 42) to log
  append classify([3, 4], 42) to log
  append classify({kind: "event", payload: {id: 7}}, 0) to log
  append classify({kind: "event", payload: {id: -1}}, 0) to log
  append classify("other", 0) to log

  // \`contains\` and \`ignoring case\`
  match "Error: CODE-404 not found" ignoring case {
    contains <"code-", num: one or more of digit> => append \`matched:\${num}\` to log
    _ => append "miss" to log
  }

  // \`let\` destructuring
  let {user: {name}, scores: [top, ...others]} = {user: {name: "Ada"}, scores: [99, 88, 77]}
  append \`\${name}:\${top}:\${others.length}\` to log
}
`;
    const res = await runCompact(tsCore, false, src, 'match-let.nt');
    expect(res.outcome).toBe('completed');
    expect(res.vars.log).toBe(
      '["ok:outer:1:2", "pinned", "big:20:2:3", "small:3", "event:7", "event:other", "fallback", "matched:404", "Ada:99:2"]',
    );
  });

  test('maps let no-match runtime failure back to authored .nt position', async () => {
    const src = `on go() {
  data = [1, 2]
  let [a, b, c] = data
  say([a, b, c])
}
`;
    const res = await runCompact(tsCore, false, src, 'let-fail.nt');
    expect(res.outcome).toBe('errored');
    expect(res.errorCode).toBe('no match');
    expect(res.errorLoc).toBeDefined();
    const mapped = mapGeneratedPosition(
      res.map,
      res.errorLoc!.line,
      res.errorLoc!.col,
    );
    expect(mapped?.original.line).toBe(3);
  });
});

// ---------------------------------------------------------------------------
// 2. Filtered comprehensions & statement `collecting`
// ---------------------------------------------------------------------------

describe('Milestone 4.2: filtered comprehensions and statement collecting', () => {
  test('supports comprehensions with filters, steps, paired indexes, map entries, and statement collecting across all loop forms', async () => {
    const src = `state log = []
state sideEffects = 0

fn track(v) {
  sideEffects += 1
  return v * 10
}

on go() {
  // Filtered comprehension with paired 0-based index & step
  evens = [n * 2 for n in 1..6 if n % 2 == 0]
  indexed = [\`\${i}:\${v}\` for i, v in ["a", "b", "c"] if i > 0]
  stepped = [n for n in 1..10 by 3]
  entries = [\`\${k}=\${value}\` for {key: k, value} in {x: 1, y: 2}]
  append [evens, indexed, stepped, entries] to log

  // Statement collecting: skipped passes (corpus/collecting/next-filter)
  for n in 1..5 collecting doubled into xs {
    if n % 2 == 0 {
      continue
    }
    doubled = n * 2
  }
  append xs to log

  // Statement collecting: early exits (corpus/collecting/exit)
  for n in 1..5 collecting n into early {
    if n == 3 {
      break
    }
  }
  loop collecting 4 into foreverVals {
    if foreverVals.length == 2 {
      break
    }
  }
  append [early, foreverVals] to log

  // Zero passes, while, until, repeat
  for n in [] collecting n into emptyRes {}
  w = 0
  while w < 3 collecting w into whileVals {
    w += 1
  }
  u = 0
  until u == 2 collecting u * 10 into untilVals {
    u += 1
  }
  repeat 3 counting step collecting step into repVals {}
  append [emptyRes, whileVals, untilVals, repVals] to log

  // Comprehension inside lazy branches: must NOT evaluate when skipped!
  skippedTernary = false ? [track(x) for x in 1..3] : []
  skippedAnd = false && [track(x) for x in 1..3].length > 0
  skippedDefault = [99] ?? [track(x) for x in 1..3]
  ranDefault = nothing ?? [track(x) for x in 1..2]
  append [skippedTernary, skippedAnd, skippedDefault, ranDefault, sideEffects] to log
}
`;
    const res = await runCompact(tsCore, false, src, 'comp-collect.nt');
    expect(res.outcome).toBe('completed');
    expect(res.vars.log).toBe(
      '[[[4, 8, 12], ["1:b", "2:c"], [1, 4, 7, 10], ["x=1", "y=2"]], [2, 6, 10], [[1, 2], [4, 4]], [[], [1, 2, 3], [10, 20], [1, 2, 3]], [[], false, [99], [10, 20], 2]]',
    );
  });

  test('preserves partial collecting results after an error (adapted corpus/collecting/partial-error)', async () => {
    // Transpile the Compact `for ... collecting 6 / n into xs` loop and wrap the
    // generated loop body inside a `.talk` `try`/`catch` in the same Handler
    // (`try`/`catch` itself is Milestone 5) so we observe `xs` directly alongside
    // `division by zero`, matching `corpus/collecting/partial-error`.
    const loopNt = mustTranspile(
      `on go() {
  for n in [2, 1, 0] collecting 6 / n into xs {
  }
}
`,
      'partial.nt',
    );
    const loopLines = loopNt.source
      .split('\n')
      .filter(line => line !== 'on go' && line !== 'end go' && line.length > 0)
      .map(line => `  ${line}`)
      .join('\n');
    const wrappedTalk = `on go
  try
${loopLines}
  catch e
    return [xs, the code of e]
  end try
end go
`;
    const tsRes = await runSource(tsCore, false, wrappedTalk);
    expect(tsRes.outcome).toBe('completed');
    expect(tsRes.result).toBe('[[3, 6], "division by zero"]');

    if (hasWasm) {
      const zigRes = await runSource(wasmCore, true, wrappedTalk);
      expect(zigRes.outcome).toBe(tsRes.outcome);
      expect(zigRes.result).toBe(tsRes.result);
      expect(zigRes.trace).toEqual(tsRes.trace);
    }
  });
});

// ---------------------------------------------------------------------------
// 3. Zero-based chunks, slices, `delimited by`, nested writes, padding & disambiguation
// ---------------------------------------------------------------------------

describe('Milestone 4.3: zero-based chunks, slices, padding, nested writes, and disambiguation', () => {
  test('matches corpus/text-model/chunk-write-padding exactly with zero-based selectors', async () => {
    const src = `state row
state trailing
state fromEmpty
state semis
state lined

on go() {
  row = "a,b"
  row[item 3] = "e"
  trailing = "a,b,"
  trailing[item 3] = "e"
  fromEmpty = ""
  fromEmpty[item 1] = "e"
  semis = "a"
  semis[item 2 delimited by ";"] = "c"
  lined = "x"
  lined[line 2] = "z"
}
`;
    const res = await runCompact(tsCore, false, src, 'padding.nt');
    expect(res.outcome).toBe('completed');
    expect(res.vars.row).toBe('"a,b,,e"');
    expect(res.vars.trailing).toBe('"a,b,,e"');
    expect(res.vars.fromEmpty).toBe('",e"');
    expect(res.vars.semis).toBe('"a;;c"');
    expect(res.vars.lined).toBe('"x" & newline & newline & "z"');
  });

  test('supports nested chunk reads/writes, chunk slices, whitespace preservation, evaluation order, single root update, and disambiguation', async () => {
    const src = `state log = []
state order = []
state report = "alpha   beta   gamma\\none two three\\nfour five six"

fn getLine() {
  append "L" to order
  return 1
}

fn getWord() {
  append "W" to order
  return 1
}

fn getVal() {
  append "V" to order
  return "TWO"
}

fn item(n) {
  return n
}

on go() {
  // Nested chunk read & whitespace-preserving write
  append report[line 0][word 1] to log
  report[line 0][word 1] = "BETA"
  append report[line 0] to log

  // Effectful evaluation order: line index, then word index, then RHS value
  report[line getLine()][word getWord()] = getVal()
  append [report[line 1], order] to log

  // Chunk slices & negative indexes & delimited by
  sentence = "zero one two three four"
  append [sentence[word 1:4], sentence[word :2], sentence[word -2:], sentence[word -1]] to log
  sentence[word 1:3] = "ONE_TWO"
  append sentence to log
  delete sentence[word -1]
  append sentence to log

  // Out-of-range ancestor delete must NOT pad report!
  beforeDel = report
  delete report[line 9][word 0]
  append report == beforeDel to log

  // Append / prepend / replace on chunk targets
  csv = "a;b;c"
  append "!" to csv[item 1 delimited by ";"]
  prepend ">" to csv[item 1 delimited by ";"]
  append [csv, csv[item 0:2 delimited by ";"]] to log

  // Parsing disambiguation:
  // 1) computed map key \`word\` vs chunk selector \`word 0\`
  word = "k"
  m = {k: "from-map"}
  // 2) computed subtraction \`word - 1\` (space after \`-\`) vs negative chunk \`word -1\`
  idx = 2
  xs = ["p", "q", "r"]
  // 3) function call \`item(1)\` (no space before \`(\`) vs parenthesised chunk index \`item (1)\`
  // 4) ternary \`cond ? s[word 0] : s[word 1]\` vs chunk slice colon
  s = "first second"
  disamb = [
    m[word],
    xs[idx - 1],
    xs[item(1)],
    "a,b,c"[item (1)],
    true ? s[word 0] : s[word 1],
    false ? s[word 0] : s[word 1],
  ]
  append disamb to log
}
`;
    const res = await runCompact(tsCore, false, src, 'chunks.nt');
    expect(res.outcome).toBe('completed');
    expect(res.vars.log).toBe(
      '["beta", "alpha   BETA   gamma", ["one TWO three", ["L", "W", "V"]], ["one two three", "zero one", "three four", "four"], "zero ONE_TWO three four", "zero ONE_TWO three", true, ["a;>b!;c", "a;>b!"], ["from-map", "q", "q", "b", "first", "second"]]',
    );
  });

  test('leaves root unchanged when nested chunk write fails and maps error to authored line', async () => {
    const src = String.raw`state doc = "hello world\nsecond line"

on go() {
  doc[line 0][word 9] = "boom"
}
`;
    const res = await runCompact(tsCore, false, src, 'chunk-fail.nt');
    expect(res.outcome).toBe('errored');
    expect(res.errorCode).toBe('out of range');
    expect(res.vars.doc).toBe('"hello world" & newline & "second line"');
    expect(res.errorLoc).toBeDefined();
    const mapped = mapGeneratedPosition(
      res.map,
      res.errorLoc!.line,
      res.errorLoc!.col,
    );
    expect(mapped?.original.line).toBe(4);
  });
});

// ---------------------------------------------------------------------------
// 4. One-based Path Literals, `at` access/writes/deletes, Path patterns & Unicode
// ---------------------------------------------------------------------------

describe('Milestone 4.4: one-based Paths, at access/writes/deletes, Path patterns, and Unicode', () => {
  test('agrees with pointerPath and supports Path Literals, holes, splices, at writes/deletes, and Path patterns', async () => {
    const src = `use { pointerPath } from json

state log = []
state game = {config: {door: {locked: false}}}

on dock(ship, at bay) {
  append ["dock:at:", ship, bay] to log
}

on dock(ship) {
  append ["dock", ship] to log
}

on go() {
  // Agreement between 1-based Path Literal /users/1/name and 0-based JSON Pointer /users/0/name
  append /users/1/name == pointerPath("/users/0/name") to log
  append / == pointerPath("") to log

  // Access, holes, splices, optional defaults (adapted corpus/paths/access & corpus/nothing-defaults)
  product = {
    title: "T",
    stock: 5,
    price: 10,
    tags: ["a", "b", "c"],
    reviews: [{rating: 3}, {rating: 4, reviewerName: "Bo", gone: nothing}],
  }
  i = 2
  rest = ["reviews", 2, "reviewerName"]
  append [
    product at /reviews/2/reviewerName,
    product at /reviews/\${i}/reviewerName,
    product at /\${...rest},
    product at /missing,
    product at /reviews/9/rating,
    product at /reviews/-1/rating,
    product at /reviews/2/gone/deeper,
    product at /reviews/1/reviewerName ?? "anon",
    (product at /) == product,
    product at /reviews/1/rating as text,
  ] to log

  // Call argument disambiguation: \`call dock(product at /title)\` vs \`call dock(product, at: /title)\`
  call dock(product at /title)
  call dock(product, at: /title)

  // Writes & deletes (adapted corpus/paths/writes)
  product at /reviews/1/rating = 4
  append "!" to product at /title
  prepend ">" to product at /title
  product at /stock += 2
  product at /stock -= 1
  product at /price *= 3
  product at /price /= 2
  product at /tags/5 = "d"
  delete product at /tags/1
  delete product at /nothere
  delete product at /reviews/9/rating
  delete product at /reviews/1/rating
  product at /new = true
  game.config at /door/locked = true
  append [product.title, product.stock, product.price, product.tags, product.reviews[0], product.new, game.config.door.locked] to log

  // Path patterns (adapted corpus/paths/patterns)
  o = {customer: {tier: "gold", name: "Ann"}, lines: [{sku: "x1"}, {sku: "x2"}], refund: nothing}
  match o {
    /customer/tier is 3 => append "three" to log
    /customer/tier is "gold" => append "gold" to log
  }
  match o {
    /missing is nothing => append "missing" to log
    /refund is nothing => append "refund nothing" to log
  }
  match o {
    /nope => append "nope" to log
    /refund => append "refund exists" to log
  }
  match o {
    /lines/\${i}/sku is s as t => append [s, t] to log
  }
  let /customer is {name} = o
  append name to log

  // Unicode grapheme clusters vs code points vs bytes
  sample = "e\u0301 👨‍👩‍👧‍👦 café"
  append [sample[character 0], sample[character 2], sample[word 2]] to log
}
`;
    const res = await runCompact(tsCore, false, src, 'paths.nt');
    expect(res.outcome).toBe('completed');
    expect(res.vars.log).toBe(
      '[true, true, ["Bo", "Bo", "Bo", nothing, nothing, 4, nothing, "anon", true, "3"], ["dock", "T"], ["dock:at:", {title: "T", stock: 5, price: 10, tags: ["a", "b", "c"], reviews: [{rating: 3}, {rating: 4, reviewerName: "Bo", gone: nothing}]}, /title], [">T!", 6, 15, ["b", "c", nothing, "d"], {}, true, true], "gold", "refund nothing", "refund exists", ["x2", "x2"], "Ann", ["é", "👨‍👩‍👧‍👦", "café"]]',
    );
  });

  test('rejects set with path access at transpile time and delete of empty path at load time', () => {
    const badSet = transpile('on go() {\n  set obj at /a = 1\n}\n', {
      filename: 'bad-set.nt',
    });
    expect(badSet.ok).toBe(false);
    if (!badSet.ok) {
      expect(badSet.diagnostics[0]!.code).toBe('not a container');
    }

    const badDelete = mustTranspile(
      'on go() {\n  p = {a: 1}\n  delete p at /\n}\n',
      'bad-del.nt',
    );
    expect(badDelete.source).toContain('delete p at /');
    const core = tsCore.createCore();
    const group = core.newGroup({ name: 'bad-del' });
    let caught: unknown;
    try {
      group.load({ name: 'main', source: badDelete.source });
    } catch (error) {
      caught = error;
    }
    expect(isLoadError(caught)).toBe(true);
    if (isLoadError(caught)) {
      expect(caught.diagnostics[0]!.code).toBe("can't write");
    }
  });
});

// ---------------------------------------------------------------------------
// 5. Prototype explicit zero-based search & match-bound helpers
// ---------------------------------------------------------------------------

describe('Milestone 4.5: prototype zero-based search and match-bound helpers', () => {
  test('works as an ordinary Library from both .nt and .talk without touching stdlib.toml', async () => {
    const helpersTranspiled = mustTranspile(
      ZERO_BASED_HELPERS_COMPACT,
      'zero-helpers.nt',
    );
    const helperLib = { name: 'zeroHelpers', source: helpersTranspiled.source };

    // 1. Called from a Compact `.nt` Script (covering empty 1..0 match, absent capture, and Unicode graphemes).
    const ntCaller = `use { findIndex, findOffset, findLastOffset, matchSliceBounds, matchSlice } from zeroHelpers

state log = []

on go() {
  append findIndex([10, 20, 30], 20) to log
  append findIndex([10, 20, 30], 99) to log
  append findOffset("world", "héllo 👨‍👩‍👧‍👦 world") to log
  append findOffset("z", "abc") to log
  append findLastOffset("ba", "ababa") to log
  append findLastOffset("z", "abc") to log

  // Non-empty match with Unicode graphemes
  sample = "café 42 ok"
  hits = every match of <one or more of digit> in sample
  bounds = matchSliceBounds(hits[0])
  slice = matchSlice(sample, hits[0])
  append [bounds, slice, sample[bounds.start:bounds.end]] to log

  // Empty zero-width match (1-based 1..0 -> safe 0-based {start: 0, end: 0} -> [0:0] == "")
  emptyHits = every match of <text start> in "abc"
  emptyBounds = matchSliceBounds(emptyHits[0])
  emptySlice = matchSlice("abc", emptyHits[0])
  append [emptyBounds, emptySlice, "abc"[emptyBounds.start:emptyBounds.end]] to log

  // Absent match / nothing -> nothing
  append [matchSliceBounds(nothing), matchSlice("abc", nothing)] to log
}
`;
    const ntRes = await runCompact(
      tsCore,
      false,
      ntCaller,
      'helpers-caller.nt',
      'go',
      [],
      [helperLib],
    );
    expect(ntRes.outcome).toBe('completed');
    expect(ntRes.vars.log).toBe(
      '[1, nothing, 8, nothing, 3, nothing, [{start: 5, end: 7}, "42", "42"], [{start: 0, end: 0}, "", ""], [nothing, nothing]]',
    );

    // 2. Called from a traditional `.talk` Script!
    const talkCaller = `use findIndex, findOffset, findLastOffset, matchSliceBounds, matchSlice from zeroHelpers

script variable log = []

on go
  put findIndex([10, 20, 30], 30) after log
  put findOffset("ok", "café ok") after log
  put findLastOffset("ba", "ababa") after log
  put every match of <text start> in "abc" into m
  put matchSliceBounds(item 1 of m) after log
  put matchSlice("abc", item 1 of m) after log
end go
`;
    const talkRes = await runSource(
      tsCore,
      false,
      talkCaller,
      'go',
      [],
      [helperLib],
    );
    expect(talkRes.outcome).toBe('completed');
    expect(talkRes.vars.log).toBe('[2, 5, 3, {start: 0, end: 0}, ""]');
  });
});

// ---------------------------------------------------------------------------
// 6. Text patterns, `replace`, attached/spaced Quantities, compound Units & `as`
// ---------------------------------------------------------------------------

describe('Milestone 4.6: Text patterns, replace, Quantities, compound Units, and as conversions', () => {
  test('supports <...> patterns, matches, every match of, replace stmt & expr, captures, splices, modifiers, and Units/as', async () => {
    const src = `state log = []

on go() {
  // Text patterns: anchors, classes, repetitions, groups, or, captures, splices, modifiers
  prefix = "ID-"
  pat = <text start, \${prefix}, code: 3 digits, optional ("-", lowercase letters)>
  append "ID-123-abc" matches pat to log
  append "id-123" matches pat ignoring case to log
  append "NOPE" matches pat to log

  // Match with absent capture (only bound in the untaken \`or\` branch) -> nothing
  match "ID-999" {
    <text start, "ID-", code: 3 digits as number, ("-", tag: letters) or ""> => {
      append [code, tag, tag ?? "none"] to log
    }
    _ => append "miss" to log
  }

  // every match of
  nums = every match of <one or more of digit> in "a12 b345 c6"
  append [m.text for m in nums] to log

  // replace expression (all & first) + captures + ignoring case
  r1 = replace <d: digits> in "x1 y22" with \`[\${d}]\`
  r2 = replace first <("cat" or "dog") ignoring case> in "CAT and dog" with "pet"
  append [r1, r2] to log

  // replace statement on bare variable, map field, and chunk target
  textVar = "foo 10 bar 20"
  replace <n: digits> in textVar with \`\${n}!\`
  rec = {note: "hi   there"}
  replace <one or more of whitespace> in rec.note with " "
  doc = "line one 1\\nline two 2"
  replace first <digits> in doc[line 1] with "TWO"
  append [textVar, rec.note, doc] to log

  // Attached & spaced quantities, compound Units, as conversions, Unit exponents vs ** power
  dist = 500 mi
  time = 4 hr
  speed = dist / time
  kph = speed as km/hr
  g = 9.81 m/s^2
  freq = 5 1/s
  attached = 100cm + 2m
  powVal = 2 ** 3
  append [
    kph,
    g,
    freq,
    attached as m,
    powVal,
    "42" as number,
    123 as text,
  ] to log
}
`;
    const res = await runCompact(tsCore, false, src, 'patterns-units.nt');
    expect(res.outcome).toBe('completed');
    expect(res.vars.log).toBe(
      '[true, true, false, [999, nothing, "none"], ["12", "345", "6"], ["x[1] y[22]", "pet and dog"], ["foo 10! bar 20!", "hi there", "line one 1" & newline & "line two TWO"], [201.168 km/hr, 9.81 m/s^2, 5 1/s, 3.00 m, 8, 42, "123"]]',
    );
  });
});

// ---------------------------------------------------------------------------
// 7. Paired TS + Zig WASM parity, Fuel overhead measurements & corpus parity
// ---------------------------------------------------------------------------

type PairedFixture = {
  readonly compact: string;
  readonly name: string;
  readonly talk: string;
};

const PAIRED_FIXTURES: readonly PairedFixture[] = [
  {
    name: 'match-and-let',
    talk: `script variable out = []

on go
  put {customer: {tier: "gold", name: "Ann"}, scores: [95, 80, 70]} into o
  let {customer: {name}, scores: [top, ...rest]} be o
  match o
    when /customer/tier is "gold" where top >= 90 then
      put name & ":" & top & ":" & the length of rest after out
    else
      put "other" after out
  end match
end go
`,
    compact: `state out = []

on go() {
  o = {customer: {tier: "gold", name: "Ann"}, scores: [95, 80, 70]}
  let {customer: {name}, scores: [top, ...rest]} = o
  match o {
    /customer/tier is "gold" where top >= 90 => {
      append \`\${name}:\${top}:\${rest.length}\` to out
    }
    _ => append "other" to out
  }
}
`,
  },
  {
    name: 'comprehension-and-collecting',
    talk: `script variable out = []

on go
  repeat for each n in 1..6 collecting n * 2 into evens
    if not (n mod 2 = 0) then next repeat
  end repeat
  repeat for each n in 1..5 collecting n into early
    if n = 3 then exit repeat
  end repeat
  put [evens, early] into out
end go
`,
    compact: `state out = []

on go() {
  evens = [n * 2 for n in 1..6 if n % 2 == 0]
  for n in 1..5 collecting n into early {
    if n == 3 {
      break
    }
  }
  out = [evens, early]
}
`,
  },
  {
    name: 'chunk-write-padding',
    talk: `script variable row
script variable trailing
script variable fromEmpty
script variable semis
script variable lined

on go
  put "a,b" into row
  put "e" into item 4 of row
  put "a,b," into trailing
  put "e" into item 4 of trailing
  put "" into fromEmpty
  put "e" into item 2 of fromEmpty
  put "a" into semis
  put "c" into item 3 of semis delimited by ";"
  put "x" into lined
  put "z" into line 3 of lined
end go
`,
    compact: `state row
state trailing
state fromEmpty
state semis
state lined

on go() {
  row = "a,b"
  row[item 3] = "e"
  trailing = "a,b,"
  trailing[item 3] = "e"
  fromEmpty = ""
  fromEmpty[item 1] = "e"
  semis = "a"
  semis[item 2 delimited by ";"] = "c"
  lined = "x"
  lined[line 2] = "z"
}
`,
  },
  {
    name: 'paths-access-writes-patterns',
    talk: `script variable out = []

on go
  put {title: "T", stock: 5, tags: ["a", "b", "c"], reviews: [{rating: 3}, {rating: 4}]} into p
  put 9 into p at /reviews/1/rating
  add 2 to p at /stock
  delete p at /tags/1
  put p at /reviews/2/rating otherwise 0 into r2
  match p
    when /reviews/1/rating is r then put [p's title, p's stock, p's tags, r, r2] into out
  end match
end go
`,
    compact: `state out = []

on go() {
  p = {title: "T", stock: 5, tags: ["a", "b", "c"], reviews: [{rating: 3}, {rating: 4}]}
  p at /reviews/1/rating = 9
  p at /stock += 2
  delete p at /tags/1
  r2 = p at /reviews/2/rating ?? 0
  match p {
    /reviews/1/rating is r => out = [p.title, p.stock, p.tags, r, r2]
  }
}
`,
  },
  {
    name: 'text-patterns-and-units',
    talk: `script variable out = []

on go
  put "Order #42 and #108" into s
  put every match of <digits> in s into ms
  put replace <d: digits> in s with "[" & d & "]" into replaced
  put (500 mi / 4 hr) as km/hr into speed
  put 9.81 m/s^2 into g
  put [the length of ms, replaced, speed, g] into out
end go
`,
    compact: `state out = []

on go() {
  s = "Order #42 and #108"
  ms = every match of <digits> in s
  replaced = replace <d: digits> in s with \`[\${d}]\`
  speed = (500 mi / 4 hr) as km/hr
  g = 9.81 m/s^2
  out = [ms.length, replaced, speed, g]
}
`,
  },
  {
    name: 'chunk-slices-and-nested-writes',
    talk: `script variable out = []

on go
  put "alpha   beta   gamma" & newline & "one two three" into report
  put "BETA" into word 2 of line 1 of report
  put words 2..3 of line 2 of report into slice
  put [line 1 of report, slice] into out
end go
`,
    compact: String.raw`state out = []

on go() {
  report = "alpha   beta   gamma\none two three"
  report[line 0][word 1] = "BETA"
  slice = report[line 1][word 1:3]
  out = [report[line 0], slice]
}
`,
  },
];

describe('Milestone 4.7: dual-Core parity (TS vs Zig WASM), paired .talk/.nt parity, and Fuel cost measurements', () => {
  for (const fixture of PAIRED_FIXTURES) {
    test(`paired .talk vs .nt and exact TS vs Zig WASM parity: ${fixture.name}`, async () => {
      const talkTs = await runSource(tsCore, false, fixture.talk);
      const compactTs = await runCompact(
        tsCore,
        false,
        fixture.compact,
        `${fixture.name}.nt`,
      );

      expect(talkTs.outcome).toBe('completed');
      expect(compactTs.outcome).toBe('completed');
      expect(compactTs.vars).toEqual(talkTs.vars);
      expect(compactTs.said).toEqual(talkTs.said);

      // Fuel overhead stays bounded and reasonable vs handwritten .talk.
      expect(compactTs.fuel).toBeGreaterThan(0);
      expect(compactTs.fuel).toBeLessThanOrEqual(
        Math.ceil(talkTs.fuel * 2.5) + 50,
      );

      if (hasWasm) {
        const talkZig = await runSource(wasmCore, true, fixture.talk);
        const compactZig = await runCompact(
          wasmCore,
          true,
          fixture.compact,
          `${fixture.name}.nt`,
        );
        expect(talkZig.outcome).toBe(talkTs.outcome);
        expect(talkZig.vars).toEqual(talkTs.vars);
        expect(talkZig.fuel).toBe(talkTs.fuel);
        expect(talkZig.alloc).toBe(talkTs.alloc);
        expect(talkZig.trace).toEqual(talkTs.trace);

        expect(compactZig.outcome).toBe(compactTs.outcome);
        expect(compactZig.vars).toEqual(compactTs.vars);
        expect(compactZig.said).toEqual(compactTs.said);
        expect(compactZig.fuel).toBe(compactTs.fuel);
        expect(compactZig.alloc).toBe(compactTs.alloc);
        expect(compactZig.trace).toEqual(compactTs.trace);
      }
    });
  }

  test('dual-Core TS vs Zig WASM parity on prototype zero-based helpers and Unicode grapheme bounds', async () => {
    const helperLib = {
      name: 'zeroHelpers',
      source: mustTranspile(ZERO_BASED_HELPERS_COMPACT, 'zero-helpers.nt')
        .source,
    };
    const callerSrc = `use { findIndex, findOffset, findLastOffset, matchSliceBounds, matchSlice } from zeroHelpers

state out = []

on go() {
  text = "café 👨‍👩‍👧‍👦 42"
  hits = every match of <digits> in text
  empty = every match of <text start> in text
  out = [
    findIndex(["a", "b", "c"], "b"),
    findOffset("42", text),
    findLastOffset("ba", "ababa"),
    matchSliceBounds(hits[0]),
    matchSlice(text, hits[0]),
    matchSliceBounds(empty[0]),
    matchSlice(text, empty[0]),
    matchSlice(text, nothing),
  ]
}
`;
    const tsRes = await runCompact(
      tsCore,
      false,
      callerSrc,
      'helpers-parity.nt',
      'go',
      [],
      [helperLib],
    );
    expect(tsRes.outcome).toBe('completed');
    expect(tsRes.vars.out).toBe(
      '[1, 7, 3, {start: 7, end: 9}, "42", {start: 0, end: 0}, "", nothing]',
    );

    if (hasWasm) {
      const zigRes = await runCompact(
        wasmCore,
        true,
        callerSrc,
        'helpers-parity.nt',
        'go',
        [],
        [helperLib],
      );
      expect(zigRes.outcome).toBe(tsRes.outcome);
      expect(zigRes.vars).toEqual(tsRes.vars);
      expect(zigRes.fuel).toBe(tsRes.fuel);
      expect(zigRes.alloc).toBe(tsRes.alloc);
      expect(zigRes.trace).toEqual(tsRes.trace);
    }
  });
});

// ---------------------------------------------------------------------------
// 8. PR #2680 review regressions (both TS and Zig WASM Cores)
// ---------------------------------------------------------------------------

const runBothCores = async (
  compactSource: string,
  filename: string,
): Promise<RunOutcome> => {
  const tsRes = await runCompact(tsCore, false, compactSource, filename);
  if (hasWasm) {
    const zigRes = await runCompact(wasmCore, true, compactSource, filename);
    expect(zigRes.outcome).toBe(tsRes.outcome);
    expect(zigRes.errorCode).toBe(tsRes.errorCode);
    expect(zigRes.vars).toEqual(tsRes.vars);
    expect(zigRes.said).toEqual(tsRes.said);
    expect(zigRes.fuel).toBe(tsRes.fuel);
    expect(zigRes.trace).toEqual(tsRes.trace);
  }
  return tsRes;
};

describe('Milestone 4.8: edge-case and review regressions', () => {
  test('protects nested and top-level Path Access (at) in say and call arguments across overloads', async () => {
    const src = `state log = []

on dock(ship) {
  append ["dock", ship] to log
}

on dock(ship, at bay) {
  append ["dock:at:", ship, bay] to log
}

on take(val) {
  append ["take", val] to log
}

on go() {
  p = {a: 3}
  d = {a: "x", n: 1}
  call dock(p at /a == 3)
  call dock(p, at: /a)
  call take(d at /a & "!")
  say(d at /a)
  say("v: " & d at /a)
  say(d at /n + 1)
}
`;
    const res = await runBothCores(src, 'call-arg-at.nt');
    expect(res.outcome).toBe('completed');
    expect(res.vars.log).toBe(
      '[["dock", true], ["dock:at:", {a: 3}, /a], ["take", "x!"]]',
    );
    expect(res.said).toEqual(['x', 'v: x', '2']);
  });

  test('preserves replacement Captures when subject needs hoisting and evaluates pattern splices before target index', async () => {
    const src = `state log = []
state order = []

fn pick() {
  append "pick" to order
  return "bar"
}

fn idx() {
  append "idx" to order
  return 1
}

on go() {
  n = "old"
  r = replace <n: digits> in "123abc"[0:3] with n
  r0 = replace <m: digits> in "456xyz"[0:3] with \`[\${m}]\`
  append [r, r0] to log

  s = "foo bar baz"
  replace <\${pick()}> in s[word idx()] with "X"
  append [s, order] to log

  // Also test parenthesised and member-expression replace patterns.
  o = {p: <"a">}
  t1 = "aba"
  replace (<"a">) in t1 with "Z"
  t2 = "aba"
  replace o.p in t2 with "Q"
  append [t1, t2] to log
}
`;
    const res = await runBothCores(src, 'replace-edge.nt');
    expect(res.outcome).toBe('completed');
    expect(res.vars.log).toBe(
      '[["123", "[456]"], ["foo X baz", ["pick", "idx"]], ["ZbZ", "QbQ"]]',
    );
  });

  test('invalidates known receiver kind on root Path writes (static / and runtime p)', async () => {
    const src = `state out = []

on go() {
  x = [1, 2]
  x at / = "fast,pan"
  y = [1, 2]
  p = /
  y at p = "hello"
  out = [x[0], y[0]]
}
`;
    const res = await runBothCores(src, 'root-path-rebind.nt');
    expect(res.outcome).toBe('completed');
    expect(res.vars.out).toBe('["f", "h"]');
  });

  test('preserves unspaced computed subscripts/slices, member keywords before / or <, adjacent Path comments, and quoted Path keys with quotes/newlines', async () => {
    const src = String.raw`state out = []

on go() {
  word = 2
  item = [0, 1]
  xs = ["a", "b", "c", "d"]
  // Unspaced computed subscripts/slices stay non-chunk expressions.
  sub1 = "ABC DEF"[word-1]
  sub2 = xs[word:4]
  sub3 = xs[item[1]]
  // Spaced chunk selectors still work.
  chk1 = "ABC DEF"[word -1]
  chk2 = "one two three"[word :2]

  // Keyword member names before / and <.
  m = {match: 8}
  divRes = m.match / 2
  ltRes = m.match < 3

  // Adjacent comments after Path literals.
  p1 = /abc//comment
  p2 = /key/*x*/

  // Quoted Path keys containing quote or newline (both read and write).
  q = {"a\"b": 10, "a\nb": 20}
  q at /"a\"b" = 11
  q at /"a\nb" = 22
  out = [sub1, sub2, sub3, chk1, chk2, divRes, ltRes, p1, p2, q at /"a\"b", q at /"a\nb"]
}
`;
    const res = await runBothCores(src, 'lex-parse-edge.nt');
    expect(res.outcome).toBe('completed');
    expect(res.vars.out).toBe(
      '["B", ["c", "d"], "b", "DEF", "one two", 4, false, /abc, /key, 11, 22]',
    );
  });

  test('validates earlier Path segments before later hole preparation, handles empty Range item slice, skips empty slice ancestor delete, and isolates comprehension bindings', async () => {
    // 1. Earlier invalid Path segment (0 -> out of range) must fail before later hole prep (1 / 0 -> division by zero).
    const pathOrderSrc = `on go() {
  p = /\${0}/\${[1][1 / 0]}
  say(p)
}
`;
    const pathRes = await runBothCores(pathOrderSrc, 'path-order.nt');
    expect(pathRes.outcome).toBe('errored');
    expect(pathRes.errorCode).toBe('out of range');

    // 2. Empty item slice on integer Range -> [], empty slice ancestor delete leaves root intact, comprehension bindings stay scoped.
    const miscSrc = `state x = 9
state out = []

on go() {
  rEmpty = (1..3)[item 0:0]
  rOne = (1..3)[item 0:1]
  s = "abc"
  delete s[word 9:10][word 0]
  localX = 9
  comp1 = [localX * 2 for localX in 1..3]
  comp2 = [x + 1 for x in 1..2]
  out = [rEmpty, rOne, s, comp1, localX, comp2, x]
}
`;
    const miscRes = await runBothCores(miscSrc, 'misc-edge.nt');
    expect(miscRes.outcome).toBe('completed');
    expect(miscRes.vars.out).toBe('[[], [1], "abc", [2, 4, 6], 9, [2, 3], 9]');
  });

  test('diagnoses reserved Capture names, non-TextPattern contains arms, and deep Path pattern nesting', () => {
    // Reserved Capture name rejected instead of leaking _nt_end into Match.captures.
    const resCap = transpile(
      'on go() {\n  hits = every match of <end: digits> in "a123"\n  say(hits)\n}\n',
      { filename: 'cap.nt' },
    );
    expect(resCap.ok).toBe(false);
    if (!resCap.ok) {
      expect(resCap.diagnostics[0]!.code).toBe('reserved public name');
    }

    // `contains` in match arm requires a Text Pattern `<...>`.
    const badContains = transpile(
      'on go() {\n  match "ab" {\n    contains "b" => say("t")\n  }\n}\n',
      { filename: 'contains.nt' },
    );
    expect(badContains.ok).toBe(false);
    if (!badContains.ok) {
      expect(badContains.diagnostics[0]!.code).toBe('unexpected token');
    }

    // Nested Path patterns obey `limits.maxDepth`.
    const deepPathPat = `on go() {\n  let ${'/a is '.repeat(10)}x = {}\n  say(x)\n}\n`;
    const deepRes = transpile(deepPathPat, {
      filename: 'deep-path-pat.nt',
      limits: { maxDepth: 5 },
    });
    expect(deepRes.ok).toBe(false);
    if (!deepRes.ok) {
      expect(deepRes.diagnostics[0]!.code).toBe('limit exceeded');
    }
  });
});
