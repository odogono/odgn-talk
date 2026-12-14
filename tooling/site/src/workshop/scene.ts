import { createElement, createProject } from '../../../creative/src/model';
import { PlaySession } from '../../../creative/src/play';
import { harnessClick } from '../../../creative/src/pointer';
import type { BeamCheck, CounterCheck, Lesson, LessonCheck } from './lessons';

const lighthouse = (source: string, boatSource?: string) => {
  const project = createProject('Northhaven Lighthouse');
  const tower = createElement('button', 'lighthouse');
  const beam = createElement('ellipse', 'beam');
  tower.script = source;
  tower.label = 'Lighthouse';
  beam.top = 112;
  beam.fill = '#ffcf68';
  beam.visible = false;
  project.pages[0]!.elements.push(tower, beam);
  if (boatSource !== undefined) {
    const boat = createElement('button', 'boat');
    boat.script = boatSource;
    boat.label = 'Ask for a signal';
    boat.left = 290;
    project.pages[0]!.elements.push(boat);
  }
  return project;
};

export const runParts = (id: string) => {
  const match = /^(.*)\/r(\d+)$/.exec(id);
  return { script: match?.[1] ?? id, number: match?.[2] ?? id };
};

const scene = (source: string, boatSource?: string) => {
  const play = new PlaySession(lighthouse(source, boatSource), 0, { seed: 0n });
  const [tower, beam, boat] = play.page.elements;
  if (!tower || beam?.kind !== 'ellipse' || (boat && boat.kind !== 'button')) {
    throw new Error('Missing lighthouse scene');
  }
  const owner = (id: string) =>
    boat && play.owners.get(runParts(id).script) === boat
      ? 'boat'
      : 'lighthouse';
  const messagesStarted = (result: ReturnType<PlaySession['pump']>) =>
    result.reports.flatMap(report =>
      report.kind === 'run started' && report.selector
        ? [
            {
              from: report.parentRun ? owner(report.parentRun) : 'You',
              to: owner(report.script),
              handler: report.selector,
            },
          ]
        : [],
    );
  const problem = () => {
    const issue = play.problems[0];
    if (issue) {
      const sender = boat && 'name' in issue.owner ? issue.owner.name : '';
      if (sender && issue.unhandled) {
        const { selector, receiver } = issue.unhandled;
        const target = receiver
          ? 'on ' + receiver
          : 'on the object named after “to”';
        throw new Error(
          `Unhandled message: ${selector} from ${sender}. Match the message after “send” with an “on ${selector}” Handler ${target}, then press Run.`,
        );
      }
      throw new Error(
        (sender ? sender + ' · ' : '') +
          (issue.line ? 'Line ' + issue.line + ' · ' : '') +
          issue.message,
      );
    }
  };
  problem();
  play.pump(0n);
  problem();
  return {
    play,
    lines: { lighthouse: source.split('\n'), boat: boatSource?.split('\n') },
    owner,
    messagesStarted,
    boat,
    beam,
    problem,
    readCount: (name: string, inspection = play.inspection()) => {
      const script = inspection.scripts.find(
        s => play.owners.get(s.name) === tower,
      );
      const entry = script?.vars.find(([key]) => key === name);
      return entry?.[1].asDecimal()?.toString();
    },
    click: () => {
      if (boat && !play.handles(boat, 'click')) {
        throw new Error(
          'Add an “on click” Handler to the boat, then press Run.',
        );
      }
      const target = boat ?? tower;
      play.send(target, 'click', [harnessClick(target)]);
    },
  };
};

// Observe the beam after each settled Pump. Stop at authored boundaries even
// if the next Script deadline lies beyond them, and inspect earlier deadlines
// too so a brief interruption between boundaries cannot pass.
const checkBeam = (source: string, check: BeamCheck, boatSource?: string) => {
  const { play, beam, problem, click, boat, messagesStarted } = scene(
    source,
    boatSource,
  );
  let started = 0;
  let unexpected: string | undefined;
  click();
  let now = 0n;
  let index = 0;
  let boundary = BigInt(check.intervals[0]!.durationMs) * 1000n;
  for (let i = 0; i < 1000; i++) {
    if (now === boundary && index + 1 < check.intervals.length) {
      index++;
      started = 0;
      boundary += BigInt(check.intervals[index]!.durationMs) * 1000n;
    }
    const expected = check.intervals[index]!;
    const result = play.pump(now);
    problem();
    if (expected.messages) {
      for (const { from, to, handler } of messagesStarted(result)) {
        const next = expected.messages[started++];
        if (
          !next ||
          from !== next.from ||
          to !== next.to ||
          handler !== next.handler
        ) {
          unexpected ??= `Unexpected message: ${from} → ${to} · ${handler}. Check the message names and timing.`;
        }
      }
    }
    if (result.state === 'sliced') {
      continue;
    }
    if (beam.visible !== expected.visible) {
      return expected.feedback.replaceAll('{time}', String(Number(now) / 1e6));
    }
    if (
      expected.boatLabel !== undefined &&
      boat?.label !== expected.boatLabel
    ) {
      return `At ${Number(now) / 1e6} s the boat should show “${expected.boatLabel}”. Check when the reply arrives.`;
    }
    if (unexpected) {
      return unexpected;
    }
    const missing = expected.messages?.[started];
    if (missing) {
      return `At ${Number(now) / 1e6} s, expect ${missing.from} → ${missing.to} · ${missing.handler}. Check when the message is sent.`;
    }
    const next = result.nextDeadline;
    if (now >= boundary) {
      // A complete signal must keep its final state at every later deadline.
      if (!check.followDeadlines || next === undefined) {
        return check.success;
      }
      now = next;
    } else {
      now = next !== undefined && next < boundary ? next : boundary;
    }
  }
  throw new Error('Too much work for this short check. Try a smaller signal.');
};

// Use one scene for the whole sequence. Let each click finish its waits
// before reading the Script Variable and sending the next click.
const checkCounter = (source: string, check: CounterCheck) => {
  const { play, click, problem, readCount } = scene(source);
  let now = 0n;
  let index = 0;
  for (let i = 0; i < 1000; i++) {
    const result = play.pump(now);
    problem();
    if (result.state === 'sliced') {
      continue;
    }
    if (result.nextDeadline !== undefined) {
      now = result.nextDeadline;
      continue;
    }
    const actual = readCount(check.counter);
    if (actual === undefined) {
      return `Use a numeric Script Variable named ${check.counter}.`;
    }
    const expected = check.counts[index]!;
    // A NorthTalk number keeps its decimal places. Accept 1.0 as 1
    // without rounding a fractional count through a JavaScript number.
    if (actual.replace(/\.0+$/, '') !== String(expected)) {
      const when = index ? 'After click ' + index : 'Before the first click';
      return `${when}, ${check.counter} was ${actual}. Aim for ${expected}.`;
    }
    if (++index === check.counts.length) {
      return check.success;
    }
    click();
  }
  throw new Error('Too much work for this short check. Try a smaller signal.');
};

const checkLesson = (
  source: string,
  check: LessonCheck,
  boatSource?: string,
) =>
  'counter' in check
    ? checkCounter(source, check)
    : checkBeam(source, check, boatSource);

export const scenes = {
  lighthouse: { project: lighthouse, open: scene, check: checkLesson },
} satisfies Record<Lesson['scene'], unknown>;

// Finish one click before offering Apply. Only settled beam changes cross
// the worker boundary. A reload evaluates the saved source again.
export const signalFrames = (source: string) => {
  const { play, beam, click, problem } = scene(source);
  const frames: { at: number; fill: string; visible: boolean }[] = [];
  let now = 0n;
  click();
  for (let i = 0; i < 1000; i++) {
    const result = play.pump(now);
    problem();
    if (result.state === 'sliced') {
      continue;
    }
    const last = frames.at(-1);
    if (
      !last ||
      last.visible !== beam.visible ||
      (beam.visible && last.fill !== beam.fill)
    ) {
      const at = Number(now) / 1000;
      // An initial dark frame records the delay before the first change.
      if (last && (last.visible || frames.length > 1) && at - last.at < 200) {
        throw new Error(
          'Leave at least 200 ms between light changes on the map.',
        );
      }
      frames.push({ at, visible: beam.visible, fill: beam.fill });
    }
    if (result.nextDeadline === undefined) {
      if (!frames.some(frame => frame.visible)) {
        throw new Error(
          'The beacon stayed dark. Show the beam and wait before hiding it.',
        );
      }
      return { frames, duration: Number(now) / 1000 };
    }
    now = result.nextDeadline;
    if (now > 30_000_000n) {
      throw new Error('Finish the map signal within 30 seconds.');
    }
  }
  throw new Error('This signal took too many steps. Try a shorter loop.');
};
