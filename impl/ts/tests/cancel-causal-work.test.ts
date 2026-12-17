import { test, expect } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import {
  createCore,
  nothing,
  shape,
  ScriptError,
  type Call,
  type Group,
} from '../src/index';
import { createCore as wasmCore } from '../src/wasm/index';
import { artifact } from './reactor-artifact';
import { editSave, recordsOf } from './save-edit';
import { readSave, writeSave, SaveReader } from '../src/save-format';
import { createHash } from 'node:crypto';
import { newDrivenGroup } from '../src/driver';

const noop = () => {};
const wasm = existsSync(artifact)
  ? await WebAssembly.compile(readFileSync(artifact))
  : undefined;
const source = `on slow
 wait 2000 ms
 return "done"
end slow
on leak
 wait 1000 ms
 return "leaked"
end leak`;

for (const backend of ['native', 'wasm']) {
  if (backend === 'wasm' && !wasm) {
    continue;
  }
  const setup = async () => {
    const core =
      backend === 'native' ? createCore() : await wasmCore({ wasm: wasm! });
    const trace: string[] = [];
    const g = core.newGroup({ name: 'g', trace: l => trace.push(l) });
    g.load({ name: 'bell', source });
    return { g, bell: g.script('bell')!, trace };
  };
  test(
    backend + ' cancels a suspended request without waking a sibling',
    async () => {
      const { g, bell } = await setup();
      const slow = bell.request({ name: 'slow' });
      const leak = bell.request({ name: 'leak' });
      const error = leak.result.catch(error_ => error_);
      expect(g.pump(0n).nextDeadline).toBe(1_000_000n);
      expect(g.liveRuns().map(run => run.id)).toEqual(['bell/r1', 'bell/r2']);
      expect(() => g.cancelCausalWork([slow.id, 'b01'])).toThrow(
        'invalid value',
      );
      const result = g.cancelCausalWork([
        leak.id,
        leak.id,
        'd99999999999999999999999',
      ]);
      expect(result.nextDeadline).toBe(2_000_000n);
      expect(g.liveRuns().map(run => run.id)).toEqual(['bell/r1']);
      expect(result.reports.filter(r => r.kind === 'run end')).toMatchObject([
        { delivery: leak.id, outcome: 'cancelled' },
      ]);
      expect(await error).toMatchObject({ reason: 'cancelled' });
      expect(g.cancelCausalWork([leak.id]).reports).toEqual([]);
      expect(g.pump(1_000_000n).reports).toEqual([]);
      g.pump(2_000_000n);
      expect(String(await slow.result)).toBe('"done"');
    },
  );
  test(
    backend + ' settles unexpanded decisions and records survivors once',
    async () => {
      const { g, bell, trace } = await setup();
      const keep = bell.deliver({ name: 'slow' });
      const b = g.decideBroadcast({ name: 'leak' });
      const d = bell.decide({ name: 'leak' });
      const { reports } = g.cancelCausalWork([d.id, b.id]);
      expect(reports.slice(0, 4)).toMatchObject([
        { kind: 'broadcast cancelled', broadcast: b.id },
        { kind: 'decided', verdict: 'undecided', undecided: [] },
        { kind: 'run end', delivery: d.id, outcome: 'cancelled' },
        { kind: 'decided', verdict: 'undecided' },
      ]);
      expect((await b.decided).verdict).toBe('undecided');
      expect((await d.decided).undecided).toMatchObject([
        { script: 'bell', outcome: 'cancelled' },
      ]);
      expect(g.cancelCausalWork([]).reports).toEqual([]);
      expect(g.pump(0n).nextDeadline).toBe(2_000_000n);
      expect(trace.filter(l => l.includes('> deliver ' + keep))).toHaveLength(
        1,
      );
      expect(trace.join('\n')).toContain(
        '> cancel-causal-work ids=["d2", "b1"]',
      );
    },
  );
  test(
    backend +
      ' selects one recipient independently, then the remaining broadcast',
    async () => {
      const { g } = await setup();
      g.load({ name: 'other', source });
      const b = g.broadcast({ name: 'leak' });
      g.pump(0n);
      expect(g.cancelCausalWork(['d1']).nextDeadline).toBe(1_000_000n);
      const result = g.cancelCausalWork([b]);
      expect(result.nextDeadline).toBeUndefined();
      expect(result.reports.filter(r => r.kind === 'run end')).toMatchObject([
        { delivery: 'd2', broadcast: b, outcome: 'cancelled' },
      ]);
    },
  );
}

const restoreOptions = {
  name: 'copy',
  libraries: [],
  grants: () => undefined,
  resolve: () => undefined,
  onMismatch: 'reject' as const,
};
const chain =
  `on ring
 send child to me
end ring
on child
 send leak to me
end child
` + source;

// Versions 7 and 8 differ only in the last two sections and header.
// Re-sign a v7 frame to exercise migration without using a new reader to
// manufacture the missing associations.
const legacy = (bytes: Uint8Array) => {
  const save = readSave(bytes);
  const sections = save.sections.filter(s => s.tag < 16);
  const v7 = writeSave(save, sections);
  v7[4] = 7;
  const header = new SaveReader(v7);
  header.raw(4);
  header.uint();
  header.text();
  header.uint();
  header.digest();
  header.uint();
  header.digest();
  const offset = header.pos;
  const h = createHash('sha256').update(v7.subarray(0, offset));
  for (const s of sections) {
    h.update(Uint8Array.of(s.tag, Number(s.optional))).update(s.digest);
  }
  v7.set(h.digest(), offset);
  return v7;
};

for (const backend of ['native', 'wasm']) {
  if (backend === 'wasm' && !wasm) {
    continue;
  }
  const make = async () =>
    backend === 'native' ? createCore() : wasmCore({ wasm: wasm! });

  test(
    backend +
      ' keeps sealed ballots and cancels a held recipient without releasing it',
    async () => {
      const c = await make();
      const g = c.newGroup({ name: 'g' });
      const kind = c.defineObjectKind({ name: 'item', props: {} });
      const owner = g.object(kind, 'one', null);
      g.load({
        name: 'first',
        source: 'on move, deciding\n veto "no"\nend move',
      });
      g.load({
        name: 'held',
        source: 'on move, deciding\n veto "late"\nend move',
        owner,
      });
      g.holdTarget(owner);
      const decision = g.decideBroadcast({ name: 'move' });
      const empty = g.decideBroadcast({ name: 'absent' });
      g.pump(0n);
      expect((await empty.decided).verdict).toBe('allowed');
      const { reports } = g.cancelCausalWork(['d2', decision.id]);
      expect(reports.filter(x => x.kind === 'decided')).toHaveLength(1);
      expect(await decision.decided).toMatchObject({
        verdict: 'vetoed',
        vetoes: [{ script: 'first' }],
        undecided: [{ script: 'held', outcome: 'cancelled' }],
      });
      expect(g.inspect().heldTargets).toEqual([['item', 'one']]);
      expect(g.cancelCausalWork([decision.id]).reports).toEqual([]);
    },
  );

  test(
    backend +
      ' ends queued calls before a Stop and releases the mailbox reservation',
    async () => {
      const g = (await make()).newGroup({ name: 'g' });
      const s = g.load({
        name: 'bell',
        limits: { mailboxDepth: 1 },
        source: 'on exported\n return given n: n\nend exported',
      });
      const getter = s.request({ name: 'exported' });
      g.pump(0n);
      s.stop('later');
      const call = g.call(await getter.result, []);
      const rejected = call.result.catch(error => error);
      expect(() => s.deliver({ name: 'exported' })).toThrow();
      const { reports } = g.cancelCausalWork([call.id]);
      expect(reports[0]).toMatchObject({
        kind: 'run end',
        delivery: call.id,
        outcome: 'cancelled',
        fuel: 0,
      });
      expect(await rejected).toMatchObject({ reason: 'cancelled' });
      expect(s.deliver({ name: 'exported' })).toBe('d3');
      expect(g.pump(0n).reports.some(r => r.kind === 'stop')).toBe(true);
    },
  );

  test(
    backend +
      ' preserves detached grandchildren and a recorded prefix across saves',
    async () => {
      const c = await make();
      const g = c.newGroup({ name: 'g' });
      const s = g.load({ name: 'bell', source: chain });
      const b = g.broadcast({ name: 'ring' });
      expect(g.pump(0n).nextDeadline).toBe(1_000_000n);
      const d = s.deliver({ name: 'slow' });
      const discard = g.broadcast({ name: 'leak' });
      g.cancelCausalWork([discard]);
      const bytes = g.save();
      const { records } = recordsOf(bytes);
      expect(records.broadcastAncestry.associations).toEqual([
        { root: 1, broadcast: 1 },
      ]);
      expect(records.recordedInputs).toBe(1);
      const trace: string[] = [];
      const { group } = c.restore(bytes, {
        ...restoreOptions,
        trace: l => trace.push(l),
      });
      expect(group.stateFingerprint()).toEqual(g.stateFingerprint());
      expect(
        group.cancelCausalWork([b]).reports.filter(x => x.kind === 'run end'),
      ).toMatchObject([{ outcome: 'cancelled' }]);
      expect(group.pump(0n).nextDeadline).toBe(2_000_000n);
      expect(trace.filter(l => l.startsWith('> deliver ' + d))).toEqual([]);
      const without = editSave(bytes, r => (r.recordedInputs = 0));
      expect(readSave(without).stateFingerprint).toEqual(
        readSave(bytes).stateFingerprint,
      );
      for (const invalid of [
        editSave(bytes, r => (r.recordedInputs = 2)),
        editSave(bytes, r => (r.broadcastAncestry.associations[0]!.root = 99)),
        editSave(bytes, r => (r.broadcastAncestry.uncertain = [1])),
      ]) {
        expect(() => c.restore(invalid, restoreOptions)).toThrow(
          'invalid save',
        );
      }
    },
  );

  test(
    backend +
      ' retains legacy uncertainty until the last unknown root finishes',
    async () => {
      const c = await make();
      const g = c.newGroup({ name: 'g' });
      g.load({ name: 'bell', source: chain });
      const b = g.broadcast({ name: 'ring' });
      g.pump(0n);
      const { group: migrated } = c.restore(legacy(g.save()), restoreOptions);
      const { group } = c.restore(migrated.save(), {
        ...restoreOptions,
        name: 'again',
      });
      const slow = group.script('bell')!.deliver({ name: 'slow' });
      expect(() => group.cancelCausalWork([slow, b])).toThrow(
        'unknown broadcast ancestry',
      );
      expect(() => group.cancelCausalWork([b, 'bad'])).toThrow('invalid value');
      expect(
        group
          .cancelCausalWork(['d1'])
          .reports.filter(x => x.kind === 'run end'),
      ).toHaveLength(1);
      expect(group.cancelCausalWork([b]).reports).toEqual([]);
      expect(group.pump(0n).nextDeadline).toBe(2_000_000n);
    },
  );

  test(
    backend +
      ' removes the held child of a waited send without releasing the Target',
    async () => {
      const c = await make();
      const kind = c.defineObjectKind({ name: 'item', props: {} });
      const g = c.newGroup({ name: 'g' });
      const target = g.object(kind, 'back', null);
      const front = g.load({
        name: 'front',
        objects: { other: target },
        source: 'on go\n send leak to other and wait\n return it\nend go',
      });
      g.load({ name: 'bell', source, owner: target });
      g.holdTarget(target);
      const id = front.deliver({ name: 'go' });
      g.deliver(target, { name: 'slow' });
      g.pump(0n);
      expect(g.inspect().scripts[1]!.mailbox).toHaveLength(2);
      const { reports } = g.cancelCausalWork([id]);
      expect(reports.filter(r => r.kind === 'run end')).toMatchObject([
        { script: 'front', outcome: 'cancelled' },
      ]);
      expect(reports.at(-1)).toMatchObject({
        kind: 'causal work',
        rootDelivery: id,
        liveRuns: 0,
        queuedMessages: 0,
        discardedMessages: 0,
      });
      expect(g.inspect().heldTargets).toEqual([['item', 'back']]);
      expect(g.inspect().scripts[1]!.mailbox).toHaveLength(1);
      g.releaseTarget(target);
      expect(g.pump(0n).nextDeadline).toBe(2_000_000n);
    },
  );

  test(
    backend + ' promotes a parked survivor without executing it',
    async () => {
      let ready = 0;
      const g = (await make()).newGroup({ name: 'g', onReady: () => ready++ });
      const s = g.load({
        name: 'bell',
        source: 'on ring, queued\n wait 1 s\nend ring',
      });
      const id = s.deliver({ name: 'ring' });
      s.deliver({ name: 'ring' });
      g.pump(0n);
      ready = 0;
      expect(g.cancelCausalWork([id]).nextDeadline).toBeUndefined();
      await Promise.resolve();
      expect(ready).toBe(1);
      expect(g.pump(10n).nextDeadline).toBe(1_000_010n);
    },
  );

  test(
    backend + ' drains a queued charge as inactive after cancellation',
    async () => {
      const c = await make();
      const calls: Call<void>[] = [];
      const api = c.defineCapability('remote', {
        read: {
          mode: 'suspending',
          cost: { fuel: 0 },
          metering: 'read-only',
          start: call => {
            calls.push(call);
          },
        },
      });
      const g = c.newGroup({ name: 'g' });
      const id = g
        .load({
          name: 's',
          source: 'on go\n ask remote to read and wait\nend go',
          grants: { remote: api.grant('all', undefined) },
        })
        .deliver({ name: 'go' });
      g.pump(0n);
      const q = calls[0]!.requestCharge(5);
      g.cancelCausalWork([id]);
      expect(calls[0]!.signal.aborted).toBe(true);
      expect(() => g.save()).toThrow('effects pending');
      expect(g.pump(0n).reports).toMatchObject([
        { kind: 'charge result', status: 'inactive' },
      ]);
      expect((await q.result).status).toBe('inactive');
      expect(() => g.save()).not.toThrow();
    },
  );

  test(
    backend +
      ' driver ignores superseded deadlines, including cancellation in onPump',
    async () => {
      const timers: { at: bigint; fire: () => void }[] = [];
      let pumps = 0;
      const { group, drive } = newDrivenGroup<Group>(await make(), {
        name: 'g',
        clock: () => 0n,
        setDeadline: (at, fire) => {
          timers.push({ at, fire });
          return noop;
        },
        onPump: () => {
          pumps++;
          if (pumps === 1) {
            group.cancelCausalWork(['d2']);
          }
        },
      });
      try {
        const s = group.load({ name: 'bell', source });
        s.deliver({ name: 'slow' });
        s.deliver({ name: 'leak' });
        await drive.idle();
        expect(timers.map(x => x.at)).toEqual([2_000_000n]);
        group.cancelCausalWork(['d1']);
        timers[0]!.fire();
        await drive.idle();
        expect(pumps).toBe(1);
      } finally {
        drive.stop();
      }
    },
  );
}

for (const backend of ['native', 'wasm']) {
  if (backend === 'wasm' && !wasm) {
    continue;
  }
  for (const failure of ['none', 'abandon', 'rollback']) {
    test(
      backend + ' fixed selection across preempted cleanup, failure ' + failure,
      async () => {
        const c =
          backend === 'native' ? createCore() : await wasmCore({ wasm: wasm! });
        const g = c.newGroup({ name: 'g' });
        const events: string[] = [];
        const survivor = g.load({ name: 'bell', source });
        const api = c.defineCapability(
          'db',
          {
            open: {
              mode: 'immediate',
              segmentBound: true,
              cost: { fuel: 1 },
              result: shape.nothing,
              scope: { opens: 'file', abandon: 'close' },
              do: () => nothing,
            },
            close: {
              mode: 'immediate',
              segmentBound: true,
              cost: { fuel: 1 },
              result: shape.nothing,
              scope: { closes: 'file' },
              do: () => {
                events.push('abandon');
                try {
                  g.cancelCausalWork([]);
                } catch (error) {
                  events.push((error as Error).message);
                }
                events.push(survivor.deliver({ name: 'slow' }));
                if (failure === 'abandon') {
                  throw new ScriptError('broken', 'broken');
                }
                return nothing;
              },
            },
          },
          {
            begin: () => ({ status: 'ok' }),
            commit: () => ({ status: 'ok' }),
            rollback: () => {
              events.push('rollback');
              return { status: failure === 'rollback' ? 'failed' : 'ok' };
            },
          },
        );
        const d = g
          .load({
            name: 's',
            grants: { db: api.grant('all', undefined) },
            source: `script variable n = 0
on go
 ask db to open
 repeat forever
  add 1 to n
 end repeat
end go`,
          })
          .deliver({ name: 'go' });
        expect(g.pump(0n, { fuelSlice: 100 }).state).toBe('sliced');
        const result = g.cancelCausalWork([d, 'd2']);
        expect(events).toEqual(['abandon', 'reentrant call', 'd2', 'rollback']);
        expect(
          result.reports.filter(r => r.kind === 'effect failure'),
        ).toHaveLength(failure === 'none' ? 0 : 1);
        if (failure === 'rollback') {
          expect(result.reports.filter(r => r.kind === 'stop')).toHaveLength(2);
        } else {
          expect(
            result.reports.filter(r => r.kind === 'run end'),
          ).toMatchObject([{ delivery: d, outcome: 'cancelled' }]);
          expect(g.inspect().scripts[1]!.vars[0]![1].toString()).toBe('0');
          if (failure === 'abandon') {
            expect(g.inspect().scripts[1]!.disabledGrants).toEqual(['db']);
          }
          expect(g.pump(0n).nextDeadline).toBe(2_000_000n);
        }
      },
    );
  }
}
