// Executable early experiments for NorthTalk Compact Milestone 1 (#2665).
// Measurements here back `tooling/compact/EXPERIMENTS.md`.
import { describe, expect, test } from 'bun:test';
import {
  compileSource,
  consoleCapability,
  createCore,
  list,
  text,
} from '@northtalk/ts';
import { transpile } from '../src/index';

const runTalk = (source: string, message = 'start', args: unknown[] = []) => {
  const core = createCore();
  const group = core.newGroup({ name: 'exp' });
  const said: string[] = [];
  const consoleCap = consoleCapability(
    {
      write: (_call, value) => {
        said.push(value.asText() ?? value.toString());
      },
      read: () => {
        throw new Error('unexpected read');
      },
    },
    { write: { fuel: 0 }, read: { fuel: 0 } },
  );
  group.load({
    name: 'exp',
    source,
    grants: { console: consoleCap.grant('all', undefined) },
    grantsAsUsed: true,
  });
  group.script('exp')!.deliver({
    name: message,
    args: args as never,
  });
  const pump = group.pump(0n);
  const runEnd = pump.reports.find(r => r.kind === 'run end');
  const fuel = runEnd && runEnd.kind === 'run end' ? runEnd.fuel : undefined;
  return { group, pump, said, runEnd, fuel };
};

const makeSuspendSaveScript = (clearTemp: boolean) =>
  [
    'on start',
    '  put [] into _nt_tmp_0',
    '  repeat 200 times',
    '    put "payload-item-data-0123456789" after _nt_tmp_0',
    '  end repeat',
    '  put item 1 of _nt_tmp_0 into kept',
    ...(clearTemp ? ['  put nothing into _nt_tmp_0'] : []),
    '  wait 1 s',
    '  say kept',
    'end start',
  ].join('\n');

describe('Compact Milestone 1 early design experiments', () => {
  test('Experiment 1: unknown receiver kinds — text vs list vs bytes vs map vs range vs path', () => {
    // Direct `item 1 of x` gives the wrong answer on comma-containing text.
    const naive = runTalk(
      [
        'on start',
        '  put "fast,pan" into s',
        '  say item 1 of s',
        'end start',
      ].join('\n'),
    );
    expect(naive.said).toEqual(['fast']);

    // Runtime kind-dispatch helper handles every indexable kind cleanly and rejects `"0"` on lists.
    const dispatchSource = [
      'function _nt_get recv, key',
      '  put kindOf(recv) into k',
      '  if k = "map" then',
      '    return the (key) of recv',
      '  end if',
      '  if k = "text" then',
      '    return character (if key >= 0 then key + 1 else key) of recv',
      '  end if',
      '  if k = "bytes" then',
      '    return byte (if key >= 0 then key + 1 else key) of recv',
      '  end if',
      '  return item (if key >= 0 then key + 1 else key) of recv',
      'end _nt_get',
      'on start',
      '  say _nt_get("fast,pan", 0)',
      '  say _nt_get("fast,pan", -1)',
      '  say _nt_get(["fast", "pan"], 0)',
      '  say _nt_get({length: 99}, "length")',
      '  say _nt_get(<<0x41, 0x42>>, 0)',
      '  say _nt_get(10..12, 0)',
      '  say _nt_get(/users/1/name, 0)',
      'end start',
    ].join('\n');

    const dispatched = runTalk(dispatchSource);
    expect(
      dispatched.runEnd?.kind === 'run end' && dispatched.runEnd.outcome,
    ).toBe('completed');
    expect(dispatched.said).toEqual([
      'f',
      'n',
      'fast',
      '99',
      '65',
      '10',
      'users',
    ]);

    // Compare Fuel of direct `item 1 of xs` vs dynamic `_nt_get(xs, 0)`.
    const directList = runTalk(
      [
        'on start',
        '  put ["fast", "pan"] into xs',
        '  put item 1 of xs into v',
        'end start',
      ].join('\n'),
    );
    const dynamicList = runTalk(
      [
        'function _nt_get recv, key',
        '  put kindOf(recv) into k',
        '  if k = "map" then',
        '    return the (key) of recv',
        '  end if',
        '  if k = "text" then',
        '    return character (if key >= 0 then key + 1 else key) of recv',
        '  end if',
        '  if k = "bytes" then',
        '    return byte (if key >= 0 then key + 1 else key) of recv',
        '  end if',
        '  return item (if key >= 0 then key + 1 else key) of recv',
        'end _nt_get',
        'on start',
        '  put ["fast", "pan"] into xs',
        '  put _nt_get(xs, 0) into v',
        'end start',
      ].join('\n'),
    );
    expect(directList.fuel).toBeDefined();
    expect(dynamicList.fuel).toBeDefined();
    expect(dynamicList.fuel!).toBeGreaterThan(directList.fuel!);

    // Naive `key >= 0` on `"0"` raises `can't compare` instead of `wrong kind`!
    const naiveBadKey = runTalk(
      [
        'function _nt_get recv, key',
        '  put kindOf(recv) into k',
        '  if k = "map" then',
        '    return the (key) of recv',
        '  end if',
        '  return item (if key >= 0 then key + 1 else key) of recv',
        'end _nt_get',
        'on start',
        '  put _nt_get(["a", "b"], "0") into v',
        'end start',
      ].join('\n'),
    );
    expect(
      naiveBadKey.runEnd?.kind === 'run end' && naiveBadKey.runEnd.error?.code,
    ).toBe("can't compare");

    // Guarding with `key is a number` preserves NorthTalk's `wrong kind` error on `"0"`.
    const guardedBadKey = runTalk(
      [
        'function _nt_get recv, key',
        '  put kindOf(recv) into k',
        '  if k = "map" then',
        '    return the (key) of recv',
        '  end if',
        '  return item (if key is a number and key >= 0 then key + 1 else key) of recv',
        'end _nt_get',
        'on start',
        '  put _nt_get(["a", "b"], "0") into v',
        'end start',
      ].join('\n'),
    );
    expect(
      guardedBadKey.runEnd?.kind === 'run end' && guardedBadKey.runEnd.outcome,
    ).toBe('errored');
    expect(
      guardedBadKey.runEnd?.kind === 'run end' &&
        guardedBadKey.runEnd.error?.code,
    ).toBe('wrong kind');
  });

  test('Experiment 2: effectful nested indexing order, failure short-circuit, and Guard limits', () => {
    const sharedFns = [
      'script variable log = []',
      'function getRow',
      '  put [...log, "row"] into log',
      '  return 0',
      'end getRow',
      'function getColumn',
      '  put [...log, "column"] into log',
      '  return 0',
      'end getColumn',
      'function calculate',
      '  put [...log, "value"] into log',
      '  return 42',
      'end calculate',
    ];

    // Naive inline container write evaluates value, then leaf index, then outer index!
    const naive = runTalk(
      [
        ...sharedFns,
        'on start',
        '  put [[0]] into rows',
        '  put calculate() into item (getColumn() + 1) of item (getRow() + 1) of rows',
        '  say log',
        '  say rows',
        'end start',
      ].join('\n'),
    );
    expect(naive.said).toEqual(['["value", "column", "row"]', '[[42]]']);

    // Hoisted temporaries preserve authored left-to-right order and single evaluation.
    const hoisted = runTalk(
      [
        ...sharedFns,
        'on start',
        '  put [[0]] into rows',
        '  put getRow() into _nt_row',
        '  put getColumn() into _nt_col',
        '  put calculate() into _nt_val',
        '  put _nt_val into item (if _nt_col >= 0 then _nt_col + 1 else _nt_col) of item (if _nt_row >= 0 then _nt_row + 1 else _nt_row) of rows',
        '  say log',
        '  say rows',
        'end start',
      ].join('\n'),
    );
    expect(hoisted.said).toEqual(['["row", "column", "value"]', '[[42]]']);

    // Failure in getRow() prevents getColumn() and calculate() from running.
    const failEarly = runTalk(
      [
        'script variable log = []',
        'function getRow',
        '  put [...log, "row"] into log',
        '  throw {code: "row failed"}',
        'end getRow',
        'function getColumn',
        '  put [...log, "column"] into log',
        '  return 0',
        'end getColumn',
        'function calculate',
        '  put [...log, "value"] into log',
        '  return 42',
        'end calculate',
        'on start',
        '  put [[0]] into rows',
        '  try',
        '    put getRow() into _nt_row',
        '    put getColumn() into _nt_col',
        '    put calculate() into _nt_val',
        '    put _nt_val into item (_nt_col + 1) of item (_nt_row + 1) of rows',
        '  catch e',
        '    say log',
        '  end try',
        'end start',
      ].join('\n'),
    );
    expect(failEarly.said).toEqual(['["row"]']);

    // Inside a Handler Guard (`where`), statements cannot be hoisted AND
    // calling a generated user helper function is rejected (`not in a guard`).
    expect(() =>
      runTalk(
        [
          'function _nt_get recv, key',
          '  if kindOf(recv) = "text" then',
          '    return character (if key is a number and key >= 0 then key + 1 else key) of recv',
          '  end if',
          '  return item (if key is a number and key >= 0 then key + 1 else key) of recv',
          'end _nt_get',
          'on check x where _nt_get(x, 0) = "a"',
          '  say "matched"',
          'end check',
        ].join('\n'),
        'check',
        [text('alpha')],
      ),
    ).toThrow(/not in a guard/u);

    // An inline pure conditional expression DOES work inside a `where` Guard
    // (at the cost of duplicating pure operand expressions if nested).
    const guardInline = runTalk(
      [
        'on check x where (if kindOf(x) = "text" then character 1 of x else item 1 of x) = "a"',
        '  say "matched"',
        'end check',
        'on check x',
        '  say "fallback"',
        'end check',
      ].join('\n'),
      'check',
      [text('alpha')],
    );
    expect(guardInline.said).toEqual(['matched']);
  });

  test('Experiment 3: public name conflicts vs local reserved renames', () => {
    // Public `fn add` is refused with `reserved public name`.
    const publicConflict = transpile('fn add(a, b) {\n  return a + b\n}\n', {
      filename: 'pub.nt',
    });
    expect(publicConflict.ok).toBe(false);
    if (!publicConflict.ok) {
      expect(publicConflict.diagnostics[0]!.code).toBe('reserved public name');
    }

    // Local `add` is transparently renamed while preserving map shorthand keys.
    const localOk = transpile(
      'on start(args) {\n  add = 7\n  m = {add}\n  say(m.add)\n}\n',
      { filename: 'loc.nt' },
    );
    expect(localOk.ok).toBe(true);
    if (localOk.ok) {
      const ran = runTalk(localOk.source, 'start', [list()]);
      expect(ran.said).toEqual(['7']);
    }
  });

  test('Experiment 4: Lambda captures do not pull in unrelated synthetic temporaries', () => {
    const source = [
      'on start',
      '  put 10 into _nt_add',
      '  put [1, 2, 3] into _nt_tmp_0',
      '  put given x: x + _nt_add into f',
      '  say f(5)',
      'end start',
    ].join('\n');

    const compiled = compileSource(source, { name: 'exp', unit: 'script' });
    expect(compiled.unit).not.toBeNull();
    const startBody = compiled.unit!.bodies.find(b => b.name === 'start');
    const lambdaBody = compiled.unit!.bodies.find(b => b.kind === 'lambda');
    expect(startBody).toBeDefined();
    expect(lambdaBody).toBeDefined();
    // Only `_nt_add` is captured by the Lambda (count = 1); `_nt_tmp_0` is NOT captured.
    expect(lambdaBody!.captures).toBe(1);

    const ran = runTalk(source);
    expect(ran.said).toEqual(['15']);
  });

  test('Experiment 5: temporary lifetime across a suspended save', () => {
    // Build a large list in a temporary slot before suspending with `wait 1 s`.
    const retained = runTalk(makeSuspendSaveScript(false));
    const cleared = runTalk(makeSuspendSaveScript(true));

    // Both Runs are suspended at `wait 1 s` (nextDeadline = 1_000_000 µs).
    expect(retained.pump.nextDeadline).toBe(1_000_000n);
    expect(cleared.pump.nextDeadline).toBe(1_000_000n);

    const retainedSave = retained.group.save();
    const clearedSave = cleared.group.save();

    // Clearing `_nt_tmp_0` before suspension dramatically shrinks the saved snapshot!
    expect(retainedSave.length).toBeGreaterThan(clearedSave.length + 5000);

    // Measure Fuel delta of adding `put nothing into _nt_tmp_0` (2 instructions: const nothing + store).
    const retainedResumed = retained.group.pump(1_000_000n);
    const clearedResumed = cleared.group.pump(1_000_000n);
    const retainedEnd = retainedResumed.reports.find(r => r.kind === 'run end');
    const clearedEnd = clearedResumed.reports.find(r => r.kind === 'run end');
    expect(retainedEnd?.kind === 'run end' && retainedEnd.outcome).toBe(
      'completed',
    );
    expect(clearedEnd?.kind === 'run end' && clearedEnd.outcome).toBe(
      'completed',
    );
    if (retainedEnd?.kind === 'run end' && clearedEnd?.kind === 'run end') {
      // Clearing a local temporary costs only 2 Fuel (const nothing + store).
      expect(clearedEnd.fuel - retainedEnd.fuel).toBe(2);
    }
  });
});
