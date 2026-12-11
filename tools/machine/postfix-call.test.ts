// Reference checks for postfix Function Value call lowering (ADR 0197, #2490).
import { expect, test } from 'bun:test';
import { compileSource } from './compile';

const bodyCode = (source: string, name = 't') => {
  const unit = compileSource('s', 'script', source);
  const body = unit.bodies.find(b => b.name === name)!;
  return unit.code.slice(body.start, body.end);
};

test('chained call lowers inner named call then call-value anchored at outer `(`', () => {
  const code = bodyCode(
    'function times k\n  return given x: x * k\nend times\non t\n  put times(3)(14) into y\nend t\n',
  );
  expect(code.map(i => i.op)).toEqual([
    'const',
    'call',
    'const',
    'call-value',
    'store',
    'const',
    'return',
    'clause-fail',
  ]);
  const inner = code[1]!;
  const outer = code[3]!;
  expect(inner.args).toEqual([1, 1]);
  expect([inner.line, inner.col]).toEqual([5, 7]); // `times`
  expect(outer.args).toEqual([1]);
  expect([outer.line, outer.col]).toEqual([5, 15]); // `(` of `(14)`
});

test('parenthesised and possessive callees lower to callee, args, call-value at `(`', () => {
  const code = bodyCode(
    "on t rule, v\n  put (the transform of rule)(v) into a\n  put rule's transform(v) into b\nend t\n",
  );
  const calls = code.filter(i => i.op === 'call-value');
  expect(calls.map(i => [i.args, i.line, i.col])).toEqual([
    [[1], 2, 30], // `(` of `(v)` after `(the transform of rule)`
    [[1], 3, 23], // `(` of `(v)` after `rule's transform`
  ]);
});

test('chained CallStatement applies `and wait` only to the outermost call and writes `it` and Result Target', () => {
  const code = bodyCode(
    'function makeFetcher u\n  return given: u\nend makeFetcher\non t url\n  makeFetcher(url)() into body and wait\nend t\n',
  );
  expect(code.map(i => i.op)).toEqual([
    'load',
    'call',
    'call-value-wait',
    'store',
    'move',
    'const',
    'return',
    'clause-fail',
  ]);
  const inner = code[1]!;
  const outer = code[2]!;
  expect([inner.line, inner.col]).toEqual([5, 3]);
  expect(outer.args).toEqual([0]);
  expect([outer.line, outer.col]).toEqual([5, 19]); // `(` of `()`
  expect(code[3]!.args).toEqual([0]); // `it`
});

test('possessive CallStatement lowers with `call-value-wait` at `(`', () => {
  const code = bodyCode(
    "on t rule, doc\n  rule's onSave(doc) into ok and wait\nend t\n",
  );
  expect(code.map(i => i.op)).toEqual([
    'load',
    'get-key',
    'load',
    'call-value-wait',
    'store',
    'move',
    'const',
    'return',
    'clause-fail',
  ]);
  const call = code[3]!;
  expect(call.args).toEqual([1]);
  expect([call.line, call.col]).toEqual([2, 16]); // `(` of `(doc)`
});

test('waiting chained CallStatement is rejected inside a Join', () => {
  expect(() =>
    bodyCode(
      "on t rule, doc\n  wait for all\n    rule's onSave(doc) and wait\n  end wait\nend t\n",
    ),
  ).toThrow(/not in a join/);
});

test('lambda containing a postfix call captures locals referenced in the callee', () => {
  const code = bodyCode(
    "on t rule\n  put given x: rule's transform(x) into fn\nend t\n",
  );
  const loads = code.filter(i => i.op === 'load').map(i => i.notes?.[0]);
  expect(loads).toEqual(['rule']);
});
