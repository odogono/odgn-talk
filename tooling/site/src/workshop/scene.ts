import { createElement, createProject } from '../../../creative/src/model';
import { PlaySession } from '../../../creative/src/play';
import { harnessClick } from '../../../creative/src/pointer';
import type { BeamCheck, Lesson } from './lessons';

const lighthouse = (source: string) => {
  const project = createProject('Northhaven Lighthouse');
  const tower = createElement('button', 'lighthouse');
  const beam = createElement('ellipse', 'beam');
  tower.script = source;
  tower.label = 'Lighthouse';
  beam.top = 112;
  beam.fill = '#ffcf68';
  beam.visible = false;
  project.pages[0]!.elements.push(tower, beam);
  return project;
};

const scene = (source: string) => {
  const play = new PlaySession(lighthouse(source), 0, { seed: 0n });
  const [tower, beam] = play.page.elements;
  if (!tower || beam?.kind !== 'ellipse') {
    throw new Error('Missing lighthouse scene');
  }
  const problem = () => {
    const issue = play.problems[0];
    if (issue) {
      throw new Error(
        (issue.line ? 'Line ' + issue.line + ' · ' : '') + issue.message,
      );
    }
  };
  problem();
  play.pump(0n);
  problem();
  return {
    play,
    lines: source.split('\n'),
    beam,
    problem,
    click: () => play.send(tower, 'click', [harnessClick(tower)]),
  };
};

// Observe the beam after each settled Pump. Stop at authored boundaries even
// if the next Script deadline lies beyond them, and inspect earlier deadlines
// too so a brief interruption between boundaries cannot pass.
const checkBeam = (source: string, check: BeamCheck) => {
  const { play, beam, problem, click } = scene(source);
  click();
  let now = 0n;
  let index = 0;
  let boundary = BigInt(check.intervals[0]!.durationMs) * 1000n;
  for (let i = 0; i < 1000; i++) {
    const result = play.pump(now);
    problem();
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

export const scenes = {
  lighthouse: { project: lighthouse, open: scene, check: checkBeam },
} satisfies Record<Lesson['scene'], unknown>;
