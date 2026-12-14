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
  const signal = (wait: string) =>
    scenes[flash.scene].check(flash.source.replace('wait 2 s', wait), check);
  expect(signal('wait 2 s')).toContain('dark at 2 s');
  expect(signal('wait 3001 ms')).toContain('still shining at 3 s');
  expect(signal('wait 1 s\n  wait 2 s')).toBe(check.success);
  expect(
    signal('wait 1 s\n  hide beam\n  wait 1 ms\n  show beam\n  wait 1999 ms'),
  ).toContain('dark at 1 s');
  expect(
    signal('wait 3 s\n  hide beam\n  wait 500 ms\n  show beam\n  wait 1 ms'),
  ).toContain('still shining at 3.5 s');
});

test('a second authored timing pattern uses the same binding', () => {
  const { check } = flash.challenge!;
  const [on, off] = check.intervals;
  const pattern = { ...check, intervals: [on!, off!, on!, off!] };
  const repeat = `on click {button: 0}
  repeat 2 times
    show beam
    wait 3 s
    hide beam
    wait 1 s
  end repeat
end click`;
  expect(scenes[flash.scene].check(repeat, pattern)).toBe(check.success);
  expect(
    scenes[flash.scene].check(flash.challenge!.solution, pattern),
  ).toContain('dark at 4 s');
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
