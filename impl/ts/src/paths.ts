// Path Access and writes through a Path (chapter 4, ADR 0184): `x at p`, a
// Path Pattern's test, and a Container's Path level. Each step is charged
// exactly as the matching key or item read or write (chapter 8, the
// `path-get` and `path-set` rates), into the instruction's `scanned` and
// `steps`, so an error charges the steps taken before it.
import { charge, rateOf, type Measured } from './costs';
import {
  chunkDelete,
  chunkGet,
  checkedSegment,
  chunkSet,
  deleteKey,
  ScriptError,
  setKey,
  wrongKind,
} from './operations';
import {
  decimalParts,
  nothing,
  pathOf,
  POSITION_LIMIT,
  smallNumber,
  text,
  type Value,
} from './values';
import { integerOf } from './decimal';

const GET_KEY = rateOf('get-key');
const CHUNK_GET = rateOf('chunk-get');
const SET_KEY = rateOf('set-key');
const CHUNK_SET = rateOf('chunk-set');

/**
 * The steps of `p`, a Path or a Value Path, checked before any step is
 * taken, as `lookup` checks them: texts and integers. Anything else raises
 * `wrong kind` with `expected` `"path"`, or `"text"` or `"integer"` for a bad
 * Value Path step.
 */
export const pathStepsOf = (p: Value): readonly Value[] => {
  const steps = p.pathSteps();
  if (steps) {
    return steps;
  }
  if (p.kind !== 'list') {
    throw wrongKind('path', p);
  }
  const out: Value[] = [];
  for (let i = 1; i <= p.length; i++) {
    // A Value Path step may be any integer: a `0` or one past the limit is
    // taken, and reaches Nothing or raises as the step would.
    const step = p.index(i);
    const segment = checkedSegment(step);
    if (segment === 'kind') {
      throw wrongKind('text', step);
    }
    if (segment === 'fraction') {
      throw wrongKind('integer', step);
    }
    out.push(step);
  }
  return out;
};

/**
 * The error `path` for the steps taken (chapter 3, Paths): the longest
 * prefix of them a Path can hold, stopping before a `0` or a position past
 * the limit, with an integral position such as `1.0` written `1`.
 */
const takenPath = (taken: readonly Value[]): Value => {
  const out: Value[] = [];
  for (const step of taken) {
    if (step.kind === 'text') {
      out.push(step);
      continue;
    }
    const n = integerOf(decimalParts(step.asDecimal()!));
    if (n === 0n || n > BigInt(POSITION_LIMIT) || n < -BigInt(POSITION_LIMIT)) {
      break;
    }
    out.push(smallNumber(Number(n)));
  }
  return pathOf(out);
};

const wrongKindAt = (expected: string, v: Value, taken: readonly Value[]) => {
  const error = wrongKind(expected, v);
  return new ScriptError(error.code, [
    ...error.fields,
    ['path', takenPath(taken)],
  ]);
};

// Charges one write's Fuel into `scanned` and its allocation into `steps`.
const chargeInto = (
  m: Measured,
  rate: number,
  operands: Parameters<typeof charge>[1],
) => {
  const cost = charge(rate, operands);
  m.scanned! += cost.fuel;
  m.steps! += cost.alloc;
};

// The read of one step, charged as `get-key` or `chunk-get` of an `item`.
// `undefined` when `v` is of the wrong kind for the step.
const readStep = (v: Value, step: Value, m: Measured): Value | undefined => {
  if (step.kind === 'text') {
    if (v.kind !== 'map') {
      return undefined;
    }
    m.scanned! += charge(GET_KEY).fuel;
    return v.get(step.asText()!);
  }
  if (v.kind !== 'list') {
    return undefined;
  }
  const out = chunkGet('item', step, v, null);
  m.scanned! += charge(CHUNK_GET, {
    scanned: out.scanned,
    result: out.result,
  }).fuel;
  return out.result;
};

/**
 * `x at p`: the value the Path locates, or Nothing as soon as a step is
 * missing or reaches Nothing. With `strict`, for a Path Pattern, undefined
 * when a step is missing or of the wrong kind, and a step through Nothing
 * fails too.
 */
export const pathGet = (
  x: Value,
  p: Value,
  m: Measured,
  strict = false,
): Value | undefined => {
  const steps = pathStepsOf(p);
  m.scanned = 0;
  let v = x;
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i]!;
    if (v.kind === 'nothing' && !strict) {
      return nothing;
    }
    if (strict && step.kind === 'text' && v.kind === 'map') {
      if (!v.hasKey(step.asText()!)) {
        m.scanned += charge(GET_KEY).fuel;
        return undefined;
      }
    }
    if (strict && step.kind !== 'text' && v.kind === 'list') {
      const n = BigInt(v.length);
      const k = integerOf(decimalParts(step.asDecimal()!));
      const at = k < 0n ? n + 1n + k : k;
      if (at < 1n || at > n) {
        readStep(v, step, m);
        return undefined;
      }
    }
    const next = readStep(v, step, m);
    if (next === undefined) {
      if (strict) {
        return undefined;
      }
      throw wrongKindAt(
        step.kind === 'text' ? 'map' : 'list',
        v,
        steps.slice(0, i),
      );
    }
    v = next;
  }
  return v;
};

// The write of one step, charged as `set-key` or `chunk-set` of an `item`,
// its Fuel into `scanned` and its allocation into `steps`.
const writeStep = (c: Value, step: Value, part: Value, m: Measured): Value => {
  if (step.kind === 'text') {
    const result = setKey(c, step.asText()!, part);
    chargeInto(m, SET_KEY, { input: part, result });
    return result;
  }
  const result = chunkSet('item', step, c, part, null);
  chargeInto(m, CHUNK_SET, { input: part, result });
  return result;
};

/**
 * The wholes a write through `steps` rebuilds, `c` and each level's down to
 * the leaf's parent, each read as the Container write reads its level
 * (chapter 8): the leaf itself is only written, never read. A step at the
 * wrong kind raises `wrong kind`; with `keepOnNothing`, reaching Nothing
 * gives undefined instead, as `withoutPath` leaves the value as it was.
 */
const parentWholes = (
  c: Value,
  steps: readonly Value[],
  m: Measured,
  keepOnNothing: boolean,
): Value[] | undefined => {
  const wholes: Value[] = [c];
  const last = steps.length - 1;
  for (let i = 0; i <= last; i++) {
    const whole = wholes[i]!;
    const step = steps[i]!;
    if (keepOnNothing && whole.kind === 'nothing') {
      return undefined;
    }
    const expected = step.kind === 'text' ? 'map' : 'list';
    if (whole.kind !== expected) {
      throw wrongKindAt(expected, whole, steps.slice(0, i));
    }
    if (i < last) {
      wholes.push(readStep(whole, step, m)!);
    }
  }
  return wholes;
};

/**
 * `c` with `v` at the Path `p`, as `withPath` builds it: missing parents
 * raise, and only the last step adds a key or pads a list.
 */
export const pathSet = (c: Value, p: Value, v: Value, m: Measured): Value => {
  const steps = pathStepsOf(p);
  m.scanned = 0;
  m.steps = 0;
  const wholes = parentWholes(c, steps, m, false)!;
  let part = v;
  for (let i = steps.length - 1; i >= 0; i--) {
    part = writeStep(wholes[i]!, steps[i]!, part, m);
  }
  return part;
};

/**
 * `c` with the key or item at the Path `p` removed, as `withoutPath` builds
 * it: a step that reaches a missing key, a position out of range or Nothing
 * leaves `c` as it was.
 */
export const pathDelete = (c: Value, p: Value, m: Measured): Value => {
  const steps = pathStepsOf(p);
  m.scanned = 0;
  m.steps = 0;
  if (!steps.length) {
    throw new ScriptError('out of domain', [
      ['function', text('withoutPath')],
      ['value', p],
    ]);
  }
  const wholes = parentWholes(c, steps, m, true);
  if (!wholes) {
    return c;
  }
  const last = steps.length - 1;
  const leaf = wholes[last]!;
  const step = steps[last]!;
  let part: Value;
  if (step.kind === 'text') {
    if (leaf.get(step.asText()!).kind === 'nothing') {
      return c;
    }
    part = deleteKey(leaf, step.asText()!);
    chargeInto(m, SET_KEY, { result: part });
  } else {
    if (chunkGet('item', step, leaf, null).result.kind === 'nothing') {
      return c;
    }
    part = chunkDelete('item', step, leaf, null);
    chargeInto(m, CHUNK_SET, { result: part });
  }
  for (let i = last - 1; i >= 0; i--) {
    part = writeStep(wholes[i]!, steps[i]!, part, m);
  }
  return part;
};
