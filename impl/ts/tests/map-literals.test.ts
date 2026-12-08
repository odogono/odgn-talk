// Map literal shorthand `{name}`, spread `{...m}` and bare `offer` keys
// (ADR 0189, #2444): parsing, load checks, lowering and `map-extend`.
import { describe, expect, test } from 'bun:test';
import type { LoadError } from '../src/errors';
import {
  checkSource,
  compileSource,
  defineCapability,
  disassemble,
  newGroup,
  parseSource,
  shape,
  type CodeUnit,
} from '../src/index';
import { deliver, loadScript } from '../src/machine';
import { readDisplay } from '../src/readers';
import { viewSource } from '../src/view';

const compile = (source: string): CodeUnit => {
  const result = compileSource(source, { name: 'test' });
  if (!result.unit) {
    throw new Error(
      result.error
        ? `${result.error.code} at ${result.error.tok.line}:${result.error.tok.col}`
        : result.diagnostics
            .map(d => `${d.code} at ${d.span.line}:${d.span.col}`)
            .join(', '),
    );
  }
  return result.unit;
};
const code = (source: string) => {
  const unit = compile(source);
  const body = unit.bodies[1]!;
  return disassemble(unit)
    .split('\n')
    .filter(line => /^ {2}\d{4} /.test(line))
    .slice(body.start, body.end)
    .map(line => line.slice(2));
};
// The instructions without their pcs and positions.
const ops = (source: string) =>
  code(source).map(line => line.replace(/^\d{4} \d+:\d+ /, ''));
const diagnostics = (source: string) =>
  checkSource(source).diagnostics.map(
    d => `${d.code} ${d.span.line}:${d.span.col}`,
  );
const run = (body: string, args: string[] = []) => {
  const params = args.map((_, i) => `p${i + 1}`).join(', ');
  const script = loadScript(compile(`on go ${params}\n${body}\nend go`));
  const r = deliver(
    script,
    'go',
    args.map(a => readDisplay(a)),
  );
  const outcome = r.finish();
  return {
    fuel: r.fuel,
    out:
      outcome.kind === 'completed'
        ? outcome.result.toString()
        : outcome.kind === 'errored'
          ? `error ${outcome.error.toString()}`
          : outcome.kind,
  };
};

describe('parsing', () => {
  test('shorthand, spread and keyed entries parse into one Map', () => {
    const result = parseSource(
      'on t a, b\n  put {a, ...b, offer: 1, "x y": 2} into m\nend t',
    );
    expect(result.error).toBeNull();
    const view = viewSource(
      checkSource('on t a, b\n  return {a, ...b, offer: 1, "x y": 2}\nend t')
        .tree!.root,
    );
    const ret = JSON.stringify(view);
    expect(ret).toContain('"key":"a"');
    expect(ret).toContain('"key":null');
    expect(ret).toContain('"key":"offer"');
  });

  test('`offer` is a bare key in Map Patterns and Shape fields', () => {
    expect(
      parseSource('on t m\n  let {offer: o} be m\n  return o\nend t').error,
    ).toBeNull();
    expect(
      parseSource('shape Deal is {offer: number}\non t\nend t').error,
    ).toBeNull();
  });

  test('a Reserved Word is never a shorthand', () => {
    const error = parseSource('on t\n  put {me} into m\nend t').error!;
    expect([error.code, error.tok.line, error.tok.col]).toEqual([
      'reserved word',
      2,
      8,
    ]);
  });

  test('`...` needs an expression', () => {
    const error = parseSource('on t\n  put {...} into m\nend t').error!;
    expect([error.code, error.tok.line, error.tok.col]).toEqual([
      'unexpected token',
      2,
      11,
    ]);
  });
});

describe('load checks', () => {
  test('a key written twice is a duplicate, shorthand included', () => {
    expect(diagnostics('on t a\n  put {a, b: 1, a: 2} into m\nend t')).toEqual([
      'duplicate key 2:17',
    ]);
    expect(diagnostics('on t a\n  put {a: 1, a} into m\nend t')).toEqual([
      'duplicate key 2:14',
    ]);
  });

  test("a spread's keys never count as written", () => {
    expect(diagnostics('on t a\n  put {...a, x: 1} into m\nend t')).toEqual([]);
    expect(
      diagnostics('on t a\n  put {...a, x: 1, ...a, x: 2} into m\nend t'),
    ).toEqual(['duplicate key 2:26']);
  });

  test('a shorthand reads its Name, with the usual rules', () => {
    expect(diagnostics('on t\n  put {missing} into m\nend t')).toEqual([
      'unknown name 2:8',
    ]);
    expect(
      diagnostics('on t a\n  put fn() -> {a} into f\n  return f\nend t'),
    ).toEqual([]);
    expect(
      diagnostics('constant c = {x: 1}\nconstant d = {c}\non t\nend t'),
    ).toEqual([]);
  });

  test('a Capability argument with a spread is not a closed literal', () => {
    const post = defineCapability('feed', {
      post: {
        mode: 'fire-and-forget',
        args: [shape.map({ title: shape.text })],
        cost: { fuel: 0 },
        fire: () => {},
      },
    });
    const grants = { feed: post.grant(['post'], undefined) };
    const codes = (line: string) => {
      try {
        newGroup({ name: 'g' }).load({
          name: 's',
          source: `on go m\n  ${line}\nend go`,
          grants,
        });
        return [];
      } catch (error) {
        return (error as LoadError).diagnostics.map(d => d.code);
      }
    };
    expect(codes('tell feed to post {body: 1}')).toEqual(['wrong argument']);
    expect(codes('tell feed to post {...m, body: 1}')).toEqual([]);
    expect(codes('tell feed to post {...m}')).toEqual([]);
  });
});

describe('lowering', () => {
  test('a shorthand lowers as its keyed entry', () => {
    expect(ops('on t id\n  return {id, x: 1}\nend t')).toEqual(
      ops('on t id\n  return {id: id, x: 1}\nend t'),
    );
  });

  test('spreads and later runs join with map-extend at their positions', () => {
    expect(code('on t a, b\n  return {...a, x: 1, ...b}\nend t')).toEqual([
      '0002 2:10 map 1 0 ; []',
      '0003 2:14 load 1 ; a',
      '0004 2:11 map-extend',
      '0005 2:20 const 2 ; 1',
      '0006 2:10 map 3 1 ; ["x"]',
      '0007 2:10 map-extend',
      '0008 2:26 load 2 ; b',
      '0009 2:23 map-extend',
      '0010 2:3 return',
      '0011 3:1 const 0 ; nothing',
      '0012 3:1 return',
      '0013 3:1 clause-fail',
    ]);
  });

  test('a literal without a spread is still one map', () => {
    expect(code('on t a\n  return {a, offer: 2}\nend t').slice(0, 3)).toEqual([
      '0002 2:11 load 1 ; a',
      '0003 2:21 const 1 ; 2',
      '0004 2:10 map 2 2 ; ["a", "offer"]',
    ]);
  });
});

describe('map-extend', () => {
  test('a later value wins and a present key keeps its place', () => {
    expect(
      run('  return {...p1, b: 9, ...p2}', ['{a: 1, b: 2}', '{c: 3, a: 4}'])
        .out,
    ).toBe('{a: 4, b: 9, c: 3}');
    expect(run('  return {z: 0, ...{}, ...{z: 1}}').out).toBe('{z: 1}');
  });

  test('a spread that is not a map raises `wrong kind` at its `...`', () => {
    for (const [value, got] of [
      ['nothing', 'nothing'],
      ['[1]', 'list'],
      ['"a"', 'text'],
    ]) {
      const { out } = run(`  return {a: 1, ...${value}}`);
      expect(out).toContain('code: "wrong kind"');
      expect(out).toContain('expected: "map"');
      expect(out).toContain(`got: "${got}"`);
      expect(out).toContain('line: 2, column: 17');
    }
  });

  test('charges its rate on the merged result', () => {
    // An empty `map` (2) and `map-extend`: 4 + ceil(entries(result) / 16).
    const plain = run('  return {a: 1, b: 2}').fuel;
    expect(run('  return {...{a: 1, b: 2}}').fuel).toBe(plain + 2 + 4 + 1);
  });
});
