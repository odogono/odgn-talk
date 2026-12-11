import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { newGroup } from '@northtalk/ts';
import { replayTrace } from '@northtalk/ts/replay';
import type { DebugPause } from '@northtalk/ts/debug';
import { LiveDebugger, ReplayDebugger } from '../src/debug';

for (const name of [
  'helper',
  'isolated',
  'order',
  'aborted',
  'choice-cleanup',
]) {
  test(`live and reverse replay preserve nested recovery ${name}`, () => {
    const source = readFileSync(
      new URL(
        `../../../corpus/recovery-offers/nested/${name}.talk`,
        import.meta.url,
      ),
      'utf8',
    );
    const run = (paused: boolean) => {
      const trace: string[] = [];
      const group = newGroup({ name: 'case', trace: line => trace.push(line) });
      const script = group.load({ name: 's', source });
      const debug = new LiveDebugger(group, { now: () => 0n });
      const loaded = group.debug().sources()[0]!;
      debug.registerSource(loaded.unit, 's');
      if (paused) {
        group
          .debug()
          .breakAt(loaded.unit.code.map((_, pc) => ({ unit: 's', pc })));
      }
      script.deliver({ name: 'go' });
      let result = debug.pump();
      let dispatches = 0;
      while (result.state === 'paused') {
        const frames = debug.snapshot().scripts[0]!.runs[0]!.frames;
        expect(frames.at(-1)).toMatchObject({
          pc: debug.current!.pc,
          unit: debug.current!.unit,
        });
        for (const frame of frames) {
          if (frame.owner !== undefined) {
            dispatches++;
            expect(frame.locals).toEqual(frames[frame.owner]!.locals);
          }
        }
        result = debug.resume();
      }
      if (paused) {
        expect(dispatches).toBeGreaterThan(0);
      }
      return trace;
    };
    const trace = run(false);
    expect(run(true)).toEqual(trace);
    const replay = new ReplayDebugger(
      { scripts: [{ name: 's', source: '', text: source }] },
      trace,
    );
    replay.setBreakpoints(
      source.split('\n').map((_, i) => ({ unit: 's', line: i + 1 })),
    );
    let result = replay.resume();
    while (result.state === 'paused') {
      replay.snapshot();
      result = replay.resume();
    }
    expect(result.state).toBe('ended');
    expect(replay.trace).toEqual(trace);
    if (name === 'helper') {
      expect(
        trace
          .filter(line => line.startsWith('offer-'))
          .map(line => line.match(/^offer-(\S+) \S+ attempt=(\d+)/)!.slice(1)),
      ).toEqual([
        ['chosen', '1'],
        ['entered', '1'],
        ['chosen', '2'],
        ['entered', '2'],
      ]);
    }
    expect(replay.reverseStep().state).toBe('paused');
    replay.clearBreakpoints();
    expect(replay.resume().state).toBe('ended');
    expect(replay.trace).toEqual(trace);
    if (name === 'aborted' || name === 'choice-cleanup') {
      expect(
        trace.filter(line => line.startsWith('offer-chosen ')),
      ).toHaveLength(1);
      expect(
        trace.filter(line => line.startsWith('offer-entered ')),
      ).toHaveLength(0);
    }
  });
}

// A Recovery Pause and Debugger Choice (ADR 0196). `work`'s catch declines,
// so search accepts nothing while both offers are still eligible.
const choosing = `script variable cleaned
script variable tries
function work
 try
  try
   put tries + 1 into tries
   throw "original"
  finally
   put true into cleaned
  end try
 offer useValue value
  return [value, cleaned]
 offer retry
  return work()
 end try
end work
on go
 put 0 into tries
 try
  return work()
 catch e before unwind where false
  choose offer retry()
 end try
end go
function bump
 put tries + 1 into tries
 return tries
end bump
on error e
 return the code of e
end error`;

const live = (
  source: string,
  answer: (debug: LiveDebugger, pause: number) => unknown,
  options: { recoveryPause?: boolean } = { recoveryPause: true },
) => {
  const trace: string[] = [];
  const group = newGroup({ name: 'case', trace: line => trace.push(line) });
  const script = group.load({ name: 's', source });
  const debug = new LiveDebugger(group, { now: () => 0n });
  debug.pauseOn(options);
  script.deliver({ name: 'go' });
  let result = debug.pump();
  const pauses: DebugPause[] = [];
  while (result.state === 'paused') {
    pauses.push(result.pause);
    const next = answer(debug, pauses.length) as ReturnType<
      LiveDebugger['resume']
    >;
    result = next ?? debug.resume();
  }
  return { trace, pauses, result };
};

const replayed = (source: string, trace: string[], recoveryPause: boolean) => {
  const replay = new ReplayDebugger(
    { scripts: [{ name: 's', source: '', text: source }] },
    trace,
  );
  replay.pauseOn({ recoveryPause });
  const pauses: string[] = [];
  let result = replay.resume();
  while (result.state === 'paused') {
    pauses.push(`${result.pause.reason} ${result.pause.recovery?.pause}`);
    result = replay.resume();
  }
  expect(replay.trace).toEqual(trace);
  return { pauses, replay };
};

const refusal = (result: object) =>
  'refused' in result ? (result.refused as string) : undefined;

const ending = (trace: string[]) =>
  trace.find(line => line.startsWith('run s/r1 '))!;

test('a Recovery Pause lists the eligible offers and takes a choice with arguments', () => {
  const { trace, pauses } = live(choosing, debug => {
    // Refusals keep the pause.
    expect(debug.chooseOffer('useValue')).toEqual({
      refused: 'The offer useValue takes 1 argument(s), not 0',
    });
    expect(debug.chooseOffer('missing')).toEqual({
      refused: 'There is no offer missing',
    });
    expect('refused' in debug.chooseOffer('useValue', ['1 +'])).toBe(true);
    expect(refusal(debug.chooseOffer('useValue', ['work']))).toContain(
      'not encodable',
    );
    expect(refusal(debug.chooseOffer('useValue', ['bump()']))).toContain(
      'Script Variable',
    );
    expect(debug.isPaused).toBe(true);
    return debug.chooseOffer('useValue', ['[tries, 2]']);
  });
  expect(pauses).toHaveLength(1);
  const pause = pauses[0]!;
  expect(pause.reason).toBe('recoveryPause');
  expect(pause.recovery!.pause).toBe(1);
  expect(pause.recovery!.error.get('code').asText()).toBe('original');
  expect(pause.recovery!.offers).toEqual([
    {
      name: 'useValue',
      params: ['value'],
      at: { unit: 's', line: 11, col: 2 },
    },
    { name: 'retry', params: [], at: { unit: 's', line: 13, col: 2 } },
  ]);
  const choice = trace.findIndex(l => l.startsWith('> debug-choice '));
  expect(trace[choice]).toBe(
    '> debug-choice s/r1 pause=1 name="useValue" args=[[1, 2]]',
  );
  // The raise comes before the choice; the Core's records follow it, with
  // `at` at the raise site.
  expect(trace[choice - 1]).toStartWith('raise s/r1 code="original"');
  expect(trace[choice + 1]).toMatch(
    /^offer-chosen s\/r1 attempt=1 name="useValue" at=s:\d+ target=s:\d+ args=\[\[1, 2]]$/,
  );
  expect(trace[choice + 2]).toStartWith('offer-entered s/r1 attempt=1 ');
  // The exited `finally` ran before the action.
  expect(ending(trace)).toContain('value=[[1, 2], true]');
  for (const on of [false, true]) {
    expect(replayed(choosing, trace, on).pauses).toEqual([
      on ? 'recoveryPause 1' : 'replay 1',
    ]);
  }
});

test('a zero-argument choice that fails again pauses again', () => {
  const { trace, pauses } = live(choosing, (debug, n) =>
    n === 1
      ? debug.chooseOffer('retry')
      : debug.chooseOffer('useValue', ['tries']),
  );
  expect(pauses.map(p => p.recovery!.pause)).toEqual([1, 2]);
  expect(trace.filter(l => l.startsWith('> debug-choice '))).toEqual([
    '> debug-choice s/r1 pause=1 name="retry"',
    '> debug-choice s/r1 pause=2 name="useValue" args=[2]',
  ]);
  expect(ending(trace)).toContain('value=[2, true]');
  expect(replayed(choosing, trace, true).pauses).toEqual([
    'recoveryPause 1',
    'recoveryPause 2',
  ]);
  // A replay that drifts to another pause refuses the choice.
  const drifted = trace.map(l => l.replace('pause=2', 'pause=3'));
  expect(() => replayed(choosing, drifted, false)).toThrow(
    'debug-choice pause=3 does not match Recovery Pause 2',
  );
});

test('unwind and Resume decline, so the Run ends errored as it would undebugged', () => {
  const undebugged = live(choosing, () => undefined, {});
  expect(undebugged.pauses).toEqual([]);
  for (const decline of ['unwind', 'resume'] as const) {
    const { trace, pauses } = live(choosing, debug => debug[decline]());
    expect(pauses).toHaveLength(1);
    expect(trace.filter(l => !l.startsWith('> debug-choice '))).toEqual(
      undebugged.trace,
    );
    expect(trace).toContain('> debug-choice s/r1 pause=1 unwind=yes');
    expect(trace.some(l => l.startsWith('offer-'))).toBe(false);
    expect(ending(trace)).toContain('outcome=errored');
    // `on error` fires for the declined Error.
    expect(
      trace.some(l => /^run s\/r2 outcome=completed .*handler=error/.test(l)),
    ).toBe(true);
    replayed(choosing, trace, true);
  }
});

test('Step from a Recovery Pause walks the exited finally', () => {
  const lines: number[] = [];
  const { trace } = live(choosing, (debug, n) => {
    lines.push(debug.current!.line);
    return n === 1 ? debug.step() : undefined;
  });
  expect(lines.slice(0, 2)).toEqual([7, 9]);
  expect(ending(trace)).toContain('outcome=errored');
});

test('no Recovery Pause when a policy failure escapes to a catch that accepts it', () => {
  const source = `function work
 try
  throw "original"
 offer skip
  return "skipped"
 end try
end work
on go
 try
  try
   return work()
  catch e before unwind
   throw "policy"
  end try
 catch "policy"
  return "outer"
 end try
end go`;
  const { trace, pauses } = live(source, debug => debug.resume());
  expect(pauses).toEqual([]);
  expect(ending(trace)).toContain('value="outer"');
});

test('a policy failure that escapes with nothing to accept it pauses once, at the end', () => {
  // The policy's own Error escapes its dispatch; only once search outward
  // accepts nothing does it reach the decision that ends the Run.
  const source = `on go
 try
  try
   throw "original"
  catch e before unwind
   throw "policy"
  end try
 offer skip
  return "skipped"
 end try
end go`;
  const { trace, pauses } = live(source, debug => debug.chooseOffer('skip'));
  expect(pauses.map(p => p.recovery!.error.get('code').asText())).toEqual([
    'policy',
  ]);
  expect(ending(trace)).toContain('value="skipped"');
  replayed(source, trace, true);
});

test('the transfer takes the argument the Trace carries, so replay matches it', () => {
  // A Core-raised error map loses `message` in the Trace.
  const source = `script variable saved
function work
 try
  try
   put 1 / 0 into saved
  catch e
   put e into saved
  end try
  throw "original"
 offer useValue v
  return the length of v
 end try
end work
on go
 return work()
end go`;
  const { trace } = live(source, debug =>
    debug.chooseOffer('useValue', ['saved']),
  );
  replayed(source, trace, false);
});

test('reverse stepping lands on the Recovery Pause', () => {
  const { trace } = live(choosing, debug =>
    debug.chooseOffer('useValue', ['3']),
  );
  const { replay } = replayed(choosing, trace, true);
  const reasons: string[] = [];
  for (let i = 0; i < 4; i++) {
    const back = replay.reverseStep();
    if (back.state !== 'paused') {
      break;
    }
    reasons.push(back.pause.reason);
  }
  expect(reasons).toContain('recoveryPause');
  let result = replay.resume();
  while (result.state === 'paused') {
    result = replay.resume();
  }
  expect(replay.trace).toEqual(trace);
});

test('a replay without the debugger refuses a debug-choice', () => {
  const { trace } = live(choosing, debug => debug.unwind());
  const driver = replayTrace(
    () => choosing,
    { scripts: [{ name: 's', source: 's.talk' }] },
    trace,
  );
  expect(() => driver.next()).toThrow(
    "A Trace with a debug-choice replays only in the TS debugger's replay (ADR 0196)",
  );
});
