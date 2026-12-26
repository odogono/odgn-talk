// Checks each Core against the Schedule Model: it carries out every schedule,
// alone and with one Save and Restore, and reads the outcome from the Trace.
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseRecord } from '@northtalk/ts/replay';
import { run, type Worker } from './controller';
import type { Action, FuzzCase } from './model';
import { compareTraces } from './oracles';
import {
  explore,
  members,
  predict,
  restorePoints,
  specRules,
  unset,
  type Input,
  type Member,
  type Observation,
  type Outcome,
  type Rules,
  type Stop,
} from './schedule-model';

export type Core = { name: string; worker: Worker };
type Slices = ReadonlyMap<string, number>;

export type Mismatch = {
  case: FuzzCase;
  /** How many schedules, or restored reruns, show the same mismatch. */
  count: number;
  expected: unknown;
  observed: unknown;
  /** What differs, which tells one mismatch from another. */
  summary: string;
};
export type CoreResult = {
  complete: boolean;
  core: string;
  mismatches: Mismatch[];
  restores: number;
  schedules: number;
  states: number;
  total: { restores: number; schedules: number };
};

const source = `script variable a = "${unset}"
script variable b = "${unset}"
script variable won = "${unset}"

on go
  wait for first of
    ask stock to check "A" into a and wait
    ask stock to check "B" into b and wait
  end wait
  put it into won
end go
`;
const clock = '2026-10-06T10:00:00Z';
const line = (text: string): Action => ({ kind: 'input', line: text });
const callOf: Record<Member, string> = { A: 's/r1.c1', B: 's/r1.c2' };
const memberOf = (call: string) => members.find(m => callOf[m] === call)!;

/** The stops of the Pumps up to and including the `n`th, which fix its slice. */
const chain = (inputs: readonly Input[]) =>
  inputs.flatMap(x => (x.kind === 'pump' ? [x.until] : [])).join(' > ');

const pumpLine = (slice?: number) =>
  `> pump clock=${clock}${slice === undefined ? '' : ` fuel-slice=${slice}`}`;

const caseOf = (
  inputs: Input[],
  slices: Slices,
  restoreAfter?: number,
): FuzzCase => {
  const actions = [line('> load s'), line('> deliver d1 to=s message=go')];
  for (const [i, input] of inputs.entries()) {
    if (i === restoreAfter) {
      actions.push(
        line('> save'),
        { kind: 'restore', nth: 0 },
        // One per member; with none left to settle, it does nothing.
        ...members.map((): Action => ({
          kind: 'settle',
          how: 'adopt',
          nth: 0,
        })),
      );
    }
    actions.push(
      line(
        input.kind === 'answer'
          ? `> answer ${callOf[input.member]} value="${input.member}"`
          : pumpLine(slices.get(chain(inputs.slice(0, i + 1)))),
      ),
    );
  }
  return {
    version: 1,
    generator: 'scheduler-1',
    seed: '0',
    commit: process.env.GITHUB_SHA ?? 'unknown',
    profile: ['join'],
    choices: { inputs: [], scripts: [] },
    inputs: [...actions, line('> vars')],
    schedule: {
      inputs,
      ...(restoreAfter === undefined ? {} : { restoreAfter }),
    },
    setup: {
      operations: [
        {
          capability: 'stock',
          name: 'check',
          mode: 'suspending',
          args: ['text'],
          result: 'text',
          cost: { fuel: 1 },
          maxPending: 10_000,
        },
      ],
      scripts: [
        {
          name: 's',
          source: 's.talk',
          text: source,
          grants: { stock: { ops: ['check'] } },
        },
      ],
    },
  };
};

/** Reads what each Pump did, and the Result Targets, from a Trace. */
export const observe = (trace: readonly string[]): Outcome => {
  const pumps: Observation[] = [];
  const outcome: Outcome = { pumps, it: '', targets: { A: '', B: '' } };
  for (const text of trace) {
    const r = parseRecord(text);
    if (r.input && r.name === 'pump') {
      pumps.push({ started: [], late: [], abandoned: [] });
    }
    if (r.input) {
      continue;
    }
    if (r.name === 'vars') {
      // `vars s a="A"`: a Script Variable's name is no declared field. Any
      // value but plain text stays in Display Form, such as `nothing`.
      const value = (name: string) => {
        const shown =
          r.ids.find(x => x.startsWith(`${name}=`))?.slice(name.length + 1) ??
          '';
        return /^"(\w*)"$/.exec(shown)?.[1] ?? shown;
      };
      outcome.it = value('won');
      outcome.targets = { A: value('a'), B: value('b') };
    }
    const pump = pumps.at(-1);
    if (!pump) {
      continue;
    }
    switch (r.name) {
      case 'call':
        pump.started.push(memberOf(r.ids[0]!));
        break;
      case 'abandon':
        pump.abandoned.push(memberOf(r.ids[0]!));
        break;
      case 'note':
        if (r.fields.get('kind') === 'late-answer') {
          pump.late.push(memberOf(r.ids[0]!));
        }
        break;
      case 'preempt':
        pump.ended = 'preempted';
        break;
      case 'seg':
        pump.ended = 'waiting';
        break;
      case 'run':
        pump.ended = r.fields.get('outcome');
        break;
    }
  }
  return outcome;
};

const isStop = (
  stop: Stop,
  pump: Observation | undefined,
  expected: Observation,
) =>
  stop === 'end' ||
  (pump !== undefined &&
    pump.ended === expected.ended &&
    pump.started.join() === expected.started.join());

/**
 * Finds the least Fuel Slice that leaves the body at each stop, for every
 * chain of stops a schedule uses. Slices depend on the stops before them,
 * since a Run that overruns a slice owes the difference. Stops early once the
 * budget has expired.
 */
const findSlices = async (
  worker: Worker,
  schedules: readonly Input[][],
  expired: () => boolean,
): Promise<Slices> => {
  const slices = new Map<string, number>();
  for (const inputs of schedules) {
    const pumps = inputs.filter(x => x.kind === 'pump');
    for (const [i, { until }] of pumps.entries()) {
      const prefix = pumps.slice(0, i + 1);
      const key = chain(prefix);
      if (until === 'end') {
        break;
      }
      if (slices.has(key)) {
        continue;
      }
      const expected = predict(prefix).pumps[i]!;
      for (let slice = 1; !slices.has(key); slice++) {
        if (expired()) {
          return slices;
        }
        if (slice > 200) {
          throw new CaseError(
            `no Fuel Slice reaches the stops ${key}`,
            caseOf(prefix, slices),
          );
        }
        const tried = new Map([...slices, [key, slice]]);
        const seen = observe(await traceOf(worker, caseOf(prefix, tried)));
        if (isStop(until, seen.pumps[i], expected)) {
          slices.set(key, slice);
        }
      }
    }
  }
  return slices;
};

/** A Core that can't carry out a case: a crash, a hang or a missed stop. */
class CaseError extends Error {
  constructor(
    message: string,
    readonly failed: FuzzCase,
  ) {
    super(message);
  }
}

const notCarriedOut = (error: CaseError): Difference => ({
  summary: `can't carry out the schedule: ${error.message}`,
  expected: null,
  observed: null,
});

const traceOf = async (worker: Worker, c: FuzzCase): Promise<string[]> => {
  const { execution, findings } = await run(c, worker, 10_000);
  // The TS worker's own oracles also run, and can't replay a reply queued
  // before a save, which the Trace writes after the restore.
  const failure = findings.find(f => f.classification !== 'semantic');
  if (failure || !execution) {
    throw new CaseError(failure?.message ?? 'missing runner Trace', c);
  }
  return execution.trace;
};

/** Leaves out what a restore adds, as chapter 11's replays do. */
const withoutRestore = (trace: readonly string[]) =>
  trace.filter(text => !/^> (save|restore|settle)\b/.test(text));

type Difference = Pick<Mismatch, 'expected' | 'observed' | 'summary'>;

/** What differs over the whole Run, or else only in which Pump. */
const differences = (expected: Outcome, observed: Outcome) => {
  const flat = (o: Outcome): Record<string, unknown> => ({
    it: o.it,
    'Result Target of A': o.targets.A,
    'Result Target of B': o.targets.B,
    abandoned: o.pumps.flatMap(p => p.abandoned),
    'late replies': o.pumps.flatMap(p => p.late),
    'Run ended': o.pumps.flatMap(p => p.ended ?? []).at(-1),
  });
  const [want, got] = [flat(expected), flat(observed)];
  const parts = Object.keys(want).flatMap(key => {
    const [x, y] = [JSON.stringify(want[key]), JSON.stringify(got[key])];
    return x === y ? [] : [`${key}: expected ${x}, observed ${y}`];
  });
  return parts.join('; ') || 'the same outcome, reached in different Pumps';
};
const compareOutcomes = (
  expected: Outcome,
  observed: Outcome,
): Difference | undefined => {
  const order = (o: Outcome) =>
    JSON.stringify([
      o.it,
      o.targets.A,
      o.targets.B,
      o.pumps.map(p => [p.started, p.ended, p.late, p.abandoned]),
    ]);
  return order(expected) === order(observed)
    ? undefined
    : { summary: differences(expected, observed), expected, observed };
};
const compareRestored = (
  plain: readonly string[],
  restored: readonly string[],
): Difference | undefined => {
  const diff = compareTraces(
    [...plain],
    withoutRestore(restored),
    'schedule-restore',
  );
  return (
    diff && {
      summary: `a restored Run differs in ${diff.signature.record} ${diff.signature.field}`,
      expected: diff.expected ?? null,
      observed: diff.actual ?? null,
    }
  );
};

const checkCore = async (
  { name, worker }: Core,
  rules: Rules,
  expired: () => boolean,
): Promise<CoreResult> => {
  const { schedules, states } = explore();
  const result: CoreResult = {
    core: name,
    complete: false,
    schedules: 0,
    restores: 0,
    states,
    total: {
      schedules: schedules.length,
      restores: schedules.flatMap(restorePoints).length,
    },
    mismatches: [],
  };
  const add = (c: FuzzCase, difference: Difference | undefined) => {
    if (!difference) {
      return;
    }
    // Schedules come shortest first, so the first to show one is the shortest.
    const known = result.mismatches.find(m => m.summary === difference.summary);
    if (known) {
      known.count++;
    } else {
      result.mismatches.push({ ...difference, case: c, count: 1 });
    }
  };
  // A case the Core can't carry out is a finding too, and the rest still run.
  const attempt = async (check: () => Promise<void>) => {
    try {
      await check();
      return true;
    } catch (error) {
      if (!(error instanceof CaseError)) {
        throw error;
      }
      add(error.failed, notCarriedOut(error));
      return false;
    }
  };
  let slices: Slices = new Map();
  if (
    !(await attempt(async () => {
      slices = await findSlices(worker, schedules, expired);
    }))
  ) {
    return result;
  }
  for (const inputs of schedules) {
    if (expired()) {
      return result;
    }
    const c = caseOf(inputs, slices);
    let plain: string[] = [];
    const ran = await attempt(async () => {
      plain = await traceOf(worker, c);
      add(c, compareOutcomes(predict(inputs, rules), observe(plain)));
    });
    result.schedules++;
    if (!ran) {
      continue;
    }
    for (const point of restorePoints(inputs)) {
      if (expired()) {
        return result;
      }
      const again = caseOf(inputs, slices, point);
      await attempt(async () =>
        add(again, compareRestored(plain, await traceOf(worker, again))),
      );
      result.restores++;
    }
  }
  return { ...result, complete: true };
};

/** Checks every schedule on each Core, or as many as the budget allows. */
export const checkSchedules = (
  cores: readonly Core[],
  { budgetMs, rules = specRules }: { budgetMs?: number; rules?: Rules } = {},
): Promise<CoreResult[]> => {
  const started = performance.now();
  const expired = () =>
    budgetMs !== undefined && performance.now() - started >= budgetMs;
  return Promise.all(cores.map(core => checkCore(core, rules, expired)));
};

const recheckCore = async (
  worker: Worker,
  c: FuzzCase,
): Promise<Difference | undefined> => {
  const { inputs, restoreAfter } = c.schedule!;
  const trace = await traceOf(worker, c);
  if (restoreAfter === undefined) {
    return compareOutcomes(predict(inputs), observe(trace));
  }
  const plain = {
    ...c,
    inputs: c.inputs.filter(
      a =>
        !['restore', 'settle'].includes(a.kind) &&
        !(a.kind === 'input' && a.line === '> save'),
    ),
  };
  return compareRestored(await traceOf(worker, plain), trace);
};

/** Checks a saved schedule again on each Core. */
export const recheck = async (c: FuzzCase, cores: readonly Core[]) => {
  const found: (Difference & { core: string })[] = [];
  for (const { name, worker } of cores) {
    let difference: Difference | undefined;
    try {
      difference = await recheckCore(worker, c);
    } catch (error) {
      if (!(error instanceof CaseError)) {
        throw error;
      }
      difference = notCarriedOut(error);
    }
    if (difference) {
      found.push({ core: name, ...difference });
    }
  }
  return found;
};

const shown = (a: Action) =>
  a.kind === 'input'
    ? a.line
    : a.kind === 'restore'
      ? '> restore'
      : '> settle the next pending call, how=adopt';

/** Saves each mismatch's case, and says what was checked and what failed. */
export const report = async (
  results: readonly CoreResult[],
  output: string,
): Promise<string> => {
  const out: string[] = [];
  for (const r of results) {
    out.push(
      r.complete
        ? `${r.core}: complete: ${r.schedules} schedules, ${r.states} states, ${r.restores} restored reruns`
        : `${r.core}: incomplete: ${r.schedules} of ${r.total.schedules} schedules, ${r.restores} of ${r.total.restores} restored reruns`,
    );
    for (const [i, m] of r.mismatches.entries()) {
      const dir = join(output, `schedule-${r.core}-${i + 1}`);
      await mkdir(dir, { recursive: true });
      const path = join(dir, 'case.json');
      await writeFile(path, JSON.stringify(m.case, null, 2) + '\n');
      out.push(
        '',
        `${r.core}: ${m.summary} (${m.count} found; the shortest follows)`,
        ...m.case.inputs.map(a => `  ${shown(a)}`),
        `  expected: ${JSON.stringify(m.expected)}`,
        `  observed: ${JSON.stringify(m.observed)}`,
        `  saved: ${path}`,
      );
    }
  }
  return out.join('\n');
};
