import { describe, expect, test } from 'bun:test';
import { checkSource } from '../src/checker';
import { compileSource } from '../src/lowering';
import { deliver, loadScript, UnitLoadError } from '../src/machine';
import { compile, PatternTooLargeError, runProgram } from '../src/patterns';
import { characters } from '../src/text';
import { viewSource } from '../src/view';

const patternElements = (source: string) => {
  const declaration = viewSource(
    checkSource(`constant p = ${source}`).tree!.root,
  )[0]!;
  if (declaration.k !== 'constant' || declaration.value.k !== 'pattern') {
    throw new Error('not a Text Pattern');
  }
  return declaration.value.pattern.els;
};

// Captures at converging branches must keep the first thread's slots. Empty
// repetitions also revisit instructions without consuming a Character.
test.each([
  ['<a: ("ab" or "a"), b: optional "b">', 'ab', 2, [0, 2, 2, 2], 9],
  ['<a: optional "x", b: "y">', 'y', 1, [0, 0, 0, 1], 5],
  ['<a: text lazily, b: "x">', 'axbxx', 2, [0, 1, 1, 2], 7],
  ['<a: text, b: "x">', 'axbxx', 5, [0, 4, 4, 5], 15],
  ['<a: ("a" or "b") or b: "bc">', 'bc', 1, [0, 1, null, null], 8],
  ['<zero or more of (optional "x"), y: optional "y">', 'xy', 2, [1, 2], 7],
] as const)(
  '%s keeps priority, Capture slots and steps',
  (source, subject, end, slots, steps) => {
    const program = compile(patternElements(source));
    expect(runProgram(program, characters(subject), 0, 'search')).toEqual({
      found: { start: 0, end, slots: [...slots] },
      steps,
    });
  },
);

describe('patternSize compilation bounds', () => {
  test.each([
    '<1000000 digits>',
    '<1000000 words>',
    '<1000 (1000 digits)>',
    '<1000 (1000 "a")>',
  ])('compile() aborts immediately on %s with a small cap', source => {
    const els = patternElements(source);
    const start = performance.now();
    expect(() => compile(els, false, 256)).toThrow(PatternTooLargeError);
    expect(performance.now() - start).toBeLessThan(1000);
  });

  test('compile() enforces exact instruction boundary', () => {
    const exact = compile(patternElements('<49 digits>'), false, 50);
    expect(exact.code.length).toBe(50);
    expect(() => compile(patternElements('<50 digits>'), false, 50)).toThrow(
      PatternTooLargeError,
    );

    const exactWords = compile(patternElements('<2 words>'), false, 7);
    expect(exactWords.code.length).toBe(7);
    expect(() => compile(patternElements('<2 words>'), false, 6)).toThrow(
      PatternTooLargeError,
    );
  });

  test('repeated empty literals complete immediately', () => {
    for (const source of ['<1000000 "">', '<1000000 (1000000 "")>']) {
      const start = performance.now();
      const program = compile(patternElements(source), false, 50);
      expect(program.code.length).toBe(1);
      expect(performance.now() - start).toBeLessThan(1000);
    }
  });

  test('loadScript rejects a large nested literal at its opening angle bracket', () => {
    const unit = compileSource('on go\n  return <1000 (1000 digits)>\nend go', {
      name: 'huge',
    }).unit!;
    const start = performance.now();
    let caught: unknown;
    try {
      loadScript(unit, { patternSize: 50 });
    } catch (error) {
      caught = error;
    }
    expect(performance.now() - start).toBeLessThan(1000);
    expect(caught).toBeInstanceOf(UnitLoadError);
    const err = caught as UnitLoadError;
    expect(err.code).toBe('pattern too large');
    expect(err.line).toBe(2);
    expect(err.col).toBe(10);
  });

  test('loadScript accepts exact boundary and rejects +1', () => {
    const okUnit = compileSource('on go\n  return <49 digits>\nend go', {
      name: 'ok',
    }).unit!;
    expect(loadScript(okUnit, { patternSize: 50 })).toBeDefined();

    const overUnit = compileSource('on go\n  return <50 digits>\nend go', {
      name: 'over',
    }).unit!;
    expect(() => loadScript(overUnit, { patternSize: 50 })).toThrow(
      'pattern too large',
    );
  });

  test('runtime spliced pattern exceeding patternSize faults without exhausting memory', () => {
    const unit = compileSource(
      [
        'script variable unit = <49 digits>',
        'on exact',
        '  return <${unit}>',
        'end exact',
        'on over',
        '  return <"x", ${unit}>',
        'end over',
        'on huge',
        '  return <1000000 ${unit}>',
        'end huge',
      ].join('\n'),
      { name: 'splice' },
    ).unit!;
    const script = loadScript(unit, { patternSize: 50 });

    const exactOutcome = deliver(script, 'exact', []).finish();
    expect(exactOutcome.kind).toBe('completed');

    const overOutcome = deliver(script, 'over', []).finish();
    expect(overOutcome.kind).toBe('limit fault');
    if (overOutcome.kind === 'limit fault') {
      expect(overOutcome.limit).toBe('patternSize');
    }

    const start = performance.now();
    const hugeOutcome = deliver(script, 'huge', []).finish();
    expect(performance.now() - start).toBeLessThan(1000);
    expect(hugeOutcome.kind).toBe('limit fault');
    if (hugeOutcome.kind === 'limit fault') {
      expect(hugeOutcome.limit).toBe('patternSize');
    }
  });
});
