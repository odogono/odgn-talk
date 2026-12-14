import { createElement, createProject } from '../../../creative/src/model';
import { PlaySession } from '../../../creative/src/play';
import { harnessClick } from '../../../creative/src/pointer';

export const lighthouse = (source: string) => {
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

export const scene = (source: string) => {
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

// Check visible behaviour at every scheduler deadline, including intermediate
// changes. Never advance or replace the learner's own session during a check.
export const checkFlash = (source: string) => {
  const { play, beam, problem, click } = scene(source);
  click();
  let now = 0n;
  for (let i = 0; i < 1000; i++) {
    const result = play.pump(now);
    problem();
    if (result.state === 'sliced') {
      continue;
    }
    if (!beam.visible && now < 3_000_000n) {
      return (
        'The beam is dark at ' +
        Number(now) / 1e6 +
        ' s. Keep it on for three seconds.'
      );
    }
    if (now >= 3_000_000n && beam.visible) {
      return (
        'The beam is still shining at ' +
        Number(now) / 1e6 +
        ' s. It should be dark by then.'
      );
    }
    if (now >= 4_000_000n) {
      return '';
    }
    const next = result.nextDeadline ?? 4_000_000n;
    now =
      now < 3_000_000n && next > 3_000_000n
        ? 3_000_000n
        : next > 4_000_000n
          ? 4_000_000n
          : next;
  }
  throw new Error('Too much work for this short check. Try a smaller signal.');
};
