// #2609's two counterexamples, reproduced with public calls on both Cores.
import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { type Core, createCore } from '../../src/index';
import { createCore as wasmCore } from '../../src/wasm/index';
import { artifact } from '../../tests/reactor-artifact';
import { bypass, Driver } from './helper';

const cores: [string, Core][] = [['TypeScript', createCore()]];
if (existsSync(artifact)) {
  cores.push(['Zig/WASM', await wasmCore({ wasm: readFileSync(artifact) })]);
}

const restoreOptions = {
  name: 'restored',
  libraries: [],
  grants: () => undefined,
  resolve: () => undefined,
};

const patrol = `on patrol
  wait for
    when alert where true then
      wait 2 s
      return 3
  end wait
end patrol
on alert
  return 1
end alert`;

for (const [name, core] of cores) {
  describe(name, () => {
    // #2618: the guard test runs within the waiting Run's Fuel per Run, and
    // the Run faults at its wait when the test can't cover a charge.
    test('a guard test stays within Fuel per Run (#2618)', () => {
      const group = core.newGroup({ name: 'castle' });
      const guard = group.load({
        name: 'guard',
        source: patrol,
        limits: { fuelPerRun: 14 },
      });
      guard.deliver({ name: 'patrol' });
      expect(group.pump(0n).fuelUsed).toBe(14);
      guard.deliver({ name: 'alert' });
      const ends = group
        .pump(0n)
        .reports.filter(r => r.kind === 'run end')
        .map(r => r.kind === 'run end' && [r.run, r.outcome, r.fuel, r.limit]);
      expect(ends).toEqual([
        ['guard/r2', 'completed', 7, undefined],
        ['guard/r1', 'limit fault', 14, 'fuel'],
      ]);
    });

    const wait = 'on go\n wait 1 s\n return 1\nend go';

    test('a stale Delivery id cancels unrelated work after Restore', () => {
      const group = core.newGroup({ name: 'castle' });
      const script = group.load({ name: 'guard', source: wait });
      const saved = group.save();
      const stale = script.deliver({ name: 'go' });
      group.pump(0n);
      const { group: restored } = core.restore(saved, {
        ...restoreOptions,
        onMismatch: 'reject',
      });
      const fresh = restored.script('guard')!.deliver({ name: 'go' });
      expect(fresh).toBe(stale);
      restored.pump(0n);
      const ended = restored
        .cancelCausalWork([stale])
        .reports.filter(r => r.kind === 'run end');
      expect(ended).toMatchObject([{ delivery: fresh, outcome: 'cancelled' }]);
    });

    test('a timeline-bound handle refuses the same spelling after Restore', () => {
      const host = Driver.create(core.newGroup({ name: 'castle' }));
      const script = host.load({ name: 'guard', source: wait });
      const saved = host.checkpoint();
      const stale = host.open('same');
      expect(host.deliver(stale, script, { name: 'go' })).toBe('d1');
      const restored = Driver.restore(core, saved, restoreOptions);
      const fresh = restored.open('same');
      expect(restored.deliver(fresh, script, { name: 'go' })).toBe('d1');
      restored.pump(0n);
      expect(() => restored.cancel(stale)).toThrow('stale Work Group handle');
      expect(restored[bypass].liveRuns()).toHaveLength(1);
    });

    test('a released label reopens with a handle the old one cannot reach', () => {
      const host = Driver.create(core.newGroup({ name: 'castle' }));
      const script = host.load({ name: 'guard', source: wait });
      const first = host.open('same');
      host.deliver(first, script, { name: 'go' });
      host.close(first);
      host.pump(0n);
      host.pump(1_000_000n);
      host.release(first);
      const second = host.open('same');
      host.deliver(second, script, { name: 'go' });
      host.pump(1_000_000n);
      // Same label and timeline, but a new generation: the old handle is
      // refused and the new group's work keeps running.
      expect(second.generation).not.toBe(first.generation);
      expect(() => host.cancel(first)).toThrow('released Work Group handle');
      expect(() => host.deliver(first, script, { name: 'go' })).toThrow(
        'released Work Group handle',
      );
      expect(host.status(second).state).toBe('open');
      expect(host.find('same')).toEqual(second);
    });

    test('a generation survives a checkpoint, so reopening after Restore is still refused', () => {
      const host = Driver.create(core.newGroup({ name: 'castle' }));
      host.load({ name: 'guard', source: wait });
      host.open('same');
      const restored = Driver.restore(core, host.checkpoint(), restoreOptions);
      const kept = restored.find('same')!;
      restored.close(kept);
      restored.release(kept);
      const reopened = restored.open('same');
      expect(reopened.generation).toBe(kept.generation + 1);
      expect(() => restored.status(kept)).toThrow('released Work Group handle');
    });
  });
}
