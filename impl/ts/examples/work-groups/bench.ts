/* eslint-disable unicorn/consistent-function-scoping -- throwaway prototype (#2609) */
// PROTOTYPE (#2609): the cost of a shared pool per charge, as suspended Runs
// and Work Groups grow. Run with `bun examples/work-groups/bench.ts`.
import { createCore, defineCapability, nothing } from '../../src/index';
import { setScanPools, type TsGroup } from '../../src/group';

const core = createCore();
const forge = defineCapability('forge', {
  strike: { mode: 'immediate', cost: { fuel: 1 }, do: () => nothing },
});
const workloads = {
  // Each call is a separate pool check.
  calls: 'on go\n repeat 200 times\n ask forge to strike\n end repeat\nend go',
  // The fast loop checks the pool once per entry.
  loop: 'script variable n = 0\non go\n repeat 20000 times\n add 1 to n\n end repeat\nend go',
};
type Mode = 'none' | 'total' | 'scan';

const sample = (
  workload: keyof typeof workloads,
  mode: Mode,
  sleepers: number,
  groups: number,
) => {
  setScanPools(mode === 'scan');
  const g = core.newGroup({ name: 'bench' }) as unknown as TsGroup;
  const grants = { forge: forge.grant('all', undefined) };
  g.load({ name: 'sleeper', source: 'on go\n wait 3600 s\nend go' });
  g.load({ name: 'worker', source: workloads[workload], grants });
  const label = (i: number) => (mode === 'none' ? undefined : `g${i % groups}`);
  if (mode !== 'none') {
    for (let i = 0; i < groups; i++) {
      g.openWorkGroup(`g${i}`, { ceiling: 1e12 });
    }
  }
  for (let i = 0; i < sleepers; i++) {
    g.script('sleeper')!.deliver({ name: 'go', workGroup: label(i) });
  }
  g.pump(0n);
  const runs = 200;
  for (let i = 0; i < runs; i++) {
    g.script('worker')!.deliver({ name: 'go', workGroup: label(0) });
  }
  const start = performance.now();
  g.pump(0n);
  const ms = performance.now() - start;
  setScanPools(false);
  return ms;
};

const median = (xs: number[]) => xs.sort((a, b) => a - b)[xs.length >> 1]!;

// Interleaves the modes so drift and GC land on each alike.
const measure = (workload: keyof typeof workloads, n: number, g: number) => {
  const modes: Mode[] =
    n >= 1000 ? ['none', 'total'] : ['none', 'total', 'scan'];
  const times = new Map<Mode, number[]>(modes.map(m => [m, []]));
  for (const m of modes) {
    sample(workload, m, n, g);
  }
  for (let i = 0; i < 9; i++) {
    for (const m of modes) {
      if (m === 'scan' && i >= 3) {
        continue;
      }
      times.get(m)!.push(sample(workload, m, n, g));
    }
  }
  return Object.fromEntries([...times].map(([m, t]) => [m, median(t)]));
};

process.stdout.write(
  '| Workload | Suspended | Groups | none ms | total ms | total Δ | scan Δ |\n| --- | ---: | ---: | ---: | ---: | ---: | ---: |\n',
);
for (const workload of ['calls', 'loop'] as const) {
  for (const n of [10, 100, 1000]) {
    for (const g of [1, 10, 100]) {
      const t = measure(workload, n, g);
      const pct = (x: number | undefined) =>
        x === undefined
          ? 'not run'
          : `${(((x - t.none!) / t.none!) * 100).toFixed(0)}%`;
      process.stdout.write(
        `| ${workload} | ${n} | ${g} | ${t.none!.toFixed(1)} | ${t.total!.toFixed(1)} | ${pct(t.total)} | ${pct(t.scan)} |\n`,
      );
    }
  }
}
