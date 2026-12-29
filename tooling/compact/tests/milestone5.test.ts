// Milestone 5 integration and dual-Core parity tests (#2669):
// 1. Joins (`wait all`, `wait first`, `wait each`), empty Joins, fast failure,
//    abandonment, Result Target timing, single suspension at closing brace,
//    event waits (`wait for`, `wait from`, `wait for { ... }`), shared timeouts.
// 2. Computed sends (`send target.(expr)(args)`), Message Path & fallback
//    (`on any message`), Handler modifiers (`queued`, `dropping`, `replacing`,
//    `deciding`, `during`), Handler-level `finally`, `pass`, `veto`,
//    `tell grant { ... }` blocks, `the target`, forbidden suspension & cancellation.
// 3. Structured error recovery (`try`, `offer`, `recover`, `choose`, `catch`,
//    `finally`), resumed row accumulation `[5, 0, 7]`, nearest-name & exact-arity
//    offer matching, cleanup order, recovery policy restrictions.
// 4. Binary patterns & builders (`<< ... >>`), remaining grammar expressions
//    (`can be`, `contains`, `begins with`, `ends with`, `comes before`,
//    `comes after`, `not in`, `ignoring case`), and `[element ...]` Host Object
//    Element References.
// 5. Dual-Core replay across TS (`@northtalk/ts`) and Zig WASM
//    (`@northtalk/ts/wasm`): ordinary runs, save/restore across suspension,
//    preemption, resource limits, injected Host failures, and mixed-source port
//    of `impl/ts/examples/webhooks/rules.talk` with Fuel/alloc/state deltas.
import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import type { Core, Report, Value } from '@northtalk/ts';
// eslint-disable-next-line import-x/no-namespace -- dual-Core harness takes the whole package.
import * as tsCore from '@northtalk/ts';
// eslint-disable-next-line import-x/no-namespace -- dual-Core harness takes the whole package.
import * as wasmCore from '@northtalk/ts/wasm';
import { artifact } from '../../../impl/ts/tests/reactor-artifact';
import {
  formatDiagnostic,
  transpile,
  type CompactSourceMap,
} from '../src/index';

type NorthTalkPkg = {
  readonly bytes: typeof tsCore.bytes;
  createCore(o?: { wasm?: unknown }): Core | Promise<Core>;
  readonly list: typeof tsCore.list;
  readonly map: typeof tsCore.map;
  readonly nothing: typeof tsCore.nothing;
  readonly num: typeof tsCore.num;
  readonly record: typeof tsCore.record;
  readonly ScriptError: typeof tsCore.ScriptError;
  readonly shape: typeof tsCore.shape;
  readonly text: typeof tsCore.text;
};

const wasmPath = artifact;
const hasWasm = existsSync(wasmPath);
const wasmUrl = hasWasm ? pathToFileURL(wasmPath) : undefined;

const makeCore = async (nt: NorthTalkPkg, useWasm: boolean): Promise<Core> =>
  nt.createCore(useWasm ? { wasm: wasmUrl } : undefined);

const mustTranspile = (
  source: string,
  filename: string,
  manifest?: unknown,
): { readonly map: CompactSourceMap; readonly source: string } => {
  const res = transpile(source, { filename, manifest });
  if (!res.ok) {
    throw new Error(
      `Transpile failed for ${filename}:\n${res.diagnostics.map(d => formatDiagnostic(d)).join('\n')}`,
    );
  }
  return { source: res.source, map: res.map };
};

const isLoadError = (error: unknown): error is tsCore.LoadError =>
  typeof error === 'object' &&
  error !== null &&
  'diagnostics' in error &&
  Array.isArray((error as { diagnostics: unknown }).diagnostics);

const makeConsole = (core: Core, nt: NorthTalkPkg, said: string[]) =>
  core.defineCapability<undefined>()('console', {
    write: {
      mode: 'fire-and-forget',
      args: [nt.shape.any],
      cost: { fuel: 0 },
      fire: (_call, value) => {
        said.push(value.asText() ?? value.toString());
      },
    },
    read: {
      mode: 'suspending',
      args: [],
      result: nt.shape.text,
      cost: { fuel: 0 },
      start: () => {
        throw new Error('unexpected read');
      },
    },
  });

const SECOND = 1_000_000n;

type DualRunOutcome = {
  readonly alloc: number;
  readonly errorCode?: string;
  readonly fuel: number;
  readonly outcome?: string;
  readonly reports: readonly Report[];
  readonly result?: string;
  readonly said: readonly string[];
  readonly slicedCount: number;
  readonly trace: readonly string[];
  readonly vars: Readonly<Record<string, string>>;
};

const runSingleScript = async (
  nt: NorthTalkPkg,
  useWasm: boolean,
  source: string,
  options?: {
    readonly args?: readonly Value[];
    readonly fuelPerRun?: number;
    readonly fuelSlice?: number;
    readonly message?: string;
  },
): Promise<DualRunOutcome> => {
  const core = await makeCore(nt, useWasm);
  const said: string[] = [];
  const trace: string[] = [];
  const consoleCap = makeConsole(core, nt, said);
  const group = core.newGroup({
    name: 'm5',
    trace: line => trace.push(line),
  });
  const script = group.load({
    name: 'main',
    source,
    grants: { console: consoleCap.grant('all', undefined) },
  });
  const req = script.request({
    name: options?.message ?? 'go',
    args: [...(options?.args ?? [])],
    ...(options?.fuelPerRun !== undefined
      ? { limits: { fuelPerRun: options.fuelPerRun } }
      : {}),
  });
  let reqValue: string | undefined;
  let reqErrorCode: string | undefined;
  void req.result.then(
    v => {
      reqValue = v.toString();
    },
    error => {
      reqErrorCode = (error as { code?: string }).code;
    },
  );
  const pumpOpts =
    options?.fuelSlice !== undefined
      ? { fuelSlice: options.fuelSlice }
      : undefined;
  let now = 0n;
  let slicedCount = 0;
  let pump = group.pump(now, pumpOpts);
  if (pump.state === 'sliced') {
    slicedCount++;
  }
  const allReports: Report[] = [...pump.reports];
  for (let steps = 0; steps < 200; steps++) {
    if (pump.state === 'idle' && pump.nextDeadline === undefined) {
      break;
    }
    if (pump.state === 'idle' && pump.nextDeadline !== undefined) {
      now = pump.nextDeadline;
    }
    pump = group.pump(now, pumpOpts);
    if (pump.state === 'sliced') {
      slicedCount++;
    }
    allReports.push(...pump.reports);
  }
  await Promise.resolve();
  await Promise.resolve();
  const vars: Record<string, string> = {};
  const inspected = group.inspect().scripts.find(s => s.name === 'main');
  for (const [k, v] of inspected?.vars ?? []) {
    vars[k] = v.toString();
  }
  const runEnd = allReports.find(r => r.kind === 'run end');
  const fuel = runEnd?.kind === 'run end' ? runEnd.fuel : 0;
  const alloc = runEnd?.kind === 'run end' ? runEnd.alloc : 0;
  return {
    said,
    slicedCount,
    trace,
    vars,
    fuel,
    alloc,
    reports: allReports,
    ...(runEnd?.kind === 'run end'
      ? {
          outcome: runEnd.outcome,
          ...(reqValue !== undefined ? { result: reqValue } : {}),
          ...(runEnd.error
            ? { errorCode: runEnd.error.code }
            : reqErrorCode !== undefined
              ? { errorCode: reqErrorCode }
              : {}),
        }
      : {}),
  };
};

const runDual = async (
  source: string,
  options?: {
    readonly args?: readonly Value[];
    readonly fuelPerRun?: number;
    readonly fuelSlice?: number;
    readonly message?: string;
  },
): Promise<{ readonly ts: DualRunOutcome; readonly wasm?: DualRunOutcome }> => {
  const ts = await runSingleScript(tsCore, false, source, options);
  if (!hasWasm) {
    return { ts };
  }
  const wasm = await runSingleScript(
    wasmCore as unknown as NorthTalkPkg,
    true,
    source,
    options,
  );
  expect(wasm.said).toEqual(ts.said);
  expect(wasm.slicedCount).toBe(ts.slicedCount);
  expect(wasm.outcome).toBe(ts.outcome);
  expect(wasm.result).toBe(ts.result);
  expect(wasm.errorCode).toBe(ts.errorCode);
  expect(wasm.vars).toEqual(ts.vars);
  expect(wasm.fuel).toBe(ts.fuel);
  expect(wasm.alloc).toBe(ts.alloc);
  expect(wasm.trace).toEqual(ts.trace);
  return { ts, wasm };
};

describe('Milestone 5.1: Joins, event waits, and shared timeouts', () => {
  test('wait all, wait first, wait each, empty Joins, fast failure, abandonment, Result Target timing, and single suspension', async () => {
    // Syntactically empty Joins are rejected by both Cores with `empty join`.
    const syntacticallyEmpty = mustTranspile(
      `on go() {
  wait all {}
}
`,
      'empty-join.nt',
    ).source;
    for (const [nt, useWasm] of [
      [tsCore, false],
      ...(hasWasm
        ? [[wasmCore as unknown as NorthTalkPkg, true] as const]
        : []),
    ] as const) {
      const core = await makeCore(nt, useWasm);
      const group = core.newGroup({ name: 'empty' });
      let caught: unknown;
      try {
        group.load({ name: 'main', source: syntacticallyEmpty });
      } catch (error) {
        caught = error;
      }
      expect(isLoadError(caught)).toBe(true);
      if (isLoadError(caught)) {
        expect(caught.diagnostics[0]!.code).toBe('empty join');
      }
    }

    const workerSrc = mustTranspile(
      `on fast(v) {
  wait 1 s
  return v * 2
}

on slow(v) {
  wait 5 s
  return v * 10
}

on failSoon() {
  wait 1 s
  throw {code: "boom", detail: "failed"}
}
`,
      'worker.nt',
    ).source;

    const mainSrc = mustTranspile(
      `state log = []

on runJoins() {
  // Dynamically empty Joins: wait all/each yield [], wait first raises 'no winner'.
  eAll = wait all {
    if false {
      wait send worker.fast(1)
    }
  }
  eFirst = ""
  try {
    wait first {
      if false {
        wait send worker.fast(1)
      }
    }
  } catch {code} {
    eFirst = code
  }
  eEach = wait each {
    if false {
      wait send worker.fast(1)
    }
  }
  append ["empty", eAll, eFirst, eEach] to log

  // wait all: single suspension at closing brace; member Result Targets stay
  // unset inside the Join body and populate when the Join completes.
  a = nothing
  beforeA = "unset"
  allRes = wait all {
    a = wait send worker.fast(3)
    beforeA = a
    b = wait send worker.slow(4)
  }
  append ["all", beforeA, a, b, allRes] to log

  // wait first: returns first completion and abandons slower member.
  firstRes = wait first {
    wait send worker.slow(9)
    wait send worker.fast(7)
  }
  append ["first", firstRes] to log

  // wait each: collects all outcomes including failures without aborting.
  eachRes = wait each {
    wait send worker.fast(5)
    wait send worker.failSoon()
  }
  append ["each", eachRes[0].ok, eachRes[0].value, eachRes[1].ok, eachRes[1].error.code, eachRes[1].error.error.code] to log

  // wait all fast failure cancels remaining branch.
  try {
    wait all {
      wait send worker.slow(1)
      wait send worker.failSoon()
    }
  } catch {code, error} {
    append ["all-fail", code, error.code] to log
  }
  return log
}
`,
      'main.nt',
    ).source;

    const runOn = async (nt: NorthTalkPkg, useWasm: boolean) => {
      const core = await makeCore(nt, useWasm);
      const trace: string[] = [];
      const group = core.newGroup({
        name: 'joins',
        trace: line => trace.push(line),
      });
      group.load({ name: 'worker', source: workerSrc });
      const main = group.load({ name: 'main', source: mainSrc });
      const req = main.request({ name: 'runJoins', args: [] });
      let now = 0n;
      let pump = group.pump(now);
      const reports: Report[] = [...pump.reports];
      for (let i = 0; i < 40; i++) {
        if (pump.state === 'idle' && pump.nextDeadline === undefined) {
          break;
        }
        if (pump.state === 'idle' && pump.nextDeadline !== undefined) {
          now = pump.nextDeadline;
        }
        pump = group.pump(now);
        reports.push(...pump.reports);
      }
      const val = await req.result;
      const runEnd = reports.find(
        r => r.kind === 'run end' && r.script === 'main',
      );
      return {
        trace,
        outcome: runEnd?.kind === 'run end' ? runEnd.outcome : undefined,
        result: val.toString(),
        fuel: runEnd?.kind === 'run end' ? runEnd.fuel : 0,
      };
    };

    const tsRes = await runOn(tsCore, false);
    expect(tsRes.outcome).toBe('completed');
    expect(tsRes.result).toBe(
      '[["empty", [], "no winner", []], ["all", nothing, 6, 40, [6, 40]], ["first", 14], ["each", true, 10, false, "send failed", "boom"], ["all-fail", "send failed", "boom"]]',
    );
    // Verify the 4 non-empty Joins each suspended ONCE at `end=join-end` on main's Run
    // and never suspended per inner `wait send` (`end=send-wait`).
    const mainRunLine = tsRes.trace.find(
      l => l.startsWith('run ') && l.includes('handler=runJoins'),
    );
    expect(mainRunLine).toBeDefined();
    const mainRunId = mainRunLine!.split(' ')[1]!;
    const mainSegLines = tsRes.trace.filter(l =>
      l.startsWith(`seg ${mainRunId} `),
    );
    const joinEndSegs = mainSegLines.filter(l => l.includes('end=join-end'));
    const memberSendWaitSegs = mainSegLines.filter(
      l => l.includes('end=send-wait') || l.includes('end=ask-wait'),
    );
    expect(joinEndSegs).toHaveLength(4);
    expect(memberSendWaitSegs).toHaveLength(0);

    if (hasWasm) {
      const wasmRes = await runOn(wasmCore as unknown as NorthTalkPkg, true);
      expect(wasmRes.result).toBe(tsRes.result);
      expect(wasmRes.fuel).toBe(tsRes.fuel);
      expect(wasmRes.trace).toEqual(tsRes.trace);
    }
  });

  test('event waits (wait for, wait from, multi-branch wait for, timeouts, guards) and shared timeout blocks', async () => {
    const mainSrc = mustTranspile(
      `state log = []

on start() {
  // Single event wait with guard & timeout (first ping ignored by guard, second matches).
  wait from peer for ping(n) or 10 s where n > 5
  append ["single", n] to log

  // Multi-branch wait for block with from, guard, and after.
  wait for {
    from peer: alert(msg) where msg != "skip" => append ["alert", msg] to log
    after 2 s => append ["after-fired"] to log
  }

  // Timeout firing on multi-branch wait for.
  wait for {
    from peer: neverHappens(x) => append ["never", x] to log
    after 1 s => {
      append ["timed-out"] to log
    }
  }

  // Shared timeout block cancels an inner long wait.
  try {
    timeout 2 s {
      wait 5 s
      append ["should-not-run"] to log
    }
  } catch {code} {
    append ["timeout-block", code] to log
  }

  // Alias 'with timeout of' also works.
  try {
    with timeout of 1 s {
      wait 3 s
    }
  } catch {code} {
    append ["with-timeout", code] to log
  }
  return log
}
`,
      'events.nt',
    ).source;

    const peerSrc = mustTranspile(
      `on drive() {
  send main.ping(2)
  send main.ping(9)
  wait 1 s
  send main.alert("skip")
  send main.alert("go")
}
`,
      'peer.nt',
    ).source;

    const runOn = async (nt: NorthTalkPkg, useWasm: boolean) => {
      const core = await makeCore(nt, useWasm);
      const trace: string[] = [];
      const group = core.newGroup({
        name: 'ev',
        trace: line => trace.push(line),
      });
      const main = group.load({ name: 'main', source: mainSrc });
      const peer = group.load({ name: 'peer', source: peerSrc });
      const req = main.request({ name: 'start', args: [] });
      peer.deliver({ name: 'drive', args: [] });
      let now = 0n;
      let pump = group.pump(now);
      const reports: Report[] = [...pump.reports];
      for (let i = 0; i < 40; i++) {
        if (pump.state === 'idle' && pump.nextDeadline === undefined) {
          break;
        }
        if (pump.state === 'idle' && pump.nextDeadline !== undefined) {
          now = pump.nextDeadline;
        }
        pump = group.pump(now);
        reports.push(...pump.reports);
      }
      const val = await req.result;
      const runEnd = reports.find(
        r =>
          r.kind === 'run end' &&
          r.script === 'main' &&
          r.outcome === 'completed',
      );
      return {
        trace,
        outcome: runEnd?.kind === 'run end' ? runEnd.outcome : undefined,
        result: val.toString(),
        fuel: runEnd?.kind === 'run end' ? runEnd.fuel : 0,
      };
    };

    const tsRes = await runOn(tsCore, false);
    expect(tsRes.outcome).toBe('completed');
    expect(tsRes.result).toBe(
      '[["single", 9], ["alert", "go"], ["timed-out"], ["timeout-block", "timeout"], ["with-timeout", "timeout"]]',
    );
    if (hasWasm) {
      const wasmRes = await runOn(wasmCore as unknown as NorthTalkPkg, true);
      expect(wasmRes.result).toBe(tsRes.result);
      expect(wasmRes.fuel).toBe(tsRes.fuel);
      expect(wasmRes.trace).toEqual(tsRes.trace);
    }
  });
});

describe('Milestone 5.2: Computed sends, Message Path, modifiers, pass, veto, tell block, the target', () => {
  test('computed sends, fallback on any message, pass, veto, deciding, queued/dropping/replacing, during, handler finally, and tell block', async () => {
    const childSrc = mustTranspile(
      `state log = []

on ping(x) {
  append ["child-ping", x, the target.name] to log
  pass
} finally {
  append ["child-finally"] to log
}

on check(val) deciding {
  if val == "bad" {
    veto "not allowed"
  }
  pass check
}

on any message(msg) {
  append ["child-fallback", msg.name, msg.args] to log
  pass any message
}

on work(n) queued {
  wait 1 s
  append ["queued", n] to log
}

on dropWork(n) dropping {
  wait 2 s
  append ["dropped-ran", n] to log
}

on replaceWork(n) replacing {
  wait 2 s
  append ["replaced-ran", n] to log
} finally {
  append ["replaced-finally", n] to log
}

on boom() {
  throw {code: "kaboom"}
}

on error(err) during failed {
  append ["error-handler", err.code, failed.name] to log
}

on runAll() {
  // Computed sends with positional, fallback, and spread.
  msgName = "ping"
  r1 = wait send me.(msgName)(42)
  r2 = wait send me.("unhandled")(1, ...[2, 3])

  // Queued runs both sequentially; dropping drops 2nd; replacing cancels 1st and runs 2nd.
  send me.work(1)
  send me.work(2)
  send me.dropWork(10)
  send me.dropWork(20)
  send me.replaceWork(100)
  send me.replaceWork(200)
  send me.boom()

  tell console {
    write("t1")
    write(["t2", 1][0])
  }
  wait 6 s
  return [r1, r2, log]
}
`,
      'child.nt',
    ).source;

    const parentSrc = mustTranspile(
      `on ping(x) {
  set the target.label = "visited"
  return x + 1
}

on check(val) deciding {
  return "allowed:" & val
}

on any message(msg) {
  return "parent-caught:" & msg.name
}
`,
      'parent.nt',
    ).source;

    const runOn = async (nt: NorthTalkPkg, useWasm: boolean) => {
      const core = await makeCore(nt, useWasm);
      const said: string[] = [];
      const trace: string[] = [];
      const consoleCap = makeConsole(core, nt, said);
      const group = core.newGroup({
        name: 'path',
        trace: line => trace.push(line),
      });
      const labels = new Map<string, string>();
      const nodeKind = core.defineObjectKind<{ id: string }>({
        name: 'Node',
        props: {
          name: {
            get: h => nt.text(h.native.id),
          },
          label: {
            get: h => nt.text(labels.get(h.native.id) ?? ''),
            set: (h, v) => {
              labels.set(h.native.id, v.asText() ?? v.toString());
            },
          },
        },
      });
      const parentObj = group.object(nodeKind, 'parent1', { id: 'parent1' });
      const childObj = group.object(nodeKind, 'btn1', { id: 'btn1' });
      group.setParent(childObj, parentObj);
      group.load({
        name: 'parent',
        owner: parentObj,
        source: parentSrc,
      });
      const childScript = group.load({
        name: 'child',
        owner: childObj,
        source: childSrc,
        grants: { console: consoleCap.grant('all', undefined) },
      });

      const dBad = group.decide(childObj, {
        name: 'check',
        args: [nt.text('bad')],
      });
      const dOk = group.decide(childObj, {
        name: 'check',
        args: [nt.text('ok')],
      });
      const runReq = group.request(childObj, { name: 'runAll', args: [] });
      let now = 0n;
      let pump = group.pump(now);
      const reports: Report[] = [...pump.reports];
      for (let i = 0; i < 60; i++) {
        if (pump.state === 'idle' && pump.nextDeadline === undefined) {
          break;
        }
        if (pump.state === 'idle' && pump.nextDeadline !== undefined) {
          now = pump.nextDeadline;
        }
        pump = group.pump(now);
        reports.push(...pump.reports);
      }
      const badDecision = await dBad.decided;
      const okDecision = await dOk.decided;
      const runVal = await runReq.result;
      void childScript;
      return {
        said,
        label: labels.get('btn1'),
        badDecision: {
          verdict: badDecision.verdict,
          reason: badDecision.vetoes[0]?.reason.toString(),
        },
        okDecision: { verdict: okDecision.verdict },
        result: runVal.toString(),
        trace,
      };
    };

    const tsRes = await runOn(tsCore, false);
    expect(tsRes.said).toEqual(['t1', 't2']);
    expect(tsRes.label).toBe('visited');
    expect(tsRes.badDecision).toEqual({
      verdict: 'vetoed',
      reason: '"not allowed"',
    });
    expect(tsRes.okDecision).toEqual({ verdict: 'allowed' });
    expect(tsRes.result).toContain('43');
    expect(tsRes.result).toContain('"parent-caught:unhandled"');
    expect(tsRes.result).toContain('["child-ping", 42, "btn1"]');
    expect(tsRes.result).toContain('["child-finally"]');
    expect(tsRes.result).toContain('["queued", 1]');
    expect(tsRes.result).toContain('["queued", 2]');
    expect(tsRes.result).toContain('["dropped-ran", 10]');
    expect(tsRes.result).not.toContain('["dropped-ran", 20]');
    expect(tsRes.result).toContain('["replaced-finally", 100]');
    expect(tsRes.result).not.toContain('["replaced-ran", 100]');
    expect(tsRes.result).toContain('["replaced-ran", 200]');
    expect(tsRes.result).toContain('["error-handler", "kaboom", "boom"]');

    if (hasWasm) {
      const wasmRes = await runOn(wasmCore as unknown as NorthTalkPkg, true);
      expect(wasmRes.said).toEqual(tsRes.said);
      expect(wasmRes.label).toBe(tsRes.label);
      expect(wasmRes.badDecision).toEqual(tsRes.badDecision);
      expect(wasmRes.okDecision).toEqual(tsRes.okDecision);
      expect(wasmRes.result).toBe(tsRes.result);
      expect(wasmRes.trace).toEqual(tsRes.trace);
    }
  });

  test('rejects forbidden suspension inside a deciding handler on both Cores', async () => {
    const src = mustTranspile(
      `on check(x) deciding {
  wait 1 s
  veto "late"
}
`,
      'bad-deciding.nt',
    ).source;

    for (const [nt, useWasm] of [
      [tsCore, false],
      ...(hasWasm
        ? [[wasmCore as unknown as NorthTalkPkg, true] as const]
        : []),
    ] as const) {
      const core = await makeCore(nt, useWasm);
      const group = core.newGroup({ name: 'deciding' });
      let caught: unknown;
      try {
        group.load({ name: 'main', source: src });
      } catch (error) {
        caught = error;
      }
      expect(isLoadError(caught)).toBe(true);
      if (isLoadError(caught)) {
        expect(caught.diagnostics[0]!.code).toBe('after a suspension');
      }
    }
  });
});

describe('Milestone 5.3: Structured error recovery (try / offer / recover / choose / catch / finally)', () => {
  test('resumed row accumulation yields [5, 0, 7] with exact TS and Zig WASM parity', async () => {
    const src = mustTranspile(
      `fn parseRow(row) {
  try {
    if row == "bad" {
      throw {code: "bad row", raw: row}
    }
    return row as number
  } offer useDefault(v) {
    return v
  }
}

fn processRows(rows) {
  out = []
  for row in rows {
    append parseRow(row) to out
  }
  return out
}

on go() {
  try {
    return processRows(["5", "bad", "7"])
  } recover {code: "bad row"} {
    choose useDefault(0)
  }
}
`,
      'recovery-rows.nt',
    ).source;

    const { ts } = await runDual(src);
    expect(ts.outcome).toBe('completed');
    expect(ts.result).toBe('[5, 0, 7]');
  });

  test('enforces nearest-name & exact-arity offer matching, pre-unwind cleanup order, and fallthrough decline', async () => {
    const src = mustTranspile(
      `state trace = []

fn innerOp(mode) {
  try {
    if mode == "arity" {
      throw {code: "bad-arity"}
    }
    throw {code: "fail", mode}
  } offer fallback(a) {
    append ["inner-1", a] to trace
    return a
  } finally {
    append ["inner-finally", mode] to trace
  }
}

fn middleOp(mode) {
  try {
    return innerOp(mode)
  } offer fallback(a, b) {
    append ["outer-2", a, b] to trace
    return a + b
  } offer outerOnly(a, b) {
    append ["outer-only", a, b] to trace
    return a + b
  } finally {
    append ["middle-finally", mode] to trace
  }
}

on go() {
  // 1. Recover runs BEFORE inner/middle finally; nearest offer by name (innerOp's fallback/1) resumes in place.
  r1 = ""
  try {
    r1 = middleOp("one")
  } recover {code: "fail", mode: "one"} {
    append ["recover-before-unwind", trace.length] to trace
    choose offer fallback(10)
  }

  // 2. Exact arity: inner offers fallback/1 shadowing middle's fallback/2 -> choosing fallback(20, 22) raises wrong arity!
  r2 = ""
  try {
    try {
      r2 = middleOp("arity")
    } recover {code: "bad-arity"} {
      choose fallback(20, 22)
    }
  } catch {code} {
    r2 = code
  }

  // 3. Outer offer reached by unique name unwinds inner finally then resumes middle.
  r3 = ""
  try {
    r3 = middleOp("outer")
  } recover {code: "fail", mode: "outer"} {
    choose outerOnly(20, 22)
  }

  // 4. Declining recovery (falling through recover without choose) unwinds through finally to catch.
  r4 = ""
  try {
    r4 = middleOp("decline")
  } recover {code: "fail", mode: "decline"} {
    append ["declined"] to trace
  } catch {code} {
    append ["caught", code] to trace
    r4 = code
  } finally {
    append ["outer-finally"] to trace
  }
  return [r1, r2, r3, r4, trace]
}
`,
      'recovery-order.nt',
    ).source;

    const { ts } = await runDual(src);
    expect(ts.outcome).toBe('completed');
    expect(ts.result).toBe(
      '[10, "wrong arity", 42, "fail", [["recover-before-unwind", 0], ["inner-1", 10], ["inner-finally", "one"], ["middle-finally", "one"], ["inner-finally", "arity"], ["middle-finally", "arity"], ["inner-finally", "outer"], ["outer-only", 20, 22], ["middle-finally", "outer"], ["declined"], ["inner-finally", "decline"], ["middle-finally", "decline"], ["caught", "fail"], ["outer-finally"]]]',
    );
  });

  test('enforces recovery policy restrictions (no suspension, no non-local exit from recover)', async () => {
    const suspendInRecover = mustTranspile(
      `on go() {
  try {
    throw {code: "e"}
  } recover _ {
    wait 1 s
  }
}
`,
      'rec-suspend.nt',
    ).source;

    const returnInRecover = mustTranspile(
      `on go() {
  try {
    throw {code: "e"}
  } recover _ {
    return 1
  }
}
`,
      'rec-return.nt',
    ).source;

    for (const [src, expectedCode] of [
      [suspendInRecover, "can't suspend here"],
      [returnInRecover, 'leaves recovery catch'],
    ] as const) {
      for (const [nt, useWasm] of [
        [tsCore, false],
        ...(hasWasm
          ? [[wasmCore as unknown as NorthTalkPkg, true] as const]
          : []),
      ] as const) {
        const core = await makeCore(nt, useWasm);
        const group = core.newGroup({ name: 'policy' });
        let caught: unknown;
        try {
          group.load({ name: 'main', source: src });
        } catch (error) {
          caught = error;
        }
        expect(isLoadError(caught)).toBe(true);
        if (isLoadError(caught)) {
          expect(caught.diagnostics[0]!.code).toBe(expectedCode);
        }
      }
    }
  });
});

describe('Milestone 5.4: Binary patterns/builders, remaining expressions, and Host Object elements', () => {
  test('binary build and pattern matching (integers, endianness, dynamic/pinned/paren sizes, bits, as text, rest)', async () => {
    const src = mustTranspile(
      `on go() {
  payload = "Hi!"
  tag = 2
  wire = <<0x02, 513 as uint16 little, -2 as int8, payload.length as uint8, payload, 5 as 3 bits, 21 as 5 bits, "OK">>

  let <<0x02, numLe: uint16 little, signed: int8, len: uint8, body: len bytes as text, hi: 3 bits, lo: 5 bits, ...tail as text>> = wire

  // Pinned size & expression size in parentheses.
  n = 2
  buf = <<10, 20, 30, 40, 50, 60>>
  let <<head: ^n bytes, mid: (^n * 2) bytes>> = buf

  // Dynamic prep inside binary build.
  xs = [7, 8]
  i = 1
  built = <<xs[i] as uint8, (xs[0] + 1) as uint8>>

  // Mismatch raises no match.
  mismatch = "none"
  try {
    let <<0xFF, ..._>> = wire
  } catch {code} {
    mismatch = code
  }

  return [numLe, signed, len, body, hi, lo, tail, head.length, mid.length, built[0], built[1], mismatch]
}
`,
      'binary.nt',
    ).source;

    const { ts } = await runDual(src);
    expect(ts.outcome).toBe('completed');
    expect(ts.result).toBe(
      '[513, -2, 3, "Hi!", 5, 21, "OK", 2, 4, 8, 8, "no match"]',
    );
  });

  test('can be, contains, begins with, ends with, comes before/after, not in, and ignoring case', async () => {
    const src = mustTranspile(
      `on go() {
  checks = [
    "42" can be number,
    "nope" can be number,
    "Hello World" contains "world" ignoring case,
    "Hello World" contains "world",
    "Hello World" begins with "HELLO" ignoring case,
    "Hello World" ends with "WORLD" ignoring case,
    "alpha" comes before "Beta" ignoring case,
    "Beta" comes after "alpha" ignoring case,
    "abc" == "ABC" ignoring case,
    "abc" != "ABC" ignoring case,
    "x" not in ["a", "b"],
    "A" in ["a", "b"] ignoring case,
    "A" not in ["a", "b"] ignoring case,
  ]
  return checks
}
`,
      'comparisons.nt',
    ).source;

    const { ts } = await runDual(src);
    expect(ts.outcome).toBe('completed');
    expect(ts.result).toBe(
      '[true, false, true, false, true, true, true, true, true, false, true, true, false]',
    );
  });

  test('Host Object Element References ([element 0], [element -1], [element 0:2], set box[element 0].label)', async () => {
    const src = mustTranspile(
      `on go(box) {
  first = box[element 0].label
  last = box[element -1].label
  sub = box[element 0:2]
  set box[element 0].label = "Updated"
  return [first, last, sub.length, box[element 0].label, box.elements.length]
}
`,
      'elements.nt',
    ).source;

    const runOn = async (nt: NorthTalkPkg, useWasm: boolean) => {
      const core = await makeCore(nt, useWasm);
      const group = core.newGroup({ name: 'objs' });
      const itemLabels = ['A', 'B', 'C'];
      const itemKind = core.defineObjectKind<{ idx: number }>({
        name: 'Item',
        props: {
          label: {
            get: h => nt.text(itemLabels[h.native.idx]!),
            set: (h, v) => {
              itemLabels[h.native.idx] = v.asText() ?? v.toString();
            },
          },
        },
      });
      const items = [0, 1, 2].map(idx =>
        group.object(itemKind, `item-${idx}`, { idx }),
      );
      const boxKind = core.defineObjectKind<undefined>({
        name: 'Box',
        props: {},
        elements: {
          shape: nt.shape.object(itemKind),
          count: () => nt.num(items.length),
          countCost: { fuel: 0 },
          at: (_h, idx) => {
            const pos = idx < 0 ? items.length + idx : idx - 1;
            return items[pos]?.value ?? nt.nothing;
          },
          atCost: { fuel: 0 },
          find: (_h, name) =>
            items.find((_, i) => itemLabels[i] === name)?.value ?? nt.nothing,
          findCost: { fuel: 0 },
        },
      });
      const box = group.object(boxKind, 'box1', undefined);
      const script = group.load({ name: 'main', source: src });
      const req = script.request({ name: 'go', args: [box.value] });
      const pump = group.pump(0n);
      const val = await req.result;
      const runEnd = pump.reports.find(r => r.kind === 'run end');
      return {
        outcome: runEnd?.kind === 'run end' ? runEnd.outcome : undefined,
        result: val.toString(),
        itemLabels,
      };
    };

    const tsRes = await runOn(tsCore, false);
    expect(tsRes.outcome).toBe('completed');
    expect(tsRes.result).toBe('["A", "C", 2, "Updated", 3]');
    expect(tsRes.itemLabels).toEqual(['Updated', 'B', 'C']);

    if (hasWasm) {
      const wasmRes = await runOn(wasmCore as unknown as NorthTalkPkg, true);
      expect(wasmRes.result).toBe(tsRes.result);
      expect(wasmRes.itemLabels).toEqual(tsRes.itemLabels);
    }
  });
});

const runWebhookScenario = async (
  nt: NorthTalkPkg,
  useWasm: boolean,
  source: string,
) => {
  const core = await makeCore(nt, useWasm);
  const trace: string[] = [];
  const recorded: { readonly outcome: string; readonly type: string }[] = [];
  const ruleTable: Readonly<
    Record<string, { readonly retries: number; readonly target: string }>
  > = {
    'order.created': { target: 'fulfilment', retries: 1 },
    'invoice.paid': { target: 'accounts', retries: 0 },
  };
  type PendingPost = {
    readonly call: {
      answer(value: Value): void;
      fail(error: tsCore.ScriptError): void;
      readonly signal: AbortSignal;
    };
    readonly target: string;
  };
  const pendingPosts: PendingPost[] = [];
  const abortedTargets: string[] = [];

  const rulesCap = core.defineCapability<undefined>()('rules', {
    match: {
      mode: 'immediate',
      args: [nt.shape.text],
      result: nt.shape.oneOf(
        nt.shape.nothing,
        nt.shape.map({ target: nt.shape.text, retries: nt.shape.number }),
      ),
      cost: { fuel: 25 },
      do: (_call, kind) => {
        const found = ruleTable[kind];
        return found
          ? nt.record({
              target: nt.text(found.target),
              retries: nt.num(found.retries),
            })
          : nt.nothing;
      },
    },
    record: {
      mode: 'immediate',
      args: [nt.shape.text, nt.shape.oneOf(nt.shape.text, nt.shape.number)],
      result: nt.shape.number,
      cost: { fuel: 25 },
      do: (_call, type, outcome) => {
        recorded.push({
          type,
          outcome: outcome.asText() ?? outcome.toString(),
        });
        return nt.num(recorded.length);
      },
    },
  });

  const outboundCap = core.defineCapability<undefined>()('outbound', {
    post: {
      mode: 'suspending',
      args: [nt.shape.text, nt.shape.any],
      result: nt.shape.number,
      errors: [
        { code: 'unknown target' },
        { code: 'rejected', fields: { status: nt.shape.number } },
        { code: 'unreachable' },
      ],
      cost: { fuel: 40 },
      maxPendingMs: 2000,
      start: (call, target) => {
        pendingPosts.push({ call, target });
        call.signal.addEventListener('abort', () => {
          abortedTargets.push(target);
        });
      },
    },
  });

  const group = core.newGroup({
    name: 'webhooks',
    trace: line => trace.push(line),
  });
  const script = group.load({
    name: 'rules',
    source,
    grants: {
      rules: rulesCap.grant('all', undefined),
      outbound: outboundCap.grant('all', undefined),
    },
  });

  let now = 0n;
  const results: string[] = [];
  let totalFuel = 0;
  let totalAlloc = 0;

  const pumpAll = () => {
    const p = group.pump(now);
    for (const r of p.reports) {
      if (r.kind === 'run end') {
        totalFuel += r.fuel;
        totalAlloc += r.alloc;
      }
    }
    return p;
  };

  const sendEvent = (type: string, id: number, signal?: AbortSignal) => {
    const req = script.request(
      {
        name: 'event',
        args: [
          nt.record({
            type: nt.text(type),
            data: nt.record({ id: nt.num(id) }),
          }),
        ],
      },
      signal ? { signal } : undefined,
    );
    void req.result.then(
      v => results.push(v.toString()),
      error => results.push(`rejected:${(error as { code?: string }).code}`),
    );
    return req;
  };

  // 1. Unmatched event -> immediate ignored.
  now += SECOND;
  sendEvent('user.signup', 7);
  pumpAll();

  // 2. order.created -> pending post, responds 202.
  now += SECOND;
  sendEvent('order.created', 41);
  pumpAll();
  pendingPosts.shift()!.call.answer(nt.num(202));
  pumpAll();

  // 3. invoice.paid -> 500 rejected, 0 retries.
  now += SECOND;
  sendEvent('invoice.paid', 9);
  pumpAll();
  pendingPosts
    .shift()!
    .call.fail(
      new nt.ScriptError('rejected', '', nt.record({ status: nt.num(500) })),
    );
  pumpAll();

  // 4. order.created -> unreachable -> waits 1 s -> retries -> 200.
  now += SECOND;
  sendEvent('order.created', 42);
  pumpAll();
  pendingPosts.shift()!.call.fail(new nt.ScriptError('unreachable', ''));
  pumpAll();
  now += SECOND;
  pumpAll();
  pendingPosts.shift()!.call.answer(nt.num(200));
  pumpAll();

  // 5. invoice.paid -> never answers -> maxPendingMs (2 s) timeout aborts fetch.
  now += SECOND;
  sendEvent('invoice.paid', 10);
  pumpAll();
  pendingPosts.shift();
  now += 3n * SECOND;
  pumpAll();

  // 6. Client cancels in-flight request -> abandons fetch.
  now += SECOND;
  const client6 = new AbortController();
  sendEvent('order.created', 43, client6.signal);
  pumpAll();
  pendingPosts.shift();
  client6.abort();
  pumpAll();

  // Let microtasks flush for request promises.
  await Promise.resolve();
  await Promise.resolve();

  const vars: Record<string, string> = {};
  for (const [k, v] of group.inspect().scripts[0]!.vars) {
    vars[k] = v.toString();
  }
  const saved = group.save();
  return {
    results,
    recorded,
    abortedTargets,
    vars,
    totalFuel,
    totalAlloc,
    savedBytes: saved.length,
    trace,
  };
};

describe('Milestone 5.5: Dual-Core save/restore, preemption, limits, Host failures, and Webhook rules port', () => {
  test('save/restore across suspending Join and timer agrees bit-for-bit on TS and Zig WASM', async () => {
    const workerSrc = mustTranspile(
      `on doubleLater(x) {
  wait 2 s
  return x * 2
}
`,
      'w.nt',
    ).source;

    const mainSrc = mustTranspile(
      `state done = []

on run() {
  xs = [10, 20]
  idx = 1
  picked = xs[idx]
  res = wait all {
    wait send worker.doubleLater(picked)
    wait send worker.doubleLater(5)
  }
  done = res
  return done
}
`,
      'm.nt',
    ).source;

    const runWithSaveRestore = async (nt: NorthTalkPkg, useWasm: boolean) => {
      const core = await makeCore(nt, useWasm);
      const trace: string[] = [];
      const group = core.newGroup({
        name: 'sr',
        trace: line => trace.push(line),
      });
      group.load({ name: 'worker', source: workerSrc });
      const main = group.load({ name: 'main', source: mainSrc });
      main.deliver({ name: 'run', args: [] });

      // Pump once: suspends mid-Join on the 2 s timer.
      const p1 = group.pump(0n);
      expect(p1.state).toBe('idle');
      expect(p1.nextDeadline).toBe(2n * SECOND);
      const saved = group.save();

      // Restore into a fresh Group on the SAME Core and finish the run.
      const trace2: string[] = [];
      const { group: restored } = core.restore(saved, {
        name: 'sr',
        grants: () => undefined,
        libraries: [],
        onMismatch: 'reject',
        resolve: () => undefined,
        trace: line => trace2.push(line),
      });
      const p2 = restored.pump(2n * SECOND);
      const runEnd = p2.reports.find(
        r => r.kind === 'run end' && r.script === 'main',
      );
      const doneVar = restored
        .inspect()
        .scripts.find(s => s.name === 'main')
        ?.vars.find(([k]) => k === 'done')?.[1]
        ?.toString();
      return {
        outcome: runEnd?.kind === 'run end' ? runEnd.outcome : undefined,
        result: doneVar,
        fuel: runEnd?.kind === 'run end' ? runEnd.fuel : 0,
        savedBytes: saved.length,
        trace1: trace,
        trace2,
      };
    };

    const tsRes = await runWithSaveRestore(tsCore, false);
    expect(tsRes.outcome).toBe('completed');
    expect(tsRes.result).toBe('[40, 10]');

    if (hasWasm) {
      const wasmRes = await runWithSaveRestore(
        wasmCore as unknown as NorthTalkPkg,
        true,
      );
      expect(wasmRes.result).toBe(tsRes.result);
      expect(wasmRes.fuel).toBe(tsRes.fuel);
      expect(wasmRes.trace1).toEqual(tsRes.trace1);
      expect(wasmRes.trace2).toEqual(tsRes.trace2);
    }
  });

  test('preemption (fuelSlice) and resource limits (fuelPerRun) match across TS and Zig WASM', async () => {
    const loopSrc = mustTranspile(
      `on go() {
  sum = 0
  for i in 1..40 {
    sum += i
  }
  return sum
}
`,
      'preempt.nt',
    ).source;

    // Preemption across multiple segments slices at least once and completes with exact parity.
    const preempted = await runDual(loopSrc, { fuelSlice: 30 });
    expect(preempted.ts.slicedCount).toBeGreaterThan(0);
    expect(preempted.ts.outcome).toBe('completed');
    expect(preempted.ts.result).toBe('820');

    // Tight per-run fuel budget faults with `limit fault` identically on both Cores.
    const limited = await runDual(loopSrc, { fuelPerRun: 20 });
    expect(limited.ts.outcome).toBe('limit fault');
  });

  test('mixed-source port of impl/ts/examples/webhooks/rules.talk matches .talk on both TS and Zig WASM with Fuel/alloc/state measurement', async () => {
    const webhooksTalkPath = new URL(
      '../../../impl/ts/examples/webhooks/rules.talk',
      import.meta.url,
    );
    const webhooksManifestPath = new URL(
      '../../../impl/ts/examples/webhooks/webhooks.talk-manifest.json',
      import.meta.url,
    );
    const talkSource = readFileSync(webhooksTalkPath, 'utf8');
    const manifestJson = JSON.parse(readFileSync(webhooksManifestPath, 'utf8'));

    const compactSource = `// rules.nt: Compact port of impl/ts/examples/webhooks/rules.talk
state delivered = 0
state failed = []

on event({type: kind, data}) {
  rule = ask rules.match(kind)
  if rule is nothing {
    ask rules.record(kind, "ignored")
    return {status: "ignored"}
  }
  attempt = 0
  status = nothing
  loop {
    attempt += 1
    try {
      status = wait ask outbound.post(rule.target, data)
    } catch {code} {
      status = code
    }
    if status is number || attempt > rule.retries {
      break
    }
    wait 1 s
  }
  ask rules.record(kind, status)
  if status is number {
    delivered += 1
  } else {
    append kind to failed
  }
  return {status, attempts: attempt}
}
`;

    const transpiled = mustTranspile(compactSource, 'rules.nt', manifestJson);

    const talkTs = await runWebhookScenario(tsCore, false, talkSource);
    const compactTs = await runWebhookScenario(
      tsCore,
      false,
      transpiled.source,
    );

    // Exact functional equivalence between rules.talk and rules.nt!
    expect(compactTs.results).toEqual(talkTs.results);
    expect(compactTs.recorded).toEqual(talkTs.recorded);
    expect(compactTs.abortedTargets).toEqual(talkTs.abortedTargets);
    expect(compactTs.vars).toEqual(talkTs.vars);
    expect(compactTs.vars).toEqual({
      delivered: '2',
      failed: '["invoice.paid", "invoice.paid"]',
    });
    expect(compactTs.abortedTargets).toEqual(['accounts', 'fulfilment']);
    // Compact port must not regress Fuel, alloc, or retained state size vs hand-written rules.talk.
    expect(compactTs.totalFuel).toBeLessThanOrEqual(talkTs.totalFuel);
    expect(compactTs.totalAlloc).toBeLessThanOrEqual(talkTs.totalAlloc);
    expect(compactTs.savedBytes).toBeLessThanOrEqual(talkTs.savedBytes);

    if (hasWasm) {
      const talkWasm = await runWebhookScenario(
        wasmCore as unknown as NorthTalkPkg,
        true,
        talkSource,
      );
      const compactWasm = await runWebhookScenario(
        wasmCore as unknown as NorthTalkPkg,
        true,
        transpiled.source,
      );
      expect(compactWasm.results).toEqual(compactTs.results);
      expect(compactWasm.recorded).toEqual(compactTs.recorded);
      expect(compactWasm.abortedTargets).toEqual(compactTs.abortedTargets);
      expect(compactWasm.vars).toEqual(compactTs.vars);
      expect(compactWasm.totalFuel).toBe(compactTs.totalFuel);
      expect(compactWasm.totalAlloc).toBe(compactTs.totalAlloc);
      expect(compactWasm.trace).toEqual(compactTs.trace);
      expect(talkWasm.totalFuel).toBe(talkTs.totalFuel);
    }
  });
});

describe('Milestone 5.6: Review regressions (lexer, waits, timeouts, binary builds, function-value waits)', () => {
  test('allows timeout and after as local variables in comparisons and division', async () => {
    const src = mustTranspile(
      `fn callTimeout(x) {
  return x + 1
}

on go() {
  timeout = 4
  after = 10
  return [timeout < 2, timeout / 2, after < 2, after / 2, callTimeout(timeout)]
}
`,
      'ctx-vars.nt',
    ).source;
    const res = await runDual(src);
    expect(res.ts.outcome).toBe('completed');
    expect(res.ts.result).toBe('[false, 2, false, 5, 5]');
  });

  test('supports parenthesised/bracketed timeout blocks, wait from/after expressions, and duration-variable wait from', async () => {
    const peerSrc = mustTranspile(
      `on drive() {
  send main.ping(7)
  wait 1 s
  send main.ready("go")
}
`,
      'peer-expr.nt',
    ).source;

    const mainSrc = mustTranspile(
      `on start(obj) {
  d = 1 s
  // Named Script filter in wait from with dynamic timeout expression (must not hoist bare Script name).
  delays = [5 s]
  i = 0
  wait from peer for ping(n) or delays[i]

  // Wait block with bare Script filter + dynamic after, plus parenthesised after (d) and from (obj).
  b1 = ""
  wait for {
    from peer: ready(tag) => {
      b1 = tag
    }
    after delays[i] => {
      b1 = "late"
    }
  }

  b2 = ""
  wait for {
    from (obj): never() => {
      b2 = "never"
    }
    after (d) => {
      b2 = "after-paren"
    }
  }

  // Parenthesised Host Object sender in single wait from ... for ...
  wait from (obj) for selfPing(sp) or 1 s

  // Parenthesised and subscripted timeout blocks.
  t1 = ""
  try {
    timeout (d) {
      wait 5 s
    }
  } catch {code} {
    t1 = code
  }
  t2 = ""
  try {
    timeout [1 s][0] {
      wait 5 s
    }
  } catch {code} {
    t2 = code
  }

  // Duration wait using a local named 'from'.
  from = 0 s
  wait from
  return [t1, t2, n, b1, b2, sp]
}
`,
      'main-expr.nt',
    ).source;

    const runOn = async (nt: NorthTalkPkg, useWasm: boolean) => {
      const core = await makeCore(nt, useWasm);
      const group = core.newGroup({ name: 'expr-waits' });
      const sensorKind = core.defineObjectKind<undefined>({
        name: 'sensor',
        props: {},
      });
      const sensor = group.object(sensorKind, 's1', undefined);
      const main = group.load({ name: 'main', source: mainSrc });
      const peer = group.load({ name: 'peer', source: peerSrc });
      const req = main.request({ name: 'start', args: [sensor.value] });
      peer.deliver({ name: 'drive', args: [] });
      let now = 0n;
      let pump = group.pump(now);
      for (let step = 0; step < 50; step++) {
        if (pump.state === 'idle' && pump.nextDeadline === undefined) {
          break;
        }
        if (pump.state === 'idle' && pump.nextDeadline !== undefined) {
          now = pump.nextDeadline;
        }
        pump = group.pump(now);
      }
      return (await req.result).toString();
    };

    const tsOut = await runOn(tsCore, false);
    expect(tsOut).toBe(
      '["timeout", "timeout", 7, "go", "after-paren", nothing]',
    );
    if (hasWasm) {
      expect(await runOn(wasmCore as unknown as NorthTalkPkg, true)).toBe(
        tsOut,
      );
    }
  });

  test('captures WaitBlockStmt Result Target at branch entry before branch body modifies it', async () => {
    const workerSrc = mustTranspile(
      `on dbl(v) {
  return v * 2
}

on trigger() {
  send main.tick(50)
}
`,
      'w-res.nt',
    ).source;

    const mainSrc = mustTranspile(
      `on start() {
  inner = 0
  r = wait for {
    tick(v) => {
      inner = wait send worker.dbl(v)
    }
    after 5 s => {
      inner = -1
    }
  }
  return [r.name, r.args[0], inner]
}
`,
      'm-res.nt',
    ).source;

    const runOn = async (nt: NorthTalkPkg, useWasm: boolean) => {
      const core = await makeCore(nt, useWasm);
      const group = core.newGroup({ name: 'wait-target' });
      const main = group.load({ name: 'main', source: mainSrc });
      const worker = group.load({ name: 'worker', source: workerSrc });
      const req = main.request({ name: 'start', args: [] });
      worker.deliver({ name: 'trigger', args: [] });
      let now = 0n;
      let pump = group.pump(now);
      for (let step = 0; step < 30; step++) {
        if (pump.state === 'idle' && pump.nextDeadline === undefined) {
          break;
        }
        if (pump.state === 'idle' && pump.nextDeadline !== undefined) {
          now = pump.nextDeadline;
        }
        pump = group.pump(now);
      }
      return (await req.result).toString();
    };

    const tsOut = await runOn(tsCore, false);
    expect(tsOut).toBe('["tick", 50, 100]');
    if (hasWasm) {
      expect(await runOn(wasmCore as unknown as NorthTalkPkg, true)).toBe(
        tsOut,
      );
    }
  });

  test('validates binary build fields left-to-right, parenthesises named build sizes, supports nested builds and inner text patterns', async () => {
    const src = mustTranspile(
      `on go() {
  // 1. Named byte size in binary build lowers to (n) bytes.
  n = 1
  sized = <<"x" as n bytes as text>>

  // 2. Nested binary build expressions.
  nested = <<1, <<2, 3>>>>

  // 3. Text pattern inside binary build expression.
  fromPat = <<(replace <"a"> in "aa" with "b")>>

  // 4. Bit-field run before a field requiring prep stays byte-aligned.
  xs = [9]
  i = 0
  withBits = <<0xA as 4 bits, 0x5 as 4 bits, xs[i]>>

  // 5. Earlier invalid byte field raises 'out of range' before later field prep divides by zero.
  zero = 0
  errCode = ""
  try {
    bad = <<256, xs[1 / zero]>>
  } catch {code} {
    errCode = code
  }

  return [sized, nested, fromPat, withBits, errCode]
}
`,
      'bin-regressions.nt',
    ).source;

    const res = await runDual(src);
    expect(res.ts.outcome).toBe('completed');
    expect(res.ts.result).toBe(
      '[<<0x78>>, <<0x01, 0x02, 0x03>>, <<0x62, 0x62>>, <<0xA5, 0x09>>, "out of range"]',
    );
  });

  test('supports waiting on Function Values via CallStatement with and wait', async () => {
    const workerSrc = mustTranspile(
      `on makeAdder(base) {
  return (x) => {
    wait 1 s
    return base + x
  }
}

on makeTripler() {
  return (v) => {
    wait 1 s
    return v * 3
  }
}
`,
      'fn-worker.nt',
    ).source;

    const mainSrc = mustTranspile(
      `fn pick(fnVal) {
  return fnVal
}

on start() {
  add10 = wait send worker.makeAdder(10)
  // Bare CallStmt with and wait (populates it) and Result Target form.
  add10(5) and wait
  firstVal = it
  secondVal = add10(7) and wait
  // Chained computed callee with and wait.
  tripler = wait send worker.makeTripler()
  thirdVal = pick(tripler)(4) and wait
  // Non-name-rooted callee (index into list) with and wait.
  fns = [tripler]
  fourthVal = fns[0](5) and wait
  return [firstVal, secondVal, thirdVal, fourthVal]
}
`,
      'fn-main.nt',
    ).source;

    const runOn = async (nt: NorthTalkPkg, useWasm: boolean) => {
      const core = await makeCore(nt, useWasm);
      const group = core.newGroup({ name: 'fn-wait' });
      const main = group.load({ name: 'main', source: mainSrc });
      group.load({ name: 'worker', source: workerSrc });
      const req = main.request({ name: 'start', args: [] });
      let now = 0n;
      let pump = group.pump(now);
      for (let step = 0; step < 40; step++) {
        if (pump.state === 'idle' && pump.nextDeadline === undefined) {
          break;
        }
        if (pump.state === 'idle' && pump.nextDeadline !== undefined) {
          now = pump.nextDeadline;
        }
        pump = group.pump(now);
      }
      return (await req.result).toString();
    };

    const tsOut = await runOn(tsCore, false);
    expect(tsOut).toBe('[15, 17, 12, 15]');
    if (hasWasm) {
      expect(await runOn(wasmCore as unknown as NorthTalkPkg, true)).toBe(
        tsOut,
      );
    }
  });
});
