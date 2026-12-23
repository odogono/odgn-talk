import { expect, test } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { coreVersions } from '@northtalk/ts';
import { readManifest } from '@northtalk/tooling/lint';
import { writeProjectFile } from '@northtalk/creative/project-file';
import { createTetrisProject } from '../../creative/src/examples/tetris';
import { analyzeWorkspace } from '../../stack/src/lsp/workspace';

const main = resolve(import.meta.dir, '../src/main.ts');
const corpus = resolve(import.meta.dir, '../../../corpus/sessions');
const run = (args: string[], stdin = '') => {
  const result = Bun.spawnSync([process.execPath, main, ...args], {
    stdin: new TextEncoder().encode(stdin),
  });
  return {
    code: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
};

test('the REPL collects doc blocks with declarations and refuses unsupported attachments', () => {
  const dir = mkdtempSync(join(tmpdir(), 'northtalk-docs-'));
  const transcript = join(dir, 'session.transcript');
  const exported = join(dir, 'session.talk');
  const input = [
    '--| Adds one.',
    '--|',
    '--|  spaces  ',
    'function inc n',
    ' return n + 1',
    'end inc',
    '--| invalid expression',
    'inc(2)',
    '--| unsupported',
    'use pad from text',
    '--| detached',
    '',
    'constant k = 2',
    '--| variable docs',
    'script variable v = 3',
    'inc(k)',
    `:export ${dir}`,
    ':quit',
    '',
  ].join('\n');
  expect(run(['--transcript', transcript], input)).toEqual({
    code: 0,
    stdout: '! bad arguments\n! bad arguments\n3\nwrote session.talk\n',
    stderr: '',
  });
  expect(readFileSync(exported, 'utf8')).toBe(
    '--| Adds one.\n--|\n--|  spaces  \nfunction inc n\n return n + 1\nend inc\n--| detached\n\nconstant k = 2\n--| variable docs\nscript variable v = 3\n',
  );
  expect(readFileSync(transcript, 'utf8')).toContain(
    '> --| Adds one.\n| --|\n| --|  spaces  \n| function inc n',
  );
  expect(run(['replay', transcript]).code).toBe(0);
});

test('the REPL chooses a Library offer and replays the recorded session', () => {
  const dir = mkdtempSync(join(tmpdir(), 'northtalk-recovery-'));
  const transcript = join(dir, 'session.transcript');
  const rows = resolve(
    import.meta.dir,
    '../../../corpus/recovery-offers/basic/rows.talk',
  );
  const input = [
    ':clock virtual 2026-09-30T10:00:00Z',
    `:library add rows ${rows}`,
    'use parseRows from rows',
    'function convert row',
    ' return row as number',
    'end convert',
    'on go',
    ' try',
    '  put parseRows(["5", "bad", "7"], convert) into rows',
    ' catch e before unwind where offerAvailable("useValue")',
    '  choose offer useValue(0)',
    ' end try',
    ' say rows',
    'end go',
    'go',
    ':quit',
    '',
  ].join('\n');
  expect(run(['--transcript', transcript], input)).toEqual({
    code: 0,
    stdout: '[5, 0, 7]\n',
    stderr: '',
  });
  expect(readFileSync(transcript, 'utf8')).toContain(
    '|   choose offer useValue(0)',
  );
  expect(run(['replay', transcript]).code).toBe(0);
});

test('the REPL reads Entries a line at a time and records a Transcript that replays', () => {
  const dir = mkdtempSync(join(tmpdir(), 'northtalk-'));
  const transcript = join(dir, 'session.transcript');
  const { code, stdout } = run(
    ['--transcript', transcript],
    [
      'put 2.50 GBP into price',
      'price * 3',
      'on greet name',
      '  say "hello " & name',
      'end greet',
      'greet "Ann"',
      'on echo',
      '  ask console to read and wait',
      '  say "got " & it',
      'end echo',
      'echo and wait',
      'typed',
      '1 + return',
      '',
      ':help',
      ':quit',
      '',
    ].join('\n'),
  );
  expect(code).toBe(0);
  expect(stdout).toStartWith(
    '7.50 GBP\nhello Ann\ngot typed\n! unexpected token at 1:5\n',
  );
  const recorded = readFileSync(transcript, 'utf8');
  expect(recorded).toContain('> on greet name\n|   say "hello " & name\n');
  expect(recorded).toContain('< typed\n');
  // `:help` and `:quit` aren't recorded.
  expect(recorded).not.toContain(':help');
  expect(run(['replay', transcript]).code).toBe(0);
});

test('the REPL asks user prompts, records their answers and replays them', () => {
  const dir = mkdtempSync(join(tmpdir(), 'northtalk-'));
  const transcript = join(dir, 'session.transcript');
  const { code, stdout, stderr } = run(
    ['--transcript', transcript],
    [
      ':grant user user',
      'on size',
      '  ask user to choose ["S", "M", "L"], {multiple: true} and wait',
      '  say it',
      'end size',
      'size and wait',
      '4',
      '3, 1',
      'ask user to enter "Name?", {default: "Ann"} and wait',
      '',
      'ask user to confirm "Sure?" and wait',
      'yes',
      'tell user to notify "Done", {title: "Backup"}',
      ':quit',
      '',
    ].join('\n'),
  );
  expect(code).toBe(0);
  expect(stdout).toBe('["S", "L"]\n* Backup: Done\n');
  // The questions aren't Session output, and a bad answer asks again.
  expect(stderr).toBe(
    [
      '? Choose any',
      '  1. S',
      '  2. M',
      '  3. L',
      '  numbers separated by commas, "none" for none, or an empty line to cancel',
      '? Choose any',
      '  1. S',
      '  2. M',
      '  3. L',
      '  numbers separated by commas, "none" for none, or an empty line to cancel',
      '? Name? [Ann]',
      '  an empty line gives the default',
      '? Sure? [y/N]',
      '',
    ].join('\n'),
  );
  const recorded = readFileSync(transcript, 'utf8');
  expect(recorded).toContain('~ session/r1.c1 ["S", "L"]\n');
  expect(recorded).toContain('~ session/r2.c1 "Ann"\n');
  expect(run(['replay', transcript]).code).toBe(0);
});

test('replay reports the first line that differs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'northtalk-'));
  const transcript = join(dir, 'changed.transcript');
  writeFileSync(
    transcript,
    readFileSync(
      join(corpus, 'virtual-clock/session.transcript'),
      'utf8',
    ).replace('[session/r2] tick 1', '[session/r2] tick 9'),
  );
  const { code, stderr } = run(['replay', transcript]);
  expect(code).toBe(1);
  expect(stderr).toContain('expected: [session/r2] tick 9');
  expect(stderr).toContain('actual:   [session/r2] tick 1');
});

test('replay writes the Trace it took', () => {
  const dir = mkdtempSync(join(tmpdir(), 'northtalk-'));
  const trace = join(dir, 'case.trace');
  const { code } = run([
    'replay',
    join(corpus, 'mocks/session.transcript'),
    '--trace',
    trace,
  ]);
  expect(code).toBe(0);
  expect(readFileSync(trace, 'utf8')).toBe(
    readFileSync(join(corpus, 'mocks/case.trace'), 'utf8'),
  );
});

test('a bad command line prints the usage', () => {
  const { code, stderr } = run(['replay']);
  expect(code).toBe(2);
  expect(stderr).toContain('Usage:');
});

test('fmt writes several files in place and check never writes them', () => {
  const dir = mkdtempSync(join(tmpdir(), 'northtalk-format-'));
  const first = join(dir, 'first.talk');
  const second = join(dir, 'second.talk');
  const source = 'on go\nsay  1+2\nend go\n';
  writeFileSync(first, source);
  writeFileSync(second, source);
  expect(run(['fmt', '--check', first, second]).code).toBe(1);
  expect(readFileSync(first, 'utf8')).toBe(source);
  expect(run(['fmt', first, second]).code).toBe(0);
  expect(readFileSync(first, 'utf8')).toBe('on go\n  say 1 + 2\nend go\n');
  expect(readFileSync(second, 'utf8')).toBe(readFileSync(first, 'utf8'));
  expect(run(['fmt', first, second, '--check']).code).toBe(0);
});

test('fmt reads stdin and check reports differences without printing source', () => {
  const source = 'on go\nsay 1\nend go';
  expect(run(['fmt', '-'], source)).toEqual({
    code: 0,
    stdout: 'on go\n  say 1\nend go',
    stderr: '',
  });
  const checked = run(['fmt', '--check', '-'], source);
  expect(checked.code).toBe(1);
  expect(checked.stdout).toBe('');
  expect(checked.stderr).toContain('not formatted');
});

test('fmt preserves syntax errors and processes the other files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'northtalk-format-'));
  const broken = join(dir, 'broken.talk');
  const valid = join(dir, 'valid.talk');
  const source = '  on go\nsay 1+\nend go';
  writeFileSync(broken, source);
  writeFileSync(valid, 'on go\nsay 1\nend go');
  const result = run(['fmt', broken, valid]);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain('unexpected token');
  expect(readFileSync(broken, 'utf8')).toBe(source);
  expect(readFileSync(valid, 'utf8')).toBe('on go\n  say 1\nend go');
  const stdin = run(['fmt', '-'], source);
  expect(stdin.code).toBe(1);
  expect(stdin.stdout).toBe(source);
});

test('fmt validates its command line and reports unreadable files', () => {
  expect(run(['fmt']).code).toBe(2);
  expect(run(['fmt', '--width', '4', '-']).code).toBe(2);
  expect(run(['fmt', '-', '-']).code).toBe(2);
  expect(run(['fmt', '/nonexistent/northtalk.talk']).code).toBe(1);
});

test('lint prints advice without rejecting a valid Script', () => {
  const dir = mkdtempSync(join(tmpdir(), 'northtalk-'));
  const file = join(dir, 'demo.talk');
  writeFileSync(file, 'on demo\nput {length: 1} into x\nend');
  const result = run(['lint', file]);
  expect(result.code).toBe(0);
  expect(result.stdout).toContain(
    `${file}:2:6: warning [key-shadows-property]`,
  );
});

test('lint recovers after syntax errors and returns a syntax failure separately from advice', () => {
  const dir = mkdtempSync(join(tmpdir(), 'northtalk-'));
  const file = join(dir, 'demo.talk');
  writeFileSync(
    file,
    'on demo\nput + into x\nput {length: 1} into x\nend demo',
  );
  const result = run(['lint', file]);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain(`${file}:2:5: unexpected token`);
  expect(result.stdout).toContain('[key-shadows-property]');
});

test.each([
  [
    'a Variant',
    '{type: "invoice"} or {type: "refund"}',
    'e',
    '{type: "invoice"}',
  ],
  [
    'a Tag',
    '{type: "invoice"} or {type: "refund"}',
    'the type of e',
    '"invoice"',
  ],
  ['a literal', '"invoice" or "refund"', 'e', '"invoice"'],
] as const)(
  'lint and the language server agree when a match misses %s',
  (_, shape, subject, pattern) => {
    const dir = mkdtempSync(join(tmpdir(), 'northtalk-'));
    const file = join(dir, 'demo.talk');
    const source = `shape Event is ${shape}\nfunction f e is an Event\n  match ${subject}\n    when ${pattern} then return 1\n  end match\nend f\n`;
    writeFileSync(file, source);
    const result = run(['lint', file]);
    expect(result.code).toBe(0);
    const uri = 'file:///demo.talk';
    const analysis = analyzeWorkspace(
      [{ uri, text: source, version: 1 }],
      null,
    );
    const [diagnostic, ...rest] = analysis.get(uri)!.diagnostics;
    expect(rest).toEqual([]);
    expect(diagnostic).toMatchObject({
      code: 'missing-variant',
      range: { start: { line: 2, character: 2 } },
    });
    expect(result.stdout).toBe(
      `${file}:3:3: warning [missing-variant] ${diagnostic!.message}\n`,
    );
  },
);

/** Files for linting together: `main` imports `events`, which `host` has. */
const program = () => {
  const dir = mkdtempSync(join(tmpdir(), 'northtalk-'));
  const write = (name: string, text: string) => {
    const file = join(dir, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
    return file;
  };
  const manifest = (libraries: { name: string; source: string }[]) =>
    write(
      'host.talk-manifest.json',
      JSON.stringify({
        kind: 'demo',
        version: '1',
        language: coreVersions.language,
        grants: [],
        libraries,
        messages: [],
        objectKinds: [],
        objects: [],
      }),
    );
  const events = write(
    'events.talk',
    'shape Event is {type: "a"} or {type: "b"} or {type: "c"}\n',
  );
  const main = write(
    'main.talk',
    'use Event from events\nfunction f e is an Event\n  match e\n    when {type: "a"} then return 1\n  end match\nend f\non go other\n  send move with "x" to other\n  return f({type: "a"})\nend go\n',
  );
  const mover = write(
    'mover.talk',
    'on move n is a number\n  put {length: n} into x\nend move\n',
  );
  return {
    dir,
    events,
    main,
    mover,
    write,
    host: manifest([
      { name: 'events', source: 'shape Event is {type: "a"} or {type: "b"}' },
    ]),
  };
};

test('lint checks a send against the Scripts given with it', () => {
  const { dir, events, main, mover } = program();
  const ids = (args: string[]) => {
    const result = run(['lint', ...args]);
    expect(result).toMatchObject({ code: 0, stderr: '' });
    return [...result.stdout.matchAll(/^(.*?):\d+:\d+: \w+ \[(.*?)]/gm)].map(
      m => `${basename(m[1]!)} ${m[2]}`,
    );
  };
  // No manifest names `events`, so it is a Script and the import is unknown.
  expect(ids([main, events])).toEqual([]);
  expect(ids([main, mover])).toEqual([
    'main.talk send-fits-no-clause',
    'mover.talk key-shadows-property',
  ]);
  // Nothing prints when a file can't be read.
  expect(run(['lint', mover, join(dir, 'missing.talk')])).toMatchObject({
    code: 2,
    stdout: '',
  });
});

test('lint takes a given file as the Library the manifest names', () => {
  const { dir, events, host, main, write } = program();
  // The manifest's own copy is enough, and a given file replaces it.
  const message = (...files: string[]) =>
    /No branch handles .* of Event/.exec(
      run(['lint', '--manifest', host, ...files]).stdout,
    )?.[0];
  expect(message(main)).toBe('No branch handles "b" of Event');
  expect(message(main, events)).toBe('No branch handles "b" or "c" of Event');
  expect(message(events, main)).toBe('No branch handles "b" or "c" of Event');

  // Two files can't both be `events`; one given twice is no clash.
  const again = write('other/events.talk', 'shape Event is text\n');
  const clash = run(['lint', '--manifest', host, main, events, again]);
  expect(clash).toMatchObject({ code: 2, stdout: '' });
  expect(clash.stderr).toContain(
    `${events} and ${again} are both the Library events`,
  );
  const link = join(dir, 'link');
  symlinkSync(dir, link);
  const linked = join(link, 'events.talk');
  expect(
    run(['lint', '--manifest', host, events, events, linked]),
  ).toMatchObject({ code: 0, stderr: '' });
  expect(run(['lint', events, again]).code).toBe(0);
});

test("lint gives the language server's findings, in the order files are given", () => {
  const { events, host, main, mover } = program();
  const uris = new Map([main, events, mover].map(f => [f, `file://${f}`]));
  const all = analyzeWorkspace(
    [...uris].map(([file, uri]) => ({
      uri,
      text: readFileSync(file, 'utf8'),
      ...(file === events ? { library: 'events' } : {}),
    })),
    readManifest(readFileSync(host, 'utf8')),
  );
  const order = [mover, main, events, mover];
  const expected = order.flatMap(file =>
    [...all.get(uris.get(file)!)!.lints]
      .sort((a, b) => a.span.start - b.span.start)
      .map(
        l =>
          `${file}:${l.span.line}:${l.span.col}: ${l.level} [${l.id}] ${l.message}\n`,
      ),
  );
  expect(expected.length).toBeGreaterThan(4);
  expect(run(['lint', '--manifest', host, ...order]).stdout).toBe(
    expected.join(''),
  );
});

test('lint suggests list splicing and never rejects nesting', () => {
  const dir = mkdtempSync(join(tmpdir(), 'northtalk-'));
  const file = join(dir, 'demo.talk');
  writeFileSync(
    file,
    'on demo\nput [] into acc\nput [1, 2] after acc\nend demo',
  );
  const result = run(['lint', file]);
  expect(result.code).toBe(0);
  expect(result.stdout).toContain(`${file}:3:1: hint [suggest-list-splice]`);
  expect(result.stdout).toContain('append its items instead');
  expect(result.stderr).toBe('');
});

test('lint accepts multiple files and rejects the removed profile option and missing files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'northtalk-'));
  const file = join(dir, 'demo.talk');
  writeFileSync(file, 'on demo\nend demo');
  expect(run(['lint', file, file]).code).toBe(0);
  expect(run(['lint', '--profile', 'beginner', file]).code).toBe(2);
  expect(run(['lint']).code).toBe(2);
  expect(run(['lint', join(dir, 'missing.talk')]).code).toBe(2);
});

test('the Bun command runs through a bin symlink', () => {
  const dir = mkdtempSync(join(tmpdir(), 'northtalk-'));
  const bin = join(dir, 'northtalk');
  symlinkSync(main, bin);
  const file = join(dir, 'demo.talk');
  writeFileSync(file, 'on demo\nput {length: 1} into x\nend demo');
  const result = Bun.spawnSync([process.execPath, bin, 'lint', file]);
  expect(result.exitCode).toBe(0);
  expect(result.stdout.toString()).toContain('[key-shadows-property]');
});

test('lint reads an explicit Host Manifest and keeps checker diagnostics out of its exit status', () => {
  const dir = mkdtempSync(join(tmpdir(), 'northtalk-'));
  const file = join(dir, 'demo.talk');
  const manifest = join(dir, 'host.talk-manifest.json');
  writeFileSync(
    file,
    'constant min = 1\non demo\nput missing into x\nend demo',
  );
  writeFileSync(
    manifest,
    JSON.stringify({
      kind: 'demo',
      version: '1',
      language: coreVersions.language,
      grants: [],
      libraries: [],
      messages: [],
      objects: [],
      objectKinds: [],
    }),
  );
  const result = run(['lint', '--manifest', manifest, file]);
  expect(result.code).toBe(0);
  expect(result.stdout).toContain('[unknown-message]');
  expect(result.stdout).toContain('[shadows-builtin]');
  expect(result.stderr).toBe('');
  expect(run(['lint', file]).stdout).not.toContain('[unknown-message]');
  expect(
    run(['lint', '--manifest', join(dir, 'missing.json'), file]).code,
  ).toBe(2);
  expect(run(['lint', '--manifest']).code).toBe(2);
  writeFileSync(manifest, '{}');
  expect(run(['lint', '--manifest', manifest, file]).code).toBe(2);
});

// A directory of Scripts under test, a Test Script and a Host Manifest
// granting `http`.
const testDir = (tests: string) => {
  const dir = mkdtempSync(join(tmpdir(), 'northtalk-'));
  writeFileSync(
    join(dir, 'counter.talk'),
    [
      'script variable n = 0',
      'on inc',
      '  add 1 to n',
      '  return n',
      'end inc',
      'on boom',
      '  throw {code: "bad"}',
      'end boom',
      'on later',
      '  wait for ping or 10 s',
      '  if it is nothing then return "timed out"',
      '  return "pinged"',
      'end later',
      'on fetch url',
      '  ask http to get url and wait',
      '  return it',
      'end fetch',
      'on log line',
      '  tell http to note line',
      'end log',
      'script variable rang = nothing',
      'on remind',
      '  ask clock for now',
      '  tell timer to schedule "r", it + 5 s, "ring", ["late"]',
      'end remind',
      'on forget',
      '  tell timer to cancel "r"',
      'end forget',
      'on ring note',
      '  put note into rang',
      'end ring',
      'on rung',
      '  return rang',
      'end rung',
      'on openDoor',
      '  if the label of frontDoor is "front" then set the isOpen of frontDoor to true',
      'end openDoor',
      '',
    ].join('\n'),
  );
  writeFileSync(join(dir, 'counter.test.talk'), tests);
  const manifest = join(dir, 'host.talk-manifest.json');
  writeFileSync(
    manifest,
    JSON.stringify({
      kind: 'demo',
      version: '1',
      language: coreVersions.language,
      grants: [
        {
          name: 'http',
          capability: 'http',
          operations: [
            { name: 'get', mode: 'suspending', args: ['text'] },
            { name: 'note', mode: 'fire-and-forget', args: ['text'] },
          ],
        },
      ],
      libraries: [],
      messages: [],
      objects: [{ name: 'frontDoor', kind: 'door' }],
      objectKinds: [
        {
          name: 'door',
          props: [
            { name: 'isOpen', shape: 'boolean', readOnly: false },
            { name: 'label', shape: 'text', readOnly: true },
          ],
          parentKinds: [],
        },
      ],
    }),
  );
  return { dir, manifest };
};

test('test runs each Test Handler against the Scripts beside it', () => {
  const { dir, manifest } = testDir(
    [
      'use assert, assertEqual from test',
      'script variable seed = 0',
      'on setup',
      '  put 5 into seed',
      'end setup',
      'on testIncrements',
      '  send inc to counter and wait',
      '  assertEqual(it, 1)',
      '  assertEqual(seed, 5)',
      'end testIncrements',
      'on testFreshGroup',
      '  send inc to counter and wait',
      '  assert(it = 1)',
      'end testFreshGroup',
      'on testWithParameters x',
      'end testWithParameters',
      'on helper',
      'end helper',
      '',
    ].join('\n'),
  );
  const { code, stdout } = run(['test', '--manifest', manifest, dir]);
  expect(code).toBe(0);
  const file = join(dir, 'counter.test.talk');
  expect(stdout).toBe(
    [
      `ok ${file} testIncrements`,
      `ok ${file} testFreshGroup`,
      '2 passed, 0 failed',
      '',
    ].join('\n'),
  );
});

test('test explains why no Handler Clause took an unhandled message', () => {
  const { dir, manifest } = testDir(
    [
      'on testShape',
      '  send inc with "two" to counter',
      'end testShape',
      '',
    ].join('\n'),
  );
  const { stdout } = run(['test', '--manifest', manifest, dir]);
  expect(stdout).toContain(
    'counter has no Handler for inc\n    clause 1: takes a different number of arguments\n',
  );
});

test('test reports a failed assertion, a background error and an unhandled message', () => {
  const { dir, manifest } = testDir(
    [
      'use assert, assertEqual from test',
      'use pad from text',
      'on testEqual',
      '  send inc to counter and wait',
      '  assertEqual(it, 2)',
      'end testEqual',
      'on testThrows',
      '  say "about to fail"',
      '  assert(false, "nope")',
      'end testThrows',
      'on testBackground',
      '  send boom to counter',
      'end testBackground',
      'on testUnhandled',
      '  send nope to counter',
      'end testUnhandled',
      'on testStuck',
      '  wait for never',
      'end testStuck',
      'on testStdlib',
      '  say pad("x", -1)',
      'end testStdlib',
      '',
    ].join('\n'),
  );
  const { code, stdout } = run(['test', '--manifest', manifest, dir]);
  expect(code).toBe(1);
  const file = join(dir, 'counter.test.talk');
  expect(stdout).toContain(
    `FAIL ${file}:5:3 testEqual\n  counterTest testEqual errored: {code: "assertion failed", expected: 2, actual: 1}\n`,
  );
  expect(stdout).toContain(
    `FAIL ${file}:9:3 testThrows\n  counterTest testThrows errored: {code: "assertion failed"}\n    nope\n  | about to fail\n`,
  );
  expect(stdout).toContain(
    `FAIL ${join(dir, 'counter.talk')}:7:3 testBackground\n  counter boom errored: {code: "bad"}\n`,
  );
  expect(stdout).toContain(
    `FAIL ${file}:14:1 testUnhandled\n  counter has no Handler for nope\n`,
  );
  expect(stdout).toContain(
    `FAIL ${file}:17:1 testStuck\n  testStuck waits for something that never comes\n`,
  );
  expect(stdout).toContain(
    `FAIL ${file}:21:7 testStdlib\n  counterTest testStdlib errored: {code: "out of domain", function: "pad", value: -1}\n`,
  );
  expect(stdout).toEndWith('0 passed, 6 failed\n');
  // --only picks tests by file and name.
  const only = run(['test', '--manifest', manifest, '--only', 'Equal', dir]);
  expect(only.stdout).toEndWith('0 passed, 1 failed\n');
  expect(run(['test', '--only', 'nothing', dir])).toMatchObject({
    code: 1,
    stderr: 'No tests found\n',
  });
});

// A Test Script whose failed assertEqual expects `expected`.
const pasteTest = (expected: string) =>
  [
    'use assertEqual from test',
    'on testPaste',
    '  put {} into m',
    '  put ("2026-09-27" as civil date) into the offer of m',
    '  put [quote & "x", "a" & newline & "${"] into the if of m',
    `  assertEqual(m, ${expected})`,
    'end testPaste',
    '',
  ].join('\n');

test('a failed assertEqual prints values that paste back as expected', () => {
  const { dir, manifest } = testDir(pasteTest('nothing'));
  const failed = run(['test', '--manifest', manifest, dir]);
  expect(failed.code).toBe(1);
  const actual = /, actual: (.*)}\n/.exec(failed.stdout)?.[1];
  expect(actual).toBe(
    '{offer: ("2026-09-27" as civil date), if: [`"x`, `a\\n\\${`]}',
  );
  writeFileSync(join(dir, 'counter.test.talk'), pasteTest(actual!));
  expect(run(['test', '--manifest', manifest, dir]).code).toBe(0);
});

test('test grants the Host Manifest as mocks the harness answers', () => {
  const { dir, manifest } = testDir(
    [
      'use assertEqual from test',
      'on testStub',
      '  tell harness to stub "http.get", {status: 200}',
      '  send fetch with "u" to counter and wait',
      '  assertEqual(it, {status: 200})',
      '  ask harness to calls "http.get"',
      '  assertEqual(it, [["u"]])',
      'end testStub',
      'on testFire',
      '  send log with "hi" to counter and wait',
      '  ask harness to calls "http.note"',
      '  assertEqual(it, [["hi"]])',
      'end testFire',
      'on testStubFail',
      '  tell harness to stubFail "http.get", {code: "missing"}',
      '  send fetch with "u" to counter',
      'end testStubFail',
      'on testUnstubbed',
      '  send fetch with "u" to counter',
      'end testUnstubbed',
      'on testUnknown',
      '  tell harness to stub "http.nope", 1',
      'end testUnknown',
      '',
    ].join('\n'),
  );
  const { code, stdout } = run(['test', '--manifest', manifest, dir]);
  expect(code).toBe(1);
  const file = join(dir, 'counter.test.talk');
  const counter = join(dir, 'counter.talk');
  expect(stdout).toContain(`ok ${file} testStub\n`);
  expect(stdout).toContain(`ok ${file} testFire\n`);
  expect(stdout).toContain(
    `FAIL ${counter}:15:3 testStubFail\n  counter fetch errored: {code: "missing", capability: "http", operation: "get"}\n`,
  );
  expect(stdout).toContain(
    `FAIL ${counter}:15:3 testUnstubbed\n  counter fetch errored: {code: "unstubbed call", capability: "http", operation: "get"}\n    No answer is queued for http.get\n`,
  );
  expect(stdout).toContain(
    `FAIL ${file}:22:3 testUnknown\n  counterTest testUnknown errored: {code: "no such operation", name: "http.nope", capability: "harness", operation: "stub"}\n`,
  );
  // Without the manifest, the Script that uses `http` doesn't load.
  expect(run(['test', dir]).stdout).toContain(`counter.talk doesn't load: `);
});

test('test runs on a virtual Clock the harness moves on', () => {
  const { dir, manifest } = testDir(
    [
      'use assertEqual from test',
      'on testTimeout',
      '  send later to counter and wait',
      '  assertEqual(it, "timed out")',
      'end testTimeout',
      'on testAdvance',
      '  ask clock for now',
      '  put it into before',
      '  send later to counter',
      '  ask harness to advance 3 s and wait',
      '  ask clock for now',
      '  assertEqual(it - before, 3 s)',
      'end testAdvance',
      '',
    ].join('\n'),
  );
  const { code, stdout } = run(['test', '--manifest', manifest, dir]);
  expect(stdout).toEndWith('2 passed, 0 failed\n');
  expect(code).toBe(0);
});

test('test delivers timers on the virtual Clock', () => {
  const { dir, manifest } = testDir(
    [
      'use assertEqual from test',
      'on testFires',
      '  send remind to counter and wait',
      '  ask harness to advance 4 s and wait',
      '  send rung to counter and wait',
      '  assertEqual(it, nothing)',
      '  ask harness to advance 1 s and wait',
      '  send rung to counter and wait',
      '  assertEqual(it, "late")',
      'end testFires',
      'on testWaitJumps',
      '  send remind to counter and wait',
      '  wait for never or 1 min',
      '  send rung to counter and wait',
      '  assertEqual(it, "late")',
      'end testWaitJumps',
      'on testCancel',
      '  send remind to counter and wait',
      '  send forget to counter and wait',
      '  ask harness to advance 1 min and wait',
      '  send rung to counter and wait',
      '  assertEqual(it, nothing)',
      '  ask harness to calls "timer.cancel"',
      '  assertEqual(it, [["r"]])',
      'end testCancel',
      '',
    ].join('\n'),
  );
  const { code, stdout } = run(['test', '--manifest', manifest, dir]);
  expect(stdout).toEndWith('3 passed, 0 failed\n');
  expect(code).toBe(0);
});

const ownerDir = (tests: string, objects: object[] = []) => {
  const dir = mkdtempSync(join(tmpdir(), 'northtalk-owner-'));
  writeFileSync(
    join(dir, 'latch.talk'),
    [
      'on open',
      '  if the label of me is "latch" then set the isOpen of me to true',
      'end open',
      'on shut',
      '  set the isOpen of the target to false',
      'end shut',
      '',
    ].join('\n'),
  );
  writeFileSync(join(dir, 'latch.test.talk'), tests);
  const manifest = join(dir, 'host.talk-manifest.json');
  writeFileSync(
    manifest,
    JSON.stringify({
      kind: 'latch',
      version: '1',
      language: coreVersions.language,
      grants: [],
      libraries: [],
      messages: [],
      objects,
      objectKinds: [
        {
          name: 'door',
          props: [
            { name: 'isOpen', shape: 'boolean', readOnly: false },
            { name: 'label', shape: 'text', readOnly: true },
          ],
          parentKinds: [],
        },
      ],
      ownerKind: 'door',
    }),
  );
  return { dir, manifest };
};

test('test gives each Script under test a mock owner of the Owner Kind', () => {
  const { dir, manifest } = ownerDir(
    [
      'use assertEqual from test',
      'on testOwner',
      '  tell harness to set "latch.label", "latch"',
      '  send open to latch and wait',
      '  ask harness to owner "latch"',
      '  put it into door',
      '  assertEqual(the isOpen of door, true)',
      '  send shut to door and wait',
      '  assertEqual(the isOpen of door, false)',
      'end testOwner',
      'on testUnset',
      '  send open to latch',
      'end testUnset',
      'on testNoOwner',
      '  ask harness to owner "latchTest"',
      'end testNoOwner',
      '',
    ].join('\n'),
  );
  const { code, stdout } = run(['test', '--manifest', manifest, dir]);
  expect(code).toBe(1);
  const file = join(dir, 'latch.test.talk');
  expect(stdout).toContain(`ok ${file} testOwner\n`);
  expect(stdout).toContain('No value is set for latch.label');
  expect(stdout).toContain(
    'latchTest testNoOwner errored: {code: "no such script", name: "latchTest", capability: "harness", operation: "owner"}',
  );
  expect(stdout).toEndWith('1 passed, 2 failed\n');
});

test("test refuses a Script named like a well-known object when there's an Owner Kind", () => {
  const { dir, manifest } = ownerDir('on testNothing\nend testNothing\n', [
    { name: 'latch', kind: 'door' },
  ]);
  const { code, stdout } = run(['test', '--manifest', manifest, dir]);
  expect(code).toBe(1);
  expect(stdout).toContain(
    "latch can't name a Script: a well-known object has that name",
  );
});

test("test binds the Host Manifest's well-known objects, set through the harness", () => {
  const { dir, manifest } = testDir(
    [
      'use assertEqual from test',
      'on testSet',
      '  tell harness to set "frontDoor.label", "front"',
      '  send openDoor to counter and wait',
      '  assertEqual(the isOpen of frontDoor, true)',
      'end testSet',
      'on testUnset',
      '  send openDoor to counter',
      'end testUnset',
      'on testUnknown',
      '  tell harness to set "frontDoor.colour", "red"',
      'end testUnknown',
      '',
    ].join('\n'),
  );
  const { code, stdout } = run(['test', '--manifest', manifest, dir]);
  expect(code).toBe(1);
  const file = join(dir, 'counter.test.talk');
  const counter = join(dir, 'counter.talk');
  expect(stdout).toContain(`ok ${file} testSet\n`);
  expect(stdout).toContain(
    `FAIL ${counter}:36:6 testUnset\n  counter openDoor errored: {code: "unset property", capability: "door", operation: "label"}\n    No value is set for frontDoor.label\n`,
  );
  expect(stdout).toContain(
    `FAIL ${file}:11:3 testUnknown\n  counterTest testUnknown errored: {code: "no such property", name: "frontDoor.colour", capability: "harness", operation: "set"}\n`,
  );
  expect(stdout).toEndWith('1 passed, 2 failed\n');
});

test('test replays Session Transcripts as tests', () => {
  const dir = mkdtempSync(join(tmpdir(), 'northtalk-'));
  const recorded = readFileSync(
    join(corpus, 'basics/session.transcript'),
    'utf8',
  );
  writeFileSync(join(dir, 'good.transcript'), recorded);
  writeFileSync(
    join(dir, 'bad.transcript'),
    recorded.replace('7.50 GBP\n', '8 GBP\n'),
  );
  const { code, stdout } = run(['test', dir]);
  expect(code).toBe(1);
  expect(stdout).toContain(`ok ${join(dir, 'good.transcript')}\n`);
  expect(stdout).toContain(`FAIL ${join(dir, 'bad.transcript')}:`);
  expect(stdout).toContain('    expected: 8 GBP\n    actual:   7.50 GBP\n');
  expect(stdout).toEndWith('1 passed, 1 failed\n');
});

test('test refuses a missing path and other files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'northtalk-'));
  writeFileSync(join(dir, 'notes.txt'), 'on go\nend go\n');
  expect(run(['test', join(dir, 'missing')]).code).toBe(2);
  expect(run(['test', join(dir, 'notes.txt')]).code).toBe(2);
  // A Script is a test file now (ADR 0170), with no tests without examples.
  writeFileSync(join(dir, 'plain.talk'), 'on go\nend go\n');
  expect(run(['test', join(dir, 'plain.talk')])).toMatchObject({
    code: 1,
    stderr: 'No tests found\n',
  });
  expect(run(['test', '--only']).code).toBe(2);
});

test('the REPL continues labelled calls using the loaded Handler first word', () => {
  const { code, stdout } = run(
    [],
    'on move piece to square\n say piece & square\nend move\nmove (\n "knight"\n) to "e4"\n:quit\n',
  );
  expect(code).toBe(0);
  expect(stdout).toBe('knighte4\n');
});

// A directory holding Tetris as a `.folio`, with a failing Test Script
// added, and a damaged `.folio` beside it.
const folioDir = async () => {
  const dir = mkdtempSync(join(tmpdir(), 'northtalk-folio-'));
  const { project } = await createTetrisProject();
  project.testScripts.push({
    name: 'broken.test',
    source: [
      'use assertEqual from test',
      'on testScoreStartsHigh',
      '  ask harness for property "text", "scoreText"',
      '  assertEqual(it, "Score: 100")',
      'end testScoreStartsHigh',
      '',
    ].join('\n'),
  });
  writeFileSync(
    join(dir, 'tetris.folio'),
    await writeProjectFile(project, new Map()),
  );
  return dir;
};

test('test runs the Test Scripts of every Folio Project under a path', async () => {
  const dir = await folioDir();
  const file = join(dir, 'tetris.folio');
  writeFileSync(join(dir, 'damaged.folio'), 'not a zip');
  const { code, stdout } = run(['test', dir]);
  expect(code).toBe(1);
  const lines = stdout.split('\n');
  expect(lines[0]).toStartWith(`FAIL ${join(dir, 'damaged.folio')}`);
  expect(lines).toContain(`ok ${file} game.test testSoftDropScoresOne`);
  expect(stdout).toContain(
    `FAIL ${file}#broken.test:4:3 testScoreStartsHigh\n  broken.test testScoreStartsHigh errored: {code: "assertion failed", expected: "Score: 100", actual: "Score: 0"}\n`,
  );
  expect(stdout).toEndWith('3 passed, 2 failed\n');
});

test('test --only picks single Test Handlers in a Folio Project', async () => {
  const dir = await folioDir();
  const { code, stdout } = run([
    'test',
    '--only',
    'testSoftDrop',
    join(dir, 'tetris.folio'),
  ]);
  expect(stdout).toBe(
    `ok ${join(dir, 'tetris.folio')} game.test testSoftDropScoresOne\n1 passed, 0 failed\n`,
  );
  expect(code).toBe(0);
});

test('diff-save names the variable two saves differ in, and dump-save prints one', async () => {
  const { createGroup } = await import('@northtalk/ts');
  const dir = mkdtempSync(join(tmpdir(), 'northtalk-saves-'));
  await using group = createGroup({ name: 'g' });
  const script = group.load({
    name: 'a',
    source: 'script variable count = 0\non bump\n  add 1 to count\nend bump\n',
  });
  const before = join(dir, 'before.save');
  const after = join(dir, 'after.save');
  writeFileSync(before, group.save());
  await script.invoke('bump');
  writeFileSync(after, group.save());

  const diff = run(['diff-save', before, after]);
  expect(diff.code).toBe(1);
  expect(diff.stdout).toContain(
    'script "a" / variable count (#0): number 0 → number 1\n',
  );
  const first = run(['diff-save', '--first', '--json', before, after]);
  expect(JSON.parse(first.stdout).differences).toHaveLength(1);
  const same = run(['diff-save', before, before]);
  expect([same.code, same.stdout]).toEqual([0, 'same state\n']);
  const dump = run(['dump-save', after]);
  expect(dump.code).toBe(0);
  expect(dump.stdout).toContain('variable count (#0): number');
  expect(run(['diff-save', before]).code).toBe(2);
});

test('test replays the Documentation Examples of the manifest Libraries', () => {
  const dir = mkdtempSync(join(tmpdir(), 'northtalk-'));
  const manifest = join(dir, 'host.talk-manifest.json');
  const strings = [
    '--| `t` with `fill` added at the start until it is `width` long',
    '--|',
    '--| > use padLeft from strings',
    '--| > padLeft("7", 3, "0")',
    '--| "007"',
    '--|',
    '--| > use padLeft from strings',
    '--| > padLeft("7", 2)',
    '--| "07"',
    'function padLeft t, width, fill = " "',
    '  repeat while the length of t < width',
    '    put fill & t into t',
    '  end repeat',
    '  return t',
    'end padLeft',
    '',
    '--| > put 1 into kept',
    '--| > kept',
    '--| 1',
    '--|',
    '--| > kept',
    '--| ! unknown name at 1:1',
    'function shares',
    'end shares',
    '',
    '--| > :save',
    'function saving',
    'end saving',
    '',
    '--| Prose only, with no example',
    'function plain',
    'end plain',
    '',
  ].join('\n');
  const net = [
    '--| > :mock net.get immediate',
    '--| > :grant net net',
    '--| > use fetchText from net',
    '--| > :stub net.get "hi"',
    '--| > fetchText("u")',
    '--| call session/r1.c1 net.get ["u"]',
    '--| "hi"',
    'function fetchText url',
    '  ask net to get url',
    '  return it',
    'end fetchText',
    '',
  ].join('\n');
  writeFileSync(
    manifest,
    JSON.stringify({
      kind: 'demo',
      version: '1',
      language: coreVersions.language,
      grants: [],
      libraries: [
        { name: 'strings', source: strings },
        { name: 'net', source: net },
      ],
      messages: [],
      objects: [],
      objectKinds: [],
    }),
  );
  const { code, stdout } = run(['test', '--manifest', manifest, dir]);
  expect(code).toBe(1);
  const at = `${manifest}#strings`;
  expect(stdout).toContain(`ok ${at} strings.padLeft example 1\n`);
  expect(stdout).toContain(
    [
      `FAIL ${at}:9 strings.padLeft example 2`,
      `  ${at}:9: the replay differs`,
      '    expected: "07"',
      '    actual:   " 7"',
    ].join('\n'),
  );
  expect(stdout).toContain(`ok ${at} strings.shares example 1\n`);
  expect(stdout).toContain(`ok ${at} strings.shares example 2\n`);
  expect(stdout).toContain(
    `FAIL ${at}:26 strings.saving example 1\n  an example may not use :save\n`,
  );
  expect(stdout).not.toContain('plain');
  expect(stdout).toContain(`ok ${manifest}#net net.fetchText example 1\n`);
  expect(stdout).toContain('4 passed, 2 failed');
  const only = run(['test', '--manifest', manifest, '--only', 'padLeft', dir]);
  expect(only.stdout).toContain('1 passed, 1 failed');
});

test("test replays the Documentation Examples on a Script's Handlers", () => {
  const dir = mkdtempSync(join(tmpdir(), 'northtalk-'));
  const counter = join(dir, 'counter.talk');
  writeFileSync(
    counter,
    [
      'script variable count = 0',
      '',
      '--| Adds 1 to the count, and gives the new count',
      '--|',
      '--| > on bump',
      '--| |   send increment to counter and wait',
      '--| |   say it',
      '--| | end bump',
      '--| > bump and wait',
      '--| 1',
      '--|',
      '--| > on bump',
      '--| |   send increment to counter and wait',
      '--| |   say it',
      '--| | end bump',
      '--| > bump and wait',
      '--| 1',
      'on increment',
      '  add 1 to count',
      '  return count',
      'end increment',
      '',
      '--| > on bump',
      '--| |   send increment to counter and wait',
      '--| |   say it',
      '--| | end bump',
      '--| > bump and wait',
      '--| 2',
      'on wrong',
      'end wrong',
      '',
      '--| > :script add other',
      'on adding',
      'end adding',
      '',
      '--| > 1 + 1',
      '--| 3',
      'function helper',
      'end helper',
      '',
    ].join('\n'),
  );
  writeFileSync(
    join(dir, 'counter.test.talk'),
    'on testNothing\nend testNothing\n',
  );
  const { code, stdout } = run(['test', dir]);
  expect(code).toBe(1);
  expect(stdout).toContain(`ok ${counter} counter.increment example 1\n`);
  expect(stdout).toContain(`ok ${counter} counter.increment example 2\n`);
  expect(stdout).toContain(
    [
      `FAIL ${counter}:28 counter.wrong example 1`,
      `  ${counter}:28: the replay differs`,
      '    expected: 2',
      '    actual:   1',
    ].join('\n'),
  );
  expect(stdout).toContain(
    `FAIL ${counter}:32 counter.adding example 1\n  an example may not use :script\n`,
  );
  expect(stdout).not.toContain('helper');
  expect(stdout).toContain('3 passed, 2 failed');
  const file = run(['test', '--only', 'increment', counter]);
  expect(file.stdout).toContain('2 passed, 0 failed');
});

// The examples and lowering.talk carry Handler examples (#2159), so they
// can't go stale. The count includes the Property Test beside them.
test("the repo's Handler Documentation Examples pass", () => {
  const repo = resolve(import.meta.dir, '../../..');
  const { code, stdout } = run([
    'test',
    join(repo, 'examples'),
    join(repo, 'tools/machine/lowering.talk'),
  ]);
  expect(stdout).toContain('12 passed, 0 failed');
  expect(code).toBe(0);
  // A Handler's examples number across its Clauses (#2162).
  const hello = join(repo, 'examples/http/hello.talk');
  for (const n of [1, 2, 3, 4]) {
    expect(stdout).toContain(`ok ${hello} hello.httpRequest example ${n}\n`);
  }
});
