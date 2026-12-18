import assert from 'node:assert/strict';
import type { Core, Report } from '../../src/index';
import { Driver } from './helper';

// Identical Host inputs. Only the selector inside the suspended wait differs.
// The first turn spends the Pump cap, so d3 has no Run to name its selector.
const broadcast = (core: Core, selector: string) => {
  const host = Driver.create(core.newGroup({ name: 'broadcasts' }));
  const bell = host.load({
    name: 'bell',
    source: `on listen
  wait for
    when ${selector} then return 1
  end wait
end listen
on slow
  return 1
end slow`,
  });
  host.deliver(null, bell, { name: 'listen' });
  const initial = host.pump(0n).reports;
  host.deliver(null, bell, { name: 'slow' });
  const works = ['ping', 'pong'].map(name => {
    const work = host.open(name);
    host.broadcast(work, { name });
    host.close(work);
    return work;
  });
  const { reports } = host.pump(0n, { fuelCap: 1 });
  assert(
    reports.some(
      r =>
        r.kind === 'causal work' &&
        r.rootDelivery === 'd3' &&
        r.queuedMessages === 1,
    ),
  );
  // The drain Report names d3's owner, so only one group is pending.
  const owner = works.find(w => host.status(w).outstanding.includes('d3'))!;
  assert.equal(owner.label, selector);
  for (const work of works) {
    const { exact, fuel, state } = host.status(work);
    assert.deepEqual(
      { exact, fuel, state },
      { exact: true, fuel: 0, state: work === owner ? 'pending' : 'complete' },
    );
  }
  const cancelled = host.cancel(works[0]!);
  const ended = cancelled.reports.some(
    r =>
      r.kind === 'run end' && r.outcome === 'cancelled' && r.delivery === 'd3',
  );
  assert.equal(ended, selector === 'ping');
  // Cancelling a group that already finished leaves it complete.
  assert.equal(
    host.status(works[0]!).state,
    selector === 'ping' ? 'cancelled' : 'complete',
  );
  assert.equal(
    host.status(works[1]!).state,
    selector === 'ping' ? 'complete' : 'pending',
  );
  return [initial, reports];
};

// What a Host saw before #2607: the same histories without drain Reports.
const withoutDrain = (batches: Report[][]) =>
  batches.map(b => b.filter(r => r.kind !== 'broadcast drained'));

const fanOut = (core: Core, fuelCap?: number) => {
  const host = Driver.create(core.newGroup({ name: 'fanout' }));
  const sender = host.load({
    name: 'door',
    source: `on unlock
  send alert to guard
  send alert to trap
end unlock`,
  });
  for (const name of ['guard', 'trap']) {
    host.load({ name, source: 'on alert\n wait 1 s\nend alert' });
  }
  const work = host.open('fan-out', { budget: 10 });
  host.deliver(work, sender, { name: 'unlock' });
  host.close(work);
  const { fuelUsed } = host.pump(0n, { fuelCap });
  const measured = host.status(work);
  assert.equal(measured.state, 'cancelled');
  assert.equal(measured.cancelled, 'budget');
  assert.equal(measured.fuel, fuelUsed);
  assert(measured.over > 0);
  assert(host.outcomes(work).some(o => o.outcome === 'cancelled'));
  const runs = new Set(host.outcomes(work).map(o => o.run)).size;
  return { fuelUsed, over: measured.over, runs };
};

export const measurements = (core: Core) => {
  const a = broadcast(core, 'ping');
  const b = broadcast(core, 'pong');
  assert.notDeepEqual(a, b);
  assert.deepEqual(withoutDrain(a), withoutDrain(b));
  const full = fanOut(core);
  const capped = fanOut(core, 10);
  assert.equal(full.runs, 3);
  return [
    'Two Broadcasts, one queued recipient. Only the drain Reports differ, and they name its owner.',
    ...[full, capped].map(
      ({ fuelUsed, over, runs }, i) =>
        `Budget 10, Pump cap ${i ? '10' : 'off'}: ${runs} Run${runs === 1 ? '' : 's'}, ${fuelUsed} Fuel, ${over} over budget`,
    ),
  ];
};
