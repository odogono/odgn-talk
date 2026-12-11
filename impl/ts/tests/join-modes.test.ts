import { describe, expect, test } from 'bun:test';
import {
  defineCapability,
  fromValue,
  list,
  map,
  newGroup,
  nothing,
  num,
  parseInstant,
  restore,
  ScriptError,
  shape,
  text,
  type Call,
} from '../src/index';
import { formatSource } from '../../../tooling/stack/src/format';
import { lint } from '../../../tooling/stack/src/lint';

const t0 = parseInstant('2026-09-30T09:00:00Z');
const afterSeconds = (s: number) => t0 + BigInt(s) * 1_000_000n;

type PendingOp = {
  aborted: boolean;
  arg: string;
  call: Call<unknown>;
  id: string;
};

const makeNet = (opts?: { maxPendingMs?: number; returnsText?: boolean }) => {
  const calls: PendingOp[] = [];
  const cap = defineCapability('net', {
    fetch: {
      mode: 'suspending',
      cost: { fuel: 1 },
      args: [shape.text],
      result: opts?.returnsText ? shape.text : shape.any,
      errors: [{ code: 'http' }],
      ...(opts?.maxPendingMs !== undefined
        ? { maxPendingMs: opts.maxPendingMs }
        : {}),
      start(call, arg) {
        const entry: PendingOp = {
          id: call.id,
          arg: arg as string,
          call,
          aborted: call.signal.aborted,
        };
        call.signal.addEventListener('abort', () => {
          entry.aborted = true;
        });
        calls.push(entry);
      },
    },
  });
  return { calls, grant: cap.grant('all', undefined) };
};

describe('wait for first of (ADR 0199)', () => {
  test('takes the first successful answer, writes only its Result Target, and abandons slower siblings', async () => {
    const net = makeNet();
    const trace: string[] = [];
    const g = newGroup({ name: 'g', trace: l => trace.push(l) });
    const s = g.load({
      name: 's',
      grants: { net: net.grant },
      source: [
        'on race',
        '  wait for first of',
        '    ask net to fetch "primary" into a and wait',
        '    ask net to fetch "mirror" into b and wait',
        '    ask net to fetch "slow" into c and wait',
        '  end wait',
        '  return {it: it, a: a, b: b, c: c}',
        'end race',
      ].join('\n'),
    });
    const req = s.request({ name: 'race' });
    g.pump(t0);

    expect(net.calls.map(c => c.arg)).toEqual(['primary', 'mirror', 'slow']);
    expect(
      trace.some(l => l.includes('end=join-end') && l.includes('mode=first')),
    ).toBe(true);

    // primary fails -> still waiting on mirror & slow
    net.calls[0]!.call.fail(
      new ScriptError('http', 'http error', map([['status', num(503)]])),
    );
    g.pump(afterSeconds(1));
    expect(net.calls[1]!.aborted).toBe(false);
    expect(net.calls[2]!.aborted).toBe(false);

    // mirror succeeds -> wins, abandons slow
    net.calls[1]!.call.answer(text('mirror-ok'));
    g.pump(afterSeconds(2));

    expect(net.calls[2]!.aborted).toBe(true);
    expect(trace.some(l => l === `abandon ${net.calls[2]!.id}`)).toBe(true);
    expect(fromValue(await req.result)).toEqual({
      it: 'mirror-ok',
      a: null,
      b: 'mirror-ok',
      c: null,
    });
  });

  test('when every member fails, raises earliest-started error with index and writes no targets', async () => {
    const net = makeNet();
    const g = newGroup({ name: 'g' });
    const s = g.load({
      name: 's',
      grants: { net: net.grant },
      source: [
        'on race',
        '  try',
        '    wait for first of',
        '      ask net to fetch "first" into a and wait',
        '      ask net to fetch "second" into b and wait',
        '    end wait',
        '    return {ok: true}',
        '  catch e',
        "    return {code: e's code, index: e's index, status: e's status, a: a, b: b}",
        '  end try',
        'end race',
      ].join('\n'),
    });
    const req = s.request({ name: 'race' });
    g.pump(t0);

    // second fails first, then first fails later -> earliest-started (index 1) wins!
    net.calls[1]!.call.fail(
      new ScriptError('http', 'http error', map([['status', num(502)]])),
    );
    g.pump(afterSeconds(1));
    net.calls[0]!.call.fail(
      new ScriptError('http', 'http error', map([['status', num(503)]])),
    );
    g.pump(afterSeconds(2));

    const out = fromValue(await req.result) as Record<string, unknown>;
    expect(out.code).toBe('http');
    expect(String(out.index)).toBe('1');
    expect(String(out.status)).toBe('503');
    expect(out.a).toBeNull();
    expect(out.b).toBeNull();
  });

  test('raises no winner with no suspension when zero members start at runtime', async () => {
    const net = makeNet();
    const trace: string[] = [];
    const g = newGroup({ name: 'g', trace: l => trace.push(l) });
    const s = g.load({
      name: 's',
      grants: { net: net.grant },
      source: [
        'on race xs',
        '  try',
        '    wait for first of',
        '      repeat for each x in xs',
        '        ask net to fetch x and wait',
        '      end repeat',
        '    end wait',
        '  catch e',
        "    return e's code",
        '  end try',
        'end race',
      ].join('\n'),
    });
    const req = s.request({ name: 'race', args: [list()] });
    g.pump(t0);

    expect(fromValue(await req.result)).toBe('no winner');
    expect(trace.some(l => l.includes('end=join-end'))).toBe(false);
  });

  test('individual member timeout abandons immediately while sibling can still win', async () => {
    const net = makeNet({ maxPendingMs: 2000 });
    const trace: string[] = [];
    const g = newGroup({ name: 'g', trace: l => trace.push(l) });
    const s = g.load({
      name: 's',
      grants: { net: net.grant },
      source: [
        'on slow',
        '  wait 3 s',
        '  return "from-me"',
        'end slow',
        'on race',
        '  wait for first of',
        '    ask net to fetch "fast-timeout" and wait',
        '    send slow to me and wait',
        '  end wait',
        '  return it',
        'end race',
      ].join('\n'),
    });
    const req = s.request({ name: 'race' });
    g.pump(t0);
    // At 2s, net.fetch times out and is abandoned immediately, while `slow` keeps running.
    g.pump(afterSeconds(2));
    expect(net.calls[0]!.aborted).toBe(true);
    expect(trace.some(l => l === `abandon ${net.calls[0]!.id}`)).toBe(true);

    // At 3s, `slow` finishes and wins.
    g.pump(afterSeconds(3));
    expect(fromValue(await req.result)).toBe('from-me');
  });

  test('resume-time return-Shape host error on the winning answer raises host error with index', async () => {
    const net = makeNet({ returnsText: true });
    const g = newGroup({ name: 'g' });
    const s = g.load({
      name: 's',
      grants: { net: net.grant },
      source: [
        'on race',
        '  try',
        '    wait for first of',
        '      ask net to fetch "a" and wait',
        '      ask net to fetch "b" and wait',
        '    end wait',
        '  catch e',
        "    return {code: e's code, index: e's index}",
        '  end try',
        'end race',
      ].join('\n'),
    });
    const req = s.request({ name: 'race' });
    g.pump(t0);
    net.calls[0]!.call.answer(num(123)); // breaks shape.text
    g.pump(afterSeconds(1));
    expect(net.calls[1]!.aborted).toBe(true);
    const out = fromValue(await req.result) as Record<string, unknown>;
    expect(out.code).toBe('host error');
    expect(String(out.index)).toBe('1');
  });

  test('save and restore preserves suspended wait for first of with retained earliest failure', async () => {
    const net1 = makeNet();
    const g1 = newGroup({ name: 'g' });
    const source = [
      'script variable out = nothing',
      'on race',
      '  try',
      '    wait for first of',
      '      ask net to fetch "first" and wait',
      '      ask net to fetch "second" and wait',
      '      ask net to fetch "third" and wait',
      '    end wait',
      '    put it into out',
      '  catch e',
      "    put {code: e's code, index: e's index, status: e's status} into out",
      '  end try',
      'end race',
    ].join('\n');
    const s1 = g1.load({ name: 's', grants: { net: net1.grant }, source });
    s1.deliver({ name: 'race' });
    g1.pump(t0);

    // Fail member 2 first, then member 1 (earliest), leaving member 3 pending.
    net1.calls[1]!.call.fail(
      new ScriptError('http', 'http error', map([['status', num(502)]])),
    );
    net1.calls[0]!.call.fail(
      new ScriptError('http', 'http error', map([['status', num(503)]])),
    );
    g1.pump(afterSeconds(1));
    const saved = g1.save();

    // Restore and fail member 3 -> should raise member 1's 503 with index 1!
    const net2 = makeNet();
    const res = restore(saved, {
      name: 'g',
      libraries: [],
      grants: () => net2.grant,
      resolve: () => undefined,
      onMismatch: 'reject',
    });
    expect(res.result.pending.map(p => p.id)).toEqual([net1.calls[2]!.id]);
    res.group.settle(net1.calls[2]!.id, {
      fail: new ScriptError('http', 'http error', map([['status', num(504)]])),
    });
    res.group.pump(afterSeconds(2));
    const out = fromValue(
      res.group.inspect().scripts[0]!.vars.find(([k]) => k === 'out')![1],
    ) as Record<string, unknown>;
    expect(out.code).toBe('http');
    expect(String(out.index)).toBe('1');
    expect(String(out.status)).toBe('503');
  });
});

describe('wait for each of (ADR 0199)', () => {
  test('collects mixed answers (including nothing) and failures with index, and writes outcome maps to Result Targets', async () => {
    const net = makeNet();
    const trace: string[] = [];
    const g = newGroup({ name: 'g', trace: l => trace.push(l) });
    const s = g.load({
      name: 's',
      grants: { net: net.grant },
      source: [
        'on gather',
        '  wait for each of',
        '    ask net to fetch "a" into r1 and wait',
        '    ask net to fetch "b" into r2 and wait',
        '    ask net to fetch "c" into r3 and wait',
        '  end wait',
        '  return {it: it, r1: r1, r2: r2, r3: r3}',
        'end gather',
      ].join('\n'),
    });
    const req = s.request({ name: 'gather' });
    g.pump(t0);

    expect(
      trace.some(l => l.includes('end=join-end') && l.includes('mode=each')),
    ).toBe(true);

    net.calls[1]!.call.fail(
      new ScriptError('http', 'http error', map([['status', num(500)]])),
    );
    net.calls[0]!.call.answer(nothing); // nothing!
    net.calls[2]!.call.answer(num(42));
    g.pump(afterSeconds(1));

    const out = fromValue(await req.result) as {
      it: Record<string, unknown>[];
      r1: Record<string, unknown>;
      r2: Record<string, unknown>;
      r3: Record<string, unknown>;
    };
    expect(out.it).toHaveLength(3);
    expect(out.it[0]).toEqual({ ok: true, value: null });
    expect(out.it[1]!.ok).toBe(false);
    expect((out.it[1]!.error as Record<string, unknown>).code).toBe('http');
    expect(String((out.it[1]!.error as Record<string, unknown>).index)).toBe(
      '2',
    );
    expect(String((out.it[1]!.error as Record<string, unknown>).status)).toBe(
      '500',
    );
    expect(out.it[2]!.ok).toBe(true);
    expect(String(out.it[2]!.value)).toBe('42');
    expect(out.r1).toEqual(out.it[0]!);
    expect(out.r2).toEqual(out.it[1]!);
    expect(out.r3).toEqual(out.it[2]!);
  });

  test('returns [] with no suspension when zero members start at runtime', async () => {
    const net = makeNet();
    const g = newGroup({ name: 'g' });
    const s = g.load({
      name: 's',
      grants: { net: net.grant },
      source: [
        'on gather xs',
        '  wait for each of',
        '    repeat for each x in xs',
        '      ask net to fetch x and wait',
        '    end repeat',
        '  end wait',
        '  return it',
        'end gather',
      ].join('\n'),
    });
    const req = s.request({ name: 'gather', args: [list()] });
    g.pump(t0);
    expect(fromValue(await req.result)).toEqual([]);
  });

  test('resume-time return-Shape host error settles as {ok: false, error}', async () => {
    const net = makeNet({ returnsText: true });
    const g = newGroup({ name: 'g' });
    const s = g.load({
      name: 's',
      grants: { net: net.grant },
      source: [
        'on gather',
        '  wait for each of',
        '    ask net to fetch "good" and wait',
        '    ask net to fetch "bad" and wait',
        '  end wait',
        '  return it',
        'end gather',
      ].join('\n'),
    });
    const req = s.request({ name: 'gather' });
    g.pump(t0);
    net.calls[0]!.call.answer(text('ok'));
    net.calls[1]!.call.answer(num(999));
    g.pump(afterSeconds(1));
    const out = fromValue(await req.result) as Record<string, unknown>[];
    expect(out[0]).toEqual({ ok: true, value: 'ok' });
    expect(out[1]!.ok).toBe(false);
    expect((out[1]!.error as Record<string, unknown>).code).toBe('host error');
    expect(String((out[1]!.error as Record<string, unknown>).index)).toBe('2');
  });

  test('Timeout Block around wait for each of raises timeout with deadline: true and writes no targets', async () => {
    const net = makeNet();
    const g = newGroup({ name: 'g' });
    const s = g.load({
      name: 's',
      grants: { net: net.grant },
      source: [
        'on gather',
        '  try',
        '    with timeout of 2 s',
        '      wait for each of',
        '        ask net to fetch "a" into r1 and wait',
        '        ask net to fetch "b" into r2 and wait',
        '      end wait',
        '    end timeout',
        '    return {ok: true}',
        '  catch e',
        "    return {code: e's code, deadline: e's deadline, r1: r1, r2: r2}",
        '  end try',
        'end gather',
      ].join('\n'),
    });
    const req = s.request({ name: 'gather' });
    g.pump(t0);
    net.calls[0]!.call.answer(text('early'));
    g.pump(afterSeconds(1));
    g.pump(afterSeconds(2));
    expect(net.calls[1]!.aborted).toBe(true);
    expect(fromValue(await req.result)).toEqual({
      code: 'timeout',
      deadline: true,
      r1: null,
      r2: null,
    });
  });

  test('save and restore preserves mixed early answer and early failure in wait for each of', async () => {
    const net1 = makeNet();
    const g1 = newGroup({ name: 'g' });
    const source = [
      'script variable out = nothing',
      'on gather',
      '  wait for each of',
      '    ask net to fetch "a" and wait',
      '    ask net to fetch "b" and wait',
      '    ask net to fetch "c" and wait',
      '  end wait',
      '  put it into out',
      'end gather',
    ].join('\n');
    const s1 = g1.load({ name: 's', grants: { net: net1.grant }, source });
    s1.deliver({ name: 'gather' });
    g1.pump(t0);

    net1.calls[0]!.call.answer(text('one'));
    net1.calls[1]!.call.fail(
      new ScriptError('http', 'http error', map([['status', num(404)]])),
    );
    g1.pump(afterSeconds(1));
    const saved = g1.save();

    const net2 = makeNet();
    const res = restore(saved, {
      name: 'g',
      libraries: [],
      grants: () => net2.grant,
      resolve: () => undefined,
      onMismatch: 'reject',
    });
    expect(res.result.pending.map(p => p.id)).toEqual([net1.calls[2]!.id]);
    res.group.settle(net1.calls[2]!.id, { answer: text('three') });
    res.group.pump(afterSeconds(2));
    const out = fromValue(
      res.group.inspect().scripts[0]!.vars.find(([k]) => k === 'out')![1],
    ) as Record<string, unknown>[];
    expect(out[0]).toEqual({ ok: true, value: 'one' });
    expect(out[1]!.ok).toBe(false);
    expect((out[1]!.error as Record<string, unknown>).code).toBe('http');
    expect(String((out[1]!.error as Record<string, unknown>).index)).toBe('2');
    expect(out[2]).toEqual({ ok: true, value: 'three' });
  });
});

describe('formatter and lints for new Join modes', () => {
  test('formatter preserves wait for first of and wait for each of', () => {
    const src = [
      'on run url, stations',
      '  wait for first of',
      '    ask primary to fetch url and wait',
      '    ask mirror to fetch url and wait',
      '  end wait',
      '  wait for each of',
      '    repeat for each s in stations',
      '      send work with s to me and wait',
      '    end repeat',
      '  end wait',
      'end run',
      '',
    ].join('\n');
    const formatted = formatSource(src);
    expect(formatted.error).toBeNull();
    expect(formatted.source).toBe(src);
  });

  test('plain-send-in-join lint fires inside wait for first of and wait for each of', () => {
    const src = [
      'on run target',
      '  wait for first of',
      '    send ping to target',
      '    send pong to target and wait',
      '  end wait',
      '  wait for each of',
      '    send ping to target',
      '    send pong to target and wait',
      '  end wait',
      'end run',
      '',
    ].join('\n');
    const lints = lint(src).lints.filter(l => l.id === 'plain-send-in-join');
    expect(lints).toHaveLength(2);
  });
});
