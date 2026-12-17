import { expect, test } from 'bun:test';
import {
  compileSource,
  list,
  loadScript,
  newGroup,
  nothing,
  num,
  parseInstant,
  peerCapability,
  peerKind,
  shape,
  type Shape,
  type Value,
} from '@northtalk/ts';
import {
  boundFuel,
  defaultFuelCaps,
  estimateFuel,
  fuelBoundText,
  fuelText,
  type FuelObjects,
} from '../src/fuel';

const total = `on total xs
  put 0 into sum
  repeat for each x in xs
    if x > 10 then
      add x to sum
    end if
  end repeat
  return sum & "!"
end total`;

const estimates = (source: string) =>
  estimateFuel(
    loadScript(compileSource(source, { name: 's' }).unit!, {}, new Map()),
  );
const fuelOf = (source: string, name: string, args: Value[] = []) => {
  const g = newGroup({ name: 't' });
  g.load({ name: 's', source }).request({ name, args });
  return g.pump(parseInstant('2026-09-30T09:00:00Z')).fuelUsed;
};

test('fixed Fuel and loop passes bound what a Run is charged', () => {
  const [estimate] = estimates(total);
  expect(estimate).toMatchObject({ clause: 4, max: 15, min: 15 });
  expect(estimate!.loops).toMatchObject([{ at: { line: 3 }, max: 17, min: 9 }]);
  expect(estimate!.terms.map(t => [t.key, t.at.line])).toEqual([
    ['compare', 4],
    ['arithmetic', 5],
    ['concat', 8],
  ]);
  // Here each open term rounds up to 1, except a Number comparison's, which
  // scans nothing: a pass costs 9 untaken, or 17 + 1 taken.
  const once = 15 + 4 + 1;
  const run = (...xs: number[]) =>
    fuelOf(total, 'total', [list(...xs.map(num))]);
  expect(run()).toBe(once);
  expect(run(5)).toBe(once + 9);
  expect(run(20)).toBe(once + 18);
  expect(run(20, 30, 5)).toBe(once + 2 * 18 + 9);
});

test("a call adds its callee's bounds, its dispatch and its count", () => {
  const source = `${total}\non go\n  return total([1, 2])\nend go`;
  const go = estimates(source).find(e => e.name === 'go')!;
  expect(go).toMatchObject({ max: 35, min: 35 });
  expect(go.loops).toMatchObject([{ min: 9 }]);
  // Two untaken passes; the list's items, and the concat, round up to 1.
  expect(fuelOf(source, 'go')).toBe(35 + 4 + 2 * 9 + 1 + 1);
});

test('a recursive call stays open and the hover text says so', () => {
  const [f] = estimates(
    'function f n\n  if n < 1 then return 0\n  return f(n - 1)\nend f',
  );
  expect(fuelText(f!)).toBe(
    'Fuel estimate: 8..20\n' +
      '+ more with larger values: compare (line 2), arithmetic (line 3)\n' +
      '+ calls not counted: f (line 3)',
  );
});

const code = (source: string) =>
  loadScript(compileSource(source, { name: 's' }).unit!, {}, new Map());

test('a Fuel Bound multiplies nested loops and covers Runs within the caps', () => {
  const spin =
    'on spin n\n  repeat 3 times\n    repeat 4 times\n      add 1 to n\n    end repeat\n  end repeat\n  return n\nend spin';
  const [bound] = boundFuel(code(spin));
  expect(bound).toEqual({ fuel: 223, kind: 'bounded' });
  expect(fuelOf(spin, 'spin', [num(0)])).toBe(199);
  // 100 items of two digits, inside every default cap.
  const [all] = boundFuel(code(total));
  const items = list(...Array.from({ length: 100 }, () => num(11)));
  expect(all!.kind).toBe('bounded');
  expect(fuelOf(total, 'total', [items])).toBeLessThanOrEqual(
    (all as { fuel: number }).fuel,
  );
  // Smaller caps give a smaller bound.
  const [small] = boundFuel(code(total), {
    ...defaultFuelCaps,
    collection: 10,
  });
  expect((small as { fuel: number }).fuel).toBeLessThan(
    (all as { fuel: number }).fuel,
  );
});

test('a Fuel Bound is unbounded, with every reason, when anything is', () => {
  const [w, f] = boundFuel(
    code(
      'on w n\n  repeat while n > 0\n    subtract 1 from n\n  end repeat\n  return n matches <digit>\nend w\nfunction f n\n  return f(n)\nend f',
    ),
  );
  expect(fuelBoundText(w!, 's')).toBe(
    'Fuel Bound: unbounded (Text Pattern matching at line 5; a loop with no bound at line 2)',
  );
  expect(fuelBoundText(f!, 's')).toBe(
    'Fuel Bound: unbounded (the call to f at line 8)',
  );
});

test("a bound over a frame's Fuel says how many frames it may take", () => {
  expect(
    fuelBoundText({ fuel: 12_000, kind: 'bounded' }, 's', undefined, 5000),
  ).toBe(
    "Fuel Bound: 12,000, more than one frame's 5,000 (it may spread over 3 frames)\n" +
      'with text ≤ 256 Characters, numbers ≤ 20 digits, collections ≤ 100 items, Bytes ≤ 1,024, repeat n times ≤ 100, Object Collection lookups per walk ≤ 100, value ≤ 262,144 logical bytes, failure Data ≤ 4,096 logical bytes',
  );
});

test('the hover counts a recurring term; full lists each one', () => {
  const [sum] = estimateFuel(
    code(
      'function sum a, b\n  put a + b into a\n  put a + b into a\n  put a + b into a\n  return a + b\nend sum',
    ),
  );
  expect(fuelText(sum!)).toContain('more with larger values: arithmetic ×4');
  expect(fuelText(sum!, { full: true })).toContain(
    'arithmetic (line 2), arithmetic (line 3), arithmetic (line 4), arithmetic (line 5)',
  );
});

// The `peer` Grant's `call` declares 50 Fuel.
const peerDeclared = (grant: string, op: string) =>
  grant === 'peer' && op === 'call' ? 50 : undefined;

test('a send to a Peer is charged at the capability rate, and its estimate covers it', () => {
  const source = `on pay p\n  send charge with 12 to p and wait\n  return it\nend pay`;
  const code = loadScript(
    compileSource(source, { name: 's' }).unit!,
    {},
    new Map(),
  );
  const [estimate] = estimateFuel(code, peerDeclared, 'peer');
  const [bound] = boundFuel(
    code,
    defaultFuelCaps,
    peerDeclared,
    () => null,
    'peer',
  );
  // Without the Grant, the send's own rate is all an estimate counts.
  const [plain] = estimateFuel(code, peerDeclared);
  expect(estimate!.max).toBeGreaterThan(plain!.max);
  expect(estimate!.terms.some(t => t.key === 'capability')).toBe(true);

  const g = newGroup({ name: 't' });
  const call = { fuel: 50 };
  const peer = peerCapability(
    {
      expose: () => {},
      unexpose: () => {},
      reach: () => {},
      post: () => {},
      call: c => c.answer(num(13)),
      caller: () => nothing,
    },
    {
      expose: call,
      unexpose: call,
      reach: call,
      post: call,
      call,
      caller: call,
    },
  );
  const s = g.load({
    name: 's',
    source,
    grants: { peer: peer.grant('all', null) },
  });
  const billing = g.object(peerKind, 'billing', null);
  s.request({ name: 'pay', args: [billing.value] });
  const now = parseInstant('2026-09-30T09:00:00Z');
  const fuel = g.pump(now).fuelUsed + g.pump(now + 1000n).fuelUsed;
  expect(fuel).toBeGreaterThan(50);
  // The capability rate's 10, and the call's peerDeclared 50.
  expect(estimate!.max).toBeGreaterThanOrEqual(60);
  expect(bound!.kind).toBe('bounded');
  expect(bound!.kind === 'bounded' && bound!.fuel).toBeGreaterThanOrEqual(fuel);
});

test('Fuel Bound estimates stepped range passes from ends and step, falling back to caps.times (ADR 0200)', () => {
  const source = [
    'on countdown',
    '  repeat for each i in 100..1 by -1',
    '    put i into x',
    '  end repeat',
    'end countdown',
    'on misdirected',
    '  repeat for each i in 0..1 by -1',
    '    put i into x',
    '  end repeat',
    'end misdirected',
    'on dynamic stride',
    '  repeat for each i in 1..10 by stride',
    '    put i into x',
    '  end repeat',
    'end dynamic',
    'on badZero',
    '  repeat for each i in 1..10 by 0',
    '    put i into x',
    '  end repeat',
    'end badZero',
  ].join('\n');
  const code = loadScript(
    compileSource(source, { name: 's' }).unit!,
    {},
    new Map(),
  );
  const smallCaps = { ...defaultFuelCaps, times: 5 };
  const [countdown, misdirected, dynamic, badZero] = boundFuel(
    code,
    smallCaps,
  ) as [
    ReturnType<typeof boundFuel>[number],
    ReturnType<typeof boundFuel>[number],
    ReturnType<typeof boundFuel>[number],
    ReturnType<typeof boundFuel>[number],
  ];
  expect(countdown.kind).toBe('bounded');
  expect(misdirected.kind).toBe('bounded');
  expect(dynamic.kind).toBe('bounded');
  expect(badZero.kind).toBe('bounded');
  // 100..1 by -1 visits 100 passes (not 0 from ordinary Range length, and not capped at 5).
  expect(
    countdown.kind === 'bounded' &&
      misdirected.kind === 'bounded' &&
      countdown.fuel > misdirected.fuel * 5,
  ).toBe(true);
  // Unknown or invalid static step falls back to caps.times (5).
  expect(
    dynamic.kind === 'bounded' &&
      countdown.kind === 'bounded' &&
      dynamic.fuel < countdown.fuel,
  ).toBe(true);
  expect(
    badZero.kind === 'bounded' &&
      misdirected.kind === 'bounded' &&
      badZero.fuel > misdirected.fuel,
  ).toBe(true);
});

const rangeLoop = (name: string, range: string) =>
  [
    `on ${name} n`,
    `  repeat for each i in ${range}`,
    '    put i into x',
    '  end repeat',
    `end ${name}`,
  ].join('\n');

test('Fuel Bound counts passes over constant integer Ranges, falling back to caps.collection', () => {
  const source = [
    rangeLoop('ten', '1..10'),
    rangeLoop('eleven', '-5..5'),
    rangeLoop('reversed', '10..1'),
    rangeLoop('one', '7..7'),
    rangeLoop('negatedReversed', '5..-5'),
    rangeLoop('dynamic', '1..n'),
    rangeLoop('huge', '0..9007199254740992'),
    rangeLoop('hugeEnds', '9007199254740992..9007199254740992'),
  ].join('\n');
  const code = loadScript(
    compileSource(source, { name: 's' }).unit!,
    {},
    new Map(),
  );
  const fuels = boundFuel(code, { ...defaultFuelCaps, collection: 5 }).map(b =>
    b.kind === 'bounded' ? b.fuel : Number.NaN,
  );
  const [ten, eleven, reversed, one, negatedReversed, dynamic, huge, hugeEnds] =
    fuels as number[];
  const pass = one! - reversed!;
  expect(pass).toBeGreaterThan(0);
  expect(ten! - reversed!).toBe(10 * pass);
  // -5..5 visits 11 values; 5..-5 visits none.
  expect(eleven! - negatedReversed!).toBe(11 * pass);
  // Dynamic ends use the cap. Exact BigInt differences preserve a single pass.
  expect(dynamic! - reversed!).toBe(5 * pass);
  expect(huge!).toBeNaN();
  expect(hugeEnds!).toBe(one!);
});

test('Fuel Bound keeps the collection cap when a branch reaches a Range loop without its Range', () => {
  // `n otherwise 10..1` jumps past the Range to `iterate` when `n` is a list.
  const source = rangeLoop('fallback', '(n otherwise 10..1)');
  const [bound] = boundFuel(
    loadScript(compileSource(source, { name: 's' }).unit!, {}, new Map()),
  );
  const used = fuelOf(source, 'fallback', [
    list(num(1), num(2), num(3), num(4), num(5)),
  ]);
  expect(bound!.kind).toBe('bounded');
  expect(bound!.kind === 'bounded' && bound!.fuel).toBeGreaterThanOrEqual(used);
});

test('Host Object property reads through the target, me, named objects and variables', () => {
  const source = [
    'on fromTarget',
    '  return the value of the target',
    'end fromTarget',
    'on costlyTarget',
    '  return the costly of the target',
    'end costlyTarget',
    'on fromMe',
    '  return the value of me',
    'end fromMe',
    'on fromNamed',
    '  return the value of door',
    'end fromNamed',
    'on fromVar x',
    '  return the value of x',
    'end fromVar',
    'on mapOnly x',
    '  return the other of x',
    'end mapOnly',
    'on targetId',
    '  return the id of the target',
    'end targetId',
    'on computedTarget k',
    '  return the (k) of the target',
    'end computedTarget',
  ].join('\n');
  const compiled = compileSource(source, {
    name: 's',
    objects: ['door'],
  });
  const code = loadScript(compiled.unit!, {}, new Map());

  // Without Object Kinds: explicit Host Object receivers are unbounded (except `id`),
  // while ambiguous receivers (`x`) stay plain Map lookups.
  const noObjectsBounds = boundFuel(code);
  const noObjectsEstimates = estimateFuel(code);
  // An empty declaration set supplies no getter costs either.
  const empty = { kinds: new Map() };
  expect(
    boundFuel(code, undefined, undefined, undefined, undefined, empty),
  ).toEqual(noObjectsBounds);
  expect(estimateFuel(code, undefined, undefined, empty)).toEqual(
    noObjectsEstimates,
  );
  expect(noObjectsBounds[0]!.kind).toBe('unbounded');
  expect(fuelBoundText(noObjectsBounds[0]!, 's')).toContain(
    "get-key's undeclared cost",
  );
  expect(noObjectsEstimates[0]!.terms.map(t => t.term)).toEqual([
    'declared',
    'size(result) / 32',
  ]);
  expect(noObjectsBounds[2]!.kind).toBe('unbounded');
  expect(noObjectsBounds[3]!.kind).toBe('unbounded');
  expect(noObjectsBounds[4]).toEqual({
    fuel: 12,
    success: 10,
    kind: 'bounded',
  });
  expect(noObjectsBounds[6]).toEqual({
    fuel: 12,
    success: 10,
    kind: 'bounded',
  });
  expect(noObjectsEstimates[6]!.terms).toEqual([]);
  expect(noObjectsBounds[7]!.kind).toBe('unbounded');

  // With Object Kinds: `me` and `door` narrow to their own Object Kind,
  // while `the target`, variables and computed keys take the worst case.
  const objects: FuelObjects = {
    kinds: new Map([
      [
        'item',
        new Map([
          ['value', { fuel: 0, shape: { k: 'kind', kind: 'number' } }],
          ['costly', { fuel: 2, shape: { k: 'kind', kind: 'number' } }],
        ]),
      ],
      [
        'heavy',
        new Map([['value', { fuel: 5, shape: { k: 'kind', kind: 'number' } }]]),
      ],
    ]),
    named: new Map([['door', 'item']]),
    owner: 'item',
  };
  const withBounds = boundFuel(
    code,
    undefined,
    undefined,
    undefined,
    undefined,
    objects,
  );
  const withEstimates = estimateFuel(code, undefined, undefined, objects);

  // `the value of the target`: worst case across `item` (0+1) and `heavy` (5+1) -> 10 + 6 = 16.
  expect(withBounds[0]).toEqual({ fuel: 145, success: 16, kind: 'bounded' });
  expect(withEstimates[0]!.min).toBe(6);
  expect(withEstimates[0]!.max).toBe(11);
  expect(withEstimates[0]!.terms.map(t => t.term)).toEqual([
    'size(result) / 32',
  ]);

  // `the costly of the target`: only `item` has `costly` (2+1) -> 10 + 3 = 13.
  expect(withBounds[1]).toEqual({ fuel: 142, success: 13, kind: 'bounded' });
  expect(withEstimates[1]!.min).toBe(6);
  expect(withEstimates[1]!.max).toBe(8);

  // `the value of me` and `the value of door`: narrowed to `item` (0+1) -> 10 + 1 = 11.
  expect(withBounds[2]).toEqual({ fuel: 140, success: 11, kind: 'bounded' });
  expect(withBounds[3]).toEqual({ fuel: 140, success: 11, kind: 'bounded' });

  // `the value of x`: may be a Host Object -> 10 + 6 = 16.
  expect(withBounds[4]).toEqual({ fuel: 145, success: 16, kind: 'bounded' });

  // `the other of x`: no declared Object Kind has `other` -> plain Map (10).
  expect(withBounds[5]).toEqual({ fuel: 12, success: 10, kind: 'bounded' });
  expect(withEstimates[5]!.terms).toEqual([]);

  // `the id of the target`: never calls the Host -> 10.
  expect(withBounds[6]).toEqual({ fuel: 12, success: 10, kind: 'bounded' });

  // `the (k) of the target`: load k (1) + target (1) + get-key-computed (3 + 5 + 1) + return (2) + clause (4) = 17.
  expect(withBounds[7]).toEqual({ fuel: 146, success: 17, kind: 'bounded' });
});

test('logical byte caps validate the empty Map minimum and show effective assumptions', () => {
  const loaded = code('on go\n  return 1\nend go');
  for (const key of ['valueSize', 'failureDataSize']) {
    expect(() => boundFuel(loaded, { ...defaultFuelCaps, [key]: 15 })).toThrow(
      key,
    );
  }
  const caps = { ...defaultFuelCaps, valueSize: 64 };
  expect(fuelBoundText(boundFuel(loaded, caps)[0]!, 's', caps)).toContain(
    'value ≤ 64 logical bytes, failure Data ≤ 64 logical bytes',
  );
});

test('failure Data replaces result conversion and unwinds one frame per call', () => {
  const loaded = code(
    'on go\n  return readIt()\nend go\nfunction readIt\n  return the value of me\nend readIt',
  );
  const objects = {
    kinds: new Map([
      [
        'door',
        new Map([
          ['value', { fuel: 5, shape: { k: 'object' as const, kind: 'door' } }],
        ]),
      ],
    ]),
  };
  const bounds = boundFuel(
    loaded,
    undefined,
    undefined,
    undefined,
    undefined,
    objects,
  );
  // me + get-key + declared + failure conversion + unwind
  expect(bounds[1]).toMatchObject({ fuel: 141, success: 12 });
  expect(bounds[0]).toMatchObject({ fuel: 157, success: 26 });
  expect(fuelBoundText(bounds[0]!, 's')).toContain('Exceptional exit');
});

test('unsafe loop arithmetic leaves the Fuel Bound open', () => {
  const [bound] = boundFuel(code(rangeLoop('huge', '0..9007199254740991')));
  expect(fuelBoundText(bound!, 's')).toContain('arithmetic overflow');
});

test('only the last reached getter can charge failure Data on a straight path', () => {
  const loaded = code(
    'on go\n  put the value of me into x\n  return the value of me\nend go',
  );
  const objects = {
    kinds: new Map([
      [
        'door',
        new Map([
          [
            'value',
            { fuel: 5, shape: { k: 'kind' as const, kind: 'number' as const } },
          ],
        ]),
      ],
    ]),
  };
  // 4 dispatch + 11 for first read and store + 141 for a failing read.
  expect(
    boundFuel(loaded, undefined, undefined, undefined, undefined, objects)[0],
  ).toEqual({ kind: 'bounded', fuel: 156, success: 27 });
});

test('a peer Grant preserves the local send failure path', () => {
  const loaded = code('on go x\n send hi with x to x\nend go');
  const local = boundFuel(loaded);
  expect(local[0]).toEqual({ kind: 'bounded', fuel: 8222, success: 8221 });
  expect(boundFuel(loaded, undefined, () => 1, undefined, 'peer')).toEqual(
    local,
  );
});

test('closed result Shapes count UTF-8 keys, list slots and nested contents', () => {
  const loaded = code('on go\n return the value of me\nend go');
  const bound = (result: Shape, collection: number) =>
    boundFuel(
      loaded,
      { ...defaultFuelCaps, collection, bytes: 64, failureDataSize: 16 },
      undefined,
      undefined,
      undefined,
      {
        kinds: new Map([
          ['door', new Map([['value', { fuel: 0, shape: result }]])],
        ]),
      },
    )[0];
  // Map header + entry + key + list header + slot + Bytes = 208.
  expect(
    bound(shape.map({ ['🌱'.repeat(16)]: shape.listOf(shape.bytes) }), 2),
  ).toEqual({ kind: 'bounded', fuel: 17 });
  expect(bound(shape.text, 0)).toEqual({ kind: 'bounded', fuel: 43 });
  expect(bound(shape.openMap({}), 2)).toEqual({ kind: 'bounded', fuel: 8202 });
});

test('unknown getter results allow long Map keys, nested contents and scalar text even at zero items', () => {
  const loaded = code('on go\n return the value of me\nend go');
  const objects = {
    kinds: new Map([['door', new Map([['value', { fuel: 0 }]])]]),
  };
  const bound = (collection: number, valueSize: number) =>
    boundFuel(
      loaded,
      { ...defaultFuelCaps, collection, valueSize, failureDataSize: 16 },
      undefined,
      undefined,
      undefined,
      objects,
    )[0];
  // 100 entries, each with a 1024-byte text key and a 1024-byte Bytes value.
  expect(bound(100, 208_816)).toEqual({ kind: 'bounded', fuel: 6536 });
  // A Map holding a one-item list with 64 bytes of contents.
  expect(bound(2, 144)).toEqual({ kind: 'bounded', fuel: 15 });
  expect(bound(0, 1040)).toEqual({ kind: 'bounded', fuel: 43 });
});

const hostObjects: FuelObjects = {
  owner: 'page',
  named: new Map([['door', 'page']]),
  kinds: new Map([
    [
      'page',
      new Map([
        ['value', { fuel: 0, setFuel: 5 }],
        ['locked', { fuel: 0, setFuel: 500, readOnly: true }],
      ]),
    ],
    ['other', new Map([['value', { fuel: 0, setFuel: 31 }]])],
  ]),
};
const hostCode = (line: string) =>
  loadScript(
    compileSource('on go k\n  ' + line + '\nend go', {
      name: 's',
      objects: ['door'],
    }).unit!,
    {},
    new Map(),
  );
const hostBound = (
  line: string,
  objects: FuelObjects = hostObjects,
  collection = 2,
) =>
  boundFuel(
    hostCode(line),
    { ...defaultFuelCaps, valueSize: 64, collection },
    undefined,
    undefined,
    undefined,
    objects,
  )[0];

test('writes find the receiver below the value and ignore read-only setters', () => {
  for (const line of [
    'set the value of me to 1',
    'set the (k) of door to 1',
    'set the value of me to 1 + 2',
  ]) {
    const unit = hostCode(line);
    expect(boundFuel(unit)[0]?.kind).toBe('unbounded');
    expect(hostBound(line, { kinds: new Map() })?.kind).toBe('unbounded');
    expect(
      estimateFuel(unit, undefined, undefined, hostObjects)[0]!.max -
        estimateFuel(unit)[0]!.max,
    ).toBe(5);
  }
  // 4 dispatch + me + const + 10 + 1 conversion + 5 setter + 2 failure + 4 unwind.
  expect(hostBound('set the value of me to 1')).toEqual({
    kind: 'bounded',
    fuel: 28,
    success: 25,
  });
  expect(hostBound('set the (k) of door to 1')).toEqual({
    kind: 'bounded',
    fuel: 29,
    success: 26,
  });
  expect(hostBound('set the value of k to 1')).toMatchObject({ fuel: 54 });
});

const collectionObjects: FuelObjects = {
  ...hostObjects,
  elements: new Map([
    ['page', { at: 3, count: 7, find: 11 }],
    ['other', { at: 1, count: 10, find: 4 }],
  ]),
};

test('At, Find and Count charge the selected callback and one conversion', () => {
  for (const [line, fuel, success] of [
    ['return element 1 of me', 18, 15],
    ['return element "1" of me', 27, 24],
    ['return element k of me', 58, 55],
    ['return the number of elements of me', 21, 18],
  ] as const) {
    expect(hostBound(line, collectionObjects)).toEqual({
      kind: 'bounded',
      fuel,
      success,
    });
    expect(boundFuel(hostCode(line))[0]?.kind).toBe('unbounded');
  }
});

test('a walk compares complete outcomes for each kind and charges only attempted callbacks', () => {
  const line = 'return the elements of me';
  expect(hostBound(line, collectionObjects, 0)).toEqual({
    kind: 'bounded',
    fuel: 21,
    success: 18,
  });
  expect(hostBound(line, collectionObjects)).toEqual({
    kind: 'bounded',
    fuel: 29,
    success: 28,
  });
  // At one member other wins both exits. At two members page wins both.
  // Mixing other's Count and page's At would give 28 and 32 on failure.
  const unknown = 'return the elements of k';
  expect(hostBound(unknown, collectionObjects, 1)).toEqual({
    kind: 'bounded',
    fuel: 26,
    success: 24,
  });
  expect(hostBound(unknown, collectionObjects)).toEqual({
    kind: 'bounded',
    fuel: 29,
    success: 28,
  });
  const estimate = estimateFuel(
    hostCode(line),
    undefined,
    undefined,
    collectionObjects,
  )[0]!;
  const mixed = estimateFuel(
    hostCode(unknown),
    undefined,
    undefined,
    collectionObjects,
  )[0]!;
  // The fixed maximum includes 11 for Count and conversion. Page pays 3 less.
  expect(mixed.max).toBe(17);
  expect(fuelText(mixed)).toContain(
    'max(5 * items(result) - 3, 3 * items(result))',
  );
  expect(estimate.max).toBe(14);
  expect(estimate.terms.map(t => t.term)).toEqual(['5 * items(result)']);
  expect(fuelText(estimate)).toContain('5 * items(result)');
  expect(boundFuel(hostCode(line))[0]?.kind).toBe('unbounded');
});

test('literal computed names select a setter and omitted setter Fuel defaults to zero', () => {
  const objects: FuelObjects = {
    kinds: new Map([
      [
        'page',
        new Map<string, { fuel: number; setFuel?: number }>([
          ['value', { fuel: 0 }],
          ['other', { fuel: 0, setFuel: 30 }],
        ]),
      ],
    ]),
  };
  expect(hostBound('set the ("value") of me to 1', objects)).toMatchObject({
    fuel: 24,
  });
  expect(hostBound('set the (k) of me to 1', objects)).toMatchObject({
    fuel: 54,
  });
});
