import { expect, test } from 'bun:test';
import { createCore, nothing, shape, type Core } from '../src/index';
import { createCore as createWasmCore } from '../src/wasm/index';
import { existsSync, readFileSync } from 'node:fs';
import { artifact } from './reactor-artifact';
const wasm = existsSync(artifact)
  ? await WebAssembly.compile(readFileSync(artifact))
  : undefined;
const setup = (core: Core) => {
  const kind = core.defineObjectKind<null>({ name: 'item', props: {} });
  const g = core.newGroup({ name: 'g' });
  const parent = g.object(kind, 'p', null);
  const a = g.object(kind, 'a', null, { parent });
  const b = g.object(kind, 'b', null, { parent });
  g.load({
    name: 's',
    owner: parent,
    source: `on later
 wait 100 ms
 return "later"
end later
on ping
 return the id of the target
end ping`,
  });
  return { g, a, b };
};
for (const backend of ['native', 'wasm']) {
  const core = () =>
    backend === 'native' ? createCore() : createWasmCore({ wasm: wasm! });
  if (backend === 'wasm' && !wasm) {
    continue;
  }
  for (const cancel of [false, true]) {
    test(
      backend + (cancel ? ' cancel held work' : ' release held work'),
      async () => {
        const { g, a, b } = setup(await core());
        const pending = g.request(a, { name: 'later' });
        g.pump(0n);
        const queued = g.request(a, { name: 'ping' });
        g.holdTarget(a);
        g.pump(90_000n);
        const other = g.request(b, { name: 'ping' });
        const result = g.pump(110_000n);
        expect(result.state).toBe('idle');
        expect((await other.result).asText()).toBe('b');
        expect(g.inspect().heldTargets).toEqual([['item', 'a']]);
        expect(g.pump(110_000n).fuelUsed).toBe(0);
        if (cancel) {
          g.cancelTarget(a);
        } else {
          g.releaseTarget(a);
        }
        const answers = Promise.allSettled([pending.result, queued.result]);
        const ends = g.pump(110_000n).reports.filter(x => x.kind === 'run end');
        expect(ends.map(e => e.outcome)).toEqual(
          cancel ? ['cancelled', 'cancelled'] : ['completed', 'completed'],
        );
        expect((await answers).map(x => x.status)).toEqual(
          cancel ? ['rejected', 'rejected'] : ['fulfilled', 'fulfilled'],
        );
        expect(g.inspect().heldTargets).toBeUndefined();
        expect(g.pump(200_000n).reports).toEqual([]);
      },
    );
  }

  // A coordinator commit hook holding its own Target ends the Segment once,
  // with its reply, and only later work for that Target waits (#2572).
  for (const cancel of [false, true]) {
    test(
      backend +
        ' a commit hook holding its Target finishes the Segment once, then ' +
        (cancel ? 'cancel' : 'release'),
      async () => {
        const c = await core();
        const g = c.newGroup({ name: 'g' });
        const kind = c.defineObjectKind<null>({ name: 'item', props: {} });
        const parent = g.object(kind, 'p', null);
        const a = g.object(kind, 'a', null, { parent });
        const b = g.object(kind, 'b', null, { parent });
        const effects: string[] = [];
        const hook = (phase: string) => (s: { segmentId: string }) => {
          effects.push(`${phase} ${s.segmentId}`);
          if (phase === 'commit') {
            g.holdTarget(a);
          }
          return { status: 'ok' as const };
        };
        const coordinator = {
          begin: hook('begin'),
          commit: hook('commit'),
          rollback: hook('rollback'),
        };
        const api = c.defineCapability(
          'api',
          {
            remove: {
              mode: 'immediate',
              args: [],
              result: shape.nothing,
              cost: { fuel: 1 },
              segmentBound: true,
              do: () => nothing,
            },
          },
          { coordinator: () => coordinator },
        );
        g.load({
          name: 's',
          owner: parent,
          grants: { api: api.grant('all', undefined) },
          source: `on retire
 ask api to remove
 return 7
end retire
on ping
 return the id of the target
end ping`,
        });
        const first = g.request(a, { name: 'retire' });
        const queued = g.request(a, { name: 'ping' });
        const other = g.request(b, { name: 'ping' });
        const ends = () =>
          g
            .pump(0n)
            .reports.filter(r => r.kind === 'run end')
            .map(r => [r.handler, r.outcome]);
        expect(ends()).toEqual([
          ['retire', 'completed'],
          ['ping', 'completed'],
        ]);
        expect(effects).toEqual(['begin s/r1.s1', 'commit s/r1.s1']);
        expect((await first.result).toString()).toBe('7');
        expect((await other.result).asText()).toBe('b');
        expect(g.pump(0n).fuelUsed).toBe(0);
        if (cancel) {
          g.cancelTarget(a);
        } else {
          g.releaseTarget(a);
        }
        expect(ends().map(([, outcome]) => outcome)).toEqual([
          cancel ? 'cancelled' : 'completed',
        ]);
        const [settled] = await Promise.allSettled([queued.result]);
        expect(settled!.status).toBe(cancel ? 'rejected' : 'fulfilled');
        expect(effects).toHaveLength(2);
      },
    );
  }

  test(
    backend + ' preserves a drained hold and queued release across restore',
    async () => {
      const c = await core();
      const { g, a } = setup(c);
      g.holdTarget(a);
      g.deliver(a, { name: 'ping' });
      g.pump(0n);
      g.releaseTarget(a);
      const { group } = c.restore(g.save(), {
        name: 'restored',
        libraries: [],
        grants: () => undefined,
        resolve: () => ({ native: null }),
        onMismatch: 'reject',
      });
      expect(group.inspect().heldTargets).toEqual([['item', 'a']]);
      expect(
        group.pump(0n).reports.filter(r => r.kind === 'run end'),
      ).toHaveLength(1);
    },
  );

  test(
    backend + ' blocks at a property crossing and keeps the last hold',
    async () => {
      const c = await core();
      const trace: string[] = [];
      const g = c.newGroup({ name: 'g', trace: line => trace.push(line) });
      const kind = c.defineObjectKind<null>({
        name: 'item',
        props: {
          value: {
            get: o => {
              expect(() => g.liveRuns()).toThrow('reentrant call');
              g.holdTarget(o);
              g.releaseTarget(o);
              g.holdTarget(o);
              return o.value;
            },
          },
        },
      });
      const a = g.object(kind, 'a', null);
      g.load({
        name: 's',
        owner: a,
        source: `on first
 return the value of me
end first
on second
 return 2
end second`,
      });
      g.deliver(a, { name: 'first' });
      g.deliver(a, { name: 'second' });
      const ends = () =>
        g
          .pump(0n)
          .reports.filter(r => r.kind === 'run end')
          .map(r => r.handler);
      expect(ends()).toEqual(['first']);
      expect(trace.filter(l => l.startsWith('> block-target'))).toHaveLength(2);
      expect(ends()).toEqual([]);
      expect(g.inspect().heldTargets).toEqual([['item', 'a']]);
      g.releaseTarget(a);
      expect(ends()).toEqual(['second']);
    },
  );
  test(
    backend + ' cancels only earlier admissions and settles an open Decision',
    async () => {
      const { g, a } = setup(await core());
      const d = g.decide(a, { name: 'ping' });
      g.cancelTarget(a);
      const later = g.request(a, { name: 'ping' });
      g.pump(0n);
      expect((await d.decided).verdict).toBe('undecided');
      expect((await later.result).asText()).toBe('a');
    },
  );
  test(
    backend + ' cancellation skips finally and preserves a sealed Verdict',
    async () => {
      const c = await core();
      const g = c.newGroup({ name: 'g' });
      const a = g.object(
        c.defineObjectKind({ name: 'item', props: {} }),
        'a',
        null,
      );
      g.load({
        name: 's',
        owner: a,
        source: `script variable cleaned = 0
on move, deciding
 try
   wait 1 s
 finally
   add 1 to cleaned
 end try
end move`,
      });
      const d = g.decide(a, { name: 'move' });
      g.pump(0n);
      expect((await d.decided).verdict).toBe('allowed');
      g.cancelTarget(a);
      const reports = g.pump(1n).reports;
      expect(reports.filter(r => r.kind === 'decided')).toHaveLength(0);
      expect(g.inspect().scripts[0]!.vars[0]![1].toString()).toBe('0');
      expect(g.pump(1_000_000n).reports).toEqual([]);
    },
  );

  test(
    backend +
      ' drops observations during a hold without removing the subscription',
    async () => {
      const c = await core();
      const g = c.newGroup({ name: 'g' });
      const kind = c.defineObjectKind({ name: 'item', props: {} });
      const parent = g.object(kind, 'p', null);
      const a = g.object(kind, 'a', null, { parent });
      const b = g.object(kind, 'b', null, { parent });
      g.load({
        name: 's',
        owner: parent,
        source: `on watch
  wait for ready
  return "awake"
end watch
on ready
  return 1
end ready`,
      });
      const watch = g.request(a, { name: 'watch' });
      g.pump(0n);
      g.holdTarget(a);
      g.deliver(b, { name: 'ready' });
      const ends = () =>
        g
          .pump(0n)
          .reports.filter(r => r.kind === 'run end')
          .map(r => r.handler);
      expect(ends()).toEqual(['ready']);
      g.releaseTarget(a);
      expect(ends()).toEqual([]);
      g.deliver(b, { name: 'ready' });
      expect(ends()).toContain('watch');
      expect((await watch.result).asText()).toBe('awake');
    },
  );
  test(backend + ' disposes held work and refuses new holds', async () => {
    const { g, a } = setup(await core());
    g.deliver(a, { name: 'later' });
    g.pump(0n);
    g.holdTarget(a);
    g.dispose(a);
    expect(
      g
        .pump(1n)
        .reports.filter(r => r.kind === 'run end')
        .map(r => r.outcome),
    ).toEqual(['cancelled']);
    expect(g.inspect().heldTargets).toBeUndefined();
    expect(() => g.holdTarget(a)).toThrow();
    g.releaseTarget(a);
    g.cancelTarget(a);
    expect(g.pump(110_000n).reports).toEqual([]);
  });

  test(
    backend + ' a nested send has its own Target and loses a cancelled sender',
    async () => {
      const c = await core();
      const g = c.newGroup({ name: 'g' });
      const kind = c.defineObjectKind({ name: 'item', props: {} });
      const a = g.object(kind, 'a', null);
      const b = g.object(kind, 'b', null);
      g.load({
        name: 'front',
        owner: a,
        objects: { other: b },
        source: `on start
  send work to other and wait
  return it
end start`,
      });
      g.load({
        name: 'back',
        owner: b,
        source: `on work
  wait 1 ms
  return 42
end work`,
      });
      g.holdTarget(b);
      g.deliver(a, { name: 'start' });
      g.pump(0n);
      expect(g.inspect().scripts[1]!.mailbox).toHaveLength(1);
      g.cancelTarget(a);
      g.releaseTarget(b);
      const ends = (now: bigint) =>
        g
          .pump(now)
          .reports.filter(r => r.kind === 'run end')
          .map(r => [r.script, r.outcome]);
      expect(ends(0n)).toEqual([['front', 'cancelled']]);
      expect(ends(1000n)).toEqual([['back', 'completed']]);
      expect(ends(2000n)).toEqual([]);
    },
  );
  test(backend + ' cancellation rolls back a preempted Segment', async () => {
    const c = await core();
    const g = c.newGroup({ name: 'g' });
    const kind = c.defineObjectKind({ name: 'item', props: {} });
    const a = g.object(kind, 'a', null);
    g.load({
      name: 's',
      owner: a,
      source: `script variable total = 0
on spin
  repeat forever
    add 1 to total
  end repeat
end spin`,
    });
    g.deliver(a, { name: 'spin' });
    expect(g.pump(0n, { fuelSlice: 100 }).state).toBe('sliced');
    g.holdTarget(a);
    expect(g.pump(1n, { fuelSlice: 100 }).state).toBe('sliced');
    g.cancelTarget(a);
    const result = g.pump(2n, { fuelSlice: 100 });
    expect(result.state).toBe('idle');
    expect(
      result.reports.filter(r => r.kind === 'run end').map(r => r.outcome),
    ).toEqual(['cancelled']);
    expect(g.inspect().scripts[0]!.vars[0]![1].toString()).toBe('0');
  });
}
