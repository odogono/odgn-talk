import { expect, test } from 'bun:test';
import {
  dec,
  encodeValue,
  HostError,
  newGroup,
  restore,
  type Report,
} from '../src';
import { readSave, saveSections, writeSave } from '../src/save-format';
import { integerValue } from '../src/operations';
import { operationalResult } from './operational-reports';
import { editSave } from './save-edit';

const options = {
  name: 'ranges',
  libraries: [],
  grants: () => undefined,
  resolve: () => undefined,
  onMismatch: 'reject' as const,
};

const cases = [
  ['signed quantum', '-2.00..2.0', '[-2, -1, 0, 1, 2]', 121, 480],
  ['zero quantum', '-0.00..0.000', '[0]', 37, 80],
  ['reversed', '2..-2', '[]', 16, 40],
  [
    'large positive',
    '9999999999999999999999999999999997..9999999999999999999999999999999999',
    '[9999999999999999999999999999999997, 9999999999999999999999999999999998, 9999999999999999999999999999999999]',
    79,
    232,
  ],
  [
    'large negative',
    '-9999999999999999999999999999999999..-9999999999999999999999999999999997',
    '[-9999999999999999999999999999999999, -9999999999999999999999999999999998, -9999999999999999999999999999999997]',
    79,
    232,
  ],
  ['list fallback', '[2.00, -1.0]', '[2.00, -1.0]', 58, 144],
] as const;

// Accounting pinned against the pre-optimization f51ad856 baseline.
const restoredRun = (
  source: string,
  expected: string,
  fuel: number,
  alloc: number,
) => {
  const group = newGroup(options);
  group.load({ name: 's', source });
  // Reuse the same immutable Constant across Runs, including a zero start.
  for (let run = 0; run < 2; run++) {
    group.script('s')!.deliver({ name: 'go' });
    let copy = restore(group.save(), options).group;
    let ended: Extract<Report, { kind: 'run end' }> | undefined;
    for (let step = 0; step < 1000; step++) {
      const a = group.pump(BigInt(run * 1000 + step), { fuelSlice: 1 });
      const b = copy.pump(BigInt(run * 1000 + step), { fuelSlice: 1 });
      expect(operationalResult(b)).toEqual(operationalResult(a));
      expect(copy.inspect()).toEqual(group.inspect());
      const saved = group.save();
      // Includes source, position, frames, counters and pending cleanup;
      // derived numeric state must not enter the canonical save format.
      expect(copy.save()).toEqual(saved);
      copy = restore(saved, options).group;
      ended ??= a.reports.find(r => r.kind === 'run end');
      if (ended && a.state === 'idle') {
        break;
      }
    }
    expect(ended).toMatchObject({ outcome: 'completed', fuel, alloc });
    expect(ended?.result?.toString()).toBe(expected);
  }
};

for (const [name, input, expected, fuel, alloc] of cases) {
  test(`range iteration preserves ${name} across every preemption and restore`, () => {
    restoredRun(
      `constant input = ${input}
on go
 repeat for each x in input collecting x into xs
  wait 0 ms
 end repeat
 return xs
end go`,
      expected,
      fuel,
      alloc,
    );
  });
}

test('range iterator survives retained frames and preempted pending cleanup', () => {
  restoredRun(
    `on go
 repeat for each x in -2.00..2.0
  try
   return x
  finally
   put x + 1 into cleaned
  end try
 end repeat
end go`,
    '-2',
    27,
    104,
  );
});

test('noninteger range bounds still raise wrong kind before iteration', () => {
  for (const input of ['1.25..2', '1..2.25']) {
    const group = newGroup(options);
    const script = group.load({
      name: 's',
      source: `on go
 repeat for each x in ${input}
 end repeat
end go`,
    });
    script.deliver({ name: 'go' });
    const ended = group.pump(0n).reports.find(r => r.kind === 'run end');
    expect(ended?.outcome).toBe('errored');
    expect(ended?.error?.code).toBe('wrong kind');
  }
});

test('internal integer results retain exact encoding and immutable wrappers', () => {
  for (const n of [
    0n,
    -1n,
    1n,
    9_007_199_254_740_993n,
    -(10n ** 34n - 1n),
    10n ** 34n - 1n,
  ]) {
    const value = integerValue(n);
    expect(encodeValue(value)).toBe(encodeValue(dec(String(n))));
    expect(value.toString()).toBe(String(n));
    expect(Reflect.set(value, 'kind', 'text')).toBe(false);
    expect(Reflect.set(value.asDecimal()!, 'toString', () => '0')).toBe(false);
    expect(value.toString()).toBe(String(n));
  }
  // The checked internal constructor keeps its general validation fallback.
  expect(() => integerValue(10n ** 34n)).toThrow();
  expect(() => dec('not a number')).toThrow();
});

const walk = (range: string, body: string) => {
  const group = newGroup({ name: 'ranges' });
  group.load({
    name: 's',
    source: `script variable visited = []
on go
  repeat for each i in ${range}
    put i after visited
    ${body}
  end repeat
end go`,
  });
  group.script('s')!.deliver({ name: 'go' });
  return group;
};

test('a restored Range crosses the safe integer boundary and exhausts exactly', () => {
  const group = walk('1.0..9007199254740995', 'wait 1 s');
  group.pump(0n);
  // Skip directly to the last three passes while the first body is asleep.
  const saved = editSave(group.save(), records => {
    const slot = records.runs[0]!.frames[0]!.stack.find(
      s => s.k === 'iterator',
    )!;
    slot.it.position = 2n ** 53n;
  });
  let copy = restore(saved, options).group;
  for (let second = 1n; second <= 4n; second++) {
    copy.pump(second * 1_000_000n);
    copy = restore(copy.save(), options).group;
  }
  expect(copy.inspect().scripts[0]!.vars[0]![1].toString()).toBe(
    '[1, 9007199254740993, 9007199254740994, 9007199254740995]',
  );
  expect(copy.inspect().scripts[0]!.runs).toHaveLength(0);
});

test('a preempted walk can exit even when its length has 35 digits', () => {
  const max = '9'.repeat(34);
  const group = walk(
    `(-${max})..${max}`,
    `if i > -${max} then
      exit repeat
    end if`,
  );
  group.pump(0n, { fuelSlice: 25 });
  expect(group.inspect().scripts[0]!.runs).toHaveLength(1);
  const copy = restore(group.save(), options).group;
  expect(copy.fingerprint()).toEqual(group.fingerprint());
  copy.pump(1n);
  expect(copy.inspect().scripts[0]!.vars[0]![1].toString()).toBe(
    `[-${max}, -${BigInt(max) - 1n}]`,
  );
});

test('stepped range walks survive preemption and restore including final pass suspension (ADR 0200)', () => {
  const source = `script variable visited = []
on go
  repeat for each i in 10..1 by -3 counting k
    wait 1 s
    put [k, i] after visited
  end repeat
end go`;
  const group = newGroup({ name: 'g' });
  const script = group.load({ name: 's', source });
  script.request({ name: 'go', args: [] });
  let copy = group;
  for (let second = 0n; second <= 6n; second++) {
    copy.pump(second * 1_000_000n);
    const saved = copy.save();
    const restored = restore(saved, options).group;
    expect(restored.fingerprint()).toEqual(copy.fingerprint());
    copy = restored;
  }
  expect(copy.inspect().scripts[0]!.vars[0]![1].toString()).toBe(
    '[[1, 10], [2, 7], [3, 4], [4, 1]]',
  );
  expect(copy.inspect().scripts[0]!.runs).toHaveLength(0);
});

test('stepped range iterator rejects malformed step, cursor, and cross-variant shared refs with invalid save (ADR 0200)', () => {
  const expectInvalidSave = (bytes: Uint8Array) => {
    try {
      restore(bytes, options);
    } catch (error) {
      expect(error).toBeInstanceOf(HostError);
      expect((error as HostError).code).toBe('invalid save');
      return;
    }
    throw new Error('Expected invalid save');
  };

  const replaceRunsPattern = (
    saved: Uint8Array,
    needle: readonly number[],
    replacement: readonly number[],
  ): Uint8Array => {
    const read = readSave(saved);
    const runs = read.body(saveSections.runs)!;
    let at = -1;
    for (let i = 0; i <= runs.length - needle.length; i++) {
      if (needle.every((b, j) => runs[i + j] === b)) {
        at = i;
        break;
      }
    }
    expect(at).toBeGreaterThanOrEqual(0);
    const nextRuns = new Uint8Array(
      runs.length - needle.length + replacement.length,
    );
    nextRuns.set(runs.subarray(0, at), 0);
    nextRuns.set(replacement, at);
    nextRuns.set(runs.subarray(at + needle.length), at + replacement.length);
    return writeSave(
      read,
      read.sections.map(s =>
        s.tag === saveSections.runs ? { ...s, body: nextRuns } : s,
      ),
    );
  };

  const source = `script variable visited = []
on go
  repeat for each i in 10..1 by -3
    wait 1 s
    put i after visited
  end repeat
end go`;
  const group = newGroup({ name: 'g' });
  const script = group.load({ name: 's', source });
  script.request({ name: 'go', args: [] });
  group.pump(0n);
  const valid = group.save();
  expect(restore(valid, options).group.fingerprint()).toEqual(
    group.fingerprint(),
  );

  // Exact 18-byte stepped iterator slot: tag 5, shared=none, Range 10..1, step=-3 (exp 0), cursor=+7 (exp 0).
  const slot = [
    0x05, 0x00, 0x08, 0x02, 0x00, 0x0a, 0x00, 0x02, 0x00, 0x01, 0x00, 0x01,
    0x03, 0x00, 0x01, 0x00, 0x07, 0x00,
  ];
  const withPatch = (patch: (copy: number[]) => number[]) =>
    replaceRunsPattern(valid, slot, patch([...slot]));

  // 1. step = 0
  expectInvalidSave(
    withPatch(c => {
      c[11] = 0x00;
      c[12] = 0x00;
      return c;
    }),
  );
  // 2. non-canonical step (exponent = -1, signed LEB128 0x7f)
  expectInvalidSave(
    withPatch(c => {
      c[13] = 0x7f;
      return c;
    }),
  );
  // 3. non-canonical cursor (raw negative zero: negative = 1, coeff = 0)
  expectInvalidSave(
    withPatch(c => {
      c[15] = 0x01;
      c[16] = 0x00;
      return c;
    }),
  );
  // 4. unreachable cursor (5 in 10..1 by -3)
  expectInvalidSave(
    withPatch(c => {
      c[16] = 0x05;
      return c;
    }),
  );
  // 5. out-of-bounds cursor (13 in 10..1 by -3)
  expectInvalidSave(
    withPatch(c => {
      c[16] = 0x0d;
      return c;
    }),
  );
  // 6. coefficient >= 10^34 on cursor (10^34 in LEB128: 16 bytes)
  const ten34: number[] = [];
  for (let v = 10n ** 34n; ;) {
    const low = Number(v & 0x7fn);
    v >>= 7n;
    ten34.push(v === 0n ? low : low | 0x80);
    if (v === 0n) {
      break;
    }
  }
  expectInvalidSave(withPatch(c => [...c.slice(0, 16), ...ten34, 0x00]));

  // 7. Cross-variant shared reference: outer ordinary iterator (ref 0) + inner stepped iterator mutated to shared ref 0 (0x05, 0x01).
  const nestedSource = `on go
  repeat for each x in [1]
    repeat for each i in 10..1 by -3
      wait 1 s
    end repeat
  end repeat
end go`;
  const g2 = newGroup({ name: 'g2' });
  const s2 = g2.load({ name: 's', source: nestedSource });
  s2.request({ name: 'go', args: [] });
  g2.pump(0n);
  const nestedSaved = g2.save();
  expectInvalidSave(replaceRunsPattern(nestedSaved, slot, [0x05, 0x01]));
});
