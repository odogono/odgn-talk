// Paired handwritten `.talk` vs Compact `.nt` fixtures run through the exact
// same Host on both the TS Core (`@northtalk/ts`) and the Zig reactor
// (`@northtalk/ts/wasm`), verifying observable parity across spellings and exact
// Trace + Fuel agreement across Cores for identical generated source.
import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import type { Core, Limits, Report, Value } from '@northtalk/ts';
// eslint-disable-next-line import-x/no-namespace -- the Host takes the whole package.
import * as tsCore from '@northtalk/ts';
// eslint-disable-next-line import-x/no-namespace -- the Host takes the whole package.
import * as wasmCore from '@northtalk/ts/wasm';
import { artifact } from '../../../impl/ts/tests/reactor-artifact';
import { formatDiagnostic, transpile } from '../src/index';

type NorthTalkPkg = {
  readonly bytes: typeof tsCore.bytes;
  createCore(o?: { wasm?: unknown }): Core | Promise<Core>;
  readonly list: typeof tsCore.list;
  readonly map: typeof tsCore.map;
  readonly num: typeof tsCore.num;
  readonly path: typeof tsCore.path;
  readonly shape: typeof tsCore.shape;
  readonly text: typeof tsCore.text;
};

type Fixture = {
  readonly args?: (nt: NorthTalkPkg) => Value[];
  readonly compact: string;
  readonly handler: string;
  readonly handwritten: string;
  /**
   * Exact known Zig Core `chunk_get` wrong-kind payload replacement (#2676)
   * when this fixture exercises a pre-existing Core divergence.
   */
  readonly knownZigChunkGetDiff?: {
    readonly tsFragment: string;
    readonly zigFragment: string;
  };
  readonly limits?: Partial<Limits>;
  readonly name: string;
};

type RunOutcome = {
  readonly errorCode?: string;
  readonly fuel: number;
  readonly limit?: string;
  readonly outcome: string;
  readonly result?: string;
  readonly said: readonly string[];
  readonly trace: readonly string[];
  readonly vars: Readonly<Record<string, string>>;
};

const runOnCore = async (
  nt: NorthTalkPkg,
  source: string,
  handler: string,
  args: Value[],
  limits?: Partial<Limits>,
  wasmUrl?: URL,
): Promise<RunOutcome> => {
  const core = await nt.createCore(wasmUrl ? { wasm: wasmUrl } : undefined);
  const said: string[] = [];
  const consoleCap = core.defineCapability<undefined>()('console', {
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
  const trace: string[] = [];
  const group = core.newGroup({
    name: 'paired',
    trace: line => trace.push(line),
  });
  group.load({
    name: 'paired',
    source,
    grants: { console: consoleCap.grant('all', undefined) },
    grantsAsUsed: true,
    ...(limits ? { limits } : {}),
  });
  group.script('paired')!.deliver({ name: handler, args });
  const pump = group.pump(0n);
  const end = pump.reports.find(
    (r): r is Extract<Report, { kind: 'run end' }> => r.kind === 'run end',
  );
  if (!end) {
    throw new Error('expected run end report');
  }
  const vars = Object.fromEntries(
    group.inspect().scripts[0]!.vars.map(([k, v]) => [k, v.toString()]),
  );
  return {
    outcome: end.outcome,
    ...(end.result !== undefined ? { result: end.result.toString() } : {}),
    ...(end.error !== undefined ? { errorCode: end.error.code } : {}),
    ...(end.limit !== undefined ? { limit: end.limit } : {}),
    fuel: end.fuel,
    said,
    vars,
    trace,
  };
};

const compileCompact = (source: string, name: string): string => {
  const res = transpile(source, { filename: `${name}.nt` });
  if (!res.ok) {
    throw new Error(
      `Transpile failed for ${name}:\n${res.diagnostics.map(d => formatDiagnostic(d)).join('\n')}`,
    );
  }
  return res.source;
};

const POSITIVE_FIXTURES: readonly Fixture[] = [
  {
    name: 'basket',
    handler: 'start',
    args: nt => [nt.list()],
    handwritten: [
      'function total items',
      '  put 0 into sum',
      '  repeat for each item in items',
      "    add item's price * item's quantity to sum",
      '  end repeat',
      '  return if sum > 50 then sum * 0.9 else sum',
      'end total',
      '',
      'on start args',
      '  put [{price: 12.50, quantity: 3}, {price: 8.00, quantity: 2}] into basket',
      '  say total(basket)',
      '  put [{price: 25.00, quantity: 2}] into exact50',
      '  say total(exact50)',
      'end start',
      '',
    ].join('\n'),
    compact: [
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
      '  exact50 = [{price: 25.00, quantity: 2}]',
      '  say(total(exact50))',
      '}',
      '',
    ].join('\n'),
  },
  {
    name: 'greeting-and-defaults',
    handler: 'start',
    args: nt => [nt.list(nt.text('Alex'))],
    handwritten: [
      'constant defaultRate = 0.2',
      'function tax amount, rate = defaultRate',
      '  return amount * rate',
      'end tax',
      'on start args',
      '  put item 1 of args otherwise "Guest" into name',
      '  say `Hello ${name}`',
      '  say tax(50)',
      '  say tax(50, 0.1)',
      'end start',
      '',
    ].join('\n'),
    compact: [
      'const defaultRate = 0.2',
      'fn tax(amount, rate = defaultRate) {',
      '  return amount * rate',
      '}',
      'on start(args) {',
      '  name = args[0] ?? "Guest"',
      '  say(`Hello ${name}`)',
      '  say(tax(50))',
      '  say(tax(50, 0.1))',
      '}',
      '',
    ].join('\n'),
  },
  {
    name: 'dynamic-access-and-slices',
    handler: 'check',
    args: nt => [
      nt.bytes(new Uint8Array([0x41, 0x42, 0x43, 0x44])),
      nt.path(['users', '1', 'name']),
    ],
    handwritten: [
      'on check bVal, pVal',
      '  put ["apple", "pear", "fig"] into fruit',
      '  put "👨‍👩‍👧‍👦aé" into cluster',
      '  put {length: 99, tag: "ok"} into data',
      '  say [item 1 of fruit, item -1 of fruit, items 1..2 of fruit, items 2..3 of fruit, []]',
      '  say [character 1 of cluster, character -1 of cluster, characters 1..2 of cluster, ""]',
      '  say [byte 1 of bVal, byte -1 of bVal, bytes 2..3 of bVal, <<>>]',
      '  say [item 1 of (10..12), item -1 of (10..12), items 2..4 of (10..15), []]',
      '  say [item 1 of pVal, item -1 of pVal, items 1..2 of pVal, /]',
      '  say [the length of data, the "length" of data, the optional missing of data otherwise "none"]',
      'end check',
      '',
    ].join('\n'),
    compact: [
      'on check(bVal, pVal) {',
      '  fruit = ["apple", "pear", "fig"]',
      '  cluster = "👨‍👩‍👧‍👦aé"',
      '  data = {length: 99, tag: "ok"}',
      '  say([fruit[0], fruit[-1], fruit[0:2], fruit[1:], fruit[:0]])',
      '  say([cluster[0], cluster[-1], cluster[0:2], cluster[2:1]])',
      '  say([bVal[0], bVal[-1], bVal[1:3], bVal[2:2]])',
      '  say([(10..12)[0], (10..12)[-1], (10..15)[1:4], (5..4)[0:1]])',
      '  say([pVal[0], pVal[-1], pVal[0:2], pVal[2:1]])',
      '  say([data.length, data["length"], data?.missing ?? "none"])',
      '}',
      '',
    ].join('\n'),
  },
  {
    name: 'nested-effectful-writes-and-lazy-fallbacks',
    handler: 'start',
    args: nt => [nt.list()],
    handwritten: [
      'script variable log = []',
      'script variable rows = [[1, 2], [3, 4]]',
      'function getRow',
      '  put "row" after log',
      '  return 1',
      'end getRow',
      'function getColumn',
      '  put "column" after log',
      '  return 0',
      'end getColumn',
      'function calculate',
      '  put "value" after log',
      '  return 42',
      'end calculate',
      'on start args',
      '  put getRow() into r',
      '  put getColumn() into c',
      '  put calculate() into v',
      '  put v into item (c + 1) of item (r + 1) of rows',
      '  put 0 otherwise (item (getRow() + 1) of rows) into kept',
      '  put false and (item (getColumn() + 1) of item 1 of rows = 1) into skipped',
      '  say [kept, skipped]',
      'end start',
      '',
    ].join('\n'),
    compact: [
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
      '  kept = 0 ?? rows[getRow()]',
      '  skipped = false && rows[0][getColumn()] == 1',
      '  say([kept, skipped])',
      '}',
      '',
    ].join('\n'),
  },
  {
    name: 'loops-counting-snapshots-and-steps',
    handler: 'start',
    args: nt => [nt.list()],
    handwritten: [
      'script variable result = []',
      'on start args',
      '  put ["a", "b", "c"] into xs',
      '  repeat for each x in xs counting n',
      '    put [n - 1, n, x] after result',
      '    put "extra" after xs',
      '  end repeat',
      '  repeat for each v in 10..1 by -2 counting stepN',
      '    put [stepN - 1, v] after result',
      '  end repeat',
      '  repeat for each {key, value} in {x: 1, y: 2}',
      '    put `${key}=${value}` after result',
      '  end repeat',
      '  repeat for each z in [] counting emptyN',
      '    say "never"',
      '  end repeat',
      '  say [n, emptyN, z, the length of xs]',
      'end start',
      '',
    ].join('\n'),
    compact: [
      'state result = []',
      'on start(args) {',
      '  xs = ["a", "b", "c"]',
      '  for i, x in xs counting n {',
      '    append [i, n, x] to result',
      '    append "extra" to xs',
      '  }',
      '  for stepIdx, v in 10..1 by -2 {',
      '    append [stepIdx, v] to result',
      '  }',
      '  for {key, value} in {x: 1, y: 2} {',
      '    append `${key}=${value}` to result',
      '  }',
      '  for emptyIdx, z in [] counting emptyN {',
      '    say("never")',
      '  }',
      '  say([n, emptyN, emptyIdx, xs.length])',
      '}',
      '',
    ].join('\n'),
  },
  {
    name: 'lambdas-spreads-and-mutations',
    handler: 'start',
    args: nt => [nt.list()],
    handwritten: [
      'script variable total = 0',
      'on start args',
      '  put 3 into k',
      '  put given x: x * k into scale',
      '  put 10 into k',
      '  put [2, 3] into mid',
      '  put [1, ...mid, 4] into nums',
      '  put 0 before nums',
      '  put ...[5, 6] after nums',
      '  delete item 1 of nums',
      '  put {a: 1} into base',
      '  put {...base, b: scale(7)} into merged',
      '  put given n',
      '    add n to total',
      '    return total',
      '  end given into accum',
      "  say [nums, merged, accum(5), accum(merged's b)]",
      'end start',
      '',
    ].join('\n'),
    compact: [
      'state total = 0',
      'on start(args) {',
      '  k = 3',
      '  scale = (x) => x * k',
      '  k = 10',
      '  mid = [2, 3]',
      '  nums = [1, ...mid, 4]',
      '  prepend 0 to nums',
      '  append ...[5, 6] to nums',
      '  delete nums[0]',
      '  base = {a: 1}',
      '  merged = {...base, b: scale(7)}',
      '  accum = (n) => {',
      '    total += n',
      '    return total',
      '  }',
      '  say([nums, merged, accum(5), accum(merged.b)])',
      '}',
      '',
    ].join('\n'),
  },
];

const NEGATIVE_FIXTURES: readonly Fixture[] = [
  {
    name: 'neg-strict-boolean-branch',
    handler: 'go',
    handwritten: 'on go\n  if 0 then return 1\n  return 0\nend go\n',
    compact: 'on go() {\n  if 0 {\n    return 1\n  }\n  return 0\n}\n',
  },
  {
    name: 'neg-character-oob-write',
    handler: 'go',
    handwritten:
      'script variable s = "abc"\non go\n  put "x" into character 4 of s\nend go\n',
    compact: 'state s = "abc"\non go() {\n  s[3] = "x"\n}\n',
  },
  {
    name: 'neg-negative-list-oob-write',
    handler: 'go',
    handwritten:
      'script variable xs = [1, 2]\non go\n  put 9 into item -3 of xs\nend go\n',
    compact: 'state xs = [1, 2]\non go() {\n  xs[-3] = 9\n}\n',
  },
  {
    name: 'neg-non-text-map-key',
    handler: 'go',
    handwritten: 'on go\n  put {a: 1} into m\n  return the (0) of m\nend go\n',
    compact: 'on go() {\n  m = {a: 1}\n  return m[0]\n}\n',
  },
  {
    name: 'neg-zero-step-range',
    handler: 'go',
    handwritten:
      'on go\n  repeat for each i in 1..5 by 0\n    say i\n  end repeat\nend go\n',
    compact: 'on go() {\n  for i in 1..5 by 0 {\n    say(i)\n  }\n}\n',
  },
  {
    name: 'neg-division-by-zero',
    handler: 'go',
    handwritten:
      'on go\n  put [10] into xs\n  return item 1 of xs / 0\nend go\n',
    compact: 'on go() {\n  xs = [10]\n  return xs[0] / 0\n}\n',
  },
  {
    name: 'neg-string-index-on-list',
    handler: 'go',
    knownZigChunkGetDiff: {
      tsFragment: 'expected: "number", got: "text", value: "0"',
      zigFragment: 'expected: "number", got: "list", value: ["a", "b"]',
    },
    handwritten:
      'on go\n  put ["a", "b"] into xs\n  return item "0" of xs\nend go\n',
    compact: 'on go() {\n  xs = ["a", "b"]\n  return xs["0"]\n}\n',
  },
  {
    name: 'neg-map-slice',
    handler: 'go',
    knownZigChunkGetDiff: {
      tsFragment: 'expected: "list", got: "map", value: {a: 1}',
      zigFragment: 'expected: "text", got: "map", value: {a: 1}',
    },
    handwritten:
      'on go\n  put {a: 1} into m\n  return items 1..1 of m\nend go\n',
    compact: 'on go() {\n  m = {a: 1}\n  return m[0:1]\n}\n',
  },
];

describe('Milestone 2 paired handwritten vs generated fixtures (TS Core)', () => {
  for (const fixture of [...POSITIVE_FIXTURES, ...NEGATIVE_FIXTURES]) {
    test(`matches handwritten behaviour on TS Core: ${fixture.name}`, async () => {
      const generated = compileCompact(fixture.compact, fixture.name);
      const args = fixture.args ? fixture.args(tsCore) : [];
      const hw = await runOnCore(
        tsCore,
        fixture.handwritten,
        fixture.handler,
        args,
        fixture.limits,
      );
      const gen = await runOnCore(
        tsCore,
        generated,
        fixture.handler,
        args,
        fixture.limits,
      );

      expect(gen.outcome).toBe(hw.outcome);
      expect(gen.result).toBe(hw.result);
      expect(gen.errorCode).toBe(hw.errorCode);
      expect(gen.vars).toEqual(hw.vars);
      expect(gen.said).toEqual(hw.said);
    });
  }

  test('low-budget run exposes cost overhead cleanly without diverging on generated source', async () => {
    const fixture = POSITIVE_FIXTURES.find(
      f => f.name === 'nested-effectful-writes-and-lazy-fallbacks',
    )!;
    const generated = compileCompact(fixture.compact, fixture.name);
    const hwFull = await runOnCore(
      tsCore,
      fixture.handwritten,
      fixture.handler,
      [tsCore.list()],
    );
    const genFull = await runOnCore(tsCore, generated, fixture.handler, [
      tsCore.list(),
    ]);
    expect(genFull.fuel).toBeGreaterThan(hwFull.fuel);

    // Budget right between handwritten and generated exposes earlier Limit Fault on generated.
    const tightBudget = hwFull.fuel + 10;
    const hwTight = await runOnCore(
      tsCore,
      fixture.handwritten,
      fixture.handler,
      [tsCore.list()],
      { fuelPerRun: tightBudget },
    );
    const genTight = await runOnCore(
      tsCore,
      generated,
      fixture.handler,
      [tsCore.list()],
      { fuelPerRun: tightBudget },
    );
    expect(hwTight.outcome).toBe('completed');
    expect(genTight.outcome).toBe('limit fault');
    expect(genTight.limit).toBe('fuel');
    expect(genTight.vars.rows).toBe('[[1, 2], [3, 4]]');
  });

  test('reports Fuel overhead separately with zero overhead on static idiomatic fixtures', async () => {
    const measured = new Map<string, number>();
    for (const fixture of POSITIVE_FIXTURES) {
      const generated = compileCompact(fixture.compact, fixture.name);
      const args = fixture.args ? fixture.args(tsCore) : [];
      const hw = await runOnCore(
        tsCore,
        fixture.handwritten,
        fixture.handler,
        args,
        fixture.limits,
      );
      const gen = await runOnCore(
        tsCore,
        generated,
        fixture.handler,
        args,
        fixture.limits,
      );
      measured.set(fixture.name, gen.fuel - hw.fuel);
    }
    expect(measured.get('basket')).toBe(0);
    expect(measured.get('lambdas-spreads-and-mutations')).toBe(0);
    expect(measured.get('greeting-and-defaults')).toBe(12);
    expect(measured.get('loops-counting-snapshots-and-steps')).toBe(16);
    expect(
      measured.get('nested-effectful-writes-and-lazy-fallbacks'),
    ).toBeGreaterThan(0);
    expect(measured.get('dynamic-access-and-slices')).toBeGreaterThan(0);
  });
});

describe.skipIf(!existsSync(artifact))(
  'Milestone 2 exact cross-Core parity (TS vs Zig WASM reactor)',
  () => {
    const wasmUrl = pathToFileURL(artifact);

    for (const fixture of [...POSITIVE_FIXTURES, ...NEGATIVE_FIXTURES]) {
      test(`exact Trace and Fuel parity on TS and Zig: ${fixture.name}`, async () => {
        const generated = compileCompact(fixture.compact, fixture.name);
        const tsArgs = fixture.args ? fixture.args(tsCore) : [];
        const wasmArgs = fixture.args ? fixture.args(wasmCore) : [];

        // Compare generated source across TS and Zig: exact Trace and Fuel agreement required.
        const tsGen = await runOnCore(
          tsCore,
          generated,
          fixture.handler,
          tsArgs,
          fixture.limits,
        );
        const wasmGen = await runOnCore(
          wasmCore,
          generated,
          fixture.handler,
          wasmArgs,
          fixture.limits,
          wasmUrl,
        );

        expect(wasmGen.outcome).toBe(tsGen.outcome);
        expect(wasmGen.result).toBe(tsGen.result);
        expect(wasmGen.errorCode).toBe(tsGen.errorCode);
        expect(wasmGen.vars).toEqual(tsGen.vars);
        expect(wasmGen.said).toEqual(tsGen.said);
        expect(wasmGen.fuel).toBe(tsGen.fuel);
        if (fixture.knownZigChunkGetDiff) {
          // Known exception to exact parity for pre-existing Zig Core `chunk_get`
          // wrong-kind payload divergence (#2676): pin ONLY the exact diverging fields
          // while verifying every other Trace line, position, fuel, alloc, and Run record.
          const { tsFragment, zigFragment } = fixture.knownZigChunkGetDiff;
          expect(wasmGen.trace.some(line => line.includes(zigFragment))).toBe(
            true,
          );
          const normalizedWasmTrace: readonly string[] = wasmGen.trace.map(
            line => line.replace(zigFragment, tsFragment),
          );
          expect(normalizedWasmTrace).toEqual(tsGen.trace);
        } else {
          expect(wasmGen.trace).toEqual(tsGen.trace);
        }

        // Also confirm handwritten vs generated match on Zig Core.
        const wasmHw = await runOnCore(
          wasmCore,
          fixture.handwritten,
          fixture.handler,
          wasmArgs,
          fixture.limits,
          wasmUrl,
        );
        expect(wasmGen.outcome).toBe(wasmHw.outcome);
        expect(wasmGen.result).toBe(wasmHw.result);
        expect(wasmGen.errorCode).toBe(wasmHw.errorCode);
        expect(wasmGen.vars).toEqual(wasmHw.vars);
        expect(wasmGen.said).toEqual(wasmHw.said);
      });
    }

    test('low-budget run agrees bit-for-bit on Trace and Fuel between TS and Zig', async () => {
      const fixture = POSITIVE_FIXTURES.find(
        f => f.name === 'nested-effectful-writes-and-lazy-fallbacks',
      )!;
      const generated = compileCompact(fixture.compact, fixture.name);
      const tightBudget = { fuelPerRun: 120 };

      const tsLow = await runOnCore(
        tsCore,
        generated,
        fixture.handler,
        [tsCore.list()],
        tightBudget,
      );
      const wasmLow = await runOnCore(
        wasmCore,
        generated,
        fixture.handler,
        [wasmCore.list()],
        tightBudget,
        wasmUrl,
      );

      expect(tsLow.outcome).toBe('limit fault');
      expect(wasmLow.outcome).toBe(tsLow.outcome);
      expect(wasmLow.limit).toBe(tsLow.limit);
      expect(wasmLow.fuel).toBe(tsLow.fuel);
      expect(wasmLow.vars).toEqual(tsLow.vars);
      expect(wasmLow.said).toEqual(tsLow.said);
      expect(wasmLow.trace).toEqual(tsLow.trace);
    });
  },
);
