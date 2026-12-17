import { expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { createCore, type Core, type Group, type LiveRun } from '../src/index';
import { isRequestPumpBinary } from '../src/request-pump-binary';
import { createCore as createWasmCore } from '../src/wasm/index';
import { WasmGroup } from '../src/wasm/group';
import { InstanceLostError, Reactor } from '../src/wasm/reactor';
import { Session } from '../src/wasm/session';
import { artifact } from './reactor-artifact';

const wasm = existsSync(artifact)
  ? await WebAssembly.compile(readFileSync(artifact))
  : undefined;
const row = (
  script: string,
  n: number,
  status: LiveRun['status'],
  target?: LiveRun['target'],
): LiveRun => ({
  id: script + '/r' + n,
  script,
  status,
  ...(target && { target }),
});

for (const backend of ['native', 'wasm']) {
  if (backend === 'wasm' && !wasm) {
    continue;
  }
  const core = (): Core | Promise<Core> =>
    backend === 'native' ? createCore() : createWasmCore({ wasm: wasm! });
  for (const traced of [false, true]) {
    const scenario = (
      name: string,
      run: (
        c: Core,
        g: Group,
        check: (rows: LiveRun[]) => void,
        pump: Group['pump'],
      ) => Promise<void> | void,
    ) => {
      test(backend + ' Live Runs ' + name + ' trace=' + traced, async () => {
        const play = async (read: boolean) => {
          const c = await core();
          const trace: string[] = [];
          let ready = 0;
          const g = c.newGroup({
            name: 'g',
            trace: traced ? line => trace.push(line) : undefined,
            onReady: () => {
              ready++;
            },
          });
          const checks: unknown[] = [];
          const pump: Group['pump'] = (now, options) => {
            const result = g.pump(now, options);
            checks.push(result);
            return result;
          };
          await run(
            c,
            g,
            expected => {
              if (read) {
                const rows = g.liveRuns();
                expect(rows).toEqual(expected);
                if (rows.length) {
                  rows[0]!.script = 'changed';
                  if (rows[0]!.target) {
                    rows[0]!.target[1] = 'changed';
                  }
                }
                expect(g.liveRuns()).toEqual(expected);
              }
              checks.push([
                ready,
                g.fingerprint(),
                g.scriptNames().map(s => g.script(s)!.counters()),
              ]);
            },
            pump,
          );
          return { trace, ready, checks, next: g.pump(2_000_000n) };
        };
        expect(await play(true)).toEqual(await play(false));
      });
    };

    for (const wait of [true, false]) {
      scenario(wait ? 'send and wait' : 'plain send', (c, g, check, pump) => {
        const kind = c.defineObjectKind({ name: 'door', props: {} });
        const parent = g.object(kind, 'parent', null);
        const a = g.object(kind, 'A', null, { parent });
        const b = g.object(kind, 'B', null, { parent });
        g.load({
          name: 'doors',
          owner: parent,
          objects: { other: b },
          source:
            'on start\n send work to other' +
            (wait ? ' and wait' : '') +
            '\nend start\non work\n wait 100 ms\nend work',
        });
        g.deliver(a, { name: 'start' });
        check([]);
        pump(0n);
        const both = [
          row('doors', 1, 'suspended', ['door', 'A']),
          row('doors', 2, 'suspended', ['door', 'B']),
        ];
        check(wait ? both : both.slice(1));
        pump(100_000n);
        check([]);
      });
    }

    scenario('order, parked Runs and queued Stop', (c, g, check, pump) => {
      const source = 'on work, queued\n wait 100 ms\nend work';
      const s = g.load({ name: 'z/room', source });
      const kind = c.defineObjectKind({ name: 'service', props: {} });
      const owner = g.object(kind, 'clock', null);
      const service = g.load({ name: 'a', source, owner });
      service.deliver({ name: 'work' });
      for (let i = 0; i < 10; i++) {
        s.deliver({ name: 'work' });
      }
      pump(0n);
      s.deliver({ name: 'work' });
      const rows = Array.from({ length: 10 }, (_, i) =>
        row(s.name, i + 1, i ? 'parked' : 'suspended'),
      );
      const target: [string, string] = ['service', 'clock'];
      check([...rows, row('a', 1, 'suspended', target)]);
      s.stop('done');
      g.holdTarget(owner);
      check([...rows, row('a', 1, 'suspended', target)]);
      expect(pump(100_000n).state).toBe('idle');
      g.cancelTarget(owner);
      check([row('a', 1, 'ready', target)]);
      pump(100_000n);
      check([]);
    });

    scenario('rewind and cancellation cleanup', (_, g, check, pump) => {
      const s = g.load({
        name: 's',
        source:
          'on spin\n repeat forever\n end repeat\nend spin\non work\n try\n  wait 1 s\n finally\n  repeat 100 times\n   put 1 into n\n  end repeat\n end try\nend work',
      });
      s.deliver({ name: 'spin' });
      const slice = () => pump(0n, { fuelSlice: 50 }).state;
      expect(slice()).toBe('sliced');
      s.rewindRun('s/r1');
      check([row('s', 1, 'preempted')]);
      expect(slice()).toBe('rewound');
      check([]);
      expect(slice()).toBe('sliced');
      check([row('s', 2, 'preempted')]);
      s.cancelRun('s/r2');
      s.deliver({ name: 'work' });
      pump(0n);
      check([row('s', 3, 'suspended')]);
      s.cancelRun('s/r3');
      expect(slice()).toBe('sliced');
      check([row('s', 3, 'preempted')]);
      pump(0n);
      check([]);
    });

    scenario(
      'owned Function Value and Broadcast',
      async (c, g, check, pump) => {
        const owner = g.object(
          c.defineObjectKind({ name: 'service', props: {} }),
          'x',
          null,
        );
        const s = g.load({
          name: 'home',
          owner,
          source:
            'on make\n return given\n  wait 1 s\n end given\nend make\non work\n wait 1 s\nend work',
        });
        const req = s.request({ name: 'make' });
        pump(0n);
        const call = g.call(await req.result, []);
        pump(0n);
        g.broadcast({ name: 'work' });
        pump(0n);
        check([
          row('home', 2, 'suspended'),
          row('home', 3, 'suspended', ['service', 'x']),
        ]);
        pump(1_000_000n);
        await call.result;
        check([]);
      },
    );

    test(
      backend + ' Live Runs before first restored Pump trace=' + traced,
      async () => {
        const c = await core();
        const trace = traced ? () => {} : undefined;
        const g = c.newGroup({ name: 'g', trace });
        const lib = c.compileLibrary({
          name: 'unused',
          version: '1',
          source: 'function label\n return 1\nend label',
        });
        g.addLibrary(lib);
        g.load({ name: 's', source: 'on work\n wait 1 s\nend work' }).deliver({
          name: 'work',
        });
        g.pump(0n);
        const bytes = g.save();
        for (const mismatch of [false, true]) {
          const restore = (read: boolean) => {
            const lines: string[] = [];
            const { group, result } = c.restore(bytes, {
              name: 'restored' + mismatch,
              trace: traced ? line => lines.push(line) : undefined,
              libraries: mismatch ? [] : [lib],
              grants: () => undefined,
              resolve: () => undefined,
              onMismatch: 'variables only',
            });
            expect(result.variablesOnly).toBe(mismatch);
            if (read) {
              expect(group.liveRuns()).toEqual(
                mismatch ? [] : [row('s', 1, 'suspended')],
              );
            }
            const next = group.pump(1_000_000n);
            return {
              next,
              lines,
              counters: group.script('s')!.counters(),
              fingerprint: group.fingerprint(),
            };
          };
          expect(restore(true)).toEqual(restore(false));
        }
      },
    );
  }
}

test.skipIf(!wasm)(
  'recoverable Live Runs errors leave the next WASM Pump unchanged',
  () => {
    const valid = row('s', 1, 'suspended');
    const replies = [
      { err: { kind: 'protocol error', detail: 'out of memory' } },
      { ok: { runs: [valid, { ...valid, status: 'unknown' }] } },
      { ok: { runs: [{ ...valid, target: ['missing-id'] }] } },
      { ok: { runs: [{ ...valid, target: ['door', 1] }] } },
      { ok: { runs: [{ id: 's/r1' }] } },
      { ok: {} },
    ];
    const play = (reply?: (typeof replies)[number]) => {
      const reactor = new Reactor(wasm!, () => {});
      const trace: string[] = [];
      let ready = 0;
      let inject = reply;
      const session = new Session(
        {
          memoryBytes: () => reactor.memoryBytes(),
          frameBytes(bytes) {
            if (inject && !isRequestPumpBinary(bytes)) {
              const request = JSON.parse(new TextDecoder().decode(bytes));
              if (request.m === 'live-runs') {
                const frame = JSON.stringify({ ref: request.ref, ...inject });
                inject = undefined;
                return new TextEncoder().encode(frame).buffer;
              }
            }
            return reactor.frameBytes(bytes);
          },
        },
        { kinds: [], handleOf: def => def.name },
      );
      const g = new WasmGroup(
        {
          session: () => session,
          install: () => {},
          recompile: lib => lib,
          kind: () => undefined,
        },
        {
          name: 'g',
          trace: line => trace.push(line),
          onReady: () => {
            ready++;
          },
        },
      );
      const script = g.load({
        name: 's',
        source: 'on work\n wait 1 s\nend work',
      });
      script.deliver({ name: 'work' });
      g.pump(0n);
      if (reply) {
        let failure: unknown;
        try {
          g.liveRuns();
        } catch (error) {
          failure = error;
        }
        expect(failure).toBeInstanceOf(Error);
        expect(failure).not.toBeInstanceOf(InstanceLostError);
        if (reply.err) {
          expect(String(failure)).toContain('out of memory');
        }
      }
      const result = g.pump(1_000_000n);
      if (reply) {
        expect(g.liveRuns()).toEqual([]);
      }
      return {
        result,
        trace,
        ready,
        counters: script.counters(),
        fingerprint: g.fingerprint(),
      };
    };
    const control = play();
    for (const reply of replies) {
      expect(play(reply)).toEqual(control);
    }
  },
);
