import { expect, test } from 'bun:test';
import {
  createCore,
  HostError,
  nothing,
  num,
  shape,
  type Core,
  type HostObject,
  type Value,
} from '../src/index';
import { createCore as createWasmCore } from '../src/wasm/index';
import { existsSync, readFileSync } from 'node:fs';
import { artifact } from './reactor-artifact';

// Target Retirement (#2573): sends to a retired Target are refused, while a
// surviving Run reads its properties as Nothing and its Elements as empty.
const wasm = existsSync(artifact)
  ? await WebAssembly.compile(readFileSync(artifact))
  : undefined;

const setup = (core: Core) => {
  const getter: string[] = [];
  const hooks: { onGet?: () => void } = {};
  const kind = core.defineObjectKind<null>({
    name: 'item',
    props: {
      label: {
        getCost: { fuel: 5 },
        get: o => {
          getter.push(o.id);
          hooks.onGet?.();
          return num(1);
        },
        set: () => {},
      },
    },
  });
  const elementCalls: string[] = [];
  const page = core.defineObjectKind<null>({
    name: 'page',
    props: {},
    elements: {
      shape: shape.object(kind),
      count: () => (elementCalls.push('count'), num(2)),
      at: () => (elementCalls.push('at'), nothing),
      find: () => (elementCalls.push('find'), nothing),
      countCost: { fuel: 1 },
      atCost: { fuel: 1 },
      findCost: { fuel: 1 },
    },
  });
  const trace: string[] = [];
  const g = core.newGroup({ name: 'g', trace: line => trace.push(line) });
  const parent = g.object(kind, 'p', null);
  const a = g.object(kind, 'a', null, { parent });
  const b = g.object(kind, 'b', null, { parent });
  const leaf = g.object(page, 'leaf', null, { parent });
  g.load({
    name: 'reader',
    source: `on probe old
 return [the label of old, the optional label of old, the colour of old, the id of old, isDisposed(old)]
end probe
on elements old
 return [element 1 of old, element "x" of old, the number of elements of old, the elements of old]
end elements
on fraction old
 return element 1.5 of old
end fraction
on rewrite old
 set the label of old to 2
end rewrite
on poke old
 send ping to old
end poke`,
  });
  g.load({
    name: 's',
    owner: parent,
    source: `on later
 wait 100 ms
 return "later"
end later
on ping
 return the id of the target
end ping`,
  });
  return { g, a, b, leaf, getter, elementCalls, hooks, trace };
};

// Each Pump reads a later clock than every earlier one in these tests.
let clock = 1_000_000n;
const pumpOf = (g: ReturnType<Core['newGroup']>) => g.pump(++clock);
const requestOf = async (
  g: ReturnType<Core['newGroup']>,
  name: string,
  arg: HostObject,
) => {
  const r = g.script('reader')!.request({ name, args: [arg.value] });
  pumpOf(g);
  return r.result;
};
const items = (v: Value) =>
  Array.from({ length: v.length }, (_, i) => v.index(i + 1));

// A reactor without target-retirement-v1 refuses the call; skip its tests.
const retires = (c: Core) => {
  try {
    c.newGroup({ name: 'probe' }).retireTarget(
      c
        .newGroup({ name: 'other' })
        .object(c.defineObjectKind<null>({ name: 'x', props: {} }), 'x', null),
    );
  } catch (error) {
    if (
      error instanceof Error &&
      /lacks target-retirement/.test(error.message)
    ) {
      return false;
    }
  }
  return true;
};

for (const backend of ['native', 'wasm']) {
  const core = () =>
    backend === 'native' ? createCore() : createWasmCore({ wasm: wasm! });
  if (backend === 'wasm' && !wasm) {
    continue;
  }
  test(
    backend + ' a surviving Run reads a retired Target as Nothing',
    async () => {
      if (!retires(await core())) {
        return;
      }
      const { g, a, getter } = setup(await core());
      expect(String(await requestOf(g, 'probe', a))).toContain('1');
      getter.length = 0;
      g.retireTarget(a);
      pumpOf(g);
      const read = items((await requestOf(g, 'probe', a)) as Value);
      expect(read[0]!.kind).toBe('nothing');
      expect(read[1]!.kind).toBe('nothing');
      expect(read[2]!.kind).toBe('nothing');
      expect(read[3]!.asText()).toBe('a');
      expect(read[4]!.asBool()).toBe(true);
      expect(getter).toEqual([]);
      await expect(requestOf(g, 'rewrite', a)).rejects.toMatchObject({
        reason: 'errored',
      });
      await expect(requestOf(g, 'poke', a)).rejects.toMatchObject({
        reason: 'errored',
      });
    },
  );

  test(backend + ' a retired Target reads as an empty collection', async () => {
    if (!retires(await core())) {
      return;
    }
    const { g, leaf, elementCalls } = setup(await core());
    g.retireTarget(leaf);
    pumpOf(g);
    const read = items((await requestOf(g, 'elements', leaf)) as Value);
    expect(read[0]!.kind).toBe('nothing');
    expect(read[1]!.kind).toBe('nothing');
    expect(String(read[2]!.asDecimal())).toBe('0');
    expect(read[3]!.length).toBe(0);
    expect(elementCalls).toEqual([]);
    await expect(requestOf(g, 'fraction', leaf)).rejects.toMatchObject({
      reason: 'errored',
    });
  });

  test(
    backend + ' retirement sweeps work and refuses later Host sends',
    async () => {
      if (!retires(await core())) {
        return;
      }
      const { g, a, b } = setup(await core());
      const pending = g.request(a, { name: 'later' });
      g.pump(0n);
      g.retireTarget(a);
      const late = g.request(a, { name: 'ping' });
      const other = g.request(b, { name: 'ping' });
      const reports = g.pump(10n).reports;
      expect(
        reports.filter(r => r.kind === 'run end').map(r => r.outcome),
      ).toContain('cancelled');
      const refusal = reports.find(r => r.kind === 'host error');
      expect(refusal).toMatchObject({
        code: 'target retired',
        delivery: late.id,
      });
      await expect(pending.result).rejects.toBeDefined();
      await expect(late.result).rejects.toBeInstanceOf(HostError);
      await expect(late.result).rejects.toMatchObject({
        code: 'target retired',
      });
      expect((await other.result).asText()).toBe('b');
      // A fresh send after the sweep has drained is refused at the call.
      expect(() => g.request(a, { name: 'ping' })).toThrow(HostError);
      expect(() => g.deliver(a, { name: 'ping' })).toThrow('retired');
      expect(() => g.decide(a, { name: 'ping' })).toThrow(HostError);
      expect(() => g.holdTarget(a)).toThrow(HostError);
      expect(g.inspect().heldTargets).toBeUndefined();
      expect(
        g.pump(300_000n).reports.filter(r => r.kind === 'run end'),
      ).toEqual([]);
    },
  );

  test(
    backend + ' retiring a retired Target again does not hold it',
    async () => {
      if (!retires(await core())) {
        return;
      }
      const { g, a, b, hooks, trace } = setup(await core());
      g.retireTarget(a);
      pumpOf(g);
      hooks.onGet = () => {
        hooks.onGet = undefined;
        g.retireTarget(a);
      };
      await requestOf(g, 'probe', b);
      expect(g.inspect().heldTargets).toBeUndefined();
      pumpOf(g);
      expect(trace.filter(l => l.startsWith('> block-target'))).toEqual([]);
      expect(trace.filter(l => l.includes('retire-target'))).toEqual([
        '> retire-target object=<object item "a">',
        '> retire-target object=<object item "a">',
      ]);
    },
  );

  test(backend + ' a Decision refused at drain rejects', async () => {
    if (!retires(await core())) {
      return;
    }
    const { g, a } = setup(await core());
    g.retireTarget(a);
    const deciding = g.decide(a, { name: 'ping' });
    const reports = pumpOf(g).reports;
    expect(reports.find(r => r.kind === 'host error')).toMatchObject({
      code: 'target retired',
      delivery: deciding.id,
    });
    await expect(deciding.decided).rejects.toMatchObject({
      code: 'target retired',
    });
  });

  test(backend + ' retired state survives Save and Restore', async () => {
    if (!retires(await core())) {
      return;
    }
    const c = await core();
    const { g, a } = setup(c);
    g.retireTarget(a);
    pumpOf(g);
    const save = g.save();
    // The resolver is never asked for the retired object, and refusing
    // the others doesn't list it among the disposed.
    const asked: string[] = [];
    const { group, result } = c.restore(save, {
      name: 'g2',
      libraries: [],
      mismatch: 'reject',
      resolve: (_kind: string, id: string) => (
        asked.push(id),
        id === 'b' ? undefined : { native: null }
      ),
    } as never);
    expect(asked).not.toContain('a');
    expect(result.disposed).toEqual([['item', 'b']]);
    const restored = group.objectById('item', 'a')!;
    expect(() => group.request(restored, { name: 'ping' })).toThrow(HostError);
    const r = group.script('reader')!.request({
      name: 'probe',
      args: [restored.value],
    });
    pumpOf(group);
    expect(items((await r.result) as Value)[0]!.kind).toBe('nothing');
  });
}
