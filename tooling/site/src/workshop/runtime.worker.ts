import { sharedLinkFor } from '../../../creative/src/shared-link';
import type { Lesson, LessonCheck } from './lessons';
import { runParts, scenes, signalFrames } from './scene';

export type Scripts = { boat?: string; source: string };
export type Command =
  | (Scripts & {
      click: boolean;
      counter?: string;
      kind: 'start';
      pair: boolean;
      scene: Lesson['scene'];
    })
  | { kind: 'signal'; source: string }
  | (Scripts & { check: LessonCheck; kind: 'check' })
  | (Scripts & { kind: 'validate' | 'share' })
  | { kind: 'click' | 'step' | 'pause' | 'resume' | 'tick' };
export type Frame = {
  active: boolean;
  boatLabel?: string;
  count?: string;
  darkAt?: number;
  events: string[];
  fill: string;
  kind: 'frame';
  line: number;
  owner: 'boat' | 'lighthouse';
  paused: boolean;
  route?: string;
  runs: { fraction?: number; label: string }[];
  time: number;
  visible: boolean;
};
export type Reply =
  Frame | { kind: 'check' | 'error' | 'validate' | 'share'; message: string };

export type SignalReply =
  | { kind: 'signal'; signal: ReturnType<typeof signalFrames> }
  | { kind: 'error'; message: string };
const post = (data: Reply | SignalReply) => self.postMessage(data);
let binding: (typeof scenes)[Lesson['scene']];
let current: ReturnType<typeof binding.open>;
let counter: string | undefined;
let now = 0n;
let deadline: bigint | undefined;
let secondClick = false;
let darkAt: number | undefined;
let paused = false;
let owner: Frame['owner'] = 'lighthouse';
let route: string | undefined;
let boatState = '';
let line = 0;
let steps = 0;
const events: string[] = [];
const runLines = new Map<string, number>();
const waits = new Map<string, { start: bigint; until: bigint }>();
const seconds = (time: bigint) =>
  (time % 10_000n === 0n
    ? (Number(time) / 1e6).toFixed(2)
    : String(Number(time) / 1e6)) + ' s';
const log = (text: string) => events.push(seconds(now) + '  ' + text);
const beamCommand = /^(?:show|hide)\s+beam\b/;
const runName = (id: string) =>
  (current.boat ? current.owner(id) + ' · ' : '') +
  'Run ' +
  runParts(id).number;
const locationOf = (id: string) => {
  const at = runLines.get(id);
  return runName(id) + (at ? ' · line ' + at : '');
};

const start = ({ source, boat, pair }: Extract<Command, { kind: 'start' }>) => {
  const next = binding.open(source, boat);
  const debug = next.play.debug;
  debug.breakAt(
    debug.sources().flatMap(({ script, unit }) => {
      const seen = new Set<number>();
      return unit.code.flatMap((op, pc) => {
        if (seen.has(op.line)) {
          return [];
        }
        seen.add(op.line);
        return [{ script, unit: unit.name, pc }];
      });
    }),
  );
  current = next;
  now = 0n;
  owner = 'lighthouse';
  route = undefined;
  boatState = '';
  line = steps = 0;
  paused = false;
  secondClick = pair;
  darkAt = undefined;
  deadline = undefined;
  events.length = 0;
  runLines.clear();
  waits.clear();
};

const advance = (kind: Command['kind']) => {
  const { play, beam, boat, problem, click } = current;
  // A timer may already have posted its tick when the learner paused.
  if (kind === 'tick' && paused) {
    kind = 'pause';
  }
  const single = kind === 'step';
  const firstStep =
    single && !play.debugPaused && deadline === undefined && !secondClick;
  if (kind === 'pause' || single) {
    paused = true;
  }
  if (kind === 'resume') {
    paused = false;
  }
  if (kind === 'tick' || single) {
    if (!play.debugPaused) {
      const next =
        secondClick && (deadline === undefined || deadline > 1_000_000n)
          ? 1_000_000n
          : deadline;
      if (next !== undefined) {
        now = single || next < now + 50_000n ? next : now + 50_000n;
      }
    }
  }
  if (firstStep || kind === 'click' || (secondClick && now >= 1_000_000n)) {
    if (now >= 1_000_000n) {
      secondClick = false;
    }
    click();
  }
  if (kind !== 'pause') {
    for (let turns = 0; turns < 400; turns++) {
      if (turns === 399) {
        throw new Error(
          'This Script took too many steps at once. Try a shorter loop.',
        );
      }
      // Breakpoints stop before a line. Attribute its effect to the Run
      // we resume, even if the next stop belongs to a different Run.
      const before = play.debugPaused ? play.debug.current : null;
      const wasVisible = beam.visible;
      const result = play.pump(
        now,
        false,
        play.debugPaused ? () => play.debug.resume() : undefined,
      );
      problem();
      if (boat) {
        for (const message of current.messagesStarted(result)) {
          route = `${message.from} → ${message.to} · on ${message.handler}`;
          log(route);
        }
      }
      if (before) {
        const changed = wasVisible !== beam.visible;
        if (changed && !beam.visible) {
          darkAt ??= Number(now) / 1e6;
        }
        const statement =
          current.lines[current.owner(before.script)]?.[
            before.line - 1
          ]?.trim() ?? '';
        if (!boat && (changed || beamCommand.test(statement))) {
          log(
            locationOf(before.run) +
              (changed ? ' · light ' : ' · light stays ') +
              (beam.visible ? 'on' : 'off'),
          );
        }
      }
      const stop = play.debugPaused ? play.debug.current : null;
      if (stop) {
        if (++steps > 2000) {
          throw new Error(
            'This experiment reached its 2,000 line limit. Press Run to start again.',
          );
        }
        const first = !runLines.has(stop.run);
        runLines.set(stop.run, stop.line);
        if (first && !boat) {
          log(stop.handler + ' → ' + locationOf(stop.run));
        }
        // Keep the last action highlighted after a Handler returns.
        const statement =
          current.lines[current.owner(stop.script)]?.[stop.line - 1]?.trim() ??
          '';
        if (single || !/^end(?:\s|$)/i.test(statement)) {
          line = stop.line;
          owner = current.owner(stop.script);
          // Waits and beam commands get a more specific entry on execution.
          const specific =
            beamCommand.test(statement) || /^wait\b/.test(statement);
          if (!boat && !first && (single || !specific)) {
            log(locationOf(stop.run));
          }
        }
        if (single) {
          break;
        }
        continue;
      }
      if (result.state === 'sliced') {
        continue;
      }
      deadline = result.nextDeadline;
      for (const report of result.reports) {
        if (report.kind === 'run end' && report.run) {
          if (!boat) {
            log(runName(report.run) + ' · ' + report.outcome);
          }
          runLines.delete(report.run);
          waits.delete(report.run);
        }
      }
      break;
    }
  }
  // The runtime publishes Run reports when the Pump settles. Keep the
  // matching state after those reports, including when stepping line by line.
  if (boat && !play.debugPaused && route) {
    const state = `Boat · ${boat.label} · Light ${beam.visible ? 'on' : 'off'}`;
    if (state !== boatState) {
      boatState = state;
      log(state);
    }
  }
  const inspection = play.inspection();
  const activeRuns = inspection.scripts.flatMap(s => s.runs);
  const runs = activeRuns.map(run => {
    if (run.until === undefined || run.until <= now) {
      return {
        label:
          locationOf(run.id) +
          ' · ' +
          (run.status === 'preempted' ? 'paused' : run.status),
      };
    }
    if (waits.get(run.id)?.until !== run.until) {
      waits.set(run.id, { start: now, until: run.until });
      log(locationOf(run.id) + ' · waits until ' + seconds(run.until));
    }
    const wait = waits.get(run.id)!;
    return {
      label: locationOf(run.id) + ' · ' + seconds(run.until - now) + ' left',
      fraction: Number(wait.until - now) / Number(wait.until - wait.start),
    };
  });
  if (!boat && !play.debugPaused && events.length) {
    const state = activeRuns.map(
      run =>
        runName(run.id) +
        ' ' +
        (run.until === undefined ? run.status : 'waiting'),
    );
    log(
      (beam.visible ? 'Light on' : 'Light off') +
        ' · ' +
        (state.join(', ') || 'No active Runs'),
    );
  }
  const active = secondClick || deadline !== undefined || play.debugPaused;
  if (!active) {
    paused = false;
  }
  post({
    kind: 'frame',
    boatLabel: boat?.label,
    owner,
    route,
    darkAt,
    count: counter && current.readCount(counter, inspection),
    line,
    time: Number(now) / 1e6,
    events: events.splice(0),
    paused,
    active,
    visible: beam.visible,
    fill: beam.fill,
    runs,
  });
};

self.onmessage = async ({ data }: MessageEvent<Command>) => {
  try {
    switch (data.kind) {
      case 'signal':
        post({ kind: 'signal', signal: signalFrames(data.source) });
        return;
      case 'validate':
        binding.open(data.source, data.boat);
        post({ kind: 'validate', message: '' });
        return;
      case 'check':
        try {
          post({
            kind: 'check',
            message: binding.check(data.source, data.check, data.boat),
          });
        } catch (error) {
          post({
            kind: 'check',
            message: error instanceof Error ? error.message : String(error),
          });
        }
        return;
      case 'share': {
        post({
          kind: 'share',
          message: await sharedLinkFor(
            binding.project(data.source, data.boat),
            self.location.origin + '/folio/',
          ),
        });
        return;
      }
      case 'start':
        binding = scenes[data.scene];
        counter = data.counter;
        start(data);
        advance(data.click ? 'click' : 'start');
        return;
      default:
        advance(data.kind);
    }
  } catch (error) {
    post({
      kind: data.kind === 'validate' ? 'validate' : 'error',
      message: error instanceof Error ? error.message : String(error),
    });
  }
};
