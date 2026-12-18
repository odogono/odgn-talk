import assert from 'node:assert/strict';
import type { Core } from '../../src/index';
import { Host, status } from './host';

const second = 1_000_000n;

export const door = async (core: Core) => {
  const host = new Host(core.newGroup({ name: 'castle' }));
  const guard = host.group.load({
    name: 'guard',
    source: `on patrol
  wait for
    when alert then
      wait 2 s
      return "still patrolling"
  end wait
end patrol

on alert
  return "acknowledged"
end alert`,
  });
  host.group.load({
    name: 'trap',
    source: `on trigger
  send spring to me
end trigger

on spring
  wait 1 s
  return "sprung"
end spring`,
  });
  const entrance = host.group.load({
    name: 'door',
    source: `on unlock
  send trigger to trap
  send alert to guard
  return "opened"
end unlock`,
  });

  const patrol = host.open();
  const watch = host.request(patrol, guard.name, { name: 'patrol' });
  patrol.close();
  let total = host.pump(0n).fuelUsed;

  const opening = host.open();
  const request = host.request(opening, entrance.name, { name: 'unlock' });
  opening.close();
  total += host.pump(0n).fuelUsed;
  const reply = String(await request.result);
  assert.equal(reply, '"opened"');
  const early = status(opening);
  assert.equal(early.state, 'pending');

  const { reports, fuelUsed } = host.pump(second);
  total += fuelUsed;
  const last = reports.find(r => r.kind === 'run end' && r.script === 'trap');
  assert(last?.kind === 'run end');
  assert.equal(String(last.result), '"sprung"');
  const finished = status(opening);
  assert.equal(finished.state, 'complete');
  assert.equal(opening.totals.outcomes.size, 4);
  assert.equal(status(patrol).state, 'pending');

  total += host.pump(2n * second).fuelUsed;
  const later = String(await watch.result);
  assert.equal(later, '"still patrolling"');
  const watched = status(patrol);
  assert.equal(watched.state, 'complete');
  // Each unit spent in these Pumps belongs to exactly one of the two roots.
  assert(finished.fuel !== undefined && watched.fuel !== undefined);
  assert.equal(finished.fuel + watched.fuel, total);
  assert.deepEqual(status(opening), finished);
  return [
    `0 s  Door replied ${reply}, opening pending (${early.fuel} Fuel)`,
    `1 s  Trap ${last.result}, opening complete (${finished.fuel} Fuel), patrol pending`,
    `2 s  Guard replied ${later}, opening unchanged`,
  ];
};
