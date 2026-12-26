import { expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import {
  explore,
  predict,
  restorePoints,
  type Input,
  type Stop,
} from '../src/schedule-model';

const pump = (until: Stop): Input => ({ kind: 'pump', until });
const A: Input = { kind: 'answer', member: 'A' };
const B: Input = { kind: 'answer', member: 'B' };

test('the bounds give 54 schedules, 22 states and 233 restore points', () => {
  const { schedules, states } = explore();
  expect(schedules).toHaveLength(54);
  expect(new Set(schedules.map(s => JSON.stringify(s))).size).toBe(54);
  expect(states).toBe(22);
  expect(Math.max(...schedules.map(s => s.length))).toBe(8);
  expect(schedules.flatMap(restorePoints)).toHaveLength(233);
});

test('start order decides replies held at `end`, and none is abandoned', () => {
  const o = predict([pump('after B'), B, A, pump('end')]);
  expect(o).toMatchObject({ it: 'A', targets: { A: 'A', B: 'unset' } });
  expect(o.pumps[1]).toEqual({
    started: [],
    ended: 'completed',
    late: [],
    abandoned: [],
  });
});

test('Pump order decides replies to a waiting Join, and the loser is late', () => {
  const o = predict([pump('end'), B, A, pump('end')]);
  expect(o).toMatchObject({ it: 'B', targets: { A: 'unset', B: 'B' } });
  expect(o.pumps[1]).toMatchObject({ late: ['A'], abandoned: ['A'] });
});

test('no restore point comes before a reply to an abandoned member', () => {
  const inputs = [pump('end'), A, pump('end'), B, pump('end')];
  expect(restorePoints(inputs)).toEqual([1, 2, 4]);
});

test('the model imports nothing', async () => {
  const file = new URL('../src/schedule-model.ts', import.meta.url);
  expect(await readFile(file, 'utf8')).not.toMatch(
    /^import\b|\bimport\(|\brequire\(|\bfrom '/m,
  );
});
