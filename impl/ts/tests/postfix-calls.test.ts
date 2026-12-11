// Postfix Function Value calls (ADR 0197, #2490): parsing, load checks,
// lowering, and execution in the TS Core.
import { describe, expect, test } from 'bun:test';
import {
  checkSource,
  compileSource,
  disassemble,
  newGroup,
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

const code = (source: string, bodyIndex = 1) => {
  const unit = compile(source);
  const body = unit.bodies[bodyIndex]!;
  return disassemble(unit)
    .split('\n')
    .filter(line => /^ {2}\d{4} /.test(line))
    .slice(body.start, body.end)
    .map(line => line.slice(2));
};

const diagnostics = (source: string) =>
  checkSource(source).diagnostics.map(
    d => `${d.code} ${d.span.line}:${d.span.col}`,
  );

const run = (source: string, message = 'go', args: string[] = []) => {
  const script = loadScript(compile(source));
  const r = deliver(
    script,
    message,
    args.map(a => readDisplay(a)),
  );
  const outcome = r.finish();
  return outcome.kind === 'completed'
    ? outcome.result.toString()
    : outcome.kind === 'errored'
      ? `error ${outcome.error.toString()}`
      : outcome.kind;
};

describe('parsing', () => {
  test('postfix calls in expressions and Name-rooted CallStatements parse', () => {
    const exprs = parseSource(
      [
        'on t rule, handlers, event, v',
        '  put times(3)(14) into fortyTwo',
        '  put (the transform of rule)(v) into out',
        '  put (item 2 of handlers)(event) into res',
        "  put rule's transform(v) into out2",
        "  put f(v)'s cb(1, 2)'s tag into tag",
        '  put it(v) into r',
        '  put (given x: x + 1)(5) into six',
        '  put 42(1) into runtimeErr',
        'end t',
      ].join('\n'),
    );
    expect(exprs.error).toBeNull();

    const stmts = parseSource(
      [
        'on t rule, doc, url',
        '  multiplier(3)(14)',
        '  multiplier(3)(14) into fortyTwo',
        '  makeFetcher(url)() into body and wait',
        "  rule's onSave(doc)",
        "  rule's onSave(doc) into ok and wait",
        "  f(doc)'s cb(1) into out and wait",
        'end t',
      ].join('\n'),
    );
    expect(stmts.error).toBeNull();
  });

  test('rejects spaced `(`, non-Name statement roots, non-call tails and Container calls', () => {
    const cases = [
      ['on b\n  put times(3) (14) into y\nend b', 'unexpected token', 2, 16],
      [
        'on b rule, doc\n  (the onSave of rule)(doc)\nend b',
        'unexpected token',
        2,
        3,
      ],
      ['on b x\n  it(x)\nend b', 'unexpected token', 2, 3],
      ["on b rule\n  rule's transform\nend b", 'unexpected token', 2, 19],
      ["on b x\n  f(x)'s y\nend b", 'unexpected token', 2, 11],
      ["on b x, y\n  put 1 into f(x)(y)'s z\nend b", 'not a container', 2, 14],
    ] as const;
    for (const [source, expectedCode, line, col] of cases) {
      const error = parseSource(source).error!;
      expect([error.code, error.tok.line, error.tok.col]).toEqual([
        expectedCode,
        line,
        col,
      ]);
    }
  });
});

describe('load checks', () => {
  test('reports restricted-context diagnostics at `(` when nothing earlier is refused', () => {
    expect(diagnostics('on go x where abs(-1)(2)\n  return x\nend go')).toEqual(
      ['not in a guard 1:22'],
    );
    expect(
      diagnostics(
        'function f n\n  return n\nend f\non go x where f(1)(2)\n  return x\nend go',
      ),
    ).toEqual(['not in a guard 4:15', 'not in a guard 4:19']);
    expect(
      diagnostics(
        'on go b\n  match b\n    when << body: (abs(-1)(2)) bytes >> then return body\n  end match\nend go',
      ),
    ).toEqual(['not in a guard 3:27']);
    expect(
      diagnostics(
        'on go xs\n  return every item of xs whose abs(it)(2)\nend go',
      ),
    ).toEqual(['not in a whose 2:40']);
    expect(diagnostics('constant k = (given x: x + 1)(5)\n')).toEqual([
      'not constant 1:30',
    ]);
    expect(
      diagnostics('function f n\n  return n\nend f\nconstant k = f(1)(2)\n'),
    ).toEqual(['not constant 4:14']);
    expect(diagnostics('constant k = 42(1)\n')).toEqual(['not constant 1:16']);
    expect(
      diagnostics(
        'function f n\n  return given m: n + m\nend f\non go\n  return << <<1, 2>> as (f(1)(1)) bytes >>\nend go',
      ),
    ).toEqual([]);
  });

  test('reports not a value on parenthesised Built-ins and Handlers', () => {
    expect(diagnostics('on go\n  return (abs)(-5)\nend go')).toEqual([
      'not a value 2:11',
    ]);
    expect(
      diagnostics('on h x\n  return x\nend h\non go\n  return (h)(1)\nend go'),
    ).toEqual(['not a value 5:11']);
  });

  test('enforces Join, Timeout and no-suspension rules on chained CallStatements', () => {
    expect(
      diagnostics(
        "on go rule, doc\n  wait for all\n    rule's onSave(doc) and wait\n  end wait\nend go",
      ),
    ).toEqual(['empty join 2:3', 'not in a join 3:5']);
    expect(
      diagnostics(
        "on go rule, doc\n  with timeout of 1 s\n    rule's onSave(doc) and wait\n  end timeout\nend go",
      ),
    ).toEqual(['empty timeout 2:3', 'not in a timeout 3:5']);
    expect(
      diagnostics(
        "function f rule, doc\n  rule's onSave(doc) and wait\n  return it\nend f",
      ),
    ).toEqual(["can't suspend here 2:16"]);
  });
});

describe('lowering', () => {
  test('chained call anchors inner named call on name and outer call-value on `(`', () => {
    const ins = code(
      [
        'function times k',
        '  return given x: x * k',
        'end times',
        'on go',
        '  put times(3)(14) into y',
        '  return y',
        'end go',
      ].join('\n'),
      2,
    );
    expect(ins.slice(0, 4)).toEqual([
      '0007 5:13 const 1 ; 3',
      '0008 5:7 call 1 1 ; times',
      '0009 5:16 const 2 ; 14',
      '0010 5:15 call-value 1',
    ]);
  });

  test('chained CallStatement emits call-value-wait only on the outermost call, anchored at `(`', () => {
    const ins = code(
      [
        'function makeFetcher u',
        '  return given: u',
        'end makeFetcher',
        'on go url',
        '  makeFetcher(url)() into body and wait',
        '  return body',
        'end go',
      ].join('\n'),
      2,
    );
    expect(ins.slice(0, 5)).toEqual([
      '0007 5:15 load 1 ; url',
      '0008 5:3 call 1 1 ; makeFetcher',
      '0009 5:19 call-value-wait 0',
      '0010 5:3 store 0 ; it',
      '0011 5:27 move 0 2 ; it, body',
    ]);
  });
});

describe('execution', () => {
  test('evaluates chained, parenthesised, possessive, `it` and immediate Lambda calls', () => {
    const source = [
      'function times k',
      '  return given x: x * k',
      'end times',
      'function identity x',
      '  return x',
      'end identity',
      'on go',
      '  put {transform: given v: v + 10} into rule',
      '  put [given x: x * 2, given x: x * 3] into handlers',
      '  put times(3)(14) into a',
      '  put (the transform of rule)(5) into b',
      "  put rule's transform(7) into c",
      '  put (item 2 of handlers)(4) into d',
      '  put (given x: x + 1)(5) into e',
      '  identity(given x: x - 1)',
      '  put it(10) into f',
      '  put the transform of identity(rule) into g',
      '  return [a, b, c, d, e, f, g(2)]',
      'end go',
    ].join('\n');
    expect(run(source)).toBe('[42, 15, 17, 12, 6, 9, 12]');
  });

  test('Name-rooted CallStatement writes `it` and Result Target', () => {
    const source = [
      'on go',
      '  put {double: given n: n * 2} into rule',
      "  rule's double(21) into doubled",
      '  return [it, doubled]',
      'end go',
    ].join('\n');
    expect(run(source)).toBe('[42, 42]');
  });

  test('wrong kind and wrong arity anchor `at` on the computed call `(`', () => {
    const badKind = run(
      [
        'function notFn x',
        '  return x',
        'end notFn',
        'on go',
        '  return notFn(42)(1)',
        'end go',
      ].join('\n'),
    );
    expect(badKind).toContain('code: "wrong kind"');
    expect(badKind).toContain('expected: "function"');
    expect(badKind).toContain('got: "number"');
    expect(badKind).toContain('value: 42');
    expect(badKind).toContain('line: 5, column: 19');

    const badArity = run(
      [
        'function times k',
        '  return given x: x * k',
        'end times',
        'on go',
        '  return times(3)(1, 2)',
        'end go',
      ].join('\n'),
    );
    expect(badArity).toContain('code: "wrong arity"');
    expect(badArity).toContain('line: 5, column: 18');
  });

  test('chained CallStatement with `and wait` awaits a foreign Function Value', async () => {
    const group = newGroup({ name: 'test' });
    group.load({
      name: 'worker',
      source: ['on make', '  return {run: given n: n * 3}', 'end make'].join(
        '\n',
      ),
    });
    const caller = group.load({
      name: 'caller',
      source: [
        'on go',
        '  send make to worker into obj and wait',
        "  obj's run(14) into answer and wait",
        '  return [it, answer]',
        'end go',
      ].join('\n'),
    });
    const req = caller.request({ name: 'go' });
    group.pump(0n);
    const value = await req.result;
    expect(value.toString()).toBe('[42, 42]');
  });
});
