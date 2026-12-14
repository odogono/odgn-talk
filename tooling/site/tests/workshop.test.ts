import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  readSharedLink,
  sharedLinkFor,
  sharedLinkOf,
} from '../../creative/src/shared-link';
import { loadLessons } from '../src/workshop/lessons';
import type { Command, Reply } from '../src/workshop/runtime.worker';
import { scenes } from '../src/workshop/scene';

const read = (path: string) =>
  readFileSync(join(import.meta.dirname, '../lessons', path), 'utf8');
const lessons = loadLessons(read);
const flash = lessons.find(item => item.id === 'flash')!;
const changed = (path: string, contents?: string) =>
  loadLessons(file => (file === path ? contents : read(file)));

test('rejects duplicate IDs before loading the lessons', () => {
  const entry = { id: 'flash', number: 3, scene: 'lighthouse' };
  expect(() =>
    changed('manifest.json', JSON.stringify([entry, { ...entry, number: 4 }])),
  ).toThrow('lessons/manifest.json: duplicate lesson ID "flash"');
});

for (const path of [
  'lesson.md',
  'starter.talk',
  'solution.talk',
  'check.json',
]) {
  test('reports the missing challenge file ' + path, () => {
    expect(() => changed('flash/' + path)).toThrow('lessons/flash/' + path);
  });
}

test('points authors to invalid prose, scene names and timings', () => {
  expect(() =>
    changed(
      'flash/lesson.md',
      read('flash/lesson.md').replace('## Hint', '## Help'),
    ),
  ).toThrow('lessons/flash/lesson.md: expected ## Hint');
  expect(() =>
    changed(
      'manifest.json',
      read('manifest.json').replace('lighthouse', 'unknown'),
    ),
  ).toThrow(/manifest.json.*scene/s);
  expect(() =>
    changed('flash/check.json', read('flash/check.json').replace('3000', '-1')),
  ).toThrow(/check.json.*durationMs/s);
  expect(() =>
    changed(
      'count/check.json',
      read('count/check.json').replace('[0, 1, 2, 3]', '[0]'),
    ),
  ).toThrow(/check.json.*counts/s);
});

for (const lesson of lessons) {
  const binding = scenes[lesson.scene];
  test('The Lighthouse · ' + lesson.title, () => {
    const { play, beam, click, problem } = binding.open(lesson.source);
    expect(beam.visible).toBe(false);
    click();
    play.pump(0n);
    problem();
    expect(beam.visible).toBe(true);
  });
  if (lesson.challenge) {
    const { check, solution } = lesson.challenge;
    test('starter and worked solution · ' + lesson.title, () => {
      expect(binding.check(lesson.source, check)).not.toBe(check.success);
      expect(binding.check(solution, check)).toBe(check.success);
    });
  }
}

test('two clicks overlap while the first waits', () => {
  const preview = lessons.find(item => item.id === 'two-clicks')!;
  const { play, beam, click } = scenes[preview.scene].open(preview.source);
  const runs = () => play.inspection().scripts.flatMap(script => script.runs);
  click();
  play.pump(0n);
  click();
  play.pump(1_000_000n);
  expect(runs().map(run => run.until)).toEqual([2_000_000n, 3_000_000n]);
  play.pump(2_000_000n);
  expect(beam.visible).toBe(false);
  expect(runs()).toHaveLength(1);
  play.pump(3_000_000n);
  expect(runs()).toHaveLength(0);
});

test('Make it flash checks the whole signal and accepts equivalent solutions', () => {
  const { check } = flash.challenge!;
  const observe = (wait: string) =>
    scenes[flash.scene].check(flash.source.replace('wait 2 s', wait), check);
  expect(observe('wait 2 s')).toContain('dark at 2 s');
  expect(observe('wait 3001 ms')).toContain('still shining at 3 s');
  expect(observe('wait 1 s\n  wait 2 s')).toBe(check.success);
  expect(
    observe('wait 1 s\n  hide beam\n  wait 1 ms\n  show beam\n  wait 1999 ms'),
  ).toContain('dark at 1 s');
  expect(
    observe('wait 3 s\n  hide beam\n  wait 500 ms\n  show beam\n  wait 1 ms'),
  ).toContain('still shining at 3.5 s');
  // This lesson checks only the first four seconds.
  expect(
    observe('wait 3 s\n  hide beam\n  wait 2 s\n  show beam\n  wait 1 ms'),
  ).toBe(check.success);
});

const signal = lessons.find(item => item.id === 'signal')!;

test('Send a signal follows Make it flash and counts distinct flashes', () => {
  expect(lessons[lessons.indexOf(flash) + 1]).toBe(signal);
  expect(signal.number).toBe(4);
  const { check } = signal.challenge!;
  const observe = (source: string) => scenes[signal.scene].check(source, check);
  expect(observe(signal.source.replace('2 times', '1 times'))).toContain(
    'One flash',
  );
  expect(observe(signal.source)).toContain('third flash at 2 s');
  expect(observe('on click {button: 0}\n  show beam\nend click')).toContain(
    'steady light',
  );
  expect(observe(signal.source.replace('2 times', '3 times'))).toBe(
    check.success,
  );
  expect(observe(signal.source.replace('2 times', '4 times'))).toContain(
    'dark after the third flash',
  );
});

test('Send a signal accepts unrolled flashes and checks the final darkness', () => {
  const { check } = signal.challenge!;
  const pulse = '  show beam\n  wait 500 ms\n  hide beam\n';
  const three = [pulse, pulse, pulse].join('  wait 500 ms\n');
  const observe = (tail: string) =>
    scenes[signal.scene].check(
      'on click {button: 0}\n' + three + tail + 'end click',
      check,
    );
  expect(observe('')).toBe(check.success);
  expect(observe('  wait 250 ms\n  show beam\n')).toContain('2.75 s');
});

test('Send a signal follows late deadlines even after the last gap', () => {
  const { check, solution } = signal.challenge!;
  const observe = (tail: string) =>
    scenes[signal.scene].check(
      solution.replace('end click', tail + '\nend click'),
      check,
    );
  expect(observe('  wait 1 ms\n  show beam')).toContain('3.001 s');
  expect(
    observe('  wait 1 s\n  wait 2 s\n  show beam\n  wait 1 ms\n  hide beam'),
  ).toContain('6 s');
  expect(observe('  wait 5 s\n  hide beam')).toBe(check.success);
});

const count = lessons.find(item => item.id === 'count')!;

test('Keep count shows the running total while stepping and starts fresh on Run', async () => {
  expect(lessons[lessons.indexOf(signal) + 1]).toBe(count);
  expect(count.number).toBe(5);
  const worker = new Worker(
    new URL('../src/workshop/runtime.worker.ts', import.meta.url).href,
  );
  const send = (command: Command) =>
    new Promise<Reply>((resolve, reject) => {
      worker.onmessage = event => resolve(event.data);
      worker.onerror = event => reject(new Error(event.message));
      worker.postMessage(command);
    });
  const start = (click: boolean) =>
    send({
      kind: 'start',
      scene: count.scene,
      source: count.source,
      counter: 'signals',
      click,
      pair: false,
    });
  try {
    expect(await start(false)).toMatchObject({ count: '0' });
    expect(await send({ kind: 'step' })).toMatchObject({
      paused: true,
      count: '0',
    });
    expect(await send({ kind: 'step' })).toMatchObject({ line: 4, count: '0' });
    expect(await send({ kind: 'step' })).toMatchObject({ line: 5, count: '2' });
    await send({ kind: 'resume' });
    expect(await send({ kind: 'click' })).toMatchObject({ count: '4' });
    expect(await start(true)).toMatchObject({ count: '2' });
    expect(await start(false)).toMatchObject({ count: '0' });
  } finally {
    worker.terminate();
  }
});

test('Keep count checks the starting value and each click after waits', () => {
  const { check, solution } = count.challenge!;
  const observe = (source: string) => scenes[count.scene].check(source, check);
  expect(observe(count.source)).toContain('click 1');
  expect(observe(solution.replace('= 0', '= 0.0'))).toBe(check.success);
  expect(observe(solution.replace('= 0', '= "0"'))).toContain(
    'numeric Script Variable',
  );
  expect(observe(solution.replace('= 0', '= 1'))).toContain('Before');
  expect(observe(solution.replace('add 1 to', 'put 1 into'))).toContain(
    'click 2',
  );
  expect(
    observe(solution.replace('hide beam', 'hide beam\n  put 0 into signals')),
  ).toContain('click 1');
  expect(observe(solution.replace('add 1 to', 'put signals + 1 into'))).toBe(
    check.success,
  );
  expect(observe(solution.replaceAll('signals', 'other'))).toContain('signals');
});

test('Folio receives the edited Script from the same scene', async () => {
  const draft = flash.source.replace('2 s', '5 s');
  const project = scenes[flash.scene].project(draft);
  const url = await sharedLinkFor(project, 'https://northtalk.org/folio/');
  const copy = await readSharedLink(sharedLinkOf(url)!);
  expect(copy.pages[0]!.elements).toMatchObject([
    { name: 'lighthouse', script: draft },
    { name: 'beam', visible: false },
  ]);
});
