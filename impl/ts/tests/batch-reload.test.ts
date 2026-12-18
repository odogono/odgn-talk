import { existsSync, readFileSync } from 'node:fs';
import { newDrivenGroup } from '../src/driver';
import { createCore as createWasmCore } from '../src/wasm/index';
import { artifact } from './reactor-artifact';
import { expect, test } from 'bun:test';
import {
  createCore,
  type Group,
  type ReloadCandidate,
  defineCapability,
  newGroup,
  num,
  text,
  type Call,
  type Value,
} from '../src/index';

const doors = {
  name: 'doors',
  source:
    'script variable health = 150\nscript variable bonus = 2\non status\n return health + bonus\nend status',
};
const weather = {
  name: 'weather',
  source: 'on readWeather\n return 9\nend readWeather',
};

const originalCaller = async (
  automatic: boolean,
  tracing: boolean,
  timing: string,
) => {
  const trace: string[] = [];
  const options = {
    name: 'world',
    trace: tracing ? (line: string) => trace.push(line) : undefined,
  };
  let now = 0n;
  let deadline: bigint | undefined;
  let fire: (() => void) | undefined;
  const driven = automatic
    ? newDrivenGroup(createCore(), {
        ...options,
        clock: () => now,
        setDeadline: (at, wake) => {
          deadline = at;
          fire = wake;
          return () => {
            fire = undefined;
            deadline = undefined;
          };
        },
      })
    : undefined;
  const g = driven?.group ?? newGroup(options);
  const pump = async (at: bigint) => {
    if (!driven) {
      return g.pump(at).nextDeadline;
    }
    now = at;
    if (deadline !== undefined && now >= deadline) {
      fire!();
    }
    await driven.drive.idle();
    return deadline;
  };
  try {
    let pending!: Call<unknown>;
    let calls = 0;
    const api = defineCapability('api', {
      hold: {
        mode: 'suspending',
        cost: { fuel: 0 },
        start: c => {
          calls++;
          pending = c;
        },
      },
    });
    const door = g.load({
      name: 'doors',
      source: 'script variable health = 63\non status\n return 0\nend status',
    });
    g.load({ name: 'weather', source: '' });
    const prompt = g.load({
      name: 'prompt',
      source:
        'on question\n ask api to hold and wait\n return it\nend question\non later\n wait 1 s\n return 11\nend later',
      grants: { api: api.grant('all', undefined) },
    });
    const answers: string[] = [];
    const caller = prompt.request({ name: 'question' });
    const observed = caller.result.then(v => answers.push(v.toString()));
    const timer = prompt.request({ name: 'later' });
    await pump(0n);
    const oldRuns = g.liveRuns();
    const first = door.request({ name: 'status' });
    if (timing === 'queued') {
      pending.answer(num(42));
    }
    const second = door.request({ name: 'status' });
    const before = trace.slice();
    const bad = g.preflightReload([doors, { ...weather, source: 'on bad' }]);
    expect(bad.status).toBe('refused');
    expect(bad.findings).toContainEqual(
      expect.objectContaining({ script: 'weather', kind: 'load' }),
    );
    const preview = g.preflightReload([weather, doors]);
    if (preview.status !== 'ready') {
      throw new Error(JSON.stringify(preview.findings));
    }
    const a = g.prepareReload(preview.plan, 'a');
    if (a.status !== 'prepared') {
      throw new Error(a.status);
    }
    if (timing === 'reserved') {
      pending.answer(num(42));
    }
    if (driven) {
      await expectPending(driven.drive.idle());
    }
    expect(() => g.pump(1n)).toThrow('reload busy');
    expect(a.abort().status).toBe('aborted');
    expect(g.liveRuns()).toEqual(oldRuns);
    expect(trace).toEqual(before);
    const b = g.prepareReload(preview.plan, 'b');
    if (b.status !== 'prepared') {
      throw new Error(b.status);
    }
    expect(b.publish().changed).toEqual(['doors', 'weather']);
    expect(b.publish().reports).toHaveLength(2);
    const next = g.preflightReload([
      { ...weather, source: weather.source + '\n' },
    ]);
    if (next.status !== 'ready') {
      throw new Error(next.status);
    }
    const c = g.prepareReload(next.plan, 'c');
    if (c.status !== 'prepared') {
      throw new Error(c.status);
    }
    c.publish();
    if (timing === 'host') {
      pending.answer(num(42));
    }
    await Promise.resolve();
    expect(answers).toEqual([]);
    expect(g.liveRuns()).toEqual(oldRuns);
    expect(await pump(2n)).toBe(1_000_000n);
    await observed;
    expect((await first.result).toString()).toBe('65');
    expect((await second.result).toString()).toBe('65');
    await pump(1_000_000n);
    expect((await timer.result).toString()).toBe('11');
    expect(answers).toEqual(['42']);
    expect(calls).toBe(1);
    expect(trace.filter(l => l.startsWith('> batch-reload '))).toHaveLength(
      tracing ? 2 : 0,
    );
    expect(trace.filter(l => l.startsWith('> answer '))).toHaveLength(
      tracing ? 1 : 0,
    );
  } finally {
    driven?.drive.stop();
  }
};

for (const mode of ['manual', 'automatic']) {
  for (const tracing of [true, false]) {
    for (const timing of ['host', 'queued', 'reserved']) {
      test(`original caller survives bad source, rollback and retry (${mode}, Trace ${tracing ? 'on' : 'off'}, answer ${timing})`, () =>
        originalCaller(mode === 'automatic', tracing, timing));
    }
  }
}

const planFor = (g: Group, candidates: ReloadCandidate[]) => {
  const preflight = g.preflightReload(candidates);
  if (preflight.status !== 'ready') {
    throw new Error(JSON.stringify(preflight.findings));
  }
  return preflight.plan;
};
const prepare = (g: Group, candidates: ReloadCandidate[], id = 'attempt') => {
  const result = g.prepareReload(planFor(g, candidates), id);
  if (result.status !== 'prepared') {
    throw new Error(JSON.stringify(result.findings));
  }
  return result;
};

test('same code and empty batches preserve Live Runs, refuse changed or stopped Scripts and collect independent diagnostics', () => {
  const g = newGroup({ name: 'g' });
  const waiting = { name: 'a', source: 'on go\n wait 1 s\nend go' };
  const s = g.load(waiting);
  g.load(weather);
  s.deliver({ name: 'go' });
  g.pump(0n);
  const before = g.stateFingerprint();
  for (const candidates of [[], [waiting]]) {
    const prepared = prepare(g, candidates, 'noop' + candidates.length);
    expect(prepared.publish().reports).toEqual([]);
  }
  expect(g.stateFingerprint()).toEqual(before);
  const edit = { ...waiting, source: waiting.source + '\n' };
  const result = g.preflightReload([
    { name: 'unknown', source: '' },
    { ...weather, source: 'on broken' },
    edit,
    edit,
  ]);
  expect(result.status).toBe('refused');
  expect(result.findings.map(f => f.kind)).toEqual(
    expect.arrayContaining(['duplicate', 'unknown', 'load', 'live run']),
  );
  expect(g.stateFingerprint()).toEqual(before);
  s.stop('done');
  g.pump(1n);
  expect(g.preflightReload([edit]).findings).toContainEqual(
    expect.objectContaining({ kind: 'stopped' }),
  );
});

test('immutable sources and detached findings, current carried state and attempt identity', async () => {
  const g = newGroup({ name: 'g' });
  const s = g.load({
    name: 'doors',
    source:
      'script variable health = 63\non hurt\n put 57 into health\nend hurt',
  });
  const change = { ...doors };
  const preview = g.preflightReload([change]);
  if (preview.status !== 'ready') {
    throw new Error(preview.status);
  }
  change.source = 'on broken';
  preview.changes.length = 0;
  s.deliver({ name: 'hurt' });
  g.pump(0n);
  g.prepareReload(preview.plan, 'lost');
  const recovered = g.reloadAttempt('lost');
  if (recovered.status !== 'prepared') {
    throw new Error(recovered.status);
  }
  expect(recovered.carried[0]!.variables[0]![1].toString()).toBe('57');
  expect(() => g.releaseReloadAttempt('lost')).toThrow('reload busy');
  expect(() => g.prepareReload(preview.plan, 'other')).toThrow('reload busy');
  expect(() => g.save()).toThrow('reload busy');
  expect(() => s.request({ name: 'status' })).toThrow('reload busy');
  expect(s.requestPump({ name: 'status' }, 1n)).toMatchObject({
    admitted: false,
    error: { code: 'reload busy' },
  });
  expect(recovered.abort()).toBe(recovered.abort());
  expect(() => recovered.publish()).toThrow();
  const second = g.prepareReload(preview.plan, 'retry');
  if (second.status !== 'prepared') {
    throw new Error(second.status);
  }
  const published = second.publish();
  expect(g.reloadAttempt('retry')).toBe(published);
  expect(() => second.abort()).toThrow();
  expect(() => g.prepareReload(preview.plan, 'again')).toThrow();
  g.releaseReloadAttempt('retry');
  expect(() => second.publish()).toThrow();
  expect(() => g.prepareReload(planFor(g, []), 'retry')).toThrow();
  const r = s.request({ name: 'status' });
  expect(r.id).toBe('d2');
  g.pump(2n);
  expect((await r.result).toString()).toBe('59');
});

test('new message evidence invalidates a preview without consuming an id', async () => {
  const g = newGroup({ name: 'g' });
  const s = g.load({
    name: 'doors',
    source: 'on status\n return 1\nend status',
  });
  const plan = planFor(g, [doors]);
  const request = s.request({ name: 'status' });
  const stale = g.prepareReload(plan, 'retry');
  expect(stale.status).toBe('stale');
  expect(stale.findings).toContainEqual(
    expect.objectContaining({
      kind: 'message',
      name: 'status',
      id: request.id,
      uncertain: true,
    }),
  );
  expect(() => g.reloadAttempt('retry')).toThrow('Unknown Reload Attempt');
  expect(() => g.prepareReload(plan, 'retry')).toThrow('invalid value');
  prepare(g, [doors], 'retry').publish();
  g.pump(0n);
  expect((await request.result).toString()).toBe('152');
});

test('queued Function Value invocation blocks replacement before and after drain', async () => {
  const g = newGroup({ name: 'g' });
  const blocker = g.load(weather);
  const s = g.load({
    name: 'doors',
    source: 'on make\n return given x: x + 1\nend make',
  });
  const r = s.request({ name: 'make' });
  g.pump(0n);
  const fn = await r.result;
  blocker.deliver({ name: 'readWeather' });
  const req = g.call(fn, [num(3)]);
  const check = () =>
    expect(g.preflightReload([doors]).findings).toContainEqual(
      expect.objectContaining({ kind: 'invocation' }),
    );
  check();
  g.pump(1n, { fuelCap: 1 });
  expect(s.counters().mailboxLen).toBe(1);
  check();
  g.pump(2n);
  expect((await req.result).toString()).toBe('4');
});

test('nested retained functions on another Script and in a suspended Run are warnings', async () => {
  const g = newGroup({ name: 'g' });
  const s = g.load({
    name: 'doors',
    source: 'on make\n return given x: x + 1\nend make',
  });
  const other = g.load({
    name: 'other',
    source:
      'script variable kept\non keep f\n put [f] into kept\n wait 1 s\n return f(2)\nend keep',
  });
  const r = s.request({ name: 'make' });
  g.pump(0n);
  other.deliver({ name: 'keep', args: [await r.result] });
  g.pump(1n);
  const preview = g.preflightReload([doors]);
  expect(preview.status).toBe('ready');
  const locations = preview.findings.flatMap(f =>
    f.kind === 'function' ? [f.location] : [],
  );
  expect(locations.some(l => l.includes('kept'))).toBe(true);
  expect(locations.some(l => l.includes('other/r1'))).toBe(true);
});

test('release hooks and Trace observers cannot veto publication or enter new work', () => {
  const events: string[] = [];
  const g = newGroup({
    name: 'g',
    trace: line => {
      if (line.startsWith('> batch-reload')) {
        throw new Error('sink');
      }
    },
  });
  const api = defineCapability('api', {}, undefined, c => {
    events.push(c.grantName);
    try {
      g.broadcast({ name: 'go' });
    } catch (error) {
      events.push((error as Error).message);
    }
    throw new Error('release');
  });
  g.load({
    name: 'weather',
    source: '',
    grants: { z: api.grant('all', undefined), a: api.grant('all', undefined) },
  });
  prepare(g, [weather], 'rollback').abort();
  expect(events).toEqual([]);
  const x = prepare(g, [weather]);
  expect(x.publish()).toBe(x.publish());
  expect(events).toEqual(['a', 'reload busy', 'z', 'reload busy']);
  expect(g.broadcast({ name: 'go' })).toBe('b1');
});

// Let a previously scheduled Pump reach the reservation before checking idle.
const expectPending = async (idle: Promise<void>) => {
  let settled = false;
  void idle.then(() => {
    settled = true;
  });
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(settled).toBe(false);
};

test('an answer alone keeps the driver busy until the deferred Pump runs', async () => {
  let pending!: Call<unknown>;
  const api = defineCapability('api', {
    hold: {
      mode: 'suspending',
      cost: { fuel: 0 },
      start: call => {
        pending = call;
      },
    },
  });
  const { group, drive } = newDrivenGroup(createCore(), { name: 'g' });
  try {
    const script = group.load({
      name: 'prompt',
      source: 'on go\n ask api to hold and wait\n return it\nend go',
      grants: { api: api.grant('all', undefined) },
    });
    const r = script.request({ name: 'go' });
    await drive.idle();
    const x = prepare(group, []);
    await drive.idle();
    pending.answer(num(3));
    const idle = drive.idle();
    await expectPending(idle);
    x.publish();
    await idle;
    expect(group.liveRuns()).toEqual([]);
    expect((await r.result).toString()).toBe('3');
  } finally {
    drive.stop();
  }
});

test('stopping a driver releases deferred idle waiters without resolving the attempt', async () => {
  let reads = 0;
  const { group, drive } = newDrivenGroup(createCore(), {
    name: 'g',
    clock: () => BigInt(++reads),
  });
  group.load(weather).deliver({ name: 'readWeather' });
  const x = prepare(group, []);
  const idle = drive.idle();
  await expectPending(idle);
  drive.stop();
  await idle;
  await drive.idle();
  expect(group.reloadAttempt('attempt')).toBe(x);
  x.abort();
  expect(reads).toBe(0);
});

test('refusal Trace failures surface during reservation and publication continues past sink failures', () => {
  const lines: string[] = [];
  const sink = new Error('sink');
  const g = newGroup({
    name: 'g',
    trace: line => {
      if (!line.startsWith('> load ')) {
        lines.push(line);
        throw sink;
      }
    },
  });
  g.load({ name: 'doors', source: '' }).deliver({ name: 'status' });
  const x = prepare(g, [doors]);
  expect(() => g.settle('unknown', { answer: num(1) })).toThrow(sink);
  expect(g.reloadAttempt('attempt')).toBe(x);
  expect(x.publish()).toBe(x.publish());
  expect(lines.map(line => line.replace(/^> /, '').split(' ')[0])).toEqual([
    'settle',
    'deliver',
    'batch-reload',
    'stopped',
  ]);
});

test('publication records a cancellation appended after preparation exactly once', async () => {
  const trace: string[] = [];
  const g = newGroup({ name: 'g', trace: line => trace.push(line) });
  const s = g.load({ name: 'doors', source: '' });
  const controller = new AbortController();
  const request = s.request({ name: 'status' }, { signal: controller.signal });
  const x = prepare(g, [doors]);
  controller.abort();
  x.publish();
  g.pump(0n);
  await expect(request.result).rejects.toThrow('cancelled');
  expect(
    trace.filter(line => line.startsWith('> ')).map(line => line.split(' ')[1]),
  ).toEqual(['load', 'request', 'cancel-delivery', 'batch-reload', 'pump']);
});

test('admitted Requests snapshot both arguments and limits before review', async () => {
  const g = newGroup({ name: 'g' });
  const s = g.load({
    name: 'doors',
    source: 'on readIt x\n return x\nend readIt',
  });
  const m = { name: 'readIt', args: [num(7)], limits: { fuelPerRun: 100 } };
  const request = s.request(m);
  m.args[0] = num(8);
  m.limits.fuelPerRun = 1;
  g.pump(0n);
  expect((await request.result).toString()).toBe('7');
});

test('automatic Pump defers a queued Request and its cancellation until abort', async () => {
  let reads = 0;
  const errors: unknown[] = [];
  const { group, drive } = newDrivenGroup(createCore(), {
    name: 'g',
    clock: () => BigInt(reads++),
    onError: e => errors.push(e),
  });
  try {
    const s = group.load(weather);
    const controller = new AbortController();
    const r = s.request({ name: 'readWeather' }, { signal: controller.signal });
    const prepared = prepare(group, []);
    const before = drive.idle();
    controller.abort();
    await expectPending(before);
    const during = drive.idle();
    await expectPending(during);
    expect(reads).toBe(0);
    expect(() => s.cancelRun('weather/r1')).toThrow('reload busy');
    expect(() => group.cancelCausalWork([r.id])).toThrow('reload busy');
    prepared.abort();
    await Promise.all([before, during]);
    expect(reads).toBe(1);
    await expect(r.result).rejects.toThrow('cancelled');
    expect(errors).toEqual([]);
  } finally {
    drive.stop();
  }
});

test.skipIf(!existsSync(artifact))(
  'WASM refuses Batch Reload before touching the reactor',
  async () => {
    const core = await createWasmCore({
      wasm: await WebAssembly.compile(readFileSync(artifact)),
    });
    const group = core.newGroup({ name: 'g' });
    const s = group.load(weather);
    const request = s.request({ name: 'readWeather' });
    expect(() => group.preflightReload([weather])).toThrow('batch-reload-v1');
    group.pump(0n);
    expect((await request.result).toString()).toBe('9');
  },
);

test('reserved reads see live state and leave queued work and the prepared decision intact', async () => {
  const trace: string[] = [];
  const g = newGroup({ name: 'world', trace: line => trace.push(line) });
  const blocker = g.load(weather);
  const s = g.load({
    name: 'doors',
    source: 'script variable health = 63\non status\n return 1\nend status',
  });
  blocker.deliver({ name: 'readWeather' });
  const req = s.request({ name: 'status' });
  g.pump(0n, { fuelCap: 1 });
  const read = () => ({
    live: g.liveRuns(),
    code: g.fingerprint(),
    state: g.stateFingerprint(),
    libraries: g.libraries(),
    grants: s.grants(),
    counters: s.counters(),
    view: g.inspect(),
  });
  const original = read();
  const x = prepare(g, [doors]);
  const start = trace.length;
  const during = read();
  expect(during).toEqual(original);
  expect(trace.slice(start).filter(l => l.startsWith('> '))).toEqual([
    '> counters doors',
    '> vars',
  ]);
  during.view.scripts[1]!.mailbox[0]!.message.args!.push(num(1));
  expect(read()).toEqual(original);
  expect(g.reloadAttempt('attempt')).toBe(x);
  expect(() => g.save()).toThrow('reload busy');
  const other = newGroup({ name: 'independent' });
  const otherRequest = other.load(weather).request({ name: 'readWeather' });
  other.pump(0n);
  expect((await otherRequest.result).toString()).toBe('9');
  expect(g.reloadAttempt('attempt')).toBe(x);
  x.publish();
  expect(g.fingerprint()).not.toEqual(original.code);
  g.pump(2n);
  expect((await req.result).toString()).toBe('65');
});

test('a changed identity needs a fresh review even if the candidate now matches', () => {
  const g = newGroup({ name: 'g' });
  const other = newGroup({ name: 'g' });
  const s = g.load({ name: 'doors', source: '' });
  const plan = planFor(g, [doors]);
  expect(() => other.prepareReload(plan, 'id')).toThrow('invalid value');
  s.reload(doors.source, 'reset variables');
  const result = g.prepareReload(plan, 'id');
  expect(result.status).toBe('stale');
  expect(result.findings).toContainEqual(
    expect.objectContaining({ kind: 'identity', script: 'doors' }),
  );
  const reserved = prepare(g, [doors], 'id');
  other.load(weather).deliver({ name: 'readWeather' });
  expect(other.pump(0n).reports.length).toBeGreaterThan(0);
  expect(reserved.publish().changed).toEqual([]);
});

test('replacement warns about lost declarations and superseded extensions', () => {
  const g = newGroup({ name: 'g' });
  const s = g.load(weather);
  s.extend('script variable clouds = 2');
  const result = g.preflightReload([{ name: 'weather', source: '' }]);
  expect(result.status).toBe('ready');
  expect(result.changes[0]?.removed).toEqual(['clouds']);
  expect(result.findings.map(f => f.kind)).toEqual([
    'removed declaration',
    'removed variable',
    'removed extension',
  ]);
});

test('a mailbox Request survives cap refusal and receives its original reply from new code', async () => {
  const trace: string[] = [];
  const g = newGroup({ name: 'g', trace: line => trace.push(line) });
  const blocker = g.load(weather);
  const s = g.load({
    name: 'doors',
    source: 'on status x\n return 0\nend status',
    limits: { persistentState: 200 },
  });
  blocker.deliver({ name: 'readWeather' });
  const request = s.request({ name: 'status', args: [text('x'.repeat(140))] });
  g.pump(0n, { fuelCap: 1 });
  expect(s.counters().mailboxLen).toBe(1);
  const before = trace.slice();
  const revision = {
    name: 'doors',
    source: 'on status x\n return 7\nend status',
  };
  const rejected = g.preflightReload([
    {
      ...revision,
      source:
        'script variable extra = "' + 'z'.repeat(80) + '"\n' + revision.source,
    },
  ]);
  expect(rejected.findings).toContainEqual(
    expect.objectContaining({ kind: 'state too large' }),
  );
  const x = prepare(g, [revision]);
  expect(x.findings).toContainEqual(
    expect.objectContaining({
      kind: 'message',
      queue: 'mailbox',
      id: request.id,
    }),
  );
  expect(trace).toEqual(before);
  x.publish();
  g.pump(1n);
  expect((await request.result).toString()).toBe('7');
});

test('a fresh closure at the reviewed location matches, an additional slot requires review', async () => {
  const g = newGroup({ name: 'g' });
  const s = g.load({
    name: 'doors',
    source: 'on make\n return given x: x + 1\nend make',
  });
  const other = g.load({
    name: 'other',
    source:
      'script variable kept\nscript variable extra\non keep f\n put [f] into kept\nend keep\non more f\n put f into extra\nend more',
  });
  const store = async (name: string) => {
    const r = s.request({ name: 'make' });
    g.pump(0n);
    other.deliver({ name, args: [await r.result] });
    g.pump(0n);
  };
  await store('keep');
  const plan = planFor(g, [doors]);
  await store('keep');
  const second = g.prepareReload(plan, 'a');
  if (second.status !== 'prepared') {
    throw new Error(second.status);
  }
  second.abort();
  await store('more');
  expect(g.prepareReload(plan, 'b').status).toBe('stale');
});

test('automatic driving holds a Promise completion and an expired deadline through publication', async () => {
  let now = 0n;
  let reads = 0;
  let fire: (() => void) | undefined;
  let resolve!: () => void;
  const errors: unknown[] = [];
  const work = new Promise<void>(done => {
    resolve = done;
  });
  const api = defineCapability('api', {
    hold: {
      mode: 'suspending',
      cost: { fuel: 0 },
      run: async () => {
        await work;
        return num(12);
      },
    },
  });
  const { group, drive } = newDrivenGroup(createCore(), {
    name: 'g',
    clock: () => {
      reads++;
      return now;
    },
    onError: e => errors.push(e),
    setDeadline: (_at, wake) => {
      fire = wake;
      return () => {
        fire = undefined;
      };
    },
  });
  try {
    group.load({ name: 'doors', source: '' });
    const p = group.load({
      name: 'prompt',
      source:
        'on go\n ask api to hold and wait\n return it\nend go\non later\n wait 1 s\n return 8\nend later',
      grants: { api: api.grant('all', undefined) },
    });
    const caller = p.request({ name: 'go' });
    const timer = p.request({ name: 'later' });
    await drive.idle();
    const prepared = prepare(group, [doors]);
    await expect(drive.close()).rejects.toThrow('reload busy');
    now = 1_000_000n;
    fire!();
    resolve();
    const idle = drive.idle();
    await expectPending(idle);
    expect(reads).toBe(1);
    expect(group.reloadAttempt('attempt')).toBe(prepared);
    prepared.publish();
    await idle;
    expect(reads).toBe(2);
    expect((await caller.result).toString()).toBe('12');
    expect((await timer.result).toString()).toBe('8');
    expect(errors).toEqual([]);
    await drive.close();
  } finally {
    drive.stop();
  }
});

test('only nonempty publication writes the prefix and Broadcast selection waits for drain', () => {
  const trace: string[] = [];
  const g = newGroup({ name: 'g', trace: line => trace.push(line) });
  g.load({ name: 'doors', source: '' });
  const m = { name: 'status', args: [] as Value[] };
  g.broadcast(m);
  const before = trace.slice();
  prepare(g, [], 'noop').publish();
  expect(trace).toEqual(before);
  const next = prepare(g, [doors]);
  m.name = 'changed';
  m.args.push(num(1));
  next.publish();
  g.save();
  const result = g.pump(0n);
  expect(result.reports).toContainEqual(
    expect.objectContaining({ kind: 'broadcast drained', recipients: ['d1'] }),
  );
  expect(trace.filter(line => line.startsWith('> broadcast '))).toHaveLength(1);
  expect(
    trace
      .slice(before.length, before.length + 3)
      .map(line => line.replace(/^> /, '').split(' ')[0]),
  ).toEqual(['broadcast', 'batch-reload', 'stopped']);
});

test('isolated initialisers collect diagnostics without affecting counters, random state or pending work', () => {
  const trace: string[] = [];
  const g = newGroup({ name: 'g', seed: 17n, trace: line => trace.push(line) });
  const a = g.load({ name: 'a', source: '' });
  g.load({ name: 'b', source: '' });
  g.load({ name: 'c', source: '' });
  g.load({ name: 'd', source: '', forbidSuspension: true });
  a.deliver({ name: 'go' });
  const original = g.stateFingerprint();
  const counters = a.counters();
  const before = trace.slice();
  const result = g.preflightReload([
    { name: 'c', source: 'script variable n = 1 / 0' },
    { name: 'b', source: 'script variable n = random(4)' },
    { name: 'a', source: 'script variable n = 9' },
    { name: 'd', source: 'on go\n wait 1 s\nend go' },
  ]);
  expect(result.status).toBe('refused');
  expect(
    result.findings.filter(f => f.kind === 'load').map(f => f.script),
  ).toEqual(['b', 'c', 'd']);
  expect(g.stateFingerprint()).toEqual(original);
  expect(trace).toEqual(before);
  expect(a.counters()).toEqual(counters);
});

const restoreOptions = {
  name: 'copy',
  libraries: [],
  grants: () => undefined,
  resolve: () => undefined,
  onMismatch: 'reject' as const,
};

test('Restore keeps the recorded prefix but cannot inherit attempts or use the original plan', () => {
  const trace: string[] = [];
  const g = newGroup({ name: 'g', trace: l => trace.push(l) });
  const s = g.load({ name: 'doors', source: '' });
  const plan = planFor(g, []);
  const id = s.deliver({ name: 'status' });
  prepare(g, [doors]).publish();
  const save = g.save();
  const { group } = createCore().restore(save, {
    ...restoreOptions,
    trace: l => trace.push(l),
  });
  expect(group.stateFingerprint()).toEqual(g.stateFingerprint());
  expect(() => group.reloadAttempt('attempt')).toThrow(
    'Unknown Reload Attempt',
  );
  expect(() => group.prepareReload(plan, 'attempt')).toThrow('invalid value');
  group.pump(0n);
  expect(trace.filter(l => l.startsWith('> deliver ' + id))).toHaveLength(1);
});

test('reserved Groups refuse new admissions and controls before consuming ids or recording Trace', () => {
  const trace: string[] = [];
  const g = newGroup({ name: 'g', trace: l => trace.push(l) });
  const s = g.load(weather);
  const message = { name: 'readWeather' };
  const before = trace.slice();
  const x = prepare(g, []);
  for (const operation of [
    () => s.deliver(message),
    () => s.request(message),
    () => s.decide(message),
    () => g.broadcast(message),
    () => g.decideBroadcast(message),
    () => s.stop('stop'),
    () => s.revoke('api'),
    () => s.rewindRun('weather/r1'),
    () => s.extend(''),
    () => s.reload('', 'reset variables'),
    () => g.load(doors),
    () => g.settle('x', { adopt: true }),
    () => g.settle('x', { reissue: true }),
    () => g.call(num(1), []),
    () => g.preflightReload([]),
  ]) {
    expect(operation).toThrow('reload busy');
  }
  x.abort();
  expect(trace).toEqual(before);
  expect(s.deliver(message)).toBe('d1');
  expect(g.broadcast(message)).toBe('b1');
});
