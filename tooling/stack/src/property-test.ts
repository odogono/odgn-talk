// Property Tests (ADR 0215): Generators, the Trials that draw from them, and
// the search for a Reduced Input. A runner supplies one Trial at a time, so
// this knows nothing of Groups or mocks. Tooling, so not normative.
import { bool, dec, list, map, ScriptError, type Value } from '@northtalk/ts';

/**
 * The Test Library functions that build Generators, for a runner whose
 * Harness has `draw` to add to `TEST_LIBRARY`. They only write the data down:
 * `draw` checks it.
 */
export const GENERATOR_LIBRARY = `function wholeNumbers least, most
  return {generator: "wholeNumbers", least: least, most: most}
end wholeNumbers

function decimals least, most, places
  return {generator: "decimals", least: least, most: most, places: places}
end decimals

function booleans
  return {generator: "booleans"}
end booleans

function oneOf values
  return {generator: "oneOf", values: values}
end oneOf

function listOf generator, least, most
  return {generator: "listOf", of: generator, least: least, most: most}
end listOf

function mapOf fields
  return {generator: "mapOf", fields: fields}
end mapOf
`;

export const DEFAULT_SEED = '1';
export const DEFAULT_TRIALS = 100;
export const MAX_TRIALS = 10_000;
/** The most choices one Trial may make, so a replay command stays usable. */
export const MAX_CHOICES = 10_000;
/** The most Trials spent looking for one failure's Reduced Input. */
export const MAX_ATTEMPTS = 500;

type GeneratorName =
  'booleans' | 'decimals' | 'listOf' | 'mapOf' | 'oneOf' | 'wholeNumbers';

/** Error Codes `draw` raises for a mistake in the test itself. */
export type DrawMistake = 'draws too much' | 'invalid generator';

/**
 * Picks a whole number from 0 to `most`, 0 giving the simplest value.
 * `bounds` are the choices that give a Generator's bounds. Undefined if a
 * replayed choice has no meaning here.
 */
type Choose = (
  most: number,
  bounds: readonly number[],
  position: number,
) => number | undefined;

/** A drawn list: where its length was chosen, and where each item starts. */
type DrawnList = { at: number; ends: number; items: number[] };

/** One Trial's draws: the choices made and the values they gave. */
export class Draws {
  readonly choices: number[] = [];
  readonly values: Value[] = [];
  /** Every list drawn, for removing items. */
  readonly lists: DrawnList[] = [];
  /**
   * A mistake `draw` raised. It fails the Trial even if the test caught the
   * Error, and is never reduced.
   */
  mistake: DrawMistake | undefined;
  /** `draw` was called, even if the Generator was invalid. */
  used = false;
  private misfit = false;

  private constructor(
    private readonly choose: Choose,
    private readonly replayed?: readonly number[],
  ) {}

  /** Random choices for one Trial. Trial 1 makes the simplest of everything. */
  static random(seed: string, test: string, trial: number): Draws {
    if (trial === 1) {
      return Draws.near([]);
    }
    const random = randomFrom(`${seed}\u0000${test}\u0000${trial}`);
    return new Draws((most, bounds) =>
      random() < 0.25
        ? bounds[Math.floor(random() * bounds.length)]!
        : Math.floor(random() * (most + 1)),
    );
  }

  /** Exactly these choices; `fits` tells whether the test could make them. */
  static replay(choices: readonly number[]): Draws {
    return new Draws((most, _bounds, position) => {
      const choice = choices[position];
      return choice === undefined || choice > most ? undefined : choice;
    }, choices);
  }

  /** As near these choices as the Generators allow, then the simplest. */
  static near(choices: readonly number[]): Draws {
    return new Draws((most, _bounds, position) =>
      Math.min(choices[position] ?? 0, most),
    );
  }

  /** False if a replay's choices weren't exactly those the test asked for. */
  get fits(): boolean {
    return (
      !this.misfit &&
      (!this.replayed || this.replayed.length === this.choices.length)
    );
  }

  /** The value a Generator gives. Raises a Script error for a bad one. */
  draw(generator: Value): Value {
    this.used = true;
    try {
      check(generator);
    } catch (error) {
      this.mistake = 'invalid generator';
      throw error;
    }
    const value = this.value(generator);
    this.values.push(value);
    return value;
  }

  private choice(most: number, bounds: readonly number[] = [0, most]): number {
    if (this.choices.length >= MAX_CHOICES) {
      this.mistake = 'draws too much';
      throw new ScriptError(
        'draws too much',
        `A Trial may make at most ${MAX_CHOICES} choices`,
        map([]),
      );
    }
    const choice = this.choose(most, bounds, this.choices.length);
    if (choice === undefined) {
      this.misfit = true;
      throw new ScriptError(
        'replay does not fit',
        "The replayed choices don't fit this Generator",
        map([]),
      );
    }
    this.choices.push(choice);
    return choice;
  }

  private value(generator: Value): Value {
    switch (generator.get('generator').asText() as GeneratorName) {
      case 'wholeNumbers': {
        const { least, most } = boundsOf(generator);
        return dec(String(this.whole(least, most)));
      }
      case 'decimals':
        return this.decimal(generator);
      case 'booleans':
        return bool(this.choice(1) === 1);
      case 'oneOf': {
        const values = generator.get('values');
        return values.index(this.choice(values.length - 1) + 1);
      }
      case 'listOf': {
        const { least, most } = boundsOf(generator);
        const drawn: DrawnList = {
          at: this.choices.length,
          ends: 0,
          items: [],
        };
        const length = least + this.choice(most - least);
        const items: Value[] = [];
        for (let i = 0; i < length; i++) {
          drawn.items.push(this.choices.length);
          items.push(this.value(generator.get('of')));
        }
        drawn.ends = this.choices.length;
        this.lists.push(drawn);
        return list(...items);
      }
      case 'mapOf':
        return map(
          generator
            .get('fields')
            .entries()
            .map(([key, field]) => [key, this.value(field)]),
        );
    }
  }

  // The simplest is the number nearest 0. A range with 0 inside it chooses a
  // sign first, so that a smaller choice is always nearer 0.
  private whole(least: number, most: number): number {
    if (least < 0 && most > 0) {
      return this.choice(1) === 0 ? this.choice(most) : -this.choice(-least);
    }
    const span = this.choice(most - least);
    return least >= 0 ? least + span : most - span;
  }

  // Chooses how many decimal places to use and then a number with that many,
  // so 3 is simpler than 2.99.
  private decimal(generator: Value): Value {
    const { least, most, places } = decimalsOf(generator);
    // The places, fewest first, at which some number is within the bounds.
    const usable: { least: number; most: number; places: number }[] = [];
    for (let p = 0; p <= places; p++) {
      const step = 10 ** (places - p);
      const low = Math.ceil(least / step);
      const high = Math.floor(most / step);
      if (low <= high) {
        usable.push({ least: low, most: high, places: p });
      }
    }
    const at = usable[this.choice(usable.length - 1)]!;
    return dec(unscaled(this.whole(at.least, at.most), at.places));
  }
}

const invalid = (message: string): never => {
  throw new ScriptError('invalid generator', message, map([]));
};

// Checks a whole Generator before anything is drawn from it, so a mistake
// inside a list shows up even when the list is empty.
const check = (generator: Value): void => {
  const name =
    generator.kind === 'map' ? generator.get('generator').asText() : undefined;
  switch (name) {
    case 'wholeNumbers':
      boundsOf(generator);
      return;
    case 'decimals':
      decimalsOf(generator);
      return;
    case 'booleans':
      return;
    case 'oneOf': {
      const values = generator.get('values');
      if (values.kind !== 'list' || !values.length) {
        invalid('oneOf needs a list of at least one value');
      }
      return;
    }
    case 'listOf':
      if (boundsOf(generator).least < 0) {
        invalid('listOf needs lengths of 0 or more');
      }
      check(generator.get('of'));
      return;
    case 'mapOf': {
      const fields = generator.get('fields');
      if (fields.kind !== 'map' || !fields.mapSize) {
        invalid('mapOf needs a map of at least one Generator');
      }
      fields.entries().forEach(([, field]) => check(field));
      return;
    }
    default:
      invalid(`${generator.toString()} is not a Generator`);
  }
};

const boundsOf = (generator: Value): { least: number; most: number } =>
  scaledBounds(
    generator,
    0,
    `${generator.get('generator').asText()!} needs whole numbers for its bounds`,
  );

const decimalsOf = (
  generator: Value,
): { least: number; most: number; places: number } => {
  const places = scaled(generator.get('places'), 0);
  if (places === undefined || places < 0 || places > 15) {
    return invalid('decimals needs 0 to 15 decimal places');
  }
  return {
    ...scaledBounds(
      generator,
      places,
      `decimals needs bounds with at most ${places} decimal places`,
    ),
    places,
  };
};

// A Generator's bounds as counts of steps of `places` decimal places.
const scaledBounds = (generator: Value, places: number, inexact: string) => {
  const name = generator.get('generator').asText()!;
  const least = scaled(generator.get('least'), places);
  const most = scaled(generator.get('most'), places);
  if (least === undefined || most === undefined) {
    return invalid(inexact);
  }
  if (![least, most, most - least].every(Number.isSafeInteger)) {
    return invalid(
      `${name} needs smaller bounds${places ? ' or fewer decimal places' : ''}`,
    );
  }
  if (least > most) {
    return invalid(`${name} needs its least bound first`);
  }
  return { least, most };
};

// A number as a count of steps of `places` decimal places, or undefined if it
// isn't a whole count. One past 2^53 - 1 is inexact, so callers check.
const scaled = (value: Value, places: number): number | undefined => {
  const parts = /^(-?)(\d+)(?:\.(\d+))?$/u.exec(
    value.asDecimal()?.toString() ?? '',
  );
  const fraction = parts?.[3]?.replace(/0+$/u, '') ?? '';
  if (!parts || fraction.length > places) {
    return undefined;
  }
  const count = Number(`${parts[2]}${fraction.padEnd(places, '0')}`);
  return parts[1] && count ? -count : count;
};

const unscaled = (count: number, places: number): string => {
  const digits = String(Math.abs(count)).padStart(places + 1, '0');
  const whole = digits.slice(0, digits.length - places);
  return `${count < 0 ? '-' : ''}${whole}${
    places ? `.${digits.slice(-places)}` : ''
  }`;
};

// A generator of numbers from 0 up to 1, fixed by its seed text: sfc32,
// started from four FNV-1a hashes. It gives the same draws on every runtime.
const randomFrom = (seed: string): (() => number) => {
  let [a, b, c, d] = [0, 1, 2, 3].map(salt => {
    let hash = 0x81_1c_9d_c5 ^ salt;
    for (const byte of new TextEncoder().encode(seed)) {
      hash = Math.imul(hash ^ byte, 0x01_00_01_93);
    }
    return hash >>> 0;
  }) as [number, number, number, number];
  const next = () => {
    const sum = (a + b + d) | 0;
    d = (d + 1) | 0;
    a = b ^ (b >>> 9);
    b = (c + (c << 3)) | 0;
    c = ((c << 21) | (c >>> 11)) + sum;
    return sum >>> 0;
  };
  for (let i = 0; i < 12; i++) {
    next();
  }
  // 53 bits, as many as a number holds exactly.
  return () => ((next() >>> 5) * 2 ** 26 + (next() >>> 6)) / 2 ** 53;
};

/** What a runner says of one Trial. */
export type TrialOutcome = {
  /**
   * The first problem's identity, its Error Code and the position the Core
   * reported. Absent if the Trial passed or its failure can't be reduced.
   */
  failure?: string;
  ok: boolean;
};

/** An Error's identity, or undefined if the Core gave it no position. */
export const failureOf = (
  code: string,
  at: { col: number; line: number; unit: string } | undefined,
): string | undefined => at && JSON.stringify([code, at.unit, at.line, at.col]);

export type PropertyResult<T> = {
  /** Trials spent on reduction. */
  attempts: number;
  draws: Draws;
  /** Reduction ran out of attempts. */
  exhausted: boolean;
  outcome: T;
  /** The Trial that failed, or the last one. */
  trial: number;
};

type RunTrial<T> = (draws: Draws) => Promise<T> | T;

/**
 * Runs a test once, and then, if it drew anything, until a Trial fails or
 * `trials` have passed. A failure is reduced.
 */
export const runTrials = async <T extends TrialOutcome>(
  run: RunTrial<T>,
  options: { seed: string; test: string; trials: number },
): Promise<PropertyResult<T>> => {
  for (let trial = 1; ; trial++) {
    const draws = Draws.random(options.seed, options.test, trial);
    const outcome = await run(draws);
    if (!outcome.ok) {
      return { ...(await reduce(run, draws, outcome)), trial };
    }
    if (!draws.used || trial >= options.trials) {
      return { attempts: 0, draws, exhausted: false, outcome, trial };
    }
  }
};

// Fewer choices are simpler, and then smaller ones, the earliest first.
const simpler = (a: readonly number[], b: readonly number[]): boolean => {
  if (a.length !== b.length) {
    return a.length < b.length;
  }
  const differs = a.findIndex((choice, i) => choice !== b[i]);
  return differs >= 0 && a[differs]! < b[differs]!;
};

// Simplifies a failing Trial's choices until nothing simpler that is tried
// gives the same failure.
const reduce = async <T extends TrialOutcome>(
  run: RunTrial<T>,
  first: Draws,
  outcome: T,
): Promise<Omit<PropertyResult<T>, 'trial'>> => {
  let best = { draws: first, outcome };
  let attempts = 0;
  let exhausted = false;
  const tried = new Set([first.choices.join('.')]);
  // Keeps a candidate if it is simpler and fails in the same way.
  const attempt = async (choices: readonly number[]): Promise<boolean> => {
    const key = choices.join('.');
    if (exhausted || tried.has(key)) {
      return false;
    }
    if (attempts >= MAX_ATTEMPTS) {
      exhausted = true;
      return false;
    }
    tried.add(key);
    attempts++;
    const draws = Draws.near(choices);
    const result = await run(draws);
    tried.add(draws.choices.join('.'));
    if (
      result.failure !== outcome.failure ||
      draws.mistake ||
      !simpler(draws.choices, best.draws.choices)
    ) {
      return false;
    }
    best = { draws, outcome: result };
    return true;
  };

  // Removes runs of items from a list, the longest first.
  const shorten = async (index: number): Promise<void> => {
    let width = best.draws.lists[index]?.items.length ?? 0;
    while (width >= 1 && !exhausted) {
      let removed = false;
      for (let from = 0; ;) {
        const drawn = best.draws.lists[index];
        const { choices } = best.draws;
        if (
          !drawn ||
          from + width > drawn.items.length ||
          choices[drawn.at]! < width
        ) {
          break;
        }
        const start = drawn.items[from]!;
        const end = drawn.items[from + width] ?? drawn.ends;
        const candidate = [...choices.slice(0, start), ...choices.slice(end)];
        candidate[drawn.at]! -= width;
        if (await attempt(candidate)) {
          removed = true;
        } else {
          from++;
        }
      }
      if (!removed || width > 1) {
        width = Math.floor(width / 2);
      }
    }
  };

  // Lowers choices that share a value together, to 0 if that still fails and
  // otherwise to the least that a binary search finds.
  const lower = async (at: readonly number[]): Promise<void> => {
    const to = (value: number) => {
      const candidate = [...best.draws.choices];
      for (const i of at) {
        candidate[i] = value;
      }
      return attempt(candidate);
    };
    let high = best.draws.choices[at[0]!] ?? 0;
    if (!high || (await to(0))) {
      return;
    }
    let low = 0;
    while (high - low > 1 && !exhausted) {
      const middle = low + Math.floor((high - low) / 2);
      if (await to(middle)) {
        high = middle;
      } else {
        low = middle;
      }
    }
  };

  let before: Draws | undefined;
  while (outcome.failure && !first.mistake && before !== best.draws) {
    before = best.draws;
    // Outer lists are recorded after the lists inside them.
    for (let i = best.draws.lists.length - 1; i >= 0; i--) {
      await shorten(i);
    }
    for (let i = 0; i < best.draws.choices.length; i++) {
      await lower([i]);
    }
    // Equal values may have to change together, as in a test of duplicates.
    for (const value of new Set(best.draws.choices)) {
      const equal = best.draws.choices.flatMap((c, i) =>
        c === value ? [i] : [],
      );
      if (value && equal.length > 1) {
        await lower(equal);
      }
    }
    if (exhausted) {
      break;
    }
  }
  return { ...best, attempts, exhausted };
};
