import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  readSharedLink,
  sharedLinkFor,
  sharedLinkOf,
} from '../../creative/src/shared-link';
import { loadLessons } from '../src/workshop/lessons';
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
