// Exercise the transport directly, independently of the public WASM adapter.
import { expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { artifact } from './reactor-artifact';
import { Reactor } from '../src/wasm/reactor';
import { decodeJsonView } from '../src/wasm/envelope-json';
import { readOrderedJSON } from '../src/readers';
import { field, frameJSON, intOf, type Frame } from '../src/wasm/wire';

test.skipIf(!existsSync(artifact))(
  'WASI Batch Reload borrows replies until the next frame and respects the Group Trace setting',
  async () => {
    const module = await WebAssembly.compile(readFileSync(artifact));
    const reactor = new Reactor(module, line => {
      throw new Error(line);
    });
    let ref = 0;
    const send = (m: string, fields: Record<string, Frame>) => {
      const reply = readOrderedJSON(
        reactor.frame(frameJSON({ m, ref: ++ref, ...fields })),
      );
      expect(intOf(field(reply, 'ref'))).toBe(ref);
      expect(field(reply, 'err')).toBeUndefined();
      return field(reply, 'ok')!;
    };
    const hello = send('hello', {
      protocol: 1,
      features: ['batch-reload-v1', 'group-exchanges-v1'],
    });
    expect(field(hello, 'features')).toContain('batch-reload-v1');
    const group = 'g';
    const batch = (m: string, fields: Record<string, Frame>) =>
      decodeJsonView('reload-result', send(m, { group, ...fields }));
    for (const trace of [false, true]) {
      send('new-group', { group, trace });
      send('load', { group, name: 'doors', source: '' });
      const review = batch('preflight-reload', {
        candidates: [{ name: 'doors', source: '-- replacement\n' }],
      });
      const attempt = 'transaction';
      const prepared = batch('prepare-reload', { attempt, plan: review.plan! });
      const recovered = batch('reload-attempt', { attempt });
      expect(recovered.handle).toBe(prepared.handle);
      const decision = { handle: recovered.handle! };
      const result = batch('publish-reload', decision);
      expect(result.changed).toEqual(['doors']);
      expect(result.trace?.length ?? 0).toBe(trace ? 2 : 0);
      const retry = batch('publish-reload', decision);
      expect(retry.trace).toBeUndefined();
      expect(retry.reports).toEqual(result.reports);
      expect(batch('release-reload-attempt', { attempt }).status).toBe(
        'released',
      );
      send('drop-group', { group });
    }
  },
);
