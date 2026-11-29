// Reference checks for Path lowering (ADR 0184, #2365). The Cores' corpus
// cases exercise the same forms.
import { expect, test } from 'bun:test';
import { compileSource } from './compile';

const ops = (body: string, params = 'c, i, j') => {
  const unit = compileSource(
    's',
    'script',
    `on t ${params}\n${body}\nend t\n`,
    {},
  );
  const b = unit.bodies.find(b => b.name === 't')!;
  return unit.code.slice(b.start, b.end).map(i => i.op);
};

test('each hole is checked before the next is evaluated', () => {
  const code = ops('  put /${i}/${j} into p');
  const at = (op: string, from = 0) => code.indexOf(op, from);
  const first = at('make-path');
  expect(first).toBeGreaterThan(-1);
  // The second hole's `load` comes after the first `make-path`.
  expect(code.slice(first + 1)).toContain('make-path');
  expect(code.filter(op => op === 'make-path').length).toBe(2);
});

test('computed Path levels of a write are evaluated in source order', () => {
  const unit = compileSource(
    's',
    'script',
    'on t c\n  put 1 into c at f() at g()\nend t\nfunction f\n  return /a\nend f\nfunction g\n  return /b\nend g\n',
    {},
  );
  const b = unit.bodies.find(b => b.name === 't')!;
  const called = unit.code
    .slice(b.start, b.end)
    .filter(i => i.op === 'call')
    .map(i => unit.bodies[Number(i.args[0])]?.name);
  expect(called).toEqual(['f', 'g']);
});

test('deleting through a missing ancestor writes nothing back', () => {
  const code = ops('  delete c at /missing at /x');
  const test = code.indexOf('test-path');
  const del = code.indexOf('path-delete');
  expect(test).toBeGreaterThan(-1);
  expect(test).toBeLessThan(del);
});

test('a zero, zero-padded or too large literal position is bad position', () => {
  for (const p of ['/0', '/-0', '/007', '/2147483648']) {
    expect(() => ops(`  put ${p} into q`)).toThrow('bad position');
  }
  expect(() => ops('  put /2147483647 into q')).not.toThrow();
});
