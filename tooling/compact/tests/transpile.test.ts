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
        '  put item 1 of args otherwise "Guest" into name',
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

  test('preserves operator precedence including unary minus with power and ! with ==', () => {
    const src = [
      'on start(args) {',
      '  a = -2 ** 3',
      '  b = 2 ** 3 ** 2',
      '  c = !true == false',
      '  d = 10 % 3',
      '  e = 10 div 3',
      '  say(`${a},${b},${c},${d},${e}`)',
      '}',
      '',
    ].join('\n');

    const { said } = runCompactScript(src);
    expect(said).toEqual(['-8,512,true,1,3']);
  });

  test('avoids generated-name collisions with reserved locals and user _nt_* names', () => {
    const src = [
      'fn idx() {',
      '  return 1',
      '}',
      'on start(args) {',
      '  _nt_add = "user-var"',
      '  _nt_idx_0 = "user-temp"',
      '  add = "reserved-local"',
      '  picked = args[idx()] ?? "none"',
      '  m = {add, _nt_add, _nt_idx_0}',
      '  say(`${m.add}|${m._nt_add}|${m._nt_idx_0}|${picked}`)',
      '}',
      '',
    ].join('\n');

    const { said, result } = runCompactScript(src, ['zero', 'one']);
    expect(said).toEqual(['reserved-local|user-var|user-temp|one']);
    // Ensure generated names did not shadow `_nt_add` or `_nt_idx_0`.
    expect(result.source).toContain('_nt_add_1');
    expect(result.source).toContain('_nt_idx_0_1');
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

  test('rejects unsupported Milestone 2+ syntax explicitly with no partial output', () => {
    const unsupported = [
      'on start(args) { say("hi"); }',
      'on start(args) {\n  if true { say("x") }\n}',
      'on start(args) {\n  for x in args { say(x) }\n}',
      'on start(args) {\n  x = args[0:2]\n}',
      'on start(args) {\n  x = args[word 0]\n}',
      'on start(args) {\n  args[0] = "x"\n}',
      'on start(args) {\n  x = true ? 1 : 2\n}',
      'on start(args) {\n  f = (x) => x + 1\n}',
      'on start(args) {\n  r = 1..10\n}',
      'use { trim } from text\non start(args) {}',
      'shape Customer = { name: text }',
      'private fn helper() { return 1 }',
      'on start(args) queued { say("x") }',
      'on start(args) {\n  send other.ping()\n}',
      'on start(args) {\n  ask clock.now()\n}',
      'on start(args) {\n  try { say("x") }\n}',
      'on start(args) {\n  match args { _ => { say("x") } }\n}',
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
});
