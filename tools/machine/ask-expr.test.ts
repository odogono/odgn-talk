// Reference checks for parenthesised immediate ask expression lowering (ADR 0193, #2257).
import { expect, test } from 'bun:test';
import { compileSource } from './compile';

const bodyCode = (
  source: string,
  name = 't',
  grants?: Record<
    string,
    Record<
      string,
      {
        command?: boolean;
        mode: 'immediate' | 'suspending' | 'fire-and-forget';
      }
    >
  >,
) => {
  const unit = compileSource('s', 'script', source, grants ? { grants } : {});
  const body = unit.bodies.find(b => b.name === name)!;
  return { code: unit.code.slice(body.start, body.end), start: body.start };
};

test('expression ask lowers to ask without store 0, positioned at ask', () => {
  const { code } = bodyCode(
    'on t\n  put (ask clock for now) + 1 hr into later\nend t\n',
  );
  expect(code.map(i => i.op)).toEqual([
    'ask',
    'const',
    'add',
    'store',
    'const',
    'return',
    'clause-fail',
  ]);
  const ask = code[0]!;
  expect(ask.args).toEqual(['clock', 'now', 0]);
  expect([ask.line, ask.col]).toEqual([2, 8]);
  // Leaves `it` (slot 0) untouched: the only `store` writes `later` (slot 1).
  expect(code[3]!.args).toEqual([1]);
});

test('expression ask evaluates arguments left to right before ask', () => {
  const { code } = bodyCode(
    'on t a, b\n  return (ask calendar for offset a, b) + 1 hr\nend t\n',
  );
  expect(code.map(i => i.op)).toEqual([
    'load',
    'load',
    'ask',
    'const',
    'add',
    'return',
    'const',
    'return',
    'clause-fail',
  ]);
  const ask = code[2]!;
  expect(ask.args).toEqual(['calendar', 'offset', 2]);
  expect([ask.line, ask.col]).toEqual([2, 11]);
});

test('expression ask keeps `at` as Argument Label inside OperationArgs and Path Access outside', () => {
  const { code } = bodyCode(
    'on t doc\n  return (ask store to read doc at /users/1) at /name\nend t\n',
  );
  // Only the outer `at /name` lowers to `path-get`; inner `at /users/1` is an Argument Label.
  expect(code.filter(i => i.op === 'path-get').length).toBe(1);
  const ask = code.find(i => i.op === 'ask')!;
  expect(ask.args).toEqual(['store', 'read', 2]);
  expect([ask.line, ask.col]).toEqual([2, 11]);
});

test('nested expression ask lowers inner call before outer call', () => {
  const { code } = bodyCode(
    'on t\n  return (ask store to get (ask store to get "key"))\nend t\n',
  );
  const asks = code.filter(i => i.op === 'ask');
  expect(asks.map(i => [i.args, i.line, i.col])).toEqual([
    [['store', 'get', 1], 2, 29],
    [['store', 'get', 1], 2, 11],
  ]);
});

test('lambda containing expression ask captures argument locals, not the Grant name', () => {
  const { code } = bodyCode(
    'on t store, prefix\n  put given x: (ask store to get prefix & x) into read\nend t\n',
  );
  const loads = code.filter(i => i.op === 'load').map(i => i.notes?.[0]);
  expect(loads).toEqual(['prefix']);
});

test('expression ask rejects suspending and fire-and-forget Operations as wrong mode', () => {
  const grants = {
    http: { fetch: { mode: 'suspending' as const } },
    log: { write: { mode: 'fire-and-forget' as const } },
    clock: { now: { mode: 'immediate' as const } },
  };
  expect(() =>
    bodyCode('on t\n  return (ask clock for now)\nend t\n', 't', grants),
  ).not.toThrow();
  expect(() =>
    bodyCode('on t u\n  return (ask http to fetch u)\nend t\n', 't', grants),
  ).toThrow(/wrong mode/);
  expect(() =>
    bodyCode('on t\n  return (ask log to write "hi")\nend t\n', 't', grants),
  ).toThrow(/wrong mode/);
});
