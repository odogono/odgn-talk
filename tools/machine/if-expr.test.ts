// Reference checks for conditional expression lowering (ADR 0186, #2446).
import { expect, test } from 'bun:test';
import { compileSource } from './compile';

const bodyCode = (source: string, name = 't') => {
  const unit = compileSource('s', 'script', source, {});
  const body = unit.bodies.find(b => b.name === name)!;
  return { code: unit.code.slice(body.start, body.end), start: body.start };
};

test('if expression lowers to branch-false and jump positioned at if', () => {
  const { code, start } = bodyCode(
    'on t flag, a, b\n  return if flag then a else b\nend t\n',
  );
  expect(code.map(i => i.op)).toEqual([
    'load',
    'branch-false',
    'load',
    'jump',
    'load',
    'return',
    'const',
    'return',
    'clause-fail',
  ]);
  const branch = code[1]!;
  const jump = code[3]!;
  expect(branch.line).toBe(2);
  expect(branch.col).toBe(10);
  expect(jump.line).toBe(2);
  expect(jump.col).toBe(10);
  expect(branch.args).toEqual([start + 4]);
  expect(jump.args).toEqual([start + 5]);
});

test('else if chain positions each arm at its own if token', () => {
  const { code } = bodyCode(
    'on t c1, c2, a, b, d\n  return if c1 then a else if c2 then b else d\nend t\n',
  );
  const branches = code.filter(i => i.op === 'branch-false');
  const jumps = code.filter(i => i.op === 'jump');
  expect(branches.map(i => [i.line, i.col])).toEqual([
    [2, 10],
    [2, 28],
  ]);
  expect(jumps.map(i => [i.line, i.col])).toEqual([
    [2, 10],
    [2, 28],
  ]);
});

test('lambda inside if expression captures names from all branches in source order', () => {
  const { code } = bodyCode(
    'on t flag, x, y\n  put given z: if flag then z + x else z + y into f\nend t\n',
  );
  const loads = code.filter(i => i.op === 'load').map(i => i.notes?.[0]);
  expect(loads).toEqual(['flag', 'x', 'y']);
});

test('if expression lowers in constants, script variables, defaults, guards and whose', () => {
  const unit = compileSource(
    's',
    'script',
    [
      'constant c = if true then 1 else 2',
      'script variable v = if false then "a" else "b"',
      'function f x = if true then 10 else 20',
      '  return x',
      'end f',
      'on g n, xs where if n > 0 then n < 10 else false',
      '  put every item of xs whose if n > 5 then it > 0 else it < 0 into ys',
      'end g',
    ].join('\n') + '\n',
    {},
  );
  const initBody = unit.bodies.find(b => b.kind === 'init')!;
  const initCode = unit.code.slice(initBody.start, initBody.end);
  expect(
    initCode.filter(i => i.op === 'branch-false').map(i => [i.line, i.col]),
  ).toEqual([
    [1, 14],
    [2, 21],
    [3, 16],
  ]);
  expect(
    initCode.filter(i => i.op === 'jump').map(i => [i.line, i.col]),
  ).toEqual([
    [1, 14],
    [2, 21],
    [3, 16],
  ]);

  const gBody = unit.bodies.find(b => b.name === 'g')!;
  const gCode = unit.code.slice(gBody.start, gBody.end);
  // Guard's own `branch-false` shares the Guard's first token (6:18) with the `IfExpr`.
  expect(
    gCode.filter(i => i.op === 'branch-false' && i.line === 6 && i.col === 18)
      .length,
  ).toBe(2);
  expect(
    gCode.filter(i => i.op === 'jump' && i.line === 6 && i.col === 18).length,
  ).toBe(1);
  expect(
    gCode.filter(i => i.op === 'branch-false' && i.line === 7 && i.col === 30)
      .length,
  ).toBe(1);
  expect(
    gCode.filter(i => i.op === 'jump' && i.line === 7 && i.col === 30).length,
  ).toBe(1);
});

test('unselected branch cannot hide an unresolved name', () => {
  expect(() =>
    compileSource(
      's',
      'script',
      'constant c = if true then 1 else nosuch\n',
      {},
    ),
  ).toThrow();
});

test('else branch keeps call-argument `at` labels while cond and then use Path Access', () => {
  const { code: labelled } = bodyCode(
    'on t ready, p, q, ship1, ship2, bay\n  dock if ready at p then ship1 at q else ship2 at bay\nend t\n',
  );
  expect(labelled.filter(i => i.op === 'path-get').length).toBe(2);
  const sendLabelled = labelled.find(i => i.op === 'send-up')!;
  expect(sendLabelled.args).toEqual(['dock:at:', 2]);

  const { code: literalPath } = bodyCode(
    'on t ready, p, q, ship1, ship2\n  dock if ready at p then ship1 at q else ship2 at /bay\nend t\n',
  );
  expect(literalPath.filter(i => i.op === 'path-get').length).toBe(2);
  const sendLabelledPath = literalPath.find(i => i.op === 'send-up')!;
  expect(sendLabelledPath.args).toEqual(['dock:at:', 2]);

  const { code: groupedPath } = bodyCode(
    'on t ready, p, q, ship1, ship2\n  dock if ready at p then ship1 at q else (ship2 at /bay)\nend t\n',
  );
  expect(groupedPath.filter(i => i.op === 'path-get').length).toBe(3);
  const sendPlain = groupedPath.find(i => i.op === 'send-up')!;
  expect(sendPlain.args).toEqual(['dock', 1]);
});
