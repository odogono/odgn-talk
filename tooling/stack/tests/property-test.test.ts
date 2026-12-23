import { expect, test } from 'bun:test';
import { bool, dec, list, map, text, type Value } from '@northtalk/ts';
import {
  Draws,
  failureOf,
  MAX_ATTEMPTS,
  MAX_CHOICES,
  runTrials,
  type TrialOutcome,
} from '../src/property-test';

const generator = (name: string, fields: Record<string, Value> = {}) =>
  map([['generator', text(name)], ...Object.entries(fields)]);
const whole = (least: string, most: string) =>
  generator('wholeNumbers', { least: dec(least), most: dec(most) });
const decimals = (least: string, most: string, places: string) =>
  generator('decimals', {
    least: dec(least),
    most: dec(most),
    places: dec(places),
  });
const listOf = (of: Value, least: number, most: number) =>
  generator('listOf', {
    of,
    least: dec(String(least)),
    most: dec(String(most)),
  });
const numbers = (value: Value) =>
  Array.from({ length: value.length }, (_, i) =>
    Number(value.index(i + 1).toString()),
  );

const options = { seed: '1', test: 'testIt', trials: 100 };
// A Property Test that fails, always in the same way, when `holds` is false.
const propertyTest =
  (of: Value, holds: (value: Value) => boolean) =>
  (draws: Draws): TrialOutcome =>
    holds(draws.draw(of)) ? { ok: true } : { ok: false, failure: 'same' };

test('every Generator stays within its bounds, and Trial 1 is the simplest', () => {
  const cases: [Value, string, (shown: string) => boolean][] = [
    [whole('1', '9'), '1', s => +s >= 1 && +s <= 9 && Number.isInteger(+s)],
    [whole('-9', '-2'), '-2', s => +s >= -9 && +s <= -2],
    [whole('-3', '4'), '0', s => +s >= -3 && +s <= 4],
    [decimals('0.25', '0.75', '2'), '0.3', s => +s >= 0.25 && +s <= 0.75],
    [decimals('-1.5', '1.5', '1'), '0', s => Math.abs(+s) <= 1.5],
    [generator('booleans'), 'false', s => s === 'true' || s === 'false'],
    [
      generator('oneOf', { values: list(text('a'), text('b')) }),
      '"a"',
      s => s === '"a"' || s === '"b"',
    ],
    [
      listOf(
        generator('mapOf', { fields: map([['n', whole('5', '6')]]) }),
        1,
        2,
      ),
      '[{n: 5}]',
      s => /^\[\{n: [56]\}(, \{n: [56]\})?\]$/u.test(s),
    ],
  ];
  for (const [of, simplest, within] of cases) {
    const seen = new Set<string>();
    for (let trial = 1; trial <= 200; trial++) {
      const shown = Draws.random('1', 'testIt', trial).draw(of).toString();
      expect(within(shown)).toBe(true);
      if (trial === 1) {
        expect(shown).toBe(simplest);
      }
      seen.add(shown);
    }
    expect(seen.size).toBeGreaterThan(1);
  }
});

// Several draws, since any one may be a bound.
const drawn = (seed: string, name: string, trial: number) => {
  const draws = Draws.random(seed, name, trial);
  return Array.from({ length: 8 }, () =>
    draws.draw(whole('0', '1000000000')).toString(),
  ).join();
};

test('the seed, the test and the Trial fix what is drawn', () => {
  expect(drawn('1', 'testA', 2)).toBe(drawn('1', 'testA', 2));
  expect(
    new Set([
      drawn('1', 'testA', 2),
      drawn('2', 'testA', 2),
      drawn('1', 'testB', 2),
      drawn('1', 'testA', 3),
    ]).size,
  ).toBe(4);
});

test('a malformed Generator is refused, even inside an empty list', () => {
  const bad: Value[] = [
    dec('1'),
    generator('nope'),
    whole('9', '1'),
    whole('0.5', '1'),
    whole('-9007199254740991', '9007199254740991'),
    decimals('0', '0.001', '2'),
    decimals('0', '1', '16'),
    generator('oneOf', { values: list() }),
    generator('mapOf', { fields: map([]) }),
    generator('mapOf', { fields: map([['a', bool(true)]]) }),
    listOf(whole('0', '1'), -1, 1),
    listOf(whole('9', '1'), 0, 3),
  ];
  for (const of of bad) {
    const draws = Draws.random('1', 'testIt', 1);
    let code = '';
    try {
      draws.draw(of);
    } catch (error) {
      code = (error as { code: string }).code;
    }
    expect(code).toBe('invalid generator');
    expect(draws.used).toBe(true);
    expect(draws.mistake).toBe('invalid generator');
  }
});

const draw = (of: Value) => () => Draws.near([]).draw(of);

test('bounds past what a number holds exactly say so', () => {
  expect(draw(decimals('0', '100', '15'))).toThrow(
    'decimals needs smaller bounds or fewer decimal places',
  );
  expect(draw(whole('0', '9007199254740992'))).toThrow(
    'wholeNumbers needs smaller bounds',
  );
  expect(draw(decimals('0', '0.001', '2'))).toThrow(
    'decimals needs bounds with at most 2 decimal places',
  );
  expect(draw(decimals('0', '9', '15'))().toString()).toBe('0');
});

test('a mistake is not reduced, even when the test caught it', async () => {
  const result = await runTrials(draws => {
    const n = Number(draws.draw(whole('1', '1000')).toString());
    if (n > 5) {
      try {
        draws.draw(whole('9', '1'));
      } catch {
        // Caught, as a Script may.
      }
    }
    return draws.mistake ? { ok: false, failure: 'same' } : { ok: true };
  }, options);
  expect(result.draws.mistake).toBe('invalid generator');
  expect(result.attempts).toBe(0);
});

test('a Trial that makes too many choices is refused', () => {
  const draws = Draws.near([MAX_CHOICES]);
  expect(() => draws.draw(listOf(whole('0', '1'), 0, MAX_CHOICES))).toThrow(
    `at most ${MAX_CHOICES} choices`,
  );
  expect(draws.mistake).toBe('draws too much');
});

test('a test that draws nothing runs once', async () => {
  let runs = 0;
  const result = await runTrials(() => {
    runs++;
    return { ok: true };
  }, options);
  expect(runs).toBe(1);
  expect(result.draws.used).toBe(false);
});

test('reduction finds the least number and the shortest list', async () => {
  const number = await runTrials(
    propertyTest(whole('0', '1000000'), v => Number(v.toString()) < 4321),
    options,
  );
  expect(number.draws.values.join()).toBe('4321');

  const negative = await runTrials(
    propertyTest(whole('-1000', '10'), v => Number(v.toString()) > -77),
    options,
  );
  expect(negative.draws.values.join()).toBe('-77');

  // Only one item matters, wherever it is.
  const item = await runTrials(
    propertyTest(listOf(whole('0', '99'), 0, 30), v =>
      numbers(v).every(n => n < 50),
    ),
    options,
  );
  expect(item.draws.values.join()).toBe('[50]');

  // Two equal items have to change together.
  const equal = await runTrials(
    propertyTest(listOf(whole('0', '20'), 0, 30), v => {
      const large = numbers(v).filter(n => n > 4);
      return new Set(large).size === large.length;
    }),
    options,
  );
  expect(equal.draws.values.join()).toBe('[5, 5]');
});

test('reduction follows a draw that depends on an earlier one', async () => {
  const result = await runTrials(draws => {
    const most = draws.draw(whole('1', '100')).toString();
    const value = draws.draw(whole('0', most)).toString();
    return Number(value) < 7 ? { ok: true } : { ok: false, failure: 'same' };
  }, options);
  expect(result.draws.values.join()).toBe('7,7');
});

test('reduction keeps only the original failure', async () => {
  const result = await runTrials(
    (draws): TrialOutcome => {
      const n = Number(draws.draw(whole('0', '1000')).toString());
      // Smaller inputs fail in another way, or in one that has no identity.
      return n >= 300
        ? { ok: false, failure: 'original' }
        : n >= 100
          ? { ok: false, failure: 'another' }
          : n >= 50
            ? { ok: false }
            : { ok: true };
    },
    { ...options, seed: '3' },
  );
  expect(result.outcome.failure).toBe('original');
  expect(result.draws.values.join()).toBe('300');
});

test('a failure with no identity is not reduced', async () => {
  const result = await runTrials(
    draws => ({ ok: Number(draws.draw(whole('0', '1000')).toString()) < 5 }),
    options,
  );
  expect(result).toMatchObject({ attempts: 0, exhausted: false });
  expect(failureOf('bad', undefined)).toBeUndefined();
});

test('reduction stops at its budget with the simplest failure so far', async () => {
  let runs = 0;
  const result = await runTrials(draws => {
    runs++;
    // 40 items have to stay large, each found by its own binary search.
    const items = numbers(draws.draw(listOf(whole('0', '1000000'), 60, 60)));
    return items.filter(n => n >= 1000).length < 40
      ? { ok: true }
      : { ok: false, failure: 'same' };
  }, options);
  expect(result.exhausted).toBe(true);
  expect(result.attempts).toBe(MAX_ATTEMPTS);
  expect(runs).toBe(result.trial + MAX_ATTEMPTS);
  expect(result.outcome.failure).toBe('same');
});

test('a replay makes exactly the choices given, or does not fit', async () => {
  const of = listOf(whole('0', '99'), 0, 5);
  const failed = await runTrials(
    propertyTest(of, v => numbers(v).every(n => n < 50)),
    options,
  );
  const again = Draws.replay(failed.draws.choices);
  expect(again.draw(of).toString()).toBe('[50]');
  expect(again.fits).toBe(true);

  const long = Draws.replay([...failed.draws.choices, 0]);
  long.draw(of);
  expect(long.fits).toBe(false);
  for (const choices of [[1], [6], [1, 100]]) {
    const draws = Draws.replay(choices);
    expect(() => draws.draw(of)).toThrow();
    expect(draws.fits).toBe(false);
  }
});
