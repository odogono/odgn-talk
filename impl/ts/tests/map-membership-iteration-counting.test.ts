// Map membership with `is in`, map iteration with `repeat for each`, and
// `repeat … counting i` pass counters (ADR 0198, #2489).
import { describe, expect, test } from 'bun:test';
import {
  checkSource,
  compileSource,
  disassemble,
  parseSource,
  type CodeUnit,
} from '../src/index';
import { deliver, loadScript } from '../src/machine';
import { readDisplay } from '../src/readers';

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
    alloc: r.alloc,
    fuel: r.fuel,
    out:
      outcome.kind === 'completed'
        ? outcome.result.toString()
        : outcome.kind === 'errored'
          ? `error ${outcome.error.toString()}`
          : outcome.kind,
  };
};

describe('map membership (`is in` / `is not in`)', () => {
  test('tests key presence including keys holding nothing, and returns false for non-text', () => {
    const res = run(
      `return [
        "a" is in {a: 1, b: nothing},
        "b" is in {a: 1, b: nothing},
        "c" is in {a: 1, b: nothing},
        "c" is not in {a: 1, b: nothing},
        "b" is not in {a: 1, b: nothing},
        1 is in {a: 1},
        nothing is in {a: nothing},
        "a" is in {}
      ]`,
    );
    expect(res.out).toBe(
      '[true, true, false, true, false, false, false, false]',
    );
  });

  test('supports ignoring case via case-folded key scan', () => {
    const res = run(
      `return [
        "A" is in {a: 1, b: 2} ignoring case,
        "A" is in {a: 1, b: 2},
        "B" is not in {a: 1, b: 2} ignoring case,
        "Z" is in {a: 1, b: 2} ignoring case,
        1 is in {a: 1} ignoring case
      ]`,
    );
    expect(res.out).toBe('[true, false, false, false, false]');
  });

  test('charges scanned = 1 (3 Fuel) for exact map member and linear under ignoring case', () => {
    const exactSmall = run('return "a" is in p1', ['{a: 1}']);
    const exactLarge = run('return "z" is in p1', [
      '{a: 1, b: 2, c: 3, d: 4, e: 5, z: 6}',
    ]);
    expect(exactSmall.fuel).toBe(exactLarge.fuel);

    const foldedEarly = run('return "A" is in p1 ignoring case', [
      '{a: 1, b: 2, c: 3, d: 4}',
    ]);
    const foldedLate = run('return "D" is in p1 ignoring case', [
      '{a: 1, b: 2, c: 3, d: 4}',
    ]);
    expect(foldedLate.fuel).toBeGreaterThan(foldedEarly.fuel);
  });

  test('keeps wrong kind expected "list" for non-list/map/range right operand', () => {
    const res = run('return "a" is in 42');
    expect(res.out).toContain('code: "wrong kind"');
    expect(res.out).toContain('expected: "list"');
  });
});

describe('map iteration (`repeat for each p in m`)', () => {
  test('walks a snapshot in insertion order yielding {key, value} maps', () => {
    const res = run(`
      put {b: 2, a: nothing, c: 3} into m
      put [] into out
      repeat for each {key, value} in m
        put 99 into the d of m
        delete the c of m
        put [key, value] after out
      end repeat
      return out
    `);
    expect(res.out).toBe('[["b", 2], ["a", nothing], ["c", 3]]');
  });

  test('empty map runs zero passes and charges size(result) allocation on non-empty map next', () => {
    const empty = run(`
      put [] into out
      repeat for each entry in {}
        put entry after out
      end repeat
      return out
    `);
    expect(empty.out).toBe('[]');

    const one = run('repeat for each entry in p1\nend repeat\nreturn 0', [
      '{a: 1}',
    ]);
    const two = run('repeat for each entry in p1\nend repeat\nreturn 0', [
      '{a: 1, b: 2}',
    ]);
    expect(two.alloc).toBeGreaterThan(one.alloc);
  });

  test('keeps wrong kind expected "list" for non-iterable values', () => {
    const res = run('repeat for each x in 42\nend repeat');
    expect(res.out).toContain('code: "wrong kind"');
    expect(res.out).toContain('expected: "list"');
  });
});

describe('pass counting (`repeat … counting i`)', () => {
  test('parses on all repeat forms and rejects invalid placements/targets', () => {
    expect(
      parseSource(
        'on t xs\n  repeat for each x in xs counting i\n  end repeat\nend t',
      ).error,
    ).toBeNull();
    expect(
      parseSource(
        'on t xs\n  repeat for each x in xs counting i collecting [i, x] into out\n  end repeat\nend t',
      ).error,
    ).toBeNull();
    expect(
      parseSource(
        'on t xs\n  repeat for each x in xs counting tell\n  end repeat\nend t',
      ).error?.code,
    ).toBe('reserved word');
    expect(
      parseSource(
        'on t xs\n  repeat for each x in xs collecting x into out counting i\n  end repeat\nend t',
      ).error?.code,
    ).toBe('unexpected token');
  });

  test("enforces can't write and name clash load diagnostics", () => {
    expect(
      diagnostics(`
        on t xs
          repeat for each x in xs counting i
            put 2 into i
          end repeat
        end t
      `),
    ).toEqual(["can't write 4:24"]);

    expect(
      diagnostics(`
        on t xs
          repeat for each i in xs counting i
          end repeat
        end t
      `),
    ).toEqual(['name clash 3:44']);

    expect(
      diagnostics(`
        on t xs
          repeat for each x in xs counting i collecting x into i
          end repeat
        end t
      `),
    ).toEqual(['name clash 3:64']);

    expect(
      diagnostics(`
        on t xs
          repeat for each x in xs counting i
            repeat 2 times counting i
            end repeat
          end repeat
        end t
      `),
    ).toEqual(["can't write 4:37"]);

    expect(
      diagnostics(`
        function f
          return 1
        end f
        on t xs
          repeat for each x in xs counting i
            f() into i
          end repeat
        end t
      `),
    ).toEqual(["can't write 7:22"]);
  });

  test('lowers repeat e times counting i with pop before counter increment', () => {
    const list = ops(`
      on t
        repeat 2 times counting i
        end repeat
      end t
    `);
    const nextIdx = list.findIndex(line => line.startsWith('next '));
    expect(list.slice(nextIdx, nextIdx + 6)).toEqual([
      expect.stringMatching(/^next /),
      'pop',
      'load 1 ; i',
      expect.stringMatching(/^const \d+ ; 1$/),
      'add',
      'store 1 ; i',
    ]);
  });

  test('counts from 1 on every repeat form, initializes to 0, and preserves exit/no-match counts', () => {
    const res = run(`
      put [] into out
      repeat for each n in 10..12 counting i
        put [i, n] after out
      end repeat
      put i into afterRange

      repeat for each x in [] counting i
      end repeat
      put i into afterEmpty

      put [] into whileSeen
      repeat while w < 3 counting w
        put w after whileSeen
      end repeat

      put [] into untilSeen
      repeat until u = 2 counting u
        put u after untilSeen
      end repeat

      repeat forever counting f
        if f = 3 then exit repeat
      end repeat

      repeat for each x in ["a", "b", "c"] counting k collecting [k, x] into kept
        if x = "b" then next repeat
      end repeat

      try
        repeat for each [a, b] in [[1, 2], 99] counting badIdx
        end repeat
      catch _
      end try

      return [out, afterRange, afterEmpty, whileSeen, untilSeen, f, kept, badIdx]
    `);
    expect(res.out).toBe(
      '[[[1, 10], [2, 11], [3, 12]], 3, 0, [1, 2, 3], [1, 2], 3, [[1, "a"], [3, "c"]], 2]',
    );
  });
});
