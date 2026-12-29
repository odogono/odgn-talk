import { describe, expect, test } from 'bun:test';
import {
  consoleCapability,
  coreVersions,
  createCore,
  list,
  text,
} from '@northtalk/ts';
import {
  DEFAULT_LIMITS,
  formatDiagnostic,
  parse,
  tokenize,
  transpile,
} from '../src/index';

const runCompactScript = (
  source: string,
  args: string[] = [],
  filename = 'test.nt',
) => {
  const result = transpile(source, { filename });
  if (!result.ok) {
    throw new Error(
      `Transpile failed: ${result.diagnostics.map(d => formatDiagnostic(d)).join('\n')}`,
    );
  }
  const core = createCore();
  const group = core.newGroup({ name: 'test' });
  const said: string[] = [];
  const consoleCap = consoleCapability(
    {
      write: (_call, value) => {
        said.push(value.asText() ?? value.toString());
      },
      read: () => {
        throw new Error('unexpected read');
      },
    },
    { write: { fuel: 0 }, read: { fuel: 0 } },
  );
  group.load({
    name: 'test',
    source: result.source,
    grants: { console: consoleCap.grant('all', undefined) },
    grantsAsUsed: true,
  });
  group.script('test')!.deliver({
    name: 'start',
    args: [list(...args.map(a => text(a)))],
  });
  const pump = group.pump(0n);
  return { result, said, pump, group };
};

describe('@northtalk/compact grammar, lexing, parsing and emission', () => {
  test('transpiles the greeting deterministically and matches expected output', () => {
    const src = [
      'on start(args) {',
      '  name = args[0] ?? "Guest"',
      '  say(`Hello ${name}`)',
      '}',
      '',
    ].join('\n');

    const a = transpile(src, { filename: 'hello.nt' });
    const b = transpile(src, { filename: 'hello.nt' });
    expect(a.ok).toBe(true);
    if (!a.ok || !b.ok) {
      throw new Error('expected ok');
    }
    expect(a.source).toBe(
      [
        'on start args',
        '  put (if args is a map then the (0) of args else if args is a text then character 1 of args else if args is a bytes then byte 1 of args else item 1 of args) otherwise "Guest" into name',
        '  say `Hello ${name}`',
        'end start',
        '',
      ].join('\n'),
    );
    expect(a.source).toBe(b.source);
    expect(JSON.stringify(a.map)).toBe(JSON.stringify(b.map));
  });

  test('runs the greeting with Alex, no argument, and empty string', () => {
    const src = [
      'on start(args) {',
      '  name = args[0] ?? "Guest"',
      '  say(`Hello ${name}`)',
      '}',
      '',
    ].join('\n');

    expect(runCompactScript(src, ['Alex']).said).toEqual(['Hello Alex']);
    expect(runCompactScript(src, []).said).toEqual(['Hello Guest']);
    expect(runCompactScript(src, ['']).said).toEqual(['Hello ']);
  });

  test('tokenises comments, doc comments, strings, interpolation and Units with spans', () => {
    const src = [
      '/// Adds a shipping fee.',
      '// Line comment',
      '/* Multi-line',
      '   block comment */',
      'const rate = 0.08',
      'state weight = 5 kg + 250 g',
      'fn speed() {',
      '  return 500 mi / 4 hr',
      '}',
      'on start(args) {',
      String.raw`  s1 = "a\nb\tc"`,
      String.raw`  s2 = 'it\'s "quoted"'`,
      '  s3 = """',
      '    raw "line" 1',
      '    raw line 2',
      '  """',
      '  g = 9.81 m/s^2',
      '  say(`w=${weight} s=${speed()} g=${g}`)',
      '  say(s1)',
      '  say(s2)',
      '  say(s3)',
      '}',
      '',
    ].join('\n');

    const lex = tokenize(src, { filename: 'demo.nt' });
    expect(lex.ok).toBe(true);
    const parsed = parse(src, { filename: 'demo.nt' });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.program.kind).toBe('Program');
      expect(parsed.program.declarations.length).toBe(4);
      expect(parsed.program.declarations[0]!.docs[0]?.text).toBe(
        ' Adds a shipping fee.',
      );
    }

    const { result, said, pump } = runCompactScript(src, [], 'demo.nt');
    expect(result.source).toContain(
      '--| Adds a shipping fee.\nconstant rate = 0.08',
    );
    expect(
      pump.reports.every(
        r => r.kind !== 'run end' || r.outcome === 'completed',
      ),
    ).toBe(true);
    expect(said[0]).toBe('w=5.250 kg s=125 mi/hr g=9.81 m/s^2');
    expect(said[1]).toBe('a\nb\tc');
    expect(said[2]).toBe('it\'s "quoted"');
    expect(said[3]).toBe('  raw "line" 1\n  raw line 2');
  });

  test('handles escaped interpolation without evaluating or interpolating it', () => {
    const src = [
      'on start(args) {',
      '  name = "Alex"',
      '  say(`Hello ${name}, literal: \\${name} and \\${1 / 0}`)',
      '}',
      '',
    ].join('\n');

    const { said, result } = runCompactScript(src);
    expect(result.source).toContain('\\${name}');
    expect(result.source).toContain('\\${1 / 0}');
    expect(said).toEqual(['Hello Alex, literal: ${name} and ${1 / 0}']);
  });

  test('preserves operator precedence including unary minus with even power, ! with ==, and nested comparisons', () => {
    const src = [
      'on start(args) {',
      '  a = -2 ** 2',
      '  b = 2 ** 3 ** 2',
      '  c = !true == false',
      '  d = 10 % 3',
      '  e = 10 div 3',
      '  f = true == 1 < 2',
      '  g = 1 < 2 == true',
      '  h = 2 ** -2',
      '  say(`${a},${b},${c},${d},${e},${f},${g},${h}`)',
      '}',
      '',
    ].join('\n');

    const { said } = runCompactScript(src);
    expect(said).toEqual(['-4,512,true,1,3,true,true,0.25']);
  });

  test('chooses the bracket operation by receiver kind for strings, maps, lists, and unknown receivers', () => {
    const src = [
      'fn pick(x, k) {',
      '  return x[k]',
      '}',
      'on start(args) {',
      '  s = "fast,pan"',
      '  m = {foo: 2}',
      '  xs = ["fast", "pan"]',
      '  say("fast,pan"[0])',
      '  say({foo: 2}["foo"])',
      '  say(s[0])',
      '  say(s[-1])',
      '  say(m["foo"])',
      '  say(xs[0])',
      '  say(pick("fast,pan", 0))',
      '  say(pick({foo: 2}, "foo"))',
      '  say(pick(["fast", "pan"], 1))',
      '}',
      '',
    ].join('\n');

    const { said } = runCompactScript(src);
    expect(said).toEqual(['f', '2', 'f', 'n', '2', 'fast', 'f', '2', 'pan']);

    // Reassigning `start`'s `args` parameter switches it to unknown-kind dispatch.
    const reassigned = runCompactScript(
      [
        'on start(args) {',
        '  args = "fast,pan"',
        '  say(args[0])',
        '}',
        '',
      ].join('\n'),
    );
    expect(reassigned.said).toEqual(['f']);
  });

  test('preserves left-to-right evaluation order and early failure when hoisting indexes', () => {
    const src = [
      'state trace = ""',
      'fn first() {',
      '  trace = trace & "first,"',
      '  return 10',
      '}',
      'fn recv() {',
      '  trace = trace & "receiver,"',
      '  return [5]',
      '}',
      'fn idx() {',
      '  trace = trace & "index,"',
      '  return 0',
      '}',
      'on start(args) {',
      '  a = recv()[idx()]',
      '  b = first() + recv()[idx()]',
      '  say(`${a}|${b}|${trace}`)',
      '}',
      '',
    ].join('\n');

    const { said } = runCompactScript(src);
    expect(said).toEqual(['5|15|receiver,index,first,receiver,index,']);

    // If receiver throws, idx() must not run.
    const throwingSrc = [
      'fn badRecv() {',
      '  throw {code: "recv boom"}',
      '}',
      'fn idx() {',
      '  say("idx ran")',
      '  return 0',
      '}',
      'on start(args) {',
      '  say(badRecv()[idx()])',
      '}',
      '',
    ].join('\n');
    const throwingRun = runCompactScript(throwingSrc);
    const runEnd = throwingRun.pump.reports.find(r => r.kind === 'run end');
    expect(runEnd?.kind === 'run end' && runEnd.error?.code).toBe('recv boom');
    expect(throwingRun.said).toEqual([]);
  });

  test('strips template margins once per physical line across interpolation holes', () => {
    const src = [
      'on start(args) {',
      '  a = `',
      '    Hello ${args[0]}!',
      '    Hello ${args[0]}  friend',
      '  `',
      '  say(a)',
      '}',
      '',
    ].join('\n');

    const { said } = runCompactScript(src, ['Alex']);
    expect(said).toEqual(['  Hello Alex!\n  Hello Alex  friend']);
  });

  test('retains ordinary line and block comment spans during tokenization', () => {
    const lex = tokenize('// a\n/* b */ on start(args) {}', {
      filename: 'comments.nt',
    });
    expect(lex.ok).toBe(true);
    if (!lex.ok) {
      throw new Error('expected ok');
    }
    const allComments = lex.tokens.flatMap(t => t.leadingComments ?? []);
    expect(
      allComments.map(c => ({
        kind: c.kind,
        raw: c.raw,
        line: c.span.start.line,
        col: c.span.start.col,
      })),
    ).toEqual([
      { kind: 'line', raw: '// a', line: 1, col: 1 },
      { kind: 'block', raw: '/* b */', line: 2, col: 1 },
    ]);
  });

  test('honors newlines inside expression delimiters before postfix operators', () => {
    const src = [
      'on start(args) {',
      '  m = {a: 7}',
      '  say(args',
      '    [0])',
      '  say(m',
      '    .a)',
      '  say(m',
      '    ?.a)',
      '}',
      '',
    ].join('\n');

    const { said } = runCompactScript(src, ['ok']);
    expect(said).toEqual(['ok', '7', '7']);
  });

  test('renames explicit reserved parameters like it and me while preserving implicit me', () => {
    const src = [
      'fn readIt(it) {',
      '  return it',
      '}',
      'fn readMe(me) {',
      '  return me',
      '}',
      'on start(args) {',
      '  say(`${readIt("a")},${readMe("b")},${kindOf(me)}`)',
      '}',
      '',
    ].join('\n');

    const { said } = runCompactScript(src);
    expect(said).toEqual(['a,b,nothing']);
  });

  test('points at the exact unpaired surrogate escape and rejects uppercase 0X hex prefix', () => {
    const surrogateSrc = String.raw`on start(args) { say("\uD83D\uDE00\uD800") }`;
    const res = transpile(surrogateSrc, { filename: 'surrogate.nt' });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.diagnostics[0]!.code).toBe('invalid text escape');
      expect(res.diagnostics[0]!.line).toBe(1);
      expect(res.diagnostics[0]!.col).toBe(35);
    }

    const hexRes = transpile('on start(args) { say(0Xff) }', {
      filename: 'hex.nt',
    });
    expect(hexRes.ok).toBe(false);
    if (!hexRes.ok) {
      expect(hexRes.diagnostics[0]!.code).toBe('bad character');
      expect(hexRes.diagnostics[0]!.col).toBe(22);
    }
  });

  test('avoids generated-name collisions with reserved locals and user _nt_* names', () => {
    const src = [
      'fn idx() {',
      '  return 1',
      '}',
      'on start(args) {',
      '  _nt_add = "user-var"',
      '  _nt_recv_0 = "user-recv"',
      '  _nt_idx_1 = "user-temp"',
      '  add = "reserved-local"',
      '  picked = args[idx()] ?? "none"',
      '  m = {add, _nt_add, _nt_recv_0, _nt_idx_1}',
      '  say(`${m.add}|${m._nt_add}|${m._nt_recv_0}|${m._nt_idx_1}|${picked}`)',
      '}',
      '',
    ].join('\n');

    const { said, result } = runCompactScript(src, ['zero', 'one']);
    expect(said).toEqual(['reserved-local|user-var|user-recv|user-temp|one']);
    // Ensure generated names did not shadow `_nt_add`, `_nt_recv_0` or `_nt_idx_1`.
    expect(result.source).toContain('_nt_add_1');
    expect(result.source).toContain('_nt_recv_0_1');
    expect(result.source).toContain('_nt_idx_1_1');
  });

  test('rejects reserved public declaration names without silently renaming', () => {
    for (const [snippet, name] of [
      ['fn add(a, b) {\n  return a + b\n}\n', 'add'],
      ['on put(x) {\n  say(x)\n}\n', 'put'],
      ['state end = 1\n', 'end'],
      ['const to = 2\n', 'to'],
    ] as const) {
      const res = transpile(snippet, { filename: 'conflict.nt' });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.diagnostics[0]!.code).toBe('reserved public name');
        expect(res.diagnostics[0]!.message).toContain(`'${name}'`);
        expect('source' in res).toBe(false);
      }
    }
  });

  test('rejects unsupported syntax explicitly with no partial output', () => {
    const unsupported = [
      'on start(args) { say("hi"); }',
      'on start(args) {\n  args[0:2] = ["x"]\n}',
      'on start(args) {\n  x = args[0:2:1]\n}',
      'on start(args) {\n  say(wait ask clock.now())\n}',
      'on start(args) {\n  f(1, to: 2)\n}',
      'on start(args) {\n  f(...args)\n}',
      'fn helper() {\n  pass\n}',
    ];

    for (const src of unsupported) {
      const res = transpile(src, { filename: 'unsupported.nt' });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.diagnostics.length).toBeGreaterThan(0);
        expect(res.diagnostics[0]!.code).toBe('unsupported syntax');
        expect('source' in res).toBe(false);
        expect('map' in res).toBe(false);
      }
    }
  });

  test('rejects malformed input, bad units, bad escapes, and unpaired surrogates', () => {
    const badCases: readonly [string, string][] = [
      ['on start(args) { x = 5 s^-1 }', 'bad unit'],
      ['on start(args) { x = 2 m*ft }', 'bad unit'],
      ['on start(args) { x = 12 USD/month }', 'bad unit'],
      [String.raw`on start(args) { x = "\01" }`, 'invalid text escape'],
      [String.raw`on start(args) { x = "\9" }`, 'invalid text escape'],
      [String.raw`on start(args) { x = "\xZZ" }`, 'invalid text escape'],
      [String.raw`on start(args) { x = "\u123" }`, 'invalid text escape'],
      [String.raw`on start(args) { x = "\u{110000}" }`, 'invalid text escape'],
      [String.raw`on start(args) { x = "\uD800" }`, 'invalid text escape'],
      ['on start(args) { x = "unclosed\n}', 'unterminated text'],
      ['on start(args) { x = `unclosed }', 'unterminated text'],
      ['on start(args) { x = `${}` }', 'empty interpolation'],
      ['on start(args) { x = `${1', 'unterminated interpolation'],
      ['on start(args) { x = `${1` }', 'unterminated text'],
      ['on start(args) { /* unclosed }', 'unterminated comment'],
      ['on start(args) { x = naïve }', 'bad character'],
      ['on start(args) { x = "\uD800" }', 'invalid source'],
      [
        'on start(args) {\n  x = """\n    line\n      """\n}',
        'invalid text indentation',
      ],
    ];

    for (const [src, expectedCode] of badCases) {
      const res = transpile(src, { filename: 'malformed.nt' });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.diagnostics[0]!.code).toBe(expectedCode as never);
      }
    }
  });

  test('never evaluates user expressions during translation', () => {
    const src = [
      'on start(args) {',
      '  x = 1 / 0',
      '  throw {code: "should-not-run"}',
      '}',
      '',
    ].join('\n');

    const res = transpile(src, { filename: 'safe.nt' });
    expect(res.ok).toBe(true);
  });

  test('enforces nesting depth, source size, token count, and output growth limits', () => {
    const deepParens = `on start(args) {\n  x = ${'('.repeat(80)}1${')'.repeat(80)}\n}\n`;
    const deepRes = transpile(deepParens, { filename: 'deep.nt' });
    expect(deepRes.ok).toBe(false);
    if (!deepRes.ok) {
      expect(deepRes.diagnostics[0]!.code).toBe('limit exceeded');
    }

    const deepTemplates = `on start(args) {\n  x = ${'`${'.repeat(70)}1${'}`'.repeat(70)}\n}\n`;
    const tmplRes = transpile(deepTemplates, { filename: 'deep-tmpl.nt' });
    expect(tmplRes.ok).toBe(false);
    if (!tmplRes.ok) {
      expect(tmplRes.diagnostics[0]!.code).toBe('limit exceeded');
    }

    // Long left-associative binary chain and postfix chain must hit limit exceeded without RangeError.
    const longBinary = `on start(args) { say(1${'+1'.repeat(20_000)}) }`;
    const longBinRes = transpile(longBinary, { filename: 'long-bin.nt' });
    expect(longBinRes.ok).toBe(false);
    if (!longBinRes.ok) {
      expect(longBinRes.diagnostics[0]!.code).toBe('limit exceeded');
    }

    const longPostfix = `on start(args) { say(a${'.b'.repeat(2000)}) }`;
    const longPostRes = transpile(longPostfix, { filename: 'long-post.nt' });
    expect(longPostRes.ok).toBe(false);
    if (!longPostRes.ok) {
      expect(longPostRes.diagnostics[0]!.code).toBe('limit exceeded');
    }

    // Oversized newline-heavy input rejects size BEFORE scanning surrogates or indexing newlines.
    const oversizedWithSurrogate = `${'\n'.repeat(2048)}\uD800`;
    const sizeBeforeSurrogate = transpile(oversizedWithSurrogate, {
      filename: 'oversized.nt',
      limits: { maxSourceBytes: 1024 },
    });
    expect(sizeBeforeSurrogate.ok).toBe(false);
    if (!sizeBeforeSurrogate.ok) {
      expect(sizeBeforeSurrogate.diagnostics[0]!.code).toBe('limit exceeded');
      expect(sizeBeforeSurrogate.diagnostics[0]!.line).toBe(1);
      expect(sizeBeforeSurrogate.diagnostics[0]!.col).toBe(1);
    }

    const huge = `on start(args) {\n  x = "${'a'.repeat(2048)}"\n}\n`;
    const sizeRes = transpile(huge, {
      filename: 'huge.nt',
      limits: { maxSourceBytes: 1024 },
    });
    expect(sizeRes.ok).toBe(false);
    if (!sizeRes.ok) {
      expect(sizeRes.diagnostics[0]!.code).toBe('limit exceeded');
    }

    const manyTokens = `on start(args) {\n  x = ${Array.from({ length: 100 }, () => '1').join(' + ')}\n}\n`;
    const tokRes = transpile(manyTokens, {
      filename: 'tokens.nt',
      limits: { maxTokens: 30 },
    });
    expect(tokRes.ok).toBe(false);
    if (!tokRes.ok) {
      expect(tokRes.diagnostics[0]!.code).toBe('limit exceeded');
    }

    // Output growth limit aborts without partial output.
    const growthRes = transpile(
      'on start(args) {\n  x = args[i]\n  y = args[j]\n}\n',
      {
        filename: 'growth.nt',
        limits: { maxOutputBytes: 40, outputRatioFloor: 40 },
      },
    );
    expect(growthRes.ok).toBe(false);
    if (!growthRes.ok) {
      expect(growthRes.diagnostics[0]!.code).toBe('limit exceeded');
      expect('source' in growthRes).toBe(false);
    }

    expect(DEFAULT_LIMITS.maxDepth).toBeGreaterThan(0);
  });

  test('validates Host Manifest option when provided', () => {
    const src = 'on start(args) {\n  say("ok")\n}\n';
    const validManifest = JSON.stringify({
      kind: 'demo',
      version: '1',
      language: coreVersions.language,
      grants: [],
      libraries: [],
      messages: [],
      objectKinds: [],
      objects: [],
    });
    expect(
      transpile(src, { filename: 'ok.nt', manifest: validManifest }).ok,
    ).toBe(true);

    const badJson = transpile(src, { filename: 'ok.nt', manifest: '{bad' });
    expect(badJson.ok).toBe(false);
    if (!badJson.ok) {
      expect(badJson.diagnostics[0]!.code).toBe('invalid manifest');
    }

    const wrongLang = transpile(src, {
      filename: 'ok.nt',
      manifest: { kind: 'demo', version: '1', language: '0.0', grants: [] },
    });
    expect(wrongLang.ok).toBe(false);
    if (!wrongLang.ok) {
      expect(wrongLang.diagnostics[0]!.code).toBe('invalid manifest');
    }
  });

  test('rejects malformed Milestone 5 binary patterns, try/offer/catch order, wait blocks, tell blocks, handler modifiers, and reserved names', () => {
    const cases: readonly (readonly [
      string,
      ('reserved public name' | 'unsupported syntax')?,
    ])[] = [
      // Malformed binary patterns & builds.
      ['on f(b) {\n  let <<x: 4 nibbles>> = b\n}\n'],
      ['on f(b) {\n  let <<x uint8>> = b\n}\n'],
      ['on f() {\n  x = <<1, 2\n}\n'],
      ['on f(b) {\n  let <<x: "a" bytes>> = b\n}\n'],
      ['on f(b) {\n  let <<1, <<2>>>> = b\n}\n'],
      // Invalid try / offer / recover / catch / finally ordering.
      [
        'on f() {\n  try {\n    say(1)\n  } catch err {\n    say(err)\n  } offer retry() {\n    return 0\n  }\n}\n',
      ],
      [
        'on f() {\n  try {\n    say(1)\n  } finally {\n    say(2)\n  } catch err {\n    say(err)\n  }\n}\n',
      ],
      [
        'on f() {\n  try {\n    say(1)\n  } finally {\n    say(2)\n  } finally {\n    say(3)\n  }\n}\n',
      ],
      // Malformed wait for blocks and wait from statements.
      ['on f() {\n  wait for {\n    ping(x) say(x)\n  }\n}\n'],
      [
        'on f() {\n  wait for {\n    ping(x) => say(x);\n  }\n}\n',
        'unsupported syntax',
      ],
      ['on f() {\n  wait for {\n    from peer ping(x) => say(x)\n  }\n}\n'],
      ['on f() {\n  r = wait from peer\n}\n'],
      // Malformed tell blocks.
      ['on f() {\n  tell console {\n    write("a")\n}\n'],
      [
        'on f() {\n  tell console {\n    write("a");\n  }\n}\n',
        'unsupported syntax',
      ],
      // Malformed handler modifiers and fallback handlers.
      ['on ping() queued, {\n  return 1\n}\n'],
      ['on error(e) during {\n  return 1\n}\n'],
      ['on any message() {\n  return 1\n}\n'],
      ['on any message(a, b) {\n  return 1\n}\n'],
      // Reserved NorthTalk public names in offer, choose, pass, and wait for.
      [
        'on f() {\n  try {\n    say(1)\n  } offer add(x) {\n    return x\n  }\n}\n',
        'reserved public name',
      ],
      ['on f() {\n  choose add(1)\n}\n', 'reserved public name'],
      ['on f() {\n  pass add\n}\n', 'reserved public name'],
      ['on f() {\n  wait for add(x)\n}\n', 'reserved public name'],
      [
        'on f() {\n  wait for {\n    add(x) => say(x)\n  }\n}\n',
        'reserved public name',
      ],
    ];
    for (const [src, expectedCode] of cases) {
      const res = transpile(src, { filename: 'neg.nt' });
      expect(res.ok, src).toBe(false);
      if (!res.ok && expectedCode) {
        expect(res.diagnostics[0]!.code, src).toBe(expectedCode);
      }
    }
  });
});
