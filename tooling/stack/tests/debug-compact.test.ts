import { describe, expect, test } from 'bun:test';
import { compileSource, newGroup, restore } from '@northtalk/ts';
import { transpile, type CompactSourceMap } from '@northtalk/compact';
import { LiveDebugger, ReplayDebugger } from '../src/debug';

describe('Compact (.nt) debugging in LiveDebugger', () => {
  test('maps breakpoints, stepping, stack frames, watches, and hides synthetic temporaries', () => {
    const ntSource = `/// Index helper.
fn pickIndex() {
  return 1
}

on go() {
  add = 10
  items = ["zero", "one", "two"]
  chosen = items[pickIndex()]
  result = add + 5
  return chosen
}
`;
    const translated = transpile(ntSource, { filename: 'demo.nt' });
    expect(translated.ok).toBe(true);
    if (!translated.ok) {
      return;
    }

    const trace: string[] = [];
    const group = newGroup({
      name: 'dbg',
      trace: line => trace.push(line),
    });
    const script = group.load({ name: 'demo', source: translated.source });
    const debug = new LiveDebugger(group, { now: () => 0n });
    debug.registerSource(
      compileSource(translated.source, { name: 'demo' }).unit!,
      'demo',
      translated.map,
    );

    // Blank line 5 is unverified; authored statement lines verify.
    const bpBlank = debug.setBreakpoints([
      { unit: 'demo', script: 'demo', line: 5 },
    ]);
    expect(bpBlank[0]!.verified).toBe(false);

    // Set breakpoint on line 9 (`chosen = items[pickIndex()]`) and line 10 (`result = add + 5`).
    const bps = debug.setBreakpoints([
      { unit: 'demo', script: 'demo', line: 9 },
      { unit: 'demo', script: 'demo', line: 10 },
    ]);
    expect(bps[0]!.verified).toBe(true);
    expect(bps[0]!.line).toBe(9);
    expect(bps[1]!.verified).toBe(true);
    expect(bps[1]!.line).toBe(10);

    script.deliver({ name: 'go' });
    const firstPause = debug.pump(0n);
    expect(firstPause.state).toBe('paused');
    if (firstPause.state !== 'paused') {
      return;
    }
    // Paused at authored line 9!
    expect(firstPause.pause.line).toBe(9);

    // Step into `pickIndex()` — stack frames map to authored `.nt` lines (line 3 inside `pickIndex`, line 9 caller).
    const steppedIn = debug.step();
    expect(steppedIn.state).toBe('paused');
    if (steppedIn.state === 'paused') {
      expect(steppedIn.pause.line).toBe(3);
    }
    const snapIn = debug.snapshot();
    const framesIn = snapIn.scripts[0]!.runs[0]!.frames;
    expect(framesIn.map(f => f.line)).toEqual([9, 3]);

    // Step out back to `go`, then continue to line 10 (`result = add + 5`).
    const resumed = debug.resume();
    expect(resumed.state).toBe('paused');
    if (resumed.state !== 'paused') {
      return;
    }
    expect(resumed.pause.line).toBe(10);

    // Normal user view hides synthetic `_nt_*` temporaries and shows renamed local `add` as `add`!
    const snap = debug.snapshot();
    const locals = snap.scripts[0]!.runs[0]!.frames[0]!.locals;
    const localNames = locals.map(([name]) => name);
    expect(localNames).toContain('add');
    expect(localNames).toContain('items');
    expect(localNames).toContain('chosen');
    for (const synth of translated.map.syntheticLocals ?? []) {
      expect(localNames).not.toContain(synth);
    }
    // Opting in with `includeSynthetic: true` exposes synthetic temporaries.
    const rawLocals = debug
      .snapshot({ includeSynthetic: true })
      .scripts[0]!.runs[0]!.frames[0]!.locals.map(([name]) => name);
    expect(
      rawLocals.some(n => (translated.map.syntheticLocals ?? []).includes(n)),
    ).toBe(true);

    // Watches evaluate Compact syntax: zero-based indexing + renamed local `add`!
    const w1 = debug.evaluateWatch('items[0]');
    expect('value' in w1 && w1.value.asText()).toBe('zero');
    const w2 = debug.evaluateWatch('add + 5');
    expect('value' in w2 && w2.value.toString()).toBe('15');
    const w3 = debug.evaluateWatch('chosen');
    expect('value' in w3 && w3.value.asText()).toBe('one');

    // Step over line 10 -> lands on authored line 11 (`return chosen`), skipping any synthetic statements.
    const stepNext = debug.stepOver();
    expect(stepNext.state).toBe('paused');
    if (stepNext.state === 'paused') {
      expect(stepNext.pause.line).toBe(11);
    }

    const done = debug.resume();
    expect('reports' in done).toBe(true);
    if ('reports' in done) {
      const end = done.reports.find(r => r.kind === 'run end');
      expect(end?.kind === 'run end' && end.result?.asText()).toBe('one');
    }
  });

  test('maps runtime errors to authored spans while preserving raw Trace locations', () => {
    const ntSource = `// header comment
on boom() {
  x = 10
  y = x / 0
  return y
}
`;
    const translated = transpile(ntSource, { filename: 'boom.nt' });
    expect(translated.ok).toBe(true);
    if (!translated.ok) {
      return;
    }
    // Line 4 in `.nt` (`  y = x / 0`) maps to line 3 in generated `.talk` (`  put x / 0 into y`)
    // because the header comment is stripped in `.talk`!
    expect(translated.source.split('\n')[2]).toContain('x / 0');

    const trace: string[] = [];
    const group = newGroup({
      name: 'errdbg',
      trace: line => trace.push(line),
    });
    const script = group.load({ name: 'boom', source: translated.source });
    const debug = new LiveDebugger(group, { now: () => 0n });
    debug.registerSource(
      compileSource(translated.source, { name: 'boom' }).unit!,
      'boom',
      translated.map,
    );
    debug.pauseOn({ error: true });

    script.deliver({ name: 'boom' });
    const paused = debug.pump(0n);
    expect(paused.state).toBe('paused');
    if (paused.state === 'paused') {
      expect(paused.pause.reason).toBe('error');
      // Authored `.nt` line 4, column 9 (`/`).
      expect(paused.pause.line).toBe(4);
      expect(paused.pause.col).toBe(9);
    }

    const finished = debug.resume();
    expect('reports' in finished).toBe(true);
    if ('reports' in finished) {
      const end = finished.reports.find(r => r.kind === 'run end');
      expect(end?.kind === 'run end' && end.at?.line).toBe(4);
      expect(end?.kind === 'run end' && end.at?.col).toBe(9);
    }

    // Raw Trace MUST preserve the generated `.talk` position (line 3), NOT the authored line 4!
    const errorTrace = trace.find(l => l.includes('outcome=errored'));
    expect(errorTrace).toBeDefined();
    expect(errorTrace).toContain('line: 3, column: 9');
  });

  test('keeps source and source map paired across Fix-and-Continue reload and saved sessions', () => {
    const v1 = `state count = 1

on run() {
  count += 1
  return count
}
`;
    const t1 = transpile(v1, { filename: 'counter.nt' });
    expect(t1.ok).toBe(true);
    if (!t1.ok) {
      return;
    }

    const group = newGroup({ name: 'reload' });
    const script = group.load({ name: 'counter', source: t1.source });
    let now = 1_000_000n;
    const debug = new LiveDebugger(group, { now: () => (now += 1000n) });
    debug.registerSource(
      compileSource(t1.source, { name: 'counter' }).unit!,
      'counter',
      t1.map,
    );
    debug.setBreakpoints([{ unit: 'counter', script: 'counter', line: 4 }]);

    script.deliver({ name: 'run' });
    const p1 = debug.pump();
    expect(p1.state).toBe('paused');

    // Edit v2: add two comment lines at the top and change `+ 1` to `+ 10`.
    const v2 = `// edited
// shifted lines
state count = 1

on run() {
  count += 10
  return count
}
`;
    const t2 = transpile(v2, { filename: 'counter.nt' });
    expect(t2.ok).toBe(true);
    if (!t2.ok) {
      return;
    }

    // Rebind breakpoint to line 6 in v2 via Fix and Continue.
    debug.setBreakpoints([{ unit: 'counter', script: 'counter', line: 6 }]);
    const fixed = debug.fixAndContinue(
      t2.source,
      'carry variables',
      compileSource(t2.source, { name: 'counter' }).unit!,
      t2.map,
    );
    expect(fixed.state).toBe('paused');
    if (fixed.state === 'paused') {
      // Paused at the start of `run` in v2 (authored line 6)!
      expect(fixed.pause.line).toBe(6);
    }

    const done = debug.resume();
    expect('reports' in done).toBe(true);
    if ('reports' in done) {
      const end = done.reports.find(r => r.kind === 'run end');
      expect(end?.kind === 'run end' && end.result?.toString()).toBe('11');
    }

    // Save the Group and restore it with the persisted generated source and
    // JSON-serialized CompactSourceMap.
    const saved = group.save();
    const persistedMapJson = JSON.stringify(t2.map);
    const persistedMap = JSON.parse(persistedMapJson) as CompactSourceMap;
    const { group: restoredGroup } = restore(saved, {
      name: 'reload',
      libraries: [],
      grants: () => undefined,
      resolve: () => undefined,
      onMismatch: 'reject',
    });
    let restoredNow = 2_000_000n;
    const restoredDebug = new LiveDebugger(restoredGroup, {
      now: () => (restoredNow += 1000n),
    });
    restoredDebug.registerSource(
      compileSource(t2.source, { name: 'counter' }).unit!,
      'counter',
      persistedMap,
    );
    const rbp = restoredDebug.setBreakpoints([
      { unit: 'counter', script: 'counter', line: 6 },
    ]);
    expect(rbp[0]!.verified).toBe(true);
    expect(rbp[0]!.line).toBe(6);

    restoredGroup.script('counter')!.deliver({ name: 'run' });
    const rp = restoredDebug.pump();
    expect(rp.state).toBe('paused');
    if (rp.state === 'paused') {
      expect(rp.pause.line).toBe(6);
    }
    const rdone = restoredDebug.resume();
    expect('reports' in rdone).toBe(true);
    if ('reports' in rdone) {
      const end = rdone.reports.find(r => r.kind === 'run end');
      expect(end?.kind === 'run end' && end.result?.toString()).toBe('21');
    }

    // Comment-only edits produce byte-identical generated `.talk` (so Core
    // `restore` accepts the same save digest) while shifting authored lines;
    // Hosts therefore persist the authored `.nt` + `CompactSourceMap` pair
    // alongside the save instead of re-transpiling a modified disk file.
    const v2CommentOnly = `// extra comment 1\n// extra comment 2\n${v2}`;
    const t2Shifted = transpile(v2CommentOnly, { filename: 'counter.nt' });
    expect(t2Shifted.ok).toBe(true);
    if (t2Shifted.ok) {
      expect(t2Shifted.source).toBe(t2.source);
      expect(t2Shifted.map.mappings[0]!.original.line).not.toBe(
        t2.map.mappings[0]!.original.line,
      );
    }
  });

  test('scopes reserved-word local renames per frame when multiple bodies use the same local', () => {
    const ntSource = `fn plusOne(add) {
  out = add + 1
  return out
}

on go() {
  add = 10
  next = plusOne(20)
  return next + add
}

on other() {
  add = 99
  return add
}
`;
    const translated = transpile(ntSource, { filename: 'scopes.nt' });
    expect(translated.ok).toBe(true);
    if (!translated.ok) {
      return;
    }
    // `add` is renamed to distinct generated identifiers across bodies.
    expect(Object.keys(translated.map.localRenames ?? {}).length).toBe(3);

    const group = newGroup({ name: 'scopes' });
    const script = group.load({ name: 'scopes', source: translated.source });
    const debug = new LiveDebugger(group, { now: () => 0n });
    debug.registerSource(
      compileSource(translated.source, { name: 'scopes' }).unit!,
      'scopes',
      translated.map,
    );
    // Break on `return out` (line 3 inside `plusOne`) and `return add` (line 14 inside `other`).
    const bps = debug.setBreakpoints([
      { unit: 'scopes', script: 'scopes', line: 3 },
      { unit: 'scopes', script: 'scopes', line: 14 },
    ]);
    expect(bps.every(b => b.verified)).toBe(true);

    script.deliver({ name: 'go' });
    const p1 = debug.pump(0n);
    expect(p1.state).toBe('paused');
    if (p1.state === 'paused') {
      expect(p1.pause.line).toBe(3);
      // Inner frame (`plusOne`) sees `add = 20`; outer frame (`go`, index 0) sees `add = 10`.
      const inner = debug.evaluateWatch('add');
      expect('value' in inner && inner.value.toString()).toBe('20');
      const outer = debug.evaluateWatch('add', 0);
      expect('value' in outer && outer.value.toString()).toBe('10');
    }
    debug.resume();

    // Even with a legacy persisted map lacking `bodyLocalRenames`, live frame
    // locals disambiguate `add` in `other`.
    const legacyMap: CompactSourceMap = {
      ...translated.map,
      bodyLocalRenames: undefined,
    };
    debug.registerSource(
      compileSource(translated.source, { name: 'scopes' }).unit!,
      'scopes',
      legacyMap,
    );
    script.deliver({ name: 'other' });
    const p2 = debug.pump(0n);
    expect(p2.state).toBe('paused');
    if (p2.state === 'paused') {
      expect(p2.pause.line).toBe(14);
      const otherWatch = debug.evaluateWatch('add');
      expect('value' in otherWatch && otherWatch.value.toString()).toBe('99');
    }
    debug.resume();
  });

  test('ReplayDebugger maps breakpoints, stepping, frames, and locals with Compact sourceMaps', () => {
    const ntSource = `// header shifts lines
on go() {
  add = 10
  items = ["a", "b"]
  picked = items[1]
  return add
}
`;
    const translated = transpile(ntSource, { filename: 'rep.nt' });
    expect(translated.ok).toBe(true);
    if (!translated.ok) {
      return;
    }

    const trace: string[] = [];
    const group = newGroup({ name: 'rep', trace: line => trace.push(line) });
    const script = group.load({ name: 'rep', source: translated.source });
    script.deliver({ name: 'go' });
    group.pump(0n);

    const replay = new ReplayDebugger(
      {
        scripts: [{ name: 'rep', source: 'rep.talk', text: translated.source }],
      },
      trace,
      undefined,
      { rep: translated.map },
    );

    // Break on authored line 5 (`picked = items[1]`).
    replay.setBreakpoints([{ unit: 'rep', script: 'rep', line: 5 }]);
    const hit = replay.resume();
    expect(hit.state).toBe('paused');
    if (hit.state !== 'paused') {
      return;
    }
    expect(hit.pause.line).toBe(5);
    expect(replay.current?.line).toBe(5);

    const snap = replay.snapshot();
    const frame = snap.scripts[0]!.runs[0]!.frames[0]!;
    expect(frame.line).toBe(5);
    expect(frame.locals.map(([name]) => name)).toContain('add');

    const stepped = replay.step();
    expect(stepped.state).toBe('paused');
    if (stepped.state === 'paused') {
      expect(stepped.pause.line).toBe(6);
    }

    const back = replay.reverseStep();
    expect(back.state).toBe('paused');
    if (back.state === 'paused') {
      expect(back.pause.line).toBe(5);
    }

    expect(replay.resume().state).toBe('ended');
  });

  test('debugs Milestone 4–5 match, try/offer/recover, binary patterns, and suspending wait all Joins in LiveDebugger and ReplayDebugger', () => {
    const workerNt = `on parseRow(raw) {
  let <<0x01, v: uint8>> = raw
  if v == 0 {
    throw {code: "zero"}
  }
  return v * 2
}
`;
    const mainNt = `// Milestone 5 debugger fixture
fn parseLocal(x) {
  if x < 0 {
    throw {code: "neg"}
  }
  return x
}

on run() {
  profile = {user: {name: "Ada"}}
  rec = 0
  try {
    rec = parseLocal(-3)
  } offer useFallback(v) {
    rec = v
  } recover {code: "neg"} {
    choose useFallback(42)
  }
  joined = wait all {
    wait send worker.parseRow(<<0x01, 5 as uint8>>)
    wait send worker.parseRow(<<0x01, 7 as uint8>>)
  }
  out = 0
  match rec {
    42 => out = joined[0] + joined[1] + rec
    _ => out = 0
  }
  return out
}
`;
    const tWorker = transpile(workerNt, { filename: 'worker.nt' });
    const tMain = transpile(mainNt, { filename: 'main.nt' });
    expect(tWorker.ok).toBe(true);
    expect(tMain.ok).toBe(true);
    if (!tWorker.ok || !tMain.ok) {
      return;
    }

    const trace: string[] = [];
    const group = newGroup({ name: 'm5dbg', trace: line => trace.push(line) });
    group.load({ name: 'worker', source: tWorker.source });
    const main = group.load({ name: 'main', source: tMain.source });
    const debug = new LiveDebugger(group, { now: () => 0n });
    debug.registerSource(
      compileSource(tWorker.source, { name: 'worker' }).unit!,
      'worker',
      tWorker.map,
    );
    debug.registerSource(
      compileSource(tMain.source, { name: 'main' }).unit!,
      'main',
      tMain.map,
    );

    // Break on line 17 (`choose useFallback(42)` inside `recover`) and line 28 (`return out`).
    const bps = debug.setBreakpoints([
      { unit: 'main', script: 'main', line: 17 },
      { unit: 'main', script: 'main', line: 28 },
    ]);
    expect(bps.every(b => b.verified)).toBe(true);

    main.deliver({ name: 'run' });
    const p1 = debug.pump(0n);
    expect(p1.state).toBe('paused');
    if (p1.state === 'paused') {
      expect(p1.pause.line).toBe(17);
      // Watch Milestone 4 Path access inside recovery handler.
      const wName = debug.evaluateWatch('profile at /user/name');
      expect('value' in wName && wName.value.asText()).toBe('Ada');
    }

    // Resume across the suspending `wait all` Join and `match` to line 28 (`return out`).
    const p2 = debug.resume();
    expect(p2.state).toBe('paused');
    if (p2.state === 'paused') {
      expect(p2.pause.line).toBe(28);
      const snap = debug.snapshot();
      const locals = snap.scripts
        .find(s => s.name === 'main')!
        .runs[0]!.frames[0]!.locals.map(([n]) => n);
      expect(locals).toContain('joined');
      expect(locals).toContain('out');
      expect(locals.some(n => n.startsWith('_nt_'))).toBe(false);
      const wJoined = debug.evaluateWatch('joined[0] + joined[1]');
      expect('value' in wJoined && wJoined.value.toString()).toBe('24');
    }

    const done = debug.resume();
    expect('reports' in done).toBe(true);
    if ('reports' in done) {
      const end = done.reports.find(
        r => r.kind === 'run end' && r.script === 'main',
      );
      expect(end?.kind === 'run end' && end.result?.toString()).toBe('66');
    }

    // Replay the captured trace with both Compact sourceMaps and verify line 28 hits!
    const replay = new ReplayDebugger(
      {
        scripts: [
          { name: 'worker', source: 'worker.talk', text: tWorker.source },
          { name: 'main', source: 'main.talk', text: tMain.source },
        ],
      },
      trace,
      undefined,
      { worker: tWorker.map, main: tMain.map },
    );
    replay.setBreakpoints([{ unit: 'main', script: 'main', line: 28 }]);
    const rHit = replay.resume();
    expect(rHit.state).toBe('paused');
    if (rHit.state === 'paused') {
      expect(rHit.pause.line).toBe(28);
    }
    expect(replay.resume().state).toBe('ended');
  });
});
