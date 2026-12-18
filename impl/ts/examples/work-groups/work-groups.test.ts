import { beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { type Call, type Core, createCore, nothing } from '../../src/index';
import { createCore as wasmCore } from '../../src/wasm/index';
import { artifact } from '../../tests/reactor-artifact';
import { door } from './door';
import { bypass, Driver, type Handle } from './helper';
import { CoreDriver } from './core-tracked';
import { measurements } from './measurements';

let D: typeof Driver | typeof CoreDriver = Driver;
const cores: [string, Core][] = [['TypeScript', createCore()]];
if (existsSync(artifact)) {
  cores.push(['Zig/WASM', await wasmCore({ wasm: readFileSync(artifact) })]);
}

const second = 1_000_000n;
const restoreOptions = {
  name: 'restored',
  libraries: [],
  grants: () => undefined,
  resolve: () => undefined,
};

const setup = (core: Core, source: string) => {
  const host = D.create(core.newGroup({ name: 'castle' }));
  const script = host.load({ name: 'guard', source });
  return { host, script };
};

const waiting = (core: Core, onStart?: () => void) => {
  const calls: Call<void>[] = [];
  const remote = core.defineCapability('remote', {
    read: {
      mode: 'suspending',
      cost: { fuel: 0 },
      metering: 'read-only',
      start: call => {
        calls.push(call);
        onStart?.();
      },
    },
  });
  const host = D.create(core.newGroup({ name: 'deadline' }));
  const script = host.load({
    name: 'door',
    source: 'on go\n ask remote to read and wait\n return 1\nend go',
    grants: { remote: remote.grant('all', undefined) },
  });
  return { host, calls, script };
};

const outcomes = (host: Driver | CoreDriver, work: Handle) =>
  host.outcomes(work).map(o => o.outcome);

// PROTOTYPE (#2609): every scenario against both designs. The Core design
// needs the prototype TS Core.
const runs: [string, Core, typeof Driver | typeof CoreDriver][] = [
  ...cores.map(
    ([n, c]) =>
      [`${n} host-tracked`, c, Driver] as [string, Core, typeof Driver],
  ),
  ['TypeScript core-tracked', createCore(), CoreDriver],
];
for (const [name, core, design] of runs) {
  describe(name, () => {
    beforeAll(() => {
      D = design;
    });
    test('reply, descendant and patrol have separate lifetimes', async () => {
      await door(core);
    });

    test('drain Reports tell the two Broadcast histories apart', () => {
      measurements(core);
    });

    test('empty groups, closed admission and an empty drain', () => {
      const { host, script } = setup(core, 'on go\nend go');
      const empty = host.open('empty');
      expect(host.status(empty).state).toBe('open');
      host.close(empty);
      expect(host.status(empty)).toMatchObject({
        state: 'complete',
        fuel: 0,
        exact: true,
      });
      expect(() => host.deliver(empty, script, { name: 'go' })).toThrow(
        'admission closed',
      );
      const nobody = host.open('nobody');
      host.broadcast(nobody, { name: 'nothing wants this' });
      host.close(nobody);
      expect(host.status(nobody)).toMatchObject({
        state: 'pending',
        outstanding: ['b1'],
      });
      const { reports } = host.pump(0n);
      expect(reports).toEqual([
        { kind: 'broadcast drained', broadcast: 'b1', recipients: [] },
      ]);
      expect(host.status(nobody)).toMatchObject({
        state: 'complete',
        fuel: 0,
        exact: true,
      });
    });

    test('cancelling before drain reports no recipients', () => {
      const { host } = setup(core, 'on go\n return 1\nend go');
      const work = host.open('early');
      host.broadcast(work, { name: 'go' });
      expect(host.cancel(work).reports).toEqual([
        { kind: 'broadcast cancelled', broadcast: 'b1' },
      ]);
      expect(host.status(work)).toMatchObject({
        state: 'cancelled',
        cancelled: 'host',
        fuel: 0,
        exact: true,
      });
      expect(host.pump(0n).reports).toEqual([]);
    });

    test('a Broadcast admitted before close drains into its group', () => {
      const { host, script } = setup(
        core,
        'on go\n send child to me\nend go\non child\n return 1\nend child',
      );
      const work = host.open('late drain');
      host.broadcast(work, { name: 'go' });
      host.close(work);
      expect(() => host.broadcast(work, { name: 'go' })).toThrow(
        'admission closed',
      );
      const unrelated = host.deliver(null, script, { name: 'go' });
      const { fuelUsed, reports } = host.pump(0n);
      expect(host.status(work)).toMatchObject({
        state: 'complete',
        exact: true,
      });
      // Each recipient and its child belong to the group; the ungrouped root
      // is outside it.
      const ungrouped = reports
        .filter(r => r.kind === 'run accounting')
        .filter(r => r.rootDelivery === unrelated)
        .reduce((n, r) => n + (r.kind === 'run accounting' ? r.fuel : 0), 0);
      expect(host.status(work).fuel + ungrouped).toBe(fuelUsed);
    });

    test('a zero budget cancels admitted work before it spends', () => {
      const { host, script } = setup(core, 'on go\n wait 1 s\nend go');
      const empty = host.open('empty', { budget: 0 });
      const work = host.open('broadcast', { budget: 0 });
      host.broadcast(work, { name: 'go' });
      host.pump(0n);
      expect(host.status(work)).toMatchObject({
        state: 'cancelled',
        cancelled: 'budget',
        fuel: 0,
      });
      expect(host.status(empty).state).toBe('open');
      host.deliver(empty, script, { name: 'go' });
      host.pump(0n);
      expect(host.status(empty)).toMatchObject({ fuel: 0, outstanding: [] });
      expect(host[bypass].liveRuns()).toHaveLength(0);
    });

    test('restore between parent and child, then finish or cancel one group', () => {
      const { host, script } = setup(
        core,
        `on patrol
  wait 2 s
  return "safe"
end patrol
on go
  send child to me
end go
on child
  return "done"
end child`,
      );
      const patrol = host.open('patrol');
      host.deliver(patrol, script, { name: 'patrol' });
      host.close(patrol);
      host.pump(0n);
      const work = host.open('opening');
      const root = host.deliver(work, script, { name: 'go' });
      host.close(work);
      for (let i = 0; i < 50 && !host.outcomes(work).length; i++) {
        host.pump(0n, { fuelCap: 1 });
      }
      const before = host.status(work);
      expect(before).toMatchObject({
        state: 'pending',
        outstanding: [root],
        liveRuns: 0,
        queuedMessages: 1,
      });
      const saved = host.checkpoint();
      host.pump(0n);
      const uninterrupted = host.status(work);
      expect(uninterrupted.state).toBe('complete');

      const resumed = D.restore(core, saved, restoreOptions);
      const again = resumed.find('opening')!;
      expect(resumed.status(again)).toEqual(before);
      resumed.pump(0n);
      expect(resumed.status(again)).toEqual(uninterrupted);

      const other = D.restore(core, saved, restoreOptions);
      // Same label, same Delivery ids, different timeline.
      expect(() => other.cancel(again)).toThrow('stale Work Group handle');
      expect(() => other.cancel(work)).toThrow('stale Work Group handle');
      const target = other.find('opening')!;
      expect(other.cancel(target).nextDeadline).toBe(2n * second);
      expect(other.status(target)).toMatchObject({
        state: 'cancelled',
        fuel: before.fuel,
        exact: true,
      });
      const { reports } = other.pump(2n * second);
      expect(
        reports.filter(r => r.kind === 'run end').map(r => String(r.result)),
      ).toEqual(['"safe"']);
      expect(other.status(other.find('patrol')!).state).toBe('complete');
    });

    test('a handle opened after a checkpoint cannot reach work that reuses its spelling', () => {
      const { host, script } = setup(core, 'on go\n wait 1 s\nend go');
      const saved = host.checkpoint();
      // The abandoned timeline opens `job` and admits d1 after the checkpoint.
      const abandoned = host.open('job');
      expect(host.deliver(abandoned, script, { name: 'go' })).toBe('d1');
      const restored = D.restore(core, saved, restoreOptions);
      expect(restored.find('job')).toBeUndefined();
      const job = restored.open('job');
      expect(restored.deliver(job, script, { name: 'go' })).toBe('d1');
      restored.close(job);
      expect(() => restored.cancel(abandoned)).toThrow(
        'stale Work Group handle',
      );
      expect(() => restored.deliver(abandoned, script, { name: 'go' })).toThrow(
        'stale Work Group handle',
      );
      restored.pump(0n);
      expect(restored.status(job)).toMatchObject({
        state: 'pending',
        liveRuns: 1,
      });
      restored.pump(second);
      expect(restored.status(job)).toMatchObject({
        state: 'complete',
        exact: true,
      });
    });

    test('a Broadcast restored before drain attributes its recipients after', () => {
      const { host } = setup(core, 'on go\n wait 1 s\nend go');
      const work = host.open('bell');
      host.broadcast(work, { name: 'go' });
      host.close(work);
      const restored = D.restore(core, host.checkpoint(), restoreOptions);
      const again = restored.find('bell')!;
      expect(restored.status(again).outstanding).toEqual(['b1']);
      restored.pump(0n);
      expect(restored.status(again)).toMatchObject({
        state: 'pending',
        outstanding: ['d1'],
        liveRuns: 1,
      });
      restored.pump(second);
      expect(restored.status(again)).toMatchObject({
        state: 'complete',
        exact: true,
      });
    });

    test('a record saved apart from its bytes is refused', () => {
      const { host, script } = setup(core, 'on go\n wait 1 s\nend go');
      const work = host.open('opening');
      host.deliver(work, script, { name: 'go' });
      const first = host.checkpoint();
      host.pump(0n);
      const second_ = host.checkpoint();
      expect(() =>
        D.restore(
          core,
          { bytes: second_.bytes, record: first.record },
          restoreOptions,
        ),
      ).toThrow('checkpoint mismatch');
      // Bytes saved directly after the record's Pump do not pair with it.
      host.pump(second);
      expect(() =>
        D.restore(
          core,
          { bytes: host[bypass].save(), record: second_.record },
          restoreOptions,
        ),
      ).toThrow('checkpoint mismatch');
    });

    test('Reload interrupts a group while another root survives', () => {
      const { host, script } = setup(core, 'on go\n wait 1 s\nend go');
      const other = host.load({
        name: 'other',
        source: 'on go\n wait 2 s\nend go',
      });
      const work = host.open('reload');
      for (const target of [script, other]) {
        host.deliver(work, target, { name: 'go' });
      }
      host.close(work);
      host.pump(0n);
      const before = host.status(work).fuel;
      host.reload(script, 'on go\nend go', 'carry variables');
      expect(host.status(work)).toMatchObject({
        state: 'pending',
        fuel: before,
      });
      host.pump(2n * second);
      expect(host.status(work)).toMatchObject({
        state: 'interrupted',
        exact: true,
      });
    });

    test('library replacement interrupts the Runs it discards', () => {
      const helper = (version: string) =>
        core.compileLibrary({
          name: 'helper',
          version,
          source: `function label\n  return ${version}\nend label`,
        });
      const host = D.create(core.newGroup({ name: 'lib' }));
      host.addLibrary(helper('1'));
      const script = host.load({
        name: 's',
        source:
          'use label from helper\non go\n  put label() into n\n  wait 1 s\nend go',
      });
      const work = host.open('library');
      host.deliver(work, script, { name: 'go' });
      host.close(work);
      host.pump(0n);
      host.replaceLibrary(helper('2'), 'reset variables');
      expect(host.status(work)).toMatchObject({
        state: 'interrupted',
        exact: true,
      });
    });

    test('cancel detached work after its reply and keep an unrelated wait', async () => {
      const { host, script } = setup(
        core,
        `on go
  send child to trap
  return "opened"
end go`,
      );
      const trap = host.load({
        name: 'trap',
        source: 'on child\n wait 1 s\n return "done"\nend child',
      });
      const work = host.open('opening');
      const reply = host.request(work, script, { name: 'go' });
      host.deliver(work, trap, { name: 'child' });
      const other = host.open('other');
      const survivor = host.request(other, trap, { name: 'child' });
      host.close(other);
      host.pump(0n);
      expect(String(await reply.result)).toBe('"opened"');
      const before = host.status(work).fuel;
      host.cancel(work);
      expect(outcomes(host, work)).toEqual([
        'completed',
        'cancelled',
        'cancelled',
      ]);
      expect(host.status(work)).toMatchObject({
        state: 'cancelled',
        fuel: before,
      });
      expect(host.status(other).state).toBe('pending');
      host.pump(second);
      expect(String(await survivor.result)).toBe('"done"');
      expect(host.status(other).state).toBe('complete');
    });

    for (const propagate of [false, true]) {
      for (const cancelSiblingsOnFailure of [false, true]) {
        const caller = propagate ? 'propagates' : 'catches';
        const policy = cancelSiblingsOnFailure ? 'cancel siblings' : 'collect';
        test(`a caller that ${caller} a descendant error, ${policy}`, () => {
          const { host, script } = setup(
            core,
            `script variable seen = false
on go
  put true into seen
  try
    send bad to trap and wait
  catch e
    ${propagate ? 'throw e' : 'wait 1 s\n    return "recovered"'}
  end try
end go
on sibling
  wait 1 s
  return 42
end sibling
on check
  return seen
end check`,
          );
          host.load({
            name: 'trap',
            source: 'on bad\n throw "failed"\nend bad',
          });
          const work = host.open('door', { cancelSiblingsOnFailure });
          const go = host.deliver(work, script, { name: 'go' });
          const sibling = host.deliver(work, script, { name: 'sibling' });
          host.close(work);
          const unrelated = host.request(null, script, { name: 'sibling' });
          host.pump(0n);
          host.pump(second);
          const ends = Object.fromEntries(
            host
              .outcomes(work)
              .filter(o => o.admitted)
              .map(o => [o.root, o.outcome]),
          );
          const cancelled = propagate && cancelSiblingsOnFailure;
          expect(ends).toEqual({
            [go]: propagate ? 'errored' : 'completed',
            [sibling]: cancelled ? 'cancelled' : 'completed',
          });
          // The Trap's error is recorded under every policy.
          expect(
            host
              .outcomes(work)
              .some(o => !o.admitted && o.outcome === 'errored'),
          ).toBe(true);
          expect(host.status(work)).toMatchObject({
            state: cancelled ? 'cancelled' : propagate ? 'failed' : 'complete',
            exact: true,
            ...(cancelled && { cancelled: 'sibling failure' }),
          });
          // Committed state and unrelated work survive.
          const check = host.request(null, script, { name: 'check' });
          host.pump(second);
          return Promise.all([check.result, unrelated.result]).then(
            ([seen, answer]) => {
              expect(String(seen)).toBe('true');
              expect(String(answer)).toBe('42');
            },
          );
        });
      }
    }

    test('a sibling sharing the Script is not cancelled by an unrelated failure', () => {
      const { host, script } = setup(
        core,
        'on bad\n throw "no"\nend bad\non slow\n wait 1 s\n return 1\nend slow',
      );
      const failing = host.open('failing', { cancelSiblingsOnFailure: true });
      host.deliver(failing, script, { name: 'bad' });
      host.deliver(failing, script, { name: 'slow' });
      host.close(failing);
      const steady = host.open('steady', { cancelSiblingsOnFailure: true });
      host.deliver(steady, script, { name: 'slow' });
      host.close(steady);
      host.pump(0n);
      expect(host.status(failing).state).toBe('cancelled');
      expect(host.status(steady).state).toBe('pending');
      host.pump(second);
      expect(host.status(steady).state).toBe('complete');
    });

    test('an indefinite wait stays live until cancelled', () => {
      const { host, script } = setup(
        core,
        'on go\n wait for\n when ring then return 1\n end wait\nend go',
      );
      const work = host.open('ring');
      host.deliver(work, script, { name: 'go' });
      host.close(work);
      expect(host.pump(0n).nextDeadline).toBeUndefined();
      expect(host.status(work).state).toBe('pending');
      host.cancel(work);
      expect(host.status(work).state).toBe('cancelled');
    });

    test('a refused reentrant cancellation leaves admission open', () => {
      let refusal: unknown;
      const { host, script } = waiting(core, () => {
        try {
          host.cancel(work);
        } catch (error) {
          refusal = error;
        }
      });
      const work = host.open('reentrant');
      host.deliver(work, script, { name: 'go' });
      host.pump(0n);
      expect(String(refusal)).toContain('reentrant');
      expect(host.status(work).state).toBe('open');
      host.deliver(work, script, { name: 'go' });
      host.cancel(work);
      expect(host.status(work).state).toBe('cancelled');
    });

    test('draining two pending charges overspends before the helper can cancel', () => {
      const { host, calls, script } = waiting(core);
      const work = host.open('charges', { budget: 100 });
      const unrelated = host.deliver(null, script, { name: 'go' });
      host.deliver(work, script, { name: 'go' });
      host.deliver(work, script, { name: 'go' });
      host.close(work);
      host.pump(0n);
      const before = host.status(work).fuel;
      expect(calls.length).toBe(3);
      for (const call of calls.slice(1)) {
        call.requestCharge(80);
      }
      expect(host.pump(0n, { fuelCap: 1 }).fuelUsed).toBe(160);
      expect(host.status(work)).toMatchObject({
        state: 'cancelled',
        cancelled: 'budget',
        fuel: before + 160,
        over: before + 60,
      });
      expect(outcomes(host, work)).toEqual(['cancelled', 'cancelled']);
      // The unrelated root is still waiting on its own call.
      calls[0]!.answer(nothing);
      const { reports } = host.pump(0n);
      expect(
        reports.some(r => r.kind === 'run end' && r.delivery === unrelated),
      ).toBe(true);
    });

    test('a deadline beats an answer already queued at equality', () => {
      const { host, calls, script } = waiting(core);
      const work = host.open('deadline', { deadline: 100n });
      host.deliver(work, script, { name: 'go' });
      host.pump(99n);
      calls[0]!.answer(nothing);
      host.pump(100n);
      expect(outcomes(host, work)).toEqual(['cancelled']);
      expect(host.status(work)).toMatchObject({
        state: 'cancelled',
        cancelled: 'deadline',
      });
    });

    test('a finished group can be released and its label reused', () => {
      const { host, script } = setup(core, 'on go\n wait 1 s\nend go');
      const work = host.open('job');
      host.deliver(work, script, { name: 'go' });
      host.close(work);
      host.pump(0n);
      expect(() => host.release(work)).toThrow('pending');
      host.pump(second);
      host.release(work);
      expect(host.find('job')).toBeUndefined();
      // The Host record holds groups only in the host-tracked design.
      const record = JSON.parse(host.checkpoint().record);
      expect(record.works ?? []).toEqual([]);
      expect(host.status(host.open('job')).state).toBe('open');
    });

    (design === Driver ? describe : describe.skip)(
      'a caller that bypasses the helper',
      () => {
        test('an admission outside the helper is a gap the groups do not own', () => {
          const { host, script } = setup(core, 'on go\n return 1\nend go');
          const work = host.open('owned');
          host.deliver(work, script, { name: 'go' });
          host.close(work);
          host[bypass].script(script)!.deliver({ name: 'go' });
          host.pump(0n);
          expect(host.status(work)).toMatchObject({
            state: 'complete',
            exact: true,
          });
          expect(host.gaps).toEqual(['unknown root d2']);
        });

        test('a lost batch including the drain leaves a partial total', () => {
          const { host } = setup(
            core,
            'on go\n send child to me\n wait 1 s\nend go\non child\n return 1\nend child',
          );
          // A second recipient that finishes inside the lost batch.
          host.load({ name: 'other', source: 'on go\n return 1\nend go' });
          const work = host.open('bell');
          host.broadcast(work, { name: 'go' });
          host.close(work);
          const lost = host[bypass].pump(0n);
          expect(lost.reports[0]).toEqual({
            kind: 'broadcast drained',
            broadcast: 'b1',
            recipients: ['d1', 'd2'],
          });
          expect(host.status(work)).toMatchObject({
            state: 'pending',
            outstanding: ['b1'],
            fuel: 0,
          });
          // The live recipient reveals itself later, but the finished one and
          // the ended child never do.
          host.pump(second);
          const after = host.status(work);
          expect(after).toMatchObject({
            exact: false,
            gaps: ['unknown root d1'],
          });
          host.cancel(work);
          expect(host.status(work)).toMatchObject({
            state: 'cancelled',
            exact: false,
          });
          expect(host.status(work).fuel).toBeLessThan(lost.fuelUsed);
        });

        test('a lost batch in which every recipient finished is invisible until a sweep', () => {
          const { host } = setup(core, 'on go\n return 1\nend go');
          const work = host.open('quick');
          host.broadcast(work, { name: 'go' });
          host.close(work);
          host[bypass].pump(0n);
          host.pump(second);
          expect(host.status(work)).toMatchObject({
            state: 'pending',
            outstanding: ['b1'],
            exact: true,
          });
          expect(host.cancel(work).reports).toEqual([]);
          expect(host.status(work)).toMatchObject({
            state: 'cancelled',
            exact: false,
            gaps: ['swept undrained b1'],
            fuel: 0,
          });
        });

        test('a lost batch that started Runs is detected by the next Run', () => {
          const { host, script } = setup(
            core,
            'on go\n send child to me\nend go\non child\n return 1\nend child',
          );
          const work = host.open('first');
          host.deliver(work, script, { name: 'go' });
          host.close(work);
          host[bypass].pump(0n);
          const next = host.open('second');
          host.deliver(next, script, { name: 'go' });
          host.close(next);
          host.pump(0n);
          expect(host.status(next)).toMatchObject({
            state: 'complete',
            exact: false,
          });
          expect(host.status(work)).toMatchObject({
            state: 'pending',
            exact: false,
            gaps: ['missed Runs before guard/r3'],
          });
        });
      },
    );
  });
}
