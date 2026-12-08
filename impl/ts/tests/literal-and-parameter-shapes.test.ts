import { describe, expect, test } from 'bun:test';
import {
  bool,
  checkSource,
  compileSource,
  conforms,
  dec,
  defineCapability,
  disassemble,
  explain,
  HostError,
  list,
  LoadError,
  map,
  newGroup,
  nothing,
  num,
  path,
  quantity,
  shape,
  text,
  type Value,
} from '../src/index';
import { shapeData, shapeOf } from '../src/manifest';

const runExpr = async (
  source: string,
  grants?: Parameters<ReturnType<typeof newGroup>['load']>[0]['grants'],
): Promise<{ fuel: number; result: Value }> => {
  const g = newGroup({ name: 'test' });
  const s = g.load({ name: 's', source, ...(grants ? { grants } : {}) });
  const req = s.request({ name: 'go' });
  g.pump(0n);
  const result = await req.result;
  return { fuel: s.counters().fuelTotal, result };
};

describe('Literal-value Shapes (ADR 0191)', () => {
  test('ShapeExpr lowers scalar literals, normalises Units and -0, and lowers nothing to "nothing"', async () => {
    const { result } = await runExpr(`
shape Event is {type: "invoice", amount: GBP} or {type: "refund", reason: text}
shape Scalars is {
  raw: """exact""",
  tick: \`a\\nb\`,
  neg: -5,
  negZero: -0,
  dec: 1.5,
  qty: 10 days,
  negQty: -2 GBP,
  flag: true,
  off: false,
  empty: nothing
}
on go
  return [Event, Scalars]
end go
`);
    expect(result.index(1).toString()).toBe(
      '{oneOf: [{map: [{key: "type", shape: {literal: "invoice"}}, {key: "amount", shape: {quantity: "GBP"}}]}, {map: [{key: "type", shape: {literal: "refund"}}, {key: "reason", shape: "text"}]}]}',
    );
    const scalars = result.index(2).get('map');
    const fieldShape = (key: string) => {
      for (let i = 1; i <= scalars.length; i++) {
        const f = scalars.index(i);
        if (f.get('key').asText() === key) {
          return f.get('shape');
        }
      }
      throw new Error(`missing field ${key}`);
    };
    expect(fieldShape('raw').toString()).toBe('{literal: "exact"}');
    expect(fieldShape('tick').toString()).toBe(
      '{literal: "a" & newline & "b"}',
    );
    expect(fieldShape('neg').toString()).toBe('{literal: -5}');
    expect(fieldShape('negZero').toString()).toBe('{literal: 0}');
    expect(fieldShape('dec').toString()).toBe('{literal: 1.5}');
    expect(fieldShape('qty').toString()).toBe('{literal: 10 days}');
    expect(fieldShape('qty').get('literal').asQuantity()?.unit).toBe('day');
    expect(fieldShape('negQty').toString()).toBe('{literal: -2 GBP}');
    expect(fieldShape('flag').toString()).toBe('{literal: true}');
    expect(fieldShape('off').toString()).toBe('{literal: false}');
    expect(fieldShape('empty').toString()).toBe('"nothing"');
  });

  test('conforms, check, and explain enforce exact NFC text, numeric equality, and exact-unit Quantities', async () => {
    const { result } = await runExpr(`
shape Event is {type: "invoice", amount: GBP} or {type: "refund", reason: text}
shape OneMeter is 1 m
shape One is 1
on go
  put {type: "invoice", amount: 50 GBP} is an Event into okInv
  put {type: "refund", reason: "late"} is an Event into okRef
  put {type: "other", amount: 50 GBP} is an Event into badType
  put 1.0 is an One into numEq
  put 1.0 m is an OneMeter into qtyEq
  put 100 cm is an OneMeter into qtyConv
  put explain("other", {oneOf: [{literal: "invoice"}, {literal: "refund"}]}) into unionExp
  put explain(100 cm, OneMeter) into qtyExp
  return [okInv, okRef, badType, numEq, qtyEq, qtyConv, unionExp, qtyExp]
end go
`);
    expect(result.index(1).asBool()).toBe(true);
    expect(result.index(2).asBool()).toBe(true);
    expect(result.index(3).asBool()).toBe(false);
    expect(result.index(4).asBool()).toBe(true);
    expect(result.index(5).asBool()).toBe(true);
    expect(result.index(6).asBool()).toBe(false);

    const unionFirst = result.index(7).index(1);
    expect(unionFirst.get('expected').asText()).toBe('"invoice" or "refund"');
    expect(unionFirst.get('got').asText()).toBe('text');
    expect(unionFirst.get('value').asText()).toBe('other');

    const qtyFirst = result.index(8).index(1);
    expect(qtyFirst.get('expected').asText()).toBe('1 m');
    expect(qtyFirst.get('got').asText()).toBe('quantity');
    expect(qtyFirst.get('value').toString()).toBe('100 cm');
  });

  test('invalid literal payloads raise invalid shape with reason invalid literal', async () => {
    const { result } = await runExpr(`
on go
  put [] into reasons
  repeat for each bad in [{literal: nothing}, {literal: [1]}, {literal: {a: 1}}, {literal: /a}]
    try
      conforms("x", bad)
    catch e
      put [the code of e, the reason of e, the path of e] after reasons
    end try
  end repeat
  try
    conforms("x", {literal: "x", list: "text"})
  catch e
    put [the code of e, the reason of e] after reasons
  end try
  return reasons
end go
`);
    for (let i = 1; i <= 4; i++) {
      const row = result.index(i);
      expect(row.index(1).asText()).toBe('invalid shape');
      expect(row.index(2).asText()).toBe('invalid literal');
      expect(row.index(3).toString()).toBe('/literal');
    }
    expect(result.index(5).index(1).asText()).toBe('invalid shape');
    expect(result.index(5).index(2).asText()).toBe('ambiguous shape');
  });

  test('text-vs-text literal Shape comparison meters compared Characters in Fuel', async () => {
    const early = await runExpr(`
shape Target is "aaaaaaaaaa"
on go
  return conforms("baaaaaaaaa", Target)
end go
`);
    const late = await runExpr(`
shape Target is "aaaaaaaaaa"
on go
  return conforms("aaaaaaaaab", Target)
end go
`);
    // Early mismatch stops at Character 1; late mismatch compares all 10 Characters (+9 Fuel).
    expect(late.fuel - early.fuel).toBe(9);
  });

  test('Host shape.literal, ADR 0120 JS forms, Manifest round-trip, and Capability wrong argument', async () => {
    const dirShape = shape.oneOf(
      shape.literal('ascending'),
      shape.literal('descending'),
    );
    const meterShape = shape.literal(quantity(dec('1'), 'm'));
    const numShape = shape.literal(dec('42'));
    const boolShape = shape.literal(true);

    expect(conforms(text('ascending'), dirShape)).toBe(true);
    expect(conforms(text('sideways'), dirShape)).toBe(false);
    expect(
      explain(text('sideways'), dirShape).index(1).get('expected').asText(),
    ).toBe('"ascending" or "descending"');
    expect(conforms(quantity(dec('1.0'), 'm'), meterShape)).toBe(true);
    expect(conforms(quantity(dec('100'), 'cm'), meterShape)).toBe(false);
    expect(conforms(num(42), numShape)).toBe(true);
    expect(conforms(bool(true), boolShape)).toBe(true);

    expect(() => shape.literal(nothing)).toThrow(HostError);
    expect(() => shape.literal(list())).toThrow(HostError);
    expect(() => shape.literal(map([]))).toThrow(HostError);
    expect(() => shape.literal(path(['a']))).toThrow(HostError);

    // Manifest / Fingerprint Value Encoding round-trip.
    for (const s of [
      shape.literal('invoice'),
      shape.literal(dec('1.0')),
      shape.literal(quantity(dec('10'), 'GBP')),
      shape.literal(false),
    ]) {
      const round = shapeOf(shapeData(s));
      expect(shapeData(round)).toEqual(shapeData(s));
    }

    // ADR 0120 JS forms + Capability load-time `wrong argument`.
    let sawDir: string | undefined;
    let sawNum: string | undefined;
    const cap = defineCapability('demo', {
      run: {
        mode: 'immediate',
        args: [
          shape.literal('ascending'),
          shape.literal(dec('10')),
          meterShape,
        ],
        result: shape.literal('ok'),
        cost: { fuel: 1 },
        do(_c, dir, n, _m) {
          sawDir = dir;
          sawNum = n.toString();
          return 'ok';
        },
      },
    });
    const g = newGroup({ name: 'cap-test' });
    const grants = { demo: cap.grant('all', undefined) };
    const good = g.load({
      name: 'good',
      source: `
on go
  ask demo to run "ascending", 10.0, 1 m
  return it
end go
`,
      grants,
    });
    const ans = good.request({ name: 'go' });
    g.pump(0n);
    expect((await ans.result).asText()).toBe('ok');
    expect(sawDir).toBe('ascending');
    expect(sawNum).toBe('10.0');

    // Load-time wrong argument on mismatched literals.
    for (const badCall of [
      'ask demo to run "descending", 10, 1 m',
      'ask demo to run "ascending", -10, 1 m',
      'ask demo to run "ascending", 10, 100 cm',
    ]) {
      expect(() =>
        g.load({
          name: 'bad',
          source: `on go\n  ${badCall}\nend go\n`,
          grants,
        }),
      ).toThrow(LoadError);
      try {
        g.load({
          name: 'bad',
          source: `on go\n  ${badCall}\nend go\n`,
          grants,
        });
      } catch (error) {
        expect((error as LoadError).diagnostics[0]?.code).toBe(
          'wrong argument',
        );
      }
    }
  });
});

describe('Function Parameter Shapes (ADR 0192)', () => {
  test('checks Kind, integer, and Named Shape parameters left to right with expected error fields', async () => {
    const { result } = await runExpr(`
shape Invoice is {type: "invoice", amount: GBP}

function describe xs is a list, n is an integer = 1, inv is an Invoice = {type: "invoice", amount: 0 GBP}
  return [the length of xs, n, the amount of inv]
end describe

on go
  put describe([1, 2], 3, {type: "invoice", amount: 5 GBP}) into ok
  put describe([1]) into okDefault
  put [] into errs
  try
    describe("not a list")
  catch e
    put [the code of e, the expected of e, the got of e, the line of the at of e, the optional argument of e] after errs
  end try
  try
    describe([], 1.5)
  catch e
    put [the code of e, the expected of e, the got of e] after errs
  end try
  try
    describe([], 1, {type: "refund", amount: 5 GBP})
  catch e
    put [the code of e, the expected of e, the got of e, the path of e] after errs
  end try
  put describe into fn
  try
    fn("via value")
  catch e
    put [the code of e, the expected of e] after errs
  end try
  return [ok, okDefault, errs]
end go
`);
    expect(result.index(1).toString()).toBe('[2, 3, 5 GBP]');
    expect(result.index(2).toString()).toBe('[1, 1, 0 GBP]');
    const errs = result.index(3);
    expect(errs.index(1).toString()).toBe(
      '["wrong kind", "list", "text", 4, nothing]',
    );
    expect(errs.index(2).toString()).toBe(
      '["wrong kind", "integer", "number"]',
    );
    expect(errs.index(3).toString()).toBe(
      '["wrong kind", quote & "invoice" & quote, "text", /type]',
    );
    expect(errs.index(4).toString()).toBe('["wrong kind", "list"]');
  });

  test('disassembles Kind to check-kind and Named Shape to check', () => {
    const compiled = compileSource(
      `
shape Tag is {type: "ok"}
function f xs is a list, n is an integer, t is a Tag
  return [xs, n, t]
end f
`,
      { name: 't', unit: 'script' },
    );
    expect(compiled.diagnostics).toEqual([]);
    const dis = disassemble(compiled.unit!);
    expect(dis).toContain('check-kind list');
    expect(dis).toContain('check-kind integer');
    expect(dis).toContain('call-builtin check 2');
  });

  test('load diagnostics: negated shape, unknown kind for bare Unit, and bad default', () => {
    const neg = checkSource('function f x is not a text\n  return x\nend f\n');
    expect(neg.diagnostics.map(d => d.code)).toEqual(['negated shape']);

    const unit = checkSource('function f x is a GBP\n  return x\nend f\n');
    expect(unit.diagnostics.map(d => d.code)).toEqual(['unknown kind']);

    const g = newGroup({ name: 'defaults' });
    // Literal default violates Kind Parameter Shape
    try {
      g.load({
        name: 's1',
        source: 'function f x is a number = "nope"\n  return x\nend f\n',
      });
      throw new Error('expected LoadError');
    } catch (error) {
      expect(error).toBeInstanceOf(LoadError);
      const diag = (error as LoadError).diagnostics[0]!;
      expect(diag.code).toBe('bad default');
      expect(diag.line).toBe(1);
      expect(diag.col).toBe(28);
    }

    // Constant default violates Named Shape Parameter Shape
    try {
      g.load({
        name: 's2',
        source: `shape Dir is "ascending" or "descending"
constant D = "sideways"
function sort xs is a list, dir is a Dir = D
  return xs
end sort
`,
      });
      throw new Error('expected LoadError');
    } catch (error) {
      expect(error).toBeInstanceOf(LoadError);
      expect((error as LoadError).diagnostics[0]!.code).toBe('bad default');
    }

    // Initialiser failure does NOT cascade bad default
    try {
      g.load({
        name: 's3',
        source: 'function f x is a number = 1 / 0\n  return x\nend f\n',
      });
      throw new Error('expected LoadError');
    } catch (error) {
      expect(error).toBeInstanceOf(LoadError);
      expect((error as LoadError).diagnostics.map(d => d.code)).toEqual([
        'initialiser failed',
      ]);
    }
  });

  test('functions with Parameter Shapes work as restricted callbacks in map.transform', async () => {
    const { result } = await runExpr(`
use transform from map

function doubleIt n is a number
  return n * 2
end doubleIt

on go
  return transform({x: 21}, {rules: [{from: ["x"], to: ["y"], transform: doubleIt}]})
end go
`);
    expect(result.toString()).toBe('{ok: true, value: {y: 42}}');
  });
});
