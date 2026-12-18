import assert from 'node:assert/strict';
import type { Core } from '../../src/index';
import { Host, status } from './host';

// Identical Host inputs. Only the selector inside the suspended wait differs.
// The first turn spends the Pump cap, so d3 has no Run to name its selector.
const broadcast = (core: Core, selector: string) => {
  const host = new Host(core.newGroup({ name: 'broadcasts' }));
  const bell = host.group.load({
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
  bell.deliver({ name: 'listen' });
  const initial = host.pump(0n).reports;
  bell.deliver({ name: 'slow' });
  for (const name of ['ping', 'pong']) {
    const work = host.open({ budget: 1 });
    host.broadcast(work, { name });
    work.close();
  }
  const { reports } = host.pump(0n, { fuelCap: 1 });
  assert(
    reports.some(
      r =>
        r.kind === 'causal work' &&
        r.rootDelivery === 'd3' &&
        r.queuedMessages === 1,
    ),
  );
  for (const work of host.workGroups) {
    assert.deepEqual(status(work), { state: 'uncertain', partialFuel: 0 });
  }
  const cancelled = host.cancel(host.workGroups[0]!);
  const ended = cancelled.reports.some(
    r =>
      r.kind === 'run end' && r.outcome === 'cancelled' && r.delivery === 'd3',
  );
  assert.equal(ended, selector === 'ping');
  assert.deepEqual(status(host.workGroups[0]!), {
    state: 'complete',
    partialFuel: 0,
  });
  assert.equal(status(host.workGroups[1]!).state, 'uncertain');
  return [initial, reports];
};

const fanOut = (core: Core, fuelCap?: number) => {
  const host = new Host(core.newGroup({ name: 'fanout' }));
  const sender = host.group.load({
    name: 'door',
    source: `on unlock
  send alert to guard
  send alert to trap
end unlock`,
  });
  for (const name of ['guard', 'trap']) {
    host.group.load({ name, source: 'on alert\n wait 1 s\nend alert' });
  }
  const work = host.open({ budget: 10 });
  host.deliver(work, sender.name, { name: 'unlock' });
  work.close();
  const { fuelUsed } = host.pump(0n, { fuelCap });
  const measured = status(work);
  assert.equal(measured.state, 'complete');
  assert.equal(measured.fuel, fuelUsed);
  assert(measured.over > 0);
  assert([...work.totals.outcomes.values()].includes('cancelled'));
  assert.equal(host.group.liveRuns().length, 0);
  return { fuelUsed, over: measured.over, runs: work.totals.fuel.size };
};

export const measurements = (core: Core) => {
  const a = broadcast(core, 'ping');
  const b = broadcast(core, 'pong');
  assert.deepEqual(a, b);
  const full = fanOut(core);
  const capped = fanOut(core, 10);
  assert.equal(full.runs, 3);
  return [
    'Two Broadcasts, one queued recipient. Identical Pump reports, different cancellation results.',
    ...[full, capped].map(
      ({ fuelUsed, over, runs }, i) =>
        `Budget 10, Pump cap ${i ? '10' : 'off'}: ${runs} Run${runs === 1 ? '' : 's'}, ${fuelUsed} Fuel, ${over} over budget`,
    ),
  ];
};
