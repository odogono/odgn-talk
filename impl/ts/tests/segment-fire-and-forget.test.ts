// Segment-bound fire-and-forget Operations (ADR 0205): a `tell` enrolls its
// Grant before `Fire`, so a timer and a World change on one coordinator roll
// back together whichever comes first. The shared Trace Cases are
// `effect-fire-and-forget` and `standard-timer-coordinator`; these check the
// Host API an ECS-style Host uses.
import { operationalReports } from './operational-reports';
import { expect, test } from 'bun:test';
import {
  defineCapability,
  HostError,
  instant,
  newGroup,
  nothing,
  parseInstant,
  shape,
  timerCapability,
  type SegmentCoordinator,
} from '../src/index';

const now = parseInstant('2026-12-15T09:00:00Z');
const costs = { schedule: { fuel: 1 }, cancel: { fuel: 1 } };

// One coordinator for `world` and `timer`, recording hooks and Host calls.
const host = () => {
  const events: string[] = [];
  const coordinator: SegmentCoordinator = {
    begin: context => (
      events.push(`begin ${context.grantName}`),
      { status: 'ok' }
    ),
    commit: context => (
      events.push(`commit ${context.grants.map(g => g.grantName).join(',')}`),
      { status: 'ok' }
    ),
    rollback: context => (
      events.push(`rollback ${context.grants.map(g => g.grantName).join(',')}`),
      { status: 'ok' }
    ),
  };
  const world = defineCapability(
    'world',
    {
      change: {
        mode: 'immediate',
        args: [],
        result: shape.nothing,
        cost: { fuel: 1 },
        segmentBound: true,
        do: () => (events.push('change'), nothing),
      },
    },
    { coordinator: () => coordinator },
  );
  const timer = timerCapability(
    {
      schedule: (_call, name) => events.push(`schedule ${name}`),
      cancel: (_call, name) => events.push(`cancel ${name}`),
    },
    costs,
    { coordinator: () => coordinator },
  );
  return { events, world, timer };
};

const run = (body: string, fuelPerRun?: number) => {
  const h = host();
  const group = newGroup({ name: 'g' });
  const script = group.load({
    name: 's',
    source: `on go at\n${body}\nend go`,
    grants: {
      world: h.world.grant('all', undefined),
      timer: h.timer.grant('all', undefined),
    },
    ...(fuelPerRun ? { limits: { fuelPerRun } } : {}),
  });
  script.deliver({ name: 'go', args: [instant(now)] });
  const end = operationalReports(group.pump(now).reports).find(
    r => r.kind === 'run end',
  );
  return { events: h.events, end };
};

test('a timer scheduled before a World change rolls back with it on a Limit Fault', () => {
  const { events, end } = run(
    'tell timer to schedule "wake", at, "tick", []\nask world to change\nrepeat forever\nend repeat',
    100,
  );
  expect(end).toMatchObject({ outcome: 'limit fault' });
  expect(events).toEqual([
    'begin timer',
    'schedule wake',
    'change',
    'rollback timer,world',
  ]);
});

test('a timer scheduled after a World change rolls back with it on a Limit Fault', () => {
  const { events, end } = run(
    'ask world to change\ntell timer to schedule "wake", at, "tick", []\nrepeat forever\nend repeat',
    100,
  );
  expect(end).toMatchObject({ outcome: 'limit fault' });
  expect(events).toEqual([
    'begin world',
    'change',
    'schedule wake',
    'rollback world,timer',
  ]);
});

test('a timer call alone enrolls before Fire and commits at completion', () => {
  const { events, end } = run('tell timer to cancel "old"');
  expect(end).toMatchObject({ outcome: 'completed' });
  expect(events).toEqual(['begin timer', 'cancel old', 'commit timer']);
});

test('the timer factory declares schedule and cancel Segment-bound only with a coordinator', () => {
  const plain = timerCapability(
    { schedule: () => {}, cancel: () => {} },
    costs,
  );
  const bound = host().timer;
  for (const name of ['schedule', 'cancel']) {
    expect(plain.operations.get(name)).not.toHaveProperty('segmentBound');
    expect(bound.operations.get(name)).toMatchObject({
      mode: 'fire-and-forget',
      segmentBound: true,
    });
  }
});

test('segmentBound is accepted on fire-and-forget and refused on suspending Operations', () => {
  const lifecycle = {
    begin: () => ({ status: 'ok' as const }),
    commit: () => ({ status: 'ok' as const }),
    rollback: () => ({ status: 'ok' as const }),
  };
  expect(() =>
    defineCapability(
      'fire',
      {
        post: {
          mode: 'fire-and-forget',
          args: [],
          cost: { fuel: 0 },
          segmentBound: true,
          fire: () => {},
        },
      },
      lifecycle,
    ),
  ).not.toThrow();
  expect(() =>
    defineCapability(
      'later',
      {
        wait: {
          mode: 'suspending',
          args: [],
          result: shape.nothing,
          cost: { fuel: 0 },
          segmentBound: true,
          start: () => {},
        } as never,
      },
      lifecycle,
    ),
  ).toThrow(HostError);
});
