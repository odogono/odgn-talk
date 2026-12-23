import { expect, test } from 'bun:test';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { coreVersions } from '@northtalk/ts';

const root = resolve(import.meta.dir, '../../..');
const main = join(root, 'tooling/cli/src/main.ts');
const example = join(root, 'examples/property-tests');
const buggy = join(import.meta.dir, 'fixtures/property-tests/basket.talk');

const run = (args: string[], cwd = root) => {
  const result = Bun.spawnSync([process.execPath, main, 'test', ...args], {
    cwd,
    stdin: new Uint8Array(),
  });
  return {
    code: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
};

// The example's Test Script beside the Script with the bug.
const basket = () => {
  const dir = mkdtempSync(join(tmpdir(), 'northtalk-property-'));
  copyFileSync(buggy, join(dir, 'basket.talk'));
  copyFileSync(
    join(example, 'basket.test.talk'),
    join(dir, 'basket.test.talk'),
  );
  return dir;
};

const scripts = (script: string[], tests: string[]) => {
  const dir = mkdtempSync(join(tmpdir(), 'northtalk-property-'));
  writeFileSync(join(dir, 'shop.talk'), `${script.join('\n')}\n`);
  writeFileSync(join(dir, 'shop.test.talk'), `${tests.join('\n')}\n`);
  return dir;
};

test('the worked example passes every Trial', () => {
  expect(run(['examples/property-tests'])).toEqual({
    code: 0,
    stdout:
      'ok examples/property-tests/basket.test.talk testReorderingKeepsTotal (100 trials)\n1 passed, 0 failed\n',
    stderr: '',
  });
});

test('a failure is reduced, reported as the README shows, and replayed', () => {
  const dir = basket();
  const failed = run(['.'], dir);
  expect(failed.code).toBe(1);
  expect(run(['.'], dir)).toEqual(failed);
  const report = failed.stdout.trimEnd().split('\n').slice(0, -1).join('\n');
  expect(report).toContain('  replay: northtalk test --replay ');
  expect(readFileSync(join(root, 'tooling/cli/README.md'), 'utf8')).toContain(
    report,
  );

  const replay = /replay: northtalk test (.*)/u.exec(failed.stdout)![1]!;
  const again = run(replay.split(' '), dir);
  expect(again.code).toBe(1);
  // The same failure and input, without a search.
  const lines = report.split('\n');
  expect(again.stdout).toBe(
    [
      ...lines.filter(l => !/^ {2}(failed on trial|replay:)/u.test(l)),
      '0 passed, 1 failed',
      '',
    ].join('\n'),
  );

  // Once the bug is fixed, the same command passes.
  copyFileSync(join(example, 'basket.talk'), join(dir, 'basket.talk'));
  expect(run(replay.split(' '), dir)).toMatchObject({
    code: 0,
    stdout:
      'ok basket.test.talk testReorderingKeepsTotal (replayed)\n1 passed, 0 failed\n',
  });
});

test('--seed and --trials change what is tried', () => {
  const dir = basket();
  const seeded = run(['--seed', '7', '.'], dir);
  expect(seeded.stdout).toContain(' of 100, seed 7; reduced in ');
  expect(seeded.stdout).not.toBe(run(['.'], dir).stdout);
  // Trial 1 is the empty basket, which can't show the bug.
  expect(run(['--trials', '1', '.'], dir).stdout).toBe(
    'ok basket.test.talk testReorderingKeepsTotal (1 trial)\n1 passed, 0 failed\n',
  );
});

test('every Trial has fresh Scripts, mocks and Clock, and draws in setup count', () => {
  const dir = mkdtempSync(join(tmpdir(), 'northtalk-property-'));
  writeFileSync(
    join(dir, 'shop.talk'),
    [
      'script variable orders = 0',
      'on order',
      '  add 1 to orders',
      '  ask bank to charge orders and wait',
      '  return [orders, it]',
      'end order',
      '',
    ].join('\n'),
  );
  writeFileSync(
    join(dir, 'shop.test.talk'),
    [
      'use assertEqual, wholeNumbers from test',
      'script variable drawn = 0',
      'on setup',
      '  ask harness to draw wholeNumbers(1, 50) into drawn',
      'end setup',
      'on testFresh',
      '  ask clock for now',
      '  assertEqual(it, ("2026-01-01T00:00:00Z" as instant))',
      '  tell harness to stub "bank.charge", drawn',
      '  send order to shop and wait',
      '  assertEqual(it, [1, drawn])',
      '  ask harness to calls "bank.charge"',
      '  assertEqual(it, [[1]])',
      '  ask harness to advance 1 min and wait',
      '  say "drew " & drawn',
      '  if drawn > 9 then assertEqual(drawn, "small")',
      'end testFresh',
      '',
    ].join('\n'),
  );
  mkdirSync(join(dir, 'host files'));
  const manifest = join(dir, 'host files', "it's.json");
  writeFileSync(
    manifest,
    JSON.stringify({
      kind: 'shop',
      version: '1',
      language: coreVersions.language,
      grants: [
        {
          name: 'bank',
          capability: 'bank',
          operations: [
            { name: 'charge', mode: 'suspending', args: ['number'] },
          ],
        },
      ],
      libraries: [],
      messages: [],
      objects: [],
      objectKinds: [],
    }),
  );
  const { stdout } = run(['--manifest', manifest, dir]);
  // Any state left over would fail an earlier assertion, at another line.
  expect(stdout).toContain(
    `FAIL ${join(dir, 'shop.test.talk')}:16:21 testFresh`,
  );
  expect(stdout).toContain('  drew 1: 10\n');
  // Console output is the reported Trial's alone.
  expect(stdout.match(/^ {2}\| .*/gmu)).toEqual(['  | drew 10']);
  // The command quotes what a shell would split, and carries the manifest.
  const command = /replay: northtalk test (.*)/u.exec(stdout)![1]!;
  const shell = Bun.spawnSync(
    ['sh', '-c', `"$0" "$1" test ${command}`, process.execPath, main],
    { stdin: new Uint8Array() },
  );
  expect(shell.stdout.toString()).toContain('  drew 1: 10\n');
});

test('another error or an exhausted limit never replaces the failure', () => {
  const dir = scripts(
    [
      'on check n',
      '  if n >= 300 then throw {code: "too many"}',
      '  if n >= 200 then throw {code: "odd"}',
      '  if n >= 100 then',
      '    repeat forever',
      '      put n into x',
      '    end repeat',
      '  end if',
      'end check',
    ],
    [
      'use wholeNumbers from test',
      'on testCheck',
      '  ask harness to draw wholeNumbers(0, 1000) into n',
      '  send check with n to shop',
      'end testCheck',
      'on testLimit',
      '  ask harness to draw wholeNumbers(100, 199) into n',
      '  send check with n to shop',
      'end testLimit',
    ],
  );
  // Whichever failure a seed finds first is the one reduced.
  const found = new Set<string>();
  for (const seed of ['1', '2', '3', '4', '5', '6', '7', '8']) {
    const { stdout } = run(['--seed', seed, '--only', 'testCheck', dir]);
    const drawn = Number(/drew 1: (\d+)/u.exec(stdout)![1]);
    if (stdout.includes('"too many"')) {
      expect(drawn).toBe(300);
      found.add('too many');
    } else if (stdout.includes('"odd"')) {
      expect(drawn).toBe(200);
      found.add('odd');
    } else {
      expect(stdout).toContain('shop check ended limit fault (fuel)');
      expect(stdout).not.toContain('reduced in');
    }
  }
  expect(found).toContain('too many');

  // A failure whose input can't be simpler says so.
  writeFileSync(
    join(dir, 'least.test.talk'),
    [
      'use assert, wholeNumbers from test',
      'on testLeast',
      '  ask harness to draw wholeNumbers(3, 9)',
      '  assert(false)',
      'end testLeast',
      '',
    ].join('\n'),
  );
  expect(run(['--only', 'testLeast', dir]).stdout).toContain(
    '  failed on trial 1 of 100, seed 1; already the simplest input\n  drew 1: 3\n',
  );

  const limit = run(['--only', 'testLimit', dir]).stdout;
  expect(limit).toContain('shop check ended limit fault (fuel)');
  expect(limit).toContain('  failed on trial 1 of 100, seed 1\n');
  expect(limit).toContain('  drew 1: 100\n');
  expect(limit).toContain('--replay testLimit:0 ');
});

test('mistakes in a test fail it without being reduced', () => {
  const dir = scripts(
    ['on ping', 'end ping'],
    [
      'use listOf, wholeNumbers from test',
      'on testBackwards',
      '  ask harness to draw wholeNumbers(9, 1)',
      'end testBackwards',
      'on testTooMany',
      '  ask harness to draw listOf(wholeNumbers(0, 1), 20000, 20000)',
      'end testTooMany',
      'on testCaught',
      '  try',
      '    ask harness to draw listOf(wholeNumbers(0, 1), 20000, 20000)',
      '  catch problem',
      '    say "ignored"',
      '  end try',
      'end testCaught',
      'on testCaughtBackwards',
      '  try',
      '    ask harness to draw wholeNumbers(9, 1)',
      '  catch problem',
      '    say "ignored"',
      '  end try',
      'end testCaughtBackwards',
    ],
  );
  const { stdout } = run([dir]);
  const file = join(dir, 'shop.test.talk');
  expect(stdout).toContain(
    `FAIL ${file}:3:3 testBackwards\n  shopTest testBackwards errored: {code: "invalid generator", capability: "harness", operation: "draw"}\n    wholeNumbers needs its least bound first\n`,
  );
  expect(stdout).toContain('{code: "draws too much"');
  expect(stdout).toContain(
    'testCaught caught an error that fails it: draws too much',
  );
  expect(stdout).toContain(
    'testCaughtBackwards caught an error that fails it: invalid generator',
  );
  // Neither has an input to replay: no choices, or too many.
  expect(stdout).not.toContain('replay:');
  expect(stdout).not.toContain('reduced');
  expect(stdout).toEndWith('0 passed, 4 failed\n');
});

test('a replay runs one test of one file and nothing else', () => {
  const dir = basket();
  // A Library whose Documentation Example fails.
  const manifest = join(dir, 'host.talk-manifest.json');
  writeFileSync(
    manifest,
    JSON.stringify({
      kind: 'shop',
      version: '1',
      language: coreVersions.language,
      grants: [],
      libraries: [
        {
          name: 'broken',
          source:
            '--| > use one from broken\n--| > one()\n--| 2\nfunction one\n  return 1\nend one\n',
        },
      ],
      messages: [],
      objects: [],
      objectKinds: [],
    }),
  );
  const failing = run(['--manifest', manifest, '.'], dir).stdout;
  expect(failing).toContain('0 passed, 2 failed');
  copyFileSync(join(example, 'basket.talk'), join(dir, 'basket.talk'));
  const replay = /replay: northtalk test (.*)/u.exec(failing)![1]!;
  expect(run(replay.split(' '), dir)).toMatchObject({
    code: 0,
    stdout:
      'ok basket.test.talk testReorderingKeepsTotal (replayed)\n1 passed, 0 failed\n',
  });

  mkdirSync(join(dir, 'more.test.talk'));
  expect(run(['--replay', 'testA:1', 'more.test.talk'], dir)).toMatchObject({
    code: 2,
    stderr: '--replay needs one Test Script\n',
  });
});

test('a replay that no longer fits fails, and bad options are refused', () => {
  const dir = basket();
  const misfit = run(
    ['--replay', 'testReorderingKeepsTotal:99', 'basket.test.talk'],
    dir,
  );
  expect(misfit.code).toBe(1);
  expect(misfit.stdout).toContain("the replay doesn't fit the values");

  const refused: [string[], string][] = [
    [['--seed', '-1'], '--seed needs a whole number'],
    [['--seed', '18446744073709551616'], '--seed needs a whole number'],
    [['--trials', '0'], '--trials needs a whole number from 1 to 10000'],
    [['--trials', '10001'], '--trials needs a whole number from 1 to 10000'],
    [['--trials'], '--trials needs a whole number'],
    [['--replay', 'testA:1', '.'], '--replay needs one Test Script'],
    [['--replay', 'testA', 'basket.test.talk'], '--replay needs the <test>'],
    [
      ['--replay', 'testA:1', 'basket.test.talk'],
      'basket.test.talk has no test named testA',
    ],
    [
      ['--replay', 'testA:1', '--seed', '2', 'basket.test.talk'],
      "--replay can't be used with",
    ],
  ];
  for (const [args, message] of refused) {
    const { code, stderr } = run(args, dir);
    expect(stderr).toContain(message);
    expect(code).toBe(2);
  }
});
