// A static Fuel estimate for each body of a compiled Script or Library (#1606).
// It is advisory: the Cost Model charges a Run, and this only reads the
// lowering. Each instruction's Fuel formula splits into a constant and the
// terms that measure values; a body gets the constant Fuel of its cheapest and
// dearest paths to an exit, and of one pass of each loop. Calls to bodies it
// can see add their callee's bounds, and Capability calls add the Host
// Manifest's declared cost.
import { readDisplay, type CodeUnit, type Shape } from '@northtalk/ts';
import {
  countAt,
  expressionPops,
  ending,
  fuelRates,
  jumping,
  raising,
} from './generated/fuel';

/** What the estimate reads of a loaded Script or Library. */
export type FuelCode = {
  readonly libraries: ReadonlyMap<string, FuelCode>;
  readonly unit: CodeUnit;
};

/** A source position in the unit that holds it. */
export type FuelAt = { col: number; line: number; unit: string };

/** One pass of a loop, from its header to its back edge. */
export type FuelLoop = { at: FuelAt; max: number; min: number };

/** A term this estimate cannot evaluate, at the instruction that charges it. */
export type FuelTerm = {
  at: FuelAt;
  /** The Cost Model key, `call` for an unresolved callee. */
  key: string;
  /** The formula's term, or what the open cost is. */
  term: string;
};

export type FuelEstimate = {
  at: FuelAt;
  /** Fuel a Handler's dispatch charges for each Handler Clause it tries. */
  clause: number;
  kind: string;
  /** Loops in this body and in the callees it adds. */
  loops: FuelLoop[];
  /** Constant Fuel of the dearest path to an exit, each loop skipped. */
  max: number;
  /** Constant Fuel of the cheapest path to an exit. */
  min: number;
  name: string;
  /** Terms in this body and in the callees it adds. */
  terms: FuelTerm[];
};

/** A Capability Operation's declared Fuel, if the Host Manifest has one. */
export type DeclaredFuel = (
  grant: string,
  operation: string,
) => number | undefined;

/** A Host Object property's Shape, writability and declared callback Fuel. */
export type FuelProperty = {
  /** Getter Fuel. */
  fuel: number;
  readOnly?: boolean;
  setFuel?: number;
  shape?: Shape;
};

type HostCost = {
  /** Extra Fuel on successful completion under the caps, absent if unknown. */
  bound?: number;
  /** Callback Fuel through failure, including Data conversion. When omitted,
   * the caller adds Data conversion to the declared callback Fuel. */
  failure?: number;
  /** Fixed contribution to the Fuel Estimate's maximum. */
  fuel: number;
  /** Terms left in the estimate after accounting for the fixed contribution. */
  open: string[];
};

/** The Host's Object Kinds and statically known Host Objects. */
export type FuelObjects = {
  /** Collection callback Fuel by Object Kind. */
  readonly elements?: ReadonlyMap<
    string,
    { at: number; count: number; find: number }
  >;
  /** Declared properties per Object Kind, by Object Kind name then property name. */
  readonly kinds: ReadonlyMap<string, ReadonlyMap<string, FuelProperty>>;
  /** Well-known objects' Object Kinds, by object name (`load-object`). */
  readonly named?: ReadonlyMap<string, string>;
  /** The Script's Owner Kind (`me`), when known. */
  readonly owner?: string;
};

const jumps = new Set<string>(jumping);
const mayRaise = new Set<string>(raising);
const ends = new Set<string>(ending);
const clauseFuel = fuelRates.find(r => r.key === 'clause')!.fixed;
const unwindTerm = fuelRates.find(rate => rate.key === 'unwind')!.open[0]!;
const unwindFuel = Number(unwindTerm.split(' ')[0]);
const capabilityCalls = new Set(['ask', 'ask-wait', 'tell', 'join-ask']);
const propertyReads = new Set([
  'get-key',
  'get-key-computed',
  'get-optional-key',
  'get-optional-key-computed',
]);
const hostReceivers = new Set(['me', 'target', 'load-object']);
// A send whose receiver may be a Peer: a Remote Send is charged at the
// `capability` rate instead, which may cost less (chapter 5, Remote Sends).
const sends = new Set([
  'send',
  'send-wait',
  'join-send',
  'send-named',
  'send-named-wait',
  'join-send-named',
  'send-spread',
  'send-spread-wait',
  'join-send-spread',
]);
const capabilityRate = fuelRates.find(r => r.key === 'capability')!;
const capabilityFuel = capabilityRate.fixed;
// A send that waits is the `peer` Grant's `call`; a plain one its `post`.
const remoteOperation = (op: string) =>
  op.endsWith('-wait') || op.startsWith('join-') ? 'call' : 'post';

type Unit = CodeUnit;
type Body = Unit['bodies'][number];

/**
 * A body's control flow, indexed from its first instruction: forward edges,
 * the back edges that close loops, and where an Error raised at each
 * instruction can go. A catch, finally or guard range sends it to its target;
 * the raising instruction may not have paid, so that edge leaves before it.
 */
const graphOf = (unit: Unit, body: Body) => {
  const edges: number[][] = [];
  const raises: number[][] = [];
  const backs: [from: number, to: number][] = [];
  for (let pc = body.start; pc < body.end; pc++) {
    const { op, operands } = unit.code[pc]!;
    const next = ends.has(op) ? [] : [pc + 1];
    if (jumps.has(op)) {
      next.push(Number(operands.at(-1)));
    }
    edges.push(
      next.filter(to => {
        if (to <= pc) {
          backs.push([to, pc]);
          return false;
        }
        return to < body.end;
      }),
    );
    raises.push(
      unit.unwind
        .filter(
          u =>
            u.kind !== 'offer' &&
            u.start <= pc &&
            pc < u.end &&
            pc < u.target &&
            u.target < body.end,
        )
        .map(u => u.target),
    );
  }
  return { backs, edges, raises };
};

/** Estimates every body but the initialiser, which Load runs uncharged. */
export const estimateFuel = (
  code: FuelCode,
  declared: DeclaredFuel = () => undefined,
  /** The Script's `peer` Grant, whose `send`s may be Remote Sends. */
  peer?: string,
  /** The Host's Object Kinds and statically known Host Objects. */
  objects?: FuelObjects,
): FuelEstimate[] => {
  const estimator = new Estimator(
    declared,
    undefined,
    undefined,
    peer,
    objects,
  );
  return code.unit.bodies
    .filter(body => body.kind !== 'init')
    .map(body => estimator.body(code, body));
};

/**
 * The caps a Fuel Bound assumes. Each applies to every value, counting nested
 * items together: no text longer, no number with more digits, no collection
 * with more items or entries, no Bytes longer, and no computed `repeat n
 * times` count larger.
 */
export type FuelCaps = {
  bytes: number;
  collection: number;
  digits: number;
  failureDataSize?: number;
  text: number;
  times: number;
  valueSize?: number;
};

export const minimumSizeCap = 16;
export const defaultFuelCaps: Required<FuelCaps> = {
  valueSize: 262_144,
  failureDataSize: 4096,
  bytes: 1024,
  collection: 100,
  digits: 20,
  text: 256,
  times: 100,
};

/**
 * A Capability Operation's declared result Shape: null if it has no result,
 * undefined if the Host Manifest doesn't say.
 */
export type DeclaredResult = (
  grant: string,
  operation: string,
) => Shape | null | undefined;

// The most a value of `shape` can count as, under the caps.
const shapeSize = (shape: Shape | null, caps: FuelCaps): number =>
  Math.min(sizeCap(caps), shapeLimit(shape, caps));
const shapeLimit = (shape: Shape | null, caps: FuelCaps): number => {
  if (!shape) {
    return 8;
  }
  switch (shape.k) {
    case 'optional':
      return Math.max(8, shapeSize(shape.of, caps));
    case 'oneOf':
      return Math.max(...shape.of.map(s => shapeSize(s, caps)));
    case 'list': {
      if (!caps.collection) {
        return 16;
      }
      const item = shapeSize(shape.of, {
        ...caps,
        collection: caps.collection - 1,
      });
      return 16 + caps.collection * (8 + item);
    }
    case 'map': {
      if (!caps.collection) {
        return 16;
      }
      if (shape.open) {
        return sizeCap(caps);
      }
      // Required entries share the item budget. Allow each field all the
      // remaining slots to avoid assuming how siblings divide them.
      const required = shape.fields.filter(field => !field.optional).length;
      const encoder = new TextEncoder();
      let size = 16;
      for (const field of shape.fields) {
        const collection = caps.collection - required - Number(field.optional);
        if (collection < 0) {
          continue;
        }
        size +=
          8 +
          16 +
          encoder.encode(field.key).length +
          shapeSize(field.shape, { ...caps, collection });
      }
      return size;
    }
    case 'object':
      return 16;
    case 'quantity':
    case 'unitKind':
      return 24;
    case 'literal':
      return shape.value.kind === 'boolean'
        ? 8
        : shape.value.kind === 'number'
          ? 16
          : shape.value.kind === 'quantity'
            ? 24
            : 16 + 4 * caps.text;
    case 'kind': {
      const sizes: Record<string, number> = {
        boolean: 8,
        bytes: 16 + caps.bytes,
        integer: 16,
        nothing: 8,
        number: 16,
        text: 16 + 4 * caps.text,
      };
      return sizes[shape.kind] ?? sizeCap(caps);
    }
    default:
      return sizeCap(caps);
  }
};

/** A Fuel Bound, or every reason it has none. */
export type FuelBound =
  | { fuel: number; kind: 'bounded'; success?: number }
  | { kind: 'unbounded'; reasons: FuelTerm[] };

type Exits =
  | { error: number; kind: 'bounded'; miss: number; normal: number }
  | Extract<FuelBound, { kind: 'unbounded' }>;
const overflow = (at: FuelAt): Extract<FuelBound, { kind: 'unbounded' }> => ({
  kind: 'unbounded',
  reasons: [{ at, key: 'arithmetic', term: 'arithmetic overflow' }],
});

/**
 * Each body's Fuel Bound under `caps`, but the initialiser's, in the order
 * `estimateFuel` gives their estimates.
 */
export const boundFuel = (
  code: FuelCode,
  caps: FuelCaps = defaultFuelCaps,
  declared: DeclaredFuel = () => undefined,
  results: DeclaredResult = () => undefined,
  /** The Script's `peer` Grant, whose `send`s may be Remote Sends. */
  peer?: string,
  /** The Host's Object Kinds and statically known Host Objects. */
  objects?: FuelObjects,
): FuelBound[] => {
  for (const key of ['valueSize', 'failureDataSize'] as const) {
    const cap = caps[key];
    if (
      cap !== undefined &&
      (!Number.isSafeInteger(cap) || cap < minimumSizeCap)
    ) {
      throw new RangeError(
        `${key} must be a safe integer of at least ${minimumSizeCap}`,
      );
    }
  }
  const estimator = new Estimator(declared, caps, results, peer, objects);
  const bodies = code.unit.bodies;
  return bodies
    .filter(body => body.kind !== 'init')
    .map(body => {
      const bound = estimator.bound(code, body);
      // A message reaches a clause after trying each clause before it.
      if (bound.kind === 'unbounded') {
        return bound;
      }
      let dispatch = 0;
      if (body.kind === 'handler') {
        dispatch = clauseFuel;
        for (const prior of bodies) {
          if (prior === body) {
            break;
          }
          if (prior.kind !== 'handler' || prior.name !== body.name) {
            continue;
          }
          const previous = estimator.bound(code, prior);
          if (previous.kind === 'unbounded') {
            return previous;
          }
          dispatch += clauseFuel + previous.miss;
        }
      }
      const success = Math.max(0, bound.normal) + dispatch;
      const fuel = Math.max(success, bound.error + dispatch);
      if (!Number.isSafeInteger(fuel)) {
        return overflow({
          unit: code.unit.name,
          line: code.unit.code[body.start]!.line,
          col: 1,
        });
      }
      return { kind: 'bounded', fuel, ...(fuel > success ? { success } : {}) };
    });
};

// Logical size includes Map keys, nested contents, captures and Pattern
// programs. Item and text counts alone cannot bound all of these.
const sizeCap = (caps: FuelCaps) => caps.valueSize ?? defaultFuelCaps.valueSize;
const failureSize = (caps: FuelCaps) =>
  Math.min(
    sizeCap(caps),
    caps.failureDataSize ?? defaultFuelCaps.failureDataSize,
  );

class Estimator {
  private readonly done = new Map<Body, FuelEstimate>();
  private readonly active = new Set<Body>();

  private readonly bounds = new Map<Body, Exits>();

  constructor(
    private readonly declared: DeclaredFuel,
    private readonly caps: FuelCaps = defaultFuelCaps,
    private readonly results: DeclaredResult = () => undefined,
    private readonly peer?: string,
    private readonly objects?: FuelObjects,
  ) {}

  // Walk back over single-result expressions. A branch landing or
  // an unknown stack effect loses the proof, so keep every candidate.
  private producer(
    unit: Unit,
    body: Body,
    pc: number,
    targets: ReadonlySet<number>,
    depth: number,
  ) {
    for (let i = pc - 1; i >= body.start; i--) {
      if (targets.has(i + 1)) {
        return undefined;
      }
      const { op, operands } = unit.code[i]!;
      if (jumps.has(op) || ends.has(op)) {
        return undefined;
      }
      if (depth === 0) {
        return i;
      }
      const pops = expressionPops[op];
      if (pops === undefined) {
        return undefined;
      }
      const count =
        typeof pops === 'number'
          ? pops
          : Number(operands[countAt[op]!]) + Number(pops.split(' + ')[1] ?? 0);
      if (!Number.isSafeInteger(count)) {
        return undefined;
      }
      depth += count - 1;
    }
    return undefined;
  }

  private literal(
    unit: Unit,
    body: Body,
    pc: number,
    targets: ReadonlySet<number>,
    depth: number,
  ) {
    const at = this.producer(unit, body, pc, targets, depth);
    const ins = at === undefined ? undefined : unit.code[at];
    return ins?.op === 'const'
      ? unit.constants[Number(ins.operands[0])]
      : undefined;
  }

  // A positional selector has no text scalars. Keep it distinct from
  // an unknown selector and from a quoted numeric name.
  private selector(
    unit: Unit,
    body: Body,
    pc: number,
    targets: ReadonlySet<number>,
  ) {
    const at = this.producer(unit, body, pc, targets, 1);
    if (at === undefined) {
      return undefined;
    }
    if (unit.code[at]!.op === 'negate') {
      return null;
    }
    const value = this.literal(unit, body, pc, targets, 1);
    if (value === undefined) {
      return undefined;
    }
    return value.startsWith('"') ? readDisplay(value).asText() : null;
  }

  private hostInput(
    unit: Unit,
    body: Body,
    pc: number,
    targets: ReadonlySet<number>,
    term: string,
  ) {
    const op = unit.code[pc]!.op;
    if (op === 'get-element' && term === 'scalars(input) / 8') {
      const name = this.selector(unit, body, pc, targets);
      if (name === null) {
        return 0;
      }
      if (name !== undefined) {
        return Math.ceil([...name].length / 8);
      }
    }
    if (
      (op === 'set-property' || op === 'set-property-computed') &&
      term === 'size(input) / 32'
    ) {
      const value = this.literal(unit, body, pc, targets, 0);
      if (value?.startsWith('"')) {
        const bytes = new TextEncoder().encode(
          readDisplay(value).asText(),
        ).length;
        return Math.ceil((16 + bytes) / 32);
      }
      if (
        value !== undefined &&
        /^(?:-?\d+(?:\.\d+)?|nothing|true|false)$/.test(value)
      ) {
        return 1;
      }
    }
    return undefined;
  }

  private hostCost(
    unit: Unit,
    body: Body,
    pc: number,
    targets: ReadonlySet<number>,
  ): HostCost | undefined {
    const { op, operands } = unit.code[pc]!;
    const write = op === 'set-property' || op === 'set-property-computed';
    const element =
      op === 'get-element' || op === 'count-elements' || op === 'list-elements';
    if (!propertyReads.has(op) && !write && !element) {
      return undefined;
    }
    const computed =
      op === 'set-property-computed'
        ? this.literal(unit, body, pc, targets, 2)
        : undefined;
    const literalKey =
      op === 'set-property' || op === 'get-key' || op === 'get-optional-key'
        ? String(operands[0])
        : computed?.startsWith('"')
          ? readDisplay(computed).asText()
          : undefined;
    if (literalKey === 'id' && !write) {
      return undefined;
    }
    const receiver = this.producer(unit, body, pc, targets, write ? 1 : 0);
    const prev = receiver === undefined ? undefined : unit.code[receiver];
    if (!this.objects || !this.objects.kinds.size) {
      if (write || element) {
        return { fuel: 0, open: ['declared'] };
      }
      if (prev && hostReceivers.has(prev.op)) {
        return { fuel: 0, open: ['declared', 'size(result) / 32'] };
      }
      return undefined;
    }
    const name =
      prev?.op === 'load-object'
        ? unit.objects[Number(prev.operands[0])]
        : undefined;
    const known =
      prev?.op === 'me'
        ? this.objects.owner
        : name === undefined
          ? undefined
          : this.objects.named?.get(name);
    const names =
      known !== undefined && this.objects.kinds.has(known)
        ? [known]
        : [...this.objects.kinds.keys()];
    if (element) {
      const costs = this.objects.elements;
      if (!costs) {
        return { fuel: 0, open: ['declared'] };
      }
      const selector =
        op === 'get-element'
          ? this.selector(unit, body, pc, targets)
          : undefined;
      const n = this.caps.collection;
      let bound = 0;
      let fuel = 0;
      const walks = new Map<number, number>();
      let failure = -Infinity;
      const conversion = Math.ceil(failureSize(this.caps) / 32);
      for (const name of names) {
        const collection = costs.get(name);
        if (!collection) {
          continue;
        }
        const { at, count, find } = collection;
        if (op === 'list-elements') {
          // The generated rate already includes n for the completed list.
          // A failed walk stops at Count or at the last attempted At.
          fuel = Math.max(fuel, count + 1);
          walks.set(at + 2, Math.max(walks.get(at + 2) ?? 0, count + 1));
          bound = Math.max(bound, count + 1 + n * (at + 1));
          failure = Math.max(failure, count + conversion);
          if (n > 0) {
            failure = Math.max(
              failure,
              count + 1 + (n - 1) * (at + 1) + at + conversion,
            );
          }
        } else {
          const callback =
            op === 'count-elements'
              ? count
              : selector === null
                ? at
                : selector === undefined
                  ? Math.max(at, find)
                  : find;
          fuel = Math.max(fuel, callback + 1);
          bound = fuel;
          failure = Math.max(failure, callback + conversion);
        }
      }
      if (failure === -Infinity) {
        return undefined;
      }
      // The fixed maximum already includes the dearest Count. Subtract
      // the difference for each cheaper Count to keep it paired with its At.
      // A lower member rate only matters if its Count is more expensive.
      const terms: string[] = [];
      let highest = -1;
      for (const [rate, fixed] of [...walks].sort(([a], [b]) => b - a)) {
        if (fixed > highest) {
          highest = fixed;
          const offset = fixed === fuel ? '' : ` - ${fuel - fixed}`;
          terms.push(`${rate} * items(result)${offset}`);
        }
      }
      const open = terms.length > 1 ? [`max(${terms.join(', ')})`] : terms;
      return { fuel, bound, failure, open };
    }
    const kinds = names.map(n => this.objects!.kinds.get(n)!);
    const matched: FuelProperty[] = [];
    for (const props of kinds) {
      if (literalKey !== undefined) {
        const prop = props.get(literalKey);
        if (prop) {
          matched.push(prop);
        }
      } else {
        matched.push(...props.values());
      }
    }
    if (write) {
      let setter: number | undefined;
      for (const prop of matched) {
        if (!prop.readOnly) {
          setter = Math.max(setter ?? 0, prop.setFuel ?? 0);
        }
      }
      return setter === undefined
        ? undefined
        : { fuel: setter, bound: setter, open: [] };
    }
    if (!matched.length) {
      return undefined;
    }
    let fuel = 0;
    let bound = 0;
    for (const prop of matched) {
      fuel = Math.max(fuel, prop.fuel);
      const size = prop.shape
        ? shapeSize(prop.shape, this.caps)
        : sizeCap(this.caps);
      bound = Math.max(bound, prop.fuel + Math.ceil(size / 32));
    }
    return { bound, fuel, open: ['size(result) / 32'] };
  }

  private jumpTargetsOf(unit: Unit, body: Body): Set<number> {
    const targets = new Set<number>();
    for (let pc = body.start; pc < body.end; pc++) {
      const { op, operands } = unit.code[pc]!;
      if (jumps.has(op)) {
        targets.add(Number(operands.at(-1)));
      }
    }
    for (const u of unit.unwind) {
      if (body.start <= u.target && u.target < body.end) {
        targets.add(u.target);
      }
    }
    return targets;
  }

  /**
   * A `send` that may be a Remote Send, as its Grant's `post` or `call` at
   * the `capability` rate (chapter 5): its known Fuel, and the terms that
   * leave it open. Undefined when the Script holds no `peer` Grant.
   */
  private remote(
    op: string,
  ): { fuel: number; open: { cost?: number; term: string }[] } | undefined {
    if (this.peer === undefined || !sends.has(op)) {
      return undefined;
    }
    const operation = remoteOperation(op);
    const open = capabilityRate.open
      // A `post` gives no result to convert.
      .filter(term => operation === 'call' || !term.includes('result'))
      .map(term =>
        term === 'declared'
          ? { cost: this.declared(this.peer!, operation), term }
          : { term },
      );
    return { fuel: capabilityFuel, open };
  }

  bound(code: FuelCode, body: Body): Exits {
    const known = this.bounds.get(body);
    if (known) {
      return known;
    }
    this.active.add(body);
    const bound = this.limit(code, body);
    this.active.delete(body);
    this.bounds.set(body, bound);
    return bound;
  }

  /** A term's value under the caps, or undefined if they don't bound it. */
  private capped(
    key: string,
    term: string,
    resultSize?: number,
  ): number | undefined {
    const { bytes, collection, digits, text } = this.caps;
    const parts =
      /^(?:(\d+) \* )?([\da-z]+)(?:\([\da-z]+\))?(?: \/ (\d+))?$/.exec(term);
    if (!parts) {
      return undefined;
    }
    // A comparison at every depth examines at most the largest capped value.
    const compared = Math.max(text, bytes, collection);
    const scanned: Record<string, number> = {
      compare: compared,
      'chunk-get': Math.max(text, collection),
      member: collection * (1 + compared),
      'builtin.min': collection * (1 + compared),
      'builtin.max': collection * (1 + compared),
    };
    const measures: Record<string, number | undefined> = {
      bytes,
      characters: text,
      contents: sizeCap(this.caps),
      digits,
      entries: collection,
      items: collection,
      scalars: text,
      scanned: scanned[key],
      size:
        resultSize !== undefined && term.includes('(result)')
          ? resultSize
          : sizeCap(this.caps),
      utf8: 4 * text,
    };
    const measure = measures[parts[2]!];
    if (measure === undefined) {
      return undefined;
    }
    const product = Number(parts[1] ?? 1) * measure;
    return Number.isSafeInteger(product)
      ? Math.ceil(product / Number(parts[3] ?? 1))
      : Infinity;
  }

  /** Reads a statically known integer literal (with optional unary `negate`) ending at `endPc`. */
  private staticInt(
    unit: Unit,
    endPc: number,
  ): { startPc: number; value: bigint } | undefined {
    if (endPc < 0) {
      return undefined;
    }
    const ins = unit.code[endPc];
    if (!ins) {
      return undefined;
    }
    let negative = false;
    let constPc = endPc;
    if (ins.op === 'negate') {
      negative = true;
      constPc = endPc - 1;
    }
    if (constPc < 0) {
      return undefined;
    }
    const c = unit.code[constPc];
    if (c?.op !== 'const') {
      return undefined;
    }
    const raw = unit.constants[Number(c.operands[0])];
    if (typeof raw !== 'string') {
      return undefined;
    }
    const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(raw);
    if (!match || (match[3] !== undefined && !/^0+$/.test(match[3]))) {
      return undefined;
    }
    const value = BigInt(`${match[1]}${match[2]}`);
    return { startPc: constPc, value: negative ? -value : value };
  }

  /** How many times the loop whose header is `from` can run, if bounded. */
  private iterations(unit: Unit, from: number): number | undefined {
    if (unit.code[from]!.op !== 'next') {
      return undefined;
    }
    const start = unit.code[from - 1]!;
    const before = unit.code[from - 2];
    if (start.op === 'iterate-times') {
      const constant =
        before?.op === 'const'
          ? Number(unit.constants[Number(before.operands[0])])
          : Number.NaN;
      return Number.isSafeInteger(constant)
        ? Math.max(constant, 0)
        : this.caps.times;
    }
    if (start.op === 'iterate-by') {
      const step = this.staticInt(unit, from - 2);
      return (
        (step && step.value !== 0n
          ? this.rangePasses(unit, step.startPc - 1, from - 1, step.value)
          : undefined) ?? this.caps.times
      );
    }
    if (start.op !== 'iterate') {
      return undefined;
    }
    // A list of a value's chunks has as many items as the text or Bytes has
    // Characters or bytes.
    if (before?.op === 'property') {
      return String(before.operands[0]).includes('byte')
        ? this.caps.bytes
        : Math.max(this.caps.text, this.caps.collection);
    }
    return (
      this.rangePasses(unit, from - 2, from - 1, 1n) ?? this.caps.collection
    );
  }

  /**
   * The passes over the Range built at `rangePc` when `step` walks it, if
   * both ends are statically known integers and the count is a safe integer.
   * Every path into the loop's `iterate` instruction at `iteratePc` must build
   * that Range: a jump or catch landing after its first end could reach the
   * loop with another subject. A count outside the safe range signals overflow.
   */
  private rangePasses(
    unit: Unit,
    rangePc: number,
    iteratePc: number,
    step: bigint,
  ): number | undefined {
    if (rangePc < 0 || unit.code[rangePc]?.op !== 'range') {
      return undefined;
    }
    const end = this.staticInt(unit, rangePc - 1);
    const begin = end ? this.staticInt(unit, end.startPc - 1) : undefined;
    if (!begin || !end) {
      return undefined;
    }
    const safe = BigInt(Number.MAX_SAFE_INTEGER);
    const enters = (to: number) => begin.startPc < to && to <= iteratePc;
    if (
      unit.code.some(
        ({ op, operands }) => jumps.has(op) && enters(Number(operands.at(-1))),
      ) ||
      unit.unwind.some(u => enters(u.target))
    ) {
      return undefined;
    }
    const diff = step > 0n ? end.value - begin.value : begin.value - end.value;
    if (diff < 0n) {
      return 0;
    }
    const passes = 1n + diff / (step > 0n ? step : -step);
    return passes <= safe ? Number(passes) : Infinity;
  }

  private limit(code: FuelCode, body: Body): Exits {
    const unit = code.unit;
    const at = (pc: number): FuelAt => ({
      col: unit.code[pc]!.col,
      line: unit.code[pc]!.line,
      unit: unit.name,
    });
    const reasons: FuelTerm[] = [];
    const weight: number[] = [];
    const failure: number[] = [];
    const conversion = Math.ceil(failureSize(this.caps) / 32);
    const jumpTargets = this.jumpTargetsOf(unit, body);
    for (let pc = body.start; pc < body.end; pc++) {
      const { op, operands, rate } = unit.code[pc]!;
      const { fixed, key, open } = fuelRates[rate]!;
      let fuel: number = fixed;
      let failed = -Infinity;
      for (const term of open) {
        // A declared result Shape caps a Capability result's size further.
        const result = capabilityCalls.has(op)
          ? this.results(String(operands[0]), String(operands[1]))
          : undefined;
        const cost =
          this.hostInput(unit, body, pc, jumpTargets, term) ??
          this.known(op, operands, term) ??
          (term === 'declared'
            ? undefined
            : this.capped(
                key,
                term,
                result === undefined ? undefined : shapeSize(result, this.caps),
              ));
        if (cost === undefined) {
          reasons.push({ at: at(pc), key, term });
        } else {
          if (capabilityCalls.has(op) && term.includes('result')) {
            failed = fuel + conversion;
          }
          fuel += cost;
        }
      }
      if (
        op.startsWith('call') &&
        op !== 'call-builtin' &&
        op !== 'call-restricted'
      ) {
        const found = this.callees(code, op, operands);
        const usable =
          typeof found === 'string'
            ? undefined
            : found.bodies.every(([, b]) => !this.active.has(b)) && found;
        if (usable) {
          let most = 0;
          let dispatch = 0;
          usable.bodies.forEach(([c, b]) => {
            const callee = this.bound(c, b);
            if (callee.kind === 'unbounded') {
              reasons.push(...callee.reasons);
            } else {
              if (usable.dispatch) {
                dispatch += clauseFuel;
              }
              failed = Math.max(failed, fuel + callee.error + dispatch);
              most = Math.max(most, callee.normal + dispatch);
              if (usable.dispatch) {
                dispatch += callee.miss;
              }
            }
          });
          fuel += most;
        } else {
          const name =
            typeof found === 'string'
              ? found
              : (found.bodies[0]?.[1].name ?? 'a function');
          reasons.push({
            at: at(pc),
            key: 'call',
            term: `the call to ${name}`,
          });
        }
      }
      if (op === 'wait-for' || op === 'wait-for-any') {
        reasons.push({ at: at(pc), key, term: 'its event tests' });
      } else if (op === 'choose-offer') {
        reasons.push({ at: at(pc), key, term: 'the chosen action' });
      }
      // A Remote Send costs the dearer of the two rates.
      const remote = this.remote(op);
      if (remote) {
        let most = remote.fuel;
        for (const { cost, term } of remote.open) {
          const capped =
            cost ??
            (term === 'declared' ? undefined : this.capped('capability', term));
          if (capped === undefined) {
            reasons.push({ at: at(pc), key: 'capability', term });
          } else {
            most += capped;
          }
        }
        failed = Math.max(
          // Local delivery may fail after paying the full send rate.
          fuel,
          remote.fuel +
            (remote.open.find(t => t.term === 'declared')?.cost ?? 0) +
            conversion,
        );
        fuel = Math.max(fuel, most);
      }
      const host = this.hostCost(unit, body, pc, jumpTargets);
      if (host) {
        if (host.bound === undefined) {
          reasons.push({ at: at(pc), key, term: 'declared' });
        } else {
          failed =
            (op === 'list-elements' ? fixed : fuel) +
            (host.failure ?? host.fuel + conversion);
          fuel += host.bound;
        }
      }
      // A failed callee already includes its own unwind. Add this
      // body's frame only when the error leaves this body.
      if (
        failed === -Infinity &&
        (mayRaise.has(op) ||
          op === 'throw' ||
          op === 'raise' ||
          op === 'veto' ||
          op === 'end-cleanup')
      ) {
        failed = fuel;
      }
      failure.push(failed);
      weight.push(fuel);
      if (
        !Number.isSafeInteger(fuel) ||
        (failed !== -Infinity && !Number.isSafeInteger(failed))
      ) {
        return overflow(at(pc));
      }
    }
    for (const u of unit.unwind) {
      if (u.kind === 'catch' && body.start <= u.start && u.start < body.end) {
        reasons.push({ at: at(u.start), key: 'unwind', term: unwindTerm });
      }
    }
    const index = (pc: number) => pc - body.start;
    const { backs, edges, raises } = graphOf(unit, body);
    const passes = new Map<number, { cost: number; times: number }>();
    // Fold loops into their headers, innermost first: a header then costs
    // its own pass for every iteration, nested loops' passes included.
    for (const [from, to] of [...backs].sort(
      (a, b) => a[1] - a[0] - (b[1] - b[0]),
    )) {
      const times = this.iterations(unit, from);
      if (times === undefined) {
        reasons.push({
          at: at(from),
          key: 'loop',
          term: 'a loop with no bound',
        });
        continue;
      }
      const most = new Map([[from, weight[index(from)]!]]);
      for (let pc = from; pc < to; pc++) {
        const here = most.get(pc);
        if (here === undefined) {
          continue;
        }
        for (const t of [...edges[index(pc)]!, ...raises[index(pc)]!]) {
          if (t <= to) {
            most.set(t, Math.max(most.get(t) ?? 0, here + weight[index(t)]!));
          }
        }
      }
      const cost = most.get(to) ?? 0;
      passes.set(from, { times, cost });
      weight[index(from)]! += times * cost;
      if (!Number.isSafeInteger(weight[index(from)])) {
        return overflow(at(from));
      }
    }
    if (reasons.length) {
      return { kind: 'unbounded', reasons };
    }
    // A failing instruction ends the normal path. At a loop header
    // the final trip into the body replaces one complete pass.
    const normal: number[] = [];
    const error: number[] = [];
    const miss: number[] = [];
    for (let pc = body.end - 1; pc >= body.start; pc--) {
      const i = index(pc);
      const op = unit.code[pc]!.op;
      const loop = passes.get(pc);
      const exits =
        ends.has(op) &&
        op !== 'jump' &&
        op !== 'throw' &&
        op !== 'raise' &&
        op !== 'veto';
      miss[i] = op === 'clause-fail' ? weight[i]! : -Infinity;
      normal[i] = exits ? weight[i]! : -Infinity;
      error[i] = failure[i]! + (loop ? loop.times * loop.cost : 0);
      // Cleanup executes after the failing instruction, before this frame
      // is left. It may itself propagate a different Error.
      for (const next of raises[i]!) {
        error[i] = Math.max(
          error[i]!,
          failure[i]! + Math.max(normal[index(next)]!, error[index(next)]!),
        );
      }
      for (const next of edges[i]!) {
        const enter = loop && next === pc + 1;
        if (enter && !loop.times) {
          continue;
        }
        const prefix = weight[i]! - (enter ? loop.cost : 0);
        miss[i] = Math.max(miss[i]!, prefix + miss[index(next)]!);
        normal[i] = Math.max(normal[i]!, prefix + normal[index(next)]!);
        error[i] = Math.max(error[i]!, prefix + error[index(next)]!);
      }
      if (Math.max(normal[i]!, error[i]!) > Number.MAX_SAFE_INTEGER) {
        return overflow(at(pc));
      }
    }
    return {
      kind: 'bounded',
      miss: Math.max(0, miss[0] ?? 0),
      normal: normal[0] ?? 0,
      error: (error[0] ?? -Infinity) + unwindFuel,
    };
  }

  body(code: FuelCode, body: Body): FuelEstimate {
    const known = this.done.get(body);
    if (known) {
      return known;
    }
    this.active.add(body);
    const estimate = this.measure(code, body);
    this.active.delete(body);
    this.done.set(body, estimate);
    return estimate;
  }

  /** The bodies a call reaches, or a description of why it can't tell. */
  private callees(
    code: FuelCode,
    op: string,
    operands: readonly unknown[],
  ): { bodies: [FuelCode, Body][]; dispatch: boolean } | string {
    if (op === 'call') {
      const body = code.unit.bodies[Number(operands[0])];
      return body ? { bodies: [[code, body]], dispatch: false } : 'a function';
    }
    if (op === 'call-handler' || op === 'call-handler-wait') {
      const name = String(operands[0]);
      const clauses = code.unit.bodies.filter(
        b => b.kind === 'handler' && b.name === name,
      );
      return clauses.length
        ? { bodies: clauses.map(b => [code, b]), dispatch: true }
        : name;
    }
    if (op === 'call-import') {
      const [library, name] = String(operands[0]).split(':') as [
        string,
        string,
      ];
      const from = code.libraries.get(library);
      const bodies = (from?.unit.bodies ?? []).filter(
        b => b.kind !== 'init' && b.name === name,
      );
      return bodies.length
        ? {
            bodies: bodies.map(b => [from!, b]),
            dispatch: bodies[0]!.kind === 'handler',
          }
        : `${library}:${name}`;
    }
    return 'a Function Value';
  }

  /** A term's Fuel when the instruction itself or the Manifest fixes it. */
  private known(
    op: string,
    operands: readonly unknown[],
    term: string,
  ): number | undefined {
    if (term === 'declared' && capabilityCalls.has(op)) {
      return this.declared(String(operands[0]), String(operands[1]));
    }
    const counted = /^(?:(\d+) \* )?count(?: \/ (\d+))?$/.exec(term);
    const at = countAt[op];
    if (counted && at !== undefined) {
      const factor = Number(counted[1] ?? 1);
      return Math.ceil(
        (factor * Number(operands[at])) / Number(counted[2] ?? 1),
      );
    }
    return undefined;
  }

  private measure(code: FuelCode, body: Body): FuelEstimate {
    const unit = code.unit;
    const at = (pc: number): FuelAt => ({
      col: unit.code[pc]!.col,
      line: unit.code[pc]!.line,
      unit: unit.name,
    });
    const loops: FuelLoop[] = [];
    const terms: FuelTerm[] = [];
    // Each instruction's constant Fuel range: a callee's adds its own.
    const low: number[] = [];
    const high: number[] = [];
    const jumpTargets = this.jumpTargetsOf(unit, body);
    for (let pc = body.start; pc < body.end; pc++) {
      const { op, operands, rate } = unit.code[pc]!;
      const { fixed, key, open } = fuelRates[rate]!;
      const host = this.hostCost(unit, body, pc, jumpTargets);
      let min: number = fixed;
      let max: number = fixed;
      for (const term of open) {
        // The combined per-member term includes the generated list cost.
        if (
          op === 'list-elements' &&
          host?.bound !== undefined &&
          term === 'items(result)'
        ) {
          continue;
        }
        const cost = this.known(op, operands, term);
        if (cost === undefined) {
          terms.push({ at: at(pc), key, term });
        } else {
          min += cost;
          max += cost;
        }
      }
      if (
        op.startsWith('call') &&
        op !== 'call-builtin' &&
        op !== 'call-restricted'
      ) {
        const found = this.callees(code, op, operands);
        const usable =
          typeof found === 'string'
            ? undefined
            : found.bodies.every(([, b]) => !this.active.has(b)) && found;
        if (usable) {
          const each = usable.bodies.map(([c, b], i) => {
            const e = this.body(c, b);
            loops.push(...e.loops);
            terms.push(...e.terms);
            const dispatch = usable.dispatch ? clauseFuel * (i + 1) : 0;
            return { max: e.max + dispatch, min: e.min + dispatch };
          });
          min += Math.min(...each.map(e => e.min));
          max += Math.max(...each.map(e => e.max));
        } else {
          const name =
            typeof found === 'string'
              ? found
              : (found.bodies[0]?.[1].name ?? 'a function');
          terms.push({ at: at(pc), key: 'call', term: `the call to ${name}` });
        }
      }
      if (sends.has(op)) {
        min = Math.min(min, capabilityFuel);
      }
      const remote = this.remote(op);
      if (remote) {
        let most = remote.fuel;
        for (const { cost, term } of remote.open) {
          if (cost === undefined) {
            terms.push({ at: at(pc), key: 'capability', term });
          } else {
            most += cost;
          }
        }
        max = Math.max(max, most);
      }
      // Work the lowering doesn't show: another body's event tests and an
      // offer action reached by transfer.
      if (op === 'wait-for' || op === 'wait-for-any') {
        terms.push({ at: at(pc), key, term: 'its event tests' });
      } else if (op === 'choose-offer') {
        terms.push({ at: at(pc), key, term: 'the chosen action' });
      }
      if (host) {
        max += host.fuel;
        for (const term of host.open) {
          terms.push({ at: at(pc), key, term });
        }
      }
      low.push(min);
      high.push(max);
    }
    const index = (pc: number) => pc - body.start;
    const { backs, edges, raises } = graphOf(unit, body);
    // Catch search charges `unwind` for the frames it leaves, at no
    // instruction's rate.
    for (const u of unit.unwind) {
      if (u.kind === 'catch' && body.start <= u.start && u.start < body.end) {
        terms.push({ at: at(u.start), key: 'unwind', term: unwindTerm });
      }
    }
    // Cheapest and dearest constant Fuel from each instruction to an exit. A
    // path that only goes round a loop has no exit: it doesn't count.
    const toMin: number[] = [];
    const toMax: number[] = [];
    for (let pc = body.end - 1; pc >= body.start; pc--) {
      const i = index(pc);
      const exits = ends.has(unit.code[pc]!.op) && unit.code[pc]!.op !== 'jump';
      const out = edges[i]!.map(index);
      const caught = raises[i]!.map(index);
      toMin[i] = Math.min(
        low[i]! + (exits ? 0 : Math.min(Infinity, ...out.map(t => toMin[t]!))),
        ...caught.map(t => toMin[t]!),
      );
      toMax[i] =
        high[i]! +
        Math.max(
          exits ? 0 : Math.max(-Infinity, ...out.map(t => toMax[t]!)),
          ...caught.map(t => toMax[t]!),
        );
    }
    for (const [from, to] of backs) {
      const most = new Map([[from, high[index(from)]!]]);
      const least = new Map([[from, low[index(from)]!]]);
      for (let pc = from; pc < to; pc++) {
        const up = most.get(pc);
        const down = least.get(pc);
        if (up === undefined || down === undefined) {
          continue;
        }
        for (const t of edges[index(pc)]!) {
          if (t <= to) {
            most.set(
              t,
              Math.max(most.get(t) ?? -Infinity, up + high[index(t)]!),
            );
            least.set(
              t,
              Math.min(least.get(t) ?? Infinity, down + low[index(t)]!),
            );
          }
        }
      }
      loops.push({
        at: at(from),
        max: most.get(to) ?? 0,
        min: least.get(to) ?? 0,
      });
    }
    return {
      at: at(body.start),
      clause: body.kind === 'handler' ? clauseFuel : 0,
      kind: body.kind,
      loops,
      max: toMax[0] ?? 0,
      min: toMin[0] ?? 0,
      name: body.name,
      terms,
    };
  }
}

const range = (min: number, max: number) =>
  min === max ? `${min}` : `${min}..${max}`;

/**
 * The hover's account of an estimate, naming positions by line. `full` lists
 * every value-dependent term; otherwise a key that recurs is counted, so a
 * large function's hover stays short.
 */
export const fuelText = (
  estimate: FuelEstimate,
  { full = false }: { full?: boolean } = {},
): string => {
  const where = whereIn(estimate.at.unit);
  const lines = [
    `Fuel estimate: ${range(estimate.min, estimate.max)}` +
      (estimate.clause
        ? `, plus ${estimate.clause} per Handler Clause tried`
        : ''),
  ];
  for (const loop of estimate.loops) {
    lines.push(
      `+ ${range(loop.min, loop.max)} per pass of the loop at ${where(loop.at)}`,
    );
  }
  const calls = estimate.terms.filter(t => t.key === 'call');
  const values = estimate.terms.filter(t => t.key !== 'call');
  if (values.length) {
    lines.push(
      `+ more with larger values: ${(full ? listed : counted)(values, where)}`,
    );
  }
  if (calls.length) {
    lines.push(
      `+ calls not counted: ${[
        ...new Set(
          calls.map(
            t => `${t.term.replace(/^the call to /, '')} (${where(t.at)})`,
          ),
        ),
      ].join(', ')}`,
    );
  }
  return lines.join('\n');
};

const whereIn =
  (home: string) =>
  ({ line, unit }: FuelAt) =>
    unit === home ? `line ${line}` : `${unit} line ${line}`;

const termLabel = (t: FuelTerm) =>
  t.key === 'list-elements' && t.term.includes('*')
    ? `${t.key} ${t.term}`
    : t.key;
const listed = (terms: FuelTerm[], where: (at: FuelAt) => string) =>
  [...new Set(terms.map(t => `${termLabel(t)} (${where(t.at)})`))].join(', ');

// Each key once, with its lines while there are at most three of them.
const counted = (terms: FuelTerm[], where: (at: FuelAt) => string) => {
  const byKey = new Map<string, string[]>();
  for (const t of terms) {
    const at = where(t.at);
    const seen = byKey.get(termLabel(t)) ?? [];
    if (!seen.includes(at)) {
      byKey.set(termLabel(t), [...seen, at]);
    }
  }
  return [...byKey]
    .map(([key, at]) =>
      at.length <= 3 ? `${key} (${at.join(', ')})` : `${key} ×${at.length}`,
    )
    .join(', ');
};

const capsText = (caps: FuelCaps) => {
  const { bytes, collection, digits, text, times } = caps;
  return (
    `text ≤ ${text} Characters, numbers ≤ ${digits} digits, ` +
    `collections ≤ ${collection} items, Bytes ≤ ${bytes.toLocaleString('en')}, ` +
    `repeat n times ≤ ${times}, Object Collection lookups per walk ≤ ${collection}, ` +
    `value ≤ ${sizeCap(caps).toLocaleString('en')} logical bytes, failure Data ≤ ${failureSize(caps).toLocaleString('en')} logical bytes`
  );
};

// What makes a bound unbounded, as a phrase: a term names its measure.
const reasonText = ({ key, term }: FuelTerm) => {
  const named: Record<string, string> = {
    'arithmetic overflow': 'arithmetic overflow',
    [unwindTerm]: 'catch search',
    'a loop with no bound': 'a loop with no bound',
    declared: `${key}'s undeclared cost`,
    'its event tests': 'event tests',
    'the chosen action': 'an offer action',
  };
  return (
    named[term] ??
    (term === 'steps' && key !== 'join'
      ? 'Text Pattern matching'
      : undefined) ??
    (key === 'call'
      ? term
      : `${key} ${/[a-z]+/.exec(term.replace(/^\d+ \* /, ''))![0]}`)
  );
};

/**
 * The hover's account of a Fuel Bound: the number and the caps it assumes,
 * or unbounded with each reason. With `frame`, the Fuel a Host's Pump spends
 * each frame, a bound over it says how many frames it may spread over.
 */
export const fuelBoundText = (
  bound: FuelBound,
  home: string,
  caps: FuelCaps = defaultFuelCaps,
  frame?: number,
): string => {
  if (bound.kind === 'unbounded') {
    const where = whereIn(home);
    const reasons = [
      ...new Set(bound.reasons.map(t => `${reasonText(t)} at ${where(t.at)}`)),
    ];
    const shown = reasons.slice(0, 5);
    const more = reasons.length - shown.length;
    return `Fuel Bound: unbounded (${shown.join('; ')}${more ? `; ${more} more` : ''})`;
  }
  const fuel = bound.fuel.toLocaleString('en');
  const frames =
    frame && bound.fuel > frame
      ? `, more than one frame's ${frame.toLocaleString('en')} (it may spread over ${Math.ceil(bound.fuel / frame)} frames)`
      : '';
  const breakdown =
    bound.success === undefined
      ? ''
      : `\nSuccessful completion ≤ ${bound.success.toLocaleString('en')}\nExceptional exit ≤ ${fuel}`;
  return `Fuel Bound: ${fuel}${frames}${breakdown}\nwith ${capsText(caps)}`;
};
