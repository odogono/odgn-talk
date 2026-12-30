// Milestone 3 integration tests (#2667): Libraries (`use`, `private`), Shapes,
// Handler Clauses/destructuring/`where` Guards, `call`/`send`/`wait`/`ask`/
// `tell`/`set`, Standard Capability & Host Manifest operation resolution,
// dual-Core TS/Zig parity (including suspending request + save/restore,
// rejected Grants, and nested Host Object writes), plus ported HTTP and
// basket property-test integration fixtures.
import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Call, Core, HostObject, Report, Value } from '@northtalk/ts';
// eslint-disable-next-line import-x/no-namespace -- dual-Core harness takes the whole package.
import * as tsCore from '@northtalk/ts';
// eslint-disable-next-line import-x/no-namespace -- dual-Core harness takes the whole package.
import * as wasmCore from '@northtalk/ts/wasm';
import { artifact } from '../../../impl/ts/tests/reactor-artifact';
import {
  Draws,
  failureOf,
  GENERATOR_LIBRARY,
  runTrials,
} from '../../stack/src/property-test';
import { TEST_LIBRARY } from '../../stack/src/test-script';
import {
  formatDiagnostic,
  mapGeneratedPosition,
  STANDARD_GRANTS,
  transpile,
  type CompactSourceMap,
} from '../src/index';

type NorthTalkPkg = {
  readonly bytes: typeof tsCore.bytes;
  readonly coreVersions: typeof tsCore.coreVersions;
  createCore(o?: { wasm?: unknown }): Core | Promise<Core>;
  readonly list: typeof tsCore.list;
  readonly map: typeof tsCore.map;
  readonly nothing: typeof tsCore.nothing;
  readonly num: typeof tsCore.num;
  readonly shape: typeof tsCore.shape;
  readonly text: typeof tsCore.text;
};

const wasmPath = artifact;
const hasWasm = existsSync(wasmPath);
const wasmUrl = hasWasm ? pathToFileURL(wasmPath) : undefined;

const isLoadError = (error: unknown): error is tsCore.LoadError =>
  typeof error === 'object' &&
  error !== null &&
  'diagnostics' in error &&
  Array.isArray((error as { diagnostics: unknown }).diagnostics);

const mustTranspile = (
  source: string,
  filename: string,
  manifest?: unknown,
): { readonly map: CompactSourceMap; readonly source: string } => {
  const res = transpile(source, {
    filename,
    ...(manifest === undefined ? {} : { manifest }),
  });
  if (!res.ok) {
    throw new Error(
      `Transpile failed for ${filename}:\n${res.diagnostics.map(d => formatDiagnostic(d)).join('\n')}`,
    );
  }
  return { source: res.source, map: res.map };
};

const makeCore = async (nt: NorthTalkPkg, useWasm: boolean): Promise<Core> =>
  nt.createCore(useWasm ? { wasm: wasmUrl } : undefined);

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

// ---------------------------------------------------------------------------
// 1. Libraries, `use`, `private`, and bidirectional mixed `.nt`/`.talk` calls
// ---------------------------------------------------------------------------

describe('Milestone 3: Libraries, use, private, and mixed .nt/.talk imports', () => {
  test('supports use aliases, public-by-default Library exports, private helpers, and mixed .nt <-> .talk calls', () => {
    const core = tsCore.createCore();
    const said: string[] = [];
    const consoleCap = makeConsole(core, tsCore, said);
    const group = core.newGroup({ name: 'mixed-libs' });

    // 1. A Compact Library importing stdlib `text` and hiding a `private` helper.
    const ntLibSrc = `/// Text formatting helpers in Compact.
use { trim as tidy, join } from text

private const sep = ":"
const prefix = "OK"

private fn normalise(raw) {
  return upper(tidy(raw))
}

shape Badge = {
  code: text,
  label: text,
}

fn formatBadge(raw) {
  return {code: prefix, label: normalise(raw)}
}

fn render(badge: Badge) {
  return join([badge.code, badge.label], sep)
}
`;
    const ntLib = mustTranspile(ntLibSrc, 'badges.nt');
    const compiledNtLib = core.compileLibrary(
      { name: 'badges', version: '1', source: ntLib.source },
      [],
    );
    group.addLibrary(compiledNtLib);

    // 2. A traditional `.talk` Library importing from the Compact Library!
    const talkLibSrc = `use formatBadge, render as showBadge, prefix from badges

function makeBanner raw
  put formatBadge(raw) into b
  return "[" & prefix & "] " & showBadge(b)
end makeBanner
`;
    const compiledTalkLib = core.compileLibrary(
      { name: 'banners', version: '1', source: talkLibSrc },
      [compiledNtLib],
    );
    group.addLibrary(compiledTalkLib);

    // 3. A traditional `.talk` Script calling the `.nt` Library directly.
    const talkScriptSrc = `use formatBadge, render from badges

on go raw
  say render(formatBadge(raw))
end go
`;
    group.load({
      name: 'talkCaller',
      source: talkScriptSrc,
      grants: { console: consoleCap.grant('all', undefined) },
      grantsAsUsed: true,
    });

    // 4. A Compact `.nt` Script importing from the `.talk` Library AND stdlib `text`!
    const ntScriptSrc = `use { makeBanner as banner } from banners
use { trim as tidy } from text

on go(raw) {
  say(banner(tidy(raw)))
}
`;
    const ntScript = mustTranspile(ntScriptSrc, 'ntCaller.nt');
    group.load({
      name: 'ntCaller',
      source: ntScript.source,
      grants: { console: consoleCap.grant('all', undefined) },
      grantsAsUsed: true,
    });

    group.script('talkCaller')!.deliver({
      name: 'go',
      args: [tsCore.text('  hello  ')],
    });
    group.script('ntCaller')!.deliver({
      name: 'go',
      args: [tsCore.text('  world  ')],
    });
    group.pump(0n);

    expect(said).toEqual(['OK:HELLO', '[OK] OK:WORLD']);

    // Importing a `private` helper from the `.nt` Library fails Core load!
    expect(() =>
      group.load({
        name: 'badImport',
        source:
          'use normalise from badges\non go\n  say normalise("x")\nend go\n',
        grants: { console: consoleCap.grant('all', undefined) },
        grantsAsUsed: true,
      }),
    ).toThrow(tsCore.LoadError);

    // Libraries remain stateless (`state` in a Library fails compileLibrary).
    const statefulLib = mustTranspile(
      'state counter = 0\nfn inc() { return counter }\n',
      'badlib.nt',
    );
    expect(() =>
      core.compileLibrary(
        { name: 'badlib', version: '1', source: statefulLib.source },
        [],
      ),
    ).toThrow(tsCore.LoadError);

    // `private` inside a Script fails Core load.
    const privateScript = mustTranspile(
      'private fn f() { return 1 }\non go() { say(f()) }\n',
      'priv.nt',
    );
    expect(() =>
      group.load({
        name: 'priv',
        source: privateScript.source,
        grants: { console: consoleCap.grant('all', undefined) },
        grantsAsUsed: true,
      }),
    ).toThrow(tsCore.LoadError);
  });
});

// ---------------------------------------------------------------------------
// 2. Named Shapes, Parameter Checks, Handler Clauses, Destructuring & Guards
// ---------------------------------------------------------------------------

describe('Milestone 3: Shapes, parameter checks, Handler Clauses, destructuring and where Guards', () => {
  test('checks Named Shapes, fn wrong kind, Handler Clause fallthrough, destructuring and where Guards', () => {
    const src = `use { trim as tidy } from text

state customers = []
const minimumAge = 18

shape Status = "pending" | "paid"
shape Prices = [number]
shape Weight = kg
shape Customer = {
  name: text,
  age: number,
  email?: text,
  ...
}

fn requireCustomer(c: Customer) {
  return c.name
}

fn totalWeight(w: Weight) {
  return w
}

fn checkStatus(s: Status, prices: Prices) {
  return [s is Status, prices is Prices, s is not number]
}

on register(customer: Customer) where customer.age >= minimumAge {
  customer.name = tidy(customer.name)
  append customer to customers
  return "adult:" & customer.name
}

on register({name, age}) where age < minimumAge {
  return "minor:" & name
}

on register([first, ...rest]) {
  return "list:" & first & ":" & rest.length
}

on register(other) {
  return "other"
}
`;
    const compiled = mustTranspile(src, 'shapes.nt');
    const core = tsCore.createCore();
    const group = core.newGroup({ name: 'shapes' });
    const script = group.load({ name: 'shapes', source: compiled.source });

    const callHandler = (args: Value[]) => {
      script.deliver({ name: 'register', args });
      const pump = group.pump(0n);
      const end = pump.reports.find(
        (r): r is Extract<Report, { kind: 'run end' }> => r.kind === 'run end',
      );
      return end;
    };

    // Matching Customer >= 18 hits clause 1.
    const r1 = callHandler([
      tsCore.map([
        ['name', tsCore.text('  Ada  ')],
        ['age', tsCore.num(30)],
        ['extra', tsCore.text('ok')],
      ]),
    ]);
    expect(r1?.outcome).toBe('completed');
    expect(r1?.result?.asText()).toBe('adult:Ada');

    // Customer < 18 falls through clause 1 guard to clause 2.
    const r2 = callHandler([
      tsCore.map([
        ['name', tsCore.text('Sam')],
        ['age', tsCore.num(12)],
      ]),
    ]);
    expect(r2?.result?.asText()).toBe('minor:Sam');

    // List falls through to clause 3 destructuring `[first, ...rest]`.
    const r3 = callHandler([
      tsCore.list(tsCore.text('a'), tsCore.text('b'), tsCore.text('c')),
    ]);
    expect(r3?.result?.asText()).toBe('list:a:2');

    // Non-matching value falls through to catch-all clause 4.
    const r4 = callHandler([tsCore.num(99)]);
    expect(r4?.result?.asText()).toBe('other');

    // Calling a function with a mismatched Parameter Shape raises `wrong kind`.
    const badFnSrc = `${src}
on testBadFn() {
  return requireCustomer({name: "Ada", age: "not-a-number"})
}
on testGoodShapes() {
  w = totalWeight(5 kg)
  checks = checkStatus("paid", [1, 2.5])
  return [w, checks]
}
`;
    const compiled2 = mustTranspile(badFnSrc, 'shapes2.nt');
    const group2 = core.newGroup({ name: 'shapes2' });
    const s2 = group2.load({ name: 'shapes2', source: compiled2.source });

    s2.deliver({ name: 'testGoodShapes' });
    const goodEnd = group2
      .pump(0n)
      .reports.find(
        (r): r is Extract<Report, { kind: 'run end' }> => r.kind === 'run end',
      );
    expect(goodEnd?.outcome).toBe('completed');
    expect(goodEnd?.result?.toString()).toBe('[5 kg, [true, true, true]]');

    s2.deliver({ name: 'testBadFn' });
    const badEnd = group2
      .pump(0n)
      .reports.find(
        (r): r is Extract<Report, { kind: 'run end' }> => r.kind === 'run end',
      );
    expect(badEnd?.outcome).toBe('errored');
    expect(badEnd?.error?.code).toBe('wrong kind');
  });
});

// ---------------------------------------------------------------------------
// 3. Calls, `call`, `send`, `wait`, `ask`, `tell`, `it`, labels & boundaries
// ---------------------------------------------------------------------------

describe('Milestone 3: call, send, wait, ask, tell, it/Result Target timing, labels and boundaries', () => {
  test('distinguishes function calls, call, queued self-send, waiting send, labelled Selectors, it timing and unchanged numbers', () => {
    const core = tsCore.createCore();
    const said: string[] = [];
    const consoleCap = makeConsole(core, tsCore, said);
    const clockCap = tsCore.clockCapability({ now: { fuel: 0 } });
    const group = core.newGroup({ name: 'calls' });

    const approvalsSrc = `on review(order) {
  return order.amount <= 100 ? "approved" : "rejected"
}

on move(piece: text, from startSquare: text, to endSquare: text) {
  return \`\${piece}:\${startSquare}->\${endSquare}\`
}

on move(unlabelled) {
  return \`plain:\${unlabelled}\`
}

on sumAll(a, b, c) {
  return a + b + c
}
`;
    const mainSrc = `use { indexOf } from list

state log = []

fn pureDouble(n) {
  return n * 2
}

on localStep(tag) {
  append \`local:\${tag}\` to log
  return \`done:\${tag}\`
}

on delayedStep(tag) {
  wait 5ms
  append \`delayed:\${tag}\` to log
  return \`waited:\${tag}\`
}

on ping(n) {
  append \`queued-ping:\${n}\` to log
}

on run() {
  // Queued self-send runs AFTER the current Handler finishes.
  send me.ping(1)

  // Command Call runs synchronously in this Run and sets \`it\` + Result Target.
  r1 = call localStep("a")
  append \`after-local:\${r1}:\${it}\` to log

  // Ordinary function assignment leaves \`it\` unchanged!
  doubled = pureDouble(21)
  append \`after-fn:\${doubled}:\${it}\` to log

  // Embedded ask expression leaves \`it\` unchanged!
  tEmbedded = (ask clock.now())
  append \`after-embedded-ask:\${it}:\${tEmbedded is instant}\` to log

  // Standalone ask with Result Target updates both target AND \`it\`!
  tStandalone = ask clock.now()
  append \`after-standalone-ask:\${tStandalone == it}\` to log

  // Waiting send to another Script + labelled Selector + spread send.
  verdict = wait send approvals.review({amount: 40})
  append \`verdict:\${verdict}:\${it}\` to log

  moved = wait send approvals.move("knight", from: "g1", to: "f3")
  plain = wait send approvals.move("pawn")
  nums = [10, 20, 30]
  summed = wait send approvals.sumAll(...nums)
  append \`selectors:\${moved}|\${plain}|\${summed}\` to log

  // Waiting Command Call suspends across \`wait 5ms\`.
  waited = wait call delayedStep("b")
  append \`after-delayed:\${waited}:\${it}\` to log

  // Boundary stability: Compact \`[0]\` is zero-based while \`indexOf\` keeps 1-based position.
  xs = ["alpha", "beta"]
  append \`boundary:\${xs[0]}:\${indexOf(xs, "alpha")}:\${indexOf(xs, "missing")}\` to log

  say(log)
}
`;
    const approvals = mustTranspile(approvalsSrc, 'approvals.nt');
    const main = mustTranspile(mainSrc, 'main.nt');

    group.load({ name: 'approvals', source: approvals.source });
    group.load({
      name: 'main',
      source: main.source,
      grants: {
        console: consoleCap.grant('all', undefined),
        clock: clockCap.grant('all', undefined),
      },
      grantsAsUsed: true,
    });

    group.script('main')!.deliver({ name: 'run' });
    let now = 0n;
    for (let step = 0; step < 10; step++) {
      const p = group.pump(now);
      if (p.nextDeadline === undefined) {
        break;
      }
      now = p.nextDeadline;
    }

    const logVar = group
      .inspect()
      .scripts.find(s => s.name === 'main')!
      .vars.find(([k]) => k === 'log')![1];
    // `send me.ping(1)` is queued in `main`'s mailbox, so it does NOT run
    // synchronously during `localStep`, `pureDouble`, or immediate `ask`,
    // and instead runs at the first Suspension Point (`wait send approvals.review`).
    expect(logVar.toString()).toBe(
      '["local:a", "after-local:done:a:done:a", "after-fn:42:done:a", "after-embedded-ask:done:a:true", "after-standalone-ask:true", "queued-ping:1", "verdict:approved:approved", "selectors:knight:g1->f3|plain:pawn|60", "delayed:b", "after-delayed:waited:b:waited:b", "boundary:alpha:1:0"]',
    );
  });
});

// ---------------------------------------------------------------------------
// 4. Operation Declarations, Host Manifests, Conflict Handling & Diagnostics
// ---------------------------------------------------------------------------

describe('Milestone 3: Standard Operation declarations, Host Manifests, conflict handling and diagnostics', () => {
  test('emits ask-for vs ask-to from standard declarations and Host Manifests', () => {
    const src = `on go() {
  t = ask clock.now()
  k = ask store.keys("user:")
  v = ask store.get("user:1")
  addr = wait ask http.serve("site", "/")
  tell console.write([t, k, v, addr])
}
`;
    const compiled = mustTranspile(src, 'ops.nt');
    expect(compiled.source).toContain('ask clock for now into t');
    expect(compiled.source).toContain('ask store for keys "user:" into k');
    expect(compiled.source).toContain('ask store to get "user:1" into v');
    expect(compiled.source).toContain(
      'ask http to serve "site", "/" into addr and wait',
    );
    expect(compiled.source).toContain('tell console to write [t, k, v, addr]');
  });

  test('manifest shadows same-named standard Grant cleanly and diagnoses unresolved operations at authored token', () => {
    const customManifest = {
      kind: 'northtalk-host-manifest',
      version: '1',
      language: tsCore.coreVersions.language,
      grants: [
        {
          name: 'clock',
          operations: [{ name: 'tick', mode: 'immediate', ask: 'for' }],
        },
        {
          name: 'api',
          operations: [
            { name: 'fetch', mode: 'suspending' },
            { name: 'status', mode: 'immediate', ask: 'for' },
          ],
        },
      ],
    };

    // Custom manifest `api.status` (for) + `api.fetch` (to) + overridden `clock.tick` (for).
    const okSrc = `on go() {
  n = ask clock.tick()
  st = ask api.status()
  res = wait ask api.fetch("/v1")
  tell console.write([n, st, res])
}
`;
    const okRes = mustTranspile(okSrc, 'custom.nt', customManifest);
    expect(okRes.source).toContain('ask clock for tick into n');
    expect(okRes.source).toContain('ask api for status into st');
    expect(okRes.source).toContain('ask api to fetch "/v1" into res and wait');

    // `clock.now` is shadowed out because the manifest redeclares `clock` without `now`.
    const shadowedSrc = `// line 1
on go() {
  t = ask clock.now()
}
`;
    const shadowed = transpile(shadowedSrc, {
      filename: 'shadow.nt',
      manifest: customManifest,
    });
    expect(shadowed.ok).toBe(false);
    if (!shadowed.ok) {
      expect(shadowed.diagnostics[0]!.code).toBe('unknown operation');
      expect(shadowed.diagnostics[0]!.line).toBe(3);
      // `  t = ask clock.now()` -> `now` starts at column 17.
      expect(shadowed.diagnostics[0]!.col).toBe(17);
    }

    // Unknown Grant without manifest reports `unknown operation` at the op token.
    const unresolvedSrc = `on go() {
  x = ask customDb.query("SELECT 1")
}
`;
    const unresolved = transpile(unresolvedSrc, { filename: 'unresolved.nt' });
    expect(unresolved.ok).toBe(false);
    if (!unresolved.ok) {
      expect(unresolved.diagnostics[0]!.code).toBe('unknown operation');
      expect(unresolved.diagnostics[0]!.line).toBe(2);
      // `  x = ask customDb.query(...)` -> `query` starts at column 20.
      expect(unresolved.diagnostics[0]!.col).toBe(20);
    }

    // Invalid manifest: duplicate operation and `ask: "for"` on fire-and-forget.
    const dupOp = transpile('on go() {}', {
      manifest: {
        kind: 'northtalk-host-manifest',
        version: '1',
        language: tsCore.coreVersions.language,
        grants: [
          {
            name: 'api',
            operations: [
              { name: 'ping', mode: 'immediate' },
              { name: 'ping', mode: 'immediate' },
            ],
          },
        ],
      },
    });
    expect(dupOp.ok).toBe(false);
    if (!dupOp.ok) {
      expect(dupOp.diagnostics[0]!.code).toBe('invalid manifest');
    }

    const badAskFor = transpile('on go() {}', {
      manifest: {
        kind: 'northtalk-host-manifest',
        version: '1',
        language: tsCore.coreVersions.language,
        grants: [
          {
            name: 'log',
            operations: [{ name: 'emit', mode: 'fire-and-forget', ask: 'for' }],
          },
        ],
      },
    });
    expect(badAskFor.ok).toBe(false);
    if (!badAskFor.ok) {
      expect(badAskFor.diagnostics[0]!.code).toBe('invalid manifest');
    }
  });
});

// ---------------------------------------------------------------------------
// 5. Dual-Core Parity: Suspending Request + Save/Restore, Rejected Grant,
//    Nested Host Object Writes, and Ported HTTP Example
// ---------------------------------------------------------------------------

const runSuspendingAndSaveScenario = async (
  nt: NorthTalkPkg,
  useWasm: boolean,
  source: string,
) => {
  const core = await makeCore(nt, useWasm);
  const trace: string[] = [];
  const effects: string[] = [];
  let pendingCall: Call<undefined> | undefined;

  const makeApi = (c: Core) =>
    c.defineCapability<undefined>()('api', {
      fetch: {
        mode: 'suspending',
        args: [nt.shape.text],
        result: nt.shape.text,
        cost: { fuel: 1 },
        start: (call, url) => {
          effects.push(`fetch:${url}`);
          pendingCall = call;
        },
      },
    });

  const said: string[] = [];
  const consoleCap = makeConsole(core, nt, said);
  const apiCap = makeApi(core);
  const group = core.newGroup({
    name: 'susp',
    trace: line => trace.push(line),
  });
  group.load({
    name: 'client',
    source,
    grants: {
      console: consoleCap.grant('all', undefined),
      api: apiCap.grant('all', undefined),
    },
    grantsAsUsed: true,
  });

  group.script('client')!.deliver({ name: 'start', args: [nt.text('/items')] });
  group.pump(0n);
  expect(pendingCall).toBeDefined();

  // Save the Group while suspended waiting on `api.fetch`!
  const saved = group.save();
  const pendingId = pendingCall!.id;

  // Restore into a fresh Group on the SAME Core and answer the pending call!
  const restoredTrace: string[] = [];
  const restoredSaid: string[] = [];
  const restoredConsole = makeConsole(core, nt, restoredSaid);
  const restoredApi = makeApi(core);
  const { group: restoredGroup, result: restoreResult } = core.restore(saved, {
    name: 'susp',
    trace: line => restoredTrace.push(line),
    libraries: [],
    grants: (_script, name) =>
      name === 'console'
        ? restoredConsole.grant('all', undefined)
        : name === 'api'
          ? restoredApi.grant('all', undefined)
          : undefined,
    resolve: () => undefined,
    onMismatch: 'reject',
  });
  expect(restoreResult.pending).toHaveLength(1);
  expect(restoreResult.pending[0]!.id).toBe(pendingId);
  const adopted = restoredGroup.settle(restoreResult.pending[0]!.id, {
    adopt: true,
  })!;
  adopted.answer(nt.text('payload-42'));

  const endPump = restoredGroup.pump(1000n);
  const end = endPump.reports.find(
    (r): r is Extract<Report, { kind: 'run end' }> => r.kind === 'run end',
  );
  const vars = Object.fromEntries(
    restoredGroup.inspect().scripts[0]!.vars.map(([k, v]) => [k, v.toString()]),
  );

  return {
    effects,
    said: restoredSaid,
    vars,
    outcome: end?.outcome,
    result: end?.result?.toString(),
    fuel: end?.fuel,
    traceBeforeSave: trace,
    traceAfterRestore: restoredTrace,
  };
};

const runNestedHostObjectWriteScenario = async (
  nt: NorthTalkPkg,
  useWasm: boolean,
  source: string,
) => {
  const core = await makeCore(nt, useWasm);
  const trace: string[] = [];
  const writes: string[] = [];

  type PanelData = {
    children: HostObject<unknown>[];
    readonly idTag: string;
    position: Value;
    title: string;
  };
  type ChildData = { label: string };

  const childKind = core.defineObjectKind<ChildData>({
    name: 'child',
    props: {
      label: {
        get: obj => nt.text(obj.native.label),
        set: (obj, value) => {
          const text = value.asText()!;
          obj.native.label = text;
          writes.push(`child(${obj.id}).label=${text}`);
        },
        getCost: { fuel: 1 },
        setCost: { fuel: 1 },
      },
    },
  });

  const panelKind = core.defineObjectKind<PanelData>({
    name: 'panel',
    props: {
      title: {
        get: obj => nt.text(obj.native.title),
        set: (obj, value) => {
          const text = value.asText()!;
          obj.native.title = text;
          writes.push(`panel.title=${text}`);
        },
        getCost: { fuel: 1 },
        setCost: { fuel: 1 },
      },
      position: {
        get: obj => obj.native.position,
        set: (obj, value) => {
          obj.native.position = value;
          writes.push(`panel.position=${value.toString()}`);
        },
        getCost: { fuel: 1 },
        setCost: { fuel: 1 },
      },
      children: {
        get: obj => nt.list(...obj.native.children.map(c => c.value)),
        getCost: { fuel: 1 },
      },
      idTag: {
        get: obj => nt.text(obj.native.idTag),
        getCost: { fuel: 1 },
      },
    },
  });

  const group = core.newGroup({
    name: 'host-write',
    trace: line => trace.push(line),
  });
  const c0 = group.object(childKind, 'c0', { label: 'Zero' });
  const c1 = group.object(childKind, 'c1', { label: 'One' });
  const panel = group.object(panelKind, 'panel', {
    title: 'Init',
    position: nt.map([
      ['x', nt.num(10)],
      ['y', nt.num(20)],
    ]),
    children: [c0, c1],
    idTag: 'immutable',
  });

  group.load({
    name: 'editor',
    source,
    owner: panel,
    objects: { panel },
  });

  group.script('editor')!.deliver({ name: 'update' });
  const p1 = group.pump(0n);
  const end1 = p1.reports.find(
    (r): r is Extract<Report, { kind: 'run end' }> => r.kind === 'run end',
  );

  return {
    writes,
    end1: {
      outcome: end1?.outcome,
      result: end1?.result?.toString(),
      fuel: end1?.fuel,
    },
    trace,
  };
};

const runHttpFixture = async (
  nt: NorthTalkPkg,
  useWasm: boolean,
  source: string,
) => {
  const core = await makeCore(nt, useWasm);
  const trace: string[] = [];
  const said: string[] = [];
  const effects: string[] = [];
  let serveCall: Call<undefined> | undefined;

  const consoleCap = makeConsole(core, nt, said);
  const httpCap = core.defineCapability<undefined>()('http', {
    serve: {
      mode: 'suspending',
      args: [nt.shape.text, nt.shape.text, nt.shape.text, nt.shape.any],
      result: nt.shape.any,
      cost: { fuel: 1 },
      start: (call, name, prefix, message, opts) => {
        effects.push(`serve(${name},${prefix},${message},${opts.toString()})`);
        serveCall = call;
      },
    },
    respond: {
      mode: 'immediate',
      args: [nt.shape.any, nt.shape.any],
      result: nt.shape.nothing,
      cost: { fuel: 1 },
      do: (_call, exchange, response) => {
        effects.push(`respond(${exchange.asText()},${response.toString()})`);
        return nt.nothing;
      },
    },
    unserve: {
      mode: 'immediate',
      args: [nt.shape.text],
      result: nt.shape.nothing,
      cost: { fuel: 1 },
      do: () => nt.nothing,
    },
  });

  const group = core.newGroup({
    name: 'http-fixture',
    trace: line => trace.push(line),
  });
  const script = group.load({
    name: 'hello',
    source,
    grants: {
      console: consoleCap.grant('all', undefined),
      http: httpCap.grant('all', undefined),
    },
    grantsAsUsed: true,
  });

  // 1. Start the server and answer `http.serve` with `{port: 3000}`.
  script.deliver({ name: 'start', args: [nt.list()] });
  group.pump(0n);
  expect(serveCall).toBeDefined();
  serveCall!.answer(nt.map([['port', nt.num(3000)]]));
  group.pump(100n);

  // 2. Exercise all four `httpRequest` clauses.
  const requests: Value[] = [
    nt.map([
      ['method', nt.text('GET')],
      ['segments', nt.list()],
      ['exchange', nt.text('x1')],
    ]),
    nt.map([
      ['method', nt.text('GET')],
      ['segments', nt.list(nt.text('users'), nt.text('7'))],
      ['exchange', nt.text('x2')],
    ]),
    nt.map([
      ['method', nt.text('POST')],
      ['segments', nt.list(nt.text('echo'))],
      ['body', nt.bytes(new TextEncoder().encode('hi'))],
      ['exchange', nt.text('x3')],
    ]),
    nt.map([
      ['method', nt.text('GET')],
      ['segments', nt.list(nt.text('never'))],
      ['exchange', nt.text('x4')],
    ]),
  ];
  for (const req of requests) {
    script.deliver({ name: 'httpRequest', args: [req] });
  }
  const finalPump = group.pump(200n);
  const outcomes = finalPump.reports
    .filter(
      (r): r is Extract<Report, { kind: 'run end' }> => r.kind === 'run end',
    )
    .map(r => r.outcome);

  return { said, effects, outcomes, trace };
};

describe('Milestone 3: Dual-Core parity, save/restore while waiting, rejected Grants, nested Host Object writes & HTTP port', () => {
  const apiManifest = {
    kind: 'northtalk-host-manifest',
    version: '1',
    language: tsCore.coreVersions.language,
    grants: [
      {
        name: 'api',
        operations: [{ name: 'fetch', mode: 'suspending' }],
      },
    ],
  };

  const suspendingCompact = `state fetched = ""

on start(url) {
  body = wait ask api.fetch(url)
  fetched = body & ":" & it
  say(fetched)
  return fetched
}
`;
  const suspendingHandwritten = `script variable fetched = ""

on start url
  ask api to fetch url into body and wait
  put body & ":" & it into fetched
  say fetched
  return fetched
end start
`;

  test('suspending request with scripted replies and save/restore while waiting matches handwritten and agrees across Cores', async () => {
    const compiled = mustTranspile(suspendingCompact, 'client.nt', apiManifest);
    const tsHand = await runSuspendingAndSaveScenario(
      tsCore,
      false,
      suspendingHandwritten,
    );
    const tsComp = await runSuspendingAndSaveScenario(
      tsCore,
      false,
      compiled.source,
    );

    expect(tsComp.effects).toEqual(['fetch:/items']);
    expect(tsComp.said).toEqual(['payload-42:payload-42']);
    expect(tsComp.result).toBe('"payload-42:payload-42"');
    expect(tsComp.vars).toEqual(tsHand.vars);
    expect(tsComp.said).toEqual(tsHand.said);
    expect(tsComp.effects).toEqual(tsHand.effects);

    if (hasWasm) {
      const zigComp = await runSuspendingAndSaveScenario(
        wasmCore as unknown as NorthTalkPkg,
        true,
        compiled.source,
      );
      expect(zigComp.effects).toEqual(tsComp.effects);
      expect(zigComp.said).toEqual(tsComp.said);
      expect(zigComp.vars).toEqual(tsComp.vars);
      expect(zigComp.fuel).toBe(tsComp.fuel);
      expect(zigComp.traceBeforeSave).toEqual(tsComp.traceBeforeSave);
      expect(zigComp.traceAfterRestore).toEqual(tsComp.traceAfterRestore);
    }
  });

  test('rejected Grant is enforced by both Cores and maps back to authored .nt line', async () => {
    // 1. Direct Script call without the Grant fails at load time (`unknown operation`)
    //    and maps back to the authored `ask` line.
    const directSrc = `// comment 1
// comment 2
on start() {
  res = wait ask api.fetch("/secret")
  return res
}
`;
    const compiledDirect = mustTranspile(directSrc, 'denied.nt', apiManifest);

    // 2. Library-mediated call without the Grant fails at load time (`missing grant`)
    //    and maps back to the authored `use` line.
    const libSrc = `fn fetchSecret() {
  return ask clock.now()
}
`;
    const callerSrc = `// caller comment
use { fetchSecret } from secretLib

on start() {
  return fetchSecret()
}
`;
    const compiledLib = mustTranspile(libSrc, 'secret-lib.nt');
    const compiledCaller = mustTranspile(callerSrc, 'caller.nt');

    const checkRejected = async (nt: NorthTalkPkg, useWasm: boolean) => {
      const core = await makeCore(nt, useWasm);
      const group = core.newGroup({ name: 'denied' });

      let directCaught: tsCore.LoadError | undefined;
      try {
        group.load({
          name: 'denied',
          source: compiledDirect.source,
          grants: {},
        });
      } catch (error) {
        if (isLoadError(error)) {
          directCaught = error;
        } else {
          throw error;
        }
      }
      expect(directCaught).toBeDefined();
      const d1 = directCaught!.diagnostics[0]!;
      expect(d1.code).toBe('unknown operation');
      const mappedDirect = mapGeneratedPosition(
        compiledDirect.map,
        d1.line,
        d1.col,
      );
      expect(mappedDirect?.line).toBe(4);

      const clockCap = tsCore.clockCapability({ now: { fuel: 0 } });
      const lib = core.compileLibrary(
        { name: 'secretLib', version: '1', source: compiledLib.source },
        [],
        tsCore.operationDeclarations([clockCap]),
      );
      group.addLibrary(lib);

      let missingCaught: tsCore.LoadError | undefined;
      try {
        group.load({
          name: 'caller',
          source: compiledCaller.source,
          grants: {},
        });
      } catch (error) {
        if (isLoadError(error)) {
          missingCaught = error;
        } else {
          throw error;
        }
      }
      expect(missingCaught).toBeDefined();
      const d2 = missingCaught!.diagnostics[0]!;
      expect(d2.code).toBe('missing grant');
      const mappedUse = mapGeneratedPosition(
        compiledCaller.map,
        d2.line,
        d2.col,
      );
      expect(mappedUse?.line).toBe(2);

      return {
        directCode: d1.code,
        directLine: mappedDirect?.line,
        missingCode: d2.code,
        missingLine: mappedUse?.line,
      };
    };

    const tsResult = await checkRejected(tsCore, false);
    if (hasWasm) {
      const zigResult = await checkRejected(
        wasmCore as unknown as NorthTalkPkg,
        true,
      );
      expect(zigResult).toEqual(tsResult);
    }
  });

  test('nested Host Object writes preserve call order, read-only checks, mapped locations and dual-Core parity', async () => {
    const compactSrc = `// line 1
// line 2
state log = []

fn pickChild() {
  append "pick" to log
  return 1
}

fn nextLabel() {
  append "label" to log
  return "Renamed"
}

on update() {
  set panel.title = "Updated"
  set me.position.x = 100
  set panel.children[pickChild()].label = nextLabel()
  return [panel.title, me.position.x, panel.children[1].label, log]
}
`;
    const readOnlySrc = `// line 1
// line 2
on failReadOnly() {
  set panel.idTag = "nope"
}
`;
    const compiled = mustTranspile(compactSrc, 'host-write.nt');
    const compiledReadOnly = mustTranspile(readOnlySrc, 'read-only.nt');
    const tsOut = await runNestedHostObjectWriteScenario(
      tsCore,
      false,
      compiled.source,
    );

    expect(tsOut.end1.outcome).toBe('completed');
    expect(tsOut.end1.result).toBe(
      '["Updated", 100, "Renamed", ["pick", "label"]]',
    );
    expect(tsOut.writes).toEqual([
      'panel.title=Updated',
      'panel.position={x: 100, y: 20}',
      'child(c1).label=Renamed',
    ]);

    const checkReadOnly = async (nt: NorthTalkPkg, useWasm: boolean) => {
      const core = await makeCore(nt, useWasm);
      const panelKind = core.defineObjectKind<{ idTag: string }>({
        name: 'panel',
        props: {
          idTag: {
            get: obj => nt.text(obj.native.idTag),
            getCost: { fuel: 1 },
          },
        },
      });
      const group = core.newGroup({ name: 'ro' });
      const panel = group.object(panelKind, 'panel', { idTag: 'immutable' });
      let caught: tsCore.LoadError | undefined;
      try {
        group.load({
          name: 'roEditor',
          source: compiledReadOnly.source,
          objects: { panel },
        });
      } catch (error) {
        if (isLoadError(error)) {
          caught = error;
        } else {
          throw error;
        }
      }
      expect(caught).toBeDefined();
      const d = caught!.diagnostics[0]!;
      expect(d.code).toBe("can't write");
      const mapped = mapGeneratedPosition(compiledReadOnly.map, d.line, d.col);
      expect(mapped?.line).toBe(4);
      return { code: d.code, line: mapped?.line };
    };

    const tsRo = await checkReadOnly(tsCore, false);

    if (hasWasm) {
      const zigOut = await runNestedHostObjectWriteScenario(
        wasmCore as unknown as NorthTalkPkg,
        true,
        compiled.source,
      );
      expect(zigOut.writes).toEqual(tsOut.writes);
      expect(zigOut.end1).toEqual(tsOut.end1);
      expect(zigOut.trace).toEqual(tsOut.trace);

      const zigRo = await checkReadOnly(
        wasmCore as unknown as NorthTalkPkg,
        true,
      );
      expect(zigRo).toEqual(tsRo);
    }
  });

  test('ported HTTP example (hello.nt) matches examples/http/hello.talk on both TS and Zig Cores', async () => {
    const helloTalk = readFileSync(
      resolve(import.meta.dir, '../../../examples/http/hello.talk'),
      'utf8',
    );
    const helloCompact = `// Ported HTTP example in NorthTalk Compact (.nt)
use { decodeText } from bytes

/// Serves the site on port 3000, and says the port it got.
on start(args) {
  wait ask http.serve("site", "/", "httpRequest", {port: 3000})
  say("listening on " & it.port)
}

/// Answers the root path with "hello".
on httpRequest({method: "GET", segments: [], exchange: x}) {
  ask http.respond(x, {body: "hello"})
}

/// Answers /users/<id> with the id as JSON.
on httpRequest({method: "GET", segments: ["users", id], exchange: x}) {
  ask http.respond(x, {json: {id}})
}

/// Echoes a POST body back as text, with status 201.
on httpRequest({method: "POST", segments: ["echo"], body: b, exchange: x}) {
  ask http.respond(x, {status: 201, body: decodeText(b)})
}

/// Returns without responding, so the Host answers 500.
on httpRequest({method: "GET", segments: ["never"]}) {}
`;
    const compiled = mustTranspile(helloCompact, 'hello.nt');

    const tsTalk = await runHttpFixture(tsCore, false, helloTalk);
    const tsCompact = await runHttpFixture(tsCore, false, compiled.source);

    expect(tsCompact.said).toEqual(['listening on 3000']);
    expect(tsCompact.effects).toEqual([
      'serve(site,/,httpRequest,{port: 3000})',
      'respond(x1,{body: "hello"})',
      'respond(x2,{json: {id: "7"}})',
      'respond(x3,{status: 201, body: "hi"})',
    ]);
    expect(tsCompact.outcomes).toEqual([
      'completed',
      'completed',
      'completed',
      'completed',
    ]);
    expect(tsCompact.said).toEqual(tsTalk.said);
    expect(tsCompact.effects).toEqual(tsTalk.effects);
    expect(tsCompact.outcomes).toEqual(tsTalk.outcomes);

    if (hasWasm) {
      const zigTalk = await runHttpFixture(
        wasmCore as unknown as NorthTalkPkg,
        true,
        helloTalk,
      );
      const zigCompact = await runHttpFixture(
        wasmCore as unknown as NorthTalkPkg,
        true,
        compiled.source,
      );
      // Handwritten vs generated parity on Zig WASM Core.
      expect(zigCompact.said).toEqual(zigTalk.said);
      expect(zigCompact.effects).toEqual(zigTalk.effects);
      expect(zigCompact.outcomes).toEqual(zigTalk.outcomes);
      // Exact TS vs Zig WASM Trace parity for both handwritten and generated sources.
      expect(zigTalk.trace).toEqual(tsTalk.trace);
      expect(zigCompact.said).toEqual(tsCompact.said);
      expect(zigCompact.effects).toEqual(tsCompact.effects);
      expect(zigCompact.outcomes).toEqual(tsCompact.outcomes);
      expect(zigCompact.trace).toEqual(tsCompact.trace);
    }
  });

  test('ported basket property test (basket.nt + basket.test.nt) matches basket.test.talk on both TS and Zig Cores', async () => {
    const harnessManifest = {
      kind: 'northtalk-host-manifest',
      version: '1',
      language: tsCore.coreVersions.language,
      grants: [
        {
          name: 'harness',
          operations: [{ name: 'draw', mode: 'immediate' }],
        },
      ],
    };

    const basketGoodTalk = readFileSync(
      resolve(import.meta.dir, '../../../examples/property-tests/basket.talk'),
      'utf8',
    );
    const basketTestTalk = readFileSync(
      resolve(
        import.meta.dir,
        '../../../examples/property-tests/basket.test.talk',
      ),
      'utf8',
    );
    const basketBuggyTalk = `on total items
  put 0 into sum
  repeat for each item in items
    put item's price * item's quantity into line
    if sum > 50 then
      add line * 0.9 to sum
    else
      add line to sum
    end if
  end repeat
  return sum
end total
`;

    const basketGoodNt = `on total(items) {
  sum = 0
  for item in items {
    sum += item.price * item.quantity
  }
  if sum > 50 {
    return sum * 0.9
  }
  return sum
}
`;
    const basketBuggyNt = `on total(items) {
  sum = 0
  for item in items {
    line = item.price * item.quantity
    if sum > 50 {
      sum += line * 0.9
    } else {
      sum += line
    }
  }
  return sum
}
`;
    const basketTestNt = `use { assertEqual, decimals, listOf, mapOf, wholeNumbers } from test
use { reverse } from list

on testReorderingKeepsTotal() {
  anItem = mapOf({price: decimals(0, 100, 2), quantity: wholeNumbers(1, 9)})
  items = ask harness.draw(listOf(anItem, 0, 20))
  wait send basket.total(items)
  total = it
  wait send basket.total(reverse(items))
  assertEqual(it, total)
}
`;
    const compiledGood = mustTranspile(basketGoodNt, 'basket.nt');
    const compiledBuggy = mustTranspile(basketBuggyNt, 'basket-buggy.nt');
    const compiledTest = mustTranspile(
      basketTestNt,
      'basket.test.nt',
      harnessManifest,
    );

    const runSingleTrial = async (
      nt: NorthTalkPkg,
      useWasm: boolean,
      basketSource: string,
      testSource: string,
      draws: Draws,
    ) => {
      const core = await makeCore(nt, useWasm);
      const trace: string[] = [];
      const group = core.newGroup({
        name: 'prop',
        trace: line => trace.push(line),
      });
      const testLib = core.compileLibrary(
        {
          name: 'test',
          version: '1',
          source: `${TEST_LIBRARY}\n${GENERATOR_LIBRARY}`,
        },
        [],
      );
      group.addLibrary(testLib);
      const harnessCap = core.defineCapability<undefined>()('harness', {
        draw: {
          mode: 'immediate',
          args: [nt.shape.any],
          result: nt.shape.any,
          cost: { fuel: 0 },
          do: (_call, generator) => draws.draw(generator),
        },
      });
      group.load({ name: 'basket', source: basketSource });
      const testScript = group.load({
        name: 'basketTest',
        source: testSource,
        grants: { harness: harnessCap.grant('all', undefined) },
        grantsAsUsed: true,
      });
      testScript.deliver({ name: 'testReorderingKeepsTotal' });
      const pump = group.pump(0n);
      const runEnds = pump.reports.filter(
        (r): r is Extract<Report, { kind: 'run end' }> => r.kind === 'run end',
      );
      const failed = runEnds.find(r => r.outcome !== 'completed');
      const totalFuel = runEnds.reduce((sum, r) => sum + r.fuel, 0);
      return {
        ok: !failed,
        failure: failed
          ? failureOf(failed.error?.code ?? failed.outcome, failed.at)
          : undefined,
        errorCode: failed?.error?.code,
        at: failed?.at,
        fuel: totalFuel,
        trace,
      };
    };

    const runSuite = (
      nt: NorthTalkPkg,
      useWasm: boolean,
      basketSource: string,
      testSource: string,
      trials: number,
    ) =>
      runTrials(
        draws => runSingleTrial(nt, useWasm, basketSource, testSource, draws),
        { seed: '1', test: 'reordering', trials },
      );

    // 1. TS Core: handwritten `.talk` vs Compact `.nt` agree on passing and reduced failure.
    const tsGoodTalk = await runSuite(
      tsCore,
      false,
      basketGoodTalk,
      basketTestTalk,
      20,
    );
    const tsGoodNt = await runSuite(
      tsCore,
      false,
      compiledGood.source,
      compiledTest.source,
      20,
    );
    expect(tsGoodTalk.outcome.ok).toBe(true);
    expect(tsGoodNt.outcome.ok).toBe(true);
    expect(tsGoodNt.trial).toBe(tsGoodTalk.trial);

    const tsBuggyTalk = await runSuite(
      tsCore,
      false,
      basketBuggyTalk,
      basketTestTalk,
      20,
    );
    const tsBuggyNt = await runSuite(
      tsCore,
      false,
      compiledBuggy.source,
      compiledTest.source,
      20,
    );
    expect(tsBuggyTalk.outcome.ok).toBe(false);
    expect(tsBuggyNt.outcome.ok).toBe(false);
    expect(tsBuggyNt.outcome.errorCode).toBe('assertion failed');
    expect(tsBuggyTalk.outcome.errorCode).toBe('assertion failed');
    expect(tsBuggyNt.trial).toBe(tsBuggyTalk.trial);
    expect(tsBuggyNt.draws.choices).toEqual(tsBuggyTalk.draws.choices);
    expect(tsBuggyNt.draws.choices.length).toBeGreaterThan(0);

    // Replay the reduced choices through both handwritten and Compact buggy fixtures on TS.
    const tsReplayTalk = await runSingleTrial(
      tsCore,
      false,
      basketBuggyTalk,
      basketTestTalk,
      Draws.replay(tsBuggyNt.draws.choices),
    );
    const replayDraws = Draws.replay(tsBuggyNt.draws.choices);
    const replayOutcome = await runSingleTrial(
      tsCore,
      false,
      compiledBuggy.source,
      compiledTest.source,
      replayDraws,
    );
    expect(tsReplayTalk.ok).toBe(false);
    expect(tsReplayTalk.errorCode).toBe('assertion failed');
    expect(replayOutcome.ok).toBe(false);
    expect(replayOutcome.errorCode).toBe('assertion failed');
    expect(replayDraws.choices).toEqual(tsBuggyNt.draws.choices);

    // 2. Zig WASM Core: handwritten `.talk` and Compact `.nt` match TS on passing, failing, Trace, and Fuel!
    if (hasWasm) {
      const zigPkg = wasmCore as unknown as NorthTalkPkg;
      const zigGoodTalk = await runSuite(
        zigPkg,
        true,
        basketGoodTalk,
        basketTestTalk,
        5,
      );
      const zigGoodNt = await runSuite(
        zigPkg,
        true,
        compiledGood.source,
        compiledTest.source,
        5,
      );
      expect(zigGoodTalk.outcome.ok).toBe(true);
      expect(zigGoodNt.outcome.ok).toBe(true);

      const zigReplayTalk = await runSingleTrial(
        zigPkg,
        true,
        basketBuggyTalk,
        basketTestTalk,
        Draws.replay(tsBuggyNt.draws.choices),
      );
      const zigReplayNt = await runSingleTrial(
        zigPkg,
        true,
        compiledBuggy.source,
        compiledTest.source,
        Draws.replay(tsBuggyNt.draws.choices),
      );
      expect(zigReplayTalk.ok).toBe(false);
      expect(zigReplayTalk.errorCode).toBe('assertion failed');
      expect(zigReplayTalk.fuel).toBe(tsReplayTalk.fuel);
      expect(zigReplayTalk.trace).toEqual(tsReplayTalk.trace);
      expect(zigReplayNt.ok).toBe(false);
      expect(zigReplayNt.errorCode).toBe('assertion failed');
      expect(zigReplayNt.fuel).toBe(replayOutcome.fuel);
      expect(zigReplayNt.trace).toEqual(replayOutcome.trace);
    }
  });
});

// ---------------------------------------------------------------------------
// 6. Milestone 3 Edge-Case & PR Review Regressions
// ---------------------------------------------------------------------------

describe('Milestone 3: edge cases and review regressions', () => {
  test('STANDARD_GRANTS matches spec/data/stdlib.toml capabilities, modes, and ask words', () => {
    const toml = readFileSync(
      resolve(import.meta.dir, '../../../spec/data/stdlib.toml'),
      'utf8',
    );
    const ops: {
      ask?: string;
      capability: string;
      mode: string;
      name: string;
    }[] = [];
    let current: Record<string, string> | null = null;
    for (const rawLine of toml.split(/\r?\n/u)) {
      const line = rawLine.trim();
      if (line === '[[operation]]') {
        if (current) {
          ops.push({
            capability: current.capability!,
            name: current.name!,
            mode: current.mode!,
            ...(current.ask ? { ask: current.ask } : {}),
          });
        }
        current = {};
        continue;
      }
      if (line.startsWith('[')) {
        if (current) {
          ops.push({
            capability: current.capability!,
            name: current.name!,
            mode: current.mode!,
            ...(current.ask ? { ask: current.ask } : {}),
          });
          current = null;
        }
        continue;
      }
      if (!current) {
        continue;
      }
      const match = /^(capability|name|mode|ask)\s*=\s*"([^"]+)"$/u.exec(line);
      if (match) {
        current[match[1]!] = match[2]!;
      }
    }
    if (current) {
      ops.push({
        capability: current.capability!,
        name: current.name!,
        mode: current.mode!,
        ...(current.ask ? { ask: current.ask } : {}),
      });
    }

    const fromToml = new Map<
      string,
      Map<string, { ask?: string; mode: string }>
    >();
    for (const op of ops) {
      let grant = fromToml.get(op.capability);
      if (!grant) {
        grant = new Map();
        fromToml.set(op.capability, grant);
      }
      grant.set(op.name, {
        mode: op.mode,
        ...(op.ask ? { ask: op.ask } : {}),
      });
    }

    expect([...STANDARD_GRANTS.keys()].sort()).toEqual(
      [...fromToml.keys()].sort(),
    );
    for (const [grantName, tomlOps] of fromToml) {
      const compactOps = STANDARD_GRANTS.get(grantName)!;
      expect([...compactOps.keys()].sort()).toEqual([...tomlOps.keys()].sort());
      for (const [opName, tomlOp] of tomlOps) {
        const compactOp = compactOps.get(opName)!;
        expect([grantName, opName, compactOp.mode, compactOp.ask]).toEqual([
          grantName,
          opName,
          tomlOp.mode,
          tomlOp.ask,
        ]);
      }
    }
  });

  test('send keeps bare Script names and ownerless me in receiver position and evaluates computed receivers before args', async () => {
    const approvalsSrc = `on review(item) {
  return \`ok:\${item}\`
}

on ping(v) {
  return \`pong:\${v}\`
}
`;
    const mainSrc = `state order = []

fn dest() {
  append "dest" to order
  return targetObj
}

fn arg() {
  append "arg" to order
  return "payload"
}

on h(v) {
  append \`self:\${v}\` to order
}

on run(items, i) {
  // Bare Script name with prepared index arg must stay in receiver position.
  r1 = wait send approvals.review(items[i])
  append r1 to order
  // Literal \`me\` in an ownerless Script with prepared index arg must not hoist \`me\`.
  send me.h(items[i])
  // Computed receiver must evaluate BEFORE arguments even when args need no temp.
  r2 = wait send dest().ping(arg())
  append r2 to order
  return order
}
`;
    const approvals = mustTranspile(approvalsSrc, 'approvals.nt');
    const main = mustTranspile(mainSrc, 'main.nt');

    const runOn = async (nt: NorthTalkPkg, useWasm: boolean) => {
      const core = await makeCore(nt, useWasm);
      const targetKind = core.defineObjectKind<undefined>({
        name: 'target',
        props: {},
      });
      const group = core.newGroup({ name: 'recv-order' });
      const targetObj = group.object(targetKind, 't1', undefined);
      group.load({
        name: 'approvals',
        source: approvals.source,
        owner: targetObj,
      });
      // `main` intentionally has NO owner so `me` is `nothing`.
      group.load({
        name: 'main',
        source: main.source,
        objects: { targetObj },
      });
      group.script('main')!.deliver({
        name: 'run',
        args: [nt.list(nt.text('alpha')), nt.num(0)],
      });
      const p = group.pump(0n);
      const end = p.reports.find(
        (r): r is Extract<Report, { kind: 'run end' }> =>
          r.kind === 'run end' && r.run === 'main/r1',
      );
      return end?.result?.toString();
    };

    const tsResult = await runOn(tsCore, false);
    expect(tsResult).toBe(
      '["ok:alpha", "dest", "arg", "self:alpha", "pong:payload"]',
    );
    if (hasWasm) {
      const zigResult = await runOn(wasmCore as unknown as NorthTalkPkg, true);
      expect(zigResult).toBe(tsResult);
    }
  });

  test('distinguishes optional value ({value: text?}) from optional field ({value?: text})', () => {
    const src = `shape ReqOptVal = {value: text?}
shape OptField = {value?: text}
shape ReqOptUnion = {value: text? | number}

fn checkReqOptVal(x: ReqOptVal) {
  return x
}

fn checkOptField(x: OptField) {
  return x
}

fn checkReqOptUnion(x: ReqOptUnion) {
  return x
}

on testCases() {
  return [
    {} is ReqOptVal,
    {value: nothing} is ReqOptVal,
    {value: "hi"} is ReqOptVal,
    {} is OptField,
    {value: nothing} is OptField,
    {value: "hi"} is OptField,
    {} is ReqOptUnion,
    {value: nothing} is ReqOptUnion,
    {value: 7} is ReqOptUnion,
  ]
}
`;
    const compiled = mustTranspile(src, 'opt-shapes.nt');
    const core = tsCore.createCore();
    const group = core.newGroup({ name: 'opt-shapes' });
    group.load({ name: 's', source: compiled.source });
    group.script('s')!.deliver({ name: 'testCases' });
    const end = group
      .pump(0n)
      .reports.find(
        (r): r is Extract<Report, { kind: 'run end' }> => r.kind === 'run end',
      );
    expect(end?.outcome).toBe('completed');
    expect(end?.result?.toString()).toBe(
      '[false, true, true, true, false, true, false, true, true]',
    );
  });

  test('embedded AskExpr preserves literal arguments for Core static wrong-argument load checks', async () => {
    const manifest = {
      kind: 'northtalk-host-manifest',
      version: '1',
      language: tsCore.coreVersions.language,
      grants: [
        {
          name: 'api',
          operations: [{ name: 'lookup', mode: 'immediate' }],
        },
      ],
    };
    const src = `on go() {
  return ask api.lookup(42)
}
`;
    const compiled = mustTranspile(src, 'ask-lit.nt', manifest);
    const checkOn = async (nt: NorthTalkPkg, useWasm: boolean) => {
      const core = await makeCore(nt, useWasm);
      const apiCap = core.defineCapability<undefined>()('api', {
        lookup: {
          mode: 'immediate',
          args: [nt.shape.text],
          result: nt.shape.text,
          cost: { fuel: 1 },
          do: (_call, key) => nt.text(key),
        },
      });
      const group = core.newGroup({ name: 'ask-lit' });
      let caught: tsCore.LoadError | undefined;
      try {
        group.load({
          name: 's',
          source: compiled.source,
          grants: { api: apiCap.grant('all', undefined) },
        });
      } catch (error) {
        if (isLoadError(error)) {
          caught = error;
        } else {
          throw error;
        }
      }
      expect(caught).toBeDefined();
      return caught!.diagnostics[0]!.code;
    };

    const tsCode = await checkOn(tsCore, false);
    expect(tsCode).toBe('wrong argument');
    if (hasWasm) {
      const zigCode = await checkOn(wasmCore as unknown as NorthTalkPkg, true);
      expect(zigCode).toBe(tsCode);
    }
  });

  test('rejects repeated postfix ?, reserved call names, and reserved labels, while parenthesising numeric args before labels', () => {
    // 1. Repeated postfix `?` returns a diagnostic without stack overflow.
    const hugeQ = transpile(`shape S = text${' ?'.repeat(30_000)}`, {
      filename: 'huge-q.nt',
    });
    expect(hugeQ.ok).toBe(false);

    // 2. Statement keywords cannot be invoked via `call`.
    const badCallDelete = transpile('on go(xs) {\n  call delete(xs)\n}\n', {
      filename: 'bad-call.nt',
    });
    expect(badCallDelete.ok).toBe(false);
    if (!badCallDelete.ok) {
      expect(badCallDelete.diagnostics[0]!.code).toBe('reserved public name');
    }
    const badCallReturn = transpile('on go() {\n  call return(5)\n}\n', {
      filename: 'bad-ret.nt',
    });
    expect(badCallReturn.ok).toBe(false);

    // 3. Reserved words like `mod` and `into` are rejected as Argument Labels.
    const badLabelMod = transpile('on go() {\n  send me.h(7, mod: 2)\n}\n', {
      filename: 'bad-mod.nt',
    });
    expect(badLabelMod.ok).toBe(false);
    const badLabelInto = transpile('on go() {\n  call h(1, into: x)\n}\n', {
      filename: 'bad-into.nt',
    });
    expect(badLabelInto.ok).toBe(false);

    // 4. Numeric arg preceding unit-named label `m:` is parenthesised and dispatches `h:m:`.
    const goodUnitLabel = mustTranspile(
      `on h(a, m b) {
  return [a, b]
}

on go() {
  r = call h(5, m: -2)
  return r
}
`,
      'unit-label.nt',
    );
    const core = tsCore.createCore();
    const group = core.newGroup({ name: 'unit-label' });
    group.load({ name: 's', source: goodUnitLabel.source });
    group.script('s')!.deliver({ name: 'go' });
    const end = group
      .pump(0n)
      .reports.find(
        (r): r is Extract<Report, { kind: 'run end' }> => r.kind === 'run end',
      );
    expect(end?.outcome).toBe('completed');
    expect(end?.result?.toString()).toBe('[5, -2]');
  });

  test('clears synthetic temporaries to nothing before Suspension Points so saves do not retain large intermediates', () => {
    const src = `fn mk() {
  out = []
  repeat 500 counting n {
    append \`item-\${n}\` to out
  }
  return out
}

on go(i) {
  a = mk()[i]
  wait 5ms
  return a
}
`;
    const compiled = mustTranspile(src, 'clear-temp.nt');
    expect(compiled.source).toContain('put nothing into _nt_');

    const core = tsCore.createCore();
    const group = core.newGroup({ name: 'clear-temp' });
    group.load({ name: 's', source: compiled.source });
    group.script('s')!.deliver({ name: 'go', args: [tsCore.num(3)] });
    group.pump(0n);
    const saved = group.save();
    // Without clearing `_nt_recv_0`, the 500-string list bloats the save to ~8 KB;
    // with clearing, it stays well under 3 KB.
    expect(saved.byteLength).toBeLessThan(3000);
  });

  test('supports constant subscripts on member chains in where Guards and dynamic first keys in set on both Cores', async () => {
    const src = `on route(r) where r.segments[0] == "users" {
  return "users-route"
}

on route(r) {
  return "other"
}

on renameProp(k, v) {
  set me[k] = v
  return me.title
}
`;
    const compiled = mustTranspile(src, 'guard-and-set.nt');
    const runOn = async (nt: NorthTalkPkg, useWasm: boolean) => {
      const core = await makeCore(nt, useWasm);
      const boxKind = core.defineObjectKind<{ title: string }>({
        name: 'box',
        props: {
          title: {
            get: o => nt.text(o.native.title),
            set: (o, val) => {
              o.native.title = val.asText()!;
            },
            getCost: { fuel: 1 },
            setCost: { fuel: 1 },
          },
        },
      });
      const group = core.newGroup({ name: 'gs' });
      const box = group.object(boxKind, 'b', { title: 'init' });
      group.load({ name: 's', source: compiled.source, owner: box });
      group.script('s')!.deliver({
        name: 'route',
        args: [
          nt.map([['segments', nt.list(nt.text('users'), nt.text('42'))]]),
        ],
      });
      const r1 = group
        .pump(0n)
        .reports.find(
          (r): r is Extract<Report, { kind: 'run end' }> =>
            r.kind === 'run end',
        )
        ?.result?.toString();
      group.script('s')!.deliver({
        name: 'renameProp',
        args: [nt.text('title'), nt.text('Updated')],
      });
      const r2 = group
        .pump(0n)
        .reports.find(
          (r): r is Extract<Report, { kind: 'run end' }> =>
            r.kind === 'run end',
        )
        ?.result?.toString();
      return { r1, r2 };
    };

    const tsOut = await runOn(tsCore, false);
    expect(tsOut).toEqual({ r1: '"users-route"', r2: '"Updated"' });
    if (hasWasm) {
      const zigOut = await runOn(wasmCore as unknown as NorthTalkPkg, true);
      expect(zigOut).toEqual(tsOut);
    }
  });
});
