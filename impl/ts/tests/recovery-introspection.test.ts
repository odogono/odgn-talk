import { expect, test } from 'bun:test';
import { compileSource } from '../src/lowering';
import { deliver, loadScript, type Run } from '../src/machine';
import { sizeOf } from '../src/costs';

const stepUntilBuiltin = (run: Run, name: string) => {
  while (true) {
    const frame = run.frames.at(-1)!;
    const ins = frame.code.unit.code[frame.pc]!;
    if (ins.op === 'call-builtin' && ins.operands[0] === name) {
      return;
    }
    run.step();
  }
};

test('availableOffers outside recovery charges 3 Fuel and size([]) allocation', () => {
  const unit = compileSource(
    `on go
  put 0 into dummy
  return availableOffers()
end go`,
    { name: 'test' },
  ).unit!;
  const run = deliver(loadScript(unit), 'go', []);
  stepUntilBuiltin(run, 'availableOffers');
  const fuelBefore = run.fuel;
  const allocBefore = run.alloc;
  run.step();
  expect(run.fuel - fuelBefore).toBe(3);
  expect(run.alloc - allocBefore).toBe(16);
  const out = run.finish();
  expect(out.kind).toBe('completed');
  if (out.kind === 'completed') {
    expect(out.result.toString()).toBe('[]');
  }
});

test('availableOffers inside recovery charges 3 + scanned + 4 * frames Fuel and size(result) alloc', () => {
  const unit = compileSource(
    `function inner
  try
    try
      throw "boom"
    offer skip
      return "skip"
    offer shared x
      return x
    end try
  offer middle a, b
    return a + b
  end try
end inner

on go
  try
    return inner()
  offer outer v
    return v
  offer shared a, b
    return a + b
  catch "boom" before unwind
    put availableOffers() into offers
  catch "boom"
    return offers
  end try
end go`,
    { name: 'test' },
  ).unit!;
  const run = deliver(loadScript(unit), 'go', []);
  stepUntilBuiltin(run, 'availableOffers');
  const fuelBefore = run.fuel;
  const allocBefore = run.alloc;
  run.step();
  // 2 frames (inner + go) => 8 lookup Fuel; 5 offer declarations scanned
  // (skip, shared, middle, outer, shadowed shared) => 3 + 5 = 8 builtin Fuel; total 16.
  expect(run.fuel - fuelBefore).toBe(16);
  const out = run.finish();
  expect(out.kind).toBe('completed');
  if (out.kind === 'completed') {
    expect(run.alloc - allocBefore).toBe(sizeOf(out.result));
    expect(out.result.toString()).toBe(
      '[{name: "skip", arity: 0}, {name: "shared", arity: 1}, {name: "middle", arity: 2}, {name: "outer", arity: 1}]',
    );
  }
});

test('availableOffers checks combined Fuel before allocation atomically', () => {
  const source = `function inner
  try
    throw "boom"
  offer skip
    return "skip"
  end try
end inner

on go
  try
    return inner()
  catch "boom" before unwind
    put availableOffers() into offers
  catch "boom"
    return offers
  end try
end go`;
  const unit = compileSource(source, { name: 'test' }).unit!;

  // First measure exact Fuel and alloc up to and including availableOffers().
  const probe = deliver(loadScript(unit), 'go', []);
  stepUntilBuiltin(probe, 'availableOffers');
  const fuelBefore = probe.fuel;
  const allocBefore = probe.alloc;
  probe.step();
  const stepFuel = probe.fuel - fuelBefore;
  const stepAlloc = probe.alloc - allocBefore;
  // 2 frames (8) + 3 base + 1 scanned = 12 Fuel.
  expect(stepFuel).toBe(12);
  expect(stepAlloc).toBeGreaterThan(16);

  // Exceed BOTH Fuel (enough for base 4, not enough for 4 + 8 lookup) and alloc:
  // must fault on fuelPerRun with no partial charge.
  const bothRun = deliver(loadScript(unit), 'go', [], {
    fuelPerRun: fuelBefore + stepFuel - 1,
    allocPerRun: allocBefore + stepAlloc - 1,
  });
  const bothOut = bothRun.finish();
  expect(bothOut).toMatchObject({ kind: 'limit fault', limit: 'fuelPerRun' });
  expect(bothRun.fuel).toBe(fuelBefore);
  expect(bothRun.alloc).toBe(allocBefore);

  // Sufficient Fuel, insufficient alloc: must fault on allocPerRun with no charge.
  const allocRun = deliver(loadScript(unit), 'go', [], {
    fuelPerRun: fuelBefore + stepFuel + 100,
    allocPerRun: allocBefore + stepAlloc - 1,
  });
  const allocOut = allocRun.finish();
  expect(allocOut).toMatchObject({ kind: 'limit fault', limit: 'allocPerRun' });
  expect(allocRun.fuel).toBe(fuelBefore);
  expect(allocRun.alloc).toBe(allocBefore);
});

test('offerAvailable arity validation errors pay base rate with 0 lookup frames, and shadowing stops at nearest match', () => {
  const unit = compileSource(
    `function inner
  try
    throw "boom"
  offer shared x
    return x
  end try
end inner

on go
  try
    return inner()
  offer shared a, b
    return a + b
  catch "boom" before unwind
    put offerAvailable("shared", 2) into shadowed
    try
      put offerAvailable("shared", -1) into bad
    catch e
      put [the code of e, the function of e, the value of e] into err
    end try
  catch "boom"
    return [shadowed, err]
  end try
end go`,
    { name: 'test' },
  ).unit!;
  const run = deliver(loadScript(unit), 'go', []);

  // First call: offerAvailable("shared", 2) finds inner's shared(x) in 1 frame (4 Fuel)
  // + base (3 + ceil(6/16) = 4 Fuel) = 8 Fuel, does not scan outer frame.
  stepUntilBuiltin(run, 'offerAvailable');
  const fuel1 = run.fuel;
  run.step();
  expect(run.fuel - fuel1).toBe(8);

  // Second call: offerAvailable("shared", -1) raises out of domain, paying base 4 Fuel + 0 lookup.
  stepUntilBuiltin(run, 'offerAvailable');
  const fuel2 = run.fuel;
  run.step();
  // Step raises ScriptError, which charges base rate (4) + error-map alloc/unwind (1 frame = 4? No, local catch in same frame = 0 frames left).
  // Verify exact base charge by checking unwind only added error handling, not 4*2 lookup:
  // Actually raiseCore pays rate (4) + unwind (0 frames in same frame) + catch-accept (1) = wait, catch-accept is next instruction.
  expect(run.fuel - fuel2).toBe(4);

  const out = run.finish();
  expect(out.kind).toBe('completed');
  if (out.kind === 'completed') {
    expect(out.result.toString()).toBe(
      '[false, ["out of domain", "offerAvailable", -1]]',
    );
  }
});
