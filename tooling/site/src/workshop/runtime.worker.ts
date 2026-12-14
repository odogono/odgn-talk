import { sharedLinkFor } from '../../../creative/src/shared-link';
import type { Lesson, LessonCheck } from './lessons';
import { scenes } from './scene';

export type Command =
  | {
      click: boolean;
      counter?: string;
      kind: 'start';
      pair: boolean;
      scene: Lesson['scene'];
      source: string;
    }
  | { check: LessonCheck; kind: 'check'; source: string }
  | { kind: 'validate' | 'share'; source: string }
  | { kind: 'click' | 'step' | 'pause' | 'resume' | 'tick' };
export type Frame = {
  active: boolean;
  count?: string;
  events: string[];
  fill: string;
  kind: 'frame';
  line: number;
  paused: boolean;
  runs: { fraction?: number; label: string }[];
  time: number;
  visible: boolean;
};
export type Reply =
  Frame | { kind: 'check' | 'error' | 'validate' | 'share'; message: string };

const post = (data: Reply) => self.postMessage(data);
let binding: (typeof scenes)[Lesson['scene']];
let current: ReturnType<typeof binding.open>;
let counter: string | undefined;
let now = 0n;
let deadline: bigint | undefined;
let secondClick = false;
let paused = false;
let line = 0;
let steps = 0;
const events: string[] = [];
const waits = new Map<string, { start: bigint; until: bigint }>();
const log = (text: string) =>
  events.push((Number(now) / 1e6).toFixed(2) + ' s  ' + text);
const runName = (id: string) => 'Run ' + id.split('/r').at(-1);

const start = (source: string, pair: boolean) => {
  const next = binding.open(source);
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
  line = steps = 0;
  paused = false;
  secondClick = pair;
  deadline = undefined;
  events.length = 0;
  waits.clear();
};

const advance = (kind: Command['kind']) => {
  const { play, beam, problem, click } = current;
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
    log('click → lighthouse');
  }
  if (kind !== 'pause') {
    for (let turns = 0; turns < 400; turns++) {
      if (turns === 399) {
        throw new Error(
          'This Script took too many steps at once. Try a shorter loop.',
        );
      }
      const result = play.pump(
        now,
        false,
        play.debugPaused ? () => play.debug.resume() : undefined,
      );
      problem();
      const stop = play.debugPaused ? play.debug.current : null;
      if (stop) {
        if (++steps > 2000) {
          throw new Error(
            'This experiment reached its 2,000 line limit. Press Run to start again.',
          );
        }
        // Keep the last action highlighted after a Handler returns.
        if (
          single ||
          !/^end(?:\s|$)/i.test(current.lines[stop.line - 1]?.trim() ?? '')
        ) {
          line = stop.line;
        }
        log(runName(stop.run) + ' · line ' + line);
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
          log(runName(report.run) + ' · ' + report.outcome);
        }
      }
      break;
    }
  }
  const inspection = play.inspection();
  const runs = inspection.scripts.flatMap(s =>
    s.runs.map(run => {
      const remaining =
        run.until === undefined
          ? ''
          : ' · ' + (Number(run.until - now) / 1e6).toFixed(2) + ' s left';
      const label = runName(run.id) + ' · ' + run.status + remaining;
      if (run.until === undefined || run.until <= now) {
        return { label };
      }
      if (waits.get(run.id)?.until !== run.until) {
        waits.set(run.id, { start: now, until: run.until });
      }
      const wait = waits.get(run.id)!;
      return {
        label,
        fraction: Number(wait.until - now) / Number(wait.until - wait.start),
      };
    }),
  );
  const active = secondClick || deadline !== undefined || play.debugPaused;
  if (!active) {
    paused = false;
  }
  post({
    kind: 'frame',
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
      case 'validate':
        binding.open(data.source);
        post({ kind: 'validate', message: '' });
        return;
      case 'check':
        try {
          post({
            kind: 'check',
            message: binding.check(data.source, data.check),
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
            binding.project(data.source),
            self.location.origin + '/folio/',
          ),
        });
        return;
      }
      case 'start':
        binding = scenes[data.scene];
        counter = data.counter;
        start(data.source, data.pair);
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
