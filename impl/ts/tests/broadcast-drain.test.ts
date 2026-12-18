import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { createCore, type Core, type Report } from '../src/index';
import { newDrivenGroup } from '../src/driver';
import { createCore as wasmCore } from '../src/wasm/index';
import { Reactor } from '../src/wasm/reactor';
import { frameJSON, type Frame } from '../src/wasm/wire';
import { replayLines } from '../tools/case-checks';
import { zigCaseCore } from '../tools/zig-case-core';
import { artifact } from './reactor-artifact';

const wasm = existsSync(artifact)
  ? await WebAssembly.compile(readFileSync(artifact))
  : undefined;
const options = {
  name: 'copy',
  libraries: [],
  grants: () => undefined,
  resolve: () => undefined,
  onMismatch: 'reject' as const,
};
const drain = (broadcast: string, ...recipients: string[]) => ({
  kind: 'broadcast drained' as const,
  broadcast,
  recipients,
});
const drains = (reports: Report[]) =>
  reports.filter(r => r.kind === 'broadcast drained');
const ping = { name: 'ping' };
const listener = 'on ping\n return 1\nend ping';

const library = (c: Core, version: string) =>
  c.compileLibrary({
    name: 'fmt',
    version,
    source: `function label x\n return x & "${version}"\nend label`,
  });

test.skipIf(!wasm)('opting in changes only the drain Report', () => {
  const run = (features: string[]) => {
    const reactor = new Reactor(wasm!, () => {});
    let ref = 0;
    const send = (m: string, fields: Record<string, Frame> = {}) => {
      const reply = JSON.parse(
        reactor.frame(frameJSON({ ref: ++ref, group: 'g', m, ...fields })),
      );
      expect(reply.err).toBeUndefined();
      return reply.ok;
    };
    send('hello', { protocol: 1, features });
    send('new-group', { name: 'g', trace: true, seed: 1 });
    send('load', { name: 'z', source: 'on ping\n return [1, 2]\nend ping' });
    send('load', { name: 'a', source: listener });
    send('decide', { broadcast: true, message: ping });
    const pump = send('pump', { now: '1970-01-01T00:00:00Z' });
    const save = send('save').save.$bytes;
    expect(save.length).toBeGreaterThan(0);
    return { pump, save };
  };
  const legacy = run([]);
  const enabled = run(['broadcast-drained-v1']);
  expect(drains(legacy.pump.reports)).toEqual([]);
  expect(enabled.pump.reports.shift()).toEqual(drain('b1', 'd1', 'd2'));
  expect(enabled.pump.reports).toContainEqual(
    expect.objectContaining({ kind: 'decided', verdict: 'allowed' }),
  );
  // Compare the complete ordered stream, including Run Fuel and allocation,
  // the aggregate Verdict, the canonical Trace and the full saved bytes.
  expect(enabled).toEqual(legacy);
});

for (const backend of ['native', 'wasm']) {
  const make = async (): Promise<Core> =>
    backend === 'native' ? createCore() : wasmCore({ wasm: wasm! });

  describe.skipIf(backend === 'wasm' && !wasm)(
    backend + ' Broadcast drain',
    () => {
      test.each(['ping', 'pong'])(
        'attributes queued d3 with a %s waiter',
        async selector => {
          const g = (await make()).newGroup({ name: 'g' });
          const s = g.load({
            name: 'bell',
            source: `on listen
  wait for
    when ${selector} then return 1
  end wait
end listen
on slow
  return 1
end slow`,
          });
          s.deliver({ name: 'listen' });
          g.pump(0n);
          s.deliver({ name: 'slow' });
          const first = g.broadcast(ping);
          const second = g.broadcast({ name: 'pong' });
          const { reports } = g.pump(0n, { fuelCap: 1 });
          expect(reports.slice(0, 2)).toEqual(
            selector === 'ping'
              ? [drain(first, 'd3'), drain(second)]
              : [drain(first), drain(second, 'd3')],
          );
          expect(reports).toContainEqual(
            expect.objectContaining({
              kind: 'causal work',
              rootDelivery: 'd3',
              queuedMessages: 1,
            }),
          );
          const cancelled = g.cancelCausalWork([first]).reports;
          expect(drains(cancelled)).toEqual([]);
          expect(
            cancelled.some(r => r.kind === 'run end' && r.delivery === 'd3'),
          ).toBe(selector === 'ping');
          expect(drains(g.pump(1n).reports)).toEqual([]);
        },
      );

      test('interleaves empty Decisions and omits cancelled inputs', async () => {
        const g = (await make()).newGroup({ name: 'g' });
        const discarded = g.broadcast(ping);
        const decision = g.decideBroadcast(ping);
        const a = g.decideBroadcast(ping);
        const b = g.decideBroadcast(ping);
        expect(
          g.cancelCausalWork([discarded, decision.id]).reports,
        ).toMatchObject([
          { kind: 'broadcast cancelled', broadcast: discarded },
          { kind: 'broadcast cancelled', broadcast: decision.id },
          { kind: 'decided', broadcast: decision.id, verdict: 'undecided' },
        ]);
        expect(g.pump(0n).reports).toMatchObject([
          drain(a.id),
          { kind: 'decided', broadcast: a.id, verdict: 'allowed' },
          drain(b.id),
          { kind: 'decided', broadcast: b.id, verdict: 'allowed' },
        ]);
      });

      test('selects each Script once before dispatch, suspension or cancellation', async () => {
        const g = (await make()).newGroup({ name: 'g' });
        const s = g.load({
          name: 'z',
          source: `on watch
 wait for ping
end watch
${listener}`,
        });
        g.load({ name: 'a', source: 'on ping\n wait 1 s\nend ping' });
        s.deliver({ name: 'watch' });
        s.deliver({ name: 'watch' });
        g.pump(0n);
        const b = g.broadcast(ping);
        const { reports } = g.pump(1n);
        expect(reports[0]).toEqual(drain(b, 'd3', 'd4'));
        expect(
          reports
            .filter(r => r.kind === 'run accounting')
            .map(r => r.rootDelivery),
        ).toEqual(['d1', 'd2', 'd3', 'd4']);
        expect(reports).toContainEqual(
          expect.objectContaining({ kind: 'run end', delivery: 'd3' }),
        );
        expect(reports.at(-1)).toMatchObject({
          kind: 'causal work',
          rootDelivery: 'd4',
          liveRuns: 1,
        });
        expect(drains(g.cancelCausalWork([b]).reports)).toEqual([]);
        const abort = new AbortController();
        const d = g.decideBroadcast(ping, { signal: abort.signal });
        abort.abort();
        const result = g.pump(2n);
        expect(result.reports[0]).toEqual(drain(d.id, 'd5', 'd6'));
        expect((await d.decided).verdict).toBe('undecided');
        expect(reports[0]).toEqual(drain(b, 'd3', 'd4'));
      });

      test.skipIf(!wasm)(
        'restores a recorded input on the other Core and switches back after drain',
        async () => {
          const original = await make();
          const other =
            backend === 'native'
              ? await wasmCore({ wasm: wasm! })
              : createCore();
          const g = original.newGroup({ name: 'g' });
          g.load({ name: 'first', source: listener });
          const b = g.broadcast(ping);
          g.cancelCausalWork([g.broadcast(ping)]);
          const before = other.restore(g.save(), options);
          expect(drains(before.result.reports)).toEqual([]);
          before.group.load({ name: 'second', source: listener });
          expect(drains(before.group.pump(1n, { fuelCap: 1 }).reports)).toEqual(
            [drain(b, 'd1', 'd2')],
          );
          const after = original.restore(before.group.save(), options);
          expect(drains(after.result.reports)).toEqual([]);
          const reports = after.group.pump(2n).reports;
          expect(drains(reports)).toEqual([]);
          expect(reports).toContainEqual(
            expect.objectContaining({
              kind: 'run end',
              delivery: 'd2',
              broadcast: b,
            }),
          );
        },
      );

      test('a recorded input selects at drain across repeated Save and Restore', async () => {
        const c = await make();
        const trace: string[] = [];
        const g = c.newGroup({ name: 'g', trace: l => trace.push(l) });
        g.load({ name: 'first', source: listener });
        const b = g.broadcast(ping);
        const later = g.broadcast(ping);
        expect(drains(g.cancelCausalWork([later]).reports)).toEqual([]);
        const restored = c.restore(g.save(), {
          ...options,
          trace: l => trace.push(l),
        }).group;
        restored.load({ name: 'later', source: listener });
        const reports = restored.pump(1n).reports;
        expect(drains(reports)).toEqual([drain(b, 'd1', 'd2')]);
        expect(trace.filter(l => l.startsWith('> broadcast b1'))).toEqual([
          '> broadcast b1 message=ping',
        ]);
        expect(trace.join('\n')).not.toContain('broadcast drained');
        const setup = {
          scripts: ['first', 'later'].map(name => ({
            name,
            source: name + '.talk',
            text: listener,
          })),
        };
        const core =
          backend === 'native' ? undefined : await zigCaseCore(wasm!);
        expect(replayLines(() => listener, setup, trace, { core })).toEqual(
          trace,
        );
        const copy = c.restore(restored.save(), options);
        expect(drains(copy.result.reports)).toEqual([]);
        expect(drains(copy.group.pump(2n).reports)).toEqual([]);
      });

      test('Partial Restore replaces a waiter before selection and variables-only Restore drops the input', async () => {
        const c = await make();
        const g = c.newGroup({ name: 'g' });
        g.addLibrary(library(c, '1'));
        const s = g.load({
          name: 's',
          source:
            'use label from fmt\non watch\n wait for ping\n return label(1)\nend watch',
        });
        g.load({ name: 'other', source: listener });
        s.deliver({ name: 'watch' });
        g.pump(0n);
        const b = g.decideBroadcast(ping);
        const save = g.save();
        const changed = { ...options, libraries: [library(c, '2')] };
        const partial = c.restore(save, {
          ...changed,
          onMismatch: 'reload changed',
        });
        expect(partial.result.reloaded).toEqual(['s']);
        expect(partial.group.pump(0n).reports[0]).toEqual(drain(b.id, 'd2'));
        const dropped = c.restore(save, {
          ...changed,
          onMismatch: 'variables only',
        });
        expect(dropped.group.pump(0n).reports).toMatchObject([
          { kind: 'decided', broadcast: b.id, verdict: 'undecided' },
        ]);
      });

      test('a failed guard still counts but a Fallback Handler alone does not', async () => {
        const g = (await make()).newGroup({ name: 'g' });
        g.load({
          name: 'guarded',
          source: 'on ping where false\n return 1\nend ping',
        });
        g.load({
          name: 'fallback',
          source: 'on any message m\n return 1\nend any message',
        });
        const b = g.broadcast(ping);
        expect(drains(g.pump(0n).reports)).toEqual([drain(b, 'd1')]);
      });

      test('Partial Restore never reselects a queued recipient', async () => {
        const c = await make();
        const g = c.newGroup({ name: 'g' });
        g.addLibrary(library(c, '1'));
        const s = g.load({
          name: 's',
          source: 'use label from fmt\non ping\n return label(1)\nend ping',
        });
        s.deliver(ping);
        const b = g.broadcast(ping);
        expect(drains(g.pump(0n, { fuelCap: 1 }).reports)).toEqual([
          drain(b, 'd2'),
        ]);
        const bytes = g.save();
        for (const keepMailbox of [false, true]) {
          const { group, result } = c.restore(bytes, {
            ...options,
            libraries: [library(c, '2')],
            onMismatch: 'reload changed',
            keepMailbox,
          });
          expect(drains(result.reports)).toEqual([]);
          const reports = group.pump(1n).reports;
          expect(drains(reports)).toEqual([]);
          expect(
            reports.some(r => r.kind === 'run end' && r.delivery === 'd2'),
          ).toBe(keepMailbox);
        }
      });

      test('automatic driving forwards the drain exactly once', async () => {
        const reports: Report[] = [];
        const { group, drive } = newDrivenGroup(await make(), {
          name: 'auto',
          clock: () => 0n,
          onPump: r => reports.push(...r.reports),
        });
        try {
          const b = group.broadcast(ping);
          await drive.idle();
          expect(reports).toEqual([drain(b)]);
        } finally {
          drive.close();
        }
      });
    },
  );
}
