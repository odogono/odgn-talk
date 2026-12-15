import { expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  readSharedLink,
  sharedLinkFor,
  sharedLinkOf,
} from '../../creative/src/shared-link';
import { readVersions, replaceSignal } from '../src/workshop/beacon';
import { loadLessons } from '../src/workshop/lessons';
import type { Command, Frame, Reply } from '../src/workshop/runtime.worker';
import { scenes, signalFrames } from '../src/workshop/scene';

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

// A folder outside the manifest would never be checked or linked, and a
// stray file would be silently ignored.
test('every lesson folder is in the manifest with only its own files', () => {
  const root = join(import.meta.dirname, '../lessons');
  const folders = readdirSync(root, { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .map(entry => entry.name)
    .sort();
  expect(folders).toEqual(lessons.map(lesson => lesson.id).sort());
  for (const lesson of lessons) {
    const expected = ['lesson.md', 'starter.talk'];
    if (lesson.challenge) {
      expected.push('check.json', 'solution.talk');
    }
    if (lesson.boat !== undefined) {
      expected.push('boat.talk');
    }
    expect(readdirSync(join(root, lesson.id)).sort()).toEqual(expected.sort());
  }
});

test('Take it to Folio comes from the lesson text, one paragraph each', () => {
  const yours = lessons.find(item => item.id === 'yours')!;
  expect(yours.transfer).toHaveLength(3);
  expect(yours.transfer![2]).toStartWith('In Folio, press Play');
  expect(lessons.filter(item => item.transfer).map(item => item.id)).toEqual([
    'yours',
  ]);
  expect(() =>
    changed(
      'yours/lesson.md',
      read('yours/lesson.md').replace(
        '## For programmers',
        '## For programmers\n\nText.\n\n## Take it to Folio',
      ),
    ),
  ).toThrow(
    'lessons/yours/lesson.md: unexpected heading after For programmers',
  );
});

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
    const { play, beam, click, problem } = binding.open(
      lesson.source,
      lesson.boat,
    );
    expect(beam.visible).toBe(false);
    click();
    play.pump(0n);
    problem();
    expect(beam.visible).toBe(true);
  });
  if (lesson.challenge) {
    const { check, solution } = lesson.challenge;
    test('starter and worked solution · ' + lesson.title, () => {
      expect(binding.check(lesson.source, check, lesson.boat)).not.toBe(
        check.success,
      );
      expect(binding.check(solution, check, lesson.boat)).toBe(check.success);
    });
  }
}

const workshopWorker = () => {
  const worker = new Worker(
    new URL('../src/workshop/runtime.worker.ts', import.meta.url).href,
  );
  const send = (command: Command) =>
    new Promise<Reply>((resolve, reject) => {
      worker.onmessage = event => resolve(event.data);
      worker.onerror = event => reject(new Error(event.message));
      worker.postMessage(command);
    });
  return { send, worker };
};

const pair = lessons.find(item => item.id === 'two-clicks')!;

test('two clicks overlap while the first waits', () => {
  expect(pair.preview).toBeFalsy();
  const { play, beam, click } = scenes[pair.scene].open(pair.source);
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

const pairSession = () => {
  const { worker, send } = workshopWorker();
  const frames: Frame[] = [];
  const advance = async (command: Command) => {
    const frame = await send(command);
    if (frame.kind !== 'frame') {
      throw new Error(frame.message);
    }
    frames.push(frame);
    return frame;
  };
  const start = (source: string) =>
    advance({
      kind: 'start',
      source,
      scene: pair.scene,
      pair: true,
      click: true,
    });
  const finish = async () => {
    for (let i = 0; i < 100 && frames.at(-1)?.active; i++) {
      await advance({ kind: 'tick' });
    }
    expect(frames.at(-1)?.active).toBe(false);
    return frames.flatMap(frame => frame.events).join('\n');
  };
  return { worker, frames, start, advance, finish };
};

test('the two-click log ties both deliveries, waits and beam changes to Runs', async () => {
  const { worker, start, frames, finish } = pairSession();
  try {
    await start(pair.source);
    const log = await finish();
    const at = (time: number) => frames.find(frame => frame.time === time)!;
    expect(at(1).runs.map(run => run.label)).toEqual([
      'Run 1 · line 3 · 1.00 s left',
      'Run 2 · line 3 · 2.00 s left',
    ]);
    expect(at(2).visible).toBe(false);
    expect(at(2).runs.map(run => run.label)).toEqual([
      'Run 2 · line 3 · 1.00 s left',
    ]);
    expect(at(3).runs).toHaveLength(0);
    expect(at(3).darkAt).toBe(2);
    expect(log).toContain('0.00 s  click → Run 1 · line 2');
    expect(log).toContain('1.00 s  click → Run 2 · line 2');
    expect(log).toContain('Run 1 · line 3 · waits until 2.00 s');
    expect(log).toContain('Run 2 · line 3 · waits until 3.00 s');
    expect(log).toContain('2.00 s  Run 1 · line 4 · light off');
    expect(log).toContain('2.00 s  Light off · Run 2 waiting');
    expect(log).toContain('3.00 s  Run 2 · line 4 · light stays off');
    expect(log).toContain('3.00 s  Light off · No active Runs');
  } finally {
    worker.terminate();
  }
});

test('a short wait keeps the first blackout even when the second click relights the beam', async () => {
  const { worker, start, frames, finish } = pairSession();
  try {
    await start(pair.source.replace('2 s', '500 ms'));
    await finish();
    expect(frames.find(frame => frame.time === 1)).toMatchObject({
      visible: true,
      darkAt: 0.5,
    });
    expect(frames.at(-1)).toMatchObject({ time: 1.5, darkAt: 0.5 });
  } finally {
    worker.terminate();
  }
});

test('pause, step and resume follow the edited wait and its source line', async () => {
  const { worker, start, advance, finish } = pairSession();
  try {
    await start(pair.source.replace('wait 2 s', '\n  wait 1500 ms'));
    expect(await advance({ kind: 'pause' })).toMatchObject({
      paused: true,
      time: 0,
    });
    expect(await advance({ kind: 'tick' })).toMatchObject({
      paused: true,
      time: 0,
    });
    expect(await advance({ kind: 'step' })).toMatchObject({
      paused: true,
      time: 1,
      line: 2,
    });
    expect(await advance({ kind: 'step' })).toMatchObject({ time: 1, line: 4 });
    const waiting = await advance({ kind: 'step' });
    expect(waiting.runs).toHaveLength(2);
    expect(await advance({ kind: 'step' })).toMatchObject({
      time: 1.5,
      visible: true,
      line: 5,
    });
    expect(await advance({ kind: 'step' })).toMatchObject({
      time: 1.5,
      visible: false,
      darkAt: 1.5,
    });
    await advance({ kind: 'resume' });
    const log = await finish();
    expect(log).toContain('Run 2 · line 4 · waits until 2.50 s');
    expect(log).toContain('1.50 s  Run 1 · line 5 · light off');
    expect(log).toContain('2.50 s  Light off · No active Runs');
  } finally {
    worker.terminate();
  }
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
  const { send, worker } = workshopWorker();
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

const ship = lessons.find(item => item.id === 'ship')!;

test('A ship approaches requires both Scripts and checks messages as well as visible effects', () => {
  expect(() => changed('flash/check.json', read('ship/check.json'))).toThrow(
    'require the boat control',
  );
  expect(() => changed('ship/boat.talk')).toThrow('lessons/ship/boat.talk');
  const { check, solution } = ship.challenge!;
  const boat = ship.boat!;
  const observe = (source: string, request = boat) =>
    scenes[ship.scene].check(source, check, request);
  expect(observe(ship.source)).toContain('off at 1 s');
  expect(observe(solution.replace('wait 2 s', 'wait 1 s\n  wait 1 s'))).toBe(
    check.success,
  );
  expect(
    observe(
      solution.replaceAll('signal', 'guideHome'),
      boat.replace('send signal', 'send guideHome'),
    ),
  ).toContain('Unexpected message');
  expect(observe(solution, boat.replace('Waiting', 'Ready'))).toContain(
    'Waiting',
  );
  expect(observe(solution.replace('  send received to boat', ''))).toContain(
    'Signal received',
  );
  expect(
    observe(
      solution.replace('  wait', '  send received to boat\n  wait'),
      boat.replace(
        '  set the label of me to "Signal received"',
        '  wait 2 s\n  set the label of me to "Signal received"',
      ),
    ),
  ).toContain('Unexpected message');
  expect(() => observe(solution, '')).toThrow('on click');
});

test('an exchange can include a quiet interval before the reply', () => {
  const { check, solution } = ship.challenge!;
  if (!('intervals' in check)) {
    throw new Error('Missing beam check');
  }
  const first = check.intervals[0]!;
  const intervals = [
    { ...first, durationMs: 1000 },
    { ...first, durationMs: 1000, messages: [] },
    ...check.intervals.slice(1),
  ];
  expect(
    scenes[ship.scene].check(solution, { ...check, intervals }, ship.boat),
  ).toBe(check.success);
});

test('the boat can recover from an unhandled request and follow the reply while stepping', async () => {
  const { send, worker } = workshopWorker();
  const start = (boat: string, click: boolean) =>
    send({
      kind: 'start',
      source: ship.source,
      boat,
      scene: ship.scene,
      click,
      pair: false,
    });
  try {
    const boat = ship.boat!;
    expect(
      await start(boat.replace('send signal', 'send lost'), true),
    ).toMatchObject({
      kind: 'error',
      message: expect.stringMatching(
        /Unhandled message: lost from boat.*on lost.*lighthouse.*Run/,
      ),
    });
    expect(await start(boat, false)).toMatchObject({
      boatLabel: 'Ask for a signal',
      visible: false,
    });
    const frames: Frame[] = [];
    for (let i = 0; i < 20; i++) {
      const frame = await send({ kind: 'step' });
      if (frame.kind !== 'frame') {
        throw new Error(frame.message);
      }
      frames.push(frame);
      if (!frame.active) {
        break;
      }
    }
    expect(frames[0]).toMatchObject({ owner: 'boat', line: 2 });
    expect(frames).toContainEqual(
      expect.objectContaining({
        owner: 'lighthouse',
        line: 3,
        visible: true,
        boatLabel: 'Waiting',
      }),
    );
    expect(frames.at(-1)).toMatchObject({
      owner: 'boat',
      active: false,
      visible: false,
      boatLabel: 'Signal received',
      time: 1,
    });
    expect(
      frames
        .flatMap(frame => frame.events)
        .filter(event => !event.includes('waits until')),
    ).toEqual([
      '0.00 s  You → boat · on click',
      '0.00 s  boat → lighthouse · on signal',
      '0.00 s  Boat · Waiting · Light on',
      '1.00 s  lighthouse → boat · on received',
      '1.00 s  Boat · Signal received · Light off',
    ]);
  } finally {
    worker.terminate();
  }
});

test('Folio receives the two edited Scripts together', async () => {
  const tower = ship.challenge!.solution;
  const boat = ship.boat!.replace('Waiting', 'At sea');
  const project = scenes[ship.scene].project(tower, boat);
  const url = await sharedLinkFor(project, 'https://northtalk.org/folio/');
  const copy = await readSharedLink(sharedLinkOf(url)!);
  expect(copy.pages[0]!.elements).toMatchObject([
    { name: 'lighthouse', script: tower },
    { name: 'beam', visible: false },
    { name: 'boat', script: boat },
  ]);
});

const yours = lessons.find(item => item.id === 'yours')!;

test('every lesson opens in Folio as an asset-free copy of its objects and Scripts', async () => {
  for (const lesson of lessons) {
    const project = scenes[lesson.scene].project(lesson.source, lesson.boat);
    // A Shared Link carries no assets; artwork would need a .folio file.
    expect(project.assets).toEqual([]);
    const url = await sharedLinkFor(project, 'https://northtalk.org/folio/');
    const copy = await readSharedLink(sharedLinkOf(url)!);
    expect(copy.pages).toHaveLength(1);
    expect(copy.pages[0]!.elements.map(element => element.name)).toEqual(
      lesson.boat === undefined
        ? ['lighthouse', 'beam']
        : ['lighthouse', 'beam', 'boat'],
    );
  }
});

test('Your lighthouse opens in Folio with the changed colour and timing', async () => {
  const draft = yours.source
    .replace('#ffcf68', '#61fbaa')
    .replace('600 ms', '1500 ms');
  const project = scenes[yours.scene].project(draft);
  const url = await sharedLinkFor(project, 'https://northtalk.org/folio/');
  const copy = await readSharedLink(sharedLinkOf(url)!);
  const [tower] = copy.pages[0]!.elements;
  expect(tower).toMatchObject({ name: 'lighthouse', script: draft });
  expect(signalFrames(tower!.script!).frames.slice(0, 2)).toMatchObject([
    { at: 0, visible: true, fill: '#61fbaa' },
    { at: 1500, visible: false },
  ]);
});

test('Your lighthouse runs the saved colour and rhythm on a fresh clock', () => {
  const source = yours.source
    .replace('#ffcf68', '#61fbaa')
    .replace('600 ms', '750 ms');
  const signal = signalFrames(source);
  expect(signal.duration).toBe(2300);
  expect(signal.frames.map(({ at, visible }) => [at, visible])).toEqual([
    [0, true],
    [750, false],
    [1150, true],
    [1900, false],
  ]);
  expect(signal.frames[0]!.fill).toBe('#61fbaa');
  expect(signalFrames(source)).toEqual(signal);
  expect(signalFrames(read('first-light/starter.talk')).frames).toHaveLength(1);
});

test('a short initial delay is not a change, but a short dark gap is', () => {
  const delayed = yours.source.replace('  repeat', '  wait 100 ms\n  repeat');
  expect(signalFrames(delayed).frames.slice(0, 2)).toMatchObject([
    { at: 0, visible: false },
    { at: 100, visible: true },
  ]);
  expect(() => signalFrames(delayed.replace('400 ms', '100 ms'))).toThrow(
    '200 ms',
  );
});

test('a map preview checks the entire click before offering Apply', () => {
  expect(() => signalFrames('on click {')).toThrow();
  expect(() =>
    signalFrames(yours.source.replace('hide beam', 'send lost to me')),
  ).toThrow('Unhandled message');
  expect(() =>
    signalFrames(yours.source.replace('show beam', 'hide beam')),
  ).toThrow('stayed dark');
  expect(() => signalFrames(yours.source.replace('600 ms', '100 ms'))).toThrow(
    '200 ms',
  );
  expect(() => signalFrames(yours.source.replace('600 ms', '31 s'))).toThrow(
    '30 seconds',
  );
});

test('the map saves source separately and keeps one previous version across reloads', () => {
  const first = yours.source.replace('600 ms', '1 s');
  const saved = replaceSignal(readVersions(null), first);
  const draft = yours.source.replace('600 ms', '2 s');
  const applied = replaceSignal(saved, draft);
  const reloaded = readVersions(JSON.stringify(applied));
  expect(reloaded).toEqual({ current: draft, previous: first });
  expect(replaceSignal(reloaded, draft)).toEqual(reloaded);
  const restored = replaceSignal(reloaded, reloaded.previous!);
  expect(restored).toEqual({ current: first, previous: draft });
  expect(replaceSignal(restored, restored.previous!)).toEqual(reloaded);
  expect(signalFrames(reloaded.previous!)).toEqual(signalFrames(first));
  const original = replaceSignal(reloaded, null);
  expect(original).toEqual({ current: null, previous: draft });
  expect(() => readVersions('{"current":42}')).toThrow('Invalid beacon');
});
