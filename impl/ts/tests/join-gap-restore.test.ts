// Saves made while a Fuel Slice holds a Run between a Join's error and the end
// of its catch. Before #2659 one Core kept the Join in such a save, and either
// Core must still restore it (ADR 0144).
import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import {
  type Call,
  type Core,
  createCore,
  defineCapability,
  shape,
  text,
} from '../src/index';
import { createCore as wasmCore } from '../src/wasm/index';
import { artifact } from './reactor-artifact';
import { editSave, recordsOf } from './save-edit';

const wasm = existsSync(artifact)
  ? new Uint8Array(readFileSync(artifact))
  : undefined;

const bodyError = `on go
  try
    try
      wait for all
        ask stock to check "A" and wait
        ask stock to check "B" and wait
        throw {code: "body"}
      end wait
    finally
      put 1 into x
      put 2 into x
    end try
  catch {code: c}
    wait for all
      ask stock to check "C" and wait
    end wait
    return c
  end try
end go`;

const raceError = `on go
  try
    wait for first of
      ask stock to check "A" and wait
      ask stock to check "B" and wait
    end wait
  catch {code: "other"}
    return "other"
  catch {code: c}
    return c
  end try
end go`;

const stock = (calls: Call<unknown>[]) =>
  defineCapability('stock', {
    check: {
      mode: 'suspending',
      args: [shape.text],
      result: shape.number,
      cost: { fuel: 1 },
      start: call => {
        calls.push(call);
      },
    },
  }).grant('all', undefined);

/** A TS Group with `source` running, and the calls it has made. */
const start = (source: string) => {
  const calls: Call<unknown>[] = [];
  const g = createCore().newGroup({ name: 'g' });
  g.load({ name: 's', source, grants: { stock: stock(calls) } }).deliver({
    name: 'go',
  });
  return { calls, g };
};

/** Pumps one Fuel at a time until a record starts with `until`. */
const pumpTo = (source: string, until: string) => {
  const trace: string[] = [];
  const g = createCore().newGroup({ name: 'g', trace: l => trace.push(l) });
  g.load({ name: 's', source, grants: { stock: stock([]) } }).deliver({
    name: 'go',
  });
  while (!trace.some(l => l.startsWith(until))) {
    g.pump(0n, { fuelSlice: 1 });
  }
  return g.save();
};

/** `gap` with the Join, calls and waits an earlier save of its Run held. */
const keepJoin = (gap: Uint8Array, earlier: Uint8Array, settled: boolean) => {
  const from = recordsOf(earlier).records;
  return editSave(gap, r => {
    // Argument texts would shift the save's text table, and adopting a call
    // doesn't read them.
    r.calls = from.calls.map(c => ({ ...c, args: [] }));
    const join = from.runs[0]!.join!;
    r.runs[0]!.join = settled
      ? {
          ...join,
          members: join.members.map((m, i) => ({
            ...m,
            pending: undefined,
            cut: i > 0,
          })),
        }
      : join;
    r.waits = settled ? [] : from.waits;
  });
};

/** Restores `bytes`, adopts its pending calls and pumps once. */
const resume = (core: Core, bytes: Uint8Array) => {
  const trace: string[] = [];
  const grant = stock([]);
  const { group, result } = core.restore(bytes, {
    name: 'g',
    trace: l => trace.push(l),
    grants: () => grant,
    libraries: [],
    resolve: () => undefined,
    onMismatch: 'reject',
  });
  for (const p of result.pending) {
    group.settle(p.id, { adopt: true });
  }
  group.pump(0n);
  return trace
    .filter(l => /^(abandon|call|raise|run) /.test(l))
    .map(l => l.replace(/ (delivery|args)=.*/, ''));
};

for (const backend of ['native', 'wasm']) {
  const make = async (): Promise<Core> =>
    backend === 'native' ? createCore() : wasmCore({ wasm: wasm! });
  describe.skipIf(backend === 'wasm' && !wasm)(backend, () => {
    test("abandons the open Join an older TS save kept past its body's error", async () => {
      // Abandoned, with the `finally` block still to run.
      const gap = pumpTo(bodyError, 'abandon s/r1.c2');
      const old = keepJoin(gap, pumpTo(bodyError, 'call s/r1.c2'), false);
      expect(resume(await make(), old)).toEqual([
        'abandon s/r1.c1',
        'abandon s/r1.c2',
        'call s/r1.c3 op=stock.check',
      ]);
    });

    test('abandons only the cut members of an older Zig save', async () => {
      const { calls, g } = start(raceError);
      g.pump(0n);
      const waiting = g.save();
      calls[0]!.answer(text('bad'));
      g.pump(0n, { fuelSlice: 1 });
      const old = keepJoin(g.save(), waiting, true);
      expect(resume(await make(), old)).toEqual([
        'abandon s/r1.c2',
        'run s/r1 outcome=completed',
      ]);
    });
  });
}
