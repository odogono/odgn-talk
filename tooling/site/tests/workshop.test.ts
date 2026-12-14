import { expect, test } from 'bun:test';
import { lessons } from '../src/workshop/lessons';
import { checkFlash, scene } from '../src/workshop/scene';

for (const lesson of lessons) {
  test('The Lighthouse · ' + lesson.title, () => {
    const { play, beam, click, problem } = scene(lesson.source);
    expect(beam.visible).toBe(false);
    click();
    play.pump(0n);
    problem();
    expect(beam.visible).toBe(true);
  });
}

test('two clicks overlap while the first waits', () => {
  const { play, beam, click } = scene(
    lessons.find(item => item.id === 'two-clicks')!.source,
  );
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

test('the flash challenge accepts equivalent solutions and catches an early gap', () => {
  const code = lessons.find(item => item.id === 'flash')!.source;
  expect(checkFlash(code)).toContain('dark at 2 s');
  expect(checkFlash(code.replace('2 s', '4 s'))).toContain('still shining');
  expect(checkFlash(code.replace('2 s', '3 s'))).toBe('');
  expect(checkFlash(code.replace('2 s', '1 s\n  wait 2 s'))).toBe('');
  expect(
    checkFlash(
      code.replace(
        'wait 2 s',
        'wait 1 s\n  hide beam\n  wait 1 s\n  show beam\n  wait 1 s',
      ),
    ),
  ).toContain('dark at 1 s');
});
