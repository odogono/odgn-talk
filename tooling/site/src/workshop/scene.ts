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

const scene = (source: string, boatSource?: string) => {
  const play = new PlaySession(lighthouse(source, boatSource), 0, { seed: 0n });
  const [tower, beam, boat] = play.page.elements;
  if (!tower || beam?.kind !== 'ellipse' || (boat && boat.kind !== 'button')) {
    throw new Error('Missing lighthouse scene');
  }
  const owner = (id: string) =>
    boat && play.owners.get(id.replace(/\/r\d+$/, '')) === boat
      ? 'boat'
      : 'lighthouse';
  const deliveries = (result: ReturnType<PlaySession['pump']>) =>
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
  const problem = (result?: ReturnType<PlaySession['pump']>) => {
    const issue = play.problems[0];
    if (issue) {
      const sender = boat && 'name' in issue.owner ? issue.owner.name : '';
      if (sender && issue.message.startsWith('Unhandled message: ')) {
        const name = issue.message
          .slice('Unhandled message: '.length)
          .split('\n')[0];
        const failed = result?.reports.find(
          r => r.kind === 'run end' && r.outcome === 'unhandled',
        );
        const receiver =
          failed?.kind === 'run end' ? owner(failed.script) : 'the receiver';
        throw new Error(
          `Unhandled message: ${name} from ${sender}. Match the message after “send” with an “on ${name}” Handler on ${receiver}, then press Run.`,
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
    deliveries,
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
  const { play, beam, problem, click, boat, deliveries } = scene(
    source,
    boatSource,
  );
  const route = check.exchange && [
    { from: 'You', to: 'boat', handler: 'click' },
    { from: 'boat', to: 'lighthouse', handler: check.exchange.request },
    { from: 'lighthouse', to: 'boat', handler: check.exchange.reply },
  ];
  let delivered = 0;
  click();
  let now = 0n;
  let index = 0;
  let boundary = BigInt(check.intervals[0]!.durationMs) * 1000n;
  for (let i = 0; i < 1000; i++) {
    const result = play.pump(now);
    problem(result);
    if (route) {
      for (const { from, to, handler } of deliveries(result)) {
        const next = route[delivered++];
        if (
          !next ||
          from !== next.from ||
          to !== next.to ||
          handler !== next.handler
        ) {
          return `Unexpected message: ${from} → ${to} · ${handler}. Check the request and reply names.`;
        }
      }
    }
    if (result.state === 'sliced') {
      continue;
    }
    if (now === boundary && index + 1 < check.intervals.length) {
      index++;
      boundary += BigInt(check.intervals[index]!.durationMs) * 1000n;
    }
    const expected = check.intervals[index]!;
    if (beam.visible !== expected.visible) {
      return expected.feedback.replaceAll('{time}', String(Number(now) / 1e6));
    }
    if (
      expected.boatLabel !== undefined &&
      boat?.label !== expected.boatLabel
    ) {
      return `At ${Number(now) / 1e6} s the boat should show “${expected.boatLabel}”. Check when the reply arrives.`;
    }
    // The first interval starts with the request. The reply ends it.
    if (
      route &&
      delivered !== (index === 0 ? route.length - 1 : route.length)
    ) {
      return 'Send the request when the boat is clicked and reply when the light goes out.';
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
