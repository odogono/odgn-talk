import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { createCore, nothing, type Call, type Core } from '../../src/index';
import { createCore as wasmCore } from '../../src/wasm/index';
import { artifact } from '../../tests/reactor-artifact';
import { door } from './door';
import { Host, status } from './host';
import { measurements } from './measurements';

const cores: [string, Core][] = [['TypeScript', createCore()]];
if (existsSync(artifact)) {
  cores.push(['Zig/WASM', await wasmCore({ wasm: readFileSync(artifact) })]);
}

const setup = (core: Core, source: string) => {
  const host = new Host(core.newGroup({ name: 'castle' }));
  const script = host.group.load({ name: 'guard', source });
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
  const host = new Host(core.newGroup({ name: 'deadline' }));
  const script = host.group.load({
    name: 'door',
    source: 'on go\n ask remote to read and wait\n return 1\nend go',
    grants: { remote: remote.grant('all', undefined) },
  });
  return { host, calls, script };
};

for (const [name, core] of cores) {
  describe(name, () => {
    test('reply, descendant and patrol have separate lifetimes', async () => {
      await door(core);
    });

    test('Broadcast ambiguity and single-Pump overspend', () => {
      measurements(core);
    });

    test('empty, closed and cancelled before drain', () => {
      const { host, script } = setup(core, 'on go\nend go');
      const empty = host.open();
      expect(status(empty).state).toBe('pending');
      empty.close();
      expect(status(empty)).toMatchObject({ state: 'complete', fuel: 0 });
      expect(() => host.deliver(empty, script.name, { name: 'go' })).toThrow(
        'admission closed',
      );
      const work = host.open();
      host.broadcast(work, { name: 'go' });
      host.cancel(work);
      expect(status(work)).toMatchObject({ state: 'complete', fuel: 0 });
      expect(host.pump(0n).reports).toEqual([]);
    });

    test('a zero budget only cancels admitted work with exact accounting', () => {
      const { host, script } = setup(core, 'on go\n wait 1 s\nend go');
      const empty = host.open({ budget: 0 });
      const broadcast = host.open({ budget: 0 });
      host.broadcast(broadcast, { name: 'go' });
      expect(status(broadcast).state).toBe('uncertain');
      host.pump(0n);
      expect(empty.closed).toBe(false);
      expect(status(broadcast).state).toBe('uncertain');
      expect(host.group.liveRuns()).toHaveLength(1);
      host.deliver(empty, script.name, { name: 'go' });
      host.pump(0n);
      expect(status(empty)).toMatchObject({ state: 'complete', fuel: 0 });
      expect(host.group.liveRuns()).toHaveLength(1);
    });

    test('a sweep identifies a Broadcast recipient after its child ended before Restore', () => {
      const { host } = setup(
        core,
        `on go
  send child to me
  wait 2 s
end go
on child
  return 5
end child`,
      );
      const work = host.open();
      host.broadcast(work, { name: 'go' });
      work.close();
      const { fuelUsed } = host.pump(0n);
      expect(fuelUsed).toBeGreaterThan(0);
      expect(status(work)).toEqual({ state: 'uncertain', partialFuel: 0 });
      const restored = Host.restore(core, host.save());
      const saved = restored.workGroups[0]!;
      restored.cancel(saved);
      expect(status(saved)).toEqual({
        state: 'complete',
        partialFuel: fuelUsed,
      });
      expect([...saved.totals.outcomes.values()]).toEqual([
        'completed',
        'cancelled',
      ]);
      restored.pump(2_000_000n);
      expect(status(saved)).toEqual({
        state: 'complete',
        partialFuel: fuelUsed,
      });
    });

    test('known Broadcast Fuel stays partial when the number of recipients is unknown', () => {
      const { host } = setup(core, 'on go\n return 1\nend go');
      const work = host.open();
      host.broadcast(work, { name: 'go' });
      work.close();
      const { fuelUsed } = host.pump(0n);
      expect(fuelUsed).toBeGreaterThan(0);
      expect(status(work)).toEqual({
        state: 'uncertain',
        partialFuel: fuelUsed,
      });
      host.cancel(work);
      expect(status(work)).toEqual({
        state: 'complete',
        partialFuel: fuelUsed,
      });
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
      const work = host.open();
      host.deliver(work, script.name, { name: 'go' });
      host.pump(0n);
      expect(String(refusal)).toContain('reentrant');
      expect(work.closed).toBe(false);
      host.deliver(work, script.name, { name: 'go' });
      host.cancel(work);
      expect(status(work).state).toBe('complete');
    });

    test('restore between parent and child, then finish or cancel only one Work Group', () => {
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
      const patrol = host.open();
      host.deliver(patrol, script.name, { name: 'patrol' });
      patrol.close();
      host.pump(0n);
      const work = host.open();
      const root = host.deliver(work, script.name, { name: 'go' });
      work.close();
      for (let i = 0; i < 50 && !work.totals.outcomes.size; i++) {
        host.pump(0n, { fuelCap: 1 });
      }
      expect(work.totals.outcomes.size).toBe(1);
      expect(work.roots.get(root)).toEqual({ live: 0, queued: 1 });
      expect(status(work).state).toBe('pending');
      const before = status(work);
      const saved = host.save();
      host.pump(0n);
      expect(status(work).state).toBe('complete');
      const resumed = Host.restore(core, saved);
      expect(status(resumed.workGroups[1]!)).toEqual(before);
      resumed.pump(0n);
      expect(resumed.workGroups).toEqual(host.workGroups);
      const cancelled = Host.restore(core, saved);
      expect(() => cancelled.cancel(work)).toThrow('different Group timeline');
      expect(() =>
        cancelled.deliver(work, script.name, { name: 'go' }),
      ).toThrow('different Group timeline');
      const target = cancelled.workGroups[1]!;
      expect(cancelled.cancel(target).nextDeadline).toBe(2_000_000n);
      expect(status(target)).toMatchObject({
        state: 'complete',
        fuel: before.fuel,
      });
      expect(target.totals.interrupted).toBe(false);
      const { reports } = cancelled.pump(2_000_000n);
      expect(
        reports.filter(r => r.kind === 'run end').map(r => String(r.result)),
      ).toEqual(['"safe"']);
      expect(status(cancelled.workGroups[0]!).state).toBe('complete');
    });

    test('Reload latches interruption while another root survives', () => {
      const { host, script } = setup(core, 'on go\n wait 1 s\nend go');
      const other = host.group.load({
        name: 'other',
        source: 'on go\n wait 2 s\nend go',
      });
      const work = host.open();
      for (const target of [script, other]) {
        host.deliver(work, target.name, { name: 'go' });
      }
      work.close();
      host.pump(0n);
      const before = status(work);
      host.observe(script.reload('on go\nend go', 'carry variables'));
      expect(work.totals.interrupted).toBe(true);
      expect(status(work)).toEqual(before);
      host.pump(2_000_000n);
      expect(status(work).state).toBe('interrupted');
      expect(work.totals.interrupted).toBe(true);
    });

    test('cancel detached work after its reply and keep an unrelated wait', async () => {
      const { host, script } = setup(
        core,
        `on go
  send child to trap
  return "opened"
end go`,
      );
      const trap = host.group.load({
        name: 'trap',
        source: 'on child\n wait 1 s\n return "done"\nend child',
      });
      const work = host.open();
      const reply = host.request(work, script.name, { name: 'go' });
      host.deliver(work, trap.name, { name: 'child' });
      const other = host.open();
      const survivor = host.request(other, trap.name, { name: 'child' });
      other.close();
      host.pump(0n);
      expect(String(await reply.result)).toBe('"opened"');
      const before = status(work).fuel;
      host.cancel(work);
      expect([...work.totals.outcomes.values()]).toEqual([
        'completed',
        'cancelled',
        'cancelled',
      ]);
      expect(status(work)).toMatchObject({ state: 'complete', fuel: before });
      expect(status(other).state).toBe('pending');
      host.pump(1_000_000n);
      expect(String(await survivor.result)).toBe('"done"');
      expect(status(other).state).toBe('complete');
    });

    for (const failFast of [false, true]) {
      test(`caught error with failFast=${failFast} preserves committed state`, () => {
        const { host, script } = setup(
          core,
          `script variable seen = false
on go
  put true into seen
  try
    send bad to trap and wait
  catch e
    wait 1 s
    return "recovered"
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
        host.group.load({
          name: 'trap',
          source: 'on bad\n throw "failed"\nend bad',
        });
        const work = host.open({ failFast });
        host.deliver(work, script.name, { name: 'go' });
        const sibling = host.deliver(work, script.name, { name: 'sibling' });
        work.close();
        const first = host.pump(0n);
        const start = first.reports.find(
          r => r.kind === 'run started' && r.delivery === sibling,
        );
        if (start?.kind !== 'run started') {
          throw new Error('missing sibling');
        }
        expect(work.totals.outcomes.get(start.run)).toBe(
          failFast ? 'cancelled' : undefined,
        );
        expect(status(work).state).toBe(failFast ? 'complete' : 'pending');
        script.deliver({ name: 'check' });
        const { reports } = host.pump(1_000_000n);
        expect(
          reports.some(
            r => r.kind === 'run end' && String(r.result) === 'true',
          ),
        ).toBe(true);
        expect([...work.totals.outcomes.values()]).toContain('errored');
        const outcome = failFast ? 'cancelled' : 'completed';
        expect(work.totals.outcomes.get(start.run)).toBe(outcome);
        expect(
          [...work.totals.outcomes.values()].filter(o => o === outcome),
        ).toHaveLength(2);
        expect(work.totals.interrupted).toBe(false);
      });
    }

    test('an indefinite wait stays live until cancelled', () => {
      const { host, script } = setup(
        core,
        'on go\n wait for\n when ring then return 1\n end wait\nend go',
      );
      const work = host.open();
      host.deliver(work, script.name, { name: 'go' });
      work.close();
      expect(host.pump(0n).nextDeadline).toBeUndefined();
      expect(status(work).state).toBe('pending');
      host.cancel(work);
      expect(status(work).state).toBe('complete');
    });

    test('draining two pending charges can exceed the Pump cap before a turn', () => {
      const { host, calls, script } = waiting(core);
      const work = host.open({ budget: 100 });
      host.deliver(work, script.name, { name: 'go' });
      host.deliver(work, script.name, { name: 'go' });
      work.close();
      host.pump(0n);
      const before = status(work).fuel!;
      expect(calls.length).toBe(2);
      for (const call of calls) {
        call.requestCharge(80);
      }
      expect(host.pump(0n, { fuelCap: 1 }).fuelUsed).toBe(160);
      expect(status(work)).toMatchObject({
        state: 'complete',
        fuel: before + 160,
        over: before + 60,
      });
      expect([...work.totals.outcomes.values()]).toEqual([
        'cancelled',
        'cancelled',
      ]);
    });

    test('a deadline beats an answer already queued at equality', () => {
      const { host, calls, script } = waiting(core);
      const work = host.open({ deadline: 100n });
      host.deliver(work, script.name, { name: 'go' });
      host.pump(0n);
      calls[0]!.answer(nothing);
      host.pump(100n);
      expect([...work.totals.outcomes.values()]).toEqual(['cancelled']);
      expect(status(work).state).toBe('complete');
    });
  });
}
