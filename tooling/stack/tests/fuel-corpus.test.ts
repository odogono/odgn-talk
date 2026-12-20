// Every blessed corpus Run checks the Fuel estimate (#1606): a completed Run
// of a Handler is charged at least its cheapest path and one dispatch; when
// nothing in the Handler depends on values, loops or uncounted calls, it is
// charged at most its dearest path and a dispatch per clause.
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { Glob } from 'bun';
import { loadScript, lowerTree } from '@northtalk/ts';
import {
  compileLibrary,
  linksOf,
  prepare,
  type Library,
} from '../../../impl/ts/src/library';
import {
  shapeOf,
  type OperationSpec,
  type Setup,
} from '../../../impl/ts/src/setup';
import {
  boundFuel,
  estimateFuel,
  type FuelBound,
  type FuelEstimate,
  type FuelObjects,
} from '../src/fuel';

type Case = Setup & {
  kind: string;
  libraries?: { name: string; source: string; version: string }[];
};
const corpus = join(import.meta.dir, '../../../corpus');
const terminal =
  /^run (\S+)\/\S+ outcome=(completed|errored) .*?handler=(\S+) .*?fuel=(\d+)/;

/** Each Script's estimates, or null if this loader can't load it. */
const estimatesOf = (dir: string, spec: Case) => {
  const read = (file: string) => readFileSync(join(dir, file), 'utf8');
  const available = new Map<string, Library>();
  try {
    for (const l of spec.libraries ?? []) {
      available.set(
        l.name,
        compileLibrary({ ...l, source: read(l.source) }, [
          ...available.values(),
        ]),
      );
    }
  } catch {
    return null;
  }
  const kinds = new Map(
    (spec.objectKinds ?? []).map(kind => [
      kind.name,
      new Map(
        (kind.props ?? []).map(prop => [
          prop.name,
          {
            fuel: prop.getCost?.fuel ?? 0,
            setFuel: prop.setCost?.fuel ?? 0,
            readOnly: prop.readOnly ?? false,
            ...(prop.shape ? { shape: shapeOf(prop.shape) } : {}),
          },
        ]),
      ),
    ]),
  );
  const out = new Map<
    string,
    { bounds: FuelBound[]; estimates: FuelEstimate[] }
  >();
  for (const s of spec.scripts ?? []) {
    // The case's own Operations, by Grant; a Standard Capability's are left
    // out, so a Script calling one may lower differently and is skipped below.
    const granted = new Map<string, OperationSpec[]>(
      Object.entries(s.grants ?? {}).map(([grant, g]) => [
        grant,
        (spec.operations ?? []).filter(
          op =>
            op.capability === (g.capability ?? grant) &&
            (g.ops === 'all' || g.ops.includes(op.name)),
        ),
      ]),
    );
    const grants = Object.fromEntries(
      [...granted].map(([grant, ops]) => [
        grant,
        Object.fromEntries(
          ops.map(op => [
            op.name,
            {
              args: (op.args ?? []).map(shapeOf),
              mode: op.mode,
              ...(op.command ? { command: true } : {}),
              ...(op.labels ? { labels: op.labels } : {}),
            },
          ]),
        ),
      ]),
    );
    const { checked, imports } = prepare(
      'script',
      s.name,
      read(s.source),
      available,
      Object.keys(s.objects ?? {}),
      grants,
    );
    if (!checked.ok || !checked.tree) {
      continue;
    }
    try {
      const unit = lowerTree(checked.tree, { name: s.name });
      const code = loadScript(unit, {}, linksOf(imports)) as never;
      // A `send` may be a Remote Send through the Script's `peer` Grant,
      // whose Operations cost what the case's [[standard]] table says.
      const peerCosts = spec.standard?.find(
        t => t.capability === 'peer',
      )?.costs;
      const peer = peerCosts
        ? Object.entries(s.grants ?? {}).find(
            ([grant, g]) => (g.capability ?? grant) === 'peer',
          )?.[0]
        : undefined;
      const declared = (grant: string, op: string) =>
        grant === peer
          ? peerCosts?.[op]?.fuel
          : granted.get(grant)?.find(o => o.name === op)?.cost?.fuel;
      const objects: FuelObjects = {
        kinds,
        elements: new Map(
          (spec.objectKinds ?? []).flatMap(({ name, elements: e }) =>
            e
              ? [
                  [
                    name,
                    {
                      at: e.atCost.fuel,
                      count: e.countCost.fuel,
                      find: e.findCost.fuel,
                    },
                  ] as const,
                ]
              : [],
          ),
        ),
        named: new Map(
          Object.entries(s.objects ?? {}).map(([name, ref]) => [
            name,
            ref.kind,
          ]),
        ),
        owner: s.owner?.kind,
      };
      out.set(s.name, {
        bounds: boundFuel(
          code,
          undefined,
          declared,
          (grant, op) => {
            const found = granted.get(grant)?.find(o => o.name === op);
            return found && (found.result ? shapeOf(found.result) : null);
          },
          peer,
          objects,
        ),
        estimates: estimateFuel(code, declared, peer, objects),
      });
    } catch {
      continue;
    }
  }
  return out;
};

test('blessed corpus Runs fall within their Handlers’ Fuel estimates and bounds', async () => {
  let lower = 0;
  let exact = 0;
  let bounded = 0;
  let errored = 0;
  const exclusions = new Set<string>();
  const failures = new Set<string>();
  const wrong: string[] = [];
  // Compare the same Scripts with their declared Host costs zeroed. The
  // property Handler catches Errors, so its numerical check uses estimates.
  const objectCases = new Map<string, number>();
  for await (const path of new Glob('**/case.toml').scan(corpus)) {
    const dir = dirname(join(corpus, path));
    const spec = Bun.TOML.parse(
      readFileSync(join(corpus, path), 'utf8'),
    ) as Case;
    const trace = join(dir, 'case.trace');
    // Estimates use the original sources, which a code change can replace.
    if (spec.kind !== 'trace' || !(await Bun.file(trace).exists())) {
      continue;
    }
    const lines = readFileSync(trace, 'utf8').split('\n');
    if (lines.some(l => /^> (reload|batch-reload|extend|restore)/.test(l))) {
      continue;
    }
    const units = estimatesOf(dir, spec);
    if (!units) {
      continue;
    }
    for (const line of lines) {
      const m = terminal.exec(line);
      const unit = m ? units.get(m[1]!) : undefined;
      const picked = (unit?.estimates ?? []).flatMap((e, i) =>
        e.kind === 'handler' && e.name === m![3] ? [i] : [],
      );
      const clauses = picked.map(i => unit!.estimates[i]!);
      if (!m || !clauses.length) {
        if (line.startsWith('run ') && line.includes(' outcome=errored ')) {
          const name = relative(corpus, dir);
          if (line.includes(' fallback=yes ')) {
            exclusions.add('fallback dispatch');
          } else if (line.includes(' fn=')) {
            exclusions.add('Function Value entry');
          } else if (name.startsWith('capabilities/standard-') && !unit) {
            exclusions.add('unloaded Standard Capability Script');
          } else {
            wrong.push(`Unattributed errored Run in ${name}: ${line}`);
          }
        }
        continue;
      }
      const fuel = Number(m[4]);
      const where = `${relative(corpus, dir)} ${m[1]}.${m[3]}`;
      if (m[2] === 'completed') {
        const min = Math.min(...clauses.map(c => c.min)) + clauses[0]!.clause;
        if (
          where === 'objects/properties lamp.go' ||
          where === 'objects/element-references board.look' ||
          where === 'objects/element-walks game.walk'
        ) {
          const baseline = estimatesOf(dir, {
            ...spec,
            objectKinds: spec.objectKinds?.map(kind => ({
              ...kind,
              props: kind.props?.map(prop => ({
                ...prop,
                setCost: { fuel: 0 },
              })),
              elements: kind.elements && {
                ...kind.elements,
                atCost: { fuel: 0 },
                countCost: { fuel: 0 },
                findCost: { fuel: 0 },
              },
            })),
          })!.get(m[1]!)!;
          const i = picked[0]!;
          const current = unit!.bounds[i]!;
          const zero = baseline.bounds[i]!;
          if (where === 'objects/properties lamp.go') {
            objectCases.set(
              where,
              clauses[0]!.max - baseline.estimates[i]!.max,
            );
          } else if (current.kind === 'bounded' && zero.kind === 'bounded') {
            objectCases.set(where, current.fuel - zero.fuel);
          }
        }
        if (where === 'libraries/errors meter.go') {
          // A caught failure completes. Check its lower estimate and
          // verify the unresolved catch search prevents a numeric bound.
          expect(lines.some(l => l.startsWith('raise meter/r1 '))).toBe(true);
          expect(unit!.bounds[picked[0]!]).toMatchObject({
            kind: 'unbounded',
            reasons: expect.arrayContaining([
              expect.objectContaining({ key: 'unwind' }),
            ]),
          });
          failures.add('caught');
        }
        lower++;
        if (fuel < min) {
          wrong.push(`${where}: ${fuel} < ${min}`);
        }
        if (clauses.every(c => !c.loops.length && !c.terms.length)) {
          const max = Math.max(
            ...clauses.map((c, i) => c.max + c.clause * (i + 1)),
          );
          exact++;
          if (fuel > max) {
            wrong.push(`${where}: ${fuel} > ${max}`);
          }
        }
      }
      // Under the default caps, which the corpus's values stay inside except
      // in limits/, whose cases build values past any cap on purpose.
      const bounds = picked.map(i => unit!.bounds[i]!);
      if (
        !where.startsWith('limits/') &&
        bounds.every(b => b.kind === 'bounded')
      ) {
        const most = Math.max(...bounds.map(b => b.fuel));
        if (m[2] === 'errored') {
          if (where === 'libraries/errors meter.leak') {
            failures.add('uncaught');
          }
          errored++;
        } else {
          bounded++;
        }
        if (fuel > most) {
          wrong.push(`${where}: ${fuel} > bound ${most}`);
        }
      }
    }
  }
  expect(Object.fromEntries(objectCases)).toEqual({
    'objects/properties lamp.go': 10,
    // Two Counts, nine positional selectors and three names at 2 Fuel.
    'objects/element-references board.look': 17,
    'objects/element-walks game.walk': 202,
  });
  expect(failures).toEqual(new Set(['caught', 'uncaught']));
  expect(exclusions.has('fallback dispatch')).toBe(true);
  expect(errored).toBeGreaterThanOrEqual(100);
  expect(wrong).toEqual([]);
  // Preserve coverage of completed Runs independently of errored Runs.
  expect(lower).toBeGreaterThanOrEqual(500);
  expect(exact).toBeGreaterThanOrEqual(60);
  expect(bounded).toBeGreaterThanOrEqual(250);
});
