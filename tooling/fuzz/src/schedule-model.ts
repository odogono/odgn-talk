// The Schedule Model of a two-member `wait for first of`, written from chapter
// 5 (Joins, A Pump) and chapter 11 (Trace records). It imports nothing, so no
// Core's scheduling can leak into what it predicts.

/** The Join's members, in start order. */
export const members = ['A', 'B'] as const;
export type Member = (typeof members)[number];

/** Where a Pump leaves the Join's body; `end` lets it run as far as it can. */
export const stops = ['before A', 'after A', 'after B', 'end'] as const;
export type Stop = (typeof stops)[number];

/** A Host Input after the Delivery that starts the Run. */
export type Input =
  { kind: 'answer'; member: Member } | { kind: 'pump'; until: Stop };

/** What one Pump shows, in members rather than call ids. */
export type Observation = {
  abandoned: Member[];
  /** How the Run's last Stretch left it; absent if the Run didn't run. */
  ended?: string;
  late: Member[];
  started: Member[];
};

/** Each Pump, then `it` and the members' Result Targets once the Run ends. */
export type Outcome = {
  it: string;
  pumps: Observation[];
  targets: Record<Member, string>;
};

/** The two tie-breaks. Tests reverse each to show that the Cores disagree. */
export type Rules = {
  /** Of the replies one Pump drains into a waiting Join, whose wins. */
  afterEnd: 'first' | 'last';
  /** Of the replies held at the closing `end`, whose wins, in start order. */
  beforeEnd: 'first' | 'last';
};
export const specRules: Rules = { beforeEnd: 'first', afterEnd: 'first' };

/** What a Result Target holds until its member wins. */
export const unset = 'unset';

type State = {
  answered: Member[];
  at: 'new' | Exclude<Stop, 'end'> | 'waiting' | 'done';
  /** Replies drained before the closing `end`, in start order. */
  held: Member[];
  /** Replies the next Pump drains, in the order they were made. */
  queued: Member[];
  winner?: Member;
};
const initial: State = { at: 'new', answered: [], held: [], queued: [] };

const others = (winner: Member) => members.filter(m => m !== winner);
const pick = (from: readonly Member[], which: 'first' | 'last') =>
  which === 'first' ? from[0]! : from.at(-1)!;

/** How many members have started once the body is at `at`. */
const started = (at: State['at']) =>
  at === 'new' || at === 'before A' ? 0 : at === 'after A' ? 1 : 2;

const enabled = (s: State): Input[] => {
  const answers = members
    .slice(0, started(s.at))
    .filter(m => !s.answered.includes(m))
    .map((member): Input => ({ kind: 'answer', member }));
  // A Join at its `end`, or a Run that has ended, needs a reply to act on.
  const from =
    s.at === 'waiting' || s.at === 'done'
      ? s.queued.length
        ? stops.indexOf('end')
        : stops.length
      : s.at === 'new'
        ? 0
        : stops.indexOf(s.at) + 1;
  return [
    ...answers,
    ...stops.slice(from).map((until): Input => ({ kind: 'pump', until })),
  ];
};

const pump = (s: State, until: Stop, rules: Rules): [State, Observation] => {
  const drained: State = { ...s, queued: [] };
  if (s.at === 'done') {
    return [drained, { started: [], late: s.queued, abandoned: [] }];
  }
  if (s.at === 'waiting') {
    // The first success resolves the Join and cuts the member still pending,
    // so a reply drained after it is late.
    const winner = pick(s.queued, rules.afterEnd);
    return [
      { ...drained, at: 'done', winner },
      {
        started: [],
        ended: 'completed',
        late: s.queued.filter(m => m !== winner),
        abandoned: others(winner),
      },
    ];
  }
  const held = members.filter(m => s.held.includes(m) || s.queued.includes(m));
  const now = members.slice(
    started(s.at),
    started(until === 'end' ? 'waiting' : until),
  );
  if (until !== 'end') {
    return [
      { ...drained, at: until, held },
      { started: now, ended: 'preempted', late: [], abandoned: [] },
    ];
  }
  if (!held.length) {
    return [
      { ...drained, at: 'waiting' },
      { started: now, ended: 'waiting', late: [], abandoned: [] },
    ];
  }
  const winner = pick(held, rules.beforeEnd);
  return [
    { ...drained, at: 'done', held: [], winner },
    {
      started: now,
      ended: 'completed',
      late: [],
      abandoned: others(winner).filter(m => !held.includes(m)),
    },
  ];
};

const step = (
  s: State,
  input: Input,
  rules: Rules,
): [State, Observation | undefined] =>
  input.kind === 'pump'
    ? pump(s, input.until, rules)
    : [
        {
          ...s,
          answered: members.filter(
            m => m === input.member || s.answered.includes(m),
          ),
          queued: [...s.queued, input.member],
        },
        undefined,
      ];

const outcomeOf = (s: State, pumps: Observation[]): Outcome => ({
  pumps,
  it: s.winner ?? unset,
  targets: {
    A: s.winner === 'A' ? 'A' : unset,
    B: s.winner === 'B' ? 'B' : unset,
  },
});

/** The outcome the Spec gives a schedule. */
export const predict = (
  inputs: readonly Input[],
  rules: Rules = specRules,
): Outcome => {
  let state = initial;
  const pumps: Observation[] = [];
  for (const input of inputs) {
    const [next, seen] = step(state, input, rules);
    state = next;
    if (seen) {
      pumps.push(seen);
    }
  }
  return outcomeOf(state, pumps);
};

/**
 * The points between Pumps to Save and Restore at, as the number of inputs
 * made before each.
 * A member the Join cut has no `Call` in the restored Group, so a point before
 * its late reply is left out (chapter 11, Save and restore replays).
 */
export const restorePoints = (inputs: readonly Input[]): number[] => {
  const points: number[] = [];
  let state = initial;
  for (const [i, input] of inputs.entries()) {
    const later = inputs.slice(i);
    if (state.at === 'new') {
      [state] = step(state, input, specRules);
      continue;
    }
    if (state.at !== 'done' || !later.some(x => x.kind === 'answer')) {
      points.push(i);
    }
    [state] = step(state, input, specRules);
  }
  return points;
};

/** Every complete schedule, shortest first, and the states they reach. */
export const explore = (): { schedules: Input[][]; states: number } => {
  const states = new Set<string>();
  const schedules: Input[][] = [];
  const visit = (state: State, inputs: Input[]) => {
    states.add(JSON.stringify(state, Object.keys(state).sort()));
    const next = enabled(state);
    if (!next.length) {
      schedules.push(inputs);
    }
    for (const input of next) {
      visit(step(state, input, specRules)[0], [...inputs, input]);
    }
  };
  visit(initial, []);
  return {
    schedules: schedules.sort((a, b) => a.length - b.length),
    states: states.size,
  };
};
