import {
  RunAccountingTable,
  type AccountingCensus,
  type AccountedDelivery,
  type StartedDelivery,
} from '../src/run-accounting';
import { expect, test } from 'bun:test';

const host = (n: number): StartedDelivery => ({
  id: `d${n}`,
  from: null,
  reply: null,
  message: 'go',
  args: [],
});
const sent = (from: string, reply: string | null = null): StartedDelivery => ({
  id: null,
  from,
  reply,
  message: 'go',
  args: [],
});
const census = (
  fuel: Record<string, number> = {},
  queued: Record<string, number> = {},
): AccountingCensus => ({
  fuel: new Map(Object.entries(fuel)),
  queued: new Map(Object.entries(queued)),
});
const kinds = (t: RunAccountingTable, c: AccountingCensus) =>
  t.flush(c).map(r => `${r.kind} ${'run' in r ? r.run : r.rootDelivery}`);

test('a message inherits its sending Run’s root, and a call’s reply names the call', () => {
  const t = new RunAccountingTable();
  t.startRun(host(1), 's', 's/r1', 0);
  expect(t.ancestryOf(sent('s/r1'))).toEqual({
    rootDelivery: 'd1',
    parentRun: 's/r1',
  });
  const reply = sent('s/r1.c2', 's/r1.c2');
  expect(t.startRun(reply, 't', 't/r1', 0)).toMatchObject({
    kind: 'run started',
    rootDelivery: 'd1',
    parentRun: 's/r1',
    parentCall: 's/r1.c2',
    selector: 'go',
  });
  expect(() => t.ancestryOf(sent('x/r9'))).toThrow(
    'missing accounting parent x/r9',
  );
});

test('a root goes once it has no live Runs and no queued messages', () => {
  const t = new RunAccountingTable();
  t.startRun(host(1), 's', 's/r1', 0);
  expect(kinds(t, census({ 's/r1': 3 }, { d1: 1 }))).toEqual([
    'run accounting s/r1',
    'causal work d1',
  ]);
  // Nothing changed, so nothing is reported.
  expect(kinds(t, census({ 's/r1': 3 }, { d1: 1 }))).toEqual([]);
  t.endRun(host(1), 's/r1', 5, 'terminal');
  expect(kinds(t, census())).toEqual(['run accounting s/r1', 'causal work d1']);
  expect(t.changedRoots(census())).toEqual([]);
  expect(kinds(t, census())).toEqual([]);
  expect(t.savedRow('s/r1')).toBeUndefined();
  // The finished root went: met again, it is new, so the next tail reports it.
  t.ancestryOf(host(1));
  expect(t.changedRoots(census())).toEqual([1]);
});

test('changedRoots names exactly the roots the next tail reports', () => {
  const t = new RunAccountingTable();
  const steps: [() => void, AccountingCensus][] = [
    [() => t.startRun(host(1), 's', 's/r1', 0), census({ 's/r1': 0 })],
    [
      () => t.startRun(host(2), 's', 's/r2', 0),
      census({ 's/r1': 0, 's/r2': 0 }),
    ],
    // A charge to one Run, and a message queued under the other's root.
    [() => {}, census({ 's/r1': 4, 's/r2': 0 }, { d2: 1 })],
    [() => t.dropDelivery(sent('s/r2')), census({ 's/r1': 4, 's/r2': 0 })],
    [
      () => t.endRun(host(1), 's/r1', 6, 'discarded', 'stop'),
      census({ 's/r2': 0 }),
    ],
    [() => {}, census({ 's/r2': 0 })],
  ];
  for (const [act, c] of steps) {
    act();
    const predicted = t.changedRoots(c);
    const reported = t
      .flush(c)
      .flatMap(r =>
        r.kind === 'causal work' ? [Number(r.rootDelivery.slice(1))] : [],
      );
    expect(reported).toEqual(predicted);
  }
});

test('a root’s discards outlive its eviction and come back with a restore', () => {
  const t = new RunAccountingTable();
  t.startRun(host(1), 's', 's/r1', 0);
  const queued: AccountedDelivery = sent('s/r1');
  t.dropDelivery(queued);
  t.dropDelivery(queued);
  t.endRun(host(1), 's/r1', 2, 'terminal');
  expect(t.flush(census()).at(-1)).toMatchObject({
    kind: 'causal work',
    discardedMessages: 2,
  });
  // The root is gone, but a save still holds its lifetime count.
  const save = t.exportSave(census());
  expect(save.discards).toEqual([{ root: 1, discarded: 2 }]);

  const restored = new RunAccountingTable();
  restored.importSave(save);
  restored.restoreRun(host(1), 's', 's/r1', 1, 2);
  expect(restored.flush(census({ 's/r1': 2 })).at(-1)).toMatchObject({
    kind: 'causal work',
    rootDelivery: 'd1',
    discardedMessages: 2,
  });
});

test('a restore reports every live Run and root afresh, and continues Run order', () => {
  const t = new RunAccountingTable();
  t.importSave({ runOrder: 7, discards: [] });
  t.restoreRun(host(3), 's', 's/r1', 7, 9);
  expect(t.flush(census({ 's/r1': 9 }))).toMatchObject([
    { kind: 'run accounting', run: 's/r1', fuel: 9, state: 'live' },
    { kind: 'causal work', rootDelivery: 'd3', liveRuns: 1 },
  ]);
  expect(t.flush(census({ 's/r1': 9 }))).toEqual([]);
  t.resetReported();
  expect(t.changedRoots(census({ 's/r1': 9 }))).toEqual([3]);
  expect(kinds(t, census({ 's/r1': 9 }))).toEqual([
    'run accounting s/r1',
    'causal work d3',
  ]);
  t.startRun(host(4), 's', 's/r2', 0);
  expect(t.savedRow('s/r2')).toEqual({ order: 8, reportedFuel: undefined });
});
