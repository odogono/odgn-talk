import assert from 'node:assert/strict';
import type { Core } from '../../src/index';
import { Driver } from './helper';

const second = 1_000_000n;

export const door = async (core: Core) => {
  const host = Driver.create(core.newGroup({ name: 'castle' }));
  const guard = host.load({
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
  host.load({
    name: 'trap',
    source: `on trigger
  send spring to me
end trigger

on spring
  wait 1 s
  return "sprung"
end spring`,
  });
  const entrance = host.load({
    name: 'door',
    source: `on unlock
  send trigger to trap
  send alert to guard
  return "opened"
end unlock`,
  });

  const patrol = host.open('patrol');
  const watch = host.request(patrol, guard, { name: 'patrol' });
  host.close(patrol);
  let total = host.pump(0n).fuelUsed;

  const opening = host.open('opening');
  const request = host.request(opening, entrance, { name: 'unlock' });
  host.close(opening);
  total += host.pump(0n).fuelUsed;
  const reply = String(await request.result);
  assert.equal(reply, '"opened"');
  const early = host.status(opening);
  assert.equal(early.state, 'pending');

  const { reports, fuelUsed } = host.pump(second);
  total += fuelUsed;
  const last = reports.find(r => r.kind === 'run end' && r.script === 'trap');
  assert(last?.kind === 'run end');
  assert.equal(String(last.result), '"sprung"');
  const finished = host.status(opening);
  assert.equal(finished.state, 'complete');
  assert.equal(host.outcomes(opening).length, 4);
  assert.equal(host.status(patrol).state, 'pending');

  total += host.pump(2n * second).fuelUsed;
  const later = String(await watch.result);
  assert.equal(later, '"still patrolling"');
  const watched = host.status(patrol);
  assert.equal(watched.state, 'complete');
  // Each unit spent in these Pumps belongs to exactly one of the two roots.
  assert(finished.exact && watched.exact);
  assert.equal(finished.fuel + watched.fuel, total);
  assert.deepEqual(host.status(opening), finished);
  return [
    `0 s  Door replied ${reply}, opening pending (${early.fuel} Fuel)`,
    `1 s  Trap ${last.result}, opening complete (${finished.fuel} Fuel), patrol pending`,
    `2 s  Guard replied ${later}, opening unchanged`,
  ];
};
