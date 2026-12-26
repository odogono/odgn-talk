import { afterAll, beforeAll, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from '../src/controller';
import { readCase } from '../src/model';
import { specRules, type Rules } from '../src/schedule-model';
import {
  checkSchedules,
  observe,
  recheck,
  report,
  type Core,
} from '../src/schedules';

const zig = fileURLToPath(new URL('../../../impl/zig', import.meta.url));
let dir: string;
let cores: Core[];

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'northtalk-schedules-'));
  const built = spawnSync('zig', ['build', 'fuzzworker', '--prefix', dir], {
    cwd: zig,
    encoding: 'utf8',
  });
  if (built.status !== 0) {
    throw new Error(`zig build failed: ${built.error ?? built.stderr}`);
  }
  const entrypoint = join(dir, 'bin', 'talk-fuzzworker');
  cores = [
    { name: 'ts', worker: new Worker() },
    { name: 'zig', worker: new Worker({ entrypoint, native: true }) },
  ];
}, 600_000);

afterAll(async () => {
  for (const { worker } of cores ?? []) {
    worker.close();
  }
  await rm(dir, { recursive: true, force: true });
});

test('both Cores agree with the model on every schedule', async () => {
  for (const result of await checkSchedules(cores)) {
    expect(result).toMatchObject({
      complete: true,
      schedules: 54,
      restores: 233,
      mismatches: [],
    });
  }
}, 60_000);

const reversed: [string, Partial<Rules>, string[]][] = [
  [
    'before `end`',
    { beforeEnd: 'last' },
    [
      '> load s',
      '> deliver d1 to=s message=go',
      expect.stringMatching(/^> pump clock=\S+ fuel-slice=\d+$/),
      '> answer s/r1.c1 value="A"',
      '> answer s/r1.c2 value="B"',
      expect.stringMatching(/^> pump clock=\S+$/),
      '> vars',
    ],
  ],
  [
    'after `end`',
    { afterEnd: 'last' },
    [
      '> load s',
      '> deliver d1 to=s message=go',
      expect.stringMatching(/^> pump clock=\S+$/),
      '> answer s/r1.c1 value="A"',
      '> answer s/r1.c2 value="B"',
      expect.stringMatching(/^> pump clock=\S+$/),
      '> vars',
    ],
  ],
];
for (const [when, rule, inputs] of reversed) {
  test(`reversing the tie-break ${when} fails on both Cores`, async () => {
    const results = await checkSchedules(cores, {
      rules: { ...specRules, ...rule },
    });
    for (const { mismatches } of results) {
      expect(mismatches.length).toBeGreaterThan(0);
      const [first] = mismatches;
      expect(first!.summary).toStartWith('it: expected "B", observed "A"');
      expect(
        first!.case.inputs.map(a => (a.kind === 'input' ? a.line : a.kind)),
      ).toEqual(inputs);
    }
    // A saved case is checked again against the Spec's rules, which pass.
    const text = await report(results, dir);
    const path = /saved: (.*schedule-zig-1\S*)/.exec(text)![1]!;
    const saved = readCase(JSON.parse(await readFile(path, 'utf8')));
    expect(await recheck(saved, cores)).toEqual([]);
    saved.schedule!.inputs = [];
    expect(await recheck(saved, cores)).toHaveLength(2);
  }, 60_000);
}

test('a run out of budget is incomplete, not clean', async () => {
  const results = await checkSchedules(cores, { budgetMs: 0 });
  expect(results.map(r => r.complete)).toEqual([false, false]);
  expect(await report(results, dir)).toContain(
    'ts: incomplete: 0 of 54 schedules, 0 of 233 restored reruns',
  );
});

test('a budget that expires while finding Fuel Slices ends the search', async () => {
  // Never reaches a stop, so only the budget can end the search cleanly.
  class Stuck extends Worker {
    override async request() {
      await Bun.sleep(5);
      // Answers both a capabilities request and a run.
      return {
        version: 1,
        features: ['join'],
        findings: [],
        execution: { trace: [] },
      };
    }
  }
  const [result] = await checkSchedules(
    [{ name: 'stuck', worker: new Stuck() }],
    { budgetMs: 50 },
  );
  expect(result).toMatchObject({
    complete: false,
    schedules: 0,
    mismatches: [],
  });
});

test('a value other than text is observed in Display Form', () => {
  expect(observe(['vars s a="A" b="unset" won=nothing'])).toMatchObject({
    it: 'nothing',
    targets: { A: 'A', B: 'unset' },
  });
});

test('rechecking a case that crashes a Core reports it and checks the rest', async () => {
  const crashing = ['one', 'two'].map(name => ({
    name,
    worker: new Worker({ entrypoint: '/usr/bin/false', native: true }),
  }));
  const [result] = await checkSchedules(crashing);
  const saved = result!.mismatches[0]!.case;
  const summary = expect.stringContaining("can't carry out the schedule");
  expect(await recheck(saved, crashing)).toMatchObject([
    { core: 'one', summary },
    { core: 'two', summary },
  ]);
});
