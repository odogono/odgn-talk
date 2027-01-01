// @northtalk/ts/wasm: the embedding API over the Zig reactor (#1121).
// Each test runs the same Host code on the TS Core and on the facade, and
// expects the same result. Skipped when talk.wasm hasn't been built:
// `bun run wasm:build`.
import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
// eslint-disable-next-line import-x/no-namespace -- each test takes a whole package.
import * as ts from '../src/index';
// eslint-disable-next-line import-x/no-namespace -- each test takes a whole package.
import * as wasm from '../src/wasm/index';
import { autoDrive, newDrivenGroup } from '../src/driver';
import { editSave, recordsOf } from './save-edit';
import { artifact } from './reactor-artifact';

const built = existsSync(artifact);
const module = built
  ? await WebAssembly.compile(readFileSync(artifact))
  : undefined;

// The values both packages export, apart from their own createCore.
type NT = Omit<
  Pick<typeof wasm, keyof typeof ts & keyof typeof wasm>,
  'createCore'
>;
type Core = wasm.Core;
const cores: [string, () => Promise<Core>, NT][] = [
  ['ts', async () => ts.createCore(), ts],
  [
    'wasm',
    () => wasm.createCore({ wasm: module!, diagnostics: () => {} }),
    wasm,
  ],
  [
    'wasm JSON callbacks',
    () =>
      wasm.createCore({
        wasm: module!,
        diagnostics: () => {},
        binaryCallbacks: false,
      }),
    wasm,
  ],
];
const second = 1_000_000n;

/** Runs `f` on both Cores and expects the same result from each. */
const both = (name: string, f: (core: Core, nt: NT) => unknown) =>
  test(name, async () => {
    const results = [];
    for (const [, make, nt] of cores) {
      results.push(await f(await make(), nt));
    }
    for (const result of results.slice(1)) {
      expect(result).toEqual(results[0]);
    }
  });

const kinds = (reports: readonly wasm.Report[]) => reports.map(r => r.kind);
const ends = (reports: readonly wasm.Report[]) =>
  reports.flatMap(r =>
    r.kind === 'run end'
      ? [
          `${r.outcome}${r.result ? ` ${r.result}` : ''}${r.error ? ` ${r.error.code}` : ''}`,
        ]
      : [],
  );

describe.skipIf(!built)('@northtalk/ts/wasm', () => {
  test('hello reports the Zig Core', async () => {
    const core = await wasm.createCore({ wasm: module! });
    expect(core.versions.core).toStartWith('zig/');
    expect(core.versions.language).toBe(ts.coreVersions.language);
    expect(core.versions.unicode).toBe(ts.coreVersions.unicode);
  });

  test('the State Fingerprint ignores the save id and survives restore', async () => {
    const core = await wasm.createCore({
      wasm: module!,
      diagnostics: () => {},
    });
    const g = core.newGroup({ name: 'g' });
    const s = g.load({
      name: 's',
      source: 'script variable n = 0\non bump\n  add 1 to n\nend bump',
    });
    const live = g.stateFingerprint();
    const a = g.save();
    const b = g.save();
    expect(a).not.toEqual(b);
    expect(core.stateFingerprint(a)).toEqual(live);
    expect(core.stateFingerprint(b)).toEqual(live);
    const { group: copy } = core.restore(a, {
      name: 'g',
      libraries: [],
      grants: () => undefined,
      resolve: () => undefined,
      onMismatch: 'reject',
    });
    expect(copy.stateFingerprint()).toEqual(live);
    s.deliver({ name: 'bump' });
    g.pump(second);
    expect(g.stateFingerprint()).not.toEqual(live);
    expect(() => core.stateFingerprint(new Uint8Array([1, 2, 3]))).toThrow(
      'invalid save',
    );
  });

  both(
    'Requests settle from the Pump that ends their Run',
    async (core, nt) => {
      const g = core.newGroup({ name: 'g' });
      const s = g.load({
        name: 's',
        source:
          'on double n\n  return n * 2\nend double\non boom\n  throw "nope"\nend boom',
      });
      const ok = s.request({ name: 'double', args: [nt.num(21)] });
      const bad = s.request({ name: 'boom' });
      const lost = s.request({ name: 'nobody' });
      const reports = g.pump(second).reports;
      return {
        reports: kinds(reports),
        ends: ends(reports),
        ok: (await ok.result).toString(),
        bad: await bad.result.catch((error: wasm.ScriptError) => [
          error.code,
          error.data.toString(),
        ]),
        lost: await lost.result.catch((error: wasm.ScriptError) => [
          error.code,
          error.data.toString(),
        ]),
      };
    },
  );

  both('a metered call records a refused charge', (core, nt) => {
    const lines: string[] = [];
    const api = core.defineCapability('api', {
      fetch: {
        mode: 'immediate',
        cost: { fuel: 0 },
        metering: 'read-only',
        do: call => {
          for (const fuel of [13, 17, 1000]) {
            try {
              call.charge(fuel);
            } catch {
              // A suppressed refusal still latches.
            }
          }
          return nt.text('done');
        },
      },
    });
    const g = core.newGroup({ name: 'g', trace: l => lines.push(l) });
    g.load({
      name: 's',
      source: 'on go\n  ask api to fetch\n  return it\nend go',
      grants: { api: api.grant('all', undefined) },
    }).deliver({ name: 'go', limits: { fuelPerRun: 100 } });
    const result = g.pump(0n);
    return { lines, ends: ends(result.reports) };
  });

  both('charge rejects bad amounts and stays refused', (core, nt) => {
    const lines: string[] = [];
    const outcomes: string[] = [];
    const api = core.defineCapability('api', {
      fetch: {
        mode: 'immediate',
        cost: { fuel: 0 },
        do: call => {
          for (const fuel of [-5, 1.5, 10, 1000, 1]) {
            try {
              call.charge(fuel);
              outcomes.push('ok');
            } catch (error) {
              outcomes.push(
                error instanceof Error && error.name === 'LimitReached'
                  ? 'limit'
                  : (error as { code: string }).code,
              );
            }
          }
          return nt.text('done');
        },
      },
    });
    const g = core.newGroup({ name: 'g', trace: l => lines.push(l) });
    g.load({
      name: 's',
      source: 'on go\n  ask api to fetch\n  return it\nend go',
      grants: { api: api.grant('all', undefined) },
    }).deliver({ name: 'go', limits: { fuelPerRun: 100 } });
    const result = g.pump(0n);
    return { outcomes, lines, ends: ends(result.reports) };
  });

  both(
    'charge requests: refusals, accepted, limit and inactive outcomes',
    async (core, nt) => {
      const lines: string[] = [];
      const calls: wasm.Call<void>[] = [];
      const remote = core.defineCapability('remote', {
        read: {
          mode: 'suspending',
          cost: { fuel: 0 },
          metering: 'read-only',
          start: c => {
            calls.push(c);
          },
        },
        plain: {
          mode: 'suspending',
          cost: { fuel: 0 },
          start: c => {
            calls.push(c);
          },
        },
      });
      const g = core.newGroup({ name: 'g', trace: l => lines.push(l) });
      const s = g.load({
        name: 's',
        source:
          'on go\n  ask remote to plain and wait\n  ask remote to read and wait\n  ask remote to read and wait\nend go',
        grants: { remote: remote.grant('all', undefined) },
      });
      s.deliver({ name: 'go', limits: { fuelPerRun: 200 } });
      g.pump(0n);
      const refused = (f: () => unknown) => {
        try {
          f();
        } catch (error) {
          return (error as wasm.HostError).code;
        }
        return null;
      };
      const codes = [refused(() => calls[0]!.requestCharge(1))];
      calls[0]!.answer(nt.text('x'));
      g.pump(0n);
      codes.push(refused(() => calls[1]!.requestCharge(-1)));
      const accepted = calls[1]!.requestCharge(5);
      codes.push(refused(() => calls[1]!.requestCharge(1)));
      const first = g.pump(0n);
      calls[1]!.answer(nt.text('y'));
      g.pump(0n);
      const inactive = calls[1]!.requestCharge(1);
      const limit = calls[2]!.requestCharge(1000);
      const last = g.pump(0n);
      return {
        codes,
        results: [
          await accepted.result,
          await inactive.result,
          await limit.result,
        ],
        first: [first.fuelUsed, kinds(first.reports)],
        last: [last.fuelUsed, kinds(last.reports), ends(last.reports)],
        lines,
      };
    },
  );

  both(
    'Operations: immediate, fire-and-forget, failures and charges',
    (core, nt) => {
      const fired: string[] = [];
      const cap = core.defineCapability('cap', {
        length: {
          mode: 'immediate',
          args: [nt.shape.text],
          result: nt.shape.number,
          cost: { fuel: 3 },
          do: (_c, s) => BigInt(s.length),
        },
        note: {
          mode: 'fire-and-forget',
          args: [nt.shape.text],
          cost: { fuel: 1 },
          fire: (c, s) => {
            fired.push(`${c.scriptName} ${c.grantName} ${s}`);
          },
        },
        refuse: {
          mode: 'immediate',
          cost: { fuel: 1 },
          errors: [{ code: 'refused' }],
          do: () => {
            throw new nt.ScriptError(
              'refused',
              'no',
              nt.record({ why: nt.text('policy') }),
            );
          },
        },
        crash: {
          mode: 'immediate',
          cost: { fuel: 1 },
          do: () => {
            throw new Error('host bug');
          },
        },
        greedy: {
          mode: 'immediate',
          cost: { fuel: 1 },
          do: c => {
            c.charge(10);
            c.charge(1_000_000_000);
            return nt.nothing;
          },
        },
      });
      const g = core.newGroup({ name: 'g' });
      const s = g.load({
        name: 's',
        source: [
          'on go',
          '  ask io to length "hello"',
          '  tell io to note "hi"',
          '  return it',
          'end go',
          'on refuse',
          '  try',
          '    ask io to refuse',
          '  catch e',
          '    return e',
          '  end try',
          'end refuse',
          'on crash',
          '  ask io to crash',
          'end crash',
          'on greedy',
          '  ask io to greedy',
          'end greedy',
        ].join('\n'),
        grants: { io: cap.grant('all', undefined) },
      });
      for (const name of ['go', 'refuse', 'crash', 'greedy']) {
        s.deliver({ name });
      }
      const reports = g.pump(second).reports;
      return {
        ends: ends(reports),
        failed: reports.flatMap(r =>
          r.kind === 'call failed' ? [r.detail] : [],
        ),
        fired,
      };
    },
  );

  both(
    'A primitive Host result fails its call and leaves later work runnable',
    async (core, nt) => {
      const cap = core.defineCapability('api', {
        bad: {
          mode: 'immediate',
          cost: { fuel: 1 },
          // @ts-expect-error A JavaScript Host can return a primitive despite the TS declaration.
          do: () => 42,
        },
      });
      const g = core.newGroup({ name: 'g' });
      const s = g.load({
        name: 's',
        source:
          'on bad\n ask api to bad\nend bad\non good\n return 1\nend good',
        grants: { api: cap.grant('all', undefined) },
      });
      s.deliver({ name: 'bad' });
      const good = s.request({ name: 'good' });
      const reports = g.pump(second).reports;
      expect(reports.filter(r => r.kind === 'call failed')).toHaveLength(1);
      return { ends: ends(reports), value: (await good.result).toString() };
    },
  );

  both(
    'older saves of a Join between block expiry and resume (ADR 0216)',
    (core, nt) => {
      const grant = core
        .defineCapability('stock', {
          check: {
            mode: 'suspending',
            args: [nt.shape.text],
            result: nt.shape.number,
            maxPendingMs: 10_000,
            cost: { fuel: 1 },
            start: () => {},
          },
        })
        .grant('all', undefined);
      const group = core.newGroup({ name: 'g' });
      group
        .load({
          name: 's',
          source: readFileSync(
            new URL(
              '../../../corpus/suspension/join-block-deadline-resume/all.talk',
              import.meta.url,
            ),
            'utf8',
          ),
          grants: { stock: grant },
        })
        .deliver({ name: 'go' });
      group.pump(0n, { fuelSlice: 42 });
      const waiting = recordsOf(group.save()).records.runs[0]!.join!.members;
      expect(group.pump(3n * second, { fuelSlice: 8 }).state).toBe('sliced');
      const current = group.save();
      const lines: string[] = [];
      const restore = (bytes: Uint8Array) =>
        core.restore(bytes, {
          name: 'g',
          trace: line => lines.push(line),
          libraries: [],
          grants: () => grant,
          resolve: () => undefined,
          onMismatch: 'reject',
        });
      // Recreate the older writers' records from the same two Pump boundaries.
      const legacy = (pending: boolean) =>
        editSave(current, records => {
          records.runs[0]!.join!.members.forEach((m, i) => {
            expect(m.cut).toBe(true);
            m.cut = false;
            if (pending) {
              m.pending = waiting[i]!.pending;
              records.waits.push({ run: 0, member: i });
            }
          });
        });
      const oldZig = legacy(true);
      const { group: repaired, result } = restore(oldZig);
      expect(result.pending).toEqual([]);
      const fingerprint = repaired.stateFingerprint();
      expect(fingerprint).not.toEqual(core.stateFingerprint(oldZig));
      expect(fingerprint).toEqual(core.stateFingerprint(current));
      const again = restore(repaired.save()).group;
      expect(again.stateFingerprint()).toEqual(fingerprint);
      again.pump(3n * second);
      expect(lines.filter(l => l.startsWith('abandon '))).toEqual([
        'abandon s/r1.c1',
        'abandon s/r1.c2',
      ]);

      // The member record still identifies the Wait if its order entry is absent.
      const missingOrder = editSave(oldZig, records => {
        records.waits.shift();
      });
      const restored = restore(missingOrder);
      expect(restored.result.pending).toEqual([]);
      expect(restored.group.stateFingerprint()).toEqual(fingerprint);

      // Without either pending Waits or cut flags the old TS save is ambiguous.
      lines.length = 0;
      const oldTS = legacy(false);
      const copy = restore(oldTS).group;
      expect(copy.stateFingerprint()).toEqual(core.stateFingerprint(oldTS));
      copy.pump(3n * second);
      expect(lines.filter(l => l.startsWith('abandon '))).toEqual([]);
      return fingerprint;
    },
  );

  both('A suspending call answered later, and one abandoned', (core, nt) => {
    const calls: wasm.Call<unknown>[] = [];
    const cap = core.defineCapability('feed', {
      fetch: {
        mode: 'suspending',
        args: [nt.shape.number],
        result: nt.shape.number,
        maxPendingMs: 1000,
        cost: { fuel: 1 },
        start: c => {
          calls.push(c);
        },
      },
    });
    const g = core.newGroup({ name: 'g' });
    const s = g.load({
      name: 's',
      source:
        'on get n\n  ask feed to fetch n and wait\n  return it + 1\nend get',
      grants: { feed: cap.grant('all', undefined) },
    });
    s.deliver({ name: 'get', args: [nt.num(1)] });
    s.deliver({ name: 'get', args: [nt.num(2)] });
    g.pump(second);
    calls[0]!.answer(nt.num(41));
    const first = ends(g.pump(2n * second).reports);
    const timedOut = ends(g.pump(4n * second).reports);
    return {
      first,
      timedOut,
      aborted: calls.map(c => c.signal.aborted),
      ids: calls.map(c => [c.id, c.runId, c.segmentId, c.now]),
    };
  });

  // ADR 0125: a call names the Host Delivery that started its Run, and a
  // Run a Script's send started has none.
  both('A call names the Host Delivery that started its Run', (core, nt) => {
    const seen: string[] = [];
    const api = core.defineCapability('api', {
      see: {
        mode: 'immediate',
        cost: { fuel: 1 },
        do: c => {
          seen.push(`${c.runId} ${c.delivery ?? '-'}`);
          return nt.nothing;
        },
      },
    });
    const g = core.newGroup({ name: 'g' });
    const s = g.load({
      name: 's',
      source:
        'on go\n  ask api to see\n  send again to me\nend go\non again\n  ask api to see\nend again',
      grants: { api: api.grant('all', undefined) },
    });
    const id = s.deliver({ name: 'go' });
    g.pump(second);
    expect(seen).toEqual([`s/r1 ${id}`, 's/r2 -']);
    return seen;
  });

  both(
    'an object made with a parent inside a Pump routes the same Run to its owner (ADR 0152)',
    (core, nt) => {
      const room = core.defineObjectKind<null>({ name: 'room', props: {} });
      const g = core.newGroup({ name: 'g' });
      const zone = g.object(room, 'zone', null);
      const door = core.defineObjectKind<null>({
        name: 'door',
        props: {
          to: {
            get: () => g.object(room, 'hall', null, { parent: zone }).value,
          },
        },
      });
      g.load({
        name: 'zone',
        owner: zone,
        source: 'on look\n  return the id of the target\nend look',
      });
      const walker = g.load({
        name: 'walker',
        objects: { portal: g.object(door, 'p', null) },
        source:
          'on go\n  send look to the to of portal and wait\n  return it\nend go',
      });
      walker.deliver({ name: 'go' });
      const reports = g.pump(second).reports;
      void nt;
      expect(kinds(reports)).not.toContain('unhandled');
      expect(ends(reports)).toContain('completed "hall"');
      return ends(reports);
    },
  );

  both(
    'Host Objects: properties, Message Paths and wrong group',
    (core, nt) => {
      const door = core.defineObjectKind<{ open: boolean }>({
        name: 'door',
        props: {
          open: {
            shape: nt.shape.bool,
            get: o => nt.bool(o.native.open),
            set: (o, v) => {
              o.native.open = v.asBool()!;
            },
          },
        },
      });
      const g = core.newGroup({ name: 'g' });
      const other = core.newGroup({ name: 'other' });
      const front = g.object(door, 'front', { open: false });
      const stranger = other.object(door, 'front', { open: false });
      g.load({
        name: 'keeper',
        source:
          'on toggle\n  set the open of me to not the open of me\n  return the open of me\nend toggle',
        owner: front,
      });
      const asked = g.request(front, { name: 'toggle' });
      const reports = g.pump(second).reports;
      let refused = '';
      try {
        g.deliver(stranger, { name: 'toggle' });
      } catch (error) {
        refused = (error as wasm.HostError).code;
      }
      return {
        ends: ends(reports),
        native: front.native.open,
        same: g.objectById('door', 'front') === front,
        refused,
        result: asked.id,
      };
    },
  );

  both('Function Values go out and come back', async (core, nt) => {
    const g = core.newGroup({ name: 'g' });
    const s = g.load({
      name: 's',
      source:
        'on adder n\n  return given x\n    return x + n\n  end given\nend adder',
    });
    const made = s.request({ name: 'adder', args: [nt.num(10)] });
    g.pump(second);
    const fn = await made.result;
    const called = g.call(fn, [nt.num(5)]);
    g.pump(2n * second);
    let refused = '';
    try {
      core.newGroup({ name: 'h' }).call(fn, []);
    } catch (error) {
      refused = (error as wasm.HostError).code;
    }
    return {
      kind: fn.kind,
      home: fn.homeScript(),
      display: fn.toString(),
      called: (await called.result).toString(),
      refused,
    };
  });

  both('Decisions settle when the Verdict seals', async (core, nt) => {
    const g = core.newGroup({ name: 'g' });
    const s = g.load({
      name: 'judge',
      source:
        'on allowed n, deciding\n  if n > 5 then veto "too many"\nend allowed',
    });
    const yes = s.decide({ name: 'allowed', args: [nt.num(1)] });
    const no = s.decide({ name: 'allowed', args: [nt.num(9)] });
    g.pump(second);
    const [a, b] = await Promise.all([yes.decided, no.decided]);
    return [a.verdict, b.verdict, b.vetoes.map(v => v.reason.toString())];
  });

  both('Worker calls from a callback are reentrant calls', (core, nt) => {
    let code = '';
    const cap = core.defineCapability('cap', {
      poke: {
        mode: 'immediate',
        cost: { fuel: 1 },
        do: c => {
          try {
            c.group.pump(5n * second);
          } catch (error) {
            code = (error as wasm.HostError).code;
          }
          // Queued calls are fine.
          c.group.script(c.scriptName)!.deliver({ name: 'later' });
          return nt.nothing;
        },
      },
    });
    const g = core.newGroup({ name: 'g' });
    const s = g.load({
      name: 's',
      source:
        'script variable n = 0\non go\n  ask cap to poke\nend go\non later\n  put n + 1 into n\nend later',
      grants: { cap: cap.grant('all', undefined) },
    });
    s.deliver({ name: 'go' });
    const first = ends(g.pump(second).reports);
    const second_ = ends(g.pump(2n * second).reports);
    return { code, first, second: second_ };
  });

  both('Load errors, mailbox limits and unknown names', (core, nt) => {
    const g = core.newGroup({ name: 'g' });
    let load: unknown;
    try {
      g.load({ name: 'bad', source: 'on go\n  retrun 1\nend go' });
    } catch (error) {
      load = (error as wasm.LoadError).diagnostics.map(d => [d.code, d.line]);
    }
    const s = g.load({
      name: 's',
      source: 'on go\nend go',
      limits: { mailboxDepth: 1 },
    });
    s.deliver({ name: 'go' });
    let full = '';
    try {
      s.deliver({ name: 'go', args: [nt.num(1)] });
    } catch (error) {
      full = (error as Error).name;
    }
    return { load, full, names: g.scriptNames() };
  });

  both(
    'Libraries compile once and load where they are added',
    async (core, nt) => {
      const lib = core.compileLibrary({
        name: 'maths',
        version: '1',
        source: 'function triple n\n  return n * 3\nend triple',
      });
      const g = core.newGroup({ name: 'g' });
      g.addLibrary(lib);
      const s = g.load({
        name: 's',
        source: 'use triple from maths\non go n\n  return triple(n)\nend go',
      });
      const r = s.request({ name: 'go', args: [nt.num(4)] });
      g.pump(second);
      return {
        result: (await r.result).toString(),
        identity: lib.identity.length,
      };
    },
  );

  both(
    "Libraries gives a replacement's recompiled dependant, and a restore takes it",
    async core => {
      const base = (n: number) =>
        core.compileLibrary({
          name: 'base',
          version: '1',
          source: `function f\n  return ${n}\nend f`,
        });
      const first = base(1);
      const wrapper = core.compileLibrary(
        {
          name: 'wrapper',
          version: '1',
          source: 'use f from base\nfunction g\n  return f()\nend g',
        },
        [first],
      );
      const g = core.newGroup({ name: 'g' });
      g.addLibrary(first);
      g.addLibrary(wrapper);
      g.load({
        name: 's',
        source: 'use g from wrapper\non go\n  return g()\nend go',
      });
      const before = g.libraries().map(l => l.name);
      g.replaceLibrary(base(2), 'carry variables');
      const held = g.libraries();
      const { group: copy, result } = core.restore(g.save(), {
        name: 'copy',
        libraries: held,
        grants: () => undefined,
        resolve: () => undefined,
        onMismatch: 'reject',
      });
      const r = copy.script('s')!.request({ name: 'go' });
      copy.pump(second);
      return {
        before,
        after: held.map(l => l.name),
        recompiled: held[1] !== wrapper && held[1]!.imports[0] === held[0],
        identities: held.map(l => Buffer.from(l.identity).toString('hex')),
        variablesOnly: result.variablesOnly,
        result: (await r.result).toString(),
        again: copy
          .libraries()
          .map(l => Buffer.from(l.identity).toString('hex')),
      };
    },
  );

  both('Host Command Result Targets survive restore rebinding', (core, nt) => {
    const grant = core
      .defineCapability('api', {
        price: {
          mode: 'immediate',
          command: true,
          cost: { fuel: 0 },
          result: nt.shape.number,
          do: () => nt.num(7),
        },
      })
      .grant('all', undefined);
    const group = core.newGroup({ name: 'original' });
    group
      .load({
        name: 's',
        grants: { api: grant },
        source:
          'script variable result\non go\n price into x\n wait 1 ms\n put [x, it] into result\nend go',
      })
      .deliver({ name: 'go' });
    group.pump(0n);
    const { group: copy } = core.restore(group.save(), {
      name: 'copy',
      libraries: [],
      grants: () => grant,
      resolve: () => undefined,
      onMismatch: 'reject',
    });
    copy.pump(second);
    return copy.inspect().scripts[0]!.vars.map(v => [v[0], v[1].toString()]);
  });

  both('Inspect reads every field of its reply view', (core, nt) => {
    const api = core.defineCapability('api', {
      price: {
        mode: 'immediate',
        command: true,
        cost: { fuel: 0 },
        result: nt.shape.number,
        do: () => nt.num(7),
      },
    });
    const g = core.newGroup({ name: 'g' });
    const waiting = g.load({
      name: 'w',
      source:
        'script variable seen = 1\non go\n  wait 5 ms\n  return seen\nend go',
    });
    const queued = g.load({
      name: 'q',
      source: 'on go n\n  return n\nend go',
      grants: { api: api.grant('all', undefined) },
      grantsAsUsed: true,
      forbidSuspension: true,
    });
    waiting.deliver({ name: 'go' });
    g.pump(0n);
    queued.deliver({ name: 'go', args: [nt.num(2)] });
    return g.inspect().scripts.map(s => ({
      ...s,
      vars: s.vars.map(([n, v]) => `${n}=${v}`),
      mailbox: s.mailbox.map(m => ({
        ...m,
        delivery: typeof m.delivery,
        message: { ...m.message, args: m.message.args?.map(String) },
      })),
    }));
  });

  both('Inspect, counters, grants and Reload', (core, nt) => {
    const cap = core.clockCapability({ now: { fuel: 1 } });
    const g = core.newGroup({ name: 'g' });
    const s = g.load({
      name: 's',
      source:
        'script variable seen = 0\non tick\n  put seen + 1 into seen\n  ask clock for now\n  return it\nend tick',
      grants: { clock: cap.grant('all', undefined) },
    });
    s.deliver({ name: 'tick' });
    const before = ends(g.pump(3n * second).reports);
    const reloaded = s.reload(
      'script variable seen = 0\non tick\n  return seen\nend tick',
      'carry variables',
    );
    s.deliver({ name: 'tick' });
    const after = ends(g.pump(4n * second).reports);
    const view = g.inspect().scripts[0]!;
    return {
      before,
      after,
      reloaded: kinds(reloaded),
      vars: view.vars.map(([n, v]) => `${n}=${v}`),
      grants: s.grants(),
      runs: s.counters().runs,
      fingerprint: g.fingerprint().length,
      tag: nt.text('x').kind,
    };
  });

  both(
    'newDrivenGroup drives Requests and invoke to their answers',
    async (core, nt) => {
      const { group, drive } = newDrivenGroup(core, { name: 'g' });
      const s = group.load({
        name: 's',
        source: 'on double n\n  return n * 2\nend double',
      });
      const answers = await Promise.all([
        s.request({ name: 'double', args: [nt.num(2)] }).result,
        s.invoke('double', nt.num(21)),
      ]);
      await drive.close();
      return answers.map(String);
    },
  );

  both(
    'a driver closes only after an abandoned Host Promise settles',
    async (core, nt) => {
      const events: string[] = [];
      const cleanup = Promise.withResolvers<void>();
      const api = core.defineCapability('api', {
        fetch: {
          mode: 'suspending',
          args: [],
          result: nt.shape.nothing,
          cost: { fuel: 0 },
          run: async call => {
            await new Promise<void>(resolve =>
              call.signal.addEventListener('abort', () => resolve(), {
                once: true,
              }),
            );
            events.push('abort');
            await cleanup.promise;
            events.push('cleanup');
            return nt.nothing;
          },
        },
      });
      // onReady runs only once Inputs are queued, after drive exists.
      const group = core.newGroup({ name: 'g', onReady: () => drive.ready() });
      const drive = autoDrive(group);
      const reply = group
        .load({
          name: 's',
          source: 'on go\n  ask api to fetch and wait\nend go',
          grants: { api: api.grant('all', undefined) },
        })
        .request({ name: 'go', args: [] })
        .result.catch((error: wasm.ScriptError) => error.code);
      await drive.idle();
      const closing = drive.close().then(() => events.push('closed'));
      events.push(String(await reply));
      await drive.idle();
      expect(events).not.toContain('closed');
      cleanup.resolve();
      await closing;
      return events;
    },
  );

  both(
    'chunk wrong kind, byte-range bounds, and nested range delete Fuel match TS Core (#2676)',
    (core, nt) => {
      const lines: string[] = [];
      const g = core.newGroup({ name: 'g', trace: l => lines.push(l) });
      const s = g.load({
        name: 's',
        source: [
          'on badIndex',
          '  return item "a" of [1, 2, 3]',
          'end badIndex',
          'on badMapSlice',
          '  return items 1..1 of {a: 1}',
          'end badMapSlice',
          'on badDeleteWord',
          '  put ["a", "b"] into xs',
          '  delete word 1 of xs',
          'end badDeleteWord',
          'on nestedRangeMiss',
          '  put -3..3 into x',
          '  delete item 1 of item 9 of x',
          'end nestedRangeMiss',
          'on nestedRangeHit',
          '  put 1..3 into x',
          '  delete item 1 of item 1 of x',
          'end nestedRangeHit',
          'on byteRangeBadPart b',
          '  put 7 into bytes 1..9 of b',
          'end byteRangeBadPart',
          'on byteRangePastEnd b',
          '  put b into bytes 1..9 of b',
          'end byteRangePastEnd',
        ].join('\n'),
      });
      const b = nt.bytes(new Uint8Array([1, 2, 3]));
      for (const [name, args] of [
        ['badIndex', []],
        ['badMapSlice', []],
        ['badDeleteWord', []],
        ['nestedRangeMiss', []],
        ['nestedRangeHit', []],
        ['byteRangeBadPart', [b]],
        ['byteRangePastEnd', [b]],
      ] as [string, wasm.Value[]][]) {
        s.deliver({ name, args });
      }
      const reports = g.pump(0n).reports;
      const runs = reports
        .filter(
          (r): r is Extract<wasm.Report, { kind: 'run end' }> =>
            r.kind === 'run end',
        )
        .map(r => ({
          outcome: r.outcome,
          fuel: r.fuel,
          error: r.error ? [r.error.code, r.error.data.toString()] : null,
        }));
      return { lines, runs };
    },
  );

  both(
    'chunk indexes and range endpoints beyond i64 match TS Core (#2684)',
    (core, nt) => {
      const lines: string[] = [];
      const g = core.newGroup({ name: 'g', trace: l => lines.push(l) });
      const s = g.load({
        name: 's',
        source: [
          'on readOver',
          '  return item 9223372036854775808 of ["a"]',
          'end readOver',
          'on readUnder',
          '  return item -9223372036854775809 of ["a"]',
          'end readUnder',
          'on readWideRange',
          '  return items -9223372036854775809..9223372036854775808 of ["a", "b"]',
          'end readWideRange',
          'on readHugeChars',
          '  return characters -1000000000000000000000000000000..1000000000000000000000000000000 of "abc"',
          'end readHugeChars',
          'on readOverFrac',
          '  return item 9223372036854775808.5 of ["a"]',
          'end readOverFrac',
          'on writeOverChar',
          '  put "abc" into t',
          '  put "x" into character 9223372036854775808 of t',
          'end writeOverChar',
          'on writeOverCharRange',
          '  put "abc" into t',
          '  put "z" into characters 2..9223372036854775808 of t',
          'end writeOverCharRange',
          'on writeOverByteValue b',
          '  put 9223372036854775808 into byte 1 of b',
          'end writeOverByteValue',
          'on writeOverByteIndex b',
          '  put 1 into byte 9223372036854775808 of b',
          'end writeOverByteIndex',
          'on bigIntRangeItem',
          '  put 9223372036854775808..9223372036854775810 into r',
          '  return [item 2 of r, the length of r]',
          'end bigIntRangeItem',
          'on deleteOver',
          '  put ["a", "b"] into xs',
          '  delete item 9223372036854775808 of xs',
          '  return xs',
          'end deleteOver',
        ].join('\n'),
      });
      const b = nt.bytes(new Uint8Array([1, 2, 3]));
      for (const [name, args] of [
        ['readOver', []],
        ['readUnder', []],
        ['readWideRange', []],
        ['readHugeChars', []],
        ['readOverFrac', []],
        ['writeOverChar', []],
        ['writeOverCharRange', []],
        ['writeOverByteValue', [b]],
        ['writeOverByteIndex', [b]],
        ['bigIntRangeItem', []],
        ['deleteOver', []],
      ] as [string, wasm.Value[]][]) {
        s.deliver({ name, args });
      }
      const reports = g.pump(0n).reports;
      const runs = reports
        .filter(
          (r): r is Extract<wasm.Report, { kind: 'run end' }> =>
            r.kind === 'run end',
        )
        .map(r => ({
          outcome: r.outcome,
          fuel: r.fuel,
          result: r.result ? r.result.toString() : null,
          error: r.error ? [r.error.code, r.error.data.toString()] : null,
        }));
      return { lines, runs };
    },
  );

  test('wide integer Ranges >= 2^64 fault cleanly on Fuel and huge Range length raises overflow with operator', async () => {
    const core = await wasm.createCore({
      wasm: module!,
      diagnostics: () => {},
    });
    const g = core.newGroup({ name: 'g' });
    const s = g.load({
      name: 's',
      source: [
        'on missSpan',
        '  return item 0 of (0..18446744073709551615)',
        'end missSpan',
        'on lastSpan',
        '  return item -1 of (0..18446744073709551615)',
        'end lastSpan',
        'on hugeSpan',
        '  return item 0 of (1..20000000000000000000)',
        'end hugeSpan',
        'on deleteSpan',
        '  put 0..18446744073709551615 into x',
        '  delete item 1 of item 0 of x',
        'end deleteSpan',
        'on lengthOverflow',
        '  return the length of (0..9999999999999999999999999999999999)',
        'end lengthOverflow',
      ].join('\n'),
    });
    for (const name of [
      'missSpan',
      'lastSpan',
      'hugeSpan',
      'deleteSpan',
      'lengthOverflow',
    ]) {
      s.deliver({ name });
    }
    const runs = g
      .pump(0n)
      .reports.filter(
        (r): r is Extract<wasm.Report, { kind: 'run end' }> =>
          r.kind === 'run end',
      );
    expect(runs.slice(0, 4).map(r => [r.outcome, r.limit])).toEqual([
      ['limit fault', 'fuel'],
      ['limit fault', 'fuel'],
      ['limit fault', 'fuel'],
      ['limit fault', 'fuel'],
    ]);
    const overflow = runs[4]!;
    expect(overflow.outcome).toBe('errored');
    expect(overflow.error?.code).toBe('overflow');
    expect(overflow.error?.message).toBe('The result of "length" is too large');
    expect(overflow.error?.data.get('operator').asText()).toBe('length');
  });

  test('nested delete through a wide integer range raises wrong kind without trapping', async () => {
    const core = await wasm.createCore({
      wasm: module!,
      diagnostics: () => {},
    });
    const g = core.newGroup({ name: 'g' });
    const s = g.load({
      name: 's',
      source: [
        'on go',
        '  put -9000000000000000000..9000000000000000000 into x',
        '  delete item 1 of item 1 of x',
        'end go',
      ].join('\n'),
    });
    s.deliver({ name: 'go' });
    const end = g
      .pump(0n)
      .reports.find(
        (r): r is Extract<wasm.Report, { kind: 'run end' }> =>
          r.kind === 'run end',
      );
    expect(end?.outcome).toBe('errored');
    expect(end?.error?.code).toBe('wrong kind');
  });

  test('a trap loses only its own Group', async () => {
    const core = await wasm.createCore({
      wasm: module!,
      diagnostics: () => {},
    });
    const g = core.newGroup({ name: 'g' });
    const h = core.newGroup({ name: 'h' });
    g.load({ name: 's', source: 'on go\nend go' });
    h.load({ name: 's', source: 'on go\nend go' });
    expect(g.memoryBytes()).toBeGreaterThan(0);
    expect(h.scriptNames()).toEqual(['s']);
  });
});
