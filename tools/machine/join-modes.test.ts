// Reference checks for racing (`wait for first of`) and settled (`wait for each of`) Joins (ADR 0199, #2491).
import { expect, test } from 'bun:test';
import { newStats, parse } from '../grammar/parser';
import { CompileError, compileSource } from './compile';

const ops = (src: string) => {
  const unit = compileSource('s', 'script', src);
  const b = unit.bodies.find(b => b.name === 't')!;
  return {
    body: b,
    code: unit.code.slice(b.start, b.end).map(i => [i.op, ...i.args].join(' ')),
  };
};

test('wait for all keeps operand-free join-start', () => {
  const { body, code } = ops(
    'on t\n  wait for all\n    ask g to op and wait\n  end wait\nend t\n',
  );
  expect(body.maySuspend).toBe(true);
  expect(code).toContain('join-start');
  expect(code).not.toContain('join-start all');
  expect(code).toContain('join-end');
});

test.each(['first', 'each'] as const)(
  'wait for %s of lowers to join-start %s with zero relexes',
  mode => {
    const src = `on t url\n  wait for ${mode} of\n    ask primary to fetch url into a and wait\n    send work with url to me into b and wait\n  end wait\nend t\n`;
    const stats = newStats();
    expect(parse(src, stats).error).toBeNull();
    expect(stats.relexes).toEqual([]);
    expect(stats.sites.get('join-of')).toBe(1);
    const { body, code } = ops(src);
    expect(body.maySuspend).toBe(true);
    const start = code.indexOf(`join-start ${mode}`);
    expect(start).toBeGreaterThan(-1);
    const end = code.indexOf('join-end', start);
    expect(end).toBeGreaterThan(start);
    expect(code[end + 1]).toBe('store 0');
    expect(
      code.some(c => c.startsWith('join-ask primary fetch 1 local ')),
    ).toBe(true);
    expect(code.some(c => c.startsWith('join-send work 1 local '))).toBe(true);
  },
);

test('first and each stay valid Handler, event, and variable names with zero relexes', () => {
  const ok = [
    'on first x',
    '  return x',
    'end first',
    'on each',
    '  return 1',
    'end each',
    'on t target',
    '  put 1 into first',
    '  put 2 into each',
    '  send first with 1 to target',
    '  send each to target',
    '  wait for first',
    '  wait for first x or 5 s',
    '  wait for each',
    '  if first = 1 then wait for first',
    '  wait for',
    '    when first then say "ok"',
    '    when each then say "ok"',
    '  end wait',
    '  return first + each',
    'end t',
    '',
  ].join('\n');
  const stats = newStats();
  expect(parse(ok, stats).error).toBeNull();
  expect(stats.relexes).toEqual([]);
  expect(stats.sites.get('join-of')).toBe(4);
});

test.each(['first', 'each'] as const)(
  'wait for %s of enforces join-body load errors',
  mode => {
    expect(() =>
      compileSource(
        's',
        'script',
        `on h\n  return 1\nend h\non t\n  wait for ${mode} of\n    h and wait\n  end wait\nend t\n`,
      ),
    ).toThrow(CompileError);
  },
);
