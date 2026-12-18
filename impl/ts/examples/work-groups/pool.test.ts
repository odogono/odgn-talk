/* eslint-disable unicorn/consistent-function-scoping -- throwaway prototype (#2609) */
// PROTOTYPE (#2609): a strict shared pool, lost batches and stale labels,
// on the prototype native TS Core.
import { describe, expect, test } from 'bun:test';
import {
  type Call,
  createCore,
  defineCapability,
  nothing,
  type Report,
} from '../../src/index';
import type { TsGroup } from '../../src/group';
import { CoreDriver } from './core-tracked';
import { bypass, Driver } from './helper';

const core = createCore();
const second = 1_000_000n;
const restoreOptions = {
  name: 'restored',
  libraries: [],
  grants: () => undefined,
  resolve: () => undefined,
};
const ends = (reports: Report[]) =>
  reports
    .filter(r => r.kind === 'run end')
    .map(r => r.kind === 'run end' && [r.run, r.outcome, r.fuel, r.limit]);
const proto = (g: unknown) => g as TsGroup;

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

describe('a strict shared pool', () => {
  test('a guard test is checked before it runs and faults the waiting Run', () => {
    const host = CoreDriver.create(core.newGroup({ name: 'castle' }));
    const guard = host.load({ name: 'guard', source: patrol });
    const watch = host.open('patrol', { ceiling: 14 });
    host.deliver(watch, guard, { name: 'patrol' });
    host.close(watch);
    host.pump(0n);
    expect(host.status(watch).fuel).toBe(14);
    const alarm = host.open('alarm', { ceiling: 7 });
    host.deliver(alarm, guard, { name: 'alert' });
    host.close(alarm);
    const { reports } = host.pump(0n);
    expect(ends(reports)).toEqual([
      ['guard/r2', 'completed', 7, undefined],
      ['guard/r1', 'limit fault', 14, 'pool'],
    ]);
    expect(host.status(watch)).toMatchObject({ state: 'failed', fuel: 14 });
    expect(host.status(alarm)).toMatchObject({ state: 'complete', fuel: 7 });
  });

  const smiths = (ceiling: number, cost: number) => {
    const forge = defineCapability('forge', {
      strike: { mode: 'immediate', cost: { fuel: cost }, do: () => nothing },
    });
    const host = CoreDriver.create(core.newGroup({ name: 'forge' }));
    const grants = { forge: forge.grant('all', undefined) };
    const names = ['smith1', 'smith2', 'apprentice'];
    for (const name of names) {
      host.load({
        name,
        source: 'on go\n ask forge to strike\n return 1\nend go',
        grants,
      });
    }
    const work = host.open('order', { ceiling });
    host.deliver(work, 'smith1', { name: 'go' });
    host.deliver(work, 'smith2', { name: 'go' });
    host.close(work);
    const unrelated = host.deliver(null, 'apprentice', { name: 'go' });
    const { reports } = host.pump(0n);
    return { host, work, reports, unrelated };
  };

  test('an expensive instruction is refused whole and spends nothing', () => {
    const { host, work, reports, unrelated } = smiths(100, 60);
    const [first, second_, outside] = ends(reports) as unknown[][];
    expect(first!.slice(0, 2)).toEqual(['smith1/r1', 'completed']);
    expect([second_![0], second_![1], second_![3]]).toEqual([
      'smith2/r1',
      'limit fault',
      'pool',
    ]);
    expect(outside!.slice(0, 2)).toEqual(['apprentice/r1', 'completed']);
    expect(host.status(work).fuel).toBeLessThanOrEqual(100);
    process.stdout.write(
      `instruction: ${JSON.stringify(ends(reports))} group ${host.status(work).fuel}\n`,
    );
    expect(
      reports.some(r => r.kind === 'run end' && r.delivery === unrelated),
    ).toBe(true);
  });

  test('FIFO asynchronous charges: the pool accepts the first and refuses the second', () => {
    const calls: Call<void>[] = [];
    const remote = defineCapability('remote', {
      read: {
        mode: 'suspending',
        cost: { fuel: 0 },
        metering: 'read-only',
        start: call => {
          calls.push(call);
        },
      },
    });
    const host = CoreDriver.create(core.newGroup({ name: 'remote' }));
    const script = host.load({
      name: 'door',
      source: 'on go\n ask remote to read and wait\n return 1\nend go',
      grants: { remote: remote.grant('all', undefined) },
    });
    const work = host.open('reads', { ceiling: 120 });
    host.deliver(work, script, { name: 'go' });
    host.deliver(work, script, { name: 'go' });
    host.close(work);
    host.deliver(null, script, { name: 'go' });
    host.pump(0n);
    const before = host.status(work).fuel;
    const charges = calls.map(c => c.requestCharge(80));
    const { reports } = host.pump(0n);
    const results = reports.filter(r => r.kind === 'charge result');
    expect(results.map(r => r.kind === 'charge result' && r.status)).toEqual([
      'accepted',
      'limit',
      'accepted',
    ]);
    expect(host.status(work).fuel).toBe(before + 80);
    expect(host.status(work).fuel).toBeLessThanOrEqual(120);
    process.stdout.write(
      `async: before ${before} after ${host.status(work).fuel}\n`,
    );
    void charges;
  });

  test('ordinary cancellation cleanup is counted but never refused', () => {
    const host = CoreDriver.create(core.newGroup({ name: 'cleanup' }));
    const script = host.load({
      name: 'keeper',
      limits: { cleanupBudget: 1000 },
      source: `script variable cleaned = 0
on go
  try
    repeat 3 times
      add 1 to cleaned
    end repeat
    wait 1 s
  finally
    repeat 10 times
      add 1 to cleaned
    end repeat
  end try
end go`,
    });
    // Measure what the Run spends before waiting, then pool exactly that.
    const roomy = host.open('roomy');
    host.deliver(roomy, script, { name: 'go' });
    host.close(roomy);
    host.pump(0n);
    const spent = host.status(roomy).fuel;
    const tight = host.open('tight', { ceiling: spent });
    host.deliver(tight, script, { name: 'go' });
    host.close(tight);
    host.pump(0n);
    expect(host.status(tight).fuel).toBe(spent);
    host[bypass].script(script)!.cancelRun('keeper/r2');
    host.pump(0n);
    const after = host.status(tight);
    expect(after.fuel).toBeGreaterThan(spent);
    expect(after.fuel - spent).toBeLessThanOrEqual(1000);
    process.stdout.write(`cleanup: pool ${spent} spent ${after.fuel}\n`);
  });

  test('an empty pool refuses charges but leaves a waiting member live', () => {
    const host = CoreDriver.create(core.newGroup({ name: 'drain' }));
    const guard = host.load({ name: 'guard', source: patrol });
    const hungry = host.load({
      name: 'hungry',
      source: 'on go\n repeat forever\n end repeat\nend go',
    });
    const work = host.open('shared', { ceiling: 60 });
    host.deliver(work, guard, { name: 'patrol' });
    host.deliver(work, hungry, { name: 'go' });
    host.close(work);
    const first = host.pump(0n);
    expect(ends(first.reports)).toMatchObject([
      ['hungry/r1', 'limit fault', expect.any(Number), 'pool'],
    ]);
    expect(host.status(work)).toMatchObject({
      state: 'pending',
      fuel: 60,
      liveRuns: 1,
    });
    host.deliver(null, guard, { name: 'alert' });
    const second_ = host.pump(0n);
    expect(ends(second_.reports)).toContainEqual([
      'guard/r1',
      'limit fault',
      expect.any(Number),
      'pool',
    ]);
    expect(host.status(work)).toMatchObject({ state: 'failed', fuel: 60 });
    process.stdout.write(
      `exhaustion: ${JSON.stringify(ends(first.reports))} then ${JSON.stringify(ends(second_.reports))}\n`,
    );
  });

  test('a Run woken by a member pays on its own root', () => {
    const host = CoreDriver.create(core.newGroup({ name: 'castle' }));
    const guard = host.load({ name: 'guard', source: patrol });
    host.load({
      name: 'door',
      source: 'on unlock\n send alert to guard\n return "opened"\nend unlock',
    });
    const earlier = host.open('patrol');
    host.deliver(earlier, guard, { name: 'patrol' });
    host.close(earlier);
    host.pump(0n);
    const before = host.status(earlier).fuel;
    const opening = host.open('opening', { ceiling: 40 });
    host.deliver(opening, 'door', { name: 'unlock' });
    host.close(opening);
    const { fuelUsed } = host.pump(0n);
    const paid = host.status(opening).fuel;
    expect(paid).toBeLessThanOrEqual(40);
    // The guard test and the patrol's resumed Segment are the patrol's.
    expect(host.status(earlier).fuel - before).toBe(fuelUsed - paid);
    expect(host.status(earlier).fuel).toBeGreaterThan(before);
    process.stdout.write(
      `woken: opening ${paid} patrol +${host.status(earlier).fuel - before} pump ${fuelUsed}\n`,
    );
  });
});

describe('a lost batch, then Save and Restore', () => {
  const lost = <D extends typeof Driver | typeof CoreDriver>(design: D) => {
    const host = design.create(core.newGroup({ name: 'bell' }));
    host.load({
      name: 'slow',
      source:
        'on go\n send child to me\n wait 1 s\nend go\non child\n return 1\nend child',
    });
    host.load({ name: 'quick', source: 'on go\n return 1\nend go' });
    const work = host.open('bell');
    host.broadcast(work, { name: 'go' });
    host.close(work);
    const truth = host[bypass].pump(0n);
    const restored = design.restore(core, host.checkpoint(), restoreOptions);
    const again = restored.find('bell')!;
    const atRestore = restored.status(again);
    restored.pump(second);
    return {
      spent: truth.fuelUsed,
      atRestore,
      final: restored.status(again),
      outcomes: restored.outcomes(again).length,
    };
  };

  test('host tracking loses membership and Fuel; Core tracking keeps both', () => {
    const host = lost(Driver);
    const tracked = lost(CoreDriver);
    expect(host.atRestore).toMatchObject({ outstanding: ['b1'], fuel: 0 });
    expect(tracked.atRestore).toMatchObject({
      outstanding: ['d1'],
      fuel: host.spent,
      exact: true,
    });
    expect(tracked.final).toMatchObject({ state: 'complete', exact: true });
    expect(tracked.final.fuel).toBeGreaterThan(host.spent);
    expect(host.final).toMatchObject({ state: 'pending', exact: false });
    // Neither recovers the three Runs that ended in the lost batch.
    expect(tracked.outcomes).toBe(1);
    expect(host.outcomes).toBe(0);
    process.stdout.write(`lost: ${JSON.stringify({ host, tracked })}\n`);
  });
});

describe('labels as the Core identity', () => {
  const wait = 'on go\n wait 1 s\n return 1\nend go';

  test('a stale label reaches reused work after Restore; a handle does not', () => {
    const host = CoreDriver.create(core.newGroup({ name: 'castle' }));
    const script = host.load({ name: 'guard', source: wait });
    const saved = host.checkpoint();
    const stale = host.open('same');
    host.deliver(stale, script, { name: 'go' });
    const restored = CoreDriver.restore(core, saved, restoreOptions);
    const fresh = restored.open('same');
    expect(restored.deliver(fresh, script, { name: 'go' })).toBe('d1');
    restored.pump(0n);
    expect(() => restored.cancel(stale)).toThrow('stale Work Group handle');
    const raw = proto(restored[bypass]).cancelWorkGroup('same');
    expect(ends(raw.reports).map(e => e && e.slice(0, 2))).toEqual([
      ['guard/r1', 'cancelled'],
    ]);
  });

  test('a released label reopens, and an old same-timeline handle reaches it', () => {
    const host = CoreDriver.create(core.newGroup({ name: 'castle' }));
    const script = host.load({ name: 'guard', source: wait });
    const first = host.open('same');
    host.deliver(first, script, { name: 'go' });
    host.close(first);
    host.pump(0n);
    host.pump(second);
    host.release(first);
    const reopened = host.open('same');
    host.deliver(reopened, script, { name: 'go' });
    host.pump(second);
    host.cancel(first);
    expect(host.status(reopened).state).toBe('cancelled');
    expect(host.outcomes(reopened).map(o => o.outcome)).toEqual(['cancelled']);
  });

  test('retained state is small: one group with ten active roots', () => {
    const plain = core.newGroup({ name: 'size' });
    const tracked = core.newGroup({ name: 'size' });
    for (const g of [plain, tracked]) {
      g.load({ name: 'guard', source: wait });
    }
    proto(tracked).openWorkGroup('a label', { ceiling: 1000 });
    for (let i = 0; i < 10; i++) {
      plain.script('guard')!.deliver({ name: 'go' });
      tracked.script('guard')!.deliver({ name: 'go', workGroup: 'a label' });
    }
    plain.pump(0n);
    tracked.pump(0n);
    const extra = tracked.save().length - plain.save().length;
    expect(extra).toBeGreaterThan(0);
    expect(extra).toBeLessThan(100);
    process.stdout.write(`work group section: ${extra} bytes for ten roots\n`);
  });
});
