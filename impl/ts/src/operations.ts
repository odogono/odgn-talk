// The value operations the Abstract Machine's instructions perform, as
// chapters 3 and 4 define them. Each raises catalogue errors as a `ScriptError`, and
// reports what its Cost Model rate measures, such as `scanned` and `steps`.
import {
  add,
  compareDec,
  decOf,
  div,
  divide,
  formatDec,
  integerOf,
  isInteger,
  mod,
  multiply,
  negate,
  powerInteger,
  subtract,
  withinLimits,
  ArithmeticError,
  type Dec,
} from './decimal';
import { functionHead } from './code-unit';
import {
  decodeShapeCached,
  diagnosticRecord,
  shapeDiagnostics,
} from './capabilities';
import {
  cacheListExtension,
  cacheListEdit,
  cacheMapWrite,
  itemsOf,
} from './costs';
import { BINARY32, BINARY64, readFloat, writeFloat } from './floats';
import {
  acos,
  asin,
  atan,
  atan2,
  cos,
  degrees,
  exp,
  ln,
  log10,
  power,
  radians,
  sin,
  sqrt,
  tan,
} from './math';
import {
  addMonths,
  checkInstant,
  civilDays,
  civilUs,
  civilOfDays,
  civilOfUs,
  dayOfYear,
  DateRangeError,
  isoWeek,
  US_PER_DAY,
  US_PER_SECOND,
  parseCivil,
  parseInstantText,
  weekday,
} from './dates';
import {
  compile,
  literalProgram,
  matchSearch,
  patternData,
  runProgram,
  type Found,
  type PatternData,
  type Program,
  type RunKind,
} from './patterns';
import { characters } from './text';
import {
  isWhiteSpace,
  lower,
  normalizeNFC,
  simpleFold,
  upper,
} from './unicode';
import {
  bool,
  bytesOf,
  civilOf,
  compareBytes,
  concatText,
  instantOf,
  dec,
  extendList,
  list,
  listValues,
  listWithItem,
  map,
  nothing,
  num,
  patternValue,
  quantity,
  quantityOf,
  range,
  sliceText,
  text,
  textStorage,
  trimWhiteSpace,
  Value,
  type QuantityRef,
  canonicalNumber,
  decimalParts,
  mapWithEntry,
  smallCoefficient,
  smallDecimalNumber,
  smallExponent,
  smallInteger,
  parsePathText,
  path as pathFrom,
  pathOf,
  POSITION_LIMIT,
} from './values';
import {
  combine,
  fromBase,
  musicalKind,
  ownUnit,
  parseUnit,
  powerOf,
  sameDimension,
  toBase,
  UnitError,
  unitText,
  type UnitSpec,
} from './units';
import type { PatternElement } from './view';

/** A catalogue error an operation raises, before the machine adds `message` and `at`. */
export class ScriptError extends Error {
  constructor(
    readonly code: string,
    readonly fields: readonly (readonly [string, Value])[] = [],
    /** Raised after, or instead of, the instruction's charge. */
    readonly uncharged = false,
  ) {
    super(code);
    this.name = 'ScriptError';
  }
}
/** Behaviour this Core doesn't implement yet; never a Script error. */
export class NotImplementedError extends Error {
  override name = 'NotImplementedError';
}

export const kindName = (v: Value): string => v.kind;
export const wrongKind = (expected: string, v: Value) =>
  new ScriptError('wrong kind', [
    ['expected', text(expected)],
    ['got', text(kindName(v))],
    ['value', v],
  ]);
export const outOfRange = (field: string, value: Value) =>
  new ScriptError('out of range', [
    ['field', text(field)],
    ['value', value],
  ]);
const outOfDomain = (fn: string, value: Value) =>
  new ScriptError('out of domain', [
    ['function', text(fn)],
    ['value', value],
  ]);

const decOfValue = (v: Value): Dec => decimalParts(v.asDecimal()!);

/**
 * `random(n)`'s bound: a whole number 1 to 2^32, or `wrong kind` or
 * `out of domain` (chapter 7, Random numbers).
 */
export const randomBound = (v: Value): bigint => {
  if (v.kind !== 'number') {
    throw wrongKind('number', v);
  }
  const d = decOfValue(v);
  const n = isInteger(d) ? integerOf(d) : 0n;
  if (n < 1n || n > 1n << 32n) {
    throw outOfDomain('random', v);
  }
  return n;
};

/**
 * `offerAvailable(textName, arity = nothing)`'s optional arity: Nothing or a
 * non-negative whole number, else `wrong kind` or `out of domain` (ADR 0195).
 */
export const offerArity = (v: Value | undefined): bigint | null => {
  if (v === undefined || v.kind === 'nothing') {
    return null;
  }
  if (v.kind !== 'number') {
    throw wrongKind('number', v);
  }
  const d = decOfValue(v);
  if (!isInteger(d)) {
    throw outOfDomain('offerAvailable', v);
  }
  const n = integerOf(d);
  if (n < 0n) {
    throw outOfDomain('offerAvailable', v);
  }
  return n;
};
// Arithmetic results already fit the limits, so they skip `dec`'s re-parse.
export const numberValue = (d: Dec): Value =>
  withinLimits(d) ? canonicalNumber(d) : dec(formatDec(d));
export const integerValue = (n: bigint): Value => numberValue(decOf(n));
const textOf = (v: Value) => v.asText()!;
const utf8 = new TextEncoder();
// Strict UTF-8 (no surrogates, overlongs or truncation), keeping a BOM.
const strictUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
/** Bytes' strict UTF-8 decoding, or undefined; `text` then normalises it. */
export const decodeUtf8 = (b: Uint8Array): string | undefined => {
  try {
    return strictUtf8.decode(b);
  } catch {
    return undefined;
  }
};
const bytesOperand = (v: Value): Uint8Array => {
  const b = v.bytesView();
  if (!b) {
    throw wrongKind('bytes', v);
  }
  return b;
};
/** A value that must be one byte: an integer from 0 to 255. */
export const byteOf = (v: Value, field: string): number => {
  if (v.kind !== 'number') {
    throw wrongKind('number', v);
  }
  const d = decOfValue(v);
  if (!isInteger(d)) {
    throw wrongKind('integer', v);
  }
  const n = integerOf(d);
  if (n < 0n || n > 255n) {
    throw outOfRange(field, v);
  }
  return Number(n);
};

/** A value's text form (chapter 3): text is itself, and the rest their display form. */
export const textForm = (v: Value): string =>
  v.kind === 'text' ? textOf(v) : v.toString();

// ---------------------------------------------------------------------------
// Equality and ordering
// ---------------------------------------------------------------------------

const SCAN_CAP = Number.MAX_SAFE_INTEGER;
const scanAdd = (a: number, b: number): number =>
  a >= SCAN_CAP - b ? SCAN_CAP : a + b;

/**
 * One comparison's shared work (#890). Equality walks each distinct pair
 * of nodes once, however many paths reach it, while `scanned` still
 * counts every logical pair examined, shared parts at each occurrence:
 * the Fuel charge is logical, the native work is not. A Comparer is
 * created per top-level comparison and shared by its parts, so ordering,
 * membership and min/max reuse what their equality tests prove.
 */
class Comparer {
  #proven = new Map<Value, Set<Value>>();
  #selfScans = new Map<Value, number>();

  constructor(readonly fold: boolean) {}

  /** Deep equality, comparing texts by simple case folding when folding. */
  equal(a: Value, b: Value): boolean {
    const pending: [Value, Value, boolean][] = [[a, b, false]];
    while (pending.length) {
      const [x, y, finish] = pending.pop()!;
      if (finish) {
        let set = this.#proven.get(x);
        if (!set) {
          set = new Set();
          this.#proven.set(x, set);
        }
        set.add(y);
        continue;
      }
      if (x === y || this.#proven.get(x)?.has(y)) {
        continue;
      }
      if (x.kind !== y.kind) {
        return false;
      }
      if (x.kind === 'text' && this.fold) {
        if (simpleFold(textOf(x)) !== simpleFold(textOf(y))) {
          return false;
        }
      } else if (x.kind === 'list') {
        if (x.length !== y.length) {
          return false;
        }
        pending.push([x, y, true]);
        for (let i = 1; i <= x.length; i++) {
          pending.push([x.index(i), y.index(i), false]);
        }
      } else if (x.kind === 'path') {
        // Segment by segment, so `ignoring case` folds keys (chapter 4).
        const p = x.pathSteps()!;
        const q = y.pathSteps()!;
        if (p.length !== q.length) {
          return false;
        }
        p.forEach((step, i) => pending.push([step, q[i]!, false]));
      } else if (x.kind === 'map') {
        const rhs = new Map(y.entries());
        if (x.mapSize !== rhs.size) {
          return false;
        }
        pending.push([x, y, true]);
        for (const [k, v] of x.entries()) {
          const other = rhs.get(k);
          if (!other) {
            return false;
          }
          pending.push([v, other, false]);
        }
      } else if (x.kind === 'range') {
        const p = x.asRange()!;
        const q = y.asRange()!;
        pending.push(
          [x, y, true],
          [p.from, q.from, false],
          [p.to, q.to, false],
        );
      } else if (x.kind === 'function') {
        const p = x.asFunction()!;
        const q = y.asFunction()!;
        if (
          p.home !== q.home ||
          p.identity !== q.identity ||
          p.captures.length !== q.captures.length
        ) {
          return false;
        }
        pending.push([x, y, true]);
        p.captures.forEach(([, v], i) =>
          pending.push([v, q.captures[i]![1], false]),
        );
      } else if (!x.equals(y)) {
        return false;
      }
    }
    return true;
  }

  /**
   * What comparing one value with itself scans: every logical pair in
   * it. An equal pair scans this much, from either side.
   */
  selfScan(v: Value): number {
    const cached = this.#selfScans.get(v);
    if (cached !== undefined) {
      return cached;
    }
    const pending: Value[] = [v];
    const order: Value[] = [];
    const seen = new Set<Value>();
    while (pending.length) {
      const next = pending.pop()!;
      if (this.#selfScans.has(next) || seen.has(next)) {
        continue;
      }
      seen.add(next);
      order.push(next);
      for (const child of scanChildren(next)) {
        if (!this.#selfScans.has(child) && !seen.has(child)) {
          pending.push(child);
        }
      }
    }
    for (let i = order.length - 1; i >= 0; i--) {
      const value = order[i]!;
      let total = 0;
      if (value.kind === 'text') {
        total = characters(foldText(textOf(value), this.fold)).length;
      } else if (value.kind === 'bytes') {
        total = value.bytesView()!.length;
      } else if (
        value.kind === 'list' ||
        value.kind === 'map' ||
        value.kind === 'path' ||
        value.kind === 'function'
      ) {
        for (const child of scanChildren(value)) {
          total = scanAdd(total, scanAdd(1, this.#selfScans.get(child)!));
        }
      } else if (value.kind === 'range') {
        for (const child of scanChildren(value)) {
          total = scanAdd(total, this.#selfScans.get(child)!);
        }
      }
      this.#selfScans.set(value, total);
    }
    return this.#selfScans.get(v)!;
  }

  /**
   * The logical pairs a comparison of `a` with `b` examines, through the
   * first that differs, at every depth (chapter 8, the `compare` rate).
   * Only the first differing path is descended; equal parts contribute
   * their self-scan, so shared parts count without being rewalked.
   */
  scanned(a: Value, b: Value): number {
    if (a.kind !== b.kind) {
      return 0;
    }
    if (a.kind === 'text') {
      const x = characters(foldText(textOf(a), this.fold));
      const y = characters(foldText(textOf(b), this.fold));
      let i = 0;
      while (i < x.length && i < y.length) {
        i++;
        if (x[i - 1] !== y[i - 1]) {
          break;
        }
      }
      return i;
    }
    if (a.kind === 'bytes') {
      const x = a.bytesView()!;
      const y = b.bytesView()!;
      let i = 0;
      while (i < x.length && i < y.length) {
        i++;
        if (x[i - 1] !== y[i - 1]) {
          break;
        }
      }
      return i;
    }
    if (a.kind === 'list' || a.kind === 'path') {
      const xs = a.pathSteps();
      const ys = b.pathSteps();
      const n = xs ? xs.length : a.length;
      const m = ys ? ys.length : b.length;
      let total = 0;
      for (let i = 1; i <= n && i <= m; i++) {
        const x = xs ? xs[i - 1]! : a.index(i);
        const y = ys ? ys[i - 1]! : b.index(i);
        total = scanAdd(total, 1);
        if (this.equal(x, y)) {
          total = scanAdd(total, this.selfScan(x));
        } else {
          return scanAdd(total, this.scanned(x, y));
        }
      }
      return total;
    }
    if (a.kind === 'map') {
      let total = 0;
      let examined = 0;
      for (const [k, v] of a.entries()) {
        if (examined >= b.mapSize) {
          break;
        }
        examined++;
        total = scanAdd(total, 1);
        if (!b.hasKey(k)) {
          break;
        }
        const other = b.get(k);
        if (this.equal(v, other)) {
          total = scanAdd(total, this.selfScan(v));
        } else {
          return scanAdd(total, this.scanned(v, other));
        }
      }
      return total;
    }
    if (a.kind === 'range') {
      const x = a.asRange()!;
      const y = b.asRange()!;
      if (!this.equal(x.from, y.from)) {
        return this.scanned(x.from, y.from);
      }
      const first = this.selfScan(x.from);
      return this.equal(x.to, y.to)
        ? scanAdd(first, this.selfScan(x.to))
        : scanAdd(first, this.scanned(x.to, y.to));
    }
    if (a.kind === 'function') {
      const x = a.asFunction()!;
      const y = b.asFunction()!;
      if (
        x.home !== y.home ||
        x.identity !== y.identity ||
        x.captures.length !== y.captures.length
      ) {
        return 0;
      }
      let total = 0;
      for (let i = 0; i < x.captures.length; i++) {
        const p = x.captures[i]![1];
        const q = y.captures[i]![1];
        total = scanAdd(total, 1);
        if (this.equal(p, q)) {
          total = scanAdd(total, this.selfScan(p));
        } else {
          return scanAdd(total, this.scanned(p, q));
        }
      }
      return total;
    }
    return 0;
  }
}

/** The values whose pairs a comparison of `v` with itself examines. */
const scanChildren = (v: Value): Value[] => {
  switch (v.kind) {
    case 'list':
      return Array.from({ length: v.length }, (_, i) => v.index(i + 1));
    case 'map':
      return v.entries().map(([, value]) => value);
    case 'range': {
      const { from, to } = v.asRange()!;
      return [from, to];
    }
    case 'path':
      return [...v.pathSteps()!];
    case 'function':
      return v.asFunction()!.captures.map(([, value]) => value);
  }
  return [];
};

/** Equality, with what the compare rate's `scanned` counts. */
export const equals = (
  a: Value,
  b: Value,
  fold: boolean,
): { equal: boolean; scanned: number } => {
  const comparer = new Comparer(fold);
  const equal = comparer.equal(a, b);
  return { equal, scanned: comparer.scanned(a, b) };
};

const foldText = (s: string, fold: boolean) => (fold ? simpleFold(s) : s);

const cantCompare = (a: Value, b: Value) =>
  new ScriptError("can't compare", [
    ['left', a],
    ['right', b],
  ]);

const codePoints = (s: string) => Array.from(s, ch => ch.codePointAt(0)!);

/** Chapter 3's ordering: -1, 0 or 1, or `can't compare`. */
export const order = (a: Value, b: Value, fold = false): -1 | 0 | 1 =>
  orderBy(new Comparer(fold), a, b);

const orderBy = (comparer: Comparer, a: Value, b: Value): -1 | 0 | 1 => {
  const fold = comparer.fold;
  if (a.kind !== b.kind) {
    throw cantCompare(a, b);
  }
  switch (a.kind) {
    case 'number':
      return compareDec(decOfValue(a), decOfValue(b));
    case 'quantity': {
      const x = a.asQuantityRef()!;
      const y = b.asQuantityRef()!;
      if (!sameDimension(x.unit, y.unit)) {
        throw cantCompare(a, b);
      }
      return compareDec(inBase(x), inBase(y));
    }
    case 'text': {
      const x = codePoints(foldText(textOf(a), fold));
      const y = codePoints(foldText(textOf(b), fold));
      for (let i = 0; i < Math.min(x.length, y.length); i++) {
        if (x[i] !== y[i]) {
          return x[i]! < y[i]! ? -1 : 1;
        }
      }
      return x.length === y.length ? 0 : x.length < y.length ? -1 : 1;
    }
    case 'bytes':
      return compareBytes(a.bytesView()!, b.bytesView()!);
    case 'instant': {
      const x = a.asInstant()!;
      const y = b.asInstant()!;
      return x === y ? 0 : x < y ? -1 : 1;
    }
    case 'civil date': {
      const x = a.civilRef()!;
      const y = b.civilRef()!;
      // A date-only value and a date-time aren't ordered against each other.
      if ((x.us === null) !== (y.us === null)) {
        throw cantCompare(a, b);
      }
      const p = civilUs(x);
      const q = civilUs(y);
      return p === q ? 0 : p < q ? -1 : 1;
    }
    case 'list': {
      for (let i = 1; i <= Math.min(a.length, b.length); i++) {
        if (!comparer.equal(a.index(i), b.index(i))) {
          return orderBy(comparer, a.index(i), b.index(i));
        }
      }
      return a.length === b.length ? 0 : a.length < b.length ? -1 : 1;
    }
  }
  throw cantCompare(a, b);
};

export const comparison = (
  op: string,
  a: Value,
  b: Value,
  fold: boolean,
  // Told the pairs scanned before an ordering can raise `can't compare`,
  // which the `compare` rate still charges.
  measured: (scanned: number) => void = () => {},
): { result: Value; scanned: number } => {
  if (op === 'equal' || op === 'not-equal') {
    const { equal, scanned } = equals(a, b, fold);
    return { result: bool(op === 'equal' ? equal : !equal), scanned };
  }
  const x = smallCoefficientOf(a);
  const y = smallCoefficientOf(b);
  let scanned = 0;
  let o: number;
  if (!Number.isNaN(x) && !Number.isNaN(y) && exponentOf(a) === exponentOf(b)) {
    o = x < y ? -1 : x > y ? 1 : 0;
  } else {
    const comparer = new Comparer(fold);
    scanned = comparer.scanned(a, b);
    measured(scanned);
    o = orderBy(comparer, a, b);
  }
  const result =
    op === 'less'
      ? o < 0
      : op === 'greater'
        ? o > 0
        : op === 'less-or-equal'
          ? o <= 0
          : o >= 0;
  return { result: bool(result), scanned };
};

const scanMember = (
  x: Value,
  count: number,
  at: (i: number) => Value,
  fold: boolean,
): { result: Value; scanned: number } => {
  const comparer = new Comparer(fold);
  let scanned = 0;
  for (let i = 0; i < count; i++) {
    const item = at(i);
    scanned = scanAdd(scanned, 1);
    if (comparer.equal(x, item)) {
      return {
        result: bool(true),
        scanned: scanAdd(scanned, comparer.selfScan(x)),
      };
    }
    scanned = scanAdd(scanned, comparer.scanned(x, item));
  }
  return { result: bool(false), scanned };
};

/** `x is in xs`: a list's equal element, a map's key, or a range's `a <= x and x <= b`. */
export const member = (
  x: Value,
  xs: Value,
  fold: boolean,
): { result: Value; scanned: number } => {
  if (xs.kind === 'list') {
    return scanMember(x, xs.length, i => xs.index(i + 1), fold);
  }
  if (xs.kind === 'map') {
    if (!fold) {
      return {
        result: bool(x.kind === 'text' && xs.hasKey(x.asText()!)),
        scanned: 1,
      };
    }
    const entries = xs.mapEntries();
    return scanMember(x, entries.length, i => text(entries[i]![0]), true);
  }
  if (xs.kind === 'range') {
    const { from, to } = xs.asRange()!;
    const comparer = new Comparer(fold);
    return {
      result: bool(
        orderBy(comparer, from, x) <= 0 && orderBy(comparer, x, to) <= 0,
      ),
      scanned: 2,
    };
  }
  throw wrongKind('list', xs);
};

// ---------------------------------------------------------------------------
// Arithmetic and building
// ---------------------------------------------------------------------------

const symbols: Record<string, string> = {
  add: '+',
  subtract: '-',
  multiply: '*',
  divide: '/',
  div: 'div',
  mod: 'mod',
  power: '^',
};
const numberOperand = (v: Value): Dec => {
  if (v.kind !== 'number') {
    throw wrongKind('number', v);
  }
  return decOfValue(v);
};

// ---------------------------------------------------------------------------
// Quantities (chapter 3, Quantity arithmetic)
// ---------------------------------------------------------------------------

const numberOf = (q: QuantityRef): Dec => decimalParts(q.number);
const inBase = (q: QuantityRef): Dec => toBase(numberOf(q), q.unit);
const noUnit: UnitSpec = ownUnit([]);
// A number takes part in `*` and `/` as a Quantity with no Unit.
const asQuantityRef = (v: Value): QuantityRef =>
  v.asQuantityRef() ?? { number: v.asDecimal()!, unit: noUnit };
/** A value in a Unit, or the plain number a Unit with no slots leaves. */
const inUnit = (d: Dec, unit: UnitSpec): Value =>
  unit.length ? quantityOf(numberValue(d).asDecimal()!, unit) : numberValue(d);
// The fields name the two Units' display forms; a plain number's Unit is `1`.
const incompatible = (left: UnitSpec, right: UnitSpec) =>
  new ScriptError('incompatible units', [
    ['left', text(unitText(left))],
    ['right', text(unitText(right))],
  ]);
const unitsOf = (op: () => UnitSpec, left: UnitSpec, right: UnitSpec) => {
  try {
    return op();
  } catch (error) {
    if (error instanceof UnitError) {
      throw incompatible(left, right);
    }
    throw error;
  }
};

const quantityArithmetic = (op: string, a: Value, b: Value): Value => {
  for (const v of [a, b]) {
    if (v.kind !== 'number' && v.kind !== 'quantity') {
      throw wrongKind('number', v);
    }
  }
  switch (op) {
    case 'add':
    case 'subtract': {
      if (a.kind !== b.kind) {
        throw wrongKind(a.kind, b);
      }
      const x = a.asQuantityRef()!;
      const y = b.asQuantityRef()!;
      if (!sameDimension(x.unit, y.unit)) {
        throw incompatible(x.unit, y.unit);
      }
      const sum = (op === 'add' ? add : subtract)(inBase(x), inBase(y));
      return inUnit(fromBase(sum, x.unit), x.unit);
    }
    case 'multiply':
    case 'divide': {
      const x = asQuantityRef(a);
      const y = asQuantityRef(b);
      const unit = unitsOf(() => combine(x.unit, y.unit, op), x.unit, y.unit);
      const value = (op === 'multiply' ? multiply : divide)(
        inBase(x),
        inBase(y),
      );
      return inUnit(fromBase(value, unit), unit);
    }
    case 'power': {
      // A Quantity is raised to a positive integer power, and is never one.
      if (b.kind === 'quantity') {
        throw wrongKind('number', b);
      }
      const n = decOfValue(b);
      if (!isInteger(n) || n.negative || n.coefficient === 0n) {
        throw wrongKind('integer', b);
      }
      const x = a.asQuantityRef()!;
      const unit = unitsOf(
        () => powerOf(x.unit, Number(integerOf(n))),
        x.unit,
        noUnit,
      );
      return inUnit(powerInteger(numberOf(x), integerOf(n)), unit);
    }
  }
  // `div` and `mod` take numbers only.
  throw wrongKind('number', a.kind === 'quantity' ? a : b);
};

// ---------------------------------------------------------------------------
// Dates (chapter 3, Date arithmetic)
// ---------------------------------------------------------------------------

const isDate = (v: Value) => v.kind === 'instant' || v.kind === 'civil date';
const SECONDS = parseUnit('s');
const DAYS = parseUnit('days');
const MONTHS = parseUnit('month');
/** A date past the range: `out of range`, with the year it would have been. */
const yearOutOfRange = (error: unknown) =>
  error instanceof DateRangeError
    ? outOfRange('year', integerValue(error.year))
    : error;
const inRangeDate = (make: () => Value): Value => {
  try {
    return make();
  } catch (error) {
    throw yearOutOfRange(error);
  }
};
// An exact duration in whole microseconds, rounded half-even.
const durationUs = (q: QuantityRef): bigint => {
  const base = inBase(q);
  const exponent = base.exponent + 6;
  let us = base.coefficient;
  if (exponent >= 0) {
    us *= 10n ** BigInt(exponent);
  } else if (exponent < -34) {
    us = 0n;
  } else {
    const divisor = 10n ** BigInt(-exponent);
    const whole = us / divisor;
    const twice = 2n * (us % divisor);
    us =
      whole +
      BigInt(twice > divisor || (twice === divisor && whole % 2n === 1n));
  }
  return base.negative ? -us : us;
};
/** `wait d`'s duration in microseconds; anything but an exact duration is `wrong kind`. */
export const waitUs = (v: Value): bigint => {
  const q = v.asQuantityRef();
  if (!q) {
    throw wrongKind('quantity', v);
  }
  // A Quantity of another Unit Kind, or a calendar duration, expects `s`.
  if (!sameDimension(q.unit, SECONDS)) {
    throw new ScriptError('wrong kind', [
      ['expected', text('s')],
      ['got', text(unitText(q.unit))],
      ['value', v],
    ]);
  }
  return durationUs(q);
};
/**
 * `wait q`'s count when `q` is in a Musical Unit (chapter 5, `wait` in
 * Musical Units): a whole number, 0 or more, or `out of domain`. Undefined
 * for any other value, which waits as an exact duration.
 */
export const musicalCount = (v: Value): bigint | undefined => {
  const q = v.asQuantityRef();
  if (!q || !musicalKind(q.unit)) {
    return undefined;
  }
  const n = numberOf(q);
  if (!isInteger(n) || (n.negative && n.coefficient !== 0n)) {
    throw outOfDomain('wait', v);
  }
  return integerOf(n);
};
// A difference in `s`, with no more decimal places than it needs, at most six.
const secondsOf = (us: bigint): Value => {
  let d: Dec = {
    negative: us < 0n,
    coefficient: us < 0n ? -us : us,
    exponent: -6,
  };
  while (d.exponent < 0 && d.coefficient % 10n === 0n) {
    d = { ...d, coefficient: d.coefficient / 10n, exponent: d.exponent + 1 };
  }
  return inUnit(
    { ...d, negative: d.negative && d.coefficient !== 0n },
    SECONDS,
  );
};

const dateArithmetic = (op: string, a: Value, b: Value): Value => {
  if (!isDate(a)) {
    // A number or a duration on the left of a date.
    throw wrongKind(
      a.kind === 'quantity' ? 'quantity' : 'number',
      a.kind === 'quantity' || a.kind === 'number' ? b : a,
    );
  }
  if (op !== 'add' && op !== 'subtract') {
    throw wrongKind('number', a);
  }
  const sign = op === 'add' ? 1n : -1n;
  const c = a.civilRef();
  if (isDate(b)) {
    const d = b.civilRef();
    if (
      op === 'add' ||
      a.kind !== b.kind ||
      (c && (c.us === null) !== (d!.us === null))
    ) {
      throw wrongKind(op === 'add' ? 'quantity' : a.kind, b);
    }
    if (!c) {
      return secondsOf(a.asInstant()! - b.asInstant()!);
    }
    return c.us === null
      ? inUnit(decOf(civilDays(c) - civilDays(d!)), DAYS)
      : secondsOf(civilUs(c) - civilUs(d!));
  }
  const q = b.asQuantityRef();
  if (!q) {
    throw wrongKind('quantity', b);
  }
  // The Unit the date needs, for `incompatible units`.
  const needs = c?.us === null ? DAYS : SECONDS;
  if (sameDimension(q.unit, MONTHS) && c) {
    const months = fromBase(inBase(q), MONTHS);
    if (!isInteger(months)) {
      throw incompatible(MONTHS, q.unit);
    }
    return inRangeDate(() => civilOf(addMonths(c, sign * integerOf(months))));
  }
  if (!sameDimension(q.unit, SECONDS)) {
    throw incompatible(needs, q.unit);
  }
  const us = sign * durationUs(q);
  if (!c) {
    return inRangeDate(() => instantOf(checkInstant(a.asInstant()! + us)));
  }
  if (c.us !== null) {
    return inRangeDate(() => civilOf(civilOfUs(civilUs(c) + us)));
  }
  if (us % US_PER_DAY !== 0n) {
    throw incompatible(DAYS, q.unit);
  }
  return inRangeDate(() =>
    civilOf(civilOfDays(civilDays(c) + us / US_PER_DAY, null)),
  );
};

const MIN_EXPONENT = -6176;
/**
 * Add, subtract or multiply two small Decimals: safe-integer coefficients x
 * and y with exponents ex and ey (see `smallCoefficient`). Undefined when
 * either isn't one, when adding or subtracting unequal exponents, or when the
 * result's coefficient isn't a safe integer or its exponent is out of range.
 * Such a result is exact and at the ideal exponent, so it equals the Decimal
 * path's.
 */
export const smallArithmetic = (
  op: string,
  x: number,
  ex: number,
  y: number,
  ey: number,
): Value | undefined => {
  let r: number;
  let e = ex;
  if (op === 'multiply') {
    r = x * y;
    e = ex + ey;
    if (e < MIN_EXPONENT) {
      return undefined;
    }
  } else if (op === 'divide') {
    return smallQuotient(x, ex, y, ey);
  } else if (ex !== ey) {
    return undefined;
  } else {
    r = op === 'add' ? x + y : op === 'subtract' ? x - y : Number.NaN;
  }
  return Number.isSafeInteger(r) ? smallDecimalNumber(r, e) : undefined;
};
// x×10^ex ÷ y×10^ey when it terminates within a safe-integer coefficient.
// The fewest digits after the ideal exponent (ex - ey) is the exact writing
// nearest it, which the Decimal path picks.
const smallQuotient = (
  x: number,
  ex: number,
  y: number,
  ey: number,
): Value | undefined => {
  if (y === 0 || Number.isNaN(x) || Number.isNaN(y)) {
    return undefined;
  }
  let n = x;
  let e = ex - ey;
  for (; e > 0; e--) {
    n *= 10;
  }
  while (Number.isSafeInteger(n) && e >= MIN_EXPONENT) {
    if (n % y === 0) {
      return smallDecimalNumber(n / y, e);
    }
    n *= 10;
    e--;
  }
  return undefined;
};
/** A number Value's small integer, or NaN. */
export const smallOf = (v: Value): number =>
  v.kind === 'number' ? smallInteger(v.asDecimal()!) : Number.NaN;
/** A number Value's small coefficient (see `smallCoefficient`), or NaN. */
export const smallCoefficientOf = (v: Value): number =>
  v.kind === 'number' ? smallCoefficient(v.asDecimal()!) : Number.NaN;
/** A number Value's exponent, or 0 for another kind. */
export const exponentOf = (v: Value): number =>
  v.kind === 'number' ? smallExponent(v.asDecimal()!) : 0;

export const arithmetic = (op: string, a: Value, b: Value): Value => {
  const small = smallArithmetic(
    op,
    smallCoefficientOf(a),
    exponentOf(a),
    smallCoefficientOf(b),
    exponentOf(b),
  );
  if (small) {
    return small;
  }
  if (isDate(a) || isDate(b)) {
    try {
      return dateArithmetic(op, a, b);
    } catch (error) {
      throw arithmeticRaise(error, symbols[op]!);
    }
  }
  if (a.kind === 'quantity' || b.kind === 'quantity') {
    try {
      return quantityArithmetic(op, a, b);
    } catch (error) {
      throw arithmeticRaise(error, symbols[op]!);
    }
  }
  const x = numberOperand(a);
  const y = numberOperand(b);
  try {
    switch (op) {
      case 'add':
        return numberValue(add(x, y));
      case 'subtract':
        return numberValue(subtract(x, y));
      case 'multiply':
        return numberValue(multiply(x, y));
      case 'divide':
        return numberValue(divide(x, y));
      case 'div':
        return numberValue(div(x, y));
      case 'mod':
        return numberValue(mod(x, y));
      case 'power':
        if (!inDomain('power', x, y)) {
          throw outOfDomain('power', a);
        }
        return numberValue(power(x, y));
    }
  } catch (error) {
    throw arithmeticRaise(error, symbols[op]!);
  }
  throw new Error(`unknown operator ${op}`);
};
const arithmeticRaise = (error: unknown, operator: string) =>
  error instanceof ArithmeticError
    ? error.code === 'overflow'
      ? new ScriptError('overflow', [['operator', text(operator)]])
      : new ScriptError('division by zero')
    : error;

export const negated = (a: Value): Value => {
  const q = a.asQuantityRef();
  if (q) {
    return inUnit(negate(numberOf(q)), q.unit);
  }
  return numberValue(negate(numberOperand(a)));
};
export const concat = (a: Value, b: Value): Value =>
  concatText(
    a.kind === 'text' ? a : text(textForm(a)),
    b.kind === 'text' ? b : text(textForm(b)),
  );
export const makeRange = (a: Value, b: Value): Value => {
  if (a.kind !== 'number' && a.kind !== 'quantity') {
    throw wrongKind('number', a);
  }
  if (b.kind !== a.kind) {
    throw wrongKind(a.kind, b);
  }
  const x = a.asQuantityRef();
  const y = b.asQuantityRef();
  if (x && y && !sameDimension(x.unit, y.unit)) {
    throw incompatible(x.unit, y.unit);
  }
  return range(a, b);
};

// ---------------------------------------------------------------------------
// Kinds and conversion
// ---------------------------------------------------------------------------

const kindNames = new Set([
  'nothing',
  'boolean',
  'number',
  'quantity',
  'text',
  'bytes',
  'list',
  'map',
  'range',
  'path',
  'instant',
  'civil date',
  'pattern',
  'function',
  'object',
]);
export const isKind = (v: Value, kind: string): Value => {
  if (kind === 'integer') {
    return bool(v.kind === 'number' && isInteger(decOfValue(v)));
  }
  if (!kindNames.has(kind)) {
    throw new NotImplementedError(`\`is a ${kind}\``);
  }
  return bool(v.kind === kind);
};
export const isEmpty = (v: Value): Value =>
  bool(
    (v.kind === 'text' && textOf(v) === '') ||
      (v.kind === 'list' && v.length === 0) ||
      (v.kind === 'map' && v.mapSize === 0) ||
      (v.kind === 'bytes' && v.bytesView()!.length === 0),
  );

const cantConvert = (value: Value, to: string) =>
  new ScriptError("can't convert", [
    ['value', value],
    ['to', text(to)],
  ]);
/** A verified static Unit target, owned by its loaded code unit. */
export type UnitConversion = { readonly to: string; readonly unit: UnitSpec };
export const prepareConversion = (kind: string): UnitConversion | undefined => {
  if (
    [
      'text',
      'bytes',
      'number',
      'civil date',
      'instant',
      'list',
      'path',
    ].includes(kind)
  ) {
    return undefined;
  }
  const unit = parseUnit(kind);
  return Object.freeze({ unit, to: unitText(unit) });
};

export const convert = (
  v: Value,
  kind: string,
  prepared?: UnitConversion,
): Value => {
  switch (kind) {
    case 'list':
      if (v.kind !== 'path') {
        throw cantConvert(v, 'list');
      }
      return listValues(v.pathSteps()!);
    case 'path':
      return toPath(v);
    case 'text':
      if (v.kind === 'bytes') {
        const decoded = decodeUtf8(v.bytesView()!);
        if (decoded === undefined) {
          throw cantConvert(v, 'text');
        }
        return text(decoded);
      }
      return text(textForm(v));
    case 'bytes':
      if (v.kind === 'bytes') {
        return v;
      }
      if (v.kind === 'text') {
        return bytesOf(utf8.encode(textOf(v)));
      }
      throw cantConvert(v, 'bytes');
    case 'number':
      if (v.kind === 'number') {
        return v;
      }
      if (v.kind === 'text') {
        try {
          return dec(textOf(v));
        } catch {
          throw cantConvert(v, 'number');
        }
      }
      throw cantConvert(v, 'number');
    case 'civil date':
    case 'instant': {
      if (v.kind === kind) {
        return v;
      }
      if (v.kind !== 'text') {
        throw cantConvert(v, kind);
      }
      const s = trimWhiteSpace(textOf(v));
      try {
        if (kind === 'instant') {
          const ns = parseInstantText(s);
          if (ns !== undefined) {
            return instantOf(ns);
          }
        } else {
          const c = parseCivil(s);
          if (c) {
            return civilOf(c);
          }
        }
      } catch (error) {
        throw yearOutOfRange(error);
      }
      throw cantConvert(v, kind);
    }
  }
  return convertToUnit(v, prepared ?? prepareConversion(kind)!);
};

// `as` with a Unit (chapter 3): a number takes the Unit, a Quantity of its
// dimension converts through Base Units, and text reads as either first.
const convertToUnit = (v: Value, { unit, to }: UnitConversion): Value => {
  let input = v;
  if (v.kind === 'text') {
    const m = /^(-?(?:0x[\dA-Fa-f]+|\d+(?:\.\d+)?)) *(.*)$/s.exec(
      trimWhiteSpace(textOf(v)),
    );
    try {
      input = !m ? v : m[2] ? quantity(dec(m[1]!), m[2]) : dec(m[1]!);
    } catch {
      throw cantConvert(v, to);
    }
  }
  if (input.kind === 'number') {
    return inUnit(decOfValue(input), unit);
  }
  const q = input.asQuantityRef();
  if (!q || !sameDimension(q.unit, unit)) {
    throw cantConvert(v, to);
  }
  try {
    return inUnit(fromBase(inBase(q), unit), unit);
  } catch (error) {
    // A value past the number limits in the Unit doesn't convert.
    throw error instanceof ArithmeticError ? cantConvert(v, to) : error;
  }
};
/** `out of range` for a Path position past the limit (chapter 3). */
const positionOutOfRange = (v: Value) => outOfRange('position', v);
/**
 * What keeps a number Value from being a Path position: a fraction, `0`, or
 * a magnitude past the limit; undefined for a position.
 */
const positionProblem = (
  v: Value,
): 'fraction' | 'zero' | 'range' | undefined => {
  const d = decOfValue(v);
  if (!isInteger(d)) {
    return 'fraction';
  }
  const n = integerOf(d);
  if (n === 0n) {
    return 'zero';
  }
  return n > BigInt(POSITION_LIMIT) || n < -BigInt(POSITION_LIMIT)
    ? 'range'
    : undefined;
};
/**
 * A step as a Path segment, a text key or a position as the small integer a
 * Path holds, or what keeps it from being one: `kind` for neither text nor
 * a number, else its position problem. Each caller raises its own error.
 */
export const checkedSegment = (
  step: Value,
): Value | 'kind' | 'fraction' | 'zero' | 'range' => {
  if (step.kind === 'text') {
    return step;
  }
  if (step.kind !== 'number') {
    return 'kind';
  }
  return positionProblem(step) ?? integerValue(integerOf(decOfValue(step)));
};
/**
 * One segment from a hole's value (chapter 4, Making a Path): text is a key,
 * a non-zero integer a position, and anything else raises.
 */
export const pathSegment = (v: Value): Value => {
  const segment = checkedSegment(v);
  switch (segment) {
    case 'kind':
      throw wrongKind('text', v);
    case 'fraction':
      throw wrongKind('integer', v);
    case 'zero':
    case 'range':
      throw positionOutOfRange(v);
  }
  return segment;
};
/** A Path with the segments of the Path or list `e` after `p`'s (`${...e}`). */
export const pathJoin = (p: Value, e: Value): Value => {
  const steps = [...p.pathSteps()!];
  if (e.kind === 'path') {
    steps.push(...e.pathSteps()!);
  } else if (e.kind === 'list') {
    for (let i = 1; i <= e.length; i++) {
      steps.push(pathSegment(e.index(i)));
    }
  } else {
    throw wrongKind('path', e);
  }
  return pathOf(steps);
};
/** `v as path` (chapter 3): a Path, a list of keys and positions, or its text form. */
const toPath = (v: Value): Value => {
  if (v.kind === 'path') {
    return v;
  }
  if (v.kind === 'list') {
    const steps: Value[] = [];
    for (let i = 1; i <= v.length; i++) {
      const step = v.index(i);
      const segment = checkedSegment(step);
      if (segment === 'range') {
        throw positionOutOfRange(step);
      }
      if (typeof segment === 'string') {
        throw cantConvert(v, 'path');
      }
      steps.push(segment);
    }
    return pathOf(steps);
  }
  if (v.kind === 'text') {
    const steps = parsePathText(textOf(v));
    if (steps === 'bad') {
      throw cantConvert(v, 'path');
    }
    if (steps === 'range') {
      throw positionOutOfRange(v);
    }
    return pathOf(steps);
  }
  throw cantConvert(v, 'path');
};

export const canConvert = (
  v: Value,
  kind: string,
  prepared?: UnitConversion,
): Value => {
  try {
    convert(v, kind, prepared);
    return bool(true);
  } catch (error) {
    if (error instanceof ScriptError) {
      return bool(false);
    }
    throw error;
  }
};

// ---------------------------------------------------------------------------
// Keys and properties
// ---------------------------------------------------------------------------

export const getKey = (m: Value, key: string): Value => {
  if (m.kind !== 'map') {
    throw wrongKind('map', m);
  }
  return m.get(key);
};
export const keyText = (k: Value): string => {
  if (k.kind !== 'text') {
    throw wrongKind('text', k);
  }
  return textOf(k);
};
export const hasKey = (m: Value, key: string): boolean => {
  if (m.kind !== 'map') {
    throw wrongKind('map', m);
  }
  const nfc = normalizeNFC(key);
  return m.hasKey(nfc);
};
export const setKey = (m: Value, key: string, value: Value): Value => {
  if (m.kind !== 'map') {
    throw wrongKind('map', m);
  }
  const nfc = normalizeNFC(key);
  const result = mapWithEntry(m, nfc, value);
  cacheMapWrite(result, m, nfc, value);
  return result;
};
/**
 * `map-extend` (ADR 0189): each entry of `part`, in its order, put into the
 * map so far; a later value wins and a present key keeps its place.
 */
export const extendMap = (m: Value, part: Value): Value => {
  if (part.kind !== 'map') {
    throw wrongKind('map', part);
  }
  if (!part.mapSize) {
    return m;
  }
  const entries = new Map(m.entries());
  for (const [key, value] of part.entries()) {
    entries.set(key, value);
  }
  return map([...entries]);
};
export const deleteKey = (m: Value, key: string): Value => {
  if (m.kind !== 'map') {
    throw wrongKind('map', m);
  }
  const nfc = normalizeNFC(key);
  const result = mapWithEntry(m, nfc, undefined);
  cacheMapWrite(result, m, nfc, undefined);
  return result;
};

const integersOf = (r: Value): Value[] => {
  const { from } = r.asRange()!;
  const start = integerOf(decOfValue(from));
  return Array.from({ length: itemsOf(r) }, (_, i) =>
    integerValue(start + BigInt(i)),
  );
};
const isIntegerRange = (v: Value) => {
  if (v.kind !== 'range') {
    return false;
  }
  const { from, to } = v.asRange()!;
  return (
    from.kind === 'number' &&
    isInteger(decOfValue(from)) &&
    isInteger(decOfValue(to))
  );
};
const texts = (xs: readonly string[]) => listValues(xs.map(x => text(x)));

export const property = (
  name: string,
  v: Value,
  delimiter: Value | null = null,
): Value => {
  switch (name) {
    case 'length':
      if (v.kind === 'text') {
        return integerValue(BigInt(textStorage(v).characterCount));
      }
      if (v.kind === 'list') {
        return integerValue(BigInt(v.length));
      }
      if (v.kind === 'map') {
        return integerValue(BigInt(v.mapSize));
      }
      if (isIntegerRange(v)) {
        return integerValue(BigInt(itemsOf(v)));
      }
      if (v.kind === 'bytes') {
        return integerValue(BigInt(v.bytesView()!.length));
      }
      if (v.kind === 'path') {
        return integerValue(BigInt(v.pathSteps()!.length));
      }
      throw wrongKind('text', v);
    case 'keys':
    case 'values':
      if (v.kind !== 'map') {
        throw wrongKind('map', v);
      }
      return listValues(
        v.entries().map(([k, value]) => (name === 'keys' ? text(k) : value)),
      );
    case 'items': {
      const d = delimiterText(delimiter);
      if (v.kind === 'text') {
        return listValues(
          spans(textOf(v), 'item', d, textStorage(v).characters).map(s =>
            sliceText(v, s.from, s.to),
          ),
        );
      }
      if (v.kind === 'list') {
        return v;
      }
      if (v.kind === 'path') {
        return listValues(v.pathSteps()!);
      }
      if (isIntegerRange(v)) {
        return listValues(integersOf(v));
      }
      throw wrongKind('list', v);
    }
    case 'lines':
    case 'words':
    case 'characters':
    case 'code points':
      if (v.kind !== 'text') {
        throw wrongKind('text', v);
      }
      return name === 'code points'
        ? texts(spans(textOf(v), 'code point').map(s => s.text))
        : listValues(
            spans(
              textOf(v),
              singular(name),
              ',',
              textStorage(v).characters,
            ).map(s => sliceText(v, s.from, s.to)),
          );
    case 'bytes':
      return listValues(
        Array.from(bytesOperand(v), x => integerValue(BigInt(x))),
      );
  }
  throw new Error(`unknown property ${name}`);
};
const singular = (name: string) =>
  name === 'code points' ? 'code point' : name.slice(0, -1);

// ---------------------------------------------------------------------------
// Chunks
// ---------------------------------------------------------------------------

type Span = { from: number; text: string; to: number };
const delimiterText = (d: Value | null): string => {
  if (d === null) {
    return ',';
  }
  if (d.kind !== 'text') {
    throw wrongKind('text', d);
  }
  if (!textOf(d).length) {
    throw outOfRange('delimiter', d);
  }
  return textOf(d);
};
const isLineBreak = (ch: string) => ch === '\n' || ch === '\r' || ch === '\r\n';

/**
 * A text's chunks of one kind, as half-open unit offsets: Characters for most
 * kinds, and code points for `code point`.
 */
const spans = (
  s: string,
  kind: string,
  delimiter = ',',
  units?: readonly string[],
): Span[] => {
  if (kind === 'code point') {
    return Array.from(s, (ch, i) => ({ from: i, to: i + 1, text: ch }));
  }
  const cs = units ?? characters(s);
  const span = (from: number, to: number) => ({
    from,
    to,
    text: cs.slice(from, to).join(''),
  });
  switch (kind) {
    case 'character':
      return cs.map((_, i) => span(i, i + 1));
    case 'word': {
      const out: Span[] = [];
      let start = -1;
      cs.forEach((ch, i) => {
        const space = isWhiteSpace(ch.codePointAt(0)!);
        if (!space && start < 0) {
          start = i;
        } else if (space && start >= 0) {
          out.push(span(start, i));
          start = -1;
        }
      });
      if (start >= 0) {
        out.push(span(start, cs.length));
      }
      return out;
    }
    case 'line':
    case 'item': {
      if (!cs.length) {
        return [];
      }
      const d = kind === 'item' ? characters(delimiter) : [];
      const out: Span[] = [];
      let from = 0;
      for (let i = 0; i < cs.length;) {
        const width =
          kind === 'line'
            ? isLineBreak(cs[i]!)
              ? 1
              : 0
            : d.every((ch, j) => cs[i + j] === ch)
              ? d.length
              : 0;
        if (width) {
          out.push(span(from, i));
          i += width;
          from = i;
        } else {
          i++;
        }
      }
      if (from < cs.length) {
        out.push(span(from, cs.length));
      }
      return out;
    }
  }
  throw new Error(`unknown text chunk ${kind}`);
};

// A chunk index: one integer, or an integer range, each end from 1 or from
// the end when negative.
type Index = { from: bigint; range: boolean; to: bigint; written: Value };
const indexOf = (v: Value): Index => {
  const one = (x: Value): bigint => {
    if (x.kind !== 'number') {
      throw wrongKind('number', x);
    }
    const d = decOfValue(x);
    if (!isInteger(d)) {
      throw wrongKind('integer', x);
    }
    return integerOf(d);
  };
  if (v.kind === 'range') {
    const { from, to } = v.asRange()!;
    return { from: one(from), to: one(to), range: true, written: v };
  }
  const i = one(v);
  return { from: i, to: i, range: false, written: v };
};
const fromEnd = (i: bigint, n: number) => (i < 0n ? BigInt(n) + 1n + i : i);
// The 1-based chunks an index covers among n, clipped, or null if none.
const covered = (index: Index, n: number): [number, number] | null => {
  const a = fromEnd(index.from, n);
  const b = fromEnd(index.to, n);
  if (a > b) {
    return null;
  }
  const lo = a < 1n ? 1n : a;
  const hi = b > BigInt(n) ? BigInt(n) : b;
  if (index.range ? lo > hi : a !== lo || b !== hi) {
    return null;
  }
  return [Number(lo), Number(hi)];
};

const textKinds = new Set(['character', 'word', 'line', 'item', 'code point']);

/** One chunk level read, with `scanned`: the units from the start to the chunk's end. */
export const chunkGet = (
  kind: string,
  indexValue: Value,
  whole: Value,
  delimiter: Value | null,
): { result: Value; scanned: number } => {
  const index = indexOf(indexValue);
  if (whole.kind === 'text' && textKinds.has(kind)) {
    const s = textOf(whole);
    const d = delimiterText(delimiter);
    if (kind === 'character') {
      const units = textStorage(whole).characterCount;
      const at = covered(index, units);
      return at
        ? {
            result: sliceText(whole, at[0] - 1, at[1]),
            scanned: at[1],
          }
        : { result: text(''), scanned: units };
    }
    const cs =
      kind === 'code point' ? Array.from(s) : textStorage(whole).characters;
    const units = cs.length;
    if (kind === 'code point') {
      const at = covered(index, units);
      return at
        ? { result: text(cs.slice(at[0] - 1, at[1]).join('')), scanned: at[1] }
        : { result: text(''), scanned: units };
    }
    const chunks = spans(s, kind, d, cs);
    const at = covered(index, chunks.length);
    if (!at) {
      return { result: text(''), scanned: units };
    }
    return {
      result: sliceText(whole, chunks[at[0] - 1]!.from, chunks[at[1] - 1]!.to),
      scanned: chunks[at[1] - 1]!.to,
    };
  }
  if (kind === 'item' && whole.kind === 'path') {
    // A Path reads like a list of its segments, and a range of them is a
    // Path (chapter 3).
    const steps = whole.pathSteps()!;
    const n = steps.length;
    const at = covered(index, n);
    if (!at) {
      return { result: index.range ? pathOf([]) : nothing, scanned: n };
    }
    const result = index.range
      ? pathOf(steps.slice(at[0] - 1, at[1]))
      : steps[at[0] - 1]!;
    return { result, scanned: at[1] };
  }
  if (kind === 'item' && (whole.kind === 'list' || isIntegerRange(whole))) {
    const items = whole.kind === 'list' ? null : integersOf(whole);
    const n = items ? items.length : whole.length;
    const item = (i: number) => (items ? items[i - 1]! : whole.index(i));
    const at = covered(index, n);
    if (!at) {
      return { result: index.range ? list() : nothing, scanned: n };
    }
    const result = index.range
      ? listValues(
          Array.from({ length: at[1] - at[0] + 1 }, (_, i) => item(at[0] + i)),
        )
      : item(at[0]);
    return { result, scanned: at[1] };
  }
  if (kind === 'byte') {
    const b = bytesOperand(whole);
    const at = covered(index, b.length);
    if (!at) {
      return {
        result: index.range ? bytesOf(new Uint8Array()) : nothing,
        scanned: b.length,
      };
    }
    const result = index.range
      ? bytesOf(b.slice(at[0] - 1, at[1]))
      : integerValue(BigInt(b[at[0] - 1]!));
    return { result, scanned: at[1] };
  }
  throw wrongKind(kind === 'item' ? 'list' : 'text', whole);
};

/** Whether a chunk is there, for `delete`'s tests. */
export const chunkThere = (
  kind: string,
  indexValue: Value,
  whole: Value,
  delimiter: Value | null,
): boolean => {
  const index = indexOf(indexValue);
  const n =
    whole.kind === 'text' && textKinds.has(kind)
      ? spans(
          textOf(whole),
          kind,
          delimiterText(delimiter),
          textStorage(whole).characters,
        ).length
      : kind === 'item' && whole.kind === 'list'
        ? whole.length
        : kind === 'item' && isIntegerRange(whole)
          ? itemsOf(whole)
          : kind === 'byte'
            ? bytesOperand(whole).length
            : -1;
  if (n < 0) {
    throw wrongKind(kind === 'item' ? 'list' : 'text', whole);
  }
  return covered(index, n) !== null;
};

const writeOutOfRange = (kind: string, index: Index) =>
  outOfRange(
    kind,
    index.range
      ? list(index.written.asRange()!.from, index.written.asRange()!.to)
      : index.written,
  );

/** One chunk level of a write: the new whole, with `part` in the chunk's place. */
export const chunkSet = (
  kind: string,
  indexValue: Value,
  whole: Value,
  part: Value,
  delimiter: Value | null,
): Value => {
  if (kind === 'item' && whole.kind === 'list') {
    // Most point writes already have an exact small integer. Resolve it
    // without constructing the general BigInt/range index representation.
    const written = smallOf(indexValue);
    const i = written < 0 ? whole.length + written : written - 1;
    if (i >= 0 && i < whole.length) {
      const result = listWithItem(whole, i, part);
      cacheListEdit(result, whole, i, part);
      return result;
    }
  }
  const index = indexOf(indexValue);
  if (whole.kind === 'text' && textKinds.has(kind)) {
    const d = delimiterText(delimiter);
    let s = textOf(whole);
    let chunks = spans(s, kind, d, textStorage(whole).characters);
    const n = chunks.length;
    const a = fromEnd(index.from, n);
    const b = fromEnd(index.to, n);
    // Index 0, before the start, or reversed raise for every kind.
    if (a < 1n || b < 1n || a > b) {
      throw writeOutOfRange(kind, index);
    }
    if (b > BigInt(n)) {
      if (kind !== 'item' && kind !== 'line') {
        throw writeOutOfRange(kind, index);
      }
      // Pad with delimiters, or line breaks, up to the chunk written.
      const pad = kind === 'line' ? '\n' : d;
      const cs = textStorage(whole).characters;
      const ends =
        (kind === 'line' && cs.length > 0 && isLineBreak(cs.at(-1)!)) ||
        (kind === 'item' && s.length > 0 && s.endsWith(d));
      const count = Number(b) - n - 1 + (s === '' || ends ? 0 : 1);
      s += pad.repeat(count);
      if (Number(a) > n) {
        // The new chunks are empty, at the very end.
        return text(s + textForm(part));
      }
      chunks = spans(s, kind, d);
    }
    const lo = Number(a);
    const hi = Number(b);
    const units =
      kind === 'code point'
        ? Array.from(s)
        : s === textOf(whole)
          ? textStorage(whole).characters
          : characters(s);
    const from = chunks[lo - 1]!.from;
    const to = hi <= chunks.length ? chunks[hi - 1]!.to : units.length;
    return text(
      units.slice(0, from).join('') + textForm(part) + units.slice(to).join(''),
    );
  }
  if (kind === 'item' && whole.kind === 'list') {
    const n = whole.length;
    const a = fromEnd(index.from, n);
    const b = fromEnd(index.to, n);
    if (a < 1n || b < 1n || a > b) {
      throw writeOutOfRange(kind, index);
    }
    if (!index.range) {
      let current = whole;
      if (a > BigInt(n)) {
        const padding = listValues(
          Array.from({ length: Number(a) - n }, () => nothing),
        );
        current = extendList(whole, padding, false, true);
        cacheListExtension(current, whole, padding, true);
      }
      const result = listWithItem(current, Number(a) - 1, part);
      cacheListEdit(result, current, Number(a) - 1, part);
      return result;
    }
    const items = Array.from({ length: n }, (_, i) => whole.index(i + 1));
    while (items.length < Number(b)) {
      items.push(nothing);
    }
    if (part.kind !== 'list') {
      throw wrongKind('list', part);
    }
    const replacement = Array.from({ length: part.length }, (_, i) =>
      part.index(i + 1),
    );
    items.splice(Number(a) - 1, Number(b - a) + 1, ...replacement);
    return listValues(items);
  }
  if (kind === 'byte') {
    // A byte is replaced by one integer, and a range of bytes by Bytes. A
    // write never pads Bytes, so past the end raises.
    const old = bytesOperand(whole);
    const n = old.length;
    const a = fromEnd(index.from, n);
    const b = fromEnd(index.to, n);
    if (a < 1n || b < 1n || a > b || b > BigInt(n)) {
      throw writeOutOfRange(kind, index);
    }
    if (!index.range) {
      const out = old.slice();
      out[Number(a) - 1] = byteOf(part, 'byte');
      return bytesOf(out);
    }
    const replacement = bytesOperand(part);
    const out = new Uint8Array(n - Number(b - a) - 1 + replacement.length);
    out.set(old.subarray(0, Number(a) - 1));
    out.set(replacement, Number(a) - 1);
    out.set(old.subarray(Number(b)), Number(a) - 1 + replacement.length);
    return bytesOf(out);
  }
  throw wrongKind(kind === 'item' ? 'list' : 'text', whole);
};

/** `delete` of one chunk: the whole without it, or as it was when it isn't there. */
export const chunkDelete = (
  kind: string,
  indexValue: Value,
  whole: Value,
  delimiter: Value | null,
): Value => {
  const index = indexOf(indexValue);
  if (whole.kind === 'text' && textKinds.has(kind)) {
    const s = textOf(whole);
    const chunks = spans(s, kind, delimiterText(delimiter));
    const at = covered(index, chunks.length);
    if (!at) {
      return whole;
    }
    const units =
      kind === 'code point' ? Array.from(s) : textStorage(whole).characters;
    let from = chunks[at[0] - 1]!.from;
    let to = chunks[at[1] - 1]!.to;
    if (kind === 'word' || kind === 'line' || kind === 'item') {
      // A word takes the white space after it, or before it if it's last; a
      // line or item its delimiter after, or before if it's last.
      const next = chunks[at[1]];
      const before = chunks[at[0] - 2];
      if (next) {
        to = next.from;
      } else if (before) {
        from = before.to;
      } else if (kind === 'word') {
        // The only word is also the last: it goes with the white space before it.
        from = 0;
      } else {
        // The only line or item goes with any delimiter after it.
        to = units.length;
      }
    }
    return text(units.slice(0, from).join('') + units.slice(to).join(''));
  }
  if (kind === 'item' && whole.kind === 'list') {
    const at = covered(index, whole.length);
    if (!at) {
      return whole;
    }
    if (at[0] === at[1]) {
      const result = listWithItem(whole, at[0] - 1, undefined);
      cacheListEdit(result, whole, at[0] - 1, undefined);
      return result;
    }
    const items = Array.from({ length: whole.length }, (_, i) =>
      whole.index(i + 1),
    );
    items.splice(at[0] - 1, at[1] - at[0] + 1);
    return listValues(items);
  }
  if (kind === 'byte') {
    const b = bytesOperand(whole);
    const at = covered(index, b.length);
    if (!at) {
      return whole;
    }
    const out = new Uint8Array(b.length - (at[1] - at[0] + 1));
    out.set(b.subarray(0, at[0] - 1));
    out.set(b.subarray(at[1]), at[0] - 1);
    return bytesOf(out);
  }
  throw wrongKind(kind === 'item' ? 'list' : 'text', whole);
};

export const appendTo = (
  current: Value,
  e: Value,
  op: 'append' | 'prepend' | 'append-all' | 'prepend-all',
): Value => {
  const after = op === 'append' || op === 'append-all';
  const all = op === 'append-all' || op === 'prepend-all';
  if (all) {
    if (current.kind !== 'list') {
      throw wrongKind('list', current);
    }
    if (e.kind !== 'list') {
      throw wrongKind('list', e);
    }
  }
  if (current.kind === 'list') {
    const result = extendList(current, e, !after, all);
    cacheListExtension(result, current, e, all);
    return result;
  }
  if (current.kind === 'text') {
    return after ? concat(current, e) : concat(e, current);
  }
  throw wrongKind('text', current);
};

// ---------------------------------------------------------------------------
// Text Patterns
// ---------------------------------------------------------------------------

const folded = new WeakMap<PatternData, Program>();
/** A Text Pattern value from resolved elements. */
export const makePatternValue = (
  els: readonly PatternElement[],
  maxInstructions = Infinity,
): Value => {
  const data = patternData(els, maxInstructions);
  return patternValue({
    source: data.source,
    data,
    program: data.program.code.length,
  });
};
const dataOf = (p: Value) => p.asPattern()!.data as PatternData;
const programOf = (needle: Value, fold: boolean): Program => {
  if (needle.kind === 'text') {
    return literalProgram(textOf(needle), fold);
  }
  if (needle.kind !== 'pattern') {
    throw wrongKind('pattern', needle);
  }
  const data = dataOf(needle);
  if (!fold) {
    return data.program;
  }
  let program = folded.get(data);
  if (!program) {
    program = compile(data.els, true);
    folded.set(data, program);
  }
  return program;
};

/**
 * A template's splices resolved: a spliced pattern becomes a group of its
 * elements and spliced text a literal. Spliced Captures that clash or sit in a
 * repetition raise `can't convert`.
 */
export const splice = (
  template: readonly PatternElement[],
  values: readonly Value[],
  maxInstructions = Infinity,
): Value => {
  let next = 0;
  const names = new Set<string>();
  let clash: Value | null = null;
  const resolve = (
    els: readonly PatternElement[],
    repeated: boolean,
  ): PatternElement[] => els.map(e => resolveOne(e, repeated));
  const captureNames = (
    els: readonly PatternElement[],
    repeated: boolean,
    from: Value,
  ) => {
    const work = els.map(e => ({ e, repeated }));
    while (work.length) {
      const { e, repeated: r } = work.pop()!;
      if (e.k === 'capture') {
        if (r || names.has(e.name.text)) {
          clash ??= from;
        }
        names.add(e.name.text);
      }
      const inner =
        e.k === 'group'
          ? e.els
          : e.k === 'alternation'
            ? e.options
            : 'e' in e && typeof e.e === 'object' && e.k !== 'splice'
              ? [e.e]
              : [];
      for (const x of inner) {
        work.push({ e: x, repeated: r || e.k === 'repeat' || e.k === 'count' });
      }
    }
  };
  const resolveOne = (e: PatternElement, repeated: boolean): PatternElement => {
    switch (e.k) {
      case 'splice': {
        const v = values[next++]!;
        if (v.kind === 'text') {
          return { k: 'text', value: textOf(v) };
        }
        if (v.kind !== 'pattern') {
          throw wrongKind('pattern', v);
        }
        const els = dataOf(v).els;
        captureNames(els, repeated, v);
        return { k: 'group', els: [...els] };
      }
      case 'capture':
        names.add(e.name.text);
        return { ...e, e: resolveOne(e.e, repeated) };
      case 'group':
        return { k: 'group', els: resolve(e.els, repeated) };
      case 'alternation':
        return {
          k: 'alternation',
          options: e.options.map(x => resolveOne(x, repeated)),
        };
      case 'count':
      case 'repeat':
        return { ...e, e: resolveOne(e.e, true) };
      case 'suffixed':
        return { ...e, e: resolveOne(e.e, repeated) };
    }
    return e;
  };
  const els = resolve(template, false);
  if (clash) {
    throw cantConvert(clash, 'pattern');
  }
  return makePatternValue(els, maxInstructions);
};

export const subjectText = (s: Value) => {
  if (s.kind !== 'text') {
    throw wrongKind('text', s);
  }
  return textStorage(s).characters;
};

// Bytes search as a text literal searches Characters, one position per byte:
// each byte stands for a private-use code point, which is a Character alone.
const byteUnits = (b: Uint8Array): string[] =>
  Array.from(b, x => String.fromCodePoint(0xe0_00 + x));

/** `contains`, `begins with`, `ends with` and `matches`, with their `steps`. */
export const search = (
  op: string,
  subject: Value,
  needle: Value,
  fold: boolean,
): { result: Value; steps: number } => {
  const bytesSearch = subject.kind === 'bytes' && op !== 'matches';
  const cs = bytesSearch
    ? byteUnits(subject.bytesView()!)
    : subjectText(subject);
  const program = bytesSearch
    ? literalProgram(byteUnits(bytesOperand(needle)).join(''), false)
    : programOf(needle, fold);
  const kind: RunKind =
    op === 'contains'
      ? 'search'
      : op === 'begins-with'
        ? 'prefix'
        : op === 'ends-with'
          ? 'suffix'
          : 'whole';
  const run = runProgram(program, cs, 0, kind, true);
  return { result: bool(run.found !== null), steps: run.steps };
};

const capturesOf = (
  program: Program,
  cs: readonly string[],
  found: Found,
): { captures: Value; ranges: Value } => {
  const captures: [string, Value][] = [];
  const ranges: [string, Value][] = [];
  program.captures.forEach(({ name, number }, i) => {
    const from = found.slots[2 * i];
    const to = found.slots[2 * i + 1];
    if (
      from === null ||
      from === undefined ||
      to === null ||
      to === undefined
    ) {
      captures.push([name, nothing]);
      ranges.push([name, nothing]);
      return;
    }
    const matched = cs.slice(from, to).join('');
    let value = text(matched);
    if (number) {
      try {
        value = dec(matched);
      } catch {
        throw cantConvert(value, 'number');
      }
    }
    captures.push([name, value]);
    ranges.push([
      name,
      range(integerValue(BigInt(from + 1)), integerValue(BigInt(to))),
    ]);
  });
  return { captures: map(captures), ranges: map(ranges) };
};
const matchOf = (
  program: Program,
  cs: readonly string[],
  found: Found,
): Value => {
  const { captures, ranges } = capturesOf(program, cs, found);
  return map([
    ['text', text(cs.slice(found.start, found.end).join(''))],
    [
      'range',
      range(
        integerValue(BigInt(found.start + 1)),
        integerValue(BigInt(found.end)),
      ),
    ],
    ['captures', captures],
    ['ranges', ranges],
  ]);
};

/** `match-whole` and `match-search`: the Captures map, or null on no match. */
export const matchCaptures = (
  whole: boolean,
  subject: Value,
  pattern: Value,
  fold: boolean,
): { result: Value | null; steps: number } => {
  if (
    subject.kind !== 'text' ||
    (pattern.kind !== 'pattern' && pattern.kind !== 'text')
  ) {
    // A test never raises on the wrong kind: it fails.
    return { result: null, steps: 0 };
  }
  const cs = subjectText(subject);
  const program = programOf(pattern, fold);
  const run = runProgram(program, cs, 0, whole ? 'whole' : 'search');
  if (!run.found) {
    return { result: null, steps: run.steps };
  }
  return {
    result: capturesOf(program, cs, run.found).captures,
    steps: run.steps,
  };
};

/** The Match Search over a text, as Matches. */
export const matchesOf = (
  pattern: Value,
  subject: Value,
  limit = Infinity,
): {
  cs: readonly string[];
  found: Found[];
  matches: Value[];
  steps: number;
} => {
  const cs = subjectText(subject);
  const program = programOf(pattern, false);
  const { found, steps } = matchSearch(program, cs, limit);
  return { matches: found.map(f => matchOf(program, cs, f)), steps, cs, found };
};

// ---------------------------------------------------------------------------
// Built-ins
// ---------------------------------------------------------------------------

const roundModes = new Set([
  'half up',
  'half even',
  'up',
  'down',
  'floor',
  'ceiling',
]);
const roundTo = (x: Dec, places: number, mode: string): Dec => {
  const shift = -x.exponent - places;
  if (shift <= 0) {
    // Already that exact: write it with exactly `places` digits.
    return {
      ...x,
      coefficient: x.coefficient * 10n ** BigInt(-shift),
      exponent: -places,
    };
  }
  const unit = 10n ** BigInt(shift);
  const q = x.coefficient / unit;
  const r = x.coefficient % unit;
  const half = 2n * r;
  let up: boolean;
  switch (mode) {
    case 'half up':
      up = half >= unit;
      break;
    case 'half even':
      up = half > unit || (half === unit && q % 2n === 1n);
      break;
    case 'up':
      up = r > 0n;
      break;
    case 'down':
      up = false;
      break;
    case 'floor':
      up = r > 0n && x.negative;
      break;
    default:
      up = r > 0n && !x.negative;
  }
  const coefficient = up ? q + 1n : q;
  return {
    negative: x.negative && coefficient !== 0n,
    coefficient,
    exponent: -places,
  };
};

// `abs`, `floor`, `ceiling`, `truncate` and `round` act on a Quantity's
// number and keep its Unit (chapter 7).
const magnitudeOperand = (v: Value): Dec => {
  const q = v.asQuantityRef();
  return q ? numberOf(q) : numberOperand(v);
};
const sameUnit = (v: Value, d: Dec): Value => {
  const q = v.asQuantityRef();
  return q ? inUnit(d, q.unit) : numberValue(d);
};

// A Civil Date's field (chapter 7, Dates); a time field of a date-only value
// is `out of domain`.
const dateField = (name: string, d: Value): Value => {
  const c = d.civilRef();
  if (!c) {
    throw wrongKind('civil date', d);
  }
  if (name === 'hasTime') {
    return bool(c.us !== null);
  }
  const date: Record<string, () => number> = {
    year: () => c.year,
    month: () => c.month,
    day: () => c.day,
    weekday: () => weekday(c),
    dayOfYear: () => dayOfYear(c),
    isoWeek: () => isoWeek(c).week,
    isoWeekYear: () => isoWeek(c).year,
  };
  if (date[name]) {
    return integerValue(BigInt(date[name]()));
  }
  if (c.us === null) {
    throw outOfDomain(name, d);
  }
  const seconds = c.us / US_PER_SECOND;
  const field: Record<string, bigint> = {
    hour: seconds / 3600n,
    minute: (seconds / 60n) % 60n,
    second: seconds % 60n,
    microsecond: c.us % US_PER_SECOND,
  };
  return integerValue(field[name]!);
};
// `offset` in `toCivil` and `toInstant`: an exact duration of whole minutes,
// less than 24 hr in magnitude, as microseconds.
const fixedOffsetUs = (v: Value): bigint | undefined => {
  const q = v.asQuantityRef();
  const seconds = q && sameDimension(q.unit, SECONDS) ? inBase(q) : undefined;
  const whole = seconds && isInteger(seconds) ? integerOf(seconds) : undefined;
  return whole === undefined ||
    whole % 60n !== 0n ||
    whole >= 86_400n ||
    whole <= -86_400n
    ? undefined
    : whole * US_PER_SECOND;
};
const offsetOf = (name: string, v: Value): bigint => {
  const us = fixedOffsetUs(v);
  if (us === undefined) {
    throw outOfDomain(name, v);
  }
  return us;
};
/** Zone Rules, checked whole: each change's start and offset, in
 * microseconds, and the window's exclusive end (chapter 7, Zone Rules). */
type ZoneRules = {
  offsets: bigint[];
  starts: bigint[];
  until: bigint;
  zone: string;
};
const exactKeys = (v: Value, keys: readonly string[]) =>
  v.kind === 'map' && v.mapSize === keys.length && keys.every(k => v.hasKey(k));
/** `scanned` is the number of changes, whenever `changes` is a list, so a
 * malformed map is charged as a well-formed one of its length would be. */
const zoneRulesOf = (
  name: string,
  v: Value,
  measure: { scanned?: number },
): ZoneRules => {
  const bad = () => outOfDomain(name, v);
  if (!exactKeys(v, ['zone', 'until', 'changes'])) {
    throw bad();
  }
  const zone = v.get('zone').asText();
  const until = v.get('until').asInstant();
  const changes = v.get('changes');
  if (changes.kind === 'list') {
    measure.scanned = changes.length;
  }
  if (
    zone === undefined ||
    until === undefined ||
    changes.kind !== 'list' ||
    changes.length === 0
  ) {
    throw bad();
  }
  const starts: bigint[] = [];
  const offsets: bigint[] = [];
  for (let i = 1; i <= changes.length; i++) {
    const change = changes.index(i);
    if (!exactKeys(change, ['at', 'offset'])) {
      throw bad();
    }
    const at = change.get('at').asInstant();
    const offset = fixedOffsetUs(change.get('offset'));
    if (
      at === undefined ||
      offset === undefined ||
      (starts.length > 0 && at <= starts.at(-1)!)
    ) {
      throw bad();
    }
    starts.push(at);
    offsets.push(offset);
  }
  if (starts.at(-1)! >= until) {
    throw bad();
  }
  return { zone, starts, offsets, until };
};
const outsideWindow = (rules: ZoneRules, us: bigint) =>
  us < rules.starts[0]! || us >= rules.until;
/** The offset in effect at the Instant `us`, inside the window. */
const zoneOffsetAt = (rules: ZoneRules, us: bigint): bigint => {
  let k = 0;
  while (k + 1 < rules.starts.length && rules.starts[k + 1]! <= us) {
    k++;
  }
  return rules.offsets[k]!;
};
const DISAMBIGUATIONS = ['compatible', 'earlier', 'later', 'reject'];
/** The Instant at which the zone's wall clock reads `local`, a Civil Date's
 * microseconds read as if at UTC, resolving a gap or overlap. */
const zoneInstant = (
  rules: ZoneRules,
  civil: Value,
  local: bigint,
  disambiguation: string,
): bigint => {
  for (const o of rules.offsets) {
    if (outsideWindow(rules, local - o)) {
      throw outOfRange('zone', civil);
    }
  }
  const { starts, offsets, until } = rules;
  const candidates: bigint[] = [];
  for (let k = 0; k < starts.length; k++) {
    const t = local - offsets[k]!;
    if (starts[k]! <= t && t < (starts[k + 1] ?? until)) {
      candidates.push(t);
    }
  }
  if (candidates.length === 1) {
    return candidates[0]!;
  }
  if (disambiguation === 'reject') {
    throw new ScriptError('ambiguous time', [
      ['civil', civil],
      ['zone', text(rules.zone)],
    ]);
  }
  if (candidates.length > 1) {
    return disambiguation === 'later'
      ? candidates.reduce((a, b) => (a > b ? a : b))
      : candidates.reduce((a, b) => (a < b ? a : b));
  }
  // A gap: the change where the offset rises from o1 to o2 past `local`.
  for (let j = 1; j < starts.length; j++) {
    const o1 = offsets[j - 1]!;
    const o2 = offsets[j]!;
    if (local - o2 < starts[j]! && starts[j]! <= local - o1) {
      return disambiguation === 'earlier' ? local - o2 : local - o1;
    }
  }
  throw new Error('a Civil Date with no candidate lies in no gap');
};

// Chapter 7's correctly rounded number functions, on plain numbers, with
// their domains.
const unary: Record<string, (x: Dec) => Dec> = {
  sqrt,
  exp,
  ln,
  log10,
  sin,
  cos,
  tan,
  asin,
  acos,
  atan,
  degrees,
  radians,
};
const ONE: Dec = { negative: false, coefficient: 1n, exponent: 0 };
const inDomain = (name: string, x: Dec, y?: Dec): boolean => {
  switch (name) {
    case 'power':
      return !x.negative || isInteger(y!);
    case 'sqrt':
      return !x.negative;
    case 'ln':
    case 'log10':
      return !x.negative && x.coefficient !== 0n;
    case 'asin':
    case 'acos':
      return compareDec({ ...x, negative: false }, ONE) <= 0;
  }
  return true;
};
const numberFunction = (name: string, args: readonly Value[]): Value => {
  const [x, y] = args.map(numberOperand) as [Dec, Dec | undefined];
  try {
    if (!inDomain(name, x, y)) {
      throw outOfDomain(name, args[0]!);
    }
    if (name === 'power') {
      return numberValue(power(x, y!));
    }
    if (name === 'atan2') {
      if (x.coefficient === 0n && y!.coefficient === 0n) {
        throw outOfDomain(name, args[0]!);
      }
      return numberValue(atan2(x, y!));
    }
    return numberValue(unary[name]!(x));
  } catch (error) {
    throw arithmeticRaise(error, name);
  }
};

// `order` in the Float Built-ins: "big" or "little", as whether it's little.
const littleOrder = (name: string, v: Value): boolean => {
  if (v.kind !== 'text') {
    throw wrongKind('text', v);
  }
  if (textOf(v) !== 'big' && textOf(v) !== 'little') {
    throw outOfDomain(name, v);
  }
  return textOf(v) === 'little';
};
const fromFloat = (name: string, b: Value, order: Value): Value => {
  const format = name === 'fromFloat64' ? BINARY64 : BINARY32;
  const view = b.bytesView();
  if (b.kind !== 'bytes' || !view) {
    throw wrongKind('bytes', b);
  }
  const little = littleOrder(name, order);
  if (view.length !== format.bytes) {
    throw outOfDomain(name, b);
  }
  const d = readFloat(view, format, little);
  if (!d || d.coefficient >= 10n ** BigInt(34 - d.exponent)) {
    throw cantConvert(b, 'number');
  }
  return numberValue(d);
};
const toFloat = (name: string, n: Value, order: Value): Value => {
  const format = name === 'toFloat64' ? BINARY64 : BINARY32;
  const d = numberOperand(n);
  return bytesOf(writeFloat(d, format, littleOrder(name, order)));
};

const WORD = (1n << 64n) - 1n;
/**
 * A bit Built-in's whole-number argument from `low` to `high`, or `wrong kind`
 * or `out of domain` (chapter 7, Bits). `high` undefined means no upper bound.
 */
const bitOperand = (
  fn: string,
  v: Value,
  low: bigint,
  high: bigint | undefined,
): bigint => {
  if (v.kind !== 'number') {
    throw wrongKind('number', v);
  }
  const d = decOfValue(v);
  if (!isInteger(d)) {
    throw outOfDomain(fn, v);
  }
  const n = integerOf(d);
  if (n < low || (high !== undefined && n > high)) {
    throw outOfDomain(fn, v);
  }
  return n;
};
const bitWord = (fn: string, v: Value) => bitOperand(fn, v, 0n, WORD);
const bitWidth = (fn: string, v: Value) => bitOperand(fn, v, 1n, 64n);
/** `x` within a required `width`: below 2^width. */
const bitWithin = (fn: string, v: Value, width: bigint): bigint => {
  const x = bitWord(fn, v);
  if (x >> width !== 0n) {
    throw outOfDomain(fn, v);
  }
  return x;
};
const popCount = (x: bigint): number => {
  let n = 0;
  for (; x !== 0n; x &= x - 1n) {
    n++;
  }
  return n;
};
/** The bit Built-ins (chapter 7, Bits); undefined for any other name. */
const bitBuiltin = (
  name: string,
  args: readonly Value[],
): Value | undefined => {
  const [x, y, z] = args;
  switch (name) {
    case 'bitAnd':
    case 'bitOr':
    case 'bitXor': {
      const a = bitWord(name, x!);
      const b = bitWord(name, y!);
      return integerValue(
        name === 'bitAnd' ? a & b : name === 'bitOr' ? a | b : a ^ b,
      );
    }
    case 'bitNot': {
      bitWord(name, x!);
      const width = bitWidth(name, y!);
      return integerValue(((1n << width) - 1n) ^ bitWithin(name, x!, width));
    }
    case 'bitShiftLeft': {
      const a = bitWord(name, x!);
      const n = bitOperand(name, y!, 0n, 64n);
      if (z === undefined || z.kind === 'nothing') {
        const r = a << n;
        if (r > WORD) {
          throw new ScriptError('overflow', [['operator', text(name)]]);
        }
        return integerValue(r);
      }
      const width = bitWidth(name, z);
      return integerValue((a << n) & ((1n << width) - 1n));
    }
    case 'bitShiftRight': {
      const a = bitWord(name, x!);
      return integerValue(a >> bitOperand(name, y!, 0n, 64n));
    }
    case 'bitRotateLeft':
    case 'bitRotateRight': {
      bitWord(name, x!);
      const turns = bitOperand(name, y!, 0n, undefined);
      const width = bitWidth(name, z!);
      const a = bitWithin(name, x!, width);
      const mask = (1n << width) - 1n;
      const k = turns % width;
      const left = name === 'bitRotateLeft' ? k : (width - k) % width;
      return integerValue(((a << left) | (a >> (width - left))) & mask);
    }
    case 'bitCount':
      return integerValue(BigInt(popCount(bitWord(name, x!))));
    case 'bitTest': {
      const a = bitWord(name, x!);
      return bool(((a >> bitOperand(name, y!, 0n, 63n)) & 1n) === 1n);
    }
  }
  return undefined;
};
export type BuiltinResult = { result: Value; scanned?: number; steps?: number };
/** A Built-in call, with its defaults filled in. `measure` holds what it has
 * scanned so far, so a call that raises is still charged for it. A Shape
 * check stops once its `scanned` passes `scanLimit`, the Fuel the Run has
 * left, so its charge faults without doing the rest (#2523). */
export const builtin = (
  name: string,
  args: readonly Value[],
  measure: { scanned?: number } = {},
  scanLimit = Infinity,
): BuiltinResult => {
  const bits = bitBuiltin(name, args);
  if (bits) {
    return { result: bits };
  }
  const [x, y, z] = args;
  switch (name) {
    case 'min':
    case 'max': {
      // One list argument gives its items; otherwise the arguments are the values.
      const values =
        args.length === 1 && x!.kind === 'list'
          ? Array.from({ length: x!.length }, (_, i) => x!.index(i + 1))
          : args;
      if (values.length === 0) {
        throw outOfDomain(name, x!);
      }
      let best = values[0]!;
      const comparer = new Comparer(false);
      let scanned = 1;
      measure.scanned = scanned;
      for (const item of values.slice(1)) {
        scanned = scanAdd(scanned, scanAdd(1, comparer.scanned(item, best)));
        measure.scanned = scanned;
        const o = orderBy(comparer, item, best);
        if (name === 'min' ? o < 0 : o > 0) {
          best = item;
        }
      }
      return { result: best, scanned };
    }
    case 'codePoint': {
      if (x!.kind !== 'text') {
        throw wrongKind('text', x!);
      }
      const points = Array.from(textOf(x!));
      if (points.length !== 1) {
        throw outOfDomain(name, x!);
      }
      return { result: integerValue(BigInt(points[0]!.codePointAt(0)!)) };
    }
    case 'fromCodePoint': {
      if (x!.kind !== 'number') {
        throw wrongKind('number', x!);
      }
      const d = decOfValue(x!);
      const n = isInteger(d) ? integerOf(d) : -1n;
      if (n < 0n || n > 1_114_111n || (n >= 55_296n && n <= 57_343n)) {
        throw outOfDomain(name, x!);
      }
      return { result: text(String.fromCodePoint(Number(n))) };
    }
    case 'upper':
    case 'lower':
      if (x!.kind !== 'text') {
        throw wrongKind('text', x!);
      }
      return { result: text((name === 'upper' ? upper : lower)(textOf(x!))) };
    case 'offset': {
      const cs = subjectText(y!);
      const run = runProgram(programOf(x!, false), cs, 0, 'search');
      return {
        result: integerValue(run.found ? BigInt(run.found.start + 1) : 0n),
        steps: run.steps,
      };
    }
    case 'rangeStart':
    case 'rangeEnd': {
      if (x!.kind !== 'range') {
        throw wrongKind('range', x!);
      }
      const { from, to } = x!.asRange()!;
      return { result: name === 'rangeStart' ? from : to };
    }
    case 'kindOf':
      return { result: text(kindName(x!)) };
    case 'conforms':
    case 'check':
    case 'explain': {
      const decoded = decodeShapeCached(y!, scanLimit);
      measure.scanned = decoded.scanned;
      if (decoded.overLimit) {
        // The charge can't be covered: the result is never seen.
        return { result: nothing, scanned: decoded.scanned };
      }
      if (decoded.error) {
        throw new ScriptError('invalid shape', [
          ['reason', text(decoded.error.reason)],
          ['path', pathFrom(decoded.error.path)],
          ['value', decoded.error.value],
        ]);
      }
      const { diags, overLimit, scanned } = shapeDiagnostics(
        x!,
        decoded.shape!,
        name !== 'explain',
        decoded.scanned,
        scanLimit,
      );
      measure.scanned = scanned;
      if (overLimit) {
        return { result: nothing, scanned };
      }
      if (name === 'conforms') {
        return { result: bool(diags.length === 0), scanned };
      }
      if (name === 'explain') {
        return { result: listValues(diags.map(diagnosticRecord)), scanned };
      }
      if (diags.length === 0) {
        return { result: x!, scanned };
      }
      const d = diags[0]!;
      throw d.unencodable
        ? new ScriptError('not encodable', [
            ['kind', text(d.got)],
            ['path', pathFrom(d.path)],
          ])
        : new ScriptError('wrong kind', [
            ['expected', text(d.expected)],
            ['got', text(d.got)],
            ['value', d.value],
            ...(d.path.length
              ? [['path', pathFrom(d.path)] as [string, Value]]
              : []),
          ]);
    }
    case 'functionArity':
    case 'functionName': {
      if (x!.kind !== 'function') {
        throw wrongKind('function', x!);
      }
      const head = functionHead(x!.asFunction()!.code)!;
      if (name === 'functionName') {
        return { result: head.name === null ? nothing : text(head.name) };
      }
      const { min, max } = head;
      return {
        result: range(integerValue(BigInt(min)), integerValue(BigInt(max))),
      };
    }
    case 'objectKind':
      if (x!.kind !== 'object') {
        throw wrongKind('object', x!);
      }
      // The Core holds the kind beside the id, so a disposed object answers.
      return { result: text(x!.asObjectRef()!.kind) };
    case 'isDisposed':
      if (x!.kind !== 'object') {
        throw wrongKind('object', x!);
      }
      return {
        result: bool(
          (x!.asObjectRef()!.handle as { disposed: boolean }).disposed,
        ),
      };
    case 'year':
    case 'month':
    case 'day':
    case 'hour':
    case 'minute':
    case 'second':
    case 'microsecond':
    case 'weekday':
    case 'dayOfYear':
    case 'isoWeek':
    case 'isoWeekYear':
    case 'hasTime':
      return { result: dateField(name, x!) };
    case 'toCivil': {
      if (x!.kind !== 'instant') {
        throw wrongKind('instant', x!);
      }
      const i = x!.asInstant()!;
      let offset: bigint;
      if (y!.kind === 'map') {
        const rules = zoneRulesOf(name, y!, measure);
        if (outsideWindow(rules, i)) {
          throw outOfRange('zone', x!);
        }
        offset = zoneOffsetAt(rules, i);
      } else {
        offset = offsetOf(name, y!);
      }
      return {
        result: inRangeDate(() => civilOf(civilOfUs(i + offset))),
        scanned: measure.scanned,
      };
    }
    case 'toInstant': {
      const c = x!.civilRef();
      if (!c) {
        throw wrongKind('civil date', x!);
      }
      if (c.us === null) {
        throw outOfDomain(name, x!);
      }
      const how = z ?? nothing;
      if (y!.kind !== 'map') {
        const offset = offsetOf(name, y!);
        if (how.kind !== 'nothing') {
          throw outOfDomain(name, how);
        }
        return {
          result: inRangeDate(() =>
            instantOf(checkInstant(civilUs(c) - offset)),
          ),
        };
      }
      const rules = zoneRulesOf(name, y!, measure);
      const word = how.kind === 'nothing' ? 'compatible' : how.asText();
      if (word === undefined || !DISAMBIGUATIONS.includes(word)) {
        throw outOfDomain(name, how);
      }
      const local = civilUs(c);
      return {
        result: inRangeDate(() =>
          instantOf(checkInstant(zoneInstant(rules, x!, local, word))),
        ),
        scanned: measure.scanned,
      };
    }
    case 'abs':
    case 'floor':
    case 'ceiling':
    case 'truncate': {
      const d = magnitudeOperand(x!);
      if (name === 'abs') {
        return { result: sameUnit(x!, { ...d, negative: false }) };
      }
      const mode =
        name === 'floor' ? 'floor' : name === 'ceiling' ? 'ceiling' : 'down';
      return { result: sameUnit(x!, roundTo(d, 0, mode)) };
    }
    case 'sqrt':
    case 'exp':
    case 'ln':
    case 'log10':
    case 'power':
    case 'sin':
    case 'cos':
    case 'tan':
    case 'asin':
    case 'acos':
    case 'atan':
    case 'atan2':
    case 'degrees':
    case 'radians':
      return { result: numberFunction(name, args) };
    case 'fromFloat64':
    case 'fromFloat32':
      return { result: fromFloat(name, x!, y!) };
    case 'toFloat64':
    case 'toFloat32':
      return { result: toFloat(name, x!, y!) };
    case 'round': {
      const d = magnitudeOperand(x!);
      const places = numberOperand(y!);
      if (!isInteger(places) || places.negative) {
        throw outOfDomain(name, y!);
      }
      if (z!.kind !== 'text') {
        throw wrongKind('text', z!);
      }
      if (!roundModes.has(textOf(z!))) {
        throw outOfDomain(name, z!);
      }
      const rounded = roundTo(d, Number(integerOf(places)), textOf(z!));
      if (rounded.coefficient >= 10n ** 34n) {
        throw new ScriptError('overflow', [['operator', text(name)]]);
      }
      return { result: sameUnit(x!, rounded) };
    }
  }
  throw new NotImplementedError(`the Built-in ${name}`);
};
/** A Built-in's defaults, from stdlib.toml's call notation. */
export const builtinDefaults: Record<string, Value[]> = {
  round: [num(0), text('half up')],
  bitShiftLeft: [nothing],
  toInstant: [nothing],
  fromFloat64: [text('big')],
  fromFloat32: [text('big')],
  toFloat64: [text('big')],
  toFloat32: [text('big')],
  offerAvailable: [nothing],
};
