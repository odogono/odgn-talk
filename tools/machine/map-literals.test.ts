// Reference checks for map literal shorthand and spread lowering (ADR 0189, #2444).
import { expect, test } from 'bun:test';
import { compileSource } from './compile';

const bodyCode = (source: string, name = 't') => {
  const unit = compileSource('s', 'script', source, {});
  const body = unit.bodies.find(b => b.name === name)!;
  return unit.code.slice(body.start, body.end);
};

const ops = (source: string) =>
  bodyCode(source)
    .map(i => i.op)
    .filter(op => op !== 'clause-fail');

test('a shorthand entry lowers as a keyed entry', () => {
  expect(ops('on t id\n  return {id, x: 1}\nend t\n')).toEqual(
    ops('on t id\n  return {id: id, x: 1}\nend t\n'),
  );
});

test('a literal without a spread is one map', () => {
  expect(ops('on t a\n  return {a, b: 2}\nend t\n')).toEqual([
    'load',
    'const',
    'map',
    'return',
    'const',
    'return',
  ]);
});

test('spreads and later runs join with map-extend', () => {
  expect(ops('on t a, b\n  return {...a, x: 1, ...b}\nend t\n')).toEqual([
    'map',
    'load',
    'map-extend',
    'const',
    'map',
    'map-extend',
    'load',
    'map-extend',
    'return',
    'const',
    'return',
  ]);
});

test("a spread's map-extend is positioned at its `...`", () => {
  const code = bodyCode('on t a\n  return {x: 1, ...a}\nend t\n');
  const extend = code.find(i => i.op === 'map-extend')!;
  expect([extend.line, extend.col]).toEqual([2, 17]);
  const map = code.find(i => i.op === 'map')!;
  expect([map.line, map.col]).toEqual([2, 10]);
});

test('`offer` is a bare map key', () => {
  expect(ops('on t\n  return {offer: 1}\nend t\n')).toEqual([
    'const',
    'map',
    'return',
    'const',
    'return',
  ]);
});
